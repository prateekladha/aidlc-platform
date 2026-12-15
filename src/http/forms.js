// Form validation for every page (injected by serveHtml). Rules are declared per page with SLV.rules({ buttonId: [[fieldId, 'rule|rule', 'Label'], …] });
// clicking that button checks its fields first: each problem is shown under its field, the first one is focused, and the
// button's own handler does not run until they are fixed. Fields that are not on screen (another tab or mode) are skipped.
// The server validates everything again — this only saves people a round trip and tells them exactly what is wrong.
window.SLV = (function () {
  var table = {};
  function test(el, rules, label) {
    var v = String(el.value == null ? '' : el.value).trim(), rs = String(rules || '').split('|');
    for (var i = 0; i < rs.length; i++) {
      var r = rs[i].split(':'), k = r[0], a = r[1];
      if (k === 'required' && !v) return label + ' is required';
      if (!v) continue;   // the other rules apply only to what was entered
      if (k === 'email' && !/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(v)) return 'Enter a valid email address';
      if (k === 'min' && v.length < Number(a)) return label + ' needs at least ' + a + ' characters';
      if (k === 'max' && v.length > Number(a)) return label + ' can be at most ' + a + ' characters';
      if (k === 'https' && !/^https:\/\/[^\s]+\.[^\s]+$/.test(v)) return 'Enter a full https:// address';
      if (k === 'url' && !/^https?:\/\/[^\s]+$/.test(v)) return 'Enter a full http(s):// address';
      if (k === 'repo' && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(v)) return 'Use owner/repository, e.g. acme/web';
      if (k === 'slug' && !/^[A-Za-z0-9][A-Za-z0-9._-]{1,98}$/.test(v)) return 'Letters, digits, dot, dash or underscore (2–99 characters)';
      if (k === 'branch' && !/^[A-Za-z0-9._\/-]{1,200}$/.test(v)) return 'Not a valid branch name';
      if (k === 'num' && !isFinite(Number(v))) return label + ' must be a number';
      if (k === 'gte' && Number(v) < Number(a)) return label + ' must be at least ' + Number(a).toLocaleString();
      if (k === 'ident' && !/^[a-z][a-z0-9_]{0,63}$/.test(v)) return 'Lower-case letters, digits and _ only, starting with a letter';
      if (k === 'nospace' && /\s/.test(v)) return label + ' cannot contain spaces';
    }
    return '';
  }
  function show(el, msg) {
    var anchor = el.closest('.setrow') || el, id = 'ferr-' + el.id, box = document.getElementById(id);
    el.classList.toggle('invalid', !!msg); if (msg) el.setAttribute('aria-invalid', 'true'); else el.removeAttribute('aria-invalid');
    if (msg) { if (!box) { box = document.createElement('div'); box.className = 'ferr'; box.id = id; box.setAttribute('role', 'alert'); anchor.insertAdjacentElement('afterend', box); } box.textContent = msg; el.setAttribute('aria-describedby', id); }
    else if (box) box.remove();
  }
  function run(list) {
    var first = null;
    for (var i = 0; i < list.length; i++) {
      var f = list[i], el = document.getElementById(f[0]);
      if (!el || el.disabled || !(el.offsetWidth || el.offsetHeight || el.getClientRects().length)) continue;   // not on screen
      var m = test(el, f[1], f[2] || 'This field'); show(el, m); if (m && !first) first = el;
      if (!el.__slv) { el.__slv = 1; (function (el, f) { var again = function () { if (el.classList.contains('invalid')) show(el, test(el, f[1], f[2] || 'This field')); }; el.addEventListener('input', again); el.addEventListener('change', again); })(el, f); }
    }
    if (first) { first.focus(); return false; }
    return true;
  }
  document.addEventListener('click', function (ev) {
    var b = ev.target && ev.target.closest && ev.target.closest('button[id]'); if (!b || !table[b.id]) return;
    if (!run(table[b.id])) { ev.preventDefault(); ev.stopImmediatePropagation(); }
  }, true);
  // Enter in a single-line field submits through the same check.
  return { rules: function (t) { for (var k in t) table[k] = t[k]; }, run: run, test: test };
})();
