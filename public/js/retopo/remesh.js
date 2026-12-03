// Remesh automático só de quads: grade de voxels → "surface nets" (cada aresta da grade que
// atravessa a superfície vira um quad) → gruda os vértices na referência → relaxa mantendo na superfície.
import { RMesh } from './mesh.js';
import { sub, add, mul, dot, norm, dist } from './geo.js';

// todos os cruzamentos de um raio infinito (o + t·d) com a malha
export function rayAll(bvh, o, d) {
  const T = bvh.tri, inv = [1 / d[0], 1 / d[1], 1 / d[2]], out = [];
  const stack = [0];
  while (stack.length) {
    const nd = bvh.nodes[stack.pop()], b = nd.box;
    let t0 = -Infinity, t1 = Infinity;
    for (let k = 0; k < 3; k++) {
      if (!isFinite(inv[k])) { if (o[k] < b[k] || o[k] > b[k + 3]) { t0 = 1; t1 = 0; } continue; }
      let a = (b[k] - o[k]) * inv[k], c = (b[k + 3] - o[k]) * inv[k];
      if (a > c) { const x = a; a = c; c = x; }
      t0 = Math.max(t0, a); t1 = Math.min(t1, c);
    }
    if (t0 > t1) continue;
    if (nd.l >= 0) { stack.push(nd.l, nd.r); continue; }
    for (let i = nd.s; i < nd.e; i++) {
      const q = bvh.idx[i] * 9;
      const e1x = T[q + 3] - T[q], e1y = T[q + 4] - T[q + 1], e1z = T[q + 5] - T[q + 2];
      const e2x = T[q + 6] - T[q], e2y = T[q + 7] - T[q + 1], e2z = T[q + 8] - T[q + 2];
      const px = d[1] * e2z - d[2] * e2y, py = d[2] * e2x - d[0] * e2z, pz = d[0] * e2y - d[1] * e2x;
      const det = e1x * px + e1y * py + e1z * pz; if (Math.abs(det) < 1e-14) continue;
      const id = 1 / det, sx = o[0] - T[q], sy = o[1] - T[q + 1], sz = o[2] - T[q + 2];
      const u = (sx * px + sy * py + sz * pz) * id; if (u < 0 || u > 1) continue;
      const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
      const v = (d[0] * qx + d[1] * qy + d[2] * qz) * id; if (v < 0 || u + v > 1) continue;
      out.push((e2x * qx + e2y * qy + e2z * qz) * id);
    }
  }
  out.sort((a, b) => a - b);
  // cruzamentos repetidos (raio passando numa aresta entre dois triângulos)
  const eps = bvh.radius * 1e-7, u = [];
  for (const t of out) if (!u.length || t - u[u.length - 1] > eps) u.push(t);
  return u;
}

export function surfaceArea(bvh) {
  const T = bvh.tri; let A = 0;
  for (let q = 0; q < T.length; q += 9) {
    const ux = T[q + 3] - T[q], uy = T[q + 4] - T[q + 1], uz = T[q + 5] - T[q + 2], vx = T[q + 6] - T[q], vy = T[q + 7] - T[q + 1], vz = T[q + 8] - T[q + 2];
    A += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
  }
  return A;
}

