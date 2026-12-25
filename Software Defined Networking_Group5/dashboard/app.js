const POLL_MS = 2000;          
const SVG_NS = 'http://www.w3.org/2000/svg';

// ---------- fixed diagram layout (SVG viewBox is 1500 x 620) ------L-
const CONTROLLER = { x: 750, y: 48 };
const SWITCHES = {
  s1: { x: 550, y: 215 },
  s2: { x: 950, y: 215 },
  s3: { x: 950, y: 480 },
  s4: { x: 550, y: 480 },
};
// The 5 inter-switch cables from topo.py (ring + redundant diagonal)
const LINKS = [['s1', 's2'], ['s2', 's3'], ['s3', 's4'], ['s1', 's4'], ['s1', 's3']];

// 16 hosts: h1-h4 on s1, h5-h8 on s2, h9-h12 on s3, h13-h16 on s4
const HOSTS = {};
for (let i = 1; i <= 16; i++) {
  const sw = 's' + Math.ceil(i / 4);
  const k = (i - 1) % 4;                         // position 0..3 within its switch
  const left = sw === 's1' || sw === 's4';       // s1/s4 hosts on the left, s2/s3 on the right
  HOSTS['h' + i] = {
    name: 'h' + i,
    switch: sw,
    x: left ? 250 : 1250,
    y: SWITCHES[sw].y - 93 + k * 62,
    left: left,
    ip: '10.0.0.' + i,
    mac: '00:00:00:00:00:' + i.toString(16).padStart(2, '0'),
  };
}

// ---------- everything we know about the network ----------
const state = {
  online: false,
  topo: null,          
  stats: null,         
  seenEvents: null,    
  path: null,          
  txSamples: [],      
  rate: 0,             
};

const $ = (id) => document.getElementById(id);
// Escape text from the server before putting it into HTML
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// =========================================================
// API helpers
// =========================================================
async function api(path, method = 'GET') {
  const res = await fetch(path, { method: method, cache: 'no-store' });
  const body = await res.json();
  if (!res.ok || body.error) throw new Error(body.error || ('HTTP ' + res.status));
  return body;
}

// =========================================================
// 1. Topology diagram
// =========================================================
function svgEl(tag, attrs, parent) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const k in attrs) el.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(el);
  return el;
}

function svgText(parent, x, y, text, cls, anchor = 'middle') {
  const t = svgEl('text', { x: x, y: y, class: cls, 'text-anchor': anchor }, parent);
  t.textContent = text;
  return t;
}

function linkKey(a, b) { return [a, b].sort().join('-'); }

