// TexBaked: interface e fluxo (carregar, ajustar, bake, baixar).
import * as THREE from 'three';
import { TGALoader } from 'three/addons/loaders/TGALoader.js';
import { zipSync } from 'three/addons/libs/fflate.module.js';
import { loadModelFile, buildModel, classifyTexture, matchGroupToSet, CHANNELS } from './model.js';
import { Baker, QUALITY } from './baker.js';
import { Viewport } from './viewport.js';

const $ = s => document.querySelector(s);
const STORE = 'texbaked:settings:v1';

// ---------------- configurações ----------------
const DEFAULTS = {
  sky: { enabled: true, intensity: 1.05, skyColor: '#d3dde8', groundColor: '#6e665a' },
  sun: { enabled: true, color: '#fff3e0', intensity: 1.6, azimuth: 30, elevation: 62, softness: 6 },
  gi: { enabled: true, intensity: 1 },
  points: [],
  material: { normalStrength: 1, normalDirectX: false, aoTex: 1, aoTexDirect: 0.6, specular: 1, emissive: 1, defaultRough: 0.6 },
  output: { res: 1024, quality: 'good', padding: 8, exposure: 1, tonemap: 'soft', mode: 'final', format: 'png', jpgQuality: 92, saturation: 1, contrast: 1 },
};

const PRESETS = [
  { name: 'Neutra AC', color: '#d9d4c8', tip: 'Luz de cima, suave. Boa para qualquer modelo que gira no mapa.',
    s: { sky: { enabled: true, intensity: 1.05, skyColor: '#d3dde8', groundColor: '#6e665a' }, sun: { enabled: true, color: '#fff3e0', intensity: 1.6, azimuth: 30, elevation: 62, softness: 6 }, gi: { enabled: true, intensity: 1 } } },
  { name: 'Sol forte', color: '#ffd27a', tip: 'Sol de meio de tarde com sombra marcada.',
    s: { sky: { enabled: true, intensity: 0.8, skyColor: '#a9c4e4', groundColor: '#5a5044' }, sun: { enabled: true, color: '#fff0d2', intensity: 2.8, azimuth: 40, elevation: 48, softness: 2 } } },
  { name: 'Entardecer', color: '#ff8a3d', tip: 'Sol baixo e alaranjado, sombras longas, céu azulado.',
    s: { sky: { enabled: true, intensity: 0.7, skyColor: '#7d92c4', groundColor: '#4a3a33' }, sun: { enabled: true, color: '#ffb066', intensity: 2.6, azimuth: 70, elevation: 18, softness: 3 } } },
  { name: 'Nublado', color: '#9aa4ad', tip: 'Sem sol: só céu claro. Oclusão bem marcada, sem sombra dura.',
    s: { sky: { enabled: true, intensity: 1.35, skyColor: '#e4e8ec', groundColor: '#6b665f' }, sun: { enabled: false } } },
  { name: 'Interior', color: '#6d5a48', tip: 'Ambiente escuro e quente; combine com luzes pontuais.',
    s: { sky: { enabled: true, intensity: 0.55, skyColor: '#8f8577', groundColor: '#3a332c' }, sun: { enabled: true, color: '#ffe2b8', intensity: 1.2, azimuth: 120, elevation: 65, softness: 10 } } },
  { name: 'Só AO', color: '#ffffff', tip: 'Branco puro: gera só a oclusão (para usar no Painter ou multiplicar).',
    s: { sky: { enabled: true, intensity: 1, skyColor: '#ffffff', groundColor: '#ffffff' }, sun: { enabled: false }, gi: { enabled: false }, output: { mode: 'ao' } } },
];

let S = loadSettings();
function loadSettings() {
  try { const j = JSON.parse(localStorage.getItem(STORE)); if (j) return deepMerge(structuredClone(DEFAULTS), j); } catch {}
  return structuredClone(DEFAULTS);
}
function saveSettings() { try { localStorage.setItem(STORE, JSON.stringify(S)); } catch {} }
function deepMerge(a, b) {
  for (const k of Object.keys(b || {})) {
    if (b[k] && typeof b[k] === 'object' && !Array.isArray(b[k]) && a[k] && typeof a[k] === 'object') deepMerge(a[k], b[k]);
    else a[k] = b[k];
  }
  return a;
}
const getP = p => p.split('.').reduce((o, k) => o?.[k], S);
const setP = (p, v) => { const ks = p.split('.'); const last = ks.pop(); ks.reduce((o, k) => o[k], S)[last] = v; };

// ---------------- estado ----------------
const state = {
  model: null, modelFile: null, upAxis: 'y',
  groups: new Map(),          // prefixo -> { channel -> {file, tex, url, w, h} }
  assign: [],                 // por conjunto: nome do grupo
  overrides: [],              // por conjunto: { channel -> {file, tex, url} }
  baked: false, finalRes: 0,
  selectedPoint: -1,
};

// ---------------- WebGL ----------------
const canvas = $('#gl');
let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: false, powerPreference: 'high-performance' });
} catch (e) {
  document.body.innerHTML = '<div style="padding:40px;font:18px sans-serif;color:#eee;background:#111;height:100vh">Este navegador não conseguiu abrir o WebGL 2. Use o Chrome ou o Edge atualizados, com aceleração de hardware ligada.</div>';
  throw e;
}
renderer.outputColorSpace = THREE.SRGBColorSpace;
const baker = new Baker(renderer);
const view = new Viewport(canvas, renderer);
{
  const gl = renderer.getContext();
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  const name = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  $('#stGpu').innerHTML = `GPU: <b>${esc(shortGpu(name))}</b>${baker.floatOK ? '' : ' (sem float: sombras menos precisas)'} · textura máx. ${baker.maxTex}`;
}
function shortGpu(s) { return String(s).replace(/ANGLE \((.*)\)/, '$1').replace(/, (OpenGL|Direct3D|Vulkan).*$/i, '').replace(/\s+\(0x[0-9a-f]+\)/i, '').slice(0, 60); }

