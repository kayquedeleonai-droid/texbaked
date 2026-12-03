// TexBaked UV: algoritmos de abertura, retificação, densidade e organização.

// ---------- LSCM (mapas conformes por mínimos quadrados) ----------
// Resolve por gradiente conjugado nas equações normais, sem montar matriz.
export function lscm(mesh, island) {
  const faces = island.faces;
  const ids = new Map(); // índice de UV -> variável
  for (const fi of faces) for (const t of mesh.faces[fi].t) if (!ids.has(t)) ids.set(t, ids.size);
  const n = ids.size;
  if (n < 3) return;
  // posição 3D de cada variável (qualquer canto serve: mesmo vértice)
  const p3 = new Array(n);
  for (const fi of faces) { const f = mesh.faces[fi]; f.t.forEach((t, k) => { p3[ids.get(t)] = mesh.pos[f.v[k]]; }); }
  // triângulos com coeficientes complexos
  const tri = [];
  for (const fi of faces) {
    const f = mesh.faces[fi];
    for (let i = 1; i + 1 < f.v.length; i++) {
      const a = ids.get(f.t[0]), b = ids.get(f.t[i]), c = ids.get(f.t[i + 1]);
      const P0 = p3[a], P1 = p3[b], P2 = p3[c];
      const e1 = [P1[0] - P0[0], P1[1] - P0[1], P1[2] - P0[2]], e2 = [P2[0] - P0[0], P2[1] - P0[1], P2[2] - P0[2]];
      const l1 = Math.hypot(...e1); if (l1 < 1e-12) continue;
      const x = [e1[0] / l1, e1[1] / l1, e1[2] / l1];
      const nn = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
      const area2 = Math.hypot(...nn); if (area2 < 1e-14) continue;
      const y = [(nn[1] * x[2] - nn[2] * x[1]) / area2, (nn[2] * x[0] - nn[0] * x[2]) / area2, (nn[0] * x[1] - nn[1] * x[0]) / area2];
      const x1 = 0, y1 = 0, x2 = l1, y2 = 0;
      const x3 = e2[0] * x[0] + e2[1] * x[1] + e2[2] * x[2], y3 = e2[0] * y[0] + e2[1] * y[1] + e2[2] * y[2];
      const s = 1 / Math.sqrt(area2);
      tri.push([a, b, c, (x3 - x2) * s, (y3 - y2) * s, (x1 - x3) * s, (y1 - y3) * s, (x2 - x1) * s, (y2 - y1) * s]);
    }
  }
  if (!tri.length) return;
  // pinos: os dois vértices mais distantes (aprox.)
  let pa = 0, pb = 0, best = -1;
  const far = from => { let bi = from, bd = -1; for (let i = 0; i < n; i++) { const d = (p3[i][0] - p3[from][0]) ** 2 + (p3[i][1] - p3[from][1]) ** 2 + (p3[i][2] - p3[from][2]) ** 2; if (d > bd) { bd = d; bi = i; } } return [bi, bd]; };
  [pa] = far(0); [pb, best] = far(pa);
  const dist = Math.sqrt(best) || 1;
  // chute inicial: projeção no plano médio, alinhada aos pinos
  let nx = 0, ny = 0, nz = 0;
  for (const fi of faces) { const fnm = mesh.faceNormal(fi), ar = mesh.faceArea3D(fi); nx += fnm[0] * ar; ny += fnm[1] * ar; nz += fnm[2] * ar; }
  let nl = Math.hypot(nx, ny, nz) || 1; nx /= nl; ny /= nl; nz /= nl;
  let ax = [p3[pb][0] - p3[pa][0], p3[pb][1] - p3[pa][1], p3[pb][2] - p3[pa][2]];
  const dn = ax[0] * nx + ax[1] * ny + ax[2] * nz; ax = [ax[0] - nx * dn, ax[1] - ny * dn, ax[2] - nz * dn];
  let al = Math.hypot(...ax); if (al < 1e-9) { ax = Math.abs(nx) < 0.9 ? [1, 0, 0] : [0, 1, 0]; al = 1; }
  ax = ax.map(v => v / al);
  const ay = [ny * ax[2] - nz * ax[1], nz * ax[0] - nx * ax[2], nx * ax[1] - ny * ax[0]];
  const U = new Float64Array(n), V = new Float64Array(n);
  for (let i = 0; i < n; i++) { const d = [p3[i][0] - p3[pa][0], p3[i][1] - p3[pa][1], p3[i][2] - p3[pa][2]]; U[i] = d[0] * ax[0] + d[1] * ax[1] + d[2] * ax[2]; V[i] = d[0] * ay[0] + d[1] * ay[1] + d[2] * ay[2]; }
  const pinned = new Uint8Array(n); pinned[pa] = pinned[pb] = 1;
  U[pa] = 0; V[pa] = 0; U[pb] = dist; V[pb] = 0;
  // operador: e_t = Σ w_j u_j (complexo); grad_j += conj(w_j) e_t
  const apply = (xu, xv, gu, gv, onlyFree) => {
    gu.fill(0); gv.fill(0);
    for (const T of tri) {
      let er = 0, ei = 0;
      for (let k = 0; k < 3; k++) {
        const j = T[k]; if (onlyFree && pinned[j]) continue;
        const wr = T[3 + k * 2], wi = T[4 + k * 2];
        er += wr * xu[j] - wi * xv[j]; ei += wr * xv[j] + wi * xu[j];
      }
      for (let k = 0; k < 3; k++) {
        const j = T[k]; if (pinned[j]) continue;
        const wr = T[3 + k * 2], wi = T[4 + k * 2];
        gu[j] += wr * er + wi * ei; gv[j] += wr * ei - wi * er;
      }
    }
  };
  // b = -A^T (A_pinned x_pinned)
  const pu = new Float64Array(n), pv = new Float64Array(n);
  pu[pa] = U[pa]; pv[pa] = V[pa]; pu[pb] = U[pb]; pv[pb] = V[pb];
  const bu = new Float64Array(n), bv = new Float64Array(n);
  {
    for (const T of tri) {
      let er = 0, ei = 0;
      for (let k = 0; k < 3; k++) { const j = T[k]; if (!pinned[j]) continue; const wr = T[3 + k * 2], wi = T[4 + k * 2]; er += wr * pu[j] - wi * pv[j]; ei += wr * pv[j] + wi * pu[j]; }
      for (let k = 0; k < 3; k++) { const j = T[k]; if (pinned[j]) continue; const wr = T[3 + k * 2], wi = T[4 + k * 2]; bu[j] -= wr * er + wi * ei; bv[j] -= wr * ei - wi * er; }
    }
  }
  const xu = U.slice(), xv = V.slice();
  for (let i = 0; i < n; i++) if (pinned[i]) { xu[i] = 0; xv[i] = 0; }
  const Au = new Float64Array(n), Av = new Float64Array(n);
  apply(xu, xv, Au, Av, true);
  const ru = new Float64Array(n), rv = new Float64Array(n);
  for (let i = 0; i < n; i++) { if (pinned[i]) continue; ru[i] = bu[i] - Au[i]; rv[i] = bv[i] - Av[i]; }
  const du = ru.slice(), dv = rv.slice();
  const dot = (a1, a2, b1, b2) => { let s = 0; for (let i = 0; i < n; i++) s += a1[i] * b1[i] + a2[i] * b2[i]; return s; };
  let rr = dot(ru, rv, ru, rv);
  const rr0 = rr;
  const maxIt = Math.min(4000, 40 + n * 3);
  for (let it = 0; it < maxIt && rr > 1e-20 * Math.max(rr0, 1e-30); it++) {
    apply(du, dv, Au, Av, true);
    const dAd = dot(du, dv, Au, Av); if (dAd <= 0) break;
    const alpha = rr / dAd;
    for (let i = 0; i < n; i++) { if (pinned[i]) continue; xu[i] += alpha * du[i]; xv[i] += alpha * dv[i]; ru[i] -= alpha * Au[i]; rv[i] -= alpha * Av[i]; }
    const rn = dot(ru, rv, ru, rv);
    const beta = rn / rr; rr = rn;
    for (let i = 0; i < n; i++) { if (pinned[i]) continue; du[i] = ru[i] + beta * du[i]; dv[i] = rv[i] + beta * dv[i]; }
  }
  xu[pa] = U[pa]; xv[pa] = V[pa]; xu[pb] = U[pb]; xv[pb] = V[pb];
  for (const [t, j] of ids) mesh.uv[t] = [xu[j], xv[j]];
  // se ficou espelhado, desvira
  let signed = 0; for (const fi of faces) signed += mesh.faceAreaUV(fi);
  if (signed < 0) for (const t of ids.keys()) mesh.uv[t][0] = -mesh.uv[t][0];
}

