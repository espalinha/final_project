/* =====================================================================
   Movar – navegação em AR para qualquer local mapeado (MVP / POC).
   Local de teste: prédio de apartamentos (dados mock em data/predio.json).
   Posição: QR codes colados no chão. Entre um QR e outro, o ARCore rastreia.
   Rotas com vários andares: navega um trecho (andar) por vez; na escada,
   a pessoa lê o QR do novo andar e a rota continua de lá.
   ===================================================================== */
import { AR, mountRenderer } from './src/ar.js';
import { prepareVenue, findRoute, instructionAt, fmtM } from './src/router.js';
import { project, dist, headingOf, pointAt } from './src/geo.js';
import { Scanner, Cam, parseQR, poseFromCorners, loadJsQR } from './src/qr.js';
import { drawPlan, drawNav } from './src/minimap.js';
import { draw3D, attachOrbit } from './src/view3d.js';
import { KIT, KIT_IDS, loadMapped, upsertMapped, deleteMapped, metaOf, buildVenue, simplify, slug } from './src/mapping.js';

const params = new URLSearchParams(location.search);
const DEBUG = params.has('debug');
const QR_OVERRIDE = +params.get('qr') > 0 ? +params.get('qr') / 100 : null;   // ?qr=22 → QR de 22 cm (ex.: tela do tablet)
const ARRIVE_M = 0.7, OFF_ROUTE_M = 1.5, WALK_SPEED = 0.9;
const OFF_ROUTE_MS = 2000;            // só avisa "saiu da rota" depois de 2 s fora
const NEAR_QR_M = 1.3, FAR_QR_M = 2.6; // pede para ler o QR ao chegar perto; esquece ao se afastar
const TAG_NAME = { escada: 'escada', degrau: 'degrau' };

const S = {
  venues: [], cache: {}, venue: null, dest: null, here: null, planFloor: null,
  pref: localStorage.getItem('movar.pref') || 'accessible',
  incam: params.get('incam') ? params.get('incam') !== '0' : localStorage.getItem('movar.incam') !== '0',   // padrão: ligado
  autoScan: params.get('auto') === '1',   // leitura automática o tempo todo (teste); padrão: pelo botão
  xr: false, forceCompat: params.get('modo') === 'compat',
  route: null, alt: null, leg: null,
  nav: null,                // { startT, walked, qrs:Set, pos, along, lastDraw, projOk, seg }
  view: localStorage.getItem('movar.view') || '3d', orbit: { yaw: -0.55 },
  map: null,                // modo coleta: { name, n, points, trail, origin, pending, pose, lastDraw }
  scan: { purpose: null, last: null, lastSeen: 0, scanning: false },
};

/* ------------------------------ HELPERS ----------------------------- */
const $ = s => document.querySelector(s);
const sleep = ms => new Promise(r => setTimeout(r, ms));
let currentScreen = 'screenHub';

