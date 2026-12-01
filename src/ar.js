/* Cena AR: setas no chão alinhadas ao mapa do local.
   - WebXR immersive-ar (Chrome Android + ARCore): 6DoF, chão por hit-test.
   - Sem WebXR: "modo compatível" (vídeo + giroscópio, só rotação; WASD no desktop).
   Alinhamento: o grupo `world` está em coordenadas do mapa; cada QR lido define
   rotação (alpha) e translação (tx, tz) entre mapa e o espaço do AR. */
import * as THREE from 'three';
import { smoothPath, resample, headingOf, wrapPi } from './geo.js';

const EYE_HEIGHT = 1.25;     // altura estimada do celular apontado para o chão (m)
const FALLBACK_EYE = 1.40;
const ARROW_LIFT = 0.02;
const XR_SCALE = 0.75;       // resolução do AR em relação à tela nativa
const BODY_BACK = 0.25;      // o celular fica ~25 cm à frente do corpo quando está em pé
const QR_MIN_PX = 24;        // lado mínimo do QR na imagem analisada (px) para confiar na leitura
const SCAN_ZOOMS = [0.5, 1]; // leitura pelo botão alterna: centro da imagem (2× zoom, QR pequeno/longe) e imagem inteira
const QR_MAX_DIST = 2.8;     // distância horizontal máxima celular → QR (m)

export const AR = {
  mode: null,             // 'xr' | 'fallback' | null
  session: null,
  venue: null,
  aligned: false, alpha: 0, tx: 0, tz: 0,
  floorY: null, floorSrc: null,
  pendingAlign: null,     // { x, z, yaw } pose do celular no mapa, aplicada no próximo frame
  incam: false, incamStats: { frames: 0, found: 0, flip: null },
  autoScan: false,        // leitura automática o tempo todo (desligada: a leitura é pelo botão, AR.scanNow)
  scanning: false,        // leitura pelo botão em andamento
  onScanState: null,      // ('found' | 'timeout') => void
  mapping: false, qrSizeM: 0.15, qrOverride: null,   // qrOverride: lado do QR em uso (m), ex.: ?qr=22 para 22 cm      // modo coleta: QRs vistos viram pontos (onQRWorld), sem alinhar
  lastViewer: null, lastHit: null,    // pose do celular e último ponto do hit-test (coordenadas do AR)
  onPose: null, onQR: null, onQRWorld: null, onEnd: null,
  debug: false,
};

/* ------------------------------ THREE ------------------------------- */
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.setClearColor(0x000000, 0);
renderer.xr.enabled = true;
renderer.domElement.id = 'gl';

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(65, innerWidth / innerHeight, 0.01, 60);
const world = new THREE.Group();
world.visible = false;
scene.add(world);
// grade no chão: só no modo compatível sem câmera (teste no computador), para dar noção de espaço
const grid = new THREE.GridHelper(40, 40, 0x335577, 0x1b2c48);
grid.visible = false;
scene.add(grid);

let chevrons = [], pulses = [], qrMarkers = {}, highlighted = null;

export function mountRenderer(beforeEl) {
  document.body.insertBefore(renderer.domElement, beforeEl);
}

const CHEVRON_GEO = (() => {
  const s = new THREE.Shape();
  s.moveTo(0, 0.20); s.lineTo(0.30, -0.10); s.lineTo(0.30, -0.25);
  s.lineTo(0, 0.05); s.lineTo(-0.30, -0.25); s.lineTo(-0.30, -0.10); s.closePath();
  const g = new THREE.ShapeGeometry(s);
  g.rotateX(-Math.PI / 2);
  return g;
})();

function makeLabel(text, border = '#38bdf8', scale = 1) {
  const c = document.createElement('canvas');
  c.width = 640; c.height = 160;
  const g = c.getContext('2d');
  g.fillStyle = 'rgba(11,18,32,0.9)'; g.strokeStyle = border; g.lineWidth = 8;
  g.beginPath();
  if (g.roundRect) g.roundRect(6, 6, 628, 148, 40); else g.rect(6, 6, 628, 148);
  g.fill(); g.stroke();
  g.fillStyle = '#fff'; g.font = 'bold 64px system-ui, sans-serif';
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(text, 320, 84);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }));
  sp.scale.set(1.2 * scale, 0.3 * scale, 1);
  sp.renderOrder = 10;
  return sp;
}

const basic = (color, opacity) => new THREE.MeshBasicMaterial({ color, transparent: true, opacity, side: THREE.DoubleSide, depthWrite: false });

function makeRibbon(pts, width, color, opacity) {
  const pos = [], idx = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
    let dx = b[0] - a[0], dz = b[1] - a[1];
    const L = Math.hypot(dx, dz) || 1; dx /= L; dz /= L;
    const nx = -dz * width / 2, nz = dx * width / 2;
    pos.push(pts[i][0] + nx, 0.008, pts[i][1] + nz, pts[i][0] - nx, 0.008, pts[i][1] - nz);
    if (i < pts.length - 1) { const k = i * 2; idx.push(k, k + 1, k + 2, k + 1, k + 3, k + 2); }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  return new THREE.Mesh(geo, basic(color, opacity));
}