// Remesh com fluxo melhor: alinha a grade aos eixos principais do modelo, gera mais grosso e
// subdivide (Catmull-Clark) — os polos ficam os mesmos, mas a malha em volta vira grade regular.
export function remeshQuads(bvh, { faces = 2000, relax = 10, levels = 1, align = true, onProgress } = {}) {
  const t0 = performance.now();
  // eixos principais pelas normais (caixa → eixos da caixa)
  let Rm = [[1, 0, 0], [0, 1, 0], [0, 0, 1]], work = bvh;
  if (align) {
    Rm = principalAxes(bvh);
    const T = bvh.tri, U = new Float32Array(T.length);
    for (let q = 0; q < T.length; q += 3) { const p = [T[q], T[q + 1], T[q + 2]]; U[q] = dot(Rm[0], p); U[q + 1] = dot(Rm[1], p); U[q + 2] = dot(Rm[2], p); }
    work = new bvh.constructor(U);
  }
  const base = surfaceNets(work, { faces: faces / Math.pow(4, levels), relax: Math.max(4, relax >> 1) });
  let R = base.mesh;
  for (let l = 0; l < levels; l++) {
    R = catmullClark(R);
    snapAll(R, work, base.h);
    relaxVerts(R, work, R.v.map((_, i) => i), { strength: 0.5, iters: 3, keepBorder: false });
    onProgress?.((l + 1) / levels);
  }
  // volta para os eixos do mundo
  if (align) {
    const back = p => [Rm[0][0] * p[0] + Rm[1][0] * p[1] + Rm[2][0] * p[2], Rm[0][1] * p[0] + Rm[1][1] * p[1] + Rm[2][1] * p[2], Rm[0][2] * p[0] + Rm[1][2] * p[1] + Rm[2][2] * p[2]];
    R.v = R.v.map(p => p && back(p)); R.n = R.n.map(n => n && back(n));
  }
  R.f = R.f.map(f => { const fn = R.faceNormal(f), rn = f.reduce((s, i) => add(s, R.n[i]), [0, 0, 0]); return dot(fn, rn) < 0 ? f.slice().reverse() : f; });
  R._edges = null;
  return { mesh: R, ms: Math.round(performance.now() - t0), h: base.h, grid: base.grid, axes: Rm };
}

function snapAll(R, bvh, h) { R.v.forEach((p, i) => { if (!p) return; const c = bvh.closest(p, h * 4); if (c) { R.v[i] = c.point; R.n[i] = c.normal; } }); }

// eixos principais: autovetores da matriz de covariância das normais (ponderadas pela área), Jacobi 3×3
function principalAxes(bvh) {
  const T = bvh.tri, C = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let q = 0; q < T.length; q += 9) {
    const ux = T[q + 3] - T[q], uy = T[q + 4] - T[q + 1], uz = T[q + 5] - T[q + 2], vx = T[q + 6] - T[q], vy = T[q + 7] - T[q + 1], vz = T[q + 8] - T[q + 2];
    const n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx], a = Math.hypot(...n); if (!a) continue;
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) C[i][j] += n[i] * n[j] / a;
  }
  const V = [[1, 0, 0], [0, 1, 0], [0, 0, 1]], A = C.map(r => r.slice());
  for (let sweep = 0; sweep < 30; sweep++) for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
    if (Math.abs(A[p][q]) < 1e-12) continue;
    const th = (A[q][q] - A[p][p]) / (2 * A[p][q]), t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1)), c = 1 / Math.sqrt(t * t + 1), s = t * c;
    for (let k = 0; k < 3; k++) { const akp = A[k][p], akq = A[k][q]; A[k][p] = c * akp - s * akq; A[k][q] = s * akp + c * akq; }
    for (let k = 0; k < 3; k++) { const apk = A[p][k], aqk = A[q][k]; A[p][k] = c * apk - s * aqk; A[q][k] = s * apk + c * aqk; }
    for (let k = 0; k < 3; k++) { const vkp = V[k][p], vkq = V[k][q]; V[k][p] = c * vkp - s * vkq; V[k][q] = s * vkp + c * vkq; }
  }
  // linhas = eixos (ortonormais, mão direita)
  let ax = [0, 1, 2].map(j => [V[0][j], V[1][j], V[2][j]]);
  // modelo sem direção preferida (esfera): mantém o mundo
  const ev = [A[0][0], A[1][1], A[2][2]], tr = ev[0] + ev[1] + ev[2] || 1;
  if (Math.max(...ev) / tr < 0.4) return [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const c = [ax[0][1] * ax[1][2] - ax[0][2] * ax[1][1], ax[0][2] * ax[1][0] - ax[0][0] * ax[1][2], ax[0][0] * ax[1][1] - ax[0][1] * ax[1][0]];
  ax[2] = c;
  return ax;
}

