import {
  Building2,
  Camera,
  ChevronDown,
  ChevronUp,
  CloudRain,
  Compass,
  Eye,
  EyeOff,
  Plane,
  Radar,
  Sun,
} from 'lucide-react';
import React, {useEffect, useMemo, useRef, useState} from 'react';
import * as THREE from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {RoomEnvironment} from 'three/addons/environments/RoomEnvironment.js';
import {
  AIRPORT_CATALOG,
  resolveAirlineLivery,
  resolveSpecialLivery,
} from '../data/aviationCatalog';
import {getPackedAirfieldSync} from '../services/airfieldsPackClient';
import {deadReckonFlight, haversineNm} from '../services/offlineStore';
import {fetchTerrainElevationGrid} from '../services/terrainPackClient';
import type {
  AirportWeather,
  CockpitCameraPreset,
  LiveFlight,
} from '../types/aviation';
import {
  createAvionicsTextures,
  drawEicas,
  drawFmcCdu,
  drawMcp,
  drawNd,
  drawPfd,
} from '../three/avionicsTextures';
import {World3DBuildingsManager} from '../three/cesiumBuildingsLayer';
import {
  buildAirportApronGroup,
  buildFlightDeckCockpit,
} from '../three/cockpitBuilder';
import {apiFetchJson} from '../services/directAviationClient';
import {latToMy, lonToMx, MERCATOR_WORLD_M, mercatorScaleAtLat} from '../three/gpuTileLayer';
import {acquireCompositedLiveryTexture} from '../three/liveryCompositor';
import {buildMsfsEnvironmentEngine} from '../three/msfsEnvironmentEngine';
import type {WeatherLayersResponse} from '../types/aviation';
import {
  buildWorld3DAircraft,
  type WorldAircraftHandle,
} from '../three/worldAircraftPool';

type EnvTimeMode = 'live' | 'dawn' | 'day' | 'dusk' | 'night';
type EnvWeatherMode = 'metar' | 'clear' | 'scattered' | 'storm' | 'snow';

interface CockpitViewProps {
  flight: LiveFlight | null;
  flights: LiveFlight[];
  airports: AirportWeather[];
  isDarkTheme: boolean;
  onSelectFlight: (flight: LiveFlight) => void;
  onBackToRadar: () => void;
}

const CAMERA_PRESET_DEFS: Record<
  CockpitCameraPreset,
  {label: string; pos: [number, number, number]; look: [number, number, number]; fov: number}
> = {
  captain: {
    label: 'Captain',
    pos: [-0.56, 1.46, 0.04],
    look: [-0.46, 1.24, -10.0],
    fov: 66,
  },
  hud: {
    label: 'HUD / MCP',
    pos: [-0.60, 1.45, -0.32],
    look: [-0.56, 1.38, -6.0],
    fov: 54,
  },
  overhead: {
    label: 'Overhead',
    pos: [0.0, 1.24, -0.05],
    look: [0.0, 2.08, -0.45],
    fov: 62,
  },
  pedestal: {
    label: 'Pedestal',
    pos: [0.0, 1.35, 0.25],
    look: [0.0, 0.65, -0.68],
    fov: 62,
  },
  wing: {
    label: 'Wing View',
    pos: [-1.95, 1.42, 2.3],
    look: [-14.2, 0.35, 8.2],
    fov: 66,
  },
  chase: {
    label: 'Chase',
    pos: [0.0, 4.8, 25.0],
    look: [0.0, 1.3, -2.5],
    fov: 58,
  },
};

const TIME_MODE_HOURS: Record<Exclude<EnvTimeMode, 'live'>, number> = {
  dawn: 6.2,
  day: 13.5,
  dusk: 18.4,
  night: 23.0,
};

function hypsometricColor(elevM: number): [number, number, number] {
  if (elevM <= 2) return [0.07, 0.19, 0.31];
  if (elevM < 90) return [0.14, 0.29, 0.22];
  if (elevM < 450) return [0.22, 0.34, 0.23];
  if (elevM < 1200) return [0.36, 0.34, 0.28];
  if (elevM < 2200) return [0.46, 0.46, 0.48];
  return [0.85, 0.88, 0.92];
}

