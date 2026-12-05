// TexBaked v2: interface e fluxo (carregar, ajustar, bake progressivo, baixar).
import * as THREE from 'three';
import { TGALoader } from 'three/addons/loaders/TGALoader.js';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { EXRLoader } from 'three/addons/loaders/EXRLoader.js';
import { zipSync } from 'three/addons/libs/fflate.module.js';
import { loadModelFile, loadRoot, buildModel, classifyTexture, matchGroupToSet, CHANNELS, extractGLBTextures } from './model.js';
import { normalMapConvention, meshNormalCheck } from './normalcheck.js';
import { RetopoTool } from './retopo/tool.js';
import { UVEditor, UVMesh } from './uv/editor.js';
import { Baker, QUALITY, MAX_LIGHTS } from './baker.js';
import { Viewport } from './viewport.js';
import { buildProject, parseProject, recent } from './project.js';
import { parseCGZ, calcLight, buildMapMesh, lightAtPoint, LIGHT as AC_LIGHT } from './acmap.js';

const $ = s => document.querySelector(s);
const STORE = 'texbaked:settings:v2';

// ---------------- configurações ----------------
const DEFAULTS = {
  sky: { enabled: true, mode: 'gradient', intensity: 1.05, skyColor: '#d3dde8', groundColor: '#6e665a',
    hdri: 'venice_sunset', hdriRotation: 0, hdriIntensity: 1, hdriBackground: true, aoDistance: 0 },
  sun: { enabled: true, color: '#fff3e0', intensity: 1.6, azimuth: 30, elevation: 62, softness: 6, castShadow: true },
  fill: { enabled: false, color: '#c9d6e6', intensity: 0.5 },
  ao: { enabled: true, strength: 1, direct: 0, pbr: true },
  gi: { enabled: true, intensity: 1 },
  lights: [],
  material: { normalStrength: 1, normalDirectX: false, aoTex: 1, aoTexDirect: 0.6, specular: 1, emissive: 1, defaultRough: 0.6 },
  metal: { env: 'studio', useView: true, viewAzimuth: 20, viewElevation: 25, reflection: 1, contrast: 1, edges: 0.5, cavity: 0.4 },
  paint: { strength: 1 },
  high: { enabled: false, cage: 0.02, strength: 1, light: true, color: true },
  style: { mode: 'real', strength: 1, bands: 3, brush: 0.5, outline: 0.5, levels: 24, dither: true, posterize: false, shadowColor: '#5a5f8c', lightColor: '#fff1d6' },
  maps: { base: { brightness: 1, contrast: 1, saturation: 1, hue: 0, tint: '#ffffff' }, metal: { scale: 1, offset: 0 }, rough: { scale: 1, offset: 0, invert: false }, height: { strength: 0.5 } },
  output: { engine: 'gi', pbrView: 'camera', res: 1024, quality: 'good', padding: 8, exposure: 1, tonemap: 'soft', mode: 'final', format: 'png', jpgQuality: 92, saturation: 1, contrast: 1, denoise: true },
};

const HDRIS = [
  { id: 'venice_sunset', name: 'Pôr do sol (Veneza)' },
  { id: 'spruit_sunrise', name: 'Nascer do sol (campo)' },
  { id: 'quarry_01', name: 'Pedreira (dia aberto)' },
  { id: 'pedestrian_overpass', name: 'Cidade (nublado)' },
  { id: 'moonless_golf', name: 'Noite' },
];

const PRESETS = [
  { name: 'Neutra AC', color: '#d9d4c8', tip: 'Luz superior difusa, indicada para modelos que giram no mapa.',
    s: { sky: { enabled: true, mode: 'gradient', intensity: 1.05, skyColor: '#d3dde8', groundColor: '#6e665a' }, sun: { enabled: true, color: '#fff3e0', intensity: 1.6, azimuth: 30, elevation: 62, softness: 6 } } },
  { name: 'Sol forte', color: '#ffd27a', tip: 'Sol de meio de tarde com sombra marcada.',
    s: { sky: { enabled: true, mode: 'gradient', intensity: 0.8, skyColor: '#a9c4e4', groundColor: '#5a5044' }, sun: { enabled: true, color: '#fff0d2', intensity: 2.8, azimuth: 40, elevation: 48, softness: 2 } } },
  { name: 'Entardecer', color: '#ff8a3d', tip: 'Sol baixo e alaranjado, sombras longas, céu azulado.',
    s: { sky: { enabled: true, mode: 'gradient', intensity: 0.7, skyColor: '#7d92c4', groundColor: '#4a3a33' }, sun: { enabled: true, color: '#ffb066', intensity: 2.6, azimuth: 70, elevation: 18, softness: 3 } } },
  { name: 'Nublado', color: '#9aa4ad', tip: 'Sem sol: só céu claro. Oclusão bem marcada, sem sombra dura.',
    s: { sky: { enabled: true, mode: 'gradient', intensity: 1.35, skyColor: '#e4e8ec', groundColor: '#6b665f' }, sun: { enabled: false } } },
  { name: 'HDRI pôr do sol', color: '#e8804a', tip: 'Ambiente real (Veneza ao entardecer) + sol quente.',
    s: { sky: { enabled: true, mode: 'hdri', hdri: 'venice_sunset', hdriIntensity: 1, hdriRotation: 0 }, sun: { enabled: true, color: '#ffc58a', intensity: 1.8, azimuth: 75, elevation: 20, softness: 3 } } },
  { name: 'HDRI dia aberto', color: '#8fb6e0', tip: 'Ambiente real de dia aberto + sol do meio-dia.',
    s: { sky: { enabled: true, mode: 'hdri', hdri: 'quarry_01', hdriIntensity: 1, hdriRotation: 0 }, sun: { enabled: true, color: '#fff4e2', intensity: 2.2, azimuth: 30, elevation: 55, softness: 1.5 } } },
  { name: 'Interior', color: '#6d5a48', tip: 'Ambiente escuro e quente; combine com luzes.',
    s: { sky: { enabled: true, mode: 'gradient', intensity: 0.45, skyColor: '#8f8577', groundColor: '#3a332c' }, sun: { enabled: false } } },
  { name: 'Só AO', color: '#ffffff', tip: 'Gera só o mapa de oclusão (para usar no Painter ou multiplicar).',
    s: { sky: { enabled: true, mode: 'gradient', intensity: 1, skyColor: '#ffffff', groundColor: '#ffffff' }, sun: { enabled: false }, gi: { enabled: false }, output: { mode: 'ao' } } },
];

let S = loadSettings();
function loadSettings() {
  try {
    const j = JSON.parse(localStorage.getItem(STORE));
    if (j) { const s = deepMerge(structuredClone(DEFAULTS), j); if (Array.isArray(j.lights)) s.lights = j.lights; return s; }
  } catch {}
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
  groups: new Map(), assign: [], overrides: [],
  baked: false, finalRes: 0, selectedLight: -1,
};

// ---------------- WebGL ----------------
const canvas = $('#gl');
let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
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
  $('#stGpu').innerHTML = `GPU: <b>${esc(shortGpu(name))}</b> · ray tracing${baker.floatOK ? '' : ' (precisão reduzida)'}`;
}
function shortGpu(s) { return String(s).replace(/ANGLE \((.*)\)/, '$1').replace(/, (OpenGL|Direct3D|Vulkan).*$/i, '').replace(/\s+\(0x[0-9a-f]+\)/i, '').slice(0, 60); }

// ---------------- controles ----------------
function pct(input) { const min = +input.min, max = +input.max, v = +input.value; input.style.setProperty('--p', ((v - min) / (max - min) * 100) + '%'); }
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
  const get = opts.get || (() => getP(path)), set = opts.set || (v => setP(path, v));
  for (const [v, t, tip] of options) {
    const b = document.createElement('button'); b.textContent = t; b.dataset.v = v; if (tip) b.title = tip;
    b.addEventListener('click', () => {
      const cur = get();
      set(typeof cur === 'number' ? +v : typeof cur === 'boolean' ? v === 'true' : v);
      sync(); changed(opts.kind); opts.after?.();
    });
    box.appendChild(b);
  }
  const sync = () => box.querySelectorAll('button').forEach(b => b.classList.toggle('on', String(get()) === b.dataset.v));
  row.sync = sync; sync();
  return row;
}
function toggle(path, label, opts = {}) {
  const row = document.createElement('div'); row.className = 'row';
  row.innerHTML = `<span class="lbl" title="${esc(opts.tip || '')}">${label}</span><span class="val"><label class="sw"><input type="checkbox"><i></i></label></span>`;
  const inp = row.querySelector('input');
  const get = opts.get || (() => getP(path)), set = opts.set || (v => setP(path, v));
  const sync = () => { inp.checked = !!get(); };
  inp.addEventListener('change', () => { set(inp.checked); changed(opts.kind); opts.after?.(); });
  row.sync = sync; sync();
  return row;
}
const controls = [];
function mount(el, rows) { for (const r of rows) { el.appendChild(r); controls.push(r); } }
const f2 = v => v.toFixed(2), deg = v => Math.round(v) + '°', px = v => v + ' px', pc = v => Math.round(v * 100) + '%';
const C = { kind: 'compose' };

