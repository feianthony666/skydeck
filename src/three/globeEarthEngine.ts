import * as THREE from 'three';
import type {BasemapVariant, GpuTileManager} from './gpuTileLayer';
import {buildSemanticTerrainCanvas, GPU_THEME_PALETTES, type ParsedMvtTile} from './vectorTileEngine';

export const EARTH_RADIUS_M = 6_371_000;

const _scratchUp = new THREE.Vector3();
const _scratchEast = new THREE.Vector3();
const _scratchNorth = new THREE.Vector3();
const _scratchFwd = new THREE.Vector3();
const _scratchRight = new THREE.Vector3();
const _scratchZ = new THREE.Vector3();
const _scratchMat4 = new THREE.Matrix4();
const _scratchEuler = new THREE.Euler(0, 0, 0, 'YXZ');
const _scratchLocalQ = new THREE.Quaternion();
const _scratchCamDelta = new THREE.Vector3();
const _scratchNorm = new THREE.Vector3();

/**
 * Maps (latDeg, lonDeg, altM) onto the Y-up ECEF-aligned Globe sphere:
 *   +Y = North Pole, +Z = Prime Meridian (0°, 0°), +X = 90°E.
 */
export function latLonAltToGlobeVec3(
  latDeg: number,
  lonDeg: number,
  altM: number,
  out: THREE.Vector3,
): THREE.Vector3 {
  const lat = THREE.MathUtils.degToRad(latDeg);
  const lon = THREE.MathUtils.degToRad(lonDeg);
  const cosLat = Math.cos(lat);
  const r = EARTH_RADIUS_M + altM;
  return out.set(r * cosLat * Math.sin(lon), r * Math.sin(lat), r * cosLat * Math.cos(lon));
}

export function globeVec3ToLatLon(v: THREE.Vector3): {lat: number; lon: number} {
  const len = v.length();
  if (len < 1e-3) return {lat: 0, lon: 0};
  const lat = THREE.MathUtils.radToDeg(Math.asin(THREE.MathUtils.clamp(v.y / len, -1, 1)));
  const lon = THREE.MathUtils.radToDeg(Math.atan2(v.x, v.z));
  return {lat, lon};
}

/**
 * Exaggerated physical altitude above Earth's 6,371km sphere so airborne traffic sits
 * visibly above surface terrain while ground flights stay flush on Earth.
 */
export function globeAltM(altitudeFt: number, onGround: boolean): number {
  if (onGround) return 2_500;
  return Math.max(5_500, altitudeFt * 0.3048 * 4.2);
}

/**
 * Computes tangent ENU basis + track heading + pitch/bank quaternion on the 3D Globe
 * for 3D aircraft models whose local axes are (+X=right wing, +Y=up, -Z=nose).
 */
export function computeGlobeQuaternionAt(
  latDeg: number,
  lonDeg: number,
  trackDeg: number,
  bankRad: number,
  pitchRad: number,
  out: THREE.Quaternion,
): THREE.Quaternion {
  const lat = THREE.MathUtils.degToRad(latDeg);
  const lon = THREE.MathUtils.degToRad(lonDeg);
  const cosLat = Math.cos(lat);
  const sinLat = Math.sin(lat);
  const cosLon = Math.cos(lon);
  const sinLon = Math.sin(lon);

  _scratchUp.set(cosLat * sinLon, sinLat, cosLat * cosLon).normalize();
  _scratchEast.set(cosLon, 0, -sinLon).normalize();
  _scratchNorth.set(-sinLat * sinLon, cosLat, -sinLat * cosLon).normalize();

  const trk = THREE.MathUtils.degToRad(trackDeg);
  const cT = Math.cos(trk);
  const sT = Math.sin(trk);

  // Fwd = North * cos(trk) + East * sin(trk)  -> local -Z = Fwd -> local +Z = -Fwd
  _scratchFwd.set(
    _scratchNorth.x * cT + _scratchEast.x * sT,
    _scratchNorth.y * cT + _scratchEast.y * sT,
    _scratchNorth.z * cT + _scratchEast.z * sT,
  );
  _scratchRight.set(
    _scratchEast.x * cT - _scratchNorth.x * sT,
    _scratchEast.y * cT - _scratchNorth.y * sT,
    _scratchEast.z * cT - _scratchNorth.z * sT,
  );
  _scratchZ.copy(_scratchFwd).negate();

  _scratchMat4.makeBasis(_scratchRight, _scratchUp, _scratchZ);
  out.setFromRotationMatrix(_scratchMat4);

  if (Math.abs(bankRad) > 1e-4 || Math.abs(pitchRad) > 1e-4) {
    _scratchEuler.set(pitchRad, 0, -bankRad, 'YXZ');
    _scratchLocalQ.setFromEuler(_scratchEuler);
    out.multiply(_scratchLocalQ);
  }
  return out;
}

/**
 * Spherical horizon occlusion check: returns true if worldPt is on the camera-facing
 * hemisphere (including points elevated above the horizon limb).
 */
export function isGlobePointVisible(worldPt: THREE.Vector3, cameraPos: THREE.Vector3): boolean {
  _scratchNorm.copy(worldPt).normalize();
  _scratchCamDelta.copy(cameraPos).sub(worldPt);
  const dist = _scratchCamDelta.length();
  if (dist < 1) return true;
  return _scratchNorm.dot(_scratchCamDelta) > -0.025 * dist;
}

