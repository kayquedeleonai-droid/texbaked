// TexBaked UV: visibilidade para o jogador, simetria (espelhar) e detector de problemas.
import { islandBounds, islandAreas, texelDensity } from './unwrap.js';

// ---------- BVH simples na CPU (raios de oclusão) ----------
function buildCPUBVH(tris) { // tris: Float64Array 9 por triângulo
  const n = tris.length / 9, idx = new Int32Array(n);
  const cen = new Float64Array(n * 3), mn = new Float64Array(n * 3), mx = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) {
    idx[i] = i;
    for (let a = 0; a < 3; a++) {
      const v0 = tris[i * 9 + a], v1 = tris[i * 9 + 3 + a], v2 = tris[i * 9 + 6 + a];
      mn[i * 3 + a] = Math.min(v0, v1, v2); mx[i * 3 + a] = Math.max(v0, v1, v2); cen[i * 3 + a] = (v0 + v1 + v2) / 3;
    }
  }
  const nodes = []; // {min,max,left,right,start,count}
  const build = (s, c) => {
    const node = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity], left: -1, right: -1, start: s, count: c };
    for (let k = s; k < s + c; k++) for (let a = 0; a < 3; a++) { node.min[a] = Math.min(node.min[a], mn[idx[k] * 3 + a]); node.max[a] = Math.max(node.max[a], mx[idx[k] * 3 + a]); }
    const id = nodes.length; nodes.push(node);
    if (c <= 4) return id;
    let ax = 0, ext = -1;
    for (let a = 0; a < 3; a++) if (node.max[a] - node.min[a] > ext) { ext = node.max[a] - node.min[a]; ax = a; }
    const part = Array.from(idx.subarray(s, s + c)).sort((p, q) => cen[p * 3 + ax] - cen[q * 3 + ax]);
    idx.set(part, s);
    const h = c >> 1;
    node.left = build(s, h); node.right = build(s + h, c - h); node.count = 0;
    return id;
  };
  build(0, n);
  return { nodes, idx, tris };
}
function anyHit(bvh, o, d, tmax) {
  const { nodes, idx, tris } = bvh;
  const inv = [1 / (d[0] || 1e-20), 1 / (d[1] || 1e-20), 1 / (d[2] || 1e-20)];
  const stack = [0];
  while (stack.length) {
    const nd = nodes[stack.pop()];
    let t0 = 0, t1 = tmax;
    for (let a = 0; a < 3; a++) {
      let ta = (nd.min[a] - o[a]) * inv[a], tb = (nd.max[a] - o[a]) * inv[a];
      if (ta > tb) { const x = ta; ta = tb; tb = x; }
      t0 = Math.max(t0, ta); t1 = Math.min(t1, tb);
      if (t0 > t1) break;
    }
    if (t0 > t1) continue;
    if (nd.count) {
      for (let k = nd.start; k < nd.start + nd.count; k++) {
        const i = idx[k] * 9;
        const e1x = tris[i + 3] - tris[i], e1y = tris[i + 4] - tris[i + 1], e1z = tris[i + 5] - tris[i + 2];
        const e2x = tris[i + 6] - tris[i], e2y = tris[i + 7] - tris[i + 1], e2z = tris[i + 8] - tris[i + 2];
        const px = d[1] * e2z - d[2] * e2y, py = d[2] * e2x - d[0] * e2z, pz = d[0] * e2y - d[1] * e2x;
        const det = e1x * px + e1y * py + e1z * pz; if (Math.abs(det) < 1e-14) continue;
        const iv = 1 / det, sx = o[0] - tris[i], sy = o[1] - tris[i + 1], sz = o[2] - tris[i + 2];
        const u = (sx * px + sy * py + sz * pz) * iv; if (u < 0 || u > 1) continue;
        const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
        const v = (d[0] * qx + d[1] * qy + d[2] * qz) * iv; if (v < 0 || u + v > 1) continue;
        const t = (e2x * qx + e2y * qy + e2z * qz) * iv;
        if (t > 1e-9 && t < tmax) return true;
      }
    } else { stack.push(nd.left, nd.right); }
  }
  return false;
}

