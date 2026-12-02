// TexBaked: motor de bake na GPU.
//
// Ideia: cada triângulo é desenhado "aberto" na sua UV (gl_Position = uv), então
// cada pixel da textura recebe a posição e a normal do ponto do modelo que ele
// representa. Em cima disso:
//  1. Luz do céu + oclusão: centenas de direções numa esfera; para cada uma, um
//     mapa de profundidade (sombra) do modelo inteiro diz se aquele ponto enxerga
//     o céu. Guardamos a oclusão e a "normal dobrada" (para onde o ponto mais
//     enxerga o céu), num mapa de luz.
//  2. Sol: várias direções dentro do disco do sol (sombra macia).
//  3. Luzes pontuais: mapa de sombra em cubo, com o ponto de luz sacudido dentro
//     do raio da lâmpada (sombra macia).
//  4. Composição na resolução final: cor, normal map, rugosidade, metal, AO e
//     emissivo do Painter + o mapa de luz => uma textura só, com margem (padding).
import * as THREE from 'three';

const ATLAS_COLS = 4, ATLAS_ROWS = 2, BATCH = ATLAS_COLS * ATLAS_ROWS;

export const QUALITY = {
  preview: { lightRes: 512, sky: 48, sun: 8, point: 4, gi: 32, giFilter: 3, bounces: 1, shadowTile: 512, sunTile: 1024, pointTile: 512, giTile: 256, msaa: 0, maxOut: 1024 },
  draft: { lightRes: 1024, sky: 128, sun: 24, point: 12, gi: 96, giFilter: 3, bounces: 1, shadowTile: 1024, sunTile: 2048, pointTile: 1024, giTile: 512, msaa: 4, maxOut: 4096 },
  good: { lightRes: 2048, sky: 256, sun: 48, point: 24, gi: 192, giFilter: 3, bounces: 2, shadowTile: 1024, sunTile: 2048, pointTile: 1024, giTile: 512, msaa: 4, maxOut: 4096 },
  max: { lightRes: 2048, sky: 512, sun: 96, point: 48, gi: 384, giFilter: 4, bounces: 2, shadowTile: 2048, sunTile: 4096, pointTile: 2048, giTile: 1024, msaa: 4, maxOut: 4096 },
};

const nextFrame = () => new Promise(r => requestAnimationFrame(() => r()));

// ---------------- shaders ----------------
const HEAD = `precision highp float;\nprecision highp int;\nprecision highp sampler2D;\n`;

const DEPTH_VS = HEAD + `
in vec3 position;
uniform mat4 modelViewMatrix, projectionMatrix;
out vec3 vView;
void main(){ vec4 mv = modelViewMatrix*vec4(position,1.); vView = mv.xyz; gl_Position = projectionMatrix*mv; }`;
const DEPTH_FS = HEAD + `
in vec3 vView; uniform float depthScale; uniform int radial;
layout(location=0) out vec4 o;
void main(){ float d = radial==1 ? length(vView) : -vView.z; o = vec4(d/depthScale,0.,0.,1.); }`;

const UV_VS = HEAD + `
in vec3 position; in vec3 normal; in vec2 uv; in vec4 tangent;
out vec3 vPos; out vec3 vN; out vec2 vUv; out vec4 vT;
void main(){ vPos=position; vN=normal; vUv=uv; vT=tangent; gl_Position=vec4(uv*2.-1.,0.,1.); }`;

// acumula céu (bent normal + AO) ou sol (visibilidade), 8 direções por passada
const DIR_FS = HEAD + `
in vec3 vPos; in vec3 vN; in vec2 vUv; in vec4 vT;
uniform sampler2D atlas; uniform vec2 atlasTexel;
uniform mat4 views[8]; uniform vec3 dirs[8]; uniform int count;
uniform float halfSize, depthScale, weight, shadowTexelWorld, pcf;
uniform vec4 skyMask; uniform vec4 dirMask;
layout(location=0) out vec4 oSky; layout(location=1) out vec4 oDir; layout(location=2) out vec4 oMask;
float sampleTile(int i, vec2 st){
  vec2 tile = vec2(float(i%4), float(i/4));
  vec2 lo = atlasTexel*0.5*vec2(4.,2.), hi = vec2(1.)-lo;
  return texture(atlas, (tile + clamp(st,lo,hi)) / vec2(4.,2.)).r;
}
void main(){
  vec3 N = normalize(vN);
  float fp = max(length(dFdx(vPos)), length(dFdy(vPos)));
  vec3 accD = vec3(0.); float accV = 0., accS = 0.;
  for(int i=0;i<8;i++){
    if(i>=count) break;
    vec3 d = dirs[i];
    float c = dot(N,d);
    if(c<=0.) continue;
    float slope = sqrt(max(1.-c*c,0.))/max(c,0.08);
    vec3 P = vPos + N*(shadowTexelWorld*1.2 + fp*0.6);
    vec4 v = views[i]*vec4(P,1.);
    vec2 st = v.xy/halfSize*0.5+0.5;
    float z = -v.z/depthScale;
    float bias = (shadowTexelWorld*(1.0+slope*1.5))/depthScale;
    float vis;
    if(pcf>0.5){
      vec2 o = atlasTexel*vec2(4.,2.)*0.75; vis=0.;
      vis += step(z-bias, sampleTile(i, st+vec2(-o.x,-o.y)));
      vis += step(z-bias, sampleTile(i, st+vec2( o.x,-o.y)));
      vis += step(z-bias, sampleTile(i, st+vec2(-o.x, o.y)));
      vis += step(z-bias, sampleTile(i, st+vec2( o.x, o.y)));
      vis *= 0.25;
    } else vis = step(z-bias, sampleTile(i, st));
    accD += d*vis*c; accV += vis*c; accS += vis;
  }
  oSky = skyMask * vec4(accD*weight, accV*weight);
  oDir = dirMask * accS*weight;
  oMask = vec4(1.);
}`;

// luzes pontuais: mapa de sombra em cubo (6 quadros num atlas 3x2)
const POINT_FS = HEAD + `
in vec3 vPos; in vec3 vN; in vec2 vUv; in vec4 vT;
uniform sampler2D atlas; uniform vec2 atlasTexel;
uniform mat4 views[6]; uniform vec3 lightPos; uniform float depthScale, weight, shadowTexelWorld;
uniform vec4 dirMask;
layout(location=0) out vec4 oSky; layout(location=1) out vec4 oDir; layout(location=2) out vec4 oMask;
void main(){
  vec3 N = normalize(vN);
  float fp = max(length(dFdx(vPos)), length(dFdy(vPos)));
  vec3 L = lightPos - vPos; float dist = length(L); vec3 l = L/max(dist,1e-6);
  float c = dot(N,l);
  float vis = 0.;
  if(c>0.){
    float texW = shadowTexelWorld*dist;
    vec3 P = vPos + N*(texW*1.2 + fp*0.6);
    vec3 D = P - lightPos; vec3 a = abs(D);
    int f = a.x>=a.y && a.x>=a.z ? (D.x>0.?0:1) : (a.y>=a.z ? (D.y>0.?2:3) : (D.z>0.?4:5));
    vec4 v = views[f]*vec4(P,1.);
    vec2 st = (v.xy/max(-v.z,1e-6))*0.5+0.5;
    vec2 lo = atlasTexel*0.5*vec2(3.,2.); st = clamp(st, lo, vec2(1.)-lo);
    vec2 tile = vec2(float(f%3), float(f/3));
    float zs = texture(atlas, (tile+st)/vec2(3.,2.)).r;
    float slope = sqrt(max(1.-c*c,0.))/max(c,0.08);
    float bias = texW*(1.0+slope*1.5)/depthScale;
    vis = step(length(v.xyz)/depthScale - bias, zs);
  }
  oSky = vec4(0.);
  oDir = dirMask*vis*weight;
  oMask = vec4(1.);
}`;