// ---------- abertura inteligente: costuras automáticas por regiões de normal parecida ----------
export function smartSeams(mesh, angleDeg = 66, faceSet = null) {
  const cosT = Math.cos(angleDeg * Math.PI / 180);
  const F = mesh.faces.length;
  const normals = mesh.faces.map((_, i) => mesh.faceNormal(i));
  const areas = mesh.faces.map((_, i) => mesh.faceArea3D(i));
  const chart = new Int32Array(F).fill(-1);
  const inSet = faceSet ? new Set(faceSet) : null;
  const order = [...Array(F).keys()].filter(i => !inSet || inSet.has(i)).sort((a, b) => areas[b] - areas[a]);
  const neighbors = fi => mesh.faces[fi].e.flatMap(ei => mesh.edges[ei].faces.map(([g]) => [g, ei])).filter(([g]) => g !== fi);
  let nc = 0;
  for (const seed of order) {
    if (chart[seed] >= 0) continue;
    const c = nc++;
    let sum = normals[seed].map(v => v * areas[seed]);
    const queue = [seed]; chart[seed] = c;
    while (queue.length) {
      const f = queue.shift();
      for (const [g] of neighbors(f)) {
        if (chart[g] >= 0 || (inSet && !inSet.has(g))) continue;
        const l = Math.hypot(...sum) || 1, avg = sum.map(v => v / l), ng = normals[g];
        const da = avg[0] * ng[0] + avg[1] * ng[1] + avg[2] * ng[2];
        const nf = normals[f], dl = nf[0] * ng[0] + nf[1] * ng[1] + nf[2] * ng[2];
        if (da >= cosT && dl >= Math.cos(Math.min(angleDeg, 80) * Math.PI / 180)) {
          chart[g] = c; queue.push(g);
          sum = sum.map((v, k) => v + ng[k] * areas[g]);
        }
      }
    }
  }
  for (const e of mesh.edges) {
    if (e.faces.length < 2) continue;
    const fs = e.faces.map(([f]) => f);
    if (inSet && !fs.some(f => inSet.has(f))) continue;
    e.cut = fs.some(f => chart[f] !== chart[fs[0]]) || mesh.faces[fs[0]].mat !== mesh.faces[fs[1]]?.mat;
  }
  return nc;
}

// ---------- retificar (grade de quads): cilindro vira retângulo na proporção certa ----------
export function rectify(mesh, island) {
  const faces = island.faces;
  if (faces.some(fi => mesh.faces[fi].v.length !== 4)) return { ok: false, reason: 'A ilha precisa ser só de quads (4 lados).' };
  const faceSet = new Set(faces);
  const grid = new Map(); // índice de UV -> [i, j]
  // começa pelo quad mais "central" (maior)
  const start = faces.reduce((a, b) => mesh.faceArea3D(a) > mesh.faceArea3D(b) ? a : b);
  const f0 = mesh.faces[start];
  [[0, 0], [1, 0], [1, 1], [0, 1]].forEach((g, k) => grid.set(f0.t[k], g));
  const done = new Set([start]);
  const queue = [start];
  let conflicts = 0;
  while (queue.length) {
    const fi = queue.shift(), f = mesh.faces[fi];
    for (let k = 0; k < 4; k++) {
      const ei = f.e[k], e = mesh.edges[ei];
      for (const [g] of e.faces) {
        if (g === fi || done.has(g) || !faceSet.has(g)) continue;
        const G = mesh.faces[g];
        // aresta compartilhada na face vizinha
        const ta = f.t[k], tb = f.t[(k + 1) % 4];
        const ia = G.t.indexOf(ta), ib = G.t.indexOf(tb);
        if (ia < 0 || ib < 0) continue; // separada por costura dentro da ilha
        const A = grid.get(ta), B = grid.get(tb);
        // direção perpendicular para fora da face atual
        const C = grid.get(f.t[(k + 2) % 4]);
        const d = [B[0] - A[0], B[1] - A[1]];
        let perp = [-d[1], d[0]];
        if ((C[0] - A[0]) * perp[0] + (C[1] - A[1]) * perp[1] > 0) perp = [d[1], -d[0]];
        // na vizinha: depois de b vem o canto oposto a a, etc.
        // G percorre b->a (ord 1) ou a->b; na = vizinho de a do outro lado, nb = vizinho de b
        const ord = (ib + 1) % 4 === ia ? 1 : -1;
        const na = G.t[ord === 1 ? (ia + 1) % 4 : (ia + 3) % 4], nb = G.t[ord === 1 ? (ib + 3) % 4 : (ib + 1) % 4];
        const setG = (t, val) => { const cur = grid.get(t); if (!cur) grid.set(t, val); else if (cur[0] !== val[0] || cur[1] !== val[1]) conflicts++; };
        setG(na, [A[0] + perp[0], A[1] + perp[1]]);
        setG(nb, [B[0] + perp[0], B[1] + perp[1]]);
        done.add(g); queue.push(g);
      }
    }
  }
  if (done.size < faces.length) return { ok: false, reason: 'A ilha não é uma grade contínua de quads.' };
  // larguras de coluna e alturas de linha = média do comprimento 3D das arestas
  const colLen = new Map(), rowLen = new Map(), colN = new Map(), rowN = new Map();
  const p3 = t => { for (const fi of faces) { const f = mesh.faces[fi], k = f.t.indexOf(t); if (k >= 0) return mesh.pos[f.v[k]]; } };
  const P3 = new Map(); for (const t of grid.keys()) P3.set(t, p3(t));
  for (const fi of faces) {
    const f = mesh.faces[fi];
    for (let k = 0; k < 4; k++) {
      const a = f.t[k], b = f.t[(k + 1) % 4], A = grid.get(a), B = grid.get(b);
      const L = Math.hypot(P3.get(a)[0] - P3.get(b)[0], P3.get(a)[1] - P3.get(b)[1], P3.get(a)[2] - P3.get(b)[2]);
      if (A[1] === B[1]) { const c = Math.min(A[0], B[0]); colLen.set(c, (colLen.get(c) || 0) + L); colN.set(c, (colN.get(c) || 0) + 1); }
      else { const r = Math.min(A[1], B[1]); rowLen.set(r, (rowLen.get(r) || 0) + L); rowN.set(r, (rowN.get(r) || 0) + 1); }
    }
  }
  const cum = (lenMap, nMap) => {
    const keys = [...lenMap.keys()].sort((a, b) => a - b);
    const lo = keys.length ? keys[0] : 0, hi = keys.length ? keys[keys.length - 1] + 1 : 1;
    const pos = new Map(); let acc = 0; pos.set(lo, 0);
    for (let c = lo; c < hi; c++) { acc += lenMap.has(c) ? lenMap.get(c) / nMap.get(c) : 0; pos.set(c + 1, acc); }
    return pos;
  };
  const cu = cum(colLen, colN), cv = cum(rowLen, rowN);
  for (const [t, [i, j]] of grid) mesh.uv[t] = [cu.get(i) ?? 0, cv.get(j) ?? 0];
  return { ok: true, conflicts, cols: cu.size - 1, rows: cv.size - 1 };
}

