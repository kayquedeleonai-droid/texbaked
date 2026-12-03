// Remesh guiado pela forma (no espírito do Instant Meshes, Jakob et al. 2015):
//   1. domínio: malha fina e limpa da pele de fora (surface nets da referência);
//   2. tamanho de aresta por vértice: mais denso onde a forma curva e onde o usuário pintou, mais solto no resto;
//   3. campo de direção 4-RoSy (cruz em cada vértice), liso e puxado pelas direções de curvatura, pelas quinas e
//      pelas curvas-guia desenhadas: é ele que faz os loops seguirem braço, perna, olho e boca;
//   4. campo de posição: uma grade local alinhada à cruz, com o tamanho daquele lugar, casada entre vizinhos;
//   5. extração: vértices que caem no mesmo ponto da grade viram um só, vizinhos a um passo viram aresta, as faces
//      saem do grafo; um Catmull-Clark no fim deixa tudo em quads.
// Tudo roda em hierarquia (malha juntada aos pares até poucas centenas de vértices) para o campo convergir rápido.
import { add, sub, mul, dot, cross, norm, dist } from './geo.js';
import { RMesh } from './mesh.js';
import { surfaceNets, surfaceArea, catmullClark, snapOuter, relaxVerts, orientByTopology, sharpFeatures } from './remesh.js';
import { borderLoop, gridFill } from './ops.js';

// ---------- pequenos utilitários em arrays planos ----------
const V = (A, i) => [A[i * 3], A[i * 3 + 1], A[i * 3 + 2]];
const setV = (A, i, v) => { A[i * 3] = v[0]; A[i * 3 + 1] = v[1]; A[i * 3 + 2] = v[2]; };
const tangent = (v, n) => { const t = sub(v, mul(n, dot(n, v))), l = Math.hypot(...t); return l > 1e-12 ? mul(t, 1 / l) : null; };
const anyPerp = n => norm(Math.abs(n[0]) < 0.9 ? cross(n, [1, 0, 0]) : cross(n, [0, 1, 0]));

// cruz 4-RoSy: representantes de q0 e q1 mais alinhados (q1 girado em 90° e/ou trocado de sinal)
function compatOrient(q0, n0, q1, n1) {
  const A = [q0, cross(n0, q0)], B = [q1, cross(n1, q1)];
  let best = -1, bi = 0, bj = 0;
  for (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) { const s = Math.abs(dot(A[i], B[j])); if (s > best) { best = s; bi = i; bj = j; } }
  const d = dot(A[bi], B[bj]);
  return [A[bi], d < 0 ? mul(B[bj], -1) : B[bj]];
}
// representante de q1 (±q1, ±n1×q1) mais alinhado com q0 em si (para somar numa média sem girar q0)
function alignTo(q0, q1, n1) {
  const t1 = cross(n1, q1), c = [q1, t1, mul(q1, -1), mul(t1, -1)];
  let bi = 0, bd = -2; for (let k = 0; k < 4; k++) { const d = dot(c[k], q0); if (d > bd) { bd = d; bi = k; } }
  return c[bi];
}
// ponto entre dois planos tangentes (Instant Meshes, middle_point)
function middlePoint(p0, n0, p1, n1) {
  const n0p0 = dot(n0, p0), n0p1 = dot(n0, p1), n1p0 = dot(n1, p0), n1p1 = dot(n1, p1), n0n1 = dot(n0, n1);
  const den = 1 / (1 - n0n1 * n0n1 + 1e-4);
  const l0 = 2 * (n0p1 - n0p0 - n0n1 * (n1p0 - n1p1)) * den, l1 = 2 * (n1p0 - n1p1 - n0n1 * (n0p1 - n0p0)) * den;
  return sub(mul(add(p0, p1), 0.5), mul(add(mul(n0, l0), mul(n1, l1)), 0.25));
}
function latticeFloor(o, q, n, p, s) { const t = cross(n, q), d = sub(p, o); return add(o, add(mul(q, Math.floor(dot(q, d) / s) * s), mul(t, Math.floor(dot(t, d) / s) * s))); }
function latticeRound(o, q, n, p, s) { const t = cross(n, q), d = sub(p, o); return add(o, add(mul(q, Math.round(dot(q, d) / s) * s), mul(t, Math.round(dot(t, d) / s) * s))); }
function compatPos(p0, n0, q0, o0, p1, n1, q1, o1, s) {
  const t0 = cross(n0, q0), t1 = cross(n1, q1), m = middlePoint(p0, n0, p1, n1);
  const a = latticeFloor(o0, q0, n0, m, s), b = latticeFloor(o1, q1, n1, m, s);
  let best = Infinity, ra = a, rb = b;
  for (let i = 0; i < 4; i++) {
    const x = add(a, add(mul(q0, (i & 1) * s), mul(t0, ((i & 2) >> 1) * s)));
    for (let j = 0; j < 4; j++) {
      const y = add(b, add(mul(q1, (j & 1) * s), mul(t1, ((j & 2) >> 1) * s)));
      const d = (x[0] - y[0]) ** 2 + (x[1] - y[1]) ** 2 + (x[2] - y[2]) ** 2;
      if (d < best) { best = d; ra = x; rb = y; }
    }
  }
  return [ra, rb];
}