// Builds the whole diagram 
function drawTopology() {
  const svg = $('topology');
  svg.innerHTML = '';
  const layers = {};
  ['ctrl', 'access', 'links', 'path', 'nodes', 'labels'].forEach((n) => {
    layers[n] = svgEl('g', { id: 'layer-' + n }, svg);
  });

  // Dashed control channel
  for (const s in SWITCHES) {
    svgEl('line', { x1: CONTROLLER.x, y1: CONTROLLER.y + 30, x2: SWITCHES[s].x, y2: SWITCHES[s].y,
                    class: 'ctrl-line' }, layers.ctrl);
  }
  // "OpenFlow" tag on the controller -> s2 line
  const ofx = (CONTROLLER.x + SWITCHES.s2.x) / 2 + 12, ofy = (CONTROLLER.y + 30 + SWITCHES.s2.y) / 2 - 6;
  const of = svgEl('g', { class: 'of-label' }, layers.labels);
  svgEl('rect', { x: ofx - 42, y: ofy - 12, width: 84, height: 24, rx: 12 }, of);
  svgText(of, ofx, ofy + 4.5, 'OpenFlow', '');

  // Switch-to-switch links (green / red dashed) with a hidden "LINK DOWN" label
  LINKS.forEach(([a, b]) => {
    const A = SWITCHES[a], B = SWITCHES[b], key = linkKey(a, b);
    svgEl('line', { x1: A.x, y1: A.y, x2: B.x, y2: B.y, class: 'link unknown', id: 'link-' + key }, layers.links);
    const mx = (A.x + B.x) / 2, my = (A.y + B.y) / 2;
    const g = svgEl('g', { class: 'down-label', id: 'down-' + key }, layers.labels);
    svgEl('rect', { x: mx - 62, y: my - 16, width: 124, height: 32, rx: 16 }, g);
    svgText(g, mx, my + 5.5, 'LINK DOWN', '');
  });

  // Ryu controller box
  const c = svgEl('g', { class: 'node-ctrl', id: 'ctrl' }, layers.nodes);
  svgEl('rect', { x: CONTROLLER.x - 130, y: CONTROLLER.y - 32, width: 260, height: 64, rx: 14, class: 'body' }, c);
  // small "server" glyph on the left
  svgEl('rect', { x: CONTROLLER.x - 112, y: CONTROLLER.y - 17, width: 30, height: 14, rx: 3, class: 'glyph' }, c);
  svgEl('rect', { x: CONTROLLER.x - 112, y: CONTROLLER.y + 3, width: 30, height: 14, rx: 3, class: 'glyph' }, c);
  svgText(c, CONTROLLER.x - 68, CONTROLLER.y - 4, 'Ryu SDN Controller', 'label', 'start');
  svgText(c, CONTROLLER.x - 68, CONTROLLER.y + 16, 'OpenFlow 1.3 · REST :8080', 'sub mono', 'start');

  // Switches
  for (const s in SWITCHES) {
    const { x, y } = SWITCHES[s];
    const g = svgEl('g', { class: 'node-switch offline', id: 'sw-' + s }, layers.nodes);
    svgEl('rect', { x: x - 52, y: y - 30, width: 104, height: 60, rx: 12, class: 'body' }, g);
    // classic switch glyph: two arrows right, two arrows left
    const gx = x - 36, gy = y - 10;
    svgEl('path', { class: 'glyph', d: `M${gx} ${gy}h24m-5 -5l5 5-5 5 M${gx + 24} ${gy + 20}h-24m5 -5l-5 5 5 5` }, g);
    svgText(g, x + 18, y + 2, s.toUpperCase(), 'label');
    svgText(g, x + 18, y + 18, 'dpid ' + s.slice(1), 'dpid mono');
  }

  // Hosts (PC icons) + access links to their switch
  for (const h in HOSTS) {
    const H = HOSTS[h], S = SWITCHES[H.switch];
    svgEl('line', { x1: H.x, y1: H.y, x2: S.x, y2: S.y, class: 'access unknown', id: 'acc-' + h }, layers.access);

    const g = svgEl('g', { class: 'node-host unknown', id: 'host-' + h, tabindex: 0, role: 'button',
                           'aria-label': h + ', click to block or unblock' }, layers.nodes);
    // invisible hit area covering icon + label, so the whole host is easy to click
    svgEl('rect', { x: H.left ? H.x - 120 : H.x - 30, y: H.y - 30, width: 150, height: 56, class: 'hit' }, g);
    svgEl('rect', { x: H.x - 24, y: H.y - 22, width: 48, height: 32, rx: 5, class: 'screen' }, g);
    svgEl('rect', { x: H.x - 4, y: H.y + 10, width: 8, height: 7, class: 'stand' }, g);
    svgEl('rect', { x: H.x - 14, y: H.y + 16, width: 28, height: 4, rx: 2, class: 'stand' }, g);
    // red "blocked" badge (hidden unless .blocked)
    const ban = svgEl('g', { class: 'ban' }, g);
    svgEl('circle', { cx: H.x + 22, cy: H.y - 20, r: 11 }, ban);
    svgEl('path', { d: `M${H.x + 14.5} ${H.y - 27.5}l15 15` }, ban);
    // name + IP next to the icon (outside edge of the diagram)
    const tx = H.left ? H.x - 36 : H.x + 36, anchor = H.left ? 'end' : 'start';
    svgText(g, tx, H.y - 4, h, 'hname', anchor);
    svgText(g, tx, H.y + 15, H.ip, 'hip mono', anchor);

    g.addEventListener('click', () => toggleHost(h));
    g.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleHost(h); } });
    g.addEventListener('mouseenter', (e) => showTooltip(h, e));
    g.addEventListener('mousemove', moveTooltip);
    g.addEventListener('mouseleave', hideTooltip);
    g.addEventListener('focus', () => { const r = g.getBoundingClientRect(); showTooltip(h, { clientX: r.right, clientY: r.top }); });
    g.addEventListener('blur', hideTooltip);
  }
}