// ---------- utilidades de ilha ----------
export function islandBounds(mesh, island) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const t of island.uvs) { const [u, v] = mesh.uv[t]; if (u < x0) x0 = u; if (u > x1) x1 = u; if (v < y0) y0 = v; if (v > y1) y1 = v; }
  return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 };
}
export function islandAreas(mesh, island) {
  let a3 = 0, a2 = 0;
  for (const fi of island.faces) { a3 += mesh.faceArea3D(fi); a2 += Math.abs(mesh.faceAreaUV(fi)); }
  return { a3, a2 };
}
export function transformIsland(mesh, island, fn) { for (const t of island.uvs) mesh.uv[t] = fn(mesh.uv[t]); }

// texels por metro: lado da textura * sqrt(área UV / área 3D)
export function texelDensity(mesh, island, texSize) {
  const { a3, a2 } = islandAreas(mesh, island);
  return a3 > 0 ? texSize * Math.sqrt(a2 / a3) : 0;
}
// deixa todas as ilhas com a mesma densidade (vezes a importância), sem mexer no centro
export function equalizeDensity(mesh, islands, { useImportance = true } = {}) {
  for (const isl of islands) {
    const { a3, a2 } = islandAreas(mesh, isl);
    if (a2 <= 0 || a3 <= 0) continue;
    const s = Math.sqrt(a3 / a2) * (useImportance ? isl.importance : 1);
    const b = islandBounds(mesh, isl), cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
    transformIsland(mesh, isl, ([u, v]) => [cx + (u - cx) * s, cy + (v - cy) * s]);
  }
}