// ---------------- controles ----------------
function pct(input) {
  const min = +input.min, max = +input.max, v = +input.value;
  input.style.setProperty('--p', ((v - min) / (max - min) * 100) + '%');
}
function slider(path, label, min, max, step, fmt = v => v, opts = {}) {
  const row = document.createElement('div'); row.className = 'row';
  row.innerHTML = `<span class="lbl" title="${esc(opts.tip || '')}">${label}</span><span class="val"><input type="range" min="${min}" max="${max}" step="${step}"><output></output></span>`;
  const inp = row.querySelector('input'), out = row.querySelector('output');
  const get = opts.get || (() => getP(path)), set = opts.set || (v => setP(path, v));
  const sync = () => { inp.value = get(); out.textContent = fmt(+inp.value); pct(inp); };
  inp.addEventListener('input', () => { set(+inp.value); out.textContent = fmt(+inp.value); pct(inp); changed(opts.kind); });
  inp.addEventListener('dblclick', () => { if (opts.def !== undefined) { set(opts.def); sync(); changed(opts.kind); } });
  row.sync = sync; sync();
  return row;
}
function color(path, label, opts = {}) {
  const row = document.createElement('div'); row.className = 'row';
  row.innerHTML = `<span class="lbl">${label}</span><span class="val"><input type="color"><span class="hex" style="color:var(--dim);font-size:13px"></span></span>`;
  const inp = row.querySelector('input'), hex = row.querySelector('.hex');
  const get = opts.get || (() => getP(path)), set = opts.set || (v => setP(path, v));
  const sync = () => { inp.value = get(); hex.textContent = get().toUpperCase(); };
  inp.addEventListener('input', () => { set(inp.value); hex.textContent = inp.value.toUpperCase(); changed(opts.kind); });
  row.sync = sync; sync();
  return row;
}
function seg(path, label, options, opts = {}) {
  const row = document.createElement('div'); row.className = 'row';
  row.innerHTML = `<span class="lbl" title="${esc(opts.tip || '')}">${label}</span><span class="val"><div class="seg"></div></span>`;
  const box = row.querySelector('.seg');
  for (const [v, t, tip] of options) {
    const b = document.createElement('button'); b.textContent = t; b.dataset.v = v; if (tip) b.title = tip;
    b.addEventListener('click', () => { setP(path, typeof getP(path) === 'number' ? +v : v); sync(); changed(opts.kind); });
    box.appendChild(b);
  }
  const sync = () => box.querySelectorAll('button').forEach(b => b.classList.toggle('on', String(getP(path)) === b.dataset.v));
  row.sync = sync; sync();
  return row;
}
const controls = [];
function mount(el, rows) { for (const r of rows) { el.appendChild(r); controls.push(r); } }
const f2 = v => v.toFixed(2), deg = v => Math.round(v) + '°', px = v => v + ' px', pc = v => Math.round(v * 100) + '%';

mount($('#ctlSun'), [
  color('sun.color', 'Cor'),
  slider('sun.intensity', 'Intensidade', 0, 6, 0.05, f2, { def: DEFAULTS.sun.intensity }),
  slider('sun.azimuth', 'Direção', -180, 180, 1, deg, { tip: 'Gira o sol em volta do modelo' }),
  slider('sun.elevation', 'Altura', 2, 90, 1, deg, { tip: '90° = sol a pino' }),
  slider('sun.softness', 'Sombra macia', 0, 25, 0.5, deg, { tip: 'Tamanho do sol no céu: 0 = sombra dura' }),
]);
mount($('#ctlSky'), [
  color('sky.skyColor', 'Cor do céu'),
  color('sky.groundColor', 'Cor do chão', { tip: 'Luz que vem de baixo (rebatida do chão)' }),
  slider('sky.intensity', 'Intensidade', 0, 3, 0.05, f2, { def: DEFAULTS.sky.intensity }),
]);
mount($('#ctlGI'), [
  slider('gi.intensity', 'Intensidade', 0, 2.5, 0.05, f2, { def: 1, tip: 'Quanto a luz quica entre as partes do modelo' }),
]);
mount($('#ctlMaterial'), [
  slider('material.normalStrength', 'Força do normal', 0, 3, 0.05, f2, { def: 1, tip: 'Quanto o relevo do normal map aparece' }),
  slider('material.aoTex', 'AO da textura', 0, 1, 0.05, pc, { def: 1, tip: 'Quanto o AO do Painter escurece a luz ambiente' }),
  slider('material.aoTexDirect', 'AO na luz direta', 0, 1, 0.05, pc, { def: 0.6, tip: 'Quanto o AO do Painter escurece também o sol e as lâmpadas' }),
  slider('material.specular', 'Brilho (especular)', 0, 3, 0.05, f2, { def: 1, tip: 'Reflexo falso de metal e verniz, já que o AC não tem reflexo' }),
  slider('material.emissive', 'Emissivo', 0, 4, 0.05, f2, { def: 1 }),
  slider('material.defaultRough', 'Rugosidade padrão', 0, 1, 0.01, f2, { def: 0.6, tip: 'Usada quando não há mapa de roughness' }),
]);
mount($('#ctlOutput'), [
  seg('output.res', 'Resolução', [[256, '256'], [512, '512'], [1024, '1K'], [2048, '2K'], [4096, '4K']], { kind: 'final' }),
  seg('output.quality', 'Qualidade', [['draft', 'Rápida', 'Menos amostras: bom para testar'], ['good', 'Boa', 'Padrão'], ['max', 'Máxima', 'Mais amostras e sombras mais finas: mais lento']], { kind: 'final' }),
  seg('output.mode', 'Gerar', [['final', 'Textura final'], ['light', 'Só luz', 'Mapa de luz cinza/colorido para multiplicar'], ['ao', 'Só AO']]),
  slider('output.exposure', 'Exposição', 0.2, 2.5, 0.01, f2, { def: 1 }),
  slider('output.contrast', 'Contraste', 0.5, 1.6, 0.01, f2, { def: 1 }),
  slider('output.saturation', 'Saturação', 0, 1.8, 0.01, f2, { def: 1 }),
  seg('output.tonemap', 'Estouro', [['soft', 'Suave', 'Comprime as partes muito claras'], ['clip', 'Cortar', 'Corta no branco']]),
  slider('output.padding', 'Margem', 2, 32, 1, px, { def: 8, kind: 'final', tip: 'Pixels de cor estendidos para fora das ilhas da UV (medido a 1K)' }),
  seg('output.format', 'Formato', [['png', 'PNG'], ['jpg', 'JPG']], { kind: 'final' }),
]);