// Catmull-Clark (quads e triângulos viram quads), com regra de borda
export function catmullClark(R) {
  const out = new RMesh(), E = R.edges();
  const fp = R.f.map(f => f && R.faceCenter(f));
  const ep = new Map();
  for (const [k, e] of E) {
    const mid = mul(add(R.v[e.a], R.v[e.b]), 0.5);
    const p = e.faces.length === 2 ? mul(add(add(R.v[e.a], R.v[e.b]), add(fp[e.faces[0]], fp[e.faces[1]])), 0.25) : mid;
    ep.set(k, out.addVert(p, norm(add(R.n[e.a], R.n[e.b]))));
  }
  const vf = R.v.map(() => []), ve = R.v.map(() => []);
  R.f.forEach((f, fi) => f && f.forEach(i => vf[i].push(fi)));
  for (const e of E.values()) { ve[e.a].push(e); ve[e.b].push(e); }
  const vmap = R.v.map((p, i) => {
    if (!p) return -1;
    const bnd = ve[i].filter(e => e.faces.length === 1);
    let q;
    if (bnd.length >= 2) { const o = bnd.slice(0, 2).map(e => R.v[e.a === i ? e.b : e.a]); q = add(mul(p, 0.75), mul(add(o[0], o[1]), 0.125)); }
    else if (!vf[i].length) q = p;
    else {
      const n = ve[i].length;
      const F = mul(vf[i].reduce((s, fi) => add(s, fp[fi]), [0, 0, 0]), 1 / vf[i].length);
      const Rr = mul(ve[i].reduce((s, e) => add(s, mul(add(R.v[e.a], R.v[e.b]), 0.5)), [0, 0, 0]), 1 / n);
      q = mul(add(add(F, mul(Rr, 2)), mul(p, n - 3)), 1 / n);
    }
    return out.addVert(q, R.n[i]);
  });
  const ek = (a, b) => a < b ? a + ',' + b : b + ',' + a;
  R.f.forEach((f, fi) => {
    if (!f) return;
    const c = out.addVert(fp[fi], norm(f.reduce((s, i) => add(s, R.n[i]), [0, 0, 0])));
    for (let k = 0; k < f.length; k++) {
      const a = f[k], prev = f[(k + f.length - 1) % f.length], next = f[(k + 1) % f.length];
      out.f.push([vmap[a], ep.get(ek(a, next)), c, ep.get(ek(prev, a))]);
    }
  });
  return out;
}

