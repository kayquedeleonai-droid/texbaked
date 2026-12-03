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
import { remeshQuads, relaxVerts } from './remesh.js';

export class RetopoTool {
  constructor({ view, toast, onChange }) {
    this.view = view; this.toast = toast; this.onChange = onChange;
    this.active = false;
    this.mode = 'draw';
    this.opt = { ringCount: 12, bridgeSegs: 2, autoBridge: true, symmetry: false, symAxis: 0, brushPx: 60, remeshFaces: 1500, levels: 1, xray: false };
    this.R = new RMesh();
    this.undo = []; this.redo = [];
    this.pending = [];
    this.rings = [];          // [{ ids, closed }]
    this.lastRing = null;     // para refazer o último anel com outra contagem
    this.hoverV = -1; this.hoverE = null;

    this.group = new THREE.Group(); this.group.visible = false; view.scene.add(this.group);
    this.refMat = new THREE.MeshMatcapMaterial({ matcap: makeMatcap(), side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 2, polygonOffsetUnits: 2 });
    this.refMesh = null;
    this.faceMat = new THREE.MeshBasicMaterial({ color: 0xe1252b, transparent: true, opacity: 0.28, side: THREE.DoubleSide, depthWrite: false });
    this.faces3d = new THREE.Mesh(new THREE.BufferGeometry(), this.faceMat); this.faces3d.renderOrder = 2;
    this.edges3d = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.95 })); this.edges3d.renderOrder = 3;
    this.ghost3d = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0x2ee6ff, transparent: true, opacity: 0.35 })); this.ghost3d.renderOrder = 3;
    this.pts3d = new THREE.Points(new THREE.BufferGeometry(), new THREE.PointsMaterial({ size: 7, sizeAttenuation: false, vertexColors: true, transparent: true, depthTest: true })); this.pts3d.renderOrder = 4;
    this.cursor3d = new THREE.Mesh(new THREE.RingGeometry(0.7, 1, 24), new THREE.MeshBasicMaterial({ color: 0xffe14d, side: THREE.DoubleSide, depthTest: false, transparent: true })); this.cursor3d.renderOrder = 6; this.cursor3d.visible = false;
    this.group.add(this.faces3d, this.edges3d, this.ghost3d, this.pts3d, this.cursor3d);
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
  }

  // ---------- referência ----------
  setReference(model, file = null) {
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
    const R = this.R, eps = this.eps || 0;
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
    R.v.forEach((p, i) => {
      if (!p) return; pp.push(...off(i));
      const col = i === this.hoverV ? [1, 0.25, 0.2] : pend.has(i) ? [1, 0.88, 0.3] : [1, 1, 1];
      pc.push(...col);
    });
    setPos(this.pts3d.geometry, pp); this.pts3d.geometry.setAttribute('color', new THREE.Float32BufferAttribute(pc, 3));
    // muitos pontos (remesh): bolinhas menores para não virar uma nuvem
    const nv = pp.length / 3; this.pts3d.material.size = nv > 2500 ? 0 : nv > 600 ? 4 : 7; this.pts3d.visible = nv <= 2500 || pend.size > 0;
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
    if (this.mode === 'relax') { const [, , x, y] = this._ndc(e); this._brush([x, y]); }
    const h = this._hit(e);
    this.cursor3d.visible = !!h && this.mode === 'draw';
    if (h) { this.cursor3d.position.set(...add(h.point, mul(h.normal, this.eps * 2))); this.cursor3d.lookAt(...add(h.point, h.normal)); }
    const v = this.mode === 'draw' ? this._pickVert(e) : -1;
    if (v !== this.hoverV) { this.hoverV = v; this.refresh(); }
  }
  _wheel(e) {
    if (!this.active || !this._ringDrag) return;
    e.preventDefault(); e.stopImmediatePropagation();
    this.opt.ringCount = Math.max(3, Math.min(64, this.opt.ringCount + (e.deltaY < 0 ? 1 : -1) * (e.shiftKey ? 4 : 1)));
    this._drawEllipse(); this.onChange?.(this.stats());
  }
  _down(e) {
    if (!this.active || !this.bvh || e.button !== 0 || e.altKey) return;
    if (this.mode === 'ring') return this._ringStart(e);
    if (this.mode === 'relax') return this._relaxStart(e);
    // desenhar
    if (e.shiftKey) {
      const v = this._pickVert(e);
      e.stopImmediatePropagation(); e.preventDefault();
      if (v >= 0) { this.push(); this.R.removeVert(v); this.pending = this.pending.filter(x => x !== v); this.hoverV = -1; this.refresh(); return; }
      const fi = this._pickFace(e); if (fi >= 0) { this.push(); this.R.removeFace(fi); this.refresh(); }
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      const ed = this._pickBorder(e);
      if (ed) { e.stopImmediatePropagation(); e.preventDefault(); return this._extendStart(e, ed); }
    }
    const v = this._pickVert(e);
    if (v >= 0) { e.stopImmediatePropagation(); e.preventDefault(); return this._moveStart(e, v); }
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
      const mid = { clientX: r.left + (d.a[0] + d.b[0]) / 2, clientY: r.top + (d.a[1] + d.b[1]) / 2 };
      this.makeRing({ ra: d.ra, rb: d.rb, rm: this._ray(mid) });
    });
  }
  _drawEllipse() {
    const d = this._ringDrag;
    if (!d) { this.svg.innerHTML = ''; return; }
    const [x1, y1] = d.a, [x2, y2] = d.b, cx = (x1 + x2) / 2, cy = (y1 + y2) / 2, L = Math.hypot(x2 - x1, y2 - y1) / 2, ang = Math.atan2(y2 - y1, x2 - x1) * 180 / Math.PI;
    let dots = '';
    const n = this.opt.ringCount;
    for (let k = 0; k < n; k++) { const t = k / n * Math.PI * 2, px = Math.cos(t) * L, py = Math.sin(t) * L * 0.32; const ca = Math.cos(ang * Math.PI / 180), sa = Math.sin(ang * Math.PI / 180); dots += `<circle cx="${cx + px * ca - py * sa}" cy="${cy + px * sa + py * ca}" r="3.2" fill="#ffe14d"/>`; }
    this.svg.innerHTML = `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#ffe14d" stroke-dasharray="5 4" stroke-width="1.5"/>
      <ellipse cx="${cx}" cy="${cy}" rx="${L}" ry="${L * 0.32}" transform="rotate(${ang} ${cx} ${cy})" fill="none" stroke="#ffe14d" stroke-width="2"/>${dots}
      <text x="${cx}" y="${cy - L * 0.32 - 10}" fill="#ffe14d" font-size="15" font-weight="700" text-anchor="middle" font-family="Barlow Semi Condensed, sans-serif">${n} pontos · roda do mouse muda</text>`;
  }
  // corta a referência pelo plano que contém os dois raios e faz o anel
  makeRing(params, { redo = false } = {}) {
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
    if (this.opt.autoBridge && prev && prev.closed === ring.closed && prev.ids.every(i => this.R.alive(i))) {
      if (prev.ids.length === ids.length) { this.bridge(prev, ring); bridged = true; }
      else this.toast(`Loop com ${ids.length} segmentos e anterior com ${prev.ids.length}: bridge não aplicado. Use o mesmo número de segmentos.`);
    }
    this.rings.push(ring);
    this.refresh();
    if (!redo) this.toast(`Loop de ${N} segmentos${loop.closed ? '' : ' (aberto: a referência tem borda nesta seção)'}${bridged ? `, bridge com ${this.opt.bridgeSegs} loop(s) intermediário(s)` : ''}.`);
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
  bridgeLast() {
    if (this.rings.length < 2) return this.toast('Crie dois loops primeiro.');
    const A = this.rings[this.rings.length - 2], B = this.rings[this.rings.length - 1];
    if (A.ids.length !== B.ids.length) return this.toast(`Número de segmentos diferente (${A.ids.length} e ${B.ids.length}).`);
    this.push(); this.bridge(A, B); this.lastRing = null; this.refresh();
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
    if (!xy || this.mode !== 'relax') { if (!this._ringDrag) this.svg.innerHTML = ''; return; }
    this.svg.innerHTML = `<circle cx="${xy[0]}" cy="${xy[1]}" r="${this.opt.brushPx}" fill="rgba(46,230,255,.08)" stroke="#2ee6ff" stroke-width="1.5"/>`;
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
    const r = remeshQuads(this.bvh, { faces: this.opt.remeshFaces, levels: this.opt.levels });
    this.R = r.mesh; this.rings = []; this.pending = []; this.lastRing = null;
    if (this.opt.symmetry) this.keepHalf();
    this.refresh();
    const s = this.R.stats();
    this.toast(`Remesh: ${s.faces} quads, ${s.poles} polos, ${s.open ? s.open + ' arestas de borda' : 'malha fechada'} (${r.ms} ms).`);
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
