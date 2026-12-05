// TexBaked v2: motor de bake com ray tracing na GPU, progressivo.
//
// Cada pixel do mapa de luz (no espaço da UV) dispara raios de verdade pela
// geometria (BVH em textura):
//  - Indireto: 1 raio por passada num hemisfério. Se escapa, pega o céu
//    (degradê ou HDRI); se bate no modelo, pega a luz que aquele ponto devolve
//    (radiosidade da passada anterior) => luz rebatida com várias rebatidas.
//    Guardado como harmônicos esféricos L1 (luz com direção) para o normal map
//    funcionar em cima.
//  - Direto: oclusão (AO), sol e até 6 luzes (ponto, spot, retangular), cada
//    uma com sombra macia por amostragem do tamanho da luz.
// As passadas são somadas em média móvel (fica mais limpo com o tempo) e um
// filtro à-trous guiado pela geometria tira o ruído na exibição.
import * as THREE from 'three';
import { buildBVH, BVH_GLSL, BVH_GLSL_HIGH } from './bvh.js';
import { ADJ_GLSL, BUMP_GLSL, makeAdjUniforms, syncAdjUniforms } from './mapadjust.js';

export const MAX_LIGHTS = 6;
export const QUALITY = {
  preview: { lightRes: 512, spp: 40, maxOut: 1024, msaa: 0 },
  draft: { lightRes: 1024, spp: 64, maxOut: 4096, msaa: 4 },
  good: { lightRes: 1024, spp: 256, maxOut: 4096, msaa: 4 },
  max: { lightRes: 2048, spp: 512, maxOut: 4096, msaa: 4 },
};

const HEAD = `precision highp float;\nprecision highp int;\nprecision highp sampler2D;\n#define PI 3.14159265359\n`;

const HL_U = `uniform int hlOn; uniform float hlCage, hlReach;\n`;
// ponto do high que corresponde ao texel da low: gaiola de fora para dentro (o primeiro high que o raio encontra
// vindo de fora). O alcance é o maior entre a "Distância" e meia aresta da low: um nariz ou lábio de scan sobressai de
// um quad grande mais que 2% e, com gaiola curta, o raio começava dentro do high e o texel ficava escuro. Não usa
// "o mais perto": em scan com casca dupla (máscara do rosto) a parede de dentro ficava mais perto que a pele
const HL_PROJ = `
Hit projHigh(vec3 p, vec3 N, out vec3 hp){
  float C = max(hlCage, hlReach);
  Hit h = traceClosestH(p + N*C, -N, C*2.);
  hp = h.tri >= 0 ? p + N*C - N*h.t : p;
  return h;
}
`;

const RAND = `
uint pcg(uint v){ uint s = v*747796405u + 2891336453u; uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u; return (w >> 22u) ^ w; }
float rnd(inout uint s){ s = pcg(s); return float(s) * (1.0/4294967296.0); }
void basis(vec3 n, out vec3 t, out vec3 b){
  float sg = n.z >= 0. ? 1. : -1.; float a = -1./(sg + n.z); float c = n.x*n.y*a;
  t = vec3(1. + sg*n.x*n.x*a, sg*c, -sg*n.x); b = vec3(c, sg + n.y*n.y*a, -n.y);
}
vec3 hemiUniform(vec3 n, float u1, float u2){ float z = u1, r = sqrt(max(0., 1.-z*z)), p = 2.*PI*u2; vec3 t, b; basis(n, t, b); return normalize(t*r*cos(p) + b*r*sin(p) + n*z); }
vec3 hemiCos(vec3 n, float u1, float u2){ float r = sqrt(u1), p = 2.*PI*u2; vec3 t, b; basis(n, t, b); return normalize(t*r*cos(p) + b*r*sin(p) + n*sqrt(max(0., 1.-u1))); }
vec3 inSphere(float u1, float u2, float u3){ float z = u1*2.-1., r = sqrt(max(0.,1.-z*z)), p = 2.*PI*u2; return vec3(r*cos(p), r*sin(p), z)*pow(u3, 1./3.); }
`;

const SKY = `
uniform int skyMode; uniform vec3 skyColor, groundColor, up; uniform float skyInt;
uniform sampler2D tHdr; uniform float hdrRot, hdrInt, hdrLods;
vec2 equi(vec3 d){
  float c = cos(hdrRot), s = sin(hdrRot);
  d = vec3(c*d.x - s*d.z, d.y, s*d.x + c*d.z);
  return vec2(atan(d.z, d.x)*(0.5/PI) + 0.5, asin(clamp(d.y,-1.,1.))/PI + 0.5);
}
vec3 skyL(vec3 d, float rough){
  if(skyMode == 1) return textureLod(tHdr, equi(d), rough*hdrLods).rgb * hdrInt;
  float t = clamp(dot(d, up)*0.5+0.5, 0., 1.); t = t*t*(3.-2.*t);
  return mix(groundColor, skyColor, t) * skyInt;
}
`;

const LIGHTS = `
uniform vec3 sunDir, sunColor; uniform float sunAngle;
uniform float sunShadow; uniform vec3 fillCol; uniform float lShadow[${MAX_LIGHTS}];
uniform int nLights;
uniform vec4 lPos[${MAX_LIGHTS}], lCol[${MAX_LIGHTS}], lDir[${MAX_LIGHTS}], lU[${MAX_LIGHTS}], lV[${MAX_LIGHTS}];
float visOf(int i, vec4 a, vec4 b){ return i==0?a.z: i==1?a.w: i==2?b.x: i==3?b.y: i==4?b.z: b.w; }
float rectFF(vec3 P, vec3 N, vec3 c, vec3 u, vec3 v){
  vec3 q[4]; q[0] = c-u-v; q[1] = c+u-v; q[2] = c+u+v; q[3] = c-u+v;
  float s = 0.;
  for(int i=0;i<4;i++){
    vec3 a = normalize(q[i]-P), b = normalize(q[(i+1)%4]-P);
    vec3 g = cross(a, b); float gl = length(g);
    if(gl > 1e-7) s += acos(clamp(dot(a,b),-1.,1.)) * dot(g/gl, N);
  }
  return abs(s) * (0.5/PI);
}
// luz direta já com a visibilidade do mapa; spec recebe o brilho
float blinn(vec3 N, vec3 l, vec3 V, float shin){ return pow(max(dot(N, normalize(l + V)), 0.), shin) * max(dot(N,l),0.); }
vec3 evalLights(vec3 P, vec3 N, vec3 Ng, vec3 V, vec4 visA, vec4 visB, float shin, float specGain, out vec3 spec){
  vec3 E = vec3(0.); spec = vec3(0.);
  {
    float nl = max(dot(N, sunDir), 0.);
    float g = smoothstep(-0.05, 0.12, dot(Ng, sunDir));
    vec3 c = sunColor * mix(1., visA.y, sunShadow) * g;
    E += c*nl; spec += c*blinn(N, sunDir, V, shin)*specGain;
  }
  // luz de preenchimento de baixo (sem sombra, sem brilho)
  E += fillCol * max(dot(N, vec3(0., -1., 0.)), 0.) * smoothstep(-0.05, 0.12, -Ng.y);
  for(int i=0;i<${MAX_LIGHTS};i++){
    if(i >= nLights) break;
    float vis = mix(1., visOf(i, visA, visB), lShadow[i]);
    if(vis <= 0.) continue;
    int type = int(lPos[i].w + 0.5);
    if(type < 2){
      vec3 L = lPos[i].xyz - P; float d = length(L); vec3 l = L/max(d,1e-6);
      float x = d/max(lCol[i].w, 1e-6);
      float win = clamp(1.-x*x*x*x, 0., 1.); win *= win;
      float att = win/(1. + 16.*x*x);
      if(type == 1) att *= smoothstep(lDir[i].w, lU[i].w, dot(-l, lDir[i].xyz));
      float g = smoothstep(-0.05, 0.12, dot(Ng, l));
      vec3 c = lCol[i].rgb*att*vis*g;
      float nl = max(dot(N,l),0.);
      E += c*nl; spec += c*blinn(N, l, V, shin)*specGain;
    } else {
      vec3 cen = lPos[i].xyz, n = lDir[i].xyz;
      if(lCol[i].w < 0.5 && dot(P - cen, n) <= 0.) continue;
      vec3 l = normalize(cen - P);
      float g = smoothstep(-0.05, 0.12, dot(Ng, l));
      float ff = rectFF(P, N, cen, lU[i].xyz, lV[i].xyz);
      vec3 c = lCol[i].rgb*vis*g;
      E += c*ff;
      spec += c*min(ff*3., 1.)*blinn(N, l, V, shin)*specGain;
    }
  }
  return E;
}
`;

const SH = `
vec3 shIrr(vec4 r, vec4 g, vec4 b, vec3 n){
  return max(vec3(0.886227*r.x + 1.023327*dot(r.yzw, n),
                  0.886227*g.x + 1.023327*dot(g.yzw, n),
                  0.886227*b.x + 1.023327*dot(b.yzw, n)), 0.);
}
`;

// G-buffer em UV: posição (cobertura no alfa) e normal (tamanho do texel no alfa)
const UV_VS = HEAD + `
in vec3 position; in vec3 normal; in vec2 uv; in vec4 tangent;
out vec3 vPos; out vec3 vN; out vec2 vUv; out vec4 vT;
void main(){ vPos=position; vN=normal; vUv=uv; vT=tangent; gl_Position=vec4(uv*2.-1.,0.,1.); }`;
const GBUF_FS = HEAD + `
in vec3 vPos; in vec3 vN; in vec2 vUv; in vec4 vT;
layout(location=0) out vec4 o0; layout(location=1) out vec4 o1;
void main(){
  float fp = max(length(dFdx(vPos)), length(dFdy(vPos)));
  o0 = vec4(vPos, 1.); o1 = vec4(normalize(vN), fp);
}`;