const QUAD_VS = HEAD + `
in vec3 position; out vec2 vUv;
void main(){ vUv = position.xy*0.5+0.5; gl_Position = vec4(position.xy,0.,1.); }`;

// margem (padding): pixels vazios recebem a média dos vizinhos preenchidos
const DILATE3_FS = HEAD + `
in vec2 vUv; uniform sampler2D t0, t1, tm; uniform vec2 texel;
layout(location=0) out vec4 o0; layout(location=1) out vec4 o1; layout(location=2) out vec4 om;
void main(){
  float m = texture(tm, vUv).r;
  if(m>0.){ o0=texture(t0,vUv); o1=texture(t1,vUv); om=vec4(1.); return; }
  vec4 s0=vec4(0.), s1=vec4(0.); float n=0.;
  for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){
    if(x==0&&y==0) continue;
    vec2 q = vUv + vec2(float(x),float(y))*texel;
    float mm = texture(tm,q).r;
    if(mm>0.){ s0+=texture(t0,q); s1+=texture(t1,q); n+=1.; }
  }
  if(n>0.){ o0=s0/n; o1=s1/n; om=vec4(1.); } else { o0=vec4(0.); o1=vec4(0.); om=vec4(0.); }
}`;

const DILATE1_FS = HEAD + `
in vec2 vUv; uniform sampler2D t0; uniform vec2 texel; uniform int first;
layout(location=0) out vec4 o0;
void main(){
  vec4 c = texture(t0, vUv);
  if(first==1 && c.a>0.) { o0 = vec4(c.rgb/c.a, 1.); return; }
  if(c.a>0.) { o0 = vec4(c.rgb, 1.); return; }
  vec3 s=vec3(0.); float n=0.;
  for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){
    if(x==0&&y==0) continue;
    vec4 q = texture(t0, vUv+vec2(float(x),float(y))*texel);
    if(q.a>0.){ s += first==1 ? q.rgb/q.a : q.rgb; n+=1.; }
  }
  o0 = n>0. ? vec4(s/n,1.) : vec4(0.);
}`;

const ENCODE_FS = HEAD + `
in vec2 vUv; uniform sampler2D t0; uniform vec3 fill;
layout(location=0) out vec4 o0;
void main(){ vec4 c = texture(t0,vUv); o0 = vec4(c.a>0. ? c.rgb : fill, 1.); }`;

// luz comum (céu, sol, lâmpadas) usada pela composição e pela radiosidade
const LIGHT_CHUNK = `
uniform vec3 up, skyColor, groundColor; uniform float skyInt;
uniform vec3 sunDir, sunColor;
uniform vec3 pPos[3], pColor[3]; uniform float pRange[3];
vec3 skyRad(vec3 n){ float t = clamp(dot(n,up)*0.5+0.5,0.,1.); t = t*t*(3.-2.*t); return mix(groundColor, skyColor, t); }
// luz direta (sol + lâmpadas) com a visibilidade já assada em dv; spec recebe o brilho
vec3 directLight(vec3 P, vec3 N, vec3 Ng, vec4 dv, float shininess, float specGain, out vec3 spec){
  vec3 E = vec3(0.); spec = vec3(0.);
  float nl = max(dot(N, sunDir), 0.);
  float gate = smoothstep(-0.05, 0.12, dot(Ng, sunDir));
  vec3 c = sunColor * dv.r * gate;
  E += c*nl; spec += c*pow(nl, shininess)*specGain;
  for(int i=0;i<3;i++){
    if(pRange[i]<=0.) continue;
    vec3 L = pPos[i]-P; float d = length(L); vec3 l = L/max(d,1e-6);
    float x = d/pRange[i];
    float win = clamp(1.-x*x*x*x, 0., 1.); win*=win;
    float att = win / (1. + 16.*x*x);
    float vis = i==0 ? dv.g : (i==1 ? dv.b : dv.a);
    float nli = max(dot(N,l),0.);
    float gi = smoothstep(-0.05, 0.12, dot(Ng,l));
    vec3 ci = pColor[i]*att*vis*gi;
    E += ci*nli; spec += ci*pow(nli, shininess)*specGain;
  }
  return E;
}
`;

// radiosidade: quanta luz cada ponto devolve (cor difusa x luz que recebe + emissivo)
const RAD_FS = HEAD + `
in vec3 vPos; in vec3 vN; in vec2 vUv; in vec4 vT;
uniform sampler2D tBase, tMetal, tEmis, tSky, tDir, tBounce;
uniform vec4 chMetal; uniform float hasEmis, emisInt, bounceAmt;
layout(location=0) out vec4 o;
` + LIGHT_CHUNK + `
void main(){
  vec3 base = texture(tBase, vUv, 2.5).rgb;
  float metal = clamp(dot(texture(tMetal, vUv, 2.5), chMetal), 0., 1.);
  vec3 Ng = normalize(vN);
  vec4 sky = texture(tSky, vUv);
  vec3 bent = length(sky.xyz)>1e-5 ? normalize(sky.xyz) : Ng;
  vec3 sp;
  vec3 E = skyRad(bent)*clamp(sky.a,0.,1.)*skyInt + directLight(vPos, Ng, Ng, texture(tDir, vUv), 1., 0., sp)
         + texture(tBounce, vUv).rgb*bounceAmt;
  vec3 rad = base*(1.-metal)*E;
  if(hasEmis>0.5) rad += texture(tEmis, vUv, 2.5).rgb*emisInt;
  o = vec4(rad, 1.);
}`;

// atlas da luz rebatida: cor (radiosidade) e profundidade da face de trás mais próxima
// (usa a normal e não a ordem dos vértices: funciona mesmo com faces invertidas no arquivo)
const GI_DEPTH_VS = HEAD + `
in vec3 position; in vec3 normal; in vec2 uv;
uniform mat4 modelViewMatrix, projectionMatrix;
out vec3 vView; out vec2 vUv; out vec3 vN;
void main(){ vec4 mv = modelViewMatrix*vec4(position,1.); vView = mv.xyz; vUv = uv; vN = normal; gl_Position = projectionMatrix*mv; }`;
const GI_DEPTH_FS = HEAD + `
in vec3 vView; in vec2 vUv; in vec3 vN; uniform float depthScale; uniform sampler2D tRad; uniform vec3 camDir;
layout(location=0) out vec4 o;
void main(){
  if(dot(vN, camDir) > 0.) discard; // só as faces viradas para longe da câmera (para o ponto que recebe a luz)
  o = vec4(texture(tRad, vUv).rgb, -vView.z/depthScale);
}`;