function updateTopology(topo) {
  const switchesUp = new Set(topo ? topo.switches : []);
  for (const s in SWITCHES) {
    $('sw-' + s).classList.toggle('offline', !switchesUp.has(s));
  }
  $('ctrl').classList.toggle('offline', !state.online);

  // Links: up / down / not yet discovered
  const linkState = {};
  (topo ? topo.links : []).forEach((l) => { linkState[linkKey(l.a, l.b)] = l.up ? 'up' : 'down'; });
  LINKS.forEach(([a, b]) => {
    const key = linkKey(a, b), st = linkState[key] || 'unknown';
    $('link-' + key).setAttribute('class', 'link ' + st);
    $('down-' + key).classList.toggle('show', st === 'down');
  });

  // Hosts: unknown (grey) / active (green) / blocked (red)
  const known = {};
  (topo ? topo.hosts : []).forEach((h) => { known[h.name] = h; });
  const blocked = new Set(state.stats ? state.stats.firewall.blocked_hosts : []);
  for (const h in HOSTS) {
    let st = known[h] ? 'active' : 'unknown';
    if (blocked.has(h) || (known[h] && known[h].blocked)) st = 'blocked';
    const g = $('host-' + h);
    g.classList.remove('unknown', 'active', 'blocked');
    g.classList.add(st);
    $('acc-' + h).setAttribute('class', 'access ' + st);
  }
}

// ---------- tooltip ----------
function showTooltip(h, e) {
  state.hoverHost = h;                    // remember, so a refresh can update it
  const H = HOSTS[h];
  const live = state.topo ? state.topo.hosts.find((x) => x.name === h) : null;
  const blocked = state.stats && state.stats.firewall.blocked_hosts.includes(h);
  const status = blocked ? '<span style="color:var(--red-ink)">BLOCKED</span>'
               : live ? '<span style="color:var(--green-ink)">ACTIVE</span>'
               : '<span style="color:var(--faint)">NOT DISCOVERED</span>';
  $('tooltip').innerHTML = `
    <div class="tt-title"><span>${h}</span>${status}</div>
    <dl>
      <dt>IP</dt><dd>${(live && live.ip) || H.ip}</dd>
      <dt>MAC</dt><dd>${H.mac}</dd>
      <dt>Switch</dt><dd>${live ? live.switch : H.switch}</dd>
      <dt>Port</dt><dd>${live ? live.port : '?'}</dd>
    </dl>
    <div class="tt-hint">Click to ${blocked ? 'unblock' : 'block'} this host</div>`;
  $('tooltip').classList.add('show');
  if (e) moveTooltip(e);
}
function moveTooltip(e) {
  const tt = $('tooltip');
  const x = Math.min(e.clientX + 16, window.innerWidth - tt.offsetWidth - 10);
  const y = Math.min(e.clientY + 16, window.innerHeight - tt.offsetHeight - 10);
  tt.style.left = x + 'px';
  tt.style.top = y + 'px';
}
function hideTooltip() { state.hoverHost = null; $('tooltip').classList.remove('show'); }