mount($('#ctlSun'), [
  color('sun.color', 'Cor'),
  slider('sun.intensity', 'Intensidade', 0, 6, 0.05, f2, { def: DEFAULTS.sun.intensity }),
  slider('sun.azimuth', 'Direção', -180, 180, 1, deg, { tip: 'Gira o sol em volta do modelo' }),
  slider('sun.elevation', 'Altura', 2, 90, 1, deg, { tip: '90° = sol a pino' }),
  slider('sun.softness', 'Sombra macia', 0, 25, 0.5, deg, { tip: 'Tamanho do sol no céu: 0 = sombra dura' }),
  toggle('sun.castShadow', 'Projeta sombra', { tip: 'Desligado: o sol ilumina sem fazer sombra' }),
]);
mount($('#ctlSkyMode'), [
  seg('sky.mode', 'Ambiente', [['gradient', 'Degradê'], ['hdri', 'HDRI', 'Foto 360° de um lugar real']], { after: syncSkyMode }),
]);
mount($('#ctlSkyGrad'), [
  color('sky.skyColor', 'Cor do céu'),
  color('sky.groundColor', 'Cor do chão', { tip: 'Luz que vem de baixo (rebatida do chão)' }),
  slider('sky.intensity', 'Intensidade', 0, 3, 0.05, f2, { def: DEFAULTS.sky.intensity }),
]);
mount($('#ctlHdriSl'), [
  slider('sky.hdriIntensity', 'Intensidade', 0, 4, 0.05, f2, { def: 1 }),
  slider('sky.hdriRotation', 'Girar', -180, 180, 1, deg, { def: 0, tip: 'Gira o ambiente em volta do modelo' }),
  toggle('sky.hdriBackground', 'Mostrar no fundo', { kind: 'view', after: applyHdriView }),
]);
mount($('#ctlAO'), [
  toggle('ao.enabled', 'Ambient occlusion', { ...C, tip: 'Oclusão calculada por ray tracing (frestas e cantos recebem menos luz do céu)' }),
  slider('ao.strength', 'Força do AO', 0, 3, 0.05, f2, { ...C, def: 1, tip: '1 = físico; acima escurece mais as frestas, abaixo clareia' }),
  slider('ao.direct', 'AO na luz direta', 0, 1, 0.05, pc, { ...C, def: 0, tip: 'Deixa o AO escurecer também o sol e as luzes (fora do físico, mas destaca volume)' }),
  toggle('ao.pbr', 'AO na prévia PBR', { tip: 'Leva o AO calculado para a aba PBR e para o bake "igual à prévia PBR" (precisa do ray tracing rodar)' }),
  slider('sky.aoDistance', 'Alcance do AO', 0, 2, 0.01, v => v === 0 ? 'todo' : f2(v), { def: 0, tip: 'Distância máxima da oclusão (em raios do modelo). 0 = sem limite.' }),
]);
mount($('#ctlHigh'), [
  slider('high.cage', 'Distância', 0.002, 0.15, 0.001, v => (v * 100).toFixed(1) + '%', { def: 0.02, tip: 'Distância de projeção do low até o high (em % do tamanho do modelo). Aumente se surgirem falhas.' }),
  slider('high.strength', 'Força do relevo', 0, 2, 0.05, f2, { ...C, def: 1 }),
  toggle('high.color', 'Transferir cor do high', { ...C, tip: 'Usa a textura de cor do high poly (GLB com textura ou a importada aqui) como cor base do low, projetada pela gaiola na UV nova.' }),
  toggle('high.light', 'Sombra e AO do high', { tip: 'A iluminação é calculada na geometria do high poly: parafusos e sulcos projetam sombra real' }),
]);
mount($('#ctlFill'), [
  color('fill.color', 'Cor'),
  slider('fill.intensity', 'Intensidade', 0, 3, 0.05, f2, { def: 0.5 }),
]);
mount($('#ctlGI'), [
  slider('gi.intensity', 'Intensidade', 0, 2.5, 0.05, f2, { def: 1, tip: 'Intensidade da luz indireta entre as superfícies do modelo' }),
]);
mount($('#ctlMaterial'), [
  slider('material.specular', 'Brilho (especular)', 0, 3, 0.05, f2, { ...C, def: 1, tip: 'Brilho das luzes e do reflexo (bake por ray tracing)' }),
  slider('material.emissive', 'Emissivo', 0, 4, 0.05, f2, { def: 1 }),
]);
// ajustes por mapa: cada mapa no seu grupo
const sg = v => (v > 0 ? '+' : '') + f2(v);
mount($('#ctlMapBase'), [
  slider('maps.base.brightness', 'Brilho', 0, 2, 0.01, pc, { ...C, def: 1 }),
  slider('maps.base.contrast', 'Contraste', 0, 2, 0.01, pc, { ...C, def: 1 }),
  slider('maps.base.saturation', 'Saturação', 0, 2, 0.01, pc, { ...C, def: 1 }),
  slider('maps.base.hue', 'Matiz', -180, 180, 1, deg, { ...C, def: 0 }),
  color('maps.base.tint', 'Tingir', { ...C, tip: 'Multiplica a cor (branco = sem mudança)' }),
]);
mount($('#ctlMapMetal'), [
  slider('maps.metal.scale', 'Intensidade', 0, 2, 0.01, pc, { ...C, def: 1, tip: 'Multiplica o mapa de metal' }),
  slider('maps.metal.offset', 'Deslocar', -1, 1, 0.01, sg, { ...C, def: 0, tip: 'Soma ao mapa (+ deixa tudo mais metálico)' }),
]);
mount($('#ctlMapRough'), [
  slider('maps.rough.scale', 'Intensidade', 0, 2, 0.01, pc, { ...C, def: 1, tip: 'Multiplica o mapa de roughness' }),
  slider('maps.rough.offset', 'Deslocar', -1, 1, 0.01, sg, { ...C, def: 0, tip: 'Soma ao mapa (− mais polido, + mais fosco)' }),
  toggle('maps.rough.invert', 'Inverter (é glossiness)', { ...C, tip: 'Para mapas de gloss/smoothness, que são o inverso da roughness' }),
  slider('material.defaultRough', 'Valor sem mapa', 0, 1, 0.01, f2, { ...C, def: 0.6, tip: 'Usado quando não há mapa de roughness' }),
]);
mount($('#ctlMapNormal'), [
  slider('material.normalStrength', 'Força', 0, 3, 0.05, f2, { ...C, def: 1, tip: 'Quanto o relevo do normal map aparece' }),
  toggle('material.normalDirectX', 'Padrão DirectX (inverte o verde)', { ...C, tip: 'Ligue se o relevo parecer afundado onde devia saltar' }),
]);
mount($('#ctlMapHeight'), [
  slider('maps.height.strength', 'Força do relevo', 0, 3, 0.05, f2, { ...C, def: 0.5, tip: 'Relevo tirado do height map, somado ao normal map' }),
]);
mount($('#ctlMapAO'), [
  slider('material.aoTex', 'Na luz ambiente', 0, 1, 0.05, pc, { ...C, def: 1, tip: 'Quanto o AO escurece a luz ambiente (e a prévia PBR)' }),
  slider('material.aoTexDirect', 'Na luz direta', 0, 1, 0.05, pc, { ...C, def: 0.6, tip: 'Quanto o AO escurece também o sol e as luzes (bake por ray tracing)' }),
]);
view.setMapAdjust(S.maps); view.aoStrength = S.material.aoTex;
let viewChannel = '';
mount($('#ctlMapView'), [
  seg(null, 'Ver só', [['', 'Tudo'], ['base', 'Base'], ['rough', 'Rough'], ['metal', 'Metal'], ['normal', 'Normal'], ['ao', 'AO'], ['height', 'Height']],
    { get: () => viewChannel, set: v => { viewChannel = v; view.setChannel(v); if (v && view.mode !== 'pbr') setMode('pbr'); }, kind: 'view', tip: 'Mostra um mapa sozinho na aba PBR (já com os ajustes), em cinza: para conferir se ele está sendo lido' }),
]);
// mostra quais mapas vieram
function syncMapStatus() {
  const t = texturesForBaker(), has = k => t.some(x => x[k] || (x.orm && ['rough', 'metal', 'ao'].includes(k)));
  document.querySelectorAll('.mapst').forEach(el => { const on = has(el.dataset.map); el.textContent = on ? '● mapa fornecido' : 'sem mapa'; el.classList.toggle('on', on); });
}
mount($('#ctlMetal'), [
  seg('metal.env', 'Reflexo', [['studio', 'Estúdio', 'Caixas de luz e horizonte: metal polido de vitrine'], ['sky', 'Ambiente', 'Reflete o céu/HDRI da cena']], C),
  slider('metal.reflection', 'Força do reflexo', 0, 2.5, 0.05, f2, { ...C, def: 1 }),
  slider('metal.contrast', 'Contraste do reflexo', 0.5, 2.5, 0.05, f2, { ...C, def: 1, tip: 'Valores altos produzem aspecto cromado, com contraste acentuado' }),
  slider('metal.edges', 'Brilho nas bordas', 0, 2, 0.05, f2, { ...C, def: 0.5, tip: 'Quinas e chanfros pegam luz (usa a curvatura do normal map)' }),
  slider('metal.cavity', 'Cavidades', 0, 1, 0.05, pc, { ...C, def: 0.4, tip: 'Escurece frestas e sulcos' }),
  toggle('metal.useView', 'Câmera virtual', { ...C, tip: 'Reflexo e brilho calculados como se o jogador olhasse desta direção' }),
  slider('metal.viewAzimuth', 'Câmera: direção', -180, 180, 1, deg, { ...C, def: 20 }),
  slider('metal.viewElevation', 'Câmera: altura', -30, 85, 1, deg, { ...C, def: 25, tip: 'Altura do olhar do jogador (25° = um pouco acima)' }),
]);
const STYLE_DEF = {
  real: {}, hand: { bands: 3, brush: 0.6, outline: 0.35, shadowColor: '#4f5a8f', lightColor: '#ffe9c4' },
  toon: { bands: 3, outline: 0.7, shadowColor: '#45457a', lightColor: '#fff6e0' },
  retro: { bands: 3, levels: 20, dither: true, shadowColor: '#4a4436', lightColor: '#fff0cf' },
};
mount($('#ctlStyle'), [
  seg('style.mode', 'Estilo', [['real', 'Realista'], ['hand', 'Pintado', 'Pintado à mão: luz em faixas suaves, pinceladas e sombra colorida'], ['toon', 'Toon', 'Cel shading: faixas de luz duras e contorno'], ['retro', 'Retrô 2000s', 'Paleta limitada com pontilhado, como as texturas dos jogos antigos']],
    { ...C, after: () => { Object.assign(S.style, STYLE_DEF[S.style.mode] || {}); syncAll(); recompose(); } }),
  slider('style.strength', 'Força do estilo', 0, 1, 0.01, pc, { ...C, def: 1 }),
  slider('style.bands', 'Faixas de luz', 2, 6, 1, v => v, { ...C, def: 3 }),
  color('style.shadowColor', 'Cor da sombra', C),
  color('style.lightColor', 'Cor da luz', C),
  slider('style.brush', 'Pinceladas', 0, 1.5, 0.01, pc, { ...C, def: 0.5, tip: 'Só no estilo Pintado' }),
  slider('style.outline', 'Contorno', 0, 1, 0.01, pc, { ...C, def: 0.5, tip: 'Escurece cavidades e quinas (Pintado e Toon)' }),
  slider('style.levels', 'Cores por canal', 4, 64, 1, v => v, { ...C, def: 24, tip: 'Retrô: níveis de cor por canal (posterização)' }),
  toggle('style.dither', 'Pontilhado', { ...C, tip: 'Retrô: pontilhado ordenado (Bayer) entre as cores' }),
]);
mount($('#ctlOutput'), [
  seg('output.engine', 'Motor', [['gi', 'Ray tracing', 'Luz global com rebatidas, AO e estilos: o visual do TexBaked'], ['pbr', 'Igual à prévia PBR', 'A textura sai idêntica ao que a aba PBR mostra (mesmas luzes, sombras, ambiente e tone mapping)']], { kind: 'light' }),
  seg('output.pbrView', 'Brilho e reflexo', [['camera', 'Câmera atual', 'Idêntico ao PBR visto desta câmera; o que não aparece nela é visto de frente'], ['front', 'De frente', 'Cada superfície como vista de frente: bom de qualquer ângulo, menos fiel ao ângulo atual']], { kind: 'light' }),
  seg('output.res', 'Resolução', [[256, '256'], [512, '512'], [1024, '1K'], [2048, '2K'], [4096, '4K']], { kind: 'final' }),
  seg('output.quality', 'Qualidade', [['draft', 'Rápida', '64 amostras por pixel'], ['good', 'Boa', '256 amostras, mapa de luz 1K'], ['max', 'Máxima', '512 amostras, mapa de luz 2K: mais lento']], { kind: 'final' }),
  seg('output.mode', 'Gerar', [['final', 'Textura final'], ['light', 'Só luz', 'Mapa de luz para multiplicar'], ['ao', 'Só AO'], ['normal', 'Normal do high', 'Normal map tirado do high poly (OpenGL), para usar no Painter']], C),
  slider('output.exposure', 'Exposição', 0.2, 2.5, 0.01, f2, { ...C, def: 1 }),
  slider('output.contrast', 'Contraste', 0.5, 1.6, 0.01, f2, { ...C, def: 1 }),
  slider('output.saturation', 'Saturação', 0, 1.8, 0.01, f2, { ...C, def: 1 }),
  seg('output.tonemap', 'Estouro', [['soft', 'Suave', 'Comprime as partes muito claras'], ['clip', 'Cortar', 'Corta no branco']], C),
  toggle('output.denoise', 'Anti-ruído', { ...C, tip: 'Filtro que limpa o ruído do ray tracing (mais forte no começo)' }),
  slider('output.padding', 'Margem', 2, 32, 1, px, { ...C, def: 8, tip: 'Pixels de cor estendidos para fora das ilhas da UV (medido a 1K)' }),
  seg('output.format', 'Formato', [['png', 'PNG'], ['jpg', 'JPG']], { kind: 'final' }),
]);

document.querySelectorAll('input[data-path]').forEach(inp => {
  const path = inp.dataset.path;
  const sync = () => { inp.checked = !!getP(path); inp.closest('.sub')?.classList.toggle('off', !inp.checked); };
  inp.addEventListener('change', () => { setP(path, inp.checked); sync(); changed(); });
  inp.sync = sync; sync(); controls.push(inp);
});

// HDRI
const hdrCache = new Map();
let hdrLoading = null;
const selHdri = $('#selHdri');
function fillHdriSelect() {
  const opts = HDRIS.map(h => `<option value="${h.id}">${esc(h.name)}</option>`);
  for (const k of hdrCache.keys()) if (k.startsWith('custom:')) opts.push(`<option value="${esc(k)}">${esc(k.slice(7))}</option>`);
  selHdri.innerHTML = opts.join('');
  selHdri.value = S.sky.hdri;
}
selHdri.addEventListener('change', () => { S.sky.hdri = selHdri.value; ensureHdri().then(() => changed()); });
$('#btnHdriLoad').addEventListener('click', () => {
  const inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.hdr,.exr';
  inp.onchange = async () => {
    const f = inp.files[0]; if (!f) return;
    try {
      const buf = await f.arrayBuffer();
      const tex = await parseHdr(buf, f.name);
      const id = 'custom:' + f.name; hdrCache.set(id, tex); hdrBytes.set(id, { name: f.name, bytes: new Uint8Array(buf) }); S.sky.hdri = id; fillHdriSelect();
      await ensureHdri(); changed();
    } catch (e) { toast('Falha ao ler o HDRI: ' + e.message); }
  };
  inp.click();
});
async function parseHdr(buf, name) {
  const exr = /\.exr$/i.test(name);
  const loader = exr ? new EXRLoader() : new HDRLoader();
  loader.setDataType(THREE.HalfFloatType);
  const d = loader.parse(buf);
  const tex = new THREE.DataTexture(d.data, d.width, d.height, THREE.RGBAFormat, d.type ?? THREE.HalfFloatType);
  tex.flipY = exr ? false : true;
  tex.colorSpace = THREE.LinearSRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}
async function ensureHdri() {
  if (S.sky.mode !== 'hdri') { baker.setHDR(null); applyHdriView(); return; }
  let id = S.sky.hdri;
  if (!hdrCache.has(id)) {
    if (id.startsWith('custom:')) { id = S.sky.hdri = 'venice_sunset'; fillHdriSelect(); }
    if (!hdrCache.has(id)) {
      hdrLoading = id;
      try {
        const r = await fetch(`hdri/${id}_1k.hdr`); if (!r.ok) throw new Error(r.status);
        hdrCache.set(id, await parseHdr(await r.arrayBuffer(), id + '.hdr'));
      } catch (e) { toast('Falha ao carregar o HDRI.'); return; }
      finally { hdrLoading = null; }
    }
  }
  baker.setHDR(hdrCache.get(id));
  applyHdriView();
}
function applyHdriView() {
  const tex = S.sky.mode === 'hdri' ? hdrCache.get(S.sky.hdri) : null;
  view.setHDR(tex || null, { background: !!(tex && S.sky.hdriBackground), rotation: S.sky.hdriRotation });
  view.updateLights(S);
}
function syncSkyMode() {
  $('#ctlSkyGrad').hidden = S.sky.mode === 'hdri';
  $('#ctlHdri').hidden = S.sky.mode !== 'hdri';
  ensureHdri().then(() => changed());
}

// predefinições
const presetBox = $('#presets');
PRESETS.forEach(p => {
  const b = document.createElement('button');
  b.innerHTML = `<i style="background:${p.color}"></i>${p.name}`; b.title = p.tip;
  b.addEventListener('click', async () => {
    deepMerge(S, structuredClone(p.s));
    if (!p.s.gi) S.gi.enabled = true;
    if (!p.s.output) S.output.mode = 'final';
    presetBox.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
    syncAll(); await ensureHdri(); changed();
  });
  presetBox.appendChild(b);
});

// ---------------- luzes ----------------
const LIGHT_COLORS = ['#ffb35c', '#7fc8ff', '#ff5a4f', '#b6ff7a', '#e08cff', '#ffe27a'];
const TYPE_NAME = { point: 'Ponto', spot: 'Spot', rect: 'Retangular' };
function aimAtCenter(l) {
  const [x, y, z] = l.pos.map(v => -v);
  const len = Math.hypot(x, y, z) || 1;
  l.yaw = THREE.MathUtils.radToDeg(Math.atan2(x / len, z / len));
  l.pitch = THREE.MathUtils.radToDeg(Math.asin(y / len));
}
document.querySelectorAll('[data-add]').forEach(b => b.addEventListener('click', () => {
  if (S.lights.length >= MAX_LIGHTS) return toast(`O máximo são ${MAX_LIGHTS} luzes.`);
  const i = S.lights.length, ang = i * 2.1 + 0.6, type = b.dataset.add;
  const base = { type, enabled: true, color: LIGHT_COLORS[i % 6], pos: [Math.cos(ang) * 1.0, 0.8, Math.sin(ang) * 1.0] };
  let l;
  if (type === 'point') l = { ...base, intensity: 2.5, range: 1.6, size: 0.06 };
  else if (type === 'spot') l = { ...base, color: '#fff1d6', intensity: 6, range: 3, size: 0.04, angle: 45, blend: 0.35, pos: [Math.cos(ang) * 1.1, 1.3, Math.sin(ang) * 1.1] };
  else l = { ...base, color: '#dfe9ff', intensity: 2.5, width: 0.9, height: 0.6, twoSided: false, pos: [Math.cos(ang) * 1.3, 0.7, Math.sin(ang) * 1.3] };
  if (type !== 'point') aimAtCenter(l);
  S.lights.push(l);
  renderLights(); changed(); view.selectLight(i);
}));
function renderLights() {
  const box = $('#lightList'); box.innerHTML = '';
  if (!S.lights.length) { box.innerHTML = '<div class="empty-pt">Nenhuma. Ponto para lâmpadas e fogo, spot para lanterna e holofote, retangular para janela, painel ou tela. Clique na luz no 3D e arraste as setas.</div>'; return; }
  S.lights.forEach((l, i) => {
    const d = document.createElement('div'); d.className = 'pt' + (state.selectedLight === i ? ' sel' : '');
    d.innerHTML = `<div class="pt-h"><label class="sw"><input type="checkbox"><i></i></label><span class="dot" style="color:${l.color};background:${l.color}"></span><span class="lt">${TYPE_NAME[l.type]} ${i + 1}</span><span class="grow"></span>${l.type !== 'point' ? '<button class="mini aim" title="Aponta para o centro do modelo">◎</button>' : ''}<button class="mini sel" title="Selecionar e mover no 3D">✥</button><button class="mini del" title="Remover">✕</button></div>`;
    const chk = d.querySelector('input'); chk.checked = l.enabled;
    chk.addEventListener('change', () => { l.enabled = chk.checked; changed(); });
    d.querySelector('.del').addEventListener('click', () => { S.lights.splice(i, 1); view.selectLight(-1); renderLights(); changed(); });
    d.querySelector('.sel').addEventListener('click', () => view.selectLight(i));
    d.querySelector('.aim')?.addEventListener('click', () => { aimAtCenter(l); d.rows.forEach(r => r.sync()); changed(); });
    const o = (get, set) => ({ get, set });
    const rows = [
      color(null, 'Cor', { ...o(() => l.color, v => { l.color = v; d.querySelector('.dot').style.cssText = `color:${v};background:${v}`; }) }),
      slider(null, 'Intensidade', 0, l.type === 'spot' ? 30 : 12, 0.05, f2, o(() => l.intensity, v => l.intensity = v)),
    ];
    if (l.type !== 'rect') rows.push(
      slider(null, 'Alcance', 0.1, 6, 0.01, f2, { ...o(() => l.range, v => l.range = v), tip: 'Em raios do modelo' }),
      slider(null, 'Tamanho', 0, 0.5, 0.005, f2, { ...o(() => l.size, v => l.size = v), tip: 'Tamanho da lâmpada: maior = sombra mais macia' }));
    if (l.type === 'spot') rows.push(
      slider(null, 'Abertura', 5, 160, 1, deg, o(() => l.angle, v => l.angle = v)),
      slider(null, 'Borda suave', 0, 1, 0.01, pc, o(() => l.blend, v => l.blend = v)));
    if (l.type === 'rect') rows.push(
      slider(null, 'Largura', 0.02, 3, 0.01, f2, o(() => l.width, v => l.width = v)),
      slider(null, 'Altura', 0.02, 3, 0.01, f2, o(() => l.height, v => l.height = v)),
      toggle(null, 'Dos dois lados', o(() => l.twoSided, v => l.twoSided = v)));
    if (l.type !== 'point') rows.push(
      slider(null, 'Girar', -180, 180, 1, deg, o(() => l.yaw, v => l.yaw = v)),
      slider(null, 'Inclinar', -90, 90, 1, deg, o(() => l.pitch, v => l.pitch = v)));
    rows.push(toggle(null, 'Projeta sombra', { ...o(() => l.castShadow !== false, v => l.castShadow = v), tip: 'Desligado: ilumina sem fazer sombra (na prévia PBR, até 4 luzes com sombra)' }));
    const posRows = ['X', 'Y', 'Z'].map((n, a) => slider(null, n, -3, 3, 0.01, f2, o(() => l.pos[a], v => l.pos[a] = v)));
    [...rows, ...posRows].forEach(r => d.appendChild(r));
    d.rows = [...rows, ...posRows]; d.posRows = posRows;
    box.appendChild(d);
  });
}
view.onLightMove = (i, rel) => {
  const l = S.lights[i]; if (!l) return;
  l.pos = rel.map(v => Math.max(-3, Math.min(3, v)));
  $('#lightList').children[i]?.posRows?.forEach(r => r.sync());
  view.updateLights(S);
};
view.onLightDragEnd = () => changed();
view.onSelectLight = i => { state.selectedLight = i; [...$('#lightList').children].forEach((el, k) => el.classList?.toggle('sel', k === i)); };