function surfaceNets(bvh, { faces = 2000, relax = 10, onProgress } = {}) {
  const t0 = performance.now();
  const A = surfaceArea(bvh);
  const B = bvh.nodes[0].box;
  let h = Math.sqrt(1.15 * A / faces);
  const ext = [B[3] - B[0], B[4] - B[1], B[5] - B[2]];
  // limita a grade (memória e tempo)
  while (Math.max(...ext) / h > 220) h *= 1.1;
  const org = [B[0] - h * 1.5 + h * 0.013, B[1] - h * 1.5 + h * 0.017, B[2] - h * 1.5 + h * 0.011]; // desvio pequeno: evita raio passando exato em vértice
  const N = ext.map(e => Math.ceil(e / h) + 4);
  const [nx, ny, nz] = N, id3 = (i, j, k) => (k * ny + j) * nx + i;
  // dentro/fora por paridade nos 3 eixos e voto (aguenta buraco pequeno na malha)
  const votes = new Uint8Array(nx * ny * nz);
  const P = (i, j, k) => [org[0] + i * h, org[1] + j * h, org[2] + k * h];
  for (const ax of [0, 1, 2]) {
    const [a1, a2] = [[1, 2], [0, 2], [0, 1]][ax];
    const d = [0, 0, 0]; d[ax] = 1;
    for (let p = 0; p < N[a1]; p++) for (let q = 0; q < N[a2]; q++) {
      const o = [0, 0, 0]; o[a1] = org[a1] + p * h; o[a2] = org[a2] + q * h; o[ax] = org[ax] - h;
      const ts = rayAll(bvh, o, d);
      if (!ts.length) continue;
      let c = 0;
      for (let s = 0; s < N[ax]; s++) {
        const t = h + s * h;
        while (c < ts.length && ts[c] < t) c++;
        if (c % 2 === 1 && c < ts.length) {
          const ijk = [0, 0, 0]; ijk[ax] = s; ijk[a1] = p; ijk[a2] = q;
          votes[id3(...ijk)]++;
        }
      }
    }
  }
  const inside = (i, j, k) => votes[id3(i, j, k)] >= 2;
  // um vértice por célula que a superfície atravessa (média dos pontos de cruzamento nas arestas da célula)
  const cellV = new Int32Array((nx - 1) * (ny - 1) * (nz - 1)).fill(-1);
  const cid = (i, j, k) => (k * (ny - 1) + j) * (nx - 1) + i;
  const R = new RMesh();
  const EDGES = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
  for (let k = 0; k < nz - 1; k++) for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
    const c = [];
    for (let m = 0; m < 8; m++) c.push(inside(i + (m & 1), j + ((m >> 1) & 1), k + ((m >> 2) & 1)));
    if (c.every(x => x) || c.every(x => !x)) continue;
    let s = [0, 0, 0], n = 0;
    for (const [a, b] of EDGES) if (c[a] !== c[b]) {
      const pa = P(i + (a & 1), j + ((a >> 1) & 1), k + ((a >> 2) & 1)), pb = P(i + (b & 1), j + ((b >> 1) & 1), k + ((b >> 2) & 1));
      s = add(s, mul(add(pa, pb), 0.5)); n++;
    }
    cellV[cid(i, j, k)] = R.addVert(mul(s, 1 / n));
  }
  // um quad por aresta da grade com troca de lado
  const quad = (vs, flip) => { if (vs.some(x => x < 0)) return; R.f.push(flip ? vs.slice().reverse() : vs); };
  for (let k = 1; k < nz - 1; k++) for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) {
    const a = inside(i, j, k);
    if (i + 1 < nx && a !== inside(i + 1, j, k)) quad([cellV[cid(i, j - 1, k - 1)], cellV[cid(i, j, k - 1)], cellV[cid(i, j, k)], cellV[cid(i, j - 1, k)]], !a);
    if (j + 1 < ny && a !== inside(i, j + 1, k)) quad([cellV[cid(i - 1, j, k - 1)], cellV[cid(i - 1, j, k)], cellV[cid(i, j, k)], cellV[cid(i, j, k - 1)]], !a);
    if (k + 1 < nz && a !== inside(i, j, k + 1)) quad([cellV[cid(i - 1, j - 1, k)], cellV[cid(i, j - 1, k)], cellV[cid(i, j, k)], cellV[cid(i - 1, j, k)]], !a);
  }
  // gruda na superfície e relaxa (move só no plano tangente e gruda de novo)
  const snap = () => R.v.forEach((p, i) => { if (!p) return; const c = bvh.closest(p, h * 4); if (c) { R.v[i] = c.point; R.n[i] = c.normal; } });
  snap();
  const nb = R.neighbors();
  for (let it = 0; it < relax; it++) {
    const nv = R.v.map((p, i) => {
      if (!p || !nb[i].size) return p;
      let s = [0, 0, 0]; for (const j of nb[i]) s = add(s, R.v[j]);
      const avg = mul(s, 1 / nb[i].size), d = sub(avg, p), n = R.n[i];
      return add(p, mul(sub(d, mul(n, dot(d, n))), 0.6));
    });
    R.v = nv; snap();
    onProgress?.((it + 1) / relax);
  }
  // corrige a orientação pela normal da referência
  R.f = R.f.map(f => { const fn = R.faceNormal(f), rn = f.reduce((s, i) => add(s, R.n[i]), [0, 0, 0]); return dot(fn, rn) < 0 ? f.slice().reverse() : f; });
  R._edges = null;
  return { mesh: R, ms: Math.round(performance.now() - t0), h, grid: N };
}

// relaxa vértices (pincel ou tudo), mantendo na superfície; borda aberta fica parada
export function relaxVerts(R, bvh, ids, { strength = 0.5, iters = 2, keepBorder = true } = {}) {
  const nb = R.neighbors();
  const border = new Set();
  if (keepBorder) for (const e of R.boundaryEdges()) { border.add(e.a); border.add(e.b); }
  for (let it = 0; it < iters; it++) {
    const upd = [];
    for (const i of ids) {
      const p = R.v[i]; if (!p || border.has(i) || nb[i].size < 2) continue;
      let s = [0, 0, 0]; for (const j of nb[i]) s = add(s, R.v[j]);
      const d = sub(mul(s, 1 / nb[i].size), p), n = R.n[i];
      upd.push([i, add(p, mul(sub(d, mul(n, dot(d, n))), strength))]);
    }
    for (const [i, q] of upd) { const c = bvh.closest(q); if (c) { R.v[i] = c.point; R.n[i] = c.normal; } }
  }
}