// ---------- 1. visibilidade: quanto cada face aparece para o jogador ----------
// placement: 'floor' (no chão, visto de cima pelo olho a 4,5 cubos), 'eye' (na altura do olho), 'high' (no alto)
// front: direção da frente (só esse lado aparece, ex.: encostado na parede) ou null (todos os lados)
export function faceVisibility(mesh, { placement = 'floor', front = null } = {}) {
  const tris = [], triFace = [];
  mesh.faces.forEach((f, fi) => { for (let i = 1; i + 1 < f.v.length; i++) { for (const k of [0, i, i + 1]) tris.push(...mesh.pos[f.v[k]]); triFace.push(fi); } });
  const bvh = buildCPUBVH(new Float64Array(tris));
  let mnx = Infinity, mxx = -Infinity, mny = Infinity, mxy = -Infinity, mnz = Infinity, mxz = -Infinity;
  for (const p of mesh.pos) { mnx = Math.min(mnx, p[0]); mxx = Math.max(mxx, p[0]); mny = Math.min(mny, p[1]); mxy = Math.max(mxy, p[1]); mnz = Math.min(mnz, p[2]); mxz = Math.max(mxz, p[2]); }
  const R = Math.hypot(mxx - mnx, mxy - mny, mxz - mnz) / 2 || 1;
  const EL = { floor: [[-5, 0.35], [8, 1], [20, 1], [35, 0.8], [55, 0.4], [80, 0.12]], eye: [[-35, 0.35], [-15, 0.8], [0, 1], [15, 0.8], [35, 0.35], [70, 0.08]], high: [[-80, 0.2], [-55, 0.6], [-30, 1], [-12, 0.8], [5, 0.4], [30, 0.1]] }[placement] || [];
  const nAz = mesh.faces.length > 30000 ? 8 : mesh.faces.length > 6000 ? 12 : 24;
  const dirs = [];
  if (placement === 'fps' && front) {
    // arma na mão: o olho fica sempre no mesmo lugar; raios num cone em volta da direção da câmera
    const f = front.slice(), fl = Math.hypot(...f) || 1; f[0] /= fl; f[1] /= fl; f[2] /= fl;
    const up = Math.abs(f[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    const t1 = [f[1] * up[2] - f[2] * up[1], f[2] * up[0] - f[0] * up[2], f[0] * up[1] - f[1] * up[0]], tl = Math.hypot(...t1);
    t1[0] /= tl; t1[1] /= tl; t1[2] /= tl;
    const t2 = [f[1] * t1[2] - f[2] * t1[1], f[2] * t1[0] - f[0] * t1[2], f[0] * t1[1] - f[1] * t1[0]];
    for (const [ang, w, n] of [[0, 1, 1], [8, 1, 8], [16, 0.8, 12], [26, 0.45, 16], [38, 0.15, 16]]) for (let a = 0; a < n; a++) {
      const ph = (a + 0.5) / n * Math.PI * 2, r = Math.sin(ang * Math.PI / 180), c = Math.cos(ang * Math.PI / 180);
      dirs.push([[f[0] * c + (t1[0] * Math.cos(ph) + t2[0] * Math.sin(ph)) * r, f[1] * c + (t1[1] * Math.cos(ph) + t2[1] * Math.sin(ph)) * r, f[2] * c + (t1[2] * Math.cos(ph) + t2[2] * Math.sin(ph)) * r], w]);
    }
  }
  for (const [el, w] of placement === 'fps' ? [] : EL) for (let a = 0; a < nAz; a++) {
    const az = (a + 0.5) / nAz * Math.PI * 2, e = el * Math.PI / 180;
    const d = [Math.cos(e) * Math.sin(az), Math.sin(e), Math.cos(e) * Math.cos(az)];
    let ww = w;
    if (front) { const fl = Math.hypot(front[0], front[2]) || 1, c = (d[0] * front[0] + d[2] * front[2]) / fl / (Math.hypot(d[0], d[2]) || 1); ww *= Math.max(0, (c - 0.1) / 0.9); }
    if (ww > 0) dirs.push([d, ww]);
  }
  const wsum = dirs.reduce((s, [, w]) => s + w, 0) || 1;
  const vis = new Float32Array(mesh.faces.length);
  const eps = R * 2e-4;
  mesh.faces.forEach((f, fi) => {
    const n = mesh.faceNormal(fi);
    const c = [0, 0, 0]; for (const p of f.v) { c[0] += mesh.pos[p][0]; c[1] += mesh.pos[p][1]; c[2] += mesh.pos[p][2]; }
    c[0] /= f.v.length; c[1] /= f.v.length; c[2] /= f.v.length;
    const o = [c[0] + n[0] * eps, c[1] + n[1] * eps, c[2] + n[2] * eps];
    let s = 0;
    for (const [d, w] of dirs) {
      const dn = d[0] * n[0] + d[1] * n[1] + d[2] * n[2];
      if (dn <= 0.02) continue;
      if (!anyHit(bvh, o, d, R * 8)) s += w * dn;
    }
    vis[fi] = s / wsum;
  });
  let mx = 0; for (const v of vis) mx = Math.max(mx, v);
  if (mx > 0) for (let i = 0; i < vis.length; i++) vis[i] /= mx;
  return vis;
}

// costura vale quanto aparece: média da visibilidade das duas faces, mais barata em quina viva
export function edgeVisibility(mesh, vis, e) {
  if (e.faces.length < 2) return 0;
  const [f, g] = [e.faces[0][0], e.faces[1][0]];
  const a = mesh.faceNormal(f), b = mesh.faceNormal(g);
  const sharp = Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]))) / Math.PI;
  return Math.max(vis[f], vis[g]) * (1 - 0.65 * Math.min(1, sharp * 2.2));
}