document.querySelectorAll('input[data-path]').forEach(inp => {
  const path = inp.dataset.path;
  const sync = () => { inp.checked = !!getP(path); inp.closest('.sub')?.classList.toggle('off', !inp.checked); };
  inp.addEventListener('change', () => { setP(path, inp.checked); sync(); changed(); });
  inp.sync = sync; sync(); controls.push(inp);
});

// predefinições
const presetBox = $('#presets');
PRESETS.forEach(p => {
  const b = document.createElement('button');
  b.innerHTML = `<i style="background:${p.color}"></i>${p.name}`; b.title = p.tip;
  b.addEventListener('click', () => {
    deepMerge(S, structuredClone(p.s));
    if (!p.s.gi) S.gi.enabled = true;
    if (!p.s.output) S.output.mode = 'final';
    presetBox.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
    syncAll(); changed();
  });
  presetBox.appendChild(b);
});

// luzes pontuais
const POINT_COLORS = ['#ffb35c', '#7fc8ff', '#ff5a4f'];
$('#btnAddPoint').addEventListener('click', () => {
  if (S.points.length >= 3) return toast('O máximo são 3 luzes pontuais.');
  const i = S.points.length;
  const ang = i * 2.1;
  S.points.push({ enabled: true, color: POINT_COLORS[i], intensity: 2.5, range: 1.6, size: 0.06, pos: [Math.cos(ang) * 0.9, 0.7, Math.sin(ang) * 0.9] });
  renderPoints(); changed(); view.selectPoint(i);
});
function renderPoints() {
  const box = $('#pointList'); box.innerHTML = '';
  if (!S.points.length) { box.innerHTML = '<div class="empty-pt">Nenhuma. Use para lâmpadas, telas, fogo… Clique na bolinha no 3D e arraste as setas para posicionar.</div>'; return; }
  S.points.forEach((p, i) => {
    const d = document.createElement('div'); d.className = 'pt' + (state.selectedPoint === i ? ' sel' : '');
    d.innerHTML = `<div class="pt-h"><label class="sw"><input type="checkbox"><i></i></label><span class="dot" style="color:${p.color};background:${p.color}"></span><span>Luz ${i + 1}</span><span class="grow"></span><button class="mini sel">Mover</button><button class="mini del" title="Remover">✕</button></div>`;
    const chk = d.querySelector('input'); chk.checked = p.enabled;
    chk.addEventListener('change', () => { p.enabled = chk.checked; changed(); });
    d.querySelector('.del').addEventListener('click', () => { S.points.splice(i, 1); view.selectPoint(-1); renderPoints(); changed(); });
    d.querySelector('.sel').addEventListener('click', () => view.selectPoint(i));
    const rows = [
      color(null, 'Cor', { get: () => p.color, set: v => { p.color = v; d.querySelector('.dot').style.cssText = `color:${v};background:${v}`; } }),
      slider(null, 'Intensidade', 0, 12, 0.05, f2, { get: () => p.intensity, set: v => p.intensity = v }),
      slider(null, 'Alcance', 0.1, 5, 0.01, f2, { get: () => p.range, set: v => p.range = v, tip: 'Em raios do modelo' }),
      slider(null, 'Tamanho', 0, 0.5, 0.005, f2, { get: () => p.size, set: v => p.size = v, tip: 'Tamanho da lâmpada: maior = sombra mais macia' }),
      slider(null, 'X', -2.5, 2.5, 0.01, f2, { get: () => p.pos[0], set: v => p.pos[0] = v }),
      slider(null, 'Y', -2.5, 2.5, 0.01, f2, { get: () => p.pos[1], set: v => p.pos[1] = v }),
      slider(null, 'Z', -2.5, 2.5, 0.01, f2, { get: () => p.pos[2], set: v => p.pos[2] = v }),
    ];
    rows.forEach(r => d.appendChild(r));
    d.posRows = rows.slice(4);
    box.appendChild(d);
  });
}
view.onPointMove = (i, rel) => {
  const p = S.points[i]; if (!p) return;
  p.pos = rel.map(v => Math.max(-2.5, Math.min(2.5, v)));
  const el = $('#pointList').children[i];
  el?.posRows?.forEach(r => r.sync());
  view.updateLights(S);
};
view.onPointDragEnd = () => changed();
view.onSelectPoint = i => { state.selectedPoint = i; [...$('#pointList').children].forEach((el, k) => el.classList?.toggle('sel', k === i)); };

