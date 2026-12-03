// Aba RETOPO: desenhar a malha nova por cima da referência.
//  · Desenhar (quad draw): clique põe ponto na superfície; 4 pontos = quad. Ctrl+arrastar uma borda estende a faixa.
//    Arrastar ponto move (grudado na superfície). Shift+clique apaga ponto/face.
//  · Anel: arraste uma linha atravessando um braço/cano → corta a referência por um plano e faz um anel
//    com N pontos (roda do mouse durante o arraste muda N). Com "Ponte automática", liga no anel anterior.
//  · Relaxar: pincel que deixa os quads mais regulares sem sair da superfície.
//  · Remesh automático: só quads, com fluxo alinhado aos eixos do modelo.
import * as THREE from 'three';
import { TriBVH, resample, sub, add, mul, dot, cross, norm, dist, len } from './geo.js';
import { RMesh, alignRing } from './mesh.js';
import { remeshQuads, relaxVerts, catmullClark, surfaceArea } from './remesh.js';
import { remeshField } from './fieldremesh.js';
import { edgeRing, loopPreview, insertLoop, edgeLoop, deleteLoop, slideTargets, borderLoop, bridgeLoops, gridFill, strokesToGrid, bestQuad, edgeOf } from './ops.js';

export class RetopoTool {
  constructor({ view, toast, onChange }) {
    this.view = view; this.toast = toast; this.onChange = onChange;
    this.active = false;
    this.mode = 'draw';
    this.opt = { ringKind: 'slice', ellipseRatio: 0.6, showPoles: true, ringCount: 12, bridgeSegs: 2, autoBridge: true, symmetry: false, symAxis: 0, brushPx: 60, remeshFaces: 1500, levels: 1, xray: false };
    this.R = new RMesh();
    this.undo = []; this.redo = [];
    this.pending = [];
    this.rings = [];          // [{ ids, closed }]
    this.lastRing = null;     // para refazer o último anel com outra contagem
    this.hoverV = -1; this.hoverE = null;
    this.marked = []; this.strokes = []; this.cand = null; this.lastEv = null;
    this.guides = [];         // curvas-guia do remesh guiado (arrays de pontos)
    this.density = [];        // pinceladas de densidade { p, r, w }

    this.group = new THREE.Group(); this.group.visible = false; view.scene.add(this.group);
    this.refMat = new THREE.MeshMatcapMaterial({ matcap: makeMatcap(), side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 2, polygonOffsetUnits: 2 });
    this.refMesh = null;
    this.faceMat = new THREE.MeshBasicMaterial({ color: 0xe1252b, transparent: true, opacity: 0.28, side: THREE.DoubleSide, depthWrite: false });
    this.faces3d = new THREE.Mesh(new THREE.BufferGeometry(), this.faceMat); this.faces3d.renderOrder = 2;
    this.edges3d = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.95 })); this.edges3d.renderOrder = 3;
    this.ghost3d = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0x2ee6ff, transparent: true, opacity: 0.35 })); this.ghost3d.renderOrder = 3;
    this.pts3d = new THREE.Points(new THREE.BufferGeometry(), new THREE.PointsMaterial({ size: 7, sizeAttenuation: false, vertexColors: true, transparent: true, depthTest: true })); this.pts3d.renderOrder = 4;
    this.cursor3d = new THREE.Mesh(new THREE.RingGeometry(0.7, 1, 24), new THREE.MeshBasicMaterial({ color: 0xffe14d, side: THREE.DoubleSide, depthTest: false, transparent: true })); this.cursor3d.renderOrder = 6; this.cursor3d.visible = false;
    const lm = (color, op = 1) => new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color, transparent: true, opacity: op, depthTest: false }));
    this.preview3d = lm(0xffe14d); this.preview3d.renderOrder = 7;
    this.marked3d = lm(0x2ee6ff); this.marked3d.renderOrder = 6;
    this.strokes3d = lm(0xffa21f); this.strokes3d.renderOrder = 6;
    this.guides3d = lm(0x46e08a); this.guides3d.renderOrder = 6;
    this.density3d = new THREE.Points(new THREE.BufferGeometry(), new THREE.PointsMaterial({ size: 9, sizeAttenuation: false, vertexColors: true, transparent: true, opacity: 0.55, depthTest: true })); this.density3d.renderOrder = 5;
    this.group.add(this.faces3d, this.edges3d, this.ghost3d, this.pts3d, this.cursor3d, this.preview3d, this.marked3d, this.strokes3d, this.guides3d, this.density3d);
    this.raycaster = new THREE.Raycaster();

    // camada 2D por cima do 3D (elipse do anel, círculo do pincel)
    this.svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    this.svg.setAttribute('class', 'rtoverlay'); this.svg.style.display = 'none';
    view.canvas.parentElement.appendChild(this.svg);

    const c = view.canvas;
    c.addEventListener('pointerdown', e => this._down(e), true);
    c.addEventListener('pointermove', e => this._hover(e));
    c.addEventListener('pointerleave', () => { this.cursor3d.visible = false; this._brush(null); });
    c.addEventListener('wheel', e => this._wheel(e), { capture: true, passive: false });
    // Shift/Ctrl mudam a prévia sem precisar mexer o mouse
    const mod = e => { if (this.active && this.lastEv && (e.key === 'Shift' || e.key === 'Control' || e.key === 'Meta')) this._hover(Object.assign({}, this.lastEv, { shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, clientX: this.lastEv.clientX, clientY: this.lastEv.clientY })); };
    window.addEventListener('keydown', mod); window.addEventListener('keyup', mod);
  }

  // ---------- referência ----------
  setReference(model, file = null) {
    this.guides = []; this.density = []; this._drawGuides?.(); this._drawDensity?.();
    this.refModel = model; this.refFile = file;
    this.bvh = TriBVH.fromModel(model);
    if (this.refMesh) { this.group.remove(this.refMesh); this.refMesh.geometry.dispose(); }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.bvh.tri, 3));
    g.computeVertexNormals();
    this.refMesh = new THREE.Mesh(g, this.refMat);
    this.group.add(this.refMesh);
    this.eps = this.bvh.radius * 0.0015;
    this.cursor3d.scale.setScalar(this.bvh.radius * 0.012);
    this.refresh();
  }
  setActive(on) {
    this.active = on; this.group.visible = on; this.svg.style.display = on ? '' : 'none';
    if (on) this.view.modelGroup.visible = false;
    this.refresh();
  }

  // ---------- desfazer ----------
  push() { this.undo.push(this.R.snapshot()); if (this.undo.length > 100) this.undo.shift(); this.redo = []; }
  undoStep(d) {
    const from = d < 0 ? this.undo : this.redo, to = d < 0 ? this.redo : this.undo;
    const s = from.pop(); if (!s) return this.toast(d < 0 ? 'Nada para desfazer.' : 'Nada para refazer.');
    to.push(this.R.snapshot()); this.R.restore(s); this.pending = []; this.lastRing = null;
    this.rings = this.rings.filter(r => r.ids.every(i => this.R.alive(i)));
    this.refresh();
  }
  clear() { this.push(); this.R = new RMesh(); this.pending = []; this.rings = []; this.lastRing = null; this.refresh(); }

  // ---------- desenho ----------
  refresh() {
    const R = this.R;
    // deslocamento de exibição (como o "surface offset" do Quad Draw): uma face plana entre vértices na pele fica abaixo
    // de uma superfície convexa (flecha da corda), e a referência a esconderia; o deslocamento cresce com o tamanho da aresta
    let el = 0, en = 0; for (const e of R.edges().values()) { if (en > 4000) break; el += dist(R.v[e.a], R.v[e.b]); en++; }
    const eps = Math.max(this.eps || 0, en ? (el / en) * 0.12 * (this.opt.surfOffset ?? 1) : 0);
    const off = i => add(R.v[i], mul(R.n[i], eps));
    // faces
    const tp = [];
    for (const f of R.f) { if (!f) continue; for (let k = 1; k + 1 < f.length; k++) for (const i of [f[0], f[k], f[k + 1]]) tp.push(...off(i)); }
    setPos(this.faces3d.geometry, tp);
    // arestas
    const ep = [];
    for (const e of R.edges().values()) ep.push(...off(e.a), ...off(e.b));
    setPos(this.edges3d.geometry, ep);
    // espelho (simetria)
    const gp = [];
    if (this.opt.symmetry) { const ax = this.opt.symAxis; for (let i = 0; i < ep.length; i += 3) { const p = ep.slice(i, i + 3); p[ax] = -p[ax]; gp.push(...p); } }
    setPos(this.ghost3d.geometry, gp);
    // pontos
    const pp = [], pc = [], pend = new Set(this.pending);
    // polos (vértice interno com valência diferente de 4): azul = 3, laranja = 5 ou mais
    const poles = new Map();
    if (this.opt.showPoles) {
      const val = new Map(), border = new Set();
      for (const e of R.edges().values()) { val.set(e.a, (val.get(e.a) || 0) + 1); val.set(e.b, (val.get(e.b) || 0) + 1); if (e.faces.length === 1) { border.add(e.a); border.add(e.b); } }
      for (const [i, c] of val) if (!border.has(i) && c !== 4) poles.set(i, c);
    }
    R.v.forEach((p, i) => {
      if (!p) return; pp.push(...off(i));
      const pv = poles.get(i);
      const col = i === this.hoverV ? [1, 0.25, 0.2] : pend.has(i) ? [1, 0.88, 0.3] : pv === 3 ? [0.25, 0.65, 1] : pv >= 5 ? [1, 0.55, 0.1] : [1, 1, 1];
      pc.push(...col);
    });
    setPos(this.pts3d.geometry, pp); this.pts3d.geometry.setAttribute('color', new THREE.Float32BufferAttribute(pc, 3));
    // muitos pontos (remesh): bolinhas menores para não virar uma nuvem
    const nv = pp.length / 3; this.pts3d.material.size = nv > 2500 ? 0 : nv > 600 ? 4 : 7; this.pts3d.visible = nv <= 2500 || pend.size > 0;
    // bordas marcadas (B) em azul
    this.marked = this.marked.filter(L => L.ids.every(i => this.R.alive(i)));
    const mp = []; for (const L of this.marked) { const n = L.ids.length; for (let k = 0; k < (L.closed ? n : n - 1); k++) mp.push(...off(L.ids[k]), ...off(L.ids[(k + 1) % n])); }
    setPos(this.marked3d.geometry, mp);
    if (this.refMesh) this.refMesh.visible = true;
    this.faceMat.depthTest = !this.opt.xray; this.edges3d.material.depthTest = !this.opt.xray; this.pts3d.material.depthTest = !this.opt.xray;
    this.onChange?.(this.stats());
  }
  stats() { const s = this.R.stats(); s.tris3 = s.quads * 2 + s.tris; if (this.opt.symmetry) { s.mirrored = true; } return s; }

  // ---------- entrada ----------
  _ndc(e) { const r = this.view.canvas.getBoundingClientRect(); return [((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1, e.clientX - r.left, e.clientY - r.top]; }
  _ray(e) {
    const [x, y] = this._ndc(e);
    this.raycaster.setFromCamera(new THREE.Vector2(x, y), this.view.camera);
    const r = this.raycaster.ray; return { o: r.origin.toArray(), d: r.direction.toArray() };
  }
  _hit(e) { if (!this.bvh) return null; const { o, d } = this._ray(e); return this.bvh.raycast(o, d); }
  _screen(p) {
    const v = new THREE.Vector3(...p).project(this.view.camera), r = this.view.canvas.getBoundingClientRect();
    return [(v.x + 1) / 2 * r.width, (1 - v.y) / 2 * r.height, v.z];
  }
  // ponto da malha nova perto do cursor (que não esteja escondido atrás da referência)
  _pickVert(e, px = 11) {
    const [, , sx, sy] = this._ndc(e), cam = this.view.camera.position.toArray();
    let best = -1, bd = px;
    this.R.v.forEach((p, i) => {
      if (!p) return;
      const s = this._screen(p); if (s[2] > 1) return;
      const d = Math.hypot(s[0] - sx, s[1] - sy); if (d >= bd) return;
      if (!this.opt.xray) { const dir = norm(sub(p, cam)), h = this.bvh.raycast(cam, dir); if (h && h.t < dist(cam, p) - this.bvh.radius * 0.01) return; }
      bd = d; best = i;
    });
    return best;
  }
  _pickBorder(e, px = 12) {
    const [, , sx, sy] = this._ndc(e);
    let best = null, bd = px;
    for (const ed of this.R.boundaryEdges()) {
      const a = this._screen(this.R.v[ed.a]), b = this._screen(this.R.v[ed.b]);
      const d = segDist(sx, sy, a, b); if (d < bd) { bd = d; best = ed; }
    }
    return best;
  }
  _hover(e) {
    if (!this.active || !this.bvh || this._dragging) return;
    this.lastEv = { clientX: e.clientX, clientY: e.clientY, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey };
    if (this.mode === 'relax' || this.mode === 'move' || this.mode === 'density') { const [, , x, y] = this._ndc(e); this._brush([x, y], e.shiftKey); }
    const h = this._hit(e);
    this.cursor3d.visible = !!h && this.mode === 'draw';
    if (h) { this.cursor3d.position.set(...add(h.point, mul(h.normal, this.eps * 2))); this.cursor3d.lookAt(...add(h.point, h.normal)); }
    const draw = this.mode === 'draw';
    const v = draw ? this._pickVert(e) : -1;
    const ed = draw && v < 0 ? this._pickEdge(e) : null;
    this.hoverV = v; this.hoverE = ed;
    this.cand = null;
    const ctrl = e.ctrlKey || e.metaKey;
    const segs = [];
    if (draw && e.shiftKey && !ctrl) {
      // Shift: prévia do quad entre os pontos soltos/de borda em volta do cursor
      const [, , sx, sy] = this._ndc(e);
      const q = bestQuad(this.R, this._quadCandidates(sx, sy), [sx, sy], ids => this.R.findFace(ids) >= 0);
      if (q) { this.cand = { type: 'quad', ids: q }; for (let k = 0; k < 4; k++) segs.push(this.R.v[q[k]], this.R.v[q[(k + 1) % 4]]); }
    } else if (draw && ctrl && !e.shiftKey && ed) {
      // Ctrl: prévia do loop novo atravessando o anel de quads
      const ring = edgeRing(this.R, ed.a, ed.b);
      if (ring && ring.faces.length) {
        const t = this._edgeParam(e, ed.a, ed.b), P = loopPreview(this.R, ring, t);
        this.cand = { type: 'loop', ring, t, ed };
        const n = P.length; for (let k = 0; k + 1 < n; k++) segs.push(P[k], P[k + 1]); if (ring.closed) segs.push(P[n - 1], P[0]);
      }
    } else if (draw && ctrl && e.shiftKey && ed) {
      // Ctrl+Shift: loop que será apagado
      const L = edgeLoop(this.R, ed.a, ed.b); this.cand = { type: 'delLoop', loop: L };
      const n = L.verts.length; for (let k = 0; k + 1 < n; k++) segs.push(this.R.v[L.verts[k]], this.R.v[L.verts[k + 1]]); if (L.closed) segs.push(this.R.v[L.verts[n - 1]], this.R.v[L.verts[0]]);
      this.preview3d.material.color.set(0xff3b30);
    } else if (draw && ed) segs.push(this.R.v[ed.a], this.R.v[ed.b]);
    if (!(draw && ctrl && e.shiftKey)) this.preview3d.material.color.set(0xffe14d);
    setPos(this.preview3d.geometry, segs.flatMap(p => [...add(p, mul([0, 0, 0], 0))]));
    this.refresh();
  }
  // pontos para o quad do Shift: soltos (sem face) e de borda, perto do cursor
  _quadCandidates(sx, sy) {
    const used = new Map(); for (const e of this.R.edges().values()) for (const v of [e.a, e.b]) used.set(v, (used.get(v) || 0) + (e.faces.length === 1 ? 1 : 0) + 0.001);
    const out = [];
    this.R.v.forEach((p, i) => {
      if (!p) return; const u = used.get(i);
      if (u !== undefined && u < 1) return; // só interno
      const s = this._screen(p); if (s[2] > 1) return;
      const d = Math.hypot(s[0] - sx, s[1] - sy); if (d < 260) out.push({ id: i, s, d });
    });
    return out.sort((a, b) => a.d - b.d);
  }
  _pickEdge(e, px = 8) {
    const [, , sx, sy] = this._ndc(e), cam = this.view.camera.position.toArray();
    let best = null, bd = px;
    for (const ed of this.R.edges().values()) {
      const a = this._screen(this.R.v[ed.a]), b = this._screen(this.R.v[ed.b]); if (a[2] > 1 || b[2] > 1) continue;
      const d = segDist(sx, sy, a, b); if (d >= bd) continue;
      if (!this.opt.xray) { const mid = mul(add(this.R.v[ed.a], this.R.v[ed.b]), 0.5), dir = norm(sub(mid, cam)), h = this.bvh.raycast(cam, dir); if (h && h.t < dist(cam, mid) - this.bvh.radius * 0.01) continue; }
      bd = d; best = ed;
    }
    return best;
  }
  _edgeParam(e, a, b) {
    const [, , sx, sy] = this._ndc(e), A = this._screen(this.R.v[a]), B = this._screen(this.R.v[b]);
    const dx = B[0] - A[0], dy = B[1] - A[1], l = dx * dx + dy * dy;
    return Math.max(0.05, Math.min(0.95, l ? ((sx - A[0]) * dx + (sy - A[1]) * dy) / l : 0.5));
  }
  _wheel(e) {
    if (!this.active || !this._ringDrag) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (e.shiftKey) this.opt.ellipseRatio = Math.max(0.15, Math.min(1, this.opt.ellipseRatio + (e.deltaY < 0 ? 0.05 : -0.05)));
    else this.opt.ringCount = Math.max(3, Math.min(64, this.opt.ringCount + (e.deltaY < 0 ? 1 : -1)));
    this._drawEllipse(); this.onChange?.(this.stats());
  }
  _down(e) {
    if (!this.active || !this.bvh || e.button !== 0 || e.altKey) return;
    if (this.mode === 'ring') return this._ringStart(e);
    if (this.mode === 'relax') return this._relaxStart(e);
    if (this.mode === 'move') return this._moveBrushStart(e);
    if (this.mode === 'stroke') return this._strokeStart(e);
    if (this.mode === 'guide') return this._strokeStart(e, 'guides');
    if (this.mode === 'density') return this._densityStart(e);
    this._hover(e);
    const ctrl = e.ctrlKey || e.metaKey, stop = () => { e.stopImmediatePropagation(); e.preventDefault(); };
    // Ctrl+Shift: apaga vértice, loop ou face
    if (ctrl && e.shiftKey) {
      stop();
      if (this.hoverV >= 0) { this.push(); this.R.removeVert(this.hoverV); this.pending = this.pending.filter(x => x !== this.hoverV); this.hoverV = -1; this.refresh(); return; }
      if (this.cand?.type === 'delLoop') { this.push(); deleteLoop(this.R, this.cand.loop); this.toast(`Loop removido (${this.cand.loop.verts.length} vértices).`); this.cand = null; setPos(this.preview3d.geometry, []); this.refresh(); return; }
      const fi = this._pickFace(e); if (fi >= 0) { this.push(); this.R.removeFace(fi); this.refresh(); }
      return;
    }
    // Shift: cria o quad da prévia
    if (e.shiftKey) {
      stop();
      if (this.cand?.type === 'quad') { this.push(); this._makeFace(this.cand.ids); this.pending = []; this._hover(e); }
      else this.toast('Sem quad possível aqui: precisa de 4 pontos (soltos ou de borda) em volta do cursor.');
      return;
    }
    // Ctrl: clique insere loop; arrastar uma borda extruda
    if (ctrl) {
      const ed = this._pickBorder(e), loop = this.cand?.type === 'loop' ? this.cand : null;
      if (!ed && !loop) return;
      stop();
      const start = [e.clientX, e.clientY]; let began = false;
      const mv = ev => { if (!began && ed && Math.hypot(ev.clientX - start[0], ev.clientY - start[1]) > 5) { began = true; window.removeEventListener('pointermove', mv, true); window.removeEventListener('pointerup', up, true); this._extendStart(e, ed); } };
      const up = () => { window.removeEventListener('pointermove', mv, true); window.removeEventListener('pointerup', up, true); if (!began && loop) { this.push(); insertLoop(this.R, loop.ring, loop.t, this.bvh, (p, n) => this._newVert(p, n)); this.toast(`Loop inserido (${loop.ring.faces.length} quads divididos).`); this.cand = null; setPos(this.preview3d.geometry, []); this.refresh(); } };
      window.addEventListener('pointermove', mv, true); window.addEventListener('pointerup', up, true);
      return;
    }
    if (this.hoverV >= 0) { stop(); return this._moveStart(e, this.hoverV); }
    // arrastar uma aresta: desliza o loop dela
    if (this.hoverE) { stop(); return this._slideStart(e, this.hoverE); }
    // clique na superfície (arrastar = girar a câmera, então decide na hora de soltar)
    const start = [e.clientX, e.clientY];
    const up = ev => {
      window.removeEventListener('pointerup', up, true);
      if (Math.hypot(ev.clientX - start[0], ev.clientY - start[1]) > 4) return;
      const h = this._hit(ev); if (!h) return;
      this.push();
      const i = this._newVert(h.point, h.normal);
      this._addPending(i);
    };
    window.addEventListener('pointerup', up, true);
  }
  // desliza o loop da aresta: cada vértice anda pela aresta que atravessa o loop
  _slideStart(e, ed) {
    const L = edgeLoop(this.R, ed.a, ed.b), T = slideTargets(this.R, L);
    const P0 = new Map(L.verts.map(v => [v, this.R.v[v].slice()]));
    const st = T.get(ed.a); if (!st || (st.a == null && st.b == null)) return this.toast('Não dá para deslizar esta aresta.');
    const sa = this._screen(this.R.v[ed.a]), side = st.a != null ? this._screen(this.R.v[st.a]) : null, sideB = st.b != null ? this._screen(this.R.v[st.b]) : null;
    const start = this._ndc(e); let pushed = false;
    this._drag(ev => {
      const [, , x, y] = this._ndc(ev);
      const ref = side || sideB, sign = side ? 1 : -1;
      const dx = ref[0] - sa[0], dy = ref[1] - sa[1], l2 = dx * dx + dy * dy || 1;
      let s = ((x - start[2]) * dx + (y - start[3]) * dy) / l2 * sign;
      s = Math.max(-0.95, Math.min(0.95, s));
      if (!pushed) { this.push(); pushed = true; }
      for (const v of L.verts) {
        const t = T.get(v), tgt = s >= 0 ? t?.a : t?.b; if (tgt == null) continue;
        const p0 = P0.get(v), q = this.R.v[tgt], x3 = add(p0, mul(sub(q, p0), Math.abs(s))), c = this.bvh.closest(x3);
        if (c) { this.R.v[v] = c.point; this.R.n[v] = c.normal; }
      }
      this.refresh();
    });
  }
  // pincel de mover: puxa os vértices perto do cursor com queda suave
  _moveBrushStart(e) {
    e.stopImmediatePropagation(); e.preventDefault();
    const h0 = this._hit(e); if (!h0) return;
    const [, , x0, y0] = this._ndc(e), r = this.opt.brushPx;
    const W = [];
    this.R.v.forEach((p, i) => { if (!p) return; const s = this._screen(p); const d = Math.hypot(s[0] - x0, s[1] - y0); if (d < r && s[2] <= 1) { const k = 1 - d / r; W.push([i, k * k * (3 - 2 * k), p.slice()]); } });
    if (!W.length) return;
    this.push();
    this._drag(ev => {
      const [, , x, y] = this._ndc(ev); this._brush([x, y]);
      const h = this._hit(ev); if (!h) return;
      const d = sub(h.point, h0.point);
      for (const [i, w, p0] of W) { const c = this.bvh.closest(add(p0, mul(d, w))); if (c) { this.R.v[i] = c.point; this.R.n[i] = c.normal; } }
      this.refresh();
    });
  }
  // traços: desenhar linhas na superfície; Enter (ou o botão) transforma em grade de quads
  _strokeStart(e, target = 'strokes') {
    e.stopImmediatePropagation(); e.preventDefault();
    const guide = target === 'guides', draw = cur => guide ? this._drawGuides(cur) : this._drawStrokes(cur);
    const pts = []; const add1 = ev => { const h = this._hit(ev); if (h && (!pts.length || dist(pts[pts.length - 1], h.point) > this.bvh.radius * 0.004)) pts.push(h.point); draw(pts); };
    add1(e);
    this._drag(add1, () => {
      let plen = 0; for (let k = 1; k < pts.length; k++) plen += dist(pts[k - 1], pts[k]);
      if (pts.length >= 2 && plen > this.bvh.radius * 0.03) { if (guide) this.guides.push(pts); else this.strokes.push({ pts }); }
      draw(null); this.onChange?.(this.stats());
    });
  }
  _drawGuides(cur = null) {
    const s = [];
    for (const g of [...this.guides, ...(cur ? [cur] : [])]) for (let k = 0; k + 1 < g.length; k++) s.push(...g[k], ...g[k + 1]);
    setPos(this.guides3d.geometry, s);
  }
  // pincel de densidade: pinta onde o remesh guiado deve ficar mais denso (Shift: mais solto)
  _brushWorld(h) {
    const cam = this.view.camera, d = cam.position.distanceTo(new THREE.Vector3(...h.point));
    const hpx = this.view.canvas.clientHeight || 800, fov = (cam.fov || 45) * Math.PI / 180;
    return this.opt.brushPx * (2 * d * Math.tan(fov / 2)) / hpx;
  }
  _densityStart(e) {
    e.stopImmediatePropagation(); e.preventDefault();
    const w = e.shiftKey ? -1 : 1;
    let last = null;
    const paint = ev => {
      const [, , x, y] = this._ndc(ev); this._brush([x, y], w < 0);
      const h = this._hit(ev); if (!h) return;
      const r = this._brushWorld(h);
      if (last && dist(last, h.point) < r * 0.35) return;
      this.density.push({ p: h.point, r, w }); last = h.point; this._drawDensity();
    };
    paint(e); this._drag(paint);
  }
  _drawDensity() {
    const p = [], c = [];
    for (const d of this.density) { p.push(...d.p); if (d.w > 0) c.push(1, 0.55, 0.12); else c.push(0.18, 0.75, 1); }
    setPos(this.density3d.geometry, p); this.density3d.geometry.setAttribute('color', new THREE.Float32BufferAttribute(c, 3));
    // tamanho do ponto no mundo = raio da pincelada (a pintura aparece como mancha, não como pontinhos)
    const mr = this.density.length ? this.density.reduce((s, d) => s + d.r, 0) / this.density.length : 1;
    this.density3d.material.sizeAttenuation = true; this.density3d.material.size = mr * 1.3; this.density3d.material.opacity = 0.35;
  }
  clearGuides() { this.guides = []; this.density = []; this._drawGuides(); this._drawDensity(); this.onChange?.(this.stats()); }
  _drawStrokes(cur = null) {
    const s = [];
    for (const st of [...this.strokes, ...(cur ? [{ pts: cur }] : [])]) for (let k = 0; k + 1 < st.pts.length; k++) s.push(...add(st.pts[k], mul([0, 0, 0], 0)), ...st.pts[k + 1]);
    setPos(this.strokes3d.geometry, s);
  }
  strokesToQuads() {
    if (this.strokes.length < 2) return this.toast('Desenhe pelo menos 2 traços (modo Traços).');
    this.push();
    const r = strokesToGrid(this.R, this.strokes, this.bvh, (p, n) => this._weldOrNew(p, n), { segments: Math.max(2, this.opt.ringCount) });
    if (!r.ok) { this.undo.pop(); return this.toast(r.reason); }
    this.strokes = []; this._drawStrokes(); this.refresh();
    this.toast(`${r.quads} quads gerados a partir dos traços.`);
  }
  clearStrokes() { this.strokes = []; this._drawStrokes(); this.onChange?.(this.stats()); }
  // reaproveita vértice que já existe no mesmo lugar (liga a grade nova na malha)
  _weldOrNew(p, n) {
    const tol = this.bvh.radius * 0.012; let best = -1, bd = tol;
    this.R.v.forEach((q, i) => { if (!q) return; const d = dist(p, q); if (d < bd) { bd = d; best = i; } });
    return best >= 0 ? best : this._newVert(p, n);
  }
  _pickFace(e) {
    const [x, y] = this._ndc(e);
    this.raycaster.setFromCamera(new THREE.Vector2(x, y), this.view.camera);
    const h = this.raycaster.intersectObject(this.faces3d, false)[0]; if (!h) return -1;
    let t = h.faceIndex;
    for (let fi = 0; fi < this.R.f.length; fi++) { const f = this.R.f[fi]; if (!f) continue; const n = f.length - 2; if (t < n) return fi; t -= n; }
    return -1;
  }
  _newVert(p, n) {
    p = p.slice();
    if (this.opt.symmetry) { const ax = this.opt.symAxis; if (Math.abs(p[ax]) < this.bvh.radius * 0.01) p[ax] = 0; }
    return this.R.addVert(p, n);
  }
  _addPending(i) {
    if (this.pending.includes(i)) { this.pending = this.pending.filter(x => x !== i); this.refresh(); return; }
    this.pending.push(i);
    if (this.pending.length === 4) { this._makeFace(this.pending); this.pending = []; }
    this.refresh();
  }
  _makeFace(vs) {
    // ordena os pontos em volta do centro (o usuário pode clicar em qualquer ordem)
    const c = mul(vs.reduce((s, i) => add(s, this.R.v[i]), [0, 0, 0]), 1 / vs.length);
    const n = norm(vs.reduce((s, i) => add(s, this.R.n[i]), [0, 0, 0]));
    const t1 = norm(sub(this.R.v[vs[0]], c)), t2 = cross(n, t1);
    const ord = vs.slice().sort((a, b) => { const pa = sub(this.R.v[a], c), pb = sub(this.R.v[b], c); return Math.atan2(dot(pa, t2), dot(pa, t1)) - Math.atan2(dot(pb, t2), dot(pb, t1)); });
    const fi = this.R.addFace(ord);
    if (fi < 0) this.toast('Esta face já existe.');
  }
  fillPending() { if (this.pending.length === 3) { this.push(); this._makeFace(this.pending); this.pending = []; this.refresh(); } else this.toast('Para criar um triângulo, marque 3 vértices e pressione F.'); }

  _drag(onMove, onUp) {
    this._dragging = true;
    const mv = ev => onMove(ev), up = ev => { window.removeEventListener('pointermove', mv, true); window.removeEventListener('pointerup', up, true); this._dragging = false; onUp?.(ev); this.refresh(); };
    window.addEventListener('pointermove', mv, true); window.addEventListener('pointerup', up, true);
  }
  _moveStart(e, v) {
    const start = [e.clientX, e.clientY]; let moved = false;
    this._drag(ev => {
      if (!moved && Math.hypot(ev.clientX - start[0], ev.clientY - start[1]) < 4) return;
      if (!moved) { this.push(); moved = true; }
      const h = this._hit(ev); if (!h) return;
      const p = h.point.slice(); if (this.opt.symmetry && Math.abs(p[this.opt.symAxis]) < this.bvh.radius * 0.01) p[this.opt.symAxis] = 0;
      this.R.v[v] = p; this.R.n[v] = h.normal; this.refresh();
    }, ev => {
      if (!moved) { this.push(); const nf = this.R.f.length; this._addPending(v); if (this.R.f.length === nf) this.undo.pop(); return; }
      // soltou em cima de outro ponto: solda
      const w = this._pickVertExcept(ev, v);
      if (w >= 0) { this.R.weld(w, v); this.toast('Vértices soldados.'); }
    });
  }
  _pickVertExcept(e, skip) { const keep = this.R.v[skip]; this.R.v[skip] = null; const w = this._pickVert(e, 9); this.R.v[skip] = keep; return w; }
  // Ctrl+arrastar borda: estende uma fileira de quads
  _extendStart(e, ed) {
    this.push();
    const a = ed.a, b = ed.b, start = this._hit(e)?.point;
    const na = this.R.addVert(this.R.v[a], this.R.n[a]), nb = this.R.addVert(this.R.v[b], this.R.n[b]);
    // mantém a orientação da face vizinha (aresta no sentido contrário)
    const f = this.R.f[ed.faces[0]], k = f.indexOf(a), forward = f[(k + 1) % f.length] === b;
    this.R.f.push(forward ? [b, a, na, nb] : [a, b, nb, na]); this.R._edges = null;
    const A0 = this.R.v[a].slice(), B0 = this.R.v[b].slice();
    this._drag(ev => {
      const h = this._hit(ev); if (!h || !start) return;
      const d = sub(h.point, start);
      for (const [i, p0] of [[na, A0], [nb, B0]]) { const c = this.bvh.closest(add(p0, d)); if (c) { this.R.v[i] = c.point; this.R.n[i] = c.normal; } }
      this.refresh();
    }, ev => {
      for (const i of [na, nb]) { const w = this._pickNear(i); if (w >= 0) this.R.weld(w, i); }
      if (dist(this.R.v[na] || A0, A0) < this.bvh.radius * 0.002) this.undoStep(-1), this.redo.pop();
    });
  }
  // outro ponto pertinho (na tela) para soldar ao soltar
  _pickNear(i) {
    const s = this._screen(this.R.v[i]); let best = -1, bd = 9;
    this.R.v.forEach((p, j) => { if (!p || j === i) return; const t = this._screen(p); const d = Math.hypot(t[0] - s[0], t[1] - s[1]); if (d < bd) { bd = d; best = j; } });
    return best;
  }

  // ---------- anel (elipse) ----------
  _ringStart(e) {
    e.stopImmediatePropagation(); e.preventDefault();
    const [, , x, y] = this._ndc(e);
    this._ringDrag = { a: [x, y], b: [x, y], ra: this._ray(e), rb: null };
    this._drag(ev => { const [, , x2, y2] = this._ndc(ev); this._ringDrag.b = [x2, y2]; this._ringDrag.rb = this._ray(ev); this._drawEllipse(); }, ev => {
      const d = this._ringDrag; this._ringDrag = null; this._drawEllipse();
      if (!d.rb || Math.hypot(d.b[0] - d.a[0], d.b[1] - d.a[1]) < 10) return this.toast('Arraste uma linha atravessando a seção (braço, cano, perna).');
      // raio do meio: escolhe qual pedaço do corte é o certo
      const r = this.view.canvas.getBoundingClientRect();
      if (this.opt.ringKind === 'project') return this.makeRing({ kind: 'project', a: d.a, b: d.b, ratio: this.opt.ellipseRatio, cam: this.view.camera.clone(), w: r.width, h: r.height });
      const mid = { clientX: r.left + (d.a[0] + d.b[0]) / 2, clientY: r.top + (d.a[1] + d.b[1]) / 2 };
      this.makeRing({ ra: d.ra, rb: d.rb, rm: this._ray(mid) });
    });
  }
  _drawEllipse() {
    const d = this._ringDrag;
    if (!d) { this.svg.innerHTML = ''; return; }
    const [x1, y1] = d.a, [x2, y2] = d.b, cx = (x1 + x2) / 2, cy = (y1 + y2) / 2, L = Math.hypot(x2 - x1, y2 - y1) / 2, ang = Math.atan2(y2 - y1, x2 - x1) * 180 / Math.PI;
    let dots = '';
    const n = this.opt.ringCount, rr = this.opt.ringKind === 'project' ? this.opt.ellipseRatio : 0.32;
    for (let k = 0; k < n; k++) { const t = k / n * Math.PI * 2, px = Math.cos(t) * L, py = Math.sin(t) * L * rr; const ca = Math.cos(ang * Math.PI / 180), sa = Math.sin(ang * Math.PI / 180); dots += `<circle cx="${cx + px * ca - py * sa}" cy="${cy + px * sa + py * ca}" r="3.2" fill="#ffe14d"/>`; }
    this.svg.innerHTML = `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#ffe14d" stroke-dasharray="5 4" stroke-width="1.5"/>
      <ellipse cx="${cx}" cy="${cy}" rx="${L}" ry="${L * rr}" transform="rotate(${ang} ${cx} ${cy})" fill="none" stroke="#ffe14d" stroke-width="2"/>${dots}
      <text x="${cx}" y="${cy - L * rr - 10}" fill="#ffe14d" font-size="15" font-weight="700" text-anchor="middle" font-family="Barlow Semi Condensed, sans-serif">${n} pontos · roda do mouse muda</text>`;
  }
  // corta a referência pelo plano que contém os dois raios e faz o anel
  // elipse desenhada na tela e projetada na superfície (olho, boca, narina, orelha)
  _ellipsePoints(params, N) {
    const { a, b, ratio, cam, w, h } = params;
    const cx = (a[0] + b[0]) / 2, cy = (a[1] + b[1]) / 2, L = Math.hypot(b[0] - a[0], b[1] - a[1]) / 2, an = Math.atan2(b[1] - a[1], b[0] - a[0]);
    const rc = new THREE.Raycaster(), pts = []; let miss = 0;
    for (let k = 0; k < N; k++) {
      const t = k / N * Math.PI * 2, px = Math.cos(t) * L, py = Math.sin(t) * L * ratio;
      const sx = cx + px * Math.cos(an) - py * Math.sin(an), sy = cy + px * Math.sin(an) + py * Math.cos(an);
      rc.setFromCamera(new THREE.Vector2(sx / w * 2 - 1, -(sy / h) * 2 + 1), cam);
      const hit = this.bvh.raycast(rc.ray.origin.toArray(), rc.ray.direction.toArray());
      if (!hit) { miss++; continue; }
      pts.push(hit);
    }
    return { pts, miss };
  }
  makeRing(params, { redo = false } = {}) {
    if (params.kind === 'project') {
      const N = this.opt.ringCount, { pts, miss } = this._ellipsePoints(params, N);
      if (miss) return this.toast(`${miss} ponto(s) da elipse caíram fora da referência. Desenhe a elipse toda sobre a superfície.`);
      if (!redo) { this.push(); this.lastRing = { params, before: this.R.snapshot(), ringsBefore: this.rings.length }; }
      const ids = pts.map(h => this._newVert(h.point, h.normal)), ring = { ids, closed: true };
      const prev = this.rings[this.rings.length - 1]; let bridged = false;
      if (this.opt.autoBridge && !this._newChain && prev && prev.closed && prev.ids.every(i => this.R.alive(i)) && this._ringsNear(prev, ring, true)) {
        if (prev.ids.length === ids.length) this.bridge(prev, ring); else bridgeLoops(this.R, prev, ring, 0, this.bvh, (p, n) => this._newVert(p, n));
        bridged = true;
      }
      this.rings.push(ring); this._newChain = false; this.refresh();
      if (!redo) this.toast(`Loop projetado de ${N} segmentos${bridged ? ', ligado ao anterior' : ''}. Shift+roda durante o arraste muda o achatamento.`);
      return;
    }
    const { ra, rb, rm } = params;
    const n = norm(cross(ra.d, sub(add(rb.o, rb.d), ra.o)));
    const loops = this.bvh.slice(n, dot(n, ra.o));
    if (!loops.length) return this.toast('O plano de corte não intersecta a referência.');
    // pedaço mais perto do ponto do meio (onde o raio do meio bate) ou do raio do meio
    const hm = this.bvh.raycast(rm.o, rm.d);
    const score = L => {
      let m = Infinity;
      for (const p of L.pts) {
        if (hm) m = Math.min(m, dist(p, hm.point));
        else { const v = sub(p, rm.o), t = dot(v, rm.d); m = Math.min(m, len(sub(v, mul(rm.d, t)))); }
      }
      return m;
    };
    const loop = loops.map(L => [score(L), L]).sort((a, b) => a[0] - b[0])[0][1];
    if (!redo) { this.push(); this.lastRing = { params, before: this.R.snapshot(), ringsBefore: this.rings.length }; }
    const N = this.opt.ringCount;
    const pts = resample(loop.pts, N, loop.closed);
    const ids = pts.map(p => { const c = this.bvh.closest(p); return this._newVert(c ? c.point : p, c ? c.normal : [0, 1, 0]); });
    const ring = { ids, closed: loop.closed };
    let bridged = false;
    const prev = this.rings[this.rings.length - 1];
    if (this.opt.autoBridge && !this._newChain && prev && prev.closed === ring.closed && prev.ids.every(i => this.R.alive(i)) && this._ringsNear(prev, ring)) {
      if (prev.ids.length === ids.length) this.bridge(prev, ring);
      else bridgeLoops(this.R, prev, ring, 0, this.bvh, (p, n) => this._newVert(p, n));
      bridged = true;
    }
    this.rings.push(ring); this._newChain = false;
    this.refresh();
    if (!redo) this.toast(`Loop de ${N} segmentos${loop.closed ? '' : ' (aberto: a referência tem borda nesta seção)'}${bridged ? `, bridge com ${this.opt.bridgeSegs} loop(s) intermediário(s)` : ''}.`);
  }
  // só liga no loop anterior se ele estiver perto (senão começa uma cadeia nova: outro braço, outra perna)
  // N: o próximo loop começa uma cadeia nova (não liga no anterior)
  newChain() { this._newChain = true; this.toast('O próximo loop começa solto (sem bridge com o anterior).'); }
  _ringsNear(A, B, concentric = false) {
    const c = r => mul(r.ids.reduce((s, i) => add(s, this.R.v[i]), [0, 0, 0]), 1 / r.ids.length);
    const rad = (r, cc) => Math.max(...r.ids.map(i => dist(this.R.v[i], cc)));
    const ca = c(A), cb = c(B);
    if (concentric) return dist(ca, cb) < 0.5 * Math.max(rad(A, ca), rad(B, cb));
    return dist(ca, cb) < 4.5 * Math.max(rad(A, ca), rad(B, cb));
  }
  // refaz o último anel com a contagem/pontes novas
  redoLastRing() {
    const L = this.lastRing; if (!L) return false;
    this.R.restore(L.before); this.rings.length = L.ringsBefore; this.pending = [];
    this.makeRing(L.params, { redo: true });
    return true;
  }
  // liga dois anéis com quads, com anéis no meio grudados na superfície
  bridge(A, B) {
    const P = i => this.R.v[i];
    let b = B.ids;
    if (A.closed) b = alignRing(b, A.ids, P);
    else if (dist(P(b[0]), P(A.ids[0])) + dist(P(b[b.length - 1]), P(A.ids[A.ids.length - 1])) > dist(P(b[0]), P(A.ids[A.ids.length - 1])) + dist(P(b[b.length - 1]), P(A.ids[0]))) b = b.slice().reverse();
    B.ids = b;
    const n = A.ids.length, segs = this.opt.bridgeSegs;
    const rows = [A.ids];
    for (let s = 1; s <= segs; s++) {
      const t = s / (segs + 1);
      rows.push(A.ids.map((ai, k) => { const p = add(mul(P(ai), 1 - t), mul(P(b[k]), t)); const c = this.bvh.closest(p); return this._newVert(c ? c.point : p, c ? c.normal : this.R.n[ai]); }));
    }
    rows.push(b);
    for (let r = 0; r + 1 < rows.length; r++) {
      const m = A.closed ? n : n - 1;
      for (let k = 0; k < m; k++) this.R.addFace([rows[r][k], rows[r][(k + 1) % n], rows[r + 1][(k + 1) % n], rows[r + 1][k]]);
    }
    // relaxa as fileiras do meio
    if (segs) relaxVerts(this.R, this.bvh, rows.slice(1, -1).flat(), { strength: 0.4, iters: 2 });
  }
  // B: marca a borda aberta sob o cursor (até 2) para Bridge ou Grid Fill
  markBorder() {
    const ev = this.lastEv; if (!ev) return;
    const ed = this._pickBorder(ev, 14); if (!ed) return this.toast('Passe o mouse sobre uma aresta de borda e pressione B.');
    const L = borderLoop(this.R, ed.a, ed.b); if (!L) return;
    const key = L.ids.slice().sort((a, b) => a - b).join(',');
    const k = this.marked.findIndex(m => m.ids.slice().sort((a, b) => a - b).join(',') === key);
    if (k >= 0) this.marked.splice(k, 1); else { this.marked.push(L); if (this.marked.length > 2) this.marked.shift(); }
    this.refresh();
    this.toast(this.marked.length === 2 ? 'Duas bordas marcadas: Bridge liga as duas.' : `Borda marcada (${L.ids.length} vértices, ${L.closed ? 'fechada' : 'aberta'}). Marque outra para Bridge ou use Grid Fill.`);
  }
  bridgeMarked() {
    if (this.marked.length !== 2) return false;
    const [A, B] = this.marked; this.push();
    const r = bridgeLoops(this.R, A, B, A.ids.length === B.ids.length ? this.opt.bridgeSegs : 0, this.bvh, (p, n) => this._newVert(p, n));
    this.marked = []; this.refresh();
    this.toast(`Bridge: ${r.quads} quads${r.tris ? ` e ${r.tris} triângulos de transição (contagens diferentes)` : ''}.`);
    return true;
  }
  gridFillMarked() {
    let L = this.marked[this.marked.length - 1];
    if (!L && this.lastEv) { const ed = this._pickBorder(this.lastEv, 14); if (ed) L = borderLoop(this.R, ed.a, ed.b); }
    if (!L) return this.toast('Marque uma borda fechada (B) ou passe o mouse sobre ela e pressione G.');
    this.push();
    const r = gridFill(this.R, L, this.bvh, (p, n) => this._newVert(p, n), this.opt.gridSpan || 0);
    if (!r.ok) { this.undo.pop(); return this.toast(r.reason); }
    this.marked = this.marked.filter(m => m !== L); this.refresh();
    this.toast(`Grid Fill: ${r.a} × ${r.b} = ${r.quads} quads.`);
  }
  // subdivide (Catmull-Clark) e gruda na superfície
  subdivide() {
    if (!this.R.stats().faces) return this.toast('A malha está vazia.');
    this.push();
    const S = catmullClark(this.R);
    S.v.forEach((p, i) => { const c = this.bvh.closest(p); if (c) { S.v[i] = c.point; S.n[i] = c.normal; } });
    this.R = S; this.rings = []; this.marked = []; this.pending = []; this.lastRing = null;
    relaxVerts(this.R, this.bvh, this.R.v.map((_, i) => i), { strength: 0.3, iters: 1 });
    this.refresh(); this.toast(`Subdividido: ${this.R.stats().faces} quads.`);
  }
  // projeta todos os vértices de novo na superfície (shrinkwrap)
  shrinkwrap() {
    this.push(); let n = 0;
    this.R.v.forEach((p, i) => { if (!p) return; const c = this.bvh.closest(p); if (c) { this.R.v[i] = c.point; this.R.n[i] = c.normal; n++; } });
    this.refresh(); this.toast(`${n} vértices projetados na superfície.`);
  }
  bridgeLast() {
    if (this.bridgeMarked()) return;
    if (this.rings.length < 2) return this.toast('Marque duas bordas (B) ou crie dois loops.');
    const A = this.rings[this.rings.length - 2], B = this.rings[this.rings.length - 1];
    this.push(); this.lastRing = null;
    if (A.ids.length === B.ids.length) this.bridge(A, B); else { const r = bridgeLoops(this.R, A, B, 0, this.bvh, (p, n) => this._newVert(p, n)); this.toast(`Bridge com contagens diferentes: ${r.quads} quads e ${r.tris} triângulos de transição.`); }
    this.refresh();
  }
  // tampa a ponta de um anel fechado: quads em leque até um ponto no meio (com contagem par fica tudo quad)
  capLast() {
    const ring = this.rings[this.rings.length - 1];
    if (!ring || !ring.closed) return this.toast('O cap é aplicado ao último loop fechado.');
    this.push();
    const ids = ring.ids, n = ids.length;
    const c0 = mul(ids.reduce((s, i) => add(s, this.R.v[i]), [0, 0, 0]), 1 / n);
    // eixo do anel (normal do polígono), virado para longe do anel anterior (ou do centro do modelo)
    let ax = [0, 0, 0];
    for (let k = 0; k < n; k++) ax = add(ax, cross(sub(this.R.v[ids[k]], c0), sub(this.R.v[ids[(k + 1) % n]], c0)));
    ax = norm(ax);
    const prev = this.rings[this.rings.length - 2];
    const from = prev && prev.ids.every(i => this.R.alive(i)) ? mul(prev.ids.reduce((s, i) => add(s, this.R.v[i]), [0, 0, 0]), 1 / prev.ids.length) : this.bvh.center;
    if (dot(ax, sub(c0, from)) < 0) ax = mul(ax, -1);
    const out = ax;
    const h = this.bvh.raycast(add(c0, mul(out, this.bvh.radius * 2)), mul(out, -1)) || this.bvh.closest(c0);
    const cp = h.point, cn = h.normal;
    if (n % 2 === 0 && n >= 6) {
      // anel par: segundo anel de meio caminho + leque de quads → sem triângulos
      const mid = ids.map(i => { const p = add(mul(this.R.v[i], 0.5), mul(cp, 0.5)); const c = this.bvh.closest(p); return this._newVert(c.point, c.normal); });
      const ci = this._newVert(cp, cn);
      for (let k = 0; k < n; k++) this.R.addFace([ids[k], ids[(k + 1) % n], mid[(k + 1) % n], mid[k]]);
      for (let k = 0; k < n; k += 2) this.R.addFace([mid[k], mid[(k + 1) % n], mid[(k + 2) % n], ci]);
    } else {
      const ci = this._newVert(cp, cn);
      for (let k = 0; k < n; k++) this.R.addFace([ids[k], ids[(k + 1) % n], ci]);
    }
    this.rings.pop(); this.lastRing = null; this.refresh();
    this.toast(n % 2 === 0 && n >= 6 ? 'Cap aplicado somente com quads.' : 'Cap aplicado (número ímpar de segmentos: inclui triângulos).');
  }

  // ---------- pincel de relaxar ----------
  _brush(xy) {
    if (!xy || (this.mode !== 'relax' && this.mode !== 'move' && this.mode !== 'density')) { if (!this._ringDrag) this.svg.innerHTML = ''; return; }
    const col = this.mode === 'density' ? (arguments[1] ? '#2ebfff' : '#ff8c1f') : this.mode === 'move' ? '#ffa21f' : '#2ee6ff';
    this.svg.innerHTML = `<circle cx="${xy[0]}" cy="${xy[1]}" r="${this.opt.brushPx}" fill="none" stroke="${col}" stroke-width="1.5"/><circle cx="${xy[0]}" cy="${xy[1]}" r="2" fill="${col}"/>`;
  }
  _relaxStart(e) {
    e.stopImmediatePropagation(); e.preventDefault();
    this.push();
    const apply = ev => {
      const [, , x, y] = this._ndc(ev); this._brush([x, y]);
      const ids = [];
      this.R.v.forEach((p, i) => { if (!p) return; const s = this._screen(p); if (Math.hypot(s[0] - x, s[1] - y) < this.opt.brushPx) ids.push(i); });
      if (ids.length) { relaxVerts(this.R, this.bvh, ids, { strength: 0.35, iters: 1 }); this.refresh(); }
    };
    apply(e);
    this._drag(apply);
  }
  relaxAll() { this.push(); relaxVerts(this.R, this.bvh, this.R.v.map((_, i) => i), { strength: 0.5, iters: 4 }); this.refresh(); }

  // ---------- remesh automático ----------
  remesh() {
    if (!this.bvh) return;
    this.push();
    let target = this.opt.remeshFaces, keep = this.opt.keepDrawn !== false && this.R.stats().faces > 0;
    if (keep) {
      // densidade casada com a topologia desenhada (menos triângulos na costura)
      let L = 0, n = 0; for (const e of this.R.edges().values()) { L += dist(this.R.v[e.a], this.R.v[e.b]); n++; }
      const hd = L / (n || 1); target = Math.max(200, Math.min(20000, Math.round(surfaceArea(this.bvh) / (hd * hd))));
    }
    const field = this.opt.method !== 'grid';
    const r = field
      ? remeshField(this.bvh, { faces: target, adaptivity: this.opt.adaptivity ?? 0.35, curveAlign: this.opt.curveAlign ?? 1, sharp: this.opt.sharp !== false, guides: this.guides, density: this.density, symmetry: this.opt.symmetry ? this.opt.symAxis : null })
      : remeshQuads(this.bvh, { faces: target, levels: this.opt.levels, sharp: this.opt.sharp !== false, outerOnly: this.opt.outerOnly !== false });
    // mantém a topologia desenhada (olhos, boca, articulações) e costura o remesh em volta
    if (keep) { const k = this._mergeKeep(r.mesh); this.rings = []; this.pending = []; this.lastRing = null; this.refresh(); this.toast(`Remesh em volta da topologia desenhada: ${k.added} quads novos, ${k.stitched} borda(s) costurada(s)${k.tris ? `, ${k.tris} triângulos de transição` : ''}${k.filled ? `, ${k.filled} furo(s) fechado(s)` : ''}${k.openings ? `; ${k.openings} abertura(s) interna(s) mantida(s) (olho/boca)` : ''}${k.unmatched ? `; ${k.unmatched} peça(s) sem buraco para costurar` : ''}.`); return; }
    this.R = r.mesh; this.rings = []; this.pending = []; this.lastRing = null;
    if (this.opt.symmetry) { this.keepHalf(); if (field) this._centerSeam(); }
    this.refresh();
    const s = this.R.stats();
    this.toast(`Remesh ${field ? 'guiado pela forma' : 'em grade'}: ${s.faces} quads, ${s.poles} polos, ${s.open ? s.open + ' arestas de borda' : 'malha fechada'}${r.snapped ? `, ${r.snapped} vértices nas quinas` : ''}${field && (this.guides.length || this.density.length) ? ` (${this.guides.length} guia(s), ${this.density.length} pincelada(s) de densidade)` : ''} · ${(r.ms / 1000).toFixed(1)} s.`);
  }
  _mergeKeep(M) {
    const D = this.R;
    // tamanho médio da aresta do remesh
    let L = 0, n = 0; for (const e of M.edges().values()) { L += dist(M.v[e.a], M.v[e.b]); n++; } const h = L / (n || 1);
    // triângulos da topologia desenhada para medir distância
    const tri = []; for (const f of D.f) if (f) for (let k = 1; k + 1 < f.length; k++) tri.push(...D.v[f[0]], ...D.v[f[k]], ...D.v[f[k + 1]]);
    const B = new TriBVH(new Float32Array(tri));
    // tira do remesh o que encosta no desenhado (com uma folga de ~1 aresta para a costura)
    // peças desenhadas (componentes conexos): cada uma precisa de um buraco próprio no remesh para costurar.
    // Se as peças estão perto uma da outra (olhos e boca), a folga padrão junta tudo num buraco só; então a folga
    // diminui até separar
    const nPatch = (() => { const par = new Map(), fd = x => { while (par.get(x) !== x) { par.set(x, par.get(par.get(x))); x = par.get(x); } return x; };
      for (const f of D.f) if (f) { for (const i of f) if (!par.has(i)) par.set(i, i); for (let k = 1; k < f.length; k++) par.set(fd(f[k]), fd(f[0])); }
      return new Set([...par.keys()].map(fd)).size; })();
    const M0 = M.snapshot();
    const holesOf = () => { M._edges = null; const out = [], sn = new Set(); for (const e of M.boundaryEdges()) { const k = e.a + ',' + e.b; if (sn.has(k)) continue; const Lp = borderLoop(M, e.a, e.b); if (!Lp) continue; for (let i = 0; i < Lp.ids.length; i++) { const a = Lp.ids[i], b = Lp.ids[(i + 1) % Lp.ids.length]; sn.add(a + ',' + b); sn.add(b + ',' + a); } if (Lp.closed && Lp.ids.length >= 6) out.push(Lp); } return out.length; };
    for (const [mc, mv] of [[0.55, 0.3], [0.4, 0.15], [0.3, 0.05], [0.2, 0]]) {
      M.restore(M0);
      M.f.forEach((f, fi) => { if (!f) return; const c = M.faceCenter(f); if (B.closest(c, h * mc) || (mv && f.some(i => B.closest(M.v[i], h * mv)))) M.f[fi] = null; });
      // vértice "gravata-borboleta" (dois buracos encostando num vértice só): a borda não fecha um contorno simples
      for (let it = 0; it < 6; it++) {
        M._edges = null; const deg = new Map(); for (const e of M.boundaryEdges()) { deg.set(e.a, (deg.get(e.a) || 0) + 1); deg.set(e.b, (deg.get(e.b) || 0) + 1); }
        const bad = new Set([...deg].filter(([, d]) => d > 2).map(([i]) => i)); if (!bad.size) break;
        M.f.forEach((f, fi) => { if (f && f.some(i => bad.has(i))) M.f[fi] = null; });
      }
      // ilhas que sobraram entre as peças desenhadas (meia dúzia de quads soltos): fora
      { const par = new Map(), fd = x => { while (par.get(x) !== x) { par.set(x, par.get(par.get(x))); x = par.get(x); } return x; };
        M.f.forEach(f => { if (!f) return; for (const i of f) if (!par.has(i)) par.set(i, i); for (let k = 1; k < f.length; k++) par.set(fd(f[k]), fd(f[0])); });
        const cnt = new Map(); M.f.forEach(f => { if (f) { const r = fd(f[0]); cnt.set(r, (cnt.get(r) || 0) + 1); } });
        M.f.forEach((f, fi) => { if (f && cnt.get(fd(f[0])) < 12) M.f[fi] = null; }); }
      if (holesOf() >= nPatch) break;
    }
    M._edges = null;
    const used = new Set(); M.f.forEach(f => f && f.forEach(i => used.add(i)));
    // junta na malha desenhada
    const map = new Map(); M.v.forEach((p, i) => { if (p && used.has(i)) map.set(i, D.addVert(p, M.n[i])); });
    let added = 0; for (const f of M.f) if (f) { D.f.push(f.map(i => map.get(i))); added++; }
    D._edges = null;
    // bordas: cada borda do desenhado (externa) costura na borda do remesh mais perto
    const loops = [], seen = new Set();
    for (const e of D.boundaryEdges()) { const k = e.a + ',' + e.b; if (seen.has(k)) continue; const Lp = borderLoop(D, e.a, e.b); if (!Lp) continue; for (let i = 0; i < Lp.ids.length; i++) { const a = Lp.ids[i], b = Lp.ids[(i + 1) % Lp.ids.length]; seen.add(a + ',' + b); seen.add(b + ',' + a); } loops.push(Lp); }
    const newSet = new Set(map.values());
    const isNew = Lp => Lp.ids.filter(i => newSet.has(i)).length > Lp.ids.length / 2;
    const cen = Lp => mul(Lp.ids.reduce((s, i) => add(s, D.v[i]), [0, 0, 0]), 1 / Lp.ids.length);
    const rad = (Lp, c) => Math.max(...Lp.ids.map(i => dist(D.v[i], c)));
    const drawn = loops.filter(l => !isNew(l) && l.closed), holes = loops.filter(l => isNew(l) && l.closed);
    let stitched = 0, tris = 0, unmatched = 0; const usedH = new Set();
    // só a borda externa de cada peça costura (a interna é abertura: olho, boca); pareamento global pelo menor custo
    const patchOf = (() => { const par = new Map(), fd = x => { while (par.get(x) !== x) { par.set(x, par.get(par.get(x))); x = par.get(x); } return x; };
      for (const f of D.f) if (f && !f.some(i => newSet.has(i))) { for (const i of f) if (!par.has(i)) par.set(i, i); for (let k = 1; k < f.length; k++) par.set(fd(f[k]), fd(f[0])); }
      return i => par.has(i) ? fd(i) : -1; })();
    const outer = new Map();
    for (const Ld of drawn) { const p = patchOf(Ld.ids[0]), r = rad(Ld, cen(Ld)); if (!outer.has(p) || outer.get(p).r < r) outer.set(p, { L: Ld, r }); }
    const pairs = [];
    for (const { L: Ld, r: rd } of outer.values()) { const cd = cen(Ld);
      for (const Lh of holes) { const ch = cen(Lh), rh = rad(Lh, ch); if (rh < rd * 0.6 || dist(cd, ch) > rd * 0.5 + h) continue; pairs.push({ Ld, Lh, c: dist(cd, ch) + Math.abs(rh - rd) }); } }
    pairs.sort((a, b) => a.c - b.c);
    const usedD = new Set();
    for (const { Ld, Lh } of pairs) {
      if (usedD.has(Ld) || usedH.has(Lh)) continue; usedD.add(Ld); usedH.add(Lh);
      const r = bridgeLoops(D, Lh, Ld, 0, this.bvh, (p, nn) => this._newVert(p, nn)); stitched++; tris += r.tris;
    }
    // furos que sobraram (folga apertada entre peças, sobra da costura): fecha com Grid Fill ou leque. Aberturas do
    // desenho (olho, boca: todos os vértices são do desenho) ficam abertas
    let filled = 0;
    const openKey = new Set(drawn.filter(L => !usedD.has(L)).map(L => L.ids.slice().sort((x, y) => x - y).join(',')));
    for (let pass = 0; pass < 2; pass++) {
      D._edges = null; const sn = new Set(), rest = [];
      for (const e of D.boundaryEdges()) { const k = e.a + ',' + e.b; if (sn.has(k)) continue; const Lp = borderLoop(D, e.a, e.b); if (!Lp) continue; for (let i = 0; i < Lp.ids.length; i++) { const a = Lp.ids[i], b = Lp.ids[(i + 1) % Lp.ids.length]; sn.add(a + ',' + b); sn.add(b + ',' + a); } if (Lp.closed && Lp.ids.length <= 32 && !openKey.has(Lp.ids.slice().sort((x, y) => x - y).join(','))) rest.push(Lp); }
      if (!rest.length) break;
      for (const Lh of rest) {
        const r = Lh.ids.length >= 4 ? gridFill(D, Lh, this.bvh, (p, nn) => this._newVert(p, nn), 0) : null;
        if (!r?.ok) { if (Lh.ids.length === 3) D.f.push(Lh.ids.slice()); else { const c = this._newVert(cen(Lh)); for (let i = 0; i < Lh.ids.length; i++) D.f.push([Lh.ids[i], Lh.ids[(i + 1) % Lh.ids.length], c]); } tris += Lh.ids.length; }
        D._edges = null; filled++;
      }
    }
    const openings = drawn.length - outer.size;
    return { added, stitched, tris, unmatched: outer.size - stitched, openings, filled };
  }
  // depois do keepHalf num remesh guiado: a borda do meio fica em zigue-zague perto do plano; gruda no plano e solda
  // vértices que ficaram colados, para o espelho fechar sem fresta
  _centerSeam() {
    const R = this.R, ax = this.opt.symAxis;
    let L = 0, n = 0; for (const e of R.edges().values()) { L += dist(R.v[e.a], R.v[e.b]); if (++n > 3000) break; } const h = L / (n || 1);
    const bv = new Set(); for (const e of R.boundaryEdges()) { bv.add(e.a); bv.add(e.b); }
    const onPlane = [...bv].filter(i => Math.abs(R.v[i][ax]) < h * 1.2);
    for (const i of onPlane) { const p = R.v[i].slice(); p[ax] = 0; const c = this.bvh.closest(p); const q = c ? c.point.slice() : p; q[ax] = 0; R.v[i] = q; }
    // solda pares muito próximos no plano
    for (let a = 0; a < onPlane.length; a++) for (let b = a + 1; b < onPlane.length; b++) {
      const i = onPlane[a], j = onPlane[b]; if (!R.v[i] || !R.v[j]) continue;
      if (dist(R.v[i], R.v[j]) < h * 0.35) R.weld(i, j);
    }
    R.f = R.f.map(f => f && f.length >= 3 ? f : null); R._edges = null;
  }
  // com simetria: fica só com o lado positivo (o outro é espelhado ao usar)
  keepHalf() {
    const ax = this.opt.symAxis, tol = this.bvh.radius * 0.01;
    this.R.f.forEach((f, fi) => { if (f && f.some(i => this.R.v[i][ax] < -tol)) this.R.f[fi] = null; });
    const used = new Set(); this.R.f.forEach(f => f && f.forEach(i => used.add(i)));
    this.R.v.forEach((p, i) => { if (p && !used.has(i)) { this.R.v[i] = null; this.R.n[i] = null; } else if (p && Math.abs(p[ax]) < tol) p[ax] = 0; });
    this.R._edges = null;
  }

  // ---------- saída ----------
  result() { return this.opt.symmetry ? this.R.mirrored(this.opt.symAxis, this.bvh.radius * 0.002) : this.R; }
}

function setPos(g, arr) { g.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3)); g.computeBoundingSphere(); }
function segDist(x, y, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy;
  let t = l ? ((x - a[0]) * dx + (y - a[1]) * dy) / l : 0; t = Math.max(0, Math.min(1, t));
  return Math.hypot(x - a[0] - t * dx, y - a[1] - t * dy);
}
// matcap cinza (argila) feito na hora
function makeMatcap() {
  const c = document.createElement('canvas'); c.width = c.height = 256; const g = c.getContext('2d');
  const gr = g.createRadialGradient(100, 90, 10, 128, 128, 128);
  gr.addColorStop(0, '#e8e6e2'); gr.addColorStop(0.45, '#a9a6a1'); gr.addColorStop(0.85, '#55534f'); gr.addColorStop(1, '#2a2927');
  g.fillStyle = gr; g.fillRect(0, 0, 256, 256);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}