// regiões: junta primeiro as arestas mais visíveis (Kruskal); o que sobra para cortar fica escondido
export function visibilityCharts(mesh, angleDeg, faceSet, vis) {
  const inSet = faceSet ? new Set(faceSet) : null;
  const F = mesh.faces.length, thr = angleDeg * Math.PI / 180;
  const parent = new Int32Array(F); for (let i = 0; i < F; i++) parent[i] = i;
  const find = x => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  const sum = mesh.faces.map((_, i) => { const n = mesh.faceNormal(i), a = mesh.faceArea3D(i) + 1e-12; return [n[0] * a, n[1] * a, n[2] * a]; });
  const dev = new Float64Array(F);
  const ang = (a, b) => { const la = Math.hypot(...a) || 1, lb = Math.hypot(...b) || 1; return Math.acos(Math.max(-1, Math.min(1, (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / la / lb))); };
  const list = [];
  mesh.edges.forEach((e, ei) => {
    if (e.faces.length !== 2) return;
    const [f, g] = [e.faces[0][0], e.faces[1][0]];
    if (inSet && (!inSet.has(f) || !inSet.has(g))) return;
    if (mesh.faces[f].mat !== mesh.faces[g].mat) return;
    list.push([edgeVisibility(mesh, vis, e) + 1e-4 * Math.random(), ei, f, g]);
  });
  list.sort((a, b) => b[0] - a[0]);
  for (const [, , f, g] of list) {
    const a = find(f), b = find(g); if (a === b) continue;
    const axis = [sum[a][0] + sum[b][0], sum[a][1] + sum[b][1], sum[a][2] + sum[b][2]];
    const d = Math.max(ang(axis, sum[a]) + dev[a], ang(axis, sum[b]) + dev[b]);
    if (d > thr) continue;
    parent[b] = a; sum[a] = axis; dev[a] = d;
  }
  for (const e of mesh.edges) {
    if (e.faces.length < 2) continue;
    const fs = e.faces.map(([x]) => x);
    if (inSet && !fs.some(x => inSet.has(x))) continue;
    e.cut = find(fs[0]) !== find(fs[1]);
  }
}

// ---------- 2. simetria: metade da malha usa a UV da outra ----------
export function detectSymmetry(mesh) {
  const P = mesh.pos;
  let mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (const p of P) for (let a = 0; a < 3; a++) { mn[a] = Math.min(mn[a], p[a]); mx[a] = Math.max(mx[a], p[a]); }
  const diag = Math.hypot(mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]) || 1;
  // tolerância crescente: malha modelada espelhada bate em 2e-4; retopo feita à mão dos dois lados (vértices grudados
  // na superfície) só bate com folga maior. Para na menor tolerância que dá simetria boa
  let best = null;
  for (const rel of [2e-4, 1e-3, 3e-3, 8e-3]) {
    const q = diag * rel;
    const key = (x, y, z) => `${Math.round(x / q)},${Math.round(y / q)},${Math.round(z / q)}`;
    const grid = new Map(); P.forEach((p, i) => { const k = key(...p); (grid.get(k) || grid.set(k, []).get(k)).push(i); });
    const findNear = (x, y, z) => {
      const bx = Math.round(x / q), by = Math.round(y / q), bz = Math.round(z / q); let bi = -1, bd = q * q * 2.25;
      for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const L = grid.get(`${bx + dx},${by + dy},${bz + dz}`); if (!L) continue;
        for (const i of L) { const p = P[i], d = (p[0] - x) ** 2 + (p[1] - y) ** 2 + (p[2] - z) ** 2; if (d < bd) { bd = d; bi = i; } }
      }
      return bi;
    };
    let lvl = null;
    for (let ax = 0; ax < 3; ax++) {
      const c = (mn[ax] + mx[ax]) / 2;
      const map = new Int32Array(P.length).fill(-1);
      let ok = 0;
      P.forEach((p, i) => { const m = p.slice(); m[ax] = 2 * c - p[ax]; const j = findNear(...m); if (j >= 0) { map[i] = j; ok++; } });
      // par tem que ser recíproco (folga grande não pode casar dois com um)
      let rec = 0; for (let i = 0; i < map.length; i++) if (map[i] >= 0 && map[map[i]] === i) rec++; else map[i] = -1;
      const score = rec / P.length;
      if (!lvl || score > lvl.score) lvl = { axis: ax, center: c, score, map, tol: q * 1.5, rel };
    }
    if (!best || lvl.score > best.score + 0.02) best = lvl;
    if (best.score >= 0.95) break;
  }
  // sobra (retopo feita à mão: um ou outro vértice fora da folga): casa os que faltam pelo mais perto, recíproco,
  // até 3% da diagonal. Sem isso a face fica fora do espelhamento e vira caco solto na UV
  if (best && best.score >= 0.85) {
    const { axis: ax, center: c, map } = best, lim = (diag * 0.03) ** 2;
    const free = []; for (let i = 0; i < map.length; i++) if (map[i] < 0 && Math.abs(P[i][ax] - c) > best.tol) free.push(i);
    if (free.length && free.length < 4000) {
      const near = i => { const m = P[i].slice(); m[ax] = 2 * c - m[ax]; let bj = -1, bd = lim; for (const j of free) { if (j === i) continue; const d = (P[j][0] - m[0]) ** 2 + (P[j][1] - m[1]) ** 2 + (P[j][2] - m[2]) ** 2; if (d < bd) { bd = d; bj = j; } } return bj; };
      const nn = new Map(free.map(i => [i, near(i)]));
      let add = 0; for (const [i, j] of nn) if (j >= 0 && nn.get(j) === i) { map[i] = j; add++; }
      best.filled = add;
    }
  }
  return best;
}

