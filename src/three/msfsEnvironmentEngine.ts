import * as THREE from 'three';
import {computeCloudSunAttenuation, getVolumetricCloudTexture} from './satelliteCloudSampler';

export interface MsfsEnvironmentOptions {
  lat: number;
  lon: number;
  utcHours: number;
  utcDate?: Date;
  visibilityKm: number;
  cloudDensity: number; // 0 (SKC) .. 1 (OVC)
  cloudLayers?: {low: number; mid: number; high: number};
  precipType: 'none' | 'rain' | 'snow' | 'storm';
  altitudeFt: number;
  focusPos?: THREE.Vector3;
  dt: number;
}

export interface MsfsEnvironmentHandle {
  group: THREE.Group;
  sunLight: THREE.DirectionalLight;
  hemiLight: THREE.HemisphereLight;
  skyMat: THREE.ShaderMaterial;
  sunDirection: THREE.Vector3;
  moonDirection: THREE.Vector3;
  moonPhase: number;
  nightFactor: number;
  horizonColor: THREE.Color;
  update: (opts: MsfsEnvironmentOptions) => void;
  dispose: () => void;
}

export const ATMOSPHERE_SKY_VERTEX_SHADER = /* glsl */ `
  varying vec3 vWorldDir;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldDir = normalize(position);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

export const ATMOSPHERE_SKY_FRAGMENT_SHADER = /* glsl */ `
  uniform vec3 uSunDir;
  uniform vec3 uMoonDir;
  uniform float uMoonPhase;
  uniform float uTime;
  uniform float uHaze;
  uniform float uCloudOvercast;
  uniform float uNightFactor;
  varying vec3 vWorldDir;

  float hash13(vec3 p3) {
    p3 = fract(p3 * 0.1031);
    p3 += dot(p3, p3.zyx + 31.32);
    return fract((p3.x + p3.y) * p3.z);
  }

  void main() {
    vec3 dir = normalize(vWorldDir);
    float y = clamp(dir.y, -0.35, 1.0);
    float sunEl = uSunDir.y;

    // Rayleigh zenith-to-horizon scattering gradient + overcast damping
    vec3 dayZenith = mix(vec3(0.10, 0.33, 0.72), vec3(0.36, 0.43, 0.52), uCloudOvercast * 0.72);
    vec3 dayHorizon = mix(vec3(0.67, 0.81, 0.94), vec3(0.58, 0.63, 0.70), uCloudOvercast * 0.75);
    vec3 duskHorizon = vec3(0.95, 0.46, 0.21);
    vec3 duskZenith = vec3(0.12, 0.17, 0.36);
    vec3 nightZenith = vec3(0.014, 0.024, 0.064);
    vec3 nightHorizon = vec3(0.055, 0.088, 0.165);

    float twilightWeight = smoothstep(-0.15, 0.18, sunEl) * (1.0 - smoothstep(0.07, 0.42, sunEl));
    vec3 zenithCol = mix(dayZenith, nightZenith, uNightFactor);
    zenithCol = mix(zenithCol, duskZenith, twilightWeight * 0.85 * (1.0 - uCloudOvercast * 0.5));

    vec3 horizonCol = mix(dayHorizon, nightHorizon, uNightFactor);
    horizonCol = mix(horizonCol, duskHorizon, twilightWeight * (1.0 - uCloudOvercast * 0.45));

    float rayleighCurve = pow(1.0 - clamp(y, 0.0, 1.0), mix(2.7, 1.35, clamp(uHaze + uCloudOvercast * 0.35, 0.0, 1.0)));
    vec3 skyCol = mix(zenithCol, horizonCol, rayleighCurve);

    // Distinct bright atmospheric horizon scattering belt
    float horizonBelt = exp(-abs(y) * 16.0);
    skyCol = mix(skyCol, horizonCol * 1.08, horizonBelt * 0.42);

    // Solar Mie forward aureole + solar disc
    vec3 sunDirN = normalize(uSunDir);
    float muSun = max(dot(dir, sunDirN), 0.0);
    float mieGlow = pow(muSun, 9.0) * 0.36 + pow(muSun, 92.0) * 0.62;
    float sunDisc = smoothstep(0.99935, 0.99975, muSun);
    vec3 sunTint = mix(vec3(1.0, 0.96, 0.86), vec3(1.0, 0.54, 0.22), twilightWeight);
    float sunVis = smoothstep(-0.08, 0.04, sunEl) * (1.0 - uCloudOvercast * 0.65);
    skyCol += sunTint * (mieGlow + sunDisc * 2.45) * sunVis;

    // Astronomical Moon disc with solar phase crescent/gibbous lighting + lunar halo
    vec3 moonDirN = normalize(uMoonDir);
    float moonEl = moonDirN.y;
    if (moonEl > -0.05) {
      float muMoon = dot(dir, moonDirN);
      float moonVis = smoothstep(-0.04, 0.06, moonEl) * (1.0 - uCloudOvercast * 0.72);
      // Soft atmospheric moonlight halo
      float halo = pow(max(muMoon, 0.0), 42.0) * (0.06 + 0.16 * uMoonPhase) * smoothstep(0.05, 0.85, uNightFactor + 0.25);
      skyCol += vec3(0.68, 0.80, 0.98) * halo * moonVis;

      // Crisp spherical lunar disc shading (radius ~0.0155 rad -> cos ~ 0.99988)
      float cosR = 0.99986;
      if (muMoon > cosR) {
        vec3 upRef = abs(moonDirN.y) < 0.95 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
        vec3 mRight = normalize(cross(upRef, moonDirN));
        vec3 mUp = cross(moonDirN, mRight);
        float px = dot(dir - moonDirN, mRight) / 0.0167;
        float py = dot(dir - moonDirN, mUp) / 0.0167;
        float r2 = px * px + py * py;
        if (r2 <= 1.0) {
          float pz = sqrt(max(0.0, 1.0 - r2));
          vec3 sphereN = normalize(mRight * px + mUp * py + moonDirN * pz);
          float sunLit = smoothstep(-0.08, 0.14, dot(sphereN, sunDirN));
          float maria = 0.86 + 0.14 * sin(px * 6.0 + py * 4.5) * cos(py * 7.0 - px * 3.0);
          float earthshine = 0.06;
          float limbEdge = smoothstep(1.0, 0.86, sqrt(r2));
          vec3 moonAlbedo = vec3(0.88, 0.91, 0.96) * maria;
          vec3 moonLit = moonAlbedo * mix(earthshine, 1.18, sunLit);
          float dayBlend = mix(0.28, 1.0, uNightFactor);
          skyCol = mix(skyCol, skyCol + moonLit * dayBlend, limbEdge * moonVis);
        }
      }
    }

    // Horizon line ground haze fade below y = 0
    if (y < 0.0) {
      vec3 groundMist = mix(horizonCol * 0.58, vec3(0.03, 0.05, 0.095), uNightFactor);
      skyCol = mix(horizonCol, groundMist, smoothstep(0.0, -0.22, y));
    }

    // Crisp twinkling starfield above horizon haze at twilight/night
    if (uNightFactor > 0.15 && y > 0.03) {
      vec3 starGrid = floor(dir * 310.0);
      float s = hash13(starGrid);
      if (s > 0.9936) {
        float twinkle = 0.65 + 0.35 * sin(uTime * 2.4 + s * 120.0);
        float starMask = (1.0 - uCloudOvercast * 0.78) * smoothstep(0.03, 0.24, y);
        skyCol += vec3(0.88, 0.94, 1.0) * twinkle * uNightFactor * starMask;
      }
    }

    gl_FragColor = vec4(skyCol, 1.0);
  }
