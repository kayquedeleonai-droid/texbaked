// Verificação de normais:
//  · normal map OpenGL x DirectX (canal verde): o campo de inclinação de um normal map certo é
//    "integrável" (rotacional ≈ 0); com o verde trocado, não. Compara as duas leituras.
//  · malha: faces viradas para dentro (winding) e normais do arquivo opostas às faces.
import { TriBVH } from './retopo/geo.js';
import { rayAll } from './retopo/remesh.js';

export function normalMapConvention(img, maxSize = 512) {
  const w0 = img.naturalWidth || img.width, h0 = img.naturalHeight || img.height;
  if (!w0 || !h0) return null;
  const k = Math.min(1, maxSize / Math.max(w0, h0)), W = Math.max(8, Math.round(w0 * k)), H = Math.max(8, Math.round(h0 * k));
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const cx = cv.getContext('2d', { willReadFrequently: true }); cx.drawImage(img, 0, 0, W, H);
  const d = cx.getImageData(0, 0, W, H).data;
  const px = new Float32Array(W * H), py = new Float32Array(W * H), ok = new Uint8Array(W * H);
  const nx = new Float32Array(W * H), ny = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) {
    const x = d[i * 4] / 127.5 - 1, y = d[i * 4 + 1] / 127.5 - 1, z = d[i * 4 + 2] / 127.5 - 1;
    nx[i] = x; ny[i] = y;
    if (z < 0.25 || d[i * 4 + 3] < 128) continue;
    // linha da imagem cresce para baixo: no OpenGL o verde aponta para cima
    px[i] = -x / z; py[i] = y / z; ok[i] = 1;
  }
  let eGL = 0, eDX = 0, used = 0, active = 0;
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const i = y * W + x, L = i - 1, R = i + 1, U = i - W, D = i + W;
    if (!ok[i] || !ok[L] || !ok[R] || !ok[U] || !ok[D]) continue;
    // borda de ilha / costura: salto grande na normal
    let jump = 0; for (const j of [L, R, U, D]) jump = Math.max(jump, Math.abs(nx[j] - nx[i]) + Math.abs(ny[j] - ny[i]));
    if (jump > 0.35) continue;
    const dpx_dy = (px[D] - px[U]) / 2, dpy_dx = (py[R] - py[L]) / 2;
    const cGL = Math.abs(dpx_dy - dpy_dx), cDX = Math.abs(dpx_dy + dpy_dx);
    if (cGL + cDX < 1e-3) continue; // plano ou só um eixo: não decide
    eGL += Math.min(cGL, 1); eDX += Math.min(cDX, 1); used++;
    if (Math.abs(nx[i]) + Math.abs(ny[i]) > 0.02) active++;
  }
  if (used < 200) return { convention: null, used, reason: 'pouco relevo para decidir' };
  const r = eDX / (eGL || 1e-9);
  return { convention: r > 1.25 ? 'opengl' : r < 0.8 ? 'directx' : null, ratio: r, used };
}

// faces para dentro / normais opostas, por amostragem
export function meshNormalCheck(model, { samples = 2500 } = {}) {
  const bvh = TriBVH.fromModel(model);
  const T = bvh.tri, nT = T.length / 9;
  // normais do arquivo na mesma ordem dos triângulos
  const N = [];
  for (const s of model.sets) { const a = s.geometry.attributes.normal.array; for (let i = 0; i < a.length; i++) N.push(a[i]); }
  const step = Math.max(1, Math.floor(nT / samples));
  let out = 0, inw = 0, agree = 0, disagree = 0;
  const eps = bvh.radius * 1e-4, far = bvh.radius * 4;
  for (let t = 0; t < nT; t += step) {
    const q = t * 9;
    const g = bvh.normalOf(t);
    const c = [(T[q] + T[q + 3] + T[q + 6]) / 3, (T[q + 1] + T[q + 4] + T[q + 7]) / 3, (T[q + 2] + T[q + 5] + T[q + 8]) / 3];
    const fn = [N[q] + N[q + 3] + N[q + 6], N[q + 1] + N[q + 4] + N[q + 7], N[q + 2] + N[q + 5] + N[q + 8]];
    const dn = fn[0] * g[0] + fn[1] * g[1] + fn[2] * g[2];
    if (dn > 1e-6) agree++; else if (dn < -1e-6) disagree++;
    // para fora: o raio na direção da face escapa e o raio para trás bate (paridade nos dois sentidos)
    const o1 = [c[0] + g[0] * eps, c[1] + g[1] * eps, c[2] + g[2] * eps], o2 = [c[0] - g[0] * eps, c[1] - g[1] * eps, c[2] - g[2] * eps];
    const hf = rayAll(bvh, o1, g).filter(x => x > 0 && x < far).length, hb = rayAll(bvh, o2, [-g[0], -g[1], -g[2]]).filter(x => x > 0 && x < far).length;
    if (hf % 2 === 0 && hb % 2 === 1) out++; else if (hf % 2 === 1 && hb % 2 === 0) inw++;
  }
  const decided = out + inw, nd = agree + disagree;
  const windingIn = decided > 20 && inw / decided > 0.6, oppose = nd > 20 && disagree / nd > 0.6;
  // normal do arquivo para dentro = (faces para dentro) XOR (normal oposta à face)
  const outwardKnown = decided > 20 && (inw / decided > 0.6 || out / decided > 0.6);
  return { windingIn, normalsIn: outwardKnown && (windingIn !== oppose), inwardFrac: decided ? inw / decided : 0, disagreeFrac: nd ? disagree / nd : 0, decided };
}
