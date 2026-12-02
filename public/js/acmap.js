// TexBaked: leitura de mapas do AssaultCube (.cgz) e luz igual à do jogo.
// Formato e luz conforme o código-fonte do AC (world.h, worldio.cpp, worldlight.cpp).
import * as THREE from 'three';
import { gunzipSync } from 'three/addons/libs/fflate.module.js';

export const SOLID = 0, CORNER = 1, FHF = 2, CHF = 3, SPACE = 4, SEMISOLID = 5;
const LIGHT = 1, MAPMODEL = 9;

export function parseCGZ(bytes) {
  const raw = gunzipSync(new Uint8Array(bytes));
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const head = String.fromCharCode(...raw.subarray(0, 4));
  if (head !== 'CUBE' && head !== 'ACMP') throw new Error('Não é um mapa do AssaultCube (.cgz).');
  const version = dv.getInt32(4, true);
  let headersize = dv.getInt32(8, true);
  const sfactor = dv.getInt32(12, true), numents = dv.getInt32(16, true);
  if (sfactor < 6 || sfactor > 11) throw new Error('Tamanho de mapa inválido.');
  const title = new TextDecoder('latin1').decode(raw.subarray(20, 148)).replace(/\0.*$/s, '');
  const base = 916, full = 980;
  if (headersize < base) headersize = base;
  let waterlevel = -100000, ambient = 0;
  if (version >= 4 && headersize >= full) {
    waterlevel = dv.getInt32(base, true) / (version < 10 ? 1 : 10);
    ambient = dv.getInt32(base + 12, true);
  }
  let o = version >= 9 ? headersize : Math.min(headersize, full);
  if (version < 9 && headersize > full) o = headersize; // mediareq antigo
  const entSize = version < 10 ? 12 : 16;
  const ents = [];
  for (let i = 0; i < numents; i++, o += entSize) {
    ents.push({ x: dv.getInt16(o, true), y: dv.getInt16(o + 2, true), z: dv.getInt16(o + 4, true), attr1: dv.getInt16(o + 6, true),
      type: raw[o + 8], attr2: raw[o + 9], attr3: raw[o + 10], attr4: raw[o + 11] });
  }
  for (const e of ents) if (e.type === LIGHT && e.attr1 >= 0) { if (!e.attr2) e.attr2 = 255; if (e.attr1 > 32) e.attr1 = 32; }
  // cubos (codificação por repetição)
  const ssize = 1 << sfactor, n = ssize * ssize;
  const type = new Uint8Array(n), floor = new Int8Array(n), ceil = new Int8Array(n), wtex = new Uint8Array(n), ftex = new Uint8Array(n),
    ctex = new Uint8Array(n), vdelta = new Uint8Array(n), utex = new Uint8Array(n);
  let s = 0, last = -1;
  const get = () => (o < raw.length ? raw[o++] : 0);
  const copy = (d, t) => { type[d] = type[t]; floor[d] = floor[t]; ceil[d] = ceil[t]; wtex[d] = wtex[t]; ftex[d] = ftex[t]; ctex[d] = ctex[t]; vdelta[d] = vdelta[t]; utex[d] = utex[t]; };
  while (s < n && o < raw.length) {
    let t = get();
    if (t === 255) { const c = get(); for (let i = 0; i < c && s < n; i++) copy(s++, last); continue; }
    if (t === 254) { copy(s, last); get(); get(); last = s++; continue; }
    if (t === SOLID) { type[s] = SOLID; floor[s] = 0; ceil[s] = 16; utex[s] = wtex[s] = get(); vdelta[s] = get(); if (version <= 2) { get(); get(); } }
    else {
      if (t === 253) t = SOLID;
      if (t >= 6) break;
      type[s] = t; floor[s] = get(); ceil[s] = get();
      if (floor[s] >= ceil[s]) floor[s] = ceil[s] - 1;
      wtex[s] = get(); ftex[s] = get(); ctex[s] = get();
      if (version <= 2) { get(); get(); }
      vdelta[s] = get();
      utex[s] = version >= 2 ? get() : wtex[s];
      if (version >= 5) get();
    }
    last = s++;
  }
  return { version, title, sfactor, ssize, ambient, waterlevel, ents, type, floor, ceil, wtex, ftex, ctex, vdelta, utex };
}

