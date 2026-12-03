// Ferramentas de UV estilo Maya/Max/Blender: Optimize (ARAP), Relax, projeções, tubo reto ao longo
// do caminho (spline mapping) e copiar/colar UV entre partes iguais.
import { islandBounds, transformIsland } from './unwrap.js';

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = a => Math.hypot(a[0], a[1], a[2]);
const norm = a => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

// triângulos (leque) das faces, com índices de UV (t) e de posição (v)
function trisOf(mesh, faces) {
  const out = [];
  for (const fi of faces) { const f = mesh.faces[fi]; for (let k = 1; k + 1 < f.v.length; k++) out.push({ t: [f.t[0], f.t[k], f.t[k + 1]], v: [f.v[0], f.v[k], f.v[k + 1]] }); }
  return out;
}
// gradiente conjugado para A x = b (A dada como produto)
function cg(apply, b, x, it = 400, tol = 1e-10) {
  const n = b.length, r = new Float64Array(n), p = new Float64Array(n), Ap = new Float64Array(n);
  apply(x, Ap); for (let i = 0; i < n; i++) { r[i] = b[i] - Ap[i]; p[i] = r[i]; }
  let rr = r.reduce((s, v) => s + v * v, 0); const b2 = b.reduce((s, v) => s + v * v, 0) || 1;
  for (let k = 0; k < it && rr / b2 > tol; k++) {
    apply(p, Ap); const a = rr / (p.reduce((s, v, i) => s + v * Ap[i], 0) || 1e-30);
    for (let i = 0; i < n; i++) { x[i] += a * p[i]; r[i] -= a * Ap[i]; }
    const nr = r.reduce((s, v) => s + v * v, 0); const be = nr / rr; rr = nr;
    for (let i = 0; i < n; i++) p[i] = r[i] + be * p[i];
  }
  return x;
}
// matriz esparsa simples (linhas como Map)
class Sparse {
  constructor(n) { this.n = n; this.rows = Array.from({ length: n }, () => new Map()); }
  add(i, j, v) { const r = this.rows[i]; r.set(j, (r.get(j) || 0) + v); }
  mul(x, y) { for (let i = 0; i < this.n; i++) { let s = 0; for (const [j, v] of this.rows[i]) s += v * x[j]; y[i] = s; } }
}
// coordenadas 2D locais de um triângulo 3D
function local2D(p0, p1, p2) {
  const e1 = sub(p1, p0), e2 = sub(p2, p0), l1 = len(e1) || 1e-12;
  const x = dot(e2, e1) / l1, y = len(cross(e1, e2)) / l1;
  return [[0, 0], [l1, 0], [x, y]];
}
const cot = (a, b, c) => { // ângulo em a
  const u = [b[0] - a[0], b[1] - a[1]], v = [c[0] - a[0], c[1] - a[1]];
  const cr = Math.abs(u[0] * v[1] - u[1] * v[0]); return cr < 1e-14 ? 0 : (u[0] * v[0] + u[1] * v[1]) / cr;
};

