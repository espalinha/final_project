/* Desenho 2D do local, um andar por vez: planta (fixa) e minimapa de navegação (frente para cima). */
import { splitAt } from './geo.js';

const C = {
  wall: 'rgba(203,213,225,0.85)', area: 'rgba(148,163,184,0.75)',
  route: '#38bdf8', done: 'rgba(34,197,94,0.9)', ghost: 'rgba(255,255,255,0.35)',
  qr: '#e2e8f0', dest: '#22c55e', warn: '#f59e0b', user: '#ffffff', userRing: 'rgba(56,189,248,0.28)',
};

export function setupCanvas(canvas, maxDpr = 3) {
  const dpr = Math.min(devicePixelRatio || 1, maxDpr);
  const r = canvas.getBoundingClientRect();
  const W = Math.max(10, r.width), H = Math.max(10, r.height);
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
  }
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  return { g, W, H };
}

function stroke(g, P, pts, color, width, dash) {
  if (pts.length < 2) return;
  g.beginPath();
  pts.forEach((p, i) => { const [x, y] = P(p[0], p[1]); i ? g.lineTo(x, y) : g.moveTo(x, y); });
  g.setLineDash(dash || []);
  g.strokeStyle = color; g.lineWidth = width; g.lineJoin = 'round'; g.lineCap = 'round';
  g.stroke();
  g.setLineDash([]);
}

// Nós deste andar ligados por escada a outro andar.
export function stairsOn(venue, floor) {
  const out = [];
  for (const e of venue.edges) {
    const A = venue.byId[e.a], B = venue.byId[e.b];
    if (!A || !B || A.floor === B.floor) continue;
    if (A.floor === floor) out.push({ node: A, to: B.floor });
    if (B.floor === floor) out.push({ node: B, to: A.floor });
  }
  return out;
}

function drawLeg(g, P, S, leg, along) {
  if (along > 0) {
    const [before, after] = splitAt(leg.points, along);
    stroke(g, P, before, C.done, Math.max(3, S * 0.12));
    stroke(g, P, after, C.route, Math.max(4, S * 0.16));
  } else stroke(g, P, leg.points, C.route, Math.max(4, S * 0.16));
  leg.edgeTags.forEach((t, i) => {
    if (t.length) stroke(g, P, [leg.points[i], leg.points[i + 1]], C.warn, Math.max(2, S * 0.06), [4, 4]);
  });
}

function drawScene(g, P, S, venue, o) {
  const floor = o.floor ?? 0;
  venue.walls.filter(w => w.floor === floor).forEach(w => stroke(g, P, w.pts, C.wall, Math.max(2, S * 0.07)));
  g.font = '600 11px system-ui'; g.textAlign = 'center'; g.textBaseline = 'middle';
  venue.areas.filter(a => a.floor === floor).forEach(a => { const [x, y] = P(a.x, a.z); g.fillStyle = C.area; g.fillText(a.name, x, y); });

  // rotas: alternativa (tracejada), depois a escolhida
  (o.altLegs || []).filter(l => l.floor === floor).forEach(l => stroke(g, P, l.points, C.ghost, 2, [3, 4]));
  if (o.leg && o.leg.floor === floor) drawLeg(g, P, S, o.leg, o.along || 0);
  (o.legs || []).filter(l => l.floor === floor).forEach(l => drawLeg(g, P, S, l, 0));

  // degraus/escadas dentro do andar (tracejado âmbar)
  for (const e of venue.edges) {
    const A = venue.byId[e.a], B = venue.byId[e.b];
    if (A && B && A.floor === floor && B.floor === floor && e.tags?.length) stroke(g, P, [[A.x, A.z], [B.x, B.z]], C.warn, Math.max(2, S * 0.06), [4, 4]);
  }

  // escadas para outros andares
  stairsOn(venue, floor).forEach(({ node, to }) => {
    const [x, y] = P(node.x, node.z);
    g.fillStyle = 'rgba(245,158,11,0.18)'; g.strokeStyle = C.warn; g.lineWidth = 1.5;
    g.beginPath(); g.arc(x, y, 9, 0, Math.PI * 2); g.fill(); g.stroke();
    g.fillStyle = C.warn; g.font = '800 11px system-ui';
    g.fillText(to > floor ? '↑' : '↓', x, y + 1);
    if (o.labels !== false) { g.font = '700 9px system-ui'; g.fillText(venue.floorLabel(to), x, y + 17); }
  });

  // QR codes (quadradinhos girados conforme a seta)
  venue.qrs.filter(q => q.floor === floor).forEach(q => {
    const [x, y] = P(q.x, q.z);
    const s = Math.max(6, S * 0.2);
    g.save(); g.translate(x, y); g.rotate(-(q.headingDeg || 0) * Math.PI / 180 + (o.rot || 0));
    g.fillStyle = q.id === o.hereQr ? C.route : 'rgba(15,23,42,0.9)';
    g.strokeStyle = C.qr; g.lineWidth = 1.5;
    g.fillRect(-s / 2, -s / 2, s, s); g.strokeRect(-s / 2, -s / 2, s, s);
    g.beginPath(); g.moveTo(-s * 0.3, -s * 0.5); g.lineTo(0, -s * 0.85); g.lineTo(s * 0.3, -s * 0.5); g.stroke();
    g.restore();
    if (o.labels !== false) { g.font = '600 9px system-ui'; g.fillStyle = C.qr; g.fillText(q.id, x, y + s * 0.5 + 8); }
  });

  // destinos
  venue.destinations.filter(d => d.floor === floor).forEach(d => {
    const n = venue.byId[d.node];
    const [x, y] = P(n.x, n.z);
    const sel = o.dest?.id === d.id, near = o.nearDest === d.id;
    const col = near && !sel ? C.route : C.dest;
    g.beginPath(); g.arc(x, y, sel || near ? 11 : 8, 0, Math.PI * 2);
    g.fillStyle = sel ? C.dest : near ? 'rgba(56,189,248,0.45)' : 'rgba(34,197,94,0.25)'; g.fill();
    g.strokeStyle = col; g.lineWidth = near ? 3 : 2; g.stroke();
    g.font = `${sel ? 12 : 10}px system-ui`; g.fillText(d.icon || '•', x, y + 1);
    if (o.labels !== false || sel) {
      g.font = `${near ? 800 : 700} ${near ? 11 : 10}px system-ui`; g.fillStyle = near && !sel ? '#bae6fd' : '#bbf7d0';
      const dir = o.labelDir?.(n);   // direção (na tela) para afastar o rótulo do corredor
      if (dir) {
        const r = sel ? 18 : 15;
        g.textAlign = dir[0] > 0.5 ? 'left' : dir[0] < -0.5 ? 'right' : 'center';
        g.fillText(d.name, x + dir[0] * r, y + dir[1] * r + (Math.abs(dir[1]) > 0.5 ? dir[1] * 2 : 0));
        g.textAlign = 'center';
      } else g.fillText(d.name, x, y - (sel ? 18 : 15));
    }
  });
}

