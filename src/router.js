/* Rotas no grafo do local: andares, Dijkstra, perfis e instruções curva a curva. */
import { dist, headingOf, wrapPi, polyLength } from './geo.js';

export const PROFILES = {
  accessible: { label: '♿ Acessível', avoid: ['escada', 'degrau'] },
  shortest: { label: '⚡ Mais curto', avoid: [] },
};
export const TAG_LABEL = { escada: 'escada', degrau: 'degrau' };
const STAIR_LEN = 6;   // metros "andados" num lance de escada entre andares

/* Um "layout" descrito uma vez é repetido em cada andar listado.
   Ids dos nós repetidos: "<andar>-<id>" (ex.: "3-Q1"). */
function expand(raw) {
  const f0 = raw.defaultFloor ?? 0;
  const v = {
    ...raw,
    nodes: (raw.nodes || []).map(n => ({ floor: f0, ...n })),
    edges: [...(raw.edges || [])],
    destinations: (raw.destinations || []).map(d => ({ ...d })),
    walls: (raw.walls || []).map(w => (Array.isArray(w) ? { floor: f0, pts: w } : w)),
    areas: (raw.areas || []).map(a => ({ floor: f0, ...a })),
    floors: raw.floors || [{ n: f0, label: '' }],
  };
  const L = raw.layout;
  if (L) {
    for (const fl of v.floors.filter(f => L.floors.includes(f.n))) {
      const f = fl.n, id = loc => `${f}-${loc}`;
      L.nodes.forEach(n => v.nodes.push({ ...n, id: id(n.id), floor: f, local: n.id }));
      L.edges.forEach(e => v.edges.push({ ...e, a: id(e.a), b: id(e.b) }));
      (L.walls || []).forEach(w => v.walls.push({ floor: f, pts: w }));
      (L.areas || []).forEach(a => {
        const apt = a.apt != null ? fl.apts?.[a.apt] : '';
        if (apt !== undefined) v.areas.push({ ...a, floor: f, name: a.name.replace('{apt}', apt) });
      });
      (L.destinations || []).forEach(d => {
        const apt = d.apt != null ? fl.apts?.[d.apt] : '';
        if (apt === undefined) return;
        v.destinations.push({ ...d, id: id(d.id), node: id(d.node), name: d.name.replace('{apt}', apt), desc: (d.desc || '').replace('{apt}', apt) });
      });
    }
    const has = new Set(v.nodes.map(n => n.id));
    for (const s of L.stairs || []) for (const fl of v.floors) {
      const a = `${fl.n}-${s.from}`, b = `${fl.n + 1}-${s.to}`;
      if (has.has(a) && has.has(b)) v.edges.push({ a, b, tags: s.tags || ['escada'], lenM: s.lenM ?? STAIR_LEN });
    }
  }
  return v;
}

export function prepareVenue(raw) {
  const v = expand(raw);
  v.byId = Object.fromEntries(v.nodes.map(n => [n.id, n]));
  v.qrs = v.nodes.filter(n => n.qr);
  v.destinations.forEach(d => { d.floor = v.byId[d.node]?.floor ?? 0; });
  v.floorLabel = n => v.floors.find(f => f.n === n)?.label || `${n}º andar`;
  v.adj = {};
  for (const n of v.nodes) v.adj[n.id] = [];
  for (const e of v.edges) {
    const A = v.byId[e.a], B = v.byId[e.b];
    if (!A || !B) { console.warn('aresta com nó inexistente', e); continue; }
    const w = A.floor !== B.floor ? (e.lenM ?? STAIR_LEN) : dist([A.x, A.z], [B.x, B.z]);
    const tags = e.tags || [];
    v.adj[e.a].push({ to: e.b, w, tags });
    if (!e.oneway) v.adj[e.b].push({ to: e.a, w, tags });
  }
  return v;
}

export function findRoute(v, fromId, toId, profile = 'accessible') {
  const avoid = new Set(PROFILES[profile]?.avoid || []);
  const D = { [fromId]: 0 }, prev = {}, done = new Set();
  const open = [fromId];
  while (open.length) {
    open.sort((a, b) => D[a] - D[b]);
    const u = open.shift();
    if (done.has(u)) continue;
    done.add(u);
    if (u === toId) break;
    for (const e of v.adj[u] || []) {
      if (e.tags.some(t => avoid.has(t))) continue;
      const nd = D[u] + e.w;
      if (D[e.to] === undefined || nd < D[e.to]) { D[e.to] = nd; prev[e.to] = { u, tags: e.tags }; open.push(e.to); }
    }
  }
  if (D[toId] === undefined) return null;

  const ids = [toId], edgeTags = [];
  while (ids[0] !== fromId) { const p = prev[ids[0]]; edgeTags.unshift(p.tags); ids.unshift(p.u); }

  // Divide em trechos por andar (a troca de andar é sempre por uma aresta de escada).
  const legs = [];
  let cur = null;
  ids.forEach((id, i) => {
    const n = v.byId[id];
    if (!cur || cur.floor !== n.floor) {
      if (cur) cur.next = n.floor;
      cur = { floor: n.floor, ids: [], points: [], edgeTags: [] };
      legs.push(cur);
    } else cur.edgeTags.push(edgeTags[i - 1]);
    cur.ids.push(id);
    cur.points.push([n.x, n.z]);
  });
  legs.forEach((L, k) => {
    L.length = polyLength(L.points);
    L.final = k === legs.length - 1;
    L.maneuvers = maneuvers(L.points, L.edgeTags, L.floor, L.next);
  });
  const tags = [...new Set(edgeTags.flat())];
  return { profile, from: fromId, to: toId, ids, legs, tags, length: D[toId], floorsCrossed: legs.length - 1 };
}