// ---------- Optimize (ARAP: o mais rígido possível) ----------
// Mantém ângulos E áreas o mais perto do 3D. Ilha fica no mesmo lugar e com a mesma área na UV.
export function optimizeIsland(mesh, faces, { iters = 25 } = {}) {
  const T = trisOf(mesh, faces);
  const ids = new Map(); for (const t of T) for (const x of t.t) if (!ids.has(x)) ids.set(x, ids.size);
  const n = ids.size; if (n < 3) return 0;
  const tri = T.map(t => {
    const X = local2D(mesh.pos[t.v[0]], mesh.pos[t.v[1]], mesh.pos[t.v[2]]);
    const w = [0, 1, 2].map(k => Math.max(1e-4, 0.5 * cot(X[(k + 2) % 3], X[k], X[(k + 1) % 3]))); // peso da aresta (k,k+1): ângulo oposto
    return { i: t.t.map(x => ids.get(x)), X, w };
  });
  const U = new Float64Array(n), V = new Float64Array(n);
  for (const [t, i] of ids) { U[i] = mesh.uv[t][0]; V[i] = mesh.uv[t][1]; }
  // área e centro antes (para devolver no mesmo lugar)
  const areaUV = () => tri.reduce((s, q) => { const [a, b, c] = q.i; return s + ((U[b] - U[a]) * (V[c] - V[a]) - (U[c] - U[a]) * (V[b] - V[a])) / 2; }, 0);
  const A0 = areaUV(), cx0 = U.reduce((s, v) => s + v, 0) / n, cy0 = V.reduce((s, v) => s + v, 0) / n;
  const flip = A0 < 0; // ilha espelhada: trabalha espelhada e desfaz no fim
  if (flip) for (let i = 0; i < n; i++) U[i] = -U[i];
  // escala para o tamanho 3D (o ARAP trabalha em unidades reais)
  let A3 = 0; for (const q of tri) A3 += q.X[1][0] * q.X[2][1] / 2;
  const s0 = Math.sqrt(A3 / (Math.abs(A0) || 1e-12));
  for (let i = 0; i < n; i++) { U[i] *= s0; V[i] *= s0; }
  // Laplaciano fixo (prende o vértice 0)
  const L = new Sparse(n);
  for (const q of tri) for (let k = 0; k < 3; k++) {
    const a = q.i[k], b = q.i[(k + 1) % 3], w = q.w[(k + 2) % 3];
    L.add(a, a, w); L.add(b, b, w); L.add(a, b, -w); L.add(b, a, -w);
  }
  const pin = 0;
  for (let it = 0; it < iters; it++) {
    const bu = new Float64Array(n), bv = new Float64Array(n);
    for (const q of tri) {
      // passo local: rotação que melhor leva o triângulo 3D para a UV atual
      let s00 = 0, s01 = 0, s10 = 0, s11 = 0;
      for (let k = 0; k < 3; k++) {
        const a = q.i[k], b = q.i[(k + 1) % 3], w = q.w[(k + 2) % 3];
        const du = U[a] - U[b], dv = V[a] - V[b], ex = q.X[k][0] - q.X[(k + 1) % 3][0], ey = q.X[k][1] - q.X[(k + 1) % 3][1];
        s00 += w * du * ex; s01 += w * du * ey; s10 += w * dv * ex; s11 += w * dv * ey;
      }
      const th = Math.atan2(s10 - s01, s00 + s11), c = Math.cos(th), s = Math.sin(th);
      for (let k = 0; k < 3; k++) {
        const a = q.i[k], b = q.i[(k + 1) % 3], w = q.w[(k + 2) % 3];
        const ex = q.X[k][0] - q.X[(k + 1) % 3][0], ey = q.X[k][1] - q.X[(k + 1) % 3][1];
        const rx = c * ex - s * ey, ry = s * ex + c * ey;
        bu[a] += w * rx; bv[a] += w * ry; bu[b] -= w * rx; bv[b] -= w * ry;
      }
    }
    // passo global
    const px = U[pin], py = V[pin];
    const Lp = { mul: (x, y) => { L.mul(x, y); } };
    const solve = (b, x, val) => {
      const apply2 = (xx, yy) => { const keep = xx[pin]; xx[pin] = 0; Lp.mul(xx, yy); xx[pin] = keep; yy[pin] = keep; };
      const bb = Float64Array.from(b); for (const [j, v] of L.rows[pin]) if (j !== pin) bb[j] -= v * val; bb[pin] = val; x[pin] = val;
      return cg(apply2, bb, x, 300, 1e-12);
    };
    solve(bu, U, px); solve(bv, V, py);
  }
  // volta ao tamanho e ao lugar
  if (flip) for (let i = 0; i < n; i++) U[i] = -U[i];
  const A1 = Math.abs(areaUV()) || 1e-12, k = Math.sqrt(Math.abs(A0) / A1);
  const cx = U.reduce((s, v) => s + v, 0) / n, cy = V.reduce((s, v) => s + v, 0) / n;
  for (const [t, i] of ids) mesh.uv[t] = [cx0 + (U[i] - cx) * k, cy0 + (V[i] - cy) * k];
  return n;
}

