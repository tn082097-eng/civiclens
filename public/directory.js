(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var dir = $('directory'), form = $('filters'), count = $('count'), empty = $('empty');
  if (!dir || !form || !window.URLSearchParams || !''.normalize) return;
  var KEYS = { q: $('query'), chamber: $('chamber'), party: $('party'), order: $('order') };
  var DEFAULT = { q: '', chamber: '', party: '', order: 'name' };
  var storeKey = 'civiclens-directory:' + location.pathname, timer = 0;
  var useStore = location.protocol === 'file:' || !(window.history && history.replaceState);
  function fold(s) { return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim(); }
  var items = Array.prototype.map.call(dir.querySelectorAll('a.member'), function (a) {
    return { el: a.closest('li') || a, text: fold(a.getAttribute('data-search')), chamber: fold(a.getAttribute('data-chamber')),
      party: fold(a.getAttribute('data-party')), name: a.getAttribute('data-name') || '', trades: parseFloat(a.getAttribute('data-trades')) || 0 };
  });
  var current = items.slice();
  function read() { var s = {}; for (var k in KEYS) s[k] = KEYS[k] ? KEYS[k].value : DEFAULT[k]; s.q = s.q.trim(); return s; }
  function write(s) {
    for (var k in KEYS) {
      var c = KEYS[k], v = s[k] == null ? DEFAULT[k] : String(s[k]).slice(0, 100);
      if (!c) continue;
      c.value = v;
      if (c.tagName === 'SELECT' && c.value !== v) c.value = DEFAULT[k];
    }
  }
  function save(s) {
    var p = new URLSearchParams();
    for (var k in DEFAULT) if (s[k] && s[k] !== DEFAULT[k]) p.set(k, s[k]);
    var qs = p.toString();
    if (!useStore) {
      try { history.replaceState(history.state, '', location.pathname + (qs ? '?' + qs : '') + location.hash); return; }
      catch (e) { useStore = true; }
    }
    try { sessionStorage.setItem(storeKey, qs); } catch (e) { /* storage blocked: state lives only in the form */ }
  }
  function flush() { if (timer) { clearTimeout(timer); timer = 0; save(read()); } }
  function apply() {
    var s = read(), terms = fold(s.q).split(/\s+/).filter(Boolean), chamber = fold(s.chamber), party = fold(s.party), shown = 0;
    items.forEach(function (it) {
      var ok = (!chamber || it.chamber === chamber) && (!party || it.party === party) &&
        terms.every(function (t) { return it.text.indexOf(t) !== -1; });
      it.el.hidden = !ok;
      if (ok) shown++;
    });
    var byName = function (a, b) { return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }); };
    var sorted = items.slice().sort(s.order === 'trades' ? function (a, b) { return b.trades - a.trades || byName(a, b); } : byName);
    if (sorted.some(function (it, i) { return it !== current[i]; })) {
      var focused = document.activeElement;
      sorted.forEach(function (it) { it.el.parentNode.appendChild(it.el); });
      current = sorted;
      if (focused && dir.contains(focused)) focused.focus();
    }
    if (count) count.textContent = shown + ' of ' + items.length + ' members';
    if (empty) empty.hidden = shown > 0;
    clearTimeout(timer);
    timer = setTimeout(flush, 250);
  }
  function restore() {
    var qs = location.search.slice(1);
    if (!qs && useStore) { try { qs = sessionStorage.getItem(storeKey) || ''; } catch (e) { qs = ''; } }
    var p = new URLSearchParams(qs), s = {};
    for (var k in DEFAULT) s[k] = p.get(k);
    write(s);
    apply();
  }
  form.addEventListener('input', apply);
  form.addEventListener('change', apply);
  form.addEventListener('submit', function (e) { e.preventDefault(); apply(); flush(); });
  form.addEventListener('reset', function () { setTimeout(function () { write(DEFAULT); apply(); flush(); }, 0); });
  window.addEventListener('pagehide', flush);
  window.addEventListener('pageshow', function (e) { if (e.persisted) restore(); });
  window.addEventListener('popstate', restore);
  restore();
})();
for(const b of document.querySelectorAll('.toggles button'))b.onclick=()=>{
 document.querySelector('#directory').classList.toggle('list',b.id==='list')
 document.querySelectorAll('.toggles button').forEach(t=>t.setAttribute('aria-pressed',String(t===b)))
}
