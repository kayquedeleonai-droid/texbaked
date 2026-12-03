// TexBaked UV: editor (3D + 2D lado a lado).
import * as THREE from 'three';
import { UVMesh } from './mesh.js';
import { lscm, smartSeams, smartUnwrap, rectify, pack, equalizeDensity, texelDensity, islandBounds, islandAreas,
  minAreaRotate, rotateIsland, transformIsland, stitchEdge, faceStretch } from './unwrap.js';
import { optimizeIsland, relaxIsland, project, straightenTube, partsOf, pasteUV } from './tools.js';
import { faceVisibility, edgeVisibility, visibilityCharts, detectSymmetry, applyMirror, clearMirror, syncFollowers, syncFollowerCuts, isFollowerIsland, findProblems } from './analyze.js';

const GOLD = 0.61803398875;
export function islandColor(i, l = 0.55, s = 0.55) { return new THREE.Color().setHSL((i * GOLD + 0.03) % 1, s, l); }

export class UVEditor {
  constructor({ view, canvas, toast, getTexSize, getUnderlay, onApply, onChange }) {
    this.view = view; this.cv = canvas; this.ctx = canvas.getContext('2d');
    this.toast = toast; this.getTexSize = getTexSize; this.getUnderlay = getUnderlay; this.onApply = onApply; this.onChange = onChange;
    this.mesh = null;
    this.mode = 'edge';           // edge | face | island
    this.show = 'islands';        // islands | checker | stretch
    this.sel = { edges: new Set(), faces: new Set() };
    this.hoverEdge = -1;
    this.cam = { x: 0.5, y: 0.5, s: 400 };
    this.undo = []; this.redo = [];
    this.active = false;
    this.dirty = false;           // UV mudou e ainda não foi aplicada no bake

    // 3D
    this.group = new THREE.Group(); this.group.visible = false;
    view.scene.add(this.group);
    this.checker = makeChecker3D();
    this.mat3d = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
    this.mesh3d = new THREE.Mesh(new THREE.BufferGeometry(), this.mat3d);
    this.wire = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.35 }));
    this.seams3d = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0xff2a2a }));
    this.sel3d = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0xffe14d, depthTest: false, transparent: true }));
    this.sel3d.renderOrder = 5;
    this.selFaces3d = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ color: 0xffa21f, transparent: true, opacity: 0.45, side: THREE.DoubleSide, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 }));
    this.group.add(this.mesh3d, this.wire, this.seams3d, this.selFaces3d, this.sel3d);
    this.raycaster = new THREE.Raycaster();

    this._bind2D();
    view.canvas.addEventListener('pointerdown', e => this._down3D(e), true);
    new ResizeObserver(() => this.resize()).observe(canvas);
  }

  // ---------- abrir / aplicar ----------
  load(mesh) {
    this.mesh = mesh;
    this.sel.edges.clear(); this.sel.faces.clear();
    this.undo = []; this.redo = []; this.dirty = false;
    this.vis = null; this.sym = null;
    mesh.computeIslands();
    this.frame2D();
    this.refresh();
  }
  setActive(on) {
    this.active = on;
    this.group.visible = on;
    this.view.modelGroup.visible = !on;
    if (on) { this.resize(); this.refresh(); }
  }

  // ---------- desfazer ----------
  push(label) {
    this.undo.push({ s: this.mesh.snapshot(), label });
    if (this.undo.length > 80) this.undo.shift();
    this.redo = [];
  }
  undoStep(d) {
    const from = d < 0 ? this.undo : this.redo, to = d < 0 ? this.redo : this.undo;
    const st = from.pop(); if (!st) return this.toast(d < 0 ? 'Nada para desfazer.' : 'Nada para refazer.');
    to.push({ s: this.mesh.snapshot(), label: st.label });
    this.mesh.restore(st.s);
    this.changed(false);
    this.toast((d < 0 ? 'Desfeito: ' : 'Refeito: ') + st.label);
  }
  changed(record = true) {
    this.mesh.computeIslands();
    // seleção de faces continua valendo; arestas também (mesmos índices)
    this.dirty = true;
    this.refresh();
    this.onChange?.();
  }

  // ---------- operações ----------
  op(label, fn) {
    if (!this.mesh) return;
    this.push(label);
    const r = fn();
    if (syncFollowerCuts(this.mesh)) this.mesh.rebuildFromCuts();
    syncFollowers(this.mesh);
    this.changed();
    return r;
  }
  leaders(list) { return (list || this.mesh.computeIslands()).filter(i => !isFollowerIsland(this.mesh, i)); }
  selectedIslands() {
    const m = this.mesh; m.islands || m.computeIslands();
    const ids = new Set();
    for (const f of this.sel.faces) ids.add(m.faceIsland[f]);
    for (const ei of this.sel.edges) for (const [f] of m.edges[ei].faces) ids.add(m.faceIsland[f]);
    return [...ids].map(i => m.islands[i]);
  }
  targetIslands() { const s = this.selectedIslands(); return s.length ? s : this.mesh.islands; }

  markSeams(flag) {
    if (!this.sel.edges.size) return this.toast('Selecione arestas (modo Aresta) para ' + (flag ? 'marcar a costura.' : 'limpar a costura.'));
    this.op(flag ? 'Marcar costura' : 'Limpar costura', () => { for (const ei of this.sel.edges) if (this.mesh.edges[ei].faces.length > 1) this.mesh.edges[ei].cut = flag; });
  }
  // abre as ilhas tocadas pela seleção (ou tudo) com as costuras marcadas
  unwrap(all = false) {
    this.op('Unwrap', () => {
      const m = this.mesh;
      const before = all ? null : new Set(this.selectedIslands().flatMap(i => i.faces));
      m.rebuildFromCuts();
      const isl = m.computeIslands().filter(i => !before || i.faces.some(f => before.has(f)));
      for (const i of isl) lscm(m, i);
      pack(m, this.leaders(all || !before ? m.islands : isl), this.packOpts());
      this.toast(`Unwrap aplicado: ${isl.length} ilha(s).`);
    });
  }
  smart(angle, hideDir) {
    this.op('Unwrap automático', () => {
      const faceSet = this.sel.faces.size ? [...this.selectedIslands().flatMap(i => i.faces)] : null;
      clearMirror(this.mesh);
      const r = smartUnwrap(this.mesh, { angle, hideDir, faceSet, packOpts: this.packOpts(), merge: this.maxStretch !== 0, maxStretch: this.maxStretch || 1.12 });
      // ilha que saiu dobrada (junção de ombro/quadril em low poly): reabre na hora, sem esperar o "Corrigir"
      let fixed = 0;
      for (const p of this.checkProblems().filter(p => p.fix === 'unwrap')) { this.reopenIslands(p.islands); fixed += p.islands.length; }
      if (fixed) pack(this.mesh, this.leaders(), this.packOpts());
      const sym = faceSet ? null : detectSymmetry(this.mesh);
      this.toast(`Unwrap automático: ${this.mesh.computeIslands().length} ilhas, ${r.cylinders} cilindro(s) detectado(s)${r.rectified ? `, ${r.rectified} retificado(s)` : ''}${fixed ? `, ${fixed} ilha(s) dobrada(s) reaberta(s)` : ''}.${sym && sym.score >= 0.9 && !this.autoMirror ? ` Modelo ${Math.round(sym.score * 100)}% simétrico: "Espelhar" dobra a resolução efetiva.` : ''}`);
      this._symAfter = sym;
    });
    this.autoMirrorAfter();
  }
  autoSeams(angle) {
    this.op('Costuras por ângulo', () => { const n = smartSeams(this.mesh, angle, this.sel.faces.size ? [...this.selectedIslands().flatMap(i => i.faces)] : null); this.toast(`${n} regiões definidas. Execute o unwrap.`); });
  }
  // faces da seleção (faces marcadas, ou ilhas das arestas/ilhas selecionadas); vazio = tudo
  selFaces(allIfNone = true) {
    const m = this.mesh;
    if (this.mode === 'face' && this.sel.faces.size) return [...this.sel.faces];
    const isl = this.selectedIslands(); if (isl.length) return isl.flatMap(i => i.faces);
    return allIfNone ? m.faces.map((_, i) => i) : [];
  }
  // Optimize (ARAP) e Relax, ilha por ilha
  optimize(kind = 'optimize') {
    const m = this.mesh; m.computeIslands();
    const sel = this.selectedIslands(), isl = (sel.length ? sel : m.islands).filter(i => !isFollowerIsland(m, i));
    this.op(kind === 'optimize' ? 'Optimize' : 'Relax', () => {
      const before = isl.map(i => islandStretch(m, i));
      const after = isl.map((i, k) => {
        // guarda a UV; se piorar (ilha dobrada), recomeça do LSCM; se ainda piorar, volta
        const ts = [...new Set(i.faces.flatMap(f => m.faces[f].t))], keep = ts.map(t => m.uv[t].slice());
        const run = () => kind === 'optimize' ? optimizeIsland(m, i.faces) : relaxIsland(m, i.faces);
        run(); let s = islandStretch(m, i);
        if (s > before[k] * 1.001 && kind === 'optimize') {
          const b = islandBounds(m, i); lscm(m, i); const b2 = islandBounds(m, i), k2 = Math.max(b.w, b.h) / (Math.max(b2.w, b2.h) || 1);
          transformIsland(m, i, ([u, v]) => [b.x0 + (u - b2.x0) * k2, b.y0 + (v - b2.y0) * k2]);
          run(); s = islandStretch(m, i);
        }
        if (kind === 'optimize' && s > before[k] * 1.001) { ts.forEach((t, j) => { m.uv[t] = keep[j]; }); s = before[k]; }
        return s;
      });
      const avg = a => a.reduce((s, x) => s + x, 0) / (a.length || 1);
      this.toast(`${kind === 'optimize' ? 'Optimize' : 'Relax'}: ${isl.length} ilha(s). Distorção média ${avg(before).toFixed(3)} → ${avg(after).toFixed(3)} (1,000 = sem distorção).`);
    });
  }
  // projeções: planar, câmera, caixa, cilíndrica, esférica
  projectSel(type, axis = 'auto') {
    const faces = this.selFaces(true);
    const cam = this.view.camera, tgt = this.view.controls.target;
    const viewDir = [cam.position.x - tgt.x, cam.position.y - tgt.y, cam.position.z - tgt.z];
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(cam.quaternion);
    const names = { planar: 'planar', view: 'pela câmera', box: 'em caixa', cylinder: 'cilíndrica', sphere: 'esférica' };
    this.op('Projeção ' + names[type], () => {
      clearMirror(this.mesh);
      project(this.mesh, faces, type, { axis, viewDir, viewUp: [up.x, up.y, up.z] });
      const all = faces.length === this.mesh.faces.length;
      pack(this.mesh, this.leaders(), this.packOpts());
      this.toast(`Projeção ${names[type]} aplicada em ${all ? 'todo o modelo' : faces.length + ' faces'}.`);
    });
  }
  // tubo reto ao longo do caminho (cabos, mangueiras, canos curvos)
  tubeSel() {
    const faces = this.selFaces(false);
    if (!faces.length) return this.toast('Selecione as faces do tubo (sem as tampas).');
    let res;
    this.op('Endireitar tubo', () => {
      res = straightenTube(this.mesh, faces);
      if (res.ok) pack(this.mesh, this.leaders(), this.packOpts());
    });
    if (!res.ok) { this.undoStep(-1); this.redo.pop(); return this.toast(res.reason); }
    this.toast(`Tubo endireitado: ${res.length.toFixed(2)} × ${res.width.toFixed(2)} (comprimento × perímetro), ao longo de ${res.path} vértices.`);
  }
  // copiar / colar UV entre partes iguais (pedaços soltos da malha)
  copyUV() {
    const faces = this.selFaces(false);
    if (!faces.length) return this.toast('Selecione a peça de origem.');
    this.clip = partsOf(this.mesh, faces);
    this.toast(`UV copiada de ${this.clip.length} peça(s).`);
  }
  pasteUVSel(all = false) {
    if (!this.clip?.length) return this.toast('Copie a UV de uma peça primeiro.');
    const src = this.clip[0], srcSet = new Set(src);
    let targets = all ? partsOf(this.mesh).filter(p => p.length === src.length && !p.some(f => srcSet.has(f))) : partsOf(this.mesh, this.selFaces(false)).filter(p => !p.some(f => srcSet.has(f)));
    if (!targets.length) return this.toast(all ? 'Nenhuma peça com a mesma contagem de faces.' : 'Selecione as peças de destino.');
    let ok = 0, fail = 0;
    this.op(all ? 'Colar UV em peças iguais' : 'Colar UV', () => {
      for (const t of targets) pasteUV(this.mesh, src, t) ? ok++ : fail++;
      syncFollowers(this.mesh);
    });
    this.toast(ok ? `UV colada em ${ok} peça(s), sobreposta à origem (mesma área de textura)${fail ? `; ${fail} peça(s) com geometria diferente foram ignoradas` : ''}. "Remover espelhamento" desfaz o vínculo.` : 'Nenhuma peça compatível (a geometria precisa ser igual).');
  }
  rectifySel() {
    const isl = this.selectedIslands();
    if (!isl.length) return this.toast('Selecione a ilha a retificar (modo Ilha).');
    this.op('Retificar', () => {
      let ok = 0, msg = '';
      for (const i of isl) { const r = rectify(this.mesh, i); if (r.ok) ok++; else msg = r.reason; }
      if (ok) pack(this.mesh, this.leaders(), { ...this.packOpts(), normalize: true });
      this.toast(ok ? `${ok} ilha(s) retificada(s) com a proporção real.` : msg);
    });
  }
  weld() {
    const edges = [...this.sel.edges].filter(ei => this.mesh.edges[ei].faces.length > 1);
    if (!edges.length) return this.toast('Selecione uma aresta de costura (vermelha) para soldar as duas ilhas.');
    this.op('Soldar (weld)', () => { for (const ei of edges) stitchEdge(this.mesh, ei); this.toast(`Solda aplicada: ${edges.length} aresta(s).`); });
  }
  equalize() { this.op('Igualar densidade', () => { equalizeDensity(this.mesh, this.leaders(this.targetIslands()), { useImportance: true }); }); }
  packAll() { this.op('Empacotar', () => { pack(this.mesh, this.leaders(), this.packOpts()); }); }

  // ---------- costuras onde ninguém vê ----------
  computeVisibility(opts) {
    const t0 = performance.now();
    this.vis = faceVisibility(this.mesh, opts);
    this.visOpts = opts;
    return performance.now() - t0;
  }
  seamStats() {
    if (!this.vis || this.vis.length !== this.mesh.faces.length) return null;
    const m = this.mesh; let len = 0, visLen = 0, n = 0, high = 0;
    m.edges.forEach(e => {
      if (!e.cut || e.faces.length < 2) return;
      const a = m.pos[e.a], b = m.pos[e.b], l = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
      const v = edgeVisibility(m, this.vis, e);
      len += l; visLen += v * l; n++; if (v > 0.5) high++;
    });
    return { n, len, visLen, high, exposure: len ? visLen / len : 0 };
  }
  seamExposure() { return this.seamStats()?.exposure ?? null; }
  hiddenUnwrap(angle, opts, cylinders = true) {
    const ms = this.computeVisibility(opts);
    const before = this.seamStats();
    this.op('Unwrap por visibilidade', () => {
      const faceSet = this.sel.faces.size ? [...this.selectedIslands().flatMap(i => i.faces)] : null;
      if (opts.placement === 'fps') {
        // arma na mão: o que aparece na tela ganha mais pixels, o lado de baixo/de dentro ganha menos
        const fs = faceSet || this.mesh.faces.map((_, i) => i);
        for (const f of fs) { const v = this.vis[f]; this.mesh.importance[f] = v > 0.35 ? 2 : v > 0.12 ? 1.25 : v > 0.02 ? 0.75 : 0.4; }
      }
      clearMirror(this.mesh);
      const vis = this.vis;
      const r = smartUnwrap(this.mesh, { angle, cylinders, faceSet, faceVis: vis, edgeVis: e => edgeVisibility(this.mesh, vis, e), merge: this.maxStretch !== 0, maxStretch: this.maxStretch || 1.12, packOpts: this.packOpts() });
      const after = this.seamStats();
      const gain = before && before.visLen > 1e-6 && before.n ? Math.round((1 - after.visLen / before.visLen) * 100) : null;
      this.toast(`Unwrap por visibilidade: ${r.islands} ilhas, ${r.cylinders} cilindro(s).${gain != null ? ` Costura visível ${gain >= 0 ? gain + '% menor' : -gain + '% maior'} que a anterior.` : ''}${opts.placement === 'fps' ? ' Áreas visíveis em 1ª pessoa com até 2× de densidade.' : ''} (visibilidade: ${Math.round(ms)} ms)`);
      this._symAfter = faceSet ? null : detectSymmetry(this.mesh);
    });
    this.autoMirrorAfter();
  }

  // espelha sozinho quando o modelo é quase todo simétrico (vira outro passo no desfazer)
  autoMirrorAfter() {
    const sym = this._symAfter; this._symAfter = null;
    if (!this.autoMirror || !sym || sym.score < 0.95 || (sym.rel ?? 0) > 1e-3) return; // só automático em simetria exata (modelado espelhado)
    this.sym = sym; this.mirror(1, true);
  }
  // ---------- espelhar para economizar ----------
  detectMirror() {
    this.sym = detectSymmetry(this.mesh);
    return this.sym;
  }
  mirror(side = 1, auto = false) {
    const sym = this.sym || this.detectMirror();
    if (!sym || sym.score < 0.6) return this.toast(`Simetria insuficiente (melhor eixo: ${sym ? Math.round(sym.score * 100) : 0}% dos vértices).`);
    this.op('Espelhar UV', () => {
      const r = applyMirror(this.mesh, sym, side);
      if (r.aborted) return auto ? null : this.toast(`Os dois lados não têm a mesma topologia: só ${r.matched} de ${r.total} faces têm par espelhado. Nada foi alterado. Para espelhar a UV, faça a retopologia com Simetria ligada (o outro lado sai idêntico).`);
      const isl = this.mesh.computeIslands();
      // a metade que manda é reaberta só se a UV estiver ruim (sobreposta); senão só reorganiza
      pack(this.mesh, this.leaders(isl), this.packOpts());
      syncFollowers(this.mesh);
      const ax = 'XYZ'[sym.axis];
      this.toast(`Espelhamento no eixo ${ax}: ${r.followers} faces compartilham a UV da outra metade${r.crossing ? ` (${r.crossing} faces no plano de simetria mantidas)` : ''}. Detalhes assimétricos (textos, números) aparecerão invertidos.`);
    });
  }
  unmirror() {
    if (!this.mesh.follow?.size) return this.toast('Nenhum espelhamento ativo.');
    this.op('Remover espelhamento', () => {
      const fol = this.mesh.computeIslands().filter(i => isFollowerIsland(this.mesh, i));
      clearMirror(this.mesh);
      for (const i of fol) lscm(this.mesh, i);
      pack(this.mesh, this.mesh.computeIslands(), this.packOpts());
    });
  }

  // ---------- problemas ----------
  checkProblems() {
    if (!this.mesh) return [];
    this.problems = findProblems(this.mesh, { texSize: this.getTexSize(), marginPx: this.marginPx ?? 4, vis: this.vis });
    this.onProblems?.(this.problems);
    return this.problems;
  }
  showProblem(p) {
    this.sel.edges.clear(); this.sel.faces.clear();
    if (p.edges) { this.mode = 'edge'; p.edges.forEach(e => this.sel.edges.add(e)); }
    else { this.mode = 'face'; for (const i of p.islands || []) i.faces.forEach(f => this.sel.faces.add(f)); for (const f of p.faces || []) this.sel.faces.add(f); }
    this.onModeChange?.(this.mode);
    this.refresh(); this.onChange?.();
  }
  fixProblem(p) {
    const m = this.mesh;
    const label = { unstack: 'Separar sobrepostas', pack: 'Empacotar', flip: 'Corrigir orientação', unwrap: 'Refazer unwrap', equalize: 'Igualar densidade e empacotar', hide: 'Unwrap por visibilidade' }[p.fix];
    if (p.fix === 'hide') return this.hiddenUnwrap(this.lastAngle || 66, this.visOpts || { placement: 'floor' });
    this.op(label, () => {
      if (p.fix === 'flip') for (const i of p.islands) { const b = islandBounds(m, i), cx = (b.x0 + b.x1) / 2; transformIsland(m, i, ([u, v]) => [2 * cx - u, v]); }
      if (p.fix === 'unwrap') this.reopenIslands(p.islands);
      if (p.fix === 'equalize') equalizeDensity(m, this.leaders(), { useImportance: true });
      if (p.fix !== 'flip' || true) pack(m, this.leaders(), this.packOpts());
    });
  }
  // ilha dobrada ou sem área: reabrir igual dá no mesmo; corta pelo ângulo só dentro dela e abre de novo
  reopenIslands(islands) {
    const m = this.mesh, faces = islands.flatMap(i => i.faces);
    if (!faces.length) return;
    let n = 0;
    for (const isl of islands) { smartSeams(m, Math.min(this.lastAngle || 66, 45), isl.faces); n++; }
    if (!n) return;
    m.rebuildFromCuts();
    const set = new Set(faces);
    for (const isl of m.computeIslands()) if (isl.faces.some(f => set.has(f))) lscm(m, isl);
  }
  fixAll() {
    const ps = this.checkProblems().filter(p => p.fix !== 'hide' && p.sev !== 'info');
    if (!ps.length) return this.toast('Nenhum problema a corrigir.');
    this.op('Corrigir tudo', () => {
      const m = this.mesh;
      for (const p of ps) {
        if (p.fix === 'flip') for (const i of p.islands) { const b = islandBounds(m, i), cx = (b.x0 + b.x1) / 2; transformIsland(m, i, ([u, v]) => [2 * cx - u, v]); }
        if (p.fix === 'unwrap') this.reopenIslands(p.islands);
      }
      equalizeDensity(m, this.leaders(), { useImportance: true });
      pack(m, this.leaders(), this.packOpts());
    });
    const left = this.checkProblems().filter(p => p.sev === 'erro').length;
    this.toast(left ? `${left} problema(s) exigem ajuste manual.` : `Corrigido: ${ps.length} tipo(s) de problema.`);
  }
  rotate(deg) { this.op('Rotacionar', () => { for (const i of this.targetIslands()) rotateIsland(this.mesh, i, deg * Math.PI / 180); }); }
  straighten() { this.op('Alinhar', () => { for (const i of this.targetIslands()) minAreaRotate(this.mesh, i, false); }); }
  flip(axis) {
    this.op('Espelhar', () => {
      for (const i of this.targetIslands()) {
        const b = islandBounds(this.mesh, i), cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
        transformIsland(this.mesh, i, ([u, v]) => axis === 'u' ? [2 * cx - u, v] : [u, 2 * cy - v]);
      }
    });
  }
  scaleSel(f) {
    this.op('Escalar', () => { for (const i of this.targetIslands()) { const b = islandBounds(this.mesh, i), cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2; transformIsland(this.mesh, i, ([u, v]) => [cx + (u - cx) * f, cy + (v - cy) * f]); } });
  }
  setImportance(val) {
    const isl = this.selectedIslands();
    if (!isl.length) return this.toast('Selecione as ilhas que devem receber o peso de texel.');
    this.op('Peso de texel', () => { for (const i of isl) for (const f of i.faces) this.mesh.importance[f] = val; });
  }
  trisToQuads() { this.op('Triângulos → quads', () => { const n0 = this.mesh.faces.length; this.mesh.trisToQuads(); this.sel.edges.clear(); this.sel.faces.clear(); this.toast(`${n0 - this.mesh.faces.length} pares convertidos em quads.`); }); }
  packOpts() { const ts = this.getTexSize(); return { margin: (this.marginPx ?? 4) / ts, rotate: this.allowRotate ?? true, normalize: this.keepDensity ?? true, useImportance: true, texSize: ts, minPx: this.minPx ?? 6 }; }

  // seleção
  selectAll() { if (this.mode === 'edge') this.mesh.edges.forEach((_, i) => this.sel.edges.add(i)); else this.mesh.faces.forEach((_, i) => this.sel.faces.add(i)); this.refresh(); }
  selectNone() { this.sel.edges.clear(); this.sel.faces.clear(); this.refresh(); }
  selectSeams() { this.mode = 'edge'; this.sel.edges.clear(); this.mesh.edges.forEach((e, i) => { if (e.cut) this.sel.edges.add(i); }); this.refresh(); this.onChange?.(); }
  // laço de arestas (anda pelos quads, segue em vértices de 4 arestas)
  selectLoop() {
    const m = this.mesh; if (!this.sel.edges.size) return this.toast('Selecione uma aresta primeiro.');
    const vEdges = Array.from({ length: m.pos.length }, () => []);
    m.edges.forEach((e, i) => { vEdges[e.a].push(i); vEdges[e.b].push(i); });
    const shareFace = (x, y) => m.edges[x].faces.some(([f]) => m.edges[y].faces.some(([g]) => g === f));
    for (const start of [...this.sel.edges]) {
      for (const dirV of [m.edges[start].a, m.edges[start].b]) {
        let cur = start, v = dirV;
        for (let guard = 0; guard < 10000; guard++) {
          const inc = vEdges[v];
          if (inc.length !== 4) break;
          const next = inc.filter(x => x !== cur && !shareFace(x, cur));
          if (next.length !== 1 || this.sel.edges.has(next[0]) && next[0] !== start) { if (next.length === 1) this.sel.edges.add(next[0]); break; }
          if (next[0] === start) break;
          this.sel.edges.add(next[0]);
          cur = next[0]; const e = m.edges[cur]; v = e.a === v ? e.b : e.a;
        }
      }
    }
    this.refresh();
  }

  // ---------- desenho 3D ----------
  refresh() {
    if (!this.mesh) return;
    const m = this.mesh;
    if (!m.islands) m.computeIslands();
    const pos = [], col = [], uv = [];
    const triFace = [];
    const stretch = this.show === 'stretch' ? new Map(m.islands.flatMap(i => [...faceStretch(m, i)])) : null;
    m.faces.forEach((f, fi) => {
      let c;
      if (stretch) { const s = stretch.get(fi) ?? 0; c = s > 1.5 ? new THREE.Color(0xff00ff) : new THREE.Color().setHSL((1 - s) * 0.33, 0.9, 0.5); }
      else if (this.show === 'visibility' && this.vis) { const v = this.vis[fi]; c = new THREE.Color().setHSL(0.66 - v * 0.66, 0.85, 0.25 + v * 0.3); }
      else {
        const fl = m.follow?.get(fi);
        c = islandColor(m.faceIsland[fl ? fl.leader : fi], this.show === 'checker' ? 0.82 : (fl ? 0.32 : 0.55), this.show === 'checker' ? 0.35 : 0.55);
      }
      for (let i = 1; i + 1 < f.v.length; i++) {
        for (const k of [0, i, i + 1]) { pos.push(...m.pos[f.v[k]]); col.push(c.r, c.g, c.b); uv.push(...m.uv[f.t[k]]); }
        triFace.push(fi);
      }
    });
    this.triFace = triFace;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    this.mesh3d.geometry.dispose(); this.mesh3d.geometry = g;
    this.mat3d.map = this.show === 'checker' ? this.checker : null; this.mat3d.needsUpdate = true;
    const lines = (filter) => { const a = []; m.edges.forEach((e, i) => { if (filter(e, i)) a.push(...m.pos[e.a], ...m.pos[e.b]); }); return new THREE.Float32BufferAttribute(a, 3); };
    const setLines = (obj, filter) => { obj.geometry.dispose(); obj.geometry = new THREE.BufferGeometry(); obj.geometry.setAttribute('position', lines(filter)); };
    setLines(this.wire, () => true);
    setLines(this.seams3d, e => e.cut || e.faces.length < 2);
    setLines(this.sel3d, (e, i) => this.sel.edges.has(i));
    const fp = [];
    for (const fi of this.sel.faces) { const f = m.faces[fi]; for (let i = 1; i + 1 < f.v.length; i++) for (const k of [0, i, i + 1]) fp.push(...m.pos[f.v[k]]); }
    this.selFaces3d.geometry.dispose(); this.selFaces3d.geometry = new THREE.BufferGeometry();
    this.selFaces3d.geometry.setAttribute('position', new THREE.Float32BufferAttribute(fp, 3));
    this.draw();
    this.onStats?.(this.stats());
    clearTimeout(this._probT); this._probT = setTimeout(() => this.checkProblems(), 250);
  }

  stats() {
    const m = this.mesh; if (!m) return null;
    const ts = this.getTexSize();
    let cov = 0, a3t = 0;
    const dens = [];
    const byMat = new Map();
    for (const isl of m.islands) {
      if (isFollowerIsland(m, isl)) continue;
      const { a3, a2 } = islandAreas(m, isl); cov += a2; a3t += a3;
      const mat = m.faces[isl.faces[0]].mat ?? 0; if (!byMat.has(mat)) byMat.set(mat, []);
      byMat.get(mat).push(texelDensity(m, isl, ts) / (isl.importance || 1));
    }
    // cada material é uma textura: uso = média por textura; variação = pior dentro de uma textura
    const nMat = Math.max(1, byMat.size);
    for (const list of byMat.values()) dens.push(Math.max(...list) / Math.max(Math.min(...list), 1e-9));
    const inside = m.islands.every(i => { const b = islandBounds(m, i); return b.x0 >= -1e-4 && b.y0 >= -1e-4 && b.x1 <= 1.0001 && b.y1 <= 1.0001; });
    const avg = a3t > 0 ? ts * Math.sqrt(cov / a3t) : 0;
    const spread = dens.length ? Math.max(...dens) : 1;
    cov /= nMat;
    let flipped = 0; m.faces.forEach((_, i) => { if (!m.follow?.has(i) && m.faceAreaUV(i) < 0) flipped++; });
    const followers = m.follow?.size || 0;
    return { followers, seamVis: this.seamStats(), islands: m.islands.length, faces: m.faces.length, quads: m.faces.filter(f => f.v.length === 4).length, seams: m.edges.filter(e => e.cut).length,
      coverage: cov, density: avg, spread, inside, flipped, selIslands: this.selectedIslands().length, selEdges: this.sel.edges.size, selFaces: this.sel.faces.size };
  }

  // ---------- 2D ----------
  resize() {
    const r = this.cv.getBoundingClientRect(), dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (!r.width) return;
    this.cv.width = Math.round(r.width * dpr); this.cv.height = Math.round(r.height * dpr);
    this.dpr = dpr; this.w = r.width; this.h = r.height;
    if (!this._framed) { this.frame2D(); this._framed = true; }
    this.draw();
  }
  frame2D() { if (!this.w) return; this.cam = { x: 0.5, y: 0.5, s: Math.min(this.w, this.h) * 0.86 }; this.draw(); }
  toScreen(u, v) { return [this.w / 2 + (u - this.cam.x) * this.cam.s, this.h / 2 - (v - this.cam.y) * this.cam.s]; }
  toUV(x, y) { return [this.cam.x + (x - this.w / 2) / this.cam.s, this.cam.y - (y - this.h / 2) / this.cam.s]; }

  draw() {
    if (!this.active || !this.w) return;
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => { this._raf = 0; this._draw(); });
  }
  _draw() {
    const g = this.ctx, m = this.mesh;
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    g.fillStyle = '#0b0b0b'; g.fillRect(0, 0, this.w, this.h);
    const [x0, y1] = this.toScreen(0, 0), [x1, y0] = this.toScreen(1, 1);
    // quadrado 0..1 com grade
    g.fillStyle = '#141414'; g.fillRect(x0, y0, x1 - x0, y1 - y0);
    const under = this.getUnderlay?.();
    if (under && this.showTex) { g.globalAlpha = 0.55; g.drawImage(under, x0, y0, x1 - x0, y1 - y0); g.globalAlpha = 1; }
    g.strokeStyle = '#222'; g.lineWidth = 1;
    for (let i = 1; i < 8; i++) { const t = i / 8; const [a] = this.toScreen(t, 0); const [, b] = this.toScreen(0, t); g.beginPath(); g.moveTo(a, y0); g.lineTo(a, y1); g.moveTo(x0, b); g.lineTo(x1, b); g.stroke(); }
    g.strokeStyle = '#e1252b'; g.lineWidth = 1.5; g.strokeRect(x0, y0, x1 - x0, y1 - y0);
    if (!m) return;
    const U = m.uv;
    // faces
    const stretch = this.show === 'stretch' ? new Map(m.islands.flatMap(i => [...faceStretch(m, i)])) : null;
    m.faces.forEach((f, fi) => {
      if (m.follow?.has(fi)) return; // espelho: ocupa o mesmo lugar da metade que manda
      g.beginPath();
      f.t.forEach((t, k) => { const [x, y] = this.toScreen(U[t][0], U[t][1]); k ? g.lineTo(x, y) : g.moveTo(x, y); });
      g.closePath();
      let c;
      if (stretch) { const s = stretch.get(fi) ?? 0; c = s > 1.5 ? new THREE.Color(0xff00ff) : new THREE.Color().setHSL((1 - s) * 0.33, 0.9, 0.45); }
      else c = islandColor(m.faceIsland[fi], 0.45, 0.6);
      g.fillStyle = this.sel.faces.has(fi) ? 'rgba(255,162,31,0.75)' : `rgba(${c.r * 255 | 0},${c.g * 255 | 0},${c.b * 255 | 0},${this.showTex && under ? 0.25 : 0.55})`;
      g.fill();
    });
    // arestas: normais, costuras, seleção, gêmeas
    const seg = (fi, k) => { const f = m.faces[fi]; const a = U[f.t[k]], b = U[f.t[(k + 1) % f.t.length]]; return [this.toScreen(a[0], a[1]), this.toScreen(b[0], b[1])]; };
    g.lineWidth = 1; g.strokeStyle = 'rgba(0,0,0,0.55)';
    g.beginPath();
    m.faces.forEach((f, fi) => f.t.forEach((_, k) => { const [[ax, ay], [bx, by]] = seg(fi, k); g.moveTo(ax, ay); g.lineTo(bx, by); }));
    g.stroke();
    g.lineWidth = 1.6; g.strokeStyle = '#ff3b3b';
    g.beginPath();
    m.edges.forEach(e => {
      if (!(e.cut || e.faces.length < 2)) return;
      for (const [fi, k] of e.faces) { const [[ax, ay], [bx, by]] = seg(fi, k); g.moveTo(ax, ay); g.lineTo(bx, by); }
    });
    g.stroke();
    // seleção + gêmea (o outro lado da mesma aresta)
    const drawEdgeSet = (set, color, width) => {
      for (const ei of set) {
        const e = m.edges[ei];
        const segs = e.faces.map(([fi, k]) => seg(fi, k));
        const split = m.edgeIsUVSplit(e);
        segs.forEach(([[ax, ay], [bx, by]], i) => {
          g.strokeStyle = i === 0 || !split ? color : '#2ee6ff';
          g.lineWidth = width; g.beginPath(); g.moveTo(ax, ay); g.lineTo(bx, by); g.stroke();
          // pontinhos nas pontas mostram qual vértice casa com qual
          g.fillStyle = g.strokeStyle;
          g.beginPath(); g.arc(ax, ay, 3, 0, 7); g.fill();
        });
        if (split && segs.length > 1) {
          const [[ax, ay], [bx, by]] = segs[0], [[cx, cy], [dx, dy]] = segs[1];
          g.setLineDash([5, 4]); g.strokeStyle = 'rgba(46,230,255,0.8)'; g.lineWidth = 1.2;
          g.beginPath(); g.moveTo((ax + bx) / 2, (ay + by) / 2); g.lineTo((cx + dx) / 2, (cy + dy) / 2); g.stroke(); g.setLineDash([]);
        }
      }
    };
    if (this.hoverEdge >= 0 && !this.sel.edges.has(this.hoverEdge)) drawEdgeSet([this.hoverEdge], 'rgba(255,225,77,0.55)', 2);
    drawEdgeSet(this.sel.edges, '#ffe14d', 2.6);
    // ilhas espelhadas: selo "espelho" em cima da metade que manda
    if (m.follow?.size) {
      // quantas cópias usam cada ilha líder (espelho = ×2, peças coladas = ×N)
      const cnt = new Map();
      for (const [, { leader }] of m.follow) { const li = m.faceIsland[leader]; cnt.set(li, (cnt.get(li) || 0) + 1); }
      g.font = '600 11px "Barlow Semi Condensed", sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
      for (const [li, c] of cnt) {
        const n = 1 + Math.round(c / m.islands[li].faces.length);
        const b = islandBounds(m, m.islands[li]); const [x, y] = this.toScreen((b.x0 + b.x1) / 2, b.y1);
        g.fillStyle = 'rgba(46,230,255,0.85)'; g.fillRect(x - 13, y - 2, 26, 14); g.fillStyle = '#001'; g.fillText('×' + n, x, y + 5);
      }
    }
    // importância (número em cima das ilhas que não são 1x)
    g.font = '600 12px "Barlow Semi Condensed", sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
    const many = m.islands.length > 40;
    for (const isl of m.islands) {
      if ((isl.importance || 1) === 1) continue;
      if (many && !isl.faces.some(f => this.sel.faces.has(f))) continue; // muitas ilhas: só mostra nas selecionadas
      const b = islandBounds(m, isl); const [x, y] = this.toScreen((b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2);
      g.fillStyle = 'rgba(0,0,0,0.7)'; g.fillRect(x - 18, y - 9, 36, 18);
      g.fillStyle = '#ffe14d'; g.fillText(`${isl.importance}×`, x, y + 1);
    }
    // caixa de seleção
    if (this.box) { g.strokeStyle = '#ffe14d'; g.setLineDash([4, 3]); g.lineWidth = 1; g.strokeRect(this.box.x0, this.box.y0, this.box.x1 - this.box.x0, this.box.y1 - this.box.y0); g.setLineDash([]); }
  }

  _pick2D(x, y) {
    const m = this.mesh; if (!m) return null;
    const U = m.uv;
    if (this.mode === 'edge') {
      let best = -1, bd = 8;
      m.faces.forEach((f, fi) => f.t.forEach((t, k) => {
        const a = this.toScreen(...U[t]), b = this.toScreen(...U[f.t[(k + 1) % f.t.length]]);
        const d = distSeg(x, y, a, b);
        if (d < bd) { bd = d; best = f.e[k]; }
      }));
      return best >= 0 ? { edge: best } : null;
    }
    const [u, v] = this.toUV(x, y);
    for (let fi = m.faces.length - 1; fi >= 0; fi--) {
      const poly = m.faces[fi].t.map(t => U[t]);
      if (pointInPoly(u, v, poly)) return { face: fi };
    }
    return null;
  }
  _select(hit, add, sub) {
    const m = this.mesh;
    if (!add && !sub) { this.sel.edges.clear(); this.sel.faces.clear(); }
    if (!hit) { this.refresh(); this.onChange?.(); return; }
    const tog = (set, x) => sub ? set.delete(x) : (add && set.has(x) && !sub ? set.delete(x) : set.add(x));
    if (hit.edge !== undefined) tog(this.sel.edges, hit.edge);
    else if (hit.face !== undefined) {
      if (this.mode === 'island') { const isl = m.islands[m.faceIsland[hit.face]]; const has = this.sel.faces.has(hit.face); for (const f of isl.faces) (sub || (add && has)) ? this.sel.faces.delete(f) : this.sel.faces.add(f); }
      else tog(this.sel.faces, hit.face);
    }
    this.refresh(); this.onChange?.();
  }

  _bind2D() {
    const c = this.cv;
    let drag = null;
    c.addEventListener('contextmenu', e => e.preventDefault());
    c.addEventListener('wheel', e => {
      e.preventDefault();
      const r = c.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
      const before = this.toUV(x, y);
      this.cam.s = Math.min(Math.max(this.cam.s * Math.exp(-e.deltaY * 0.0015), 40), 40000);
      const after = this.toUV(x, y);
      this.cam.x += before[0] - after[0]; this.cam.y += before[1] - after[1];
      this.draw();
    }, { passive: false });
    c.addEventListener('pointerdown', e => {
      const r = c.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
      c.setPointerCapture(e.pointerId);
      if (e.button === 1 || e.button === 2) { drag = { pan: true, x, y, cx: this.cam.x, cy: this.cam.y }; return; }
      if (!this.mesh) return;
      const hit = this._pick2D(x, y);
      // arrastar o que está selecionado = mover as ilhas
      if (hit && hit.face !== undefined && this.sel.faces.has(hit.face) && !e.shiftKey && !e.ctrlKey) {
        this.push('Mover');
        drag = { move: true, start: this.toUV(x, y), islands: this.selectedIslands(), orig: this.mesh.uv.map(p => p.slice()) };
        return;
      }
      if (hit) { this._select(hit, e.shiftKey, e.ctrlKey); drag = { click: true }; return; }
      drag = { box: true, x0: x, y0: y, add: e.shiftKey, sub: e.ctrlKey };
    });
    c.addEventListener('pointermove', e => {
      const r = c.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
      if (!drag) {
        if (this.mode === 'edge' && this.mesh) { const h = this._pick2D(x, y); const he = h ? h.edge : -1; if (he !== this.hoverEdge) { this.hoverEdge = he; this.draw(); } }
        return;
      }
      if (drag.pan) { this.cam.x = drag.cx - (x - drag.x) / this.cam.s; this.cam.y = drag.cy + (y - drag.y) / this.cam.s; this.draw(); }
      else if (drag.move) {
        const [u, v] = this.toUV(x, y), du = u - drag.start[0], dv = v - drag.start[1];
        for (const isl of drag.islands) for (const t of isl.uvs) this.mesh.uv[t] = [drag.orig[t][0] + du, drag.orig[t][1] + dv];
        this.draw(); drag.moved = true;
      } else if (drag.box) { this.box = { x0: Math.min(drag.x0, x), y0: Math.min(drag.y0, y), x1: Math.max(drag.x0, x), y1: Math.max(drag.y0, y) }; this.draw(); }
    });
    c.addEventListener('pointerup', () => {
      if (drag?.move) { if (drag.moved) this.changed(); else this.undo.pop(); }
      if (drag?.box) {
        const b = this.box;
        if (b && (b.x1 - b.x0 > 3 || b.y1 - b.y0 > 3)) this._boxSelect(b, drag.add, drag.sub);
        else this._select(null, false, false);
        this.box = null; this.draw();
      }
      drag = null;
    });
  }
  _boxSelect(b, add, sub) {
    const m = this.mesh;
    if (!add && !sub) { this.sel.edges.clear(); this.sel.faces.clear(); }
    const inside = t => { const [x, y] = this.toScreen(...m.uv[t]); return x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1; };
    if (this.mode === 'edge') m.edges.forEach((e, ei) => { if (e.faces.some(([fi]) => { const f = m.faces[fi]; return inside(f.t[f.v.indexOf(e.a)]) && inside(f.t[f.v.indexOf(e.b)]); })) sub ? this.sel.edges.delete(ei) : this.sel.edges.add(ei); });
    else {
      const hitF = m.faces.map((f, fi) => f.t.every(inside) ? fi : -1).filter(x => x >= 0);
      const set = new Set(hitF);
      if (this.mode === 'island') for (const fi of hitF) for (const f of m.islands[m.faceIsland[fi]].faces) set.add(f);
      for (const f of set) sub ? this.sel.faces.delete(f) : this.sel.faces.add(f);
    }
    this.refresh(); this.onChange?.();
  }

  // clique no 3D (só com o editor ativo e sem arrastar a câmera)
  _down3D(e) {
    if (!this.active || !this.mesh || e.button !== 0) return;
    const start = [e.clientX, e.clientY];
    const up = ev => {
      window.removeEventListener('pointerup', up, true);
      if (Math.hypot(ev.clientX - start[0], ev.clientY - start[1]) > 4) return; // foi giro de câmera
      const r = this.view.canvas.getBoundingClientRect();
      const p = new THREE.Vector2(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
      this.raycaster.setFromCamera(p, this.view.camera);
      const hit = this.raycaster.intersectObject(this.mesh3d, false)[0];
      if (!hit) { if (!ev.shiftKey) this._select(null, false, false); return; }
      const fi = this.triFace[hit.faceIndex];
      if (this.mode === 'edge') {
        const f = this.mesh.faces[fi];
        let best = -1, bd = Infinity;
        f.v.forEach((pv, k) => {
          const a = new THREE.Vector3(...this.mesh.pos[pv]), b = new THREE.Vector3(...this.mesh.pos[f.v[(k + 1) % f.v.length]]);
          const d = new THREE.Line3(a, b).closestPointToPoint(hit.point, true, new THREE.Vector3()).distanceTo(hit.point);
          if (d < bd) { bd = d; best = f.e[k]; }
        });
        this._select({ edge: best }, ev.shiftKey, ev.ctrlKey);
      } else this._select({ face: fi }, ev.shiftKey, ev.ctrlKey);
    };
    window.addEventListener('pointerup', up, true);
  }
}

function distSeg(x, y, [ax, ay], [bx, by]) {
  const dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy;
  let t = l ? ((x - ax) * dx + (y - ay) * dy) / l : 0; t = Math.max(0, Math.min(1, t));
  return Math.hypot(x - ax - t * dx, y - ay - t * dy);
}
function pointInPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi + 1e-30) + xi) inside = !inside;
  }
  return inside;
}
function makeChecker3D() {
  const c = document.createElement('canvas'); c.width = c.height = 256;
  const g = c.getContext('2d');
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) { g.fillStyle = (x + y) % 2 ? '#2a2a2a' : '#d8d8d8'; g.fillRect(x * 16, y * 16, 16, 16); }
  g.fillStyle = '#e1252b'; g.font = 'bold 34px sans-serif'; g.fillText('F', 8, 40);
  const t = new THREE.CanvasTexture(c); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8;
  return t;
}
export { UVMesh };