// ---------- Relax: deixa a malha da UV mais uniforme sem mexer na borda ----------
export function relaxIsland(mesh, faces, { iters = 20, strength = 0.5 } = {}) {
  const ids = new Set(), nb = new Map(), border = new Set();
  const edgeCount = new Map();
  for (const fi of faces) {
    const f = mesh.faces[fi], n = f.t.length;
    for (let k = 0; k < n; k++) {
      const a = f.t[k], b = f.t[(k + 1) % n]; ids.add(a);
      const key = a < b ? a + ',' + b : b + ',' + a; edgeCount.set(key, (edgeCount.get(key) || 0) + 1);
      if (!nb.has(a)) nb.set(a, new Set()); if (!nb.has(b)) nb.set(b, new Set());
      nb.get(a).add(b); nb.get(b).add(a);
    }
  }
  for (const [k, c] of edgeCount) if (c === 1) { const [a, b] = k.split(',').map(Number); border.add(a); border.add(b); }
  // peso pelo comprimento 3D (mantém proporção)
  const pos = new Map(); for (const fi of faces) mesh.faces[fi].t.forEach((t, k) => pos.set(t, mesh.pos[mesh.faces[fi].v[k]]));
  for (let it = 0; it < iters; it++) {
    const nu = new Map();
    for (const a of ids) {
      if (border.has(a)) continue;
      let su = 0, sv = 0, sw = 0;
      for (const b of nb.get(a)) { const w = 1 / (len(sub(pos.get(a), pos.get(b))) + 1e-9); su += mesh.uv[b][0] * w; sv += mesh.uv[b][1] * w; sw += w; }
      if (!sw) continue;
      const p = mesh.uv[a]; nu.set(a, [p[0] + (su / sw - p[0]) * strength, p[1] + (sv / sw - p[1]) * strength]);
    }
    for (const [a, p] of nu) mesh.uv[a] = p;
  }
  return ids.size;
}

// ---------- projeções ----------
// Calcula (u,v) por canto, corta onde os cantos de faces vizinhas discordam e grava a UV.
export function eigenAxes(vecs, weights) {
  const C = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  vecs.forEach((n, i) => { const w = weights ? weights[i] : 1; for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) C[a][b] += n[a] * n[b] * w; });
  const V = [[1, 0, 0], [0, 1, 0], [0, 0, 1]], A = C.map(r => r.slice());
  for (let sw = 0; sw < 40; sw++) for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
    if (Math.abs(A[p][q]) < 1e-14) continue;
    const th = (A[q][q] - A[p][p]) / (2 * A[p][q]), t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1)), c = 1 / Math.sqrt(t * t + 1), s = t * c;
    for (let k = 0; k < 3; k++) { const x = A[k][p], y = A[k][q]; A[k][p] = c * x - s * y; A[k][q] = s * x + c * y; }
    for (let k = 0; k < 3; k++) { const x = A[p][k], y = A[q][k]; A[p][k] = c * x - s * y; A[q][k] = s * x + c * y; }
    for (let k = 0; k < 3; k++) { const x = V[k][p], y = V[k][q]; V[k][p] = c * x - s * y; V[k][q] = s * x + c * y; }
  }
  const ev = [0, 1, 2].map(j => ({ val: A[j][j], vec: [V[0][j], V[1][j], V[2][j]] }));
  return ev.sort((a, b) => a.val - b.val); // menor → maior
}
const basisFrom = n => { const a = Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]; const t1 = norm(cross(n, a)); return [t1, cross(n, t1)]; };