// mesma busca, devolvendo o deslocamento inteiro (em passos da grade, no referencial de 0) entre o0 e o1, e o erro
function compatIndex(p0, n0, q0, o0, p1, n1, q1, o1, s) {
  const t0 = cross(n0, q0), t1 = cross(n1, q1), m = middlePoint(p0, n0, p1, n1);
  const f0 = [Math.floor(dot(q0, sub(m, o0)) / s), Math.floor(dot(t0, sub(m, o0)) / s)];
  const f1 = [Math.floor(dot(q1, sub(m, o1)) / s), Math.floor(dot(t1, sub(m, o1)) / s)];
  let best = Infinity, i0 = f0, i1 = f1;
  for (let i = 0; i < 4; i++) {
    const a = [f0[0] + (i & 1), f0[1] + ((i & 2) >> 1)], x = add(o0, add(mul(q0, a[0] * s), mul(t0, a[1] * s)));
    for (let j = 0; j < 4; j++) {
      const b = [f1[0] + (j & 1), f1[1] + ((j & 2) >> 1)], y = add(o1, add(mul(q1, b[0] * s), mul(t1, b[1] * s)));
      const d = (x[0] - y[0]) ** 2 + (x[1] - y[1]) ** 2 + (x[2] - y[2]) ** 2;
      if (d < best) { best = d; i0 = a; i1 = b; }
    }
  }
  // gira o índice de 1 para o referencial de 0
  const cand = [q1, t1, mul(q1, -1), mul(t1, -1)]; let k = 0, bd = -2; for (let r = 0; r < 4; r++) { const d = dot(cand[r], q0); if (d > bd) { bd = d; k = r; } }
  let r1 = i1; for (let r = 0; r < k; r++) r1 = [r1[1], -r1[0]];
  return { d: [i0[0] - r1[0], i0[1] - r1[1]], err: Math.sqrt(best) / s };
}

// distância "no ar": quanto o ponto fica fora do sólido (vão entre peças). Dentro do sólido (face plana cortando
// uma quina, corda de curva convexa) conta zero: isso é normal numa malha mais grossa que a referência
function airDist(bvh, p, maxD) {
  const cl = bvh.closest(p, maxD); if (!cl) return maxD;
  const d = sub(p, cl.point); return dot(d, cl.normal) < 0 ? 0 : Math.hypot(d[0], d[1], d[2]);
}

// ---------- domínio ----------
function buildDomain(bvh, faces, nSmooth = 4) {
  const base = surfaceNets(bvh, { faces, relax: 3, outerOnly: true, maxCells: 300 });
  const R = base.mesh, idx = new Map(), Pl = [];
  // membrana: onde duas superfícies passam a menos de uma célula (coxas, dedos, braço encostado no tronco) a grade
  // as junta com faces no ar; fora com elas (o centro da face fica longe da superfície)
  let webs = 0;
  // (membrana atravessa o vão: fica longe da superfície ou de lado para ela, com a normal deitada)
  R.f.forEach((f, fi) => { if (!f) return; const c = R.faceCenter(f), cl = bvh.closest(c, base.h * 2); if (!cl) return; const d = sub(c, cl.point), out = dot(d, cl.normal) > 0, dd = Math.hypot(...d); if ((out && dd > base.h * 0.3) || (dd > base.h * 0.15 && Math.abs(dot(R.faceNormal(f), cl.normal)) < 0.35)) { R.f[fi] = null; webs++; } });
  if (webs) { const used = new Set(); R.f.forEach(f => f && f.forEach(i => used.add(i))); R.v.forEach((p, i) => { if (p && !used.has(i)) R.v[i] = null; }); R._edges = null; }
  R.v.forEach((p, i) => { if (p) { idx.set(i, Pl.length); Pl.push(p); } });
  const n = Pl.length, P = new Float64Array(n * 3), N = new Float64Array(n * 3), A = new Float64Array(n);
  Pl.forEach((p, i) => setV(P, i, p));
  // normais pela topologia, para fora pelo volume com sinal
  let vol = 0;
  const F = R.f.filter(Boolean).map(f => f.map(i => idx.get(i)));
  for (const f of F) { const a = V(P, f[0]); for (let k = 1; k + 1 < f.length; k++) vol += dot(a, cross(V(P, f[k]), V(P, f[k + 1]))); }
  const sg = vol < 0 ? -1 : 1, acc = new Float64Array(n * 3);
  const nb = Array.from({ length: n }, () => new Set());
  for (const f of F) {
    let fn = [0, 0, 0]; for (let k = 0; k < f.length; k++) fn = add(fn, cross(V(P, f[k]), V(P, f[(k + 1) % f.length])));
    const area = Math.hypot(...fn) / 2;
    for (let k = 0; k < f.length; k++) {
      const i = f[k]; acc[i * 3] += fn[0]; acc[i * 3 + 1] += fn[1]; acc[i * 3 + 2] += fn[2]; A[i] += area / f.length;
      const j = f[(k + 1) % f.length]; nb[i].add(j); nb[j].add(i);
    }
  }
  for (let i = 0; i < n; i++) setV(N, i, mul(norm(V(acc, i)), sg));
  // normais suavizadas: a grade do surface nets deixa um serrilhado fino que vira singularidade no campo
  const adjA = nb.map(s => [...s]);
  for (let it = 0; it < nSmooth; it++) { const U = new Float64Array(n * 3); for (let i = 0; i < n; i++) { let v = V(N, i); for (const j of adjA[i]) v = add(v, V(N, j)); setV(U, i, norm(v)); } N.set(U); }
  return { n, P, N, A, adj: nb.map(s => Int32Array.from(s)), h: base.h, webs };
}