// luz do AC: ambiente + raios de cada luz acumulando cubo a cubo, depois filtro mediano
export function calcLight(map) {
  const { ssize, type, ents } = map, n = ssize * ssize;
  const R = new Uint8Array(n), G = new Uint8Array(n), B = new Uint8Array(n);
  let ar = (map.ambient >> 16) & 255, ag = (map.ambient >> 8) & 255, ab = map.ambient & 255;
  if (!ar && !ag) { if (!ab) ab = 10; ar = ag = ab; }
  R.fill(ar); G.fill(ag); B.fill(ab);
  const solid = i => type[i] === SOLID;
  const lightscale = 4, PRECF = 4096;
  const colorAmbient = map.ambient > 0xff;
  const ray = (bx, by, L) => {
    const lx = L.x, ly = L.y, dx = bx - lx, dy = by - ly, dist = Math.sqrt(dx * dx + dy * dy);
    if (dist < 1) return;
    const reach = L.attr1, steps = Math.floor(reach * reach * 1.6 / dist);
    let x = Math.floor(lx * PRECF), y = Math.floor(ly * PRECF);
    const stepx = Math.floor(dx / steps * PRECF), stepy = Math.floor(dy / steps * PRECF);
    const colored = L.attr3 || L.attr4;
    let l = Math.floor(L.attr2 * PRECF / lightscale), stepl = Math.floor(L.attr2 * PRECF / steps / lightscale);
    let g = Math.floor((colored ? L.attr3 : L.attr2) * PRECF / lightscale), stepg = Math.floor((colored ? L.attr3 : L.attr2) * PRECF / steps / lightscale);
    let b = Math.floor((colored ? L.attr4 : L.attr2) * PRECF / lightscale), stepb = Math.floor((colored ? L.attr4 : L.attr2) * PRECF / steps / lightscale);
    for (let i = 0; i < steps; i++) {
      const cx = x >> 12, cy = y >> 12;
      if (cx < 0 || cy < 0 || cx >= ssize || cy >= ssize) return;
      const k = cy * ssize + cx;
      if (colored || colorAmbient) {
        R[k] = Math.min((l >> 12) + R[k], 255); G[k] = Math.min((g >> 12) + G[k], 255); B[k] = Math.min((b >> 12) + B[k], 255);
      } else { const v = Math.min((l >> 12) + R[k], 255); R[k] = G[k] = B[k] = v; }
      if (solid(k)) return;
      x += stepx; y += stepy; l -= stepl; g -= stepg; b -= stepb;
      stepl -= 25; stepg -= 25; stepb -= 25;
    }
  };
  for (const L of ents) {
    if (L.type !== LIGHT || L.attr1 <= 0) continue;
    const reach = L.attr1, sx = L.x - reach, ex = L.x + reach, sy = L.y - reach, ey = L.y + reach, s = 0.8;
    for (let x = sx; x <= ex; x += s * 2) { ray(x, sy, L); ray(x, ey, L); }
    for (let y = sy + s; y <= ey - s; y += s * 2) { ray(sx, y, L); ray(ex, y, L); }
  }
  // filtro mediano (o mesmo peso 2/1 do jogo)
  for (const C of [R, G, B]) {
    const src = C.slice();
    for (let y = 1; y < ssize - 1; y++) for (let x = 1; x < ssize - 1; x++) {
      const k = y * ssize + x;
      C[k] = (src[k] * 2 + src[k + 1] * 2 + src[k - 1] * 2 + src[k + ssize] * 2 + src[k - ssize] * 2 +
        src[k + ssize + 1] + src[k + ssize - 1] + src[k - ssize + 1] + src[k - ssize - 1]) / 14 | 0;
    }
  }
  return { R, G, B };
}