// =========================================================
// 2. Shortest path (Dijkstra)
// =========================================================
function nodePos(name) { return HOSTS[name] || SWITCHES[name]; }

async function showPath() {
  const src = $('pathSrc').value, dst = $('pathDst').value;
  if (src === dst) { toast('Pick two different hosts', 'bad'); return; }
  state.path = { src: src, dst: dst, hops: null };
  await refreshPath();
}

function clearPath() {
  state.path = null;
  $('layer-path').innerHTML = '';
  document.querySelectorAll('.on-path').forEach((el) => el.classList.remove('on-path'));
  $('pathResult').textContent = 'Pick two hosts to trace the route the controller installs.';
  setTag('pathTag', 'idle', '');
}

async function refreshPath() {
  if (!state.path) return;
  const { src, dst } = state.path;
  let hops;
  try {
    hops = (await api(`/path/${src}/${dst}`)).path;
  } catch (err) {
    state.path.hops = null;
    $('layer-path').innerHTML = '';
    $('pathResult').innerHTML = `<span class="path-error">${esc(err.message)}</span>`;
    setTag('pathTag', 'no path', 'bad');
    return;
  }
  const old = state.path.hops;
  if (old && old.join() === hops.join()) { renderPathInfo(hops, null); return; }  // unchanged
  state.path.hops = hops;
  drawPath(hops);
  renderPathInfo(hops, old);
  if (old) toast(`Path rerouted: ${hops.join(' → ')}`, 'ok');
}

// Draws the glowing animated line along the hops
function drawPath(hops) {
  const layer = $('layer-path');
  layer.innerHTML = '';
  document.querySelectorAll('.on-path').forEach((el) => el.classList.remove('on-path'));
  const d = hops.map((n, i) => (i ? 'L' : 'M') + nodePos(n).x + ' ' + nodePos(n).y).join(' ');
  svgEl('path', { d: d, class: 'path-glow' }, layer);
  const line = svgEl('path', { d: d, class: 'path-line', id: 'path-line' }, layer);
  svgEl('path', { d: d, class: 'path-flow' }, layer);       // white dashes show the direction
  for (let i = 0; i < 3; i++) svgEl('circle', { r: 6, class: 'packet' }, layer);
  hops.forEach((n) => {
    const el = $(HOSTS[n] ? 'host-' + n : 'sw-' + n);
    if (el) el.classList.add('on-path');
  });
  line.dataset.len = line.getTotalLength();
}

function animatePackets(time) {
  const line = $('path-line');
  if (line) {
    const len = +line.dataset.len;
    const speed = 260;                              // SVG units per second
    document.querySelectorAll('#layer-path .packet').forEach((p, i) => {
      const dist = ((time / 1000) * speed + (i * len) / 3) % len;
      const pt = line.getPointAtLength(dist);
      p.setAttribute('cx', pt.x);
      p.setAttribute('cy', pt.y);
    });
  }
  requestAnimationFrame(animatePackets);
}

function renderPathInfo(hops, oldHops) {
  const chips = hops.map((n) => `<span class="hop ${n[0]}">${n}</span>`).join('<span class="hop-sep">→</span>');
  const switchHops = hops.length - 2;
  const fw = state.stats ? state.stats.firewall : { blocked_hosts: [], blocked_pairs: [] };
  const [a, b] = [hops[0], hops[hops.length - 1]];
  const isBlocked = fw.blocked_hosts.includes(a) || fw.blocked_hosts.includes(b) ||
    fw.blocked_pairs.some((p) => p.includes(a) && p.includes(b));
  let meta = `${switchHops} switch${switchHops > 1 ? 'es' : ''}, ${hops.length - 1} hops`;
  if (oldHops) state.path.note = 'rerouted (was ' + oldHops.slice(1, -1).join(' → ') + ')';  // remember last reroute
  if (state.path.note) meta += ` · <span class="reroute">${state.path.note}</span>`;
  if (isBlocked) meta += ' · <span class="path-error">traffic dropped by firewall</span>';
  $('pathResult').innerHTML = `<div class="hops">${chips}</div><div class="path-meta">${meta}</div>`;
  setTag('pathTag', isBlocked ? 'blocked' : 'live', isBlocked ? 'bad' : 'path');
}