// Etiqueta azul "Você está aqui" (fundo sólido para ficar legível por cima do resto).
export function herePill(g, x, y, text = 'Você está aqui') {
  g.save();
  g.font = '800 12px system-ui'; g.textAlign = 'center'; g.textBaseline = 'middle';
  const w = g.measureText(text).width + 18, h = 22;
  g.fillStyle = '#0284c7'; g.strokeStyle = '#e0f2fe'; g.lineWidth = 1.5;
  g.beginPath(); g.roundRect(x - w / 2, y - h / 2, w, h, 11); g.fill(); g.stroke();
  g.fillStyle = '#fff'; g.fillText(text, x, y + 0.5);
  g.restore();
}

function drawUser(g, x, y, ang, scale = 1) {
  g.save(); g.translate(x, y); g.rotate(ang);
  g.fillStyle = C.userRing; g.beginPath(); g.arc(0, 0, 15 * scale, 0, Math.PI * 2); g.fill();
  g.fillStyle = C.user; g.strokeStyle = '#0284c7'; g.lineWidth = 2.5;
  g.beginPath(); g.moveTo(0, -11 * scale); g.lineTo(8 * scale, 8 * scale); g.lineTo(0, 4 * scale); g.lineTo(-8 * scale, 8 * scale); g.closePath();
  g.fill(); g.stroke();
  g.restore();
}

export function floorBounds(venue, floor) {
  const xs = [], zs = [];
  venue.nodes.filter(n => n.floor === floor).forEach(n => { xs.push(n.x); zs.push(n.z); });
  venue.walls.filter(w => w.floor === floor).forEach(w => w.pts.forEach(([x, z]) => { xs.push(x); zs.push(z); }));
  venue.areas.filter(a => a.floor === floor).forEach(a => { xs.push(a.x); zs.push(a.z); });
  if (!xs.length) return { minX: -1, maxX: 1, minZ: -1, maxZ: 1 };
  return { minX: Math.min(...xs), maxX: Math.max(...xs), minZ: Math.min(...zs), maxZ: Math.max(...zs) };
}