function syncAll() { controls.forEach(c => c.sync?.()); renderPoints(); $('#segNormal').querySelectorAll('button').forEach(b => b.classList.toggle('on', (b.dataset.v === 'dx') === !!S.material.normalDirectX)); }
syncAll();

$('#segNormal').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  S.material.normalDirectX = b.dataset.v === 'dx';
  state.overrides.forEach(o => o && delete o.normalDirectX);
  for (const g of state.groups.values()) delete g.normalDirectX;
  syncAll(); changed();
});
$('#segUp').addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b || b.dataset.v === state.upAxis) return;
  state.upAxis = b.dataset.v;
  $('#segUp').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
  if (state.modelFile) await openModel(state.modelFile);
});

// ---------------- mudanças e prévia ao vivo ----------------
let liveTimer = 0;
function changed(kind) {
  saveSettings();
  view.updateLights(S);
  view.normalDX = S.material.normalDirectX; view.normalStrength = S.material.normalStrength; view.defaultRough = S.material.defaultRough;
  if (view.mode === 'pbr') view.refreshMaterials();
  if (kind === 'final') { updateDownloads(); return; }
  state.baked = false;
  updateDownloads();
  scheduleLive();
}
function scheduleLive(delay = 160) {
  if (!$('#chkLive').checked || !state.model) return;
  clearTimeout(liveTimer);
  liveTimer = setTimeout(() => runBake('preview'), delay);
}
$('#chkLive').addEventListener('change', () => scheduleLive(0));

// ---------------- bake ----------------
let job = null;      // bake em andamento
let pending = null;  // próximo pedido
async function runBake(quality) {
  if (!state.model) return toast('Carregue um modelo primeiro.');
  if (job) {
    if (job.quality === 'preview' || quality !== 'preview') job.cancelled = true;
    pending = quality; return;
  }
  const me = job = { quality, cancelled: false };
  const final = quality !== 'preview';
  const prog = $('#progress');
  if (final) { prog.hidden = false; $('#btnBake').disabled = true; }
  try {
    const res = await baker.bake(S, texturesForBaker(), {
      quality: final ? S.output.quality : 'preview',
      isCancelled: () => me.cancelled,
      onProgress: (p, label) => { if (final) { $('#progressBar').style.width = (p * 100).toFixed(1) + '%'; $('#progressTxt').textContent = `${label} · ${Math.round(p * 100)}%`; } },
    });
    view.setOutputs(baker.outputs);
    if (final) {
      state.baked = true; state.finalRes = res.outRes;
      $('#stBake').innerHTML = `Bake: <b>${res.outRes}×${res.outRes}</b> em <b>${(res.ms / 1000).toFixed(1)} s</b> (luz ${res.lightRes})`;
      updateDownloads();
      toast(`Bake pronto: ${res.outRes}×${res.outRes} em ${(res.ms / 1000).toFixed(1)} s`, 'ok');
      if (view.mode === 'pbr') setMode('baked');
    } else {
      $('#stBake').innerHTML = `Prévia: <b>${(res.ms).toFixed(0)} ms</b>`;
    }
  } catch (e) {
    if (!e.cancelled) { console.error(e); toast('Erro no bake: ' + e.message); }
  } finally {
    job = null;
    if (final) { prog.hidden = true; $('#btnBake').disabled = false; }
    if (pending) { const q = pending; pending = null; runBake(q); }
  }
}
$('#btnBake').addEventListener('click', () => runBake('final'));
$('#btnCancel').addEventListener('click', () => { if (job) job.cancelled = true; pending = null; });

function texturesForBaker() {
  if (!state.model) return [];
  return state.model.sets.map((_, i) => {
    const g = state.groups.get(state.assign[i]) || {};
    const o = state.overrides[i] || {};
    const t = {};
    for (const k of ['base', 'normal', 'rough', 'metal', 'ao', 'emissive', 'orm']) {
      const src = o[k] !== undefined ? o[k] : g[k];
      if (src) t[k] = src.tex;
    }
    const dx = o.normal?.directx ?? g.normal?.directx;
    if (dx) t.normalDirectX = true;
    if (S.material.normalDirectX) t.normalDirectX = true;
    return t;
  });
}

