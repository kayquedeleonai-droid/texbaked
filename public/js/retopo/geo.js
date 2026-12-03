// Geometria da referência para a retopologia: BVH de triângulos com raio (primeiro acerto),
// ponto mais perto da superfície e corte por plano (para os anéis).

export class TriBVH {
  // tri: Float32Array com 9 números por triângulo (posição já no espaço do mundo)
  constructor(tri) {
    this.tri = tri;
    const n = tri.length / 9;
    this.n = n;
    const cen = new Float32Array(n * 3), bb = new Float32Array(n * 6);
    for (let i = 0; i < n; i++) {
      const o = i * 9;
      let a = Infinity, b = Infinity, c = Infinity, d = -Infinity, e = -Infinity, f = -Infinity;
      for (let k = 0; k < 3; k++) {
        const x = tri[o + k * 3], y = tri[o + k * 3 + 1], z = tri[o + k * 3 + 2];
        a = Math.min(a, x); b = Math.min(b, y); c = Math.min(c, z); d = Math.max(d, x); e = Math.max(e, y); f = Math.max(f, z);
      }
      bb.set([a, b, c, d, e, f], i * 6);
      cen[i * 3] = (a + d) / 2; cen[i * 3 + 1] = (b + e) / 2; cen[i * 3 + 2] = (c + f) / 2;
    }
    this.idx = new Uint32Array(n).map((_, i) => i);
    // nós: [minx,miny,minz,maxx,maxy,maxz], filhos ou intervalo de folha
    const nodes = [];
    const build = (s, e) => {
      let a = Infinity, b = Infinity, c = Infinity, d = -Infinity, f = -Infinity, g = -Infinity;
      for (let i = s; i < e; i++) {
        const t = this.idx[i] * 6;
        a = Math.min(a, bb[t]); b = Math.min(b, bb[t + 1]); c = Math.min(c, bb[t + 2]);
        d = Math.max(d, bb[t + 3]); f = Math.max(f, bb[t + 4]); g = Math.max(g, bb[t + 5]);
      }
      const id = nodes.length; nodes.push({ box: [a, b, c, d, f, g], s, e, l: -1, r: -1 });
      if (e - s <= 6) return id;
      const ext = [d - a, f - b, g - c], ax = ext[0] > ext[1] ? (ext[0] > ext[2] ? 0 : 2) : (ext[1] > ext[2] ? 1 : 2);
      const mid = (s + e) >> 1;
      // seleção pelo meio (nth_element simples por ordenação do trecho)
      const part = Array.from(this.idx.subarray(s, e)).sort((x, y) => cen[x * 3 + ax] - cen[y * 3 + ax]);
      this.idx.set(part, s);
      nodes[id].l = build(s, mid); nodes[id].r = build(mid, e);
      return id;
    };
    build(0, n);
    this.nodes = nodes;
    let r = 0; const B = nodes[0].box; r = Math.hypot(B[3] - B[0], B[4] - B[1], B[5] - B[2]) / 2;
    this.radius = r || 1;
    this.center = [(B[0] + B[3]) / 2, (B[1] + B[4]) / 2, (B[2] + B[5]) / 2];
  }

  static fromModel(model) {
    let total = 0;
    for (const s of model.sets) { const p = s.geometry.attributes.position; total += s.geometry.index ? s.geometry.index.count : p.count; }
    const tri = new Float32Array(total * 3); let o = 0;
    for (const s of model.sets) {
      const p = s.geometry.attributes.position, idx = s.geometry.index;
      const cnt = idx ? idx.count : p.count;
      for (let i = 0; i < cnt; i++) { const v = idx ? idx.getX(i) : i; tri[o++] = p.getX(v); tri[o++] = p.getY(v); tri[o++] = p.getZ(v); }
    }
    return new TriBVH(tri);
  }

