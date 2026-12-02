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
  if (ext === 'obj') return new OBJLoader().parse(await file.text());
  if (ext === 'fbx') return new FBXLoader(silentManager).parse(await file.arrayBuffer(), '');
  if (ext === 'glb' || ext === 'gltf') {
    const data = ext === 'glb' ? await file.arrayBuffer() : await file.text();
    return new Promise((res, rej) => new GLTFLoader(silentManager).parse(data, '', g => res(g.scene), rej));
  }
  throw new Error(`Formato .${ext} não suportado. Use OBJ ou FBX (GLB também funciona).`);
}

export async function loadModelFile(file, { upAxis = 'y', allowNoUV = false } = {}) {
  return buildModel(await loadRoot(file), { name: file.name, upAxis, allowNoUV });
}

export function buildModel(root, { name = 'modelo', upAxis = 'y', allowNoUV = false } = {}) {
  if (upAxis === 'z') root.rotation.x -= Math.PI / 2;
  root.updateMatrixWorld(true);

  const buckets = new Map(); // nome do material -> {pos:[], nrm:[], uv:[]}
  const warnings = new Set();
  let meshCount = 0;
  const v = new THREE.Vector3(), n = new THREE.Vector3();
  const nm = new THREE.Matrix3();

  root.traverse(obj => {
    if (!obj.isMesh || !obj.geometry) return;
    meshCount++;
    let g = obj.geometry;
    if (!g.attributes.position) return;
    if (g.index) g = g.toNonIndexed();
    if (!g.attributes.normal) g.computeVertexNormals();
    const P = g.attributes.position, N = g.attributes.normal, U = g.attributes.uv;
    if (!U && !allowNoUV) { warnings.add(`"${obj.name || 'malha'}" não tem UV e foi ignorada.`); return; }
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
        const order = flip ? [0, 2, 1] : [0, 1, 2];
        for (const k of order) {
          const j = i + k;
          v.fromBufferAttribute(P, j).applyMatrix4(obj.matrixWorld);
          n.fromBufferAttribute(N, j).applyMatrix3(nm).normalize();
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
  if (outside) warnings.add('Há UVs fora do quadrado 0–1: essas partes ficam fora da textura.');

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
    warnings: [...warnings],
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
];

const PATTERNS = [
  ['orm', /(occlusionroughnessmetal(lic|ness)?|_orm|_arm)$/],
  ['base', /(base_?colou?r|basecolou?r|albedo|diffuse|diff|_col|_color|_colou?r)$/],
  ['normal', /(normal(_?open_?gl|_?direct_?x|_?gl|_?dx)?|_nrm|_nor|_norm|_n)$/],
  ['rough', /(roughness|rough|_rgh)$/],
  ['metal', /(metal(lic|ness)?|_mtl)$/],
  ['ao', /(mixed_?ao|ambient_?occlusion|occlusion|_ao)$/],
  ['emissive', /(emissive|emission|_emit|_em)$/],
  ['height', /(height|displacement|_disp)$/],
  ['opacity', /(opacity|alpha)$/],
];

export function classifyTexture(fileName) {
  const base = fileName.replace(/\.[^.]+$/, '');
  const low = base.toLowerCase();
  for (const [channel, re] of PATTERNS) {
    const m = low.match(re);
    if (m) {
      let prefix = base.slice(0, base.length - m[0].length).replace(/[\s._-]+$/, '');
      const dx = /direct_?x|_dx$/.test(m[0]);
      return { channel, prefix, directx: dx };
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
