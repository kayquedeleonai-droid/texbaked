// Remesh automático só de quads: grade de voxels → "surface nets" (cada aresta da grade que
// atravessa a superfície vira um quad) → gruda os vértices na referência → relaxa mantendo na superfície.
import { RMesh } from './mesh.js';
import { sub, add, mul, dot, norm, dist } from './geo.js';

// todos os cruzamentos de um raio infinito (o + t·d) com a malha
export function rayAll(bvh, o, d, withSign = false) {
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
      out.push(withSign ? [(e2x * qx + e2y * qy + e2z * qz) * id, det > 0 ? -1 : 1] : (e2x * qx + e2y * qy + e2z * qz) * id);
    }
  }
  const eps = bvh.radius * 1e-7, u = [];
  if (withSign) { out.sort((a, b) => a[0] - b[0]); for (const h of out) if (!u.length || h[0] - u[u.length - 1][0] > eps || h[1] !== u[u.length - 1][1]) u.push(h); return u; }
  out.sort((a, b) => a - b);
  // cruzamentos repetidos (raio passando numa aresta entre dois triângulos)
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
export function remeshQuads(bvh, { faces = 2000, relax = 10, levels = 1, align = true, sharp = true, sharpAngle = 40, outerOnly = true, onProgress } = {}) {
  const t0 = performance.now();
  // eixos principais pelas normais (caixa → eixos da caixa)
  let Rm = [[1, 0, 0], [0, 1, 0], [0, 0, 1]], work = bvh;
  if (align) {
    Rm = principalAxes(bvh);
    const T = bvh.tri, U = new Float32Array(T.length);
    for (let q = 0; q < T.length; q += 3) { const p = [T[q], T[q + 1], T[q + 2]]; U[q] = dot(Rm[0], p); U[q + 1] = dot(Rm[1], p); U[q + 2] = dot(Rm[2], p); }
    work = new bvh.constructor(U);
  }
  const base = surfaceNets(work, { faces: faces / Math.pow(4, levels), relax: Math.max(4, relax >> 1), outerOnly });
  let R = base.mesh, snapped = 0;
  let crease = new Set(), creaseV = new Set(), corner = new Set(), feat = null;
  const ek = (a, b) => a < b ? a + ',' + b : b + ',' + a;
  if (sharp) {
    // quinas vivas no nível grosso: só a fileira de células que contém a quina gruda nela
    feat = sharpFeatures(work, sharpAngle);
    const r = snapFeatures(R, feat, base.h * 0.75, base.h * 1.5);
    snapped = r.moved; creaseV = r.onFeature; corner = r.corners;
    for (const [k, e] of R.edges()) {
      if (!creaseV.has(e.a) && !corner.has(e.a) || !creaseV.has(e.b) && !corner.has(e.b)) continue;
      const m = mul(add(R.v[e.a], R.v[e.b]), 0.5);
      if (nearestOnFeature(feat, m, base.h * 0.15)) crease.add(k);
    }
  }
  const fixed = () => new Set([...creaseV, ...corner]);
  for (let l = 0; l < levels; l++) {
    const r = catmullClark(R, { crease, corner }); R = r.mesh; crease = r.crease; creaseV = r.creaseV; corner = r.corner;
    const fx = fixed(), free = [];
    R.v.forEach((p, i) => {
      if (!p) return;
      if (corner.has(i)) return;
      if (creaseV.has(i) && feat) { const q = nearestOnFeature(feat, p, base.h); if (q) { R.v[i] = q; const c = work.closest(q); if (c) R.n[i] = c.normal; return; } }
      R.v[i] = p; free.push(i);
    });
    snapOuter(R, work, base.h / 2, free);
    relaxVerts(R, work, R.v.map((_, i) => i).filter(i => !fx.has(i)), { strength: 0.5, iters: 3, keepBorder: false });
    onProgress?.((l + 1) / levels);
  }
  // volta para os eixos do mundo
  if (align) {
    const back = p => [Rm[0][0] * p[0] + Rm[1][0] * p[1] + Rm[2][0] * p[2], Rm[0][1] * p[0] + Rm[1][1] * p[1] + Rm[2][1] * p[2], Rm[0][2] * p[0] + Rm[1][2] * p[1] + Rm[2][2] * p[2]];
    R.v = R.v.map(p => p && back(p)); R.n = R.n.map(n => n && back(n));
  }
  orientByTopology(R);
  return { inner: base.inner, mesh: R, ms: Math.round(performance.now() - t0), h: base.h, grid: base.grid, axes: Rm, snapped };
}

