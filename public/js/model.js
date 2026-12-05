// TexBaked: leitura de modelos (OBJ, FBX, GLB) e preparo da geometria para o bake.
// Tudo vira triângulos soltos em coordenadas do mundo, separados por material
// (cada material = um "texture set" do Substance Painter = uma textura de saída).
import * as THREE from 'three';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const silentManager = new THREE.LoadingManager();
// O FBX costuma apontar para texturas do computador de quem exportou; não buscamos nada.
silentManager.setURLModifier(() => 'data:image/gif;base64,R0lGODlhAQABAAAAACw=');

// lê o arquivo e devolve o objeto do three (sem processar)
export async function loadRoot(file) {
  const ext = file.name.split('.').pop().toLowerCase();
  if (ext === 'obj') return normalizeUV(new OBJLoader().parse(await file.text()), false);
  if (ext === 'fbx') return normalizeUV(new FBXLoader(silentManager).parse(await file.arrayBuffer(), ''), false);
  if (ext === 'glb' || ext === 'gltf') {
    const data = ext === 'glb' ? await file.arrayBuffer() : await file.text();
    return new Promise((res, rej) => new GLTFLoader(silentManager).parse(data, '', g => { normalizeUV(g.scene, true); res(g.scene); }, rej));
  }
  throw new Error(`Formato .${ext} não suportado. Use OBJ ou FBX (GLB também funciona).`);
}

// glTF guarda o V de cima para baixo (o Painter, o OBJ e o FBX, de baixo para cima): converte.
// Ilhas inteiras fora do quadrado 0–1 (UDIM/tile 1001+, comum em glTF) voltam para dentro deslocando
// um número inteiro: a textura repete, então nada muda na aparência, mas o bake passa a enxergar.
export function normalizeUV(root, flipV) {
  root.userData.uvFixed = { flipped: !!flipV, wrapped: 0 };
  root.traverse(obj => {
    const U = obj.isMesh && obj.geometry?.attributes.uv; if (!U || obj.geometry.userData.uvNorm) return;
    obj.geometry.userData.uvNorm = true;
    const uv = new Float32Array(U.count * 2);
    for (let i = 0; i < U.count; i++) { uv[i * 2] = U.getX(i); uv[i * 2 + 1] = flipV ? 1 - U.getY(i) : U.getY(i); }
    // ilhas: triângulos ligados por vértice com o mesmo UV
    const idx = obj.geometry.index ? obj.geometry.index.array : null, nt = Math.floor((idx ? idx.length : U.count) / 3);
    const vi = (t, k) => idx ? idx[t * 3 + k] : t * 3 + k;
    const key = new Map(), parent = new Int32Array(U.count).map((_, i) => i);
    const find = x => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
    for (let i = 0; i < U.count; i++) { const k = Math.round(uv[i * 2] * 1e5) + ',' + Math.round(uv[i * 2 + 1] * 1e5); const j = key.get(k); if (j === undefined) key.set(k, i); else parent[find(i)] = find(j); }
    for (let t = 0; t < nt; t++) { const a = find(vi(t, 0)); parent[find(vi(t, 1))] = a; parent[find(vi(t, 2))] = find(a); }
    const box = new Map();
    for (let i = 0; i < U.count; i++) { const r = find(i); let b = box.get(r); if (!b) box.set(r, b = [Infinity, Infinity, -Infinity, -Infinity]); b[0] = Math.min(b[0], uv[i * 2]); b[1] = Math.min(b[1], uv[i * 2 + 1]); b[2] = Math.max(b[2], uv[i * 2]); b[3] = Math.max(b[3], uv[i * 2 + 1]); }
    const shift = new Map(); let moved = 0;
    for (const [r, b] of box) {
      const su = Math.floor(b[0] + 1e-4), sv = Math.floor(b[1] + 1e-4);
      if ((su || sv) && b[2] - su <= 1.0001 && b[3] - sv <= 1.0001) { shift.set(r, [su, sv]); moved++; }
    }
    if (moved) for (let i = 0; i < U.count; i++) { const s = shift.get(find(i)); if (s) { uv[i * 2] -= s[0]; uv[i * 2 + 1] -= s[1]; } }
    root.userData.uvFixed.wrapped += moved;
    obj.geometry.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  });
  return root;
}