// ---------------- downloads ----------------
function updateDownloads() {
  const box = $('#downloads'); box.innerHTML = '';
  if (!state.model) return;
  if (!state.baked) {
    if (baker.outputs.some(Boolean)) box.innerHTML = `<div class="empty-pt">A prévia mostra o resultado em baixa qualidade. Aperte <b>BAKE</b> para gerar a textura em ${S.output.res >= 1024 ? (S.output.res / 1024) + 'K' : S.output.res}.</div>`;
    return;
  }
  const ext = S.output.format === 'jpg' ? 'jpg' : 'png';
  state.model.sets.forEach((s, i) => {
    const d = document.createElement('div'); d.className = 'dl';
    const name = fileNameFor(s.name, ext);
    d.innerHTML = `<img alt=""><div class="t"><b>${esc(name)}</b><small>${state.finalRes}×${state.finalRes} · ${ext.toUpperCase()}</small></div><button class="primary">Baixar</button>`;
    d.querySelector('button').addEventListener('click', () => downloadSet(i));
    box.appendChild(d);
    thumb(i).then(url => { const img = d.querySelector('img'); if (img) img.src = url; });
  });
  if (state.model.sets.length > 1) {
    const b = document.createElement('button'); b.className = 'ghost'; b.textContent = 'Baixar todas (.zip)';
    b.addEventListener('click', downloadZip); box.appendChild(b);
  }
  if (link.port) {
    const b = document.createElement('button'); b.className = 'ghost';
    const dir = link.manifest?.outputDir;
    b.textContent = dir ? 'Salvar na pasta do Painter' : 'Salvar pelo Painter (escolha a pasta no plugin)';
    if (dir) b.title = dir;
    b.addEventListener('click', linkSaveAll); box.appendChild(b);
  }
}
function fileNameFor(setName, ext) {
  const base = (state.modelFile ? state.modelFile.name.replace(/\.[^.]+$/, '') : 'modelo');
  const n = state.model.sets.length > 1 ? `${base}_${setName}` : base;
  const suf = { final: 'baked', light: 'luz', ao: 'ao' }[S.output.mode] || 'baked';
  return `${n}_${suf}.${ext}`.replace(/[^\w.\-]+/g, '_');
}
async function thumb(i) {
  const cv = baker.readCanvas(i); if (!cv) return '';
  const t = document.createElement('canvas'); t.width = t.height = 76;
  t.getContext('2d').drawImage(cv, 0, 0, 76, 76);
  return t.toDataURL();
}
function encode(i) {
  const cv = baker.readCanvas(i);
  const jpg = S.output.format === 'jpg';
  return new Promise(r => cv.toBlob(r, jpg ? 'image/jpeg' : 'image/png', jpg ? S.output.jpgQuality / 100 : undefined));
}
async function downloadSet(i) {
  const ext = S.output.format === 'jpg' ? 'jpg' : 'png';
  const blob = await encode(i);
  saveBlob(blob, fileNameFor(state.model.sets[i].name, ext));
}
async function downloadZip() {
  const ext = S.output.format === 'jpg' ? 'jpg' : 'png';
  const files = {};
  for (let i = 0; i < state.model.sets.length; i++) {
    const blob = await encode(i);
    files[fileNameFor(state.model.sets[i].name, ext)] = [new Uint8Array(await blob.arrayBuffer()), { level: 0 }];
  }
  const zip = zipSync(files);
  saveBlob(new Blob([zip], { type: 'application/zip' }), (state.modelFile?.name.replace(/\.[^.]+$/, '') || 'texbaked') + '_baked.zip');
}
function saveBlob(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

// ---------------- arquivos ----------------
const MODEL_EXT = /\.(obj|fbx|glb|gltf)$/i, IMG_EXT = /\.(png|jpe?g|webp|tga|bmp)$/i;
async function handleFiles(files) {
  files = [...files];
  const model = files.find(f => MODEL_EXT.test(f.name));
  const imgs = files.filter(f => IMG_EXT.test(f.name));
  const other = files.filter(f => !MODEL_EXT.test(f.name) && !IMG_EXT.test(f.name) && !/\.mtl$/i.test(f.name));
  if (other.length) toast(`Ignorado: ${other.map(f => f.name).join(', ')}`);
  if (model) await openModel(model);
  if (imgs.length) await addTextures(imgs);
}

async function openModel(file) {
  try {
    setBusy(`Lendo ${file.name}…`);
    const m = await loadModelFile(file, { upAxis: state.upAxis });
    setModel(m, file);
  } catch (e) {
    console.error(e); toast('Não consegui abrir o modelo: ' + e.message);
  } finally { setBusy(null); }
}
function setModel(m, file) {
  state.model = m; state.modelFile = file; state.baked = false;
  state.overrides = m.sets.map((_, i) => state.overrides[i] || {});
  baker.setModel(m);
  view.setModel(m, []);
  autoAssign();
  view.updateLights(S);
  $('#empty').classList.add('hide');
  const info = $('#modelInfo'); info.hidden = false;
  info.innerHTML = `<b>${esc(file.name)}</b><br>${m.tris.toLocaleString('pt-BR')} triângulos · ${m.sets.length} ${m.sets.length > 1 ? 'materiais (texture sets)' : 'material'}` +
    m.warnings.map(w => `<span class="warn">⚠ ${esc(w)}</span>`).join('');
  $('#stModel').innerHTML = `Modelo: <b>${esc(file.name)}</b> · ${m.tris.toLocaleString('pt-BR')} tri`;
  $('#barInfo').textContent = `${file.name} · ${m.sets.map(s => s.name).join(', ')}`;
  renderSets(); updateDownloads(); scheduleLive(0);
}

async function addTextures(files) {
  setBusy('Carregando texturas…');
  let unknown = [];
  for (const f of files) {
    const c = classifyTexture(f.name);
    if (!c.channel || c.channel === 'height' || c.channel === 'opacity') {
      if (!c.channel) unknown.push(f.name);
      continue;
    }
    try {
      const entry = await loadTexture(f, c.channel);
      entry.directx = c.directx;
      const key = c.prefix || '(sem nome)';
      if (!state.groups.has(key)) state.groups.set(key, {});
      const g = state.groups.get(key);
      if (g[c.channel]) disposeEntry(g[c.channel]);
      g[c.channel] = entry;
    } catch (e) { console.error(e); toast(`Não consegui ler ${f.name}`); }
  }
  setBusy(null);
  if (unknown.length) toast(`Não reconheci o canal de: ${unknown.join(', ')}. Arraste para o quadrinho certo.`);
  autoAssign(); renderSets(); pushTextures();
}

async function loadTexture(file, channel) {
  let tex, w, h, url;
  if (/\.tga$/i.test(file.name)) {
    const buf = await file.arrayBuffer();
    tex = new TGALoader().parse(buf);
    const dt = tex; w = dt.image.width; h = dt.image.height;
    const cv = document.createElement('canvas'); cv.width = 64; cv.height = 64;
    const full = document.createElement('canvas'); full.width = w; full.height = h;
    const ctx = full.getContext('2d'); const id = ctx.createImageData(w, h); id.data.set(dt.image.data); ctx.putImageData(id, 0, 0);
    cv.getContext('2d').drawImage(full, 0, 0, 64, 64); url = cv.toDataURL();
    tex.flipY = false;
  } else {
    url = URL.createObjectURL(file);
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
    w = img.naturalWidth; h = img.naturalHeight;
    tex = new THREE.Texture(img);
    tex.flipY = true;
  }
  tex.colorSpace = (channel === 'base' || channel === 'emissive') ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 8;
  tex.generateMipmaps = true; tex.minFilter = THREE.LinearMipmapLinearFilter; tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return { file, tex, url, w, h };
}
function disposeEntry(e) { e.tex?.dispose(); if (e.url?.startsWith('blob:')) URL.revokeObjectURL(e.url); }

function autoAssign() {
  if (!state.model) return;
  const names = [...state.groups.keys()];
  const sets = state.model.sets;
  state.assign = sets.map((s, i) => {
    if (state.assign[i] && state.groups.has(state.assign[i])) return state.assign[i];
    const m = matchGroupToSet(names, s.name);
    if (m) return m;
    if (names.length === 1) return names[0];
    if (names.length === sets.length) return names[i];
    return null;
  });
}
function pushTextures() {
  const t = texturesForBaker();
  view.setTextures(t);
  changed();
}

function renderSets() {
  const box = $('#sets'); box.innerHTML = '';
  if (!state.model && !state.groups.size) return;
  const sets = state.model ? state.model.sets : [{ name: 'Texturas' }];
  const groupNames = [...state.groups.keys()];
  sets.forEach((s, i) => {
    const d = document.createElement('div'); d.className = 'set';
    const opts = ['<option value="">— nenhum —</option>', ...groupNames.map(g => `<option ${state.assign[i] === g ? 'selected' : ''}>${esc(g)}</option>`)].join('');
    d.innerHTML = `<div class="set-h"><span class="grow" title="Material do modelo">${esc(s.name)}</span>${groupNames.length ? `<select title="Grupo de texturas do Painter">${opts}</select>` : '<small>sem texturas</small>'}</div><div class="slots"></div>`;
    d.querySelector('select')?.addEventListener('change', e => { state.assign[i] = e.target.value || null; renderSets(); pushTextures(); });
    const slots = d.querySelector('.slots');
    const g = state.groups.get(state.assign[i]) || {};
    const o = state.overrides[i] || {};
    for (const ch of CHANNELS) {
      let e = o[ch.key] !== undefined ? o[ch.key] : g[ch.key];
      let fromOrm = false;
      if (!e && g.orm && ['rough', 'metal', 'ao'].includes(ch.key)) { e = g.orm; fromOrm = true; }
      const sl = document.createElement('div');
      sl.className = 'slot ' + (e ? 'has' : 'empty');
      sl.title = e ? `${ch.full}: ${e.file.name} (${e.w}×${e.h})${fromOrm ? ' — canal do ORM' : ''}\nClique para trocar` : `${ch.full}: clique ou arraste uma imagem`;
      if (e) sl.style.backgroundImage = `url("${e.url}")`;
      sl.innerHTML = `<span>${ch.label}</span>${e && !fromOrm ? '<b class="x" title="Remover">✕</b>' : ''}`;
      const pick = () => {
        const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'image/*,.tga';
        inp.onchange = () => inp.files[0] && setSlot(i, ch.key, inp.files[0]);
        inp.click();
      };
      sl.addEventListener('click', ev => {
        if (ev.target.classList.contains('x')) { ev.stopPropagation(); state.overrides[i] = state.overrides[i] || {}; state.overrides[i][ch.key] = null; renderSets(); pushTextures(); return; }
        pick();
      });
      sl.addEventListener('dragover', ev => { ev.preventDefault(); ev.stopPropagation(); sl.classList.add('over'); });
      sl.addEventListener('dragleave', () => sl.classList.remove('over'));
      sl.addEventListener('drop', ev => { ev.preventDefault(); ev.stopPropagation(); sl.classList.remove('over'); hideVeil(); const f = ev.dataTransfer.files[0]; if (f) setSlot(i, ch.key, f); });
      slots.appendChild(sl);
    }
    box.appendChild(d);
  });
}
async function setSlot(i, key, file) {
  const e = await loadTexture(file, key);
  e.directx = classifyTexture(file.name).directx;
  if (!state.model) return;
  state.overrides[i] = state.overrides[i] || {};
  state.overrides[i][key] = e;
  renderSets(); pushTextures();
}

// arrastar e soltar
const veil = $('#dropveil');
let dragDepth = 0;
function hideVeil() { dragDepth = 0; veil.classList.remove('on'); }
window.addEventListener('dragenter', e => { if (e.dataTransfer?.types?.includes('Files')) { dragDepth++; veil.classList.add('on'); } });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) hideVeil(); });
window.addEventListener('dragover', e => e.preventDefault());
window.addEventListener('drop', e => { e.preventDefault(); hideVeil(); if (e.dataTransfer?.files?.length) handleFiles(e.dataTransfer.files); });
for (const [drop, input] of [['#dropModel', '#fileModel'], ['#dropTex', '#fileTex']]) {
  const d = $(drop), inp = $(input);
  inp.addEventListener('change', () => { handleFiles(inp.files); inp.value = ''; });
  d.addEventListener('dragover', () => d.classList.add('over'));
  d.addEventListener('dragleave', () => d.classList.remove('over'));
  d.addEventListener('drop', () => d.classList.remove('over'));
}

