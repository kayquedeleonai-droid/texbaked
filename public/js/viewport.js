// TexBaked: vista 3D (resultado, PBR, comparação) e vista 2D da textura.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { RectAreaLightUniformsLib } from 'three/addons/lights/RectAreaLightUniformsLib.js';
import { sunVector, lightDir, rectAxes, MAX_LIGHTS } from './baker.js';

RectAreaLightUniformsLib.init();

export class Viewport {
  constructor(canvas, renderer) {
    this.canvas = canvas;
    this.R = renderer;
    this.mode = 'baked';
    this.acLight = 1;
    this.split = 0.5;
    this.scene = new THREE.Scene();
    this.bgColor = new THREE.Color(0x0b0b0b);
    this.scene.background = this.bgColor;
    this.camera = new THREE.PerspectiveCamera(40, 1, 0.01, 1000);
    this.camera.position.set(3, 2.4, 4);
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;

    this.pmrem = new THREE.PMREMGenerator(renderer);
    this.roomEnv = this.pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.envTex = this.roomEnv;

    this.modelGroup = new THREE.Group();
    this.scene.add(this.modelGroup);

    this.hemi = new THREE.HemisphereLight(0xffffff, 0x444444, 1);
    this.sun = new THREE.DirectionalLight(0xffffff, 2);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.bias = -0.0004;
    this.scene.add(this.hemi, this.sun, this.sun.target);
    this.pLights = [];
    for (let i = 0; i < MAX_LIGHTS; i++) {
      const p = new THREE.PointLight(0xffffff, 0, 0, 1.2); p.castShadow = i < 2; p.shadow.mapSize.set(512, 512); p.shadow.bias = -0.002;
      const s = new THREE.SpotLight(0xffffff, 0, 0, 0.6, 0.3, 1.2); s.castShadow = i < 2; s.shadow.mapSize.set(1024, 1024); s.shadow.bias = -0.0005;
      const r = new THREE.RectAreaLight(0xffffff, 0, 1, 1);
      this.scene.add(p, s, s.target, r);
      this.pLights.push({ p, s, r });
    }

    this.gizmos = new THREE.Group(); this.scene.add(this.gizmos);
    this.sunBall = new THREE.Mesh(new THREE.SphereGeometry(1, 20, 12), new THREE.MeshBasicMaterial({ color: 0xffd27a, depthTest: false, transparent: true }));
    this.sunLine = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 1, 0)]),
      new THREE.LineDashedMaterial({ color: 0xffd27a, dashSize: 0.06, gapSize: 0.04, depthTest: false, transparent: true, opacity: .8 }));
    this.sunBall.renderOrder = this.sunLine.renderOrder = 10;
    this.sunGroup = new THREE.Group(); this.sunGroup.add(this.sunBall, this.sunLine); this.sunGroup.visible = false;
    this.gizmos.add(this.sunGroup);
    this.lightGiz = [];
    for (let i = 0; i < MAX_LIGHTS; i++) {
      const g = new THREE.Group(); g.userData.index = i; g.visible = false;
      const ball = new THREE.Mesh(new THREE.SphereGeometry(1, 20, 12), new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false, transparent: true }));
      ball.renderOrder = 11; ball.userData.index = i;
      const lineMat = new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.7, depthTest: false });
      const cone = new THREE.LineSegments(new THREE.BufferGeometry(), lineMat); cone.renderOrder = 11;
      const rect = new THREE.LineLoop(new THREE.BufferGeometry(), lineMat); rect.renderOrder = 11;
      const rectFill = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.25, side: THREE.DoubleSide, depthWrite: false }));
      rectFill.userData.index = i;
      g.add(ball, cone, rect, rectFill);
      Object.assign(g.userData, { ball, cone, rect, rectFill, lineMat });
      this.gizmos.add(g); this.lightGiz.push(g);
    }

    this.grid = new THREE.GridHelper(10, 20, 0x5a1214, 0x222222);
    this.grid.material.transparent = true; this.grid.material.opacity = 0.7;
    this.scene.add(this.grid);

    this.tc = new TransformControls(this.camera, canvas);
    this.tc.setSize(0.8);
    this.tcHelper = this.tc.getHelper();
    this.scene.add(this.tcHelper);
    this.tc.detach();
    this.tc.addEventListener('dragging-changed', e => { this.controls.enabled = !e.value; if (!e.value) this.onLightDragEnd?.(); });
    this.tc.addEventListener('objectChange', () => {
      const o = this.tc.object; if (!o || !this.bounds) return;
      const rel = o.position.clone().sub(this.bounds.center).divideScalar(this.bounds.radius);
      this.onLightMove?.(o.userData.index, [rel.x, rel.y, rel.z]);
    });

    this.flatScene = new THREE.Scene();
    this.flatCam = new THREE.OrthographicCamera(-1, 1, 1, -1, -1, 1);
    this.checker = makeChecker();
    this.flatBg = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: this.checker }));
    this.flatBg.position.set(0.5, 0.5, -0.1);
    this.flatPlane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: 0xffffff }));
    this.flatPlane.position.set(0.5, 0.5, 0);
    this.uvLines = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0xe1252b, transparent: true, opacity: 0.55 }));
    this.uvLines.position.z = 0.1; this.uvLines.visible = false;
    this.flatScene.add(this.flatBg, this.flatPlane, this.uvLines);
    this.flatView = { x: 0.5, y: 0.5, zoom: 1 };
    this.flatSet = 0;
    this._bindFlat();

    this.paintOn = false;
    this.brushRing = new THREE.Mesh(new THREE.RingGeometry(0.9, 1, 40), new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.85, depthTest: false, side: THREE.DoubleSide }));
    this.brushRing.renderOrder = 20; this.brushRing.visible = false;
    this.scene.add(this.brushRing);
    this.brushSize = 0.08;

    this.raycaster = new THREE.Raycaster();
    canvas.addEventListener('pointerdown', e => this._down(e));
    canvas.addEventListener('pointermove', e => this._move(e));
    window.addEventListener('pointerup', () => this._up());

    this.meshes = []; this.bakedMats = []; this.pbrMats = [];
    this.resize();
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.loop = this.loop.bind(this);
    requestAnimationFrame(this.loop);
  }

  resize() {
    const w = this.canvas.clientWidth || this.canvas.parentElement.clientWidth, h = this.canvas.clientHeight || this.canvas.parentElement.clientHeight;
    this.R.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.R.setSize(w, h, false);
    this.camera.aspect = w / Math.max(h, 1); this.camera.updateProjectionMatrix();
    this.w = w; this.h = h;
    this._updateFlatCam();
  }

  setModel(model, textures) {
    for (const m of this.meshes) this.modelGroup.remove(m);
    [...this.bakedMats, ...this.pbrMats].forEach(m => m.dispose());
    this.meshes = []; this.bakedMats = []; this.pbrMats = [];
    this.model = model; this.bounds = model.bounds;
    const { center, radius, box } = model.bounds;
    model.sets.forEach((s, i) => {
      const b = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
      const p = new THREE.MeshStandardMaterial({ side: THREE.DoubleSide });
      const mesh = new THREE.Mesh(s.geometry, b);
      mesh.castShadow = mesh.receiveShadow = true;
      mesh.userData.set = i;
      this.modelGroup.add(mesh); this.meshes.push(mesh); this.bakedMats.push(b); this.pbrMats.push(p);
    });
    this.grid.scale.setScalar(radius * 0.45);
    this.grid.position.set(center.x, box.min.y - radius * 0.002, center.z);
    const sc = this.sun.shadow.camera;
    sc.left = sc.bottom = -radius * 1.1; sc.right = sc.top = radius * 1.1; sc.near = 0.01 * radius; sc.far = radius * 5;
    sc.updateProjectionMatrix();
    this.sun.shadow.normalBias = radius * 0.01;
    this.camera.near = radius * 0.01; this.camera.far = radius * 100; this.camera.updateProjectionMatrix();
    this.frame();
    this.textures = textures;
    this.refreshMaterials();
    this._buildUVLines();
  }

  frame() {
    if (!this.bounds) return;
    const { center, radius } = this.bounds;
    const dir = new THREE.Vector3(0.75, 0.55, 1).normalize();
    this.camera.position.copy(center).addScaledVector(dir, radius * 2.9);
    this.controls.target.copy(center);
    this.controls.update();
    this.flatView = { x: 0.5, y: 0.5, zoom: 1 }; this._updateFlatCam();
  }

  setTextures(textures) { this.textures = textures; this.refreshMaterials(); }
  setOutputs(outputs) { this.outputs = outputs; this.refreshMaterials(); }
  hasOutputs() { return !!(this.outputs && this.outputs.some(Boolean)); }

  refreshMaterials() {
    if (!this.model) return;
    this.meshes.forEach((mesh, i) => {
      const tex = (this.textures && this.textures[i]) || {};
      const out = this.outputs && this.outputs[i];
      const b = this.bakedMats[i];
      const map = out ? out.rt.texture : null;
      if (b.map !== map) { b.map = map; b.needsUpdate = true; }
      b.color.setScalar(this.acLight);
      const m = this.pbrMats[i];
      m.map = tex.base || null; m.color.set(tex.base ? 0xffffff : 0xc8c8c8);
      m.normalMap = tex.normal || null;
      m.normalScale.set(this.normalStrength ?? 1, ((tex.normalDirectX || this.normalDX) ? -1 : 1) * (this.normalStrength ?? 1));
      m.roughnessMap = tex.rough || tex.orm || null; m.roughness = (tex.rough || tex.orm) ? 1 : (this.defaultRough ?? 0.6);
      m.metalnessMap = tex.metal || tex.orm || null; m.metalness = (tex.metal || tex.orm) ? 1 : 0;
      m.aoMap = tex.ao || tex.orm || null;
      m.emissiveMap = tex.emissive || null; m.emissive.set(tex.emissive ? 0xffffff : 0x000000);
      m.envMap = this.envTex;
      m.needsUpdate = true;
    });
    this._updateFlatTex();
  }

  setMode(mode) {
    this.mode = mode;
    if (mode === 'flat' && this.tc.object) this.tc.detach();
    this.refreshMaterials();
  }

  setHDR(tex, { background = false, rotation = 0 } = {}) {
    if (this._hdrSrc !== tex) {
      if (this.envTex && this.envTex !== this.roomEnv) this.envTex.dispose();
      if (tex) tex.mapping = THREE.EquirectangularReflectionMapping;
      this.envTex = tex ? this.pmrem.fromEquirectangular(tex).texture : this.roomEnv;
      this._hdrSrc = tex;
    }
    this.scene.background = tex && background ? tex : this.bgColor;
    this.scene.backgroundRotation.set(0, THREE.MathUtils.degToRad(rotation), 0);
    this.scene.backgroundBlurriness = 0.08;
    this.envRot = THREE.MathUtils.degToRad(rotation);
    this.refreshMaterials();
  }

  setFlatSet(i) { this.flatSet = i; this._updateFlatTex(); this._buildUVLines(); }

  updateLights(S) {
    if (!this.bounds) return;
    const { center, radius } = this.bounds;
    const L = sunVector(S.sun);
    const hdri = S.sky.mode === 'hdri' && this._hdrSrc;
    this.hemi.color.set(S.sky.skyColor); this.hemi.groundColor.set(S.sky.groundColor);
    this.hemi.intensity = S.sky.enabled && !hdri ? S.sky.intensity * 1.1 : 0;
    this.pbrMats.forEach(m => { m.envMapIntensity = hdri ? (S.sky.enabled ? S.sky.hdriIntensity : 0) : 0.25; m.envMapRotation.set(0, this.envRot || 0, 0); });
    this.sun.color.set(S.sun.color);
    this.sun.intensity = S.sun.enabled ? S.sun.intensity : 0;
    this.sun.position.copy(center).addScaledVector(L, radius * 2.5);
    this.sun.target.position.copy(center);
    this.sunGroup.visible = S.sun.enabled;
    this.sunBall.position.copy(center).addScaledVector(L, radius * 1.9);
    this.sunBall.material.color.set(S.sun.color);
    this.sunLine.geometry.setFromPoints([center.clone(), this.sunBall.position.clone()]);
    this.sunLine.computeLineDistances();
    this.sunLine.material.dashSize = radius * 0.05; this.sunLine.material.gapSize = radius * 0.035;
    const lights = S.lights || [];
    for (let i = 0; i < MAX_LIGHTS; i++) {
      const l = lights[i], g = this.lightGiz[i], pl = this.pLights[i];
      pl.p.intensity = pl.s.intensity = pl.r.intensity = 0;
      if (!l) { g.visible = false; if (this.tc.object === g) this.tc.detach(); continue; }
      const pos = new THREE.Vector3(...l.pos).multiplyScalar(radius).add(center);
      if (!(this.tc.dragging && this.tc.object === g)) g.position.copy(pos);
      g.visible = true;
      const { ball, cone, rect, rectFill, lineMat } = g.userData;
      ball.material.color.set(l.color); ball.material.opacity = l.enabled ? 1 : 0.35;
      lineMat.color.set(l.color); rectFill.material.color.set(l.color);
      const dir = lightDir(l);
      cone.visible = l.type === 'spot'; rect.visible = rectFill.visible = l.type === 'rect'; ball.visible = l.type !== 'rect';
      if (l.type === 'spot') {
        const len = radius * 0.6, r = Math.tan(THREE.MathUtils.degToRad(l.angle / 2)) * len;
        const t = Math.abs(dir.y) < 0.99 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
        const u = new THREE.Vector3().crossVectors(dir, t).normalize(), v = new THREE.Vector3().crossVectors(dir, u);
        const ring = a => dir.clone().multiplyScalar(len).addScaledVector(u, Math.cos(a) * r).addScaledVector(v, Math.sin(a) * r);
        const pts = [];
        for (let k = 0; k < 4; k++) pts.push(new THREE.Vector3(), ring(k * Math.PI / 2));
        for (let k = 0; k < 24; k++) pts.push(ring(k / 24 * Math.PI * 2), ring((k + 1) / 24 * Math.PI * 2));
        cone.geometry.dispose(); cone.geometry = new THREE.BufferGeometry().setFromPoints(pts);
      }
      if (l.type === 'rect') {
        const { u, v } = rectAxes(l, radius);
        const c = [u.clone().negate().sub(v), u.clone().sub(v), u.clone().add(v), u.clone().negate().add(v)];
        rect.geometry.dispose(); rect.geometry = new THREE.BufferGeometry().setFromPoints(c);
        rectFill.geometry.dispose();
        rectFill.geometry = new THREE.BufferGeometry().setFromPoints([c[0], c[1], c[2], c[0], c[2], c[3], new THREE.Vector3(), dir.clone().multiplyScalar(radius * 0.25), new THREE.Vector3()]);
      }
      if (!l.enabled) continue;
      const col = new THREE.Color(l.color);
      if (l.type === 'point') {
        pl.p.distance = l.range * radius; pl.p.intensity = l.intensity * radius * radius * 0.9;
        pl.p.color.copy(col); pl.p.position.copy(pos);
      } else if (l.type === 'spot') {
        pl.s.distance = l.range * radius; pl.s.intensity = l.intensity * radius * radius * 0.9;
        pl.s.angle = THREE.MathUtils.degToRad(l.angle / 2); pl.s.penumbra = l.blend;
        pl.s.color.copy(col); pl.s.position.copy(pos); pl.s.target.position.copy(pos).add(dir);
      } else {
        pl.r.color.copy(col); pl.r.intensity = l.intensity * 1.2;
        pl.r.width = l.width * radius; pl.r.height = l.height * radius;
        pl.r.position.copy(pos); pl.r.lookAt(pos.clone().add(dir));
      }
    }
  }

  selectLight(i) {
    const g = this.lightGiz[i];
    if (g && g.visible && this.mode !== 'flat') { this.tc.attach(g); this.tcHelper.visible = this.gizmos.visible; } else this.tc.detach();
    this.onSelectLight?.(this.tc.object ? i : -1);
  }

  _ndc(e) {
    const r = this.canvas.getBoundingClientRect();
    return new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  }
  _modelHit(e) {
    this.raycaster.setFromCamera(this._ndc(e), this.camera);
    return this.raycaster.intersectObjects(this.meshes, false)[0];
  }
  _down(e) {
    if (this.mode === 'flat' || e.button !== 0) return;
    if (this.paintOn) {
      const hit = this._modelHit(e);
      if (hit) { this.painting = { sign: e.shiftKey || e.altKey ? -1 : 1 }; this.controls.enabled = false; this._paintAt(hit); }
      return;
    }
    if (!this.gizmos.visible || this.tc.dragging || this.tc.axis) return;
    this.raycaster.setFromCamera(this._ndc(e), this.camera);
    const objs = this.lightGiz.filter(g => g.visible).flatMap(g => [g.userData.ball, g.userData.rectFill].filter(o => o.visible));
    const hit = this.raycaster.intersectObjects(objs, false)[0];
    if (hit) this.selectLight(hit.object.userData.index);
  }
  _move(e) {
    if (!this.paintOn || this.mode === 'flat' || !this.bounds) { this.brushRing.visible = false; return; }
    const hit = this._modelHit(e);
    this.brushRing.visible = !!hit;
    if (hit) {
      const n = hit.face.normal.clone().transformDirection(hit.object.matrixWorld);
      this.brushRing.position.copy(hit.point).addScaledVector(n, this.bounds.radius * 0.003);
      this.brushRing.lookAt(hit.point.clone().add(n));
      this.brushRing.scale.setScalar(this.brushSize * this.bounds.radius);
      this.brushRing.material.color.set(e.shiftKey || e.altKey ? 0x5aa0ff : 0xffd27a);
      if (this.painting) this._paintAt(hit);
    }
  }
  _up() { if (this.painting) { this.painting = null; this.controls.enabled = true; this.onPaintEnd?.(); } }
  _paintAt(hit) {
    const geo = hit.object.geometry, f = hit.face;
    const P = geo.attributes.position, U = geo.attributes.uv;
    const a = new THREE.Vector3().fromBufferAttribute(P, f.a), b = new THREE.Vector3().fromBufferAttribute(P, f.b), c = new THREE.Vector3().fromBufferAttribute(P, f.c);
    const ua = new THREE.Vector2().fromBufferAttribute(U, f.a), ub = new THREE.Vector2().fromBufferAttribute(U, f.b), uc = new THREE.Vector2().fromBufferAttribute(U, f.c);
    const wArea = new THREE.Vector3().crossVectors(b.clone().sub(a), c.clone().sub(a)).length();
    const uArea = Math.abs((ub.x - ua.x) * (uc.y - ua.y) - (uc.x - ua.x) * (ub.y - ua.y));
    const scale = wArea > 0 ? Math.sqrt(uArea / wArea) : 0;
    this.onPaint?.({ set: hit.object.userData.set, uv: hit.uv.clone(), radius: this.brushSize * this.bounds.radius * scale, sign: this.painting.sign });
  }

  _bindFlat() {
    let drag = null;
    this.canvas.addEventListener('wheel', e => {
      if (this.mode !== 'flat') return;
      e.preventDefault();
      const before = this._flatPoint(e);
      this.flatView.zoom = THREE.MathUtils.clamp(this.flatView.zoom * Math.exp(-e.deltaY * 0.0015), 0.3, 64);
      this._updateFlatCam();
      const after = this._flatPoint(e);
      this.flatView.x += before.x - after.x; this.flatView.y += before.y - after.y;
      this._updateFlatCam();
    }, { passive: false });
    this.canvas.addEventListener('pointerdown', e => { if (this.mode === 'flat') { drag = { x: e.clientX, y: e.clientY, vx: this.flatView.x, vy: this.flatView.y }; this.canvas.setPointerCapture(e.pointerId); } });
    this.canvas.addEventListener('pointermove', e => {
      if (!drag || this.mode !== 'flat') return;
      const s = this._flatScale();
      this.flatView.x = drag.vx - (e.clientX - drag.x) / s; this.flatView.y = drag.vy + (e.clientY - drag.y) / s;
      this._updateFlatCam();
    });
    this.canvas.addEventListener('pointerup', () => { drag = null; });
  }
  _flatScale() { return Math.min(this.w, this.h) * 0.9 * this.flatView.zoom; }
  _flatPoint(e) {
    const r = this.canvas.getBoundingClientRect(), s = this._flatScale();
    return { x: this.flatView.x + (e.clientX - r.left - r.width / 2) / s, y: this.flatView.y - (e.clientY - r.top - r.height / 2) / s };
  }
  _updateFlatCam() {
    if (!this.w) return;
    const s = this._flatScale(), hw = this.w / 2 / s, hh = this.h / 2 / s;
    const c = this.flatCam;
    c.left = this.flatView.x - hw; c.right = this.flatView.x + hw; c.top = this.flatView.y + hh; c.bottom = this.flatView.y - hh;
    c.updateProjectionMatrix();
    this.checker.repeat.set(16, 16);
  }
  _updateFlatTex() {
    const out = this.outputs && this.outputs[this.flatSet];
    const m = this.flatPlane.material;
    const tex = this.textures && this.textures[this.flatSet];
    m.map = out ? out.rt.texture : (tex && tex.base) || null;
    m.needsUpdate = true;
    this.flatPlane.visible = !!m.map;
  }
  _buildUVLines() {
    const set = this.model && this.model.sets[this.flatSet];
    if (!set) return;
    const uv = set.geometry.attributes.uv.array;
    const pts = new Float32Array((uv.length / 6) * 18);
    let o = 0;
    for (let t = 0; t < uv.length; t += 6) for (let e = 0; e < 3; e++) {
      const a = t + e * 2, b = t + ((e + 1) % 3) * 2;
      pts[o++] = uv[a]; pts[o++] = uv[a + 1]; pts[o++] = 0; pts[o++] = uv[b]; pts[o++] = uv[b + 1]; pts[o++] = 0;
    }
    this.uvLines.geometry.dispose();
    this.uvLines.geometry = new THREE.BufferGeometry();
    this.uvLines.geometry.setAttribute('position', new THREE.BufferAttribute(pts, 3));
  }

  _renderScene(pbr, viewport) {
    const R = this.R;
    this.meshes.forEach((m, i) => { m.material = pbr ? this.pbrMats[i] : this.bakedMats[i]; });
    this.hemi.visible = this.sun.visible = pbr;
    this.pLights.forEach(l => { l.p.visible = l.s.visible = l.r.visible = pbr; });
    R.shadowMap.enabled = pbr;
    R.toneMapping = pbr ? THREE.ACESFilmicToneMapping : THREE.NoToneMapping;
    if (viewport) { R.setScissorTest(true); R.setScissor(...viewport); }
    R.render(this.scene, this.camera);
    if (viewport) R.setScissorTest(false);
    R.toneMapping = THREE.NoToneMapping;
  }

  loop() {
    requestAnimationFrame(this.loop);
    const R = this.R;
    const prevAuto = R.autoClear;
    R.autoClear = true;
    R.setRenderTarget(null);
    R.setClearColor(0x0b0b0b, 1);
    if (this.mapActive && this.mapScene) {
      R.shadowMap.enabled = false;
      this.controls.update();
      R.toneMapping = THREE.NoToneMapping;
      R.render(this.mapScene, this.camera);
    } else if (this.mode === 'flat') {
      R.shadowMap.enabled = false;
      R.render(this.flatScene, this.flatCam);
    } else {
      this.controls.update();
      if (this.bounds) {
        const sd = this.sunBall.position.distanceTo(this.camera.position);
        this.sunBall.scale.setScalar(Math.max(this.bounds.radius * 0.035, sd * 0.018));
        for (const g of this.lightGiz) if (g.visible) {
          const d = g.position.distanceTo(this.camera.position);
          g.userData.ball.scale.setScalar(Math.max(this.bounds.radius * 0.025, d * 0.012));
        }
      }
      const baked = this.hasOutputs();
      if (this.mode === 'compare' && baked) {
        const x = Math.round(this.w * this.split);
        this._renderScene(true, [0, 0, x, this.h]);
        this._renderScene(false, [x, 0, this.w - x, this.h]);
      } else {
        this._renderScene(this.mode === 'pbr' || !baked);
      }
    }
    R.autoClear = prevAuto;
  }
}

function makeChecker() {
  const c = document.createElement('canvas'); c.width = c.height = 16;
  const g = c.getContext('2d');
  g.fillStyle = '#151515'; g.fillRect(0, 0, 16, 16);
  g.fillStyle = '#1d1d1d'; g.fillRect(0, 0, 8, 8); g.fillRect(8, 8, 8, 8);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.magFilter = THREE.NearestFilter;
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
