// TexBaked UV: malha com polígonos (quads preservados), costuras e ilhas.
//
// pos   : posições soldadas (x,y,z)
// faces : { v:[índices de posição], t:[índices de UV por canto], n:[[nx,ny,nz] por canto], mat }
// uv    : coordenadas UV (u,v) dos "vértices de UV" (cantos que compartilham UV)
// edges : arestas 3D (a<b) com as faces que usam; `cut` = costura marcada
import * as THREE from 'three';

export class UVMesh {
  constructor() {
    this.pos = []; this.uv = []; this.faces = []; this.mats = []; this.importance = [];
  }

  // ---------- leitura ----------
  static fromOBJ(text) {
    const m = new UVMesh();
    const P = [], T = [], N = [];
    const matIndex = new Map(); let cur = 0;
    const getMat = name => { if (!matIndex.has(name)) { matIndex.set(name, m.mats.length); m.mats.push(name); } return matIndex.get(name); };
    getMat('Material');
    let usedDefault = false;
    const corners = []; // [face][corner] = {p, t, n}
    const lines = text.split(/\r?\n/);
    for (let raw of lines) {
      const line = raw.trim();
      if (!line || line[0] === '#') continue;
      const parts = line.split(/\s+/);
      const k = parts[0];
      if (k === 'v') P.push([+parts[1], +parts[2], +parts[3]]);
      else if (k === 'vt') T.push([+parts[1], +(parts[2] ?? 0)]);
      else if (k === 'vn') N.push([+parts[1], +parts[2], +parts[3]]);
      else if (k === 'usemtl') cur = getMat(parts.slice(1).join(' ') || 'Material');
      else if (k === 'f') {
        const c = [];
        for (let i = 1; i < parts.length; i++) {
          const [a, b, d] = parts[i].split('/');
          const ri = (x, len) => { const n = parseInt(x, 10); return isNaN(n) ? -1 : (n < 0 ? len + n : n - 1); };
          c.push({ p: ri(a, P.length), t: b ? ri(b, T.length) : -1, n: d ? ri(d, N.length) : -1 });
        }
        if (c.length >= 3) { corners.push({ c, mat: cur }); if (cur === 0) usedDefault = true; }
      }
    }
    // solda vértices na mesma posição (OBJ com peças soltas)
    let mx = 0; for (const p of P) mx = Math.max(mx, Math.abs(p[0]), Math.abs(p[1]), Math.abs(p[2]));
    const q = Math.max(mx, 1e-6) * 1e-6;
    const posKey = new Map(), remap = P.map(p => {
      const k = `${Math.round(p[0] / q)},${Math.round(p[1] / q)},${Math.round(p[2] / q)}`;
      let i = posKey.get(k); if (i === undefined) { i = m.pos.length; m.pos.push(p.slice()); posKey.set(k, i); }
      return i;
    });
    // vértice de UV = par (posição soldada, valor da UV)
    const uvKey = new Map();
    for (const { c, mat } of corners) {
      const f = { v: [], t: [], n: [], mat };
      for (const k of c) {
        const p = remap[k.p];
        f.v.push(p);
        const uvv = k.t >= 0 ? T[k.t] : [0, 0];
        const key = p + '|' + Math.round(uvv[0] * 1e6) + ',' + Math.round(uvv[1] * 1e6);
        let ti = uvKey.get(key);
        if (ti === undefined) { ti = m.uv.length; m.uv.push(uvv.slice()); uvKey.set(key, ti); }
        f.t.push(ti);
        f.n.push(k.n >= 0 ? N[k.n].slice() : null);
      }
      m.faces.push(f);
    }
    if (!usedDefault && m.mats.length > 1) { m.mats.shift(); m.faces.forEach(f => f.mat--); }
    m.finish();
    if (m.faces.length && m.faces.every(f => f.v.length === 3)) m.trisToQuads();
    return m;
  }