// exemplo
async function loadDemo() {
  setBusy('Carregando o exemplo…');
  try {
    const names = ['caixa.obj', 'Caixa_Caixa_BaseColor.png', 'Caixa_Caixa_Normal.png', 'Caixa_Caixa_Roughness.png', 'Caixa_Caixa_Metallic.png', 'Caixa_Caixa_Mixed_AO.png'];
    const files = await Promise.all(names.map(async n => {
      const r = await fetch('demo/' + n); if (!r.ok) throw new Error(n);
      return new File([await r.blob()], n);
    }));
    for (const g of state.groups.values()) Object.values(g).forEach(disposeEntry);
    state.groups.clear(); state.assign = []; state.overrides = [];
    state.upAxis = 'y'; $('#segUp').querySelectorAll('button').forEach(x => x.classList.toggle('on', x.dataset.v === 'y'));
    await handleFiles(files);
  } catch (e) { toast('Não consegui carregar o exemplo: ' + e.message); }
  finally { setBusy(null); }
}
$('#btnDemo').addEventListener('click', loadDemo);
$('#btnDemo2').addEventListener('click', loadDemo);
$('#btnReset').addEventListener('click', () => { const pts = S.points; S = structuredClone(DEFAULTS); S.points = []; presetBox.querySelectorAll('button').forEach(x => x.classList.remove('on')); view.selectPoint(-1); syncAll(); changed(); toast('Opções restauradas.'); });
$('#btnHelp').addEventListener('click', () => $('#help').showModal());

