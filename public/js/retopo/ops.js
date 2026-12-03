// Operações de topologia da retopologia (estilo Quad Draw / TopoGun):
// anel de arestas (edge ring) e inserir loop, loop de arestas e apagar loop, deslizar loop,
// borda aberta, bridge entre bordas (com contagens diferentes), grid fill e traços → grade.
import { sub, add, mul, dot, cross, norm, dist, len } from './geo.js';
import { alignRing } from './mesh.js';
import { relaxVerts } from './remesh.js';

const ek = (a, b) => a < b ? a + ',' + b : b + ',' + a;
export const edgeOf = (R, a, b) => R.edges().get(ek(a, b));
// vizinho de p dentro da face F que não é q
function otherNeighbor(F, p, q) { const i = F.indexOf(p), n = F.length; const a = F[(i + 1) % n], b = F[(i + n - 1) % n]; return a === q ? b : a; }

// ---------- anel de arestas (atravessa quads) ----------
// devolve { edges: [[p,q]...] (p de um lado, q do outro, sempre na mesma ordem), faces: [f entre edges[i] e edges[i+1]], closed }
export function edgeRing(R, a, b) {
  const e0 = edgeOf(R, a, b); if (!e0) return null;
  const walk = (startFace) => {
    const edges = [], faces = []; let p = a, q = b, f = startFace;
    for (let guard = 0; guard < 10000; guard++) {
      const F = R.f[f]; if (!F || F.length !== 4) break;
      const np = otherNeighbor(F, p, q), nq = otherNeighbor(F, q, p);
      faces.push(f); edges.push([np, nq]);
      if (ek(np, nq) === ek(a, b)) return { edges, faces, closed: true };
      const e = edgeOf(R, np, nq), nf = e && e.faces.find(x => x !== f);
      p = np; q = nq; if (nf === undefined) break; f = nf;
    }
    return { edges, faces, closed: false };
  };
  const fw = e0.faces[0] !== undefined ? walk(e0.faces[0]) : { edges: [], faces: [], closed: false };
  if (fw.closed) { fw.edges.pop(); return { edges: [[a, b], ...fw.edges], faces: fw.faces, closed: true }; }
  const bw = e0.faces[1] !== undefined ? walk(e0.faces[1]) : { edges: [], faces: [], closed: false };
  return { edges: [...bw.edges.slice().reverse(), [a, b], ...fw.edges], faces: [...bw.faces.slice().reverse(), ...fw.faces], closed: false };
}
// posições do loop novo (prévia) para a fração t ao longo de (a→b)
export function loopPreview(R, ring, t) { return ring.edges.map(([p, q]) => add(R.v[p], mul(sub(R.v[q], R.v[p]), t))); }
export function insertLoop(R, ring, t, bvh, newVert) {
  const m = ring.edges.map(([p, q]) => { const x = add(R.v[p], mul(sub(R.v[q], R.v[p]), t)); const c = bvh.closest(x); return newVert(c ? c.point : x, c ? c.normal : R.n[p]); });
  const n = ring.edges.length;
  ring.faces.forEach((fi, i) => {
    const j = ring.closed ? (i + 1) % n : i + 1;
    const [p0, q0] = ring.edges[i], [p1, q1] = ring.edges[j], F = R.f[fi];
    const k = F.indexOf(p0), forward = F[(k + 1) % 4] === q0;
    const A = [p0, m[i], m[j], p1], B = [m[i], q0, q1, m[j]];
    R.f[fi] = forward ? A : A.slice().reverse();
    R.f.push(forward ? B : B.slice().reverse());
  });
  R._edges = null;
  return m;
}