// distorção média da ilha (L2 de Sander normalizado, 1 = perfeito)
function islandStretch(m, isl) {
  let A3 = 0, A2 = 0; const rec = [];
  for (const fi of isl.faces) { const f = m.faces[fi];
    for (let k = 1; k + 1 < f.v.length; k++) {
      const P = [m.pos[f.v[0]], m.pos[f.v[k]], m.pos[f.v[k + 1]]], Q = [m.uv[f.t[0]], m.uv[f.t[k]], m.uv[f.t[k + 1]]];
      const a2 = ((Q[1][0] - Q[0][0]) * (Q[2][1] - Q[0][1]) - (Q[2][0] - Q[0][0]) * (Q[1][1] - Q[0][1])) / 2;
      const e1 = [0, 1, 2].map(j => P[1][j] - P[0][j]), e2 = [0, 1, 2].map(j => P[2][j] - P[0][j]);
      const a3 = Math.hypot(e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]) / 2;
      if (a3 < 1e-14 || Math.abs(a2) < 1e-16) continue;
      const [s1, t1] = Q[0], [s2, t2] = Q[1], [s3, t3] = Q[2];
      const Ss = [0, 1, 2].map(j => (P[0][j] * (t2 - t3) + P[1][j] * (t3 - t1) + P[2][j] * (t1 - t2)) / (2 * a2));
      const St = [0, 1, 2].map(j => (P[0][j] * (s3 - s2) + P[1][j] * (s1 - s3) + P[2][j] * (s2 - s1)) / (2 * a2));
      rec.push([a3, (Ss[0] ** 2 + Ss[1] ** 2 + Ss[2] ** 2 + St[0] ** 2 + St[1] ** 2 + St[2] ** 2) / 2]); A3 += a3; A2 += Math.abs(a2);
    } }
  if (!A3) return 1; const k = A2 / A3; let L = 0; for (const [a, s] of rec) L += a * s * k; return Math.sqrt(L / A3);
}