const PROJ_FS = HEAD + BVH_GLSL + BVH_GLSL_HIGH + HL_U + HL_PROJ + `
in vec2 vUv;
uniform sampler2D gPos, gNrm;
layout(location=0) out vec4 o0; layout(location=1) out vec4 o1;
vec3 highNormal(Hit h, vec3 ref){
  vec3 n0 = texelFetch(tTrisH, tx(h.tri*9+6), 0).xyz, n1 = texelFetch(tTrisH, tx(h.tri*9+7), 0).xyz, n2 = texelFetch(tTrisH, tx(h.tri*9+8), 0).xyz;
  vec3 n = normalize(n0*(1.-h.bc.x-h.bc.y) + n1*h.bc.x + n2*h.bc.y);
  return dot(n, ref) < 0. ? -n : n;
}
void main(){
  vec4 p = texture(gPos, vUv), nn = texture(gNrm, vUv);
  o0 = p; o1 = nn;
  if(p.a <= 0.) return;
  vec3 N = normalize(nn.xyz);
  vec3 hp; Hit h = projHigh(p.xyz, N, hp);
  if(h.tri >= 0){ o0 = vec4(hp, 1.); o1 = vec4(highNormal(h, N), nn.w); }
}`;
const QUAD_VS = HEAD + `
in vec3 position; out vec2 vUv;
void main(){ vUv = position.xy*0.5+0.5; gl_Position = vec4(position.xy,0.,1.); }`;

const INDIRECT_FS = HEAD + RAND + BVH_GLSL + BVH_GLSL_HIGH + SKY + HL_U + `
in vec2 vUv;
uniform sampler2D gPos, gNrm, tRad; uniform vec2 radGrid; uniform float frame, giAmt, sceneR;
layout(location=0) out vec4 o0; layout(location=1) out vec4 o1; layout(location=2) out vec4 o2;
vec3 radAt(Hit h, vec3 d){
  vec3 tn = texelFetch(tTris, tx(h.tri*9+5), 0).xyz;
  if(dot(tn, d) > 0.) return vec3(0.);   // bateu por trás: dentro da geometria
  vec4 a = texelFetch(tTris, tx(h.tri*9+3), 0), b = texelFetch(tTris, tx(h.tri*9+4), 0);
  vec2 huv = a.xy + (a.zw - a.xy)*h.bc.x + (b.xy - a.xy)*h.bc.y;
  float set = texelFetch(tTris, tx(h.tri*9), 0).w;
  vec2 tile = vec2(mod(set, radGrid.x), floor(set/radGrid.x));
  vec2 hl = clamp(huv - floor(huv), 0.001, 0.999);
  return texture(tRad, (tile + hl)/radGrid).rgb * giAmt;
}
void main(){
  vec4 p = texture(gPos, vUv);
  if(p.a <= 0.){ o0 = o1 = o2 = vec4(0.); return; }
  vec4 nn = texture(gNrm, vUv); vec3 N = normalize(nn.xyz);
  uint seed = pcg(uint(gl_FragCoord.x) + pcg(uint(gl_FragCoord.y) + pcg(uint(frame)*7919u)));
  vec3 O = p.xyz + N*(sceneR*2e-4 + nn.w*0.5);
  vec3 d = hemiUniform(N, rnd(seed), rnd(seed));
  vec3 L;
  if(hlOn == 1){
    // oclusão pelo high; a cor vem da superfície low perto de onde bateu
    Hit hh = traceClosestH(O, d, 1e30);
    if(hh.tri < 0) L = skyL(d, 0.);
    else {
      vec3 Ph = O + d*hh.t;
      Hit hl = traceClosest(Ph - d*hlCage*2., d, hlCage*4.);
      L = hl.tri < 0 ? vec3(0.) : radAt(hl, d);
    }
  } else {
    Hit h = traceClosest(O, d, 1e30);
    L = h.tri < 0 ? skyL(d, 0.) : radAt(h, d);
  }
  vec3 a0 = L*1.7724539, a1 = L*3.0699801;
  o0 = vec4(a0.r, a1.r*d); o1 = vec4(a0.g, a1.g*d); o2 = vec4(a0.b, a1.b*d);
}`;

const DIRECT_FS = HEAD + RAND + BVH_GLSL + BVH_GLSL_HIGH + HL_U + HL_PROJ + `
in vec2 vUv;
uniform sampler2D gPos, gNrm; uniform float frame, sceneR, aoDist;
uniform vec3 sunDir; uniform float sunAngle, sunOn;
uniform int nLights;
uniform vec4 lPos[${MAX_LIGHTS}], lCol[${MAX_LIGHTS}], lDir[${MAX_LIGHTS}], lU[${MAX_LIGHTS}], lV[${MAX_LIGHTS}];
layout(location=0) out vec4 o0; layout(location=1) out vec4 o1;
bool occ(vec3 o, vec3 d, float t){ return hlOn == 1 ? traceAnyH(o, d, t) : traceAny(o, d, t); }
void main(){
  vec4 p = texture(gPos, vUv);
  if(p.a <= 0.){ o0 = o1 = vec4(0.); return; }
  vec4 nn = texture(gNrm, vUv); vec3 N = normalize(nn.xyz);
  uint seed = pcg(uint(gl_FragCoord.x)*3u + pcg(uint(gl_FragCoord.y)*5u + pcg(uint(frame)*104729u + 17u)));
  vec3 O = p.xyz + N*(sceneR*2e-4 + nn.w*0.5);
  // oclusão
  vec3 d = hemiCos(N, rnd(seed), rnd(seed));
  float ao = occ(O, d, aoDist) ? 0. : 1.;
  // sol
  float sun = 0.;
  if(sunOn > 0.5){
    vec3 t, b; basis(sunDir, t, b);
    float r = sqrt(rnd(seed))*tan(sunAngle), ph = 2.*PI*rnd(seed);
    vec3 sd = normalize(sunDir + (t*cos(ph) + b*sin(ph))*r);
    if(dot(N, sd) > 0.) sun = occ(O, sd, 1e30) ? 0. : 1.;
  }
  float v[${MAX_LIGHTS}];
  for(int i=0;i<${MAX_LIGHTS};i++){
    v[i] = 0.;
    if(i >= nLights) continue;
    int type = int(lPos[i].w + 0.5);
    vec3 q;
    if(type < 2) q = lPos[i].xyz + inSphere(rnd(seed), rnd(seed), rnd(seed))*lV[i].w;
    else q = lPos[i].xyz + lU[i].xyz*(rnd(seed)*2.-1.) + lV[i].xyz*(rnd(seed)*2.-1.);
    vec3 L = q - O; float dist = length(L); vec3 l = L/max(dist, 1e-6);
    if(dot(N, l) <= 0.) continue;
    v[i] = occ(O, l, dist*(1.-1e-4) - sceneR*1e-4) ? 0. : 1.;
  }
  o0 = vec4(ao, sun, v[0], v[1]); o1 = vec4(v[2], v[3], v[4], v[5]);
}`;

// radiosidade de cada conjunto (vai para um ladrilho do atlas)
const RAD_FS = HEAD + SH + LIGHTS + `
in vec2 vUv;
uniform sampler2D gPos, gNrm, tSH0, tSH1, tSH2, tVisA, tVisB, tBase, tMetal, tEmis;
uniform vec4 chMetal; uniform float hasEmis, emisInt;
layout(location=0) out vec4 o;
void main(){
  vec4 p = texture(gPos, vUv);
  if(p.a <= 0.){ o = vec4(0.); return; }
  vec3 Ng = normalize(texture(gNrm, vUv).xyz);
  vec3 base = texture(tBase, vUv, 3.).rgb;
  float metal = clamp(dot(texture(tMetal, vUv, 3.), chMetal), 0., 1.);
  vec3 sp;
  vec3 E = shIrr(texture(tSH0,vUv), texture(tSH1,vUv), texture(tSH2,vUv), Ng)/PI
         + evalLights(p.xyz, Ng, Ng, Ng, texture(tVisA,vUv), texture(tVisB,vUv), 1., 0., sp);
  vec3 rad = base*(1.-metal)*E;
  if(hasEmis > 0.5) rad += texture(tEmis, vUv, 3.).rgb*emisInt;
  o = vec4(rad, 1.);
}`;

// filtro à-trous guiado por posição e normal (n texturas de uma vez)
function atrousFS(n) {
  const outs = Array.from({ length: n }, (_, i) => `layout(location=${i}) out vec4 o${i};`).join('\n');
  const ins = Array.from({ length: n }, (_, i) => `t${i}`).join(', ');
  return HEAD + `
in vec2 vUv; uniform sampler2D ${ins}, gPos, gNrm; uniform vec2 texel; uniform float stepPx, sigmaP, nPow;
${outs}
void main(){
  vec4 p0 = texture(gPos, vUv);
  ${Array.from({ length: n }, (_, i) => `vec4 s${i} = vec4(0.);`).join(' ')}
  if(p0.a <= 0.){ ${Array.from({ length: n }, (_, i) => `o${i} = texture(t${i}, vUv);`).join(' ')} return; }
  vec3 n0 = texture(gNrm, vUv).xyz;
  float h[3] = float[3](3./8., 1./4., 1./16.);
  float ws = 0.;
  for(int y=-2;y<=2;y++) for(int x=-2;x<=2;x++){
    vec2 q = vUv + vec2(float(x),float(y))*texel*stepPx;
    vec4 pq = texture(gPos, q);
    if(pq.a <= 0.) continue;
    vec3 dp = pq.xyz - p0.xyz;
    float w = h[abs(x)]*h[abs(y)] * exp(-dot(dp,dp)/(2.*sigmaP*sigmaP)) * pow(max(dot(n0, texture(gNrm,q).xyz), 0.), nPow);
    ${Array.from({ length: n }, (_, i) => `s${i} += texture(t${i}, q)*w;`).join(' ')}
    ws += w;
  }
  ${Array.from({ length: n }, (_, i) => `o${i} = ws > 0. ? s${i}/ws : texture(t${i}, vUv);`).join(' ')}
}`;
}