// malha do mapa (x do AC -> x, y do AC -> z, altura -> y), cor = tom da textura x luz x 2 (overbright do AC)
export function buildMapMesh(map, light) {
  const { ssize, type, floor, ceil, ftex, ctex, wtex, utex, vdelta } = map;
  const idx = (x, y) => Math.max(0, Math.min(ssize - 1, y)) * ssize + Math.max(0, Math.min(ssize - 1, x));
  const isSolid = (x, y) => { const t = type[idx(x, y)]; return t === SOLID || t === CORNER; };
  const pos = [], col = [];
  const tint = t => { const c = new THREE.Color().setHSL(((t * 0.137) % 1), 0.10, 0.5 + ((t * 0.53) % 1) * 0.18); return c; };
  const lightAt = (x, y) => { const k = idx(x, y); return [light.R[k] * 2 / 255, light.G[k] * 2 / 255, light.B[k] * 2 / 255]; };
  const quad = (p, c, t, flip, shade = 1) => {
    const order = flip ? [0, 2, 1, 0, 3, 2] : [0, 1, 2, 0, 2, 3];
    for (const k of order) { pos.push(...p[k]); const L = c[k]; col.push(t.r * L[0] * shade, t.g * L[1] * shade, t.b * L[2] * shade); }
  };
  const fh = (x, y, s) => type[s] === FHF ? floor[s] - vdelta[idx(x, y)] / 4 : floor[s];
  const ch = (x, y, s) => type[s] === CHF ? ceil[s] + vdelta[idx(x, y)] / 4 : ceil[s];
  let minF = 127, maxC = -128;
  for (let y = 1; y < ssize - 1; y++) for (let x = 1; x < ssize - 1; x++) {
    const s = idx(x, y);
    if (isSolid(x, y)) continue;
    minF = Math.min(minF, floor[s]); maxC = Math.max(maxC, ceil[s]);
    const corners = [[x, y], [x + 1, y], [x + 1, y + 1], [x, y + 1]];
    const lc = corners.map(([a, b]) => lightAt(a, b));
    // chão
    // xadrez sutil de 1 cubo no chão: dá noção de escala
    quad(corners.map(([a, b]) => [a, fh(a, b, s), b]), lc, tint(ftex[s]), true, (x + y) & 1 ? 1 : 0.93);
    // teto (textura 0 = céu)
    if (ctex[s] !== 0) quad(corners.map(([a, b]) => [a, ch(a, b, s), b]), lc, tint(ctex[s]).multiplyScalar(0.85), false);
    // paredes
    const sides = [[0, -1, [x, y], [x + 1, y]], [1, 0, [x + 1, y], [x + 1, y + 1]], [0, 1, [x + 1, y + 1], [x, y + 1]], [-1, 0, [x, y + 1], [x, y]]];
    for (const [dx, dy, A, B] of sides) {
      const nx = x + dx, ny = y + dy, ns = idx(nx, ny);
      const la = lightAt(...A), lb = lightAt(...B);
      // paredes com um leve sombreado por lado, só para ler a forma (o AC usa textura para isso)
      const side = dx !== 0 ? 0.86 : 0.74;
      const wall = (y0a, y0b, y1a, y1b, t) => quad([[A[0], y0a, A[1]], [B[0], y0b, B[1]], [B[0], y1b, B[1]], [A[0], y1a, A[1]]], [la, lb, lb, la], tint(t), false, side);
      if (isSolid(nx, ny)) { wall(fh(...A, s), fh(...B, s), ch(...A, s), ch(...B, s), wtex[ns]); continue; }
      if (floor[ns] > floor[s]) wall(fh(...A, s), fh(...B, s), Math.min(floor[ns], ceil[s]), Math.min(floor[ns], ceil[s]), wtex[ns]);
      if (ceil[ns] < ceil[s] && ctex[s] !== 0) wall(Math.max(ceil[ns], floor[s]), Math.max(ceil[ns], floor[s]), ch(...A, s), ch(...B, s), utex[ns]);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.computeVertexNormals();
  const mesh = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide }));
  mesh.userData.minFloor = minF; mesh.userData.maxCeil = maxC;
  return mesh;
}

// luz do AC num ponto (para o modelo: o jogo multiplica a textura do modelo por ela)
export function lightAtPoint(map, light, x, y) {
  const s = map.ssize;
  const xi = Math.max(0, Math.min(s - 2, Math.floor(x))), yi = Math.max(0, Math.min(s - 2, Math.floor(y))), fx = x - xi, fy = y - yi;
  const at = (C, a, b) => C[b * s + a];
  const bl = C => (at(C, xi, yi) * (1 - fx) + at(C, xi + 1, yi) * fx) * (1 - fy) + (at(C, xi, yi + 1) * (1 - fx) + at(C, xi + 1, yi + 1) * fx) * fy;
  return [bl(light.R) * 2 / 255, bl(light.G) * 2 / 255, bl(light.B) * 2 / 255];
}
export { LIGHT, MAPMODEL };