  // de um objeto do three (FBX/GLB): triângulos -> solda -> refaz quads
  static fromObject3D(root, upAxis = 'y') {
    const m = new UVMesh();
    if (upAxis === 'z') root.rotation.x -= Math.PI / 2;
    root.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(root);
    const q = Math.max(box.getSize(new THREE.Vector3()).length(), 1e-6) * 1e-6;
    const posKey = new Map(), uvKey = new Map(), matIndex = new Map();
    const v = new THREE.Vector3(), n = new THREE.Vector3(), nm = new THREE.Matrix3();
    root.traverse(obj => {
      if (!obj.isMesh || !obj.geometry?.attributes.position) return;
      let g = obj.geometry; if (g.index) g = g.toNonIndexed();
      if (!g.attributes.normal) g.computeVertexNormals();
      const Pa = g.attributes.position, Na = g.attributes.normal, Ua = g.attributes.uv;
      nm.getNormalMatrix(obj.matrixWorld);
      const flip = obj.matrixWorld.determinant() < 0;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      const groups = g.groups?.length ? g.groups : [{ start: 0, count: Pa.count, materialIndex: 0 }];
      for (const grp of groups) {
        const mname = (mats[grp.materialIndex ?? 0]?.name || 'Material').trim() || 'Material';
        if (!matIndex.has(mname)) { matIndex.set(mname, m.mats.length); m.mats.push(mname); }
        const mi = matIndex.get(mname);
        for (let i = grp.start; i + 2 < Math.min(grp.start + grp.count, Pa.count); i += 3) {
          const f = { v: [], t: [], n: [], mat: mi };
          for (const k of flip ? [0, 2, 1] : [0, 1, 2]) {
            const j = i + k;
            v.fromBufferAttribute(Pa, j).applyMatrix4(obj.matrixWorld);
            const pk = `${Math.round(v.x / q)},${Math.round(v.y / q)},${Math.round(v.z / q)}`;
            let pi = posKey.get(pk);
            if (pi === undefined) { pi = m.pos.length; m.pos.push([v.x, v.y, v.z]); posKey.set(pk, pi); }
            const u = Ua ? [Ua.getX(j), Ua.getY(j)] : [0, 0];
            const tk = `${pi}|${Math.round(u[0] * 1e6)},${Math.round(u[1] * 1e6)}`;
            let ti = uvKey.get(tk);
            if (ti === undefined) { ti = m.uv.length; m.uv.push(u); uvKey.set(tk, ti); }
            n.fromBufferAttribute(Na, j).applyMatrix3(nm).normalize();
            f.v.push(pi); f.t.push(ti); f.n.push([n.x, n.y, n.z]);
          }
          if (f.v[0] !== f.v[1] && f.v[1] !== f.v[2] && f.v[0] !== f.v[2]) m.faces.push(f);
        }
      }
    });
    if (!m.mats.length) m.mats.push('Material');
    m.finish();
    m.trisToQuads();
    return m;
  }

  finish() {
    this.importance = this.faces.map(f => f.importance ?? 1);
    this.buildEdges();
    // costuras iniciais = onde a UV já é separada
    for (const e of this.edges) e.cut = e.faces.length < 2 ? false : this.edgeIsUVSplit(e);
  }

  // ---------- topologia ----------
  buildEdges() {
    this.edges = []; this.edgeMap = new Map();
    this.faces.forEach((f, fi) => {
      const n = f.v.length;
      f.e = [];
      for (let i = 0; i < n; i++) {
        const a = f.v[i], b = f.v[(i + 1) % n];
        const key = a < b ? a + '_' + b : b + '_' + a;
        let ei = this.edgeMap.get(key);
        if (ei === undefined) { ei = this.edges.length; this.edges.push({ a: Math.min(a, b), b: Math.max(a, b), faces: [], cut: false }); this.edgeMap.set(key, ei); }
        this.edges[ei].faces.push([fi, i]);
        f.e.push(ei);
      }
    });
    // cantos por vértice
    this.vertCorners = Array.from({ length: this.pos.length }, () => []);
    this.faces.forEach((f, fi) => f.v.forEach((p, i) => this.vertCorners[p].push([fi, i])));
  }
  cornerUV(fi, p) { const f = this.faces[fi]; return f.t[f.v.indexOf(p)]; }
  // aresta com UV separada dos dois lados?
  edgeIsUVSplit(e) {
    if (e.faces.length < 2) return true;
    const [f0] = e.faces[0];
    const ta = this.cornerUV(f0, e.a), tb = this.cornerUV(f0, e.b);
    for (let k = 1; k < e.faces.length; k++) {
      const [f] = e.faces[k];
      if (this.cornerUV(f, e.a) !== ta || this.cornerUV(f, e.b) !== tb) return true;
    }
    return false;
  }
  isBorder(e) { return e.faces.length < 2; }

