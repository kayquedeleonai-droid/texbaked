// Malha da retopologia: vértices soltos + faces de 3 ou 4 lados. Vértice apagado vira null
// (os índices não mudam enquanto se edita); compacta só ao exportar.
import { sub, add, mul, dot, cross, norm, dist } from './geo.js';

export class RMesh {
  constructor() { this.v = []; this.n = []; this.f = []; }

  addVert(p, n = [0, 1, 0]) { this.v.push(p.slice()); this.n.push(n.slice()); return this.v.length - 1; }
  alive(i) { return this.v[i] != null; }

  // cria a face virada para fora (comparando com a normal da referência guardada nos vértices)
  addFace(vs) {
    if (new Set(vs).size !== vs.length || vs.some(i => !this.alive(i))) return -1;
    if (this.findFace(vs) >= 0) return -1;
    const fn = this.faceNormal(vs), ref = vs.reduce((s, i) => add(s, this.n[i]), [0, 0, 0]);
    const f = dot(fn, ref) < 0 ? vs.slice().reverse() : vs.slice();
    // vizinha já existe: segue a orientação dela (aresta em sentido contrário)
    this.f.push(f); this._edges = null;
    return this.f.length - 1;
  }
  findFace(vs) { const k = vs.slice().sort((a, b) => a - b).join(','); return this.f.findIndex(f => f && f.slice().sort((a, b) => a - b).join(',') === k); }
  faceNormal(vs) {
    let n = [0, 0, 0];
    for (let i = 0; i < vs.length; i++) { const a = this.v[vs[i]], b = this.v[vs[(i + 1) % vs.length]]; n = add(n, cross(a, b)); }
    return norm(n);
  }
  faceCenter(f) { return mul(f.reduce((s, i) => add(s, this.v[i]), [0, 0, 0]), 1 / f.length); }
  removeFace(fi) { this.f[fi] = null; this._edges = null; }
  removeVert(i) {
    this.f.forEach((f, fi) => { if (f && f.includes(i)) this.f[fi] = null; });
    this.v[i] = null; this.n[i] = null; this._edges = null;
  }
  // junta b em a
  weld(a, b) {
    if (a === b) return;
    this.f.forEach((f, fi) => {
      if (!f || !f.includes(b)) return;
      const g = f.map(x => x === b ? a : x);
      this.f[fi] = new Set(g).size === g.length ? g : (new Set(g).size >= 3 ? [...new Set(g)] : null);
    });
    this.v[b] = null; this.n[b] = null; this._edges = null;
  }

  edges() {
    if (this._edges) return this._edges;
    const m = new Map();
    this.f.forEach((f, fi) => {
      if (!f) return;
      for (let k = 0; k < f.length; k++) {
        const a = f[k], b = f[(k + 1) % f.length], key = a < b ? a + ',' + b : b + ',' + a;
        let e = m.get(key); if (!e) m.set(key, e = { a: Math.min(a, b), b: Math.max(a, b), faces: [] });
        e.faces.push(fi);
      }
    });
    return (this._edges = m);
  }
  boundaryEdges() { return [...this.edges().values()].filter(e => e.faces.length === 1); }
  // vizinhos de cada vértice (pelas arestas)
  neighbors() {
    const nb = this.v.map(() => new Set());
    for (const e of this.edges().values()) { nb[e.a].add(e.b); nb[e.b].add(e.a); }
    return nb;
  }

  stats() {
    let verts = 0, quads = 0, tris = 0, ngons = 0;
    for (const p of this.v) if (p) verts++;
    for (const f of this.f) { if (!f) continue; if (f.length === 4) quads++; else if (f.length === 3) tris++; else ngons++; }
    // polos: vértice interno com valência diferente de 4
    const val = new Map(), border = new Set();
    for (const e of this.edges().values()) { val.set(e.a, (val.get(e.a) || 0) + 1); val.set(e.b, (val.get(e.b) || 0) + 1); if (e.faces.length === 1) { border.add(e.a); border.add(e.b); } }
    let poles = 0; for (const [i, c] of val) if (!border.has(i) && c !== 4) poles++;
    const open = [...this.edges().values()].filter(e => e.faces.length === 1).length;
    return { verts, faces: quads + tris + ngons, quads, tris, ngons, poles, open };
  }

  snapshot() { return JSON.stringify({ v: this.v, n: this.n, f: this.f }); }
  restore(s) { const o = JSON.parse(s); this.v = o.v; this.n = o.n; this.f = o.f; this._edges = null; }

  // espelha no eixo (simetria): copia o lado positivo para o negativo e solda o meio
  mirrored(axis = 0, tol = 1e-4) {
    const out = new RMesh(), map = new Map(), mapM = new Map();
    this.v.forEach((p, i) => {
      if (!p) return;
      const q = p.slice(); if (Math.abs(q[axis]) < tol) q[axis] = 0;
      map.set(i, out.addVert(q, this.n[i]));
      if (q[axis] !== 0) { const r = q.slice(); r[axis] = -r[axis]; const nn = this.n[i].slice(); nn[axis] = -nn[axis]; mapM.set(i, out.addVert(r, nn)); }
      else mapM.set(i, map.get(i));
    });
    for (const f of this.f) {
      if (!f) continue;
      out.f.push(f.map(i => map.get(i)));
      out.f.push(f.map(i => mapM.get(i)).reverse());
    }
    return out;
  }

  // compacta e exporta OBJ (só posição; a UV sai do editor de UV)
  toOBJ(name = 'retopo') {
    const idx = new Map(); let s = `# TexBaked · retopologia\no ${name}\n`;
    this.v.forEach((p, i) => { if (!p) return; idx.set(i, idx.size + 1); s += `v ${p[0].toFixed(6)} ${p[1].toFixed(6)} ${p[2].toFixed(6)}\n`; });
    // normais suaves pela topologia (low de personagem: sem isso o Painter e o bake mostram cada quad de um tom)
    const acc = this.v.map(p => p && [0, 0, 0]);
    for (const f of this.f) if (f) { const fn = this.faceNormal(f), a = this.faceArea ? this.faceArea(f) : 1; for (const i of f) { acc[i][0] += fn[0] * a; acc[i][1] += fn[1] * a; acc[i][2] += fn[2] * a; } }
    this.v.forEach((p, i) => { if (!p) return; const n = acc[i], l = Math.hypot(...n) || 1; s += `vn ${(n[0] / l).toFixed(5)} ${(n[1] / l).toFixed(5)} ${(n[2] / l).toFixed(5)}\n`; });
    for (const f of this.f) if (f) s += 'f ' + f.map(i => `${idx.get(i)}//${idx.get(i)}`).join(' ') + '\n';
    return s;
  }
}

// liga dois anéis com a mesma quantidade de pontos (acha o giro e o sentido que dão as faces mais retas)
export function alignRing(ring, ref, P) {
  const n = ring.length; let best = null;
  for (const dir of [1, -1]) for (let s = 0; s < n; s++) {
    let c = 0; for (let k = 0; k < n; k++) c += dist(P(ring[(s + dir * k + n * 2) % n]), P(ref[k]));
    if (!best || c < best.c) best = { c, dir, s };
  }
  return ring.map((_, k) => ring[(best.s + best.dir * k + n * 2) % n]);
}