function makeRing(x, z, color) {
  const g = new THREE.RingGeometry(0.30, 0.42, 40);
  g.rotateX(-Math.PI / 2);
  const m = new THREE.Mesh(g, basic(color, 0.9));
  m.position.set(x, ARROW_LIFT + 0.004, z);
  pulses.push(m);
  return m;
}

// Contorno do QR no chão (serve para conferir o alinhamento: deve cair em cima do QR real).
function makeQrMarker(q, size) {
  const h = (q.headingDeg || 0) * Math.PI / 180, s = size / 2;
  const pts = [[-s, -s], [s, -s], [s, s], [-s, s], [-s, -s], [0, -s - 0.06], [s, -s]]
    .map(([x, z]) => new THREE.Vector3(x, 0.006, z));
  const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: 0xe2e8f0 }));
  const grp = new THREE.Group();
  grp.add(line);
  const lb = makeLabel(q.id, '#e2e8f0', 0.45);
  lb.position.set(0, 0.25, 0);
  grp.add(lb);
  const g = new THREE.RingGeometry(size * 0.9, size * 0.9 + 0.08, 40);
  g.rotateX(-Math.PI / 2);
  const ring = new THREE.Mesh(g, basic(0xfacc15, 0.95));
  ring.position.y = 0.01;
  ring.visible = false;
  grp.add(ring);
  grp.userData = { line, ring };
  grp.position.set(q.x, 0, q.z);
  grp.rotation.y = h;
  qrMarkers[q.id] = grp;
  return grp;
}

// Destaca no chão o QR que o app quer que você leia (amarelo, pulsando).
AR.highlightQr = function (id) {
  highlighted = id || null;
  for (const [qid, g] of Object.entries(qrMarkers)) {
    const on = qid === highlighted;
    g.userData.ring.visible = on;
    g.userData.line.material.color.set(on ? 0xfacc15 : 0xe2e8f0);
  }
};

function clearWorld() {
  while (world.children.length) {
    const o = world.children.pop();
    o.traverse(n => {
      if (n.geometry && n.geometry !== CHEVRON_GEO) n.geometry.dispose();
      if (n.material) { n.material.map?.dispose(); n.material.dispose(); }
    });
  }
  chevrons = []; pulses = []; qrMarkers = {};
}

/* Desenha no chão um trecho da rota (um andar). opts: { floor, label, final }.
   final = chega ao destino (marco verde); senão termina numa escada (marco âmbar). */
AR.setRoute = function (venue, leg, opts = {}) {
  clearWorld();
  AR.venue = venue;
  const floor = leg?.floor ?? opts.floor;
  AR.floor = floor;
  venue.qrs.filter(q => floor == null || q.floor === floor).forEach(q => world.add(makeQrMarker(q, venue.qrSizeM || 0.15)));
  AR.highlightQr(highlighted);
  if (!leg) return;
  const pts = smoothPath(leg.points, 0.8);
  if (pts.length > 1) {
    world.add(makeRibbon(pts, 0.55, 0x0ea5e9, 0.16));
    for (const { p, dir, along } of resample(pts, 0.55)) {
      const m = new THREE.Mesh(CHEVRON_GEO, basic(0x38bdf8, 0.9));
      m.position.set(p[0], ARROW_LIFT, p[1]);
      m.rotation.y = headingOf(dir[0], dir[1]);
      m.userData.along = along;
      world.add(m);
      chevrons.push(m);
    }
  }
  // trechos com degrau: faixa âmbar
  leg.edgeTags.forEach((t, i) => {
    if (t.length) world.add(makeRibbon([leg.points[i], leg.points[i + 1]], 0.7, 0xf59e0b, 0.25));
  });
  const end = leg.points[leg.points.length - 1];
  const color = opts.final ? 0x22c55e : 0xf59e0b, css = opts.final ? '#22c55e' : '#f59e0b';
  world.add(makeRing(end[0], end[1], color));
  const beacon = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.2, 2.2, 24, 1, true), basic(color, 0.22));
  beacon.position.set(end[0], 1.1, end[1]);
  world.add(beacon);
  const lb = makeLabel(opts.label || '', css);
  lb.position.set(end[0], 1.7, end[1]);
  world.add(lb);
};

AR.setProgress = function (along) {
  for (const c of chevrons) c.visible = c.userData.along > along - 0.2 && c.userData.along < along + 8;
};