function syncAll() {
  controls.forEach(c => c.sync?.()); renderLights();
  $('#segNormal').querySelectorAll('button').forEach(b => b.classList.toggle('on', (b.dataset.v === 'dx') === !!S.material.normalDirectX));
  $('#ctlSkyGrad').hidden = S.sky.mode === 'hdri'; $('#ctlHdri').hidden = S.sky.mode !== 'hdri';
  fillHdriSelect();
}
syncAll();

$('#segNormal').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  S.material.normalDirectX = b.dataset.v === 'dx';
  syncAll(); changed('compose'); checkNormalMaps();
});
$('#segUp').addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b || b.dataset.v === state.upAxis) return;
  state.upAxis = b.dataset.v;
  $('#segUp').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
  if (state.modelFile) await openModel(state.modelFile);
});

// ---------------- mudanças ----------------
function changed(kind = 'light') {
  saveSettings();
  pushUndo(); markDirty();
  view.normalDX = S.material.normalDirectX; view.normalStrength = S.material.normalStrength; view.defaultRough = S.material.defaultRough;
  view.aoStrength = S.material.aoTex; view.setMapAdjust(S.maps);
  view.updateLights(S);
  if (kind === 'view') return;
  if (view.mode === 'pbr' || view.mode === 'compare') view.refreshMaterials();
  if (kind === 'compose') { recompose(); return; }
  if (kind === 'final') {
    if (state.baked && S.output.quality === prog.bakedQuality && !prog.active) recompose();
    else if (S.output.quality !== prog.bakedQuality) state.baked = false;
    updateDownloads(); return;
  }
  state.baked = false;
  updateDownloads();
  if ($('#chkLive').checked && state.model) startBake(false);
  else if (state.model) showRefine(`Pausado: aperte BAKE ou ligue "Ao vivo"`, 0);
}
$('#chkLive').addEventListener('change', () => { if ($('#chkLive').checked) changed(); });
// motor "igual à prévia PBR" com brilho da câmera atual: ao soltar a câmera, a prévia ao vivo refaz (é instantânea)
view.controls.addEventListener('end', () => { if (S.output.engine === 'pbr' && S.output.pbrView !== 'front' && $('#chkLive').checked && state.model && !state.baked) pbrBake(false); });

// ---------------- bake progressivo ----------------
const prog = { active: false, final: false, quality: 'preview', target: 0, outRes: 0, lastCompose: 0, lastNow: 0, t0: 0, bakedQuality: null, previewRes: 1024 };
// bake "igual à prévia PBR": desenha a aba PBR direto na UV (instantâneo, sem amostras)
function pbrBake(final, fromLoop = false) {
  if (!state.model) return toast('Carregue um modelo primeiro.');
  if (!fromLoop) prog.active = false;
  view.setCalcAO(baker.aoOut, S.ao);
  const res = final ? S.output.res : Math.min(S.output.res, 1024), t0 = performance.now();
  baker.S = S;
  if (baker.outputs.length !== state.model.sets.length) baker.outputs = state.model.sets.map(() => null);
  view.updateLights(S); view.refreshMaterials();
  state.model.sets.forEach((s, k) => baker.outputFrom(k, res, rt => view.renderPBRToUV(k, rt, { viewMode: S.output.pbrView })));
  view.setOutputs(baker.outputs);
  const ms = Math.round(performance.now() - t0);
  if (final) {
    state.baked = true; state.finalRes = res; prog.bakedQuality = 'pbr';
    $('#stBake').innerHTML = `Bake: <b>${res}×${res}</b> · igual à prévia PBR (${S.output.pbrView === 'front' ? 'de frente' : 'câmera atual'}) · ${ms} ms`;
    updateDownloads(); addVersion();
    toast(`Bake pronto: ${res}×${res}, idêntico à aba PBR${S.output.pbrView === 'front' ? ' (brilho visto de frente)' : ' (brilho desta câmera)'}`, 'ok');
  } else { state.baked = false; updateDownloads(); }
  $('#progress').hidden = true; $('#btnBake').disabled = false;
  showRefine(final ? '' : 'Prévia igual à aba PBR ✓', 1);
}
function startBake(final) {
  if (!state.model) return toast('Carregue um modelo primeiro.');
  // motor PBR sem AO calculado: instantâneo. Com AO calculado: roda o ray tracing (o AO sai dele) e desenha a
  // prévia PBR na textura a cada composição
  if (S.output.engine === 'pbr' && !(S.ao.enabled && S.ao.pbr)) { view.setCalcAO([], S.ao); return pbrBake(final); }
  if (hdrLoading) { setTimeout(() => startBake(final), 200); return; }
  const q = final ? S.output.quality : 'preview';
  const Q = QUALITY[q];
  baker.setTextures(texturesForBaker());
  baker.configure(S, { lightRes: Q.lightRes });
  baker.reset();
  baker.rowsPerStep = Math.min(baker.rowsPerStep, Q.lightRes);
  Object.assign(prog, { active: true, final, quality: q, target: Q.spp, t0: performance.now(), lastCompose: 0,
    outRes: Math.min(S.output.res, Q.maxOut), previewRes: Math.min(S.output.res, 1024) });
  state.baked = false;
  $('#progress').hidden = !final; $('#btnBake').disabled = final;
  updateDownloads();
}
function stopBake() {
  if (!prog.active) return;
  prog.active = false;
  baker.compose(prog.final ? prog.outRes : prog.previewRes, { final: prog.final, quality: prog.quality });
  view.setOutputs(baker.outputs);
  if (prog.final) finishFinal(true);
  $('#progress').hidden = true; $('#btnBake').disabled = false;
  showRefine(`Parado em ${baker.n} amostras`, baker.n / prog.target);
}
function finishFinal(stopped = false) {
  state.baked = true; state.finalRes = prog.outRes; prog.bakedQuality = prog.quality;
  const secs = (performance.now() - prog.t0) / 1000;
  $('#stBake').innerHTML = `Bake: <b>${prog.outRes}×${prog.outRes}</b> · <b>${baker.n}</b> amostras · ${secs.toFixed(1)} s (mapa de luz ${baker.lightRes})`;
  $('#progress').hidden = true; $('#btnBake').disabled = false;
  updateDownloads();
  addVersion();
  toast(`${stopped ? 'Bake parado' : 'Bake pronto'}: ${prog.outRes}×${prog.outRes}, ${baker.n} amostras em ${secs.toFixed(1)} s`, 'ok');
}
function showRefine(txt, p) {
  const r = $('#refine'); r.hidden = !txt;
  $('#refineTxt').textContent = txt || '';
  $('#refineBar').style.width = Math.min(100, (p || 0) * 100) + '%';
}
function recompose() {
  if (S.output.engine === 'pbr') { if (state.model && !prog.active) pbrBake(state.baked); return; }
  if (prog.active || !baker.n) return;
  const res = state.baked ? state.finalRes : prog.previewRes;
  baker.S = S;
  baker.compose(res, { final: state.baked, quality: prog.bakedQuality || 'preview' });
  view.setOutputs(baker.outputs); view.setCalcAO(baker.aoOut, S.ao);
  if (state.baked) updateDownloads();
}
function bakeLoop(now) {
  requestAnimationFrame(bakeLoop);
  if (!prog.active) return;
  const dt = prog.lastNow ? now - prog.lastNow : 16; prog.lastNow = now;
  if (dt > 45) baker.rowsPerStep = Math.max(8, baker.rowsPerStep * 0.7);
  else if (dt < 24) baker.rowsPerStep = Math.min(baker.lightRes, baker.rowsPerStep * 1.2);
  const n = baker.step();
  const done = n >= prog.target;
  const interval = prog.final ? 900 : (n < 6 ? 100 : 300);
  if (done || now - prog.lastCompose > interval) {
    baker.compose(done && prog.final ? prog.outRes : prog.previewRes, { final: done && prog.final, quality: prog.quality });
    view.setCalcAO(baker.aoOut, S.ao);
    if (S.output.engine === 'pbr') pbrBake(done && prog.final, true);
    else view.setOutputs(baker.outputs);
    prog.lastCompose = now;
  }
  const p = n / prog.target;
  const label = prog.final ? 'Bake' : 'Prévia';
  showRefine(done ? `${label}: ${n} amostras ✓` : `${label}: refinando ${n}/${prog.target} amostras`, done ? 1 : p + (baker.row / baker.lightRes) / prog.target);
  if (prog.final) { $('#progressBar').style.width = (Math.min(1, p) * 100).toFixed(1) + '%'; $('#progressTxt').textContent = `Ray tracing · ${n}/${prog.target} amostras`; }
  if (done) {
    prog.active = false;
    if (S.output.engine === 'pbr') { $('#progress').hidden = true; $('#btnBake').disabled = false; if (prog.final) state.baked = true; return; }
    if (prog.final) finishFinal();
    else { $('#stBake').innerHTML = `Prévia: <b>${n}</b> amostras em ${((now - prog.t0) / 1000).toFixed(1)} s`; updateDownloads(); }
  }
}
requestAnimationFrame(bakeLoop);
$('#btnBake').addEventListener('click', () => startBake(true));
$('#btnCancel').addEventListener('click', stopBake);
function runBake(q) { startBake(q !== 'preview'); }

// ---------------- pincel de luz ----------------
let paintTimer = 0;
view.onPaint = ({ set, uv, radius, sign }) => {
  baker.paintDot(set, uv, Math.max(radius, 0.002), sign * (+$('#brushFlow').value));
  if (!prog.active) { clearTimeout(paintTimer); paintTimer = setTimeout(recompose, 30); }
};
view.onPaintEnd = () => { recompose(); markDirty(); };
$('#chkPaint').addEventListener('change', e => setPaint(e.target.checked));
function setPaint(on) {
  $('#chkPaint').checked = on;
  view.paintOn = on; $('#brushBar').hidden = !on;
  if (on) { view.selectLight(-1); if (view.mode === 'pbr' || view.mode === 'flat') setMode('baked'); }
  else view.brushRing.visible = false;
}
$('#brushSize').addEventListener('input', e => { view.brushSize = +e.target.value; pct(e.target); });
$('#brushFlow').addEventListener('input', e => pct(e.target));
pct($('#brushSize')); pct($('#brushFlow'));
$('#btnPaintClear').addEventListener('click', () => { baker.clearPaint(); recompose(); toast('Pintura apagada.'); });

// ---------------- comparação ----------------
const splitter = $('#splitter');
splitter.addEventListener('pointerdown', e => {
  splitter.setPointerCapture(e.pointerId);
  const move = ev => {
    const r = $('#view').getBoundingClientRect();
    view.split = Math.min(0.95, Math.max(0.05, (ev.clientX - r.left) / r.width));
    splitter.style.left = (view.split * 100) + '%';
  };
  const up = () => { splitter.removeEventListener('pointermove', move); splitter.removeEventListener('pointerup', up); };
  splitter.addEventListener('pointermove', move); splitter.addEventListener('pointerup', up);
});

// ---------------- cenas de luz ----------------
const SCENES = 'texbaked:scenes';
const sceneData = () => structuredClone({ sky: S.sky, sun: S.sun, gi: S.gi, lights: S.lights, metal: S.metal, material: S.material,
  output: { exposure: S.output.exposure, contrast: S.output.contrast, saturation: S.output.saturation, tonemap: S.output.tonemap } });
const listScenes = () => { try { return JSON.parse(localStorage.getItem(SCENES)) || []; } catch { return []; } };
const storeScenes = l => { try { localStorage.setItem(SCENES, JSON.stringify(l)); } catch {} };
async function applyScene(data) {
  const d = structuredClone(data);
  const lights = d.lights; delete d.lights;
  deepMerge(S, d); if (Array.isArray(lights)) S.lights = lights;
  if (S.sky.hdri?.startsWith('custom:') && !hdrCache.has(S.sky.hdri)) S.sky.hdri = 'venice_sunset';
  syncAll(); await ensureHdri(); changed();
}
$('#btnSceneSave').addEventListener('click', () => {
  const name = prompt('Nome da cena de luz:', 'Luz CubeForge');
  if (!name) return;
  const l = listScenes().filter(s => s.name !== name);
  l.unshift({ name, date: new Date().toISOString(), data: sceneData() });
  storeScenes(l); toast(`Cena "${name}" salva.`, 'ok');
});
$('#btnSceneOpen').addEventListener('click', () => { renderScenes(); $('#scenes').showModal(); });
function renderScenes() {
  const box = $('#sceneList'); const l = listScenes();
  box.innerHTML = l.length ? '' : '<div class="empty-pt">Nenhuma cena salva ainda. Use "Salvar cena" no painel de luz.</div>';
  l.forEach((s, i) => {
    const d = document.createElement('div'); d.className = 'sc';
    d.innerHTML = `<b>${esc(s.name)}</b><small>${new Date(s.date).toLocaleDateString('pt-BR')}</small><button class="mini use">Usar</button><button class="mini dl">.json</button><button class="mini del">✕</button>`;
    d.querySelector('.use').addEventListener('click', () => { applyScene(s.data); $('#scenes').close(); toast(`Cena "${s.name}" aplicada.`); });
    d.querySelector('.dl').addEventListener('click', () => saveBlob(new Blob([JSON.stringify({ texbaked: 2, name: s.name, ...s.data }, null, 2)], { type: 'application/json' }), s.name.replace(/[^\w-]+/g, '_') + '.texbaked.json'));
    d.querySelector('.del').addEventListener('click', () => { const all = listScenes(); all.splice(i, 1); storeScenes(all); renderScenes(); });
    box.appendChild(d);
  });
}
$('#btnSceneExport').addEventListener('click', () => saveBlob(new Blob([JSON.stringify({ texbaked: 2, name: 'cena', ...sceneData() }, null, 2)], { type: 'application/json' }), 'cena.texbaked.json'));
$('#btnSceneFile').addEventListener('click', () => {
  const inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.json';
  inp.onchange = async () => {
    try {
      const j = JSON.parse(await inp.files[0].text());
      const name = j.name || inp.files[0].name; delete j.texbaked; delete j.name;
      const l = listScenes(); l.unshift({ name, date: new Date().toISOString(), data: j }); storeScenes(l);
      await applyScene(j); $('#scenes').close(); toast(`Cena "${name}" aplicada e salva.`, 'ok');
    } catch (e) { toast('Arquivo de cena inválido.'); }
  };
  inp.click();
});