  // ilhas reais (pela UV) -> island[face] e lista
  // ilhas inteiras em outro quadrado (UDIM) voltam para o 0–1 (deslocamento inteiro, mesma aparência)
  wrapTiles() {
    let n = 0;
    for (const isl of this.computeIslands()) {
      const ts = new Set(); for (const f of isl.faces) for (const t of this.faces[f].t) ts.add(t);
      let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
      for (const t of ts) { const p = this.uv[t]; a = Math.min(a, p[0]); b = Math.min(b, p[1]); c = Math.max(c, p[0]); d = Math.max(d, p[1]); }
      const su = Math.floor(a + 1e-4), sv = Math.floor(b + 1e-4);
      if ((su || sv) && c - su <= 1.0001 && d - sv <= 1.0001) { for (const t of ts) { this.uv[t][0] -= su; this.uv[t][1] -= sv; } n++; }
    }
    return n;
  }
  computeIslands() {
    const parent = this.faces.map((_, i) => i);
    const find = x => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
    for (const e of this.edges) {
      if (e.faces.length < 2 || this.edgeIsUVSplit(e)) continue;
      const r = find(e.faces[0][0]);
      for (let k = 1; k < e.faces.length; k++) parent[find(e.faces[k][0])] = r;
    }
    const map = new Map();
    this.faceIsland = new Int32Array(this.faces.length);
    this.islands = [];
    this.faces.forEach((f, i) => {
      const r = find(i);
      let id = map.get(r);
      if (id === undefined) { id = this.islands.length; map.set(r, id); this.islands.push({ faces: [] }); }
      this.islands[id].faces.push(i); this.faceIsland[i] = id;
    });
    for (const isl of this.islands) {
      const ts = new Set();
      for (const fi of isl.faces) for (const t of this.faces[fi].t) ts.add(t);
      isl.uvs = [...ts];
      isl.importance = Math.max(...isl.faces.map(fi => this.importance[fi]));
    }
    return this.islands;
  }

  // refaz os vértices de UV a partir das costuras marcadas (corta e solda de verdade)
  rebuildFromCuts() {
    const parent = new Map();
    const key = (f, i) => f * 64 + i;
    const find = x => { let r = x; while (parent.get(r) !== r) r = parent.get(r); let y = x; while (parent.get(y) !== r) { const n = parent.get(y); parent.set(y, r); y = n; } return r; };
    this.faces.forEach((f, fi) => f.v.forEach((_, i) => parent.set(key(fi, i), key(fi, i))));
    for (const e of this.edges) {
      if (e.cut || e.faces.length < 2) continue;
      // une os cantos de a e de b entre todas as faces da aresta
      const [f0] = e.faces[0];
      const ia0 = this.faces[f0].v.indexOf(e.a), ib0 = this.faces[f0].v.indexOf(e.b);
      for (let k = 1; k < e.faces.length; k++) {
        const [f] = e.faces[k];
        const ia = this.faces[f].v.indexOf(e.a), ib = this.faces[f].v.indexOf(e.b);
        parent.set(find(key(f, ia)), find(key(f0, ia0)));
        parent.set(find(key(f, ib)), find(key(f0, ib0)));
      }
    }
    const newIndex = new Map(), uv = [];
    this.faces.forEach((f, fi) => {
      f.t = f.t.map((t, i) => {
        const r = find(key(fi, i));
        let ni = newIndex.get(r);
        if (ni === undefined) { ni = uv.length; uv.push(this.uv[t].slice()); newIndex.set(r, ni); }
        return ni;
      });
    });
    this.uv = uv;
  }

  // refaz quads a partir de pares de triângulos (diagonal mais longa, coplanares, UV contínua)
  trisToQuads() {
    this.buildEdges();
    const P = this.pos;
    const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const norm = a => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
    const fn = this.faces.map(f => norm(cross(sub(P[f.v[1]], P[f.v[0]]), sub(P[f.v[2]], P[f.v[0]]))));
    const len = (a, b) => Math.hypot(...sub(P[a], P[b]));
    const longest = f => { let best = -1, bi = 0; for (let i = 0; i < 3; i++) { const l = len(f.v[i], f.v[(i + 1) % 3]); if (l > best) { best = l; bi = i; } } return bi; };
    const cand = [];
    this.edges.forEach((e, ei) => {
      if (e.faces.length !== 2) return;
      const [[f, i], [g, j]] = e.faces;
      const F = this.faces[f], G = this.faces[g];
      if (F.v.length !== 3 || G.v.length !== 3 || F.mat !== G.mat) return;
      if (this.edgeIsUVSplit(e)) return;
      const dot = fn[f][0] * fn[g][0] + fn[f][1] * fn[g][1] + fn[f][2] * fn[g][2];
      if (dot < 0.9995) return;
      if (longest(F) !== i || longest(G) !== j) return;
      cand.push([len(e.a, e.b), f, i, g, j]);
    });
    cand.sort((a, b) => b[0] - a[0]);
    const used = new Uint8Array(this.faces.length), out = [];
    for (const [, f, i, g, j] of cand) {
      if (used[f] || used[g]) continue;
      used[f] = used[g] = 1;
      const F = this.faces[f], G = this.faces[g];
      // F: v[i]->v[i+1] é a diagonal; o canto oposto de G entra entre eles
      const go = (j + 2) % 3;
      const idx = [i, (i + 1) % 3, (i + 2) % 3];
      const q = { v: [], t: [], n: [], mat: F.mat };
      const push = (S, k) => { q.v.push(S.v[k]); q.t.push(S.t[k]); q.n.push(S.n[k]); };
      push(F, idx[0]); push(G, go); push(F, idx[1]); push(F, idx[2]);
      out.push(q);
    }
    this.faces.forEach((f, k) => { if (!used[k]) out.push(f); });
    this.faces = out;
    this.finish();
  }