function animateRoute(t) {
  const n = chevrons.length;
  for (let i = 0; i < n; i++) {
    const w = 0.5 + 0.5 * Math.sin(t * 5 - i * 0.7);
    chevrons[i].material.opacity = 0.3 + 0.7 * w * w;
  }
  const s = 1 + 0.2 * Math.sin(t * 3);
  pulses.forEach(p => p.scale.set(s, 1, s));
  if (highlighted && qrMarkers[highlighted]) {
    const r = qrMarkers[highlighted].userData.ring, k = 1 + 0.25 * Math.sin(t * 6);
    r.scale.set(k, 1, k);
  }
}

/* ---------------------------- ALINHAMENTO --------------------------- */
const _v = new THREE.Vector3(), _f = new THREE.Vector3(), _q = new THREE.Quaternion();

// yaw no padrão do mapa (0 = -z, + = esquerda). Celular apontado para o chão: usa o topo do aparelho.
function yawFromQuat(q) {
  _v.set(0, 0, -1).applyQuaternion(q);
  if (Math.abs(_v.y) > 0.85) _v.set(0, 1, 0).applyQuaternion(q);
  return Math.atan2(-_v.x, -_v.z);
}

// Faz o ponto do mapa (mx, mz) com direção myaw coincidir com o ponto (wx, wz)/direção wyaw do AR.
function align(wx, wz, wyaw, mx, mz, myaw) {
  const a = wyaw - myaw, c = Math.cos(a), s = Math.sin(a);
  AR.alpha = a;
  AR.tx = wx - (mx * c + mz * s);
  AR.tz = wz - (-mx * s + mz * c);
  world.rotation.set(0, a, 0);
  world.position.set(AR.tx, AR.floorY ?? 0, AR.tz);
  world.visible = true;
  AR.aligned = true;
}

function worldToMap(wx, wz) {
  const dx = wx - AR.tx, dz = wz - AR.tz, c = Math.cos(AR.alpha), s = Math.sin(AR.alpha);
  return [dx * c - dz * s, dx * s + dz * c];
}

AR.requestAlign = function (pose) { AR.pendingAlign = pose; };

/* Reorientar: "estou neste ponto do mapa (mx, mz), de frente para a direção myaw".
   Usa a posição do corpo e a direção do celular agora. Precisa do celular em pé. */
AR.reorient = function (mx, mz, myaw) {
  const b = AR.lastBody;
  if (!b || !AR.aligned) return 'sem-pose';
  if (Math.abs(b.fy) > 0.7) return 'celular-deitado';
  align(b.x, b.z, b.yaw, mx, mz, myaw);
  return 'ok';
};

/* Modo coleta: o primeiro ponto vira a origem do mapa (0, 0), com a seta do QR apontando para -z. */
AR.setOrigin = function (wx, wz, wyaw) { align(wx, wz, wyaw, 0, 0, 0); };
AR.toMap = function (wx, wz) { return worldToMap(wx, wz); };
// Pose para "marcar aqui": ponto do chão onde o celular aponta (hit-test recente) ou a posição do celular.
AR.markPose = function () {
  const v = AR.lastViewer;
  if (!v) return null;
  const h = AR.lastHit;
  const useHit = h && v.t - h.t < 400 && Math.hypot(h.x - v.x, h.z - v.z) < 1.5;
  return { x: useHit ? h.x : v.x, z: useHit ? h.z : v.z, heading: v.yaw, source: useHit ? 'hit' : 'viewer' };
};

/* ------------------------------ WebXR ------------------------------- */
let xrFrames = 0, hitSource = null, steady = 0, prevYaw = 0;

AR.isXRSupported = async function () {
  try { return !!(navigator.xr && await navigator.xr.isSessionSupported('immersive-ar')); }
  catch { return false; }
};

AR.startXR = async function ({ overlay, incam }) {
  const optionalFeatures = ['dom-overlay', 'hit-test'];
  if (incam) optionalFeatures.push('camera-access');
  const session = await navigator.xr.requestSession('immersive-ar', {
    requiredFeatures: ['local'], optionalFeatures, domOverlay: { root: overlay },
  });
  AR.session = session;
  AR.mode = 'xr';
  xrFrames = 0; steady = 0; AR.stopScan();
  qrFix = { id: null, samples: [] };
  AR.floorY = null; AR.floorSrc = null;
  session.addEventListener('end', onXREnd);
  renderer.xr.setReferenceSpaceType('local');
  renderer.xr.setFramebufferScaleFactor(XR_SCALE);   // menos pixels por quadro: mais fluido (e gravando a tela)
  await renderer.xr.setSession(session);
  try {
    const viewer = await session.requestReferenceSpace('viewer');
    hitSource = await session.requestHitTestSource({ space: viewer });
  } catch (e) { hitSource = null; console.warn('hit-test indisponível', e); }
  const feats = session.enabledFeatures;
  AR.incam = !!incam && (!feats || feats.includes('camera-access'));
  AR.incamStats = { frames: 0, found: 0, flip: null };
  return { incam: AR.incam };
};

