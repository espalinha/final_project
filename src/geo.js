/* Geometria 2D no plano do mapa (x, z). Pontos são [x, z]. */

// heading (rad): 0 = olhando para -z, positivo = virar à esquerda (-x).
export const dirOf = h => [-Math.sin(h), -Math.cos(h)];
export const headingOf = (dx, dz) => Math.atan2(-dx, -dz);
export const wrapPi = a => Math.atan2(Math.sin(a), Math.cos(a));
export const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

export function polyLength(pts) {
  let L = 0;
  for (let i = 1; i < pts.length; i++) L += dist(pts[i], pts[i - 1]);
  return L;
}

// Arredonda os cantos de uma polilinha (curvas suaves), mesma ideia do demo.
export function smoothPath(pts, r) {
  if (pts.length < 3) return pts.map(p => [...p]);
  const out = [[...pts[0]]];
  for (let i = 1; i < pts.length - 1; i++) {
    const A = pts[i - 1], B = pts[i], C = pts[i + 1];
    const lu = dist(A, B), lv = dist(B, C);
    if (lu < 1e-6 || lv < 1e-6) continue;
    const u = [(B[0] - A[0]) / lu, (B[1] - A[1]) / lu];
    const v = [(C[0] - B[0]) / lv, (C[1] - B[1]) / lv];
    const rr = Math.min(r, i === 1 ? lu : lu / 2, i === pts.length - 2 ? lv : lv / 2);
    const t1 = [B[0] - u[0] * rr, B[1] - u[1] * rr];
    const t2 = [B[0] + v[0] * rr, B[1] + v[1] * rr];
    if (dist(t1, out[out.length - 1]) > 1e-4) out.push(t1);
    for (let k = 1; k <= 12; k++) {
      const t = k / 12, a = (1 - t) ** 2, b = 2 * (1 - t) * t, c = t * t;
      out.push([a * t1[0] + b * B[0] + c * t2[0], a * t1[1] + b * B[1] + c * t2[1]]);
    }
  }
  const last = pts[pts.length - 1];
  if (dist(last, out[out.length - 1]) > 1e-4) out.push([...last]);
  return out;
}

// Pontos igualmente espaçados (para as setas), com a distância acumulada.
export function resample(pts, step, start = step * 0.6) {
  const res = [];
  let carry = start, acc = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], len = dist(a, pts[i + 1]);
    if (len < 1e-6) continue;
    const d0 = [(pts[i + 1][0] - a[0]) / len, (pts[i + 1][1] - a[1]) / len];
    let d = carry;
    while (d <= len) {
      res.push({ p: [a[0] + d0[0] * d, a[1] + d0[1] * d], dir: d0, along: acc + d });
      d += step;
    }
    carry = d - len;
    acc += len;
  }
  return res;
}

// Projeta um ponto na polilinha: distância ao longo dela e distância lateral.
// lo/hi limitam a busca a uma janela de distância ao longo (evita "pular" para outro trecho).
export function project(pts, q, lo = -Infinity, hi = Infinity) {
  let best = { along: 0, off: Infinity, seg: 0 }, acc = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    const dx = b[0] - a[0], dz = b[1] - a[1], L2 = dx * dx + dz * dz, L = Math.sqrt(L2);
    if (L < 1e-6) continue;
    if (acc > hi || acc + L < lo) { acc += L; continue; }
    const tMin = Math.max(0, (lo - acc) / L), tMax = Math.min(1, (hi - acc) / L);
    const t = Math.max(tMin, Math.min(tMax, ((q[0] - a[0]) * dx + (q[1] - a[1]) * dz) / L2));
    const off = Math.hypot(a[0] + dx * t - q[0], a[1] + dz * t - q[1]);
    if (off < best.off) best = { along: acc + L * t, off, seg: i };
    acc += L;
  }
  return best;
}

// Ponto da polilinha a `along` metros do início.
export function pointAt(pts, along) {
  let acc = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const L = dist(pts[i], pts[i + 1]);
    if (acc + L >= along && L > 0) { const k = (along - acc) / L; return [pts[i][0] + (pts[i + 1][0] - pts[i][0]) * k, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * k]; }
    acc += L;
  }
  return pts[pts.length - 1];
}

// Corta a polilinha em `along`: [antes, depois].
export function splitAt(pts, along) {
  if (along <= 0) return [[pts[0]], pts];
  let acc = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const L = dist(pts[i], pts[i + 1]);
    if (acc + L >= along) {
      const t = (along - acc) / L;
      const m = [pts[i][0] + (pts[i + 1][0] - pts[i][0]) * t, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * t];
      return [[...pts.slice(0, i + 1), m], [m, ...pts.slice(i + 1)]];
    }
    acc += L;
  }
  return [pts, [pts[pts.length - 1]]];
}
