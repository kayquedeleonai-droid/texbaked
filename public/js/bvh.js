// TexBaked: BVH (árvore de caixas) para ray tracing na GPU.
// Construção com SAH em "bins"; o resultado vira duas texturas float:
//  nós:        2 texels por nó  -> (min.xyz, filhoDireito | inícioDosTriângulos), (max.xyz, qtdTriângulos)
//  triângulos: 9 texels por tri -> (v0, conjunto), (e1, 0), (e2, 0), (uv0, uv1), (uv2, 0, 0), (normal média, 0), n0, n1, n2
import * as THREE from 'three';

export const TEX_W = 2048;
export const TRI_STRIDE = 9;
const BINS = 12, LEAF = 4;

export function buildBVH(sets) {
  // junta todos os triângulos
  let total = 0;
  for (const s of sets) total += s.geometry.attributes.position.count / 3;
  const P = new Float32Array(total * 9), U = new Float32Array(total * 6), N = new Float32Array(total * 3), S = new Float32Array(total), VN = new Float32Array(total * 9);
  let t = 0;
  sets.forEach((s, si) => {
    const p = s.geometry.attributes.position.array, uv = s.geometry.attributes.uv.array, n = s.geometry.attributes.normal.array;
    const cnt = p.length / 9;
    P.set(p, t * 9); U.set(uv, t * 6); VN.set(n, t * 9);
    for (let i = 0; i < cnt; i++) {
      let x = n[i * 9] + n[i * 9 + 3] + n[i * 9 + 6], y = n[i * 9 + 1] + n[i * 9 + 4] + n[i * 9 + 7], z = n[i * 9 + 2] + n[i * 9 + 5] + n[i * 9 + 8];
      const l = Math.hypot(x, y, z) || 1;
      N[(t + i) * 3] = x / l; N[(t + i) * 3 + 1] = y / l; N[(t + i) * 3 + 2] = z / l;
      S[t + i] = si;
    }
    t += cnt;
  });

  // caixas e centros
  const bmin = new Float32Array(total * 3), bmax = new Float32Array(total * 3), cen = new Float32Array(total * 3);
  for (let i = 0; i < total; i++) {
    for (let a = 0; a < 3; a++) {
      const v0 = P[i * 9 + a], v1 = P[i * 9 + 3 + a], v2 = P[i * 9 + 6 + a];
      const mn = Math.min(v0, v1, v2), mx = Math.max(v0, v1, v2);
      bmin[i * 3 + a] = mn; bmax[i * 3 + a] = mx; cen[i * 3 + a] = (mn + mx) * 0.5;
    }
  }
  const idx = new Uint32Array(total); for (let i = 0; i < total; i++) idx[i] = i;

  // nós: [minx,miny,minz,maxx,maxy,maxz, left, right, start, count]
  const nodes = [];
  const newNode = () => { nodes.push({ min: [0, 0, 0], max: [0, 0, 0], left: -1, right: -1, start: 0, count: 0 }); return nodes.length - 1; };
  const bounds = (start, count, out) => {
    let a = [Infinity, Infinity, Infinity], b = [-Infinity, -Infinity, -Infinity], ca = [Infinity, Infinity, Infinity], cb = [-Infinity, -Infinity, -Infinity];
    for (let k = start; k < start + count; k++) {
      const i = idx[k];
      for (let d = 0; d < 3; d++) {
        if (bmin[i * 3 + d] < a[d]) a[d] = bmin[i * 3 + d];
        if (bmax[i * 3 + d] > b[d]) b[d] = bmax[i * 3 + d];
        if (cen[i * 3 + d] < ca[d]) ca[d] = cen[i * 3 + d];
        if (cen[i * 3 + d] > cb[d]) cb[d] = cen[i * 3 + d];
      }
    }
    out.min = a; out.max = b; out.cmin = ca; out.cmax = cb;
  };
  const area = (mn, mx) => { const x = mx[0] - mn[0], y = mx[1] - mn[1], z = mx[2] - mn[2]; return x < 0 ? 0 : 2 * (x * y + y * z + z * x); };

  const root = newNode();
  const stack = [[root, 0, total]];
  const binMin = new Float32Array(BINS * 3), binMax = new Float32Array(BINS * 3), binCnt = new Uint32Array(BINS);
  const tmp = {};
  while (stack.length) {
    const [ni, start, count] = stack.pop();
    const node = nodes[ni];
    bounds(start, count, tmp);
    node.min = tmp.min; node.max = tmp.max;
    if (count <= LEAF) { node.start = start; node.count = count; continue; }
    // melhor corte por SAH
    let bestCost = Infinity, bestAxis = -1, bestBin = -1;
    const parentArea = area(tmp.min, tmp.max);
    for (let ax = 0; ax < 3; ax++) {
      const lo = tmp.cmin[ax], hi = tmp.cmax[ax];
      if (hi - lo < 1e-12) continue;
      binMin.fill(Infinity); binMax.fill(-Infinity); binCnt.fill(0);
      const sc = BINS / (hi - lo);
      for (let k = start; k < start + count; k++) {
        const i = idx[k];
        const b = Math.min(BINS - 1, ((cen[i * 3 + ax] - lo) * sc) | 0);
        binCnt[b]++;
        for (let d = 0; d < 3; d++) {
          if (bmin[i * 3 + d] < binMin[b * 3 + d]) binMin[b * 3 + d] = bmin[i * 3 + d];
          if (bmax[i * 3 + d] > binMax[b * 3 + d]) binMax[b * 3 + d] = bmax[i * 3 + d];
        }
      }
      // varredura esquerda -> direita
      const lArea = new Float32Array(BINS), lCnt = new Uint32Array(BINS);
      let mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity], c = 0;
      for (let b = 0; b < BINS; b++) {
        c += binCnt[b];
        for (let d = 0; d < 3; d++) { mn[d] = Math.min(mn[d], binMin[b * 3 + d]); mx[d] = Math.max(mx[d], binMax[b * 3 + d]); }
        lArea[b] = area(mn, mx); lCnt[b] = c;
      }
      mn = [Infinity, Infinity, Infinity]; mx = [-Infinity, -Infinity, -Infinity]; c = 0;
      for (let b = BINS - 1; b > 0; b--) {
        c += binCnt[b];
        for (let d = 0; d < 3; d++) { mn[d] = Math.min(mn[d], binMin[b * 3 + d]); mx[d] = Math.max(mx[d], binMax[b * 3 + d]); }
        const cost = lArea[b - 1] * lCnt[b - 1] + area(mn, mx) * c;
        if (lCnt[b - 1] > 0 && c > 0 && cost < bestCost) { bestCost = cost; bestAxis = ax; bestBin = b; }
      }
    }
    if (bestAxis < 0 || bestCost >= parentArea * count) {
      if (count <= 16 || bestAxis < 0) {
        // não vale dividir (ou todos os centros iguais): corta no meio da lista
        if (bestAxis < 0 && count > LEAF) {
          const mid = start + (count >> 1);
          const l = newNode(), r = newNode();
          node.left = l; node.right = r;
          stack.push([r, mid, start + count - mid], [l, start, mid - start]);
          continue;
        }
        node.start = start; node.count = count; continue;
      }
    }
    // particiona
    const lo = tmp.cmin[bestAxis], sc = BINS / (tmp.cmax[bestAxis] - lo);
    let i0 = start, i1 = start + count - 1;
    while (i0 <= i1) {
      const b = Math.min(BINS - 1, ((cen[idx[i0] * 3 + bestAxis] - lo) * sc) | 0);
      if (b < bestBin) i0++;
      else { const x = idx[i0]; idx[i0] = idx[i1]; idx[i1] = x; i1--; }
    }
    let mid = i0;
    if (mid === start || mid === start + count) mid = start + (count >> 1);
    const l = newNode(), r = newNode();
    node.left = l; node.right = r;
    stack.push([r, mid, start + count - mid], [l, start, mid - start]);
  }

  // achata em ordem de profundidade (filho esquerdo logo depois do pai)
  const order = [], remap = new Int32Array(nodes.length);
  const st = [0];
  while (st.length) {
    const ni = st.pop();
    remap[ni] = order.length; order.push(ni);
    const n = nodes[ni];
    if (n.count === 0) { st.push(n.right); st.push(n.left); }
  }
  const nodeTexels = order.length * 2;
  const nodeH = Math.ceil(nodeTexels / TEX_W);
  const nodeData = new Float32Array(TEX_W * nodeH * 4);
  order.forEach((ni, k) => {
    const n = nodes[ni], o = k * 8;
    nodeData[o] = n.min[0]; nodeData[o + 1] = n.min[1]; nodeData[o + 2] = n.min[2];
    nodeData[o + 3] = n.count > 0 ? n.start : remap[n.right];
    nodeData[o + 4] = n.max[0]; nodeData[o + 5] = n.max[1]; nodeData[o + 6] = n.max[2];
    nodeData[o + 7] = n.count;
  });

  const triTexels = total * TRI_STRIDE;
  const triH = Math.ceil(triTexels / TEX_W);
  const triData = new Float32Array(TEX_W * triH * 4);
  for (let k = 0; k < total; k++) {
    const i = idx[k], o = k * TRI_STRIDE * 4;
    const v0 = [P[i * 9], P[i * 9 + 1], P[i * 9 + 2]];
    triData[o] = v0[0]; triData[o + 1] = v0[1]; triData[o + 2] = v0[2]; triData[o + 3] = S[i];
    for (let d = 0; d < 3; d++) { triData[o + 4 + d] = P[i * 9 + 3 + d] - v0[d]; triData[o + 8 + d] = P[i * 9 + 6 + d] - v0[d]; }
    triData[o + 12] = U[i * 6]; triData[o + 13] = U[i * 6 + 1]; triData[o + 14] = U[i * 6 + 2]; triData[o + 15] = U[i * 6 + 3];
    triData[o + 16] = U[i * 6 + 4]; triData[o + 17] = U[i * 6 + 5];
    triData[o + 20] = N[i * 3]; triData[o + 21] = N[i * 3 + 1]; triData[o + 22] = N[i * 3 + 2];
    for (let c = 0; c < 3; c++) for (let d = 0; d < 3; d++) triData[o + 24 + c * 4 + d] = VN[i * 9 + c * 3 + d];
  }
  const mk = (data, h) => {
    const tx = new THREE.DataTexture(data, TEX_W, h, THREE.RGBAFormat, THREE.FloatType);
    tx.minFilter = tx.magFilter = THREE.NearestFilter; tx.generateMipmaps = false; tx.needsUpdate = true;
    return tx;
  };
  return { nodes: mk(nodeData, nodeH), tris: mk(triData, triH), nodeCount: order.length, triCount: total };
}