// Orientação: a malha gerada já é coerente (a grade sabe o que é dentro/fora), então decide só o sentido global pela
// maioria e depois acerta a normal de cada vértice pela topologia. Scans com triângulos virados (normal da referência
// apontando pra dentro em parte do modelo) não viram mais faces nem empurram o desenho pra dentro da pele.
export function orientByTopology(R) {
  let vote = 0;
  R.f.forEach(f => { if (!f) return; const fn = R.faceNormal(f); for (const i of f) vote += Math.sign(dot(fn, R.n[i] || [0, 0, 0])); });
  if (vote < 0) R.f = R.f.map(f => f && f.slice().reverse());
  const acc = R.v.map(p => p && [0, 0, 0]);
  R.f.forEach(f => { if (!f) return; const fn = R.faceNormal(f); for (const i of f) acc[i] = add(acc[i], fn); });
  R.n = R.n.map((n, i) => { if (!n || !acc[i]) return n; const t = norm(acc[i]); return dot(n, t) < 0 ? mul(n, -1) : n; });
  R._edges = null;
}
// Gruda na pele de fora. "O mais perto" pula para a parede de dentro quando o modelo tem casca dupla (scan com a
// máscara do rosto por cima da cabeça): aí a low fica dentro do high e o bake sai escuro. Aqui o raio vem de fora,
// pela normal da própria malha nova, e pega a primeira superfície; sem acerto, cai no mais perto
export function snapOuter(R, bvh, h, ids = null) {
  // sentido de fora pelo volume com sinal (a grade já deu faces coerentes)
  let vol = 0; R.f.forEach(f => { if (!f) return; const a = R.v[f[0]]; for (let k = 1; k + 1 < f.length; k++) { const b = R.v[f[k]], c = R.v[f[k + 1]]; vol += a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]); } });
  const sg = vol < 0 ? -1 : 1, acc = R.v.map(p => p && [0, 0, 0]);
  R.f.forEach(f => { if (!f) return; const fn = R.faceNormal(f); for (const i of f) acc[i] = add(acc[i], fn); });
  const list = ids || R.v.map((_, i) => i);
  for (const i of list) {
    const p = R.v[i]; if (!p || !acc[i]) continue;
    const tn = mul(norm(acc[i]), sg);
    const hit = bvh.raycast(add(p, mul(tn, h * 1.5)), mul(tn, -1), h * 3);
    const near = bvh.closest(p, h * 4);
    // o raio de fora pode bater na peça vizinha (coxa do outro lado do vão): só vale se não for bem mais longe
    // que o ponto mais perto
    const c = hit && (!near || dist(hit.point, p) < dist(near.point, p) + h * 0.5) ? hit : (near || hit);
    if (c) { R.v[i] = c.point; R.n[i] = dot(c.normal, tn) < 0 ? mul(c.normal, -1) : c.normal; }
  }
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
export function catmullClark(R, opt = null) {
  const crease = opt?.crease || new Set(), corner = opt?.corner || new Set();
  const out = new RMesh(), E = R.edges();
  const fp = R.f.map(f => f && R.faceCenter(f));
  const ep = new Map(), nCrease = new Set(), nCreaseV = new Set(), nCorner = new Set();
  for (const [k, e] of E) {
    const mid = mul(add(R.v[e.a], R.v[e.b]), 0.5), isC = crease.has(k);
    const p = !isC && e.faces.length === 2 ? mul(add(add(R.v[e.a], R.v[e.b]), add(fp[e.faces[0]], fp[e.faces[1]])), 0.25) : mid;
    const id = out.addVert(p, norm(add(R.n[e.a], R.n[e.b]))); ep.set(k, id);
    if (isC) nCreaseV.add(id);
  }
  const vf = R.v.map(() => []), ve = R.v.map(() => []);
  R.f.forEach((f, fi) => f && f.forEach(i => vf[i].push(fi)));
  for (const [k, e] of E) { ve[e.a].push([k, e]); ve[e.b].push([k, e]); }
  const vmap = R.v.map((p, i) => {
    if (!p) return -1;
    const ce = ve[i].filter(([k]) => crease.has(k)).map(([, e]) => e);
    const bnd = ve[i].filter(([, e]) => e.faces.length === 1).map(([, e]) => e);
    let q, kind = 0;
    if (corner.has(i) || ce.length >= 3) { q = p; kind = 2; }
    else if (ce.length === 2) { const o = ce.map(e => R.v[e.a === i ? e.b : e.a]); q = add(mul(p, 0.75), mul(add(o[0], o[1]), 0.125)); kind = 1; }
    else if (bnd.length >= 2) { const o = bnd.slice(0, 2).map(e => R.v[e.a === i ? e.b : e.a]); q = add(mul(p, 0.75), mul(add(o[0], o[1]), 0.125)); }
    else if (!vf[i].length) q = p;
    else {
      const n = ve[i].length;
      const F = mul(vf[i].reduce((s, fi) => add(s, fp[fi]), [0, 0, 0]), 1 / vf[i].length);
      const Rr = mul(ve[i].reduce((s, [, e]) => add(s, mul(add(R.v[e.a], R.v[e.b]), 0.5)), [0, 0, 0]), 1 / n);
      q = mul(add(add(F, mul(Rr, 2)), mul(p, n - 3)), 1 / n);
    }
    const id = out.addVert(q, R.n[i]);
    if (kind === 2) nCorner.add(id); else if (kind === 1) nCreaseV.add(id);
    return id;
  });
  const ek = (a, b) => a < b ? a + ',' + b : b + ',' + a;
  for (const k of crease) { const e = E.get(k); if (!e) continue; const m = ep.get(k); nCrease.add(ek(vmap[e.a], m)); nCrease.add(ek(m, vmap[e.b])); }
  R.f.forEach((f, fi) => {
    if (!f) return;
    const c = out.addVert(fp[fi], norm(f.reduce((s, i) => add(s, R.n[i]), [0, 0, 0])));
    for (let k = 0; k < f.length; k++) {
      const a = f[k], prev = f[(k + f.length - 1) % f.length], next = f[(k + 1) % f.length];
      out.f.push([vmap[a], ep.get(ek(a, next)), c, ep.get(ek(prev, a))]);
    }
  });
  if (!opt) return out;
  return { mesh: out, crease: nCrease, creaseV: nCreaseV, corner: nCorner };
}

