(()=>{
const $=s=>document.querySelector(s),all=s=>[...document.querySelectorAll(s)]
function add(parent,tag,txt,cls=''){const el=document.createElement(tag);el.className=cls;el.textContent=txt;parent.append(el);return el}
const data=JSON.parse($('#events-data').textContent)
const monthNames='January February March April May June July August September October November December'.split(' ')
const byMonth=new Map(), years=new Set()
for(const k of ['votes','trades'])for(const event of data[k]){
 const key=event.date.slice(0,7); years.add(+key.slice(0,4))
 if(!byMonth.has(key))byMonth.set(key,{votes:[],trades:[]})
 byMonth.get(key)[k].push({...event,k})
}
const keys=[...byMonth.keys()].sort().reverse()
const recent=keys.find(k=>byMonth.get(k).trades.length&&byMonth.get(k).votes.length)||keys[0]
let year=+recent.slice(0,4),month=+recent.slice(-2)-1,mode='all',limit=6
const ylist=[...years].sort((a,b)=>a-b)
for(const y of ylist)add($('#year'),'option',String(y))
const at=i=>byMonth.get(year+'-'+String(i+1).padStart(2,'0'))||{trades:[],votes:[]}
function loadYear(y){
 year=y;month=11
 while(month>0&&!(at(month).trades.length+at(month).votes.length))month--
 mode='all';limit=6;plot()
}
$('#year').onchange=e=>loadYear(+e.target.value)
$('#prev').onclick=()=>loadYear(ylist[ylist.indexOf(year)-1])
$('#next').onclick=()=>loadYear(ylist[ylist.indexOf(year)+1])
function plot(){
 $('#year').value=year
 $('#prev').disabled=year===ylist[0];$('#next').disabled=year===ylist.at(-1)
 const root=$('#bars');root.replaceChildren()
 for(const k of ['votes','trades']){
  const totals=monthNames.map((_,i)=>at(i)[k].length),max=Math.max(...totals,1)
  const label=k==='votes'?'Roll calls':'Trades'
  const line=add(root,'div',label,'series '+k)
  add(line,'strong',totals.reduce((a,b)=>a+b,0).toLocaleString('en-US')+' in '+year)
  const graph=add(root,'div','','columns '+k)
  totals.forEach((n,i)=>{
   const b=add(graph,'button','')
   b.setAttribute('aria-label',monthNames[i]+' '+year+', '+n+' '+label.toLowerCase())
   b.setAttribute('aria-pressed',String(i===month))
   b.onclick=()=>{month=i;limit=6;mode='all';all('.columns button').forEach((el,j)=>el.setAttribute('aria-pressed',String(j%12===month)));detail()}
   add(b,'span',n||'–')
   add(b,'i','').style.height=n?Math.max(4,72*n/max)+'px':'0'
   add(b,'small',monthNames[i].slice(0,3))
  })
 }
 $('#span').textContent='Records run from '+keys.at(-1)+' to '+keys[0]+'. A dash means no record on file. Coverage varies.'
 detail()
}
function detail(){
 const group=at(month)
 $('#selected').textContent=monthNames[month]+' '+year
 for(const b of all('#mode button')){
  b.setAttribute('aria-pressed',String(mode===b.value))
  b.onclick=()=>{mode=b.value;limit=6;detail()}
 }
 const items=(mode==='all'?[...group.trades,...group.votes]:group[mode].slice()).sort((a,b)=>b.date.localeCompare(a.date))
 const list=$('#events');list.replaceChildren()
 if(!items.length)add(list,'p','No matching records on file for this month.','hint')
 for(const e of items.slice(0,limit)){
  const trade=e.k==='trades', row=add(list,'a','','event '+e.k)
  row.href=e.source_url;row.target='_blank';row.rel='noopener'
  add(row,'time',monthNames[month].slice(0,3)+' '+(+e.date.slice(-2)))
  add(row,'b',trade?e.tx_type:e.position,'kind')
  const text=add(row,'div',trade?e.asset:e.bill_title||e.question)
  add(text,'small',trade?[e.ticker,e.amount_band].filter(Boolean).join(' · '):e.bill_title?e.question:'Roll call')
  add(row,'span',trade?'Filing ↗':'Vote ↗','out')
 }
 const more=$('#more');more.hidden=items.length<=limit
 more.textContent='Show more ('+(items.length-limit)+' remaining)'
 more.onclick=()=>{const n=limit;limit+=12;detail();list.children[n]?.focus()}
}
plot()
const name=$('.person h1').textContent
const photo=$('.person img').cloneNode()
$('.subject').append(photo);add($('.subject'),'strong',name)
function network(type){
 const donor=type==='donor',unit=donor?'donors':'bills'
 const table=donor?'Shared donor peers':'Co-sponsorship peers'
 const peers=all('[aria-label="'+table+'"] tbody tr').slice(0,5).map(row=>{
 const label=row.cells[0].cloneNode(true);label.querySelector('.tag')?.remove()
 return {person:label.textContent.trim(),count:Number(row.cells[1].textContent.replaceAll(',','')),amount:row.cells[2]?.textContent.trim(),href:row.querySelector('a')?.getAttribute('href')}
 })
 const svg=$('#map svg'),nodes=$('#targets');svg.replaceChildren();nodes.replaceChildren()
 all('#relation button').forEach(b=>{b.setAttribute('aria-pressed',String(b.value===type));b.onclick=()=>network(b.value)})
 const lines=[]
 function select(i){
  const p=peers[i],box=$('#explain');box.replaceChildren()
  lines.forEach((l,j)=>{l.classList.toggle('chosen',i===j);nodes.children[j].setAttribute('aria-pressed',String(j===i))})
  add(box,'strong',name+' & '+p.person)
  add(box,'p',donor?p.count+' shared donor names · '+p.amount+' combined across the records for both members. Matching names do not establish coordination.':p.count+' measures list both members as sponsors or cosponsors. This does not establish that they voted alike.')
  const link=add(box,'a',donor?'See donor table ↓':'See shared bills table ↓')
  link.href=donor?'#peer-table':'#sec-cosponsor'
  if(p.href)add(box,'a','Open profile →').href=p.href
 }
 $('#network + h3').id='peer-table'
 peers.forEach((p,i)=>{
 const line=document.createElementNS('http://www.w3.org/2000/svg','path')
 const y=100*(i+.5)/peers.length
 line.setAttribute('d','M 17 50 C 36 50 32 '+y+' 54 '+y)
 line.setAttribute('vector-effect','non-scaling-stroke')
 line.setAttribute('stroke-width',1+8*p.count/peers[0].count)
 svg.append(line);lines.push(line)
 const b=add(nodes,'button',p.person);add(b,'b',p.count.toLocaleString('en-US'));b.onclick=()=>select(i)
 })
 if(peers.length)select(0)
 else $('#explain').textContent='No shared '+unit+' on file.'
}
network('donor')
})()