// gira a ilha para a menor caixa (casco convexo, pinças rotativas)
export function minAreaRotate(mesh, island, axisAlign = true) {
  const pts = island.uvs.map(t => mesh.uv[t]);
  const hull = convexHull(pts);
  if (hull.length < 3) return 0;
  let bestA = Infinity, bestAng = 0;
  for (let i = 0; i < hull.length; i++) {
    const p = hull[i], q = hull[(i + 1) % hull.length];
    const ang = Math.atan2(q[1] - p[1], q[0] - p[0]);
    const c = Math.cos(-ang), s = Math.sin(-ang);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [u, v] of hull) { const x = u * c - v * s, y = u * s + v * c; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    const a = (x1 - x0) * (y1 - y0);
    if (a < bestA - 1e-12) { bestA = a; bestAng = ang; }
  }
  rotateIsland(mesh, island, -bestAng);
  // deixa em pé (mais alta que larga) para empilhar melhor
  const b = islandBounds(mesh, island);
  if (axisAlign && b.w > b.h) rotateIsland(mesh, island, Math.PI / 2);
  return bestAng;
}
export function rotateIsland(mesh, island, ang) {
  const b = islandBounds(mesh, island), cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2, c = Math.cos(ang), s = Math.sin(ang);
  transformIsland(mesh, island, ([u, v]) => [cx + (u - cx) * c - (v - cy) * s, cy + (u - cx) * s + (v - cy) * c]);
}
function convexHull(points) {
  const p = points.map(a => [a[0], a[1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cr = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = [], up = [];
  for (const q of p) { while (lo.length >= 2 && cr(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (up.length >= 2 && cr(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop(); up.push(q); }
  up.pop(); lo.pop(); return lo.concat(up);
}

// ---------- organizar (empacotar) ----------
// MaxRects (melhor lado curto) com giro de 90°; busca a maior escala que cabe.
// cada material é um texture set = sua própria textura: organiza cada um no seu quadrado 0–1
export function pack(mesh, islands, opts = {}) {
  const by = new Map();
  for (const isl of islands) { const m = mesh.faces[isl.faces[0]]?.mat ?? 0; if (!by.has(m)) by.set(m, []); by.get(m).push(isl); }
  let last;
  for (const list of by.values()) {
    last = packGroup(mesh, list, opts);
    // peça minúscula (parafuso, rebite) some no jogo: garante um tamanho mínimo em pixels e reorganiza
    const minPx = opts.minPx ?? 6, ts = opts.texSize || 1024;
    if (!minPx || !last) continue;
    let grew = 0;
    for (const isl of list) {
      const b = islandBounds(mesh, isl), size = Math.max(b.w, b.h) * ts;
      if (size > 0 && size < minPx) { const k = minPx / size, cx = b.x0 + b.w / 2, cy = b.y0 + b.h / 2; transformIsland(mesh, isl, ([u, v]) => [cx + (u - cx) * k, cy + (v - cy) * k]); grew++; }
    }
    if (grew) last = packGroup(mesh, list, { ...opts, normalize: false });
  }
  return last;
}
function packGroup(mesh, islands, { margin = 4 / 1024, rotate = true, normalize = true, useImportance = true, shape = true } = {}) {
  if (!islands.length) return 0;
  if (normalize) equalizeDensity(mesh, islands, { useImportance });
  if (rotate) for (const isl of islands) minAreaRotate(mesh, isl, true);
  const boxes = islands.map((isl, i) => ({ i, ...islandBounds(mesh, isl) }));
  const tryPack = scale => {
    const free = [{ x: 0, y: 0, w: 1, h: 1 }], out = [];
    const order = [...boxes].sort((a, b) => Math.max(b.w, b.h) - Math.max(a.w, a.h) || b.w * b.h - a.w * a.h);
    for (const b of order) {
      const W = b.w * scale + margin, H = b.h * scale + margin;
      let best = null;
      for (const r of free) {
        for (const rot of rotate ? [false, true] : [false]) {
          const w = rot ? H : W, h = rot ? W : H;
          if (w <= r.w + 1e-12 && h <= r.h + 1e-12) {
            const score = Math.min(r.w - w, r.h - h), score2 = Math.max(r.w - w, r.h - h);
            if (!best || score < best.s || (score === best.s && score2 < best.s2)) best = { x: r.x, y: r.y, w, h, rot, s: score, s2: score2 };
          }
        }
      }
      if (!best) return null;
      out.push({ b, ...best });
      // divide os retângulos livres (MaxRects)
      const used = { x: best.x, y: best.y, w: best.w, h: best.h };
      for (let k = free.length - 1; k >= 0; k--) {
        const r = free[k];
        if (used.x >= r.x + r.w || used.x + used.w <= r.x || used.y >= r.y + r.h || used.y + used.h <= r.y) continue;
        free.splice(k, 1);
        if (used.x > r.x) free.push({ x: r.x, y: r.y, w: used.x - r.x, h: r.h });
        if (used.x + used.w < r.x + r.w) free.push({ x: used.x + used.w, y: r.y, w: r.x + r.w - used.x - used.w, h: r.h });
        if (used.y > r.y) free.push({ x: r.x, y: r.y, w: r.w, h: used.y - r.y });
        if (used.y + used.h < r.y + r.h) free.push({ x: r.x, y: used.y + used.h, w: r.w, h: r.y + r.h - used.y - used.h });
      }
      for (let a = free.length - 1; a >= 0; a--) for (let c = 0; c < free.length; c++) {
        if (a === c) continue; const A = free[a], C = free[c];
        if (A.x >= C.x && A.y >= C.y && A.x + A.w <= C.x + C.w && A.y + A.h <= C.y + C.h) { free.splice(a, 1); break; }
      }
    }
    return out;
  };
  const total = boxes.reduce((s, b) => s + b.w * b.h, 0) || 1;
  let lo = 0, hi = 1.2 / Math.sqrt(total), bestRes = null, bestS = 0;
  // garante um "hi" que não cabe
  while (tryPack(hi)) { lo = hi; hi *= 1.5; if (hi > 1e6) break; }
  for (let it = 0; it < 22; it++) {
    const mid = (lo + hi) / 2, r = tryPack(mid);
    if (r) { lo = mid; bestRes = r; bestS = mid; } else hi = mid;
  }
  if (!bestRes) { bestRes = tryPack(lo); bestS = lo; }
  if (!bestRes) return 0;
  // tenta encaixar pelo formato; se ganhar espaço, fica com ele
  if (shape && islands.length <= 400) {
    const snap = islands.map(isl => { const ts = new Set(); isl.faces.forEach(f => mesh.faces[f].t.forEach(t => ts.add(t))); return [...ts].map(t => [t, mesh.uv[t].slice()]); });
    const s2 = packRaster(mesh, islands, { margin, rotate, startScale: bestS });
    if (s2) return s2;
    snap.forEach(list => list.forEach(([t, uv]) => { mesh.uv[t] = uv; }));
  }
  for (const p of bestRes) {
    const isl = islands[p.b.i];
    const { x0, y0, w, h } = p.b;
    transformIsland(mesh, isl, ([u, v]) => {
      let x = (u - x0) * bestS, y = (v - y0) * bestS;
      if (p.rot) { const t = x; x = h * bestS - y; y = t; }
      return [p.x + margin / 2 + x, p.y + margin / 2 + y];
    });
  }
  return bestS;
}

// ---------- weld (costurar): junta a ilha B na A pela aresta escolhida ----------
export function stitchEdge(mesh, ei) {
  const e = mesh.edges[ei];
  if (e.faces.length < 2) return false;
  mesh.computeIslands();
  const [fa] = e.faces[0], [fb] = e.faces[1];
  const ia = mesh.faceIsland[fa], ib = mesh.faceIsland[fb];
  const ta1 = mesh.cornerUV(fa, e.a), ta2 = mesh.cornerUV(fa, e.b);
  const tb1 = mesh.cornerUV(fb, e.a), tb2 = mesh.cornerUV(fb, e.b);
  if (ia !== ib) {
    // semelhança que leva (tb1,tb2) para (ta1,ta2)
    const A1 = mesh.uv[ta1], A2 = mesh.uv[ta2], B1 = mesh.uv[tb1], B2 = mesh.uv[tb2];
    const da = [A2[0] - A1[0], A2[1] - A1[1]], db = [B2[0] - B1[0], B2[1] - B1[1]];
    const la = Math.hypot(...da), lb = Math.hypot(...db) || 1e-12;
    const s = la / lb, ang = Math.atan2(da[1], da[0]) - Math.atan2(db[1], db[0]);
    const c = Math.cos(ang) * s, sn = Math.sin(ang) * s;
    const isl = mesh.islands[ib];
    // se a ilha B ficaria espelhada, espelha antes
    transformIsland(mesh, isl, ([u, v]) => { const x = u - B1[0], y = v - B1[1]; return [A1[0] + x * c - y * sn, A1[1] + x * sn + y * c]; });
    let signed = 0; for (const fi of isl.faces) signed += mesh.faceAreaUV(fi);
    if (signed < 0) {
      // espelha pela reta da aresta
      const d = [da[0] / (la || 1), da[1] / (la || 1)];
      transformIsland(mesh, isl, ([u, v]) => { const x = u - A1[0], y = v - A1[1], p = x * d[0] + y * d[1]; return [A1[0] + 2 * p * d[0] - x, A1[1] + 2 * p * d[1] - y]; });
    }
  }
  e.cut = false;
  mesh.rebuildFromCuts();
  return true;
}

// ---------- métricas de esticamento (0 = perfeito) ----------
export function faceStretch(mesh, island) {
  const { a3, a2 } = islandAreas(mesh, island);
  const ratio = a3 > 0 ? a2 / a3 : 1;
  const out = new Map();
  for (const fi of island.faces) {
    const A3 = mesh.faceArea3D(fi), A2 = Math.abs(mesh.faceAreaUV(fi));
    const r = A3 > 0 ? (A2 / A3) / ratio : 1;
    out.set(fi, mesh.faceAreaUV(fi) < 0 ? 2 : Math.min(1, Math.abs(Math.log2(Math.max(r, 1e-6))) / 1.5));
  }
  return out;
}

// ---------- abertura inteligente completa ----------
// Tubos de quads (retopo de personagem: braço, perna, tronco, pescoço). Num low poly de 8 lados as faces vizinhas
// dobram 45°, então a busca por região lisa não acha o cilindro; aqui a topologia manda: anéis fechados de quads
// (andando sempre pela aresta oposta) que se encostam formam o tubo, e a costura é uma coluna de arestas contínua.
export function quadTubes(mesh, { inSet = null, hideDir = [0, 0, -1], minBands = 2 } = {}) {
  const F = mesh.faces, E = mesh.edges, P = mesh.pos;
  const ok = fi => F[fi].v.length === 4 && (!inSet || inSet.has(fi));
  const across = (fi, ei) => { const fs = E[ei].faces; if (fs.length !== 2) return -1; const g = fs[0][0] === fi ? fs[1][0] : fs[0][0]; return ok(g) ? g : -1; };
  const opp = (fi, ei) => { const k = F[fi].e.indexOf(ei); return F[fi].e[(k + 2) % 4]; };
  // anéis fechados
  const rings = [], seenDir = new Set();
  for (let f0 = 0; f0 < F.length; f0++) {
    if (!ok(f0)) continue;
    for (const k of [0, 1]) {
      const e0 = F[f0].e[k];
      if (seenDir.has(f0 + ':' + e0)) continue;
      const faces = [], rungs = [];
      let f = f0, e = e0, closed = false;
      for (let it = 0; it < 400; it++) {
        faces.push(f); rungs.push(e); seenDir.add(f + ':' + e); seenDir.add(f + ':' + opp(f, e));
        const eo = opp(f, e), g = across(f, eo);
        if (g < 0) break;
        if (g === f0) { closed = eo === e0; break; }
        if (faces.includes(g)) break;
        f = g; e = eo;
      }
      if (closed && faces.length >= 4) rings.push({ faces, rungs, side: new Set() });
    }
  }
  if (!rings.length) return [];
  // cada quad fica no anel mais curto (a volta do tubo, não o comprimento)
  const owner = new Int32Array(F.length).fill(-1);
  rings.sort((a, b) => a.faces.length - b.faces.length);
  rings.forEach((r, ri) => { if (r.faces.some(f => owner[f] >= 0)) { r.dead = true; return; } r.faces.forEach(f => owner[f] = ri); });
  const live = rings.filter(r => !r.dead);
  // arestas laterais (os dois laços de arestas que limitam a faixa)
  for (const r of live) { const rs = new Set(r.rungs); for (const f of r.faces) for (const ei of F[f].e) if (!rs.has(ei)) r.side.add(ei); }
  // faixas vizinhas = mesmo número de faces e laço lateral em comum
  const byEdge = new Map(); live.forEach((r, i) => r.side.forEach(ei => { (byEdge.get(ei) || byEdge.set(ei, []).get(ei)).push(i); }));
  const par = live.map((_, i) => i), fd = x => { while (par[x] !== x) { par[x] = par[par[x]]; x = par[x]; } return x; };
  const adj = live.map(() => new Set());
  for (const L of byEdge.values()) if (L.length === 2) { const [a, b] = L; if (live[a].faces.length === live[b].faces.length) { adj[a].add(b); adj[b].add(a); par[fd(a)] = fd(b); } }
  const groups = new Map(); live.forEach((_, i) => { const g = fd(i); (groups.get(g) || groups.set(g, []).get(g)).push(i); });
  const out = [];
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  for (const G of groups.values()) {
    if (G.length < minBands) continue;
    // ordem ao longo do tubo
    let start = G.find(i => [...adj[i]].filter(j => G.includes(j)).length <= 1) ?? G[0];
    const order = [start], used = new Set([start]);
    for (;;) { const nx = [...adj[order[order.length - 1]]].find(j => !used.has(j)); if (nx === undefined) break; order.push(nx); used.add(nx); }
    if (order.length < G.length) continue; // ramificado: deixa para o caminho normal
    const faces = order.flatMap(i => live[i].faces);
    // eixo: da primeira para a última faixa (tubo dobrado no cotovelo continua certo localmente na costura)
    const cen = r => { let c = [0, 0, 0], n = 0; for (const f of r.faces) for (const p of F[f].v) { c[0] += P[p][0]; c[1] += P[p][1]; c[2] += P[p][2]; n++; } return c.map(x => x / n); };
    const c0 = cen(live[order[0]]), c1 = cen(live[order[order.length - 1]]);
    let axis = sub(c1, c0); const al = Math.hypot(...axis);
    if (al < 1e-9) continue;
    axis = axis.map(x => x / al);
    // coluna de costura: no primeiro anel, a aresta-degrau mais escondida; depois sempre a que continua a anterior
    const seam = new Set();
    let prev = null;
    for (const ri of order) {
      const r = live[ri], cc = cen(r);
      let pick = -1;
      if (prev) { const ea = E[prev]; for (const ei of r.rungs) { const e = E[ei]; if (ei !== prev && (e.a === ea.a || e.a === ea.b || e.b === ea.a || e.b === ea.b)) { pick = ei; break; } } }
      if (pick < 0) {
        let bd = -Infinity;
        for (const ei of r.rungs) { const e = E[ei], m = sub([(P[e.a][0] + P[e.b][0]) / 2, (P[e.a][1] + P[e.b][1]) / 2, (P[e.a][2] + P[e.b][2]) / 2], cc); const d = (m[0] * hideDir[0] + m[1] * hideDir[1] + m[2] * hideDir[2]) / (Math.hypot(...m) || 1); if (d > bd) { bd = d; pick = ei; } }
      }
      seam.add(pick); prev = pick;
    }
    const u0 = perp(axis), v0 = cross3(axis, u0);
    out.push({ faces, axis, u0, v0, seam, bands: order.length, sides: live[order[0]].faces.length });
  }
  return out;
}

// 1) acha cilindros (canos, barris, cabos): regiões lisas cujas normais giram em volta de um eixo
// 2) cada cilindro vira UMA ilha com UMA costura no lado escondido (oposto à câmera)
// 3) o resto é dividido por ângulo; tudo é aberto (cilindro de quads = retificado) e organizado
export function smartUnwrap(mesh, { angle = 66, cylinders = true, hideDir = [0, 0, -1], faceSet = null, packOpts = {}, faceVis = null, chart = null, merge = true, edgeVis = null, maxStretch = 1.12 } = {}) {
  const inSet = faceSet ? new Set(faceSet) : null;
  const normals = mesh.faces.map((_, i) => mesh.faceNormal(i));
  const dihedralOK = (e, maxDeg) => {
    if (e.faces.length !== 2) return false;
    const a = normals[e.faces[0][0]], b = normals[e.faces[1][0]];
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2] >= Math.cos(maxDeg * Math.PI / 180);
  };
  const cyl = [];
  const cylFace = new Int32Array(mesh.faces.length).fill(-1);
  if (cylinders) {
    for (const t of quadTubes(mesh, { inSet, hideDir })) { const id = cyl.length; cyl.push(t); for (const f of t.faces) cylFace[f] = id; }
    // regiões lisas (até 35° entre faces vizinhas)
    const parent = mesh.faces.map((_, i) => i);
    const find = x => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
    for (const e of mesh.edges) {
      if (!dihedralOK(e, 35)) continue;
      const [f, g] = [e.faces[0][0], e.faces[1][0]];
      if (inSet && (!inSet.has(f) || !inSet.has(g))) continue;
      if (mesh.faces[f].mat !== mesh.faces[g].mat) continue;
      parent[find(f)] = find(g);
    }
    const regions = new Map();
    mesh.faces.forEach((_, i) => { if (inSet && !inSet.has(i)) return; const r = find(i); if (!regions.has(r)) regions.set(r, []); regions.get(r).push(i); });
    for (const faces of regions.values()) {
      if (faces.length < 6 || faces.some(f => cylFace[f] >= 0)) continue;
      // eixo = direção com menor variância das normais
      const C = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
      for (const f of faces) { const n = normals[f], w = mesh.faceArea3D(f); for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) C[a][b] += n[a] * n[b] * w; }
      const { vals, vecs } = eigen3(C);
      const k = vals.indexOf(Math.min(...vals));
      const axis = [vecs[0][k], vecs[1][k], vecs[2][k]];
      if (faces.some(f => Math.abs(normals[f][0] * axis[0] + normals[f][1] * axis[1] + normals[f][2] * axis[2]) > 0.3)) continue;
      // precisa dar a volta (anel fechado): ângulos das normais cobrindo > 300°
      const u0 = perp(axis), v0 = cross3(axis, u0);
      const angs = faces.map(f => Math.atan2(dot3(normals[f], v0), dot3(normals[f], u0))).sort((a, b) => a - b);
      let gap = angs[0] + 2 * Math.PI - angs[angs.length - 1];
      for (let i = 1; i < angs.length; i++) gap = Math.max(gap, angs[i] - angs[i - 1]);
      if (gap > Math.PI / 3) continue;
      const id = cyl.length;
      cyl.push({ faces, axis, u0, v0 });
      for (const f of faces) cylFace[f] = id;
    }
  }
  // costuras do resto por ângulo
  const rest = mesh.faces.map((_, i) => i).filter(i => cylFace[i] < 0 && (!inSet || inSet.has(i)));
  if (chart) chart(mesh, angle, rest); else smartSeams(mesh, angle, rest);
  let merged = null;
  // custo da costura: comprimento (alisa o serrote) × quanto é visto (empurra para o escondido)
  const elen = e => { const a = mesh.pos[e.a], b = mesh.pos[e.b]; return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]); };
  const seamCost = e => elen(e) * (edgeVis ? 0.15 + edgeVis(e) : 1);
  let relaxed = null;
  if (rest.length) relaxed = relaxSeamsToHidden(mesh, rest, seamCost, { angle: Math.min(85, angle + 10) });
  if (merge && rest.length) {
    merged = mergeCharts(mesh, rest, { edgeVis, maxStretch });
    // low poly (faces dobrando 45°: tampas, ombro, quadril de personagem) sobra em pedacinhos de 1-2 faces; uma segunda
    // passada aceita um pouco mais de esticamento para juntar esses cacos
    mesh.rebuildFromCuts();
    const restSet = new Set(rest), tiny = mesh.computeIslands().filter(i => i.faces.length <= 2 && i.faces.every(f => restSet.has(f))).length;
    if (tiny >= 4) { const m2 = mergeCharts(mesh, rest, { edgeVis, maxStretch: Math.max(maxStretch, 1.3) }); merged = { ...merged, second: m2 }; }
  }
  if (rest.length) { const r2 = relaxSeamsToHidden(mesh, rest, seamCost, { angle: 89 }); relaxed.moves2 = r2.moves; }
  // cilindros: corta em volta deles (fronteira) e uma linha no lado escondido
  for (const c of cyl) {
    const set = new Set(c.faces);
    if (c.seam) { for (const f of c.faces) for (const ei of mesh.faces[f].e) { const e = mesh.edges[ei]; const inside = e.faces.length === 2 && e.faces.every(([g]) => set.has(g)); e.cut = !inside || c.seam.has(ei); } continue; }
    // centro e ângulo escondido
    let cx = 0, cy = 0, cz = 0, cnt = 0;
    for (const f of c.faces) for (const p of mesh.faces[f].v) { cx += mesh.pos[p][0]; cy += mesh.pos[p][1]; cz += mesh.pos[p][2]; cnt++; }
    const ctr = [cx / cnt, cy / cnt, cz / cnt];
    const hd = [hideDir[0] - c.axis[0] * dot3(hideDir, c.axis), hideDir[1] - c.axis[1] * dot3(hideDir, c.axis), hideDir[2] - c.axis[2] * dot3(hideDir, c.axis)];
    const hideAng = Math.hypot(...hd) > 1e-6 ? Math.atan2(dot3(hd, c.v0), dot3(hd, c.u0)) : 0;
    const cand = [];
    for (const f of c.faces) for (const ei of mesh.faces[f].e) {
      const e = mesh.edges[ei];
      const fs = e.faces.map(([g]) => g);
      const inside = fs.length === 2 && fs.every(g => set.has(g));
      if (!inside) { e.cut = true; continue; }
      e.cut = false;
      const A = mesh.pos[e.a], B = mesh.pos[e.b];
      const d = [B[0] - A[0], B[1] - A[1], B[2] - A[2]], dl = Math.hypot(...d) || 1;
      if (Math.abs(dot3(d, c.axis)) / dl < 0.85) continue; // só arestas paralelas ao eixo
      const mid = [(A[0] + B[0]) / 2 - ctr[0], (A[1] + B[1]) / 2 - ctr[1], (A[2] + B[2]) / 2 - ctr[2]];
      const a = Math.atan2(dot3(mid, c.v0), dot3(mid, c.u0));
      let da = Math.abs(a - hideAng); if (da > Math.PI) da = 2 * Math.PI - da;
      cand.push([da, ei, a]);
    }
    if (!cand.length) continue;
    if (faceVis) {
      // escolhe a coluna de arestas que o jogador menos vê (soma da visibilidade das faces vizinhas)
      const cols = new Map();
      for (const [, ei, a] of cand) {
        const k = Math.round(a * 1000);
        let best = null; for (const kk of cols.keys()) if (Math.abs(kk - k) < 30) { best = kk; break; }
        const key = best ?? k;
        if (!cols.has(key)) cols.set(key, { edges: [], cost: 0 });
        const col = cols.get(key), e = mesh.edges[ei];
        col.edges.push(ei); col.cost += Math.max(...e.faces.map(([g]) => faceVis[g]));
      }
      let bestCol = null; for (const col of cols.values()) if (!bestCol || col.cost / col.edges.length < bestCol.cost / bestCol.edges.length) bestCol = col;
      for (const ei of bestCol.edges) mesh.edges[ei].cut = true;
      continue;
    }
    const best = Math.min(...cand.map(x => x[0]));
    const tol = best + 1e-3 + (2 * Math.PI / Math.max(8, c.faces.length)) * 0.5;
    // uma "coluna" de arestas: as mais próximas do ângulo escondido
    for (const [da, ei] of cand) if (da <= Math.min(tol, best + 0.2)) mesh.edges[ei].cut = true;
  }
  mesh.rebuildFromCuts();
  const islands = mesh.computeIslands();
  let rectified = 0;
  for (const isl of islands) {
    if (inSet && !isl.faces.some(f => inSet.has(f))) continue;
    const isCyl = isl.faces.every(f => cylFace[f] >= 0);
    if (isCyl && isl.faces.every(f => mesh.faces[f].v.length === 4) && rectify(mesh, isl).ok) { rectified++; continue; }
    lscm(mesh, isl);
  }
  const target = inSet ? islands.filter(i => i.faces.some(f => inSet.has(f))) : islands;
  pack(mesh, inSet ? target : islands, packOpts);
  return { islands: islands.length, cylinders: cyl.length, rectified, merged, relaxed };
}

const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
function perp(a) { const t = Math.abs(a[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]; const c = cross3(a, t); const l = Math.hypot(...c); return c.map(v => v / l); }
// autovalores/vetores de matriz simétrica 3x3 (Jacobi)
function eigen3(A) {
  const a = A.map(r => r.slice()), v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 50; sweep++) {
    let off = Math.abs(a[0][1]) + Math.abs(a[0][2]) + Math.abs(a[1][2]);
    if (off < 1e-12) break;
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
      if (Math.abs(a[p][q]) < 1e-15) continue;
      const th = (a[q][q] - a[p][p]) / (2 * a[p][q]);
      const t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1));
      const c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < 3; k++) { const akp = a[k][p], akq = a[k][q]; a[k][p] = c * akp - s * akq; a[k][q] = s * akp + c * akq; }
      for (let k = 0; k < 3; k++) { const apk = a[p][k], aqk = a[q][k]; a[p][k] = c * apk - s * aqk; a[q][k] = s * apk + c * aqk; }
      for (let k = 0; k < 3; k++) { const vkp = v[k][p], vkq = v[k][q]; v[k][p] = c * vkp - s * vkq; v[k][q] = s * vkp + c * vkq; }
    }
  }
  return { vals: [a[0][0], a[1][1], a[2][2]], vecs: v };
}