function texturesForBaker() {
  if (!state.model) return [];
  return state.model.sets.map((_, i) => {
    const g = state.groups.get(state.assign[i]) || {};
    const o = state.overrides[i] || {};
    const t = {};
    for (const k of ['base', 'normal', 'rough', 'metal', 'ao', 'emissive', 'orm', 'height']) {
      const src = o[k] !== undefined ? o[k] : g[k];
      if (src) t[k] = src.tex;
    }
    if (o.normal?.directx ?? g.normal?.directx) t.normalDirectX = true;
    if (S.material.normalDirectX) t.normalDirectX = true;
    return t;
  });
}

// ---------------- downloads ----------------
function updateDownloads() {
  const box = $('#downloads'); box.innerHTML = '';
  if (!state.model) return;
  if (!state.baked) {
    if (baker.outputs.some(Boolean)) box.innerHTML = `<div class="empty-pt">A prévia mostra o resultado em baixa qualidade. Execute o <b>BAKE</b> para gerar a textura em ${S.output.res >= 1024 ? (S.output.res / 1024) + 'K' : S.output.res}.</div>`;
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
  const projFile = files.find(f => /\.texbaked$/i.test(f.name));
  if (projFile) return openProjectBytes(await projFile.arrayBuffer());
  const model = files.find(f => MODEL_EXT.test(f.name));
  const imgs = files.filter(f => IMG_EXT.test(f.name));
  const other = files.filter(f => !MODEL_EXT.test(f.name) && !IMG_EXT.test(f.name) && !/\.(mtl|texbaked)$/i.test(f.name));
  if (other.length) toast(`Ignorado: ${other.map(f => f.name).join(', ')}`);
  if (model) await openModel(model);
  if (imgs.length) await addTextures(imgs);
}

async function openModel(file) {
  try {
    setBusy(`Lendo ${file.name}…`);
    if (file !== state.modelFile) state.normalFix = null;
    const m = await loadModelFile(file, { upAxis: state.upAxis, allowNoUV: true, normalFix: state.normalFix });
    setModel(m, file);
    setTimeout(() => checkMeshNormals(m), 60);
    if (m.missingUV) {
      // sem UV: em vez de recusar, abre o editor e faz uma automática só nas partes que não têm
      setTimeout(async () => {
        await setWorkspace('uv');
        const msh = uv.mesh; if (!msh) return;
        uv.selectNone?.();
        msh.faces.forEach((_, fi) => { if (Math.abs(msh.faceAreaUV(fi)) < 1e-12) uv.sel.faces.add(fi); });
        const all = uv.sel.faces.size === msh.faces.length;
        if (all) uv.sel.faces.clear();
        uv.smart(uvState.angle, uvState.cylinders ? hideDir() : null);
        toast(`${all ? 'Modelo sem UV' : m.missingUV + ' malha(s) sem UV'}: unwrap automático gerado. Revise e clique em "Aplicar UV".`);
      }, 50);
    }
    const names = [...state.groups.keys()];
    if (!names.length || !m.sets.some(st => matchGroupToSet(names, st.name))) {
      setBusy('Importando texturas do GLB…');
      const tex = await extractGLBTextures(file).catch(e => (console.warn(e), []));
      if (tex.length) { for (const g of state.groups.values()) for (const e of Object.values(g)) disposeEntry(e); state.groups.clear(); state.assign = []; await addTextures(tex); toast(`${tex.length} texturas importadas de ${file.name}. Texturas do Painter importadas depois têm prioridade.`); }
    }
  } catch (e) {
    console.error(e); toast('Falha ao abrir o modelo: ' + e.message);
  } finally { setBusy(null); }
}
// faces/normais para dentro: avisa e oferece correção (recarrega o modelo invertendo o necessário)
function checkMeshNormals(m) {
  if (state.model !== m) return;
  let r; try { r = meshNormalCheck(m); } catch (e) { console.warn(e); return; }
  state.normalReport = r;
  const info = $('#modelInfo'); info.querySelector('.nrmwarn')?.remove();
  if (!r.windingIn && !r.normalsIn) { if (state.normalFix) info.insertAdjacentHTML('beforeend', '<span class="ok nrmwarn">✓ Normais corrigidas</span>'); return; }
  const msg = [r.windingIn && 'faces orientadas para dentro (podem ficar invisíveis no jogo por backface culling)', r.normalsIn && 'normais do arquivo apontando para dentro (iluminação do bake invertida)'].filter(Boolean).join(' e ');
  info.insertAdjacentHTML('beforeend', `<span class="warn nrmwarn">⚠ Detectado: ${msg}. <button class="mini" id="btnFixNormals">Corrigir normais</button></span>`);
  $('#btnFixNormals').onclick = async () => {
    const f = state.normalFix || {}; state.normalFix = { winding: !!f.winding !== r.windingIn, normals: !!f.normals !== r.normalsIn };
    await openModel(state.modelFile); toast('Normais corrigidas. Exporte o OBJ corrigido pela aba UV se for usar no jogo.', 'ok');
  };
}
// normal map OpenGL x DirectX: compara com a opção escolhida
function checkNormalMaps() {
  const el = $('#normalCheck'); if (!el) return;
  const res = [];
  for (const g of state.groups.values()) if (g.normal?.conv?.convention) res.push(g.normal.conv.convention);
  if (!res.length) { el.hidden = true; return; }
  const dx = res.filter(c => c === 'directx').length, gl = res.length - dx, det = dx > gl ? 'directx' : 'opengl';
  const cur = S.material.normalDirectX ? 'directx' : 'opengl', name = { opengl: 'OpenGL', directx: 'DirectX' };
  el.hidden = false;
  if (det === cur) { el.className = 'nrmcheck ok'; el.innerHTML = `✓ Normal map detectado como ${name[det]}`; return; }
  el.className = 'nrmcheck warn'; el.innerHTML = `⚠ O normal map parece ${name[det]} (canal verde), mas a opção está em ${name[cur]}. <button class="mini" id="btnFixNY">Usar ${name[det]}</button>`;
  $('#btnFixNY').onclick = () => { S.material.normalDirectX = det === 'directx'; syncAll(); changed('compose'); checkNormalMaps(); };
}
function setModel(m, file) {
  state.model = m; state.modelFile = file; state.baked = false;
  if (!proj.loading && proj.name === 'Projeto sem nome') setProjName(file.name.replace(/\.[^.]+$/, ''));
  state.overrides = m.sets.map((_, i) => state.overrides[i] || {});
  baker.setModel(m);
  view.setModel(m, []);
  autoAssign();
  view.updateLights(S);
  $('#empty').classList.add('hide');
  const info = $('#modelInfo'); info.hidden = false;
  info.innerHTML = `<b>${esc(file.name)}</b><br>${m.tris.toLocaleString('pt-BR')} triângulos · ${m.sets.length} ${m.sets.length > 1 ? 'materiais (texture sets)' : 'material'}` +
    m.warnings.map(w => `<span class="warn">⚠ ${esc(w)}</span>`).join('') +
    (m.tris > 20000 ? `<span class="warn">⚠ ${Math.round(m.tris / 1000)} mil triângulos excede o padrão do AssaultCube (até cerca de 3 mil). Se esta for a malha de alta resolução, use-a como <b>High poly</b> ou gere a retopologia.</span>` : '');
  $('#stModel').innerHTML = `Modelo: <b>${esc(file.name)}</b> · ${m.tris.toLocaleString('pt-BR')} tri`;
  $('#barInfo').textContent = `${file.name} · ${m.sets.map(s => s.name).join(', ')}`;
  renderSets(); updateDownloads(); changed();
}

async function addTextures(files) {
  setBusy('Carregando texturas…');
  let unknown = [];
  for (const f of files) {
    const c = classifyTexture(f.name);
    if (!c.channel || c.channel === 'opacity') {
      if (!c.channel) unknown.push(f.name);
      continue;
    }
    try {
      const entry = await loadTexture(f, c.channel);
      entry.directx = c.directx;
      if (c.channel === 'normal' && entry.tex.image instanceof HTMLImageElement) { try { entry.conv = normalMapConvention(entry.tex.image); } catch (e) { console.warn(e); } }
      // convenção do normal decidida de novo a cada importação (a opção salva não pode "grudar" de um projeto antigo):
      // nome do arquivo > detector (quando tem certeza) > OpenGL (padrão do Painter, Blender e glTF)
      if (c.channel === 'normal') {
        const det = entry.conv?.convention;
        const dx = c.directx ? true : c.opengl ? false : det === 'directx';
        const why = c.directx || c.opengl ? 'pelo nome do arquivo' : det ? 'detectado no mapa' : 'padrão';
        if (S.material.normalDirectX !== dx) { S.material.normalDirectX = dx; syncAll(); }
        toast(`Normal map lido como ${dx ? 'DirectX' : 'OpenGL'} (${why}).`, 'ok');
      }
      const key = c.prefix || '(sem nome)';
      if (!state.groups.has(key)) state.groups.set(key, {});
      const g = state.groups.get(key);
      if (g[c.channel]) disposeEntry(g[c.channel]);
      g[c.channel] = entry;
    } catch (e) { console.error(e); toast(`Falha ao ler ${f.name}`); }
  }
  setBusy(null);
  if (unknown.length) toast(`Canal não identificado: ${unknown.join(', ')}. Arraste o arquivo para o canal correspondente.`);
  autoAssign(); renderSets(); pushTextures(); checkNormalMaps();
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
  view.setTextures(t); syncMapStatus();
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
  const cf = classifyTexture(file.name);
  e.directx = cf.directx;
  if (key === 'normal') {
    try { if (e.tex.image instanceof HTMLImageElement) e.conv = normalMapConvention(e.tex.image); } catch (err) { console.warn(err); }
    const dx = cf.directx ? true : cf.opengl ? false : e.conv?.convention === 'directx';
    if (S.material.normalDirectX !== dx) { S.material.normalDirectX = dx; syncAll(); }
    toast(`Normal map lido como ${dx ? 'DirectX' : 'OpenGL'} (${cf.directx || cf.opengl ? 'pelo nome do arquivo' : e.conv?.convention ? 'detectado no mapa' : 'padrão'}).`, 'ok');
  }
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
  } catch (e) { toast('Falha ao carregar o exemplo: ' + e.message); }
  finally { setBusy(null); }
}
$('#btnDemo').addEventListener('click', loadDemo);
$('#btnDemo2').addEventListener('click', loadDemo);
$('#btnReset').addEventListener('click', async () => { S = structuredClone(DEFAULTS); presetBox.querySelectorAll('button').forEach(x => x.classList.remove('on')); view.selectLight(-1); syncAll(); await ensureHdri(); changed(); toast('Opções restauradas.'); });
$('#btnHelp').addEventListener('click', () => $('#help').showModal());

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
  if (!quiet) toast('TexBaked Link não encontrado. Abra o Painter com o plugin ativo (consulte a Ajuda).');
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
    if (link.fails >= 10) { linkDisconnect(); toast('O Painter não está respondendo. Reconecte quando ele estiver aberto.'); }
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
    if ($('#chkAutoBake').checked) startBake(true);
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
  } catch (e) { toast('Falha ao salvar pelo Painter: ' + e.message); }
}
$('#btnLink').addEventListener('click', () => link.port ? linkDisconnect() : linkConnect());
$('#chkAutoBake').addEventListener('change', e => { try { localStorage.setItem('texbaked:autobake', e.target.checked ? '1' : '0'); } catch {} });
{
  const p = new URLSearchParams(location.search).get('link');
  if (p) linkConnect(+p || 47800, false);
}

// ---------------- high poly ----------------
state.highFile = null;
async function openHigh(file) {
  setBusy(`Lendo o high poly ${file.name}…`);
  try {
    const m = await loadModelFile(file, { upAxis: state.upAxis, allowNoUV: true });
    state.highFile = file; state.highModel = m;
    baker.setHigh(m); baker.setHighBase(null); state.highBaseName = null;
    // textura de cor do high (GLB com textura embutida)
    try {
      const tx = (await extractGLBTextures(file)).find(f => classifyTexture(f.name).channel === 'base');
      if (tx) { const e = await loadTexture(tx, 'base'); baker.setHighBase(e.tex); state.highBaseName = tx.name; }
    } catch (e) { console.warn(e); }
    S.high.enabled = true; syncAll();
    const info = $('#highInfo'); info.hidden = false;
    info.innerHTML = `<b>${esc(file.name)}</b><br>${m.tris.toLocaleString('pt-BR')} triângulos` + `<br>Cor: <b id="hiColName">${state.highBaseName ? esc(state.highBaseName) : 'nenhuma'}</b> <button class="mini" id="btnHiCol">Importar cor…</button> <button class="mini" id="btnHiColFlip" title="Use se a cor transferida sair deslocada (boca no queixo, olho na testa): alguns GLB trazem a UV no padrão do OBJ">⇅ Inverter V</button>` +
      (state.model && m.bounds.center.distanceTo(state.model.bounds.center) > state.model.bounds.radius * 0.2 ? '<span class="warn">⚠ Está longe do low poly: exporte os dois na mesma posição.</span>' : '');
    $('#btnHiCol').onclick = () => $('#fileHiCol').click();
    $('#btnHiColFlip').onclick = () => {
      const t = baker.hiBase; if (!t) return toast('Importe a textura de cor do high primeiro.');
      t.flipY = !t.flipY; t.needsUpdate = true; baker.setHighBase(t); changed('final');
      toast(`Cor do high com V ${t.flipY ? 'no padrão OBJ' : 'invertido (padrão glTF)'}. Refaça o bake para ver.`, 'ok');
    };
    changed();
    toast(`High poly carregado: ${m.tris.toLocaleString('pt-BR')} triângulos${state.highBaseName ? ', com textura de cor' : ''}.`, 'ok');
  } catch (e) { console.error(e); toast('Falha ao abrir o high poly: ' + e.message); }
  finally { setBusy(null); }
}
$('#fileHiCol').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try { const en = await loadTexture(f, 'base'); baker.setHighBase(en.tex); state.highBaseName = f.name; const n = document.getElementById('hiColName'); if (n) n.textContent = f.name; changed('final'); toast('Cor do high importada.', 'ok'); }
  catch (err) { toast('Falha ao ler a textura: ' + err.message); }
});
$('#fileHigh').addEventListener('change', e => { const f = e.target.files[0]; if (f) openHigh(f); e.target.value = ''; });
{ const d = $('#dropHigh');
  d.addEventListener('dragover', ev => { ev.preventDefault(); ev.stopPropagation(); d.classList.add('over'); });
  d.addEventListener('dragleave', () => d.classList.remove('over'));
  d.addEventListener('drop', ev => { ev.preventDefault(); ev.stopPropagation(); d.classList.remove('over'); hideVeil(); const f = ev.dataTransfer.files[0]; if (f) openHigh(f); }); }