export function project(mesh, faces, type, { axis = 'auto', viewDir = null, viewUp = null } = {}) {
  const set = new Set(faces), P = mesh.pos;
  let cen = [0, 0, 0], nv = 0; const verts = new Set();
  for (const fi of faces) for (const v of mesh.faces[fi].v) verts.add(v);
  for (const v of verts) { cen = [cen[0] + P[v][0], cen[1] + P[v][1], cen[2] + P[v][2]]; nv++; }
  cen = cen.map(x => x / nv);
  const fN = faces.map(fi => mesh.faceNormal(fi)), fA = faces.map(fi => mesh.faceArea3D(fi));
  const axisVec = a => ({ x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] }[a]);
  const corner = new Map(); // fi -> [[u,v]...]
  if (type === 'planar' || type === 'view') {
    let n, up = [0, 1, 0];
    if (type === 'view' && viewDir) { n = norm(viewDir); up = viewUp || up; }
    else if (axis !== 'auto') n = axisVec(axis);
    else { let s = [0, 0, 0]; fN.forEach((q, i) => { s = [s[0] + q[0] * fA[i], s[1] + q[1] * fA[i], s[2] + q[2] * fA[i]]; }); n = len(s) > 1e-9 ? norm(s) : eigenAxes(fN, fA)[2].vec; }
    // "para cima" da projeção: o up do mundo (ou da câmera) projetado no plano
    let t2 = sub(up, n.map(x => x * dot(up, n)));
    if (len(t2) < 1e-3) t2 = basisFrom(n)[1];
    t2 = norm(t2); const t1 = cross(t2, n);
    for (const fi of faces) corner.set(fi, mesh.faces[fi].v.map(v => { const d = sub(P[v], cen); return [dot(d, t1), dot(d, t2)]; }));
  } else if (type === 'box') {
    // cada face vai para o lado da caixa mais parecido com a normal dela
    faces.forEach((fi, i) => {
      const n = fN[i], ax = Math.abs(n[0]) >= Math.abs(n[1]) && Math.abs(n[0]) >= Math.abs(n[2]) ? 0 : Math.abs(n[1]) >= Math.abs(n[2]) ? 1 : 2;
      const sg = Math.sign(n[ax]) || 1;
      const [a, b] = ax === 0 ? [2, 1] : ax === 1 ? [0, 2] : [0, 1];
      const su = ax === 1 ? 1 : (ax === 0 ? -sg : sg), sv = ax === 1 ? -sg : 1;
      corner.set(fi, mesh.faces[fi].v.map(v => [(P[v][a] - cen[a]) * su, (P[v][b] - cen[b]) * sv]));
    });
  } else if (type === 'cylinder' || type === 'sphere') {
    let ax = axis !== 'auto' ? axisVec(axis) : (type === 'cylinder' ? eigenAxes(fN, fA)[0].vec : [0, 1, 0]);
    // cilindro: o eixo é a direção onde as normais quase não apontam
    const [t1, t2] = basisFrom(ax);
    let R = 0; for (const v of verts) { const d = sub(P[v], cen); R += len(sub(d, ax.map(x => x * dot(d, ax)))); } R = R / nv || 1;
    for (const fi of faces) {
      const raw = mesh.faces[fi].v.map(v => {
        const d = sub(P[v], cen), h = dot(d, ax), ang = Math.atan2(dot(d, t2), dot(d, t1));
        if (type === 'cylinder') return [ang, h];
        const r = len(d) || 1; return [ang, Math.asin(Math.max(-1, Math.min(1, h / r)))];
      });
      // desenrola dentro da face (sem pular de −π para π)
      for (let k = 1; k < raw.length; k++) { while (raw[k][0] - raw[0][0] > Math.PI) raw[k][0] -= 2 * Math.PI; while (raw[k][0] - raw[0][0] < -Math.PI) raw[k][0] += 2 * Math.PI; }
      corner.set(fi, raw.map(([a, h]) => type === 'cylinder' ? [a * R, h] : [a * R, h * R]));
    }
  } else return 0;
  // costuras: borda da seleção + onde vizinhas discordam (volta do cilindro, lados da caixa)
  const tolR = (() => { let s = 0; for (const v of verts) s = Math.max(s, len(sub(P[v], cen))); return s * 1e-3 + 1e-9; })();
  const cAt = (fi, p) => corner.get(fi)[mesh.faces[fi].v.indexOf(p)];
  for (const e of mesh.edges) {
    const inF = e.faces.filter(([f]) => set.has(f));
    if (!inF.length) continue;
    if (inF.length < e.faces.length) { if (e.faces.length > 1) e.cut = true; continue; }
    if (e.faces.length < 2) continue;
    const [f0] = e.faces[0], [f1] = e.faces[1];
    const da = cAt(f0, e.a), db = cAt(f1, e.a), ea = cAt(f0, e.b), eb = cAt(f1, e.b);
    e.cut = Math.hypot(da[0] - db[0], da[1] - db[1]) > tolR || Math.hypot(ea[0] - eb[0], ea[1] - eb[1]) > tolR;
  }
  mesh.rebuildFromCuts();
  for (const fi of faces) { const f = mesh.faces[fi], c = corner.get(fi); f.t.forEach((t, k) => { mesh.uv[t] = c[k].slice(); }); }
  return faces.length;
}