// Planta de um andar inteiro. viewRot gira a vista (0 = -z para cima; π/2 = -z para a direita).
// Rótulos das portas vão para fora do corredor.
export function drawPlan(canvas, venue, o = {}) {
  const { g, W, H } = setupCanvas(canvas);
  const floor = o.floor ?? 0, th = o.viewRot ?? venue.floors.find(f => f.n === floor)?.viewRot ?? 0;
  const c = Math.cos(th), s = Math.sin(th);
  const R = (x, z) => [x * c - z * s, x * s + z * c];
  const b = floorBounds(venue, floor);
  const corners = [[b.minX, b.minZ], [b.maxX, b.minZ], [b.minX, b.maxZ], [b.maxX, b.maxZ]].map(([x, z]) => R(x, z));
  const rx = corners.map(p => p[0]), ry = corners.map(p => p[1]);
  const minX = Math.min(...rx), maxX = Math.max(...rx), minY = Math.min(...ry), maxY = Math.max(...ry);
  const padX = o.padX ?? 70, pad = o.padY ?? 28, pb = o.padBottom || 0;
  const S = Math.min((W - 2 * padX) / (maxX - minX || 1), (H - 2 * pad - pb) / (maxY - minY || 1), o.maxScale ?? 90);
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  const P = (x, z) => { const [u, v] = R(x, z); return [W / 2 + (u - cx) * S, (H - pb) / 2 + (v - cy) * S]; };
  const labelDir = n => {
    if (Math.abs(n.x - (n.axisX ?? 0)) < 0.3) return null;
    const [u, v] = R(Math.sign(n.x), 0);
    return [u, v];
  };
  drawScene(g, P, S, venue, { ...o, floor, rot: th, labelDir });
  if (o.user && o.user.floor === floor) {
    const [x, y] = P(o.user.x, o.user.z);
    if (o.youAreHere) {
      g.fillStyle = 'rgba(56,189,248,0.18)'; g.beginPath(); g.arc(x, y, 20, 0, Math.PI * 2); g.fill();
      g.strokeStyle = 'rgba(56,189,248,0.8)'; g.lineWidth = 2; g.stroke();
    }
    drawUser(g, x, y, -(o.user.yaw ?? 0) + th, o.youAreHere ? 1 : 0.8);
    if (o.youAreHere) {
      // etiqueta no lugar mais livre ao redor (longe de portas, QRs e escadas)
      const marks = [...venue.destinations.map(d => venue.byId[d.node]), ...venue.qrs, ...stairsOn(venue, floor).map(s => s.node)]
        .filter(n => n && n.floor === floor).map(n => P(n.x, n.z));
      const top = o.padTop ?? 56;
      const cands = [[0, 46], [0, -46], [-96, 0], [96, 0], [-80, 40], [80, 40], [-80, -40], [80, -40]]
        .map(([dx, dy]) => [x + dx, y + dy])
        .filter(([px, py]) => px > 62 && px < W - 62 && py > top && py < H - pb - 14);
      let best = cands[0] || [x, y + 46], bs = -1;
      for (const c of cands) {
        const sc = Math.min(...marks.map(m => Math.hypot((m[0] - c[0]) / 2.2, m[1] - c[1])));   // pílula é larga: pesa menos o eixo x
        if (sc > bs) { bs = sc; best = c; }
      }
      g.strokeStyle = '#e0f2fe'; g.lineWidth = 1.5;
      g.beginPath(); g.moveTo(x, y); g.lineTo(best[0], best[1]); g.stroke();
      herePill(g, best[0], best[1]);
    }
  }
  return { P, S };
}

// Minimapa de navegação: usuário fixo, mapa gira (frente = cima).
export function drawNav(canvas, venue, o) {
  const { g, W, H } = setupCanvas(canvas, 1.5);   // no AR: menos pixels, redesenhado várias vezes por segundo
  const u = o.user;
  const S = o.scale || H / 6;
  const ox = W / 2, oy = H * 0.62;
  const yaw = u.yaw, c = Math.cos(yaw), s = Math.sin(yaw);
  const P = (x, z) => {
    const dx = x - u.x, dz = z - u.z;
    return [ox + (dx * c - dz * s) * S, oy + (dx * s + dz * c) * S];
  };
  drawScene(g, P, S, venue, { ...o, rot: yaw });
  drawUser(g, ox, oy, 0, 1);
  const [nx, ny] = [Math.sin(yaw), -Math.cos(yaw)];
  g.save(); g.translate(W - 18, 18);
  g.fillStyle = 'rgba(15,23,42,0.8)'; g.beginPath(); g.arc(0, 0, 12, 0, Math.PI * 2); g.fill();
  g.strokeStyle = '#94a3b8'; g.lineWidth = 2;
  g.beginPath(); g.moveTo(-nx * 7, -ny * 7); g.lineTo(nx * 7, ny * 7); g.stroke();
  g.fillStyle = '#f87171'; g.beginPath(); g.arc(nx * 7, ny * 7, 2.5, 0, Math.PI * 2); g.fill();
  g.restore();
}