export function surfaceNets(bvh, { faces = 2000, relax = 10, outerOnly = true, maxCells = 220, onProgress } = {}) {
  const t0 = performance.now();
  const A = surfaceArea(bvh);
  const B = bvh.nodes[0].box;
  let h = Math.sqrt(1.15 * A / faces);
  const ext = [B[3] - B[0], B[4] - B[1], B[5] - B[2]];
  // limita a grade (memória e tempo)
  while (Math.max(...ext) / h > maxCells) h *= 1.1;
  const org = [B[0] - h * 1.5 + h * 0.013, B[1] - h * 1.5 + h * 0.017, B[2] - h * 1.5 + h * 0.011]; // desvio pequeno: evita raio passando exato em vértice
  const N = ext.map(e => Math.ceil(e / h) + 4);
  const [nx, ny, nz] = N, id3 = (i, j, k) => (k * ny + j) * nx + i;
  // dentro/fora por paridade nos 3 eixos e voto (aguenta buraco pequeno na malha)
  const votes = new Uint8Array(nx * ny * nz);
  // arestas da grade atravessadas pela superfície (bit por eixo): barreira para o preenchimento a partir de fora
  const wall = new Uint8Array(nx * ny * nz);
  const P = (i, j, k) => [org[0] + i * h, org[1] + j * h, org[2] + k * h];
  for (const ax of [0, 1, 2]) {
    const [a1, a2] = [[1, 2], [0, 2], [0, 1]][ax];
    const d = [0, 0, 0]; d[ax] = 1;
    for (let p = 0; p < N[a1]; p++) for (let q = 0; q < N[a2]; q++) {
      const o = [0, 0, 0]; o[a1] = org[a1] + p * h; o[a2] = org[a2] + q * h; o[ax] = org[ax] - h;
      // número de voltas: entrou (+1) / saiu (−1). Peças que se atravessam somam (união), sem confundir a paridade
      const ts = rayAll(bvh, o, d, true);
      if (!ts.length) continue;
      for (const [t] of ts) { const s = Math.floor((t - h) / h); if (s >= 0 && s < N[ax] - 1) { const ijk = [0, 0, 0]; ijk[ax] = s; ijk[a1] = p; ijk[a2] = q; wall[id3(...ijk)] |= 1 << ax; } }
      let c = 0, w = 0;
      for (let s = 0; s < N[ax]; s++) {
        const t = h + s * h;
        while (c < ts.length && ts[c][0] < t) { w += ts[c][1]; c++; }
        if (w !== 0 && c < ts.length) {
          const ijk = [0, 0, 0]; ijk[ax] = s; ijk[a1] = p; ijk[a2] = q;
          votes[id3(...ijk)]++;
        }
      }
    }
  }
  // Preenche a partir da borda da grade sem atravessar a superfície. O que não for alcançado é sólido, inclusive
  // vazio fechado dentro do modelo (scan com casca dupla, máscara do rosto colada por fora da cabeça): sem isso a
  // malha nova ia parar na parede de dentro. Se a malha tiver furo, o preenchimento vaza e vale só o voto.
  let solid = null;
  if (outerOnly) {
    const seen = new Uint8Array(nx * ny * nz), st = [];
    const push = (i, j, k) => { const q = id3(i, j, k); if (!seen[q]) { seen[q] = 1; st.push(q); } };
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) if (!i || !j || !k || i === nx - 1 || j === ny - 1 || k === nz - 1) push(i, j, k);
    while (st.length) {
      const q = st.pop(), i = q % nx, j = ((q / nx) | 0) % ny, k = (q / (nx * ny)) | 0;
      if (i + 1 < nx && !(wall[q] & 1)) push(i + 1, j, k);
      if (i > 0 && !(wall[id3(i - 1, j, k)] & 1)) push(i - 1, j, k);
      if (j + 1 < ny && !(wall[q] & 2)) push(i, j + 1, k);
      if (j > 0 && !(wall[id3(i, j - 1, k)] & 2)) push(i, j - 1, k);
      if (k + 1 < nz && !(wall[q] & 4)) push(i, j, k + 1);
      if (k > 0 && !(wall[id3(i, j, k - 1)] & 4)) push(i, j, k - 1);
    }
    // vazou (malha aberta: pescoço sem tampa, furo de scan): o preenchimento entra e quase nada fica sólido -> só o voto
    let nIn = 0, nVote = 0, nBoth = 0;
    for (let q = 0; q < seen.length; q++) { const v = votes[q] >= 2; if (!seen[q]) nIn++; if (v) nVote++; if (v && !seen[q]) nBoth++; }
    if (nIn > 0 && nBoth >= nVote * 0.9) { for (let q = 0; q < seen.length; q++) if (votes[q] >= 2) seen[q] = 0; solid = seen; }
  }
  const inside = solid ? (i, j, k) => !solid[id3(i, j, k)] : (i, j, k) => votes[id3(i, j, k)] >= 2;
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
  const snap = () => snapOuter(R, bvh, h);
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
  orientByTopology(R);
  return { inner: solid ? 1 : 0, mesh: R, ms: Math.round(performance.now() - t0), h, grid: N };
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
      let L = 0; for (const j of nb[i]) L += dist(R.v[j], p); L /= nb[i].size;
      upd.push([i, add(p, mul(sub(d, mul(n, dot(d, n))), strength)), L]);
    }
    // volta para a superfície pela própria normal (de fora para dentro), não pelo mais perto: não pula de casca
    for (const [i, q, L] of upd) {
      const n = R.n[i], hit = n && bvh.raycast(add(q, mul(n, L)), mul(n, -1), L * 2), near = bvh.closest(q);
      const c = hit && (!near || dist(hit.point, q) < dist(near.point, q) + L * 0.3) ? hit : (near || hit);
      if (c) { R.v[i] = c.point; R.n[i] = n && dot(c.normal, n) < 0 ? mul(c.normal, -1) : c.normal; }
    }
  }
}