// ---------- juntar regiões (chart merging) ----------
// Abre um conjunto de faces sem costura por dentro, direto nas posições, e mede a distorção.
// Devolve o estiramento L2 (Sander) normalizado: 1 = perfeito; e quantos triângulos viraram.
export function chartStretch(mesh, faces) {
  const ids = new Map();
  for (const fi of faces) for (const v of mesh.faces[fi].v) if (!ids.has(v)) ids.set(v, ids.size);
  const n = ids.size; if (n < 3) return { stretch: 1, flips: 0 };
  const isl = { faces };
  // malha temporária: t = índice local (todas as faces da região compartilham vértices de UV)
  const tmp = { faces: faces.map(fi => ({ v: mesh.faces[fi].v, t: mesh.faces[fi].v.map(v => ids.get(v)) })), pos: mesh.pos, uv: new Array(n),
    faceNormal: i => mesh.faceNormal(faces[i]), faceArea3D: i => mesh.faceArea3D(faces[i]) };
  tmp.faceAreaUV = i => { const f = tmp.faces[i]; let a = 0; for (let k = 0; k < f.t.length; k++) { const p = tmp.uv[f.t[k]], q = tmp.uv[f.t[(k + 1) % f.t.length]]; a += p[0] * q[1] - q[0] * p[1]; } return a / 2; };
  lscm(tmp, { faces: faces.map((_, i) => i) });
  if (!tmp.uv[0]) return { stretch: Infinity, flips: 1 };
  let A3 = 0, A2 = 0;
  const rec = [];
  let flips = 0;
  tmp.faces.forEach((f, i) => {
    for (let k = 1; k + 1 < f.v.length; k++) {
      const P = [mesh.pos[f.v[0]], mesh.pos[f.v[k]], mesh.pos[f.v[k + 1]]], Q = [tmp.uv[f.t[0]], tmp.uv[f.t[k]], tmp.uv[f.t[k + 1]]];
      const a2 = ((Q[1][0] - Q[0][0]) * (Q[2][1] - Q[0][1]) - (Q[2][0] - Q[0][0]) * (Q[1][1] - Q[0][1])) / 2;
      const e1 = P[1].map((x, j) => x - P[0][j]), e2 = P[2].map((x, j) => x - P[0][j]);
      const c = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
      const a3 = Math.hypot(...c) / 2;
      if (a3 < 1e-14) continue;
      if (a2 <= 0) { flips++; continue; }
      // Sander: Ss, St a partir do mapa 2D -> 3D
      const [s1, t1] = Q[0], [s2, t2] = Q[1], [s3, t3] = Q[2];
      const Ss = [0, 1, 2].map(j => (P[0][j] * (t2 - t3) + P[1][j] * (t3 - t1) + P[2][j] * (t1 - t2)) / (2 * a2));
      const St = [0, 1, 2].map(j => (P[0][j] * (s3 - s2) + P[1][j] * (s1 - s3) + P[2][j] * (s2 - s1)) / (2 * a2));
      const a = Ss[0] ** 2 + Ss[1] ** 2 + Ss[2] ** 2, cc = St[0] ** 2 + St[1] ** 2 + St[2] ** 2;
      rec.push([a3, (a + cc) / 2]); A3 += a3; A2 += a2;
    }
  });
  if (!A3 || !A2) return { stretch: Infinity, flips };
  // normaliza a escala: área 2D total = área 3D total
  const k = A2 / A3;
  let L2 = 0; for (const [a3, s] of rec) L2 += a3 * s * k;
  return { stretch: Math.sqrt(L2 / A3), flips };
}