export async function loadModelFile(file, { upAxis = 'y', allowNoUV = false, normalFix = null } = {}) {
  return buildModel(await loadRoot(file), { name: file.name, upAxis, allowNoUV, normalFix });
}

export function buildModel(root, { name = 'modelo', upAxis = 'y', allowNoUV = false, normalFix = null } = {}) {
  if (upAxis === 'z') root.rotation.x -= Math.PI / 2;
  root.updateMatrixWorld(true);

  const buckets = new Map(); // nome do material -> {pos:[], nrm:[], uv:[]}
  const warnings = new Set();
  let meshCount = 0, missingUV = 0;
  const v = new THREE.Vector3(), n = new THREE.Vector3();
  const nm = new THREE.Matrix3();

  root.traverse(obj => {
    if (!obj.isMesh || !obj.geometry) return;
    meshCount++;
    let g = obj.geometry;
    if (!g.attributes.position) return;
    // personagem com esqueleto (Mixamo, FBX/GLB rigado): aplica os ossos para pegar a pose real
    if (obj.isSkinnedMesh && obj.skeleton) {
      obj.skeleton.update();
      g = g.clone();
      const P0 = g.attributes.position, tmp = new THREE.Vector3();
      for (let i = 0; i < P0.count; i++) { obj.getVertexPosition(i, tmp); P0.setXYZ(i, tmp.x, tmp.y, tmp.z); }
      g.deleteAttribute('normal'); g.computeVertexNormals();
      warnings.add('Malha com esqueleto: lida na pose de bind (a pose do rig).');
    }
    if (g.index) g = g.toNonIndexed();
    if (!g.attributes.normal) { smoothNormals(g, 60); warnings.add(`"${obj.name || 'malha'}" veio sem normais: suavizadas (quinas acima de 60° ficam vivas).`); }
    const P = g.attributes.position, N = g.attributes.normal, U = g.attributes.uv;
    if (!U && !allowNoUV) { warnings.add(`"${obj.name || 'malha'}" não tem UV e foi ignorada.`); return; }
    if (!U) missingUV++;
    nm.getNormalMatrix(obj.matrixWorld);
    const flip = obj.matrixWorld.determinant() < 0;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    const groups = g.groups && g.groups.length ? g.groups : [{ start: 0, count: P.count, materialIndex: 0 }];
    for (const grp of groups) {
      const m = mats[grp.materialIndex ?? 0] || mats[0];
      const mname = cleanName((m && m.name) || 'Material');
      if (!buckets.has(mname)) buckets.set(mname, { pos: [], nrm: [], uv: [] });
      const b = buckets.get(mname);
      const end = Math.min(grp.start + grp.count, P.count);
      for (let i = grp.start; i + 2 < end; i += 3) {
        const order = (flip !== !!normalFix?.winding) ? [0, 2, 1] : [0, 1, 2];
        for (const k of order) {
          const j = i + k;
          v.fromBufferAttribute(P, j).applyMatrix4(obj.matrixWorld);
          n.fromBufferAttribute(N, j).applyMatrix3(nm).normalize(); if (normalFix?.normals) n.negate();
          b.pos.push(v.x, v.y, v.z);
          b.nrm.push(n.x, n.y, n.z);
          b.uv.push(U ? U.getX(j) : 0, U ? U.getY(j) : 0);
        }
      }
    }
  });

  if (!buckets.size) throw new Error('Nenhuma malha com UV foi encontrada no arquivo.');

  const box = new THREE.Box3();
  const sets = [];
  let tris = 0, outside = 0;
  for (const [mname, b] of buckets) {
    const pos = new Float32Array(b.pos), nrm = new Float32Array(b.nrm), uv = new Float32Array(b.uv);
    for (let i = 0; i < pos.length; i += 3) box.expandByPoint(v.set(pos[i], pos[i + 1], pos[i + 2]));
    for (let i = 0; i < uv.length; i++) if (uv[i] < -0.001 || uv[i] > 1.001) { outside++; break; }
    const tan = computeTangents(pos, nrm, uv);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setAttribute('tangent', new THREE.BufferAttribute(tan, 4));
    tris += pos.length / 9;
    sets.push({ name: mname, geometry: geo, tris: pos.length / 9 });
  }
  if (outside) warnings.add('Há UVs fora do espaço 0–1: essas áreas ficam sem textura.');
  if (root.userData.uvFixed?.wrapped) warnings.add(`${root.userData.uvFixed.wrapped} ilha(s) em outro tile (UDIM) foram movidas para o espaço 0–1 sem alterar a aparência.`);

  // geometria única com tudo, usada para projetar sombras
  const all = new Float32Array(sets.reduce((a, s) => a + s.geometry.attributes.position.array.length, 0));
  let o = 0;
  for (const s of sets) { all.set(s.geometry.attributes.position.array, o); o += s.geometry.attributes.position.array.length; }
  const occluder = new THREE.BufferGeometry();
  occluder.setAttribute('position', new THREE.BufferAttribute(all, 3));

  const center = box.getCenter(new THREE.Vector3());
  const sphere = new THREE.Sphere(); box.getBoundingSphere(sphere);
  return {
    name, sets, occluder, tris, meshCount,
    bounds: { box, center, radius: Math.max(sphere.radius, 1e-4) },
    warnings: [...warnings], missingUV,
  };
}

