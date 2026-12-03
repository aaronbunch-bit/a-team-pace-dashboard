import { randomUUID } from 'node:crypto';
import {getStore} from '@netlify/blobs';
import {accessToken,queryStarburst} from './_shared/starburst-oauth.mts';
import {allowed,connectionStore,setting} from './_shared/starburst-connection-test.mts';
import {liveMonth,liveStore,liveRoster,rosterAliases,liveEnabled,refreshDue,refreshRetryDelay} from './_shared/starburst-live.mts';
import {ledgerQuery,parseLedgerResult,guardLedgerManualOverlap,LEDGER_RULE} from './_shared/starburst-ledger.mts';
export default async (req: Request) => {
  if (req.method !== 'POST' || !allowed(req) || !liveEnabled()) return;
  let month: string;
  try { month = liveMonth(new URL(req.url).searchParams.get('month')); } catch { return; }
  const store=liveStore(), key=`month:${month}`, now=Date.now();
  const previous=await store.get(key,{type:'json'}) as any;
  const previousStatus=await store.get(`status:${month}`,{type:'json'}) as any;
  if (!refreshDue(previous,previousStatus,now)) return;
  // One account-wide lease keeps background workers from competing for token renewal.
  const lock=await store.getWithMetadata('refresh-lock',{type:'json'});
  if (lock?.data?.state==='running' && now-lock.data.startedAtMs < 840000) return;
  const runId=randomUUID();
  const claim=await store.setJSON('refresh-lock',{state:'running',runId,startedAtMs:now,month},lock?.etag?{onlyIfMatch:lock.etag}:{onlyIfNew:true});
  if (!claim.modified || !claim.etag) return;
  await store.setJSON(`status:${month}`,{state:'running',startedAtMs:now,failures:previousStatus?.failures||0});
  try {
    const roster=await liveRoster();
    const token=await accessToken(connectionStore() as any,setting('STARBURST_TOKEN_ENCRYPTION_KEY'),setting('STARBURST_OAUTH_SEED'));
    const aliases=rosterAliases(roster),rows:any[]=[],queryIds:string[]=[];
    let total=0,sourceUpdatedAt:string|null=null;
    for(let page=0;page<=400;page++) {
      if(Date.now()-now>720000)throw Error('Refresh time limit');
      const data=await queryStarburst(token,ledgerQuery(month,Object.keys(roster),Object.keys(aliases),page));
      const part=parseLedgerResult(data,roster,aliases);queryIds.push(data.queryId);
      if(page===0){total=part.total;sourceUpdatedAt=part.sourceUpdatedAt;}
      // A source mutation between pages requires a clean retry, not a mixed snapshot.
      if(part.total!==total||part.sourceUpdatedAt!==sourceUpdatedAt)throw Error('Incomplete snapshot: ledger changed during refresh');
      rows.push(...part.rows);
      if(rows.length===total)break;
      if(!part.rows.length||rows.length>total)throw Error('Incomplete snapshot: ledger pagination');
    }
    if(rows.length!==total||new Set(rows.map(r=>r.ledger_id)).size!==rows.length)throw Error('Incomplete snapshot: duplicate or missing ledger rows');
    const manualStore=getStore('manual-attributions'),manualList=await manualStore.list();
    const manuals=(await Promise.all(manualList.blobs.map(b=>manualStore.get(b.key,{type:'json'})))).filter(Boolean);
    const result=guardLedgerManualOverlap(rows,manuals,aliases);
    const fetchedAtMs=Date.now();
    await store.setJSON(key,{...result,rawRowCount:rows.length,queryId:queryIds.at(-1),queryIds,month,fetchedAtMs,
      fetchedAt:new Date(fetchedAtMs).toISOString(),sourceWatermarkVersion:1,sourceUpdatedAt,
      authoritative:true,sourceTable:'raw_sb_call_center.sales_attribution.rep_scores_ledger_entries'});
    await store.setJSON(`status:${month}`,{state:'succeeded',checkedAt:new Date().toISOString(),queryId:queryIds.at(-1),queryIds});
  } catch (error) {
    // These transport errors are generated locally and contain no tokens or query data.
    const detail = error instanceof Error ? error.message : '';
    const safe = /^(Starburst (renewal|credential|encryption|connection|purchases connection|response|read-only query|query result)|Incomplete snapshot|Refresh time limit)/.test(detail) ? detail : 'Starburst refresh failed';
    console.error('Starburst refresh failed', {month, reason:safe});
    const failures=(Number(previousStatus?.failures)||0)+1;
    await store.setJSON(`status:${month}`,{state:'failed',checkedAt:new Date().toISOString(),message:safe,failures,nextRetryAtMs:Date.now()+refreshRetryDelay(failures)});
  } finally {
    await store.setJSON('refresh-lock',{state:'idle',runId,month},{onlyIfMatch:claim.etag});
  }
};
