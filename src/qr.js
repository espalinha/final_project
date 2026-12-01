/* Leitura de QR (câmera fora do AR) + pose do celular a partir dos cantos do QR no chão. */
import { dirOf } from './geo.js';

const JSQR_URL = 'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.min.js';

export function loadJsQR() {
  if (window.jsQR) return Promise.resolve();
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = JSQR_URL; s.onload = res; s.onerror = rej;
    document.head.appendChild(s);
  });
}

// "MOVAR:predio:3-Q1" → { venue: "predio", id: "3-Q1" }
export function parseQR(text) {
  const m = String(text).trim().match(/^MOVAR:([\w-]+):([\w-]+)$/i);
  return m ? { venue: m[1], id: m[2].toUpperCase() } : null;
}
export const qrPayload = (venueId, qrId) => `MOVAR:${venueId}:${qrId}`;

export const Cam = {
  stream: null,
  async get() {
    if (this.stream?.active) return this.stream;
    this.stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
    return this.stream;
  },
  stop() { this.stream?.getTracks().forEach(t => t.stop()); this.stream = null; },
};

/* Pose do celular no mapa a partir dos cantos do QR na imagem.
   Supõe celular apontado para o chão, em pé (retrato): topo da imagem = frente do celular.
   O topo impresso do QR ("↑ FRENTE") aponta para qr.headingDeg no mapa. */
export function poseFromCorners(c, w, h, qr, qrSizeM) {
  const up = [(c.tl.x + c.tr.x - c.bl.x - c.br.x) / 2, (c.tl.y + c.tr.y - c.bl.y - c.br.y) / 2];
  const phi = Math.atan2(-up[0], -up[1]);              // direção do QR em relação à frente do celular
  const yaw = (qr.headingDeg || 0) * Math.PI / 180 - phi;

  const edge = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const sidePx = (edge(c.tl, c.tr) + edge(c.tr, c.br) + edge(c.br, c.bl) + edge(c.bl, c.tl)) / 4;
  const cx = (c.tl.x + c.tr.x + c.br.x + c.bl.x) / 4, cy = (c.tl.y + c.tr.y + c.br.y + c.bl.y) / 4;
  const mpp = qrSizeM / sidePx;
  let f = -(h / 2 - cy) * mpp, r = (w / 2 - cx) * mpp;  // celular em relação ao centro do QR
  const mag = Math.hypot(f, r), MAX = 0.6;
  if (mag > MAX) { f *= MAX / mag; r *= MAX / mag; }
  const F = dirOf(yaw), R = [Math.cos(yaw), -Math.sin(yaw)];
  return {
    x: qr.x + f * F[0] + r * R[0],
    z: qr.z + f * F[1] + r * R[1],
    yaw, phiDeg: phi * 180 / Math.PI, offset: [f, r], sidePx,
  };
}

export const Scanner = {
  running: false, video: null, canvas: null, detector: null, onFrame: null,

  async open(video, onFrame) {
    this.video = video; this.onFrame = onFrame;
    video.srcObject = await Cam.get();
    await video.play();
    if (!window.jsQR) { try { await loadJsQR(); } catch { console.warn('jsQR indisponível'); } }
    if (!window.jsQR && !this.detector && 'BarcodeDetector' in window) {
      try { this.detector = new BarcodeDetector({ formats: ['qr_code'] }); } catch { /* sem suporte */ }
    }
    this.running = true;
    this.tick();
  },

  async tick() {
    if (!this.running) return;
    let r = null;
    try { r = await this.detect(); } catch { /* frame ruim */ }
    if (this.running) { this.onFrame?.(r); setTimeout(() => this.tick(), 90); }
  },

  // → { text, corners: {tl,tr,br,bl}, w, h } em pixels do frame do vídeo
  async detect() {
    const v = this.video;
    if (!v || v.readyState < 2 || !v.videoWidth) return null;
    if (window.jsQR) {
      this.canvas ||= document.createElement('canvas');
      const scale = Math.min(1, 720 / Math.max(v.videoWidth, v.videoHeight));
      const w = (this.canvas.width = Math.round(v.videoWidth * scale));
      const h = (this.canvas.height = Math.round(v.videoHeight * scale));
      const g = this.canvas.getContext('2d', { willReadFrequently: true });
      g.drawImage(v, 0, 0, w, h);
      const code = window.jsQR(g.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' });
      if (!code) return null;
      const L = code.location;
      return { text: code.data, corners: { tl: L.topLeftCorner, tr: L.topRightCorner, br: L.bottomRightCorner, bl: L.bottomLeftCorner }, w, h };
    }
    if (this.detector) {
      const [b] = await this.detector.detect(v);
      if (!b?.cornerPoints?.length) return null;
      const [tl, tr, br, bl] = b.cornerPoints; // ordem horária a partir do canto superior esquerdo
      return { text: b.rawValue, corners: { tl, tr, br, bl }, w: v.videoWidth, h: v.videoHeight };
    }
    return null;
  },

  close(keepCamera = false) {
    this.running = false;
    if (this.video) { this.video.pause(); this.video.srcObject = null; }
    if (!keepCamera) Cam.stop();
  },
};
