/* Decodifica QR fora da thread principal (o jsQR é pesado e travava o AR). */
importScripts('https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.min.js');
self.onmessage = e => {
  const { job, buf, w, h } = e.data;
  let code = null;
  try {
    const r = self.jsQR(new Uint8ClampedArray(buf), w, h, { inversionAttempts: 'dontInvert' });
    if (r) code = { data: r.data, location: r.location };
  } catch { /* imagem ruim: ignora */ }
  self.postMessage({ job, code });
};