// margem: pixel fora da UV copia o pixel coberto mais perto (busca em anéis)
function dilateFS(n) {
  const outs = Array.from({ length: n }, (_, i) => `layout(location=${i}) out vec4 o${i};`).join('\n');
  const ins = Array.from({ length: n }, (_, i) => `t${i}`).join(', ');
  return HEAD + `
in vec2 vUv; uniform sampler2D ${ins}, tMask; uniform vec2 texel; uniform int radius;
${outs}
void main(){
  if(texture(tMask, vUv).a > 0.){ ${Array.from({ length: n }, (_, i) => `o${i} = texture(t${i}, vUv);`).join(' ')} return; }
  for(int r=1;r<=12;r++){
    if(r > radius) break;
    float best = 1e9; vec2 bq = vec2(-1.);
    for(int y=-r;y<=r;y++) for(int x=-r;x<=r;x++){
      if(abs(x) != r && abs(y) != r) continue;
      vec2 q = vUv + vec2(float(x),float(y))*texel;
      if(texture(tMask, q).a > 0.){ float dd = float(x*x+y*y); if(dd < best){ best = dd; bq = q; } }
    }
    if(bq.x >= 0.){ ${Array.from({ length: n }, (_, i) => `o${i} = texture(t${i}, bq);`).join(' ')} return; }
  }
  ${Array.from({ length: n }, (_, i) => `o${i} = vec4(0.);`).join(' ')}
}`;
}

// margem na textura final (usa o alfa como cobertura; 1ª passada desfaz o pré-multiplicado do MSAA)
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

// normal do high em espaço tangente (na resolução da textura final)
const HLN_FS = HEAD + BVH_GLSL + BVH_GLSL_HIGH + HL_U + HL_PROJ + `
in vec3 vPos; in vec3 vN; in vec2 vUv; in vec4 vT;
layout(location=0) out vec4 o;
void main(){
  vec3 N = normalize(vN);
  vec3 T = vT.xyz - N*dot(N, vT.xyz); T = length(T) > 1e-6 ? normalize(T) : vec3(1.,0.,0.);
  vec3 B = cross(N, T) * (vT.w < 0. ? -1. : 1.);
  vec3 hp; Hit h = projHigh(vPos, N, hp);
  vec3 t = vec3(0., 0., 1.);
  if(h.tri >= 0){
    vec3 n0 = texelFetch(tTrisH, tx(h.tri*9+6), 0).xyz, n1 = texelFetch(tTrisH, tx(h.tri*9+7), 0).xyz, n2 = texelFetch(tTrisH, tx(h.tri*9+8), 0).xyz;
    vec3 n = normalize(n0*(1.-h.bc.x-h.bc.y) + n1*h.bc.x + n2*h.bc.y);
    if(dot(n, N) < 0.) n = -n;
    t = normalize(vec3(dot(n, T), dot(n, B), dot(n, N)));
  }
  o = vec4(t, 1.);
}`;

// cor do high: ponto do high que a gaiola acha → UV do high → textura de cor dele
const HCOL_FS = HEAD + BVH_GLSL + BVH_GLSL_HIGH + HL_U + HL_PROJ + `
in vec3 vPos; in vec3 vN; in vec2 vUv; in vec4 vT;
uniform sampler2D tHiBase;
layout(location=0) out vec4 o;
void main(){
  vec3 N = normalize(vN);
  vec3 hp; Hit h = projHigh(vPos, N, hp);
  o = vec4(0.);
  if(h.tri >= 0){
    vec4 a = texelFetch(tTrisH, tx(h.tri*9+3), 0), b = texelFetch(tTrisH, tx(h.tri*9+4), 0);
    vec2 huv = a.xy + (a.zw - a.xy)*h.bc.x + (b.xy - a.xy)*h.bc.y;
    o = vec4(texture(tHiBase, huv).rgb, 1.);
  }
}`;