// Junta regiões vizinhas enquanto a abertura continuar boa. Pares com mais costura em comum
// (ou, com visibilidade, com a costura mais à vista) vêm primeiro.
// fixed: faces que não podem mudar (cilindros). Usa e libera os cortes do mesh.edges.
export function mergeCharts(mesh, faces, { maxStretch = 1.12, vis = null, edgeVis = null, maxFaces = 6000, budgetMs = 6000 } = {}) {
  const t0 = performance.now();
  const inSet = new Set(faces);
  const parent = new Int32Array(mesh.faces.length).map((_, i) => i);
  const find = x => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  for (const e of mesh.edges) if (!e.cut && e.faces.length === 2 && inSet.has(e.faces[0][0]) && inSet.has(e.faces[1][0])) parent[find(e.faces[0][0])] = find(e.faces[1][0]);
  const members = new Map();
  for (const f of faces) { const r = find(f); if (!members.has(r)) members.set(r, []); members.get(r).push(f); }
  const elen = e => { const a = mesh.pos[e.a], b = mesh.pos[e.b]; return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]); };
  // perímetro e costura comum
  const shared = () => {
    const m = new Map(), per = new Map();
    mesh.edges.forEach((e, ei) => {
      if (e.faces.length !== 2) return;
      const [f, g] = [e.faces[0][0], e.faces[1][0]];
      if (!inSet.has(f) || !inSet.has(g)) return;
      if (mesh.faces[f].mat !== mesh.faces[g].mat) return;
      const a = find(f), b = find(g); if (a === b) return;
      const l = elen(e), w = edgeVis ? 0.25 + edgeVis(e) : 1;
      per.set(a, (per.get(a) || 0) + l); per.set(b, (per.get(b) || 0) + l);
      const k = a < b ? a + ',' + b : b + ',' + a;
      const s = m.get(k) || { a: Math.min(a, b), b: Math.max(a, b), len: 0, w: 0 };
      s.len += l; s.w += l * w; m.set(k, s);
    });
    return { m, per };
  };
  const chiOf = list => {
    const V = new Set(), E = new Set();
    for (const fi of list) { for (const v of mesh.faces[fi].v) V.add(v); for (const ei of mesh.faces[fi].e) E.add(ei); }
    return V.size - E.size + list.length;
  };
  // característica de Euler: juntar por um trecho só (χ = χa + χb − 1) ou tapar um buraco (χa + χb) pode;
  // juntar por dois trechos cria anel/alça (χ menor) e não pode
  const disc = (A, B, U) => chiOf(U) >= chiOf(A) + chiOf(B) - 1;
  const failed = new Set();
  let merges = 0, tries = 0;
  for (let round = 0; round < 300; round++) {
    const { m, per } = shared();
    const cand = [...m.values()].map(s => ({ ...s, score: s.w / Math.min(per.get(s.a), per.get(s.b)) }))
      .filter(s => !failed.has(s.a + ',' + s.b + ',' + members.get(s.a).length + ',' + members.get(s.b).length))
      .sort((x, y) => y.score - x.score);
    if (!cand.length) break;
    const touched = new Set();
    let did = 0;
    for (const c of cand) {
      if (performance.now() - t0 > budgetMs) break;
      if (touched.has(c.a) || touched.has(c.b)) continue;
      const A = members.get(c.a), B = members.get(c.b);
      if (A && B && find(c.a) !== c.a) continue;
      if (!A || !B || A.length + B.length > maxFaces) continue;
      const U = A.concat(B);
      tries++;
      const key = c.a + ',' + c.b + ',' + A.length + ',' + B.length;
      if (!disc(A, B, U)) { failed.add(key); continue; }
      // pedacinho (poucas faces) grudando numa região grande: quase não distorce, não precisa reabrir para testar
      const small = Math.max(A.length, B.length) >= 40 && Math.min(A.length, B.length) <= Math.max(8, 0.03 * Math.max(A.length, B.length));
      if (!small) {
        const r = chartStretch(mesh, U);
        if (r.flips || r.stretch > maxStretch) { failed.add(key); continue; }
      }
      parent[c.b] = c.a; members.set(c.a, U); members.delete(c.b);
      if (!small) touched.add(c.a);
      touched.add(c.b); did++; merges++;
    }
    if (!did || performance.now() - t0 > budgetMs) break;
  }
  for (const e of mesh.edges) {
    if (e.faces.length !== 2) continue;
    const [f, g] = [e.faces[0][0], e.faces[1][0]];
    if (!inSet.has(f) || !inSet.has(g)) continue;
    e.cut = find(f) !== find(g) || mesh.faces[f].mat !== mesh.faces[g].mat;
  }
  return { merges, tries, charts: members.size, ms: Math.round(performance.now() - t0) };
}

