import * as THREE from 'three';

/**
 * Replaces Three.js's built-in uniform fog chunks globally so every material in
 * Whispering Valley receives altitude-attenuated golden-hour river mist and
 * directional solar in-scattering. Must be called once before compiling shaders.
 */
export function installHeightFogShaderChunks(sunDirection: THREE.Vector3): void {
  const s = sunDirection.clone().normalize();
  const sx = s.x.toFixed(5);
  const sy = s.y.toFixed(5);
  const sz = s.z.toFixed(5);

  THREE.ShaderChunk.fog_pars_vertex = `
#ifdef USE_FOG
  varying float vFogDepth;
  varying vec3 vFogWorldPos;
#endif
`;

  THREE.ShaderChunk.fog_vertex = `
#ifdef USE_FOG
  vFogDepth = - mvPosition.z;
  vec4 fogWp = vec4( transformed, 1.0 );
  #ifdef USE_BATCHING
    fogWp = batchingMatrix * fogWp;
  #endif
  #ifdef USE_INSTANCING
    fogWp = instanceMatrix * fogWp;
  #endif
  fogWp = modelMatrix * fogWp;
  vFogWorldPos = fogWp.xyz;
#endif
`;

  THREE.ShaderChunk.fog_pars_fragment = `
#ifdef USE_FOG
  uniform vec3 fogColor;
  varying float vFogDepth;
  varying vec3 vFogWorldPos;
  #ifdef FOG_EXP2
    uniform float fogDensity;
  #else
    uniform float fogNear;
    uniform float fogFar;
  #endif
#endif
`;

  THREE.ShaderChunk.fog_fragment = `
#ifdef USE_FOG
  #ifdef FOG_EXP2
    float distFog = 1.0 - exp( - fogDensity * fogDensity * vFogDepth * vFogDepth );
  #else
    float distFog = smoothstep( fogNear, fogFar, vFogDepth );
  #endif
  float mistNoise = 0.86 + 0.14 * sin( vFogWorldPos.x * 0.055 + vFogWorldPos.z * 0.032 ) * cos( vFogWorldPos.z * 0.048 - vFogWorldPos.x * 0.025 );
  float hDecay = exp( - max( vFogWorldPos.y - 0.55, 0.0 ) * 0.17 );
  float mistDist = 1.0 - exp( - max( vFogDepth - 11.0, 0.0 ) * 0.017 );
  float valleyMist = clamp( mistDist * hDecay * 0.68 * mistNoise, 0.0, 0.78 );
  float totalFog = clamp( 1.0 - ( 1.0 - distFog ) * ( 1.0 - valleyMist ), 0.0, 0.95 );

  if ( totalFog > 0.004 ) {
    vec3 fogRayDir = normalize( vFogWorldPos - cameraPosition );
    float fogSunAmt = max( dot( fogRayDir, vec3(${sx}, ${sy}, ${sz}) ), 0.0 );
    vec3 coolMist = fogColor * vec3( 0.85, 0.91, 1.03 );
    vec3 warmMist = vec3( 1.12, 0.88, 0.58 );
    vec3 finalFogCol = mix( coolMist, warmMist, pow( fogSunAmt, 3.0 ) );
    gl_FragColor.rgb = mix( gl_FragColor.rgb, finalFogCol, totalFog );
  }
#endif
`;
}