// ---------- loop de arestas (segue reto pelos vértices de valência 4) ----------
export function edgeLoop(R, a, b) {
  const E = R.edges(), vEdges = new Map();
  for (const e of E.values()) for (const v of [e.a, e.b]) { if (!vEdges.has(v)) vEdges.set(v, []); vEdges.get(v).push(e); }
  const next = (u, v) => {
    const es = vEdges.get(v) || []; if (es.length !== 4) return null;
    if (es.some(e => e.faces.length !== 2)) return null;
    const cur = E.get(ek(u, v)); const fs = new Set(cur.faces);
    const cand = es.filter(e => e !== cur && !e.faces.some(f => fs.has(f)));
    if (cand.length !== 1) return null;
    const e = cand[0]; return e.a === v ? e.b : e.a;
  };
  const fwd = [a, b]; let closed = false;
  for (let g = 0; g < 10000; g++) { const n = next(fwd[fwd.length - 2], fwd[fwd.length - 1]); if (n == null) break; if (n === a) { closed = true; break; } if (fwd.includes(n)) break; fwd.push(n); }
  if (closed) return { verts: fwd, closed: true };
  const bwd = [b, a];
  for (let g = 0; g < 10000; g++) { const n = next(bwd[bwd.length - 2], bwd[bwd.length - 1]); if (n == null || bwd.includes(n) || fwd.includes(n)) break; bwd.push(n); }
  return { verts: [...bwd.slice(2).reverse(), ...fwd], closed: false };
}
export function deleteLoop(R, loop) {
  const vs = loop.verts, n = vs.length, m = loop.closed ? n : n - 1;
  const removed = new Set();
  for (let i = 0; i < m; i++) {
    const u = vs[i], v = vs[(i + 1) % n], e = edgeOf(R, u, v); if (!e || e.faces.length !== 2) continue;
    let [fi, gi] = e.faces; let F = R.f[fi], G = R.f[gi]; if (!F || !G) continue;
    // F com u→v; G com v→u
    const kF = F.indexOf(u); if (F[(kF + 1) % F.length] !== v) { [fi, gi] = [gi, fi]; [F, G] = [G, F]; }
    const rot = (P, s) => { const k = P.indexOf(s); return P.slice(k).concat(P.slice(0, k)); };
    const fp = rot(F, v).slice(1, -1), gp = rot(G, u).slice(1, -1); // F: v,...,u ; G: u,...,v
    R.f[fi] = fp.concat(gp); R.f[gi] = null; removed.add(gi);
    R._edges = null;
  }
  // tira os vértices do loop que ficaram soltos
  const used = new Set(); R.f.forEach(f => f && f.forEach(i => used.add(i)));
  for (const v of vs) if (!used.has(v)) { R.v[v] = null; R.n[v] = null; }
  // faces que ficaram com vértice do loop (pontas na borda): remove o vértice da face
  const loopSet = new Set(vs);
  R.f.forEach((f, i) => { if (f && f.some(x => loopSet.has(x) && !R.v[x])) { const g = f.filter(x => R.v[x]); R.f[i] = g.length >= 3 ? g : null; } });
  R._edges = null;
}

// ---------- deslizar loop ----------
// cada vértice do loop anda pela aresta que atravessa o loop (para um lado s>0, para o outro s<0)
export function slideTargets(R, loop) {
  const vs = loop.verts, n = vs.length, out = new Map();
  const faceWith = (x, y, z) => { const e = edgeOf(R, x, y); if (!e) return null; for (const f of e.faces) if (R.f[f] && R.f[f].includes(z)) return R.f[f]; return null; };
  const cross0 = v => { const e = edgeOf(R, vs[0], vs[1]); return e ? e.faces.map(f => otherNeighbor(R.f[f], vs[0], vs[1])) : []; };
  // primeiro vértice: os dois lados pelas faces da primeira aresta do loop
  const c = cross0(); out.set(vs[0], { a: c[0] ?? null, b: c[1] ?? null });
  for (let i = 1; i < n; i++) {
    const v = vs[i], u = vs[i - 1], pu = out.get(u);
    const FA = pu.a != null ? faceWith(u, v, pu.a) : null, FB = pu.b != null ? faceWith(u, v, pu.b) : null;
    out.set(v, { a: FA ? otherNeighbor(FA, v, u) : null, b: FB ? otherNeighbor(FB, v, u) : null });
  }
  return out;
}

