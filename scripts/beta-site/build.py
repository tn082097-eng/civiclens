from pathlib import Path as P
import re,json,datetime
src=P('.');out=P('public')
members=json.loads((src/'render/published-members.json').read_text())['members']
states=dict(CA='California',FL='Florida',KY='Kentucky',ME='Maine',NJ='New Jersey',NV='Nevada',OR='Oregon',RI='Rhode Island',TX='Texas',UT='Utah')
photos={s:(n,url) for s,n,url in (l.split() for l in P(__file__).with_name('portraits.txt').read_text().splitlines())}
def svg(path):
 return '<svg aria-hidden="true" viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">'+path+'</svg>'
glass=svg('<circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/>')
arrow=svg('<path d="M4 12h16m-6-6 6 6-6 6"/>')
grid=svg(''.join(f'<rect x="{x}" y="{y}" width="7" height="7" rx="1"/>' for x in [3,14] for y in [3,14]))
rows=svg('<path d="M3 5h2m4 0h12M3 12h2m4 0h12M3 19h2m4 0h12"/>')
logo=svg('<circle cx="10.7" cy="10.7" r="9"/><path d="m17 17 5 5M6 14h9M7.5 11V9m3.1 2V8m3.1 3V9"/>')
def nav(p=''):
 return f'''<div class="mast"><div class="frame mastbar"><a class="logo" href="{p}index.html">{logo}CivicLens</a><nav><a class="active" href="{p}index.html#directory-title">Members</a><a href="{p}methodology.html">Methodology</a></nav><span class="edition">119th Congress</span></div></div>'''
def photo(slug,pre=''):
 return f'<img class="portrait" src="{pre}portraits/{photos[slug][0]}.jpg" alt="">'
def label(m):
 return f"""<span class="party {m['party'][0]}">{m['party']}</span>"""
def name(m):return m['name'].split()[-1]
def date(m):return datetime.date.fromisoformat(m['dataThrough']).strftime('%b %-d, %Y')
cards=''
for m in sorted(members,key=name):
 slug=m['slug'];person=m['name'];state=states[m['state']];stats=m['stats'];ch=m['chamber'].title()
 raw=(src/'public/members'/(slug+'.html')).read_text()
 assert photos[slug][0] in raw
 counts=''.join(f'<div><b>{stats[k]:,}</b>{title}</div>' for k,title in [('trades','Trades'),('votes','Roll calls'),('sponsored','Sponsored')])
 cards+=f'''<a class="member" href="members/{slug}.html" data-name="{name(m)}" data-trades="{stats['trades']}" data-search="{person} {state} {m['state']}" data-party="{m['party']}" data-chamber="{m['chamber']}"><div class="who">{photo(slug)}<div><h3>{person}</h3><div class="place">{state} <i>·</i> {ch}</div>{label(m)}</div></div><div class="numbers">{counts}</div><div class="through">Latest trade or vote <time>{date(m)}</time></div>{arrow}</a>'''
 head,body=raw.split('<body>',1)
 old=body[body.index('<h2 id="sec-glance"'):body.index('</main>')]
 ids=re.findall(r'<(?:h2|section)[^>]* id="sec-([\w-]+)"',old)
 labels={'glance':'Overview','receipts':'Trade timing','coherence':'Themes','money-votes':'Money & votes','timeline':'Timeline','trades':'Trades & bills','donors':'Donors','revolving':'Staff & lobbying','outside-spending':'Outside spending','peers':'Shared donors','patterns':'Patterns','cosponsor':'Co-sponsorship'}
 menu=''.join(f'<a href="#sec-{k}">{labels[k]}</a>' for k in ids)
 info=body[body.index('<div class="kv">'):body.index('<h2 id="sec-glance"')]
 district=re.search(r'State / district</div>\s*<div>([^<]+)',info)
 region=state+(' · District '+district[1].split()[-1] if district and len(district[1].split())==2 else '')
 old=old.replace('<div class="table-scroll" role="region" aria-label="Trade disclosure records"',f'<label class="finder js">{glass}<input type="search" id="find" placeholder="Filter by asset, date or holder" aria-label="Filter disclosures"><output id="found" aria-live="polite"></output></label><div class="table-scroll" role="region" aria-label="Trade disclosure records"')
 page=head.replace('</head>','<link rel="stylesheet" href="../design.css"><noscript><style>.js{display:none!important}</style></noscript></head>')+f'''<body class="profile">{nav('../')}<div class="hero banner" id="sec-identity"><div class="frame"><a class="back" href="../index.html#directory-title">← All members</a><div class="person">{photo(slug,'../')}<div><div class="overline">U.S. {ch} {'of Representatives' if ch=='House' else ''}</div><h1>{person}</h1><div class="region">{label(m)} {region}</div></div></div></div></div>
<div class="frame profilegrid"><aside><div class="stick"><strong>On this page</strong><nav id="sections" aria-label="Profile sections">{menu}</nav></div></aside><main><div class="stamp">Latest trade or vote · {date(m)}</div>{old}<details class="info"><summary>Member identifiers and portrait source</summary>{info}<a href="{photos[slug][1]}">Official portrait</a></details></main></div>
<footer>{body.split('<footer>')[1].split('</footer>')[0]}</footer><script src="../profile.js"></script></body></html>'''
 (out/'members'/(slug+'.html')).write_text(page)
(out/'index.html').write_text(f'''<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CivicLens — Congressional records</title><link rel="stylesheet" href="design.css"><noscript><style>.js{{display:none!important}}</style></noscript></head><body>{nav()}
<div class="hero"><div class="frame"><div class="overline">Congressional records</div><h1>Congress in focus</h1><p>Explore how members of Congress vote, what they trade, and who funds their campaigns.</p></div></div>
<main class="frame home"><div class="titlebar"><h2 id="directory-title">Member directory</h2><span id="count" role="status">11 members</span><div class="toggles js"><button id="cards" aria-pressed="true" aria-label="Grid view" title="Grid view">{grid}</button><button id="list" aria-pressed="false" aria-label="List view" title="List view">{rows}</button></div></div>
<form id="filters" class="js"><label>{glass}<input id="query" aria-label="Search by name or state" type="search" placeholder="Search by name or state"></label>
<select id="chamber" aria-label="Chamber"><option value="">All chambers</option><option value="house">House</option><option value="senate">Senate</option></select><select id="party" aria-label="Party"><option value="">All parties</option><option>Democrat</option><option>Republican</option></select><select id="order" aria-label="Sort members"><option value="name">Name (A–Z)</option><option value="trades">Most trades</option></select></form>
<div id="directory">{cards}</div><div hidden id="empty">No members match those filters. <button form="filters" type="reset">Clear filters</button></div><div class="explain">Counts cover available records for each member. Sponsored measures include bills and resolutions. Coverage dates vary. <a href="methodology.html">How to read the data</a></div></main>
<footer>Patterns in public records do not establish causation or statistical significance.</footer><script src="directory.js"></script></body></html>''')