// =========================================================
// 3. Firewall actions
// =========================================================
async function firewall(action, ...hosts) {
  try {
    await api(`/firewall/${action}/${hosts.join('/')}`, 'POST');
    toast(`${action.replace('_', ' ')} ${hosts.join(' ↔ ')}`, action.startsWith('block') ? 'bad' : 'ok');
  } catch (err) {
    toast('Firewall error: ' + err.message, 'bad');
  }
  refreshAll();
}
function blockHost(h)   { return firewall('block_host', h); }
function unblockHost(h) { return firewall('unblock_host', h); }
function blockPair(a, b) {
  if (a === b) { toast('Pick two different hosts', 'bad'); return; }
  return firewall('block_pair', a, b);
}
function unblockPair(a, b) { return firewall('unblock_pair', a, b); }

// Clicking a host on the diagram toggles its block state
function toggleHost(h) {
  const blocked = state.stats && state.stats.firewall.blocked_hosts.includes(h);
  return blocked ? unblockHost(h) : blockHost(h);
}

function renderFirewall(fw) {
  const items = [];
  fw.blocked_hosts.forEach((h) => items.push({ kind: 'HOST', text: h, undo: () => unblockHost(h) }));
  fw.blocked_pairs.forEach(([a, b]) => items.push({ kind: 'PAIR', text: `${a} ⇄ ${b}`, undo: () => unblockPair(a, b) }));

  const list = $('fwRules');
  const sig = items.map((i) => i.kind + i.text).join();
  setTag('fwTag', items.length + (items.length === 1 ? ' rule' : ' rules'), items.length ? 'bad' : '');
  if (list.dataset.sig === sig) return;           // nothing changed, keep DOM (no flicker)
  list.dataset.sig = sig;
  list.innerHTML = '';
  if (!items.length) {
    list.innerHTML = '<li class="empty">No active firewall rules: all traffic allowed</li>';
    return;
  }
  items.forEach((it) => {
    const li = document.createElement('li');
    li.innerHTML = `<span class="rule-kind">${it.kind}</span><span class="rule-text">${it.text}</span>
      <button class="rule-x" title="Remove rule" aria-label="Remove rule ${it.text}">
        <svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>`;
    li.querySelector('button').addEventListener('click', it.undo);
    list.appendChild(li);
  });
}

// =========================================================
// 4. Stat cards, switch table, event log
// =========================================================
const fmt = (n) => (n == null ? '-' : Number(n).toLocaleString('en-US'));
function fmtBytes(b) {
  if (b == null) return '-';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return (i ? b.toFixed(1) : b) + ' ' + u[i];
}

function setKpi(id, html, level) {
  const el = $(id);
  el.innerHTML = html;
  el.parentElement.classList.remove('ok', 'warn', 'bad');
  if (level) el.parentElement.classList.add(level);
}
function setTag(id, text, level) {
  $(id).textContent = text;
  $(id).className = 'tag' + (level ? ' ' + level : '');
}

// Traffic rate in packets/second.

function updateRate(tx) {
  const now = Date.now();
  const s = state.txSamples;
  if (!s.length || s[s.length - 1].tx !== tx) s.push({ t: now, tx: tx });
  state.txSamples = s.filter((p) => now - p.t <= 15000);
  const first = state.txSamples[0], last = state.txSamples[state.txSamples.length - 1];
  if (!last || now - last.t > 8000) state.rate = 0;          // counters stopped
  else if (last.t > first.t) state.rate = (last.tx - first.tx) / ((last.t - first.t) / 1000);
}