function onXREnd() {
  hitSource?.cancel?.(); hitSource = null;
  AR.stopScan();
  if (pendingRead) { try { renderer.getContext().deleteSync(pendingRead.fence); } catch { /* ok */ } pendingRead = null; qrBusy = 0; }
  AR.session = null; AR.mode = null; AR.aligned = false; AR.incam = false;
  world.visible = false;
  camBinding = null;
  AR.onEnd?.();
}

AR.endXR = function () {
  return new Promise(res => {
    if (!AR.session) return res();
    const prev = AR.onEnd;
    AR.onEnd = () => { AR.onEnd = prev; res(); };
    AR.session.end().catch(() => { AR.onEnd = prev; res(); });
  });
};

// Chão: maior confiança para superfícies horizontais abaixo do celular.
function updateFloor(frame, ref, vp, t) {
  if (!hitSource) return;
  const hits = frame.getHitTestResults(hitSource);
  if (!hits.length) return;
  const p = hits[0].getPose(ref);
  if (!p) return;
  const o = p.transform.orientation;
  _q.set(o.x, o.y, o.z, o.w);
  _v.set(0, 1, 0).applyQuaternion(_q);
  const y = p.transform.position.y;
  if (_v.y < 0.9 || y > vp.y - 0.5) return;
  AR.lastHit = { x: p.transform.position.x, y, z: p.transform.position.z, t };
  if (AR.floorSrc !== 'hit') { AR.floorY = y; AR.floorSrc = 'hit'; }
  else AR.floorY += (y - AR.floorY) * 0.1;
}

/* ----------------- QR dentro do AR (camera-access, experimental) ----------------- */
let camBinding = null, camGL = null, lastCamScan = 0, lastQrAlign = { id: null, t: 0 };
// Leituras recentes do mesmo QR (coordenadas do AR). O QR não se mexe: a média ponderada
// (mais peso para leituras de perto) fica mais precisa que uma leitura só.
let qrFix = { id: null, samples: [] };
let scanUntil = 0, scanStopAt = 0;

/* Leitura pelo botão: procura um QR por até `ms` (resolução maior, mais vezes por segundo).
   Achou: junta mais ~0,7 s de leituras do mesmo QR (média) e para. */
AR.scanNow = function (ms = 12000) {
  scanUntil = performance.now() + ms; scanStopAt = 0; AR.scanning = true;
};
AR.stopScan = function () { scanUntil = 0; scanStopAt = 0; AR.scanning = false; };

function setupCamGL(gl, w, h) {
  const key = w + 'x' + h;
  camGL ||= {};
  if (camGL[key]) return camGL[key];
  const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
  const prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, '#version 300 es\nin vec2 p; out vec2 uv; void main(){ uv = p*0.5+0.5; gl_Position = vec4(p,0.,1.); }'));
  gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, '#version 300 es\nprecision mediump float; in vec2 uv; uniform sampler2D t; uniform float f; uniform float z; out vec4 o; void main(){ vec2 c = 0.5 + (uv - 0.5) * z; o = texture(t, vec2(c.x, f > 0.5 ? 1.0 - c.y : c.y)); }'));
  gl.linkProgram(prog);
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const vbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, 'p');
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  gl.bindVertexArray(null);
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  const fbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  camGL[key] = { w, h, prog, vao, vbo, tex, fbo, uT: gl.getUniformLocation(prog, 't'), uF: gl.getUniformLocation(prog, 'f'), uZ: gl.getUniformLocation(prog, 'z') };
  return camGL[key];
}

