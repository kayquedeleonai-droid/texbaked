// TexBaked: vista 3D (resultado, PBR) e vista 2D da textura.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { sunVector } from './baker.js';

export class Viewport {
  constructor(canvas, renderer) {
    this.canvas = canvas;
    this.R = renderer;
    this.mode = 'baked';
    this.acLight = 1;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0b0b0b);
    this.camera = new THREE.PerspectiveCamera(40, 1, 0.01, 1000);
    this.camera.position.set(3, 2.4, 4);
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;

    const pmrem = new THREE.PMREMGenerator(renderer);
    this.envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;

    this.modelGroup = new THREE.Group();
    this.scene.add(this.modelGroup);

    // luzes da prévia PBR
    this.hemi = new THREE.HemisphereLight(0xffffff, 0x444444, 1);
    this.sun = new THREE.DirectionalLight(0xffffff, 2);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 0.02;
    this.scene.add(this.hemi, this.sun, this.sun.target);
    this.pointLights = [0, 1, 2].map(() => {
      const l = new THREE.PointLight(0xffffff, 0, 0, 2);
      l.castShadow = true; l.shadow.mapSize.set(1024, 1024); l.shadow.bias = -0.002;
      this.scene.add(l); return l;
    });

    // gizmos
    this.gizmos = new THREE.Group(); this.scene.add(this.gizmos);
    this.sunArrow = new THREE.Group();
    const sunMat = new THREE.MeshBasicMaterial({ color: 0xffd27a, depthTest: false, transparent: true });
    this.sunBall = new THREE.Mesh(new THREE.SphereGeometry(1, 20, 12), sunMat);
    this.sunLine = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 1, 0)]),
      new THREE.LineDashedMaterial({ color: 0xffd27a, dashSize: 0.06, gapSize: 0.04, depthTest: false, transparent: true, opacity: .8 }));
    this.sunArrow.add(this.sunBall, this.sunLine);
    this.sunBall.renderOrder = this.sunLine.renderOrder = 10;
    this.gizmos.add(this.sunArrow);
    this.sunArrow.visible = false; // só aparece depois que um modelo é carregado
    this.pointBalls = [0, 1, 2].map(i => {
      const m = new THREE.Mesh(new THREE.SphereGeometry(1, 20, 12), new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false, transparent: true }));
      const halo = new THREE.Mesh(new THREE.SphereGeometry(1, 20, 12), new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: .12, depthWrite: false }));
      m.add(halo); m.userData = { index: i, halo }; m.renderOrder = 11; m.visible = false;
      this.gizmos.add(m); return m;
    });

    this.grid = new THREE.GridHelper(10, 20, 0x5a1214, 0x222222);
    this.grid.material.transparent = true; this.grid.material.opacity = 0.7;
    this.scene.add(this.grid);

    this.tc = new TransformControls(this.camera, canvas);
    this.tc.setSize(0.8);
    this.tcHelper = this.tc.getHelper();
    this.scene.add(this.tcHelper);
    this.tc.detach();
    this.tc.addEventListener('dragging-changed', e => { this.controls.enabled = !e.value; if (!e.value) this.onPointDragEnd?.(); });
    this.tc.addEventListener('objectChange', () => {
      const o = this.tc.object; if (!o || !this.bounds) return;
      const rel = o.position.clone().sub(this.bounds.center).divideScalar(this.bounds.radius);
      this.onPointMove?.(o.userData.index, [rel.x, rel.y, rel.z]);
    });

    // vista 2D
    this.flatScene = new THREE.Scene();
    this.flatCam = new THREE.OrthographicCamera(-1, 1, 1, -1, -1, 1);
    this.checker = makeChecker();
    this.flatBg = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial({ map: this.checker }));
    this.flatPlane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: 0xffffff }));
    this.flatPlane.position.set(0.5, 0.5, 0);
    this.flatBg.position.set(0.5, 0.5, -0.1); this.flatBg.scale.set(0.5, 0.5, 1);
    this.uvLines = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0xe1252b, transparent: true, opacity: 0.55 }));
    this.uvLines.position.z = 0.1; this.uvLines.visible = false;
    this.flatScene.add(this.flatBg, this.flatPlane, this.uvLines);
    this.flatView = { x: 0.5, y: 0.5, zoom: 1 };
    this.flatSet = 0;
    this._bindFlat();

    this.raycaster = new THREE.Raycaster();
    canvas.addEventListener('pointerdown', e => this._pick(e));

    this.meshes = [];
    this.resize();
    new ResizeObserver(() => this.resize()).observe(canvas.parentElement);
    this.loop = this.loop.bind(this);
    requestAnimationFrame(this.loop);
  }

  resize() {
    const el = this.canvas.parentElement;
    const w = el.clientWidth, h = el.clientHeight;
    this.R.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.R.setSize(w, h, false);
    this.camera.aspect = w / Math.max(h, 1); this.camera.updateProjectionMatrix();
    this.w = w; this.h = h;
    this._updateFlatCam();
  }

  setModel(model, textures) {
    for (const m of this.meshes) { this.modelGroup.remove(m); m.material.dispose(); }
    this.meshes = [];
    this.model = model; this.bounds = model.bounds;
    const { center, radius, box } = model.bounds;
    model.sets.forEach((s, i) => {
      const mesh = new THREE.Mesh(s.geometry, new THREE.MeshBasicMaterial());
      mesh.castShadow = mesh.receiveShadow = true;
      mesh.userData.set = i;
      this.modelGroup.add(mesh); this.meshes.push(mesh);
    });
    this.grid.scale.setScalar(radius * 0.45);
    this.grid.position.set(center.x, box.min.y - radius * 0.002, center.z);
    const sc = this.sun.shadow.camera;
    sc.left = sc.bottom = -radius * 1.1; sc.right = sc.top = radius * 1.1; sc.near = 0.01 * radius; sc.far = radius * 5;
    sc.updateProjectionMatrix();
    this.sun.shadow.normalBias = radius * 0.01;
    this.sunBall.scale.setScalar(radius * 0.06);
    this.pointBalls.forEach(b => b.scale.setScalar(radius * 0.035));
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

  refreshMaterials() {
    if (!this.model) return;
    this.meshes.forEach((mesh, i) => {
      const tex = (this.textures && this.textures[i]) || {};
      const out = this.outputs && this.outputs[i];
      if (this.mode === 'baked' && out) {
        if (!(mesh.material.isMeshBasicMaterial)) { mesh.material.dispose(); mesh.material = new THREE.MeshBasicMaterial(); }
        mesh.material.map = out.rt.texture;
        mesh.material.color.setScalar(this.acLight);
        mesh.material.side = THREE.DoubleSide;
        mesh.material.needsUpdate = true;
      } else {
        if (!mesh.material.isMeshStandardMaterial) { mesh.material.dispose(); mesh.material = new THREE.MeshStandardMaterial(); }
        const m = mesh.material;
        m.map = tex.base || null; m.color.set(tex.base ? 0xffffff : 0xc8c8c8);
        m.normalMap = tex.normal || null;
        m.normalScale.set(this.normalStrength ?? 1, (this.normalDX ? -1 : 1) * (this.normalStrength ?? 1));
        m.roughnessMap = tex.rough || tex.orm || null; m.roughness = (tex.rough || tex.orm) ? 1 : (this.defaultRough ?? 0.6);
        m.metalnessMap = tex.metal || tex.orm || null; m.metalness = (tex.metal || tex.orm) ? 1 : 0;
        m.aoMap = tex.ao || tex.orm || null;
        m.emissiveMap = tex.emissive || null; m.emissive.set(tex.emissive ? 0xffffff : 0x000000);
        m.envMap = this.envTex; m.envMapIntensity = 0.25;
        m.side = THREE.DoubleSide;
        m.needsUpdate = true;
      }
    });
    this._updateFlatTex();
  }

  setOutputs(outputs) { this.outputs = outputs; this.refreshMaterials(); }

  setMode(mode) {
    this.mode = mode;
    if (mode === 'flat' && this.tc.object) this.tc.detach();
    this.refreshMaterials();
  }

  setFlatSet(i) { this.flatSet = i; this._updateFlatTex(); this._buildUVLines(); }

  updateLights(S) {
    if (!this.bounds) return;
    const { center, radius } = this.bounds;
    const L = sunVector(S.sun);
    this.hemi.color.set(S.sky.skyColor); this.hemi.groundColor.set(S.sky.groundColor);
    this.hemi.intensity = S.sky.enabled ? S.sky.intensity * 1.1 : 0;
    this.sun.color.set(S.sun.color);
    this.sun.intensity = S.sun.enabled ? S.sun.intensity : 0;
    this.sun.position.copy(center).addScaledVector(L, radius * 2.5);
    this.sun.target.position.copy(center);
    this.sunArrow.visible = S.sun.enabled;
    this.sunBall.position.copy(center).addScaledVector(L, radius * 1.9);
    this.sunBall.material.color.set(S.sun.color);
    this.sunLine.geometry.setFromPoints([center.clone(), this.sunBall.position.clone()]);
    this.sunLine.computeLineDistances();
    this.sunLine.material.dashSize = radius * 0.05; this.sunLine.material.gapSize = radius * 0.035;
    const pts = S.points || [];
    for (let i = 0; i < 3; i++) {
      const p = pts[i], ball = this.pointBalls[i], pl = this.pointLights[i];
      if (!p) { ball.visible = false; pl.intensity = 0; if (this.tc.object === ball) this.tc.detach(); continue; }
      const pos = new THREE.Vector3(...p.pos).multiplyScalar(radius).add(center);
      if (!(this.tc.dragging && this.tc.object === ball)) ball.position.copy(pos);
      ball.visible = true;
      ball.material.color.set(p.color);
      ball.material.opacity = p.enabled ? 1 : 0.35;
      ball.userData.halo.material.color.set(p.color);
      ball.userData.halo.scale.setScalar(Math.max(p.size * radius / ball.scale.x, 1.2));
      pl.color.set(p.color);
      pl.position.copy(pos);
      pl.distance = p.range * radius;
      pl.decay = 1.2;
      pl.intensity = p.enabled ? p.intensity * radius * radius * 0.9 : 0;
      pl.shadow.camera.near = radius * 0.01; pl.shadow.camera.far = p.range * radius;
    }
  }

  selectPoint(i) {
    const b = this.pointBalls[i];
    if (b && b.visible && this.mode !== 'flat') this.tc.attach(b); else this.tc.detach();
    this.onSelectPoint?.(this.tc.object ? i : -1);
  }

  _pick(e) {
    if (this.mode === 'flat' || !this.gizmos.visible || e.button !== 0) return;
    if (this.tc.dragging || this.tc.axis) return;
    const r = this.canvas.getBoundingClientRect();
    const p = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    this.raycaster.setFromCamera(p, this.camera);
    const hit = this.raycaster.intersectObjects(this.pointBalls.filter(b => b.visible), false)[0];
    if (hit) this.selectPoint(hit.object.userData.index);
  }

  // ---- 2D ----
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
    const pts = new Float32Array((uv.length / 6) * 3 * 2 * 3);
    let o = 0;
    for (let t = 0; t < uv.length; t += 6) {
      for (let e = 0; e < 3; e++) {
        const a = t + e * 2, b = t + ((e + 1) % 3) * 2;
        pts[o++] = uv[a]; pts[o++] = uv[a + 1]; pts[o++] = 0;
        pts[o++] = uv[b]; pts[o++] = uv[b + 1]; pts[o++] = 0;
      }
    }
    this.uvLines.geometry.dispose();
    this.uvLines.geometry = new THREE.BufferGeometry();
    this.uvLines.geometry.setAttribute('position', new THREE.BufferAttribute(pts, 3));
  }

  loop() {
    requestAnimationFrame(this.loop);
    const R = this.R;
    const prevAuto = R.autoClear;
    R.autoClear = true;
    R.setRenderTarget(null);
    R.setClearColor(0x0b0b0b, 1);
    if (this.mode === 'flat') {
      R.shadowMap.enabled = false;
      R.render(this.flatScene, this.flatCam);
    } else {
      this.controls.update();
      R.shadowMap.enabled = this.mode === 'pbr';
      const pbr = this.mode === 'pbr' || !(this.outputs && this.outputs.some(Boolean));
      this.hemi.visible = this.sun.visible = pbr;
      this.pointLights.forEach(l => l.visible = pbr);
      R.toneMapping = pbr ? THREE.ACESFilmicToneMapping : THREE.NoToneMapping;
      R.toneMappingExposure = 1;
      // as bolinhas das luzes mantêm um tamanho visível na tela
      if (this.bounds) {
        { const d = this.sunBall.position.distanceTo(this.camera.position); this.sunBall.scale.setScalar(Math.max(this.bounds.radius * 0.035, d * 0.018)); }
        for (const b of this.pointBalls) if (b.visible) {
          const d = b.position.distanceTo(this.camera.position);
          b.scale.setScalar(Math.max(this.bounds.radius * 0.03, d * 0.012));
        }
      }
      R.render(this.scene, this.camera);
      R.toneMapping = THREE.NoToneMapping;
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
