// TexBaked: projetos (.texbaked) e salvamento automático no navegador.
//
// Um projeto é um .zip com:
//   project.json        configurações, ligações das texturas, versões, desfazer
//   model/<arquivo>     o OBJ/FBX/GLB
//   textures/<arquivo>  as texturas do Painter
//   hdri/<arquivo>      HDRI próprio (se houver)
//   paint/set<N>.png    pintura do pincel de luz (16 bits em R+G)
//   versions/<id>.png   cada bake final (histórico) + miniatura
import { zipSync, unzipSync, strToU8, strFromU8 } from 'three/addons/libs/fflate.module.js';

export const PROJECT_FORMAT = 'texbaked-project';
export const PROJECT_VERSION = 1;

const IMG = /\.(png|jpe?g|webp|tga|hdr|exr)$/i;

export async function buildProject(p) {
  const files = {};
  const add = (path, bytes, compress) => { files[path] = [bytes, { level: compress ? 6 : 0 }]; };
  const json = { format: PROJECT_FORMAT, version: PROJECT_VERSION, app: 'TexBaked 2', ...p.meta };
  if (p.model) { json.model = 'model/' + p.model.name; add(json.model, new Uint8Array(await p.model.arrayBuffer()), !IMG.test(p.model.name)); }
  if (p.high) { json.high = 'high/' + p.high.name; add(json.high, new Uint8Array(await p.high.arrayBuffer()), true); }
  json.textures = [];
  for (const t of p.textures) {
    const path = `textures/${t.file.name}`;
    if (!files[path]) add(path, new Uint8Array(await t.file.arrayBuffer()), false);
    json.textures.push({ path, group: t.group, channel: t.channel, set: t.set ?? null, directx: !!t.directx });
  }
  if (p.hdri) { json.hdriFile = 'hdri/' + p.hdri.name; add(json.hdriFile, new Uint8Array(p.hdri.bytes), true); }
  json.paint = [];
  for (const pt of p.paint) { const path = `paint/set${pt.set}.png`; add(path, pt.png, false); json.paint.push({ set: pt.set, path, size: pt.size }); }
  json.versions = [];
  for (const v of p.versions) {
    const entry = { ...v.meta };
    if (v.thumb) { entry.thumb = `versions/${v.meta.id}_thumb.jpg`; add(entry.thumb, v.thumb, false); }
    entry.images = [];
    for (const img of v.images || []) { const path = `versions/${v.meta.id}_${img.name}`; add(path, img.bytes, false); entry.images.push({ name: img.name, path }); }
    json.versions.push(entry);
  }
  add('project.json', strToU8(JSON.stringify(json, null, 1)), true);
  return zipSync(files);
}

export function parseProject(bytes) {
  const z = unzipSync(new Uint8Array(bytes));
  if (!z['project.json']) throw new Error('Este arquivo não é um projeto do TexBaked.');
  const json = JSON.parse(strFromU8(z['project.json']));
  if (json.format !== PROJECT_FORMAT) throw new Error('Formato de projeto desconhecido.');
  const file = (path, type = '') => path && z[path] ? new File([z[path]], path.split('/').pop(), { type }) : null;
  return { json, z, file };
}

// ---------- salvamento automático (IndexedDB) ----------
// "meta" guarda nome/data/miniatura (lista rápida); "data" guarda o .zip inteiro
const DB = 'texbaked';
function db() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 2);
    r.onupgradeneeded = () => {
      for (const n of ['meta', 'data']) if (!r.result.objectStoreNames.contains(n)) r.result.createObjectStore(n, { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function run(stores, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(stores, mode);
    let out;
    Promise.resolve(fn(t)).then(v => { out = v; });
    t.oncomplete = () => res(out?.result ?? out);
    t.onerror = () => rej(t.error);
  });
}
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
export const recent = {
  async put({ id, name, modified, thumb, bytes }) {
    const d = await db();
    await new Promise((res, rej) => {
      const t = d.transaction(['meta', 'data'], 'readwrite');
      t.objectStore('meta').put({ id, name, modified, thumb, size: bytes.byteLength });
      t.objectStore('data').put({ id, bytes });
      t.oncomplete = res; t.onerror = () => rej(t.error);
    });
  },
  async get(id) { const d = await db(); return (await req(d.transaction('data').objectStore('data').get(id)))?.bytes; },
  async del(id) {
    const d = await db();
    await new Promise((res, rej) => { const t = d.transaction(['meta', 'data'], 'readwrite'); t.objectStore('meta').delete(id); t.objectStore('data').delete(id); t.oncomplete = res; t.onerror = () => rej(t.error); });
  },
  async list() {
    const d = await db();
    const all = await req(d.transaction('meta').objectStore('meta').getAll());
    return (all || []).sort((a, b) => b.modified - a.modified);
  },
};