function refreshStats(stats, topo) {
  const t = stats.totals, fw = stats.firewall;
  const linksTotal = topo ? topo.links.length : 5;
  const rules = fw.blocked_hosts.length + fw.blocked_pairs.length;
  updateRate(t.tx_packets);

  setKpi('kSwitches', `${t.switches}<small> / 4</small>`, t.switches === 4 ? 'ok' : 'bad');
  setKpi('kHosts', `${t.hosts}<small> / 16</small>`, t.hosts === 16 ? 'ok' : 'warn');
  setKpi('kLinks', `${t.links_up}<small> / ${Math.max(linksTotal, 5)}</small>`, t.links_up >= 5 ? 'ok' : 'bad');
  setKpi('kFlows', fmt(t.flows));
  setKpi('kPkts', fmt(t.tx_packets));
  setKpi('kRate', state.rate.toFixed(state.rate < 10 ? 1 : 0), 'accent');
  setKpi('kDropped', fmt(t.pkts_dropped), t.pkts_dropped > 0 ? 'bad' : '');
  setKpi('kRules', rules, rules > 0 ? 'warn' : '');

  // per-switch table
  const up = new Set(topo ? topo.switches : []);
  $('swTable').innerHTML = Object.keys(SWITCHES).map((s) => {
    const v = stats.switches[s] || {};
    const n = (x, hot) => `<td class="${!x ? 'zero' : hot ? 'hot' : ''}">${fmt(x || 0)}</td>`;
    return `<tr>
      <td class="sw-name">${s.toUpperCase()}</td>
      <td>${up.has(s) ? '<span class="badge ok">connected</span>' : '<span class="badge bad">offline</span>'}</td>
      ${n(v.flows)}${n(v.path_flows)}${n(v.fw_rules, true)}
      ${n(v.rx_packets)}${n(v.tx_packets)}
      <td>${fmtBytes(v.rx_bytes || 0)}</td><td>${fmtBytes(v.tx_bytes || 0)}</td>
    </tr>`;
  }).join('');

  renderFirewall(fw);
}

// Coloured icon per event type
const EVENT_ICONS = {
  down: '<path d="M12 4v11M6 11l6 6 6-6"/>',                       // arrow down
  up:   '<path d="M12 20V9M6 13l6-6 6 6"/>',                       // arrow up
  host: '<rect x="4" y="5" width="16" height="11" rx="2"/><path d="M9 20h6M12 16v4"/>',  // monitor
  fw:   '<path d="M12 3l8 3v6c0 4.5-3.4 8-8 9-4.6-1-8-4.5-8-9V6z"/>',  // shield
  info: '<circle cx="12" cy="12" r="8"/><path d="M12 11v5M12 8h.01"/>',
};
function eventType(text) {
  if (/firewall/i.test(text)) return 'fw';
  if (/\bDOWN\b/.test(text)) return 'down';
  if (/\bUP\b/.test(text)) return 'up';
  if (/discovered/i.test(text)) return 'host';
  return 'info';
}

function renderEvents(events) {
  const first = state.seenEvents === null;
  const seen = state.seenEvents || new Set();
  $('eventList').innerHTML = events.map((ev) => {
    const key = ev.time + ev.text;
    const isNew = !first && !seen.has(key);
    seen.add(key);
    const type = eventType(ev.text);
    const text = esc(ev.text.replace(/_/g, ' '));
    return `<li class="${isNew ? 'new' : ''}">
      <span class="ev-icon ev-${type === 'info' ? 'host' : type}"><svg viewBox="0 0 24 24">${EVENT_ICONS[type]}</svg></span>
      <span class="ev-text">${text}</span><span class="ev-time">${esc(ev.time)}</span></li>`;
  }).join('') || '<li><span class="ev-text muted">No events yet</span></li>';
  state.seenEvents = seen;
  setTag('evTag', events.length + ' events', '');
}