// ---------------- projetos (.texbaked), versões, desfazer ----------------
const proj = { id: newId(), name: 'Projeto sem nome', created: Date.now(), versions: [], loading: false, thumb: null };
const hdrBytes = new Map(); // id -> { name, bytes } dos HDRIs próprios
function newId() { return 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
function setProjName(n) { proj.name = n; $('#projName').textContent = n; document.title = `${n} · TexBaked`; }
$('#projName').addEventListener('click', () => { const n = prompt('Nome do projeto:', proj.name); if (n && n.trim()) { setProjName(n.trim()); markDirty(); } });
function markDirty() {
  if (proj.loading || !state.model) return;
  const el = $('#projSaved'); el.textContent = 'alterado'; el.className = 'saved dirty';
  scheduleAutosave();
}
let autosaveTimer = 0;
function scheduleAutosave(ms = 2500) { clearTimeout(autosaveTimer); autosaveTimer = setTimeout(autosave, ms); }
async function autosave() {
  if (!state.model || proj.loading) return;
  if (prog.active || view.painting) { scheduleAutosave(1500); return; }
  try {
    const bytes = await buildProjectBytes();
    await recent.put({ id: proj.id, name: proj.name, modified: Date.now(), thumb: proj.thumb, bytes });
    const el = $('#projSaved'); el.textContent = 'salvo no navegador ' + new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }); el.className = 'saved';
  } catch (e) { console.warn(e); $('#projSaved').textContent = 'não deu para salvar no navegador'; }
}
const canvasBytes = (cv, type = 'image/png', q) => new Promise(r => cv.toBlob(async b => r(new Uint8Array(await b.arrayBuffer())), type, q));
async function buildProjectBytes() {
  const textures = [], removed = [];
  for (const [group, g] of state.groups) for (const [channel, e] of Object.entries(g)) if (e?.file) textures.push({ group, channel, file: e.file, directx: e.directx });
  state.overrides.forEach((o, set) => {
    for (const [channel, e] of Object.entries(o || {})) {
      if (e === null) removed.push({ set, channel });
      else if (e?.file) textures.push({ set, channel, file: e.file, directx: e.directx, group: null });
    }
  });
  const paint = [];
  for (let k = 0; k < (state.model?.sets.length || 0); k++) {
    const cv = baker.paint[k] ? baker.exportPaint(k) : null;
    if (cv) paint.push({ set: k, png: await canvasBytes(cv), size: cv.width });
  }
  const custom = S.sky.hdri?.startsWith('custom:') ? hdrBytes.get(S.sky.hdri) : null;
  return buildProject({
    meta: { id: proj.id, name: proj.name, created: proj.created, modified: Date.now(), settings: S, upAxis: state.upAxis,
      assign: state.assign, overridesRemoved: removed, undo: undo.stack.slice(-60), modelName: state.modelFile?.name },
    model: state.modelFile, high: state.highFile, textures, hdri: custom ? { name: custom.name, bytes: custom.bytes } : null,
    paint, versions: proj.versions,
  });
}
async function saveProjectFile() {
  if (!state.model) return toast('Carregue um modelo antes de salvar o projeto.');
  setBusy('Salvando o projeto…');
  try {
    const bytes = await buildProjectBytes();
    saveBlob(new Blob([bytes], { type: 'application/zip' }), proj.name.replace(/[^\w\-. ]+/g, '_').trim().replace(/\s+/g, '_') + '.texbaked');
    await recent.put({ id: proj.id, name: proj.name, modified: Date.now(), thumb: proj.thumb, bytes });
    const el = $('#projSaved'); el.textContent = 'salvo ' + new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }); el.className = 'saved';
    toast(`Projeto salvo: ${(bytes.byteLength / 1048576).toFixed(1)} MB`, 'ok');
  } catch (e) { console.error(e); toast('Falha ao salvar: ' + e.message); }
  finally { setBusy(null); }
}
async function openProjectBytes(bytes, { id } = {}) {
  setBusy('Abrindo o projeto…');
  proj.loading = true;
  try {
    const { json, z, file } = parseProject(bytes);
    if (prog.active) { prog.active = false; }
    for (const g of state.groups.values()) Object.values(g).forEach(e => e && disposeEntry(e));
    state.groups.clear(); state.assign = json.assign || []; state.overrides = [];
    const s = json.settings || {};
    S = deepMerge(structuredClone(DEFAULTS), s); S.lights = Array.isArray(s.lights) ? s.lights : [];
    proj.id = id || json.id || newId(); proj.created = json.created || Date.now();
    setProjName(json.name || 'Projeto');
    state.upAxis = json.upAxis || 'y';
    $('#segUp').querySelectorAll('button').forEach(x => x.classList.toggle('on', x.dataset.v === state.upAxis));
    if (json.hdriFile && z[json.hdriFile]) {
      const name = json.hdriFile.split('/').pop(), hid = 'custom:' + name;
      hdrCache.set(hid, await parseHdr(z[json.hdriFile].slice().buffer, name));
      hdrBytes.set(hid, { name, bytes: z[json.hdriFile] });
    }
    for (const t of json.textures || []) {
      const f = file(t.path); if (!f) continue;
      const e = await loadTexture(f, t.channel); e.directx = !!t.directx;
      if (t.set == null) { if (!state.groups.has(t.group)) state.groups.set(t.group, {}); state.groups.get(t.group)[t.channel] = e; }
      else { state.overrides[t.set] = state.overrides[t.set] || {}; state.overrides[t.set][t.channel] = e; }
    }
    for (const r of json.overridesRemoved || []) { state.overrides[r.set] = state.overrides[r.set] || {}; state.overrides[r.set][r.channel] = null; }
    proj.versions = (json.versions || []).map(v => {
      const { thumb, images, ...meta } = v;
      return { meta, thumb: thumb ? z[thumb] : null, images: (images || []).map(i => ({ name: i.name, bytes: z[i.path] })) };
    });
    proj.thumb = proj.versions[0]?.thumb || null;
    undo.stack = Array.isArray(json.undo) && json.undo.length ? json.undo : [JSON.stringify(S)]; undo.i = undo.stack.length - 1;
    syncAll();
    await ensureHdri();
    const mf = json.model ? file(json.model) : null;
    if (mf) {
      const m = await loadModelFile(mf, { upAxis: state.upAxis });
      proj.loading = true;
      setModel(m, mf);
      for (const pt of json.paint || []) {
        const f = file(pt.path); if (!f) continue;
        const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = URL.createObjectURL(f); });
        baker.importPaint(pt.set, img);
      }
    }
    const hf = json.high ? file(json.high) : null;
    if (hf) { const hm = await loadModelFile(hf, { upAxis: state.upAxis, allowNoUV: true }); state.highFile = hf; baker.setHigh(hm); $('#highInfo').hidden = false; $('#highInfo').innerHTML = `<b>${esc(hf.name)}</b><br>${hm.tris.toLocaleString('pt-BR')} triângulos`; }
    renderSets(); view.setTextures(texturesForBaker()); syncMapStatus();
    proj.loading = false;
    changed();
    const el = $('#projSaved'); el.textContent = 'aberto'; el.className = 'saved';
    toast(`Projeto "${proj.name}" aberto${proj.versions.length ? ` · ${proj.versions.length} versões no histórico` : ''}.`, 'ok');
  } catch (e) { console.error(e); toast('Falha ao abrir o projeto: ' + e.message); }
  finally { proj.loading = false; setBusy(null); }
}
function pickProject() {
  const inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.texbaked,.zip';
  inp.onchange = async () => { const f = inp.files[0]; if (f) openProjectBytes(await f.arrayBuffer()); };
  inp.click();
}
$('#btnSave').addEventListener('click', saveProjectFile);
$('#btnOpen').addEventListener('click', pickProject);
$('#btnOpen2').addEventListener('click', pickProject);
$('#btnNew').addEventListener('click', async () => {
  if (state.model && !confirm('Começar um projeto novo? O atual fica salvo em "Continuar de onde parou".')) return;
  if (state.model) { clearTimeout(autosaveTimer); await autosave(); }
  location.href = location.pathname;
});

// versões (histórico de bakes)
async function addVersion() {
  if (!state.model) return;
  const images = [];
  let first = null;
  for (let k = 0; k < state.model.sets.length; k++) {
    const cv = baker.readCanvas(k); if (!cv) continue;
    first = first || cv;
    images.push({ name: fileNameFor(state.model.sets[k].name, 'png'), bytes: await canvasBytes(cv) });
  }
  if (!first) return;
  const t = document.createElement('canvas'); t.width = t.height = 160;
  t.getContext('2d').drawImage(first, 0, 0, 160, 160);
  const thumb = await canvasBytes(t, 'image/jpeg', 0.82);
  proj.versions.unshift({ meta: { id: 'v' + Date.now().toString(36), date: Date.now(), quality: prog.bakedQuality, res: state.finalRes, samples: baker.n, settings: structuredClone(S) }, thumb, images });
  if (proj.versions.length > 20) proj.versions.length = 20;
  proj.thumb = thumb;
  markDirty(); scheduleAutosave(500);
}
const QN = { draft: 'Rápida', good: 'Boa', max: 'Máxima' };
function renderVersions() {
  const box = $('#versionList'); box.innerHTML = '';
  if (!proj.versions.length) { box.innerHTML = '<div class="empty-pt">Ainda não há versões. Cada vez que você aperta BAKE e ele termina, uma versão é guardada aqui.</div>'; return; }
  proj.versions.forEach((v, i) => {
    const d = document.createElement('div'); d.className = 'ver';
    const n = proj.versions.length - i;
    const url = v.thumb ? URL.createObjectURL(new Blob([v.thumb], { type: 'image/jpeg' })) : '';
    d.innerHTML = `<img alt="" src="${url}"><div class="vt"><b>Versão ${n}${i === 0 ? ' · atual' : ''}</b>${new Date(v.meta.date).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}<br>${v.meta.res}px · ${QN[v.meta.quality] || ''} · ${v.meta.samples || ''} amostras</div><div class="vb"><button class="mini use" title="Volta a luz e as opções desta versão">Usar esta luz</button><button class="mini dl">Baixar</button><button class="mini del" title="Apagar versão">✕</button></div>`;
    d.querySelector('.use').addEventListener('click', async () => { await applyScene(v.meta.settings); $('#history').close(); toast(`Iluminação da versão ${n} restaurada. Execute o BAKE para gerar novamente.`); });
    d.querySelector('.dl').addEventListener('click', () => {
      if (v.images.length === 1) saveBlob(new Blob([v.images[0].bytes], { type: 'image/png' }), v.images[0].name.replace(/(\.png)$/, `_v${n}$1`));
      else { const files = {}; v.images.forEach(im => { files[im.name] = [im.bytes, { level: 0 }]; }); saveBlob(new Blob([zipSync(files)], { type: 'application/zip' }), `${proj.name}_v${n}.zip`); }
    });
    d.querySelector('.del').addEventListener('click', () => { proj.versions.splice(i, 1); renderVersions(); markDirty(); });
    box.appendChild(d);
  });
}
$('#btnHistory').addEventListener('click', () => { renderVersions(); $('#history').showModal(); });

// desfazer / refazer (configurações)
const undo = { stack: [], i: -1, timer: 0, applying: false };
function pushUndo() {
  if (undo.applying || proj.loading) return;
  clearTimeout(undo.timer);
  undo.timer = setTimeout(() => {
    const s = JSON.stringify(S);
    if (undo.stack[undo.i] === s) return;
    undo.stack = undo.stack.slice(0, undo.i + 1); undo.stack.push(s);
    if (undo.stack.length > 120) undo.stack.shift();
    undo.i = undo.stack.length - 1;
  }, 350);
}
async function undoStep(d) {
  clearTimeout(undo.timer);
  const j = undo.i + d;
  if (j < 0 || j >= undo.stack.length) return toast(d < 0 ? 'Nada para desfazer.' : 'Nada para refazer.');
  undo.i = j; undo.applying = true;
  const s = JSON.parse(undo.stack[j]);
  S = deepMerge(structuredClone(DEFAULTS), s); S.lights = s.lights || [];
  syncAll(); await ensureHdri(); changed();
  undo.applying = false;
  toast(d < 0 ? 'Desfeito.' : 'Refeito.');
}
undo.stack = [JSON.stringify(S)]; undo.i = 0;

// projetos recentes (tela inicial)
async function renderRecent() {
  let list = [];
  try { list = await recent.list(); } catch { return; }
  const box = $('#recentList'); box.innerHTML = '';
  $('#recentBox').hidden = !list.length;
  list.slice(0, 6).forEach(r => {
    const d = document.createElement('div'); d.className = 'rc';
    const url = r.thumb ? URL.createObjectURL(new Blob([r.thumb], { type: 'image/jpeg' })) : '';
    d.innerHTML = `${url ? `<img alt="" src="${url}">` : '<span class="ph"></span>'}<span class="t"><b>${esc(r.name)}</b><small>${new Date(r.modified).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })} · ${(r.size / 1048576).toFixed(1)} MB</small></span><button class="mini" title="Tirar da lista">✕</button>`;
    d.addEventListener('click', async e => {
      if (e.target.tagName === 'BUTTON') { e.stopPropagation(); await recent.del(r.id); renderRecent(); return; }
      const bytes = await recent.get(r.id); if (bytes) openProjectBytes(bytes, { id: r.id });
    });
    box.appendChild(d);
  });
}
renderRecent();