// coleta da luz rebatida: o raio que sai do ponto bate numa face de trás => recebe a cor dela
const GATHER_FS = HEAD + `
in vec3 vPos; in vec3 vN; in vec2 vUv; in vec4 vT;
uniform sampler2D atlas; uniform vec2 atlasTexel;
uniform mat4 views[8]; uniform vec3 dirs[8]; uniform int count;
uniform float halfSize, depthScale, weight, shadowTexelWorld;
layout(location=0) out vec4 o;
void main(){
  vec3 N = normalize(vN);
  float fp = max(length(dFdx(vPos)), length(dFdy(vPos)));
  vec3 acc = vec3(0.);
  for(int i=0;i<8;i++){
    if(i>=count) break;
    vec3 d = dirs[i];
    float c = dot(N,d);
    if(c<=0.) continue;
    vec3 P = vPos + N*(shadowTexelWorld*1.0 + fp*0.6);
    vec4 v = views[i]*vec4(P,1.);
    vec2 st = clamp(v.xy/halfSize*0.5+0.5, atlasTexel*2., 1.-atlasTexel*2.);
    vec2 tile = vec2(float(i%4), float(i/4));
    vec4 s = texture(atlas, (tile+st)/vec2(4.,2.));
    float z = -v.z/depthScale;
    if(s.a < z - shadowTexelWorld*0.5/depthScale) acc += s.rgb*c;
  }
  o = vec4(acc*weight, 1.);
}`;

// G-buffer em UV (posição e normal) para o filtro da luz rebatida
const GBUF_FS = HEAD + `
in vec3 vPos; in vec3 vN; in vec2 vUv; in vec4 vT;
uniform vec3 center; uniform float radius;
layout(location=0) out vec4 o0; layout(location=1) out vec4 o1;
void main(){ o0 = vec4((vPos-center)/radius, 1.); o1 = vec4(normalize(vN), 1.); }`;

// filtro à-trous que respeita a geometria: suaviza a luz rebatida sem vazar entre peças
const ATROUS_FS = HEAD + `
in vec2 vUv; uniform sampler2D tSrc, tPos, tNrm; uniform vec2 texel; uniform float stepPx, sigmaP;
layout(location=0) out vec4 o;
void main(){
  vec4 p0 = texture(tPos, vUv);
  if(p0.a <= 0.){ o = texture(tSrc, vUv); return; }
  vec3 n0 = texture(tNrm, vUv).xyz;
  float h[5] = float[5](1./16., 1./4., 3./8., 1./4., 1./16.);
  vec3 sum = vec3(0.); float ws = 0.;
  for(int y=-2;y<=2;y++) for(int x=-2;x<=2;x++){
    vec2 q = vUv + vec2(float(x),float(y))*texel*stepPx;
    vec4 pq = texture(tPos, q);
    if(pq.a <= 0.) continue;
    vec3 nq = texture(tNrm, q).xyz;
    vec3 dp = pq.xyz - p0.xyz;
    float w = h[x+2]*h[y+2] * exp(-dot(dp,dp)/(2.*sigmaP*sigmaP)) * pow(max(dot(n0,nq),0.), 16.);
    sum += texture(tSrc, q).rgb*w; ws += w;
  }
  o = vec4(ws>0. ? sum/ws : texture(tSrc,vUv).rgb, 1.);
}`;

// composição final
const COMPOSE_FS = HEAD + `
in vec3 vPos; in vec3 vN; in vec2 vUv; in vec4 vT;
uniform sampler2D tBase, tNormal, tRough, tMetal, tAO, tEmis, tSky, tDir, tBounce;
uniform vec4 chRough, chMetal, chAO;
uniform vec3 baseTint; uniform float hasNormal, hasEmis, giInt;
uniform float normalY, normalStrength;
uniform float aoTexInd, aoTexDir, specAmt, emisInt, exposure, saturation, contrast;
uniform int tonemap, mode;
layout(location=0) out vec4 o;
` + LIGHT_CHUNK + `
float lum(vec3 c){ return dot(c, vec3(0.2126,0.7152,0.0722)); }
vec3 tone(vec3 x){
  if(tonemap==0) return clamp(x,0.,1.);
  vec3 k = vec3(0.75);
  vec3 over = max(x-k, 0.);
  return min(x, k) + (1.-k)*(over/(over+(1.-k)));
}
void main(){
  vec2 uv = vUv;
  vec3 base = texture(tBase, uv).rgb * baseTint;
  float rough = clamp(dot(texture(tRough, uv), chRough), 0.02, 1.);
  float metal = clamp(dot(texture(tMetal, uv), chMetal), 0., 1.);
  float aoT = clamp(dot(texture(tAO, uv), chAO), 0., 1.);

  vec3 Ng = normalize(vN);
  vec3 T = vT.xyz - Ng*dot(Ng, vT.xyz);
  T = length(T)>1e-6 ? normalize(T) : vec3(1.,0.,0.);
  vec3 B = cross(Ng, T) * (vT.w < 0. ? -1. : 1.);
  vec3 nt = vec3(0.,0.,1.);
  if(hasNormal>0.5){
    nt = texture(tNormal, uv).xyz*2.-1.;
    nt.y *= normalY;
    nt.xy *= normalStrength;
    nt = normalize(vec3(nt.xy, max(nt.z, 0.02)));
  }
  vec3 N = normalize(T*nt.x + B*nt.y + Ng*nt.z);

  vec4 sky = texture(tSky, uv);
  float ao = clamp(sky.a, 0., 1.);
  vec3 bent = length(sky.xyz)>1e-5 ? normalize(sky.xyz) : Ng;
  vec3 nS = normalize(bent + (N - Ng));
  vec3 Esky = skyRad(nS) * ao * skyInt;
  vec3 Ebounce = texture(tBounce, uv).rgb * giInt;

  float shininess = exp2(11.*(1.-rough)+1.);
  float specGain = mix(0.25, 3.0, (1.-rough)*(1.-rough));
  vec3 Sdir;
  vec3 Edir = directLight(vPos, N, Ng, texture(tDir, uv), shininess, specGain, Sdir);

  float aoInd = mix(1., aoT, aoTexInd);
  float aoDir = mix(1., aoT, aoTexDir);
  vec3 diffCol = base*(1.-metal);
  vec3 F0 = mix(vec3(0.04), base, metal);
  vec3 envSpec = F0 * (skyRad(N) * ao * skyInt + Ebounce) * aoInd * mix(0.55, 1.0, 1.-rough);

  vec3 light = (Esky + Ebounce)*aoInd + Edir*aoDir;
  vec3 col = diffCol*light + (envSpec + F0*Sdir*aoDir)*specAmt;
  col *= exposure;
  if(hasEmis>0.5) col += texture(tEmis, uv).rgb*emisInt;

  if(mode==1) col = light*exposure*0.5;
  else if(mode==2) col = vec3(ao*aoInd);

  col = tone(col);
  float l = lum(col);
  col = mix(vec3(l), col, saturation);
  col = (col-0.5)*contrast+0.5;
  o = vec4(clamp(col,0.,1.), 1.);
}`;