// GLSL: travessia do BVH (closest hit e any hit)
export const BVH_GLSL = `
uniform highp sampler2D tNodes, tTris;
ivec2 tx(int i){ return ivec2(i & ${TEX_W - 1}, i >> ${Math.log2(TEX_W)}); }
bool boxHit(vec3 o, vec3 inv, vec3 mn, vec3 mx, float tmax, out float tn){
  vec3 t0 = (mn-o)*inv, t1 = (mx-o)*inv;
  vec3 a = min(t0,t1), b = max(t0,t1);
  tn = max(max(a.x,a.y), max(a.z, 0.));
  float tf = min(min(b.x,b.y), b.z);
  return tn <= tf && tn < tmax;
}
// Möller–Trumbore, dos dois lados
float triHit(vec3 o, vec3 d, int t, out vec2 bc){
  vec3 v0 = texelFetch(tTris, tx(t*9), 0).xyz;
  vec3 e1 = texelFetch(tTris, tx(t*9+1), 0).xyz;
  vec3 e2 = texelFetch(tTris, tx(t*9+2), 0).xyz;
  vec3 p = cross(d, e2); float det = dot(e1, p);
  if(abs(det) < 1e-12) return -1.;
  float inv = 1./det; vec3 s = o - v0;
  float u = dot(s, p)*inv; if(u < 0. || u > 1.) return -1.;
  vec3 q = cross(s, e1); float v = dot(d, q)*inv; if(v < 0. || u+v > 1.) return -1.;
  bc = vec2(u, v);
  return dot(e2, q)*inv;
}
struct Hit { float t; int tri; vec2 bc; };
Hit traceClosest(vec3 o, vec3 d, float tmax){
  Hit h; h.t = tmax; h.tri = -1; h.bc = vec2(0.);
  vec3 inv = 1./(d + vec3(equal(d, vec3(0.)))*1e-20);
  int stack[40]; int sp = 0; int n = 0;
  for(int it = 0; it < 4096; it++){
    vec4 a = texelFetch(tNodes, tx(n*2), 0), b = texelFetch(tNodes, tx(n*2+1), 0);
    float tn;
    bool hit = boxHit(o, inv, a.xyz, b.xyz, h.t, tn);
    if(hit && b.w > 0.){
      int s = int(a.w), c = int(b.w);
      for(int k = 0; k < 16; k++){
        if(k >= c) break;
        vec2 bc; float t = triHit(o, d, s+k, bc);
        if(t > 0. && t < h.t){ h.t = t; h.tri = s+k; h.bc = bc; }
      }
      hit = false;
    }
    if(hit){
      // visita primeiro o filho mais perto
      int l = n+1, r = int(a.w);
      vec4 la = texelFetch(tNodes, tx(l*2), 0), lb = texelFetch(tNodes, tx(l*2+1), 0);
      vec4 ra = texelFetch(tNodes, tx(r*2), 0), rb = texelFetch(tNodes, tx(r*2+1), 0);
      float tl, tr;
      bool hl = boxHit(o, inv, la.xyz, lb.xyz, h.t, tl), hr = boxHit(o, inv, ra.xyz, rb.xyz, h.t, tr);
      if(hl && hr){
        if(tl <= tr){ if(sp < 40) stack[sp++] = r; n = l; } else { if(sp < 40) stack[sp++] = l; n = r; }
        continue;
      } else if(hl){ n = l; continue; } else if(hr){ n = r; continue; }
    }
    if(sp == 0) break;
    n = stack[--sp];
  }
  return h;
}
bool traceAny(vec3 o, vec3 d, float tmax){
  vec3 inv = 1./(d + vec3(equal(d, vec3(0.)))*1e-20);
  int stack[40]; int sp = 0; int n = 0;
  for(int it = 0; it < 4096; it++){
    vec4 a = texelFetch(tNodes, tx(n*2), 0), b = texelFetch(tNodes, tx(n*2+1), 0);
    float tn;
    if(boxHit(o, inv, a.xyz, b.xyz, tmax, tn)){
      if(b.w > 0.){
        int s = int(a.w), c = int(b.w);
        for(int k = 0; k < 16; k++){
          if(k >= c) break;
          vec2 bc; float t = triHit(o, d, s+k, bc);
          if(t > 0. && t < tmax) return true;
        }
      } else {
        if(sp < 40) stack[sp++] = int(a.w);
        n = n+1; continue;
      }
    }
    if(sp == 0) break;
    n = stack[--sp];
  }
  return false;
}
`;

// a mesma travessia para uma segunda malha (o high poly): troca os nomes
export const BVH_GLSL_HIGH = BVH_GLSL
  .replace(/uniform highp sampler2D tNodes, tTris;/, 'uniform highp sampler2D tNodesH, tTrisH;')
  .replace(/ivec2 tx\(int i\)\{[^}]*\}/, '')
  .replace(/bool boxHit\([\s\S]*?\n\}\n/, '')
  .replace(/struct Hit \{[^}]*\};/, '')
  .replace(/\btNodes\b/g, 'tNodesH').replace(/\btTris\b/g, 'tTrisH')
  .replace(/\btriHit\b/g, 'triHitH').replace(/\btraceClosest\b/g, 'traceClosestH').replace(/\btraceAny\b/g, 'traceAnyH');