  normalOf(t) {
    const T = this.tri, o = t * 9;
    const ux = T[o + 3] - T[o], uy = T[o + 4] - T[o + 1], uz = T[o + 5] - T[o + 2];
    const vx = T[o + 6] - T[o], vy = T[o + 7] - T[o + 1], vz = T[o + 8] - T[o + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx, l = Math.hypot(nx, ny, nz) || 1;
    return [nx / l, ny / l, nz / l];
  }

  // primeiro acerto do raio o + t·d (d normalizado)
  raycast(o, d, tmax = Infinity) {
    const T = this.tri, inv = [1 / d[0], 1 / d[1], 1 / d[2]];
    let best = tmax, bt = -1;
    const stack = [0];
    while (stack.length) {
      const nd = this.nodes[stack.pop()], b = nd.box;
      let t0 = 0, t1 = best;
      for (let k = 0; k < 3; k++) {
        let a = (b[k] - o[k]) * inv[k], c = (b[k + 3] - o[k]) * inv[k];
        if (a > c) { const x = a; a = c; c = x; }
        t0 = Math.max(t0, a); t1 = Math.min(t1, c);
        if (t0 > t1) break;
      }
      if (t0 > t1) continue;
      if (nd.l < 0) {
        for (let i = nd.s; i < nd.e; i++) {
          const ti = this.idx[i], q = ti * 9;
          const e1x = T[q + 3] - T[q], e1y = T[q + 4] - T[q + 1], e1z = T[q + 5] - T[q + 2];
          const e2x = T[q + 6] - T[q], e2y = T[q + 7] - T[q + 1], e2z = T[q + 8] - T[q + 2];
          const px = d[1] * e2z - d[2] * e2y, py = d[2] * e2x - d[0] * e2z, pz = d[0] * e2y - d[1] * e2x;
          const det = e1x * px + e1y * py + e1z * pz; if (Math.abs(det) < 1e-14) continue;
          const id = 1 / det, sx = o[0] - T[q], sy = o[1] - T[q + 1], sz = o[2] - T[q + 2];
          const u = (sx * px + sy * py + sz * pz) * id; if (u < 0 || u > 1) continue;
          const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
          const v = (d[0] * qx + d[1] * qy + d[2] * qz) * id; if (v < 0 || u + v > 1) continue;
          const t = (e2x * qx + e2y * qy + e2z * qz) * id;
          if (t > 1e-7 && t < best) { best = t; bt = ti; }
        }
      } else stack.push(nd.l, nd.r);
    }
    if (bt < 0) return null;
    return { t: best, tri: bt, point: [o[0] + d[0] * best, o[1] + d[1] * best, o[2] + d[2] * best], normal: this.normalOf(bt) };
  }

  // ponto da superfície mais perto de p
  closest(p, maxDist = Infinity) {
    const T = this.tri;
    let best = maxDist * maxDist, bp = null, bt = -1;
    const boxD = b => { let s = 0; for (let k = 0; k < 3; k++) { const v = p[k] < b[k] ? b[k] - p[k] : p[k] > b[k + 3] ? p[k] - b[k + 3] : 0; s += v * v; } return s; };
    const stack = [0];
    while (stack.length) {
      const nd = this.nodes[stack.pop()];
      if (boxD(nd.box) >= best) continue;
      if (nd.l < 0) {
        for (let i = nd.s; i < nd.e; i++) {
          const ti = this.idx[i], q = closestOnTri(p, T, ti * 9);
          const dd = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2 + (q[2] - p[2]) ** 2;
          if (dd < best) { best = dd; bp = q; bt = ti; }
        }
      } else {
        const L = this.nodes[nd.l], R = this.nodes[nd.r];
        const dl = boxD(L.box), dr = boxD(R.box);
        if (dl < dr) stack.push(nd.r, nd.l); else stack.push(nd.l, nd.r);
      }
    }
    if (bt < 0) return null;
    return { point: bp, tri: bt, normal: this.normalOf(bt), dist: Math.sqrt(best) };
  }

  // corte por plano (n·x = d): segmentos, depois costurados em polilinhas
  slice(n, d) {
    const T = this.tri, segs = [];
    const stack = [0];
    while (stack.length) {
      const nd = this.nodes[stack.pop()], b = nd.box;
      // o plano passa pela caixa?
      let mn = 0, mx = 0;
      for (let k = 0; k < 3; k++) { const a = n[k] * b[k], c = n[k] * b[k + 3]; mn += Math.min(a, c); mx += Math.max(a, c); }
      if (mn > d || mx < d) continue;
      if (nd.l >= 0) { stack.push(nd.l, nd.r); continue; }
      for (let i = nd.s; i < nd.e; i++) {
        const q = this.idx[i] * 9, pts = [];
        const s = [0, 1, 2].map(k => n[0] * T[q + k * 3] + n[1] * T[q + k * 3 + 1] + n[2] * T[q + k * 3 + 2] - d);
        for (let k = 0; k < 3; k++) {
          const a = s[k], c = s[(k + 1) % 3];
          if ((a < 0) !== (c < 0)) {
            const t = a / (a - c), A = q + k * 3, C = q + ((k + 1) % 3) * 3;
            pts.push([T[A] + (T[C] - T[A]) * t, T[A + 1] + (T[C + 1] - T[A + 1]) * t, T[A + 2] + (T[C + 2] - T[A + 2]) * t]);
          }
        }
        if (pts.length === 2) segs.push(pts);
      }
    }
    return chainSegments(segs, this.radius * 1e-5);
  }
}

function closestOnTri(p, T, q) {
  const a = [T[q], T[q + 1], T[q + 2]], b = [T[q + 3], T[q + 4], T[q + 5]], c = [T[q + 6], T[q + 7], T[q + 8]];
  const ab = sub(b, a), ac = sub(c, a), ap = sub(p, a);
  const d1 = dot(ab, ap), d2 = dot(ac, ap); if (d1 <= 0 && d2 <= 0) return a;
  const bp = sub(p, b), d3 = dot(ab, bp), d4 = dot(ac, bp); if (d3 >= 0 && d4 <= d3) return b;
  const vc = d1 * d4 - d3 * d2; if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3); return add(a, mul(ab, v)); }
  const cp = sub(p, c), d5 = dot(ab, cp), d6 = dot(ac, cp); if (d6 >= 0 && d5 <= d6) return c;
  const vb = d5 * d2 - d1 * d6; if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6); return add(a, mul(ac, w)); }
  const va = d3 * d6 - d5 * d4; if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { const w = (d4 - d3) / ((d4 - d3) + (d5 - d6)); return add(b, mul(sub(c, b), w)); }
  const den = 1 / (va + vb + vc), v = vb * den, w = vc * den;
  return add(a, add(mul(ab, v), mul(ac, w)));
}
export const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const len = a => Math.hypot(a[0], a[1], a[2]);
export const norm = a => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
export const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