// ---------- quinas vivas ----------
// arestas da referência com dobra acima do ângulo (e bordas abertas) viram "linhas de quina";
// os vértices do remesh perto delas grudam nelas, e os cantos (3+ quinas) puxam o vértice mais perto.
export function sharpFeatures(bvh, angleDeg = 40) {
  const T = bvh.tri, eps = bvh.radius * 1e-5, key = (i) => Math.round(T[i] / eps) + ',' + Math.round(T[i + 1] / eps) + ',' + Math.round(T[i + 2] / eps);
  const vid = new Map(), P = [];
  const id = i => { const k = key(i); let v = vid.get(k); if (v === undefined) { v = P.length; P.push([T[i], T[i + 1], T[i + 2]]); vid.set(k, v); } return v; };
  const edges = new Map(), cosT = Math.cos(angleDeg * Math.PI / 180);
  const nT = T.length / 9;
  for (let t = 0; t < nT; t++) {
    const v = [id(t * 9), id(t * 9 + 3), id(t * 9 + 6)], n = bvh.normalOf(t);
    for (let k = 0; k < 3; k++) { const a = v[k], b = v[(k + 1) % 3]; if (a === b) continue; const kk = a < b ? a + '_' + b : b + '_' + a; let e = edges.get(kk); if (!e) edges.set(kk, e = { a, b, n: [] }); e.n.push(n); }
  }
  const segs = [], deg = new Map();
  for (const e of edges.values()) {
    const sharp = e.n.length === 1 || (e.n.length === 2 && dot(e.n[0], e.n[1]) < cosT);
    if (!sharp) continue;
    segs.push([P[e.a], P[e.b]]); deg.set(e.a, (deg.get(e.a) || 0) + 1); deg.set(e.b, (deg.get(e.b) || 0) + 1);
  }
  const corners = []; for (const [v, d] of deg) if (d >= 3) corners.push(P[v]);
  return { segs, corners };
}
function featureGrid(feat, cell) {
  if (feat._grid && feat._cell === cell) return feat._grid;
  const grid = new Map(), gk = (x, y, z) => x + ',' + y + ',' + z;
  feat.segs.forEach((s, i) => {
    const lo = [0, 1, 2].map(k => Math.floor(Math.min(s[0][k], s[1][k]) / cell)), hi = [0, 1, 2].map(k => Math.floor(Math.max(s[0][k], s[1][k]) / cell));
    for (let x = lo[0]; x <= hi[0]; x++) for (let y = lo[1]; y <= hi[1]; y++) for (let z = lo[2]; z <= hi[2]; z++) { const k = gk(x, y, z); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(i); }
  });
  feat._grid = grid; feat._cell = cell; return grid;
}
export function nearestOnFeature(feat, p, maxD) {
  if (!feat?.segs.length) return null;
  const cell = feat._cell || maxD, grid = featureGrid(feat, cell), g = p.map(x => Math.floor(x / cell)), R = Math.max(1, Math.ceil(maxD / cell));
  let best = null, bd = maxD;
  for (let x = -R; x <= R; x++) for (let y = -R; y <= R; y++) for (let z = -R; z <= R; z++) for (const si of grid.get((g[0] + x) + ',' + (g[1] + y) + ',' + (g[2] + z)) || []) {
    const [a, b] = feat.segs[si], d = sub(b, a), l = dot(d, d), t = l ? Math.max(0, Math.min(1, dot(sub(p, a), d) / l)) : 0, q = add(a, mul(d, t)), dd = dist(p, q);
    if (dd < bd) { bd = dd; best = q; }
  }
  return best;
}
export function snapFeatures(R, feat, h, hc = h) {
  const res = { moved: 0, onFeature: new Set(), corners: new Set() };
  if (!feat.segs.length) return res;
  featureGrid(feat, h);
  for (const c of feat.corners) {
    let bi = -1, bd = hc;
    R.v.forEach((p, i) => { if (!p || res.corners.has(i)) return; const d = dist(p, c); if (d < bd) { bd = d; bi = i; } });
    if (bi >= 0) { R.v[bi] = c.slice(); res.corners.add(bi); }
  }
  const placed = [];
  R.v.forEach((p, i) => {
    if (!p || res.corners.has(i)) return;
    const q = nearestOnFeature(feat, p, h); if (!q) return;
    if (placed.some(o => dist(o, q) < h * 0.3) || [...res.corners].some(c => dist(R.v[c], q) < h * 0.3)) return;
    R.v[i] = q; placed.push(q); res.onFeature.add(i); res.moved++;
  });
  return res;
}