// ---------------- prévia dentro do mapa do AssaultCube ----------------
const mp = { map: null, light: null, mesh: null, file: null, scene: new THREE.Scene(), model: new THREE.Group(), place: null, size: 4, rot: 0, elev: 0, useLight: true, fog: 180, showLights: true, sky: '#8fa3b8' };
mp.scene.add(mp.model);
mp.lightDots = new THREE.Points(new THREE.BufferGeometry(), new THREE.PointsMaterial({ size: 6, sizeAttenuation: false, vertexColors: true, depthTest: true }));
mp.scene.add(mp.lightDots);
view.mapScene = mp.scene;
mp.scene.background = new THREE.Color(mp.sky);
mp.scene.fog = new THREE.Fog(mp.sky, mp.fog * 0.4, mp.fog);
async function openMap(file) {
  setBusy(`Lendo o mapa ${file.name}…`);
  try {
    const t0 = performance.now();
    const map = parseCGZ(await file.arrayBuffer());
    const light = calcLight(map);
    if (mp.mesh) { mp.scene.remove(mp.mesh); mp.mesh.geometry.dispose(); }
    mp.mesh = buildMapMesh(map, light);
    mp.mesh.material.fog = true;
    mp.scene.add(mp.mesh);
    Object.assign(mp, { map, light, file, place: null });
    const pts = [], cols = [];
    for (const e of map.ents) if (e.type === AC_LIGHT && e.attr1 > 0) {
      const k = Math.min(map.ssize * map.ssize - 1, Math.max(0, e.y * map.ssize + e.x));
      pts.push(e.x, Math.min(map.ceil[k] - 0.5, map.floor[k] + 5), e.y);
      const c = new THREE.Color(e.attr3 || e.attr4 ? `rgb(${e.attr2},${e.attr3},${e.attr4})` : `rgb(${e.attr2},${e.attr2},${e.attr2})`);
      cols.push(c.r, c.g, c.b);
    }
    mp.lightDots.geometry.dispose(); mp.lightDots.geometry = new THREE.BufferGeometry();
    mp.lightDots.geometry.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    mp.lightDots.geometry.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
    const nLights = pts.length / 3;
    const info = $('#mapInfo'); info.hidden = false;
    info.innerHTML = `<b>${esc(map.title || file.name)}</b><br>${map.ssize}×${map.ssize} cubos · ${nLights} luzes · ${map.ents.length} entidades · versão ${map.version}<br><small>luz calculada em ${(performance.now() - t0).toFixed(0)} ms</small>`;
    // começa num lugar aberto perto de um ponto de nascimento (sem parede a 3 cubos)
    const isOpen = (cx, cy, r) => {
      const f = map.floor[cy * map.ssize + cx];
      for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) {
        if (x < 0 || y < 0 || x >= map.ssize || y >= map.ssize) return false;
        const k = y * map.ssize + x;
        if (map.type[k] === 0 || map.type[k] === 1 || Math.abs(map.floor[k] - f) > 0) return false;
      }
      return true;
    };
    let sx = map.ssize / 2, sy = map.ssize / 2, found = false;
    for (const e of map.ents) {
      if (e.type !== 2 || found) continue;
      for (let r = 0; r < 14 && !found; r++) for (let dy = -r; dy <= r && !found; dy++) for (let dx = -r; dx <= r && !found; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        if (isOpen(e.x + dx, e.y + dy, 3)) { sx = e.x + dx + 0.5; sy = e.y + dy + 0.5; found = true; }
      }
    }
    placeModel(sx, sy);
    frameMap(); playerView();
    toast(`Mapa "${map.title || file.name}" carregado. Clique no piso para reposicionar o modelo.`, 'ok');
  } catch (e) { console.error(e); toast('Falha ao abrir o mapa: ' + e.message); }
  finally { setBusy(null); }
}
function floorAt(x, y) {
  const m = mp.map; if (!m) return 0;
  const k = Math.max(0, Math.min(m.ssize - 1, Math.floor(y))) * m.ssize + Math.max(0, Math.min(m.ssize - 1, Math.floor(x)));
  return m.floor[k];
}
function buildMapModel() {
  for (const c of [...mp.model.children]) { mp.model.remove(c); c.material.dispose(); }
  if (!state.model) return;
  const texs = texturesForBaker();
  state.model.sets.forEach((s, i) => {
    const out = baker.outputs[i];
    const mat = new THREE.MeshBasicMaterial({ map: out ? out.rt.texture : (texs[i]?.base || null), side: THREE.DoubleSide });
    mat.fog = true;
    mp.model.add(new THREE.Mesh(s.geometry, mat));
  });
  updateMapModel();
}
function updateMapModel() {
  if (!state.model || !mp.place) return;
  const b = state.model.bounds, size = b.box.getSize(new THREE.Vector3());
  const k = mp.size / Math.max(size.x, size.y, size.z, 1e-6);
  const [x, y] = mp.place;
  mp.model.scale.setScalar(k);
  mp.model.rotation.set(0, THREE.MathUtils.degToRad(mp.rot), 0);
  // base do modelo no chão, centro no ponto clicado
  const c = b.center;
  mp.model.position.set(0, 0, 0);
  mp.model.updateMatrixWorld(true);
  const off = new THREE.Vector3(c.x, b.box.min.y, c.z).applyMatrix4(mp.model.matrixWorld);
  mp.model.position.set(x - off.x, floorAt(x, y) + mp.elev - off.y, y - off.z);
  const L = lightAtPoint(mp.map, mp.light, x, y);
  const f = mp.useLight ? L : [1, 1, 1];
  for (const m of mp.model.children) m.material.color.setRGB(f[0], f[1], f[2]);
  $('#mapLightSw').style.background = `rgb(${Math.min(255, L[0] * 127.5) | 0},${Math.min(255, L[1] * 127.5) | 0},${Math.min(255, L[2] * 127.5) | 0})`;
  $('#mapLightTxt').textContent = `${Math.round((L[0] + L[1] + L[2]) / 3 * 100)}% (vermelho ${Math.round(L[0] * 100)} · verde ${Math.round(L[1] * 100)} · azul ${Math.round(L[2] * 100)})`;
}
function placeModel(x, y) { mp.place = [x, y]; buildMapModel(); }
function setFog(on) { mp.scene.fog.near = on ? mp.fog * 0.4 : 5000; mp.scene.fog.far = on ? mp.fog : 6000; }
function frameMap() {
  const m = mp.map; if (!m) return;
  setFog(false);
  view.controls.target.set(m.ssize / 2, 0, m.ssize / 2);
  view.camera.position.set(m.ssize / 2 + m.ssize * 0.25, m.ssize * 0.55, m.ssize / 2 + m.ssize * 0.55);
  view.controls.update();
}
function playerView() {
  if (!mp.place) return;
  setFog(true);
  const [x, y] = mp.place, fl = floorAt(x, y);
  const tgt = new THREE.Vector3(x, fl + Math.min(mp.size * 0.5, 4), y);
  let dir = view.camera.position.clone().sub(view.controls.target); dir.y = 0;
  if (dir.lengthSq() < 1e-6) dir.set(1, 0, 1);
  dir.normalize();
  const dist = Math.max(6, mp.size * 2.2);
  // procura uma direção sem parede entre o olho e o modelo
  const m = mp.map, clear = d => {
    for (let t = 1; t <= dist; t += 0.5) {
      const px = Math.floor(x + d.x * t), py = Math.floor(y + d.z * t);
      if (px < 0 || py < 0 || px >= m.ssize || py >= m.ssize) return false;
      const k = py * m.ssize + px;
      if (m.type[k] === 0 || m.type[k] === 1 || m.floor[k] > fl + 3 || m.ceil[k] < fl + 5) return false;
    }
    return true;
  };
  for (let i = 0; i < 16; i++) {
    const a = Math.atan2(dir.z, dir.x) + (i % 2 ? 1 : -1) * Math.ceil(i / 2) * Math.PI / 8;
    const d = new THREE.Vector3(Math.cos(a), 0, Math.sin(a));
    if (clear(d)) { dir = d; break; }
  }
  const eye = tgt.clone().addScaledVector(dir, dist); eye.y = fl + 4.5;
  view.camera.position.copy(eye); view.controls.target.copy(tgt); view.controls.update();
}
function orbitModel() {
  if (!mp.place) return;
  setFog(true);
  const [x, y] = mp.place, fl = floorAt(x, y);
  view.controls.target.set(x, fl + mp.size * 0.4, y);
  view.camera.position.set(x + mp.size * 2, fl + mp.size * 1.6, y + mp.size * 2.4);
  view.controls.update();
}
mount($('#mapCtl'), [
  slider(null, 'Tamanho', 0.5, 40, 0.1, v => v.toFixed(1) + ' cubos', { get: () => mp.size, set: v => { mp.size = v; updateMapModel(); }, kind: 'view', tip: 'Maior medida do modelo, em cubos do AC (o jogador tem ~5 de altura)' }),
  slider(null, 'Girar', 0, 360, 1, deg, { get: () => mp.rot, set: v => { mp.rot = v; updateMapModel(); }, kind: 'view' }),
  slider(null, 'Altura', -8, 16, 0.1, v => v.toFixed(1), { get: () => mp.elev, set: v => { mp.elev = v; updateMapModel(); }, kind: 'view', tip: 'Elevação acima do chão (como o attr3 do mapmodel)' }),
  toggle(null, 'Luz do mapa no modelo', { get: () => mp.useLight, set: v => { mp.useLight = v; updateMapModel(); }, kind: 'view', tip: 'O AC multiplica a textura do modelo pela luz do lugar' }),
]);
mount($('#mapEnvCtl'), [
  slider(null, 'Névoa', 40, 600, 5, v => v + ' cubos', { get: () => mp.fog, set: v => { mp.fog = v; setFog(true); }, kind: 'view' }),
  color(null, 'Cor do céu', { get: () => mp.sky, set: v => { mp.sky = v; mp.scene.background.set(v); mp.scene.fog.color.set(v); }, kind: 'view' }),
  toggle(null, 'Mostrar as luzes', { get: () => mp.showLights, set: v => { mp.showLights = v; mp.lightDots.visible = v; }, kind: 'view' }),
]);
$('#fileMap').addEventListener('change', e => { const f = e.target.files[0]; if (f) openMap(f); e.target.value = ''; });
{ const d = $('#dropMap');
  d.addEventListener('dragover', ev => { ev.preventDefault(); ev.stopPropagation(); d.classList.add('over'); });
  d.addEventListener('dragleave', () => d.classList.remove('over'));
  d.addEventListener('drop', ev => { ev.preventDefault(); ev.stopPropagation(); d.classList.remove('over'); hideVeil(); const f = ev.dataTransfer.files[0]; if (f) openMap(f); }); }
$('#mapPanel').addEventListener('click', e => {
  const b = e.target.closest('[data-map]'); if (!b) return;
  ({ player: playerView, orbit: orbitModel, frame: frameMap })[b.dataset.map]?.();
});
// clique no chão (sem arrastar) muda o modelo de lugar
{
  let down = null;
  const rc = new THREE.Raycaster();
  view.canvas.addEventListener('pointerdown', e => { if (view.mapActive && e.button === 0) down = [e.clientX, e.clientY]; });
  view.canvas.addEventListener('pointerup', e => {
    if (!view.mapActive || !down || !mp.mesh) return;
    const moved = Math.hypot(e.clientX - down[0], e.clientY - down[1]); down = null;
    if (moved > 4) return;
    const r = view.canvas.getBoundingClientRect();
    rc.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), view.camera);
    const hit = rc.intersectObject(mp.mesh, false)[0];
    if (hit && hit.face && hit.face.normal.y > 0.5) { placeModel(hit.point.x, hit.point.z); orbitModel(); }
    else if (hit) toast('Clique no piso (superfície superior).');
  });
}
let savedCam = null;
function enterMap(on) {
  view.mapActive = on;
  if (on) {
    savedCam = { p: view.camera.position.clone(), t: view.controls.target.clone(), near: view.camera.near, far: view.camera.far };
    view.camera.near = 0.05; view.camera.far = 3000; view.camera.updateProjectionMatrix();
    buildMapModel();
    if (mp.map) { if (mp.place) orbitModel(); else frameMap(); }
  } else if (savedCam) {
    view.camera.position.copy(savedCam.p); view.controls.target.copy(savedCam.t);
    view.camera.near = savedCam.near; view.camera.far = savedCam.far; view.camera.updateProjectionMatrix(); view.controls.update();
  }
}

// ---------------- editor de UV ----------------
const uv = new UVEditor({
  view, canvas: $('#uv2d'), toast,
  getTexSize: () => S.output.res || 1024,
  getUnderlay: () => { const t = texturesForBaker()[0]; return t?.base?.image || null; },
  onChange: () => { $('#uvWarn').hidden = !uv.dirty; },
});
let uvSource = null;
const uvState = { prjAxis: 'auto', join: 3, angle: 66, cylinders: true, importance: 2, margin: 4, rotate: true, keep: true, placement: 'floor', wall: false, autoMirror: true, minPx: 6 };
async function loadUVMesh() {
  const f = state.modelFile; if (!f) return false;
  if (uvSource === f && uv.mesh) return true;
  setBusy('Preparando a malha para a UV…');
  try {
    let mesh;
    if (/\.obj$/i.test(f.name)) {
      mesh = UVMesh.fromOBJ(await f.text()); mesh.wrapTiles();
      if (state.upAxis === 'z') { for (const p of mesh.pos) { const y = p[1]; p[1] = p[2]; p[2] = -y; } mesh.faces.forEach(fc => fc.n = fc.n.map(n => n && [n[0], n[2], -n[1]])); }
    } else mesh = UVMesh.fromObject3D(await loadRoot(f), state.upAxis);
    uv.load(mesh); uvSource = f;
    return true;
  } catch (e) { console.error(e); toast('Falha ao preparar a malha: ' + e.message); return false; }
  finally { setBusy(null); }
}
async function setWorkspace(ws) {
  const cur = $('#app').classList.contains('uvmode') ? 'uv' : $('#app').classList.contains('mapmode') ? 'map' : $('#app').classList.contains('rtmode') ? 'retopo' : 'bake';
  if (ws === cur) return;
  if (ws !== 'bake' && ws !== 'retopo' && !state.model) { toast('Carregue um modelo primeiro.'); return; }
  if (ws === 'retopo') { if (prog.active) stopBake(); if (!rt.bvh) rtPickDefaultRef(); }
  if (cur === 'uv' && uv.dirty && !confirm('A UV mudou e ainda não foi usada no bake. Sair mesmo assim? (Use "Usar esta UV" para aplicar.)')) return;
  if (ws === 'uv') {
    if (!(await loadUVMesh())) return;
    if (prog.active) stopBake();
  }
  if (ws !== 'bake') { setPaint(false); view.selectLight(-1); }
  const isUV = ws === 'uv', isMap = ws === 'map', isRT = ws === 'retopo';
  $('#app').classList.toggle('rtmode', isRT); $('#rtPanel').hidden = !isRT;
  $('#app').classList.toggle('uvmode', isUV);
  $('#app').classList.toggle('mapmode', isMap);
  $('#uvPanel').hidden = !isUV; $('#uv2d').hidden = !isUV; $('#uvLabels').hidden = !isUV;
  $('#mapPanel').hidden = !isMap;
  $('#ws').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === ws));
  view.gizmos.visible = ws === 'bake' && $('#chkGizmos').checked;
  view.grid.visible = ws === 'bake' && $('#chkGrid').checked;
  uv.setActive(isUV); rt.setActive(isRT);
  if (!isUV && !isRT && !isMap) view.modelGroup.visible = true;
  if (cur === 'map' || isMap) enterMap(isMap);
  requestAnimationFrame(() => { view.resize(); uv.resize(); });
  if (ws === 'bake' && view.mode === 'flat') view.setMode('baked');
}
$('#ws').addEventListener('click', e => { const b = e.target.closest('button'); if (b) setWorkspace(b.dataset.v); });