function camScan(frame, pose, t) {
  const now = performance.now();
  if (AR.scanning) {
    if (scanStopAt && now > scanStopAt) { AR.stopScan(); AR.onScanState?.('found'); return; }
    if (!scanStopAt && now > scanUntil) { AR.stopScan(); AR.onScanState?.('timeout'); return; }
  }
  const gl = renderer.getContext();
  pollReadback(gl, now);
  const manual = AR.scanning;
  if (!manual && !AR.autoScan && !AR.mapping) return;
  // Um quadro por vez: só pega outro quando o worker devolver o anterior.
  if (qrBusy && now - qrBusy < 1500) return;
  if (now - lastCamScan < (manual ? 150 : 300) || (!AR.venue && !AR.mapping)) return;
  const view = pose.views[0];
  if (!view?.camera || !getQrWorker()) return;
  lastCamScan = now;
  try {
    camBinding ||= new XRWebGLBinding(AR.session, gl);
    const camTex = camBinding.getCameraImage(view.camera);
    if (!camTex) return;
    // Recorte central na resolução original da câmera (zoom) ou a imagem inteira, no máximo ~1000 px.
    const zoom = manual ? SCAN_ZOOMS[Math.floor(AR.incamStats.frames / 2) % SCAN_ZOOMS.length] : 1;
    let w = Math.round(view.camera.width * zoom), h = Math.round(view.camera.height * zoom);
    const cap = (manual ? 1000 : 600) / Math.max(w, h);
    if (cap < 1) { w = Math.round(w * cap); h = Math.round(h * cap); }
    const C = setupCamGL(gl, w, h);
    // Não sabemos de antemão se a textura vem de cabeça para baixo: alterna até achar e memoriza.
    const flip = AR.incamStats.flip ?? (AR.incamStats.frames % 2 === 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, C.fbo);
    gl.viewport(0, 0, w, h);
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE); gl.disable(gl.SCISSOR_TEST);
    gl.colorMask(true, true, true, true);
    gl.useProgram(C.prog); gl.bindVertexArray(C.vao);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, camTex); gl.uniform1i(C.uT, 0); gl.uniform1f(C.uF, flip ? 1 : 0); gl.uniform1f(C.uZ, zoom);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    // Leitura assíncrona (PBO + fence): a GPU copia em segundo plano, sem travar o quadro.
    if (!C.pbo) { C.pbo = gl.createBuffer(); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, C.pbo); gl.bufferData(gl.PIXEL_PACK_BUFFER, w * h * 4, gl.STREAM_READ); }
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, C.pbo);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    gl.bindVertexArray(null);
    renderer.resetState();
    AR.incamStats.frames++;
    // guarda as matrizes da câmera deste quadro: a resposta chega depois, com o celular já em outro lugar
    const job = ++qrJob;
    qrJobs.set(job, { w, h, flip, manual, zoom, view: { projectionMatrix: Float32Array.from(view.projectionMatrix), transform: { matrix: Float32Array.from(view.transform.matrix) } } });
    qrBusy = now;
    pendingRead = { C, fence, job, w, h, t: now };
  } catch (e) {
    renderer.resetState();
    if (AR.debug) console.warn('camScan', e);
  }
}

let qrWorker = null, qrJob = 0, qrBusy = 0, pendingRead = null;

// Quando a cópia da GPU terminar, manda os pixels para o worker decodificar.
function pollReadback(gl, now) {
  const p = pendingRead;
  if (!p) return;
  const st = gl.clientWaitSync(p.fence, 0, 0);
  if (st === gl.TIMEOUT_EXPIRED) { if (now - p.t > 1500) { gl.deleteSync(p.fence); pendingRead = null; qrBusy = 0; qrJobs.delete(p.job); } return; }
  gl.deleteSync(p.fence);
  pendingRead = null;
  if (st === gl.WAIT_FAILED) { qrBusy = 0; qrJobs.delete(p.job); return; }
  const px = new Uint8Array(p.w * p.h * 4);
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, p.C.pbo);
  gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, px);
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
  qrWorker.postMessage({ job: p.job, buf: px.buffer, w: p.w, h: p.h }, [px.buffer]);
}
const qrJobs = new Map();
function getQrWorker() {
  if (qrWorker) return qrWorker;
  try {
    qrWorker = new Worker(new URL('./qrworker.js', import.meta.url));
    qrWorker.onmessage = ({ data }) => {
      qrBusy = 0;
      const j = qrJobs.get(data.job); qrJobs.delete(data.job);
      if (!j || !data.code || !AR.session) return;
      AR.incamStats.flip = j.flip;
      AR.incamStats.found++;
      const now = performance.now();
      AR.incamStats.zoom = j.zoom;
      if (alignFromCameraQR(data.code, j.view, j.w, j.h, now, j.zoom) && j.manual && AR.scanning && !scanStopAt) scanStopAt = now + 700;
    };
    qrWorker.onerror = e => { console.warn('qrworker', e.message); qrBusy = 0; };
  } catch (e) { console.warn('Worker indisponível', e); qrWorker = null; }
  return qrWorker;
}

const _invP = new THREE.Matrix4(), _M = new THREE.Matrix4(), _o = new THREE.Vector3(), _d = new THREE.Vector3();

