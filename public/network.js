'use strict'
const $=id=>document.getElementById(id), map=$('map'), panel=$('details')
const names=Object.keys(records), entities=new Map(), own={}, types={d:'Donor label',s:'Stock ticker',b:'Bill or resolution'}
const short=(s,n)=>s.length>n?s.slice(0,n-1)+'…':s
const photo=m=>'portraits/'+records[m].photo+'.jpg'
const normalize=s=>s.toLowerCase().replace(/[^a-z0-9]/g,'')
const measure=id=>{
 const [,type,num]=id.split('/')
 return ({hr:'H.R.',s:'S.',hres:'H.Res.',sres:'S.Res.',hjres:'H.J.Res.',sjres:'S.J.Res.',hconres:'H.Con.Res.',sconres:'S.Con.Res.'}[type]||type)+' '+num
}
for(const m of names){
 own[m]=[]
 $('member').add(new Option(records[m].name,m))
 for(const [k,rows] of Object.entries({d:donors[m],s:records[m].trades,b:records[m].bills})){
  for(const row of rows){
   const id=row[0],key=k+':'+id
   if(!entities.has(key))entities.set(key,{key,k,id,label:k==='b'?measure(id):id,by:new Map()})
   const e=entities.get(key)
   if(!e.by.has(m)){own[m].push(e);e.by.set(m,[])}
   e.by.get(m).push(row)
  }
 }
}
const all=[...entities.values()]
for(const e of all)e.search=normalize(e.label+' '+e.id+' '+(e.k==='d'?'':[...new Set([...e.by.values()].flat().map(r=>r[1]))].join(' ')))
let member,peer,kind='all',selected=null,listed=[],visible=[],compact,layer
function el(parent,tag,txt,cls){
 const a=document.createElement(tag)
 if(txt!=null)a.textContent=txt
 if(cls)a.className=cls
 parent.append(a)
 return a
}
function link(p,txt,url){
 const a=el(p,'a',txt);a.href=url
 if(url.startsWith('https:')){a.target='_blank';a.rel='noopener'}
}
function btn(p,txt,action,cls){
 const b=el(p,'button',txt,cls);b.onclick=action;return b
}
function go(id){if(innerWidth<=1050)$(id).scrollIntoView({block:'start'})}
function focusMember(m,pin=null){
 member=m;kind='all';$('member').value=m
 const counts=names.filter(n=>n!==m).map(n=>[n,own[m].filter(e=>e.by.has(n)).length]).sort((a,b)=>b[1]-a[1])
 peer=counts[0][1]?counts[0][0]:''
 render(pin)
}
function render(pin=null){
 selected=pin
 for(const b of $('kinds').children)b.setAttribute('aria-pressed',b.value===kind)
 visible=[];listed=[]
 for(const k of Object.keys(types)){
  if(kind!=='all'&&kind!==k)continue
  const group=own[member].filter(e=>e.k===k).sort((a,b)=>
   Number(b.by.has(peer))-Number(a.by.has(peer))||
   (k==='b'?b.by.size-a.by.size||a.id.localeCompare(b.id):k==='s'?b.by.get(member)[0][2].localeCompare(a.by.get(member)[0][2]):0))
  listed.push(...group)
  if(pin?.k===k)group.unshift(...group.splice(group.indexOf(pin),1))
  visible.push(...group.slice(0,kind==='all'?3:9))
 }
 $('showing').textContent=visible.length+' of '+listed.length.toLocaleString('en-US')+' connections'
 $('more').disabled=!listed.length;draw();fit();if(pin)evidence(pin);else overview()
}
function resetPanel(){
 panel.replaceChildren();panel.scrollTop=0
 if(innerWidth<=1050)btn(panel,'↑ Back to graph',()=>go('viewport'))
}
function row(p,e,action){
 const b=btn(p,null,action,'pair'),t=el(b,'span',e.label)
 const r=e.by.values().next().value[0]
 el(t,'small',e.k==='b'?e.id.split('/')[0]+'th · '+short(r[1],65):e.k==='s'?short(r[1],48):'Reported donor name')
 el(b,'span',e.by.size+' '+(e.by.size===1?'profile':'profiles'),'pill '+e.k)
}
function overview(){
 selected=null;highlight();resetPanel()
 const lead=el(panel,'div',null,'lead'),img=el(lead,'img');img.src=photo(member);img.alt=''
 const t=el(lead,'div');el(t,'h2',records[member].name);link(t,'View profile ↗','members/'+member+'.html')
 el(panel,'h3','Compare with')
 const s=el(panel,'select');s.id='compare';s.setAttribute('aria-label','Compare with')
 s.add(new Option('No comparison',''))
 for(const m of names)if(m!==member)s.add(new Option(records[m].name,m))
 s.value=peer;s.onchange=()=>{peer=s.value;render()}
 el(panel,'p','Solid lines show the focus member’s records.'+(peer?' Dashed lines show matching records for '+records[peer].name+'.':''))
 el(panel,'h3','In this view')
 if(!listed.length)el(panel,'p','No connections in this category for this member.')
 for(const k of Object.keys(types)){
  const group=visible.filter(e=>e.k===k)
  if(!group.length)continue
  const d=el(panel,'div',null,'pair')
  el(d,'span',({d:'Donor names',s:'Stock tickers',b:'Measures'})[k],'pill '+k)
  el(d,'small',group.length+' shown'+(peer?' · '+group.filter(e=>e.by.has(peer)).length+' shared':''))
 }
 el(panel,'h3','Explore the records')
 el(panel,'p','Select a circle or line to see dates, amounts and sources. Drag to pan. Pinch or scroll to zoom.')
 el(panel,'p','Names and tickers can refer to different entities. Matches alone do not indicate influence.')
 if(listed.length)btn(panel,'Browse '+listed.length.toLocaleString('en-US')+' connections',()=>browse(),'primary')
}
function browse(start=0){
 resetPanel();go('details')
 el(panel,'h2',records[member].name)
 el(panel,'p',(start+1)+'–'+Math.min(start+25,listed.length)+' of '+listed.length+' · '+$('kinds').querySelector('[aria-pressed=true]').textContent)
 if(start)btn(panel,'← Previous',()=>browse(start-25))
 if(start+25<listed.length)btn(panel,'Next →',()=>browse(start+25))
 for(const e of listed.slice(start,start+25))row(panel,e,()=>{render(e);go('viewport')})
}
function evidence(e){
 selected=e;highlight();resetPanel()
 el(panel,'span',types[e.k],'pill '+e.k)
 el(panel,'h2',e.label)
 el(panel,'p',e.k==='d'?'Exact reported name. A name match alone cannot establish identity. Amounts are rounded lifetime totals.':e.k==='s'?'Grouped by disclosed ticker. Check the asset and holder in each filing.':e.id.split('/')[0]+'th Congress')
 const order=[...new Set([member,peer,...e.by.keys()])].filter(m=>e.by.has(m))
 for(const m of order){
  const p=el(panel,'section',null,'block')
  el(p,'small',m===member?'Focus member':m===peer?'Comparison':'Also on file')
  el(p,'h3',records[m].name)
  const rows=e.by.get(m)
  let body=p
  rows.forEach((r,i)=>{
   if(i===3){body=el(p,'details');el(body,'summary',(rows.length-3)+' more records')}
   if(e.k==='s'){
    el(body,'p',r[1]);el(body,'p',[r[2],r[3],r[4],r[5]].filter(Boolean).join(' · '));link(body,'Disclosure ↗',r[6])
   }else if(e.k==='d'){
    el(body,'p',r[1]+' · Latest '+r[2]);link(body,'Donor row','members/'+m+'.html#donor-'+r[4]);link(body,'Filing committee ↗',r[3])
   }else{
    el(body,'strong',r[2]);el(body,'p',r[1]);link(body,'Congress.gov ↗',r[3])
   }
  })
  if(m!==member)btn(p,'Center on '+records[m].name,()=>{focusMember(m,e);go('viewport')},'primary')
 }
}
$('clear').onclick=overview;$('more').onclick=()=>browse()
$('member').onchange=e=>focusMember(e.target.value)
for(const b of $('kinds').children)b.onclick=()=>{kind=b.value;render()}
const input=$('query'),results=$('results')
function dismiss(){results.hidden=true}
input.oninput=input.onfocus=()=>{
 const q=normalize(input.value);results.replaceChildren();results.hidden=!q
 if(!q)return
 function pick(action){return ()=>{action();input.value='';dismiss();go('viewport')}}
 for(const m of names)if(normalize(records[m].name).includes(q))btn(results,records[m].name,pick(()=>focusMember(m)),'pair')
 const hits=all.filter(e=>e.search.includes(q)).sort((a,b)=>Number(normalize(b.label)===q)-Number(normalize(a.label)===q)||Number(b.by.has(member))-Number(a.by.has(member)))
 for(const e of hits.slice(0,30))row(results,e,pick(()=>{
  if(!e.by.has(member))focusMember(e.by.keys().next().value,e)
  else{kind='all';render(e)}
 }))
 if(hits.length>30)el(results,'p','Showing 30 of '+hits.length+'. Type more to narrow results.')
 if(!results.children.length)el(results,'p','No matches in these profiles.')
}
document.addEventListener('click',e=>{if(!e.target.closest('.search'))dismiss()})
document.addEventListener('keydown',e=>{if(e.key==='Escape')dismiss();if(e.target===input&&e.key==='Enter'&&!results.hidden)results.querySelector('button')?.click()})
function svg(p,tag,attrs={},txt){
 const a=document.createElementNS('http://www.w3.org/2000/svg',tag)
 for(const [k,v] of Object.entries(attrs))a.setAttribute(k,v)
 if(txt!=null)a.textContent=txt
 p.append(a);return a
}
const icons={
 d:'M-12 -5L0 -12L12 -5H-12M-9 -2V6M-3 -2V6M3 -2V6M9 -2V6M-12 10H12',
 s:'M-12 9L-3 0L2 4L12 -8M4 -8H12V0',
 b:'M-9 -12H3L9 -6V12H-9ZM3 -12V-6H9M-4 -1H4M-4 4H4'
}
function node(x,y,label,action){
 const g=svg(layer,'g',{transform:'translate('+x+' '+y+')',class:'node',tabindex:0,role:'button','aria-label':label})
 svg(g,'title',{},label)
 g.onclick=action
 g.onkeydown=e=>{if(['Enter',' '].includes(e.key)){e.preventDefault();action()}}
 return g
}
function portrait(m,x,y,r,main){
 const name=records[m].name
 const g=node(x,y,name,()=>{if(main){overview();go('details')}else focusMember(m)})
 svg(g,'circle',{r:r+5,fill:'#fff',class:'rim',stroke:'#174648','stroke-width':2,'stroke-dasharray':main?'none':'5 4'})
 svg(svg(g,'clipPath',{id:'photo'+m}),'circle',{r})
 svg(g,'image',{href:photo(m),x:-r,y:-r,width:r*2,height:r*2,preserveAspectRatio:'xMidYMin slice','clip-path':'url(#photo'+m+')'})
 svg(g,'text',{y:r+26,style:'font-size:'+(main?22:17)+'px'},name)
 svg(g,'text',{y:r+45,class:'sub'},records[m].party+' · '+records[m].state)
}
function highlight(){
 for(const el of map.querySelectorAll('[data-key]')){
  const on=el.dataset.key===selected?.key
  el.classList.toggle('chosen',on)
  if(el.classList.contains('node'))el.setAttribute('aria-pressed',on)
  else el.style.opacity=selected?(on?1:.25):1
 }
}
function draw(){
 compact=innerWidth<=690
 const w=compact?600:980,c=w/2,y0=compact?330:272
 map.setAttribute('viewBox','0 0 '+w+' '+(compact?720:620))
 map.replaceChildren();layer=svg(map,'g')
 const pts=compact?[[110,86],[94,280],[110,456],[490,86],[506,280],[490,456],[127,585],[300,618],[473,585]]:
 [[249,90],[131,247],[210,404],[731,90],[849,247],[770,404],[318,507],[490,522],[662,507]]
 const used={d:0,s:3,b:6}
 const data=visible.map((e,i)=>[e,...pts[kind==='all'?used[e.k]++:i]])
 function pick(e){evidence(e);go('details')}
 for(const [e,x,y] of data){
  for(const dashed of e.by.has(peer)?[true,false]:[false]){
   const bend=x<c?-1:1
   const d=dashed?'M'+c+' 58 Q'+(y>450?c+bend*(compact?242:342):x)+' '+(y>450?y*.43:45)+' '+x+' '+y:'M'+c+' '+y0+' L'+x+' '+y
   const g=svg(layer,'g',{class:e.k,'data-key':e.key,fill:'none',cursor:'pointer'})
   svg(g,'path',{d,stroke:'var(--c)','stroke-width':1.9,'stroke-dasharray':dashed?'6 6':'none',opacity:dashed?.68:.51})
   svg(g,'path',{d,stroke:'transparent','stroke-width':14})
   g.onclick=()=>pick(e)
  }
 }
 if(peer)portrait(peer,c,58,33,false)
 portrait(member,c,y0,52,true)
 for(const [e,x,y] of data){
  const g=node(x,y,e.label,()=>pick(e)),r=e.by.get(member)[0]
  g.classList.add(e.k);g.dataset.key=e.key
  svg(g,'rect',{x:-42,y:-36,width:84,height:120,fill:'transparent'})
  svg(g,'circle',{r:29,fill:'var(--p)',stroke:'var(--c)','stroke-width':1.7,class:'rim'})
  svg(g,'path',{d:icons[e.k],fill:'none',stroke:'var(--c)','stroke-width':2,'stroke-linecap':'round','stroke-linejoin':'round'})
  const limit=compact?16:20
  const lines=['']
  for(const word of e.label.split(' ')){
   if(lines.at(-1)&&lines.at(-1).length+word.length>=limit)lines.push('')
   lines[lines.length-1]=(lines.at(-1)+' '+word).trim()
  }
  const wrap=e.k==='d'&&lines.length>1
  svg(g,'text',{y:48},short(wrap?lines[0]:e.label,limit))
  if(wrap)svg(g,'text',{y:65},short(lines.slice(1).join(' '),limit))
  svg(g,'text',{y:wrap?82:66,class:'sub'},e.k==='b'?e.id.split('/')[0]+'th Congress':e.k==='s'?short(r[1],compact?16:24):r[1])
 }
 highlight()
}
let scale=1,tx=0,ty=0
function transform(){
 layer.setAttribute('transform','translate('+tx+' '+ty+') scale('+scale+')')
 $('ratio').value=Math.round(scale*100)+'%'
 $('minus').disabled=scale<=.6;$('plus').disabled=scale>=5
}
function fit(){scale=1;tx=ty=0;transform()}
function zoom(factor,{x,y}={x:map.viewBox.baseVal.width/2,y:map.viewBox.baseVal.height/2}){
 const next=Math.min(5,Math.max(.6,scale*factor))
 tx=x+(tx-x)*next/scale;ty=y+(ty-y)*next/scale;scale=next;transform()
}
$('fit').onclick=fit;$('plus').onclick=()=>zoom(1.25);$('minus').onclick=()=>zoom(.8)
function point(e){return new DOMPoint(e.clientX,e.clientY).matrixTransform(map.getScreenCTM().inverse())}
map.addEventListener('wheel',e=>{e.preventDefault();zoom(Math.exp(-Math.sign(e.deltaY)*.13),point(e))},{passive:false})
const touches=new Map()
let moved=false
map.onpointerdown=e=>{
 if(e.button!==0)return
 moved=touches.size>0;touches.set(e.pointerId,point(e));e.target.setPointerCapture(e.pointerId)
}
map.onpointermove=e=>{
 const a=touches.get(e.pointerId);if(!a)return
 const b=point(e),dx=b.x-a.x,dy=b.y-a.y
 if(!moved&&Math.hypot(dx,dy)<5)return
 moved=true
 if(touches.size===2){
  const other=[...touches.values()].find(p=>p!==a)
  const dist=p=>Math.hypot(other.x-p.x,other.y-p.y)
  if(dist(a)>0)zoom(dist(b)/dist(a),other)
 }else{tx+=dx;ty+=dy;transform()}
 touches.set(e.pointerId,b)
}
map.onpointerup=map.onpointercancel=e=>touches.delete(e.pointerId)
map.addEventListener('click',e=>{if(moved)e.stopPropagation()},true)
$('viewport').onkeydown=e=>{
 if(e.target.closest('button'))return
 const action={ArrowRight:()=>tx+=40,ArrowLeft:()=>tx-=40,ArrowUp:()=>ty-=40,ArrowDown:()=>ty+=40,'+':()=>zoom(1.25),'=':()=>zoom(1.25),'-':()=>zoom(.8),'0':fit}[e.key]
 if(action){e.preventDefault();action();transform()}
}
window.onresize=()=>{if(compact!==(innerWidth<=690)){draw();fit()}}
const initial=new URLSearchParams(location.search).get('member')
focusMember(names.includes(initial)?initial:'susie-lee')