// ---------- tubo reto ao longo do caminho (spline mapping) ----------
// Seleção em forma de tubo (duas bocas). Corta pelo caminho mais curto entre as bocas e abre como
// um retângulo: comprimento = caminho 3D, largura = perímetro médio das bocas.
export function straightenTube(mesh, faces) {
  const set = new Set(faces), P = mesh.pos;
  // arestas de borda da seleção
  const cnt = new Map();
  for (const fi of faces) for (const ei of mesh.faces[fi].e) cnt.set(ei, (cnt.get(ei) || 0) + 1);
  const bEdges = [...cnt].filter(([ei, c]) => c === 1).map(([ei]) => mesh.edges[ei]);
  const adj = new Map(); for (const e of bEdges) { for (const [x, y] of [[e.a, e.b], [e.b, e.a]]) { if (!adj.has(x)) adj.set(x, []); adj.get(x).push(y); } }
  const loops = [], seen = new Set();
  for (const s of adj.keys()) {
    if (seen.has(s)) continue;
    const loop = [s]; seen.add(s);
    let prev = -1, cur = s;
    for (;;) { const nx = adj.get(cur).find(x => x !== prev && !seen.has(x)); if (nx === undefined) break; loop.push(nx); seen.add(nx); prev = cur; cur = nx; }
    loops.push(loop);
  }
  if (loops.length !== 2) return { ok: false, reason: loops.length < 2 ? 'A seleção precisa ser um tubo aberto nas duas pontas (selecione só o corpo, sem as tampas).' : `A seleção tem ${loops.length} bordas; um tubo tem exatamente 2.` };
  const [LA, LB] = loops, inA = new Set(LA), inB = new Set(LB);
  // caminho mais curto de A até B (Dijkstra pelas arestas da seleção)
  const nbr = new Map();
  for (const fi of faces) for (const ei of mesh.faces[fi].e) { const e = mesh.edges[ei]; for (const [x, y] of [[e.a, e.b], [e.b, e.a]]) { if (!nbr.has(x)) nbr.set(x, new Set()); nbr.get(x).add(y); } }
  const dist = new Map(), from = new Map(), Q = [];
  for (const a of LA) { dist.set(a, 0); Q.push([0, a]); }
  let end = -1;
  while (Q.length) {
    Q.sort((x, y) => x[0] - y[0]); const [d, u] = Q.shift();
    if (d > dist.get(u)) continue;
    if (inB.has(u)) { end = u; break; }
    for (const w of nbr.get(u) || []) { const nd = d + len(sub(P[u], P[w])); if (nd < (dist.get(w) ?? Infinity)) { dist.set(w, nd); from.set(w, u); Q.push([nd, w]); } }
  }
  if (end < 0) return { ok: false, reason: 'As duas bocas do tubo não se ligam.' };
  const path = [end]; while (from.has(path[0])) path.unshift(from.get(path[0]));
  const onPath = new Set(path), pathIdx = new Map(path.map((v, i) => [v, i]));
  const cum = [0]; for (let i = 1; i < path.length; i++) cum.push(cum[i - 1] + len(sub(P[path[i]], P[path[i - 1]])));
  const Ltot = cum[cum.length - 1];
  const perim = L => { let s = 0; for (let i = 0; i < L.length; i++) s += len(sub(P[L[i]], P[L[(i + 1) % L.length]])); return s; };
  const C = (perim(LA) + perim(LB)) / 2;
  // costuras: borda da seleção + caminho
  const pathEdge = new Set(); for (let i = 1; i < path.length; i++) { const a = path[i - 1], b = path[i]; pathEdge.add(a < b ? a + ',' + b : b + ',' + a); }
  for (const [ei, c] of cnt) { const e = mesh.edges[ei]; if (c === 1) { if (e.faces.length > 1) e.cut = true; } else e.cut = pathEdge.has(e.a + ',' + e.b); }
  mesh.rebuildFromCuts();
  // borda da ilha aberta (em índices de UV), em ordem
  const tPos = new Map(); for (const fi of faces) mesh.faces[fi].t.forEach((t, k) => tPos.set(t, mesh.faces[fi].v[k]));
  const he = new Map(); // aresta dirigida de UV -> contagem
  for (const fi of faces) { const t = mesh.faces[fi].t; for (let k = 0; k < t.length; k++) { const a = t[k], b = t[(k + 1) % t.length]; he.set(a + ',' + b, (he.get(a + ',' + b) || 0) + 1); } }
  const nextB = new Map();
  for (const [k] of he) { const [a, b] = k.split(',').map(Number); if (!he.has(b + ',' + a)) nextB.set(a, b); }
  const startT = [...nextB.keys()][0]; const ring = [startT];
  for (let x = nextB.get(startT); x !== startT && x !== undefined && ring.length <= nextB.size; x = nextB.get(x)) ring.push(x);
  if (ring.length !== nextB.size) return { ok: false, reason: 'Não consegui abrir o tubo (borda irregular).' };
  // classifica e acha os dois lados (trechos do caminho)
  const cls = ring.map(t => { const v = tPos.get(t); return onPath.has(v) && !inA.has(v) && !inB.has(v) ? 'P' : inA.has(v) ? 'A' : inB.has(v) ? 'B' : '?'; });
  const n = ring.length; const val = new Map();
  // gira a lista para começar logo depois de um trecho A
  let s0 = cls.findIndex((c, i) => c === 'A' && cls[(i + 1) % n] !== 'A'); if (s0 < 0) return { ok: false, reason: 'Borda do tubo não reconhecida.' };
  const ord = Array.from({ length: n }, (_, i) => ring[(s0 + 1 + i) % n]), oc = ord.map(t => { const v = tPos.get(t); return inA.has(v) ? 'A' : inB.has(v) ? 'B' : 'P'; });
  // sequência: [lado1 P...][B...][lado2 P...][A...] (cantos do caminho nas bocas entram nas bocas)
  const iB0 = oc.indexOf('B'), iB1 = oc.lastIndexOf('B') === -1 ? -1 : (() => { let i = iB0; while (i + 1 < n && oc[i + 1] === 'B') i++; return i; })();
  if (iB0 < 0) return { ok: false, reason: 'Borda do tubo não reconhecida.' };
  const side1 = ord.slice(0, iB0), Bseq = ord.slice(iB0, iB1 + 1), rest = ord.slice(iB1 + 1);
  const iA0 = rest.findIndex((_, i) => rest.slice(i).every(t => inA.has(tPos.get(t))));
  const side2 = rest.slice(0, iA0), Aseq = rest.slice(iA0);
  // A termina onde o lado 1 começa: incluir as pontas
  const arc = seq => { const c = [0]; for (let i = 1; i < seq.length; i++) c.push(c[i - 1] + len(sub(P[tPos.get(seq[i])], P[tPos.get(seq[i - 1])]))); return c; };
  // lado 1: v = 0, u cresce de A para B
  for (const t of side1) val.set(t, [cum[pathIdx.get(tPos.get(t))], 0]);
  for (const t of side2) val.set(t, [cum[pathIdx.get(tPos.get(t))], C]);
  // boca B: vai do lado 1 (v=0) ao lado 2 (v=C)
  const cB = arc([side1[side1.length - 1] ?? Bseq[0], ...Bseq, side2[0] ?? Bseq[Bseq.length - 1]]), totB = cB[cB.length - 1] || 1;
  Bseq.forEach((t, i) => val.set(t, [Ltot, C * cB[i + 1] / totB]));
  // boca A: vai do lado 2 (v=C) ao lado 1 (v=0)
  const cA = arc([side2[side2.length - 1] ?? Aseq[0], ...Aseq, side1[0] ?? Aseq[Aseq.length - 1]]), totA = cA[cA.length - 1] || 1;
  Aseq.forEach((t, i) => val.set(t, [0, C * (1 - cA[i + 1] / totA)]));
  // interior: harmônico (cotangente com peso mínimo) com a borda presa
  const T = trisOf(mesh, faces), ids = new Map(); for (const q of T) for (const x of q.t) if (!ids.has(x)) ids.set(x, ids.size);
  const N = ids.size, Lm = new Sparse(N);
  for (const q of T) {
    const X = local2D(P[q.v[0]], P[q.v[1]], P[q.v[2]]);
    for (let k = 0; k < 3; k++) { const a = ids.get(q.t[k]), b = ids.get(q.t[(k + 1) % 3]), w = Math.max(1e-3, 0.5 * cot(X[(k + 2) % 3], X[k], X[(k + 1) % 3])); Lm.add(a, a, w); Lm.add(b, b, w); Lm.add(a, b, -w); Lm.add(b, a, -w); }
  }
  const fixed = new Map(); for (const [t, p] of val) if (ids.has(t)) fixed.set(ids.get(t), p);
  for (const c of [0, 1]) {
    const x = new Float64Array(N), b = new Float64Array(N);
    for (const [t, i] of ids) x[i] = fixed.has(i) ? fixed.get(i)[c] : (c ? C / 2 : Ltot / 2);
    for (let i = 0; i < N; i++) if (!fixed.has(i)) for (const [j, w] of Lm.rows[i]) if (fixed.has(j)) b[i] -= w * fixed.get(j)[c];
    const apply = (xx, yy) => { for (let i = 0; i < N; i++) { if (fixed.has(i)) { yy[i] = xx[i]; continue; } let s = 0; for (const [j, w] of Lm.rows[i]) if (!fixed.has(j)) s += w * xx[j]; yy[i] = s; } };
    for (const [i, p] of fixed) b[i] = p[c];
    cg(apply, b, x, 2000, 1e-14);
    for (const [t, i] of ids) { if (!mesh.uv[t]) mesh.uv[t] = [0, 0]; mesh.uv[t][c] = x[i]; }
  }
  return { ok: true, length: Ltot, width: C, path: path.length };
}