// composição final
const COMPOSE_FS = HEAD + SH + SKY + LIGHTS + ADJ_GLSL + BUMP_GLSL + `
uniform sampler2D tHeight; uniform float hasHeight, heightScale;
in vec3 vPos; in vec3 vN; in vec2 vUv; in vec4 vT;
uniform sampler2D tBase, tNormal, tRough, tMetal, tAO, tEmis, tSH0, tSH1, tSH2, tVisA, tVisB, tPaint, tHL;
uniform float hasHL, hlStrength; uniform sampler2D tHiCol; uniform float hasHiCol;
uniform vec4 chRough, chMetal, chAO;
uniform float hasNormal, hasEmis, hasPaint;
uniform float normalY, normalStrength, envSpecAmt;
uniform float aoTexInd, aoTexDir, specAmt, emisInt, exposure, saturation, contrast, paintAmt, aoStr, aoDirC;
uniform int tonemap, mode, reflMode;
uniform vec3 viewDir; uniform float useView, reflAmt, reflContrast, edgeAmt, cavityAmt, curvScale;
uniform int style; uniform float styleAmt, bands, brush, outline, levels, dither, seed;
uniform vec3 shadowTint, lightTint;
layout(location=0) out vec4 o;
float lum(vec3 c){ return dot(c, vec3(0.2126,0.7152,0.0722)); }
float hash12(vec2 p){ vec3 p3 = fract(vec3(p.xyx)*0.1031); p3 += dot(p3, p3.yzx+33.33); return fract((p3.x+p3.y)*p3.z); }
float vnoise(vec2 p){ vec2 i = floor(p), f = fract(p); f = f*f*(3.-2.*f);
  return mix(mix(hash12(i), hash12(i+vec2(1,0)), f.x), mix(hash12(i+vec2(0,1)), hash12(i+vec2(1,1)), f.x), f.y); }
// pinceladas: ruído alongado em várias escalas
float strokes(vec2 uv){
  float a = vnoise(uv*vec2(38., 9.) + seed) * 0.5 + vnoise(uv*vec2(90., 22.) + seed*1.7) * 0.3 + vnoise(uv*vec2(7., 7.) + seed*0.3) * 0.2;
  return a*2. - 1.;
}
float bayer4(vec2 p){
  int x = int(mod(p.x, 4.)), y = int(mod(p.y, 4.));
  int i = x + y*4;
  int b[16] = int[16](0,8,2,10,12,4,14,6,3,11,1,9,15,7,13,5);
  return (float(b[i]) + 0.5)/16. - 0.5;
}
// faixas de luz com borda suave (soft = largura da transição)
float banded(float t, float n, float soft){
  float x = t*n; float f = floor(x); float r = x - f;
  return (f + smoothstep(0.5 - soft, 0.5 + soft, r)) / n;
}
// ambiente de estúdio para reflexo (cromado): caixas de luz e linha do horizonte
vec3 studioEnv(vec3 d, float rough){
  float w = 0.02 + rough*0.5;
  float y = d.y;
  vec3 c = mix(vec3(0.05,0.045,0.04), vec3(0.55,0.6,0.68), smoothstep(-w, w, y));   // chão escuro / céu claro
  c += vec3(0.9,0.95,1.0)*1.4*smoothstep(0.55-w, 0.75+w, y);                         // caixa de luz de cima
  float a = atan(d.z, d.x);
  float side = smoothstep(0.35+w, 0.15-w, abs(sin(a))) * smoothstep(-0.1-w, 0.15+w, y) * smoothstep(0.75+w, 0.45-w, y);
  c += vec3(1.0,0.97,0.92)*1.8*side;                                                 // duas caixas laterais
  c += vec3(1.0)*0.6*smoothstep(0.08+w*0.5, 0., abs(y-0.02));                        // brilho do horizonte
  return c;
}
vec3 tone(vec3 x){
  if(tonemap==0) return clamp(x,0.,1.);
  vec3 k = vec3(0.75); vec3 over = max(x-k, 0.);
  return min(x, k) + (1.-k)*(over/(over+(1.-k)));
}
void main(){
  vec2 uv = vUv;
  vec3 base = tbAdjBase(texture(tBase, uv).rgb);
  if(hasHiCol > 0.5){ vec4 hc = texture(tHiCol, uv); base = mix(base, hc.rgb, hc.a); }
  float rough = tbAdjRough(dot(texture(tRough, uv), chRough));
  float metal = tbAdjMetal(dot(texture(tMetal, uv), chMetal));
  float aoT = clamp(dot(texture(tAO, uv), chAO), 0., 1.);
  vec3 Ng = normalize(vN);
  vec3 T = vT.xyz - Ng*dot(Ng, vT.xyz);
  T = length(T)>1e-6 ? normalize(T) : vec3(1.,0.,0.);
  vec3 B = cross(Ng, T) * (vT.w < 0. ? -1. : 1.);
  vec3 nt = vec3(0.,0.,1.);
  if(hasNormal>0.5){
    nt = texture(tNormal, uv).xyz*2.-1.;
    nt.y *= normalY; nt.xy *= normalStrength;
    nt = normalize(vec3(nt.xy, max(nt.z, 0.02)));
  }
  vec3 ntHL = vec3(0., 0., 1.);
  if(hasHL > 0.5){
    ntHL = texture(tHL, uv).xyz; ntHL.xy *= hlStrength; ntHL = normalize(vec3(ntHL.xy, max(ntHL.z, 0.02)));
    nt = normalize(vec3(ntHL.xy + nt.xy, ntHL.z*nt.z));   // junta high + Painter (whiteout)
  }
  vec3 N = normalize(T*nt.x + B*nt.y + Ng*nt.z);
  if(hasHeight > 0.5) N = tbBump(tHeight, uv, heightScale, vPos, N);

  vec4 visA = texture(tVisA, uv), visB = texture(tVisB, uv);
  float ao = clamp(visA.x, 0., 1.);
  vec3 Eind = shIrr(texture(tSH0,uv), texture(tSH1,uv), texture(tSH2,uv), N)/PI;

  // câmera virtual: de onde o jogador costuma ver; faces de costas espelham a direção
  vec3 V = useView > 0.5 ? viewDir : N;
  float ndv0 = dot(N, V);
  if(ndv0 < 0.05) V = normalize(V + N*(0.05 - ndv0)*1.6);
  float ndv = clamp(dot(N, V), 0.02, 1.);
  float shin = exp2(11.*(1.-rough)+1.);
  float specGain = mix(0.35, 4.0, (1.-rough)*(1.-rough));
  vec3 Sdir;
  vec3 Edir = evalLights(vPos, N, Ng, V, visA, visB, shin, specGain, Sdir);

  // curvatura (normal map + geometria): bordas convexas brilham, cavidades escurecem
  vec3 dPx = dFdx(vPos), dPy = dFdy(vPos);
  float curv = 0.;
  if(length(dPx) > 1e-9 && length(dPy) > 1e-9)
    curv = (dot(dFdx(N), normalize(dPx)) + dot(dFdy(N), normalize(dPy))) * curvScale;
  float edge = smoothstep(0.03, 0.35, curv);
  float cavity = smoothstep(0.03, 0.35, -curv);

  float aoInd = mix(1., aoT, aoTexInd), aoDir = mix(1., aoT, aoTexDir);
  vec3 diff = base*(1.-metal);
  vec3 F0 = mix(vec3(0.04), base, metal);
  // Fresnel (Schlick) com o ângulo da câmera, amortecido pela rugosidade
  vec3 Fr = F0 + (max(vec3(1.-rough), F0) - F0)*pow(1.-ndv, 5.);
  vec3 R = reflect(-V, N);
  vec3 env = reflMode == 1 ? studioEnv(R, rough) : skyL(R, rough);
  env = mix(vec3(lum(env)), env, 1.0);
  env = pow(max(env, 0.), vec3(reflContrast)) ;
  float specOcc = clamp(pow(ao*aoInd, 1.5) , 0., 1.);
  vec3 envSpec = Fr * env * specOcc * reflAmt * mix(0.6, 1.0, 1.-rough);
  // força do AO calculado: >1 escurece mais as frestas, <1 clareia (0 = sem oclusão na luz do céu); pode pegar a luz direta
  float aoK = pow(max(ao, 0.03), aoStr - 1.);
  vec3 light = Eind*aoInd*aoK + Edir*aoDir*mix(1., pow(ao, max(aoStr, 0.)), aoDirC);
  vec3 specT = (envSpec + F0*Sdir*aoDir)*specAmt;
  // ---- estilos ----
  if(style > 0){
    float L = lum(light);
    float t = clamp(L / 1.25, 0., 1.);       // 1.25 ~ luz cheia de sol + céu
    float ts = t;
    if(style == 1){                            // pintado à mão
      ts = mix(t, banded(t, bands, 0.35), 0.55);
      ts = clamp(ts + strokes(vUv)*0.16*brush, 0., 1.);
    } else if(style == 2){                     // toon / cel
      ts = mix(0.22, 1.05, banded(t, bands, 0.04));
      float sp = lum(specT);
      specT = step(0.35, sp) * mix(vec3(1.), F0, metal) * 0.9;
    } else if(style == 3){                     // retrô 2000s
      ts = mix(t, banded(t, max(bands*2., 4.), 0.2), 0.35);
    }
    float k = ts / max(t, 1e-3);
    vec3 styled = light * k;
    // sombra puxa para a cor da sombra; luz para a cor do realce
    vec3 tint = mix(shadowTint, lightTint, smoothstep(0.05, 0.85, ts));
    styled = mix(styled, vec3(lum(styled)) * tint * 1.6, style == 3 ? 0.25 : 0.7);
    // pintado à mão: quinas pegam luz (realce clássico de textura pintada)
    if(style == 1) styled += lightTint * smoothstep(0.03, 0.3, curv) * 0.45 * (0.4 + ts);
    light = mix(light, styled, styleAmt);
    // contorno: cavidades e quinas viradas para trás ficam escuras
    if(style == 2 || style == 1){
      float ol = smoothstep(0.08, 0.5, -curv) * outline;
      light *= 1. - ol * styleAmt * (style == 2 ? 0.85 : 0.5);
    }
  }
  vec3 col = diff*light + specT;
  // brilho nas bordas: mais forte em metal
  col += edge * edgeAmt * mix(0.15, 1.0, metal) * mix(vec3(lum(F0)), F0, metal) * (0.5 + 0.5*lum(env + Edir));
  col *= 1. - cavity*cavityAmt*mix(0.5, 1.0, metal);
  if(hasPaint > 0.5) col *= exp2(texture(tPaint, uv).r * paintAmt);
  col *= exposure;
  if(hasEmis>0.5) col += texture(tEmis, uv).rgb*emisInt;
  if(mode==6){ vec3 e = ntHL*0.5+0.5; o = vec4(pow(e, vec3(2.2)), 1.); return; }
  if(mode==1) col = light*exposure*0.5;
  else if(mode==2) col = vec3(ao*aoInd);
  else if(mode==3) col = vec3(visA.y);
  else if(mode==4) col = vec3(visA.x);
  else if(mode==5) col = Eind;
  col = tone(col);
  float l = lum(col);
  col = mix(vec3(l), col, saturation);
  col = (col-0.5)*contrast+0.5;
  if(style == 3 || (style > 0 && levels < 255.)){
    float lv = max(levels, 2.) - 1.;
    vec3 c = clamp(col, 0., 1.);
    c = pow(c, vec3(1./2.2));                 // posteriza em espaço de tela (como as texturas antigas)
    c += bayer4(gl_FragCoord.xy) * dither / lv;
    c = floor(c*lv + 0.5)/lv;
    col = mix(col, pow(clamp(c,0.,1.), vec3(2.2)), styleAmt);
  }
  o = vec4(clamp(col,0.,1.), 1.);
}`;