export function applyMirror(mesh, sym, side = 1) {
  const { axis, center, map, tol } = sym, P = mesh.pos;
  const sd = p => (P[p][axis] - center) * side;          // >0 lado que manda, <0 lado espelho
  const faceKey = vs => vs.slice().sort((a, b) => a - b).join(',');
  const byKey = new Map(); mesh.faces.forEach((f, fi) => byKey.set(faceKey(f.v), fi));
  const cuts0 = mesh.edges.map(e => e.cut);
  // corta no meio: arestas em cima do plano de simetria
  let crossing = 0;
  for (const e of mesh.edges) if (Math.abs(sd(e.a)) <= tol && Math.abs(sd(e.b)) <= tol && e.faces.length > 1) e.cut = true;
  const follow = new Map(), why = { byCenter: 0, none: 0 };
  // centros das faces do lado que manda, para o casamento por proximidade
  const fc = fi => { const f = mesh.faces[fi], c = [0, 0, 0]; for (const v of f.v) { c[0] += P[v][0]; c[1] += P[v][1]; c[2] += P[v][2]; } return c.map(x => x / f.v.length); };
  let el = 0, en = 0; for (const e of mesh.edges) { if (en > 3000) break; el += Math.hypot(P[e.a][0] - P[e.b][0], P[e.a][1] - P[e.b][1], P[e.a][2] - P[e.b][2]); en++; }
  const cell = Math.max(1e-9, (el / (en || 1)) * 0.6), ck = c => c.map(x => Math.floor(x / cell)).join(',');
  const lgrid = new Map();
  mesh.faces.forEach((f, fi) => { if (f.v.some(v => sd(v) < -tol)) return; const k = ck(fc(fi)); (lgrid.get(k) || lgrid.set(k, []).get(k)).push(fi); });
  const nearFace = fi => {
    const f = mesh.faces[fi], c = fc(fi); c[axis] = 2 * center - c[axis];
    const b = c.map(x => Math.floor(x / cell)); let best = -1, bd = (cell * 0.8) ** 2;
    for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) for (const g of lgrid.get([b[0] + dx, b[1] + dy, b[2] + dz].join(',')) || []) {
      if (mesh.faces[g].v.length !== f.v.length) continue; const q = fc(g), d = (q[0] - c[0]) ** 2 + (q[1] - c[1]) ** 2 + (q[2] - c[2]) ** 2; if (d < bd) { bd = d; best = g; } }
    if (best < 0) return null;
    const L = mesh.faces[best], corners = f.v.map(v => { const m = P[v].slice(); m[axis] = 2 * center - m[axis]; let bk = -1, bdd = Infinity; L.v.forEach((w, k) => { const d = (P[w][0] - m[0]) ** 2 + (P[w][1] - m[1]) ** 2 + (P[w][2] - m[2]) ** 2; if (d < bdd) { bdd = d; bk = k; } }); return bk; });
    if (new Set(corners).size !== corners.length) return null;
    return { leader: best, corners };
  };
  mesh.faces.forEach((f, fi) => {
    const s = f.v.map(sd);
    if (s.some(x => x < -tol) && s.some(x => x > tol)) { crossing++; return; }
    if (!s.some(x => x < -tol)) return;                    // não está no lado espelho
    const mv = f.v.map(v => map[v]);
    const li = mv.some(v => v < 0) ? undefined : byKey.get(faceKey(mv));
    if (li !== undefined && li !== fi) { const L = mesh.faces[li]; follow.set(fi, { leader: li, corners: f.v.map(v => L.v.indexOf(map[v])) }); return; }
    // vértice casado com o vizinho errado (retopo à mão, folga grande): casa a face pelo centro espelhado
    const g = nearFace(fi);
    if (g) { follow.set(fi, g); why.byCenter++; } else why.none++;
  });
  // ilha inteira ou nada: se a topologia dos dois lados não bate em parte da ilha (retopo feita à mão, tampa e junção
  // diferentes de cada lado), espelhar só uma parte picota a ilha em cacos; nesse caso a ilha fica como está
  {
    mesh.rebuildFromCuts();
    for (const I of mesh.computeIslands()) {
      // faces só do lado espelho (as que cruzam o plano ficam fora da conta: são das duas metades)
      const mirrorSide = I.faces.filter(f => { const s = mesh.faces[f].v.map(sd); return s.some(x => x < -tol) && !s.some(x => x > tol); });
      if (!mirrorSide.length) continue;
      const whole = mirrorSide.every(f => follow.has(f));
      if (!whole) for (const f of mirrorSide) follow.delete(f);
    }
  }
  // quase nada casou (geometria dos dois lados diferente): desfaz o corte no plano e não mexe em nada
  let mirrorFaces = 0; mesh.faces.forEach(f => { if (f.v.some(v => sd(v) < -tol)) mirrorFaces++; });
  if (follow.size < mirrorFaces * 0.5) { mesh.edges.forEach((e, i) => e.cut = cuts0[i]); mesh.rebuildFromCuts(); return { followers: 0, crossing, aborted: true, matched: follow.size, total: mirrorFaces }; }
  // separa o lado espelho do lado que manda (costura entre faces seguidoras e não seguidoras). O resto volta às
  // costuras de antes (o corte no plano só fica onde separa uma metade espelhada)
  const ek = (a, b) => a < b ? a + ',' + b : b + ',' + a;
  const byEdge = new Map(); mesh.edges.forEach(e => byEdge.set(ek(e.a, e.b), e));
  const leaderSet = new Set([...follow.values()].map(x => x.leader));
  mesh.edges.forEach((e, i) => { if (e.faces.length >= 2 && !e.faces.some(([f]) => follow.has(f) || leaderSet.has(f))) e.cut = cuts0[i]; });
  for (const e of mesh.edges) {
    if (e.faces.length < 2) continue;
    const fl = e.faces.map(([f]) => follow.has(f));
    if (fl.some(Boolean) && fl.some(x => !x)) e.cut = true;
    // dentro do lado espelho, as costuras copiam as do lado que manda (senão a ilha espelhada fica com outro formato)
    else if (fl.every(Boolean)) { const m = byEdge.get(ek(map[e.a], map[e.b])); if (m) e.cut = m.cut; }
  }
  mesh.rebuildFromCuts();
  mesh.follow = follow;
  syncFollowers(mesh);
  return { followers: follow.size, crossing };
}
export function clearMirror(mesh) { mesh.follow = new Map(); }
export function syncFollowers(mesh) {
  if (!mesh.follow?.size) return;
  for (const [fi, { leader, corners }] of mesh.follow) {
    const f = mesh.faces[fi], L = mesh.faces[leader];
    f.t.forEach((t, k) => { const lt = L.t[corners[k]]; if (lt !== undefined) mesh.uv[t] = mesh.uv[lt].slice(); });
  }
}
// costuras das faces seguidoras copiam as da líder (depois de recortar a líder); devolve se mudou algo
export function syncFollowerCuts(mesh) {
  if (!mesh.follow?.size) return false;
  let changed = false;
  for (const [fi, { leader, corners }] of mesh.follow) {
    const F = mesh.faces[fi], L = mesh.faces[leader], n = F.v.length;
    for (let k = 0; k < n; k++) {
      const e = mesh.edges[F.e[k]];
      if (e.faces.length < 2 || !e.faces.every(([f]) => mesh.follow.has(f))) continue;
      const a = L.v[corners[k]], b = L.v[corners[(k + 1) % n]];
      const le = mesh.edgeMap.get(a < b ? a + '_' + b : b + '_' + a);
      if (le === undefined) continue;
      const c = mesh.edges[le].cut; if (e.cut !== c) { e.cut = c; changed = true; }
    }
  }
  return changed;
}
export function isFollowerIsland(mesh, isl) { return !!mesh.follow?.size && isl.faces.every(f => mesh.follow.has(f)); }