function cleanName(s) { return String(s).replace(/\s+/g, ' ').trim() || 'Material'; }

// Tangentes por vértice (estilo MikkTSpace simplificado): soma por triângulo,
// suaviza entre vértices com mesma posição, normal e UV, e ortonormaliza.
export function computeTangents(pos, nrm, uv) {
  const count = pos.length / 3;
  const tan = new Float32Array(count * 4);
  const tAcc = new Float32Array(count * 3), bAcc = new Float32Array(count * 3);
  for (let t = 0; t < count; t += 3) {
    const i0 = t, i1 = t + 1, i2 = t + 2;
    const e1x = pos[i1 * 3] - pos[i0 * 3], e1y = pos[i1 * 3 + 1] - pos[i0 * 3 + 1], e1z = pos[i1 * 3 + 2] - pos[i0 * 3 + 2];
    const e2x = pos[i2 * 3] - pos[i0 * 3], e2y = pos[i2 * 3 + 1] - pos[i0 * 3 + 1], e2z = pos[i2 * 3 + 2] - pos[i0 * 3 + 2];
    const du1 = uv[i1 * 2] - uv[i0 * 2], dv1 = uv[i1 * 2 + 1] - uv[i0 * 2 + 1];
    const du2 = uv[i2 * 2] - uv[i0 * 2], dv2 = uv[i2 * 2 + 1] - uv[i0 * 2 + 1];
    const det = du1 * dv2 - du2 * dv1;
    if (Math.abs(det) < 1e-12) continue;
    const r = 1 / det;
    const tx = (e1x * dv2 - e2x * dv1) * r, ty = (e1y * dv2 - e2y * dv1) * r, tz = (e1z * dv2 - e2z * dv1) * r;
    const bx = (e2x * du1 - e1x * du2) * r, by = (e2y * du1 - e1y * du2) * r, bz = (e2z * du1 - e1z * du2) * r;
    // peso pela área em UV evita que triângulos minúsculos dominem
    const w = Math.abs(det);
    for (const i of [i0, i1, i2]) {
      tAcc[i * 3] += tx * w; tAcc[i * 3 + 1] += ty * w; tAcc[i * 3 + 2] += tz * w;
      bAcc[i * 3] += bx * w; bAcc[i * 3 + 1] += by * w; bAcc[i * 3 + 2] += bz * w;
    }
  }
  // agrupa vértices iguais
  const key = i => `${Math.round(pos[i * 3] * 1e4)},${Math.round(pos[i * 3 + 1] * 1e4)},${Math.round(pos[i * 3 + 2] * 1e4)}|${Math.round(nrm[i * 3] * 1e3)},${Math.round(nrm[i * 3 + 1] * 1e3)},${Math.round(nrm[i * 3 + 2] * 1e3)}|${Math.round(uv[i * 2] * 1e5)},${Math.round(uv[i * 2 + 1] * 1e5)}`;
  const groups = new Map();
  for (let i = 0; i < count; i++) {
    const k = key(i);
    let g = groups.get(k);
    if (!g) { g = [0, 0, 0, 0, 0, 0]; groups.set(k, g); }
    g[0] += tAcc[i * 3]; g[1] += tAcc[i * 3 + 1]; g[2] += tAcc[i * 3 + 2];
    g[3] += bAcc[i * 3]; g[4] += bAcc[i * 3 + 1]; g[5] += bAcc[i * 3 + 2];
  }
  for (let i = 0; i < count; i++) {
    const g = groups.get(key(i));
    const nx = nrm[i * 3], ny = nrm[i * 3 + 1], nz = nrm[i * 3 + 2];
    let tx = g[0], ty = g[1], tz = g[2];
    const d = nx * tx + ny * ty + nz * tz;
    tx -= nx * d; ty -= ny * d; tz -= nz * d;
    let l = Math.hypot(tx, ty, tz);
    if (l < 1e-10) { // sem UV útil: inventa uma tangente perpendicular
      const ax = Math.abs(nx) < 0.9 ? 1 : 0, ay = ax ? 0 : 1;
      tx = ay * nz; ty = -ax * nz; tz = ax * ny - ay * nx; // cross(a, n)
      l = Math.hypot(tx, ty, tz) || 1;
    }
    tx /= l; ty /= l; tz /= l;
    // sinal (UV espelhada)
    const cx = ny * tz - nz * ty, cy = nz * tx - nx * tz, cz = nx * ty - ny * tx;
    const w = (cx * g[3] + cy * g[4] + cz * g[5]) < 0 ? -1 : 1;
    tan[i * 4] = tx; tan[i * 4 + 1] = ty; tan[i * 4 + 2] = tz; tan[i * 4 + 3] = w;
  }
  return tan;
}