// vistas
function setMode(m) {
  view.setMode(m);
  $('#tabs').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === m));
  $('#wrapUV').hidden = m !== 'flat';
  $('#viewHint').textContent = m === 'flat' ? 'Arraste para mover · roda para zoom' : 'Arraste para girar · roda para zoom · botão direito para mover';
  view.gizmos.visible = m !== 'flat' && $('#chkGizmos').checked;
  view.tcHelper.visible = view.gizmos.visible && !!view.tc.object;
}
$('#tabs').addEventListener('click', e => { const b = e.target.closest('button'); if (b) setMode(b.dataset.v); });
$('#chkGizmos').addEventListener('change', e => { view.gizmos.visible = e.target.checked && view.mode !== 'flat'; view.tcHelper.visible = view.gizmos.visible && !!view.tc.object; if (!e.target.checked) view.selectPoint(-1); });
$('#chkGrid').addEventListener('change', e => { view.grid.visible = e.target.checked; });
$('#chkUV').addEventListener('change', e => { view.uvLines.visible = e.target.checked; });
const acl = $('#acLight');
acl.addEventListener('input', () => { view.acLight = +acl.value; $('#acLightOut').textContent = Math.round(acl.value * 100) + '%'; pct(acl); view.refreshMaterials(); });
pct(acl);

window.addEventListener('keydown', e => {
  if (e.target.closest('input,select,textarea') && e.target.type !== 'range' && e.target.type !== 'checkbox') return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === 'b') runBake('final');
  else if (k === '1') setMode('baked');
  else if (k === '2') setMode('pbr');
  else if (k === '3') setMode('flat');
  else if (k === 'f') view.frame();
  else if (k === 'escape') view.selectPoint(-1);
  else if (k === 'w') view.tc.setMode('translate');
});

