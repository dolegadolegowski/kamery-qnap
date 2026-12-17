// Polish status page served at GET / (DESIGN.md section 3).
//
// The page carries no secrets itself: the token is read in the browser from
// ?token= and sent back in the X-Domofon-Token header (fetch) or ?token= (img,
// EventSource). Every dynamic value is inserted with textContent.
//
// Safety: the wicket and (with gate.confirm) the gate need a second click within 3 s, the stream
// links never show the token (masked text + „Kopiuj”), and a pairing request is approved only with
// the 6-digit code typed from the device's own screen (the page does not show the code).
//
// Hub 1.3.0: the wicket and gate buttons are shown only while state.door/gate.available is true
// (a switched-off device reads „wyłączona”, one without a control type „nie skonfigurowano”), and a
// click on an unavailable one sends nothing.

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

export function renderStatusPage({ title = 'Domofon', version = '' } = {}) {
  const t = esc(title);
  return `<!doctype html>
<html lang="pl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${t} – stan</title>
<style>
:root{--bg:#f4f5f7;--card:#fff;--fg:#1d2330;--muted:#667085;--line:#e3e6ec;--ok:#1a7f37;--warn:#b35900;--bad:#c62828;--accent:#2457c5;--btn:#2457c5;--btnfg:#fff}
@media (prefers-color-scheme: dark){:root{--bg:#11141a;--card:#1a1f28;--fg:#e7eaf0;--muted:#98a2b3;--line:#2a313d;--ok:#4cc16a;--warn:#f0a040;--bad:#ff6b6b;--accent:#7aa2ff;--btn:#3b6be0;--btnfg:#fff}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
header{display:flex;flex-wrap:wrap;gap:8px 16px;align-items:baseline;padding:16px;border-bottom:1px solid var(--line);background:var(--card)}
header h1{margin:0;font-size:20px}
header .meta{color:var(--muted);font-size:13px}
#conn{font-size:13px;font-weight:600}
main{max-width:1200px;margin:0 auto;padding:16px;display:grid;gap:16px;grid-template-columns:repeat(auto-fit,minmax(320px,1fr))}
section{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px;min-width:0}
section h2{margin:0 0 10px;font-size:15px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted)}
.wide{grid-column:1/-1}
.actions{display:flex;flex-wrap:wrap;gap:8px}
button{font:inherit;padding:9px 14px;border-radius:8px;border:0;background:var(--btn);color:var(--btnfg);cursor:pointer}
button.secondary{background:transparent;color:var(--accent);border:1px solid var(--line)}
button:disabled{opacity:.5;cursor:default}
#result{margin-top:10px;min-height:1.4em;font-weight:600}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{text-align:left;padding:5px 6px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:500}
dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 12px;margin:0;font-size:14px}
dt{color:var(--muted)}dd{margin:0;overflow-wrap:anywhere}
.ok{color:var(--ok)}.warn{color:var(--warn)}.bad{color:var(--bad)}.muted{color:var(--muted)}
pre{white-space:pre-wrap;overflow-wrap:anywhere;margin:4px 0 0;font-size:12px;color:var(--muted)}
#snap{width:100%;aspect-ratio:16/9;object-fit:contain;background:#000;border-radius:6px;display:block}
#snapnote{font-size:13px;color:var(--muted);margin-top:6px}
#events{list-style:none;margin:0;padding:0;font-size:13px;max-height:260px;overflow:auto}
#events li{padding:3px 0;border-bottom:1px solid var(--line)}
code{font-size:12px;overflow-wrap:anywhere}
button.armed{background:var(--warn)}
button.small{padding:3px 8px;font-size:12px;margin-left:6px}
input.code{width:7.5em;font:inherit;padding:6px 8px;border-radius:6px;border:1px solid var(--line);background:var(--bg);color:var(--fg);letter-spacing:.15em}
.scroll{overflow-x:auto}
td.actions{white-space:nowrap}
section.alert{border-color:var(--bad);color:var(--bad);font-weight:600}
</style>
</head>
<body>
<header>
  <h1>${t} – panel stanu</h1>
  <span class="meta">wersja ${esc(version)} · <span id="clock">–</span></span>
  <span id="conn" class="muted">łączenie…</span>
  <span id="me" class="meta"></span>
</header>
<main>
  <section id="ringwarn" class="wide alert" hidden>Uwaga: <span id="ringwarntext"></span></section>
  <section class="wide">
    <h2>Sterowanie</h2>
    <div class="actions">
      <button data-act="door" hidden>Otwórz furtkę</button>
      <button data-act="gate" hidden>Brama – otwórz / zamknij</button>
      <button data-act="ring" class="secondary">Test dzwonka</button>
      <button data-act="start" class="secondary">Uruchom mozaikę</button>
      <button data-act="stop" class="secondary">Zatrzymaj mozaikę</button>
    </div>
    <div id="result" aria-live="polite"></div>
  </section>
  <section>
    <h2>Podgląd mozaiki</h2>
    <img id="snap" alt="Podgląd mozaiki">
    <div id="snapnote">Podgląd odświeżany co 2 s.</div>
  </section>
  <section>
    <h2>Kamery</h2>
    <table><thead><tr><th>Kamera</th><th>Stan</th><th>Ostatnia klatka</th><th>Restarty</th></tr></thead><tbody id="cams"></tbody></table>
  </section>
  <section>
    <h2>Mozaika</h2>
    <dl id="mosaic"></dl>
    <div id="links" style="margin-top:10px;font-size:13px"></div>
  </section>
  <section>
    <h2>Furtka i brama</h2>
    <dl id="devices"></dl>
  </section>
  <section>
    <h2>Dzwonek i telewizor</h2>
    <dl id="ring"></dl>
  </section>
  <section>
    <h2>Wyświetlacze (aplikacje uruchamiane po dzwonku)</h2>
    <table><thead><tr><th>Wyświetlacz</th><th>Stan</th><th>Ostatnie uruchomienie</th></tr></thead><tbody id="displays"></tbody></table>
  </section>
  <section class="wide admin" hidden>
    <h2>Parowanie urządzeń</h2>
    <p class="muted" style="margin:0 0 8px;font-size:13px">Nowa aplikacja (np. na Google TV) pokazuje 6-cyfrowy kod. Przepisz kod z ekranu urządzenia i zatwierdź – bez zgodnego kodu prośba nie zostanie przyjęta.</p>
    <div class="scroll"><table><thead><tr><th>Urządzenie</th><th>Adres</th><th>Wygasa</th><th>Kod z ekranu urządzenia</th><th></th></tr></thead><tbody id="pending"></tbody></table></div>
  </section>
  <section class="wide admin" hidden>
    <h2>Klienci (tokeny dostępu)</h2>
    <div class="scroll"><table><thead><tr><th>Klient</th><th>Uprawnienia</th><th>Źródło</th><th>Ostatnio widziany</th><th>SSE</th><th></th></tr></thead><tbody id="clients"></tbody></table></div>
  </section>
  <section class="wide admin" hidden>
    <h2>Komputer (host)</h2>
    <dl id="host"></dl>
  </section>
  <section>
    <h2>Zdarzenia</h2>
    <ul id="events"><li class="muted">Brak zdarzeń.</li></ul>
  </section>
</main>
<script>
(function () {
  'use strict';
  var token = new URLSearchParams(location.search).get('token') || '';
  var q = 'token=' + encodeURIComponent(token);
  var CAM = { disabled: 'nie skonfigurowano', idle: 'zatrzymana', connecting: 'łączenie…', live: 'na żywo', stale: 'brak nowych klatek', offline: 'rozłączona' };
  var CAMCLS = { live: 'ok', connecting: 'warn', stale: 'warn', offline: 'bad', disabled: 'muted', idle: 'muted' };
  var GATE = { open: 'otwarta', closed: 'zamknięta', opening: 'otwiera się…', closing: 'zamyka się…', stopped: 'zatrzymana', unknown: 'nieznany' };
  var SRC = { stopped: 'zatrzymane', running: 'działa', connecting: 'łączenie…', error: 'błąd', 'auth-failed': 'błędne hasło lub zablokowane konto', unknown: 'nieznany' };
  var CALL = { idle: 'spoczynek', ring: 'DZWONI', onCall: 'rozmowa', oncall: 'rozmowa', unknown: 'nieznany' };
  var ERR = { busy: 'urządzenie jest zajęte', 'too-fast': 'za szybko – odczekaj 3 s', 'not-configured': 'nie skonfigurowano', disabled: 'wyłączono na serwerze', timeout: 'przekroczono czas oczekiwania', unauthorized: 'zły token', forbidden: 'brak uprawnień dla tego tokenu', 'not-found': 'nie znaleziono', 'not-pending': 'prośba nie oczekuje już na decyzję', 'config-client': 'klienta z pliku konfiguracji można usunąć tylko w config.json', 'code-mismatch': 'kod nie zgadza się z kodem urządzenia' };
  var CONFIRM_MS = 3000;
  var CONFIRM_LABEL = 'Kliknij ponownie, aby potwierdzić';
  var SCOPE = { view: 'podgląd', control: 'sterowanie', ring: 'dzwonek', admin: 'administrator' };
  var KIND = { tizen: 'Samsung Tizen', 'android-tv': 'Android / Google TV', web: 'przeglądarka', automation: 'automatyka', other: 'inne' };
  var DTYPE = { 'samsung-tizen': 'Samsung (Tizen)', 'android-adb': 'Android TV (adb)', webhook: 'webhook' };
  var lastState = null;
  var isAdmin = false;
  // buttons: allowed by the token's scopes (from /api/me) and, for the wicket and the gate, available;
  // before the first state (or while /api/state keeps failing) the wicket and the gate stay hidden
  var scopeOk = {};
  var avail = { door: false, gate: false };

  function $(id) { return document.getElementById(id); }
  function el(tag, text, cls) { var e = document.createElement(tag); if (text != null) e.textContent = String(text); if (cls) e.className = cls; return e; }
  function fmtTime(ms) { if (!ms) return '–'; var d = new Date(ms); return d.toLocaleString('pl-PL'); }
  function fmtAge(ms) { if (ms == null) return '–'; if (ms < 1000) return ms + ' ms temu'; if (ms < 120000) return Math.round(ms / 1000) + ' s temu'; return Math.round(ms / 60000) + ' min temu'; }
  function result(r) { if (!r) return '–'; return (r.ok ? 'OK' : 'BŁĄD' + (r.error ? ': ' + (ERR[r.error] || r.error) : '')) + ' · ' + fmtTime(r.at) + (r.ms != null ? ' · ' + r.ms + ' ms' : '') + (r.source ? ' · ' + r.source : ''); }
  function dl(id, rows) {
    var box = $(id); box.textContent = '';
    rows.forEach(function (r) { box.appendChild(el('dt', r[0])); var dd = el('dd', r[1], r[2]); box.appendChild(dd); });
  }
  function api(method, path, body) {
    var opt = { method: method, headers: { 'X-Domofon-Token': token } };
    if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
    return fetch(path, opt).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (j) { j.httpStatus = res.status; return j; });
    });
  }
  function render(s) {
    lastState = s;
    $('clock').textContent = 'czas serwera ' + new Date(s.now).toLocaleTimeString('pl-PL');
    var tb = $('cams'); tb.textContent = '';
    s.cameras.forEach(function (c) {
      var tr = document.createElement('tr');
      var name = el('td'); name.appendChild(el('div', c.name)); name.appendChild(el('div', c.id + ' · kafelek ' + (c.slot + 1), 'muted'));
      var st = el('td'); st.appendChild(el('span', CAM[c.state] || c.state, CAMCLS[c.state] || '')); if (c.error) st.appendChild(el('pre', c.error));
      tr.appendChild(name); tr.appendChild(st); tr.appendChild(el('td', c.state === 'disabled' || c.state === 'idle' ? '–' : fmtAge(c.lastFrameAgeMs))); tr.appendChild(el('td', c.restarts));
      tb.appendChild(tr);
    });
    var m = s.mosaic;
    dl('mosaic', [
      ['Stan', m.running ? 'działa' : 'zatrzymana', m.running ? 'ok' : 'muted'],
      ['Powód', m.reason || '–'],
      ['Tryb', m.mode === 'always' ? 'zawsze włączona' : 'na żądanie'],
      ['Start', fmtTime(m.startedAt)],
      ['Ostatni odbiorca', fmtAge(m.lastAccessAgoMs)],
      ['Obraz', m.width + '×' + m.height + ' @ ' + m.fps + ' kl/s, ' + m.encoder],
      ['Klienci TS', m.tsClients],
      ['Błąd', m.error || '–', m.error ? 'bad' : 'muted']
    ]);
    var d = s.door, g = s.gate;
    // hub 1.3.0: a control type is set, but door.enabled / gate.enabled is false
    var off = function (x) { return x.type !== 'none' && x.enabled === false; };
    dl('devices', [
      ['Furtka', d.type === 'none' ? 'nie skonfigurowano' : off(d) ? 'wyłączona' : d.label + ' (' + d.type + ')' + (d.busy ? ' – w toku…' : ''), d.type === 'none' || off(d) ? 'muted' : ''],
      ['Ostatnio', result(d.lastResult), d.lastResult ? (d.lastResult.ok ? 'ok' : 'bad') : 'muted'],
      ['Brama', g.type === 'none' ? 'nie skonfigurowano' : off(g) ? 'wyłączona' : g.label + ' (' + g.type + ', tryb ' + g.mode + ')' + (g.busy ? ' – w toku…' : ''), g.type === 'none' || off(g) ? 'muted' : ''],
      ['Stan bramy', GATE[g.state] || g.state],
      ['Ostatnio', result(g.lastResult), g.lastResult ? (g.lastResult.ok ? 'ok' : 'bad') : 'muted'],
      ['Błąd bramy', g.error || '–', g.error ? 'bad' : 'muted']
    ]);
    // no button for a wicket/gate that is not configured, switched off or not built (an older hub
    // without "available": only the type counts)
    avail.door = typeof d.available === 'boolean' ? d.available : d.type !== 'none';
    avail.gate = typeof g.available === 'boolean' ? g.available : g.type !== 'none';
    showButtons();
    // §5.8: no ring source sees the real intercom button (only webhook)
    $('ringwarntext').textContent = s.ring.warning || '';
    $('ringwarn').hidden = !s.ring.warning;
    var rows = [];
    if (s.ring.warning) rows.push(['Uwaga', s.ring.warning, 'bad']);
    rows.push(['Ostatni dzwonek', s.ring.lastRingAt ? fmtTime(s.ring.lastRingAt) + (s.ring.lastSource ? ' (' + s.ring.lastSource + ')' : '') : '–']);
    rows.push(['Przerwa', s.ring.cooldownSec + ' s']);
    s.ring.sources.forEach(function (src) {
      var st = src.lastStatus ? (CALL[src.lastStatus] ? ' · stan: ' + CALL[src.lastStatus] + ' (' + src.lastStatus + ')' : ' · status: ' + src.lastStatus) : '';
      rows.push(['Źródło ' + src.type, (SRC[src.state] || src.state) + st + (src.error ? ' · ' + src.error : ''), src.state === 'running' ? 'ok' : (src.state === 'error' || src.state === 'auth-failed' ? 'bad' : '')]);
    });
    var tv = s.tv;
    rows.push(['Telewizor', tv.host ? tv.host + (tv.reachable === true ? ' – włączony' : tv.reachable === false ? ' – wyłączony/nieosiągalny' : '') : 'nie skonfigurowano', tv.reachable ? 'ok' : 'muted']);
    rows.push(['Start aplikacji po dzwonku', tv.launchOnRing ? 'tak' : 'nie']);
    rows.push(['Ostatnie uruchomienie', tv.lastLaunch ? (tv.lastLaunch.ok ? 'OK (' + tv.lastLaunch.method + ', ' + tv.lastLaunch.ms + ' ms)' : 'BŁĄD: ' + (tv.lastLaunch.error || '')) + ' · ' + fmtTime(tv.lastLaunch.at) : '–', tv.lastLaunch ? (tv.lastLaunch.ok ? 'ok' : 'bad') : 'muted']);
    dl('ring', rows);
    renderDisplays(s.displays || []);
    if (s.clients) renderAdmin(s);
  }
  function launchText(l) {
    if (!l) return '–';
    return (l.ok ? 'OK (' + (l.method || '') + ', ' + l.ms + ' ms)' : 'BŁĄD: ' + (l.error || '')) + ' · ' + fmtTime(l.at);
  }
  function renderDisplays(list) {
    var tb = $('displays'); tb.textContent = '';
    if (!list.length) { var tr0 = document.createElement('tr'); var td0 = el('td', 'Brak skonfigurowanych wyświetlaczy.', 'muted'); td0.colSpan = 3; tr0.appendChild(td0); tb.appendChild(tr0); return; }
    list.forEach(function (d) {
      var tr = document.createElement('tr');
      var name = el('td'); name.appendChild(el('div', d.name || d.id)); name.appendChild(el('div', (DTYPE[d.type] || d.type) + (d.launchOnRing ? '' : ' · bez startu po dzwonku'), 'muted'));
      var st = el('td', d.reachable === true ? 'włączony' : d.reachable === false ? 'wyłączony/nieosiągalny' : 'nieznany', d.reachable ? 'ok' : 'muted');
      if (d.error) st.appendChild(el('pre', d.error));
      tr.appendChild(name); tr.appendChild(st); tr.appendChild(el('td', launchText(d.lastLaunch), d.lastLaunch ? (d.lastLaunch.ok ? 'ok' : 'bad') : 'muted'));
      tb.appendChild(tr);
    });
  }
  function showButtons() {
    Array.prototype.forEach.call(document.querySelectorAll('button[data-act]'), function (x) {
      var act = x.getAttribute('data-act');
      x.hidden = scopeOk[act] === false || avail[act] === false;
    });
    if (armed && armed.act && avail[armed.act] === false) disarm();
  }
  function actButton(label, cls, fn) {
    var b = el('button', label, cls); b.addEventListener('click', function () { b.disabled = true; fn().then(function () { b.disabled = false; }, function () { b.disabled = false; }); }); return b;
  }
  function adminCall(method, path, body, okText) {
    var r = $('result');
    return api(method, path, body).then(function (j) {
      if (j.ok) { r.textContent = okText; r.className = 'ok'; }
      else { r.textContent = 'Błąd: ' + (ERR[j.error] || j.error || ('HTTP ' + j.httpStatus)); r.className = 'bad'; }
      refresh();
    }).catch(function () { r.textContent = 'Błąd: brak połączenia z serwerem'; r.className = 'bad'; });
  }
  function fmtMinute(ms) { if (!ms) return '–'; return new Date(ms).toLocaleString('pl-PL', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }); }
  var adminSig = { pending: null, clients: null };
  function renderAdmin(s) {
    renderHost(s.host || {});
    var pend = (s.pairing && s.pairing.pending) || [];
    // rebuild the tables only when they change, so a button is never replaced under the pointer
    var ps = JSON.stringify(pend.map(function (p) { return [p.requestId, p.name, p.kind, p.ip, p.code]; }));
    if (ps !== adminSig.pending) { adminSig.pending = ps; renderPending(pend); }
    var cs = JSON.stringify((s.clients || []).map(function (c) { return [c.id, c.name, c.kind, c.scopes, c.source, c.sse, fmtMinute(c.lastSeenAt)]; }));
    if (cs !== adminSig.clients) { adminSig.clients = cs; renderClients(s.clients || []); }
  }
  function renderPending(pend) {
    var tb = $('pending'); tb.textContent = '';
    if (!pend.length) { var tr0 = document.createElement('tr'); var td0 = el('td', 'Brak oczekujących próśb o sparowanie.', 'muted'); td0.colSpan = 5; tr0.appendChild(td0); tb.appendChild(tr0); }
    pend.forEach(function (p) {
      var tr = document.createElement('tr');
      var name = el('td'); name.appendChild(el('div', p.name)); name.appendChild(el('div', KIND[p.kind] || p.kind, 'muted'));
      tr.appendChild(name);
      tr.appendChild(el('td', p.ip));
      tr.appendChild(el('td', fmtMinute(p.expiresAt)));
      // the code is NOT shown here: the admin types it from the device's screen
      var codeTd = el('td'); var input = document.createElement('input');
      input.className = 'code'; input.inputMode = 'numeric'; input.maxLength = 6; input.placeholder = '000000'; input.autocomplete = 'off';
      input.setAttribute('aria-label', 'Kod z ekranu urządzenia ' + p.name);
      codeTd.appendChild(input); tr.appendChild(codeTd);
      var act = el('td'); act.className = 'actions';
      act.appendChild(actButton('Zatwierdź', '', function () {
        var code = String(input.value || '').replace(/[^0-9]+/g, '');
        if (code.length !== 6) { var r = $('result'); r.textContent = 'Wpisz 6-cyfrowy kod widoczny na ekranie urządzenia „' + p.name + '”.'; r.className = 'warn'; input.focus(); return Promise.resolve(); }
        return adminCall('POST', '/api/pair/approve', { requestId: p.requestId, code: code }, 'Urządzenie „' + p.name + '” sparowane ✓');
      }));
      act.appendChild(actButton('Odrzuć', 'secondary', function () { return adminCall('POST', '/api/pair/reject', { requestId: p.requestId }, 'Prośba odrzucona'); }));
      tr.appendChild(act);
      tb.appendChild(tr);
    });
  }
  function renderClients(list) {
    var cb = $('clients'); cb.textContent = '';
    list.forEach(function (c) {
      var tr = document.createElement('tr');
      var name = el('td'); name.appendChild(el('div', c.name)); name.appendChild(el('div', c.id + ' · ' + (KIND[c.kind] || c.kind), 'muted'));
      tr.appendChild(name);
      tr.appendChild(el('td', c.scopes.map(function (x) { return SCOPE[x] || x; }).join(', ')));
      tr.appendChild(el('td', c.source === 'paired' ? 'sparowany' : 'konfiguracja'));
      tr.appendChild(el('td', fmtMinute(c.lastSeenAt)));
      tr.appendChild(el('td', c.sse));
      var act = el('td');
      if (c.source === 'paired') act.appendChild(actButton('Odwołaj', 'secondary', function () {
        if (!window.confirm('Odwołać dostęp urządzenia „' + c.name + '”? Trzeba będzie sparować je ponownie.')) return Promise.resolve();
        return adminCall('DELETE', '/api/clients/' + encodeURIComponent(c.id), undefined, 'Dostęp „' + c.name + '” odwołany');
      }));
      tr.appendChild(act);
      cb.appendChild(tr);
    });
  }
  function renderHost(h) {
    var ps = h.preventIdleSleep || {}; var md = h.mdns || {};
    var PST = { running: 'działa', restarting: 'ponowne uruchamianie…', stopped: 'zatrzymane', disabled: 'wyłączone w konfiguracji', unsupported: 'tylko macOS', unavailable: 'niedostępne' };
    var rows = [
      ['Blokada uśpienia (caffeinate)', (PST[ps.state] || ps.state || '–') + (ps.error ? ' · ' + ps.error : ''), ps.state === 'running' ? 'ok' : (ps.state === 'restarting' ? 'bad' : 'muted')],
      ['Ogłoszenie mDNS (_domofon._tcp)', (PST[md.state] || md.state || '–') + (md.error ? ' · ' + md.error : ''), md.state === 'running' ? 'ok' : (md.state === 'restarting' ? 'bad' : 'muted')]
    ];
    var pa = h.portalAttach;
    if (pa) {
      var PAT = { attached: 'kontener mostka podłączony', waiting: 'czeka na Dockera', 'no-container': 'brak kontenera mostka', error: 'błąd', stopped: 'zatrzymany' };
      rows.push(['Portal Usług (portal-attach)', pa.enabled ? (PAT[pa.state] || pa.state || '–') + (pa.container ? ' · ' + pa.container : '') + (pa.error ? ' · ' + pa.error : '') : 'wyłączone w konfiguracji',
        pa.state === 'attached' ? 'ok' : (pa.state === 'error' ? 'bad' : 'muted')]);
    }
    dl('host', rows);
  }
  function addEvent(text, cls) {
    var ul = $('events');
    if (ul.firstChild && ul.firstChild.className === 'muted') ul.textContent = '';
    ul.insertBefore(el('li', new Date().toLocaleTimeString('pl-PL') + ' – ' + text, cls), ul.firstChild);
    while (ul.childNodes.length > 30) ul.removeChild(ul.lastChild);
  }
  function refresh() {
    api('GET', '/api/state').then(function (s) {
      if (s.httpStatus === 200) { render(s); $('conn').textContent = 'połączono'; $('conn').className = 'ok'; }
      else { $('conn').textContent = s.httpStatus === 401 ? 'zły token' : 'błąd ' + s.httpStatus; $('conn').className = 'bad'; }
    }).catch(function () { $('conn').textContent = 'brak połączenia z serwerem'; $('conn').className = 'bad'; });
  }
  function snap() {
    if (document.visibilityState !== 'visible') return;
    var img = new Image();
    img.onload = function () { $('snap').src = img.src; $('snapnote').textContent = 'Podgląd z ' + new Date().toLocaleTimeString('pl-PL') + ' (odświeżany co 2 s).'; };
    img.onerror = function () { $('snapnote').textContent = 'Podgląd niedostępny – mozaika się uruchamia albo wystąpił błąd.'; };
    img.src = '/api/snapshot.jpg?' + q + '&t=' + Date.now();
  }
  var ACT = {
    door: ['POST', '/api/door/open', 'Otwieram furtkę…', 'Furtka otwarta ✓'],
    gate: ['POST', '/api/gate/toggle', 'Wysyłam polecenie do bramy…', 'Polecenie wysłane do bramy ✓'],
    ring: ['POST', '/api/ring', 'Symuluję dzwonek…', 'Dzwonek przyjęty ✓'],
    start: ['POST', '/api/mosaic/start', 'Uruchamiam mozaikę…', 'Mozaika uruchomiona ✓'],
    stop: ['POST', '/api/mosaic/stop', 'Zatrzymuję mozaikę…', 'Mozaika zatrzymana ✓']
  };
  // the wicket always, and the gate when gate.confirm is on, need a second click within 3 s
  function needsConfirm(act) {
    if (act === 'door') return true;
    if (act === 'gate') return !lastState || !lastState.gate || lastState.gate.confirm !== false;
    return false;
  }
  var armed = { act: null, at: 0, timer: null, btn: null, label: '' };
  function disarm() {
    if (armed.timer) clearTimeout(armed.timer);
    if (armed.btn) { armed.btn.textContent = armed.label; armed.btn.classList.remove('armed'); }
    armed = { act: null, at: 0, timer: null, btn: null, label: '' };
  }
  Array.prototype.forEach.call(document.querySelectorAll('button[data-act]'), function (b) {
    b.addEventListener('click', function () {
      var act = b.getAttribute('data-act');
      var a = ACT[act]; var r = $('result');
      // a wicket/gate that is not available is never sent anything (the button is hidden as well)
      if (avail[act] === false) {
        disarm();
        r.textContent = (act === 'door' ? 'Furtka' : 'Brama') + ' – niedostępna (wyłączona lub nie skonfigurowano)'; r.className = 'warn';
        return;
      }
      if (needsConfirm(act)) {
        var t = Date.now();
        if (armed.act !== act || t - armed.at > CONFIRM_MS) {
          disarm();
          armed = { act: act, at: t, btn: b, label: b.textContent, timer: setTimeout(disarm, CONFIRM_MS) };
          b.textContent = CONFIRM_LABEL; b.classList.add('armed');
          return;
        }
        disarm();
      }
      b.disabled = true; r.textContent = a[2]; r.className = '';
      api(a[0], a[1], {}).then(function (j) {
        if (j.ok && j.accepted === false) { r.textContent = 'Dzwonek zignorowany (przerwa między dzwonkami).'; r.className = 'warn'; }
        else if (j.ok) { r.textContent = a[3] + (j.ms != null ? ' (' + j.ms + ' ms)' : ''); r.className = 'ok'; }
        else { r.textContent = 'Błąd: ' + (ERR[j.error] || j.error || ('HTTP ' + j.httpStatus)); r.className = 'bad'; }
        refresh();
      }).catch(function () { r.textContent = 'Błąd: brak połączenia z serwerem'; r.className = 'bad'; })
        .then(function () { b.disabled = false; });
    });
  });
  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    return new Promise(function (resolve, reject) {
      var ta = document.createElement('textarea'); ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      var ok = false; try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      if (ok) resolve(); else reject(new Error('copy'));
    });
  }
  var links = $('links');
  // the token is part of the stream URL: the visible text is masked, „Kopiuj” copies the real URL
  [['HLS', 'index.m3u8'], ['MPEG-TS', 'live.ts']].forEach(function (l) {
    var real = location.origin + '/stream/' + encodeURIComponent(token) + '/' + l[1];
    var p = el('div'); p.appendChild(el('span', l[0] + ': ', 'muted'));
    var a = el('a'); a.href = real; a.appendChild(el('code', location.origin + '/stream/•••/' + l[1])); p.appendChild(a);
    var cb = el('button', 'Kopiuj', 'secondary small'); cb.type = 'button';
    cb.addEventListener('click', function () {
      copyText(real).then(function () { var r = $('result'); r.textContent = 'Adres ' + l[0] + ' skopiowany (zawiera token – nie udostępniaj go).'; r.className = 'ok'; },
        function () { var r = $('result'); r.textContent = 'Nie udało się skopiować adresu.'; r.className = 'bad'; });
    });
    p.appendChild(cb); links.appendChild(p);
  });
  if (window.EventSource) {
    var es = new EventSource('/api/events?' + q);
    es.addEventListener('state', function (e) { try { render(JSON.parse(e.data)); $('conn').textContent = 'połączono (na żywo)'; $('conn').className = 'ok'; } catch (x) {} });
    es.addEventListener('ring', function (e) { try { var d = JSON.parse(e.data); addEvent('Dzwonek (' + d.source + ')', 'warn'); } catch (x) {} });
    es.addEventListener('pair', function (e) { try { var d = JSON.parse(e.data); if (d.state === 'pending') addEvent('Prośba o sparowanie: ' + d.name + ' – przepisz kod z ekranu urządzenia', 'warn'); else addEvent('Parowanie: ' + ({ approved: 'zatwierdzone', rejected: 'odrzucone', expired: 'wygasło' }[d.state] || d.state), d.state === 'approved' ? 'ok' : 'muted'); refresh(); } catch (x) {} });
    es.addEventListener('action', function (e) { try { var d = JSON.parse(e.data); addEvent((d.kind === 'door' ? 'Furtka' : 'Brama') + ' ' + d.cmd + ': ' + (d.ok ? 'OK' : 'BŁĄD ' + (d.error || '')) + ' (' + d.source + ')', d.ok ? 'ok' : 'bad'); } catch (x) {} });
    es.onerror = function () { $('conn').textContent = 'ponowne łączenie…'; $('conn').className = 'warn'; };
  }
  api('GET', '/api/me').then(function (m) {
    if (m.httpStatus !== 200) return;
    isAdmin = m.scopes.indexOf('admin') >= 0;
    $('me').textContent = 'token: ' + m.name + ' (' + m.scopes.map(function (x) { return SCOPE[x] || x; }).join(', ') + ')';
    Array.prototype.forEach.call(document.querySelectorAll('.admin'), function (x) { x.hidden = !isAdmin; });
    var has = function (sc) { return isAdmin || m.scopes.indexOf(sc) >= 0; };
    var need = { door: 'control', gate: 'control', ring: 'ring', start: 'admin', stop: 'admin' };
    Object.keys(need).forEach(function (act) { scopeOk[act] = has(need[act]); });
    showButtons();
  }).catch(function () {});
  showButtons();
  refresh(); snap();
  setInterval(refresh, 2000);
  setInterval(snap, 2000);
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') { refresh(); snap(); } });
})();
</script>
</body>
</html>
`;
}