// ---------- 3. detector de problemas ----------
export function findProblems(mesh, { texSize = 1024, marginPx = 4, vis = null } = {}) {
  const out = [];
  const isl = mesh.islands || mesh.computeIslands();
  const leaders = isl.filter(i => !isFollowerIsland(mesh, i));
  const px = 1 / texSize;
  // fora do quadrado
  const outside = leaders.filter(i => { const b = islandBounds(mesh, i); return b.x0 < -1e-4 || b.y0 < -1e-4 || b.x1 > 1.0001 || b.y1 > 1.0001; });
  if (outside.length) out.push({ id: 'outside', sev: 'erro', title: 'Ilhas fora do espaço 0–1', desc: 'Essas áreas ficam sem textura ou repetem a textura.', islands: outside, fix: 'pack' });
  // faces viradas: ilha inteira virada x dobras
  const flippedIsl = [], folded = [];
  for (const i of leaders) {
    let neg = 0, tot = 0;
    for (const f of i.faces) { const a = mesh.faceAreaUV(f); if (a < 0) neg += -a; tot += Math.abs(a); }
    if (tot <= 0) continue;
    if (neg / tot > 0.5) flippedIsl.push(i); else if (neg / tot > 0.002) folded.push(i);
  }
  if (flippedIsl.length && flippedIsl.length === leaders.length) out.push({ id: 'flipped', sev: 'info', title: 'UV inteira invertida', desc: 'Todas as ilhas têm a mesma orientação invertida (convenção do exportador). Sem impacto no bake.', islands: flippedIsl, fix: 'flip' });
  else if (flippedIsl.length) out.push({ id: 'flipped', sev: 'aviso', title: 'Ilhas invertidas', desc: 'Sem impacto no bake (o TexBaked corrige o normal map), mas outros programas podem inverter o relevo.', islands: flippedIsl, fix: 'flip' });
  if (folded.length) out.push({ id: 'folded', sev: 'erro', title: 'Ilhas dobradas', desc: 'A ilha se sobrepõe a si mesma: a textura aparece duplicada e distorcida.', islands: folded, fix: 'unwrap' });
  // faces degeneradas
  const degen = [];
  mesh.faces.forEach((f, fi) => { if (Math.abs(mesh.faceAreaUV(fi)) < 1e-12 && mesh.faceArea3D(fi) > 1e-12) degen.push(fi); });
  if (degen.length) out.push({ id: 'degen', sev: 'erro', title: 'Faces degeneradas', desc: 'Faces com área zero na UV (linha ou ponto) recebem uma única cor esticada.', faces: degen, islands: [...new Set(degen.map(f => isl[mesh.faceIsland[f]]))], fix: 'unwrap' });
  // ilhas minúsculas
  const tiny = leaders.filter(i => { const b = islandBounds(mesh, i); return Math.max(b.w, b.h) < 2.5 * px; });
  if (tiny.length) out.push({ id: 'tiny', sev: 'aviso', title: 'Ilhas muito pequenas', desc: `Menores que 3 pixels em ${texSize}px: perdem todo o detalhe.`, islands: tiny, fix: 'equalize' });
  // densidade muito diferente
  const off = [];
  for (const mt of new Set(leaders.map(i => mesh.faces[i.faces[0]].mat ?? 0))) {
    const L = leaders.filter(i => (mesh.faces[i.faces[0]].mat ?? 0) === mt);
    const dens = L.map(i => texelDensity(mesh, i, texSize) / (i.importance || 1)).filter(x => x > 0);
    if (dens.length < 2) continue;
    const sorted = dens.slice().sort((a, b) => a - b), med = sorted[sorted.length >> 1];
    for (const i of L) { const d = texelDensity(mesh, i, texSize) / (i.importance || 1); if (d > 0 && (d / med > 1.4 || med / d > 1.4)) off.push(i); }
  }
  {
    if (off.length) out.push({ id: 'density', sev: 'aviso', title: 'Densidade de texel desigual', desc: 'Algumas ilhas têm densidade muito acima ou abaixo da média.', islands: off, fix: 'equalize' });
  }
  // sobreposição e margem (rasteriza num grid, um por material: cada material é uma textura)
  const G = Math.min(1024, Math.max(256, texSize));
  const group = new Int32Array(mesh.faces.length);
  mesh.faces.forEach((_, fi) => { const fl = mesh.follow?.get(fi); group[fi] = mesh.faceIsland[fl ? fl.leader : fi]; });
  const mats = [...new Set(mesh.faces.map(f => f.mat ?? 0))];
  const ov = [], stacked = [], close = new Set(), selfHit = new Map(), pixAll = new Map();
  for (const mat of mats) {
    const grid = new Int32Array(G * G).fill(-1), pix = new Map(), overlapPairs = new Map();
    mesh.faces.forEach((f, fi) => {
      if ((f.mat ?? 0) !== mat || mesh.follow?.has(fi)) return; // seguidora ocupa os mesmos pixels da líder
      const g = group[fi];
      for (let i = 1; i + 1 < f.t.length; i++) {
        const a = mesh.uv[f.t[0]], b = mesh.uv[f.t[i]], c = mesh.uv[f.t[i + 1]];
        const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0]) * G)), x1 = Math.min(G - 1, Math.ceil(Math.max(a[0], b[0], c[0]) * G));
        const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1]) * G)), y1 = Math.min(G - 1, Math.ceil(Math.max(a[1], b[1], c[1]) * G));
        const d = (b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]); if (Math.abs(d) < 1e-14) continue;
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
          const u = (x + 0.5) / G, v = (y + 0.5) / G;
          const w1 = ((b[0] - u) * (c[1] - v) - (c[0] - u) * (b[1] - v)) / d, w2 = ((c[0] - u) * (a[1] - v) - (a[0] - u) * (c[1] - v)) / d, w3 = 1 - w1 - w2;
          if (w1 < 0 || w2 < 0 || w3 < 0) continue;
          const k = y * G + x, prev = grid[k];
          pix.set(g, (pix.get(g) || 0) + 1);
          if (prev === g) selfHit.set(g, (selfHit.get(g) || 0) + 1);
          if (prev >= 0 && prev !== g) { const key = Math.min(prev, g) + '_' + Math.max(prev, g); overlapPairs.set(key, (overlapPairs.get(key) || 0) + 1); }
          else grid[k] = g;
        }
      }
    });
    for (const [g, n] of pix) pixAll.set(g, (pixAll.get(g) || 0) + n);
    // par quase inteiro um em cima do outro, mesmo tamanho = espelho/cópia de propósito (economia de textura)
    for (const [k, n] of overlapPairs) {
      if (n < 3) continue;
      const [ga, gb] = k.split('_').map(Number), pa = pix.get(ga) || 1, pb = pix.get(gb) || 1;
      if (n / Math.min(pa, pb) > 0.8 && Math.min(pa, pb) / Math.max(pa, pb) > 0.85) stacked.push([ga, gb]); else ov.push([ga, gb]);
    }
    const m = Math.max(1, Math.round(marginPx * G / texSize));
    for (let y = 0; y < G; y++) for (let x = 0; x < G; x++) {
      const g = grid[y * G + x]; if (g < 0 || close.has(g)) continue;
      for (let dy = -m; dy <= m && !close.has(g); dy++) for (let dx = -m; dx <= m; dx++) {
        const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= G || yy >= G) continue;
        const h = grid[yy * G + xx]; if (h >= 0 && h !== g && !stacked.some(([p, q]) => (p === g && q === h) || (p === h && q === g))) { close.add(g); close.add(h); break; }
      }
    }
  }
  // ilha passando por cima dela mesma sem triângulo virado (LSCM em região que não planifica)
  const selfOv = [...selfHit].filter(([g, n]) => n > Math.max(4, 0.02 * (pixAll.get(g) || 0))).map(([g]) => isl[g]).filter(i => i && !out.find(p => p.id === 'folded' && p.islands.includes(i)));
  if (selfOv.length) { const fo = out.find(p => p.id === 'folded'); if (fo) fo.islands.push(...selfOv); else out.push({ id: 'folded', sev: 'erro', title: 'Ilhas dobradas', desc: 'A ilha se sobrepõe a si mesma: a textura aparece duplicada e distorcida.', islands: selfOv, fix: 'unwrap' }); }
  if (ov.length) {
    const ids = new Set(); ov.forEach(p => p.forEach(x => ids.add(x)));
    out.push({ id: 'overlap', sev: 'erro', title: 'Ilhas sobrepostas', desc: `${ov.length} par(es) de ilhas compartilhando pixels sem espelhamento intencional.`, islands: [...ids].map(i => isl[i]), fix: 'pack' });
  }
  if (stacked.length) {
    const ids = new Set(); stacked.forEach(p => p.forEach(x => ids.add(x)));
    out.push({ id: 'stacked', sev: 'info', title: 'Sobreposição intencional', desc: `${stacked.length} par(es) de ilhas idênticas sobrepostas (espelhamento ou cópia). Válido, mas as duas recebem a mesma iluminação no bake.`, islands: [...ids].map(i => isl[i]), fix: 'unstack' });
    // ilha virada que faz parte de um espelho de propósito não é problema
    const fl = out.find(p => p.id === 'flipped');
    if (fl) { fl.islands = fl.islands.filter(i => !ids.has(isl.indexOf(i))); if (!fl.islands.length) out.splice(out.indexOf(fl), 1); }
  }
  if (close.size && !ov.length) out.push({ id: 'margin', sev: 'aviso', title: `Margem menor que ${marginPx}px`, desc: 'Ilhas muito próximas: as cores vazam entre elas nos mipmaps.', islands: [...close].map(i => isl[i]), fix: 'pack' });
  // uso da textura
  let cov = 0; for (const i of leaders) cov += islandAreas(mesh, i).a2;
  cov /= mats.length;
  if (cov < 0.5 && !outside.length) out.push({ id: 'usage', sev: 'aviso', title: `Aproveitamento de ${Math.round(cov * 100)}%`, desc: 'Espaço livre na textura: um empacotamento melhor aumenta a resolução.', islands: [], fix: 'pack' });
  // costuras muito à vista (se a visibilidade já foi calculada)
  if (vis) {
    const seen = [];
    mesh.edges.forEach((e, ei) => { if (e.cut && e.faces.length > 1 && edgeVisibility(mesh, vis, e) > 0.55) seen.push(ei); });
    if (seen.length) out.push({ id: 'seams', sev: 'aviso', title: 'Costuras expostas', desc: `${seen.length} aresta(s) de costura em áreas de alta visibilidade.`, edges: seen, fix: 'hide' });
  }
  return out;
}
