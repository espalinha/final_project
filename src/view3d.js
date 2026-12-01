/* Vista em perspectiva do local: andares empilhados, paredes em relevo, escadas ligando
   os andares, destinos e a rota completa. Canvas 2D (não usa WebGL, não disputa com o AR).
   Cada andar tem seu próprio referencial; para empilhar, os andares são encaixados pelas
   escadas (o pé de uma escada fica embaixo do topo dela) e podem ter uma rotação "rot3d". */
import { setupCanvas, stairsOn, herePill } from './minimap.js';

const FLOOR_GAP = 3.4, WALL_H = 0.55, TILT_SIN = 0.5, TILT_COS = 0.87;
const C = {
  slab: 'rgba(56,189,248,0.07)', slabHi: 'rgba(56,189,248,0.16)', slabEdge: 'rgba(148,163,184,0.35)',
  wall: 'rgba(148,163,184,0.22)', wallTop: 'rgba(226,232,240,0.85)', route: '#38bdf8', stairs: '#f59e0b',
  dest: '#22c55e', qr: '#e2e8f0', label: '#cbd5e1', floorLabel: '#94a3b8',
};

// Encaixe dos andares: offset de cada andar para que as escadas fiquem alinhadas.
function floorFrames(venue) {
  const fr = {};
  const rot = n => ((venue.floors.find(f => f.n === n)?.rot3d || 0) * Math.PI) / 180;
  const R = (n, x, z) => { const a = rot(n), c = Math.cos(a), s = Math.sin(a); return [x * c - z * s, x * s + z * c]; };
  const start = venue.startFloor ?? venue.floors[0].n;
  fr[start] = { dx: 0, dz: 0 };
  const links = [];
  for (const e of venue.edges) {
    const A = venue.byId[e.a], B = venue.byId[e.b];
    if (A && B && A.floor !== B.floor) links.push([A, B], [B, A]);
  }
  for (let pass = 0; pass < venue.floors.length; pass++) {
    for (const [A, B] of links) {
      if (fr[A.floor] && !fr[B.floor]) {
        const [ax, az] = R(A.floor, A.x, A.z), [bx, bz] = R(B.floor, B.x, B.z);
        fr[B.floor] = { dx: ax + fr[A.floor].dx - bx, dz: az + fr[A.floor].dz - bz };
      }
    }
  }
  venue.floors.forEach(f => { fr[f.n] ||= { dx: 0, dz: 0 }; });
  return (n, x, z) => { const [u, v] = R(n, x, z); return [u + fr[n].dx, v + fr[n].dz]; };
}