function alignFromCameraQR(code, view, w, h, t, zoom = 1) {
  const m = String(code.data).trim().match(/^MOVAR:([\w-]+):([\w-]+)$/i);
  if (!m) return;
  const qrVenue = m[1], id = m[2].toUpperCase();
  let q = null;
  if (!AR.mapping) {
    if (!AR.venue || (qrVenue !== AR.venue.id && qrVenue !== AR.venue.qrVenue)) return;
    q = AR.venue.byId[id];
    if (!q?.qr) return;
  }
  if (AR.mapping && lastQrAlign.id === id && t - lastQrAlign.t < 1200) return;
  const L = code.location;
  const px = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const sidePx = (px(L.topLeftCorner, L.topRightCorner) + px(L.topRightCorner, L.bottomRightCorner) +
    px(L.bottomRightCorner, L.bottomLeftCorner) + px(L.bottomLeftCorner, L.topLeftCorner)) / 4;
  if (sidePx < QR_MIN_PX) { AR.incamStats.reject = 'pequeno'; return; }

  _invP.fromArray(view.projectionMatrix).invert();
  _M.fromArray(view.transform.matrix);
  _o.setFromMatrixPosition(_M);
  const floor = AR.floorY ?? (_o.y - EYE_HEIGHT);
  const pts = [L.topLeftCorner, L.topRightCorner, L.bottomRightCorner, L.bottomLeftCorner].map(c => {
    _d.set(((c.x + 0.5) / w * 2 - 1) * zoom, (1 - (c.y + 0.5) / h * 2) * zoom, 0.5).applyMatrix4(_invP).transformDirection(_M);
    if (_d.y > -0.05) return null;
    const k = (floor - _o.y) / _d.y;
    return [_o.x + _d.x * k, _o.z + _d.z * k];
  });
  if (pts.some(p => !p)) return;
  const e = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const size = (e(pts[0], pts[1]) + e(pts[1], pts[2]) + e(pts[2], pts[3]) + e(pts[3], pts[0])) / 4;
  AR.incamStats.sizeM = size;
  let ratio = 1;
  if (AR.floorSrc === 'hit') {
    // Chão detectado pelo ARCore: confiável. Não corrige pelo tamanho, então o QR pode ter
    // qualquer tamanho (ex.: na tela de um tablet); só descarta medidas absurdas.
    if (size < 0.05 || size > 0.6) { AR.incamStats.reject = 'tamanho'; return; }
  } else {
    // Sem chão do ARCore ainda: o tamanho conhecido do QR corrige a altura (tudo escala com ela).
    ratio = (AR.qrOverride || AR.venue?.qrSizeM || AR.qrSizeM || 0.15) / size;
    if (ratio < 0.4 || ratio > 2.5) { AR.incamStats.reject = 'tamanho'; return; }
    AR.floorY = _o.y - (_o.y - floor) * ratio;
    AR.floorSrc = 'qr';
  }
  const P = pts.map(([x, z]) => [_o.x + (x - _o.x) * ratio, _o.z + (z - _o.z) * ratio]);
  const cx = (P[0][0] + P[1][0] + P[2][0] + P[3][0]) / 4, cz = (P[0][1] + P[1][1] + P[2][1] + P[3][1]) / 4;
  const ux = (P[0][0] + P[1][0] - P[2][0] - P[3][0]) / 2, uz = (P[0][1] + P[1][1] - P[2][1] - P[3][1]) / 2;
  const d = Math.hypot(cx - _o.x, cz - _o.z);
  if (d > QR_MAX_DIST) { AR.incamStats.reject = 'longe'; return; }
  AR.incamStats.reject = null;
  lastQrAlign = { id, t };
  if (AR.mapping) { AR.onQRWorld?.({ qrVenue, id, x: cx, z: cz, heading: headingOf(ux, uz), source: 'camera' }); return true; }

  // Funde com as leituras recentes do mesmo QR (até 8, últimos 6 s).
  if (qrFix.id !== id) qrFix = { id, samples: [] };
  const first = !qrFix.samples.length || t - qrFix.samples[qrFix.samples.length - 1].t > 6000;
  if (first) qrFix.samples = [];
  qrFix.samples.push({ x: cx, z: cz, yaw: headingOf(ux, uz), w: 1 / Math.max(0.5, d) ** 2, t });
  if (qrFix.samples.length > 8) qrFix.samples.shift();
  let W = 0, X = 0, Z = 0, sn = 0, cs = 0;
  for (const s of qrFix.samples) { W += s.w; X += s.x * s.w; Z += s.z * s.w; sn += Math.sin(s.yaw) * s.w; cs += Math.cos(s.yaw) * s.w; }
  align(X / W, Z / W, Math.atan2(sn, cs), q.x, q.z, (q.headingDeg || 0) * Math.PI / 180);
  AR.pendingAlign = null;
  AR.onQR?.(q.id, { first, samples: qrFix.samples.length, dist: d, sidePx });
  return true;
}

/* ------------------------- MODO COMPATÍVEL --------------------------- */
// Sem WebXR: vídeo da câmera + giroscópio (só rotação). Código do demo, com filtro One Euro.
const orient = { has: false, alpha: 0, beta: 0, gamma: 0, needsReset: true, source: null, hasGyro: false };
const yawOffset = new THREE.Quaternion();
const drag = { yaw: 0, pitch: -0.45, active: false, x: 0, y: 0 };
const keys = new Set();
const _euler = new THREE.Euler(), _q0 = new THREE.Quaternion(), _qDev = new THREE.Quaternion(), _qTarget = new THREE.Quaternion();
const _q1 = new THREE.Quaternion(-Math.sqrt(0.5), 0, 0, Math.sqrt(0.5));
const _zee = new THREE.Vector3(0, 0, 1), _yAxis = new THREE.Vector3(0, 1, 0);

function onDeviceOrientation(e) {
  if (e.alpha == null) return;
  const src = e.type === 'deviceorientationabsolute' || e.absolute ? 'absolute' : 'relative';
  if (orient.source === 'relative' && src === 'absolute') return;
  if (orient.source !== src) { orient.source = src; orient.needsReset = true; }
  orient.has = true;
  orient.alpha = e.alpha; orient.beta = e.beta; orient.gamma = e.gamma;
}