// ---------- curvatura: tensor das variações de normal ----------
function curvature(D) {
  const { n, P, N, adj } = D, T = new Float64Array(n * 6);
  for (let i = 0; i < n; i++) {
    const ni = V(N, i), pi = V(P, i);
    for (const j of adj[i]) {
      const dn = sub(V(N, j), ni), l2 = Math.max(1e-18, (P[j * 3] - pi[0]) ** 2 + (P[j * 3 + 1] - pi[1]) ** 2 + (P[j * 3 + 2] - pi[2]) ** 2);
      const w = 1 / l2;
      T[i * 6] += dn[0] * dn[0] * w; T[i * 6 + 1] += dn[0] * dn[1] * w; T[i * 6 + 2] += dn[0] * dn[2] * w;
      T[i * 6 + 3] += dn[1] * dn[1] * w; T[i * 6 + 4] += dn[1] * dn[2] * w; T[i * 6 + 5] += dn[2] * dn[2] * w;
    }
    const d = adj[i].length || 1; for (let k = 0; k < 6; k++) T[i * 6 + k] /= d;
  }
  // suaviza o tensor (scan tem ruído de normal)
  for (let it = 0; it < 3; it++) {
    const U = new Float64Array(T.length);
    for (let i = 0; i < n; i++) { for (let k = 0; k < 6; k++) U[i * 6 + k] = T[i * 6 + k]; for (const j of adj[i]) for (let k = 0; k < 6; k++) U[i * 6 + k] += T[j * 6 + k]; const c = 1 + adj[i].length; for (let k = 0; k < 6; k++) U[i * 6 + k] /= c; }
    T.set(U);
  }
  const dir = new Float64Array(n * 3), aniso = new Float64Array(n), kappa = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const ni = V(N, i), e1 = anyPerp(ni), e2 = cross(ni, e1), t = T.subarray(i * 6, i * 6 + 6);
    const M = v => [t[0] * v[0] + t[1] * v[1] + t[2] * v[2], t[1] * v[0] + t[3] * v[1] + t[4] * v[2], t[2] * v[0] + t[4] * v[1] + t[5] * v[2]];
    const a = dot(e1, M(e1)), b = dot(e1, M(e2)), c = dot(e2, M(e2));
    const th = 0.5 * Math.atan2(2 * b, a - c), r = Math.hypot((a - c) / 2, b), m = (a + c) / 2;
    const l1 = m + r, l2 = Math.max(0, m - r);
    setV(dir, i, add(mul(e1, Math.cos(th)), mul(e2, Math.sin(th))));
    aniso[i] = l1 > 1e-18 ? (l1 - l2) / (l1 + l2) : 0;
    kappa[i] = Math.sqrt(Math.max(0, l1 + l2));
  }
  return { dir, aniso, kappa };
}

// ---------- hierarquia (junta vizinhos aos pares) ----------
function coarsen(L) {
  const { n, P, N, A, adj } = L, match = new Int32Array(n).fill(-1);
  const order = Int32Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; const t = order[i]; order[i] = order[j]; order[j] = t; }
  let m = 0;
  for (const v of order) {
    if (match[v] >= 0) continue;
    let best = -1, bs = -Infinity;
    for (const u of adj[v]) { if (match[u] >= 0) continue; const s = dot(V(N, v), V(N, u)) * Math.min(A[v], A[u]) / Math.max(A[v], A[u], 1e-30); if (s > bs) { bs = s; best = u; } }
    match[v] = m; if (best >= 0) match[best] = m; m++;
  }
  const C = { n: m, P: new Float64Array(m * 3), N: new Float64Array(m * 3), A: new Float64Array(m), S: new Float64Array(m), fromFine: match };
  const acc = new Float64Array(m * 3);
  for (let i = 0; i < n; i++) {
    const c = match[i], w = A[i] || 1e-12;
    for (let k = 0; k < 3; k++) { C.P[c * 3 + k] += P[i * 3 + k] * w; acc[c * 3 + k] += N[i * 3 + k] * w; }
    C.A[c] += w; C.S[c] += L.S[i] * w;
  }
  for (let c = 0; c < m; c++) { for (let k = 0; k < 3; k++) C.P[c * 3 + k] /= C.A[c]; setV(C.N, c, norm(V(acc, c))); C.S[c] /= C.A[c]; }
  // restrição de direção (curvatura, quina, guia): soma 4-RoSy dos filhos
  C.cdir = new Float64Array(m * 3); C.cw = new Float64Array(m);
  const sumW = new Float64Array(m);
  for (let i = 0; i < n; i++) {
    if (!(L.cw[i] > 0)) continue;
    const c = match[i], nc = V(C.N, c), di = tangent(V(L.cdir, i), nc); if (!di) continue;
    const cur = V(C.cdir, c);
    const rep = sumW[c] > 0 ? alignTo(norm(cur), di, nc) : di;
    setV(C.cdir, c, add(cur, mul(rep, L.cw[i] * A[i]))); sumW[c] += A[i]; C.cw[c] += L.cw[i] * A[i];
  }
  for (let c = 0; c < m; c++) if (sumW[c] > 0) { const t = tangent(V(C.cdir, c), V(C.N, c)); if (t) setV(C.cdir, c, t); C.cw[c] = Math.min(1e3, C.cw[c] / sumW[c] * Math.min(1, Math.hypot(...V(C.cdir, c)) || 1)); }
  const nb = Array.from({ length: m }, () => new Set());
  for (let i = 0; i < n; i++) for (const j of adj[i]) { const a = match[i], b = match[j]; if (a !== b) { nb[a].add(b); nb[b].add(a); } }
  C.adj = nb.map(s => Int32Array.from(s));
  return C;
}

function perm(n) { const o = Int32Array.from({ length: n }, (_, i) => i); for (let i = n - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; const t = o[i]; o[i] = o[j]; o[j] = t; } return o; }