// ---------------------------------------------------------------------------
export class Baker {
  constructor(renderer) {
    this.renderer = renderer;
    const gl = renderer.getContext();
    this.floatOK = !!gl.getExtension('EXT_color_buffer_float');
    gl.getExtension('EXT_float_blend');
    this.maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    this.accType = THREE.HalfFloatType;
    this.adjU = makeAdjUniforms(); // ajustes por mapa (mesmos da prévia PBR)
    this.posType = this.floatOK ? THREE.FloatType : THREE.HalfFloatType;
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2)); this.quad.frustumCulled = false;
    this.quadScene = new THREE.Scene(); this.quadScene.add(this.quad);
    this.uvMesh = new THREE.Mesh(new THREE.BufferGeometry()); this.uvMesh.frustumCulled = false;
    this.uvScene = new THREE.Scene(); this.uvScene.add(this.uvMesh);

    const px = (r, g, b, a = 255, srgb = false) => {
      const t = new THREE.DataTexture(new Uint8Array([r, g, b, a]), 1, 1);
      if (srgb) t.colorSpace = THREE.SRGBColorSpace; t.needsUpdate = true; return t;
    };
    this.neutral = { base: px(200, 200, 200, 255, true), normal: px(128, 128, 255), white: px(255, 255, 255), black: px(0, 0, 0) };
    const blackHdr = new THREE.DataTexture(new Uint16Array([0, 0, 0, 15360]), 1, 1, THREE.RGBAFormat, THREE.HalfFloatType); blackHdr.needsUpdate = true;
    this.hdr = null; this.blackHdr = blackHdr;

    // uniforms compartilhados
    const v4s = () => Array.from({ length: MAX_LIGHTS }, () => new THREE.Vector4());
    this.U = {
      skyMode: { value: 0 }, skyColor: { value: new THREE.Color() }, groundColor: { value: new THREE.Color() }, up: { value: new THREE.Vector3(0, 1, 0) }, skyInt: { value: 1 },
      tHdr: { value: blackHdr }, hdrRot: { value: 0 }, hdrInt: { value: 1 }, hdrLods: { value: 6 },
      sunDir: { value: new THREE.Vector3(0, 1, 0) }, sunColor: { value: new THREE.Color() }, sunAngle: { value: 0.05 }, sunOn: { value: 0 },
      sunShadow: { value: 1 }, fillCol: { value: new THREE.Color(0, 0, 0) }, lShadow: { value: new Array(MAX_LIGHTS).fill(1) },
      nLights: { value: 0 }, lPos: { value: v4s() }, lCol: { value: v4s() }, lDir: { value: v4s() }, lU: { value: v4s() }, lV: { value: v4s() },
      tNodes: { value: null }, tTris: { value: null }, tNodesH: { value: null }, tTrisH: { value: null }, hlOn: { value: 0 }, hlCage: { value: 0.01 }, hlReach: { value: 0.02 }, sceneR: { value: 1 }, aoDist: { value: 1e30 },
    };
    const raw = (vs, fs, uniforms = {}, extra = {}) => new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: vs, fragmentShader: fs, depthTest: false, depthWrite: false, uniforms, ...extra });
    const avg = { blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.ConstantAlphaFactor, blendDst: THREE.OneMinusConstantAlphaFactor,
      blendSrcAlpha: THREE.ConstantAlphaFactor, blendDstAlpha: THREE.OneMinusConstantAlphaFactor };
    const uvOpts = { side: THREE.DoubleSide, depthTest: true, depthWrite: true, depthFunc: THREE.LessDepth };
    const S = this.U;
    this.gbufMat = raw(UV_VS, GBUF_FS, {}, uvOpts);
    this.projMat = raw(QUAD_VS, PROJ_FS, { ...S, gPos: { value: null }, gNrm: { value: null } });
    this.hlnMat = raw(UV_VS, HLN_FS, { ...S }, uvOpts);
    this.hcolMat = raw(UV_VS, HCOL_FS, { ...S, tHiBase: { value: null } }, uvOpts);
    this.indMat = raw(QUAD_VS, INDIRECT_FS, { ...S, gPos: { value: null }, gNrm: { value: null }, tRad: { value: null },
      radGrid: { value: new THREE.Vector2(1, 1) }, frame: { value: 0 }, giAmt: { value: 1 } }, avg);
    this.dirMat = raw(QUAD_VS, DIRECT_FS, { ...S, gPos: { value: null }, gNrm: { value: null }, frame: { value: 0 } }, avg);
    this.radMat = raw(QUAD_VS, RAD_FS, { ...S, gPos: { value: null }, gNrm: { value: null }, tSH0: { value: null }, tSH1: { value: null }, tSH2: { value: null },
      tVisA: { value: null }, tVisB: { value: null }, tBase: { value: null }, tMetal: { value: null }, tEmis: { value: null },
      chMetal: { value: new THREE.Vector4(1, 0, 0, 0) }, hasEmis: { value: 0 }, emisInt: { value: 1 } });
    const mkAtrous = n => raw(QUAD_VS, atrousFS(n), { ...Object.fromEntries(Array.from({ length: n }, (_, i) => ['t' + i, { value: null }])),
      gPos: { value: null }, gNrm: { value: null }, texel: { value: new THREE.Vector2() }, stepPx: { value: 1 }, sigmaP: { value: 0.02 }, nPow: { value: 16 } });
    const mkDilate = n => raw(QUAD_VS, dilateFS(n), { ...Object.fromEntries(Array.from({ length: n }, (_, i) => ['t' + i, { value: null }])),
      tMask: { value: null }, texel: { value: new THREE.Vector2() }, radius: { value: 6 } });
    this.atrous = { 1: mkAtrous(1), 2: mkAtrous(2), 3: mkAtrous(3) };
    this.dilate = { 1: mkDilate(1), 2: mkDilate(2), 3: mkDilate(3) };
    this.aoCopyMat = raw(QUAD_VS, HEAD + `\nin vec2 vUv; uniform sampler2D t0; layout(location=0) out vec4 o0;\nvoid main(){ float a = clamp(texture(t0, vUv).x, 0., 1.); o0 = vec4(a, a, a, 1.); }`, { t0: { value: null } });
    this.aoOut = [];
    this.dilate1Mat = raw(QUAD_VS, DILATE1_FS, { t0: { value: null }, texel: { value: new THREE.Vector2() }, first: { value: 0 } });
    this.encodeMat = raw(QUAD_VS, ENCODE_FS, { t0: { value: null }, fill: { value: new THREE.Color() } });
    this.composeMat = raw(UV_VS, COMPOSE_FS, { ...S,
      tBase: { value: null }, tNormal: { value: null }, tRough: { value: null }, tMetal: { value: null }, tAO: { value: null }, tEmis: { value: null },
      tSH0: { value: null }, tSH1: { value: null }, tSH2: { value: null }, tVisA: { value: null }, tVisB: { value: null }, tPaint: { value: null }, tHL: { value: null }, hasHL: { value: 0 }, hlStrength: { value: 1 }, tHiCol: { value: null }, hasHiCol: { value: 0 }, tHeight: { value: null }, hasHeight: { value: 0 }, heightScale: { value: 0 }, aoStr: { value: 1 }, aoDirC: { value: 0 }, ...this.adjU,
      chRough: { value: new THREE.Vector4() }, chMetal: { value: new THREE.Vector4() }, chAO: { value: new THREE.Vector4(1, 0, 0, 0) },
      hasNormal: { value: 0 }, hasEmis: { value: 0 }, hasPaint: { value: 0 }, style: { value: 0 }, styleAmt: { value: 1 }, bands: { value: 3 }, brush: { value: 0.5 }, outline: { value: 0.5 }, levels: { value: 255 }, dither: { value: 1 }, seed: { value: 3.7 }, shadowTint: { value: new THREE.Color() }, lightTint: { value: new THREE.Color() }, reflMode: { value: 1 }, viewDir: { value: new THREE.Vector3(0, 0.4, 1).normalize() }, useView: { value: 1 }, reflAmt: { value: 1 }, reflContrast: { value: 1 }, edgeAmt: { value: 0.5 }, cavityAmt: { value: 0.4 }, curvScale: { value: 1 }, normalY: { value: 1 }, normalStrength: { value: 1 }, envSpecAmt: { value: 1 },
      aoTexInd: { value: 1 }, aoTexDir: { value: 0.5 }, specAmt: { value: 1 }, emisInt: { value: 1 }, paintAmt: { value: 1 },
      exposure: { value: 1 }, saturation: { value: 1 }, contrast: { value: 1 }, tonemap: { value: 1 }, mode: { value: 0 } }, uvOpts);

    this.rts = {};
    this.outputs = [];
    this.paint = [];      // ajuste do pincel por conjunto (render targets)
    this.model = null;
    this.textures = [];
    this.n = 0; this.row = 0; this.rowsPerStep = 64;
    this.lightRes = 0;
    this.giAmt = 1;
  }

  // ---------- modelo, texturas, HDR ----------
  setModel(model) {
    this.model = model;
    const t0 = performance.now();
    this.bvh?.nodes.dispose(); this.bvh?.tris.dispose();
    this.bvh = buildBVH(model.sets);
    this.bvhMs = performance.now() - t0;
    this.U.tNodes.value = this.bvh.nodes; this.U.tTris.value = this.bvh.tris;
    if (!this.bvhH) { this.U.tNodesH.value = this.bvh.nodes; this.U.tTrisH.value = this.bvh.tris; }
    this.hln = []; this.hcol = [];
    this.U.sceneR.value = model.bounds.radius;
    // aresta típica da low: o high pode sobressair mais ou menos isso de uma face plana (nariz sobre um quad grande)
    { let L = 0, n = 0; for (const st of model.sets) { const p = st.geometry.attributes.position.array; for (let i = 0; i + 8 < p.length && n < 60000; i += 9) { L += Math.hypot(p[i + 3] - p[i], p[i + 4] - p[i + 1], p[i + 5] - p[i + 2]); n++; } } this.lowEdge = n ? L / n : 0; }
    for (const o of this.outputs) o?.rt?.dispose();
    this.outputs = model.sets.map(() => null);
    for (const p of this.paint) p?.dispose();
    for (const a of this.aoOut || []) a?.dispose(); this.aoOut = [];
    this.paint = model.sets.map(() => null);
    this.freeAll();
    this.lightRes = 0;
  }
  setTextures(tex) { this.textures = tex || []; }
  // modelo detalhado (high poly) para projetar detalhe e luz no low
  setHigh(model) {
    this.bvhH?.nodes.dispose(); this.bvhH?.tris.dispose();
    this.bvhH = model ? buildBVH(model.sets) : null;
    this.highTris = model ? model.tris : 0;
    this.U.tNodesH.value = (this.bvhH || this.bvh)?.nodes || null; this.U.tTrisH.value = (this.bvhH || this.bvh)?.tris || null;
    this.gbufDirty = true; this.hlKey = null;
  }
  setHighBase(tex) { this.hiBase = tex || null; this.hcol = []; }
  setHDR(tex) {
    this.hdr = tex;
    if (tex) {
      tex.generateMipmaps = true; tex.minFilter = THREE.LinearMipmapLinearFilter; tex.magFilter = THREE.LinearFilter;
      tex.wrapS = THREE.RepeatWrapping; tex.wrapT = THREE.ClampToEdgeWrapping; tex.needsUpdate = true;
      this.U.hdrLods.value = Math.max(1, Math.log2(Math.max(tex.image.width, tex.image.height)) - 2);
    }
  }

  rt(key, w, h, opts = {}) {
    const cur = this.rts[key];
    if (cur && cur.width === w && cur.height === h) return cur;
    cur?.dispose();
    const r = new THREE.WebGLRenderTarget(w, h, { depthBuffer: false, type: this.accType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, ...opts });
    for (const t of r.textures) t.generateMipmaps = false;
    this.rts[key] = r;
    return r;
  }
  freeAll() { for (const k of Object.keys(this.rts)) { this.rts[k].dispose(); delete this.rts[k]; } }
  freeTemp() { for (const k of Object.keys(this.rts)) if (/^(comp|pad)/.test(k)) { this.rts[k].dispose(); delete this.rts[k]; } }

  clearRT(rt, r = 0, g = 0, b = 0, a = 0) {
    const R = this.renderer;
    R.setRenderTarget(rt); R.setClearColor(new THREE.Color(r, g, b), a); R.clear(true, rt.depthBuffer, false);
  }
  withState(fn) {
    const R = this.renderer;
    const prevAuto = R.autoClear, prevTarget = R.getRenderTarget();
    const prevClear = R.getClearColor(new THREE.Color()), prevAlpha = R.getClearAlpha();
    R.autoClear = false;
    try { return fn(R); } finally { R.setRenderTarget(prevTarget); R.autoClear = prevAutoClearFix(prevAuto); R.setClearColor(prevClear, prevAlpha); }
  }
  // viewport: desenha o quadro inteiro dentro do retângulo (ladrilho do atlas)
  // scissor: desenha o mapa inteiro mas só atualiza aquele retângulo (fatias de linhas)
  quadPass(target, mat, viewport, scissor) {
    const R = this.renderer;
    this.quad.material = mat;
    if (viewport) target.viewport.set(...viewport);
    if (viewport || scissor) { target.scissor.set(...(scissor || viewport)); target.scissorTest = true; }
    R.setRenderTarget(target); R.render(this.quadScene, this.camera);
    target.viewport.set(0, 0, target.width, target.height); target.scissorTest = false;
  }
  uvPass(target, geometry, mat) {
    const R = this.renderer;
    this.uvMesh.geometry = geometry; this.uvMesh.material = mat;
    R.setRenderTarget(target); R.clear(false, true, false);
    R.render(this.uvScene, this.camera);
  }

  // ---------- configuração de luz ----------
  configure(S, { lightRes }) {
    const model = this.model; if (!model) return;
    const { center, radius } = model.bounds;
    const U = this.U;
    const hdri = S.sky.mode === 'hdri' && this.hdr;
    U.skyMode.value = hdri ? 1 : 0;
    U.tHdr.value = hdri ? this.hdr : this.blackHdr;
    U.hdrRot.value = THREE.MathUtils.degToRad(S.sky.hdriRotation || 0);
    U.hdrInt.value = S.sky.enabled ? (S.sky.hdriIntensity ?? 1) : 0;
    U.skyColor.value.set(S.sky.skyColor).convertSRGBToLinear();
    U.groundColor.value.set(S.sky.groundColor).convertSRGBToLinear();
    U.skyInt.value = S.sky.enabled ? S.sky.intensity : 0;
    U.sunDir.value.copy(sunVector(S.sun));
    U.sunColor.value.set(S.sun.color).convertSRGBToLinear().multiplyScalar(S.sun.enabled ? S.sun.intensity : 0);
    U.sunAngle.value = THREE.MathUtils.degToRad(Math.max(0.05, S.sun.softness));
    U.sunOn.value = S.sun.enabled ? 1 : 0;
    U.sunShadow.value = S.sun.castShadow === false ? 0 : 1;
    const F = S.fill || {};
    U.fillCol.value.set(F.color || '#ffffff').convertSRGBToLinear().multiplyScalar(F.enabled ? (F.intensity ?? 0.6) : 0);
    U.aoDist.value = S.sky.aoDistance > 0 ? S.sky.aoDistance * radius : 1e30;
    const lights = (S.lights || []).filter(l => l.enabled).slice(0, MAX_LIGHTS);
    U.nLights.value = lights.length;
    lights.forEach((l, i) => {
      const pos = new THREE.Vector3(...l.pos).multiplyScalar(radius).add(center);
      const type = { point: 0, spot: 1, rect: 2 }[l.type] ?? 0;
      const dir = lightDir(l);
      const col = new THREE.Color(l.color).convertSRGBToLinear().multiplyScalar(l.intensity);
      U.lPos.value[i].set(pos.x, pos.y, pos.z, type);
      U.lShadow.value[i] = l.castShadow === false ? 0 : 1;
      if (type === 2) {
        const { u, v } = rectAxes(l, radius);
        U.lCol.value[i].set(col.r, col.g, col.b, l.twoSided ? 1 : 0);
        U.lDir.value[i].set(dir.x, dir.y, dir.z, 0);
        U.lU.value[i].set(u.x, u.y, u.z, 0);
        U.lV.value[i].set(v.x, v.y, v.z, 0);
      } else {
        const outer = THREE.MathUtils.degToRad((l.angle ?? 40) / 2), inner = outer * (1 - (l.blend ?? 0.3));
        U.lCol.value[i].set(col.r, col.g, col.b, (l.range ?? 1.5) * radius);
        U.lDir.value[i].set(dir.x, dir.y, dir.z, Math.cos(outer));
        U.lU.value[i].set(0, 0, 0, Math.cos(inner));
        U.lV.value[i].set(0, 0, 0, (l.size ?? 0.05) * radius);
      }
    });
    this.giAmt = S.gi.enabled ? S.gi.intensity : 0;
    const H = S.high || {};
    const hlUse = !!(this.bvhH && H.enabled);
    U.hlOn.value = hlUse && H.light !== false ? 1 : 0;
    U.hlCage.value = (H.cage ?? 0.02) * radius;
    U.hlReach.value = (this.lowEdge || 0) * 0.5;
    const key = `${hlUse}|${U.hlOn.value}|${U.hlCage.value}|${U.hlReach.value}`;
    if (key !== this.hlKey) { this.hlKey = key; this.gbufDirty = true; this.hln = []; this.hcol = []; }
    this.hlUse = hlUse;
    this.S = S;
    if (lightRes !== this.lightRes) { this.lightRes = Math.min(lightRes, this.maxTex); this.gbufDirty = true; }
  }

  // começa de novo a acumulação
  reset() {
    if (!this.model) return;
    this.n = 0; this.row = 0;
    this.withState(() => {
      const res = this.lightRes, sets = this.model.sets;
      if (this.gbufDirty) {
        sets.forEach((s, k) => {
          const g = this.rt('gbuf' + k, res, res, { type: this.posType, count: 2, depthBuffer: true, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
          this.clearRT(g, 0, 0, 0, 0);
          this.uvPass(g, s.geometry, this.gbufMat);
          // com high poly: os pontos e normais passam a ser os da superfície detalhada
          if (this.U.hlOn.value === 1) {
            const gh = this.rt('gbufH' + k, res, res, { type: this.posType, count: 2, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
            this.projMat.uniforms.gPos.value = g.textures[0]; this.projMat.uniforms.gNrm.value = g.textures[1];
            this.quadPass(gh, this.projMat);
          }
        });
        this.gbufDirty = false;
      }
      sets.forEach((s, k) => {
        this.clearRT(this.rt('ind' + k, res, res, { count: 3 }));
        this.clearRT(this.rt('dir' + k, res, res, { count: 2 }));
      });
      const grid = Math.ceil(Math.sqrt(sets.length)), tile = Math.max(64, res >> 1);
      this.radGrid = grid; this.radTile = tile;
      const rad = this.rt('rad', grid * tile, grid * tile);
      this.clearRT(rad);
      this.radDirty = true;
    });
  }

  // uma fatia de trabalho (linhas do mapa de luz); devolve passadas completas
  step() {
    if (!this.model || !this.lightRes) return this.n;
    const res = this.lightRes, sets = this.model.sets;
    this.withState(() => {
      const rows = Math.max(8, Math.min(res, this.rowsPerStep | 0));
      const y0 = this.row, h = Math.min(rows, res - y0);
      const alpha = 1 / (this.n + 1);
      this.indMat.blendAlpha = alpha; this.dirMat.blendAlpha = alpha;
      const I = this.indMat.uniforms, D = this.dirMat.uniforms;
      I.frame.value = D.frame.value = this.n;
      I.tRad.value = this.rts.rad.texture; I.radGrid.value.set(this.radGrid, this.radGrid); I.giAmt.value = this.giAmt;
      sets.forEach((s, k) => {
        const g = this.trace(k);
        I.gPos.value = D.gPos.value = g.textures[0];
        I.gNrm.value = D.gNrm.value = g.textures[1];
        this.quadPass(this.rts['ind' + k], this.indMat, null, [0, y0, res, h]);
        this.quadPass(this.rts['dir' + k], this.dirMat, null, [0, y0, res, h]);
      });
      this.row += h;
      if (this.row >= res) {
        this.row = 0; this.n++;
        // atualiza a luz rebatida de vez em quando (mais no começo)
        if (this.giAmt > 0 && (this.n <= 4 || (this.n & (this.n - 1)) === 0 || this.n % 16 === 0)) this.updateRadiance();
      }
    });
    return this.n;
  }

  trace(k) { return (this.U.hlOn.value === 1 && this.rts['gbufH' + k]) || this.rts['gbuf' + k]; }
  updateRadiance() {
    const sets = this.model.sets, tile = this.radTile, rad = this.rts.rad;
    const R = this.radMat.uniforms, N = this.neutral;
    sets.forEach((s, k) => {
      const g = this.trace(k), ind = this.rts['ind' + k], dir = this.rts['dir' + k];
      const tex = this.textures[k] || {};
      R.gPos.value = g.textures[0]; R.gNrm.value = g.textures[1];
      R.tSH0.value = ind.textures[0]; R.tSH1.value = ind.textures[1]; R.tSH2.value = ind.textures[2];
      R.tVisA.value = dir.textures[0]; R.tVisB.value = dir.textures[1];
      R.tBase.value = tex.base || N.base;
      R.tMetal.value = tex.metal || tex.orm || N.black;
      R.chMetal.value.set(...(tex.metal ? [1, 0, 0, 0] : tex.orm ? [0, 0, 1, 0] : [1, 0, 0, 0]));
      R.tEmis.value = tex.emissive || N.black; R.hasEmis.value = tex.emissive ? 1 : 0;
      R.emisInt.value = this.S.material.emissive;
      this.quadPass(rad, this.radMat, [(k % this.radGrid) * tile, Math.floor(k / this.radGrid) * tile, tile, tile]);
    });
    // margem no atlas (dentro de cada ladrilho)
    const tmp = this.rt('radTmp', rad.width, rad.height);
    const D = this.dilate[1].uniforms;
    D.t0.value = rad.texture; D.tMask.value = rad.texture; D.texel.value.set(1 / rad.width, 1 / rad.height); D.radius.value = 4;
    this.quadPass(tmp, this.dilate[1]);
    // troca: o atlas passa a ser o dilatado
    this.rts.rad = tmp; this.rts.radTmp = rad;
  }

  // ---------- saída ----------
  // filtra e compõe a textura final de cada conjunto
  compose(outRes, { final = false, quality = 'good' } = {}) {
    if (!this.model || !this.lightRes) return;
    const S = this.S, Q = QUALITY[quality] || QUALITY.good;
    outRes = Math.min(outRes, this.maxTex);
    this.withState(R => {
      const res = this.lightRes, sets = this.model.sets;
      // força do filtro: mais forte com poucas passadas
      const n = Math.max(1, this.n);
      const passes = S.output.denoise === false ? 0 : (n < 8 ? 4 : n < 32 ? 3 : n < 128 ? 2 : 1);
      sets.forEach((s, k) => {
        const g = this.rts['gbuf' + k], ind = this.rts['ind' + k], dir = this.rts['dir' + k];
        let shT = ind.textures, visT = dir.textures;
        // anti-ruído
        if (passes > 0) {
          const a3 = this.atrous[3], a2 = this.atrous[2];
          for (const m of [a3, a2]) { m.uniforms.gPos.value = g.textures[0]; m.uniforms.gNrm.value = g.textures[1]; m.uniforms.texel.value.set(1 / res, 1 / res); }
          let srcA = ind, srcB = dir;
          for (let i = 0; i < passes; i++) {
            const st = 1 << i;
            const sig = this.model.bounds.radius * (0.006 + 0.004 * st) * (1024 / res) * (n < 32 ? 1.5 : 1);
            const dA = this.rt(`dn3_${i & 1}`, res, res, { count: 3 }), dB = this.rt(`dn2_${i & 1}`, res, res, { count: 2 });
            a3.uniforms.t0.value = srcA.textures[0]; a3.uniforms.t1.value = srcA.textures[1]; a3.uniforms.t2.value = srcA.textures[2];
            a3.uniforms.stepPx.value = st; a3.uniforms.sigmaP.value = sig; a3.uniforms.nPow.value = 16;
            this.quadPass(dA, a3);
            // sombras: filtro mais leve para não borrar as bordas
            a2.uniforms.t0.value = srcB.textures[0]; a2.uniforms.t1.value = srcB.textures[1];
            a2.uniforms.stepPx.value = st; a2.uniforms.sigmaP.value = sig * 0.5; a2.uniforms.nPow.value = 32;
            if (i < Math.max(1, passes - 1)) { this.quadPass(dB, a2); srcB = dB; }
            srcA = dA;
          }
          shT = srcA.textures; visT = srcB.textures;
        }
        // margem
        const d3 = this.dilate[3], d2 = this.dilate[2];
        const lpad = 8;
        const mA = this.rt('dl3', res, res, { count: 3 }), mB = this.rt('dl2', res, res, { count: 2 });
        d3.uniforms.t0.value = shT[0]; d3.uniforms.t1.value = shT[1]; d3.uniforms.t2.value = shT[2];
        d3.uniforms.tMask.value = g.textures[0]; d3.uniforms.texel.value.set(1 / res, 1 / res); d3.uniforms.radius.value = lpad;
        this.quadPass(mA, d3);
        d2.uniforms.t0.value = visT[0]; d2.uniforms.t1.value = visT[1];
        d2.uniforms.tMask.value = g.textures[0]; d2.uniforms.texel.value.set(1 / res, 1 / res); d2.uniforms.radius.value = lpad;
        this.quadPass(mB, d2);
        // AO calculado guardado à parte (vai para a prévia PBR). Só com a 1ª passada completa: antes disso as
        // linhas ainda não traçadas são pretas; entre um bake e outro fica o último AO completo
        if (this.n >= 1) {
          let ao = this.aoOut[k];
          if (!ao || ao.width !== res) { ao?.dispose(); ao = this.aoOut[k] = new THREE.WebGLRenderTarget(res, res, { depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter }); ao.texture.generateMipmaps = false; }
          this.aoCopyMat.uniforms.t0.value = mB.textures[0];
          this.quadPass(ao, this.aoCopyMat);
        }

        // normal do high (uma vez por resolução)
        if (this.hlUse) {
          if (!this.hln[k] || this.hln[k].width !== outRes) {
            const hr = this.rt('hln' + k, outRes, outRes, { depthBuffer: true });
            this.clearRT(hr, 0, 0, 0, 0);
            this.uvPass(hr, s.geometry, this.hlnMat);
            const tmp = this.rt('hlnTmp', outRes, outRes, { depthBuffer: false });
            const D = this.dilate[1].uniforms;
            D.t0.value = hr.texture; D.tMask.value = hr.texture; D.texel.value.set(1 / outRes, 1 / outRes); D.radius.value = 6;
            this.quadPass(tmp, this.dilate[1]);
            this.rts['hln' + k] = tmp; this.rts.hlnTmp = hr;
            this.hln[k] = tmp;
          }
          // cor do high (se tiver textura de cor)
          if (this.hiBase && S.high?.color !== false && (!this.hcol[k] || this.hcol[k].width !== outRes)) {
            const hr = this.rt('hcolA' + k, outRes, outRes, { depthBuffer: true });
            this.clearRT(hr, 0, 0, 0, 0);
            this.hcolMat.uniforms.tHiBase.value = this.hiBase;
            this.uvPass(hr, s.geometry, this.hcolMat);
            const tmp = this.rt('hcolB' + k, outRes, outRes, { depthBuffer: false });
            const D = this.dilate[1].uniforms;
            D.t0.value = hr.texture; D.tMask.value = hr.texture; D.texel.value.set(1 / outRes, 1 / outRes); D.radius.value = 6;
            this.quadPass(tmp, this.dilate[1]);
            this.hcol[k] = tmp;
          }
        }
        // composição
        const msaa = final && outRes <= 2048 ? Q.msaa : 0;
        const comp = this.rt('comp', outRes, outRes, { samples: msaa, depthBuffer: true });
        this.clearRT(comp, 0, 0, 0, 0);
        this._composeRes = outRes;
        this.setComposeUniforms(S, this.textures[k] || {}, mA, mB, k);
        this.uvPass(comp, s.geometry, this.composeMat);
        const pad = Math.max(1, Math.round((S.output.padding | 0 || 8) * outRes / 1024));
        const padded = this.dilateFinal(comp, pad);
        let out = this.outputs[k];
        if (!out || out.rt.width !== outRes) {
          out?.rt.dispose();
          const rt = new THREE.WebGLRenderTarget(outRes, outRes, { depthBuffer: false, colorSpace: THREE.SRGBColorSpace,
            minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: true, anisotropy: 8 });
          out = this.outputs[k] = { rt, w: outRes, h: outRes };
        }
        this.encodeMat.uniforms.t0.value = padded.texture;
        this.encodeMat.uniforms.fill.value.set('#000000');
        this.quadPass(out.rt, this.encodeMat);
        out.version = (out.version || 0) + 1;
      });
      if (final) this.freeTemp();
    });
  }

  // saída a partir de uma imagem pronta (bake "igual à prévia PBR"): mesma borda (padding) e mesmo formato do bake normal
  outputFrom(k, outRes, renderInto) {
    return this.withState(() => {
      const src = this.rt('pbrUV', outRes, outRes, { depthBuffer: true });
      renderInto(src);
      const pad = Math.max(1, Math.round((this.S?.output?.padding | 0 || 8) * outRes / 1024));
      const padded = this.dilateFinal(src, pad);
      let out = this.outputs[k];
      if (!out || out.rt.width !== outRes) {
        out?.rt.dispose();
        const rt = new THREE.WebGLRenderTarget(outRes, outRes, { depthBuffer: false, colorSpace: THREE.SRGBColorSpace,
          minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: true, anisotropy: 8 });
        out = this.outputs[k] = { rt, w: outRes, h: outRes };
      }
      this.encodeMat.uniforms.t0.value = padded.texture;
      this.encodeMat.uniforms.fill.value.set('#000000');
      this.quadPass(out.rt, this.encodeMat);
      out.version = (out.version || 0) + 1;
      return out;
    });
  }

  dilateFinal(src, iterations) {
    const w = src.width, h = src.height;
    const A = this.rt('padA', w, h, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter }), B = this.rt('padB', w, h, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    const U = this.dilate1Mat.uniforms; U.texel.value.set(1 / w, 1 / h);
    let s = src.texture, t = [A, B], ti = 0, last = A;
    for (let i = 0; i < iterations; i++) {
      U.t0.value = s; U.first.value = i === 0 ? 1 : 0;
      last = t[ti]; this.quadPass(last, this.dilate1Mat); s = last.texture; ti ^= 1;
    }
    return last;
  }

  setComposeUniforms(S, tex, sh, vis, k) {
    const U = this.composeMat.uniforms, N = this.neutral, orm = tex.orm;
    U.tBase.value = tex.base || N.base;
    U.tNormal.value = tex.normal || N.normal; U.hasNormal.value = tex.normal ? 1 : 0;
    if (tex.rough) { U.tRough.value = tex.rough; U.chRough.value.set(1, 0, 0, 0); }
    else if (orm) { U.tRough.value = orm; U.chRough.value.set(0, 1, 0, 0); }
    else { U.tRough.value = N.white; U.chRough.value.set(S.material.defaultRough ?? 0.6, 0, 0, 0); }
    U.tMetal.value = tex.metal || orm || N.black;
    U.chMetal.value.set(...(tex.metal ? [1, 0, 0, 0] : orm ? [0, 0, 1, 0] : [1, 0, 0, 0]));
    U.tAO.value = tex.ao || orm || N.white; U.chAO.value.set(1, 0, 0, 0);
    U.tEmis.value = tex.emissive || N.black; U.hasEmis.value = tex.emissive ? 1 : 0;
    syncAdjUniforms(this.adjU, S.maps);
    U.aoStr.value = S.ao?.enabled === false ? 0 : (S.ao?.strength ?? 1); U.aoDirC.value = S.ao?.direct ?? 0;
    U.tHeight.value = tex.height || N.black; U.hasHeight.value = tex.height ? 1 : 0;
    U.heightScale.value = (S.maps?.height?.strength ?? 0.5) * (this.model?.bounds?.radius || 1) * 0.02;
    U.tSH0.value = sh.textures[0]; U.tSH1.value = sh.textures[1]; U.tSH2.value = sh.textures[2];
    U.tVisA.value = vis.textures[0]; U.tVisB.value = vis.textures[1];
    U.hasHL.value = this.hlUse && this.hln[k] ? 1 : 0;
    U.tHL.value = this.hln[k]?.texture || N.normal;
    U.hlStrength.value = S.high?.strength ?? 1;
    const hc = this.hlUse && this.hiBase && S.high?.color !== false ? this.hcol[k] : null;
    U.tHiCol.value = hc?.texture || N.black; U.hasHiCol.value = hc ? 1 : 0;
    const p = this.paint[k];
    U.tPaint.value = p ? p.texture : N.black; U.hasPaint.value = p ? 1 : 0; U.paintAmt.value = S.paint?.strength ?? 1;
    U.normalY.value = (tex.normalDirectX ?? S.material.normalDirectX) ? -1 : 1;
    U.normalStrength.value = S.material.normalStrength;
    U.envSpecAmt.value = 1;
    const M = S.metal || {};
    U.reflMode.value = M.env === 'sky' ? 0 : 1;
    U.useView.value = M.useView === false ? 0 : 1;
    const va = THREE.MathUtils.degToRad(M.viewAzimuth ?? 20), ve = THREE.MathUtils.degToRad(M.viewElevation ?? 25);
    U.viewDir.value.set(Math.cos(ve) * Math.sin(va), Math.sin(ve), Math.cos(ve) * Math.cos(va)).normalize();
    U.reflAmt.value = M.reflection ?? 1;
    U.reflContrast.value = M.contrast ?? 1;
    U.edgeAmt.value = M.edges ?? 0.5;
    U.cavityAmt.value = M.cavity ?? 0.4;
    U.curvScale.value = (this._composeRes || 1024) / 1024 * 4;
    const St = S.style || {};
    U.style.value = { real: 0, hand: 1, toon: 2, retro: 3 }[St.mode] ?? 0;
    U.styleAmt.value = St.strength ?? 1;
    U.bands.value = St.bands ?? 3;
    U.brush.value = St.brush ?? 0.5;
    U.outline.value = St.outline ?? 0.5;
    U.levels.value = St.mode === 'retro' ? (St.levels ?? 24) : (St.posterize ? St.levels ?? 24 : 255);
    U.dither.value = St.dither === false ? 0 : 1;
    U.shadowTint.value.set(St.shadowColor || '#5a5f8c').convertSRGBToLinear();
    U.lightTint.value.set(St.lightColor || '#fff1d6').convertSRGBToLinear();
    U.aoTexInd.value = S.material.aoTex; U.aoTexDir.value = S.material.aoTexDirect;
    U.specAmt.value = S.material.specular; U.emisInt.value = S.material.emissive;
    U.exposure.value = S.output.exposure; U.saturation.value = S.output.saturation ?? 1; U.contrast.value = S.output.contrast ?? 1;
    U.tonemap.value = S.output.tonemap === 'clip' ? 0 : 1;
    U.mode.value = { final: 0, light: 1, ao: 2, dbgSun: 3, dbgAO: 4, dbgInd: 5, normal: 6 }[S.output.mode] ?? 0;
  }

  // ---------- pincel de luz ----------
  paintTarget(k, res = 1024) {
    let p = this.paint[k];
    if (!p) {
      p = new THREE.WebGLRenderTarget(res, res, { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
      p.texture.generateMipmaps = false;
      this.withState(() => this.clearRT(p, 0, 0, 0, 0));
      this.paint[k] = p;
    }
    return p;
  }
  paintDot(k, uv, radius, amount) {
    const p = this.paintTarget(k);
    if (!this.paintMat) {
      this.paintMat = new THREE.RawShaderMaterial({ glslVersion: THREE.GLSL3, depthTest: false, depthWrite: false,
        blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
        uniforms: { center: { value: new THREE.Vector2() }, radius: { value: 0.01 }, amount: { value: 0.1 } },
        vertexShader: HEAD + `in vec3 position; uniform vec2 center; uniform float radius; out vec2 vL;
          void main(){ vL = position.xy; gl_Position = vec4((center + position.xy*radius)*2.-1., 0., 1.); }`,
        fragmentShader: HEAD + `in vec2 vL; uniform float amount; layout(location=0) out vec4 o;
          void main(){ float d = length(vL); if(d > 1.) discard; float f = 1. - d*d; o = vec4(amount*f*f, 0., 0., 0.); }` });
      this.paintMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.paintMat); this.paintMesh.frustumCulled = false;
      this.paintScene = new THREE.Scene(); this.paintScene.add(this.paintMesh);
    }
    this.paintMat.uniforms.center.value.copy(uv); this.paintMat.uniforms.radius.value = radius; this.paintMat.uniforms.amount.value = amount;
    this.withState(R => { R.setRenderTarget(p); R.render(this.paintScene, this.camera); });
  }
  // pintura <-> PNG (16 bits divididos em R e G)
  exportPaint(k) {
    const p = this.paint[k]; if (!p) return null;
    const w = p.width, h = p.height;
    if (!this.paintCodec) {
      const mk = fs => new THREE.RawShaderMaterial({ glslVersion: THREE.GLSL3, depthTest: false, depthWrite: false, uniforms: { t0: { value: null } }, vertexShader: QUAD_VS, fragmentShader: HEAD + fs });
      this.paintCodec = {
        enc: mk(`in vec2 vUv; uniform sampler2D t0; layout(location=0) out vec4 o;
          void main(){ float x = floor(clamp(texture(t0, vUv).r/32.+0.5, 0., 1.)*65535.+0.5); float hi = floor(x/256.); o = vec4(hi/255., (x-hi*256.)/255., 0., 1.); }`),
        dec: mk(`in vec2 vUv; uniform sampler2D t0; layout(location=0) out vec4 o;
          void main(){ vec4 c = texture(t0, vUv); float x = (floor(c.r*255.+0.5)*256. + floor(c.g*255.+0.5))/65535.; o = vec4((x-0.5)*32., 0., 0., 0.); }`),
      };
    }
    const rt = new THREE.WebGLRenderTarget(w, h, { depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    this.paintCodec.enc.uniforms.t0.value = p.texture;
    this.withState(() => this.quadPass(rt, this.paintCodec.enc));
    const buf = new Uint8Array(w * h * 4);
    this.renderer.readRenderTargetPixels(rt, 0, 0, w, h, buf);
    rt.dispose();
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
    const ctx = cv.getContext('2d'), img = ctx.createImageData(w, h), row = w * 4;
    for (let y = 0; y < h; y++) img.data.set(buf.subarray((h - 1 - y) * row, (h - y) * row), y * row);
    ctx.putImageData(img, 0, 0);
    return cv;
  }
  importPaint(k, image) {
    const p = this.paintTarget(k, image.width);
    const tex = new THREE.Texture(image); tex.flipY = true; tex.colorSpace = THREE.NoColorSpace;
    tex.minFilter = tex.magFilter = THREE.NearestFilter; tex.generateMipmaps = false; tex.needsUpdate = true;
    this.exportPaint(k); // garante os shaders
    this.paintCodec.dec.uniforms.t0.value = tex;
    this.withState(() => this.quadPass(p, this.paintCodec.dec));
    tex.dispose();
  }
  hasPaint() { return this.paint.some(Boolean); }
  clearPaint() { for (const p of this.paint) p && this.withState(() => this.clearRT(p, 0, 0, 0, 0)); }

  readCanvas(k) {
    const out = this.outputs[k]; if (!out) return null;
    const { w, h } = out, buf = new Uint8Array(w * h * 4);
    this.renderer.readRenderTargetPixels(out.rt, 0, 0, w, h, buf);
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
    const ctx = cv.getContext('2d'), img = ctx.createImageData(w, h), row = w * 4;
    for (let y = 0; y < h; y++) img.data.set(buf.subarray((h - 1 - y) * row, (h - y) * row), y * row);
    ctx.putImageData(img, 0, 0);
    return cv;
  }
}

function prevAutoClearFix(v) { return v; }

export function sunVector(sun) {
  const az = THREE.MathUtils.degToRad(sun.azimuth), el = THREE.MathUtils.degToRad(sun.elevation);
  return new THREE.Vector3(Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az)).normalize();
}
// direção de spot/retangular a partir de yaw/pitch (graus); pitch -90 = apontando para baixo
export function lightDir(l) {
  const yaw = THREE.MathUtils.degToRad(l.yaw ?? 0), pitch = THREE.MathUtils.degToRad(l.pitch ?? -90);
  return new THREE.Vector3(Math.cos(pitch) * Math.sin(yaw), Math.sin(pitch), Math.cos(pitch) * Math.cos(yaw)).normalize();
}
export function rectAxes(l, radius) {
  const n = lightDir(l);
  const ref = Math.abs(n.y) > 0.99 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0);
  const u = new THREE.Vector3().crossVectors(ref, n).normalize();
  const v = new THREE.Vector3().crossVectors(n, u).normalize();
  return { n, u: u.multiplyScalar((l.width ?? 0.5) * radius * 0.5), v: v.multiplyScalar((l.height ?? 0.5) * radius * 0.5) };
}