// =========================================================
// 5. Mininet Console (talks to the command bridge in topo.py)
// =========================================================
const MININET_URL = 'http://127.0.0.1:8081';     // bridge started by topology/topo.py
const QUICK_CMDS = ['pingall', 'ping h1 h16', 'link s1 s3 down', 'link s1 s3 up', 'dump-flows s1'];
const term = { online: null, busy: false, history: [], pos: 0 };

// Adds a block of text to the terminal and scrolls to the bottom
function termPrint(text, cls = '') {
  const line = document.createElement('span');
  line.className = cls;
  line.textContent = text + '\n';              
  $('termOut').appendChild(line);
  $('termOut').scrollTop = $('termOut').scrollHeight;
  return line;
}

function updateConsoleControls() {
  const off = !term.online || term.busy;
  $('termInput').disabled = off;
  document.querySelectorAll('#quickCmds button').forEach((b) => { b.disabled = off; });
}

function setConsoleOnline(online) {
  if (term.online === online) return;            
  term.online = online;
  setTag('consoleTag', online ? 'connected' : 'offline', online ? 'ok' : 'bad');
  termPrint(online ? 'Connected to Mininet. Type help for the allowed commands.'
                   : 'Mininet console offline - start topology/topo.py', online ? 'term-info' : 'term-err');
  updateConsoleControls();
}

// Is the bridge running? (checked every 5 s)
async function checkConsole() {
  try {
    const res = await fetch(MININET_URL + '/status', { cache: 'no-store' });
    setConsoleOnline(res.ok);
  } catch (err) {
    setConsoleOnline(false);
  }
}

// Prints command output
function termPrintOutput(text, ok) {
  if (!ok) { termPrint(text, 'term-err'); return; }
  const block = document.createElement('span');
  text.split('\n').forEach((lineText) => {
    const line = document.createElement('span');
    const m = lineText.match(/^(h\d+) -> (.*)$/);           // "h1 -> h2 X h4 ..."
    if (m) {
      line.append(m[1] + ' -> ');
      m[2].trim().split(/\s+/).forEach((word, i) => {
        const w = document.createElement('span');
        w.className = word === 'X' ? 'ping-fail' : 'ping-ok';
        w.textContent = (i ? ' ' : '') + word;
        line.appendChild(w);
      });
    } else if (lineText.startsWith('*** Results:')) {
      line.className = 'ping-res' + (/ 0% dropped/.test(lineText) ? '' : ' bad');
      line.textContent = lineText;
    } else {
      line.textContent = lineText;
    }
    block.append(line, '\n');
  });
  $('termOut').appendChild(block);
  $('termOut').scrollTop = $('termOut').scrollHeight;
}

// Big console view
function expandConsole(open) {
  document.body.classList.toggle('console-expanded', open);
  $('btnTermExpand').textContent = open ? 'Close (Esc)' : 'Expand';
  $('btnTermExpand').setAttribute('aria-expanded', open);
  $('termOut').scrollTop = $('termOut').scrollHeight;
  if (!$('termInput').disabled) $('termInput').focus();
}

// Sends one command to Mininet and prints the answer
async function runMininet(cmd) {
  cmd = cmd.trim();
  if (!cmd || term.busy || !term.online) return;
  if (term.history[term.history.length - 1] !== cmd) term.history.push(cmd);
  term.pos = term.history.length;
  if (cmd.toLowerCase() === 'pingall') expandConsole(true); 
  termPrint('mininet> ' + cmd, 'term-cmd');
  const wait = termPrint('running...', 'term-wait');
  term.busy = true;
  updateConsoleControls();
  try {
    const res = await fetch(MININET_URL + '/cmd', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cmd: cmd }),
    });
    const body = await res.json();
    wait.remove();
    termPrintOutput(body.output, body.ok);
  } catch (err) {
    wait.remove();
    termPrint('Mininet console offline - start topology/topo.py', 'term-err');
    term.online = false;
    setTag('consoleTag', 'offline', 'bad');
  }
  term.busy = false;
  updateConsoleControls();
  $('termInput').focus();
  if (cmd.startsWith('link ')) refreshAll();    
}