// ---------- borda aberta que passa pela aresta (a,b) ----------
export function borderLoop(R, a, b) {
  const E = R.edges(), adj = new Map();
  for (const e of E.values()) if (e.faces.length === 1) for (const [x, y] of [[e.a, e.b], [e.b, e.a]]) { if (!adj.has(x)) adj.set(x, []); adj.get(x).push(y); }
  if (!adj.has(a) || !adj.get(a).includes(b)) return null;
  const seq = [a, b]; let closed = false;
  for (let g = 0; g < 100000; g++) { const cur = seq[seq.length - 1], prev = seq[seq.length - 2]; const nx = (adj.get(cur) || []).find(x => x !== prev); if (nx === undefined) break; if (nx === seq[0]) { closed = true; break; } if (seq.includes(nx)) break; seq.push(nx); }
  if (!closed) { const back = [a]; let prev = b; for (let g = 0; g < 100000; g++) { const cur = back[back.length - 1]; const nx = (adj.get(cur) || []).find(x => x !== prev); if (nx === undefined || seq.includes(nx)) break; back.push(nx); prev = cur; } seq.unshift(...back.slice(1).reverse()); }
  return { ids: seq, closed };
}

// ---------- bridge entre duas bordas (mesma contagem = quads com loops no meio; diferente = zíper) ----------
export function bridgeLoops(R, A, B, segs, bvh, newVert) {
  const P = i => R.v[i];
  let a = A.ids, b = B.ids;
  if (A.closed && B.closed) {
    if (a.length === b.length) b = alignRing(b, a, P);
    else {
      // começa no par mais perto e no sentido que acompanha
      let bi = 0, bd = Infinity; b.forEach((x, i) => { const d = dist(P(x), P(a[0])); if (d < bd) { bd = d; bi = i; } });
      b = b.slice(bi).concat(b.slice(0, bi));
      // sentido pelo giro em volta da normal média (com tamanhos bem diferentes, comparar vizinhos engana)
      const nrm = a.reduce((s, x) => add(s, R.n[x] || [0, 0, 0]), [0, 0, 0]);
      const spin = ids => { const c = mul(ids.reduce((s, x) => add(s, P(x)), [0, 0, 0]), 1 / ids.length); let w = 0; for (let k = 0; k < ids.length; k++) w += dot(cross(sub(P(ids[k]), c), sub(P(ids[(k + 1) % ids.length]), c)), nrm); return w; };
      if (Math.sign(spin(a)) !== Math.sign(spin(b))) b = [b[0], ...b.slice(1).reverse()];
    }
  } else if (dist(P(a[0]), P(b[0])) + dist(P(a[a.length - 1]), P(b[b.length - 1])) > dist(P(a[0]), P(b[b.length - 1])) + dist(P(a[a.length - 1]), P(b[0]))) b = b.slice().reverse();
  const closed = A.closed && B.closed;
  if (a.length === b.length) {
    const n = a.length, rows = [a];
    for (let s = 1; s <= segs; s++) { const t = s / (segs + 1); rows.push(a.map((ai, k) => { const p = add(mul(P(ai), 1 - t), mul(P(b[k]), t)); const c = bvh.closest(p); return newVert(c ? c.point : p, c ? c.normal : R.n[ai]); })); }
    rows.push(b);
    for (let r = 0; r + 1 < rows.length; r++) for (let k = 0; k < (closed ? n : n - 1); k++) R.addFace([rows[r][k], rows[r][(k + 1) % n], rows[r + 1][(k + 1) % n], rows[r + 1][k]]);
    if (segs) relaxVerts(R, bvh, rows.slice(1, -1).flat(), { strength: 0.4, iters: 2 });
    return { quads: (rows.length - 1) * (closed ? n : n - 1), tris: 0 };
  }
  // zíper: anda nas duas bordas pelo comprimento relativo; avança as duas juntas (quad) quando dá
  const arc = (ids, cl) => { const c = [0]; const m = cl ? ids.length : ids.length - 1; for (let i = 1; i <= m; i++) c.push(c[i - 1] + dist(P(ids[i - 1]), P(ids[i % ids.length]))); const T = c[c.length - 1] || 1; return c.map(x => x / T); };
  const sa = arc(a, closed), sb = arc(b, closed);
  const na = closed ? a.length : a.length - 1, nb = closed ? b.length : b.length - 1;
  let i = 0, j = 0, quads = 0, tris = 0;
  const A_ = k => a[k % a.length], B_ = k => b[k % b.length];
  while (i < na || j < nb) {
    const da = i < na ? sa[i + 1] : Infinity, db = j < nb ? sb[j + 1] : Infinity;
    const tol = 0.5 / Math.max(na, nb);
    if (i < na && j < nb && Math.abs(da - db) < tol) { R.addFace([A_(i), A_(i + 1), B_(j + 1), B_(j)]); i++; j++; quads++; }
    else if (da < db) { R.addFace([A_(i), A_(i + 1), B_(j)]); i++; tris++; }
    else { R.addFace([A_(i), B_(j + 1), B_(j)]); j++; tris++; }
  }
  return { quads, tris };
}