// ---------- texturas do Painter ----------
export const CHANNELS = [
  { key: 'base', label: 'Cor', full: 'Base Color' },
  { key: 'normal', label: 'Normal', full: 'Normal' },
  { key: 'rough', label: 'Rugos.', full: 'Roughness' },
  { key: 'metal', label: 'Metal', full: 'Metallic' },
  { key: 'ao', label: 'AO', full: 'Ambient Occlusion' },
  { key: 'emissive', label: 'Emiss.', full: 'Emissive' },
  { key: 'height', label: 'Height', full: 'Height' },
];

const PATTERNS = [
  ['orm', /(occlusionroughnessmetal(lic|ness)?|_orm|_arm)$/],
  ['base', /(base_?colou?r|basecolou?r|albedo|diffuse|diff|_col|_color|_colou?r|_alb|_bc|_a|_d)$/],
  ['normal', /(normal(_?open_?gl|_?direct_?x|_?gl|_?dx)?|_nrm|_nor|_norm|_n)$/],
  ['rough', /(roughness|rough|_rgh|_r)$/],
  ['metal', /(metal(lic|ness)?|_mtl|_met|_m)$/],
  ['ao', /(mixed_?ao|ambient_?occlusion|occlusion|_ao)$/],
  ['emissive', /(emissive|emission|_emit|_em|_e)$/],
  ['height', /(height|displacement|_disp)$/],
  ['opacity', /(opacity|alpha)$/],
];