  // ---------- geometria auxiliar ----------
  faceArea3D(fi) {
    const f = this.faces[fi], P = this.pos; let a = 0;
    const p0 = P[f.v[0]];
    for (let i = 1; i + 1 < f.v.length; i++) {
      const p1 = P[f.v[i]], p2 = P[f.v[i + 1]];
      const ux = p1[0] - p0[0], uy = p1[1] - p0[1], uz = p1[2] - p0[2], vx = p2[0] - p0[0], vy = p2[1] - p0[1], vz = p2[2] - p0[2];
      a += 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
    }
    return a;
  }
  faceAreaUV(fi) {
    const f = this.faces[fi], U = this.uv; let a = 0;
    for (let i = 0; i < f.t.length; i++) { const p = U[f.t[i]], q = U[f.t[(i + 1) % f.t.length]]; a += p[0] * q[1] - q[0] * p[1]; }
    return a * 0.5; // com sinal (negativo = virada)
  }
  faceNormal(fi) {
    const f = this.faces[fi], P = this.pos; let nx = 0, ny = 0, nz = 0;
    for (let i = 0; i < f.v.length; i++) {
      const a = P[f.v[i]], b = P[f.v[(i + 1) % f.v.length]];
      nx += (a[1] - b[1]) * (a[2] + b[2]); ny += (a[2] - b[2]) * (a[0] + b[0]); nz += (a[0] - b[0]) * (a[1] + b[1]);
    }
    const l = Math.hypot(nx, ny, nz) || 1; return [nx / l, ny / l, nz / l];
  }

  snapshot() { return { uv: this.uv.map(p => p.slice()), t: this.faces.map(f => f.t.slice()), cut: this.edges.map(e => e.cut), imp: this.importance.slice(), follow: [...(this.follow || new Map())].map(([k, v]) => [k, { leader: v.leader, corners: v.corners.slice() }]) }; }
  restore(s) { this.uv = s.uv.map(p => p.slice()); this.faces.forEach((f, i) => { f.t = s.t[i].slice(); }); this.edges.forEach((e, i) => { e.cut = s.cut[i]; }); this.importance = s.imp.slice(); this.follow = new Map(s.follow || []); }

  // ---------- saída ----------
  // objeto do three com materiais por nome (vai para o buildModel do TexBaked)
  toObject3D() {
    const root = new THREE.Group();
    const P = this.pos, U = this.uv;
    this.mats.forEach((name, mi) => {
      const pos = [], nrm = [], uv = [];
      this.faces.forEach((f, fi) => {
        if (f.mat !== mi) return;
        const fnrm = this.faceNormal(fi);
        for (let i = 1; i + 1 < f.v.length; i++) for (const k of [0, i, i + 1]) {
          pos.push(...P[f.v[k]]); uv.push(...U[f.t[k]]); nrm.push(...(f.n[k] || fnrm));
        }
      });
      if (!pos.length) return;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
      g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
      root.add(new THREE.Mesh(g, new THREE.MeshBasicMaterial({ name })));
    });
    return root;
  }
  toOBJ(name = 'modelo') {
    const out = [`# TexBaked UV (CubeForge)`, `o ${name}`];
    for (const p of this.pos) out.push(`v ${p[0].toFixed(6)} ${p[1].toFixed(6)} ${p[2].toFixed(6)}`);
    for (const t of this.uv) out.push(`vt ${t[0].toFixed(6)} ${t[1].toFixed(6)}`);
    const nIdx = new Map(), nList = [];
    const ni = n => { const k = n.map(x => x.toFixed(4)).join(','); let i = nIdx.get(k); if (i === undefined) { i = nList.length + 1; nList.push(n); nIdx.set(k, i); } return i; };
    const fl = [];
    this.mats.forEach((mname, mi) => {
      const lines = [];
      this.faces.forEach((f, fi) => {
        if (f.mat !== mi) return;
        const fnrm = this.faceNormal(fi);
        lines.push('f ' + f.v.map((p, k) => `${p + 1}/${f.t[k] + 1}/${ni(f.n[k] || fnrm)}`).join(' '));
      });
      if (lines.length) fl.push(`usemtl ${mname}`, 's 1', ...lines);
    });
    for (const n of nList) out.push(`vn ${n[0].toFixed(4)} ${n[1].toFixed(4)} ${n[2].toFixed(4)}`);
    return out.concat(fl).join('\n') + '\n';
  }
}