function initConsole() {
  QUICK_CMDS.forEach((cmd) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = cmd;
    if (cmd.endsWith(' down')) b.className = 'cmd-down';
    if (cmd.endsWith(' up')) b.className = 'cmd-up';
    b.addEventListener('click', () => runMininet(cmd));
    $('quickCmds').appendChild(b);
  });
  $('termForm').addEventListener('submit', (e) => {
    e.preventDefault();
    runMininet($('termInput').value);
    $('termInput').value = '';
  });
  // up / down arrows walk through the command history
  $('termInput').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    term.pos = e.key === 'ArrowUp' ? Math.max(0, term.pos - 1) : Math.min(term.history.length, term.pos + 1);
    $('termInput').value = term.history[term.pos] || '';
  });
  $('btnTermClear').addEventListener('click', () => { $('termOut').textContent = ''; });
  $('btnTermExpand').addEventListener('click', () => expandConsole(!document.body.classList.contains('console-expanded')));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && document.body.classList.contains('console-expanded')) expandConsole(false);
  });
  updateConsoleControls();
  checkConsole();
  setInterval(checkConsole, 5000);
}

// =========================================================
// 6. Polling loop + connection status
// =========================================================
function setOnline(online) {
  state.online = online;
  // when the controller is unreachable: grey diagram + dimmed numbers
  document.body.classList.toggle('stale', !online);
}

async function refreshAll() {
  try {
    const [topo, stats, events] = await Promise.all([api('/topology'), api('/stats'), api('/events')]);
    state.topo = topo; state.stats = stats;
    setOnline(true);
    refreshStats(stats, topo);
    updateTopology(topo);
    renderEvents(events);
    if (state.hoverHost) showTooltip(state.hoverHost);   // keep an open tooltip up to date
    await refreshPath();
  } catch (err) {
    setOnline(false);
    updateTopology(null);
  }
}

// =========================================================
// Start-up
// =========================================================
function fillHostSelects() {
  const names = Object.keys(HOSTS);
  const long = names.map((h) => `<option value="${h}">${h} · ${HOSTS[h].ip}</option>`).join('');
  const short = names.map((h) => `<option value="${h}">${h}</option>`).join('');
  ['pathSrc', 'pathDst', 'fwHost'].forEach((id) => { $(id).innerHTML = long; });
  ['fwPairA', 'fwPairB'].forEach((id) => { $(id).innerHTML = short; });
  $('pathSrc').value = 'h1'; $('pathDst').value = 'h9';     // h1 -> h9 uses the s1-s3 link: good reroute demo
  $('fwPairA').value = 'h1'; $('fwPairB').value = 'h5';
}

function init() {
  drawTopology();
  fillHostSelects();
  $('btnPath').addEventListener('click', showPath);
  $('btnClearPath').addEventListener('click', clearPath);
  $('btnBlockHost').addEventListener('click', () => blockHost($('fwHost').value));
  $('btnUnblockHost').addEventListener('click', () => unblockHost($('fwHost').value));
  $('btnBlockPair').addEventListener('click', () => blockPair($('fwPairA').value, $('fwPairB').value));
  $('btnUnblockPair').addEventListener('click', () => unblockPair($('fwPairA').value, $('fwPairB').value));
  initConsole();

  refreshAll();
  setInterval(refreshAll, POLL_MS);
  requestAnimationFrame(animatePackets);
}

// ---------- small toast notifications ----------
function toast(msg, kind = '') {
  const t = document.createElement('div');
  t.className = 'toast ' + kind;
  t.textContent = msg;
  $('toasts').appendChild(t);
  setTimeout(() => t.remove(), 3500);
}

init();