/**
 * Computes real-time astronomical Sun & Moon unit direction vectors in Globe world coordinates
 * (+Y=North Pole, +Z=0° Prime Meridian, +X=90°E) plus lunar illumination fraction [0..1].
 */
export function computeGlobeSunAndMoonDir(
  utcDate: Date,
  outSun: THREE.Vector3,
  outMoon: THREE.Vector3,
): number {
  const utcHours =
    utcDate.getUTCHours() + utcDate.getUTCMinutes() / 60 + utcDate.getUTCSeconds() / 3600;
  const startOfYear = Date.UTC(utcDate.getUTCFullYear(), 0, 1);
  const dayOfYear = Math.floor((utcDate.getTime() - startOfYear) / 86_400_000) + 1;
  const declDeg = 23.44 * Math.sin(((2 * Math.PI) / 365) * (dayOfYear - 81));
  const subSolarLonDeg = (12 - utcHours) * 15;
  {
    const lat = THREE.MathUtils.degToRad(declDeg);
    const lon = THREE.MathUtils.degToRad(subSolarLonDeg);
    outSun.set(Math.cos(lat) * Math.sin(lon), Math.sin(lat), Math.cos(lat) * Math.cos(lon)).normalize();
  }

  const SYNODIC_DAYS = 29.53058867;
  const refMs = Date.UTC(2000, 0, 6, 18, 14, 0);
  const daysSince = (utcDate.getTime() - refMs) / 86_400_000;
  const lunationFrac = (((daysSince / SYNODIC_DAYS) % 1) + 1) % 1;
  const phaseAngle = lunationFrac * Math.PI * 2;
  const illumination = 0.5 * (1 - Math.cos(phaseAngle));

  const draconicDays = (((daysSince / 27.21222) % 1) + 1) % 1;
  const lunarDeclDeg = 21.5 * Math.sin(draconicDays * Math.PI * 2);
  const subLunarLonDeg = subSolarLonDeg + THREE.MathUtils.radToDeg(phaseAngle);
  {
    const lat = THREE.MathUtils.degToRad(lunarDeclDeg);
    const lon = THREE.MathUtils.degToRad(subLunarLonDeg);
    outMoon.set(Math.cos(lat) * Math.sin(lon), Math.sin(lat), Math.cos(lat) * Math.cos(lon)).normalize();
  }

  return illumination;
}

/**
 * Builds an equirectangular-UV indexed SphereGeometry whose vertices match
 * latLonAltToGlobeVec3(lat, lon, 0) identically for zero-drift coastal alignment.
 */