// Empurra as costuras para onde o jogador não olha: troca faces da borda de uma região para a vizinha
// quando isso diminui a "costura à vista" (comprimento × visibilidade), sem virar anel nem passar do ângulo.
export function relaxSeamsToHidden(mesh, faces, edgeCost, { angle = 66, passes = 12, budgetMs = 5000 } = {}) {
  const t0 = performance.now();
  const inSet = new Set(faces);
  const F = mesh.faces.length;
  const chart = new Int32Array(F).fill(-1);
  const parent = new Int32Array(F).map((_, i) => i);
  const find = x => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  for (const e of mesh.edges) if (!e.cut && e.faces.length === 2 && inSet.has(e.faces[0][0]) && inSet.has(e.faces[1][0])) parent[find(e.faces[0][0])] = find(e.faces[1][0]);
  for (const f of faces) chart[f] = find(f);
  const normals = mesh.faces.map((_, i) => inSet.has(i) ? mesh.faceNormal(i) : null);
  const area = mesh.faces.map((_, i) => inSet.has(i) ? mesh.faceArea3D(i) : 0);
  // por região: soma das normais, contagem de vértices e arestas (para a característica de Euler)
  const sum = new Map(), vc = new Map(), ec = new Map(), chi = new Map();
  const inc = (m, k, d) => { const v = (m.get(k) || 0) + d; if (v) m.set(k, v); else m.delete(k); return v; };
  for (const f of faces) {
    const c = chart[f], n = normals[f], s = sum.get(c) || [0, 0, 0];
    s[0] += n[0] * area[f]; s[1] += n[1] * area[f]; s[2] += n[2] * area[f]; sum.set(c, s);
    for (const v of mesh.faces[f].v) inc(vc, v + '|' + c, 1);
    for (const ei of mesh.faces[f].e) inc(ec, ei + '|' + c, 1);
  }
  const charts = new Set(faces.map(f => chart[f]));
  for (const c of charts) chi.set(c, 0);
  for (const k of vc.keys()) { const c = +k.split('|')[1]; chi.set(c, chi.get(c) + 1); }
  for (const k of ec.keys()) { const c = +k.split('|')[1]; chi.set(c, chi.get(c) - 1); }
  for (const f of faces) chi.set(chart[f], chi.get(chart[f]) + 1);
  const cosT = Math.cos(angle * Math.PI / 180);
  const cost = mesh.edges.map(e => e.faces.length === 2 ? edgeCost(e) : 0);
  const neighbor = (f, ei) => { const e = mesh.edges[ei]; if (e.faces.length !== 2) return -1; const g = e.faces[0][0] === f ? e.faces[1][0] : e.faces[0][0]; return inSet.has(g) && mesh.faces[g].mat === mesh.faces[f].mat ? g : -1; };
  // variação da característica de Euler ao tirar/colocar a face f na região c
  const dChi = (f, c, sign) => {
    let dv = 0, de = 0;
    for (const v of mesh.faces[f].v) { const n = vc.get(v + '|' + c) || 0; if (sign < 0 ? n === 1 : n === 0) dv++; }
    for (const ei of mesh.faces[f].e) { const n = ec.get(ei + '|' + c) || 0; if (sign < 0 ? n === 1 : n === 0) de++; }
    return sign * (dv - de + 1);
  };
  let moves = 0;
  for (let pass = 0; pass < passes; pass++) {
    let did = 0;
    for (const f of faces) {
      if (performance.now() - t0 > budgetMs) break;
      const A = chart[f];
      // regiões vizinhas
      const nb = new Map();
      let gainBase = 0;
      for (const ei of mesh.faces[f].e) {
        const g = neighbor(f, ei); if (g < 0) continue;
        const B = chart[g];
        if (!nb.has(B)) nb.set(B, 0);
        nb.set(B, nb.get(B) + cost[ei]);
      }
      if (![...nb.keys()].some(B => B !== A)) continue;
      // custo de costura em volta de f se ela for para a região X = soma das arestas que ficam com vizinho de região diferente
      const seamIf = X => { let s = 0; for (const ei of mesh.faces[f].e) { const g = neighbor(f, ei); if (g >= 0 && chart[g] !== X) s += cost[ei]; } return s; };
      const cur = seamIf(A);
      let best = null;
      for (const B of nb.keys()) {
        if (B === A) continue;
        const gain = cur - seamIf(B);
        if (gain <= 1e-9 || (best && gain <= best.gain)) continue;
        // ângulo: a face precisa caber no cone da região B
        const s = sum.get(B), l = Math.hypot(...s) || 1, n = normals[f];
        if ((s[0] * n[0] + s[1] * n[1] + s[2] * n[2]) / l < cosT) continue;
        // as duas regiões continuam discos
        if (chi.get(A) + dChi(f, A, -1) !== 1 || chi.get(B) + dChi(f, B, 1) !== 1) continue;
        best = { B, gain };
      }
      if (!best) continue;
      const B = best.B, n = normals[f];
      chi.set(A, chi.get(A) + dChi(f, A, -1)); chi.set(B, chi.get(B) + dChi(f, B, 1));
      for (const v of mesh.faces[f].v) { inc(vc, v + '|' + A, -1); inc(vc, v + '|' + B, 1); }
      for (const ei of mesh.faces[f].e) { inc(ec, ei + '|' + A, -1); inc(ec, ei + '|' + B, 1); }
      const sa = sum.get(A), sb = sum.get(B);
      for (let k = 0; k < 3; k++) { sa[k] -= n[k] * area[f]; sb[k] += n[k] * area[f]; }
      chart[f] = B; did++; moves++;
    }
    if (!did || performance.now() - t0 > budgetMs) break;
  }
  for (const e of mesh.edges) {
    if (e.faces.length !== 2) continue;
    const [f, g] = [e.faces[0][0], e.faces[1][0]];
    if (!inSet.has(f) || !inSet.has(g)) continue;
    e.cut = chart[f] !== chart[g] || mesh.faces[f].mat !== mesh.faces[g].mat;
  }
  return { moves, ms: Math.round(performance.now() - t0) };
}