// controles do painel de UV
const uvRows = [
  slider(null, 'Ângulo de costura', 20, 89, 1, deg, { get: () => uvState.angle, set: v => uvState.angle = v, kind: 'view', tip: 'Arestas com dobra acima deste ângulo viram costura' }),
  toggle(null, 'Detectar cilindros', { get: () => uvState.cylinders, set: v => uvState.cylinders = v, kind: 'view', tip: 'Identifica canos e cilindros e os abre como um único retângulo, com a costura no lado menos visível' }),
  slider(null, 'Mesclar ilhas', 0, 10, 1, v => v == 0 ? 'desligado' : v <= 3 ? 'baixo' : v <= 6 ? 'médio' : 'alto', { get: () => uvState.join, set: v => { uvState.join = v; uv.maxStretch = v ? 1.03 + v * 0.035 : 0; }, kind: 'view', tip: 'Alto: menos ilhas e costuras, com distorção moderada. Baixo: ilhas menores com distorção mínima.' }),
];
uv.maxStretch = 1.03 + uvState.join * 0.035;
uvRows.forEach(r => $('#uvSmartCtl').appendChild(r));
[
  seg(null, 'Posição no jogo', [['floor', 'Piso'], ['eye', 'Altura do olho'], ['high', 'Elevado'], ['fps', 'Arma (1ª pessoa)']], { get: () => uvState.placement, set: v => { uvState.placement = v; uv.vis = null; if (uv.show === 'visibility') uv.refresh(); }, kind: 'view', tip: 'Ponto de vista predominante do jogador. Arma (1ª pessoa): posicione a câmera do 3D como na tela do jogo; as áreas visíveis recebem mais resolução e as costuras vão para o lado oculto.' }),
  toggle(null, 'Junto à parede', { get: () => uvState.wall, set: v => { uvState.wall = v; uv.vis = null; if (uv.show === 'visibility') uv.refresh(); }, kind: 'view', tip: 'Somente a frente fica visível. A frente é definida pela direção atual da câmera do 3D.' }),
  toggle(null, 'Espelhamento automático', { get: () => uvState.autoMirror, set: v => { uvState.autoMirror = v; uv.autoMirror = v; }, kind: 'view', tip: 'Com simetria de 95% ou mais, as duas metades passam a compartilhar a mesma área da UV após o unwrap (resolução efetiva dobrada).' }),
  slider(null, 'Ilha mínima', 0, 16, 1, v => v ? v + ' px' : 'desligado', { get: () => uvState.minPx, set: v => { uvState.minPx = v; uv.minPx = v; }, kind: 'view', tip: 'Tamanho mínimo, em pixels, para ilhas pequenas (parafusos, rebites) continuarem legíveis.' }),
].forEach(r => $('#uvHideCtl').appendChild(r));
uv.autoMirror = uvState.autoMirror; uv.minPx = uvState.minPx;
$('#uvProjCtl').appendChild(seg(null, 'Eixo', [['auto', 'Auto'], ['x', 'X'], ['y', 'Y'], ['z', 'Z']], { get: () => uvState.prjAxis, set: v => uvState.prjAxis = v, kind: 'view', tip: 'Auto: normal média (planar), eixo do cilindro detectado pelas normais, ou Y (esférica)' }));
function visOpts() {
  let front = null;
  const d = view.camera.position.clone().sub(view.controls.target);
  if (uvState.placement === 'fps') front = [d.x, d.y, d.z];
  else if (uvState.wall) front = [d.x, 0, d.z];
  return { placement: uvState.placement, front };
}
const packRows = [
  slider(null, 'Peso de texel', 0.25, 4, 0.25, v => v + '×', { get: () => uvState.importance, set: v => uvState.importance = v, kind: 'view', tip: 'Multiplicador de densidade para as partes mais visíveis: 2× = o dobro de pixels por metro' }),
  slider(null, 'Margem', 0, 32, 1, px, { get: () => uvState.margin, set: v => { uvState.margin = v; uv.marginPx = v; }, kind: 'view', tip: 'Espaçamento entre ilhas, em pixels da textura' }),
  toggle(null, 'Permitir rotação', { get: () => uvState.rotate, set: v => { uvState.rotate = v; uv.allowRotate = v; }, kind: 'view' }),
  toggle(null, 'Manter densidade', { get: () => uvState.keep, set: v => { uvState.keep = v; uv.keepDensity = v; }, kind: 'view', tip: 'Mesma densidade de texel em todas as ilhas, multiplicada pelo peso' }),
];
packRows.forEach(r => $('#uvPackCtl').appendChild(r));
uv.marginPx = uvState.margin; uv.allowRotate = uvState.rotate; uv.keepDensity = uvState.keep;
function hideDir() {
  // costura do cilindro vai para o lado oposto ao da câmera
  const c = view.camera.position.clone().sub(view.controls.target).normalize().negate();
  return [c.x, c.y, c.z];
}
const UV_ACTIONS = {
  tube: () => uv.tubeSel(), optimize: () => uv.optimize('optimize'), relax: () => uv.optimize('relax'),
  prjPlanar: () => uv.projectSel('planar', uvState.prjAxis), prjView: () => uv.projectSel('view'), prjBox: () => uv.projectSel('box'),
  prjCyl: () => uv.projectSel('cylinder', uvState.prjAxis), prjSph: () => uv.projectSel('sphere', uvState.prjAxis),
  copyUV: () => uv.copyUV(), pasteUV: () => uv.pasteUVSel(false), pasteAll: () => uv.pasteUVSel(true),
  all: () => uv.selectAll(), none: () => uv.selectNone(), loop: () => uv.selectLoop(), seams: () => uv.selectSeams(),
  cut: () => uv.markSeams(true), uncut: () => uv.markSeams(false), weld: () => uv.weld(), auto: () => uv.autoSeams(uvState.angle),
  smart: () => { uv.lastAngle = uvState.angle; const big = (uv.mesh?.faces.length || 0) > 8000; if (big) setBusy('Gerando unwrap…'); setTimeout(() => { try { uv.smart(uvState.angle, uvState.cylinders ? hideDir() : null); } finally { if (big) setBusy(null); } }, big ? 30 : 0); },
  hidden: () => { uv.lastAngle = uvState.angle; setBusy('Calculando visibilidade…'); setTimeout(() => { try { uv.hiddenUnwrap(uvState.angle, visOpts(), uvState.cylinders); } finally { setBusy(null); } }, 30); },
  fixall: () => uv.fixAll(),
  symfind: () => showSym(uv.detectMirror()),
  mirror: () => { uv.sym || showSym(uv.detectMirror()); uv.mirror(1); },
  mirror2: () => { uv.sym || showSym(uv.detectMirror()); uv.mirror(-1); },
  unmirror: () => uv.unmirror(),
  unwrap: () => uv.unwrap(false), unwrapAll: () => uv.unwrap(true), rectify: () => uv.rectifySel(), quads: () => uv.trisToQuads(),
  'rot90': () => uv.rotate(-90), 'rot-90': () => uv.rotate(90), straight: () => uv.straighten(), flipu: () => uv.flip('u'), flipv: () => uv.flip('v'),
  bigger: () => uv.scaleSel(1.1), smaller: () => uv.scaleSel(1 / 1.1),
  imp: () => uv.setImportance(uvState.importance), equal: () => uv.equalize(), pack: () => uv.packAll(),
  undo: () => uv.undoStep(-1), redo: () => uv.undoStep(1),
  obj: () => { if (!uv.mesh) return; saveBlob(new Blob([uv.mesh.toOBJ(proj.name)], { type: 'text/plain' }), (state.modelFile?.name.replace(/\.[^.]+$/, '').replace(/_uv$/, '') || 'modelo') + '_uv.obj'); },
};
$('#uvPanel').addEventListener('click', e => {
  const b = e.target.closest('[data-uv]'); if (!b) return;
  if (!uv.mesh) return toast('Carregue um modelo primeiro.');
  const a = b.dataset.uv;
  if (a === 'smart' && !uvState.cylinders) return uv.smart(uvState.angle, null);
  UV_ACTIONS[a]?.();
});
// o "smart" sem cilindros usa hideDir nulo; o editor trata
$('#uvMode').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; setUVMode(b.dataset.v); });
function setUVMode(v) { uv.mode = v; $('#uvMode').querySelectorAll('button').forEach(x => x.classList.toggle('on', x.dataset.v === v)); uv.hoverEdge = -1; uv.refresh(); }
$('#uvShow').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; uv.show = b.dataset.v; $('#uvShow').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b)); uv.refresh(); });
$('#uvTex').addEventListener('change', e => { uv.showTex = e.target.checked; uv.draw(); });
function showSym(s) {
  const el = $('#uvSym'); el.hidden = false;
  if (!s) { el.textContent = 'Sem malha.'; return; }
  const ok = s.score >= 0.6;
  el.innerHTML = `${ok ? '✓' : '✗'} Simetria no eixo <b>${'XYZ'[s.axis]}</b>: <b>${Math.round(s.score * 100)}%</b> dos vértices com correspondente${(s.rel ?? 0) > 1e-3 ? ` (aproximada, folga de ${(s.rel * 100).toFixed(1)}% do tamanho: lados parecidos, não idênticos; o espelhamento só usa faces com par exato)` : ''}.${ok ? '' : '<span class="warn">Simetria insuficiente para espelhamento.</span>'}`;
  return s;
}
uv.onModeChange = v => setUVMode(v);
uv.onProblems = list => {
  const box = $('#uvProblems'); box.innerHTML = '';
  const errs = list.filter(p => p.sev === 'erro').length; list = list.slice().sort((a, b) => ({ erro: 0, aviso: 1, info: 2 }[a.sev] - { erro: 0, aviso: 1, info: 2 }[b.sev]));
  const pc = $('#uvProbCount'); pc.textContent = list.length ? `${list.length} (${errs} erro${errs === 1 ? '' : 's'})` : 'OK'; pc.className = 'pcount ' + (errs ? 'bad' : list.length ? '' : 'ok');
  if (!list.length) { box.innerHTML = '<div class="prob ok"><b>✓ Nenhum problema</b><small>Sem ilhas fora do espaço 0–1, sobrepostas, invertidas, dobradas ou abaixo do tamanho mínimo.</small></div>'; return; }
  for (const p of list) {
    const d = document.createElement('div'); d.className = 'prob ' + p.sev;
    const n = p.edges ? p.edges.length + ' arestas' : p.islands?.length ? p.islands.length + ' ilha(s)' : '';
    d.innerHTML = `<b>${p.sev === 'erro' ? '⛔' : p.sev === 'info' ? 'ℹ' : '⚠'} ${esc(p.title)}${n ? ` · ${n}` : ''}</b><small>${esc(p.desc)}</small><div class="pb">${(p.islands?.length || p.edges || p.faces) ? '<button class="show">Localizar</button>' : ''}<button class="fix">${p.fix === 'unstack' ? 'Separar' : 'Corrigir'}</button></div>`;
    d.querySelector('.show')?.addEventListener('click', () => uv.showProblem(p));
    d.querySelector('.fix').addEventListener('click', () => { if (p.fix === 'hide') UV_ACTIONS.hidden(); else uv.fixProblem(p); });
    box.appendChild(d);
  }
};
uv.onStats = st => {
  if (!st) return;
  const pc = v => (v * 100).toFixed(1) + '%';
  $('#uvStats').innerHTML = `<span>Ilhas: <b>${st.islands}</b></span><span>Faces: <b>${st.faces}</b> (${st.quads} quads)</span>
    <span>Costuras: <b>${st.seams}</b></span><span>Aproveitamento: <b>${pc(st.coverage)}</b></span>
    <span>Densidade de texel: <b>${Math.round(st.density)} px/m</b></span><span class="${st.spread > 1.15 ? 'bad' : ''}">Variação: <b>${st.spread.toFixed(2)}×</b></span>
    <span class="${st.inside ? '' : 'bad'}">${st.inside ? 'Tudo no espaço 0–1' : '⚠ Ilhas fora do espaço 0–1'}</span><span class="${st.flipped ? 'bad' : ''}">${st.flipped ? `⚠ ${st.flipped} faces invertidas` : 'Nenhuma face invertida'}</span>
    <span>Seleção: <b>${st.selEdges ? st.selEdges + ' arestas' : st.selFaces ? st.selFaces + ' faces' : '—'}</b></span><span>Ilhas sel.: <b>${st.selIslands}</b></span>
    ${st.followers ? `<span>Espelhadas: <b>${st.followers} faces</b></span>` : ''}${st.seamVis ? `<span title="Comprimento de costura ponderado pela visibilidade (menor é melhor)">Costura visível: <b>${st.seamVis.visLen.toFixed(1)}</b> de ${st.seamVis.len.toFixed(1)}</span><span class="${st.seamVis.high ? 'bad' : ''}">Expostas: <b>${st.seamVis.high} arestas</b></span>` : ''}`;
};
$('#uvApply').addEventListener('click', async () => {
  if (!uv.mesh) return;
  const base = (state.modelFile?.name.replace(/\.[^.]+$/, '').replace(/_uv$/, '') || 'modelo');
  const file = new File([uv.mesh.toOBJ(base)], base + '_uv.obj', { type: 'text/plain' });
  state.upAxis = 'y'; $('#segUp').querySelectorAll('button').forEach(x => x.classList.toggle('on', x.dataset.v === 'y'));
  const keep = uv.mesh;
  await openModel(file);
  uvSource = state.modelFile; uv.mesh = keep; uv.dirty = false; $('#uvWarn').hidden = false;
  uv.setActive(true);
  toast('UV aplicada: o bake agora usa a UV nova. Baixe o OBJ para pintar no Painter.', 'ok');
});

// vistas
function setMode(m) {
  view.setMode(m);
  $('#tabs').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === m));
  $('#wrapUV').hidden = m !== 'flat';
  $('#splitter').hidden = m !== 'compare';
  $('#viewHint').textContent = m === 'flat' ? 'Arraste para mover · roda para zoom' : m === 'compare' ? 'Arraste a linha vermelha para comparar' : 'Arraste para girar · roda para zoom · botão direito para mover';
  view.gizmos.visible = m !== 'flat' && $('#chkGizmos').checked;
  view.tcHelper.visible = view.gizmos.visible && !!view.tc.object;
  if (m === 'flat' || m === 'pbr') setPaint(false);
}
$('#tabs').addEventListener('click', e => { const b = e.target.closest('button'); if (b) setMode(b.dataset.v); });
$('#chkGizmos').addEventListener('change', e => { view.gizmos.visible = e.target.checked && view.mode !== 'flat'; view.tcHelper.visible = view.gizmos.visible && !!view.tc.object; if (!e.target.checked) view.selectLight(-1); });
$('#chkGrid').addEventListener('change', e => { view.grid.visible = e.target.checked; });
$('#chkUV').addEventListener('change', e => { view.uvLines.visible = e.target.checked; });
const acl = $('#acLight');
acl.addEventListener('input', () => { view.acLight = +acl.value; $('#acLightOut').textContent = Math.round(acl.value * 100) + '%'; pct(acl); view.refreshMaterials(); });
pct(acl);

window.addEventListener('keydown', e => {
  if (e.target.closest('input,select,textarea') && e.target.type !== 'range' && e.target.type !== 'checkbox') return;
  if ($('#app').classList.contains('rtmode')) {
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && (k === 'z' || k === 'y')) { e.preventDefault(); rt.undoStep(k === 'y' || e.shiftKey ? 1 : -1); return; }
    if (e.ctrlKey || e.metaKey || e.altKey || document.querySelector('dialog[open]')) return;
    const map = { q: () => setRtMode('draw'), e: () => setRtMode('ring'), d: () => setRtMode('stroke'), w: () => setRtMode('move'), r: () => setRtMode('relax'), f: () => rt.fillPending(), b: () => rt.markBorder(), n: () => rt.newChain(), g: () => rt.gridFillMarked(), enter: () => rt.mode === 'stroke' && rt.strokesToQuads(), escape: () => { rt.pending = []; rt.marked = []; rt.refresh(); } };
    if (map[k]) { e.preventDefault(); map[k](); }
    return;
  }
  if ($('#app').classList.contains('uvmode')) {
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && (k === 'z' || k === 'y')) { e.preventDefault(); uv.undoStep(k === 'y' || e.shiftKey ? 1 : -1); return; }
    if (e.ctrlKey || e.metaKey) { if (k === 's') { e.preventDefault(); saveProjectFile(); } return; }
    if (document.querySelector('dialog[open]')) return;
    const map = { '1': () => setUVMode('edge'), '2': () => setUVMode('face'), '3': () => setUVMode('island'), a: () => e.altKey ? uv.selectNone() : uv.selectAll(),
      c: () => uv.markSeams(!e.altKey), w: () => uv.weld(), l: () => uv.selectLoop(), u: () => UV_ACTIONS.smart(), p: () => uv.packAll(), r: () => uv.rotate(e.shiftKey ? 90 : -90), f: () => { uv.frame2D(); view.frame(); }, escape: () => uv.selectNone() };
    if (map[k] && uv.mesh) { e.preventDefault(); map[k](); }
    return;
  }
  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    const k = e.key.toLowerCase();
    if (k === 's') { e.preventDefault(); saveProjectFile(); }
    else if (k === 'o') { e.preventDefault(); pickProject(); }
    else if (k === 'z' && !e.shiftKey) { e.preventDefault(); undoStep(-1); }
    else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); undoStep(1); }
    return;
  }
  if (e.altKey) return;
  if (document.querySelector('dialog[open]')) return;
  const k = e.key.toLowerCase();
  if (k === 'b') startBake(true);
  else if (k === '1') setMode('baked');
  else if (k === '2') setMode('pbr');
  else if (k === '3') setMode('compare');
  else if (k === '4') setMode('flat');
  else if (k === 'p') setPaint(!view.paintOn);
  else if (k === 'f') view.frame();
  else if (k === 'escape') { view.selectLight(-1); setPaint(false); }
});

// ---------------- utilidades ----------------
function esc(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
let toastTimer = 0;
function toast(msg, kind = '') {
  const t = $('#toast'); t.textContent = msg; t.className = 'toast ' + kind; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 4200);
}
function setBusy(msg) {
  let ov = document.getElementById('busyOv');
  if (!ov) { ov = document.createElement('div'); ov.id = 'busyOv'; ov.innerHTML = '<div class="spin"></div><b></b><small>Malhas densas podem levar alguns segundos.</small>'; document.body.appendChild(ov); }
  ov.hidden = !msg; if (msg) ov.querySelector('b').textContent = msg;
  document.body.style.cursor = msg ? 'progress' : ''; if (msg) $('#barInfo').textContent = msg; else if (state.model) $('#barInfo').textContent = `${state.modelFile.name} · ${state.model.sets.map(s => s.name).join(', ')}`; else $('#barInfo').textContent = ''; }