// junta segmentos soltos em polilinhas (fechadas quando o fim encontra o começo)
function chainSegments(segs, eps) {
  const key = p => Math.round(p[0] / eps) + ',' + Math.round(p[1] / eps) + ',' + Math.round(p[2] / eps);
  const ends = new Map();
  segs.forEach((s, i) => { for (let k = 0; k < 2; k++) { const kk = key(s[k]); if (!ends.has(kk)) ends.set(kk, []); ends.get(kk).push([i, k]); } });
  const used = new Uint8Array(segs.length), out = [];
  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const line = [segs[i][0], segs[i][1]];
    // anda para a frente e para trás
    for (const dir of [1, -1]) {
      for (;;) {
        const tip = dir > 0 ? line[line.length - 1] : line[0];
        const cand = (ends.get(key(tip)) || []).find(([j]) => !used[j]);
        if (!cand) break;
        const [j, k] = cand; used[j] = 1;
        const nxt = segs[j][1 - k];
        if (dir > 0) line.push(nxt); else line.unshift(nxt);
      }
    }
    const closed = line.length > 3 && dist(line[0], line[line.length - 1]) < eps * 4;
    if (closed) line.pop();
    out.push({ pts: line, closed });
  }
  return out;
}

// reamostra uma polilinha em n pontos com espaçamento igual
export function resample(pts, n, closed) {
  const P = closed ? pts.concat([pts[0]]) : pts;
  const L = [0]; for (let i = 1; i < P.length; i++) L.push(L[i - 1] + dist(P[i - 1], P[i]));
  const total = L[L.length - 1], out = [];
  const m = closed ? n : n - 1;
  for (let k = 0; k < n; k++) {
    const s = total * k / m;
    let i = 1; while (i < L.length - 1 && L[i] < s) i++;
    const t = (s - L[i - 1]) / ((L[i] - L[i - 1]) || 1);
    out.push(add(P[i - 1], mul(sub(P[i], P[i - 1]), Math.min(1, Math.max(0, t)))));
  }
  return out;
}