// ---------------- link com o Substance Painter ----------------
const LINK_PORTS = [47800, 47801, 47802, 47803, 47804, 47805];
const link = { port: null, version: 0, meshKey: '', busy: false, fails: 0, timer: 0, manifest: null };
const linkUrl = p => `http://127.0.0.1:${link.port}${p}`;
async function fetchT(url, opts = {}, ms = 1500) {
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), ms);
  try { return await fetch(url, { cache: 'no-store', ...opts, signal: ctrl.signal }); } finally { clearTimeout(t); }
}
async function linkConnect(prefer, quiet = false) {
  const ports = prefer ? [prefer, ...LINK_PORTS.filter(p => p !== prefer)] : LINK_PORTS;
  setLinkUI('busy', 'Procurando o plugin…');
  for (const p of ports) {
    try {
      const r = await fetchT(`http://127.0.0.1:${p}/manifest`, {}, 1200);
      const j = await r.json();
      if (j.app === 'texbaked-link') {
        link.port = p; link.version = 0; link.fails = 0;
        clearInterval(link.timer); link.timer = setInterval(linkPoll, 1200);
        $('#linkOpt').hidden = false;
        try { $('#chkAutoBake').checked = localStorage.getItem('texbaked:autobake') === '1'; } catch {}
        await linkPoll();
        return true;
      }
    } catch {}
  }
  setLinkUI('', 'Desconectado');
  if (!quiet) toast('Não achei o TexBaked Link. Abra o Painter com o plugin ativo (veja a Ajuda).');
  return false;
}
function linkDisconnect() {
  clearInterval(link.timer); link.port = null; link.manifest = null;
  $('#linkOpt').hidden = true; setLinkUI('', 'Desconectado'); updateDownloads();
}
function setLinkUI(cls, msg) {
  const box = $('#linkBox');
  box.className = 'link' + (cls ? ' ' + cls : '');
  $('#linkTxt').innerHTML = `<b>Substance Painter</b><small>${esc(msg)}</small>`;
  $('#btnLink').textContent = link.port ? 'Desconectar' : 'Conectar';
}
async function linkPoll() {
  if (!link.port || link.busy) return;
  try {
    const r = await fetchT(linkUrl('/manifest'));
    const j = await r.json();
    link.fails = 0; link.manifest = j;
    if (j.version > 0 && j.version !== link.version) await linkReceive(j);
    else setLinkUI('on', `${j.project || 'Conectado'} · porta ${link.port}${j.version ? '' : ' · aguardando envio'}`);
  } catch {
    if (++link.fails >= 3) { setLinkUI('busy', 'Sem resposta do Painter… tentando de novo'); }
    if (link.fails >= 10) { linkDisconnect(); toast('O Painter parou de responder. Conecte de novo quando ele estiver aberto.'); }
  }
}
async function linkReceive(j) {
  link.busy = true;
  setLinkUI('busy', 'Recebendo do Painter…');
  try {
    const get = async name => {
      const r = await fetchT(linkUrl('/file/' + encodeURIComponent(name)), {}, 120000);
      if (!r.ok) throw new Error(name);
      return new File([await r.blob()], name);
    };
    const files = [];
    if (j.mesh) {
      const key = `${j.mesh.name}|${j.mesh.size}|${j.mesh.mtime}`;
      if (key !== link.meshKey || !state.model) { files.push(await get(j.mesh.name)); link.meshKey = key; }
    }
    const texFiles = await Promise.all((j.textures || []).map(get));
    // as texturas novas do Painter substituem as anteriores
    for (const g of state.groups.values()) Object.values(g).forEach(e => e && e.tex && disposeEntry(e));
    state.groups.clear();
    S.material.normalDirectX = j.normalFormat === 'directx';
    await handleFiles([...files, ...texFiles]);
    link.version = j.version;
    setLinkUI('on', `${j.project || 'Projeto'} · recebido às ${new Date().toLocaleTimeString('pt-BR')}`);
    toast(`Recebido do Painter: ${texFiles.length} texturas${files.length ? ' + modelo' : ''}`, 'ok');
    if ($('#chkAutoBake').checked) runBake('final');
  } catch (e) {
    console.error(e); setLinkUI('busy', 'Falha ao receber: ' + e.message);
    link.version = j.version; // não fica tentando em loop
  } finally { link.busy = false; }
}
async function linkSaveAll() {
  if (!link.port || !state.baked) return;
  const ext = S.output.format === 'jpg' ? 'jpg' : 'png';
  let saved = [];
  try {
    for (let i = 0; i < state.model.sets.length; i++) {
      const name = fileNameFor(state.model.sets[i].name, ext);
      const blob = await encode(i);
      const r = await fetchT(linkUrl('/baked?name=' + encodeURIComponent(name)), { method: 'POST', body: blob, headers: { 'Content-Type': 'application/octet-stream' } }, 60000);
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || r.status);
      saved.push(j.path);
    }
    toast(`Salvo: ${saved.join(', ')}`, 'ok');
  } catch (e) { toast('Não consegui salvar pelo Painter: ' + e.message); }
}
$('#btnLink').addEventListener('click', () => link.port ? linkDisconnect() : linkConnect());
$('#chkAutoBake').addEventListener('change', e => { try { localStorage.setItem('texbaked:autobake', e.target.checked ? '1' : '0'); } catch {} });
{
  const p = new URLSearchParams(location.search).get('link');
  if (p) linkConnect(+p || 47800, false);
}

// ---------------- utilidades ----------------
function esc(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
let toastTimer = 0;
function toast(msg, kind = '') {
  const t = $('#toast'); t.textContent = msg; t.className = 'toast ' + kind; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 4200);
}
function setBusy(msg) { document.body.style.cursor = msg ? 'progress' : ''; if (msg) $('#barInfo').textContent = msg; else if (state.model) $('#barInfo').textContent = `${state.modelFile.name} · ${state.model.sets.map(s => s.name).join(', ')}`; }

// para testes automatizados
window.texbaked = { link, linkConnect, linkSaveAll, idle: async () => { await new Promise(r => setTimeout(r, 300)); while (job || pending) await new Promise(r => setTimeout(r, 100)); }, state, get settings() { return S; }, set settings(v) { S = v; syncAll(); changed(); }, baker, view, runBake, loadDemo, setMode, handleFiles, buildModel, QUALITY };
renderPoints();
updateDownloads();