function smoothOrient(L, iters, wC) {
  const { n, N, Q, adj, cdir, cw } = L, ord = perm(n);
  for (let it = 0; it < iters; it++) {
    for (const i of ord) {
      const ni = V(N, i); let q = V(Q, i), ws = 0;
      for (const j of adj[i]) { const [a, b] = compatOrient(q, ni, V(Q, j), V(N, j)); q = add(mul(a, ws), b); ws += 1; q = tangent(q, ni) || q; }
      if (cw[i] > 0) { const w = cw[i] * wC * Math.max(1, adj[i].length); const [a, b] = compatOrient(q, ni, V(cdir, i), ni); q = add(mul(a, ws), mul(b, w)); q = tangent(q, ni) || q; }
      setV(Q, i, q);
    }
  }
}
function smoothPos(L, iters) {
  const { n, P, N, Q, O, S, adj } = L, ord = perm(n);
  for (let it = 0; it < iters; it++) {
    for (const i of ord) {
      const pi = V(P, i), ni = V(N, i), qi = V(Q, i); let o = V(O, i), ws = 0;
      for (const j of adj[i]) {
        const s = 0.5 * (S[i] + S[j]);
        const [a, b] = compatPos(pi, ni, qi, o, V(P, j), V(N, j), V(Q, j), V(O, j), s);
        o = mul(add(mul(a, ws), b), 1 / (ws + 1)); ws += 1;
        o = sub(o, mul(ni, dot(ni, sub(o, pi))));
      }
      setV(O, i, latticeRound(o, qi, ni, pi, S[i]));
    }
  }
}