// ---------- RETOPOLOGIA ----------
const rtState = { sharp: true, gridSpan: 0, ringCount: 12, bridgeSegs: 2, autoBridge: true, brushPx: 60, remeshFaces: 1500, levels: 1, symmetry: false, symAxis: 0, xray: false, method: 'field', adaptivity: 0.35, curveAlign: 1 };
const rt = new RetopoTool({ view, toast, onChange: st => rtStats(st) });
Object.assign(rt.opt, rtState);
const rtTips = {
  draw: 'Clique na superfície para criar pontos. <kbd>Shift</kbd>: mostra o quad entre os pontos/bordas em volta do cursor; <b>Shift+clique</b> cria. <kbd>Ctrl</kbd> sobre uma aresta: mostra o novo loop; <b>Ctrl+clique</b> insere; <b>Ctrl+arrastar</b> uma borda extruda uma fileira. <b>Arrastar uma aresta</b> desliza o loop; arrastar um vértice move (soltar sobre outro solda). <b>Ctrl+Shift+clique</b> apaga vértice, loop ou face. 4 cliques seguidos também formam um quad; <kbd>F</kbd> com 3 cria triângulo.',
  stroke: 'Desenhe <b>traços</b> sobre a superfície. Traços que se cruzam viram uma <b>grade de quads</b> nos cruzamentos; traços só paralelos viram fileiras ligadas (com os segmentos do loop). <kbd>Enter</kbd> gera os quads. <kbd>Alt</kbd>+arrastar orbita a câmera.',
  move: 'Pincel de mover: arraste para puxar os vértices dentro do círculo, com queda suave, mantendo na superfície. <kbd>Alt</kbd>+arrastar orbita a câmera.',
  ring: 'Arraste uma linha <b>atravessando</b> o braço, cano ou perna para gerar um loop em volta da seção. A <b>roda do mouse durante o arraste</b> define os segmentos. Com bridge automático, cada loop novo é conectado ao anterior. <kbd>Alt</kbd>+arrastar orbita a câmera.',
  relax: 'Pincel de relax: regulariza a distribuição dos quads mantendo os vértices na superfície. <kbd>Alt</kbd>+arrastar orbita a câmera.',
  density: 'Pincel de densidade do remesh guiado: pinte onde quer <b>mais polígonos</b> (laranja: rosto, mãos, articulações). <b>Shift</b>+pintar pede <b>menos</b> (azul). Depois clique em <b>Gerar remesh</b>. <kbd>Alt</kbd>+arrastar orbita a câmera.',
  guide: 'Curva-guia: desenhe linhas na superfície e os loops do remesh guiado seguem a direção delas (em volta do olho, ao longo do braço, contornando a boca). Depois clique em <b>Gerar remesh</b>. <kbd>Alt</kbd>+arrastar orbita a câmera.',
};
function setRtMode(m) {
  rt.mode = m; $('#rtMode').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === m));
  $('#rtTip').innerHTML = rtTips[m];
  $('#rtRingCtl').hidden = $('#rtRingBtns').hidden = m !== 'ring' && m !== 'stroke'; $('#rtBrushCtl').hidden = m !== 'relax' && m !== 'move' && m !== 'density';
  $('#rtGuideBtns').querySelectorAll('button').forEach(b => b.classList.toggle('on', (b.dataset.rt === 'modeDensity' && m === 'density') || (b.dataset.rt === 'modeGuide' && m === 'guide')));
  $('#rtStrokeBtns').hidden = m !== 'stroke';
  if (m === 'stroke') { $('#rtRingBtns').hidden = true; [...$('#rtRingCtl').children].forEach((r, i) => r.hidden = i !== 2); } else [...$('#rtRingCtl').children].forEach(r => r.hidden = false);
  rt.pending = []; rt.refresh();
}
$('#rtMode').addEventListener('click', e => { const b = e.target.closest('button'); if (b) setRtMode(b.dataset.v); });
const rtRingRows = [
  seg(null, 'Tipo de loop', [['slice', 'Corte'], ['project', 'Projetado']], { get: () => rt.opt.ringKind, set: v => { rt.opt.ringKind = v; }, kind: 'view', tip: 'Corte: plano atravessando braço, perna, pescoço, dedo. Projetado: elipse desenhada na tela e projetada na superfície (olhos, boca, narinas, orelhas) — loops concêntricos se ligam sozinhos.' }),
  slider(null, 'Achatamento', 0.15, 1, 0.05, v => Math.round(v * 100) + '%', { get: () => rt.opt.ellipseRatio, set: v => rt.opt.ellipseRatio = v, kind: 'view', tip: 'Altura da elipse projetada em relação à largura (Shift+roda durante o arraste).' }),
  slider(null, 'Segmentos do loop', 3, 48, 1, v => v, { get: () => rt.opt.ringCount, set: v => { rt.opt.ringCount = v; rt.redoLastRing(); }, kind: 'view', tip: 'Também ajustável com a roda do mouse durante o arraste. Alterar este valor refaz o último loop.' }),
  slider(null, 'Loops intermediários', 0, 16, 1, v => v, { get: () => rt.opt.bridgeSegs, set: v => { rt.opt.bridgeSegs = v; rt.redoLastRing(); }, kind: 'view', tip: 'Loops criados pelo bridge entre o loop novo e o anterior. Alterar este valor refaz o último bridge.' }),
  toggle(null, 'Bridge automático', { get: () => rt.opt.autoBridge, set: v => rt.opt.autoBridge = v, kind: 'view', tip: 'Conecta cada loop novo ao anterior com quads (mesmo número de segmentos).' }),
];
rtRingRows.forEach(r => $('#rtRingCtl').appendChild(r));
$('#rtTopoCtl').appendChild(slider(null, 'Grid Fill: divisões', 0, 16, 1, v => v ? v + ' × resto' : 'auto', { get: () => rt.opt.gridSpan, set: v => rt.opt.gridSpan = v, kind: 'view', tip: 'Quantos quads num dos lados do Grid Fill (o outro lado completa a borda). Auto: o mais quadrado possível.' }));
$('#rtBrushCtl').appendChild(slider(null, 'Raio do pincel', 15, 200, 1, v => v + ' px', { get: () => rt.opt.brushPx, set: v => rt.opt.brushPx = v, kind: 'view' }));
const rtRemeshTips = {
  field: 'Guiado pela forma: os loops seguem a curvatura (em volta de braço, perna, pescoço), a malha fica mais densa onde a forma tem detalhe e obedece às curvas-guia e à densidade pintada. Ideal para personagens e formas orgânicas.',
  grid: 'Grade: malha alinhada aos eixos principais, com quinas vivas exatas. Ideal para objetos duros (caixas, armas, peças mecânicas).',
};
const rtRemeshRows = [];
function rtRemeshSync() { const f = rt.opt.method !== 'grid'; $('#rtRemeshTip').textContent = rtRemeshTips[f ? 'field' : 'grid']; rtRemeshRows.forEach(([r, only]) => { if (only) r.hidden = only !== (f ? 'field' : 'grid'); }); $('#rtGuideBtns').hidden = !f; }
[
  [seg(null, 'Método', [['field', 'Guiado pela forma'], ['grid', 'Grade']], { get: () => rt.opt.method || 'field', set: v => { rt.opt.method = v; rtRemeshSync(); }, kind: 'view' })],
  [slider(null, 'Adaptação à forma', 0, 1, 0.05, v => v ? Math.round(v * 100) + '%' : 'uniforme', { get: () => rt.opt.adaptivity, set: v => rt.opt.adaptivity = v, kind: 'view', tip: 'Quanto a densidade acompanha a forma: mais polígonos onde a superfície curva (nariz, orelha, dedos, articulações) e menos nas áreas lisas. 0 = tamanho uniforme.' }), 'field'],
  [slider(null, 'Seguir curvatura', 0, 2, 0.1, v => v ? Math.round(v * 100) + '%' : 'não', { get: () => rt.opt.curveAlign, set: v => rt.opt.curveAlign = v, kind: 'view', tip: 'Quanto os loops se alinham com as direções de curvatura (anéis em volta de membros). 0 = só o campo mais liso.' }), 'field'],
].forEach(([r, only]) => { rtRemeshRows.push([r, only]); $('#rtRemeshCtl').appendChild(r); });
[
  slider(null, 'Quads (alvo)', 100, 12000, 50, v => v.toLocaleString('pt-BR'), { get: () => rt.opt.remeshFaces, set: v => rt.opt.remeshFaces = v, kind: 'view', tip: 'Quantidade aproximada de quads. Para o AssaultCube, 300 a 1.500 quads costumam ser suficientes.' }),
  toggle(null, 'Manter loops desenhados', { get: () => rt.opt.keepDrawn !== false, set: v => rt.opt.keepDrawn = v, kind: 'view', tip: 'O remesh preenche só o que ainda não foi desenhado (loops de olhos, boca, articulações) e costura as bordas.' }),
  toggle(null, 'Quinas vivas', { get: () => rt.opt.sharp, set: v => rt.opt.sharp = v, kind: 'view', tip: 'Arestas duras da referência (dobra acima de 40°). Grade: quinas e cantos ficam exatos, com vincos na subdivisão. Guiado pela forma: os loops correm ao longo das quinas.' }),
  [seg(null, 'Regularidade', [[0, 'Baixa'], [1, 'Média'], [2, 'Alta']], { get: () => rt.opt.levels, set: v => rt.opt.levels = +v, kind: 'view', tip: 'Média/Alta: gera uma base mais grossa e subdivide. Reduz polos (vértices com valência diferente de 4), com possível perda de detalhes finos.' }), 'grid'],
].forEach(x => { const [r, only] = Array.isArray(x) ? x : [x, null]; rtRemeshRows.push([r, only]); $('#rtRemeshCtl').appendChild(r); });
rtRemeshSync();
[
  toggle(null, 'Simetria', { get: () => rt.opt.symmetry, set: v => { rt.opt.symmetry = v; rt.refresh(); }, kind: 'view', tip: 'Modele apenas um lado: o outro é exibido em azul e gerado espelhado ao enviar ou exportar. Vértices próximos ao plano de simetria são fixados nele.' }),
  seg(null, 'Eixo', [[0, 'X'], [1, 'Y'], [2, 'Z']], { get: () => rt.opt.symAxis, set: v => { rt.opt.symAxis = +v; rt.refresh(); }, kind: 'view' }),
  toggle(null, 'Mostrar polos', { get: () => rt.opt.showPoles, set: v => { rt.opt.showPoles = v; rt.refresh(); }, kind: 'view', tip: 'Vértices com 3 arestas em azul e com 5 ou mais em laranja. Em topologia de animação, polos ficam fora das articulações e da boca/olhos.' }),
  toggle(null, 'Raio-X', { get: () => rt.opt.xray, set: v => { rt.opt.xray = v; rt.refresh(); }, kind: 'view', tip: 'Exibe e permite selecionar vértices do lado oculto.' }),
].forEach(r => $('#rtOptCtl').appendChild(r));
setRtMode('draw');

function rtStats(st) {
  const el = $('#rtStats'); if (!rt.bvh) { el.textContent = 'Defina a malha de referência.'; return; }
  const k = st.mirrored ? 2 : 1, tris = st.tris3 * k;
  el.innerHTML = `<span>Vértices: <b>${st.verts}</b></span><span>Quads: <b>${st.quads}</b>${st.tris ? ` · tri: <b>${st.tris}</b>` : ''}</span>
    <span class="${st.poles > st.verts * 0.15 ? 'bad' : ''}" title="Vértices internos com valência diferente de 4">Polos: <b>${st.poles}</b></span><span>Arestas de borda: <b>${st.open}</b></span>
    <span class="${tris > 4000 ? 'bad' : tris ? 'good' : ''}" title="Triângulos renderizados pelo jogo${st.mirrored ? ' (incluindo o lado espelhado)' : ''}">Triângulos: <b>${tris.toLocaleString('pt-BR')}</b> tri</span>${rt.pending.length ? `<span>Pendentes: <b>${rt.pending.length}/4</b></span>` : ''}`;
  rtRingRows.forEach(r => r.sync?.());
}
function rtRefInfo(name, m) { $('#rtRefInfo').innerHTML = `<b>${esc(name)}</b> · ${m.tris.toLocaleString('pt-BR')} triângulos`; }
function rtPickDefaultRef() {
  if (state.highModel) { rt.setReference(state.highModel, state.highFile); rtRefInfo(state.highFile.name + ' (high)', state.highModel); }
  else if (state.model) { rt.setReference(state.model, state.modelFile); rtRefInfo(state.modelFile.name, state.model); }
}
async function rtOpenRef(file) {
  setBusy(`Lendo ${file.name}…`);
  try { const m = await loadModelFile(file, { upAxis: state.upAxis, allowNoUV: true }); rt.setReference(m, file); rtRefInfo(file.name, m); if (!state.model) { view.bounds = m.bounds; view.frame(); } toast(`Referência: ${m.tris.toLocaleString('pt-BR')} triângulos.`, 'ok'); }
  catch (e) { console.error(e); toast('Falha ao abrir: ' + e.message); }
  finally { setBusy(null); }
}
$('#fileRtRef').addEventListener('change', e => { const f = e.target.files[0]; if (f) rtOpenRef(f); e.target.value = ''; });
const RT_ACTIONS = {
  refModel: () => { if (!state.model) return toast('Nenhum modelo carregado.'); rt.setReference(state.model, state.modelFile); rtRefInfo(state.modelFile.name, state.model); },
  refHigh: () => { if (!state.highModel) return toast('Nenhum high poly carregado (BAKE → 01 Modelo → High poly).'); rt.setReference(state.highModel, state.highFile); rtRefInfo(state.highFile.name + ' (high)', state.highModel); },
  refFile: () => $('#fileRtRef').click(),
  bridge: () => rt.bridgeLast(), cap: () => rt.capLast(), chain: () => rt.newChain(), gridfill: () => rt.gridFillMarked(), subdiv: () => rt.subdivide(), shrink: () => rt.shrinkwrap(),
  strokes: () => rt.strokesToQuads(), clearStrokes: () => rt.clearStrokes(),
  modeDensity: () => setRtMode(rt.mode === 'density' ? 'draw' : 'density'), modeGuide: () => setRtMode(rt.mode === 'guide' ? 'draw' : 'guide'), clearGuides: () => rt.clearGuides(),
  remesh: () => { if (!rt.bvh) return toast('Defina a malha de referência.'); setBusy('Gerando remesh…'); setTimeout(() => { try { rt.remesh(); } finally { setBusy(null); } }, 30); },
  relaxAll: () => rt.relaxAll(), clear: () => rt.clear(),
  undo: () => rt.undoStep(-1), redo: () => rt.undoStep(1),
  obj: () => { const st = rt.R.stats(); if (!st.faces) return toast('A malha está vazia.'); saveBlob(new Blob([rt.result().toOBJ(rtName())], { type: 'text/plain' }), rtName() + '.obj'); },
  apply: async () => {
    const R = rt.result(), st = R.stats(); if (!st.faces) return toast('A malha está vazia.');
    const refFile = rt.refFile, sameAsModel = refFile && state.modelFile === refFile;
    const file = new File([R.toOBJ(rtName())], rtName() + '.obj', { type: 'text/plain' });
    await openModel(file);
    // a referência vira o high poly do bake (detalhe e sombra vêm dela)
    if (refFile && (sameAsModel || refFile !== state.highFile)) await openHigh(refFile);
    toast('Retopologia definida como low poly e a referência como high poly. Próximo passo: revisar a UV e aplicar.', 'ok');
  },
};
function rtName() { const n = (rt.refFile?.name || 'modelo').replace(/\.[^.]+$/, ''); return n.replace(/_high$/i, '') + '_low'; }
$('#rtPanel').addEventListener('click', e => { const b = e.target.closest('[data-rt]'); if (b && RT_ACTIONS[b.dataset.rt]) RT_ACTIONS[b.dataset.rt](); });

// para testes automatizados
window.texbaked = { pbrBake, rt, rtState, setRtMode, mp, openMap, placeModel, playerView, openHigh, uv, setWorkspace, uvState, proj, buildProjectBytes, openProjectBytes, undoStep, addVersion, link, linkConnect, linkSaveAll, state, prog, get settings() { return S; }, set settings(v) { S = v; syncAll(); changed(); },
  baker, view, startBake, stopBake, runBake, loadDemo, setMode, setPaint, handleFiles, buildModel, QUALITY, ensureHdri, applyScene,
  idle: async () => { await new Promise(r => setTimeout(r, 300)); while (prog.active) await new Promise(r => setTimeout(r, 100)); } };
renderLights();
updateDownloads();
ensureHdri();