class OneEuro {
  constructor(minCutoff = 1, beta = 0.5, dCutoff = 1) { this.config(minCutoff, beta); this.dCutoff = dCutoff; this.reset(); }
  config(minCutoff, beta) { this.minCutoff = minCutoff; this.beta = beta; }
  reset() { this.x = null; this.dx = 0; this.t = null; }
  static alpha(cutoff, dt) { const tau = 1 / (2 * Math.PI * cutoff); return 1 / (1 + tau / dt); }
  filter(x, t) {
    if (this.x === null) { this.x = x; this.t = t; return x; }
    const dt = Math.max(1e-3, t - this.t); this.t = t;
    const dxRaw = (x - this.x) / dt;
    this.dx += OneEuro.alpha(this.dCutoff, dt) * (dxRaw - this.dx);
    const cutoff = this.minCutoff + this.beta * Math.abs(this.dx);
    this.x += OneEuro.alpha(cutoff, dt) * (x - this.x);
    return this.x;
  }
}
const stab = { yaw: new OneEuro(), pitch: new OneEuro(), roll: new OneEuro(), reset: true, lastYawRaw: 0, yawUnwrapped: 0 };
const _eOut = new THREE.Euler();

function updateFallbackCamera(dt) {
  if (orient.has) {
    const d = THREE.MathUtils.degToRad;
    _euler.set(d(orient.beta), d(orient.alpha), -d(orient.gamma), 'YXZ');
    _qDev.setFromEuler(_euler).multiply(_q1);
    _qDev.multiply(_q0.setFromAxisAngle(_zee, -d(screen.orientation?.angle || 0)));
    if (orient.needsReset) {
      yawOffset.setFromAxisAngle(_yAxis, -yawFromQuat(_qDev));
      orient.needsReset = false; stab.reset = true;
    }
    _qTarget.copy(yawOffset).multiply(_qDev);
    _eOut.setFromQuaternion(_qTarget, 'YXZ');
    const now = performance.now() / 1000;
    const yaw = _eOut.y, pitch = _eOut.x, roll = _eOut.z;
    if (stab.reset) { stab.yaw.reset(); stab.pitch.reset(); stab.roll.reset(); stab.lastYawRaw = yaw; stab.yawUnwrapped = yaw; stab.reset = false; }
    let dy = yaw - stab.lastYawRaw;
    if (dy > Math.PI) dy -= 2 * Math.PI;
    if (dy < -Math.PI) dy += 2 * Math.PI;
    stab.lastYawRaw = yaw; stab.yawUnwrapped += dy;
    const strong = !orient.hasGyro;
    stab.yaw.config(strong ? 0.25 : 0.8, strong ? 0.6 : 1.0);
    stab.pitch.config(strong ? 0.35 : 1.0, 0.5);
    stab.roll.config(0.3, 0.3);
    camera.quaternion.setFromEuler(_eOut.set(stab.pitch.filter(pitch, now), stab.yaw.filter(stab.yawUnwrapped, now), stab.roll.filter(roll, now) * 0.3, 'YXZ'));
  } else {
    if (keys.has('q') || keys.has('arrowleft')) drag.yaw += 1.6 * dt;
    if (keys.has('e') || keys.has('arrowright')) drag.yaw -= 1.6 * dt;
    camera.rotation.set(drag.pitch, drag.yaw, 0, 'YXZ');
  }
  // WASD: anda no plano (teste no desktop)
  const fwd = (keys.has('w') || keys.has('arrowup') ? 1 : 0) - (keys.has('s') || keys.has('arrowdown') ? 1 : 0);
  const side = (keys.has('d') ? 1 : 0) - (keys.has('a') ? 1 : 0);
  if (fwd || side) {
    const y = yawFromQuat(camera.quaternion), sp = 1.3 * dt;
    camera.position.x += (-Math.sin(y) * fwd + Math.cos(y) * side) * sp;
    camera.position.z += (-Math.cos(y) * fwd - Math.sin(y) * side) * sp;
  }
}

AR.startFallback = async function (bgVideo, stream) {
  // zera a direção antes de qualquer await: o alinhamento pendente pode rodar no próximo frame
  orient.needsReset = true;
  drag.yaw = 0; drag.pitch = -0.45;
  camera.rotation.set(drag.pitch, drag.yaw, 0, 'YXZ');
  AR.mode = 'fallback';
  AR.floorY = 0; AR.floorSrc = 'fixed';
  camera.position.set(0, FALLBACK_EYE, 0);
  grid.visible = !stream;
  if (stream) { bgVideo.srcObject = stream; try { await bgVideo.play(); bgVideo.classList.add('on'); } catch { /* ok */ } }
  if (typeof DeviceOrientationEvent !== 'undefined' && DeviceOrientationEvent.requestPermission) {
    try { await DeviceOrientationEvent.requestPermission(); } catch { /* ok */ }
  }
  window.addEventListener('deviceorientation', onDeviceOrientation);
  window.addEventListener('deviceorientationabsolute', onDeviceOrientation);
  orient.needsReset = true;
  drag.yaw = 0; drag.pitch = -0.45;
  document.body.classList.add('fallback-active');
};