function showScreen(id) {
  currentScreen = id || currentScreen;
  document.querySelectorAll('.screen').forEach(s => s.classList.toggle('active', s.id === id));
}
let toastTimer;
function toast(msg, ms = 2400) {
  const t = $('#toast');
  t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmtTime = s => s < 60 ? `${Math.max(5, Math.round(s / 5) * 5)} s` : `${Math.round(s / 60)} min`;
const FL = n => S.venue?.floorLabel(n) ?? `${n}º andar`;
const qrLabel = id => { const n = S.venue?.byId[id]; return n ? `${n.label || n.id} · ${FL(n.floor)} (${n.id})` : id; };
const tagText = tags => tags.map(t => TAG_NAME[t] || t).join(', ');

/* ------------------------------- DADOS ------------------------------ */
async function loadVenue(id) {
  if (S.cache[id]) return S.cache[id];
  const meta = S.venues.find(v => v.id === id);
  if (!meta || meta.status !== 'ok') return null;
  const v = prepareVenue(meta.raw ? structuredClone(meta.raw) : await (await fetch(meta.file)).json());
  v.meta = meta;
  S.cache[id] = v;
  return v;
}

/* -------------------------------- HUB ------------------------------- */
function renderPrefs() {
  document.querySelectorAll('[data-pref]').forEach(b => b.classList.toggle('on', b.dataset.pref === S.pref));
}
function setPref(p) {
  S.pref = p;
  localStorage.setItem('movar.pref', p);
  renderPrefs();
  if (currentScreen === 'screenPreview') renderPreview();
  if (currentScreen === 'screenVenue') renderVenue();
}

function renderHub() {
  $('#venueList').innerHTML = S.venues.map(v => `
    <li><button class="item" data-venue="${esc(v.id)}" ${v.status === 'ok' ? '' : 'disabled'}>
      <span class="item-icon">${v.icon || '📍'}</span>
      <span class="item-body">
        <span class="item-name">${esc(v.name)}</span><br>
        <span class="item-meta">${esc(v.desc || '')}</span><br>
        ${v.mapped ? '<span class="tag-ok" style="color:#86efac">● mapeado agora (kit K1–K8)</span>' : v.status === 'ok' ? '<span class="tag-ok">● mapeado</span>' : '<span class="tag-soon">em breve</span>'}
      </span>
      <span class="chev">›</span>
    </button></li>`).join('');
}

/* ------------------------------- LOCAL ------------------------------ */
async function openVenue(id, hereQr) {
  const v = await loadVenue(id);
  if (!v) { toast('Este local ainda não foi mapeado.'); return; }
  if (S.venue?.id !== id) { S.here = null; S.planFloor = null; }
  S.venue = v;
  if (hereQr && v.byId[hereQr]?.qr) { S.here = hereQr; S.planFloor = v.byId[hereQr].floor; }
  S.planFloor ??= v.startFloor ?? v.qrs[0]?.floor ?? v.floors[0].n;
  showScreen('screenVenue');
  renderVenue();
}

function renderVenue() {
  const v = S.venue;
  const hereFloor = S.here ? v.byId[S.here].floor : null;
  $('#venueIcon').textContent = v.meta.icon || '📍';
  $('#venueName').textContent = v.name;
  const is3d = S.view === '3d';
  document.querySelectorAll('[data-view]').forEach(b => b.classList.toggle('on', b.dataset.view === S.view));
  $('#floorTabs').classList.toggle('hidden', is3d || v.floors.length < 2);
  $('#venuePlan').classList.toggle('hidden', is3d);
  $('#venue3d').classList.toggle('hidden', !is3d);
  $('#venuePlan').style.paddingTop = v.floors.length < 2 ? '0' : '';
  $('#venueActions').classList.toggle('hidden', !v.meta.mapped);
  $('#floorTabs').innerHTML = v.floors.map(f =>
    `<button data-floor="${f.n}" class="${f.n === S.planFloor ? 'on' : ''} ${f.n === hereFloor ? 'here' : ''}">${f.n === 0 ? 'Térreo' : f.n + 'º'}</button>`).join('');

  // destinos agrupados por andar (o andar onde a pessoa está primeiro)
  const near = nearDest();
  const floors = [...new Set(v.destinations.map(d => d.floor))].sort((a, b) =>
    (a === hereFloor ? -1 : b === hereFloor ? 1 : b - a));
  $('#destList').innerHTML = floors.map(f => {
    const items = v.destinations.filter(d => d.floor === f).map(d => {
      let meta = esc(d.desc || '');
      if (S.here) {
        const r = findRoute(v, S.here, d.node, S.pref);
        meta = r ? `${fmtM(r.length)} · ~${fmtTime(r.length / WALK_SPEED)}${r.tags.length ? ' · ' + tagText(r.tags) : ''}`
          : '<span class="tag-warn">sem rota acessível</span>';
      }
      if (near?.id === d.id) meta = `<span class="tag-here">📍 Você está aqui</span> · ${meta}`;
      return `<li><button class="item ${near?.id === d.id ? 'near' : ''}" data-dest="${esc(d.id)}">
        <span class="item-icon">${d.icon || '📍'}</span>
        <span class="item-body"><span class="item-name">${esc(d.name)}</span><br><span class="item-meta">${meta}</span></span>
        <span class="chev">›</span></button></li>`;
    }).join('');
    return `<li class="dest-group ${f === hereFloor ? 'here' : ''}">${esc(FL(f))}${f === hereFloor ? ' · você está aqui' : ''}</li>${items}`;
  }).join('');
  setHereChip('#venueHere');
  requestAnimationFrame(() => (is3d ? drawVenue3D() : drawPlan($('#venuePlan'), v, { floor: S.planFloor, viewRot: 0, hereQr: S.here, user: hereUser(), nearDest: near?.id, youAreHere: true, padBottom: 46, padX: 80 })));
}

function drawVenue3D() {
  const v = S.venue;
  draw3D($('#venue3d'), v, { padBottom: 50, yaw: S.orbit.yaw, focusFloor: S.here ? v.byId[S.here].floor : S.planFloor, hereQr: S.here, user: hereUser(), nearDest: nearDest()?.id, youAreHere: true });
}
function drawPreview3D() {
  const legs = S.route?.legs || [];
  draw3D($('#preview3d'), S.venue, { yaw: S.orbit.yaw, legs, dest: S.dest, hereQr: S.here, user: hereUser(), focusFloor: legs[0]?.floor ?? S.dest.floor, labels: false });
}

// Referência do "você está aqui": o destino mais próximo do QR lido, no mesmo andar (até 2,5 m).
function nearDest() {
  const n = S.here && S.venue.byId[S.here];
  if (!n) return null;
  let best = null, bd = 2.5;
  for (const d of S.venue.destinations) {
    const m = S.venue.byId[d.node];
    if (!m || m.floor !== n.floor) continue;
    const dd = dist([n.x, n.z], [m.x, m.z]);
    if (dd < bd) { bd = dd; best = d; }
  }
  return best;
}

function hereUser() {
  const n = S.here && S.venue.byId[S.here];
  return n ? { x: n.x, z: n.z, floor: n.floor, yaw: (n.headingDeg || 0) * Math.PI / 180 } : null;
}
function setHereChip(sel) {
  const el = $(sel);
  el.classList.toggle('known', !!S.here);
  const n = S.here && S.venue.byId[S.here], near = nearDest();
  el.innerHTML = n ? `📍 Você está aqui: <b>${esc(n.label || n.id)}</b>${near ? `, ao lado do <b>${esc(near.name)}</b>` : ''} · ${esc(FL(n.floor))}`
    : '❔ Posição desconhecida: leia um QR do chão para começar';
}

/* --------------------------- PRÉVIA DA ROTA ------------------------- */
function openPreview(destId) {
  S.dest = S.venue.destinations.find(d => d.id === destId);
  showScreen('screenPreview');
  renderPreview();
}

function renderPreview() {
  const v = S.venue, d = S.dest;
  $('#pvIcon').textContent = d.icon || '📍';
  $('#pvName').textContent = `${d.name} · ${FL(d.floor)}`;
  setHereChip('#pvHere');
  const other = S.pref === 'accessible' ? 'shortest' : 'accessible';
  S.route = S.here ? findRoute(v, S.here, d.node, S.pref) : null;
  S.alt = S.here ? findRoute(v, S.here, d.node, other) : null;
  const note = $('#pvNote');
  note.className = 'note hidden';

  if (S.route) {
    const r = S.route;
    $('#pvStats').innerHTML = `
      <li><b>${fmtM(r.length)}</b>distância</li>
      <li><b>~${fmtTime(r.length / WALK_SPEED)}</b>a pé</li>
      <li><b>${r.tags.length ? '⚠️' : '♿'}</b>${r.tags.length ? tagText(r.tags) : 'sem degraus'}</li>`;
    const msgs = [];
    if (r.floorsCrossed) msgs.push(`Troca de andar pela escada: ${r.legs.map(l => FL(l.floor)).join(' → ')}. Em cada andar, leia o QR do chão para continuar.`);
    if (S.pref === 'shortest' && r.tags.length) msgs.push(`Esta rota tem ${tagText(r.tags)}.${S.alt ? ` A rota acessível tem ${fmtM(S.alt.length)}.` : ' Não há alternativa acessível.'}`);
    else if (S.pref === 'accessible' && S.alt && S.alt.length < r.length - 0.3) msgs.push(`A rota acessível é ${fmtM(r.length - S.alt.length)} mais longa, porque evita ${tagText(S.alt.tags)}.`);
    if (msgs.length) { note.className = 'note' + (r.tags.length ? '' : ' info'); note.textContent = msgs.join(' '); }
  } else if (S.here) {
    $('#pvStats').innerHTML = '';
    note.className = 'note';
    note.textContent = S.alt
      ? `Não há rota acessível até ${d.name}: o único caminho tem ${tagText(S.alt.tags)} (o prédio não tem elevador mapeado). Se você pode usar escadas, escolha "Mais curta".`
      : 'Não existe rota até este destino.';
  } else {
    $('#pvStats').innerHTML = '';
    note.className = 'note info';
    note.textContent = 'Leia o QR mais próximo para calcular a rota a partir de onde você está.';
  }
  $('#btnStart').textContent = S.here ? 'Iniciar navegação AR' : 'Ler QR e iniciar';
  $('#btnStart').disabled = !!S.here && !S.route;

  // uma planta por andar envolvido
  const legs = S.route?.legs || [];
  const floors = legs.length ? legs.map(l => l.floor) : [...new Set([S.here && v.byId[S.here].floor, d.floor].filter(f => f != null))];
  const box = $('#previewPlans');
  box.className = 'plans' + (floors.length === 1 ? ' one' : '');
  box.innerHTML = floors.map((f, i) => `<div class="map-card"><canvas class="plan" data-plan-floor="${f}"></canvas>
    <span class="floor-chip ${i === 0 && floors.length > 1 ? 'from' : i === floors.length - 1 && floors.length > 1 ? 'to' : ''}">${esc(FL(f))}</span></div>`).join('');
  requestAnimationFrame(drawPreview3D);
  requestAnimationFrame(() => box.querySelectorAll('canvas').forEach(c => {
    const f = +c.dataset.planFloor;
    drawPlan(c, v, {
      floor: f, viewRot: 0, legs, altLegs: S.alt && S.route && S.alt.length !== S.route.length ? S.alt.legs : null,
      dest: d, hereQr: S.here, user: hereUser(), padX: 80, padY: 34,
    });
  }));
}

/* ------------------------------ SCANNER ----------------------------- */
async function openScanner(purpose) {
  S.scan = { purpose, last: null, lastSeen: 0, scanning: true };
  const sc = $('#scanner');
  sc.classList.remove('hidden', 'locked');
  const nextFloor = S.leg && !S.leg.final ? S.leg.next : null;
  $('#scanTitle').textContent = purpose === 'identify'
    ? 'Aponte para um QR do Movar'
    : nextFloor != null && S.nav ? `Já no ${FL(nextFloor)}? Fique em cima do QR e aponte para o chão` : 'Fique em cima do QR e aponte o celular para o chão';
  $('#scanStatus').textContent = 'Procurando QR…';
  $('#btnScanGo').disabled = true;
  $('#btnScanGo').textContent = AR.mode === 'fallback' ? 'Atualizar posição' : 'Iniciar AR aqui';
  $('#btnScanGo').classList.toggle('hidden', purpose === 'identify');
  fillSim(purpose);
  try {
    await Scanner.open($('#scanVideo'), onScanFrame);
  } catch (e) {
    $('#scanStatus').textContent = 'Não consegui abrir a câmera (' + e.message + ').';
  }
}

function closeScanner(keepCamera) {
  S.scan.scanning = false;
  Scanner.close(keepCamera);
  $('#scanner').classList.add('hidden');
}

function onScanFrame(r) {
  const now = performance.now();
  if (!r) {
    if (S.scan.last && now - S.scan.lastSeen > 900) {
      S.scan.last = null;
      $('#scanner').classList.remove('locked');
      $('#btnScanGo').disabled = true;
      $('#scanStatus').textContent = 'Procurando QR…';
    }
    return;
  }
  const p = parseQR(r.text);
  if (!p) { $('#scanStatus').textContent = 'Este QR não é do Movar.'; return; }
  if (S.scan.purpose === 'identify') { onIdentified(p); return; }

  if (p.venue !== S.venue.id && p.venue !== S.venue.qrVenue) { $('#scanStatus').textContent = 'Este QR é de outro local.'; return; }
  const q = S.venue.byId[p.id];
  if (!q?.qr) { $('#scanStatus').textContent = `QR ${p.id} não está no mapa deste local.`; return; }
  const pose = poseFromCorners(r.corners, r.w, r.h, q, QR_OVERRIDE || S.venue.qrSizeM || 0.15);
  lockScan(q.id, pose);
  if (DEBUG) {
    $('#scanDebug').classList.remove('hidden');
    $('#scanDebug').textContent = `QR ${q.id}  lado ${pose.sidePx.toFixed(0)} px\nφ ${pose.phiDeg.toFixed(1)}°  yaw ${(pose.yaw * 180 / Math.PI).toFixed(1)}°\nfrente ${pose.offset[0].toFixed(2)} m  dir ${pose.offset[1].toFixed(2)} m\nframe ${r.w}×${r.h}`;
  }
}

function lockScan(id, pose) {
  const first = !S.scan.last;
  S.scan.last = { id, pose };
  S.scan.lastSeen = performance.now();
  $('#scanner').classList.add('locked');
  $('#btnScanGo').disabled = false;
  $('#scanStatus').textContent = `✓ ${qrLabel(id)}: mantenha o celular parado e toque abaixo`;
  if (first) navigator.vibrate?.(60);
}

async function onIdentified(p) {
  closeScanner();
  if (p.venue === KIT) {   // QR genérico: abre o local mapeado mais recente que usa esse QR
    const m = S.venues.find(v => v.mapped && v.raw.nodes.some(n => n.id === p.id));
    if (!m) { toast(`QR ${p.id} do kit: mapeie um local primeiro.`); return; }
    await openVenue(m.id, p.id);
    navigator.vibrate?.(60);
    return;
  }
  const meta = S.venues.find(v => v.id === p.venue);
  if (!meta) { toast('QR de um local desconhecido.'); return; }
  await openVenue(p.venue, p.id);   // a faixa e o mapa mostram onde você está
  navigator.vibrate?.(60);
}

function fillSim(purpose) {
  $('#simRow').classList.toggle('hidden', !DEBUG);
  if (!DEBUG) return;
  const vs = purpose === 'identify' ? Object.values(S.cache) : [S.venue];
  const opts = vs.flatMap(v => v.qrs.map(q => [`MOVAR:${v.qrVenue || v.id}:${q.id}`, `${v.name} · ${q.id} · ${v.floorLabel(q.floor)} · ${q.label || ''}`]));
  $('#simSelect').innerHTML = opts.map(([val, lb]) => `<option value="${val}">${esc(lb)}</option>`).join('');
}

function simulate() {
  const p = parseQR($('#simSelect').value);
  if (!p) return;
  if (S.scan.purpose === 'identify') { onIdentified(p); return; }
  const q = S.venue.byId[p.id];
  lockScan(q.id, { x: q.x, z: q.z, yaw: (q.headingDeg || 0) * Math.PI / 180 });
}

/* ----------------------------- NAVEGAÇÃO ---------------------------- */
// Só mexe no DOM quando o texto muda (no AR, cada mudança custa um redesenho da camada da tela).
function setText(sel, text) { const el = $(sel); if (el.textContent !== text) el.textContent = text; }

/* Reorientar: de pé, celular em pé, de frente para o caminho. O app assume que você está
   no ponto da rota mais próximo, olhando para onde a rota segue a partir dali. */
function onReorient() {
  const nav = S.nav, leg = S.leg;
  if (!nav?.hasRoute || !leg || !nav.pos) { toast('Leia um QR primeiro para o app saber onde você está.'); return; }
  const pts = leg.points, total = pts.reduce((a, p, i) => i ? a + dist(pts[i - 1], p) : 0, 0);
  if (pts.length < 2 || total < 0.2) { toast('Você já está no fim deste trecho.'); return; }
  const at = Math.min(nav.along, total - 0.05);
  const a = pointAt(pts, Math.max(0, Math.min(at, total - 0.6))), b = pointAt(pts, Math.min(total, Math.max(at, 0) + 0.6));
  const here = pointAt(pts, Math.max(0, at));
  const r = AR.reorient(here[0], here[1], headingOf(b[0] - a[0], b[1] - a[1]));
  if (r === 'celular-deitado') { toast('Levante o celular (em pé) e aponte para o caminho, depois toque de novo.'); return; }
  if (r !== 'ok') { toast('Ainda sem rastreio do AR: mexa o celular e tente de novo.'); return; }
  nav.projOk = false; nav.offSince = null;
  navigator.vibrate?.(40);
  toast('🧭 Orientação ajustada: siga as setas', 1600);
}
function onStart() {
  if (S.incam && S.xr) { beginNav(null, null); return; }   // localiza dentro do AR
  openScanner('locate');
}

function legLabel(leg) {
  if (leg.final) return '✓ ' + S.dest.name;
  return `${leg.next < leg.floor ? '↓' : '↑'} ${FL(leg.next)}`;
}

function setRouteFrom(qrId) {
  const prevIds = S.route?.ids || [];
  S.here = qrId;
  const r = findRoute(S.venue, qrId, S.dest.node, S.pref) || findRoute(S.venue, qrId, S.dest.node, 'shortest');
  const rerouted = S.nav?.hasRoute && !prevIds.includes(qrId);
  S.route = r;
  S.leg = r?.legs[0] || null;
  AR.setRoute(S.venue, S.leg, { floor: S.venue.byId[qrId].floor, final: S.leg?.final, label: S.leg ? legLabel(S.leg) : '' });
  if (S.nav) { S.nav.hasRoute = !!r; S.nav.qrs.add(qrId); S.nav.along = 0; S.nav.projOk = false; S.nav.planned ??= r?.length; }
  return rerouted;
}

async function beginNav(qrId, pose) {
  const resuming = !!S.nav;
  if (!resuming) S.nav = { startT: performance.now(), walked: 0, qrs: new Set(), pos: null, along: 0, lastDraw: 0, hasRoute: false };
  const fallbackActive = AR.mode === 'fallback';
  if (S.scan.scanning) closeScanner(fallbackActive);

  if (qrId) {
    const prevFloor = S.leg?.floor;
    const rerouted = setRouteFrom(qrId);
    AR.requestAlign(pose);
    S.nav.pos = null;
    S.nav.fix = { id: qrId, t: performance.now() };
    (S.nav.skip ||= new Set()).add(qrId);
    if (S.nav.prompt) hideQrPrompt();
    $('#hudTitle').textContent = 'Segure o celular apontado para o QR…';
    $('#hudSub').textContent = 'As setas aparecem em 1–2 s. Depois, levante o celular.';
    $('#hudIcon').textContent = '⌗';
    if (resuming && prevFloor != null && S.leg && S.leg.floor !== prevFloor) toast(`📍 ${FL(S.leg.floor)}: rota continua daqui`);
    else if (rerouted) toast('Recalculando rota…');
  } else {
    AR.setRoute(S.venue, null, {});
  }
  $('#localizing').classList.toggle('hidden', !!qrId);
  updateHudHeader();
  if (!qrId) { $('#hudTitle').textContent = 'Localizando…'; $('#hudSub').textContent = 'Aponte para um QR no chão'; $('#hudIcon').textContent = '⌗'; }

  try { await navigator.wakeLock?.request('screen'); } catch { /* ok */ }

  if (S.xr && AR.mode !== 'xr' && !fallbackActive) {
    try {
      Cam.stop();
      await sleep(120);
      const r = await AR.startXR({ overlay: $('#overlay'), incam: S.incam });
      AR.onEnd = onXRExit;
      document.body.classList.add('ar-active');
      if (S.incam && !r.incam) toast('Este celular não lê QR dentro do AR: o “Ler QR” vai sair do AR para ler');
      if (!qrId && !r.incam) { await AR.endXR(); document.body.classList.remove('ar-active'); openScanner('locate'); return; }
      if (!qrId) startArScan(10 * 60000);   // localização inicial: procura até achar
      showScreen(null);
      $('#hud').classList.remove('hidden');
      return;
    } catch (e) {
      console.warn('WebXR falhou, usando modo compatível', e);
      toast('AR indisponível: modo compatível');
    }
  }
  if (AR.mode !== 'fallback') {
    let stream = null;
    try { stream = await Cam.get(); } catch { /* sem câmera */ }
    await AR.startFallback($('#bgVideo'), stream);
  }
  showScreen(null);
  $('#hud').classList.remove('hidden');
}

function updateHudHeader() {
  $('#hudDest').textContent = `${S.dest.icon || ''} ${S.dest.name}${S.dest.floor !== S.leg?.floor ? ' · ' + FL(S.dest.floor) : ''}`;
}

function onXRExit() {
  // usuário saiu do AR pelo botão "voltar" do Android
  if (S.map) { onMapXRExit(); return; }
  document.body.classList.remove('ar-active');
  $('#hud').classList.add('hidden');
  if (S.nav) { S.nav = null; showScreen('screenPreview'); renderPreview(); toast('Navegação pausada'); }
}

/* Ler QR sem sair do AR (camera-access): procura por alguns segundos com a mira na tela. */
function startArScan(ms = 12000) {
  AR.scanNow(ms);
  $('#aimTitle').textContent = S.nav?.hasRoute ? 'Procurando QR…' : 'Leia um QR do chão para começar';
  $('#aimSub').textContent = 'Coloque o QR dentro do quadrado (a ~1 m, celular inclinado para baixo).';
  $('#localizing').classList.add('hidden');
  $('#arAim').className = 'ar-aim';
  $('#btnHudScan').textContent = '✕ Parar leitura';
  $('#btnHudScan').classList.remove('pulse');
}

function endArScan(state) {
  $('#btnHudScan').textContent = '⌗ Ler QR';
  if (state === 'timeout') {
    if (!S.nav?.hasRoute) { startArScan(10 * 60000); return; }
    toast('Não achei o QR. Chegue mais perto e aponte o celular para ele, de cima.', 2600);
  }
  if (S.nav?.hasRoute) $('#arAim').className = 'ar-aim hidden';
}

async function onHudScan() {
  if (AR.incam) {
    if (AR.scanning && S.nav?.hasRoute) { AR.stopScan(); endArScan('cancel'); return; }
    startArScan();
    return;
  }
  $('#hud').classList.add('hidden');
  if (AR.mode === 'xr') {
    await AR.endXR();
    document.body.classList.remove('ar-active');
    await sleep(300);   // dá tempo do ARCore liberar a câmera
  }
  openScanner('locate');
}

function onScanCancel() {
  closeScanner(AR.mode === 'fallback');
  if (AR.mode === 'fallback' && S.nav) { $('#hud').classList.remove('hidden'); return; }
  if (S.nav && AR.mode !== 'xr') { S.nav = null; showScreen('screenPreview'); renderPreview(); return; }
  showScreen(currentScreen);
}

async function stopNav() {
  hideQrPrompt();
  AR.stopScan();
  $('#arAim').className = 'ar-aim hidden';
  $('#btnHudScan').textContent = '⌗ Ler QR';
  $('#hud').classList.add('hidden');
  if (AR.mode === 'xr') { await AR.endXR(); document.body.classList.remove('ar-active'); }
  if (AR.mode === 'fallback') { AR.stopFallback($('#bgVideo')); Cam.stop(); }
}

async function onStop() {
  S.nav = null;
  await stopNav();
  showScreen('screenPreview');
  renderPreview();
}

// Chamado a cada frame com a pose do celular no mapa (andar do trecho atual).
function onPose(m) {
  const nav = S.nav, leg = S.leg;
  if (!nav || !leg) return;
  const p = [m.x, m.z];
  if (nav.pos) { const d = dist(nav.pos, p); if (d < 1) nav.walked += d; }
  nav.pos = p;
  let pr = nav.projOk ? project(leg.points, p, nav.along - 1.5, nav.along + 3) : null;
  if (!pr || pr.off > 2.5) pr = project(leg.points, p);
  if (leg.points.length < 2) pr = { along: 0, off: dist(p, leg.points[0]), seg: 0 };
  nav.projOk = true;
  nav.along = pr.along; nav.seg = pr.seg;
  AR.setProgress(pr.along);

  const now = performance.now();
  if (now - nav.lastDraw < 100) return;   // HUD e minimapa a 10 Hz (o AR em si continua a 60)
  nav.lastDraw = now;

  const end = leg.points[leg.points.length - 1];
  if (leg.final && dist(p, end) < ARRIVE_M) { finish(); return; }

  const remaining = Math.max(0, S.route.length - pr.along);
  const ins = instructionAt(leg, pr.along, S.dest.name, { yaw: m.yaw, floorLabel: FL, remaining });
  if (pr.off > OFF_ROUTE_M) nav.offSince ??= now; else nav.offSince = null;
  const off = nav.offSince != null && now - nav.offSince > OFF_ROUTE_MS;
  updateQrPrompt(p, leg.floor, now);
  setText('#hudIcon', off ? '!' : ins.icon);
  setText('#hudTitle', off ? 'Você saiu da rota' : ins.title);
  setText('#hudSub', off ? 'Volte para as setas, leia um QR ou toque em 🧭 Reorientar' : ins.sub);
  const cls = 'instruction' + (off ? ' off' : ins.warn || ins.stairs ? ' warn' : '');
  if ($('#hudInstr').className !== cls) $('#hudInstr').className = cls;
  if (!nav.prompt) $('#btnHudScan').classList.toggle('pulse', !!ins.stairs);
  setText('#hudRemain', `${FL(leg.floor)} · ${fmtM(remaining)} restantes`);
  // Dentro do corredor, o ponto no minimapa encaixa na rota (o ARCore oscila alguns cm).
  const snap = pr.off < 0.7 ? pointAt(leg.points, pr.along) : null;
  const user = snap ? { ...m, x: snap[0], z: snap[1] } : m;
  drawNav($('#navMap'), S.venue, { user, floor: leg.floor, leg, along: pr.along, dest: S.dest, hereQr: S.here, labels: true });

  if (DEBUG) {
    $('#debugInfo').classList.remove('hidden');
    $('#debugInfo').textContent =
      `${AR.mode}  x ${m.x.toFixed(2)} z ${m.z.toFixed(2)}\nyaw ${(m.yaw * 180 / Math.PI).toFixed(0)}°  h ${m.height.toFixed(2)} m\nchão: ${AR.floorSrc}  off ${pr.off.toFixed(2)}` +
      `\núltimo QR: ${nav.fix ? nav.fix.id + ' há ' + ((now - nav.fix.t) / 1000).toFixed(0) + ' s' : '—'}` +
      (nav.fix && S.venue.byId[nav.fix.id] ? `\nrégua: ${dist(p, [S.venue.byId[nav.fix.id].x, S.venue.byId[nav.fix.id].z]).toFixed(2)} m do ${nav.fix.id}` : '') +
      (nav.fix?.samples ? ` (${nav.fix.samples} leit., ${nav.fix.dist.toFixed(1)} m)` : '') +
      (AR.incam ? `\nincam ${AR.incamStats.frames}/${AR.incamStats.found} flip ${AR.incamStats.flip} zoom ${AR.incamStats.zoom ?? '-'} QR ${AR.incamStats.sizeM ? (AR.incamStats.sizeM * 100).toFixed(0) + ' cm' : '-'}${AR.incamStats.reject ? ' rej ' + AR.incamStats.reject : ''}` : '');
  }
}

// Leitura de QR dentro do AR (contínua). info.first = primeira leitura desta passagem pelo QR;
// as seguintes só refinam a posição (média das leituras), sem avisos.
function onQRInAR(id, info = { first: true }) {
  if (!S.nav) return;
  const nav = S.nav;
  nav.fix = { id, t: performance.now(), samples: info.samples, dist: info.dist };
  (nav.skip ||= new Set()).add(id);
  const prompted = nav.prompt?.id === id;
  if (prompted) confirmQrPrompt(id);
  if (AR.scanning) { $('#arAim').className = 'ar-aim ok'; $('#aimTitle').textContent = `✓ ${qrLabel(id)}`; $('#aimSub').textContent = 'Segure só mais um instante…'; }
  if (!info.first && nav.hasRoute) return;
  if (!AR.scanning) $('#localizing').classList.add('hidden');
  const prevFloor = S.leg?.floor;
  const known = S.here === id && S.route && nav.hasRoute && S.leg?.ids.includes(id);
  const rerouted = known ? false : setRouteFrom(id);
  nav.fix = { id, t: performance.now(), samples: info.samples, dist: info.dist };
  nav.qrs.add(id);
  updateHudHeader();
  navigator.vibrate?.(50);
  const msg = prevFloor != null && S.leg && S.leg.floor !== prevFloor ? `📍 ${FL(S.leg.floor)}: rota continua daqui`
    : rerouted ? 'Recalculando rota…' : prompted ? null : `✓ ${qrLabel(id)}: posição confirmada`;
  if (msg) toast(msg, 1500);
}

/* Aviso "QR por perto": quando a posição estimada chega perto de um QR que não foi lido
   nesta passagem, pede para apontar a câmera para ele (ou tocar em Ler QR) e confirmar. */
function updateQrPrompt(p, floor, now) {
  const nav = S.nav;
  // skip = QRs já lidos (ou ignorados) nesta passagem; voltam a valer quando você se afasta.
  nav.skip ||= new Set();
  for (const id of nav.skip) { const q = S.venue.byId[id]; if (q.floor !== floor || dist(p, [q.x, q.z]) > FAR_QR_M) nav.skip.delete(id); }
  if (nav.prompt) {
    const q = S.venue.byId[nav.prompt.id];
    if (q.floor === floor && dist(p, [q.x, q.z]) <= FAR_QR_M) return;
    nav.skip.add(q.id);   // passou sem ler: não insiste
    hideQrPrompt();
  }
  let best = null, bd = Infinity;
  for (const q of S.venue.qrs) {
    if (q.floor !== floor || nav.skip.has(q.id)) continue;
    const d = dist(p, [q.x, q.z]);
    if (d < bd) { bd = d; best = q; }
  }
  if (!best || bd > NEAR_QR_M) return;
  nav.prompt = { id: best.id, t: now };
  AR.highlightQr(best.id);
  $('#qrPromptTitle').textContent = `QR ${qrLabel(best.id)} por perto`;
  $('#qrPromptSub').textContent = AR.incam ? 'Pare perto dele, toque em “Ler QR” e aponte o celular para ele, de cima.' : 'Fique em cima dele e toque em “Ler QR” para confirmar sua posição.';
  $('#qrPrompt').className = 'qr-prompt';
  $('#qrPrompt .qp-icon').textContent = '⌗';
  $('#btnHudScan').classList.add('pulse');
  navigator.vibrate?.(30);
}

function hideQrPrompt() {
  if (S.nav) S.nav.prompt = null;
  AR.highlightQr(null);
  $('#qrPrompt').className = 'qr-prompt hidden';
  $('#btnHudScan').classList.remove('pulse');
}

function confirmQrPrompt(id) {
  AR.highlightQr(null);
  $('#btnHudScan').classList.remove('pulse');
  $('#qrPromptTitle').textContent = `✓ ${qrLabel(id)}: posição confirmada`;
  $('#qrPromptSub').textContent = 'Pode seguir as setas.';
  $('#qrPrompt').className = 'qr-prompt ok';
  $('#qrPrompt .qp-icon').textContent = '✓';
  S.nav.prompt = null;
  clearTimeout(confirmQrPrompt.tm);
  confirmQrPrompt.tm = setTimeout(() => { if (!S.nav?.prompt) $('#qrPrompt').className = 'qr-prompt hidden'; }, 1800);
}

async function finish() {
  const nav = S.nav;
  S.nav = null;
  navigator.vibrate?.([100, 60, 100]);
  await stopNav();
  const secs = (performance.now() - nav.startT) / 1000;
  $('#doneDest').textContent = `${S.dest.icon || ''} ${S.dest.name} · ${FL(S.dest.floor)} · ${S.venue.name}`;
  $('#doneStats').innerHTML = `
    <li><b>${fmtM(Math.max(nav.walked, nav.planned || 0))}</b>percorridos</li>
    <li><b>${fmtTime(secs)}</b>tempo</li>
    <li><b>${nav.qrs.size}</b>QR lidos</li>`;
  S.here = null; S.leg = null;
  showScreen('screenDone');
}

/* ---------------------------- MODO COLETA --------------------------- */
// Lê os QRs do kit andando (sem sair do AR) e monta um local novo, salvo no celular.
const NAME_SUGGESTIONS = ['Entrada', 'Porta', 'Sala', 'Corredor', 'Escada', 'Banheiro', 'Elevador', 'Saída'];
let mapCount = 4;

function initMapping() {
  $('#btnMap').onclick = () => { $('#mfCount').textContent = mapCount; showScreen('screenMapForm'); setTimeout(() => $('#mfName').focus(), 50); };
  document.querySelectorAll('[data-step]').forEach(b => b.onclick = () => {
    mapCount = Math.max(2, Math.min(8, mapCount + +b.dataset.step));
    $('#mfCount').textContent = mapCount;
  });
  $('#btnMapStart').onclick = startMapping;
  $('#btnMhMark').onclick = () => {
    const w = AR.markPose();
    if (!w) { toast('Aguardando o rastreamento do AR…'); return; }
    openNameSheet({ ...w, id: null, qrVenue: KIT });
  };
  $('#btnMhSim').onclick = () => {
    const w = AR.markPose();
    const id = KIT_IDS.find(k => !S.map.points.some(p => p.qr === k));
    if (w && id) onMapQR({ ...w, id, qrVenue: KIT, source: 'sim' });
  };
  $('#btnMhDone').onclick = () => finishMapping();
  $('#btnMhCancel').onclick = cancelMapping;
  $('#btnNsSave').onclick = savePendingPoint;
  $('#btnNsDiscard').onclick = () => { S.map.pending = null; $('#nameSheet').classList.add('hidden'); updateMapHud(); };
  $('#nsChips').innerHTML = NAME_SUGGESTIONS.map(n => `<button type="button" data-name="${n}">${n}</button>`).join('');
  $('#nsChips').onclick = e => { const b = e.target.closest('[data-name]'); if (b) $('#nsName').value = b.dataset.name; };
  $('#btnMdNav').onclick = () => openVenue(S.lastMappedId);
  $('#btnMdExport').onclick = () => exportVenue(S.lastMappedId);
  $('#btnMdHome').onclick = () => showScreen('screenHub');
  $('#btnVExport').onclick = () => exportVenue(S.venue.id);
  $('#btnVDelete').onclick = () => {
    if (!confirm(`Apagar o mapa "${S.venue.name}" deste celular?`)) return;
    deleteMapped(S.venue.id);
    S.venues = S.venues.filter(v => v.id !== S.venue.id);
    delete S.cache[S.venue.id];
    S.venue = null;
    renderHub(); showScreen('screenHub');
  };
}

async function startMapping() {
  const name = $('#mfName').value.trim();
  if (!name) { toast('Dê um nome para o local.'); $('#mfName').focus(); return; }
  if (!S.xr && !DEBUG) { toast('O modo mapeamento precisa de AR (ARCore) para medir o caminho.', 3500); return; }
  S.map = { name, n: mapCount, points: [], trail: [], origin: false, pending: null, pose: null, lastDraw: 0, venue: null };
  AR.mapping = true; AR.qrSizeM = 0.15;
  AR.setRoute({ qrs: [], qrSizeM: 0.15 }, null, {});
  try { await navigator.wakeLock?.request('screen'); } catch { /* ok */ }
  let incamOk = false;
  if (S.xr) {
    try {
      Cam.stop();
      const r = await AR.startXR({ overlay: $('#overlay'), incam: true });
      AR.onEnd = onXRExit;
      document.body.classList.add('ar-active');
      incamOk = r.incam;
    } catch (e) { toast('Não consegui abrir o AR: ' + e.message, 4000); S.map = null; AR.mapping = false; return; }
  } else {
    let stream = null;
    try { stream = await Cam.get(); } catch { /* sem câmera */ }
    await AR.startFallback($('#bgVideo'), stream);
  }
  S.map.incam = incamOk;
  if (S.xr && !incamOk) toast('Este celular não lê QR dentro do AR: fique em cima de cada QR e toque em "Marcar aqui".', 4500);
  showScreen(null);
  $('#mapHud').classList.remove('hidden');
  $('#btnMhSim').classList.toggle('hidden', !DEBUG);
  updateMapHud();
}

function mapVenueNow() {
  // local provisório com o que já foi coletado (para o minimapa e os marcadores no chão)
  if (!S.map.venue && S.map.points.length) {
    S.map.venue = prepareVenue(buildVenue({ id: 'tmp', name: S.map.name, points: S.map.points, trail: S.map.trail }));
  }
  return S.map.venue;
}

function updateMapHud() {
  const M = S.map;
  if (!M) return;
  const i = M.points.length;
  $('#mhName').textContent = `🗺️ ${M.name}`;
  $('#mhProgress').textContent = `${i} de ${M.n} pontos`;
  $('#mhChips').innerHTML = Array.from({ length: M.n }, (_, k) => {
    const p = M.points[k];
    return `<span class="${p ? 'ok' : k === i ? 'next' : ''}">${k}${p ? ' · ' + esc(p.name) : ''}</span>`;
  }).join('');
  const how = M.incam === false && S.xr ? 'fique em cima dele e toque em "Marcar aqui"' : 'aponte a câmera para ele';
  if (i === 0) {
    $('#mhIcon').textContent = '0';
    $('#mhTitle').textContent = 'Ponto 0: vá até o primeiro QR';
    $('#mhSub').textContent = `Ele vira a origem do mapa: ${how}.`;
  } else {
    const last = M.points[i - 1];
    const d = M.pose ? dist([M.pose.x, M.pose.z], [last.x, last.z]) : 0;
    $('#mhIcon').textContent = String(i);
    $('#mhTitle').textContent = `Ande até o QR do ponto ${i}`;
    $('#mhSub').textContent = `${fmtM(d)} desde "${last.name}". No próximo QR, ${how}.`;
  }
  $('#btnMhDone').disabled = i < 2;
}

// Pose do celular no referencial do mapa (só depois do ponto 0).
function onMapPose(m) {
  const M = S.map;
  M.pose = m;
  const last = M.trail[M.trail.length - 1];
  if (!last || dist(last, [m.x, m.z]) > 0.25) M.trail.push([m.x, m.z]);
  const now = performance.now();
  if (now - M.lastDraw < 80) return;
  M.lastDraw = now;
  const v = mapVenueNow();
  const trailLeg = { floor: 0, points: simplify(M.trail, 0.1), edgeTags: [] };
  if (v) drawNav($('#mapNav'), v, { user: m, floor: 0, leg: trailLeg, along: 1e9, labels: true });
  if (!M.pending) updateMapHud();
  if (DEBUG) {
    $('#mapDebug').classList.remove('hidden');
    $('#mapDebug').textContent = `x ${m.x.toFixed(2)} z ${m.z.toFixed(2)} yaw ${(m.yaw * 180 / Math.PI).toFixed(0)}°\nrastro ${M.trail.length} · chão ${AR.floorSrc}` + (AR.incam ? `\nincam ${AR.incamStats.frames}/${AR.incamStats.found}` : '');
  }
}

// QR visto dentro do AR (coordenadas do AR) → abre a folha para nomear o ponto.
let lastKitWarn = 0;
function onMapQR(info) {
  const M = S.map;
  if (!M || M.pending) return;
  if (info.qrVenue !== KIT) {
    if (performance.now() - lastKitWarn > 3000) { lastKitWarn = performance.now(); toast('Use os QRs do kit (K1–K8) para mapear.'); }
    return;
  }
  const used = M.points.findIndex(p => p.qr === info.id);
  if (used >= 0) {
    if (used !== M.points.length - 1 && performance.now() - lastKitWarn > 3000) { lastKitWarn = performance.now(); toast(`${info.id} já é o ponto ${used} (${M.points[used].name}).`); }
    return;
  }
  openNameSheet(info);
}

function openNameSheet(info) {
  const M = S.map;
  const i = M.points.length;
  if (i >= M.n) { toast('Todos os pontos já foram marcados: toque em Concluir.'); return; }
  let pose;
  if (!M.origin) pose = { x: 0, z: 0, headingDeg: 0 };
  else {
    const [x, z] = AR.toMap(info.x, info.z);
    pose = { x, z, headingDeg: ((info.heading - AR.alpha) * 180 / Math.PI + 540) % 360 - 180 };
  }
  M.pending = { ...pose, world: info, qr: info.id };
  navigator.vibrate?.(60);
  const free = KIT_IDS.filter(k => !M.points.some(p => p.qr === k));
  $('#nsQrRow').classList.toggle('hidden', !!info.id);
  $('#nsQr').innerHTML = free.map(k => `<option>${k}</option>`).join('');
  $('#nsTag').textContent = info.id ? `QR ${info.id} lido ✓` : 'Marcação manual';
  $('#nsTitle').textContent = `Ponto ${i}`;
  $('#nsSub').textContent = i === 0 ? 'Ponto zero: a origem do mapa. A seta do QR define a "frente".'
    : `A ${fmtM(dist([pose.x, pose.z], [M.points[i - 1].x, M.points[i - 1].z]))} do ponto ${i - 1} (${M.points[i - 1].name}).`;
  $('#nsName').value = '';
  $('#nsName').placeholder = i === 0 ? 'Ex.: Entrada' : `Ex.: Sala ${i}`;
  $('#nameSheet').classList.remove('hidden');
}

function savePendingPoint() {
  const M = S.map, P = M.pending;
  if (!P) return;
  const i = M.points.length;
  const qr = P.qr || $('#nsQr').value;
  if (!M.origin) {
    AR.setOrigin(P.world.x, P.world.z, P.world.heading);   // ponto 0 = (0, 0), seta do QR = -z
    M.origin = true;
    M.trail = [];
  }
  M.trail.push([P.x, P.z]);
  M.points.push({ qr, name: $('#nsName').value.trim() || (i === 0 ? 'Ponto 0' : `Ponto ${i}`), x: P.x, z: P.z, headingDeg: P.headingDeg, trailIdx: M.trail.length - 1 });
  M.pending = null;
  M.venue = null;
  $('#nameSheet').classList.add('hidden');
  const v = mapVenueNow();
  AR.setRoute(v, null, { floor: 0 });
  toast(`✓ Ponto ${i}: ${M.points[i].name} (${qr})`, 1600);
  updateMapHud();
  if (M.points.length >= M.n) finishMapping();
}

async function stopMappingAR() {
  $('#mapHud').classList.add('hidden');
  $('#nameSheet').classList.add('hidden');
  AR.mapping = false;
  if (AR.mode === 'xr') { await AR.endXR(); document.body.classList.remove('ar-active'); }
  if (AR.mode === 'fallback') { AR.stopFallback($('#bgVideo')); Cam.stop(); }
}

async function finishMapping() {
  const M = S.map;
  if (!M || M.points.length < 2) { toast('Marque pelo menos 2 pontos.'); return; }
  const raw = buildVenue({ id: `m-${slug(M.name)}-${Date.now().toString(36)}`, name: M.name, points: M.points, trail: M.trail });
  upsertMapped(raw);
  S.venues = [metaOf(raw), ...S.venues.filter(v => v.id !== raw.id)];
  S.lastMappedId = raw.id;
  S.map = null;
  await stopMappingAR();
  renderHub();
  const v = await loadVenue(raw.id);
  $('#mdTitle').textContent = `${raw.name} · ${raw.destinations.length} pontos · salvo neste celular`;
  const pts = M.points;
  $('#mdPoints').innerHTML = pts.map((p, i) => `<li><span class="n">${i}</span><b>${esc(p.name)}</b> <span class="muted">· ${p.qr}</span>
    <span class="d">${i ? '+' + fmtM(dist([p.x, p.z], [pts[i - 1].x, pts[i - 1].z])) : 'origem'}</span></li>`).join('');
  showScreen('screenMapDone');
  requestAnimationFrame(() => drawPlan($('#mdPlan'), v, { floor: 0, viewRot: 0, padX: 70, padY: 30 }));
}

async function cancelMapping() {
  if (S.map?.points.length && !confirm('Descartar os pontos marcados?')) return;
  S.map = null;
  await stopMappingAR();
  showScreen('screenMapForm');
}

function onMapXRExit() {
  document.body.classList.remove('ar-active');
  if (S.map?.points.length >= 2) { finishMapping(); return; }
  S.map = null; AR.mapping = false;
  $('#mapHud').classList.add('hidden'); $('#nameSheet').classList.add('hidden');
  showScreen('screenMapForm');
  toast('Mapeamento interrompido');
}

function exportVenue(id) {
  const raw = loadMapped().find(v => v.id === id);
  if (!raw) return;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(raw, null, 2)], { type: 'application/json' }));
  a.download = `${raw.id}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/* ------------------------------- INIT ------------------------------- */
async function init() {
  mountRenderer($('#overlay'));
  AR.debug = DEBUG;
  AR.qrOverride = QR_OVERRIDE;
  AR.onPose = m => (S.map ? onMapPose(m) : onPose(m));
  AR.onQR = onQRInAR;
  AR.onScanState = endArScan;
  AR.autoScan = S.autoScan;
  AR.onQRWorld = onMapQR;
  $('#overlay').addEventListener('beforexrselect', e => e.preventDefault());

  renderPrefs();
  $('#optIncam').checked = S.incam;
  $('#optIncam').onchange = e => { S.incam = e.target.checked; localStorage.setItem('movar.incam', S.incam ? '1' : '0'); };

  document.addEventListener('click', e => {
    const pref = e.target.closest('[data-pref]'); if (pref) return setPref(pref.dataset.pref);
    const ven = e.target.closest('[data-venue]'); if (ven) return openVenue(ven.dataset.venue);
    const dst = e.target.closest('[data-dest]'); if (dst) return openPreview(dst.dataset.dest);
    const fl = e.target.closest('[data-floor]'); if (fl) { S.planFloor = +fl.dataset.floor; return renderVenue(); }
    const vw = e.target.closest('[data-view]'); if (vw) { S.view = vw.dataset.view; localStorage.setItem('movar.view', S.view); return renderVenue(); }
    const back = e.target.closest('[data-back]');
    if (back) { if (back.dataset.back === 'screenVenue') openVenue(S.venue.id); else showScreen(back.dataset.back); }
  });
  attachOrbit($('#venue3d'), S.orbit, drawVenue3D);
  attachOrbit($('#preview3d'), S.orbit, drawPreview3D);
  $('#btnHubScan').onclick = () => openScanner('identify');
  initMapping();
  $('#btnStart').onclick = onStart;
  $('#btnReorient').onclick = onReorient;
  $('#btnScanGo').onclick = () => { const l = S.scan.last; if (l) beginNav(l.id, l.pose); };
  $('#btnScanCancel').onclick = onScanCancel;
  $('#btnSim').onclick = simulate;
  $('#btnHudScan').onclick = onHudScan;
  $('#btnStop').onclick = onStop;
  $('#btnNewRoute').onclick = () => openVenue(S.venue.id);
  $('#btnHome').onclick = () => showScreen('screenHub');
  // modo compatível: tocar na instrução alinha a direção com a rota
  $('#hudInstr').addEventListener('click', () => {
    if (AR.mode !== 'fallback' || !S.nav?.pos || !S.leg || S.leg.points.length < 2) return;
    const i = Math.min(S.nav.seg || 0, S.leg.points.length - 2);
    const a = S.leg.points[i], b = S.leg.points[i + 1];
    AR.recenter({ x: S.nav.pos[0], z: S.nav.pos[1], yaw: headingOf(b[0] - a[0], b[1] - a[1]) });
    toast('Direção alinhada com a rota ↑');
  });

  try {
    S.venues = [...loadMapped().map(metaOf), ...await (await fetch('data/venues.json')).json()];
    await Promise.all(S.venues.filter(v => v.status === 'ok').map(v => loadVenue(v.id)));
  } catch (e) { toast('Erro ao carregar os locais: ' + e.message, 5000); }
  renderHub();
  const demoVenue = Object.values(S.cache).find(v => v.demo);
  if (demoVenue) {
    const dm = demoVenue.demo;
    $('#btnDemo').classList.remove('hidden');
    $('#btnDemo').innerHTML = `🎬<div>Rota demo: ${esc(dm.label)}<span>${esc(demoVenue.name)} · começa no QR ${esc(dm.from)}</span></div>`;
    $('#btnDemo').onclick = async () => { await openVenue(demoVenue.id, dm.from); openPreview(dm.to); };
  }

  S.xr = !S.forceCompat && await AR.isXRSupported();
  $('#arSupport').textContent = S.xr ? 'AR ✓' : 'modo compatível';
  $('#arSupport').title = S.xr ? 'WebXR + ARCore disponível' : 'Sem WebXR: câmera + giroscópio';
  loadJsQR().catch(() => {});
}

init();