// ---------- entrada principal ----------
export function remeshField(bvh, {
  faces = 2000,          // quads finais (aprox.)
  adaptivity = 0.35,     // 0 = tamanho uniforme, 1 = bem mais denso onde curva
  curveAlign = 1,        // quanto a cruz segue a curvatura
  sharp = true, sharpAngle = 40,
  guides = [],           // curvas-guia: arrays de pontos 3D
  density = [],          // pinceladas de densidade: { p, r, w } (w > 0 mais denso, w < 0 mais solto)
  symmetry = null,       // eixo de simetria (0/1/2) ou null: espelha o campo de direção
  onProgress,
} = {}) {
  const t0 = performance.now(), stage = (k, msg) => onProgress?.(k, msg);
  const area = surfaceArea(bvh);
  // extrai com 1/4 das faces e subdivide uma vez (tudo quad). Com poucas faces (low poly de jogo) a grade de 1/4
  // ficaria grossa demais para braço e perna: extrai direto no alvo (predomínio de quads, alguns triângulos)
  const subdivide = faces >= 1600;
  const fExt = Math.max(24, subdivide ? faces / 4 : faces);
  const s0 = Math.sqrt(area / fExt);
  // domínio fino: aresta ~ 1/7 da aresta mais densa esperada
  const dense = 1 + adaptivity * 2.5;
  // domínio: ~10 vértices por quad extraído; denso demais deixa o campo com singularidades de ruído
  // (mínimo alto: dedo, orelha e o vão entre as pernas precisam de resolução no domínio, senão somem ou grudam)
  const domFaces = Math.min(50000, Math.max(16000, fExt * 10 * (1 + adaptivity)));
  stage(0.05, 'domínio');
  // suavização das normais proporcional à finura do domínio (mesma escala física)
  const D = buildDomain(bvh, domFaces, Math.round(4 * Math.sqrt(domFaces / (fExt * 10))));
  const { n, P, N, A, adj } = D;

  // tamanho por vértice
  stage(0.15, 'curvatura');
  const K = curvature(D);
  const S = new Float64Array(n);
  {
    // curvatura de referência: mediana ponderada pela área
    const idx = Array.from({ length: n }, (_, i) => i).sort((a, b) => K.kappa[a] - K.kappa[b]);
    let tot = 0; for (let i = 0; i < n; i++) tot += A[i];
    let accA = 0, kref = 1; for (const i of idx) { accA += A[i]; if (accA >= tot / 2) { kref = Math.max(1e-9, K.kappa[i]); break; } }
    const gamma = 0.6 * adaptivity, lo = 1 / dense, hi = 1 + adaptivity;
    for (let i = 0; i < n; i++) S[i] = Math.log(Math.min(hi, Math.max(lo, Math.pow(kref / Math.max(K.kappa[i], 1e-9), gamma))));
    // densidade pintada: pinceladas sobrepostas não somam (vale a mais forte de cada sinal); +1 = aresta pela metade
    if (density.length) {
      const up = new Float64Array(n), dn = new Float64Array(n);
      for (const d of density) {
        const r2 = d.r * d.r;
        for (let i = 0; i < n; i++) { const q = d2(P, i, d.p); if (q < r2) { const f = 1 - q / r2, v = f * f * Math.abs(d.w); if (d.w > 0) { if (v > up[i]) up[i] = v; } else if (v > dn[i]) dn[i] = v; } }
      }
      for (let i = 0; i < n; i++) S[i] += (dn[i] - up[i]) * Math.LN2;
    }
    // transição suave (no máximo ~30% de mudança por aresta do domínio extraído)
    for (let it = 0; it < 12; it++) { const U = new Float64Array(n); for (let i = 0; i < n; i++) { let s = S[i] * 2; for (const j of adj[i]) s += S[j]; U[i] = s / (2 + adj[i].length); } S.set(U); }
    for (let i = 0; i < n; i++) S[i] = Math.exp(S[i]);
    // normaliza para dar o número de faces pedido; o piso (o domínio não aguenta aresta menor que ~2,6 células)
    // entra na conta, senão sobra face de menos
    const floor = D.h * 2.6, S0 = Float64Array.from(S);
    let k = 1;
    for (let it = 0; it < 6; it++) {
      let est = 0; for (let i = 0; i < n; i++) { const e = Math.max(floor, S0[i] * k); est += A[i] / (e * e); }
      k *= Math.sqrt(est / fExt);
    }
    for (let i = 0; i < n; i++) S[i] = Math.max(floor, S0[i] * k);
  }

  // restrições de direção: curvatura (fraca), quinas e guias (fortes)
  const cdir = new Float64Array(n * 3), cw = new Float64Array(n);
  for (let i = 0; i < n; i++) { const a = K.aniso[i]; if (a > 0.25 && curveAlign > 0) { setV(cdir, i, V(K.dir, i)); cw[i] = curveAlign * 0.15 * (a - 0.25) / 0.75; } }
  const segs = [];
  if (sharp) { const feat = sharpFeatures(bvh, sharpAngle); for (const [a, b] of feat.segs) segs.push([a, b, 6]); }
  for (const g of guides) for (let k = 0; k + 1 < g.length; k++) segs.push([g[k], g[k + 1], 20]);
  // simetria: perto do plano a cruz fica perpendicular a ele (um loop limpo no meio, que vira a costura do espelho)
  if (symmetry != null) {
    const ax = [0, 0, 0]; ax[symmetry] = 1;
    for (let i = 0; i < n; i++) { const d = Math.abs(P[i * 3 + symmetry]); const reach = S[i] * 0.75; if (d < reach) { const t = tangent(ax, V(N, i)); if (t) { setV(cdir, i, t); cw[i] = Math.max(cw[i], 8 * (1 - d / reach)); } } }
  }
  if (segs.length) {
    // grade espacial dos segmentos
    const cell = Math.max(D.h * 2, s0 * 0.5), grid = new Map(), gk = (x, y, z) => x + ',' + y + ',' + z;
    segs.forEach((s, si) => { const lo = [0, 1, 2].map(k => Math.floor((Math.min(s[0][k], s[1][k])) / cell) - 1), hi = [0, 1, 2].map(k => Math.floor((Math.max(s[0][k], s[1][k])) / cell) + 1);
      if ((hi[0] - lo[0]) * (hi[1] - lo[1]) * (hi[2] - lo[2]) > 4000) return;
      for (let x = lo[0]; x <= hi[0]; x++) for (let y = lo[1]; y <= hi[1]; y++) for (let z = lo[2]; z <= hi[2]; z++) { const k = gk(x, y, z); (grid.get(k) || grid.set(k, []).get(k)).push(si); } });
    for (let i = 0; i < n; i++) {
      const p = V(P, i), g = p.map(x => Math.floor(x / cell)), L = grid.get(gk(...g)); if (!L) continue;
      let bd = Infinity, bs = null;
      for (const si of L) { const [a, b] = segs[si], d = sub(b, a), l = dot(d, d), t = l ? Math.max(0, Math.min(1, dot(sub(p, a), d) / l)) : 0, q = add(a, mul(d, t)), dd = dist(p, q); if (dd < bd) { bd = dd; bs = segs[si]; } }
      const reach = Math.max(S[i] * 0.6, D.h * 2);
      if (bs && bd < reach) { const t = tangent(sub(bs[1], bs[0]), V(N, i)); if (t) { setV(cdir, i, t); cw[i] = bs[2] * (1 - bd / reach); } }
    }
  }

  // hierarquia
  stage(0.25, 'hierarquia');
  const levels = [{ n, P, N, A, adj, S, cdir, cw }];
  while (levels[levels.length - 1].n > 300 && levels.length < 16) levels.push(coarsen(levels[levels.length - 1]));

  // simetria: espelha a direção do lado negativo a partir do positivo no fim de cada nível
  const mirrorQ = symmetry == null ? null : (L) => {
    const ax = symmetry, idx = new Map(), cellM = Math.max(D.h, s0 * 0.05), key = p => p.map(x => Math.round(x / cellM)).join(',');
    for (let i = 0; i < L.n; i++) if (L.P[i * 3 + ax] > 0) idx.set(key(V(L.P, i)), i);
    for (let i = 0; i < L.n; i++) { if (L.P[i * 3 + ax] >= 0) continue; const m = V(L.P, i); m[ax] = -m[ax]; const j = idx.get(key(m)); if (j === undefined) continue; const q = V(L.Q, j); q[ax] = -q[ax]; const t = tangent(q, V(L.N, i)); if (t) setV(L.Q, i, t); }
  };

  // campo de direção, do grosso para o fino (fromFine do nível l+1 leva vértice do nível l ao de cima)
  stage(0.3, 'direção');
  const top = levels.length - 1;
  for (let l = top; l >= 0; l--) {
    const L = levels[l]; L.Q = new Float64Array(L.n * 3);
    for (let i = 0; i < L.n; i++) {
      const ni = V(L.N, i);
      let q = null;
      if (l < top) { const C = levels[l + 1]; q = tangent(V(C.Q, C.fromFine[i]), ni); }
      else if (L.cw[i] > 0) q = tangent(V(L.cdir, i), ni);
      setV(L.Q, i, q || anyPerp(ni));
    }
    smoothOrient(L, l === top ? 80 : l === 0 ? 10 : 16, 1);
    mirrorQ?.(L);
  }
  // campo de posição, idem
  stage(0.5, 'posição');
  for (let l = top; l >= 0; l--) {
    const L = levels[l]; L.O = new Float64Array(L.n * 3);
    for (let i = 0; i < L.n; i++) {
      const pi = V(L.P, i), ni = V(L.N, i);
      let o = pi;
      if (l < top) { const C = levels[l + 1]; const oc = V(C.O, C.fromFine[i]); o = sub(oc, mul(ni, dot(ni, sub(oc, pi)))); }
      setV(L.O, i, l < top ? latticeRound(o, V(L.Q, i), ni, pi, L.S[i]) : o);
    }
    smoothPos(L, l === top ? 40 : l === 0 ? 8 : 12);
    stage(0.5 + 0.3 * (top - l) / Math.max(1, top), 'posição');
  }

  // métricas de qualidade (para teste): erro de posição por aresta e singularidades da cruz por face do domínio
  if (globalThis.__frDbg) {
    const L = levels[0]; let bad = 0, tot = 0, sum = 0;
    for (let i = 0; i < n; i++) for (const j of adj[i]) { if (j < i) continue; const s = 0.5 * (S[i] + S[j]); const [a, b] = compatPos(V(P, i), V(N, i), V(L.Q, i), V(L.O, i), V(P, j), V(N, j), V(L.Q, j), V(L.O, j), s); const e = dist(a, b) / s; sum += e; tot++; if (e > 0.2) bad++; }
    // singularidade: soma dos índices de rotação ao redor de cada ciclo de 4 (quad do domínio) — aproximado pelos ciclos a-b-c-d com vizinhos comuns
    let sing = 0;
    const rotIdx = (qa, na, qb, nb) => { const A = [qa, cross(na, qa), mul(qa, -1), mul(cross(na, qa), -1)]; let bi = 0, bd = -2; for (let k = 0; k < 4; k++) { const d = dot(A[k], qb); if (d > bd) { bd = d; bi = k; } } return bi; };
    for (let a = 0; a < n; a++) for (const b of adj[a]) { if (b <= a) continue; for (const c of adj[b]) { if (c === a) continue; for (const d of adj[c]) { if (d === b || d === a || d < a) continue; if (!adj[d].includes(a)) continue; if (b > d) continue; const qs = [a, b, c, d]; let r = 0; for (let k = 0; k < 4; k++) { const x = qs[k], y = qs[(k + 1) % 4]; r += rotIdx(V(L.Q, x), V(N, x), V(L.Q, y), V(N, y)); } if (r % 4 !== 0) sing++; } } }
    globalThis.__frQ = { posErr: +(sum / tot).toFixed(3), posBad: +(bad / tot).toFixed(3), sing };
  }
  // ---------- extração ----------
  stage(0.82, 'extração');
  const L0 = levels[0], Q = L0.Q, O = L0.O;
  const par = Int32Array.from({ length: n }, (_, i) => i);
  const fd = x => { while (par[x] !== x) { par[x] = par[par[x]]; x = par[x]; } return x; };
  const links = [];
  for (let i = 0; i < n; i++) for (const j of adj[i]) {
    if (j < i) continue;
    const s = 0.5 * (S[i] + S[j]);
    const r = compatIndex(V(P, i), V(N, i), V(Q, i), V(O, i), V(P, j), V(N, j), V(Q, j), V(O, j), s);
    if (r.err > 0.5) continue; // grade não casa aqui (perto de singularidade): não decide nada
    const rank = Math.abs(r.d[0]) + Math.abs(r.d[1]), lo = dist(V(O, i), V(O, j)) / s;
    if (rank === 0 && lo < 0.5) par[fd(i)] = fd(j);
    else if (rank === 1) links.push(i, j);
  }
  // vértices do grafo
  const cid = new Int32Array(n).fill(-1); let m = 0;
  const cP = [], cN = [], cW = [];
  for (let i = 0; i < n; i++) { const r = fd(i); if (cid[r] < 0) { cid[r] = m++; cP.push([0, 0, 0]); cN.push([0, 0, 0]); cW.push(0); } const c = cid[r]; cP[c] = add(cP[c], mul(V(O, i), A[i])); cN[c] = add(cN[c], mul(V(N, i), A[i])); cW[c] += A[i]; }
  for (let c = 0; c < m; c++) { cP[c] = mul(cP[c], 1 / cW[c]); cN[c] = norm(cN[c]); }
  const G = Array.from({ length: m }, () => new Set());
  for (let k = 0; k < links.length; k += 2) {
    const i = links[k], j = links[k + 1], a = cid[fd(i)], b = cid[fd(j)];
    if (a === b || G[a].has(b)) continue;
    // aresta no ar (atravessa um vão): fora
    const mid = mul(add(cP[a], cP[b]), 0.5);
    if (airDist(bvh, mid, s0 * 2) > 0.3 * 0.5 * (S[i] + S[j])) continue;
    G[a].add(b); G[b].add(a);
  }
  // limpeza: tira pontas (grau 1) e dissolve vértice de grau 2 (fica no meio de uma aresta)
  // direção da cruz em cada vértice do grafo (média 4-RoSy dos membros)
  const cQ = Array.from({ length: m }, () => null);
  for (let i = 0; i < n; i++) { const c = cid[fd(i)], qi = V(Q, i); if (!cQ[c]) { cQ[c] = qi; continue; } cQ[c] = add(cQ[c], alignTo(norm(cQ[c]), qi, V(N, i))); }
  for (let c = 0; c < m; c++) cQ[c] = tangent(cQ[c], cN[c]) || anyPerp(cN[c]);
  // desvio da aresta em relação à cruz (0 = alinhada, 45° = diagonal)
  const dev = (a, b) => { const d = tangent(sub(cP[b], cP[a]), cN[a]); if (!d) return 90; const x = Math.abs(dot(d, cQ[a])), y = Math.abs(dot(d, cross(cN[a], cQ[a]))); return Math.atan2(Math.min(x, y), Math.max(x, y)) * 180 / Math.PI; };
  // no máximo um vizinho por direção da cruz (+q, +t, −q, −t), o mais perto: duplicata de ponto da grade e
  // diagonal saem aqui, como na extração do Instant Meshes
  const dirOf = (a, b) => { const d = sub(cP[b], cP[a]), q = cQ[a], t = cross(cN[a], q), x = dot(d, q), y = dot(d, t); return Math.abs(x) >= Math.abs(y) ? (x >= 0 ? 0 : 2) : (y >= 0 ? 1 : 3); };
  if (globalThis.__frDbg) { const H = {}; const dv = (a, b) => { const d = tangent(sub(cP[b], cP[a]), cN[a]); if (!d) return 90; const x = Math.abs(dot(d, cQ[a])), y = Math.abs(dot(d, cross(cN[a], cQ[a]))); return Math.atan2(Math.min(x, y), Math.max(x, y)) * 180 / Math.PI; }; for (let a = 0; a < m; a++) for (const b of G[a]) { const k = Math.round(dv(a, b) / 5) * 5; H[k] = (H[k] || 0) + 1; } globalThis.__frDev = H; }
  const pick = G.map((nb, a) => { const best = [-1, -1, -1, -1], bd = [Infinity, Infinity, Infinity, Infinity]; for (const b of nb) { const k = dirOf(a, b), d = dist(cP[a], cP[b]); if (d < bd[k]) { bd[k] = d; best[k] = b; } } return new Set(best.filter(x => x >= 0)); });
  // vale a escolha de qualquer uma das pontas (exigir as duas deixa buraco onde a grade é irregular)
  for (let a = 0; a < m; a++) for (const b of [...G[a]]) { const keep = pick[a].has(b) || pick[b].has(a); if (!keep) { G[a].delete(b); G[b].delete(a); } }
  // sobrou vértice com 5+: tira a aresta mais diagonal se a outra ponta aguenta
  const devE = (a, b) => { const d = tangent(sub(cP[b], cP[a]), cN[a]); if (!d) return 90; const x = Math.abs(dot(d, cQ[a])), y = Math.abs(dot(d, cross(cN[a], cQ[a]))); return Math.atan2(Math.min(x, y), Math.max(x, y)) * 180 / Math.PI; };
  for (let a = 0; a < m; a++) {
    if (G[a].size <= 4) continue;
    const es = [...G[a]].map(b => [b, Math.max(devE(a, b), devE(b, a))]).sort((x, y) => y[1] - x[1]);
    for (const [b, d] of es) { if (G[a].size <= 4 || d < 25) break; if (G[b].size <= 4) continue; G[a].delete(b); G[b].delete(a); }
  }
  const dbg = { links: links.length / 2, clusters: m, deg1: 0, deg2: 0, degHist: {} };
  for (let v = 0; v < m; v++) dbg.degHist[G[v].size] = (dbg.degHist[G[v].size] || 0) + 1;
  { const sAt = v => s0; let sh = 0, lg = 0, ok = 0; const H = {};
    for (let v = 0; v < m; v++) { for (const u of G[v]) { if (u < v) continue; const r = dist(cP[u], cP[v]) / sAt(v); const k = Math.min(20, Math.round(r * 10)); H[k] = (H[k] || 0) + 1; } }
    dbg.lenHist = H; }
  for (let changed = true, guard = 0; changed && guard < 50; guard++) {
    changed = false;
    for (let v = 0; v < m; v++) {
      if (G[v].size === 1) { for (const u of G[v]) G[u].delete(v); G[v].clear(); changed = true; dbg.deg1++; }
      else if (G[v].size === 2) {
        // dissolve o vértice só se a aresta nova fica na superfície (senão ela atravessa um vão: entre as pernas)
        const [a, b] = [...G[v]], mid = mul(add(cP[a], cP[b]), 0.5);
        if (airDist(bvh, mid, s0 * 2) > s0 * 0.3) continue;
        dbg.deg2++; G[a].delete(v); G[b].delete(v); G[v].clear(); G[a].add(b); G[b].add(a); changed = true;
      }
    }
  }
  // ordem angular dos vizinhos em volta da normal
  const ring = G.map((nb, v) => {
    const nv = cN[v], e1 = anyPerp(nv), e2 = cross(nv, e1);
    return [...nb].map(u => { const d = sub(cP[u], cP[v]); return [u, Math.atan2(dot(d, e2), dot(d, e1))]; }).sort((x, y) => x[1] - y[1]).map(x => x[0]);
  });
  const used = new Set(), faceList = [];
  for (let a = 0; a < m; a++) for (const b of ring[a]) {
    if (used.has(a + '>' + b)) continue;
    const f = [a]; let u = a, v = b, ok = false;
    for (let k = 0; k < 12; k++) {
      used.add(u + '>' + v);
      if (v === a) { ok = true; break; }
      f.push(v);
      const r = ring[v], i = r.indexOf(u); const w = r[(i - 1 + r.length) % r.length];
      u = v; v = w;
    }
    if (ok && f.length >= 3 && f.length <= 8 && new Set(f).size === f.length) {
      // face no ar (fecha um vão em vez de cobrir a pele): fora
      let c = [0, 0, 0]; for (const x of f) c = add(c, cP[x]); c = mul(c, 1 / f.length);
      if (airDist(bvh, c, s0 * 2) > s0 * 0.35) continue;
      faceList.push(f);
    }
  }
  // dois triângulos dividindo uma aresta = um quad com diagonal sobrando (vínculo que pegou a diagonal da grade):
  // junta, começando pela aresta mais comprida em relação ao tamanho local
  {
    const ek = (x, y) => x < y ? x + ',' + y : y + ',' + x, eF = new Map();
    faceList.forEach((f, fi) => { if (f.length !== 3) return; for (let k = 0; k < 3; k++) { const key = ek(f[k], f[(k + 1) % 3]); (eF.get(key) || eF.set(key, []).get(key)).push(fi); } });
    const cand = [];
    for (const [key, fs] of eF) { if (fs.length !== 2) continue; const [a, b] = key.split(',').map(Number); cand.push([dist(cP[a], cP[b]), a, b, fs[0], fs[1]]); }
    cand.sort((x, y) => y[0] - x[0]);
    const dead = new Set();
    for (const [, a, b, f1, f2] of cand) {
      if (dead.has(f1) || dead.has(f2)) continue;
      const A = faceList[f1], B = faceList[f2];
      const c = A.find(x => x !== a && x !== b), d = B.find(x => x !== a && x !== b);
      if (c === d) continue;
      // mesmo sentido de volta de A: a -> c? monta o quad seguindo A e encaixando d no lugar da aresta (a,b)
      const i = A.indexOf(a), j = A.indexOf(b);
      const q = ((i + 1) % 3 === j) ? [a, d, b, c] : [b, d, a, c];
      // não junta se o quad ficar muito torto (diagonal curta = era mesmo um triângulo)
      const dg = dist(cP[c], cP[d]), dab = dist(cP[a], cP[b]);
      if (dg < dab * 0.55) continue;
      faceList[f1] = q; dead.add(f1); dead.add(f2); faceList[f2] = null;
      G[a].delete(b); G[b].delete(a);
    }
    for (let k = faceList.length - 1; k >= 0; k--) if (!faceList[k]) faceList.splice(k, 1);
  }
  // monta, tapa buracos pequenos, subdivide
  stage(0.9, 'faces');
  let R = new RMesh();
  for (let c = 0; c < m; c++) R.addVert(cP[c], cN[c]);
  const fUse = new Map(); // aresta não pode ter mais de 2 faces
  for (const f of faceList) {
    const ks = f.map((x, k) => { const y = f[(k + 1) % f.length]; return x < y ? x + ',' + y : y + ',' + x; });
    if (ks.some(k => (fUse.get(k) || 0) >= 2)) continue;
    ks.forEach(k => fUse.set(k, (fUse.get(k) || 0) + 1));
    R.f.push(f);
  }
  // a maior "face" que sobra de grafo aberto não entra (limite de 8 lados); fecha buracos pequenos
  let holes = 0, holesLeft = 0;
  for (let pass = 0; pass < 2; pass++) {
    R._edges = null; const seen = new Set();
    for (const e of R.boundaryEdges()) {
      if (seen.has(e.a + ',' + e.b)) continue;
      const Lp = borderLoop(R, e.a, e.b); if (!Lp) continue;
      for (let i = 0; i < Lp.ids.length; i++) { const x = Lp.ids[i], y = Lp.ids[(i + 1) % Lp.ids.length]; seen.add(x + ',' + y); seen.add(y + ',' + x); }
      if (!Lp.closed) continue;
      const k = Lp.ids.length;
      // buraco que atravessa um vão (entre as pernas): o centro fica longe da superfície; não fecha
      { let c = [0, 0, 0]; for (const i of Lp.ids) c = add(c, R.v[i]); c = mul(c, 1 / k); if (airDist(bvh, c, s0 * 2) > s0 * 0.35) { if (pass) holesLeft++; continue; } }
      if (k >= 3 && k <= 10) { R.f.push(Lp.ids.slice()); holes++; }
      else if (k % 2 === 0 && k <= 60) { const r = gridFill(R, Lp, bvh, (p, nn) => R.addVert(p, nn || [0, 1, 0]), 0); if (r?.ok) holes++; else if (pass) holesLeft++; }
      else if (pass) {
        // buraco grande ou ímpar: leque com vértice no meio (o Catmull-Clark transforma em quads)
        let c = [0, 0, 0], nn = [0, 0, 0]; for (const i of Lp.ids) { c = add(c, R.v[i]); nn = add(nn, R.n[i]); }
        c = mul(c, 1 / k); const cl = bvh.closest(c); const ci = R.addVert(cl ? cl.point : c, norm(nn));
        for (let i = 0; i < k; i++) R.f.push([Lp.ids[i], Lp.ids[(i + 1) % k], ci]);
        holesLeft++;
      }
    }
  }
  R._edges = null;
  orientByTopology(R);
  const coarseStats = R.stats();
  if (subdivide) { R = catmullClark(R); R._edges = null; }
  else {
    // sem subdivisão: n-gono (5+ lados) vira leque de triângulos/quads para a malha ficar válida no jogo
    R.f = R.f.flatMap(f => { if (!f || f.length <= 4) return [f]; const out = []; let k = 1; while (k + 2 < f.length) { out.push([f[0], f[k], f[k + 1], f[k + 2]]); k += 2; } if (k + 1 < f.length) out.push([f[0], f[k], f[k + 1]]); return out; });
    R._edges = null;
  }
  snapOuter(R, bvh, s0 * (subdivide ? 0.5 : 1));
  relaxVerts(R, bvh, R.v.map((_, i) => i), { strength: 0.35, iters: 2, keepBorder: true });
  orientByTopology(R);
  stage(1, 'pronto');
  return { webs: D.webs, subdivide, dbg, mesh: R, ms: Math.round(performance.now() - t0), domain: n, levels: levels.length, coarse: coarseStats, holes, holesLeft, s0 };
}
const d2 = (P, i, p) => (P[i * 3] - p[0]) ** 2 + (P[i * 3 + 1] - p[1]) ** 2 + (P[i * 3 + 2] - p[2]) ** 2;