AR.stopFallback = function (bgVideo) {
  window.removeEventListener('deviceorientation', onDeviceOrientation);
  window.removeEventListener('deviceorientationabsolute', onDeviceOrientation);
  document.body.classList.remove('fallback-active');
  grid.visible = false;
  bgVideo.classList.remove('on');
  bgVideo.srcObject = null;
  AR.mode = null; AR.aligned = false; world.visible = false;
};

// No modo compatível, recentraliza a direção mantendo a posição atual no mapa.
AR.recenter = function (mapPose) {
  orient.needsReset = true; stab.reset = true; drag.yaw = 0;
  if (mapPose) AR.pendingAlign = mapPose;
};

window.addEventListener('pointerdown', e => {
  if (AR.mode !== 'fallback' || orient.has || e.target.closest('button,.hud-top,.hud-bottom')) return;
  drag.active = true; drag.x = e.clientX; drag.y = e.clientY;
});
window.addEventListener('pointermove', e => {
  if (!drag.active) return;
  drag.yaw += (e.clientX - drag.x) * 0.005;
  drag.pitch = THREE.MathUtils.clamp(drag.pitch + (e.clientY - drag.y) * 0.005, -1.4, 1.4);
  drag.x = e.clientX; drag.y = e.clientY;
});
window.addEventListener('pointerup', () => (drag.active = false));
window.addEventListener('keydown', e => { if (AR.mode === 'fallback') keys.add(e.key.toLowerCase()); });
window.addEventListener('keyup', e => keys.delete(e.key.toLowerCase()));

/* ------------------------------- LOOP ------------------------------- */
let lastT = 0, drewLast = false;
renderer.setAnimationLoop((t, frame) => {
  const dt = Math.min(0.1, (t - lastT) / 1000); lastT = t;
  if (!AR.mode && !renderer.xr.isPresenting) {   // fora do AR (hub, telas): não desenha nada
    if (drewLast) { renderer.clear(); drewLast = false; }
    return;
  }
  drewLast = true;
  if (AR.mode === 'fallback' && !renderer.xr.isPresenting) updateFallbackCamera(dt);

  let vp = null, vq = null, xrPose = null;
  if (frame && AR.session) {
    const ref = renderer.xr.getReferenceSpace();
    xrPose = frame.getViewerPose(ref);
    if (xrPose && !xrPose.emulatedPosition) {
      xrFrames++;
      vp = xrPose.transform.position; vq = xrPose.transform.orientation;
      updateFloor(frame, ref, vp, t);
    }
  } else if (AR.mode === 'fallback') {
    vp = camera.position; vq = camera.quaternion;
  }

  if (vp) {
    _q.set(vq.x, vq.y, vq.z, vq.w);
    const wyaw = yawFromQuat(_q);
    AR.lastViewer = { x: vp.x, y: vp.y, z: vp.z, yaw: wyaw, t };
    // Alinhamento vindo do leitor (antes do AR): espera o ARCore estabilizar e o celular ficar parado.
    steady = Math.abs(wrapPi(wyaw - prevYaw)) < 0.012 ? steady + 1 : 0;
    prevYaw = wyaw;
    if (AR.pendingAlign && (AR.mode === 'fallback' || (xrFrames > 30 && steady > 12) || xrFrames > 150)) {
      if (AR.floorY == null) { AR.floorY = vp.y - EYE_HEIGHT; AR.floorSrc = 'estimate'; }
      const p = AR.pendingAlign;
      align(vp.x, vp.z, wyaw, p.x, p.z, p.yaw);
      AR.pendingAlign = null;
    }
    if (AR.aligned) {
      world.position.y = AR.floorY ?? 0;
      // Posição do corpo: recua na direção da câmera (zero com o celular apontado para o chão).
      const back = AR.mode === 'xr' ? BODY_BACK : 0;
      _f.set(0, 0, -1).applyQuaternion(_q);
      AR.lastBody = { x: vp.x - _f.x * back, z: vp.z - _f.z * back, yaw: wyaw, fy: _f.y };
      const [mx, mz] = worldToMap(AR.lastBody.x, AR.lastBody.z);
      AR.onPose?.({ x: mx, z: mz, yaw: wyaw - AR.alpha, height: vp.y - (AR.floorY ?? 0) });
    }
  }

  animateRoute(t / 1000);
  renderer.render(scene, camera);
  if (xrPose && AR.incam) camScan(frame, xrPose, t);
});

window.addEventListener('resize', () => {
  if (renderer.xr.isPresenting) return;
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});
