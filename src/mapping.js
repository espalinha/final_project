/* Modo coleta: transforma os pontos marcados andando (QRs do kit + rastro do caminho)
   num local no mesmo formato de data/*.json, salvo no celular (localStorage). */
import { dist } from './geo.js';

export const KIT = 'kit';                                    // QRs genéricos: MOVAR:kit:K1 … K8
export const KIT_IDS = ['K1', 'K2', 'K3', 'K4', 'K5', 'K6', 'K7', 'K8'];
const STORE = 'movar.mapped';
const HALF_WIDTH = 0.7;                                      // meia largura do corredor desenhado no mapa

export function loadMapped() {
  try { return JSON.parse(localStorage.getItem(STORE)) || []; } catch { return []; }
}
export function saveMapped(list) { localStorage.setItem(STORE, JSON.stringify(list)); }
export function upsertMapped(raw) { saveMapped([raw, ...loadMapped().filter(v => v.id !== raw.id)]); }
export function deleteMapped(id) { saveMapped(loadMapped().filter(v => v.id !== id)); }

export const metaOf = raw => ({
  id: raw.id, name: raw.name, icon: '🗺️', status: 'ok', mapped: true, raw,
  desc: `Mapeado por você · ${raw.destinations.length} pontos · ${new Date(raw.createdAt).toLocaleDateString('pt-BR')}`,
});

// Douglas–Peucker: mantém só os vértices que mudam a forma do caminho.
export function simplify(pts, tol) {
  if (pts.length < 3) return pts.slice();
  const [a, b] = [pts[0], pts[pts.length - 1]];
  const dx = b[0] - a[0], dz = b[1] - a[1], L = Math.hypot(dx, dz);
  let iMax = 0, dMax = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const d = L < 1e-6 ? dist(pts[i], a) : Math.abs(dz * pts[i][0] - dx * pts[i][1] + b[0] * a[1] - b[1] * a[0]) / L;
    if (d > dMax) { dMax = d; iMax = i; }
  }
  if (dMax <= tol) return [a, b];
  return [...simplify(pts.slice(0, iMax + 1), tol).slice(0, -1), ...simplify(pts.slice(iMax), tol)];
}

// Linha paralela ao caminho a uma distância d (com esquadro nas curvas).
function offset(pts, d) {
  const nrm = (a, b) => { const dx = b[0] - a[0], dz = b[1] - a[1], L = Math.hypot(dx, dz) || 1; return [-dz / L, dx / L]; };
  return pts.map((p, i) => {
    const n1 = nrm(pts[Math.max(0, i - 1)], pts[Math.max(1, i)]);
    const n2 = nrm(pts[Math.min(pts.length - 2, i)], pts[Math.min(pts.length - 1, i + 1)]);
    let nx = n1[0] + n2[0], nz = n1[1] + n2[1];
    const L = Math.hypot(nx, nz) || 1; nx /= L; nz /= L;
    const k = d / Math.max(0.35, nx * n1[0] + nz * n1[1]);   // miter, limitado em curvas muito fechadas
    return [r2(p[0] + nx * k), r2(p[1] + nz * k)];
  });
}
const r2 = v => Math.round(v * 100) / 100;

/* points: [{ qr, name, x, z, headingDeg, trailIdx }] na ordem em que foram marcados.
   trail: [[x, z], …] rastro do caminho (contém a posição de cada ponto em trailIdx). */
export function buildVenue({ id, name, points, trail, createdAt }) {
  const nodes = [], edges = [], chain = [];
  let t = 0;
  points.forEach((p, i) => {
    if (i > 0) {
      const prev = points[i - 1];
      const seg = simplify(trail.slice(prev.trailIdx, p.trailIdx + 1), 0.3);
      let last = prev.qr;
      seg.slice(1, -1).forEach(([x, z]) => {
        const nid = 'T' + (++t);
        nodes.push({ id: nid, floor: 0, x: r2(x), z: r2(z) });
        edges.push({ a: last, b: nid });
        chain.push([x, z]);
        last = nid;
      });
      edges.push({ a: last, b: p.qr });
    }
    nodes.push({ id: p.qr, floor: 0, x: r2(p.x), z: r2(p.z), qr: true, headingDeg: Math.round(p.headingDeg), label: p.name });
    chain.push([p.x, p.z]);
  });
  const walls = chain.length > 1 ? [{ floor: 0, pts: offset(chain, HALF_WIDTH) }, { floor: 0, pts: offset(chain, -HALF_WIDTH) }] : [];
  return {
    id, name, mapped: true, createdAt: createdAt || Date.now(),
    qrVenue: KIT, qrSizeM: 0.15, startFloor: 0,
    floors: [{ n: 0, label: name }],
    nodes, edges, walls, areas: [],
    destinations: points.map((p, i) => ({ id: 'p' + i, node: p.qr, name: p.name, icon: i === 0 ? '🏁' : '📍', desc: `Ponto ${i} · QR ${p.qr}` })),
  };
}

export const slug = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'local';
