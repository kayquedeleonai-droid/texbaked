// Ajustes por mapa (Base Color, Metal, Roughness, Normal, Height, AO).
// O mesmo código GLSL entra na prévia PBR (material do three.js) e no bake por ray tracing, para os dois lerem os
// mapas do mesmo jeito. Os valores ficam em S.maps; a interface mexe nos uniforms sem recompilar shader.
import * as THREE from 'three';

export const MAP_DEFAULTS = {
  base: { brightness: 1, contrast: 1, saturation: 1, hue: 0, tint: '#ffffff' },
  metal: { scale: 1, offset: 0 },
  rough: { scale: 1, offset: 0, invert: false },
  normal: { strength: 1, flipY: false },
  height: { strength: 0.5 },
  ao: { strength: 1 },
};

// uniforms compartilhados (um objeto só: todos os materiais apontam para os mesmos { value })
export function makeAdjUniforms() {
  return {
    mbBright: { value: 1 }, mbContrast: { value: 1 }, mbSat: { value: 1 }, mbHue: { value: 0 }, mbTint: { value: new THREE.Color(1, 1, 1) },
    mmScale: { value: 1 }, mmOffset: { value: 0 },
    mrScale: { value: 1 }, mrOffset: { value: 0 }, mrInvert: { value: 0 },
    tbShow: { value: 0 },
  };
}
export function syncAdjUniforms(U, M) {
  const m = { ...MAP_DEFAULTS, ...(M || {}) };
  const b = { ...MAP_DEFAULTS.base, ...m.base }, me = { ...MAP_DEFAULTS.metal, ...m.metal }, r = { ...MAP_DEFAULTS.rough, ...m.rough };
  U.mbBright.value = b.brightness; U.mbContrast.value = b.contrast; U.mbSat.value = b.saturation;
  U.mbHue.value = THREE.MathUtils.degToRad(b.hue || 0); U.mbTint.value.set(b.tint || '#ffffff').convertSRGBToLinear();
  U.mmScale.value = me.scale; U.mmOffset.value = me.offset;
  U.mrScale.value = r.scale; U.mrOffset.value = r.offset; U.mrInvert.value = r.invert ? 1 : 0;
}

// funções GLSL (cor de entrada e saída lineares; o ajuste de brilho/contraste/saturação/matiz é feito em sRGB,
// que é como o artista enxerga a cor)
export const ADJ_GLSL = `
uniform float mbBright, mbContrast, mbSat, mbHue; uniform vec3 mbTint;
uniform float mmScale, mmOffset, mrScale, mrOffset, mrInvert;
vec3 tbAdjBase( vec3 c ) {
  vec3 s = pow( max( c, vec3( 0.0 ) ), vec3( 1.0 / 2.2 ) );
  s = ( s - 0.5 ) * mbContrast + 0.5;
  s *= mbBright;
  float l = dot( s, vec3( 0.299, 0.587, 0.114 ) );
  s = mix( vec3( l ), s, mbSat );
  if ( abs( mbHue ) > 1e-4 ) {
    float Y = dot( s, vec3( 0.299, 0.587, 0.114 ) ), I = dot( s, vec3( 0.596, -0.274, -0.322 ) ), Q = dot( s, vec3( 0.211, -0.523, 0.312 ) );
    float ch = cos( mbHue ), sh = sin( mbHue ), I2 = I * ch - Q * sh, Q2 = I * sh + Q * ch;
    s = vec3( Y + 0.956 * I2 + 0.621 * Q2, Y - 0.272 * I2 - 0.647 * Q2, Y - 1.106 * I2 + 1.703 * Q2 );
  }
  return pow( max( s, vec3( 0.0 ) ), vec3( 2.2 ) ) * mbTint;
}
float tbAdjRough( float r ) { r = mrInvert > 0.5 ? 1.0 - r : r; return clamp( r * mrScale + mrOffset, 0.02, 1.0 ); }
float tbAdjMetal( float m ) { return clamp( m * mmScale + mmOffset, 0.0, 1.0 ); }
`;

