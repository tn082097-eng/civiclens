(() => {
  const boot = () => {
    const nav = document.querySelector("nav#sections");
    if (!nav) return;
    const pairs = [...nav.querySelectorAll('a[href^="#sec-"]')].flatMap(a => {
      const el = document.getElementById(decodeURIComponent(a.hash.slice(1)));
      return el && el.matches("h2, section") ? [[a, el]] : [];
    });
    if (!pairs.length) return;
    const mobile = matchMedia("(max-width: 840px)");
    const reduce = matchMedia("(prefers-reduced-motion: reduce)");
    let current = null;
    const mark = a => {
      if (a === current) return;
      current?.removeAttribute("aria-current");
      a.setAttribute("aria-current", "location");
      current = a;
      if (!mobile.matches) return;
      const n = nav.getBoundingClientRect(), r = a.getBoundingClientRect();
      nav.scrollBy({ left: r.left - n.left - (n.width - r.width) / 2, behavior: "instant" });
    };
    const spy = () => {
      const atEnd = scrollY > 0 && scrollY + innerHeight >= document.documentElement.scrollHeight - 2;
      let a = (atEnd ? pairs.at(-1) : pairs[0])[0];
      if (!atEnd) for (const [link, el] of pairs) if (el.getBoundingClientRect().top <= (mobile.matches?134:88)) a = link;
      mark(a);
    };
    addEventListener("scroll", spy, { passive: true });
    addEventListener("resize", spy, { passive: true });
    spy();
  };
  document.readyState === "loading" ? document.addEventListener("DOMContentLoaded", boot) : boot();
})();
const field=document.querySelector('#find')
if(field){
 const rows=[...document.querySelectorAll('#all-trades-panel tbody tr')].map(r=>[r,r.textContent.toLowerCase().replace(/\s+/g,' ')])
 field.oninput=()=>{let n=0;const terms=field.value.toLowerCase().trim().split(/\s+/);for(const [r,t] of rows){r.hidden=!terms.every(k=>t.includes(k));if(!r.hidden)n++}document.querySelector('#found').textContent=n+' / '+rows.length}
 field.oninput()
}
