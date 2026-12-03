/** Authoritative Flex ledger via Starburst's Supabase catalog. No purchase reconstruction. */
export const LEDGER_RULE='authoritative-rep-ledger-v1';
export function ledgerQuery(month:string,emails:string[],names:string[],page=0) {
  if(!/^20\d{2}-(0[1-9]|1[0-2])$/.test(month)||!emails.length||emails.length>200||names.length>400||!Number.isInteger(page)||page<0||page>400)throw Error('Invalid ledger query scope');
  const list=(xs:string[])=>xs.map(s=>`'${s.trim().toLowerCase().replace(/'/g,"''")}'`).join(',')||"''";
  return `WITH directory AS (
    SELECT *,row_number() OVER(PARTITION BY manager_id ORDER BY updated_at DESC,created_at DESC,email) rn
    FROM raw_sb_call_center.sales_attribution.flex_team_members
  ), active AS (
    SELECT le.id,le.attribution_id,le.credit_id,le.manager_id,d.name,d.email,a.client_id,
      CAST(at_timezone(coalesce(c.occurred_at,a.occurred_at),'America/Chicago') AS date) day,
      coalesce(le.net_client_credit_amount,0) members,coalesce(le.hours_amount,0) sessions,
      le.amount_cents,le.type,le.created_at,le.updated_at
    FROM raw_sb_call_center.sales_attribution.rep_scores_ledger_entries le
    JOIN raw_sb_call_center.sales_attribution.attributions a ON a.id=le.attribution_id
    LEFT JOIN raw_sb_call_center.sales_attribution.credits c ON c.id=le.credit_id
    JOIN directory d ON d.manager_id=le.manager_id AND d.rn=1
    WHERE le.deleted_at IS NULL AND a.deleted_at IS NULL
      AND (le.created_at>coalesce(a.last_recalculated_at,a.created_at)
        OR (le.type='manual_adjustment' AND le.note LIKE 'Manual adjustment requested by%'))
      AND upper(le.manager_role) IN ('SENIOR','WINBACK')
      AND (lower(trim(d.email)) IN (${list(emails)}) OR lower(trim(d.name)) IN (${list(names)}))
      AND coalesce(c.occurred_at,a.occurred_at)>=with_timezone(TIMESTAMP '${month}-01 00:00:00','America/Chicago')
      AND coalesce(c.occurred_at,a.occurred_at)<with_timezone(TIMESTAMP '${month}-01 00:00:00'+INTERVAL '1' MONTH,'America/Chicago')
  ), limited AS (SELECT *,count(*) OVER() total_count FROM active ORDER BY id OFFSET ${page*100} LIMIT 100)
  SELECT count(*) row_count,coalesce(max(total_count),0) total_count,
    (SELECT to_iso8601(max(updated_at)) FROM raw_sb_call_center.sales_attribution.rep_scores_ledger_entries) source_updated_at,
    json_format(CAST(array_agg(ARRAY[CAST(id AS varchar),CAST(attribution_id AS varchar),credit_id,manager_id,name,email,client_id,CAST(day AS varchar),CAST(members AS varchar),CAST(sessions AS varchar),CAST(amount_cents AS varchar),type,to_iso8601(created_at),to_iso8601(updated_at)]) AS JSON)) records FROM limited`;
}
export function parseLedgerResult(data:any,roster:Record<string,string>,aliases:Record<string,string>) {
  const field=(name:string)=>data.rows?.[0]?.[data.columns?.findIndex((c:any)=>c.columnName===name)];
  const count=Number(field('row_count')),total=Number(field('total_count'));
  if(data.rows?.length!==1||!Number.isInteger(count)||count<0||count>100||!Number.isInteger(total)||total<count||total>40000)throw Error('Incomplete snapshot: invalid ledger count');
  const records=count?JSON.parse(field('records')):[];
  if(!Array.isArray(records)||records.length!==count)throw Error('Incomplete snapshot: ledger rows');
  const rows=records.map((r:any[])=>{
    const rawEmail=String(r[5]||'').trim().toLowerCase();
    const email=roster[rawEmail]?rawEmail:aliases[String(r[4]||'').trim().toLowerCase()];
    if(!email||!roster[email]||r[8]==null||r[9]==null||!Number.isFinite(Number(r[8]))||!Number.isFinite(Number(r[9])))throw Error('Incomplete snapshot: ledger mapping');
    return {email,manager_name:roster[email],manager_id:r[3],source_manager_name:r[4],client_id:r[6],ledger_id:r[0],attribution_id:r[1],credit_id:r[2],attribution_date:r[7],occurred_at:r[7],members:Number(r[8]),sessions:Number(r[9]),amount_cents:Number(r[10]),ledger_type:r[11],ledger_created_at:r[12],ledger_updated_at:r[13],kind:Number(r[8])<0||Number(r[9])<0?'cancel':'credit',provisional:false,attributionSource:LEDGER_RULE};
  });
  return {rows,total,sourceUpdatedAt:field('source_updated_at')};
}
/** Preserve approved local adjustments, but do not also award possibly overlapping source credit. */
export function guardLedgerManualOverlap(rows:any[],manuals:any[],aliases:Record<string,string>) {
  const included:any[]=[],unresolved:any[]=[];
  for(const r of rows) {
    const overlap=manuals.filter(m=>{
      if(m.status!=='approved'||String(m.saleDate||'').slice(0,7)!==r.attribution_date.slice(0,7)||String(m.adjustmentReason||m.reason||'').trim()==='Shifting Attro Between Reps')return false;
      if(aliases[String(m.repName||'').trim().toLowerCase()]!==r.email)return false;
      let id=String(m.clientId||'').trim();
      if(!/^\d+$/.test(id))try{id=new URL(String(m.clientLink||'')).pathname.match(/\/clients\/(\d+)(?:\/|$)/)?.[1]||'';}catch{id='';}
      return id===String(r.client_id)&&((r.members>0||r.sessions>0)&&(Number(m.members)>0||Number(m.sessions)>0)||(r.members<0||r.sessions<0)&&(Number(m.members)<0||Number(m.sessions)<0));
    });
    if(!overlap.length){included.push(r);continue;}
    unresolved.push({ledgerId:r.ledger_id,manager:r.manager_name,managerId:r.manager_id,clientId:r.client_id,date:r.attribution_date,attributionId:r.attribution_id,creditId:r.credit_id,reason:'Existing approved manual credit needs reconciliation',amountCents:r.amount_cents,evidence:[r.members,r.sessions,overlap.map(m=>String(m.id))]});
  }
  return {rows:included,unresolved,superseded:[],rule:LEDGER_RULE};
}