// relevo a partir do height map (mesma conta do bumpMap do three.js, mas somada ao normal map: o three ignora o
// bump quando há normal map). surf_pos e n no mesmo espaço; scale em unidades do modelo por 1.0 de altura
export const BUMP_GLSL = `
vec3 tbBump( sampler2D hm, vec2 uv, float scale, vec3 surf_pos, vec3 n ) {
  vec2 dSTdx = dFdx( uv ), dSTdy = dFdy( uv );
  float H = texture( hm, uv ).x;
  vec2 dHdxy = vec2( texture( hm, uv + dSTdx ).x - H, texture( hm, uv + dSTdy ).x - H ) * scale;
  vec3 vSigmaX = dFdx( surf_pos ), vSigmaY = dFdy( surf_pos );
  vec3 R1 = cross( vSigmaY, n ), R2 = cross( n, vSigmaX );
  float fDet = dot( vSigmaX, R1 );
  vec3 vGrad = sign( fDet ) * ( dHdxy.x * R1 + dHdxy.y * R2 );
  return normalize( abs( fDet ) * n - vGrad );
}
`;

// injeta no MeshStandardMaterial do three.js (prévia PBR e bake "igual à prévia")
//   U: ajustes compartilhados (+ tbShow: ver um canal só); H: { tbHeight, tbHeightScale } se há height map;
//   A: { tbAO, tbAOAmt, tbAOPow, tbAODir } se há AO calculado por ray tracing
export function patchStandard(sh, U, H, A) {
  Object.assign(sh.uniforms, U);
  sh.vertexShader = 'varying vec2 tbUv;\n' + sh.vertexShader.replace('void main() {', 'void main() {\n  tbUv = uv;');
  let f = sh.fragmentShader;
  let pre = 'varying vec2 tbUv;\nuniform int tbShow;\n';
  if (H) {
    Object.assign(sh.uniforms, H);
    pre += 'uniform sampler2D tbHeight; uniform float tbHeightScale;\n' + BUMP_GLSL;
    f = f.replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\n  normal = tbBump( tbHeight, tbUv, tbHeightScale, - vViewPosition, normal );');
  }
  let aoShow = '1.0';
  if (A) {
    Object.assign(sh.uniforms, A);
    pre += 'uniform sampler2D tbAO; uniform float tbAOAmt, tbAOPow, tbAODir;\n';
    f = f.replace('#include <aomap_fragment>', `#include <aomap_fragment>
  float tbA = pow( clamp( texture( tbAO, tbUv ).r, 0.0, 1.0 ), tbAOPow );
  reflectedLight.indirectDiffuse *= mix( 1.0, tbA, tbAOAmt );
  reflectedLight.indirectSpecular *= mix( 1.0, tbA, tbAOAmt );
  reflectedLight.directDiffuse *= mix( 1.0, tbA, tbAODir );
  reflectedLight.directSpecular *= mix( 1.0, tbA, tbAODir );`);
    aoShow = 'tbA';
  }
  // ver um canal só (cinza = valor cru do mapa já ajustado)
  const g = v => `vec3( pow( clamp( ${v}, 0.0, 1.0 ), 2.2 ) )`;
  const show = `
  if ( tbShow == 1 ) gl_FragColor = vec4( diffuseColor.rgb, 1.0 );
  else if ( tbShow == 2 ) gl_FragColor = vec4( ${g('roughnessFactor')}, 1.0 );
  else if ( tbShow == 3 ) gl_FragColor = vec4( ${g('metalnessFactor')}, 1.0 );
  else if ( tbShow == 4 ) gl_FragColor = vec4( pow( inverseTransformDirection( normal, viewMatrix ) * 0.5 + 0.5, vec3( 2.2 ) ), 1.0 );
  else if ( tbShow == 5 ) {
    float tbAOv = ${aoShow};
    #ifdef USE_AOMAP
      tbAOv *= ambientOcclusion;
    #endif
    gl_FragColor = vec4( ${g('tbAOv')}, 1.0 );
  }
  else if ( tbShow == 6 ) gl_FragColor = vec4( ${H ? g('texture( tbHeight, tbUv ).r') : 'vec3( 0.0 )'}, 1.0 );`;
  f = f.replace('#include <tonemapping_fragment>', '#include <tonemapping_fragment>' + show);
  sh.fragmentShader = ADJ_GLSL + pre + f
    .replace('#include <map_fragment>', '#include <map_fragment>\n  diffuseColor.rgb = tbAdjBase( diffuseColor.rgb );')
    .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\n  roughnessFactor = tbAdjRough( roughnessFactor );')
    .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\n  metalnessFactor = tbAdjMetal( metalnessFactor );');
}