export const CockpitView: React.FC<CockpitViewProps> = ({
  flight,
  flights,
  airports,
  isDarkTheme,
  onSelectFlight,
  onBackToRadar,
}) => {
  const hostRef = useRef<HTMLDivElement>(null);

  const activeFlight = useMemo(() => {
    if (flight) return flight;
    return flights.find((f) => !f.onGround) ?? flights[0] ?? null;
  }, [flight, flights]);

  const nearestWeather = useMemo(() => {
    if (!activeFlight || airports.length === 0) return undefined;
    let best: AirportWeather | undefined;
    let bestD = Infinity;
    for (const ap of airports) {
      const cat = AIRPORT_CATALOG.find((c) => c.icao === ap.icao);
      if (!cat) continue;
      const d = haversineNm(activeFlight.lat, activeFlight.lon, cat.lat, cat.lon);
      if (d < bestD) {
        bestD = d;
        best = ap;
      }
    }
    return best;
  }, [activeFlight, airports]);

  const [cameraPreset, setCameraPreset] = useState<CockpitCameraPreset>('captain');
  const [fovDegDisplay, setFovDegDisplay] = useState<number>(CAMERA_PRESET_DEFS.captain.fov);
  const [timeMode, setTimeMode] = useState<EnvTimeMode>(isDarkTheme ? 'night' : 'day');
  const [weatherMode, setWeatherMode] = useState<EnvWeatherMode>('metar');
  const [aiBuildingsEnabled, setAiBuildingsEnabled] = useState(true);
  const [dockCollapsed, setDockCollapsed] = useState(false);
  const [hudHidden, setHudHidden] = useState(false);

  const activeFlightRef = useRef(activeFlight);
  const flightsRef = useRef(flights);
  const weatherRef = useRef(nearestWeather);
  const camPresetRef = useRef(cameraPreset);
  const targetFovRef = useRef<number>(CAMERA_PRESET_DEFS.captain.fov);
  const resetLookSeqRef = useRef(0);
  const timeModeRef = useRef(timeMode);
  const weatherModeRef = useRef(weatherMode);
  const aiBuildingsRef = useRef(aiBuildingsEnabled);

  useEffect(() => {
    activeFlightRef.current = activeFlight;
  }, [activeFlight]);
  useEffect(() => {
    flightsRef.current = flights;
  }, [flights]);
  useEffect(() => {
    weatherRef.current = nearestWeather;
  }, [nearestWeather]);
  useEffect(() => {
    camPresetRef.current = cameraPreset;
    const baseFov = CAMERA_PRESET_DEFS[cameraPreset].fov;
    targetFovRef.current = baseFov;
    setFovDegDisplay(baseFov);
  }, [cameraPreset]);
  useEffect(() => {
    timeModeRef.current = timeMode;
  }, [timeMode]);
  useEffect(() => {
    weatherModeRef.current = weatherMode;
  }, [weatherMode]);
  useEffect(() => {
    aiBuildingsRef.current = aiBuildingsEnabled;
  }, [aiBuildingsEnabled]);

  const adjustFov = (deltaDeg: number) => {
    const next = Math.round(THREE.MathUtils.clamp(targetFovRef.current + deltaDeg, 24, 105));
    targetFovRef.current = next;
    setFovDegDisplay(next);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
      if (e.key === 'h' || e.key === 'H') setDockCollapsed((v) => !v);
      else if (e.key === '=' || e.key === '+' || e.key === '[') adjustFov(-4);
      else if (e.key === '-' || e.key === '_' || e.key === ']') adjustFov(4);
      else if (e.key === '0' || e.key === 'r' || e.key === 'R') {
        const baseFov = CAMERA_PRESET_DEFS[camPresetRef.current].fov;
        targetFovRef.current = baseFov;
        setFovDegDisplay(baseFov);
        resetLookSeqRef.current++;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const flightChoices = useMemo(() => flights.slice(0, 32), [flights]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const initFlight = activeFlightRef.current;

    const isSoftwareGl = (() => {
      const probe = document.createElement('canvas').getContext('webgl2');
      if (!probe) return true;
      const ext = probe.getExtension('WEBGL_debug_renderer_info');
      const param = ext ? ext.UNMASKED_RENDERER_WEBGL : probe.RENDERER;
      const gpu = String(probe.getParameter(param) || '');
      probe.getExtension('WEBGL_lose_context')?.loseContext();
      return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
    })();

    const renderer = new THREE.WebGLRenderer({
      antialias: !isSoftwareGl,
      powerPreference: 'high-performance',
    });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(host.clientWidth || 800, host.clientHeight || 500);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.shadowMap.enabled = !isSoftwareGl;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    host.appendChild(renderer.domElement);

    const maxAniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    const scene = new THREE.Scene();

    // Unconditional RoomEnvironment PMREM for crisp metallic cockpit & airframe reflections
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envTarget = pmrem.fromScene(new RoomEnvironment(), 0.04);
    scene.environment = envTarget.texture;
    pmrem.dispose();

    const camera = new THREE.PerspectiveCamera(
      targetFovRef.current,
      Math.max(1, host.clientWidth) / Math.max(1, host.clientHeight),
      0.12,
      85000,
    );

    // 1. MSFS / X-Plane 12 Atmospheric Scattering + Clouds + Precip + Sun/Moon ShadowMap
    const envEngine = buildMsfsEnvironmentEngine(scene, {enableShadows: !isSoftwareGl});

    // 2. Stationary World Space (Real DEM Terrain + Cesium/AI Buildings + Runways + Live Traffic)
    const worldSpace = new THREE.Group();
    scene.add(worldSpace);

    const terrainGroup = new THREE.Group();
    worldSpace.add(terrainGroup);

    const baseGroundGeo = new THREE.CircleGeometry(65000, 48);
    baseGroundGeo.rotateX(-Math.PI / 2);
    const baseGroundMat = new THREE.MeshStandardMaterial({
      color: '#1b352c',
      roughness: 0.96,
      metalness: 0.02,
    });
    const baseGroundMesh = new THREE.Mesh(baseGroundGeo, baseGroundMat);
    baseGroundMesh.position.y = -6.0;
    baseGroundMesh.receiveShadow = true;
    terrainGroup.add(baseGroundMesh);

    const terrainMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.92,
      metalness: 0.04,
      flatShading: false,
    });
    let terrainMesh: THREE.Mesh | null = null;

    // 3. Fixed Cesium Ion + AI Enhanced 3D Buildings
    const buildingsMgr = new World3DBuildingsManager(() => {}, maxAniso);
    worldSpace.add(buildingsMgr.getGroup());

    // 4. Nearest Hub Ground Apron & Bundled GLB Ground-Support Pack
    const apronRefs = buildAirportApronGroup(maxAniso);
    apronRefs.group.position.set(0, 0.05, 0);
    worldSpace.add(apronRefs.group);

    const gseGroup = new THREE.Group();
    worldSpace.add(gseGroup);
    const gltfLoader = new GLTFLoader();
    const baseUrl =
      (import.meta as unknown as {env?: {BASE_URL?: string}}).env?.BASE_URL ?? '/';
    const packRoot = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
    let packedRadarMesh: THREE.Object3D | null = null;
    gltfLoader.load(
      `${packRoot}packs/ground-support-pack.glb`,
      (gltf) => {
        gltf.scene.traverse((obj) => {
          const m = obj as THREE.Mesh;
          if (m.isMesh) {
            m.castShadow = true;
            m.receiveShadow = true;
          }
          if (obj.name === 'ASR_Radar_Dish') {
            packedRadarMesh = obj;
          }
        });
        gltf.scene.position.set(-48, 0, -64);
        gseGroup.add(gltf.scene);
      },
      undefined,
      () => {},
    );

    // Nearby live 3D traffic pool visible out cockpit windows
    const trafficRoot = new THREE.Group();
    worldSpace.add(trafficRoot);
    const trafficHandles = new Map<string, WorldAircraftHandle>();

    // 5. Ownship Pivot + Interactive GeoFS Cockpit + Exterior Wing/Nacelle Shell
    const ownshipGroup = new THREE.Group();
    ownshipGroup.rotation.order = 'YXZ';
    scene.add(ownshipGroup);
    ownshipGroup.add(camera);

    const avionics = createAvionicsTextures(maxAniso);
    const buildOwnshipModel = (f: LiveFlight | null) => {
      const code = (f?.aircraftType || 'A320').toUpperCase();
      const isBus = code.startsWith('A') || code.startsWith('C9');
      const livInfo = resolveAirlineLivery(f?.airlineIcao || 'UAL', f?.callsign || 'UAL1');
      const spInfo = resolveSpecialLivery(f?.registration, f?.callsign);
      const tex = acquireCompositedLiveryTexture(
        f?.aircraftType || 'A320',
        livInfo.icao,
        f?.callsign || 'UAL1',
        maxAniso,
      );
      const refs = buildFlightDeckCockpit(avionics, isBus, {
        fuselageTex: tex.texture,
        primaryHex: spInfo?.primaryHex || livInfo.tailHex || '#1E3A8A',
        accentHex: spInfo?.accentHex || livInfo.accentHex || '#38BDF8',
      });
      refs.exteriorShell.traverse((obj) => {
        const m = obj as THREE.Mesh;
        if (m.isMesh) {
          m.castShadow = true;
          m.receiveShadow = true;
        }
      });
      return {refs, tex, sig: `${isBus ? 'A' : 'B'}|${livInfo.icao}|${spInfo?.theme ?? 'std'}`};
    };

    let ownshipBundle = buildOwnshipModel(initFlight);
    let cockpitRefs = ownshipBundle.refs;
    let livTex = ownshipBundle.tex;
    let lastOwnshipSig = ownshipBundle.sig;
    ownshipGroup.add(cockpitRefs.group);

    // Drag Head-Look (spherical yaw/pitch) & Wheel FOV inside cockpit
    let yawOffset = 0;
    let pitchOffset = 0;
    let targetYawOffset = 0;
    let targetPitchOffset = 0;
    let dragging = false;
    let prevX = 0;
    let prevY = 0;
    let lastResetSeq = resetLookSeqRef.current;

    const onPointerDown = (e: PointerEvent) => {
      dragging = true;
      prevX = e.clientX;
      prevY = e.clientY;
      try {
        domEl.setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    };
    const onPointerMove = (e: PointerEvent) => {
      if (!dragging) return;
      const dx = e.clientX - prevX;
      const dy = e.clientY - prevY;
      prevX = e.clientX;
      prevY = e.clientY;
      targetYawOffset = THREE.MathUtils.clamp(targetYawOffset - dx * 0.0052, -Math.PI, Math.PI);
      targetPitchOffset = THREE.MathUtils.clamp(targetPitchOffset - dy * 0.0045, -1.25, 1.25);
    };
    const onPointerUp = (e: PointerEvent) => {
      dragging = false;
      try {
        domEl.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const normDy =
        e.deltaMode === 1 ? e.deltaY * 24 : e.deltaMode === 2 ? e.deltaY * 180 : e.deltaY;
      const step = THREE.MathUtils.clamp(normDy * 0.045, -8, 8);
      const next = THREE.MathUtils.clamp(targetFovRef.current + step, 24, 105);
      targetFovRef.current = next;
      setFovDegDisplay(Math.round(next));
    };
    const onDblClick = () => {
      targetYawOffset = 0;
      targetPitchOffset = 0;
      const baseFov = CAMERA_PRESET_DEFS[camPresetRef.current].fov;
      targetFovRef.current = baseFov;
      setFovDegDisplay(baseFov);
    };

    const domEl = renderer.domElement;
    domEl.style.display = 'block';
    domEl.style.width = '100%';
    domEl.style.height = '100%';
    domEl.style.touchAction = 'none';
    domEl.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    host.addEventListener('wheel', onWheel, {passive: false});
    domEl.addEventListener('dblclick', onDblClick);

    const onResize = () => {
      const w = host.clientWidth || window.innerWidth;
      const h = host.clientHeight || window.innerHeight;
      renderer.setSize(w, h);
      camera.aspect = Math.max(0.1, w / Math.max(1, h));
      camera.updateProjectionMatrix();
    };
    const ro = new ResizeObserver(onResize);
    ro.observe(host);

    // World origin tracking & DEM relief mesh builder
    let originLat = initFlight?.lat ?? 37.6213;
    let originLon = initFlight?.lon ?? -122.379;
    let originMx = lonToMx(originLon);
    let originMy = latToMy(originLat);
    let loadedTerrainKey = '';
    let disposed = false;

    const loadTerrainSector = async (lat: number, lon: number) => {
      const key = `${lat.toFixed(1)}|${lon.toFixed(1)}`;
      if (key === loadedTerrainKey) return;
      loadedTerrainKey = key;
      const spanDeg = 0.72;
      const grid = await fetchTerrainElevationGrid(lat, lon, spanDeg, 20);
      if (disposed) return;

      const N = grid.gridN;
      const mScale = mercatorScaleAtLat(lat);
      const planeSizeM = 58000;
      const geo = new THREE.PlaneGeometry(planeSizeM, planeSizeM, N - 1, N - 1);
      geo.rotateX(-Math.PI / 2);

      const pos = geo.getAttribute('position');
      const colors = new Float32Array(pos.count * 3);
      for (let i = 0; i < pos.count; i++) {
        const r = Math.floor(i / N);
        const c = i % N;
        const sampledIdx = (N - 1 - r) * N + c;
        const elevM = grid.heightsM[sampledIdx] ?? 0;
        pos.setY(i, elevM * mScale);
        const [cr, cg, cb] = hypsometricColor(elevM);
        colors[i * 3] = cr;
        colors[i * 3 + 1] = cg;
        colors[i * 3 + 2] = cb;
      }
      pos.needsUpdate = true;
      geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      geo.computeVertexNormals();

      if (terrainMesh) {
        terrainGroup.remove(terrainMesh);
        terrainMesh.geometry.dispose();
      }
      terrainMesh = new THREE.Mesh(geo, terrainMat);
      terrainMesh.receiveShadow = true;
      terrainGroup.add(terrainMesh);
      terrainGroup.position.set(
        (lonToMx(lat === originLat ? originLon : lon) - originMx) * MERCATOR_WORLD_M,
        -0.4,
        (latToMy(lat) - originMy) * MERCATOR_WORLD_M,
      );
    };

    let sectorCloudLayers: {low: number; mid: number; high: number} | undefined;
    let lastWxSectorKey = '';
    const loadWeatherSector = (lat: number, lon: number) => {
      const wKey = `${lat.toFixed(0)}|${lon.toFixed(0)}`;
      if (wKey === lastWxSectorKey) return;
      lastWxSectorKey = wKey;
      const qs = new URLSearchParams({
        lamin: (lat - 1.5).toFixed(2),
        lamax: (lat + 1.5).toFixed(2),
        lomin: (lon - 1.5).toFixed(2),
        lomax: (lon + 1.5).toFixed(2),
      });
      void apiFetchJson<WeatherLayersResponse>(`/api/weather/layers?${qs.toString()}`)
        .then((res) => {
          if (disposed || !res?.windGrid?.length) return;
          let sumLow = 0;
          let sumMid = 0;
          let sumHigh = 0;
          for (const p of res.windGrid) {
            sumLow += (p.cloudLowPct ?? p.cloudCoverPct * 0.65) / 100;
            sumMid += (p.cloudMidPct ?? p.cloudCoverPct * 0.5) / 100;
            sumHigh += (p.cloudHighPct ?? p.cloudCoverPct * 0.4) / 100;
          }
          const n = res.windGrid.length;
          sectorCloudLayers = {
            low: THREE.MathUtils.clamp(sumLow / n, 0, 1),
            mid: THREE.MathUtils.clamp(sumMid / n, 0, 1),
            high: THREE.MathUtils.clamp(sumHigh / n, 0, 1),
          };
        })
        .catch(() => {});
    };

    void loadTerrainSector(originLat, originLon);
    loadWeatherSector(originLat, originLon);

    // Pre-allocated scratch vectors (ZERO allocations inside tick!)
    const camTargetPos = new THREE.Vector3();
    const camLookTarget = new THREE.Vector3();
    const camCurPos = new THREE.Vector3(-0.56, 1.46, 0.04);
    const camCurLook = new THREE.Vector3(-0.46, 1.24, -10.0);
    const localLookVec = new THREE.Vector3();
    const localLookMat = new THREE.Matrix4();
    const LOCAL_UP = new THREE.Vector3(0, 1, 0);
    const seenTraffic = new Set<string>();
    const clock = new THREE.Clock();
    let avionicsTimer = 0;
    let lastPreset: CockpitCameraPreset = camPresetRef.current;
    let rafId = 0;

    const tick = () => {
      if (disposed) return;
      const dt = Math.min(clock.getDelta(), 0.05);
      const nowMs = Date.now();
      const rawFlight = activeFlightRef.current;

      // Preset change or reset gently centers drag look
      const curPreset = camPresetRef.current;
      if (curPreset !== lastPreset) {
        lastPreset = curPreset;
        targetYawOffset = 0;
        targetPitchOffset = 0;
      }
      if (resetLookSeqRef.current !== lastResetSeq) {
        lastResetSeq = resetLookSeqRef.current;
        targetYawOffset = 0;
        targetPitchOffset = 0;
      }

      // Hot-swap cockpit geometry/livery cleanly if active flight changes without tearing down WebGL!
      if (rawFlight) {
        const cCode = (rawFlight.aircraftType || 'A320').toUpperCase();
        const isBus = cCode.startsWith('A') || cCode.startsWith('C9');
        const livInfo = resolveAirlineLivery(rawFlight.airlineIcao || 'UAL', rawFlight.callsign || 'UAL1');
        const spInfo = resolveSpecialLivery(rawFlight.registration, rawFlight.callsign);
        const nextSig = `${isBus ? 'A' : 'B'}|${livInfo.icao}|${spInfo?.theme ?? 'std'}`;
        if (nextSig !== lastOwnshipSig) {
          ownshipGroup.remove(cockpitRefs.group);
          cockpitRefs.dispose();
          livTex.release();
          ownshipBundle = buildOwnshipModel(rawFlight);
          cockpitRefs = ownshipBundle.refs;
          livTex = ownshipBundle.tex;
          lastOwnshipSig = ownshipBundle.sig;
          ownshipGroup.add(cockpitRefs.group);
        }
      }

      const simFlight: LiveFlight = rawFlight
        ? deadReckonFlight(rawFlight, nowMs)
        : {
            id: 'sim',
            icao24: 'A1B2C3',
            callsign: 'UAL889',
            flightNumber: 'UA889',
            origin: 'KSFO',
            destination: 'RJTT',
            airlineIcao: 'UAL',
            airlineName: 'United Airlines',
            aircraftType: 'B789',
            registration: 'N29984',
            lat: 37.6213,
            lon: -122.379,
            altitudeFt: 3400,
            groundSpeedKts: 175,
            trueTrackDeg: 284,
            verticalRateFpm: -680,
            onGround: false,
            squawk: '2140',
            lastContactEpoch: Math.floor(nowMs / 1000),
            source: 'opensky',
            isEstimated: false,
            uncertaintyNm: 0,
          };

      // Re-anchor origin if aircraft travels > 12km from origin
      if (
        Math.abs(simFlight.lat - originLat) > 0.12 ||
        Math.abs(simFlight.lon - originLon) > 0.14
      ) {
        originLat = simFlight.lat;
        originLon = simFlight.lon;
        originMx = lonToMx(originLon);
        originMy = latToMy(originLat);
        void loadTerrainSector(originLat, originLon);
        loadWeatherSector(originLat, originLon);
      }

      const mScale = mercatorScaleAtLat(simFlight.lat);
      const ownAltM = Math.max(3.6, simFlight.altitudeFt * 0.3048 * mScale);
      const headingRad = THREE.MathUtils.degToRad(simFlight.trueTrackDeg);
      const pitchRad = simFlight.onGround
        ? 0.015
        : THREE.MathUtils.clamp(simFlight.verticalRateFpm / 5200, -0.18, 0.22);
      const bankRad = simFlight.onGround
        ? 0
        : THREE.MathUtils.clamp(Math.sin(nowMs * 0.00025) * 0.06, -0.25, 0.25);

      ownshipGroup.position.set(
        (lonToMx(simFlight.lon) - originMx) * MERCATOR_WORLD_M,
        ownAltM,
        (latToMy(simFlight.lat) - originMy) * MERCATOR_WORLD_M,
      );
      ownshipGroup.rotation.set(pitchRad, -headingRad, -bankRad);

      // Move apron & ground pack near closest major airport when low
      let nearHub = AIRPORT_CATALOG[0];
      let nearHubDist = Infinity;
      for (const ap of AIRPORT_CATALOG) {
        const d = haversineNm(simFlight.lat, simFlight.lon, ap.lat, ap.lon);
        if (d < nearHubDist) {
          nearHubDist = d;
          nearHub = ap;
        }
      }
      if (nearHubDist < 22) {
        apronRefs.group.visible = true;
        gseGroup.visible = true;
        const apX = (lonToMx(nearHub.lon) - originMx) * MERCATOR_WORLD_M;
        const apZ = (latToMy(nearHub.lat) - originMy) * MERCATOR_WORLD_M;
        apronRefs.group.position.set(apX, 0.05, apZ);
        const packed = getPackedAirfieldSync(nearHub.icao);
        const stand0 = packed?.stands?.[0];
        if (stand0) {
          gseGroup.position.set(
            (lonToMx(stand0.lon) - originMx) * MERCATOR_WORLD_M,
            0.05,
            (latToMy(stand0.lat) - originMy) * MERCATOR_WORLD_M,
          );
        } else {
          gseGroup.position.set(apX, 0.05, apZ);
        }
        const rw0 = packed?.runways[0];
        if (rw0 && rw0.coords.length >= 2) {
          const [lat0, lon0] = rw0.coords[0];
          const [lat1, lon1] = rw0.coords[rw0.coords.length - 1];
          const cosLat = Math.cos(THREE.MathUtils.degToRad(lat0));
          const hdgRad = Math.atan2((lon1 - lon0) * cosLat, lat1 - lat0);
          apronRefs.group.rotation.y = -hdgRad;
        }
      } else {
        apronRefs.group.visible = false;
        gseGroup.visible = false;
      }

      if (weatherRef.current) {
        apronRefs.setWind(weatherRef.current.windDirDeg ?? 0, weatherRef.current.windSpeedKts);
      }
      apronRefs.tickAnimation(nowMs * 0.001);
      apronRefs.radarDish.rotation.y += dt * 1.3;
      if (packedRadarMesh) packedRadarMesh.rotation.y += dt * 1.3;

      // Update cockpit flight controls & turbofan spinners
      const yPitch = -pitchRad * 0.7;
      const yRoll = -bankRad * 0.9;
      cockpitRefs.yokeLeft.rotation.set(yPitch, 0, yRoll);
      cockpitRefs.yokeRight.rotation.set(yPitch, 0, yRoll);
      const thrAngle = simFlight.onGround ? -0.1 : -0.46;
      cockpitRefs.throttleLeft.rotation.x = thrAngle;
      cockpitRefs.throttleRight.rotation.x = thrAngle;
      for (const fb of cockpitRefs.fanBlades) {
        fb.rotation.z += dt * (simFlight.onGround ? 14 : 38);
      }

      // Camera preset damping + universal spherical (yaw, pitch) drag head-look + FOV control
      const pDef = CAMERA_PRESET_DEFS[curPreset];
      camTargetPos.set(pDef.pos[0], pDef.pos[1], pDef.pos[2]);
      camLookTarget.set(pDef.look[0], pDef.look[1], pDef.look[2]);

      yawOffset = THREE.MathUtils.damp(yawOffset, targetYawOffset, 10, dt);
      pitchOffset = THREE.MathUtils.damp(pitchOffset, targetPitchOffset, 10, dt);

      camCurPos.x = THREE.MathUtils.damp(camCurPos.x, camTargetPos.x, 9, dt);
      camCurPos.y = THREE.MathUtils.damp(camCurPos.y, camTargetPos.y, 9, dt);
      camCurPos.z = THREE.MathUtils.damp(camCurPos.z, camTargetPos.z, 9, dt);

      camCurLook.x = THREE.MathUtils.damp(camCurLook.x, camLookTarget.x, 9, dt);
      camCurLook.y = THREE.MathUtils.damp(camCurLook.y, camLookTarget.y, 9, dt);
      camCurLook.z = THREE.MathUtils.damp(camCurLook.z, camLookTarget.z, 9, dt);

      camera.position.copy(camCurPos);
      const dx = camCurLook.x - camCurPos.x;
      const dy = camCurLook.y - camCurPos.y;
      const dz = camCurLook.z - camCurPos.z;
      const len = Math.max(0.01, Math.hypot(dx, dy, dz));
      const baseYaw = Math.atan2(dx, dz);
      const basePitch = Math.asin(THREE.MathUtils.clamp(dy / len, -0.99, 0.99));
      const effYaw = baseYaw - yawOffset;
      const effPitch = THREE.MathUtils.clamp(basePitch + pitchOffset, -1.42, 1.42);
      const cosP = Math.cos(effPitch);
      localLookVec.set(
        camCurPos.x + Math.sin(effYaw) * cosP * 10,
        camCurPos.y + Math.sin(effPitch) * 10,
        camCurPos.z + Math.cos(effYaw) * cosP * 10,
      );
      localLookMat.lookAt(camCurPos, localLookVec, LOCAL_UP);
      camera.quaternion.setFromRotationMatrix(localLookMat);

      const targetFov = THREE.MathUtils.clamp(targetFovRef.current, 24, 105);
      if (Math.abs(camera.fov - targetFov) > 0.01) {
        camera.fov = THREE.MathUtils.damp(camera.fov, targetFov, 14, dt);
        camera.updateProjectionMatrix();
      }

      // MSFS Environment Engine Update
      const tMode = timeModeRef.current;
      const utcHours =
        tMode === 'live'
          ? new Date().getUTCHours() + new Date().getUTCMinutes() / 60
          : (TIME_MODE_HOURS[tMode] - simFlight.lon / 15 + 24) % 24;

      const wxMode = weatherModeRef.current;
      const metar = weatherRef.current;
      let visKm = 18;
      let cloudDensity = 0.28;
      let precipType: 'none' | 'rain' | 'snow' | 'storm' = 'none';
      if (wxMode === 'metar' && metar) {
        visKm = (metar.visibilitySm || 10) * 1.609;
        const cat = metar.flightCategory;
        cloudDensity = cat === 'LIFR' ? 0.92 : cat === 'IFR' ? 0.78 : cat === 'MVFR' ? 0.52 : 0.26;
        const raw = (metar.rawMetar || '').toUpperCase();
        if (raw.includes('TS')) precipType = 'storm';
        else if (raw.includes('SN')) precipType = 'snow';
        else if (raw.includes('RA') || raw.includes('DZ')) precipType = 'rain';
      } else if (wxMode === 'clear') {
        visKm = 32;
        cloudDensity = 0.14;
      } else if (wxMode === 'scattered') {
        visKm = 16;
        cloudDensity = 0.48;
      } else if (wxMode === 'storm') {
        visKm = 4.5;
        cloudDensity = 0.95;
        precipType = 'storm';
      } else if (wxMode === 'snow') {
        visKm = 3.5;
        cloudDensity = 0.86;
        precipType = 'snow';
      }

      const utcNowDate = new Date();
      envEngine.update({
        lat: simFlight.lat,
        lon: simFlight.lon,
        utcHours,
        utcDate: utcNowDate,
        visibilityKm: visKm,
        cloudDensity,
        cloudLayers: wxMode === 'metar' ? sectorCloudLayers : undefined,
        precipType,
        altitudeFt: simFlight.altitudeFt,
        focusPos: ownshipGroup.position,
        dt,
      });

      // Fixed Cesium + AI Enhanced 3D Buildings
      buildingsMgr.update({
        enabled: aiBuildingsRef.current,
        is3D: true,
        zoom: 14.5,
        centerLat: simFlight.lat,
        centerLon: simFlight.lon,
        originMx,
        originMy,
        nightFactor: envEngine.nightFactor,
      });

      // Nearby 3D traffic around ownship
      seenTraffic.clear();
      const allTraffic = flightsRef.current;
      let spawned = 0;
      for (const f of allTraffic) {
        if (f.id === simFlight.id || spawned >= 16) continue;
        const dNm = haversineNm(simFlight.lat, simFlight.lon, f.lat, f.lon);
        if (dNm > 14) continue;
        seenTraffic.add(f.id);
        spawned++;

        const df = deadReckonFlight(f, nowMs);
        let handle = trafficHandles.get(f.id);
        if (!handle) {
          handle = buildWorld3DAircraft(df, maxAniso, false, false, false);
          trafficRoot.add(handle.group);
          trafficHandles.set(f.id, handle);
        }
        const fx = (lonToMx(df.lon) - originMx) * MERCATOR_WORLD_M;
        const fz = (latToMy(df.lat) - originMy) * MERCATOR_WORLD_M;
        const fy = Math.max(2.0, df.altitudeFt * 0.3048 * mScale);
        handle.group.position.set(fx, fy, fz);
        handle.group.scale.setScalar(6.5 * mScale);
        handle.group.rotation.y = -THREE.MathUtils.degToRad(df.trueTrackDeg);
        if (handle.strobeLights) {
          const cyc = (nowMs * 0.001) % 1.15;
          handle.strobeLights.visible = cyc < 0.08 || (cyc > 0.16 && cyc < 0.24);
        }
      }
      for (const [id, h] of trafficHandles.entries()) {
        if (!seenTraffic.has(id)) {
          trafficRoot.remove(h.group);
          h.dispose();
          trafficHandles.delete(id);
        }
      }

      // Redraw glass EFIS instruments ~10Hz
      avionicsTimer += dt;
      if (avionicsTimer > 0.1) {
        avionicsTimer = 0;
        drawPfd(avionics, simFlight, THREE.MathUtils.radToDeg(bankRad), weatherRef.current);
        drawNd(avionics, simFlight, allTraffic);
        drawEicas(avionics, simFlight);
        drawMcp(avionics, simFlight);
        drawFmcCdu(avionics.fmcLeftCanvas, avionics.fmcLeftTexture, simFlight, true);
        drawFmcCdu(avionics.fmcRightCanvas, avionics.fmcRightTexture, simFlight, false);
      }

      renderer.render(scene, camera);

      if (!disposed) {
        if (isSoftwareGl) {
          setTimeout(() => {
            if (!disposed) rafId = requestAnimationFrame(tick);
          }, 34);
        } else {
          rafId = requestAnimationFrame(tick);
        }
      }
    };

    rafId = requestAnimationFrame(tick);

    return () => {
      disposed = true;
      cancelAnimationFrame(rafId);
      ro.disconnect();
      domEl.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      domEl.removeEventListener('wheel', onWheel);
      host.removeEventListener('wheel', onWheel);
      domEl.removeEventListener('dblclick', onDblClick);

      for (const h of trafficHandles.values()) {
        trafficRoot.remove(h.group);
        h.dispose();
      }
      trafficHandles.clear();
      if (terrainMesh) terrainMesh.geometry.dispose();
      baseGroundGeo.dispose();
      baseGroundMat.dispose();
      terrainMat.dispose();
      buildingsMgr.dispose();
      apronRefs.dispose();
      cockpitRefs.dispose();
      avionics.dispose();
      livTex.release();
      envEngine.dispose();
      envTarget.dispose();
      renderer.dispose();
      if (domEl.parentElement === host) host.removeChild(domEl);
    };
  }, []);

  return (
    <div className="relative w-full h-full overflow-hidden bg-[#060B16] select-none">
      {/* Full-Bleed WebGL2 3D Cockpit Canvas */}
      <div ref={hostRef} className="w-full h-full cursor-grab active:cursor-grabbing" />

      {/* Minimal Top-Left Back + Flight Callsign Bar (No backdrop-blur over WebGL) */}
      {!hudHidden && (
        <div className="absolute top-3 left-3 z-20 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onBackToRadar}
            className="flex items-center gap-1.5 rounded-xl border border-slate-700/80 bg-[#0A111F]/92 px-3 py-1.5 text-xs font-semibold text-slate-100 hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <Radar className="w-3.5 h-3.5 text-sky-400" />
            <span>Back to Radar</span>
          </button>

          {activeFlight && (
            <div className="flex items-center gap-2.5 rounded-xl border border-slate-700/80 bg-[#0A111F]/92 px-3 py-1.5 font-mono text-xs text-slate-100">
              <Plane className="w-3.5 h-3.5 text-amber-400" />
              <span className="font-bold text-white">{activeFlight.callsign}</span>
              <span className="text-slate-400">{activeFlight.aircraftType}</span>
              <span className="text-sky-300">
                {activeFlight.origin && activeFlight.destination
                  ? `${activeFlight.origin}→${activeFlight.destination}`
                  : activeFlight.registration || activeFlight.icao24}
              </span>
              <span className="hidden sm:inline text-emerald-400">
                {activeFlight.onGround ? 'GND' : `${activeFlight.altitudeFt.toLocaleString()} ft`} ·{' '}
                {activeFlight.groundSpeedKts} kt · {String(Math.round(activeFlight.trueTrackDeg)).padStart(3, '0')}°
              </span>
            </div>
          )}
        </div>
      )}

      {/* Top-Right Zen Mode Toggle */}
      <div className="absolute top-3 right-3 z-20 flex items-center gap-1.5">
        <button
          type="button"
          onClick={() => setHudHidden((v) => !v)}
          title="Toggle HUD Overlay"
          className="flex items-center gap-1.5 rounded-xl border border-slate-700/80 bg-[#0A111F]/92 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 transition-colors cursor-pointer"
        >
          {hudHidden ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
          <span className="hidden sm:inline">{hudHidden ? 'Show HUD' : 'Zen View'}</span>
        </button>
      </div>

      {/* Collapsible Bottom GeoFS / MSFS Cockpit Dock (Shortcut: H) */}
      {!hudHidden && (
        <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-20 w-[96vw] max-w-4xl">
          {dockCollapsed ? (
            <div className="flex justify-center">
              <button
                type="button"
                onClick={() => setDockCollapsed(false)}
                className="flex items-center gap-1.5 rounded-xl border border-slate-700/80 bg-[#0A111F]/92 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 cursor-pointer"
              >
                <ChevronUp className="w-3.5 h-3.5 text-sky-400" />
                <span>Cockpit Controls (H)</span>
              </button>
            </div>
          ) : (
            <div className="rounded-2xl border border-slate-700/85 bg-[#09101D]/92 px-3 py-2.5 shadow-2xl space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                {/* Camera Presets & FOV Controls */}
                <div className="flex flex-wrap items-center gap-1">
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-400 mr-1">
                    <Camera className="w-3.5 h-3.5 text-sky-400" />
                    View
                  </span>
                  {(Object.keys(CAMERA_PRESET_DEFS) as CockpitCameraPreset[]).map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => setCameraPreset(p)}
                      className={`rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors cursor-pointer ${
                        cameraPreset === p
                          ? 'bg-sky-500 text-slate-950'
                          : 'bg-slate-800/90 text-slate-200 hover:bg-slate-700'
                      }`}
                    >
                      {CAMERA_PRESET_DEFS[p].label}
                    </button>
                  ))}

                  <div className="ml-1 inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900/90 px-1.5 py-0.5 font-mono text-[10.5px] text-slate-200">
                    <button
                      type="button"
                      onClick={() => adjustFov(-6)}
                      title="Zoom in / Narrow FOV (+)"
                      className="px-1.5 py-0.5 rounded hover:bg-slate-700 cursor-pointer"
                    >
                      −
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const baseFov = CAMERA_PRESET_DEFS[cameraPreset].fov;
                        targetFovRef.current = baseFov;
                        setFovDegDisplay(baseFov);
                        resetLookSeqRef.current++;
                      }}
                      title="Reset FOV & Center Look (R / Double-Click)"
                      className="px-1 text-sky-300 hover:text-white cursor-pointer tabular-nums"
                    >
                      FOV {fovDegDisplay}°
                    </button>
                    <button
                      type="button"
                      onClick={() => adjustFov(6)}
                      title="Zoom out / Widen FOV (-)"
                      className="px-1.5 py-0.5 rounded hover:bg-slate-700 cursor-pointer"
                    >
                      +
                    </button>
                  </div>
                </div>

                {/* Collapse button */}
                <button
                  type="button"
                  onClick={() => setDockCollapsed(true)}
                  className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
                  title="Collapse dock (H)"
                >
                  <ChevronDown className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Hide (H)</span>
                </button>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-slate-800">
                {/* Flight Switcher */}
                <div className="flex items-center gap-1.5">
                  <Compass className="w-3.5 h-3.5 text-amber-400" />
                  <select
                    value={activeFlight?.id || ''}
                    onChange={(e) => {
                      const next = flightChoices.find((f) => f.id === e.target.value);
                      if (next) onSelectFlight(next);
                    }}
                    className="rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-[11px] text-slate-100 outline-none"
                  >
                    {flightChoices.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.callsign} · {f.aircraftType} ({f.onGround ? 'GND' : `${Math.round(f.altitudeFt / 100)}FL`})
                      </option>
                    ))}
                  </select>
                </div>

                {/* MSFS / XP12 Time of Day & Weather */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <div className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 text-[11px]">
                    <Sun className="w-3.5 h-3.5 text-amber-400" />
                    <select
                      value={timeMode}
                      onChange={(e) => setTimeMode(e.target.value as EnvTimeMode)}
                      className="bg-transparent text-slate-100 outline-none cursor-pointer"
                    >
                      <option value="live" className="bg-slate-900">Solar Live</option>
                      <option value="dawn" className="bg-slate-900">Dawn</option>
                      <option value="day" className="bg-slate-900">Day</option>
                      <option value="dusk" className="bg-slate-900">Dusk</option>
                      <option value="night" className="bg-slate-900">Night</option>
                    </select>
                  </div>

                  <div className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 text-[11px]">
                    <CloudRain className="w-3.5 h-3.5 text-sky-400" />
                    <select
                      value={weatherMode}
                      onChange={(e) => setWeatherMode(e.target.value as EnvWeatherMode)}
                      className="bg-transparent text-slate-100 outline-none cursor-pointer"
                    >
                      <option value="metar" className="bg-slate-900">METAR Live</option>
                      <option value="clear" className="bg-slate-900">CAVOK Clear</option>
                      <option value="scattered" className="bg-slate-900">Scattered</option>
                      <option value="storm" className="bg-slate-900">Storm / Rain</option>
                      <option value="snow" className="bg-slate-900">Snow</option>
                    </select>
                  </div>

                  <button
                    type="button"
                    onClick={() => setAiBuildingsEnabled((v) => !v)}
                    className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition-colors cursor-pointer ${
                      aiBuildingsEnabled
                        ? 'border-sky-500/70 bg-sky-500/20 text-sky-200'
                        : 'border-slate-700 bg-slate-900 text-slate-400'
                    }`}
                  >
                    <Building2 className="w-3.5 h-3.5" />
                    <span>Cesium + AI 3D</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
