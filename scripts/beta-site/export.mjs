import {DuckDBInstance} from '@duckdb/node-api'
const db=await DuckDBInstance.create('data/civiclens.duckdb',{access_mode:'READ_ONLY'})
const c=await db.connect()
import fs from 'node:fs'
import assert from 'node:assert/strict'
const roster=JSON.parse(fs.readFileSync('render/published-members.json')).members
const out={}
for(const m of roster){
 const html=fs.readFileSync('public/members/'+m.slug+'.html','utf8')
 const query=async q=>(await c.run(q,[m.slug])).getRows()
 let trades=await query("select ticker,asset,tx_date::varchar,tx_type,holder,amount_band,source_url from pfd_transactions where member_id=? and asset_type in ('ST','Stock') and regexp_full_match(ticker,'[A-Z]{1,5}(\\.[A-Z])?') and asset is not null and tx_date is not null order by tx_date desc,filing_id,tx_index")
 let bills=await query("select bill_id,title,sponsor_role,source_url from bills where member_id=? and title is not null and sponsor_role in ('sponsor','cosponsor') order by bill_id")
 let valid=bills.filter(([id,t,r,u])=>{
 let [n,code,num]=id.split('/'),kind={hr:'house-bill',s:'senate-bill',hres:'house-resolution',sres:'senate-resolution',hjres:'house-joint-resolution',sjres:'senate-joint-resolution',hconres:'house-concurrent-resolution',sconres:'senate-concurrent-resolution'}[code]
 return kind&&u==='https://www.congress.gov/bill/'+n+'th-congress/'+kind+'/'+num
 })
 const photo=html.match(/portraits\/(\w+).jpg/)[1]
 assert(trades.every(t=>/^https:\/\/(disclosures-clerk.house.gov|efdsearch.senate.gov)\//.test(t[6])))
 const id=m.slug
 out[id]={name:m.name,state:m.state,party:m.party,chamber:m.chamber,photo,trades,bills:valid}
 console.log(id,trades.length,valid.length,bills.length-valid.length)
}
fs.writeFileSync('public/records.js','const records='+JSON.stringify(out)+';')