// ---------- grid fill: tampa um buraco de borda par com grade de quads (Coons) ----------
export function gridFill(R, loop, bvh, newVert, span = 0) {
  const ids = loop.ids, n = ids.length;
  if (!loop.closed || n % 2 || n < 4) return { ok: false, reason: n % 2 ? `Borda com ${n} vértices (ímpar): o Grid Fill precisa de um número par.` : 'Selecione uma borda fechada.' };
  const half = n / 2;
  let a = span || Math.max(1, Math.round(half / 2)); a = Math.min(half - 1, Math.max(1, a)); const b = half - a;
  const P = i => R.v[ids[((i % n) + n) % n]];
  // cantos onde a borda mais dobra
  const turn = i => { const u = norm(sub(P(i), P(i - 1))), w = norm(sub(P(i + 1), P(i))); return 1 - dot(u, w); };
  let o = 0, best = -Infinity;
  for (let s = 0; s < n; s++) { const sc = turn(s) + turn(s + a) + turn(s + a + b) + turn(s + 2 * a + b); if (sc > best) { best = sc; o = s; } }
  const at = i => ids[((o + i) % n + n) % n];
  const G = Array.from({ length: a + 1 }, () => new Array(b + 1));
  for (let i = 0; i <= a; i++) { G[i][0] = at(i); G[i][b] = at(2 * a + b - i); }
  for (let j = 0; j <= b; j++) { G[a][j] = at(a + j); G[0][j] = at(n - j); }
  G[0][0] = at(0);
  const p = id => R.v[id];
  for (let i = 1; i < a; i++) for (let j = 1; j < b; j++) {
    const u = i / a, v = j / b;
    const C = add(add(mul(p(G[i][0]), 1 - v), mul(p(G[i][b]), v)), add(mul(p(G[0][j]), 1 - u), mul(p(G[a][j]), u)));
    const Bl = add(add(mul(p(G[0][0]), (1 - u) * (1 - v)), mul(p(G[a][0]), u * (1 - v))), add(mul(p(G[0][b]), (1 - u) * v), mul(p(G[a][b]), u * v)));
    const x = sub(C, Bl), c = bvh.closest(x);
    G[i][j] = newVert(c ? c.point : x, c ? c.normal : R.n[ids[0]]);
  }
  for (let i = 0; i < a; i++) for (let j = 0; j < b; j++) R.addFace([G[i][j], G[i + 1][j], G[i + 1][j + 1], G[i][j + 1]]);
  const inner = []; for (let i = 1; i < a; i++) for (let j = 1; j < b; j++) inner.push(G[i][j]);
  if (inner.length) relaxVerts(R, bvh, inner, { strength: 0.5, iters: 4 });
  return { ok: true, quads: a * b, a, b };
}