// ---------- organizar pelo formato (não pela caixa): encaixa ilhas tortas umas nas outras ----------
// Rasteriza cada ilha numa grade, dilata pela margem e procura o primeiro lugar livre (de baixo para cima).
// Busca binária da escala começando da escala das caixas (que sempre cabe). Volta false se não melhorar.
export function packRaster(mesh, islands, { margin = 4 / 1024, rotate = true, G = 256, budgetMs = 4000, startScale = 0 } = {}) {
  const t0 = performance.now();
  if (!islands.length) return false;
  const geo = islands.map(isl => {
    const b = islandBounds(mesh, isl), tris = [];
    for (const fi of isl.faces) { const f = mesh.faces[fi]; for (let k = 1; k + 1 < f.t.length; k++) tris.push([mesh.uv[f.t[0]], mesh.uv[f.t[k]], mesh.uv[f.t[k + 1]]]); }
    return { isl, b, tris, area: b.w * b.h };
  });
  const mc = Math.max(1, Math.ceil(margin * G));
  const maskOf = (g, s, rot) => {
    const W0 = Math.max(1, Math.ceil(g.b.w * s * G)), H0 = Math.max(1, Math.ceil(g.b.h * s * G));
    const w = (rot ? H0 : W0) + 2 * mc + 1, h = (rot ? W0 : H0) + 2 * mc + 1;
    const core = new Uint8Array(w * h);
    const P = p => { let x = (p[0] - g.b.x0) * s * G, y = (p[1] - g.b.y0) * s * G; if (rot) { const t = x; x = g.b.h * s * G - y; y = t; } return [x + mc, y + mc]; };
    for (const t of g.tris) {
      const [a, b, c] = t.map(P);
      const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0]))), x1 = Math.min(w - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
      const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1]))), y1 = Math.min(h - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
      const d = (b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]);
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        // célula toca o triângulo? testa o centro e os 4 cantos (conservador o bastante com a dilatação)
        let hit = false;
        for (const [ox, oy] of [[0.5, 0.5], [0, 0], [1, 0], [0, 1], [1, 1]]) {
          if (Math.abs(d) < 1e-12) { hit = true; break; }
          const u = x + ox, v = y + oy;
          const w1 = ((b[0] - u) * (c[1] - v) - (c[0] - u) * (b[1] - v)) / d, w2 = ((c[0] - u) * (a[1] - v) - (a[0] - u) * (c[1] - v)) / d;
          if (w1 >= -1e-6 && w2 >= -1e-6 && 1 - w1 - w2 >= -1e-6) { hit = true; break; }
        }
        if (hit) core[y * w + x] = 1;
      }
      // triângulos finos ou menores que uma célula: marca as células ao longo das arestas
      for (const [p, q] of [[a, b], [b, c], [c, a]]) {
        const n = Math.max(1, Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) * 2));
        for (let k = 0; k <= n; k++) {
          const x = Math.floor(p[0] + (q[0] - p[0]) * k / n), y = Math.floor(p[1] + (q[1] - p[1]) * k / n);
          if (x >= 0 && y >= 0 && x < w && y < h) core[y * w + x] = 1;
        }
      }
    }
    // dilata pela margem (a ilha "ocupa" a margem dela)
    const m = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      if (!core[y * w + x]) continue;
      for (let dy = -mc; dy <= mc; dy++) { const yy = y + dy; if (yy < 0 || yy >= h) continue; for (let dx = -mc; dx <= mc; dx++) { const xx = x + dx; if (xx >= 0 && xx < w) m[yy * w + xx] = 1; } }
    }
    const runs = [];
    for (let y = 0; y < h; y++) { let x = 0; while (x < w) { if (!m[y * w + x]) { x++; continue; } const a = x; while (x < w && m[y * w + x]) x++; runs.push([y, a, x - 1]); } }
    return { w, h, runs, rot };
  };
  const tryPack = s => {
    const occ = new Uint8Array(G * G), pre = new Int32Array(G * (G + 1));
    const order = geo.map((g, i) => i).sort((a, b) => geo[b].area - geo[a].area);
    const out = new Array(geo.length);
    for (const i of order) {
      if (performance.now() - t0 > budgetMs) return null;
      const masks = [maskOf(geo[i], s, false)]; if (rotate && Math.abs(geo[i].b.w - geo[i].b.h) > 1e-6) masks.push(maskOf(geo[i], s, true));
      let best = null;
      for (const mk of masks) {
        if (mk.w > G || mk.h > G) continue;
        let found = null;
        for (let y = 0; y + mk.h <= G && !found; y++) {
          for (let x = 0; x + mk.w <= G; x++) {
            let ok = true;
            for (const [r, a, b] of mk.runs) { const row = (y + r) * (G + 1); if (pre[row + x + b + 1] - pre[row + x + a]) { ok = false; break; } }
            if (ok) { found = { x, y }; break; }
          }
        }
        if (found && (!best || found.y + mk.h < best.y + best.mk.h || (found.y + mk.h === best.y + best.mk.h && found.x < best.x))) best = { ...found, mk };
      }
      if (!best) return null;
      const { x, y, mk } = best;
      for (const [r, a, b] of mk.runs) for (let xx = x + a; xx <= x + b; xx++) occ[(y + r) * G + xx] = 1;
      for (let r = 0; r < mk.h; r++) { const yy = y + r, row = yy * (G + 1); for (let xx = 0; xx < G; xx++) pre[row + xx + 1] = pre[row + xx] + occ[yy * G + xx]; }
      out[i] = best;
    }
    return out;
  };
  let lo = startScale || 0, hi = (startScale || 1) * 1.8, res = null, sBest = 0;
  if (lo) { res = tryPack(lo); if (!res) return false; sBest = lo; }
  for (let it = 0; it < 9 && performance.now() - t0 < budgetMs; it++) {
    const mid = (lo + hi) / 2, r = tryPack(mid);
    if (r) { lo = mid; res = r; sBest = mid; } else hi = mid;
  }
  if (!res || sBest <= startScale * 1.01) return false;
  geo.forEach((g, i) => {
    const p = res[i], { x0, y0, h } = g.b;
    transformIsland(mesh, g.isl, ([u, v]) => {
      let x = (u - x0) * sBest, y = (v - y0) * sBest;
      if (p.mk.rot) { const t = x; x = h * sBest - y; y = t; }
      return [(p.x + mc) / G + x, (p.y + mc) / G + y];
    });
  });
  return sBest;
}