export function classifyTexture(fileName) {
  const base = fileName.replace(/\.[^.]+$/, '');
  const low = base.toLowerCase();
  if (/_(rm|mr)$/.test(low)) return { channel: null, prefix: base }; // rugosidade+metal juntos: peça os separados
  for (const [channel, re] of PATTERNS) {
    const m = low.match(re);
    if (m) {
      let prefix = base.slice(0, base.length - m[0].length).replace(/[\s._-]+$/, '');
      const dx = /direct_?x|_dx$/.test(m[0]), gl = /open_?gl|_gl$/.test(m[0]);
      return { channel, prefix, directx: dx, opengl: gl };
    }
  }
  return { channel: null, prefix: base };
}

// Liga cada grupo de texturas a um material pelo nome (Painter: Modelo_Material_Canal).
export function matchGroupToSet(groupNames, setName) {
  const s = setName.toLowerCase();
  let best = null, bestScore = 0;
  for (const g of groupNames) {
    const l = g.toLowerCase();
    let score = 0;
    if (l === s) score = 100;
    else if (l.endsWith('_' + s) || l.endsWith(' ' + s) || l.endsWith('-' + s)) score = 80;
    else if (l.endsWith(s)) score = 60;
    else if (l.includes(s)) score = 40;
    else if (s.includes(l) && l.length > 2) score = 30;
    if (score > bestScore) { bestScore = score; best = g; }
  }
  return best;
}

// GLB já traz as texturas PBR dentro: tira de lá com nomes que o TexBaked reconhece.
// metallicRoughness do glTF: G = rugosidade, B = metal (R costuma ser lixo ou AO): separa em mapas próprios.
// Normais suaves numa malha não indexada (OBJ sem "vn"): junta os cantos pela posição e soma as normais das faces
// vizinhas com até maxDeg de diferença. computeVertexNormals() numa malha não indexada dá sombreado facetado, e o bake
// de uma low de personagem saía com cada quad de um tom
export function smoothNormals(g, maxDeg = 60) {
  const P = g.attributes.position.array, n = P.length / 9, cosT = Math.cos(maxDeg * Math.PI / 180);
  let mn = Infinity, mx = -Infinity; for (let i = 0; i < P.length; i++) { if (P[i] < mn) mn = P[i]; if (P[i] > mx) mx = P[i]; }
  const q = Math.max(1e-9, (mx - mn) * 1e-6), key = i => `${Math.round(P[i] / q)},${Math.round(P[i + 1] / q)},${Math.round(P[i + 2] / q)}`;
  const FN = new Float32Array(n * 3), groups = new Map();
  for (let t = 0; t < n; t++) {
    const o = t * 9, ax = P[o + 3] - P[o], ay = P[o + 4] - P[o + 1], az = P[o + 5] - P[o + 2], bx = P[o + 6] - P[o], by = P[o + 7] - P[o + 1], bz = P[o + 8] - P[o + 2];
    FN[t * 3] = ay * bz - az * by; FN[t * 3 + 1] = az * bx - ax * bz; FN[t * 3 + 2] = ax * by - ay * bx; // peso = área
    for (let c = 0; c < 3; c++) { const k = key(o + c * 3); (groups.get(k) || groups.set(k, []).get(k)).push(t); }
  }
  const out = new Float32Array(P.length), unit = t => { const x = FN[t * 3], y = FN[t * 3 + 1], z = FN[t * 3 + 2], l = Math.hypot(x, y, z) || 1; return [x / l, y / l, z / l]; };
  for (let t = 0; t < n; t++) {
    const ft = unit(t);
    for (let c = 0; c < 3; c++) {
      let sx = 0, sy = 0, sz = 0;
      for (const u of groups.get(key(t * 9 + c * 3))) { const fu = unit(u); if (u === t || ft[0] * fu[0] + ft[1] * fu[1] + ft[2] * fu[2] >= cosT) { sx += FN[u * 3]; sy += FN[u * 3 + 1]; sz += FN[u * 3 + 2]; } }
      const l = Math.hypot(sx, sy, sz) || 1; out[t * 9 + c * 3] = sx / l; out[t * 9 + c * 3 + 1] = sy / l; out[t * 9 + c * 3 + 2] = sz / l;
    }
  }
  g.setAttribute('normal', new THREE.BufferAttribute(out, 3));
}

