import re,json,html,collections
from pathlib import Path as P
def esc(s):return html.escape(str(s),quote=True)
for f in P('public/members').glob('*.html'):
 s=f.read_text()
 data=re.search(r'  const DATA = (.*);\n',s)[1]
 d=json.loads(data)
 rows=collections.defaultdict(list)
 for k in d:
  for e in d[k]:
   assert e['source_url'].startswith('https://')
   title=(e.get('bill_title') or e['question']) if k=='votes' else e['asset']
   rows[e['date'][:7]].append(f"""<li>{esc(e['date'])} · {esc(e.get('position') or e.get('tx_type'))} · <a href="{esc(e['source_url'])}">{esc(title)}</a></li>""")
 fallback=''.join(f'<details><summary>{m} · {len(r)} records</summary><ul>{"".join(sorted(r,reverse=True))}</ul></details>' for m,r in sorted(rows.items(),reverse=True))
 start=s.index('<h2 id="sec-timeline"')
 end=s.index('<h2 id="sec-trades"')
 s=s[:start]+'''<h2 id="sec-timeline">Activity timeline</h2>
<p class="lede">Select a month to check individual roll calls and disclosed trades. Each chart has its own scale. Dates alone cannot establish a connection.</p>
<div class="viz js" id="calendar"><div class="tools"><strong>Monthly activity</strong><div><button id="prev" aria-label="Previous year">‹</button><select id="year" aria-label="Year"></select><button id="next" aria-label="Next year">›</button></div></div>
<div id="bars"></div><div class="hint" id="span"></div>
<div class="selected"><div class="tools"><h3 id="selected" aria-live="polite"></h3><div id="mode"><button value="all">All</button><button value="trades">Trades</button><button value="votes">Roll calls</button></div></div>
<div id="events"></div><button id="more">Show more records</button></div></div>
<noscript>'''+fallback+'''</noscript><script type="application/json" id="events-data">'''+data+'''</script>\n'''+s[end:]
 s=s.replace('<h2 id="sec-peers">Shared-donor peers in corpus</h2>','''<h2 id="sec-peers">Member connections</h2><div class="viz js" id="network">
 <div class="tools"><strong>Top connections</strong><div id="relation"><button value="donor">Shared donors</button><button value="bill">Shared bills</button></div></div>
 <div id="map"><svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"></svg><div class="subject"></div><div id="targets"></div></div>
 <div class="selected" id="explain" aria-live="polite"></div></div><h3>All shared-donor peers in the dataset</h3>''').replace('href="#sec-peers">Shared donors','href="#sec-peers">Connections')
 s=s.replace('</head>','<link rel="stylesheet" href="../charts.css"></head>').replace('</body>','<script src="../charts.js"></script></body>')
 (P('public/members')/f.name).write_text(s)