`;

export function createAtmosphereSkyMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: ATMOSPHERE_SKY_VERTEX_SHADER,
    fragmentShader: ATMOSPHERE_SKY_FRAGMENT_SHADER,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms: {
      uSunDir: {value: new THREE.Vector3(0.4, 0.65, -0.5).normalize()},
      uMoonDir: {value: new THREE.Vector3(-0.35, 0.5, 0.65).normalize()},
      uMoonPhase: {value: 0.72},
      uTime: {value: 0},
      uHaze: {value: 0.28},
      uCloudOvercast: {value: 0.22},
      uNightFactor: {value: 0.0},
    },
  });
}

export function computeSolarDirection(
  latDeg: number,
  lonDeg: number,
  utcHours: number,
  out: THREE.Vector3,
  utcDate?: Date,
): THREE.Vector3 {
  const localSolarHours = ((utcHours + lonDeg / 15) % 24 + 24) % 24;
  const hourAngle = ((localSolarHours - 12) / 12) * Math.PI;
  const latRad = THREE.MathUtils.degToRad(latDeg);

  // Seasonal solar declination when UTC date is supplied
  let declDeg = 14.0;
  if (utcDate) {
    const startOfYear = Date.UTC(utcDate.getUTCFullYear(), 0, 1);
    const dayOfYear = Math.floor((utcDate.getTime() - startOfYear) / 86400_000) + 1;
    declDeg = 23.44 * Math.sin(((2 * Math.PI) / 365) * (dayOfYear - 81));
  }
  const declRad = THREE.MathUtils.degToRad(declDeg);

  const sinEl =
    Math.sin(latRad) * Math.sin(declRad) +
    Math.cos(latRad) * Math.cos(declRad) * Math.cos(hourAngle);
  const el = Math.asin(THREE.MathUtils.clamp(sinEl, -1, 1));
  const cosEl = Math.max(0.001, Math.cos(el));

  const sinAz = (-Math.sin(hourAngle) * Math.cos(declRad)) / cosEl;
  const cosAz =
    (Math.sin(declRad) - Math.sin(latRad) * sinEl) /
    (Math.max(0.001, Math.cos(latRad)) * cosEl);

  // Three.js ENU mapping: +X = East, +Y = Up, +Z = South (-North)
  out.set(cosEl * sinAz, sinEl, -cosEl * cosAz).normalize();
  return out;
}

/**
 * Computes astronomical Moon direction in Three.js ENU (+X=East, +Y=Up, +Z=South)
 * and returns lunar illumination fraction 0 (New Moon) .. 1 (Full Moon).
 */
export function computeMoonDirectionAndPhase(
  utcDate: Date,
  latDeg: number,
  lonDeg: number,
  out: THREE.Vector3,
): number {
  const SYNODIC_DAYS = 29.53058867;
  // Reference New Moon epoch: 2000-01-06T18:14:00Z
  const refMs = Date.UTC(2000, 0, 6, 18, 14, 0);
  const daysSince = (utcDate.getTime() - refMs) / 86400_000;
  const lunationFrac = ((daysSince / SYNODIC_DAYS) % 1 + 1) % 1;
  const phaseAngle = lunationFrac * Math.PI * 2; // 0 = new moon, PI = full moon
  const illumination = 0.5 * (1 - Math.cos(phaseAngle));

  // Lunar hour angle lags solar hour angle by phaseAngle (24h synodic cycle)
  const utcHours =
    utcDate.getUTCHours() + utcDate.getUTCMinutes() / 60 + utcDate.getUTCSeconds() / 3600;
  const localSolarHours = ((utcHours + lonDeg / 15) % 24 + 24) % 24;
  const solarHourAngle = ((localSolarHours - 12) / 12) * Math.PI;
  const lunarHourAngle = solarHourAngle - phaseAngle;

  // Approximate lunar declination along tilted ecliptic
  const draconicDays = ((daysSince / 27.21222) % 1 + 1) % 1;
  const lunarDeclRad = THREE.MathUtils.degToRad(21.5 * Math.sin(draconicDays * Math.PI * 2));
  const latRad = THREE.MathUtils.degToRad(latDeg);

  const sinEl =
    Math.sin(latRad) * Math.sin(lunarDeclRad) +
    Math.cos(latRad) * Math.cos(lunarDeclRad) * Math.cos(lunarHourAngle);
  const el = Math.asin(THREE.MathUtils.clamp(sinEl, -1, 1));
  const cosEl = Math.max(0.001, Math.cos(el));

  const sinAz = (-Math.sin(lunarHourAngle) * Math.cos(lunarDeclRad)) / cosEl;
  const cosAz =
    (Math.sin(lunarDeclRad) - Math.sin(latRad) * sinEl) /
    (Math.max(0.001, Math.cos(latRad)) * cosEl);

  out.set(cosEl * sinAz, sinEl, -cosEl * cosAz).normalize();
  return illumination;
}

/**
 * MSFS / X-Plane 12 Atmosphere, Volumetric Cloud Deck, Astronomical Sun/Moon & Shadow Simulator.
 */
export function buildMsfsEnvironmentEngine(
  scene: THREE.Scene,
  initOpts?: {enableShadows?: boolean},
): MsfsEnvironmentHandle {
  const enableShadows = Boolean(initOpts?.enableShadows);
  const group = new THREE.Group();
  const sunDirection = new THREE.Vector3(0.4, 0.65, -0.5).normalize();
  const moonDirection = new THREE.Vector3(-0.35, 0.5, 0.65).normalize();

  // 1. Custom GLSL Rayleigh + Mie Scattering Sky Dome with Sun, Moon, Horizon & Stars
  const skyGeo = new THREE.SphereGeometry(28000, 40, 26);
  const skyMat = createAtmosphereSkyMaterial();
  const skyDome = new THREE.Mesh(skyGeo, skyMat);
  skyDome.frustumCulled = false;
  skyDome.renderOrder = -10;
  group.add(skyDome);

  // 2. Solar / Lunar Directional Key Light + Dynamic Tracking ShadowMap + Hemisphere Ambient
  const sunLight = new THREE.DirectionalLight('#FFF7ED', 2.2);
  sunLight.position.copy(sunDirection).multiplyScalar(1500);
  sunLight.castShadow = enableShadows;
  sunLight.shadow.mapSize.set(enableShadows ? 2048 : 512, enableShadows ? 2048 : 512);
  sunLight.shadow.camera.near = 20;
  sunLight.shadow.camera.far = 3600;
  sunLight.shadow.camera.left = -260;
  sunLight.shadow.camera.right = 260;
  sunLight.shadow.camera.top = 260;
  sunLight.shadow.camera.bottom = -260;
  sunLight.shadow.bias = -0.0005;
  sunLight.shadow.normalBias = 0.025;
  sunLight.shadow.radius = 3;
  group.add(sunLight);
  group.add(sunLight.target);

  const hemiLight = new THREE.HemisphereLight('#7DD3FC', '#1E293B', 0.88);
  group.add(hemiLight);

  // 3. Textured Multi-Layer Volumetric Cloud Decks (Low Cumulus, Mid Altostratus, High Cirrus/CB)
  const CLOUD_COUNT = 160;
  const cloudTex = getVolumetricCloudTexture();
  const cloudGeo = new THREE.IcosahedronGeometry(1.0, 2);
  const cloudMat = new THREE.MeshStandardMaterial({
    color: '#F8FAFC',
    map: cloudTex,
    roughness: 0.94,
    metalness: 0.01,
    transparent: true,
    opacity: 0.78,
    alphaTest: 0.02,
    depthWrite: false,
  });
  const cloudMesh = new THREE.InstancedMesh(cloudGeo, cloudMat, CLOUD_COUNT);
  cloudMesh.frustumCulled = false;
  cloudMesh.renderOrder = 6;
  group.add(cloudMesh);

  const cloudSeeds: Array<{
    x: number;
    y: number;
    z: number;
    sx: number;
    sy: number;
    sz: number;
    band: 0 | 1 | 2;
    phase: number;
  }> = [];
  const dummy = new THREE.Object3D();
  for (let i = 0; i < CLOUD_COUNT; i++) {
    const ang = (i * 2.39996) % (Math.PI * 2);
    const rad = 220 + Math.sqrt(i / CLOUD_COUNT) * 7200;
    const band = (i % 3) as 0 | 1 | 2;
    const bandAlt = band === 0 ? 850 : band === 1 ? 2100 : 4100;
    const seed = {
      x: Math.cos(ang) * rad,
      y: bandAlt + ((i * 89) % 340),
      z: Math.sin(ang) * rad,
      sx: (band === 2 ? 320 : 210) + (i % 7) * 70,
      sy: (band === 0 ? 52 : band === 1 ? 36 : 24) + (i % 4) * 14,
      sz: (band === 2 ? 220 : 150) + (i % 5) * 56,
      band,
      phase: i * 0.41,
    };
    cloudSeeds.push(seed);
    dummy.position.set(seed.x, seed.y, seed.z);
    dummy.scale.set(seed.sx, seed.sy, seed.sz);
    dummy.updateMatrix();
    cloudMesh.setMatrixAt(i, dummy.matrix);
  }
  cloudMesh.instanceMatrix.needsUpdate = true;

  // 4. Windshield Rain / Snow Precipitation Shafts
  const PRECIP_COUNT = 650;
  const precipGeo = new THREE.BufferGeometry();
  const precipPos = new Float32Array(PRECIP_COUNT * 3);
  for (let i = 0; i < PRECIP_COUNT; i++) {
    precipPos[i * 3] = (Math.random() - 0.5) * 90;
    precipPos[i * 3 + 1] = Math.random() * 45 - 10;
    precipPos[i * 3 + 2] = -Math.random() * 140;
  }
  precipGeo.setAttribute('position', new THREE.BufferAttribute(precipPos, 3));
  const precipMat = new THREE.PointsMaterial({
    color: '#E0F2FE',
    size: 0.45,
    transparent: true,
    opacity: 0.65,
    depthWrite: false,
  });
  const precipPoints = new THREE.Points(precipGeo, precipMat);
  precipPoints.visible = false;
  group.add(precipPoints);

  const fog = new THREE.FogExp2('#8EB4D9', 0.000045);
  scene.fog = fog;
  scene.add(group);

  // Reusable colors (zero per-frame allocations)
  const colDaySun = new THREE.Color('#FFF7ED');
  const colDuskSun = new THREE.Color('#FB923C');
  const colMoon = new THREE.Color('#93C5FD');
  const colDayFog = new THREE.Color('#8EB4D9');
  const colDuskFog = new THREE.Color('#9A5B49');
  const colNightFog = new THREE.Color('#0B1325');
  const colOvercastFog = new THREE.Color('#64748B');
  const colCloudDay = new THREE.Color('#F8FAFC');
  const colCloudDusk = new THREE.Color('#FDBA74');
  const colCloudNight = new THREE.Color('#1E293B');
  const colStormCloud = new THREE.Color('#64748B');
  const horizonColor = new THREE.Color('#8EB4D9');
  const scratchDir = new THREE.Vector3();

  let elapsed = 0;
  const handle: MsfsEnvironmentHandle = {
    group,
    sunLight,
    hemiLight,
    skyMat,
    sunDirection,
    moonDirection,
    moonPhase: 0.72,
    nightFactor: 0,
    horizonColor,
    update: (opts) => {
      elapsed += opts.dt;
      const refDate = opts.utcDate ?? new Date();
      computeSolarDirection(opts.lat, opts.lon, opts.utcHours, sunDirection, refDate);
      // Adjust synthetic clock date for moon hour angle if time mode overrides UTC hours
      const syntheticDate = new Date(refDate.getTime());
      syntheticDate.setUTCHours(Math.floor(opts.utcHours), Math.round((opts.utcHours % 1) * 60), 0, 0);
      const moonPhase = computeMoonDirectionAndPhase(syntheticDate, opts.lat, opts.lon, moonDirection);
      handle.moonPhase = moonPhase;

      const sunEl = sunDirection.y;
      const nightFactor = THREE.MathUtils.clamp((-sunEl + 0.06) / 0.22, 0, 1);
      const twilightFactor = THREE.MathUtils.clamp(1.0 - Math.abs(sunEl - 0.05) / 0.22, 0, 1);
      handle.nightFactor = nightFactor;

      const overcast = THREE.MathUtils.clamp(opts.cloudDensity, 0, 1);
      const sunAtten = computeCloudSunAttenuation(overcast);
      const hazeNorm = THREE.MathUtils.clamp(1.0 - (opts.visibilityKm - 2) / 16, 0.1, 0.95);

      skyMat.uniforms.uSunDir.value.copy(sunDirection);
      skyMat.uniforms.uMoonDir.value.copy(moonDirection);
      skyMat.uniforms.uMoonPhase.value = moonPhase;
      skyMat.uniforms.uTime.value = elapsed;
      skyMat.uniforms.uHaze.value = hazeNorm;
      skyMat.uniforms.uCloudOvercast.value = overcast;
      skyMat.uniforms.uNightFactor.value = nightFactor;

      const fx = opts.focusPos?.x ?? 0;
      const fy = opts.focusPos?.y ?? 0;
      const fz = opts.focusPos?.z ?? 0;
      skyDome.position.set(fx, 0, fz);

      // Solar / Lunar Directional Light + Dynamic Tight Tracking Shadow Frustum
      sunLight.target.position.set(fx, Math.max(0, fy * 0.2), fz);
      if (nightFactor > 0.78) {
        scratchDir.copy(moonDirection);
        if (scratchDir.y < 0.22) scratchDir.y = 0.22;
        scratchDir.normalize();
        sunLight.position.set(fx + scratchDir.x * 1600, fy + scratchDir.y * 1600, fz + scratchDir.z * 1600);
        sunLight.color.copy(colMoon);
        sunLight.intensity = THREE.MathUtils.lerp(0.28, 0.72, moonPhase) * sunAtten;
        sunLight.castShadow = enableShadows && moonDirection.y > 0.02;
      } else {
        scratchDir.copy(sunDirection);
        if (scratchDir.y < 0.14) scratchDir.y = 0.14;
        scratchDir.normalize();
        sunLight.position.set(fx + scratchDir.x * 1600, fy + scratchDir.y * 1600, fz + scratchDir.z * 1600);
        sunLight.color.copy(colDaySun).lerp(colDuskSun, twilightFactor * 0.82);
        sunLight.intensity = THREE.MathUtils.lerp(2.45, 0.75, nightFactor) * sunAtten;
        sunLight.castShadow = enableShadows;
      }

      hemiLight.intensity = THREE.MathUtils.lerp(0.95, 0.4, nightFactor) * THREE.MathUtils.lerp(1.0, 0.72, overcast);
      hemiLight.color.copy(colDayFog).lerp(colNightFog, nightFactor * 0.85);

      fog.color
        .copy(colDayFog)
        .lerp(colOvercastFog, overcast * 0.45 * (1 - nightFactor))
        .lerp(colDuskFog, twilightFactor * 0.75 * (1 - overcast * 0.4))
        .lerp(colNightFog, nightFactor);
      horizonColor.copy(fog.color);
      const baseVisM = Math.max(2200, opts.visibilityKm * 1000);
      fog.density = THREE.MathUtils.clamp(1.4 / baseVisM, 0.000025, 0.00038);

      // Multi-layer Volumetric Cloud Deck visibility, band filtering & drift
      const lowFrac = opts.cloudLayers ? THREE.MathUtils.clamp(opts.cloudLayers.low, 0, 1) : overcast;
      const midFrac = opts.cloudLayers ? THREE.MathUtils.clamp(opts.cloudLayers.mid, 0, 1) : overcast * 0.85;
      const highFrac = opts.cloudLayers ? THREE.MathUtils.clamp(opts.cloudLayers.high, 0, 1) : overcast * 0.65;

      cloudMat.color
        .copy(colCloudDay)
        .lerp(colStormCloud, opts.precipType === 'storm' ? 0.55 : overcast * 0.25)
        .lerp(colCloudDusk, twilightFactor * 0.62)
        .lerp(colCloudNight, nightFactor * 0.88);
      cloudMat.opacity = THREE.MathUtils.lerp(0.45, 0.86, overcast);

      const altDropY = opts.altitudeFt * 0.3048;
      cloudMesh.position.y = -altDropY;
      let drawn = 0;
      for (let i = 0; i < CLOUD_COUNT; i++) {
        const s = cloudSeeds[i];
        const bandCov = s.band === 0 ? lowFrac : s.band === 1 ? midFrac : highFrac;
        const threshold = ((i * 37) % 100) / 100;
        if (bandCov < 0.08 && i >= 10) continue;
        if (i >= 10 && threshold > Math.max(0.12, bandCov)) continue;

        const driftX = ((s.x + elapsed * (s.band === 2 ? 22 : 12)) % 8400) - 4200 + fx;
        const driftZ = s.z + fz;
        dummy.position.set(driftX, s.y, driftZ);
        const swell = 0.85 + bandCov * 0.4;
        dummy.scale.set(s.sx * swell, s.sy * swell, s.sz * swell);
        dummy.updateMatrix();
        cloudMesh.setMatrixAt(drawn++, dummy.matrix);
      }
      cloudMesh.count = drawn;
      cloudMesh.instanceMatrix.needsUpdate = true;

      // Precipitation streaks (rain / snow / thunderstorm)
      if (opts.precipType !== 'none') {
        precipPoints.visible = true;
        precipPoints.position.set(fx, fy, fz);
        const speedZ = opts.precipType === 'snow' ? 28 : 95;
        const speedY = opts.precipType === 'snow' ? 6 : 24;
        precipMat.size = opts.precipType === 'snow' ? 0.65 : 0.42;
        precipMat.opacity = opts.precipType === 'storm' ? 0.85 : 0.62;
        for (let i = 0; i < PRECIP_COUNT; i++) {
          let py = precipPos[i * 3 + 1] - speedY * opts.dt;
          let pz = precipPos[i * 3 + 2] + speedZ * opts.dt;
          if (py < -12 || pz > 2) {
            py = 24 + (i % 15);
            pz = -120 - (i % 30);
          }
          precipPos[i * 3 + 1] = py;
          precipPos[i * 3 + 2] = pz;
        }
        precipGeo.attributes.position.needsUpdate = true;
      } else {
        precipPoints.visible = false;
      }
    },
    dispose: () => {
      scene.remove(group);
      skyGeo.dispose();
      skyMat.dispose();
      cloudGeo.dispose();
      cloudMat.dispose();
      precipGeo.dispose();
      precipMat.dispose();
    },
  };

  return handle;
}