function createWgs84GlobeGeometry(lonSegs = 128, latSegs = 96): THREE.BufferGeometry {
  const cols = lonSegs + 1;
  const rows = latSegs + 1;
  const vCount = cols * rows;
  const pos = new Float32Array(vCount * 3);
  const norm = new Float32Array(vCount * 3);
  const uv = new Float32Array(vCount * 2);

  let vi = 0;
  for (let iy = 0; iy < rows; iy++) {
    const v = iy / latSegs; // 0 = South Pole (-90), 1 = North Pole (+90)
    const lat = (v - 0.5) * Math.PI;
    const sinLat = Math.sin(lat);
    const cosLat = Math.cos(lat);

    for (let ix = 0; ix < cols; ix++) {
      const u = ix / lonSegs; // 0 = -180°, 0.5 = 0°, 1 = +180°
      const lon = (u - 0.5) * Math.PI * 2;
      const nx = cosLat * Math.sin(lon);
      const ny = sinLat;
      const nz = cosLat * Math.cos(lon);

      pos[vi * 3] = EARTH_RADIUS_M * nx;
      pos[vi * 3 + 1] = EARTH_RADIUS_M * ny;
      pos[vi * 3 + 2] = EARTH_RADIUS_M * nz;

      norm[vi * 3] = nx;
      norm[vi * 3 + 1] = ny;
      norm[vi * 3 + 2] = nz;

      uv[vi * 2] = u;
      uv[vi * 2 + 1] = v;
      vi++;
    }
  }

  const indices: number[] = [];
  for (let iy = 0; iy < latSegs; iy++) {
    for (let ix = 0; ix < lonSegs; ix++) {
      const a = iy * cols + ix;
      const b = a + 1;
      const c = (iy + 1) * cols + ix;
      const d = c + 1;
      // Counter-clockwise winding viewed from outside (+N outward)
      if (iy > 0) indices.push(a, b, d);
      if (iy < latSegs - 1) indices.push(a, d, c);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.setIndex(indices);
  return geo;
}

const SPACE_VERTEX_SHADER = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vDir = normalize(position);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

/**
 * Aesthetic deep-space skybox shader:
 * - Deep cosmic obsidian-indigo void (not flat #000000, not loud neon)
 * - Tilted Milky Way dust + faint star-cloud band via 3D FBM noise
 * - Crisp multi-magnitude stars with natural Kelvin color warmth
 * - 3 delicate distant galaxies (zero labels, restrained opacity)
 * - Astronomical Sun disc + soft Mie corona and subtle phase-shaded Moon
 */
const SPACE_FRAGMENT_SHADER = /* glsl */ `
  uniform vec3 uSunDir;
  uniform vec3 uMoonDir;
  uniform float uMoonPhase;
  uniform float uTime;
  uniform float uIsDarkTheme;
  uniform float uOpacity;
  varying vec3 vDir;

  float hash13(vec3 p3) {
    p3 = fract(p3 * 0.1031);
    p3 += dot(p3, p3.zyx + 31.32);
    return fract((p3.x + p3.y) * p3.z);
  }

  vec3 hash33(vec3 p3) {
    p3 = fract(p3 * vec3(0.1031, 0.1030, 0.0973));
    p3 += dot(p3, p3.yxz + 33.33);
    return fract((p3.xxy + p3.yxx) * p3.zyx);
  }

  float noise3(vec3 p) {
    vec3 i = floor(p);
    vec3 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float n000 = hash13(i);
    float n100 = hash13(i + vec3(1.0, 0.0, 0.0));
    float n010 = hash13(i + vec3(0.0, 1.0, 0.0));
    float n110 = hash13(i + vec3(1.0, 1.0, 0.0));
    float n001 = hash13(i + vec3(0.0, 0.0, 1.0));
    float n101 = hash13(i + vec3(1.0, 0.0, 1.0));
    float n011 = hash13(i + vec3(0.0, 1.0, 1.0));
    float n111 = hash13(i + vec3(1.0, 1.0, 1.0));
    return mix(
      mix(mix(n000, n100, f.x), mix(n010, n110, f.x), f.y),
      mix(mix(n001, n101, f.x), mix(n011, n111, f.x), f.y),
      f.z
    );
  }

  float fbm3(vec3 p) {
    float v = 0.0;
    float a = 0.5;
    for (int i = 0; i < 4; i++) {
      v += a * noise3(p);
      p = p * 2.07 + vec3(13.1, 7.7, 5.3);
      a *= 0.5;
    }
    return v;
  }

  // Crisp spherical grid star layer with soft core falloff inside each cell
  vec3 starLayer(vec3 dir, float scale, float densityCut, float brightScale) {
    vec3 p = dir * scale;
    vec3 cell = floor(p);
    vec3 f = fract(p) - 0.5;
    vec3 rnd = hash33(cell);
    if (rnd.x < densityCut) return vec3(0.0);

    vec3 offset = (rnd - 0.5) * 0.56;
    float d = length(f - offset);
    float mag = (rnd.x - densityCut) / max(0.0001, 1.0 - densityCut);
    float radius = mix(0.09, 0.24, mag * mag);
    float core = smoothstep(radius, 0.0, d);
    float twinkle = 0.88 + 0.12 * sin(uTime * 1.4 + rnd.y * 90.0);

    // Subtle realistic Kelvin tint (warm amber -> ivory white -> cool blue-white)
    vec3 col = mix(vec3(1.0, 0.86, 0.68), vec3(0.76, 0.87, 1.0), rnd.z);
    col = mix(col, vec3(0.96, 0.97, 1.0), 0.35);
    return col * core * core * mag * brightScale * twinkle;
  }

  // Subtle distant spiral/elliptical galaxy smudge (no labels, low contrast)
  vec3 distantGalaxy(vec3 dir, vec3 gDir, vec3 gAxisU, vec3 gAxisV, float radiusRad, vec3 tint) {
    float dp = dot(dir, gDir);
    if (dp < 0.96) return vec3(0.0);
    vec3 delta = dir - gDir * dp;
    float x = dot(delta, gAxisU) / radiusRad;
    float y = dot(delta, gAxisV) / (radiusRad * 0.42);
    float r2 = x * x + y * y;
    if (r2 > 2.6) return vec3(0.0);
    float r = sqrt(r2);
    float ang = atan(y, x);
    float spiral = 0.72 + 0.28 * cos(2.0 * ang - r * 5.2);
    float coreGlow = exp(-r2 * 6.5) * 0.28;
    float disc = exp(-r2 * 1.65) * 0.11 * spiral;
    return tint * (coreGlow + disc);
  }

  void main() {
    vec3 dir = normalize(vDir);

    // Deep cosmic backdrop (rich dark slate-indigo, subtly lighter in light UI mode so framing never feels muddy)
    vec3 baseA = mix(vec3(0.022, 0.032, 0.062), vec3(0.011, 0.017, 0.036), uIsDarkTheme);
    vec3 baseB = mix(vec3(0.036, 0.052, 0.095), vec3(0.020, 0.030, 0.060), uIsDarkTheme);
    vec3 col = mix(baseA, baseB, 0.5 + 0.5 * dir.y);

    // Tilted Milky Way galactic plane (~62° inclination)
    vec3 galNormal = normalize(vec3(0.46, 0.62, -0.63));
    float galLat = dot(dir, galNormal);
    float bandMask = exp(-galLat * galLat * 14.5);
    float dust = fbm3(dir * 5.2 + vec3(1.4, -2.1, 0.8));
    float rift = smoothstep(0.38, 0.68, fbm3(dir * 9.5 + vec3(4.2, 1.1, -3.5)));
    float mwIntensity = bandMask * smoothstep(0.28, 0.78, dust) * (1.0 - rift * 0.55);
    vec3 mwCool = vec3(0.11, 0.15, 0.25);
    vec3 mwWarm = vec3(0.20, 0.17, 0.16);
    float galCenter = pow(max(0.0, dot(dir, normalize(vec3(-0.62, -0.18, -0.76)))), 3.0);
    col += mix(mwCool, mwWarm, galCenter * 0.75) * mwIntensity * 0.52;

    // 3 quiet distant galaxies tucked gently in different hemispheres
    col += distantGalaxy(
      dir,
      normalize(vec3(0.58, 0.52, -0.63)),
      normalize(vec3(0.72, -0.35, 0.59)),
      normalize(vec3(-0.38, 0.78, 0.49)),
      0.032,
      vec3(0.86, 0.82, 0.76)
    );
    col += distantGalaxy(
      dir,
      normalize(vec3(-0.74, 0.31, 0.59)),
      normalize(vec3(0.55, 0.68, 0.48)),
      normalize(vec3(-0.32, 0.66, -0.68)),
      0.024,
      vec3(0.75, 0.84, 0.98)
    );
    col += distantGalaxy(
      dir,
      normalize(vec3(0.22, -0.68, 0.70)),
      normalize(vec3(0.92, 0.15, -0.35)),
      normalize(vec3(-0.28, 0.71, 0.64)),
      0.022,
      vec3(0.90, 0.83, 0.72)
    );

    // Multi-magnitude crisp stars (extra subtle sparkle along Milky Way)
    col += starLayer(dir, 95.0, 0.962, 0.82);
    col += starLayer(dir, 185.0, 0.968, 0.48) * (1.0 + bandMask * 0.65);
    col += starLayer(dir, 320.0, 0.972, 0.24) * (0.75 + bandMask * 0.85);

    // Astronomical Sun (crisp solar disc + restrained realistic corona)
    vec3 sunN = normalize(uSunDir);
    float muSun = max(dot(dir, sunN), 0.0);
    float sunOuterCorona = pow(muSun, 26.0) * 0.22 + pow(muSun, 180.0) * 0.65;
    float sunInnerCorona = pow(muSun, 950.0) * 1.15;
    float sunDisc = smoothstep(0.99982, 0.99993, muSun) * 2.8;
    col += vec3(1.0, 0.89, 0.70) * sunOuterCorona;
    col += vec3(1.0, 0.96, 0.88) * (sunInnerCorona + sunDisc);

    // Astronomical Moon (subtle sphere-shaded crescent/gibbous disc)
    vec3 moonN = normalize(uMoonDir);
    float muMoon = dot(dir, moonN);
    if (muMoon > 0.99986) {
      vec3 upRef = abs(moonN.y) < 0.95 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
      vec3 mRight = normalize(cross(upRef, moonN));
      vec3 mUp = cross(moonN, mRight);
      float px = dot(dir - moonN, mRight) / 0.015;
      float py = dot(dir - moonN, mUp) / 0.015;
      float r2 = px * px + py * py;
      if (r2 <= 1.0) {
        float pz = sqrt(max(0.0, 1.0 - r2));
        vec3 sN = normalize(mRight * px + mUp * py + moonN * pz);
        float lit = smoothstep(-0.08, 0.14, dot(sN, sunN));
        float limb = smoothstep(1.0, 0.84, sqrt(r2));
        vec3 moonCol = vec3(0.84, 0.88, 0.95) * mix(0.06, 1.05, lit);
        col = mix(col, moonCol, limb * (0.45 + 0.45 * uMoonPhase));
      }
    }

    gl_FragColor = vec4(col, uOpacity);
    #include <colorspace_fragment>
  }
`;

const GLOBE_VERTEX_SHADER = /* glsl */ `
  varying vec2 vUv;
  varying vec3 vWorldNormal;
  varying vec3 vWorldPos;
  void main() {
    vUv = uv;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    vWorldNormal = normalize(mat3(modelMatrix) * normal);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const GLOBE_FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D uTerrainTex;
  uniform sampler2D uBorderTex;
  uniform vec3 uSunDir;
  uniform vec3 uLand;
  uniform vec3 uLandDeep;
  uniform vec3 uWater;
  uniform vec3 uWaterDeep;
  uniform vec3 uVeg;
  uniform vec3 uRes;
  uniform vec3 uBldg;
  uniform vec3 uBorderCountry;
  uniform vec3 uBorderSub;
  uniform float uIsDarkTheme;
  uniform float uOrbitalMix;
  uniform float uOpacity;
  varying vec2 vUv;
  varying vec3 vWorldNormal;
  varying vec3 vWorldPos;

  float hash21(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }

  float noise2(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float a = hash21(i);
    float b = hash21(i + vec2(1.0, 0.0));
    float c = hash21(i + vec2(0.0, 1.0));
    float d = hash21(i + vec2(1.0, 1.0));
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
  }

  void main() {
    vec3 N = normalize(vWorldNormal);
    vec3 V = normalize(cameraPosition - vWorldPos);
    vec3 L = normalize(uSunDir);

    // Convert spherical equirectangular vUv.y [-90..+90] -> WebMercator Y [0..1]
    float latRad = (vUv.y - 0.5) * 3.14159265358979;
    float clampedLat = clamp(latRad, -1.4844222, 1.4844222); // ±85.051 deg
    float mercY = 0.5 - log(tan(0.78539816 + clampedLat * 0.5)) / 6.2831853;
    vec2 mercUv = vec2(vUv.x, 1.0 - clamp(mercY, 0.001, 0.999));

    vec4 mask = texture2D(uTerrainTex, mercUv);
    vec4 brd = texture2D(uBorderTex, mercUv);

    float polarIce = smoothstep(1.36, 1.49, abs(latRad)) * uOrbitalMix;
    float waterMask = clamp(mask.r, 0.0, 1.0) * (1.0 - polarIce * 0.55);
    float vegMask = clamp(mask.g, 0.0, 1.0);
    float builtMask = clamp(mask.b, 0.0, 1.0);

    // Match exact GPU_THEME_PALETTES at handoff (uOrbitalMix = 0), gradually enriching relief & orbital ocean depth
    float grain = noise2(vec2(vUv.x * 160.0, vUv.y * 80.0));
    vec3 baseLandCol = mix(uLand, uLandDeep, uOrbitalMix);
    vec3 landCol = mix(baseLandCol, uVeg, vegMask * 0.85);
    landCol = mix(landCol, uRes, smoothstep(0.08, 0.42, builtMask) * 0.72);
    landCol = mix(landCol, uBldg, smoothstep(0.45, 0.85, builtMask) * 0.65);
    landCol *= mix(1.0, 0.94 + grain * 0.11, uOrbitalMix);

    // Subtle polar ice-cap tint for Antarctica/Arctic beyond Mercator edge
    vec3 iceCol = mix(vec3(0.92, 0.95, 0.98), vec3(0.26, 0.30, 0.35), uIsDarkTheme);
    landCol = mix(landCol, iceCol, polarIce * (1.0 - step(0.5, mask.r) * 0.65));

    // Ocean modulation blends cleanly from exact map water color at handoff -> rich sea-slate in orbit
    vec3 orbitalOcean = uWaterDeep * (0.94 + 0.08 * sin(vUv.y * 18.0 + grain * 2.5));
    vec3 oceanCol = mix(uWater, orbitalOcean, uOrbitalMix);
    vec3 surfCol = mix(landCol, oceanCol, waterMask);

    // Country & sub-national borders from MapTiler vector data
    surfCol = mix(surfCol, uBorderSub, clamp(brd.g, 0.0, 1.0) * 0.52);
    surfCol = mix(surfCol, uBorderCountry, clamp(brd.r, 0.0, 1.0) * 0.85);

    // Subtle aviation graticule every 30 degrees fades in only as you orbit out
    float lonDeg = (vUv.x - 0.5) * 360.0;
    float latDeg = (vUv.y - 0.5) * 180.0;
    float gridLon = 1.0 - smoothstep(0.0, 0.22, abs(mod(lonDeg + 15.0, 30.0) - 15.0));
    float gridLat = 1.0 - smoothstep(0.0, 0.22, abs(mod(latDeg + 15.0, 30.0) - 15.0));
    float gridMask = max(gridLon * smoothstep(82.0, 62.0, abs(latDeg)), gridLat);
    vec3 gridCol = mix(vec3(0.45, 0.58, 0.70), vec3(0.32, 0.42, 0.54), uIsDarkTheme);
    surfCol = mix(surfCol, gridCol, gridMask * 0.14 * uOrbitalMix);

    // Real-time Astronomical Day/Night Solar Terminator + Ocean Specular + Night City Lights
    float ndl = dot(N, L);
    float dayMix = smoothstep(-0.14, 0.14, ndl);
    float twilight = exp(-ndl * ndl * 46.0);

    vec3 dayLight = surfCol * (0.88 + 0.24 * max(ndl, 0.0));
    vec3 nightShade = mix(vec3(0.48, 0.52, 0.60), vec3(0.42, 0.46, 0.56), uIsDarkTheme);
    vec3 nightBase = surfCol * nightShade;

    // Subtle warm city lights over urban footprints in the night hemisphere
    float nightVis = smoothstep(0.05, -0.18, ndl);
    float cityGlow = smoothstep(0.14, 0.65, builtMask) * (1.0 - waterMask) * nightVis;
    float citySpark = smoothstep(0.35, 0.9, noise2(vec2(vUv.x * 520.0, vUv.y * 260.0)));
    nightBase += vec3(1.0, 0.78, 0.40) * cityGlow * (0.45 + 0.55 * citySpark) * mix(0.24, 0.42, uIsDarkTheme);

    vec3 orbitalCol = mix(nightBase, dayLight, dayMix);
    orbitalCol += vec3(0.95, 0.52, 0.26) * twilight * (1.0 - waterMask * 0.35) * 0.08;

    // Subtle ocean solar specular glint
    vec3 H = normalize(L + V);
    float spec = pow(max(dot(N, H), 0.0), 42.0) * waterMask * max(ndl, 0.0);
    orbitalCol += vec3(0.85, 0.92, 1.0) * spec * mix(0.14, 0.22, uIsDarkTheme);

    // Thin atmospheric horizon Fresnel scattering on the planet surface edge
    float fresnel = pow(clamp(1.0 - max(dot(N, V), 0.0), 0.0, 1.0), 3.4);
    vec3 rimDay = vec3(0.40, 0.68, 0.98);
    vec3 rimNight = vec3(0.12, 0.22, 0.42);
    vec3 rimCol = mix(rimNight, rimDay, smoothstep(-0.22, 0.28, ndl));
    orbitalCol += rimCol * fresnel * mix(0.26, 0.40, dayMix);

    vec3 finalCol = mix(surfCol, orbitalCol, uOrbitalMix);
    gl_FragColor = vec4(finalCol, uOpacity);
    #include <colorspace_fragment>
  }
`;

const ATMO_VERTEX_SHADER = /* glsl */ `
  varying vec3 vWorldNormal;
  varying vec3 vWorldPos;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    vWorldNormal = normalize(mat3(modelMatrix) * normal);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const ATMO_FRAGMENT_SHADER = /* glsl */ `
  uniform vec3 uSunDir;
  uniform float uOpacity;
  varying vec3 vWorldNormal;
  varying vec3 vWorldPos;
  void main() {
    vec3 N = normalize(vWorldNormal);
    vec3 V = normalize(cameraPosition - vWorldPos);
    vec3 L = normalize(uSunDir);

    // BackSide outer shell grazing rim halo
    float rim = clamp(dot(-N, V), 0.0, 1.0);
    float limb = pow(clamp(1.0 - rim, 0.0, 1.0), 4.8) * smoothstep(0.0, 0.35, rim);
    float sunVis = smoothstep(-0.35, 0.45, dot(N, L));
    float dusk = exp(-pow(dot(N, L) * 3.5, 2.0));

    vec3 haloCol = mix(vec3(0.12, 0.24, 0.52), vec3(0.36, 0.68, 1.0), sunVis);
    haloCol = mix(haloCol, vec3(0.92, 0.54, 0.30), dusk * 0.22);
    float alpha = limb * mix(0.22, 0.62, sunVis) * uOpacity;

    gl_FragColor = vec4(haloCol, alpha);
    #include <colorspace_fragment>
  }
`;

function drawBorderLines(
  ctx: CanvasRenderingContext2D,
  rings: Array<Array<[number, number]>>,
  sf: number,
  ox: number,
  oy: number,
) {
  ctx.beginPath();
  for (const ring of rings) {
    if (ring.length < 2) continue;
    ctx.moveTo(ox + ring[0][0] * sf, oy + ring[0][1] * sf);
    for (let i = 1; i < ring.length; i++) {
      ctx.lineTo(ox + ring[i][0] * sf, oy + ring[i][1] * sf);
    }
  }
  ctx.stroke();
}

function paintZ2BordersTile(
  ctx: CanvasRenderingContext2D,
  mvt: ParsedMvtTile,
  tileSize: number,
  ox: number,
  oy: number,
) {
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  for (const bName of ['sub_border', 'country_border_disputed', 'country_border', 'boundary']) {
    const lyr = mvt.get(bName);
    if (!lyr) continue;
    const sf = tileSize / lyr.extent;
    for (const f of lyr.features) {
      if (f.type !== 2) continue;
      if (f.props.maritime === 1 || f.props.maritime === true) continue;
      const lvl = Number(f.props.admin_level ?? (bName === 'sub_border' ? 40 : 2));
      const isCountry = bName === 'country_border' || bName === 'country_border_disputed' || lvl <= 2;
      if (isCountry) {
        ctx.strokeStyle = 'rgb(255, 0, 0)';
        ctx.lineWidth = tileSize >= 1024 ? 2.2 : 1.65;
        drawBorderLines(ctx, f.rings, sf, ox, oy);
      } else {
        ctx.strokeStyle = 'rgb(0, 220, 0)';
        ctx.lineWidth = tileSize >= 1024 ? 1.15 : 0.85;
        drawBorderLines(ctx, f.rings, sf, ox, oy);
      }
    }
  }
}

export class GlobeEarthManager {
  public readonly group = new THREE.Group();
  public readonly spaceDome: THREE.Mesh;
  public readonly earthMesh: THREE.Mesh;
  public readonly atmoMesh: THREE.Mesh;

  private spaceGeo: THREE.SphereGeometry;
  private spaceMat: THREE.ShaderMaterial;
  private earthGeo: THREE.BufferGeometry;
  private earthMat: THREE.ShaderMaterial;
  private atmoGeo: THREE.SphereGeometry;
  private atmoMat: THREE.ShaderMaterial;

  private terrainCanvas: HTMLCanvasElement;
  private terrainCtx: CanvasRenderingContext2D;
  private terrainTex: THREE.CanvasTexture;

  private borderCanvas: HTMLCanvasElement;
  private borderCtx: CanvasRenderingContext2D;
  private borderTex: THREE.CanvasTexture;

  private paintedZ2Keys = new Set<string>();
  private paintedZ3Keys = new Set<string>();
  private currentTheme: BasemapVariant | null = null;

  constructor(maxAnisotropy: number) {
    this.group.visible = false;

    // 1. 4096x4096 World Semantic Terrain & Border Atlases populated from z=2 tiles (1024px) + cached z=3 tiles (512px)
    const atlasDim = 4096;
    this.terrainCanvas = document.createElement('canvas');
    this.terrainCanvas.width = atlasDim;
    this.terrainCanvas.height = atlasDim;
    this.terrainCtx = this.terrainCanvas.getContext('2d')!;
    // Clean ocean base before tiles arrive
    this.terrainCtx.fillStyle = 'rgb(255, 0, 0)';
    this.terrainCtx.fillRect(0, 0, atlasDim, atlasDim);

    this.terrainTex = new THREE.CanvasTexture(this.terrainCanvas);
    this.terrainTex.colorSpace = THREE.NoColorSpace;
    this.terrainTex.wrapS = THREE.RepeatWrapping;
    this.terrainTex.wrapT = THREE.ClampToEdgeWrapping;
    this.terrainTex.anisotropy = Math.min(4, maxAnisotropy);
    this.terrainTex.minFilter = THREE.LinearMipmapLinearFilter;
    this.terrainTex.magFilter = THREE.LinearFilter;
    this.terrainTex.generateMipmaps = true;

    this.borderCanvas = document.createElement('canvas');
    this.borderCanvas.width = atlasDim;
    this.borderCanvas.height = atlasDim;
    this.borderCtx = this.borderCanvas.getContext('2d')!;
    this.borderCtx.fillStyle = '#000000';
    this.borderCtx.fillRect(0, 0, atlasDim, atlasDim);

    this.borderTex = new THREE.CanvasTexture(this.borderCanvas);
    this.borderTex.colorSpace = THREE.NoColorSpace;
    this.borderTex.wrapS = THREE.RepeatWrapping;
    this.borderTex.wrapT = THREE.ClampToEdgeWrapping;
    this.borderTex.anisotropy = Math.min(4, maxAnisotropy);
    this.borderTex.minFilter = THREE.LinearMipmapLinearFilter;
    this.borderTex.magFilter = THREE.LinearFilter;
    this.borderTex.generateMipmaps = true;

    // 2. Aesthetic Space Skybox (Stars, Milky Way, Distant Galaxies, Sun & Moon — zero labels)
    this.spaceGeo = new THREE.SphereGeometry(1, 48, 32);
    this.spaceMat = new THREE.ShaderMaterial({
      vertexShader: SPACE_VERTEX_SHADER,
      fragmentShader: SPACE_FRAGMENT_SHADER,
      side: THREE.BackSide,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      fog: false,
      uniforms: {
        uSunDir: {value: new THREE.Vector3(0.4, 0.2, 0.89).normalize()},
        uMoonDir: {value: new THREE.Vector3(-0.6, 0.1, -0.79).normalize()},
        uMoonPhase: {value: 0.65},
        uTime: {value: 0},
        uIsDarkTheme: {value: 1.0},
        uOpacity: {value: 1.0},
      },
    });
    this.spaceDome = new THREE.Mesh(this.spaceGeo, this.spaceMat);
    this.spaceDome.frustumCulled = false;
    this.spaceDome.renderOrder = -210;
    this.group.add(this.spaceDome);

    // 3. WGS84 3D Earth Sphere
    this.earthGeo = createWgs84GlobeGeometry(144, 108);
    this.earthMat = new THREE.ShaderMaterial({
      vertexShader: GLOBE_VERTEX_SHADER,
      fragmentShader: GLOBE_FRAGMENT_SHADER,
      transparent: true,
      fog: false,
      uniforms: {
        uTerrainTex: {value: this.terrainTex},
        uBorderTex: {value: this.borderTex},
        uSunDir: {value: new THREE.Vector3(0.4, 0.2, 0.89).normalize()},
        uLand: {value: new THREE.Color('#242423')},
        uLandDeep: {value: new THREE.Color('#282b2e')},
        uWater: {value: new THREE.Color('#303436')},
        uWaterDeep: {value: new THREE.Color('#141c24')},
        uVeg: {value: new THREE.Color('#2f332d')},
        uRes: {value: new THREE.Color('#222221')},
        uBldg: {value: new THREE.Color('#1f1f1e')},
        uBorderCountry: {value: new THREE.Color('#72757a')},
        uBorderSub: {value: new THREE.Color('#585a5e')},
        uIsDarkTheme: {value: 1.0},
        uOrbitalMix: {value: 1.0},
        uOpacity: {value: 1.0},
      },
    });
    this.earthMesh = new THREE.Mesh(this.earthGeo, this.earthMat);
    this.earthMesh.frustumCulled = false;
    this.earthMesh.renderOrder = -50;
    this.group.add(this.earthMesh);

    // 4. Subtle Rayleigh Atmosphere Rim Shell
    this.atmoGeo = new THREE.SphereGeometry(EARTH_RADIUS_M * 1.032, 72, 54);
    this.atmoMat = new THREE.ShaderMaterial({
      vertexShader: ATMO_VERTEX_SHADER,
      fragmentShader: ATMO_FRAGMENT_SHADER,
      side: THREE.BackSide,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
      uniforms: {
        uSunDir: {value: new THREE.Vector3(0.4, 0.2, 0.89).normalize()},
        uOpacity: {value: 1.0},
      },
    });
    this.atmoMesh = new THREE.Mesh(this.atmoGeo, this.atmoMat);
    this.atmoMesh.frustumCulled = false;
    this.atmoMesh.renderOrder = -45;
    this.group.add(this.atmoMesh);

    this.applyTheme('maptiler-dark');
  }

  private applyTheme(style: BasemapVariant) {
    if (this.currentTheme === style) return;
    this.currentTheme = style;
    const pal = GPU_THEME_PALETTES[style];
    this.earthMat.uniforms.uLand.value.set(pal.land);
    this.earthMat.uniforms.uWater.value.set(pal.water);
    this.earthMat.uniforms.uVeg.value.set(pal.vegetation);
    this.earthMat.uniforms.uRes.value.set(pal.residential);
    this.earthMat.uniforms.uBldg.value.set(pal.building);
    this.earthMat.uniforms.uBorderCountry.value.set(pal.borderCountry);
    this.earthMat.uniforms.uBorderSub.value.set(pal.borderSub);

    if (style === 'maptiler-dark') {
      this.earthMat.uniforms.uLandDeep.value.set('#282b2e');
      this.earthMat.uniforms.uWaterDeep.value.set('#141c24');
      this.earthMat.uniforms.uIsDarkTheme.value = 1.0;
      this.spaceMat.uniforms.uIsDarkTheme.value = 1.0;
    } else {
      this.earthMat.uniforms.uLandDeep.value.set(pal.land);
      this.earthMat.uniforms.uWaterDeep.value.set('#b4d1e6');
      this.earthMat.uniforms.uIsDarkTheme.value = 0.0;
      this.spaceMat.uniforms.uIsDarkTheme.value = 0.0;
    }
  }

  public syncWorldTiles(tileManager: GpuTileManager) {
    let updated = false;
    if (this.paintedZ2Keys.size < 16) {
      for (let ty = 0; ty < 4; ty++) {
        for (let tx = 0; tx < 4; tx++) {
          const key = `${tx}|${ty}`;
          if (this.paintedZ2Keys.has(key)) continue;
          const mvt = tileManager.getMvtTileIfReady(2, tx, ty);
          if (!mvt) continue;

          const tileCanvas = buildSemanticTerrainCanvas(mvt, 1024);
          this.terrainCtx.drawImage(tileCanvas, tx * 1024, ty * 1024);
          paintZ2BordersTile(this.borderCtx, mvt, 1024, tx * 1024, ty * 1024);
          this.paintedZ2Keys.add(key);
          // Re-overlay any already-cached z3 children inside this quadrant
          for (let cy = ty * 2; cy < ty * 2 + 2; cy++) {
            for (let cx = tx * 2; cx < tx * 2 + 2; cx++) {
              this.paintedZ3Keys.delete(`${cx}|${cy}`);
            }
          }
          updated = true;
        }
      }
    }

    if (this.paintedZ3Keys.size < 64) {
      for (let ty = 0; ty < 8; ty++) {
        for (let tx = 0; tx < 8; tx++) {
          const z2Key = `${tx >> 1}|${ty >> 1}`;
          if (!this.paintedZ2Keys.has(z2Key)) continue;
          const key = `${tx}|${ty}`;
          if (this.paintedZ3Keys.has(key)) continue;
          const mvt = tileManager.getMvtTileIfReady(3, tx, ty);
          if (!mvt) continue;

          const tileCanvas = buildSemanticTerrainCanvas(mvt, 512);
          this.terrainCtx.clearRect(tx * 512, ty * 512, 512, 512);
          this.terrainCtx.drawImage(tileCanvas, tx * 512, ty * 512);
          this.borderCtx.clearRect(tx * 512, ty * 512, 512, 512);
          paintZ2BordersTile(this.borderCtx, mvt, 512, tx * 512, ty * 512);
          this.paintedZ3Keys.add(key);
          updated = true;
        }
      }
    }

    if (updated) {
      this.terrainTex.needsUpdate = true;
      this.borderTex.needsUpdate = true;
    }
  }

  public update(params: {
    visible: boolean;
    opacity?: number;
    orbitalMix?: number;
    spaceOpacity?: number;
    style: BasemapVariant;
    cameraPos: THREE.Vector3;
    cameraFar: number;
    sunDirWorld: THREE.Vector3;
    moonDirWorld: THREE.Vector3;
    moonPhase: number;
    timeSec: number;
    tileManager: GpuTileManager;
  }) {
    const alpha = THREE.MathUtils.clamp(params.opacity ?? 1, 0, 1);
    const orbitalMix = THREE.MathUtils.clamp(params.orbitalMix ?? 1, 0, 1);
    const spaceAlpha = THREE.MathUtils.clamp(params.spaceOpacity ?? alpha, 0, 1);
    this.group.visible = params.visible && alpha > 0.004;
    if (!this.group.visible) return;

    this.applyTheme(params.style);
    this.syncWorldTiles(params.tileManager);

    this.spaceDome.position.copy(params.cameraPos);
    const spaceR = Math.max(12_000_000, params.cameraFar * 0.45);
    this.spaceDome.scale.setScalar(spaceR);

    this.spaceDome.visible = spaceAlpha > 0.005;
    this.spaceMat.uniforms.uSunDir.value.copy(params.sunDirWorld);
    this.spaceMat.uniforms.uMoonDir.value.copy(params.moonDirWorld);
    this.spaceMat.uniforms.uMoonPhase.value = params.moonPhase;
    this.spaceMat.uniforms.uTime.value = params.timeSec;
    this.spaceMat.uniforms.uOpacity.value = spaceAlpha;

    const opaque = alpha >= 0.99;
    if (this.earthMat.transparent !== !opaque) {
      this.earthMat.transparent = !opaque;
      this.earthMat.depthWrite = opaque;
      this.earthMat.needsUpdate = true;
    }
    this.earthMat.uniforms.uSunDir.value.copy(params.sunDirWorld);
    this.earthMat.uniforms.uOrbitalMix.value = orbitalMix;
    this.earthMat.uniforms.uOpacity.value = alpha;
    this.atmoMesh.visible = spaceAlpha > 0.005;
    this.atmoMat.uniforms.uSunDir.value.copy(params.sunDirWorld);
    this.atmoMat.uniforms.uOpacity.value = spaceAlpha * orbitalMix;
  }

  public dispose() {
    this.spaceGeo.dispose();
    this.spaceMat.dispose();
    this.earthGeo.dispose();
    this.earthMat.dispose();
    this.atmoGeo.dispose();
    this.atmoMat.dispose();
    this.terrainTex.dispose();
    this.borderTex.dispose();
  }
}