// ---------- traços → grade ----------
// traços quase paralelos ao primeiro = família A; o resto = família B. Cruzamentos viram vértices.
function segClosest(p1, q1, p2, q2) {
  const d1 = sub(q1, p1), d2 = sub(q2, p2), r = sub(p1, p2);
  const a = dot(d1, d1), e = dot(d2, d2), f = dot(d2, r);
  let s, t;
  if (a < 1e-14 && e < 1e-14) return [dist(p1, p2), p1, 0, 0];
  if (a < 1e-14) { s = 0; t = Math.max(0, Math.min(1, f / e)); }
  else { const c = dot(d1, r); if (e < 1e-14) { t = 0; s = Math.max(0, Math.min(1, -c / a)); } else { const b = dot(d1, d2), den = a * e - b * b; s = den > 1e-14 ? Math.max(0, Math.min(1, (b * f - c * e) / den)) : 0; t = (b * s + f) / e; if (t < 0) { t = 0; s = Math.max(0, Math.min(1, -c / a)); } else if (t > 1) { t = 1; s = Math.max(0, Math.min(1, (b - c) / a)); } } }
  const c1 = add(p1, mul(d1, s)), c2 = add(p2, mul(d2, t));
  return [dist(c1, c2), mul(add(c1, c2), 0.5), s, t];
}
function crossStrokes(A, B, tol) {
  let best = null;
  for (let i = 0; i + 1 < A.length; i++) for (let j = 0; j + 1 < B.length; j++) {
    const [d, p, s, t] = segClosest(A[i], A[i + 1], B[j], B[j + 1]);
    if (d < tol && (!best || d < best.d)) best = { d, p, pa: i + s, pb: j + t };
  }
  return best;
}
export function strokesToGrid(R, strokes, bvh, newVert, { segments = 8 } = {}) {
  if (strokes.length < 2) return { ok: false, reason: 'Desenhe pelo menos 2 traços.' };
  const dir = s => norm(sub(s.pts[s.pts.length - 1], s.pts[0]));
  const d0 = dir(strokes[0]);
  const A = strokes.filter(s => Math.abs(dot(dir(s), d0)) > 0.6), B = strokes.filter(s => Math.abs(dot(dir(s), d0)) <= 0.6);
  const tol = bvh.radius * 0.04;
  if (!B.length) {
    // só traços paralelos: cada um vira uma fileira com N pontos, ligadas em faixa
    const ordered = A.slice().sort((x, y) => dot(x.pts[0], cross(d0, [0, 1, 0])) - dot(y.pts[0], cross(d0, [0, 1, 0])));
    // ordena pela distância ao primeiro
    ordered.sort((x, y) => dist(x.pts[0], A[0].pts[0]) - dist(y.pts[0], A[0].pts[0]));
    const rows = ordered.map(s => resamplePts(s.pts, segments + 1).map(p => { const c = bvh.closest(p); return newVert(c.point, c.normal); }));
    for (let r = 1; r < rows.length; r++) {
      // alinha o sentido com a fileira anterior
      if (dist(R.v[rows[r][0]], R.v[rows[r - 1][0]]) > dist(R.v[rows[r][rows[r].length - 1]], R.v[rows[r - 1][0]])) rows[r].reverse();
      for (let k = 0; k < segments; k++) R.addFace([rows[r - 1][k], rows[r - 1][k + 1], rows[r][k + 1], rows[r][k]]);
    }
    return { ok: true, quads: (rows.length - 1) * segments };
  }
  // cruzamentos
  const X = A.map(a => B.map(b => crossStrokes(a.pts, b.pts, tol)));
  // ordena B pela posição do cruzamento ao longo do primeiro A que cruza tudo, e A pelo primeiro B
  const refA = X.findIndex(row => row.every(Boolean)), refB = B.findIndex((_, j) => X.every(row => row[j]));
  if (refA < 0 || refB < 0) return { ok: false, reason: 'Os traços precisam se cruzar formando uma grade (cada traço de um sentido cruzando todos do outro).' };
  const bOrd = B.map((_, j) => j).sort((x, y) => X[refA][x].pa - X[refA][y].pa);
  const aOrd = A.map((_, i) => i).sort((x, y) => X[x][refB].pb - X[y][refB].pb);
  const G = aOrd.map(i => bOrd.map(j => { const h = X[i][j]; if (!h) return -1; const c = bvh.closest(h.p); return newVert(c.point, c.normal); }));
  let quads = 0;
  for (let i = 0; i + 1 < G.length; i++) for (let j = 0; j + 1 < G[i].length; j++) {
    const q = [G[i][j], G[i][j + 1], G[i + 1][j + 1], G[i + 1][j]]; if (q.some(x => x < 0)) continue;
    if (R.addFace(q) >= 0) quads++;
  }
  return { ok: true, quads };
}
function resamplePts(pts, n) {
  const L = [0]; for (let i = 1; i < pts.length; i++) L.push(L[i - 1] + dist(pts[i - 1], pts[i]));
  const T = L[L.length - 1], out = [];
  for (let k = 0; k < n; k++) { const s = T * k / (n - 1); let i = 1; while (i < L.length - 1 && L[i] < s) i++; const t = (s - L[i - 1]) / ((L[i] - L[i - 1]) || 1); out.push(add(pts[i - 1], mul(sub(pts[i], pts[i - 1]), Math.max(0, Math.min(1, t))))); }
  return out;
}