// ---------------- motor ----------------
export class Baker {
  constructor(renderer) {
    this.renderer = renderer;
    const gl = renderer.getContext();
    this.floatOK = !!gl.getExtension('EXT_color_buffer_float');
    this.maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    this.depthType = this.floatOK ? THREE.FloatType : THREE.HalfFloatType;
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
    this.quad.frustumCulled = false;
    this.quadScene = new THREE.Scene(); this.quadScene.add(this.quad);

    const raw = (vs, fs, extra = {}) => new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: vs, fragmentShader: fs, uniforms: {}, ...extra,
    });
    this.depthMat = raw(DEPTH_VS, DEPTH_FS, { side: THREE.DoubleSide, uniforms: { depthScale: { value: 1 }, radial: { value: 0 } } });
    const add = { blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
      side: THREE.DoubleSide, depthTest: true, depthWrite: true, depthFunc: THREE.LessDepth };
    this.dirMat = raw(UV_VS, DIR_FS, { ...add, uniforms: {
      atlas: { value: null }, atlasTexel: { value: new THREE.Vector2() },
      views: { value: Array.from({ length: 8 }, () => new THREE.Matrix4()) },
      dirs: { value: Array.from({ length: 8 }, () => new THREE.Vector3()) },
      count: { value: 0 }, halfSize: { value: 1 }, depthScale: { value: 1 }, weight: { value: 1 },
      shadowTexelWorld: { value: 0 }, pcf: { value: 0 },
      skyMask: { value: new THREE.Vector4() }, dirMask: { value: new THREE.Vector4() } } });
    this.pointMat = raw(UV_VS, POINT_FS, { ...add, uniforms: {
      atlas: { value: null }, atlasTexel: { value: new THREE.Vector2() },
      views: { value: Array.from({ length: 6 }, () => new THREE.Matrix4()) },
      lightPos: { value: new THREE.Vector3() }, depthScale: { value: 1 }, weight: { value: 1 },
      shadowTexelWorld: { value: 0 }, dirMask: { value: new THREE.Vector4() } } });
    this.dilate3Mat = raw(QUAD_VS, DILATE3_FS, { depthTest: false, depthWrite: false, uniforms: {
      t0: { value: null }, t1: { value: null }, tm: { value: null }, texel: { value: new THREE.Vector2() } } });
    this.dilate1Mat = raw(QUAD_VS, DILATE1_FS, { depthTest: false, depthWrite: false, uniforms: {
      t0: { value: null }, texel: { value: new THREE.Vector2() }, first: { value: 0 } } });
    this.encodeMat = raw(QUAD_VS, ENCODE_FS, { depthTest: false, depthWrite: false, uniforms: { t0: { value: null }, fill: { value: new THREE.Color() } } });
    // uniforms de luz compartilhados (composição e radiosidade)
    this.lightU = {
      up: { value: new THREE.Vector3(0, 1, 0) }, skyColor: { value: new THREE.Color() }, groundColor: { value: new THREE.Color() }, skyInt: { value: 1 },
      sunDir: { value: new THREE.Vector3(0, 1, 0) }, sunColor: { value: new THREE.Color() },
      pPos: { value: [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()] },
      pColor: { value: [new THREE.Color(), new THREE.Color(), new THREE.Color()] },
      pRange: { value: [0, 0, 0] },
    };
    this.composeMat = raw(UV_VS, COMPOSE_FS, { side: THREE.DoubleSide, depthTest: true, depthWrite: true, depthFunc: THREE.LessDepth, uniforms: {
      ...this.lightU,
      tBase: { value: null }, tNormal: { value: null }, tRough: { value: null }, tMetal: { value: null }, tAO: { value: null }, tEmis: { value: null },
      tSky: { value: null }, tDir: { value: null }, tBounce: { value: null }, giInt: { value: 0 },
      chRough: { value: new THREE.Vector4(0, 1, 0, 0) }, chMetal: { value: new THREE.Vector4(0, 0, 1, 0) }, chAO: { value: new THREE.Vector4(1, 0, 0, 0) },
      baseTint: { value: new THREE.Color(1, 1, 1) }, hasNormal: { value: 0 }, hasEmis: { value: 0 },
      normalY: { value: 1 }, normalStrength: { value: 1 },
      aoTexInd: { value: 1 }, aoTexDir: { value: 0.5 }, specAmt: { value: 1 }, emisInt: { value: 1 },
      exposure: { value: 1 }, saturation: { value: 1 }, contrast: { value: 1 }, tonemap: { value: 1 }, mode: { value: 0 } } });
    this.radMat = raw(UV_VS, RAD_FS, { side: THREE.DoubleSide, depthTest: true, depthWrite: true, depthFunc: THREE.LessDepth, uniforms: {
      ...this.lightU,
      tBase: { value: null }, tMetal: { value: null }, tEmis: { value: null }, tSky: { value: null }, tDir: { value: null }, tBounce: { value: null },
      chMetal: { value: new THREE.Vector4(1, 0, 0, 0) }, hasEmis: { value: 0 }, emisInt: { value: 1 }, bounceAmt: { value: 0 } } });
    this.gatherMat = raw(UV_VS, GATHER_FS, { ...add, uniforms: {
      atlas: { value: null }, atlasTexel: { value: new THREE.Vector2() },
      views: { value: Array.from({ length: 8 }, () => new THREE.Matrix4()) },
      dirs: { value: Array.from({ length: 8 }, () => new THREE.Vector3()) },
      count: { value: 0 }, halfSize: { value: 1 }, depthScale: { value: 1 }, weight: { value: 1 }, shadowTexelWorld: { value: 0 } } });
    this.gbufMat = raw(UV_VS, GBUF_FS, { side: THREE.DoubleSide, depthTest: true, depthWrite: true, depthFunc: THREE.LessDepth, uniforms: {
      center: { value: new THREE.Vector3() }, radius: { value: 1 } } });
    this.atrousMat = raw(QUAD_VS, ATROUS_FS, { depthTest: false, depthWrite: false, uniforms: {
      tSrc: { value: null }, tPos: { value: null }, tNrm: { value: null }, texel: { value: new THREE.Vector2() }, stepPx: { value: 1 }, sigmaP: { value: 0.03 } } });
    this.giScene = new THREE.Scene();
    this.giDepthBase = raw(GI_DEPTH_VS, GI_DEPTH_FS, { side: THREE.DoubleSide, uniforms: { depthScale: { value: 1 }, tRad: { value: null }, camDir: { value: new THREE.Vector3() } } });

    // texturas neutras
    const px = (r, g, b, a = 255, srgb = false) => {
      const t = new THREE.DataTexture(new Uint8Array([r, g, b, a]), 1, 1);
      if (srgb) t.colorSpace = THREE.SRGBColorSpace;
      t.needsUpdate = true; return t;
    };
    this.neutral = { base: px(200, 200, 200, 255, true), normal: px(128, 128, 255), gray: px(128, 128, 128), white: px(255, 255, 255), black: px(0, 0, 0) };

    this.uvScene = new THREE.Scene();
    this.uvMesh = new THREE.Mesh(new THREE.BufferGeometry(), this.dirMat);
    this.uvMesh.frustumCulled = false;
    this.uvScene.add(this.uvMesh);
    this.occScene = new THREE.Scene();
    this.occMesh = new THREE.Mesh(new THREE.BufferGeometry(), this.depthMat);
    this.occMesh.frustumCulled = false;
    this.occScene.add(this.occMesh);

    this.rts = {}; // cache de render targets
    this.outputs = []; // por conjunto: { rt (sRGB 8 bits), w, h }
    this.model = null;
    this.running = null;
  }

  setModel(model) {
    this.model = model;
    this.occMesh.geometry = model.occluder;
    for (const o of this.outputs) o?.rt?.dispose();
    this.outputs = model.sets.map(() => null);
    this.freeTemp();
    for (const m of [...this.giScene.children]) { this.giScene.remove(m); m.material.dispose(); }
    this.giMeshes = model.sets.map(s => {
      const m = new THREE.Mesh(s.geometry, this.giDepthBase.clone());
      m.frustumCulled = false; this.giScene.add(m); return m;
    });
  }

  // ---- render targets ----
  rt(key, w, h, opts) {
    const cur = this.rts[key];
    if (cur && cur.width === w && cur.height === h) return cur;
    cur?.dispose();
    const r = new THREE.WebGLRenderTarget(w, h, { depthBuffer: true, ...opts });
    r.texture?.generateMipmaps && (r.texture.generateMipmaps = false);
    for (const t of r.textures) { t.generateMipmaps = false; }
    this.rts[key] = r;
    return r;
  }
  freeTemp() {
    for (const k of Object.keys(this.rts)) { this.rts[k].dispose(); delete this.rts[k]; }
  }

  clearRT(rt, r = 0, g = 0, b = 0, a = 0) {
    const R = this.renderer;
    R.setRenderTarget(rt);
    R.setClearColor(new THREE.Color(r, g, b), a);
    R.clear(true, true, false);
  }

  // ---- mapas de sombra ----
  renderOrthoAtlas(atlas, tile, dirs, bounds, gi = false) {
    const R = this.renderer, { center, radius } = bounds;
    const half = radius * 1.02, depthScale = radius * 4.2;
    this.depthMat.uniforms.depthScale.value = depthScale;
    this.depthMat.uniforms.radial.value = 0;
    this.occMesh.material = this.depthMat;
    if (gi) for (const m of this.giMeshes) m.material.uniforms.depthScale.value = depthScale;
    const scene = gi ? this.giScene : this.occScene;
    atlas.scissorTest = false;
    atlas.viewport.set(0, 0, atlas.width, atlas.height);
    if (gi) this.clearRT(atlas, 0, 0, 0, 1); else this.clearRT(atlas, 1, 1, 1, 1);
    const views = [];
    const cam = this._ortho || (this._ortho = new THREE.OrthographicCamera());
    for (let i = 0; i < dirs.length; i++) {
      const d = dirs[i];
      cam.left = -half; cam.right = half; cam.top = half; cam.bottom = -half;
      cam.near = 0; cam.far = depthScale;
      cam.position.copy(center).addScaledVector(d, radius * 2.05);
      cam.up.set(0, 1, 0);
      if (Math.abs(d.y) > 0.999) cam.up.set(0, 0, 1);
      cam.lookAt(center);
      cam.updateProjectionMatrix(); cam.updateMatrixWorld(true);
      const x = (i % ATLAS_COLS) * tile, y = Math.floor(i / ATLAS_COLS) * tile;
      atlas.viewport.set(x, y, tile, tile); atlas.scissor.set(x, y, tile, tile); atlas.scissorTest = true;
      if (gi) for (const m of this.giMeshes) m.material.uniforms.camDir.value.copy(d);
      R.setRenderTarget(atlas);
      R.render(scene, cam);
      views.push(cam.matrixWorldInverse.clone());
    }
    atlas.scissorTest = false;
    return { views, half, depthScale };
  }

  renderCubeAtlas(atlas, tile, pos, bounds) {
    const R = this.renderer;
    const far = pos.distanceTo(bounds.center) + bounds.radius * 1.5;
    const depthScale = far;
    this.depthMat.uniforms.depthScale.value = depthScale;
    this.depthMat.uniforms.radial.value = 1;
    atlas.scissorTest = false;
    atlas.viewport.set(0, 0, atlas.width, atlas.height);
    this.clearRT(atlas, 1, 1, 1, 1);
    const cam = this._persp || (this._persp = new THREE.PerspectiveCamera(90, 1, 0.01, 10));
    cam.near = Math.max(bounds.radius * 1e-4, 1e-5); cam.far = far; cam.fov = 90; cam.aspect = 1;
    cam.updateProjectionMatrix();
    const axes = [[1, 0, 0, 0, 1, 0], [-1, 0, 0, 0, 1, 0], [0, 1, 0, 0, 0, 1], [0, -1, 0, 0, 0, -1], [0, 0, 1, 0, 1, 0], [0, 0, -1, 0, 1, 0]];
    const views = [];
    for (let f = 0; f < 6; f++) {
      const a = axes[f];
      cam.position.copy(pos);
      cam.up.set(a[3], a[4], a[5]);
      cam.lookAt(pos.x + a[0], pos.y + a[1], pos.z + a[2]);
      cam.updateMatrixWorld(true);
      const x = (f % 3) * tile, y = Math.floor(f / 3) * tile;
      atlas.viewport.set(x, y, tile, tile); atlas.scissor.set(x, y, tile, tile); atlas.scissorTest = true;
      R.setRenderTarget(atlas);
      R.render(this.occScene, cam);
      views.push(cam.matrixWorldInverse.clone());
    }
    atlas.scissorTest = false;
    return { views, depthScale };
  }

  uvPass(target, geometry, material) {
    const R = this.renderer;
    this.uvMesh.geometry = geometry;
    this.uvMesh.material = material;
    R.setRenderTarget(target);
    R.clear(false, true, false); // só a profundidade: com UV sobreposta, o 1º triângulo vence
    R.render(this.uvScene, this.camera);
  }

  // ---- bake ----
  async bake(settings, textures, { quality = 'good', onProgress = () => {}, isCancelled = () => false, setsToBake } = {}) {
    if (!this.model) throw new Error('Carregue um modelo primeiro.');
    const R = this.renderer;
    const Q = QUALITY[quality] || QUALITY.good;
    const model = this.model, bounds = model.bounds;
    const sets = setsToBake || model.sets.map((_, i) => i);
    const t0 = performance.now();
    const prevAutoClear = R.autoClear; R.autoClear = false;
    const prevTarget = R.getRenderTarget();
    const prevClear = R.getClearColor(new THREE.Color()); const prevAlpha = R.getClearAlpha();
    try {
      const lightRes = Math.min(Q.lightRes, this.maxTex);
      const outRes = Math.min(settings.output.res, Q.maxOut, this.maxTex);
      const S = settings;

      // listas de trabalho
      const skyDirs = S.sky.enabled ? fibonacciSphere(Q.sky, 0.618) : [];
      const sunL = sunVector(S.sun);
      const sunDirs = S.sun.enabled ? coneSamples(sunL, THREE.MathUtils.degToRad(S.sun.softness), Q.sun) : [];
      const giDirs = S.gi?.enabled ? fibonacciSphere(Q.gi, 0.31) : [];
      const points = (S.points || []).filter(p => p.enabled).slice(0, 3);
      const pointPos = points.map(p => new THREE.Vector3(...p.pos).multiplyScalar(bounds.radius).add(bounds.center));
      const totalSteps = Math.ceil(skyDirs.length / BATCH) + Math.ceil(sunDirs.length / BATCH) + points.length * Q.point + (giDirs.length ? Q.bounces * Math.ceil(giDirs.length / BATCH) : 0) + sets.length;
      let step = 0;
      const tick = async (label) => {
        step++;
        onProgress(Math.min(step / totalSteps, 1), label);
        await nextFrame();
        if (isCancelled()) throw new CancelError();
      };

      // acumuladores de luz por conjunto
      const acc = sets.map(si => this.rt('acc' + si, lightRes, lightRes, {
        type: THREE.HalfFloatType, count: 3, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter }));
      for (const a of acc) this.clearRT(a, 0, 0, 0, 0);

      // 1. céu
      if (skyDirs.length) {
        const tile = Math.min(Q.shadowTile, Math.floor(this.maxTex / ATLAS_COLS));
        const atlas = this.rt('atlasSky', tile * ATLAS_COLS, tile * ATLAS_ROWS, { type: this.depthType, format: THREE.RedFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
        const U = this.dirMat.uniforms;
        for (let b = 0; b < skyDirs.length; b += BATCH) {
          const dirs = skyDirs.slice(b, b + BATCH);
          const { views, half, depthScale } = this.renderOrthoAtlas(atlas, tile, dirs, bounds);
          Object.assign(U, {});
          U.atlas.value = atlas.texture; U.atlasTexel.value.set(1 / atlas.width, 1 / atlas.height);
          for (let i = 0; i < dirs.length; i++) { U.views.value[i].copy(views[i]); U.dirs.value[i].copy(dirs[i]); }
          U.count.value = dirs.length; U.halfSize.value = half; U.depthScale.value = depthScale;
          U.weight.value = 4 / skyDirs.length; U.shadowTexelWorld.value = (2 * half) / tile; U.pcf.value = 0;
          U.skyMask.value.set(1, 1, 1, 1); U.dirMask.value.set(0, 0, 0, 0);
          sets.forEach((si, k) => this.uvPass(acc[k], model.sets[si].geometry, this.dirMat));
          await tick('Luz do céu e oclusão');
        }
      }

      // 2. sol
      if (sunDirs.length) {
        const tile = Math.min(Q.sunTile, Math.floor(this.maxTex / ATLAS_COLS));
        const atlas = this.rt('atlasSun', tile * ATLAS_COLS, tile * ATLAS_ROWS, { type: this.depthType, format: THREE.RedFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
        const U = this.dirMat.uniforms;
        for (let b = 0; b < sunDirs.length; b += BATCH) {
          const dirs = sunDirs.slice(b, b + BATCH);
          const { views, half, depthScale } = this.renderOrthoAtlas(atlas, tile, dirs, bounds);
          U.atlas.value = atlas.texture; U.atlasTexel.value.set(1 / atlas.width, 1 / atlas.height);
          for (let i = 0; i < dirs.length; i++) { U.views.value[i].copy(views[i]); U.dirs.value[i].copy(dirs[i]); }
          U.count.value = dirs.length; U.halfSize.value = half; U.depthScale.value = depthScale;
          U.weight.value = 1 / sunDirs.length; U.shadowTexelWorld.value = (2 * half) / tile; U.pcf.value = 1;
          U.skyMask.value.set(0, 0, 0, 0); U.dirMask.value.set(1, 0, 0, 0);
          sets.forEach((si, k) => this.uvPass(acc[k], model.sets[si].geometry, this.dirMat));
          await tick('Sol e sombras');
        }
      }

      // 3. luzes pontuais
      if (points.length) {
        const tile = Math.min(Q.pointTile, Math.floor(this.maxTex / 3));
        const atlas = this.rt('atlasPt', tile * 3, tile * 2, { type: this.depthType, format: THREE.RedFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
        const U = this.pointMat.uniforms;
        const rnd = mulberry32(1234);
        for (let li = 0; li < points.length; li++) {
          const p = points[li], c = pointPos[li];
          const size = (p.size || 0) * bounds.radius;
          for (let s = 0; s < Q.point; s++) {
            const lp = c.clone();
            if (size > 0 && Q.point > 1) lp.add(randomInSphere(rnd).multiplyScalar(size));
            const { views, depthScale } = this.renderCubeAtlas(atlas, tile, lp, bounds);
            U.atlas.value = atlas.texture; U.atlasTexel.value.set(1 / atlas.width, 1 / atlas.height);
            for (let f = 0; f < 6; f++) U.views.value[f].copy(views[f]);
            U.lightPos.value.copy(lp); U.depthScale.value = depthScale; U.weight.value = 1 / Q.point;
            U.shadowTexelWorld.value = 2 / tile; // por unidade de distância (multiplicado no shader)
            U.dirMask.value.set(0, li === 0 ? 1 : 0, li === 1 ? 1 : 0, li === 2 ? 1 : 0);
            sets.forEach((si, k) => this.uvPass(acc[k], model.sets[si].geometry, this.pointMat));
            await tick(`Luz ${li + 1}`);
          }
        }
      }

      // 4. margem nos mapas de luz
      const lightPad = Math.max(4, Math.round(lightRes / 128));
      const lights = sets.map((si, k) => {
        const pong = this.rt('light' + si, lightRes, lightRes, { type: THREE.HalfFloatType, count: 3, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
        let src = acc[k], dst = pong;
        const D3 = this.dilate3Mat.uniforms;
        D3.texel.value.set(1 / lightRes, 1 / lightRes);
        this.quad.material = this.dilate3Mat;
        for (let i = 0; i < lightPad; i++) {
          D3.t0.value = src.textures[0]; D3.t1.value = src.textures[1]; D3.tm.value = src.textures[2];
          R.setRenderTarget(dst); R.render(this.quadScene, this.camera);
          [src, dst] = [dst, src];
        }
        return src;
      });
      this.setLightUniforms(settings, bounds);

      // 5. luz rebatida (GI): radiosidade -> coleta, 1 ou 2 vezes
      let bounce = sets.map(() => this.neutral.black);
      const gi = settings.gi || {};
      if (gi.enabled && gi.intensity > 0 && giDirs.length) {
        const giRes = Math.max(64, lightRes >> 1);
        const tile = Q.giTile;
        const atlas = this.rt('atlasGI', tile * ATLAS_COLS, tile * ATLAS_ROWS, { type: this.depthType, format: THREE.RGBAFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
        const linear = { type: THREE.HalfFloatType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter };
        // posição e normal por pixel (para o filtro)
        const gbuf = sets.map((si) => {
          const g = this.rt('bncG_' + si, giRes, giRes, { type: this.depthType, count: 2, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
          this.clearRT(g, 0, 0, 0, 0);
          this.gbufMat.uniforms.center.value.copy(bounds.center); this.gbufMat.uniforms.radius.value = bounds.radius;
          this.uvPass(g, model.sets[si].geometry, this.gbufMat);
          return g;
        });
        for (let pass = 0; pass < Q.bounces; pass++) {
          // radiosidade de cada conjunto
          const rads = sets.map((si, k) => {
            const rad = this.rt('rad' + si, giRes, giRes, linear);
            this.clearRT(rad, 0, 0, 0, 0);
            this.setRadUniforms(settings, textures[si] || {}, lights[k], bounce[k], pass > 0 ? gi.intensity : 0);
            this.uvPass(rad, model.sets[si].geometry, this.radMat);
            return this.dilate1(rad, 'radTmp' + si, 4, true);
          });
          sets.forEach((si, k) => { this.giMeshes[si].material.uniforms.tRad.value = rads[k].texture; });
          // coleta
          const accG = sets.map((si, k) => {
            const r = this.rt(`bnc${pass & 1}_${si}`, giRes, giRes, { ...linear, depthBuffer: true });
            this.clearRT(r, 0, 0, 0, 0); return r;
          });
          const U = this.gatherMat.uniforms;
          for (let b = 0; b < giDirs.length; b += BATCH) {
            const dirs = giDirs.slice(b, b + BATCH);
            const { views, half, depthScale } = this.renderOrthoAtlas(atlas, tile, dirs, bounds, true);
            U.atlas.value = atlas.texture; U.atlasTexel.value.set(1 / atlas.width, 1 / atlas.height);
            for (let i = 0; i < dirs.length; i++) { U.views.value[i].copy(views[i]); U.dirs.value[i].copy(dirs[i]); }
            U.count.value = dirs.length; U.halfSize.value = half; U.depthScale.value = depthScale;
            U.weight.value = 4 / giDirs.length; U.shadowTexelWorld.value = (2 * half) / tile;
            sets.forEach((si, k) => this.uvPass(accG[k], model.sets[si].geometry, this.gatherMat));
            await tick('Luz rebatida' + (Q.bounces > 1 ? ` (${pass + 1}/${Q.bounces})` : ''));
          }
          bounce = sets.map((si, k) => {
            const g = gbuf[k];
            let src = accG[k];
            const A = this.atrousMat.uniforms;
            A.tPos.value = g.textures[0]; A.tNrm.value = g.textures[1]; A.texel.value.set(1 / giRes, 1 / giRes);
            this.quad.material = this.atrousMat;
            const pingpong = [this.rt(`bncF${pass & 1}A_${si}`, giRes, giRes, { ...linear, depthBuffer: false }), this.rt(`bncF${pass & 1}B_${si}`, giRes, giRes, { ...linear, depthBuffer: false })];
            const steps = [1, 2, 4, 8].slice(0, Q.giFilter);
            steps.forEach((st, j) => {
              A.tSrc.value = src.texture; A.stepPx.value = st; A.sigmaP.value = 0.012 * st * (512 / giRes) + 0.01;
              const d = pingpong[j & 1]; R.setRenderTarget(d); R.render(this.quadScene, this.camera); src = d;
            });
            return this.dilate1(src, `bncTmp${pass & 1}_${si}`, 4, false).texture;
          });
        }
      }

      // 6. composição
      const outPad = Math.max(2, settings.output.padding | 0);
      for (let k = 0; k < sets.length; k++) {
        const si = sets[k];
        const msaa = outRes <= 2048 ? Q.msaa : 0;
        const comp = this.rt('comp', outRes, outRes, { type: THREE.HalfFloatType, samples: msaa, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
        this.clearRT(comp, 0, 0, 0, 0);
        this.setComposeUniforms(settings, textures[si] || {}, lights[k], bounds);
        this.composeMat.uniforms.tBounce.value = bounce[k];
        this.composeMat.uniforms.giInt.value = gi.enabled ? gi.intensity : 0;
        this.uvPass(comp, model.sets[si].geometry, this.composeMat);

        // margem na textura final
        const pad = Math.max(1, Math.round(outPad * outRes / 1024));
        const padded = this.dilate1(comp, 'pad', pad, false, THREE.NearestFilter);
        // saída 8 bits sRGB
        let out = this.outputs[si];
        if (!out || out.rt.width !== outRes) {
          out?.rt.dispose();
          const rt = new THREE.WebGLRenderTarget(outRes, outRes, { depthBuffer: false, colorSpace: THREE.SRGBColorSpace,
            minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: true, anisotropy: 8 });
          out = this.outputs[si] = { rt, w: outRes, h: outRes };
        }
        this.encodeMat.uniforms.t0.value = padded.texture;
        this.encodeMat.uniforms.fill.value.set(settings.output.fill || '#000000').convertSRGBToLinear();
        this.quad.material = this.encodeMat;
        R.setRenderTarget(out.rt); R.render(this.quadScene, this.camera);
        out.version = (out.version || 0) + 1;
        await tick('Compondo a textura');
      }
      onProgress(1, 'Pronto');
      return { ms: performance.now() - t0, outRes, lightRes };
    } finally {
      R.setRenderTarget(prevTarget);
      R.autoClear = prevAutoClear;
      R.setClearColor(prevClear, prevAlpha);
      if (quality !== 'preview') {
        // libera a memória grande depois de um bake final
        for (const k of Object.keys(this.rts)) if (/^(comp|pad|atlas|rad|bnc)/.test(k)) { this.rts[k].dispose(); delete this.rts[k]; }
      }
    }
  }

  // margem: estende a cor para fora das ilhas da UV (ping-pong entre 2 alvos)
  dilate1(srcRT, key, iterations, unpremultiply, filter = THREE.LinearFilter) {
    const R = this.renderer, w = srcRT.width, h = srcRT.height;
    const opts = { type: THREE.HalfFloatType, depthBuffer: false, minFilter: filter, magFilter: filter };
    const A = this.rt(key + 'A', w, h, opts), B = this.rt(key + 'B', w, h, opts);
    const U = this.dilate1Mat.uniforms;
    U.texel.value.set(1 / w, 1 / h);
    this.quad.material = this.dilate1Mat;
    let src = srcRT.texture, t = [A, B], ti = 0, last = null;
    for (let i = 0; i < Math.max(1, iterations); i++) {
      U.t0.value = src; U.first.value = (i === 0 && unpremultiply) ? 1 : 0;
      last = t[ti]; R.setRenderTarget(last); R.render(this.quadScene, this.camera);
      src = last.texture; ti ^= 1;
    }
    return last;
  }

  setLightUniforms(S, bounds) {
    const U = this.lightU;
    U.skyColor.value.set(S.sky.skyColor).convertSRGBToLinear();
    U.groundColor.value.set(S.sky.groundColor).convertSRGBToLinear();
    U.skyInt.value = S.sky.enabled ? S.sky.intensity : 0;
    U.sunDir.value.copy(sunVector(S.sun));
    U.sunColor.value.set(S.sun.color).convertSRGBToLinear().multiplyScalar(S.sun.enabled ? S.sun.intensity : 0);
    const pts = (S.points || []).filter(p => p.enabled).slice(0, 3);
    for (let i = 0; i < 3; i++) {
      const p = pts[i];
      if (!p) { U.pRange.value[i] = 0; continue; }
      U.pPos.value[i].set(...p.pos).multiplyScalar(bounds.radius).add(bounds.center);
      U.pColor.value[i].set(p.color).convertSRGBToLinear().multiplyScalar(p.intensity);
      U.pRange.value[i] = p.range * bounds.radius;
    }
  }

  setRadUniforms(S, tex, light, bounceTex, bounceAmt) {
    const U = this.radMat.uniforms, N = this.neutral;
    U.tBase.value = tex.base || N.base;
    U.tMetal.value = tex.metal || tex.orm || N.black;
    U.chMetal.value.set(...(tex.metal ? [1, 0, 0, 0] : tex.orm ? [0, 0, 1, 0] : [1, 0, 0, 0]));
    U.tEmis.value = tex.emissive || N.black; U.hasEmis.value = tex.emissive ? 1 : 0;
    U.emisInt.value = S.material.emissive;
    U.tSky.value = light.textures[0]; U.tDir.value = light.textures[1];
    U.tBounce.value = bounceTex; U.bounceAmt.value = bounceAmt;
  }

  setComposeUniforms(S, tex, light, bounds) {
    const U = this.composeMat.uniforms, N = this.neutral;
    const orm = tex.orm;
    U.tBase.value = tex.base || N.base;
    U.tNormal.value = tex.normal || N.normal; U.hasNormal.value = tex.normal ? 1 : 0;
    U.tRough.value = tex.rough || orm || N.gray;
    U.chRough.value.set(...(tex.rough ? [1, 0, 0, 0] : orm ? [0, 1, 0, 0] : [0.5 / 0.502, 0, 0, 0]));
    if (!tex.rough && !orm) { U.tRough.value = N.white; U.chRough.value.set(S.material.defaultRough ?? 0.6, 0, 0, 0); }
    U.tMetal.value = tex.metal || orm || N.black;
    U.chMetal.value.set(...(tex.metal ? [1, 0, 0, 0] : orm ? [0, 0, 1, 0] : [1, 0, 0, 0]));
    U.tAO.value = tex.ao || orm || N.white;
    U.chAO.value.set(1, 0, 0, 0);
    U.tEmis.value = tex.emissive || N.black; U.hasEmis.value = tex.emissive ? 1 : 0;
    U.tSky.value = light.textures[0]; U.tDir.value = light.textures[1];
    U.baseTint.value.set(1, 1, 1);
    U.normalY.value = (tex.normalDirectX ?? S.material.normalDirectX) ? -1 : 1;
    U.normalStrength.value = S.material.normalStrength;
    U.aoTexInd.value = S.material.aoTex;
    U.aoTexDir.value = S.material.aoTexDirect;
    U.specAmt.value = S.material.specular;
    U.emisInt.value = S.material.emissive;
    U.exposure.value = S.output.exposure;
    U.saturation.value = S.output.saturation ?? 1;
    U.contrast.value = S.output.contrast ?? 1;
    U.tonemap.value = S.output.tonemap === 'clip' ? 0 : 1;
    U.mode.value = { final: 0, light: 1, ao: 2 }[S.output.mode] ?? 0;
  }

  // lê a textura final como canvas (linhas invertidas para a orientação da imagem)
  readCanvas(si) {
    const out = this.outputs[si];
    if (!out) return null;
    const { w, h } = out;
    const buf = new Uint8Array(w * h * 4);
    this.renderer.readRenderTargetPixels(out.rt, 0, 0, w, h, buf);
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
    const ctx = cv.getContext('2d');
    const img = ctx.createImageData(w, h);
    const row = w * 4;
    for (let y = 0; y < h; y++) img.data.set(buf.subarray((h - 1 - y) * row, (h - y) * row), y * row);
    ctx.putImageData(img, 0, 0);
    return cv;
  }
}

export class CancelError extends Error { constructor() { super('cancelado'); this.cancelled = true; } }

export function sunVector(sun) {
  const az = THREE.MathUtils.degToRad(sun.azimuth), el = THREE.MathUtils.degToRad(sun.elevation);
  return new THREE.Vector3(Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az)).normalize();
}

function fibonacciSphere(n, seed = 0) {
  const out = [], ga = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    const y = 1 - (i + 0.5) / n * 2, r = Math.sqrt(1 - y * y), t = ga * i + seed * 6.283;
    out.push(new THREE.Vector3(Math.cos(t) * r, y, Math.sin(t) * r));
  }
  return out;
}

function coneSamples(axis, halfAngle, n) {
  if (n <= 1 || halfAngle <= 0) return Array.from({ length: Math.max(1, n) }, () => axis.clone());
  const out = [];
  const t = Math.abs(axis.y) < 0.99 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
  const u = new THREE.Vector3().crossVectors(axis, t).normalize(), v = new THREE.Vector3().crossVectors(axis, u);
  const ga = Math.PI * (3 - Math.sqrt(5)), tanA = Math.tan(halfAngle);
  for (let i = 0; i < n; i++) {
    const r = Math.sqrt((i + 0.5) / n) * tanA, th = i * ga;
    out.push(axis.clone().addScaledVector(u, Math.cos(th) * r).addScaledVector(v, Math.sin(th) * r).normalize());
  }
  return out;
}

function mulberry32(a) { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
function randomInSphere(rnd) {
  for (;;) { const x = rnd() * 2 - 1, y = rnd() * 2 - 1, z = rnd() * 2 - 1; if (x * x + y * y + z * z <= 1) return new THREE.Vector3(x, y, z); }
}