// Curvas (> 30°), pontos de atenção (degrau) e o fim do trecho (chegada ou escada).
export function maneuvers(points, edgeTags = [], floor = 0, nextFloor = null) {
  const out = [];
  let acc = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i], b = points[i + 1];
    if (edgeTags[i]?.length) out.push({ type: 'warn', at: acc, tags: edgeTags[i] });
    acc += dist(a, b);
    if (i < points.length - 2) {
      const c = points[i + 2];
      const h1 = headingOf(b[0] - a[0], b[1] - a[1]), h2 = headingOf(c[0] - b[0], c[1] - b[1]);
      const d = wrapPi(h2 - h1);
      if (Math.abs(d) > Math.PI / 6) out.push({ type: d > 0 ? 'left' : 'right', at: acc, hOut: h2, sharp: Math.abs(d) > 2.2 });
    }
  }
  if (nextFloor == null) out.push({ type: 'arrive', at: acc });
  else out.push({ type: 'stairs', at: acc, toFloor: nextFloor, dir: nextFloor < floor ? 'down' : 'up' });
  return out;
}

export function fmtM(m) {
  return m < 10 ? m.toFixed(1).replace('.', ',') + ' m' : Math.round(m) + ' m';
}

const TURN = { left: 'vire à esquerda', right: 'vire à direita' };
const ICON = { left: '↰', right: '↱', arrive: '◎', straight: '↑', down: '⤓', up: '⤒' };
const cap = s => s[0].toUpperCase() + s.slice(1);

/* Instrução para quem está a `along` metros do início do trecho `leg`.
   yaw (opcional): perto de uma curva, só avança depois que a pessoa virou.
   remaining: metros que faltam no total (inclui outros andares). */
export function instructionAt(leg, along, destName, { yaw, floorLabel = n => `${n}º andar`, remaining } = {}) {
  const pending = yaw == null ? null : leg.maneuvers.find(m =>
    (m.type === 'left' || m.type === 'right') && m.at > along - 1.2 && m.at <= along + 0.4 &&
    Math.abs(wrapPi(m.hOut - yaw)) > Math.PI / 5);
  // começo do trecho com a pessoa virada para o lado errado (ex.: QR com a seta para a janela e rota para trás)
  if (yaw != null && along < 1 && leg.points.length > 1) {
    const [a, b] = leg.points;
    if (Math.abs(wrapPi(headingOf(b[0] - a[0], b[1] - a[1]) - yaw)) > 2.2)
      return { icon: '↶', title: 'Dê meia-volta', sub: 'A rota segue pelo outro lado: siga as setas no chão', warn: false, stairs: false };
  }
  const last = leg.maneuvers[leg.maneuvers.length - 1];
  const next = pending || leg.maneuvers.find(m => m.type !== 'warn' && m.at > along + 0.4) || last;
  const d = Math.max(0, next.at - along);
  const warn = leg.maneuvers.find(m => m.type === 'warn' && m.at > along - 0.5 && m.at < along + 3);
  const rem = remaining ?? Math.max(0, leg.length - along);
  let icon, title, sub = `${fmtM(rem)} até ${destName}`;
  if (next.type === 'arrive') {
    icon = ICON.arrive;
    title = d < 1.2 ? `Você está chegando: ${destName}` : `Siga em frente até ${destName}`;
  } else if (next.type === 'stairs') {
    const verb = next.dir === 'down' ? 'Desça' : 'Suba';
    icon = ICON[next.dir];
    if (d < 1.5) { title = `${verb} a escada até o ${floorLabel(next.toFloor)}`; sub = `Lá embaixo, leia o QR no chão do ${floorLabel(next.toFloor)}`; if (next.dir === 'up') sub = sub.replace('Lá embaixo', 'Lá em cima'); }
    else title = `Siga até a escada (${next.dir === 'down' ? '↓' : '↑'} ${floorLabel(next.toFloor)})`;
  } else if (d < 1.5) {
    icon = ICON[next.type];
    title = cap(TURN[next.type]);
    // curva logo antes do fim do trecho: junta as duas instruções
    if (last !== next && last.at - next.at < 1.5) {
      if (last.type === 'stairs') {
        title += ` e ${last.dir === 'down' ? 'desça' : 'suba'} a escada até o ${floorLabel(last.toFloor)}`;
        sub = `Depois leia o QR no chão do ${floorLabel(last.toFloor)}`;
      } else title += `: ${destName}`;
    }
  } else {
    icon = ICON.straight;
    title = `Em ${fmtM(d)}, ${TURN[next.type]}`;
  }
  if (warn) sub = `⚠️ Atenção: ${warn.tags.map(t => TAG_LABEL[t] || t).join(', ')} à frente`;
  return { icon, title, sub, warn: !!warn, stairs: next.type === 'stairs' && d < 1.5 };
}