// ---------- prévia do quad com Shift: 4 pontos ao redor do cursor ----------
// cand: [{ id, s:[x,y] }] pontos na tela (soltos e de borda). Retorna os 4 em ordem, ou null.
export function bestQuad(R, cand, cursor, faceExists) {
  const n = Math.min(cand.length, 8); let best = null;
  const c = cand.slice(0, n);
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) for (let k = j + 1; k < n; k++) for (let l = k + 1; l < n; l++) {
    const q = [c[i], c[j], c[k], c[l]];
    const cx = q.reduce((s, p) => s + p.s[0], 0) / 4, cy = q.reduce((s, p) => s + p.s[1], 0) / 4;
    q.sort((x, y) => Math.atan2(x.s[1] - cy, x.s[0] - cx) - Math.atan2(y.s[1] - cy, y.s[0] - cx));
    // convexo e contendo o cursor
    let sign = 0, ok = true;
    for (let m = 0; m < 4 && ok; m++) {
      const p0 = q[m].s, p1 = q[(m + 1) % 4].s, p2 = q[(m + 2) % 4].s;
      const cr = (p1[0] - p0[0]) * (p2[1] - p1[1]) - (p1[1] - p0[1]) * (p2[0] - p1[0]);
      if (Math.abs(cr) < 1e-6) ok = false; else if (!sign) sign = Math.sign(cr); else if (Math.sign(cr) !== sign) ok = false;
      const cc = (p1[0] - p0[0]) * (cursor[1] - p0[1]) - (p1[1] - p0[1]) * (cursor[0] - p0[0]);
      if (sign && Math.sign(cc) !== sign && Math.abs(cc) > 1e-6) ok = false;
    }
    if (!ok) continue;
    const ids = q.map(p => p.id);
    if (faceExists(ids)) continue;
    // não pode atravessar aresta que já tem 2 faces
    let full = false; for (let m = 0; m < 4; m++) { const e = edgeOf(R, ids[m], ids[(m + 1) % 4]); if (e && e.faces.length >= 2) full = true; }
    if (full) continue;
    let per = 0; for (let m = 0; m < 4; m++) per += Math.hypot(q[m].s[0] - q[(m + 1) % 4].s[0], q[m].s[1] - q[(m + 1) % 4].s[1]);
    // prefere usar arestas de borda que já existem
    let shared = 0; for (let m = 0; m < 4; m++) if (edgeOf(R, ids[m], ids[(m + 1) % 4])) shared++;
    const score = per * (1 - 0.15 * shared);
    if (!best || score < best.score) best = { score, ids };
  }
  return best && best.ids;
}