// ---------- copiar / colar UV entre partes iguais ----------
// Peças = pedaços soltos da malha 3D. Acha a correspondência dos vértices alinhando os eixos
// principais (testa as 48 orientações, inclusive espelhada) e copia costuras e UV.
export function partsOf(mesh, faces = null) {
  const parent = mesh.faces.map((_, i) => i); const find = x => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  for (const e of mesh.edges) for (let k = 1; k < e.faces.length; k++) parent[find(e.faces[k][0])] = find(e.faces[0][0]);
  const m = new Map(); mesh.faces.forEach((_, i) => { const r = find(i); if (!m.has(r)) m.set(r, []); m.get(r).push(i); });
  const parts = [...m.values()];
  if (!faces) return parts;
  const s = new Set(faces); return parts.filter(p => p.some(f => s.has(f)));
}
function frameOf(mesh, faces) {
  const vs = [...new Set(faces.flatMap(f => mesh.faces[f].v))], P = mesh.pos;
  const c = [0, 0, 0]; for (const v of vs) for (let k = 0; k < 3; k++) c[k] += P[v][k] / vs.length;
  const E = eigenAxes(vs.map(v => sub(P[v], c)));
  const sz = Math.max(...vs.map(v => len(sub(P[v], c)))) || 1;
  return { vs, c, ax: E.map(e => e.vec), val: E.map(e => e.val), sz };
}
export function matchPart(mesh, src, dst) {
  if (src.length !== dst.length) return null;
  const A = frameOf(mesh, src), B = frameOf(mesh, dst), P = mesh.pos;
  if (A.vs.length !== B.vs.length || Math.abs(A.sz - B.sz) > A.sz * 0.05) return null;
  const pa = A.vs.map(v => { const d = sub(P[v], A.c); return A.ax.map(a => dot(d, a)); });
  // grade para achar o vizinho mais perto no destino
  const q = B.sz * 0.04, grid = new Map(), key = (x, y, z) => x + ',' + y + ',' + z;
  const pb = B.vs.map(v => { const d = sub(P[v], B.c); return B.ax.map(a => dot(d, a)); });
  B.vs.forEach((v, i) => { const k = key(...pb[i].map(x => Math.round(x / q))); if (!grid.has(k)) grid.set(k, []); grid.get(k).push([v, pb[i]]); });
  const near = p => { let best = null, bd = Infinity; const g = p.map(x => Math.round(x / q)); for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) for (const [v, pp] of grid.get(key(g[0] + a, g[1] + b, g[2] + c)) || []) { const d = Math.hypot(pp[0] - p[0], pp[1] - p[1], pp[2] - p[2]); if (d < bd) { bd = d; best = v; } } return [best, bd]; };
  let best = null;
  const test = f => {
    const map = new Map(); let err = 0;
    for (let i = 0; i < A.vs.length; i++) { const [w, dd] = near(f(pa[i])); if (w == null || dd > q * 0.75) return; err += dd; map.set(A.vs[i], w); }
    if (new Set(map.values()).size !== A.vs.length) return;
    if (!best || err < best.err) best = { err, map };
  };
  // eixos com variância quase igual = simetria de rotação (parafuso, porca, cano): testa giros
  const tol = 0.04 * Math.max(...A.val, 1e-12), deg = [[0, 1], [1, 2], [0, 2]].filter(([i, j]) => Math.abs(A.val[i] - A.val[j]) < tol);
  if (deg.length === 1) {
    const [i, j] = deg[0], k = 3 - i - j;
    // âncora: vértice mais longe do eixo único
    let a0 = 0; pa.forEach((p, n) => { if (Math.hypot(p[i], p[j]) > Math.hypot(pa[a0][i], pa[a0][j])) a0 = n; });
    const r0 = Math.hypot(pa[a0][i], pa[a0][j]), h0 = pa[a0][k], ang0 = Math.atan2(pa[a0][j], pa[a0][i]);
    for (const sk of [1, -1]) for (const refl of [1, -1]) for (const p of pb) {
      if (Math.abs(Math.hypot(p[i], p[j]) - r0) > q || Math.abs(p[k] - sk * h0) > q) continue;
      const th = Math.atan2(p[j], p[i]) - refl * ang0, c = Math.cos(th), s = Math.sin(th);
      test(x => { const u = x[i], w = refl * x[j], o = [0, 0, 0]; o[i] = c * u - s * w; o[j] = s * u + c * w; o[k] = sk * x[k]; return o; });
    }
  } else {
    const perms = deg.length ? [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]] : [[0, 1, 2]];
    for (const pm of perms) for (let sg = 0; sg < 8; sg++) { const S = [sg & 1 ? -1 : 1, sg & 2 ? -1 : 1, sg & 4 ? -1 : 1]; test(x => [x[pm[0]] * S[0], x[pm[1]] * S[1], x[pm[2]] * S[2]]); }
  }
  return best && best.map;
}
// copia costuras e UV de src para dst (mesma UV, empilhada). follow = true: dst passa a seguir src
export function pasteUV(mesh, src, dst, { follow = true } = {}) {
  const map = matchPart(mesh, src, dst); if (!map) return false;
  const fkey = f => mesh.faces[f].v.map(v => v).sort((a, b) => a - b).join(',');
  const dstBy = new Map(dst.map(f => [fkey(f), f]));
  const pairs = [];
  for (const f of src) { const k = mesh.faces[f].v.map(v => map.get(v)).sort((a, b) => a - b).join(','); const g = dstBy.get(k); if (g === undefined) return false; pairs.push([f, g]); }
  // costuras
  for (const f of src) for (const ei of mesh.faces[f].e) { const e = mesh.edges[ei], a = map.get(e.a), b = map.get(e.b); const k = a < b ? a + '_' + b : b + '_' + a; const di = mesh.edgeMap.get(k); if (di !== undefined) mesh.edges[di].cut = e.cut; }
  mesh.rebuildFromCuts();
  if (!mesh.follow) mesh.follow = new Map();
  for (const [f, g] of pairs) {
    const F = mesh.faces[f], G = mesh.faces[g];
    const corners = G.v.map(v => F.v.findIndex(x => map.get(x) === v));
    G.t.forEach((t, k) => { mesh.uv[t] = mesh.uv[F.t[corners[k]]].slice(); });
    if (follow) mesh.follow.set(g, { leader: f, corners });
  }
  return true;
}
