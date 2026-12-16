from pathlib import Path as P
import json, re, html,collections
root=P('public')
donors={}
for p in (root/'members').glob('*.html'):
 s=(P('public/members')/p.name).read_text()
 a=s.index('aria-label="Top donor records"')
 b=s.index('</table>',a)
 block=s[a:b]
 donors[p.stem]=[]
 def row(m):
  t=m[0];cells=re.findall('<td[^>]*>(.*?)</td>',t,re.S)
  name,kind,amt,date=[html.unescape(re.sub('<[^>]+>','',c)).strip() for c in cells[:4]]
  url=re.search('href="(https://www.fec.gov/[^"]+)"',t)
  if not url:return t
  n=len(donors[p.stem]);donors[p.stem].append([name,amt,date,url[1],n])
  return t.replace('<tr>',f'<tr id="donor-{n}">')
 block=re.sub(r'<tr>\s*<td>.*?</tr>',row,block,flags=re.S)
 link=f'<a class="open-net" href="../network.html?member={p.stem}">Explore network ↗</a>'
 s=s[:a]+block+s[b:]
 s=s.replace('</head>','<link rel="stylesheet" href="../entry.css"></head>').replace('</div></div></div></div>\n<div class="frame profilegrid">','</div></div>'+link+'</div></div></div>\n<div class="frame profilegrid">')
 s=s.replace('<h2 id="sec-peers">Member connections</h2>','<h2 id="sec-peers">Member connections</h2>'+link.replace('open-net','more-net'))
 p.write_text(s)
 print(p.stem,len(donors[p.stem]),s.count('Explore network'))
(root/'donors.js').write_text('const donors='+json.dumps(donors)+';')
s=P('public/index.html').read_text().replace('</head>','<link rel="stylesheet" href="entry.css"></head>').replace('<a href="methodology.html">Methodology</a></nav>','<a href="network.html">Network</a><a href="methodology.html">Methodology</a></nav>')
(root/'index.html').write_text(s)
mast=s[s.index('<div class="mast"'):s.index('<div class="hero"')].replace('class="active" href="index.html#','href="index.html#').replace('href="network.html"','class="active" href="network.html"')
(root/'network.html').write_text('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Network explorer · CivicLens</title><link rel="stylesheet" href="design.css"><link rel="stylesheet" href="entry.css"><link rel="stylesheet" href="network.css"><body>'+mast+P(__file__).with_name('net.html').read_text())