/* o: { yaw, floors (lista de andares a desenhar), focusFloor, legs, dest, hereQr, user } */
export function draw3D(canvas, venue, o = {}) {
  const { g, W, H } = setupCanvas(canvas);
  const T = floorFrames(venue);
  const floors = (o.floors || venue.floors.map(f => f.n)).slice().sort((a, b) => a - b);
  const level = Object.fromEntries(floors.map((f, i) => [f, i]));
  const yaw = o.yaw ?? -0.55, cy = Math.cos(yaw), sy = Math.sin(yaw);
  const proj = (f, x, z, h = 0) => {
    const [wx, wz] = T(f, x, z);
    const u = wx * cy - wz * sy, v = wx * sy + wz * cy;
    return [u, v * TILT_SIN - (level[f] * FLOOR_GAP + h) * TILT_COS, v];
  };

  // contorno de cada andar (caixa das paredes e nós)
  const box = {};
  for (const f of floors) {
    const xs = [], zs = [];
    venue.walls.filter(w => w.floor === f).forEach(w => w.pts.forEach(([x, z]) => { xs.push(x); zs.push(z); }));
    venue.nodes.filter(n => n.floor === f).forEach(n => { xs.push(n.x); zs.push(n.z); });
    if (!xs.length) continue;
    box[f] = { x0: Math.min(...xs) - 0.3, x1: Math.max(...xs) + 0.3, z0: Math.min(...zs) - 0.3, z1: Math.max(...zs) + 0.3 };
  }

  // escala para caber
  const all = [];
  for (const f of floors) {
    const b = box[f]; if (!b) continue;
    [[b.x0, b.z0], [b.x1, b.z0], [b.x0, b.z1], [b.x1, b.z1]].forEach(([x, z]) => { all.push(proj(f, x, z)); all.push(proj(f, x, z, WALL_H)); });
  }
  if (!all.length) return;
  const minU = Math.min(...all.map(p => p[0])), maxU = Math.max(...all.map(p => p[0]));
  const minV = Math.min(...all.map(p => p[1])), maxV = Math.max(...all.map(p => p[1]));
  const padL = 64, padR = 16, padY = 22, pt = o.youAreHere && o.user ? 54 : padY, pb = o.padBottom || 0;
  const S = Math.min((W - padL - padR) / (maxU - minU || 1), (H - pt - padY - pb) / (maxV - minV || 1));
  const ox = padL + ((W - padL - padR) - (maxU - minU) * S) / 2 - minU * S;
  const oy = pt + ((H - pt - padY - pb) - (maxV - minV) * S) / 2 - minV * S;
  const P = (f, x, z, h = 0) => { const p = proj(f, x, z, h); return [ox + p[0] * S, oy + p[1] * S, p[2]]; };

  const legs = o.legs || [];
  const focus = o.focusFloor;
  const placed = [];   // rótulos já desenhados (evita sobreposição)
  const fits = (x, y, w, h) => {
    const r = [x - w / 2 - 2, y - h, x + w / 2 + 2, y + 1];
    if (placed.some(q => r[0] < q[2] && r[2] > q[0] && r[1] < q[3] && r[3] > q[1])) return false;
    placed.push(r); return true;
  };
  g.lineJoin = 'round'; g.lineCap = 'round';
  let here = null;   // posição na tela do "você está aqui" (etiqueta desenhada por último, por cima de tudo)

  for (const f of floors) {
    const b = box[f]; if (!b) continue;
    const dim = focus != null && f !== focus && !legs.some(l => l.floor === f);
    g.globalAlpha = dim ? 0.45 : 1;

    // laje
    const slab = [[b.x0, b.z0], [b.x1, b.z0], [b.x1, b.z1], [b.x0, b.z1]].map(([x, z]) => P(f, x, z));
    g.beginPath(); slab.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y))); g.closePath();
    g.fillStyle = f === focus || legs.some(l => l.floor === f) ? C.slabHi : C.slab; g.fill();
    g.strokeStyle = C.slabEdge; g.lineWidth = 1; g.stroke();

    // paredes em relevo, de trás para a frente
    const segs = [];
    venue.walls.filter(w => w.floor === f).forEach(w => {
      for (let i = 0; i < w.pts.length - 1; i++) {
        const a = w.pts[i], c = w.pts[i + 1];
        segs.push({ a, c, depth: (P(f, a[0], a[1])[2] + P(f, c[0], c[1])[2]) / 2 });
      }
    });
    segs.sort((p, q) => p.depth - q.depth).forEach(({ a, c }) => {
      const q = [P(f, a[0], a[1]), P(f, c[0], c[1]), P(f, c[0], c[1], WALL_H), P(f, a[0], a[1], WALL_H)];
      g.beginPath(); q.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y))); g.closePath();
      g.fillStyle = C.wall; g.fill();
      g.beginPath(); g.moveTo(q[3][0], q[3][1]); g.lineTo(q[2][0], q[2][1]);
      g.strokeStyle = C.wallTop; g.lineWidth = 1.6; g.stroke();
    });

    // rota neste andar
    legs.filter(l => l.floor === f).forEach(l => {
      g.beginPath(); l.points.forEach(([x, z], i) => { const [px, py] = P(f, x, z, 0.03); i ? g.lineTo(px, py) : g.moveTo(px, py); });
      g.strokeStyle = 'rgba(56,189,248,0.35)'; g.lineWidth = 9; g.stroke();
      g.strokeStyle = C.route; g.lineWidth = 3.5; g.stroke();
    });

    // QRs
    venue.qrs.filter(q => q.floor === f).forEach(q => {
      const [x, y] = P(f, q.x, q.z, 0.02);
      g.fillStyle = q.id === o.hereQr ? C.route : 'rgba(15,23,42,0.9)'; g.strokeStyle = C.qr; g.lineWidth = 1.2;
      g.fillRect(x - 3.5, y - 2.5, 7, 5); g.strokeRect(x - 3.5, y - 2.5, 7, 5);
    });

    // escadas (marcador) neste andar
    stairsOn(venue, f).forEach(({ node }) => {
      const [x, y] = P(f, node.x, node.z, 0.02);
      g.fillStyle = 'rgba(245,158,11,0.25)'; g.strokeStyle = C.stairs; g.lineWidth = 1.5;
      g.beginPath(); g.ellipse(x, y, 6, 3.5, 0, 0, Math.PI * 2); g.fill(); g.stroke();
    });

    // destinos (pinos)
    venue.destinations.filter(d => d.floor === f).sort((a, b) => (b.id === o.nearDest) - (a.id === o.nearDest)).forEach(d => {
      const n = venue.byId[d.node];
      const sel = o.dest?.id === d.id, near = o.nearDest === d.id && !sel;
      const [x, y] = P(f, n.x, n.z, 0);
      const [, yt] = P(f, n.x, n.z, sel ? 1.0 : 0.6);
      g.strokeStyle = near ? C.route : C.dest; g.lineWidth = sel || near ? 2.5 : 1.5;
      g.beginPath(); g.moveTo(x, y); g.lineTo(x, yt); g.stroke();
      g.fillStyle = sel ? C.dest : near ? C.route : 'rgba(34,197,94,0.35)';
      g.beginPath(); g.arc(x, yt, sel || near ? 6 : 4.5, 0, Math.PI * 2); g.fill(); g.stroke();
      if (sel || near || (!dim && o.labels !== false && (focus == null || f === focus))) {
        g.font = `${sel || near ? 800 : 600} ${sel ? 12 : near ? 11 : 9.5}px system-ui`; g.textAlign = 'center'; g.textBaseline = 'bottom';
        const text = sel ? `${d.icon || ''} ${d.name}` : d.name, ty = yt - (sel ? 9 : 6);
        if (fits(x, ty, g.measureText(text).width, sel ? 13 : 11) || sel || near) {
          g.fillStyle = sel ? '#bbf7d0' : near ? '#bae6fd' : C.label;
          g.fillText(text, x, ty);
        }
      }
    });

    // você está aqui
    if (o.user && o.user.floor === f) {
      const [x, y] = P(f, o.user.x, o.user.z, 0.05);
      g.fillStyle = 'rgba(56,189,248,0.3)'; g.beginPath(); g.ellipse(x, y, o.youAreHere ? 20 : 13, o.youAreHere ? 11 : 7, 0, 0, Math.PI * 2); g.fill();
      if (o.youAreHere) { g.strokeStyle = 'rgba(56,189,248,0.9)'; g.lineWidth = 1.5; g.stroke(); here = { x, y, f }; }
      g.fillStyle = '#fff'; g.strokeStyle = '#0284c7'; g.lineWidth = 2;
      g.beginPath(); g.arc(x, y - 1, 5, 0, Math.PI * 2); g.fill(); g.stroke();
    }

    // nome do andar
    const [lx, ly] = slab.reduce((m, p) => (p[0] < m[0] ? p : m), slab[0]);
    g.font = '700 11px system-ui'; g.textAlign = 'right'; g.textBaseline = 'middle';
    g.fillStyle = f === focus ? C.route : C.floorLabel;
    g.fillText(venue.floorLabel(f), lx - 6, ly);
    g.globalAlpha = 1;
  }

  // ligações de escada entre andares (tracejado âmbar; mais forte se faz parte da rota)
  const routeIds = new Set(legs.flatMap(l => l.ids || []));
  for (const e of venue.edges) {
    const A = venue.byId[e.a], B = venue.byId[e.b];
    if (!A || !B || A.floor === B.floor || level[A.floor] == null || level[B.floor] == null) continue;
    const inRoute = routeIds.has(A.id) && routeIds.has(B.id);
    const [x1, y1] = P(A.floor, A.x, A.z, 0.02), [x2, y2] = P(B.floor, B.x, B.z, 0.02);
    g.setLineDash(inRoute ? [] : [4, 4]);
    g.strokeStyle = inRoute ? C.route : 'rgba(245,158,11,0.75)'; g.lineWidth = inRoute ? 3.5 : 1.5;
    g.beginPath(); g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke();
    g.setLineDash([]);
  }

  if (here) {
    // acima do marcador, deslocada para a esquerda (o canto superior direito tem o botão 3D/Planta)
    const py = Math.max(16, here.y - 44), px = Math.min(Math.max(66, here.x - 40), W - 190);
    g.strokeStyle = '#e0f2fe'; g.lineWidth = 1.5;
    g.beginPath(); g.moveTo(here.x, here.y - 6); g.lineTo(px, py + 11); g.stroke();
    herePill(g, px, py);
  }
}

// Arrastar na horizontal gira a vista.
export function attachOrbit(canvas, state, redraw) {
  let down = null;
  canvas.style.touchAction = 'pan-y';
  canvas.addEventListener('pointerdown', e => { down = { x: e.clientX, yaw: state.yaw }; canvas.setPointerCapture(e.pointerId); });
  canvas.addEventListener('pointermove', e => { if (!down) return; state.yaw = down.yaw + (e.clientX - down.x) * 0.012; redraw(); });
  const up = () => { down = null; };
  canvas.addEventListener('pointerup', up);
  canvas.addEventListener('pointercancel', up);
}