export async function extractGLBTextures(file) {
  if (!/\.glb$/i.test(file.name)) return [];
  const buf = await file.arrayBuffer(), dv = new DataView(buf);
  if (dv.getUint32(0, true) !== 0x46546C67) return [];
  let off = 12, json = null, bin = null;
  while (off < buf.byteLength) {
    const len = dv.getUint32(off, true), type = dv.getUint32(off + 4, true);
    if (type === 0x4E4F534A) json = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, off + 8, len)));
    else if (type === 0x004E4942) bin = new Uint8Array(buf, off + 8, len);
    off += 8 + len;
  }
  if (!json?.images?.length || !json.materials?.length) return [];
  const imgCache = new Map();
  const blobOf = ti => {
    const tex = json.textures?.[ti]; const ii = tex?.source ?? tex?.extensions?.EXT_texture_webp?.source; if (ii == null) return null;
    if (imgCache.has(ii)) return imgCache.get(ii);
    const im = json.images[ii]; let blob = null;
    if (im.bufferView != null && bin) { const bv = json.bufferViews[im.bufferView]; blob = new Blob([bin.slice(bv.byteOffset || 0, (bv.byteOffset || 0) + bv.byteLength)], { type: im.mimeType || 'image/png' }); }
    else if (im.uri?.startsWith('data:')) { const [h, d] = im.uri.split(','); const b = atob(d); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); blob = new Blob([u], { type: h.slice(5).split(';')[0] }); }
    imgCache.set(ii, blob); return blob;
  };
  const channelPNG = async (blob, ch, name) => {
    const bmp = await createImageBitmap(blob);
    const cv = new OffscreenCanvas(bmp.width, bmp.height), cx = cv.getContext('2d');
    cx.drawImage(bmp, 0, 0); const id = cx.getImageData(0, 0, bmp.width, bmp.height), d = id.data;
    for (let i = 0; i < d.length; i += 4) { const v = d[i + ch]; d[i] = d[i + 1] = d[i + 2] = v; d[i + 3] = 255; }
    cx.putImageData(id, 0, 0);
    return new File([await cv.convertToBlob({ type: 'image/jpeg', quality: 0.95 })], name.replace(/\.png$/, '.jpg'), { type: 'image/jpeg' });
  };
  const ext = b => b.type.includes('jpeg') ? 'jpg' : b.type.includes('webp') ? 'webp' : 'png';
  const out = [];
  for (const m of json.materials) {
    const name = (m.name || 'Material').trim() || 'Material', pbr = m.pbrMetallicRoughness || {};
    const add = (ti, suf) => { const b = ti != null && blobOf(ti); if (b) out.push(new File([b], `${name}_${suf}.${ext(b)}`, { type: b.type })); return b; };
    add(pbr.baseColorTexture?.index, 'BaseColor');
    add(m.normalTexture?.index, 'Normal');
    add(m.emissiveTexture?.index, 'Emissive');
    const mr = pbr.metallicRoughnessTexture?.index != null && blobOf(pbr.metallicRoughnessTexture.index);
    try {
      if (mr) { out.push(await channelPNG(mr, 1, `${name}_Roughness.png`)); out.push(await channelPNG(mr, 2, `${name}_Metallic.png`)); }
      const oc = m.occlusionTexture?.index != null && blobOf(m.occlusionTexture.index);
      if (oc) out.push(await channelPNG(oc, 0, `${name}_AmbientOcclusion.png`));
    } catch (e) { console.warn('GLB: canal não separado', e); }
  }
  return out;
}
