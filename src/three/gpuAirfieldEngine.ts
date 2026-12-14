import {openDB, type DBSchema, type IDBPDatabase} from 'idb';
import * as THREE from 'three';
import {AIRPORT_CATALOG} from '../data/aviationCatalog';
import {getPackedAirfieldSync, loadAirfieldsPack} from '../services/airfieldsPackClient';
import {apiFetchJson} from '../services/directAviationClient';
import type {
  AirfieldSurfaceData,
  AirportMarker,
  TaxiwaySegment,
} from '../types/aviation';
import {
  applyDisplacedThresholds,
  buildCuratedSeedSurface,
  polygonCentroid,
} from '../utils/airfieldGeometry';
import {
  latToMy,
  lonToMx,
  MERCATOR_WORLD_M,
  mercatorScaleAtLat,
  mxToLon,
  myToLat,
} from './gpuTileLayer';

interface AirfieldCacheDb extends DBSchema {
  surfaces: {
    key: string;
    value: {
      icao: string;
      savedAt: number;
      data: AirfieldSurfaceData;
    };
  };
  directory: {
    key: string;
    value: {
      id: string;
      savedAt: number;
      airports: AirportMarker[];
    };
  };
}

const DB_NAME = 'skydeck-gpu-airfields-v3';
let dbPromise: Promise<IDBPDatabase<AirfieldCacheDb>> | null = null;

function getDb() {
  if (!dbPromise && typeof indexedDB !== 'undefined') {
    dbPromise = openDB<AirfieldCacheDb>(DB_NAME, 1, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('surfaces')) {
          db.createObjectStore('surfaces', {keyPath: 'icao'});
        }
        if (!db.objectStoreNames.contains('directory')) {
          db.createObjectStore('directory', {keyPath: 'id'});
        }
      },
    });
  }
  return dbPromise;
}

export async function loadCachedAirportDirectory(): Promise<AirportMarker[] | null> {
  try {
    const db = await getDb();
    if (!db) return null;
    const row = await db.get('directory', 'world-airports');
    if (!row || Date.now() - row.savedAt > 7 * 86400_000) return null;
    return row.airports;
  } catch {
    return null;
  }
}

export async function saveCachedAirportDirectory(airports: AirportMarker[]): Promise<void> {
  try {
    const db = await getDb();
    if (!db || airports.length === 0) return;
    await db.put('directory', {
      id: 'world-airports',
      savedAt: Date.now(),
      airports,
    });
  } catch {
    // ignore storage errors
  }
}

function isCompleteOsmSurface(data: AirfieldSurfaceData): boolean {
  return (
    data.source === 'osm-overpass' &&
    data.taxiways.length > 0 &&
    ((data.terminals?.length ?? 0) > 0 || data.aprons.length > 0)
  );
}

async function loadCachedSurface(icao: string): Promise<AirfieldSurfaceData | null> {
  try {
    const db = await getDb();
    if (!db) return null;
    const row = await db.get('surfaces', icao.toUpperCase());
    if (!row) return null;
    if (
      row.data.taxiways?.some((t) => t.id.startsWith('syn-twy-')) ||
      row.data.labeledAprons?.some((a) => a.id === 'syn-apron-main')
    ) {
      return null;
    }
    const hasCompleteOsm = isCompleteOsmSurface(row.data);
    const hasPartialOsm =
      row.data.source === 'osm-overpass' &&
      (row.data.taxiways.length > 0 ||
        row.data.runways.length > 0 ||
        row.data.aprons.length > 0 ||
        (row.data.terminals?.length ?? 0) > 0);
    const ttl = hasCompleteOsm ? 14 * 86400_000 : hasPartialOsm ? 300_000 : 60_000;
    if (Date.now() - row.savedAt > ttl) return null;
    return row.data;
  } catch {
    return null;
  }
}

async function saveCachedSurface(icao: string, data: AirfieldSurfaceData): Promise<void> {
  if (data.source !== 'osm-overpass' && data.taxiways.length === 0) return;
  try {
    const db = await getDb();
    if (!db) return;
    await db.put('surfaces', {
      icao: icao.toUpperCase(),
      savedAt: Date.now(),
      data,
    });
  } catch {
    // ignore storage errors
  }
}

function ptKey5(p: [number, number]): string {
  return `${p[0].toFixed(5)},${p[1].toFixed(5)}`;
}

export function mergeTaxiwaySegments(segments: TaxiwaySegment[]): TaxiwaySegment[] {
  const buckets = new Map<string, TaxiwaySegment[]>();
  for (const seg of segments) {
    if (!seg.coords || seg.coords.length < 2) continue;
    const isLane = seg.kind === 'taxilane';
    const rawW = seg.widthM ?? (isLane ? 13 : 22);
    const widthBucket = isLane ? 13 : rawW >= 16 && rawW <= 28 ? 22 : Math.round(rawW / 6) * 6;
    const bucketKey = `${seg.kind}|${widthBucket}`;
    const arr = buckets.get(bucketKey);
    if (arr) arr.push(seg);
    else buckets.set(bucketKey, [seg]);
  }

  const mergedOut: TaxiwaySegment[] = [];
  for (const [, list] of buckets) {
    const remaining = list.map((s) => ({
      ...s,
      coords: [...s.coords] as Array<[number, number]>,
    }));
    const used = new Array<boolean>(remaining.length).fill(false);

    for (let i = 0; i < remaining.length; i++) {
      if (used[i]) continue;
      used[i] = true;
      const cur = remaining[i];
      let headKey = ptKey5(cur.coords[0]);
      let tailKey = ptKey5(cur.coords[cur.coords.length - 1]);

      let extended = true;
      while (extended) {
        extended = false;
        for (let j = 0; j < remaining.length; j++) {
          if (used[j]) continue;
          const cand = remaining[j];
          const cHead = ptKey5(cand.coords[0]);
          const cTail = ptKey5(cand.coords[cand.coords.length - 1]);

          if (cHead === tailKey) {
            cur.coords.push(...cand.coords.slice(1));
            tailKey = cTail;
            if (!cur.ref && cand.ref) cur.ref = cand.ref;
            used[j] = true;
            extended = true;
          } else if (cTail === tailKey) {
            const rev = [...cand.coords].reverse();
            cur.coords.push(...rev.slice(1));
            tailKey = cHead;
            if (!cur.ref && cand.ref) cur.ref = cand.ref;
            used[j] = true;
            extended = true;
          } else if (cTail === headKey) {
            cur.coords.unshift(...cand.coords.slice(0, -1));
            headKey = cHead;
            if (!cur.ref && cand.ref) cur.ref = cand.ref;
            used[j] = true;
            extended = true;
          } else if (cHead === headKey) {
            const rev = [...cand.coords].reverse();
            cur.coords.unshift(...rev.slice(0, -1));
            headKey = cTail;
            if (!cur.ref && cand.ref) cur.ref = cand.ref;
            used[j] = true;
            extended = true;
          }
        }
      }
      mergedOut.push(cur);
    }
  }
  return mergedOut;
}

function computeBearingDeg(p1: [number, number], p2: [number, number]): number {
  const toRad = Math.PI / 180;
  const lat1 = p1[0] * toRad;
  const lat2 = p2[0] * toRad;
  const dLon = (p2[1] - p1[1]) * toRad;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function deriveRunwayEndLabels(ref: string | undefined, bearingDeg: number): [string, string] {
  if (ref && ref.includes('/')) {
    const parts = ref.split('/').map((s) => s.trim());
    if (parts.length === 2 && parts[0] && parts[1]) {
      const m = parts[0].match(/^(\d{1,2})/);
      if (m) {
        const expectedBearing = (parseInt(m[1], 10) % 36) * 10;
        const diff = Math.abs((((bearingDeg - expectedBearing) + 540) % 360) - 180);
        if (diff > 90) return [parts[1], parts[0]];
      }
      return [parts[0], parts[1]];
    }
  }
  const num = Math.max(1, Math.min(36, Math.round(bearingDeg / 10) || 36));
  const opp = num > 18 ? num - 18 : num + 18;
  return [String(num).padStart(2, '0'), String(opp).padStart(2, '0')];
}

function latLonToLocalXZ(
  lat: number,
  lon: number,
  anchorMx: number,
  anchorMy: number,
): [number, number] {
  return [
    (lonToMx(lon) - anchorMx) * MERCATOR_WORLD_M,
    (latToMy(lat) - anchorMy) * MERCATOR_WORLD_M,
  ];
}

function pointToSegDistXZ(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): {perp: number; frac: number} {
  const vx = bx - ax;
  const vz = bz - az;
  const wx = px - ax;
  const wz = pz - az;
  const lenSq = vx * vx + vz * vz;
  if (lenSq < 1e-4) return {perp: Math.hypot(wx, wz), frac: 0};
  const frac = (wx * vx + wz * vz) / lenSq;
  const c = Math.max(0, Math.min(1, frac));
  return {perp: Math.hypot(wx - vx * c, wz - vz * c), frac};
}

function appendCircleCapXZ(
  cx: number,
  cz: number,
  radius: number,
  y: number,
  verts: number[],
  segments = 10,
) {
  const step = (Math.PI * 2) / segments;
  for (let i = 0; i < segments; i++) {
    const a0 = i * step;
    const a1 = (i + 1) * step;
    verts.push(
      cx,
      y,
      cz,
      cx + Math.cos(a0) * radius,
      y,
      cz + Math.sin(a0) * radius,
      cx + Math.cos(a1) * radius,
      y,
      cz + Math.sin(a1) * radius,
    );
  }
}

/**
 * Emits clean per-segment rectangular ribbons + rounded circle caps at every vertex.
 * Completely eliminates miter needle spikes & random overlapping lines at taxiway intersections!
 */
function appendSmoothTaxiRibbonXZ(
  pts: Array<[number, number]>,
  halfW: number,
  y: number,
  verts: number[],
  withRoundCaps = true,
) {
  if (pts.length < 2) return;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 1e-3) continue;
    const ux = dx / len;
    const uz = dz / len;
    const nx = -uz;
    const nz = ux;

    const l0x = a[0] - nx * halfW;
    const l0z = a[1] - nz * halfW;
    const r0x = a[0] + nx * halfW;
    const r0z = a[1] + nz * halfW;
    const l1x = b[0] - nx * halfW;
    const l1z = b[1] - nz * halfW;
    const r1x = b[0] + nx * halfW;
    const r1z = b[1] + nz * halfW;

    verts.push(
      l0x, y, l0z,
      r0x, y, r0z,
      r1x, y, r1z,
      l0x, y, l0z,
      r1x, y, r1z,
      l1x, y, l1z,
    );
    if (withRoundCaps) {
      appendCircleCapXZ(a[0], a[1], halfW, y, verts, 8);
    }
  }
  if (withRoundCaps) {
    const last = pts[pts.length - 1];
    appendCircleCapXZ(last[0], last[1], halfW, y, verts, 8);
  }
}

function polyArcLengthsXZ(pts: Array<[number, number]>): number[] {
  const cum: number[] = [0];
  let acc = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    acc += Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
    cum.push(acc);
  }
  return cum;
}

function samplePolylineXZ(
  pts: Array<[number, number]>,
  cum: number[],
  dist: number,
): {x: number; z: number; ux: number; uz: number} {
  const total = cum[cum.length - 1] || 0;
  if (pts.length < 2 || total < 1e-4) {
    return {x: pts[0]?.[0] ?? 0, z: pts[0]?.[1] ?? 0, ux: 0, uz: -1};
  }
  const d = Math.max(0, Math.min(total, dist));
  for (let i = 0; i < pts.length - 1; i++) {
    const d0 = cum[i];
    const d1 = cum[i + 1];
    if (d <= d1 || i === pts.length - 2) {
      const segLen = Math.max(1e-4, d1 - d0);
      const t = Math.max(0, Math.min(1, (d - d0) / segLen));
      const dx = pts[i + 1][0] - pts[i][0];
      const dz = pts[i + 1][1] - pts[i][1];
      return {
        x: pts[i][0] + dx * t,
        z: pts[i][1] + dz * t,
        ux: dx / segLen,
        uz: dz / segLen,
      };
    }
  }
  return {x: pts[0][0], z: pts[0][1], ux: 0, uz: -1};
}

function sanitizeRingXZ(
  raw: Array<[number, number]>,
  minDist: number,
  wantCCWInShapePlane: boolean,
): {ptsXZ: Array<[number, number]>; areaAbs: number} | null {
  const deduped: Array<[number, number]> = [];
  for (const [x, z] of raw) {
    if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
    const prev = deduped[deduped.length - 1];
    if (!prev || Math.hypot(x - prev[0], z - prev[1]) >= minDist) {
      deduped.push([x, z]);
    }
  }
  if (deduped.length > 2) {
    const first = deduped[0];
    const last = deduped[deduped.length - 1];
    if (Math.hypot(last[0] - first[0], last[1] - first[1]) < minDist) {
      deduped.pop();
    }
  }
  if (deduped.length < 3) return null;

  // Strip nearly collinear intermediate vertices to prevent zero-area triangulation spikes
  const clean: Array<[number, number]> = [];
  const n = deduped.length;
  for (let i = 0; i < n; i++) {
    const a = deduped[(i - 1 + n) % n];
    const b = deduped[i];
    const c = deduped[(i + 1) % n];
    const acLen = Math.hypot(c[0] - a[0], c[1] - a[1]);
    if (acLen < minDist * 0.25) continue;
    const cross = Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
    if (cross / acLen < minDist * 0.08 && n - clean.length > 3) continue;
    clean.push(b);
  }
  if (clean.length < 3) return null;

  // Signed area in THREE.Shape 2D plane (sx = x, sy = -z): > 0 is CCW, < 0 is CW
  let signedShapeArea2 = 0;
  for (let i = 0; i < clean.length; i++) {
    const a = clean[i];
    const b = clean[(i + 1) % clean.length];
    signedShapeArea2 += a[0] * -b[1] - b[0] * -a[1];
  }
  const areaAbs = Math.abs(signedShapeArea2) * 0.5;
  if (!Number.isFinite(areaAbs) || areaAbs < minDist * minDist * 16) return null;

  const isCCW = signedShapeArea2 > 0;
  const ptsXZ = isCCW === wantCCWInShapePlane ? clean : [...clean].reverse();
  return {ptsXZ, areaAbs};
}

function buildShapeFromLatLon(
  outer: Array<[number, number]>,
  holes: Array<Array<[number, number]>> | undefined,
  anchorMx: number,
  anchorMy: number,
  mercScale: number,
): {shape: THREE.Shape; outerXZ: Array<[number, number]>; areaAbs: number} | null {
  if (outer.length < 3) return null;
  const minDist = Math.max(0.35, 0.45 * mercScale);
  const rawOuterXZ = outer.map(([lat, lon]) => latLonToLocalXZ(lat, lon, anchorMx, anchorMy));
  const cleanOuter = sanitizeRingXZ(rawOuterXZ, minDist, true);
  if (!cleanOuter) return null;

  const shape = new THREE.Shape();
  cleanOuter.ptsXZ.forEach(([x, z], idx) => {
    if (idx === 0) shape.moveTo(x, -z);
    else shape.lineTo(x, -z);
  });
  shape.closePath();

  if (holes && holes.length > 0) {
    for (const hole of holes) {
      if (hole.length < 3) continue;
      const rawHoleXZ = hole.map(([lat, lon]) => latLonToLocalXZ(lat, lon, anchorMx, anchorMy));
      const cleanHole = sanitizeRingXZ(rawHoleXZ, minDist, false);
      if (!cleanHole) continue;
      const path = new THREE.Path();
      cleanHole.ptsXZ.forEach(([x, z], idx) => {
        if (idx === 0) path.moveTo(x, -z);
        else path.lineTo(x, -z);
      });
      path.closePath();
      shape.holes.push(path);
    }
  }
  return {shape, outerXZ: cleanOuter.ptsXZ, areaAbs: cleanOuter.areaAbs};
}

function appendRectXZ(
  cx: number,
  cz: number,
  ux: number,
  uz: number,
  rx: number,
  rz: number,
  halfLen: number,
  halfW: number,
  y: number,
  verts: number[],
) {
  const ax = cx - ux * halfLen - rx * halfW;
  const az = cz - uz * halfLen - rz * halfW;
  const bx = cx - ux * halfLen + rx * halfW;
  const bz = cz - uz * halfLen + rz * halfW;
  const cxp = cx + ux * halfLen + rx * halfW;
  const czp = cz + uz * halfLen + rz * halfW;
  const dx = cx + ux * halfLen - rx * halfW;
  const dz = cz + uz * halfLen - rz * halfW;
  verts.push(
    ax, y, az,
    bx, y, bz,
    cxp, y, czp,
    ax, y, az,
    cxp, y, czp,
    dx, y, dz,
  );
}

function createRunwayNumberTexture(label: string, isGreenSfo: boolean): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, 256, 256);
  ctx.fillStyle = isGreenSfo ? '#D1FAE5' : '#F8FAFC';
  ctx.strokeStyle = isGreenSfo ? '#064E3B' : '#060910';
  ctx.lineWidth = 10;
  ctx.font = '800 112px "JetBrains Mono", monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.strokeText(label, 128, 134);
  ctx.fillText(label, 128, 134);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export interface AirfieldHudLabel {
  lat: number;
  lon: number;
  text: string;
  kind: 'taxiway' | 'apron' | 'terminal' | 'gate';
}

export interface RunwayEndMarkerInfo {
  lat: number;
  lon: number;
  ident: string;
  headingDeg: number;
}

export interface GpuAirfieldGroupHandle {
  icao: string;
  anchorMx: number;
  anchorMy: number;
  lat: number;
  lon: number;
  group: THREE.Group;
  lightMat: THREE.ShaderMaterial | null;
  taxiwayLabels: AirfieldHudLabel[];
  apronLabels: AirfieldHudLabel[];
  runwayEndMarkers: RunwayEndMarkerInfo[];
  set3DMode: (is3D: boolean) => void;
  setZoom: (zoom: number) => void;
  setWind: (dirDeg: number | null, speedKts: number) => void;
  tickAnimation: (timeSec: number) => void;
  source: 'osm-overpass' | 'catalog';
  dispose: () => void;
}

const LIGHT_VERTEX_SHADER = `
  attribute vec3 aColor;
  attribute float aMinZoom;
  attribute float aTier;
  attribute float aKind;
  attribute float aPhase;

  uniform float uZoom;
  uniform float uTime;
  uniform float uPixelRatio;

  varying vec3 vColor;
  varying float vAlpha;

  void main() {
    float spacingCut = uZoom < 11.4 ? 5.0 : uZoom < 12.6 ? 3.0 : uZoom < 13.8 ? 1.0 : 0.0;
    float visible = step(aMinZoom - 0.8, uZoom) * step(spacingCut, aTier);

    float intensity = 0.98;
    // Kind 6 = sequential flashing approach rabbit strobe
    if (aKind > 5.5) {
      float wave = fract(uTime * 1.15);
      float diff = abs(wave - aPhase);
      float wDiff = min(diff, 1.0 - diff);
      intensity = smoothstep(0.16, 0.0, wDiff) * 1.15;
      visible *= step(0.06, intensity);
    }
    // Kind 4 = alternating wig-wag runway guard amber
    else if (aKind > 3.5 && aKind < 4.5) {
      float wig = mod(floor(uTime * 2.4), 2.0);
      float match = 1.0 - abs(wig - aPhase);
      intensity = mix(0.35, 1.08, match);
    }

    vColor = aColor * intensity;
    vAlpha = visible * clamp(intensity, 0.84, 1.0);

    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mvPos;

    // Continuous smooth dynamic scaling across both 2D zoom & 3D perspective distance
    float zoomFactor = pow(1.22, clamp(uZoom - 12.0, -3.5, 5.5));
    float distM = max(250.0, -mvPos.z);
    float perspBoost = clamp(4200.0 / distM, 0.42, 2.0);
    float baseSz = aKind > 2.5 ? 3.2 : 2.2;
    gl_PointSize = visible > 0.5 ? clamp(baseSz * zoomFactor * (0.42 + 0.50 * perspBoost) * uPixelRatio, 1.2, 10.5) : 0.0;
  }
`;

const LIGHT_FRAGMENT_SHADER = `
  varying vec3 vColor;
  varying float vAlpha;

  void main() {
    if (vAlpha <= 0.01) discard;
    vec2 d = gl_PointCoord - vec2(0.5);
    float r = length(d);
    if (r > 0.5) discard;
    float halo = exp(-r * r * 11.0);
    float core = smoothstep(0.22, 0.04, r);
    vec3 col = mix(vColor * 1.15, vec3(1.0), core * 0.78);
    gl_FragColor = vec4(col, vAlpha * max(halo, core));
  }
`;

export function buildGpuAirfieldGroup(
  surface: AirfieldSurfaceData,
  isDark: boolean,
): GpuAirfieldGroupHandle {
  const group = new THREE.Group();
  const terminalFlatGroup = new THREE.Group();
  const terminal3DGroup = new THREE.Group();
  terminal3DGroup.visible = false;
  const thinLinesGroup = new THREE.Group();
  group.add(terminalFlatGroup, terminal3DGroup, thinLinesGroup);

  const disposables: Array<{dispose: () => void}> = [];

  const anchorLat = surface.lat;
  const anchorLon = surface.lon;
  const anchorMx = lonToMx(anchorLon);
  const anchorMy = latToMy(anchorLat);
  const mercScale = mercatorScaleAtLat(anchorLat);
  const isSfo =
    surface.icao.toUpperCase() === 'KSFO' || surface.iata.toUpperCase() === 'SFO';

  // Vertex buffers batched by layer (Zero Z-fighting via depthTest: false + strict renderOrder!)
  const apronVerts: number[] = [];
  const apronEdgeSegs: number[] = [];
  const termFlatVerts: number[] = [];
  const termFlatEdgeSegs: number[] = [];
  const terminal3DVerts: number[] = [];
  const terminalGlassVerts: number[] = [];
  const terminalRoofVerts: number[] = [];
  const terminal3DEdgeSegs: number[] = [];

  const twyHaloVerts: number[] = [];
  const twyDeckVerts: number[] = [];
  const twyLineVerts: number[] = [];
  const twyThinLineSegs: number[] = [];

  const rwyShoulderVerts: number[] = [];
  const rwyBlastPadVerts: number[] = [];
  const rwyDeckVerts: number[] = [];
  const rwyWhiteMarkVerts: number[] = [];
  const rwyDispArrowVerts: number[] = [];
  const rwyApproachSegs: number[] = [];
  const rwyApproachRailsVerts: number[] = [];

  // Light attributes + spatial grid deduplication to prevent light bunching at curved nodes
  const lPos: number[] = [];
  const lCol: number[] = [];
  const lMinZoom: number[] = [];
  const lTier: number[] = [];
  const lKind: number[] = [];
  const lPhase: number[] = [];
  const lightCellSeen = new Set<string>();
  const stopBarSeen = new Set<string>();

  const pushLight = (
    x: number,
    z: number,
    rgb: [number, number, number],
    minZoom: number,
    tier: number,
    kind: number,
    phase = 0,
    dedupSpacingM = 0,
  ) => {
    if (dedupSpacingM > 0) {
      const cellMerc = dedupSpacingM * mercScale;
      const gx = Math.round(x / cellMerc);
      const gz = Math.round(z / cellMerc);
      const key = `${kind}|${gx}|${gz}`;
      if (lightCellSeen.has(key)) return;
      lightCellSeen.add(key);
    }
    lPos.push(x, 0.4, z);
    lCol.push(rgb[0], rgb[1], rgb[2]);
    lMinZoom.push(minZoom);
    lTier.push(tier);
    lKind.push(kind);
    lPhase.push(phase);
  };

  // HUD labels & runway end markers extracted once during airfield build
  const taxiwayLabels: AirfieldHudLabel[] = [];
  const apronLabels: AirfieldHudLabel[] = [];
  const runwayEndMarkers: RunwayEndMarkerInfo[] = [];
  const terminalContours: Array<{centerXZ: [number, number]; outerXZ: Array<[number, number]>; isHangar: boolean}> = [];

  // 1. Aprons + Apron Labels (preserve holes from labeledAprons if available)
  const apronHoleMap = new Map<string, Array<Array<[number, number]>>>();
  for (const ap of surface.labeledAprons ?? []) {
    if (ap.holes?.length && ap.coords.length >= 3) {
      apronHoleMap.set(`${ap.coords[0][0].toFixed(5)},${ap.coords[0][1].toFixed(5)}`, ap.holes);
    }
  }
  for (const poly of surface.aprons) {
    if (poly.length < 3) continue;
    const holes = apronHoleMap.get(`${poly[0][0].toFixed(5)},${poly[0][1].toFixed(5)}`);
    const built = buildShapeFromLatLon(poly, holes, anchorMx, anchorMy, mercScale);
    if (!built) continue;
    try {
      const sGeo = new THREE.ShapeGeometry(built.shape);
      sGeo.rotateX(-Math.PI / 2);
      const nonIdx = sGeo.index ? sGeo.toNonIndexed() : sGeo;
      const pos = nonIdx.getAttribute('position');
      if (pos && pos.count >= 3) {
        for (let i = 0; i < pos.count; i++) {
          const vx = pos.getX(i);
          const vz = pos.getZ(i);
          if (Number.isFinite(vx) && Number.isFinite(vz)) {
            apronVerts.push(vx, 0, vz);
          }
        }
      }
      if (nonIdx !== sGeo) nonIdx.dispose();
      sGeo.dispose();
    } catch {
      continue;
    }

    for (let i = 0; i < built.outerXZ.length; i++) {
      const a = built.outerXZ[i];
      const b = built.outerXZ[(i + 1) % built.outerXZ.length];
      apronEdgeSegs.push(a[0], 0, a[1], b[0], 0, b[1]);
    }
  }

  for (const ap of surface.labeledAprons ?? []) {
    const label = (ap.ref || ap.name || '').trim();
    if (!label || !ap.center) continue;
    apronLabels.push({
      lat: ap.center[0],
      lon: ap.center[1],
      text: label.slice(0, 18),
      kind: 'apron',
    });
  }

  // 2. Collect True Runway Centerline Geometry First (strict hold-short & building clearance!)
  const runways = applyDisplacedThresholds(surface.icao, surface.runways);
  const runwayXZList: Array<{
    pts: Array<[number, number]>;
    halfW: number;
    brgDeg: number;
  }> = [];

  for (const rwy of runways) {
    if (rwy.coords.length < 2) continue;
    const ptsXZ = rwy.coords.map(([lat, lon]) => latLonToLocalXZ(lat, lon, anchorMx, anchorMy));
    const widthMerc = (rwy.widthM ?? 45) * mercScale;
    const halfW = widthMerc * 0.5;
    const brgDeg = computeBearingDeg(rwy.coords[0], rwy.coords[rwy.coords.length - 1]);
    runwayXZList.push({pts: ptsXZ, halfW, brgDeg});
  }

  const isInsideAnyRunway = (px: number, pz: number, extraMarginM = 8): boolean => {
    const margin = extraMarginM * mercScale;
    for (const rwy of runwayXZList) {
      for (let i = 0; i < rwy.pts.length - 1; i++) {
        const {perp, frac} = pointToSegDistXZ(
          px,
          pz,
          rwy.pts[i][0],
          rwy.pts[i][1],
          rwy.pts[i + 1][0],
          rwy.pts[i + 1][1],
        );
        if (frac >= -0.02 && frac <= 1.02 && perp < rwy.halfW + margin) {
          return true;
        }
      }
    }
    return false;
  };

  // Helper: architectural wall glazing curtain-band for extruded terminal contours
  const appendWallGlazingXZ = (
    outerXZ: Array<[number, number]>,
    yBotM: number,
    yTopM: number,
  ) => {
    if (outerXZ.length < 3) return;
    const y0 = yBotM * mercScale;
    const y1 = yTopM * mercScale;
    const outset = 0.28 * mercScale;
    const minSegLen = 8 * mercScale;
    // Compute signed area to orient outward normal cleanly
    let area2 = 0;
    for (let i = 0; i < outerXZ.length; i++) {
      const a = outerXZ[i];
      const b = outerXZ[(i + 1) % outerXZ.length];
      area2 += a[0] * b[1] - b[0] * a[1];
    }
    const cwSign = area2 >= 0 ? -1 : 1;
    for (let i = 0; i < outerXZ.length; i++) {
      const a = outerXZ[i];
      const b = outerXZ[(i + 1) % outerXZ.length];
      const dx = b[0] - a[0];
      const dz = b[1] - a[1];
      const len = Math.hypot(dx, dz);
      if (len < minSegLen) continue;
      const nx = ((-dz / len) * cwSign) * outset;
      const nz = ((dx / len) * cwSign) * outset;
      const ax = a[0] + nx;
      const az = a[1] + nz;
      const bx = b[0] + nx;
      const bz = b[1] + nz;
      terminalGlassVerts.push(
        ax, y0, az,
        bx, y0, bz,
        bx, y1, bz,
        ax, y0, az,
        bx, y1, bz,
        ax, y1, az,
      );
    }
  };

  // Helper: oriented 3D architectural box with optional glazing band & 2D footprint
  const appendOrientedBox3D = (
    cx: number,
    cz: number,
    ux: number,
    uz: number,
    rx: number,
    rz: number,
    halfLen: number,
    halfW: number,
    y0: number,
    y1: number,
    targetVerts: number[],
    edgeSegs?: number[],
    withFlatFootprint = false,
  ): Array<[number, number]> => {
    const cross = ux * rz - uz * rx;
    const rawCorners: Array<[number, number]> = [
      [cx - ux * halfLen - rx * halfW, cz - uz * halfLen - rz * halfW],
      [cx + ux * halfLen - rx * halfW, cz + uz * halfLen - rz * halfW],
      [cx + ux * halfLen + rx * halfW, cz + uz * halfLen + rz * halfW],
      [cx - ux * halfLen + rx * halfW, cz - uz * halfLen + rz * halfW],
    ];
    // Ensure consistent CCW winding in XZ (+Y top normal, outward side normals)
    const corners: Array<[number, number]> =
      cross >= 0 ? [rawCorners[0], rawCorners[3], rawCorners[2], rawCorners[1]] : rawCorners;
    const [p0, p1, p2, p3] = corners;
    // Top face (+Y)
    targetVerts.push(
      p0[0], y1, p0[1],
      p1[0], y1, p1[1],
      p2[0], y1, p2[1],
      p0[0], y1, p0[1],
      p2[0], y1, p2[1],
      p3[0], y1, p3[1],
    );
    // 4 Side faces
    for (let i = 0; i < 4; i++) {
      const a = corners[i];
      const b = corners[(i + 1) % 4];
      targetVerts.push(
        a[0], y0, a[1],
        b[0], y0, b[1],
        b[0], y1, b[1],
        a[0], y0, a[1],
        b[0], y1, b[1],
        a[0], y1, a[1],
      );
      if (edgeSegs) {
        edgeSegs.push(a[0], y1 + 0.08 * mercScale, a[1], b[0], y1 + 0.08 * mercScale, b[1]);
      }
    }
    if (withFlatFootprint) {
      appendRectXZ(cx, cz, ux, uz, rx, rz, halfLen, halfW, 0, termFlatVerts);
      for (let i = 0; i < 4; i++) {
        const a = corners[i];
        const b = corners[(i + 1) % 4];
        termFlatEdgeSegs.push(a[0], 0, a[1], b[0], 0, b[1]);
      }
    }
    return corners;
  };

  // 3. Terminals & Concourses: crisp hole-aware flat 2D footprints + 3D extruded concourses, glazing & ATC tower
  let firstTermPt: [number, number] | null = null;
  let hasPassengerTerminal = false;
  let totalTerminalAreaM2 = 0;
  for (const term of surface.terminals ?? []) {
    const built = buildShapeFromLatLon(term.coords, term.holes, anchorMx, anchorMy, mercScale);
    if (!built) continue;
    if (!firstTermPt) firstTermPt = built.outerXZ[0];

    const isHangar = term.buildingKind === 'hangar';
    const areaM2 = built.areaAbs / Math.max(0.05, mercScale * mercScale);
    totalTerminalAreaM2 += areaM2;
    if (!isHangar && areaM2 >= 650) {
      hasPassengerTerminal = true;
    }

    // Flat 2D Terminal Footprint (with interior courtyard holes preserved)
    try {
      const flatGeo = new THREE.ShapeGeometry(built.shape);
      flatGeo.rotateX(-Math.PI / 2);
      const flatNonIdx = flatGeo.index ? flatGeo.toNonIndexed() : flatGeo;
      const fPos = flatNonIdx.getAttribute('position');
      if (fPos && fPos.count >= 3) {
        for (let i = 0; i < fPos.count; i++) {
          const fx = fPos.getX(i);
          const fz = fPos.getZ(i);
          if (Number.isFinite(fx) && Number.isFinite(fz)) {
            termFlatVerts.push(fx, 0, fz);
          }
        }
      }
      if (flatNonIdx !== flatGeo) flatNonIdx.dispose();
      flatGeo.dispose();
    } catch {
      // ignore invalid flat footprint triangulation
    }

    for (let i = 0; i < built.outerXZ.length; i++) {
      const a = built.outerXZ[i];
      const b = built.outerXZ[(i + 1) % built.outerXZ.length];
      termFlatEdgeSegs.push(a[0], 0, a[1], b[0], 0, b[1]);
    }
    for (const hole of term.holes ?? []) {
      const holeXZ = hole.map(([lat, lon]) => latLonToLocalXZ(lat, lon, anchorMx, anchorMy));
      for (let i = 0; i < holeXZ.length; i++) {
        const a = holeXZ[i];
        const b = holeXZ[(i + 1) % holeXZ.length];
        termFlatEdgeSegs.push(a[0], 0, a[1], b[0], 0, b[1]);
      }
    }

    // 3D Extruded Terminal / Concourse / Hangar Building (height scaled by building kind)
    const heightM = isHangar ? 10.2 : term.buildingKind === 'concourse' ? 14.2 : 17.0;
    try {
      const ext = new THREE.ExtrudeGeometry(built.shape, {
        depth: heightM * mercScale,
        bevelEnabled: false,
      });
      ext.rotateX(-Math.PI / 2);
      const nonIdx = ext.index ? ext.toNonIndexed() : ext;
      const pos = nonIdx.getAttribute('position');
      if (pos && pos.count >= 3) {
        for (let i = 0; i < pos.count; i++) {
          const px = pos.getX(i);
          const py = pos.getY(i) + 0.15;
          const pz = pos.getZ(i);
          if (Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz)) {
            terminal3DVerts.push(px, py, pz);
          }
        }
      }
      if (nonIdx !== ext) nonIdx.dispose();
      ext.dispose();
    } catch {
      // Fallback rectangular footprint extrusion when OSM polygon self-intersects
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const p of built.outerXZ) {
        if (p[0] < minX) minX = p[0];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] < minZ) minZ = p[1];
        if (p[1] > maxZ) maxZ = p[1];
      }
      if (Number.isFinite(minX) && maxX - minX > 4 * mercScale && maxZ - minZ > 4 * mercScale) {
        appendOrientedBox3D(
          (minX + maxX) * 0.5,
          (minZ + maxZ) * 0.5,
          1,
          0,
          0,
          1,
          (maxX - minX) * 0.46,
          (maxZ - minZ) * 0.46,
          0.15,
          heightM * mercScale,
          terminal3DVerts,
          terminal3DEdgeSegs,
          false,
        );
      }
    }

    for (let i = 0; i < built.outerXZ.length; i++) {
      const a = built.outerXZ[i];
      const b = built.outerXZ[(i + 1) % built.outerXZ.length];
      terminal3DEdgeSegs.push(a[0], (heightM + 0.25) * mercScale, a[1], b[0], (heightM + 0.25) * mercScale, b[1]);
    }

    // Architectural glass curtain-wall band & rooftop penthouse on passenger terminals/concourses
    const centerXZ: [number, number] = term.center
      ? latLonToLocalXZ(term.center[0], term.center[1], anchorMx, anchorMy)
      : (() => {
          let sx = 0;
          let sz = 0;
          for (const p of built.outerXZ) {
            sx += p[0];
            sz += p[1];
          }
          return [sx / built.outerXZ.length, sz / built.outerXZ.length] as [number, number];
        })();

    if (!isHangar) {
      appendWallGlazingXZ(built.outerXZ, heightM * 0.28, heightM * 0.84);
      if (built.areaAbs > 2200 * mercScale * mercScale) {
        const edge0 = built.outerXZ[0];
        const edge1 = built.outerXZ[1 % built.outerXZ.length];
        const elen = Math.hypot(edge1[0] - edge0[0], edge1[1] - edge0[1]) || 1;
        const eux = (edge1[0] - edge0[0]) / elen;
        const euz = (edge1[1] - edge0[1]) / elen;
        appendOrientedBox3D(
          centerXZ[0],
          centerXZ[1],
          eux,
          euz,
          -euz,
          eux,
          12 * mercScale,
          7 * mercScale,
          heightM * mercScale,
          (heightM + 3.2) * mercScale,
          terminalRoofVerts,
          terminal3DEdgeSegs,
          false,
        );
      }
    }

    terminalContours.push({
      centerXZ,
      outerXZ: built.outerXZ,
      isHangar,
    });

    const tLabel = (term.name || term.ref || '').trim();
    if (tLabel && term.center) {
      apronLabels.push({
        lat: term.center[0],
        lon: term.center[1],
        text: tLabel.slice(0, 18),
        kind: 'terminal',
      });
    }
  }

  for (const gate of surface.gates ?? []) {
    if (!gate.ref) continue;
    apronLabels.push({
      lat: gate.lat,
      lon: gate.lon,
      text: gate.ref.slice(0, 8),
      kind: 'gate',
    });
  }

  // Procedural Runway-Safe Terminal Complex when OSM lacks a full passenger terminal (e.g. empty or hangars-only)
  let proceduralAirsideRef: {
    cx: number;
    cz: number;
    ux: number;
    uz: number;
    airX: number;
    airZ: number;
  } | null = null;

  const isNearExistingBuilding = (px: number, pz: number, clearM = 75): boolean => {
    const clear = clearM * mercScale;
    for (const tc of terminalContours) {
      if (Math.hypot(tc.centerXZ[0] - px, tc.centerXZ[1] - pz) < clear) return true;
    }
    return false;
  };

  if ((!hasPassengerTerminal || totalTerminalAreaM2 < 750) && runwayXZList.length > 0) {
    // Choose longest runway as alignment axis
    let bestRwy = runwayXZList[0] ?? null;
    let bestRwyLen = 0;
    for (const r of runwayXZList) {
      let l = 0;
      for (let i = 0; i < r.pts.length - 1; i++) {
        l += Math.hypot(r.pts[i + 1][0] - r.pts[i][0], r.pts[i + 1][1] - r.pts[i][1]);
      }
      if (l > bestRwyLen) {
        bestRwyLen = l;
        bestRwy = r;
      }
    }

    let rMidX = 0;
    let rMidZ = 0;
    let ux = 1;
    let uz = 0;
    let basePerpM = 185;
    if (bestRwy && bestRwy.pts.length >= 2) {
      const p0 = bestRwy.pts[0];
      const p1 = bestRwy.pts[bestRwy.pts.length - 1];
      rMidX = (p0[0] + p1[0]) * 0.5;
      rMidZ = (p0[1] + p1[1]) * 0.5;
      const dLen = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) || 1;
      ux = (p1[0] - p0[0]) / dLen;
      uz = (p1[1] - p0[1]) / dLen;
      basePerpM = bestRwy.halfW / mercScale + 170;
    }
    const rx = -uz;
    const rz = ux;

    // Pick closest runway-clear candidate beside the primary runway (avoiding existing OSM hangars too)
    type CandidateSlot = {cx: number; cz: number; sgn: number; score: number};
    const chosen: {best: CandidateSlot | null} = {best: null};
    const alongOffsetsM = [0, -180, 180, -340, 340];
    const perpOffsetsM = [basePerpM, basePerpM + 55, basePerpM + 115, basePerpM + 180];
    for (const pOff of perpOffsetsM) {
      for (const aOff of alongOffsetsM) {
        for (const sgn of [-1, 1]) {
          const cx = rMidX + ux * (aOff * mercScale) + rx * (sgn * pOff * mercScale);
          const cz = rMidZ + uz * (aOff * mercScale) + rz * (sgn * pOff * mercScale);
          if (isInsideAnyRunway(cx, cz, 85) || isNearExistingBuilding(cx, cz, 75)) continue;
          const safeFootprint =
            !isInsideAnyRunway(cx - ux * 95 * mercScale - rx * 28 * mercScale, cz - uz * 95 * mercScale - rz * 28 * mercScale, 40) &&
            !isInsideAnyRunway(cx + ux * 95 * mercScale - rx * 28 * mercScale, cz + uz * 95 * mercScale - rz * 28 * mercScale, 40) &&
            !isInsideAnyRunway(cx - ux * 95 * mercScale + rx * 28 * mercScale, cz - uz * 95 * mercScale + rz * 28 * mercScale, 40) &&
            !isInsideAnyRunway(cx + ux * 95 * mercScale + rx * 28 * mercScale, cz + uz * 95 * mercScale + rz * 28 * mercScale, 40);
          if (!safeFootprint) continue;
          const score = Math.hypot(cx, cz);
          if (!chosen.best || score < chosen.best.score) {
            chosen.best = {cx, cz, sgn, score};
          }
        }
      }
      if (chosen.best) break;
    }

    const tcX = chosen.best ? chosen.best.cx : rMidX + rx * (210 * mercScale);
    const tcZ = chosen.best ? chosen.best.cz : rMidZ + rz * (210 * mercScale);
    const toRwyDot = (rMidX - tcX) * rx + (rMidZ - tcZ) * rz;
    const airSgn = toRwyDot >= 0 ? 1 : -1;
    const airX = rx * airSgn;
    const airZ = rz * airSgn;

    proceduralAirsideRef = {cx: tcX, cz: tcZ, ux, uz, airX, airZ};
    if (!firstTermPt) firstTermPt = [tcX, tcZ];

    // Main terminal hall (190m x 42m x 16m) + glazing + rooftop skylight atrium
    const mainHall = appendOrientedBox3D(
      tcX,
      tcZ,
      ux,
      uz,
      airX,
      airZ,
      95 * mercScale,
      21 * mercScale,
      0.15,
      16 * mercScale,
      terminal3DVerts,
      terminal3DEdgeSegs,
      true,
    );
    appendWallGlazingXZ(mainHall, 4.2, 13.4);

    // Central raised check-in atrium + skylight roof (74m x 48m x 21m)
    const atrium = appendOrientedBox3D(
      tcX,
      tcZ,
      ux,
      uz,
      airX,
      airZ,
      37 * mercScale,
      24 * mercScale,
      15.8 * mercScale,
      21.4 * mercScale,
      terminalRoofVerts,
      terminal3DEdgeSegs,
      false,
    );
    appendWallGlazingXZ(atrium, 16.4, 20.6);

    // Airside concourse pier projecting toward apron (148m x 22m x 13.5m)
    const pierOffsetM = 28;
    const pierX = tcX + airX * (pierOffsetM * mercScale);
    const pierZ = tcZ + airZ * (pierOffsetM * mercScale);
    const pier = appendOrientedBox3D(
      pierX,
      pierZ,
      ux,
      uz,
      airX,
      airZ,
      74 * mercScale,
      11 * mercScale,
      0.15,
      13.5 * mercScale,
      terminal3DVerts,
      terminal3DEdgeSegs,
      true,
    );
    appendWallGlazingXZ(pier, 3.6, 11.4);

    // Rooftop HVAC & architectural crown on concourse pier
    appendOrientedBox3D(
      pierX,
      pierZ,
      ux,
      uz,
      airX,
      airZ,
      58 * mercScale,
      5.5 * mercScale,
      13.4 * mercScale,
      15.4 * mercScale,
      terminalRoofVerts,
      terminal3DEdgeSegs,
      false,
    );

    terminalContours.push(
      {centerXZ: [tcX, tcZ], outerXZ: mainHall, isHangar: false},
      {centerXZ: [pierX, pierZ], outerXZ: pier, isHangar: false},
    );

    // Synthesize concrete apron pad beneath terminal & airside stands if OSM lacked aprons
    if (apronVerts.length === 0) {
      const apCenterX = tcX + airX * (48 * mercScale);
      const apCenterZ = tcZ + airZ * (48 * mercScale);
      if (!isInsideAnyRunway(apCenterX, apCenterZ, 55)) {
        const apHalfL = 135 * mercScale;
        const apHalfW = 58 * mercScale;
        appendRectXZ(apCenterX, apCenterZ, ux, uz, airX, airZ, apHalfL, apHalfW, 0, apronVerts);
        const apCorners: Array<[number, number]> = [
          [apCenterX - ux * apHalfL - airX * apHalfW, apCenterZ - uz * apHalfL - airZ * apHalfW],
          [apCenterX + ux * apHalfL - airX * apHalfW, apCenterZ + uz * apHalfL - airZ * apHalfW],
          [apCenterX + ux * apHalfL + airX * apHalfW, apCenterZ + uz * apHalfL + airZ * apHalfW],
          [apCenterX - ux * apHalfL + airX * apHalfW, apCenterZ - uz * apHalfL + airZ * apHalfW],
        ];
        for (let i = 0; i < 4; i++) {
          const a = apCorners[i];
          const b = apCorners[(i + 1) % 4];
          apronEdgeSegs.push(a[0], 0, a[1], b[0], 0, b[1]);
        }
      }
    }

    // Two flanking maintenance/cargo hangars where clear of runways
    for (const side of [-1, 1]) {
      const hx = tcX + ux * (side * 155 * mercScale) - airX * (8 * mercScale);
      const hz = tcZ + uz * (side * 155 * mercScale) - airZ * (8 * mercScale);
      if (!isInsideAnyRunway(hx, hz, 55)) {
        const hBox = appendOrientedBox3D(
          hx,
          hz,
          ux,
          uz,
          airX,
          airZ,
          28 * mercScale,
          20 * mercScale,
          0.15,
          10.5 * mercScale,
          terminal3DVerts,
          terminal3DEdgeSegs,
          true,
        );
        appendOrientedBox3D(
          hx,
          hz,
          ux,
          uz,
          airX,
          airZ,
          24 * mercScale,
          13 * mercScale,
          10.4 * mercScale,
          12.4 * mercScale,
          terminalRoofVerts,
          terminal3DEdgeSegs,
          false,
        );
        terminalContours.push({centerXZ: [hx, hz], outerXZ: hBox, isHangar: true});
      }
    }
  }

  // Build Procedural 3D ATC Control Tower + ASR Radar Antenna outside any runway strip
  const towerAnchor = firstTermPt ?? [0, 0];
  let towerX = towerAnchor[0] + 65 * mercScale;
  let towerZ = towerAnchor[1] - 65 * mercScale;
  const towerCandidates: Array<[number, number]> = [
    [65, -65],
    [-65, -65],
    [65, 65],
    [-65, 65],
    [115, -90],
    [-115, -90],
    [115, 90],
    [-115, 90],
    [180, 0],
    [-180, 0],
    [0, 180],
    [0, -180],
  ];
  for (const [ox, oz] of towerCandidates) {
    const candX = towerAnchor[0] + ox * mercScale;
    const candZ = towerAnchor[1] + oz * mercScale;
    if (!isInsideAnyRunway(candX, candZ, 62)) {
      towerX = candX;
      towerZ = candZ;
      break;
    }
  }
  const shaftGeo = new THREE.CylinderGeometry(5.5 * mercScale, 7.5 * mercScale, 54 * mercScale, 12);
  const shaftMat = new THREE.MeshStandardMaterial({color: '#64748B', roughness: 0.55, metalness: 0.25});
  const shaft = new THREE.Mesh(shaftGeo, shaftMat);
  shaft.position.set(towerX, 27 * mercScale, towerZ);
  shaft.castShadow = true;
  shaft.receiveShadow = true;
  const cabGeo = new THREE.CylinderGeometry(12.5 * mercScale, 8 * mercScale, 11 * mercScale, 8);
  const cabMat = new THREE.MeshStandardMaterial({color: '#0EA5E9', roughness: 0.12, metalness: 0.4});
  const cab = new THREE.Mesh(cabGeo, cabMat);
  cab.position.set(towerX, 58 * mercScale, towerZ);
  cab.castShadow = true;
  const capGeo = new THREE.CylinderGeometry(3 * mercScale, 13 * mercScale, 4.5 * mercScale, 8);
  const capMat = new THREE.MeshStandardMaterial({color: '#1E293B', roughness: 0.5, metalness: 0.3});
  const cap = new THREE.Mesh(capGeo, capMat);
  cap.position.set(towerX, 65.5 * mercScale, towerZ);
  cap.castShadow = true;
  const beaconGeo = new THREE.SphereGeometry(2.2 * mercScale, 8, 8);
  const beaconMat = new THREE.MeshBasicMaterial({color: '#EF4444'});
  const beacon = new THREE.Mesh(beaconGeo, beaconMat);
  beacon.position.set(towerX, 69 * mercScale, towerZ);
  const asrMastGeo = new THREE.CylinderGeometry(1.1 * mercScale, 1.5 * mercScale, 18 * mercScale, 8);
  const asrMast = new THREE.Mesh(asrMastGeo, shaftMat);
  asrMast.position.set(towerX + 26 * mercScale, 9 * mercScale, towerZ + 14 * mercScale);
  asrMast.castShadow = true;
  const asrDishGeo = new THREE.BoxGeometry(7.2 * mercScale, 2.8 * mercScale, 1.4 * mercScale);
  const asrDishMat = new THREE.MeshStandardMaterial({color: '#F8FAFC', roughness: 0.35, metalness: 0.65});
  const asrDish = new THREE.Mesh(asrDishGeo, asrDishMat);
  asrDish.position.set(towerX + 26 * mercScale, 19.2 * mercScale, towerZ + 14 * mercScale);
  asrDish.castShadow = true;
  terminal3DGroup.add(shaft, cab, cap, beacon, asrMast, asrDish);
  disposables.push(shaftGeo, shaftMat, cabGeo, cabMat, capGeo, capMat, beaconGeo, beaconMat, asrMastGeo, asrDishGeo, asrDishMat);

  // 4. Merged Seamless Flightdeck Taxiways + Taxilanes (Round Joint Caps + Bold Opaque Borders!)
  let rawTaxiways = surface.taxiways;
  if (rawTaxiways.length === 0 && runwayXZList.length > 0) {
    // Synthesize parallel & exit taxiways for catalog-only / partial airfields so they render complete
    const priRwy = runwayXZList[0];
    const pA = priRwy.pts[0];
    const pB = priRwy.pts[priRwy.pts.length - 1];
    const dx = pB[0] - pA[0];
    const dz = pB[1] - pA[1];
    const len = Math.hypot(dx, dz) || 1;
    const ux = dx / len;
    const uz = dz / len;
    const rx = -uz;
    const rz = ux;
    const rMidX = (pA[0] + pB[0]) * 0.5;
    const rMidZ = (pA[1] + pB[1]) * 0.5;
    const refAnchor = proceduralAirsideRef
      ? ([proceduralAirsideRef.cx, proceduralAirsideRef.cz] as [number, number])
      : firstTermPt ?? [rMidX + rx * (140 * mercScale), rMidZ + rz * (140 * mercScale)];
    const sideDot = (refAnchor[0] - rMidX) * rx + (refAnchor[1] - rMidZ) * rz;
    const sgn = sideDot >= 0 ? 1 : -1;
    const paraOff = priRwy.halfW + 96 * mercScale;
    const toLatLon = (x: number, z: number): [number, number] => [
      myToLat(anchorMy + z / MERCATOR_WORLD_M),
      mxToLon(anchorMx + x / MERCATOR_WORLD_M),
    ];
    const synthList: TaxiwaySegment[] = [
      {
        id: 'gpu-para-a',
        kind: 'taxiway',
        ref: 'A',
        widthM: 22,
        coords: [
          toLatLon(pA[0] + rx * (sgn * paraOff), pA[1] + rz * (sgn * paraOff)),
          toLatLon(pB[0] + rx * (sgn * paraOff), pB[1] + rz * (sgn * paraOff)),
        ],
      },
    ];
    for (const [idx, frac] of [0.06, 0.34, 0.66, 0.94].entries()) {
      const cx = pA[0] + dx * frac;
      const cz = pA[1] + dz * frac;
      const ex = cx + rx * (sgn * paraOff);
      const ez = cz + rz * (sgn * paraOff);
      if (isInsideAnyRunway(ex, ez, 24)) continue;
      synthList.push({
        id: `gpu-exit-${idx}`,
        kind: 'taxiway',
        ref: `A${idx + 1}`,
        widthM: 20,
        coords: [toLatLon(cx, cz), toLatLon(ex, ez)],
      });
    }
    rawTaxiways = synthList;
  }

  const mergedTwys = mergeTaxiwaySegments(rawTaxiways);
  const placedTwyLabels: Array<{ref: string; x: number; z: number}> = [];

  for (const twy of mergedTwys) {
    if (twy.coords.length < 2) continue;
    const isLane = twy.kind === 'taxilane';
    const wMerc = (twy.widthM ?? (isLane ? 13 : 22)) * mercScale;
    const ptsXZ = twy.coords.map(([lat, lon]) => latLonToLocalXZ(lat, lon, anchorMx, anchorMy));

    // Bold Opaque Amber Outline Border + Asphalt Deck + Yellow Centerline (NO sharp miter spikes!)
    appendSmoothTaxiRibbonXZ(ptsXZ, wMerc * 0.68, 0, twyHaloVerts, true);
    appendSmoothTaxiRibbonXZ(ptsXZ, wMerc * 0.45, 0, twyDeckVerts, true);
    appendSmoothTaxiRibbonXZ(ptsXZ, Math.max(0.55 * mercScale, wMerc * 0.055), 0, twyLineVerts, true);

    for (let i = 0; i < ptsXZ.length - 1; i++) {
      const a = ptsXZ[i];
      const b = ptsXZ[i + 1];
      twyThinLineSegs.push(a[0], 0, a[1], b[0], 0, b[1]);
    }

    // Deduplicated Taxiway Ref Labels (`A`, `B`, `K`...)
    const cleanRef = (twy.ref || '').trim();
    if (!isLane && cleanRef && cleanRef.length <= 6) {
      const midIdx = Math.floor(twy.coords.length / 2);
      const midLL = twy.coords[midIdx];
      const [lx, lz] = ptsXZ[midIdx];
      const minSpacing = 125 * mercScale;
      const tooClose = placedTwyLabels.some(
        (p) => Math.hypot(p.x - lx, p.z - lz) < (p.ref === cleanRef ? minSpacing * 1.4 : 42 * mercScale),
      );
      if (!tooClose && !isInsideAnyRunway(lx, lz, 4)) {
        placedTwyLabels.push({ref: cleanRef, x: lx, z: lz});
        taxiwayLabels.push({
          lat: midLL[0],
          lon: midLL[1],
          text: cleanRef,
          kind: 'taxiway',
        });
      }
    }

    // Taxiway Green Centerline & Blue Edge Lights (uniform arc-length spacing + deduplicated!) + Hold-Short Red Stop Bars
    const clStepM = isLane ? 46 : 38;
    const edgeStepM = 46;
    let nextClDistM = 12;
    let nextEdgeDistM = 14;
    let clCount = 0;
    let edgeCount = 0;
    let cumDistM = 0;

    for (let i = 0; i < ptsXZ.length - 1; i++) {
      const a = ptsXZ[i];
      const b = ptsXZ[i + 1];
      const dx = b[0] - a[0];
      const dz = b[1] - a[1];
      const segMercLen = Math.hypot(dx, dz);
      if (segMercLen < 0.8) continue;
      const ux = dx / segMercLen;
      const uz = dz / segMercLen;
      const rx = -uz;
      const rz = ux;
      const segRealLen = segMercLen / mercScale;
      const twyBrg = computeBearingDeg(twy.coords[i], twy.coords[i + 1]);

      const segEndDistM = cumDistM + segRealLen;
      while (nextClDistM <= segEndDistM) {
        const localFrac = (nextClDistM - cumDistM) / segRealLen;
        const px = a[0] + dx * localFrac;
        const pz = a[1] + dz * localFrac;
        const tier = clCount % 3 === 0 ? 5 : clCount % 2 === 0 ? 3 : 1;
        clCount++;
        if (!isInsideAnyRunway(px, pz, 2)) {
          pushLight(px, pz, [0.15, 1.0, 0.45], isLane ? 13.6 : 12.2, tier, 1, 0, 34);
        }
        nextClDistM += clStepM;
      }

      if (!isLane) {
        while (nextEdgeDistM <= segEndDistM) {
          const localFrac = (nextEdgeDistM - cumDistM) / segRealLen;
          const px = a[0] + dx * localFrac;
          const pz = a[1] + dz * localFrac;
          const tier = edgeCount % 3 === 0 ? 5 : edgeCount % 2 === 0 ? 3 : 1;
          edgeCount++;
          if (!isInsideAnyRunway(px, pz, 6)) {
            const edgeOffset = wMerc * 0.48;
            pushLight(px + rx * edgeOffset, pz + rz * edgeOffset, [0.18, 0.72, 1.0], 12.8, tier, 2, 0, 38);
            pushLight(px - rx * edgeOffset, pz - rz * edgeOffset, [0.18, 0.72, 1.0], 12.8, tier, 2, 0, 38);
          }
          nextEdgeDistM += edgeStepM;
        }
      }

      cumDistM = segEndDistM;

      // Hold-short red stop bar ONLY where taxiway meets runway at >=22 deg angle AND outside runway
      if (!isLane) {
        for (const ptIdx of [i, i + 1]) {
          const pt = ptsXZ[ptIdx];
          if (isInsideAnyRunway(pt[0], pt[1], 10)) continue;
          const barCell = `${Math.round(pt[0] / (28 * mercScale))}|${Math.round(pt[1] / (28 * mercScale))}`;
          if (stopBarSeen.has(barCell)) continue;

          for (const rwy of runwayXZList) {
            const angDiff = Math.abs((((twyBrg - rwy.brgDeg) % 180) + 180) % 180);
            const crossAngle = Math.min(angDiff, 180 - angDiff);
            if (crossAngle < 22) continue;
            let nearRwy = false;
            for (let r = 0; r < rwy.pts.length - 1; r++) {
              const {perp, frac} = pointToSegDistXZ(
                pt[0],
                pt[1],
                rwy.pts[r][0],
                rwy.pts[r][1],
                rwy.pts[r + 1][0],
                rwy.pts[r + 1][1],
              );
              const distFromEdge = perp - rwy.halfW;
              if (frac >= -0.02 && frac <= 1.02 && distFromEdge >= 10 * mercScale && distFromEdge <= 38 * mercScale) {
                nearRwy = true;
                break;
              }
            }
            if (nearRwy) {
              stopBarSeen.add(barCell);
              const spanW = wMerc * 0.44;
              for (const sFrac of [-0.9, -0.45, 0, 0.45, 0.9]) {
                pushLight(
                  pt[0] + rx * spanW * sFrac,
                  pt[1] + rz * spanW * sFrac,
                  [1.0, 0.22, 0.22],
                  12.8,
                  4,
                  3,
                );
              }
              pushLight(pt[0] + rx * (spanW + 2.5 * mercScale), pt[1] + rz * (spanW + 2.5 * mercScale), [1.0, 0.78, 0.08], 13.0, 4, 4, 0);
              pushLight(pt[0] - rx * (spanW + 2.5 * mercScale), pt[1] - rz * (spanW + 2.5 * mercScale), [1.0, 0.78, 0.08], 13.0, 4, 4, 1);
              break;
            }
          }
        }
      }
    }
  }

  // Stand lead-in golden taxilines + holding position hold-short bars
  for (const st of surface.stands ?? []) {
    if (!st.coords || st.coords.length < 2) continue;
    const ptsXZ = st.coords.map(([lat, lon]) => latLonToLocalXZ(lat, lon, anchorMx, anchorMy));
    appendSmoothTaxiRibbonXZ(ptsXZ, 1.05 * mercScale, 0, twyLineVerts, false);
  }
  for (const hp of surface.holdingPositions ?? []) {
    if (hp.coords && hp.coords.length >= 2) {
      const ptsXZ = hp.coords.map(([lat, lon]) => latLonToLocalXZ(lat, lon, anchorMx, anchorMy));
      appendSmoothTaxiRibbonXZ(ptsXZ, 0.9 * mercScale, 0, rwyDispArrowVerts, false);
    }
  }

  // 5. Complete True-Scale Runways (Exact Polyline Alignment, Blast Pads, Displaced Thresholds, Piano Keys, Numbers, TDZ, Aiming Point, Edge Stripes, RCL, TDZL, PAPI, ALSF-II, SFO Green)
  for (const rwy of runways) {
    if (rwy.coords.length < 2) continue;
    const ptsXZ = rwy.coords.map(([lat, lon]) => latLonToLocalXZ(lat, lon, anchorMx, anchorMy));
    const cumArc = polyArcLengthsXZ(ptsXZ);
    const totalMercLen = cumArc[cumArc.length - 1];
    if (totalMercLen < 120) continue;

    const pA = ptsXZ[0];
    const pB = ptsXZ[ptsXZ.length - 1];
    const startSample = samplePolylineXZ(ptsXZ, cumArc, 0);
    const endSample = samplePolylineXZ(ptsXZ, cumArc, totalMercLen);
    const rwyW = (rwy.widthM ?? 45) * mercScale;
    const halfW = rwyW * 0.5;
    const realLenM = totalMercLen / mercScale;

    // Pavement & shoulder (true geographic polyline)
    appendSmoothTaxiRibbonXZ(ptsXZ, halfW + 7 * mercScale, 0, rwyShoulderVerts, false);
    appendSmoothTaxiRibbonXZ(ptsXZ, halfW, 0, rwyDeckVerts, false);

    // Blast Pads / Stopways (65m behind each end tangent with yellow chevron stripes)
    const blastLen = 65 * mercScale;
    for (const endSpec of [
      {pt: pA, outX: -startSample.ux, outZ: -startSample.uz},
      {pt: pB, outX: endSample.ux, outZ: endSample.uz},
    ]) {
      const eRx = -endSpec.outZ;
      const eRz = endSpec.outX;
      const bx = endSpec.pt[0] + endSpec.outX * (blastLen * 0.5);
      const bz = endSpec.pt[1] + endSpec.outZ * (blastLen * 0.5);
      appendRectXZ(bx, bz, endSpec.outX, endSpec.outZ, eRx, eRz, blastLen * 0.5, halfW * 0.94, 0, rwyBlastPadVerts);
      for (const frac of [0.28, 0.65]) {
        const cx = endSpec.pt[0] + endSpec.outX * (blastLen * frac);
        const cz = endSpec.pt[1] + endSpec.outZ * (blastLen * frac);
        for (const sgn of [-1, 1]) {
          const cux = endSpec.outX * 0.72 + eRx * sgn * 0.68;
          const cuz = endSpec.outZ * 0.72 + eRz * sgn * 0.68;
          const crx = -cuz;
          const crz = cux;
          appendRectXZ(
            cx + eRx * sgn * (halfW * 0.36),
            cz + eRz * sgn * (halfW * 0.36),
            cux,
            cuz,
            crx,
            crz,
            halfW * 0.42,
            1.15 * mercScale,
            0,
            rwyDispArrowVerts,
          );
        }
      }
    }

    // Runway Edge Stripes along exact polyline segments
    const edgeStripeHalfW = Math.max(0.75 * mercScale, rwyW * 0.022);
    for (let si = 0; si < ptsXZ.length - 1; si++) {
      const sa = ptsXZ[si];
      const sb = ptsXZ[si + 1];
      const sdx = sb[0] - sa[0];
      const sdz = sb[1] - sa[1];
      const slen = Math.hypot(sdx, sdz);
      if (slen < 1) continue;
      const sux = sdx / slen;
      const suz = sdz / slen;
      const srx = -suz;
      const srz = sux;
      for (const side of [-1, 1]) {
        appendRectXZ(
          sa[0] + sux * (slen * 0.5) + srx * (halfW * 0.92 * side),
          sa[1] + suz * (slen * 0.5) + srz * (halfW * 0.92 * side),
          sux,
          suz,
          srx,
          srz,
          slen * 0.5,
          edgeStripeHalfW,
          0,
          rwyWhiteMarkVerts,
        );
      }
    }

    const dispA = Math.min(realLenM * 0.34, Math.max(0, rwy.dispStartM ?? 0)) * mercScale;
    const dispB = Math.min(realLenM * 0.34, Math.max(0, rwy.dispEndM ?? 0)) * mercScale;

    // Displaced threshold lead-in arrows & transverse white threshold bar
    const drawDisplacedEnd = (fromStart: boolean, dispMerc: number) => {
      if (dispMerc < 15 * mercScale) return;
      const barDist = fromStart ? dispMerc : totalMercLen - dispMerc;
      const barSample = samplePolylineXZ(ptsXZ, cumArc, barDist);
      const inUx = fromStart ? barSample.ux : -barSample.ux;
      const inUz = fromStart ? barSample.uz : -barSample.uz;
      const bRx = -inUz;
      const bRz = inUx;
      appendRectXZ(barSample.x, barSample.z, inUx, inUz, bRx, bRz, 1.9 * mercScale, halfW * 0.92, 0, rwyWhiteMarkVerts);

      const steps = Math.max(1, Math.min(8, Math.floor(dispMerc / (45 * mercScale))));
      for (let k = 0; k < steps; k++) {
        const dLocal = (k + 0.5) * (dispMerc / steps);
        const s = samplePolylineXZ(ptsXZ, cumArc, fromStart ? dLocal : totalMercLen - dLocal);
        const aux = fromStart ? s.ux : -s.ux;
        const auz = fromStart ? s.uz : -s.uz;
        appendRectXZ(s.x, s.z, aux, auz, -auz, aux, 10 * mercScale, 1.45 * mercScale, 0, rwyDispArrowVerts);
      }
      const edgeSteps = Math.max(2, Math.floor(dispMerc / (45 * mercScale)));
      for (let k = 0; k <= edgeSteps; k++) {
        const dLocal = (k / edgeSteps) * dispMerc;
        const s = samplePolylineXZ(ptsXZ, cumArc, fromStart ? dLocal : totalMercLen - dLocal);
        const srx = -s.uz;
        const srz = s.ux;
        pushLight(s.x + srx * (halfW * 1.03), s.z + srz * (halfW * 1.03), [0.95, 0.24, 0.24], 12.8, 3, 0);
        pushLight(s.x - srx * (halfW * 1.03), s.z - srz * (halfW * 1.03), [0.95, 0.24, 0.24], 12.8, 3, 0);
      }
    };

    drawDisplacedEnd(true, dispA);
    drawDisplacedEnd(false, dispB);

    // Centerline white dashes strictly between displaced thresholds following runway polyline
    const usableStart = dispA + 95 * mercScale;
    const usableEnd = totalMercLen - dispB - 95 * mercScale;
    const dashStep = 54 * mercScale;
    for (let d = usableStart; d < usableEnd; d += dashStep) {
      const ds = samplePolylineXZ(ptsXZ, cumArc, d + 14 * mercScale);
      appendRectXZ(ds.x, ds.z, ds.ux, ds.uz, -ds.uz, ds.ux, 14 * mercScale, 1.1 * mercScale, 0, rwyWhiteMarkVerts);
    }

    // Piano keys + Runway Designator + Aiming Point + Full TDZ Bars + TDZL + PAPI + ALSF-II Approach per threshold
    const brg = computeBearingDeg(rwy.coords[0], rwy.coords[rwy.coords.length - 1]);
    const [aLbl, bLbl] = deriveRunwayEndLabels(rwy.ref, brg);
    const threshASample = samplePolylineXZ(ptsXZ, cumArc, dispA);
    const threshBSample = samplePolylineXZ(ptsXZ, cumArc, totalMercLen - dispB);
    const ends = [
      {
        pt: pA,
        threshX: threshASample.x,
        threshZ: threshASample.z,
        inUx: threshASample.ux,
        inUz: threshASample.uz,
        disp: dispA,
        label: aLbl,
      },
      {
        pt: pB,
        threshX: threshBSample.x,
        threshZ: threshBSample.z,
        inUx: -threshBSample.ux,
        inUz: -threshBSample.uz,
        disp: dispB,
        label: bLbl,
      },
    ];

    for (const end of ends) {
      const threshX = end.threshX;
      const threshZ = end.threshZ;
      const endRx = -end.inUz;
      const endRz = end.inUx;
      const endHdgDeg = ((Math.atan2(end.inUx, -end.inUz) * 180) / Math.PI + 360) % 360;
      runwayEndMarkers.push({
        lat: myToLat(anchorMy + threshZ / MERCATOR_WORLD_M),
        lon: mxToLon(anchorMx + threshX / MERCATOR_WORLD_M),
        ident: end.label,
        headingDeg: endHdgDeg,
      });

      // Piano Key Threshold Bars (10 crisp bars scaled inside runway width)
      const halfBars = rwyW / mercScale >= 50 ? 6 : 4;
      for (let sideIdx = -halfBars; sideIdx <= halfBars; sideIdx++) {
        if (sideIdx === 0) continue;
        const latOff = (sideIdx / (halfBars + 0.5)) * (halfW * 0.84);
        appendRectXZ(
          threshX + end.inUx * (22 * mercScale) + endRx * latOff,
          threshZ + end.inUz * (22 * mercScale) + endRz * latOff,
          end.inUx,
          end.inUz,
          endRx,
          endRz,
          15 * mercScale,
          Math.max(0.75 * mercScale, rwyW * 0.026),
          0,
          rwyWhiteMarkVerts,
        );
      }

      // Aiming point blocks (~300m past threshold)
      if (realLenM > 1400) {
        for (const sgn of [-1, 1]) {
          appendRectXZ(
            threshX + end.inUx * (300 * mercScale) + endRx * (halfW * 0.36 * sgn),
            threshZ + end.inUz * (300 * mercScale) + endRz * (halfW * 0.36 * sgn),
            end.inUx,
            end.inUz,
            endRx,
            endRz,
            24 * mercScale,
            Math.max(1.5 * mercScale, rwyW * 0.06),
            0,
            rwyWhiteMarkVerts,
          );
        }
      }

      // Touchdown Zone (TDZ) Markings + TDZL White Light Bars (150m .. 750m on precision runways)
      if (realLenM > 1900) {
        const tdzStations = [
          {distM: 150, bars: 3},
          {distM: 450, bars: 2},
          {distM: 600, bars: 2},
          {distM: 750, bars: 1},
          {distM: 900, bars: 1},
        ];
        for (const st of tdzStations) {
          if (st.distM * 2.4 > realLenM) continue;
          for (const sgn of [-1, 1]) {
            for (let b = 0; b < st.bars; b++) {
              const latOff = (halfW * 0.28 + b * (rwyW * 0.055)) * sgn;
              appendRectXZ(
                threshX + end.inUx * (st.distM * mercScale) + endRx * latOff,
                threshZ + end.inUz * (st.distM * mercScale) + endRz * latOff,
                end.inUx,
                end.inUz,
                endRx,
                endRz,
                11 * mercScale,
                Math.max(0.65 * mercScale, rwyW * 0.02),
                0,
                rwyWhiteMarkVerts,
              );
              // TDZL crisp white LED bar
              pushLight(
                threshX + end.inUx * (st.distM * mercScale) + endRx * latOff,
                threshZ + end.inUz * (st.distM * mercScale) + endRz * latOff,
                [0.95, 0.96, 1.0],
                14.2,
                4,
                0,
              );
            }
          }
        }
      }

      // High-Res Rotating Runway Designation Number aligned directly to Mercator runway tangent
      const numTex = createRunwayNumberTexture(end.label, isSfo);
      const numMat = new THREE.MeshBasicMaterial({
        map: numTex,
        transparent: true,
        depthTest: false,
        depthWrite: false,
      });
      const numSize = rwyW * 0.62;
      const numGeo = new THREE.PlaneGeometry(numSize, numSize);
      numGeo.rotateX(-Math.PI / 2);
      const numMesh = new THREE.Mesh(numGeo, numMat);
      numMesh.position.set(
        threshX + end.inUx * (62 * mercScale),
        0,
        threshZ + end.inUz * (62 * mercScale),
      );
      numMesh.rotation.y = -Math.atan2(end.inUx, -end.inUz);
      numMesh.renderOrder = -12;
      group.add(numMesh);
      disposables.push(numTex, numMat, numGeo);

      // Extended High-Visibility Approach Ladder (`|----|----|`) + ILS Extended Centerline (9000m)
      const appDist = 2800 * mercScale;
      const farDist = 9000 * mercScale;
      const outUx = -end.inUx;
      const outUz = -end.inUz;
      const appEndX = threshX + outUx * appDist;
      const appEndZ = threshZ + outUz * appDist;
      const farEndX = threshX + outUx * farDist;
      const farEndZ = threshZ + outUz * farDist;

      // Dashed / solid centerline stem & thick approach spine (`----|----|`)
      appendSmoothTaxiRibbonXZ(
        [
          [threshX, threshZ],
          [appEndX, appEndZ],
        ],
        Math.max(4.5 * mercScale, rwyW * 0.11),
        0,
        rwyApproachRailsVerts,
        false,
      );

      // Perpendicular `|` crossbar ladder rungs every 180m (wider horizon bars every 540m)
      for (let dM = 180; dM <= 2700; dM += 180) {
        const isMajorBar = dM % 540 === 0;
        const barHalfSpan = (isMajorBar ? rwyW * 0.95 : rwyW * 0.55) * Math.max(1.0, mercScale * 0.88);
        const barHalfThick = Math.max(4.2 * mercScale, isMajorBar ? 6.8 * mercScale : 4.6 * mercScale);
        const cx = threshX + outUx * (dM * mercScale);
        const cz = threshZ + outUz * (dM * mercScale);
        appendRectXZ(
          cx,
          cz,
          endRx,
          endRz,
          outUx,
          outUz,
          barHalfSpan,
          barHalfThick,
          0,
          rwyApproachRailsVerts,
        );
        rwyApproachSegs.push(
          cx - endRx * barHalfSpan,
          0,
          cz - endRz * barHalfSpan,
          cx + endRx * barHalfSpan,
          0,
          cz + endRz * barHalfSpan,
        );
      }

      // Continuous extended approach centerline spine out to 9km (plus ticks every 1000m)
      rwyApproachSegs.push(threshX, 0, threshZ, farEndX, 0, farEndZ);
      for (let kmM = 3600; kmM <= 8400; kmM += 1200) {
        const kx = threshX + outUx * (kmM * mercScale);
        const kz = threshZ + outUz * (kmM * mercScale);
        const tickHalf = rwyW * 0.65;
        rwyApproachSegs.push(
          kx - endRx * tickHalf,
          0,
          kz - endRz * tickHalf,
          kx + endRx * tickHalf,
          0,
          kz + endRz * tickHalf,
        );
      }

      // Threshold Green Lights + Runway End Red Lights + PAPI 4-Light Left Side + ALSF-II Rabbit Strobes
      for (let tIdx = -4; tIdx <= 4; tIdx++) {
        pushLight(
          threshX + endRx * (halfW * 0.22 * tIdx),
          threshZ + endRz * (halfW * 0.22 * tIdx),
          [0.24, 0.92, 0.45],
          12.6,
          4,
          0,
        );
        // Runway physical end red lights
        pushLight(
          end.pt[0] + endRx * (halfW * 0.22 * tIdx),
          end.pt[1] + endRz * (halfW * 0.22 * tIdx),
          [0.95, 0.22, 0.22],
          13.0,
          4,
          0,
        );
      }
      for (let p = 0; p < 4; p++) {
        const pCol: [number, number, number] = p < 2 ? [0.95, 0.22, 0.22] : [0.96, 0.96, 0.96];
        pushLight(
          threshX + end.inUx * (310 * mercScale) - endRx * (halfW + (16 + p * 7) * mercScale),
          threshZ + end.inUz * (310 * mercScale) - endRz * (halfW + (16 + p * 7) * mercScale),
          pCol,
          13.6,
          5,
          5,
        );
      }
      for (let s = 0; s < 10; s++) {
        const d = (80 + s * 65) * mercScale;
        pushLight(
          threshX + outUx * d,
          threshZ + outUz * d,
          [0.96, 0.96, 0.98],
          12.8,
          5,
          6,
          (9 - s) / 10,
        );
      }
    }

    // High-Intensity Runway Edge Lights + Centerline RCL Lights following exact polyline
    const rwyEdgeSteps = Math.max(8, Math.floor(realLenM / 68));
    for (let k = 0; k <= rwyEdgeSteps; k++) {
      const distFromA = (k / rwyEdgeSteps) * totalMercLen;
      if (distFromA < dispA || distFromA > totalMercLen - dispB) continue;
      const s = samplePolylineXZ(ptsXZ, cumArc, distFromA);
      const srx = -s.uz;
      const srz = s.ux;
      const distToEndM = Math.min(distFromA - dispA, totalMercLen - dispB - distFromA) / mercScale;
      const isCaution = distToEndM < 600;
      const edgeCol: [number, number, number] = isCaution ? [1.0, 0.72, 0.1] : [1.0, 1.0, 1.0];
      const tier = k % 3 === 0 ? 5 : k % 2 === 0 ? 3 : 1;
      pushLight(s.x + srx * (halfW * 1.04), s.z + srz * (halfW * 1.04), edgeCol, 11.4, tier, 0, 0, 52);
      pushLight(s.x - srx * (halfW * 1.04), s.z - srz * (halfW * 1.04), edgeCol, 11.4, tier, 0, 0, 52);

      // Runway Centerline Lights (RCL: red last 300m, alt red/white 300-900m, white middle)
      const rclCol: [number, number, number] =
        distToEndM < 300
          ? [1.0, 0.22, 0.22]
          : distToEndM < 900 && k % 2 === 0
            ? [1.0, 0.22, 0.22]
            : [1.0, 1.0, 1.0];
      pushLight(s.x, s.z, rclCol, 12.6, tier, 0, 0, 44);
    }
  }

  // 6. OSM-Placed Airport Ground Equipment (Jetbridges, Pushback Tugs, GPU/Loader Carts, Airfield Windsock)
  const standPositionsXZ: Array<{x: number; z: number; yaw: number}> = [];
  for (const st of surface.stands ?? []) {
    if (standPositionsXZ.length >= 140) break;
    let sx = 0;
    let sz = 0;
    let yaw = 0;
    if (st.coords && st.coords.length >= 2) {
      const a = latLonToLocalXZ(st.coords[0][0], st.coords[0][1], anchorMx, anchorMy);
      const b = latLonToLocalXZ(st.coords[st.coords.length - 1][0], st.coords[st.coords.length - 1][1], anchorMx, anchorMy);
      sx = b[0];
      sz = b[1];
      yaw = Math.atan2(b[0] - a[0], b[1] - a[1]);
    } else if (Number.isFinite(st.lat) && Number.isFinite(st.lon)) {
      const p = latLonToLocalXZ(st.lat!, st.lon!, anchorMx, anchorMy);
      sx = p[0];
      sz = p[1];
    } else {
      continue;
    }
    if (!isInsideAnyRunway(sx, sz, 20)) {
      standPositionsXZ.push({x: sx, z: sz, yaw});
    }
  }
  // Fall back to OSM gates if stands array is sparse
  if (standPositionsXZ.length < 4) {
    for (const g of surface.gates ?? []) {
      if (standPositionsXZ.length >= 120) break;
      const p = latLonToLocalXZ(g.lat, g.lon, anchorMx, anchorMy);
      if (!isInsideAnyRunway(p[0], p[1], 20)) {
        standPositionsXZ.push({x: p[0], z: p[1], yaw: 0});
      }
    }
  }
  // Synthesize airside gate stands along procedural concourse pier when OSM stands/gates are absent
  if (standPositionsXZ.length === 0 && proceduralAirsideRef) {
    const {cx, cz, ux, uz, airX, airZ} = proceduralAirsideRef;
    const standYaw = Math.atan2(-airX, -airZ);
    for (const alongM of [-55, -33, -11, 11, 33, 55]) {
      const sx = cx + ux * (alongM * mercScale) + airX * (64 * mercScale);
      const sz = cz + uz * (alongM * mercScale) + airZ * (64 * mercScale);
      if (!isInsideAnyRunway(sx, sz, 28)) {
        standPositionsXZ.push({x: sx, z: sz, yaw: standYaw});
      }
    }
  }

  if (standPositionsXZ.length > 0) {
    const dummy = new THREE.Object3D();
    const tugGeo = new THREE.BoxGeometry(2.6 * mercScale, 1.5 * mercScale, 4.8 * mercScale);
    const tugMat = new THREE.MeshStandardMaterial({color: '#F59E0B', roughness: 0.42, metalness: 0.25});
    const tugInst = new THREE.InstancedMesh(tugGeo, tugMat, standPositionsXZ.length);
    tugInst.castShadow = true;
    tugInst.receiveShadow = true;

    const gpuGeo = new THREE.BoxGeometry(1.9 * mercScale, 1.35 * mercScale, 3.3 * mercScale);
    const gpuMat = new THREE.MeshStandardMaterial({color: '#38BDF8', roughness: 0.48, metalness: 0.3});
    const gpuInst = new THREE.InstancedMesh(gpuGeo, gpuMat, standPositionsXZ.length);
    gpuInst.castShadow = true;
    gpuInst.receiveShadow = true;

    const bridgeTransforms: THREE.Matrix4[] = [];
    const bridgeGeo = new THREE.BoxGeometry(2.8 * mercScale, 3.0 * mercScale, 1.0);
    const bridgeMat = new THREE.MeshStandardMaterial({color: '#CBD5E1', roughness: 0.36, metalness: 0.5});

    for (let i = 0; i < standPositionsXZ.length; i++) {
      const sp = standPositionsXZ[i];
      const cosY = Math.cos(sp.yaw);
      const sinY = Math.sin(sp.yaw);

      // Pushback tug parked ahead-right of stand nose mark
      dummy.position.set(
        sp.x + (sinY * 14 + cosY * 4.5) * mercScale,
        0.75 * mercScale,
        sp.z + (cosY * 14 - sinY * 4.5) * mercScale,
      );
      dummy.rotation.set(0, sp.yaw + 0.15, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      tugInst.setMatrixAt(i, dummy.matrix);

      // GPU / belt-loader cart beside starboard wing area
      dummy.position.set(
        sp.x + (-cosY * 9.5 - sinY * 3.0) * mercScale,
        0.68 * mercScale,
        sp.z + (sinY * 9.5 - cosY * 3.0) * mercScale,
      );
      dummy.rotation.set(0, sp.yaw + Math.PI / 2, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      gpuInst.setMatrixAt(i, dummy.matrix);

      // Connect stand to closest non-hangar terminal perimeter edge with an elevated jetbridge
      if (terminalContours.length > 0 && bridgeTransforms.length < 96) {
        let bestX = 0;
        let bestZ = 0;
        let bestDist = Infinity;
        for (const tc of terminalContours) {
          if (tc.isHangar) continue;
          for (const pt of tc.outerXZ) {
            const d = Math.hypot(pt[0] - sp.x, pt[1] - sp.z);
            if (d < bestDist) {
              bestDist = d;
              bestX = pt[0];
              bestZ = pt[1];
            }
          }
        }
        const minBr = 14 * mercScale;
        const maxBr = 105 * mercScale;
        if (bestDist >= minBr && bestDist <= maxBr) {
          const midX = (sp.x + bestX) * 0.5;
          const midZ = (sp.z + bestZ) * 0.5;
          const brYaw = Math.atan2(bestX - sp.x, bestZ - sp.z);
          dummy.position.set(midX, 5.2 * mercScale, midZ);
          dummy.rotation.set(0, brYaw, 0);
          dummy.scale.set(1, 1, Math.max(8 * mercScale, bestDist - 8 * mercScale));
          dummy.updateMatrix();
          bridgeTransforms.push(dummy.matrix.clone());
        }
      }
    }

    tugInst.instanceMatrix.needsUpdate = true;
    gpuInst.instanceMatrix.needsUpdate = true;
    terminal3DGroup.add(tugInst, gpuInst);
    disposables.push(tugGeo, tugMat, gpuGeo, gpuMat);

    if (bridgeTransforms.length > 0) {
      const bridgeInst = new THREE.InstancedMesh(bridgeGeo, bridgeMat, bridgeTransforms.length);
      bridgeInst.castShadow = true;
      bridgeInst.receiveShadow = true;
      for (let i = 0; i < bridgeTransforms.length; i++) {
        bridgeInst.setMatrixAt(i, bridgeTransforms[i]);
      }
      bridgeInst.instanceMatrix.needsUpdate = true;
      terminal3DGroup.add(bridgeInst);
      disposables.push(bridgeGeo, bridgeMat);
    } else {
      bridgeGeo.dispose();
      bridgeMat.dispose();
    }
  }

  // Airfield 3D METAR Windsock near primary runway / tower (always outside runway strips)
  let sockX = towerX - 28 * mercScale;
  let sockZ = towerZ + 28 * mercScale;
  if (isInsideAnyRunway(sockX, sockZ, 28)) {
    sockX = firstTermPt ? firstTermPt[0] : 95 * mercScale;
    sockZ = firstTermPt ? firstTermPt[1] : -95 * mercScale;
  }
  const windsockRoot = new THREE.Group();
  windsockRoot.position.set(sockX, 0, sockZ);
  const wsMastGeo = new THREE.CylinderGeometry(0.28 * mercScale, 0.36 * mercScale, 12 * mercScale, 8);
  const wsMastMat = new THREE.MeshStandardMaterial({color: '#F8FAFC', roughness: 0.4, metalness: 0.3});
  const wsMast = new THREE.Mesh(wsMastGeo, wsMastMat);
  wsMast.position.y = 6 * mercScale;
  wsMast.castShadow = true;
  const windsockYawPivot = new THREE.Group();
  windsockYawPivot.position.y = 11.8 * mercScale;
  const windsockTiltPivot = new THREE.Group();
  const wsConeGeo = new THREE.CylinderGeometry(0.42 * mercScale, 1.05 * mercScale, 5.4 * mercScale, 10, 5, true);
  wsConeGeo.translate(0, 2.7 * mercScale, 0);
  wsConeGeo.rotateX(Math.PI / 2);
  // Color alternating international orange & white stripes along sock length
  const wsPosAttr = wsConeGeo.getAttribute('position');
  const wsCols = new Float32Array(wsPosAttr.count * 3);
  for (let i = 0; i < wsPosAttr.count; i++) {
    const zVal = wsPosAttr.getZ(i);
    const band = Math.floor((zVal / (5.4 * mercScale)) * 5);
    const isOrange = band % 2 === 0;
    wsCols[i * 3] = isOrange ? 0.98 : 0.98;
    wsCols[i * 3 + 1] = isOrange ? 0.45 : 0.98;
    wsCols[i * 3 + 2] = isOrange ? 0.08 : 0.98;
  }
  wsConeGeo.setAttribute('color', new THREE.BufferAttribute(wsCols, 3));
  const wsConeMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    side: THREE.DoubleSide,
    roughness: 0.65,
    metalness: 0.05,
  });
  const wsCone = new THREE.Mesh(wsConeGeo, wsConeMat);
  wsCone.castShadow = true;
  windsockTiltPivot.add(wsCone);
  windsockYawPivot.add(windsockTiltPivot);
  windsockRoot.add(wsMast, windsockYawPivot);
  terminal3DGroup.add(windsockRoot);
  disposables.push(wsMastGeo, wsMastMat, wsConeGeo, wsConeMat);

  let windTargetYawRad = 0;
  let windTargetLift = 0.25;
  let windSpeedCurrent = 6;

  // Build GPU Meshes (EVERY flat surface sets depthTest: false & depthWrite: false for ZERO shaking/Z-fighting!)
  const makeTriMesh = (
    targetGroup: THREE.Group,
    verts: number[],
    mat: THREE.Material,
    renderOrder: number,
    shadows?: {cast?: boolean; receive?: boolean; computeNormals?: boolean},
  ) => {
    if (verts.length === 0) return;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    if (shadows?.computeNormals) geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, mat);
    mesh.renderOrder = renderOrder;
    mesh.frustumCulled = false;
    if (shadows?.cast) mesh.castShadow = true;
    if (shadows?.receive) mesh.receiveShadow = true;
    targetGroup.add(mesh);
    disposables.push(geo, mat);
  };

  const makeLines = (
    targetGroup: THREE.Group,
    verts: number[],
    color: string,
    opacity: number,
    dashed: boolean,
    renderOrder: number,
    useDepthTest = false,
  ) => {
    if (verts.length === 0) return;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    const mat = dashed
      ? new THREE.LineDashedMaterial({
          color,
          transparent: true,
          opacity,
          dashSize: 180 * mercScale,
          gapSize: 150 * mercScale,
          depthTest: useDepthTest,
          depthWrite: false,
        })
      : new THREE.LineBasicMaterial({
          color,
          transparent: opacity < 0.99,
          opacity,
          depthTest: useDepthTest,
          depthWrite: false,
        });
    const lines = new THREE.LineSegments(geo, mat);
    if (dashed) lines.computeLineDistances();
    lines.renderOrder = renderOrder;
    lines.frustumCulled = false;
    targetGroup.add(lines);
    disposables.push(geo, mat);
  };

  makeTriMesh(
    group,
    apronVerts,
    new THREE.MeshBasicMaterial({
      color: isDark ? '#0f1624' : '#314056',
      transparent: true,
      opacity: isDark ? 0.85 : 0.72,
      side: THREE.DoubleSide,
      depthTest: false,
      depthWrite: false,
    }),
    -30,
  );
  makeLines(group, apronEdgeSegs, '#D97706', 0.65, false, -29);

  // Flat 2D Terminal Footprints (NEVER overlap 2D airplanes!)
  makeTriMesh(
    terminalFlatGroup,
    termFlatVerts,
    new THREE.MeshBasicMaterial({
      color: isDark ? '#1e293b' : '#475569',
      side: THREE.DoubleSide,
      depthTest: false,
      depthWrite: false,
    }),
    -28,
  );
  makeLines(terminalFlatGroup, termFlatEdgeSegs, '#38BDF8', 0.85, false, -27);

  // 3D Extruded Terminal Concourses (only visible in 3D tilted view!)
  makeTriMesh(
    terminal3DGroup,
    terminal3DVerts,
    new THREE.MeshStandardMaterial({
      color: isDark ? '#334155' : '#cbd5e1',
      roughness: 0.48,
      metalness: 0.28,
      side: THREE.DoubleSide,
    }),
    5,
    {cast: true, receive: true, computeNormals: true},
  );
  makeTriMesh(
    terminal3DGroup,
    terminalGlassVerts,
    new THREE.MeshStandardMaterial({
      color: isDark ? '#38BDF8' : '#0284C7',
      emissive: isDark ? '#0EA5E9' : '#0369A1',
      emissiveIntensity: isDark ? 0.38 : 0.12,
      roughness: 0.14,
      metalness: 0.58,
      transparent: true,
      opacity: 0.78,
      side: THREE.DoubleSide,
    }),
    6,
    {cast: false, receive: false, computeNormals: true},
  );
  makeTriMesh(
    terminal3DGroup,
    terminalRoofVerts,
    new THREE.MeshStandardMaterial({
      color: isDark ? '#475569' : '#94a3b8',
      roughness: 0.42,
      metalness: 0.35,
      side: THREE.DoubleSide,
    }),
    6,
    {cast: true, receive: true, computeNormals: true},
  );
  makeLines(terminal3DGroup, terminal3DEdgeSegs, '#38BDF8', 0.85, false, 7, true);

  // Bold SOLID OPAQUE Taxiway Outline Borders (never transparent!)
  makeTriMesh(
    group,
    twyHaloVerts,
    new THREE.MeshBasicMaterial({
      color: isDark ? '#D97706' : '#B45309',
      side: THREE.DoubleSide,
      depthTest: false,
      depthWrite: false,
    }),
    -24,
  );
  makeTriMesh(
    group,
    twyDeckVerts,
    new THREE.MeshBasicMaterial({
      color: isDark ? '#0B101B' : '#1E293B',
      side: THREE.DoubleSide,
      depthTest: false,
      depthWrite: false,
    }),
    -23,
  );
  makeTriMesh(
    group,
    twyLineVerts,
    new THREE.MeshBasicMaterial({
      color: '#FDE047',
      side: THREE.DoubleSide,
      depthTest: false,
      depthWrite: false,
    }),
    -22,
  );
  // Crisp WebGL continuous line ONLY for wide/regional zoom (< 12.2) so close intersections have zero extra lines!
  makeLines(thinLinesGroup, twyThinLineSegs, '#FACC15', 0.92, false, -21);

  // Runways (Crisp AirNav / FlightDeck Basalt Asphalt & High-Contrast Threshold Markings)
  makeTriMesh(
    group,
    rwyShoulderVerts,
    new THREE.MeshBasicMaterial({
      color: isSfo ? '#10B981' : isDark ? '#3B485E' : '#475569',
      side: THREE.DoubleSide,
      depthTest: false,
      depthWrite: false,
    }),
    -17,
  );
  makeTriMesh(
    group,
    rwyBlastPadVerts,
    new THREE.MeshBasicMaterial({
      color: '#1E293B',
      side: THREE.DoubleSide,
      depthTest: false,
      depthWrite: false,
    }),
    -16,
  );
  makeTriMesh(
    group,
    rwyDeckVerts,
    new THREE.MeshBasicMaterial({
      color: isSfo ? '#064E3B' : isDark ? '#151D2B' : '#1E293B',
      side: THREE.DoubleSide,
      depthTest: false,
      depthWrite: false,
    }),
    -15,
  );
  makeTriMesh(
    group,
    rwyWhiteMarkVerts,
    new THREE.MeshBasicMaterial({
      color: isSfo ? '#A7F3D0' : '#F8FAFC',
      side: THREE.DoubleSide,
      depthTest: false,
      depthWrite: false,
    }),
    -14,
  );
  makeTriMesh(
    group,
    rwyDispArrowVerts,
    new THREE.MeshBasicMaterial({
      color: '#FACC15',
      side: THREE.DoubleSide,
      depthTest: false,
      depthWrite: false,
    }),
    -13,
  );
  makeTriMesh(
    group,
    rwyApproachRailsVerts,
    new THREE.MeshBasicMaterial({
      color: isSfo ? '#10B981' : isDark ? '#F1F5F9' : '#1E293B',
      transparent: true,
      opacity: 0.92,
      side: THREE.DoubleSide,
      depthTest: false,
      depthWrite: false,
    }),
    -18,
  );
  makeLines(
    group,
    rwyApproachSegs,
    isSfo ? '#6EE7B7' : isDark ? '#E2E8F0' : '#334155',
    0.88,
    false,
    -18,
  );

  // Calibrated Realistic Airfield LEDs (NormalBlending = sharp realistic intensity!)
  let lightMat: THREE.ShaderMaterial | null = null;
  if (lPos.length > 0) {
    const lGeo = new THREE.BufferGeometry();
    lGeo.setAttribute('position', new THREE.Float32BufferAttribute(lPos, 3));
    lGeo.setAttribute('aColor', new THREE.Float32BufferAttribute(lCol, 3));
    lGeo.setAttribute('aMinZoom', new THREE.Float32BufferAttribute(lMinZoom, 1));
    lGeo.setAttribute('aTier', new THREE.Float32BufferAttribute(lTier, 1));
    lGeo.setAttribute('aKind', new THREE.Float32BufferAttribute(lKind, 1));
    lGeo.setAttribute('aPhase', new THREE.Float32BufferAttribute(lPhase, 1));

    lightMat = new THREE.ShaderMaterial({
      vertexShader: LIGHT_VERTEX_SHADER,
      fragmentShader: LIGHT_FRAGMENT_SHADER,
      uniforms: {
        uZoom: {value: 12},
        uTime: {value: 0},
        uPixelRatio: {value: Math.min(2, window.devicePixelRatio || 1)},
      },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.NormalBlending,
    });
    const pts = new THREE.Points(lGeo, lightMat);
    pts.renderOrder = -10;
    pts.frustumCulled = false;
    group.add(pts);
    disposables.push(lGeo, lightMat);
  }

  return {
    icao: surface.icao,
    anchorMx,
    anchorMy,
    lat: surface.lat,
    lon: surface.lon,
    group,
    lightMat,
    taxiwayLabels,
    apronLabels,
    runwayEndMarkers,
    set3DMode: (is3D: boolean) => {
      terminal3DGroup.visible = is3D;
      terminalFlatGroup.visible = !is3D;
    },
    setZoom: (zoom: number) => {
      thinLinesGroup.visible = zoom < 12.2;
    },
    setWind: (dirDeg: number | null, speedKts: number) => {
      windSpeedCurrent = Math.max(0, speedKts || 0);
      // Wind blows FROM dirDeg TOWARD (dirDeg + 180)
      if (dirDeg != null && Number.isFinite(dirDeg)) {
        const blowRad = ((dirDeg + 180) * Math.PI) / 180;
        // Three.js +Z = South; sin(hdg), -cos(hdg) points along true heading -> yaw around Y:
        windTargetYawRad = Math.atan2(Math.sin(blowRad), -Math.cos(blowRad));
      }
      // 0 kt -> droops down (-1.05 rad), 15+ kt -> horizontal (~0 rad)
      windTargetLift = -THREE.MathUtils.clamp(1.05 - (windSpeedCurrent / 16) * 0.98, 0.04, 1.05);
    },
    tickAnimation: (timeSec: number) => {
      asrDish.rotation.y = timeSec * 1.15;
      windsockYawPivot.rotation.y =
        windTargetYawRad + Math.sin(timeSec * 1.4) * Math.min(0.14, 0.02 + windSpeedCurrent * 0.005);
      windsockTiltPivot.rotation.x =
        windTargetLift + Math.sin(timeSec * (2.6 + windSpeedCurrent * 0.12)) * Math.min(0.12, 0.015 + windSpeedCurrent * 0.004);
    },
    source: surface.source,
    dispose: () => {
      for (const d of disposables) d.dispose();
    },
  };
}

/**
 * Persistent Airfield Surface Loader:
 * 1) Instant synchronous curated/memory seed (Frame-0 availability, never unloads!)
 * 2) IndexedDB persisted cache lookup for ALL catalog airports on site entry
 * 3) Sequential/prioritized background `/api/surface` fetch + upgrade
 */
interface AirfieldLoadJob {
  key: string;
  iata: string;
  lat: number;
  lon: number;
  detail: boolean;
  priority: number;
}

export class PersistentAirfieldStore {
  private memCache = new Map<string, AirfieldSurfaceData>();
  private inFlight = new Set<string>();
  private queuedKeys = new Set<string>();
  private loadQueue: AirfieldLoadJob[] = [];
  private activeWorkers = 0;
  private retryAfter = new Map<string, number>();
  private preloadStarted = false;
  private onUpdated: () => void;

  constructor(onUpdated: () => void) {
    this.onUpdated = onUpdated;
  }

  public getInstant(icao: string, lat: number, lon: number): AirfieldSurfaceData | null {
    const key = icao.toUpperCase();
    const hit = this.memCache.get(key);
    if (hit && hit.source === 'osm-overpass') return hit;

    const packed = getPackedAirfieldSync(key);
    if (packed) {
      const normalized: AirfieldSurfaceData = {
        ...packed,
        runways: applyDisplacedThresholds(key, packed.runways),
      };
      this.memCache.set(key, normalized);
      return normalized;
    }
    if (hit) return hit;

    const curatedRunways = buildCuratedSeedSurface(key);
    const cat = AIRPORT_CATALOG.find((a) => a.icao.toUpperCase() === key);
    if (curatedRunways.length > 0) {
      const seed: AirfieldSurfaceData = {
        icao: key,
        iata: cat?.iata ?? key,
        lat: cat?.lat ?? lat,
        lon: cat?.lon ?? lon,
        aprons: [],
        runways: curatedRunways,
        taxiways: [],
        gates: [],
        source: 'catalog',
      };
      this.memCache.set(key, seed);
      return seed;
    }
    return null;
  }

  public preloadCatalogAirfields(priorityLat: number, priorityLon: number): void {
    if (this.preloadStarted) return;
    this.preloadStarted = true;

    const sorted = [...AIRPORT_CATALOG].sort(
      (a, b) =>
        Math.hypot(a.lat - priorityLat, a.lon - priorityLon) -
        Math.hypot(b.lat - priorityLat, b.lon - priorityLon),
    );

    // 1) Seed curated runways synchronously on Frame-0 and immediately notify render loop
    for (const ap of sorted) {
      this.getInstant(ap.icao, ap.lat, ap.lon);
    }
    queueMicrotask(() => this.onUpdated());

    // 2) Atomically hydrate ALL catalog hubs from static /data/airfields-pack.json + IndexedDB + /api/surface/batch
    void (async () => {
      const batchIcaos = sorted
        .slice(0, 48)
        .map((a) => a.icao)
        .join(',');
      const [packMap, batchRes] = await Promise.all([
        loadAirfieldsPack(),
        apiFetchJson<{surfaces?: Record<string, AirfieldSurfaceData>}>(
          `/api/surface/batch?icaos=${encodeURIComponent(batchIcaos)}`,
        ).catch(() => ({surfaces: undefined})),
        Promise.all(
          sorted.map(async (ap) => {
            const hit = await loadCachedSurface(ap.icao);
            if (hit && (hit.runways.length > 0 || hit.taxiways.length > 0)) {
              const existing = this.memCache.get(ap.icao.toUpperCase());
              if (!existing || existing.source !== 'osm-overpass') {
                this.memCache.set(ap.icao.toUpperCase(), {
                  ...hit,
                  runways: applyDisplacedThresholds(ap.icao, hit.runways),
                });
              }
            }
          }),
        ),
      ]);

      for (const [k, packed] of packMap.entries()) {
        const key = k.toUpperCase();
        const existing = this.memCache.get(key);
        const packedTerms = packed.terminals?.length ?? 0;
        const existTerms = existing?.terminals?.length ?? 0;
        if (!existing || existing.source !== 'osm-overpass' || packedTerms > existTerms) {
          const clean: AirfieldSurfaceData = {
            ...packed,
            runways: applyDisplacedThresholds(key, packed.runways),
          };
          this.memCache.set(key, clean);
          void saveCachedSurface(key, clean);
        }
      }

      if (batchRes?.surfaces) {
        for (const [k, surf] of Object.entries(batchRes.surfaces)) {
          if (!surf || (surf.runways.length === 0 && surf.taxiways.length === 0)) continue;
          const key = k.toUpperCase();
          const existing = this.memCache.get(key);
          const shouldReplace =
            !existing ||
            (existing.source !== 'osm-overpass' &&
              (surf.source === 'osm-overpass' ||
                surf.runways.length > existing.runways.length ||
                surf.taxiways.length > existing.taxiways.length));
          if (shouldReplace) {
            const clean: AirfieldSurfaceData = {
              ...surf,
              runways: applyDisplacedThresholds(key, surf.runways),
            };
            this.memCache.set(key, clean);
            if (clean.source === 'osm-overpass') {
              void saveCachedSurface(key, clean);
            }
          }
        }
      }
      this.onUpdated();
    })();
  }

  private pumpQueue(): void {
    while (this.activeWorkers < 3 && this.loadQueue.length > 0) {
      this.loadQueue.sort((a, b) => a.priority - b.priority);
      const job = this.loadQueue.shift()!;
      this.queuedKeys.delete(job.key);
      if (this.inFlight.has(job.key)) continue;
      this.activeWorkers++;
      void this.runSurfaceLoad(job).finally(() => {
        this.activeWorkers = Math.max(0, this.activeWorkers - 1);
        this.pumpQueue();
      });
    }
  }

  private async runSurfaceLoad(job: AirfieldLoadJob): Promise<void> {
    const {key, lat, lon, detail} = job;
    this.inFlight.add(key);
    try {
      const idbHit = await loadCachedSurface(key);
      if (idbHit && (idbHit.runways.length > 0 || idbHit.taxiways.length > 0)) {
        this.memCache.set(key, {
          ...idbHit,
          runways: applyDisplacedThresholds(key, idbHit.runways),
        });
        this.onUpdated();
        if (isCompleteOsmSurface(idbHit) || (!detail && idbHit.source === 'osm-overpass')) {
          return;
        }
      }

      const qs = new URLSearchParams({
        icao: key,
        lat: lat.toFixed(4),
        lon: lon.toFixed(4),
      });
      if (detail) qs.set('detail', '1');
      const fetched = await apiFetchJson<AirfieldSurfaceData>(`/api/surface?${qs.toString()}`);
      if (fetched && (fetched.runways.length > 0 || fetched.taxiways.length > 0 || fetched.aprons.length > 0)) {
        const cleanData: AirfieldSurfaceData = {
          ...fetched,
          runways: applyDisplacedThresholds(key, fetched.runways),
          aprons:
            fetched.aprons.length > 0
              ? fetched.aprons
              : (fetched.labeledAprons ?? []).map((a) => a.coords),
        };
        if (cleanData.aprons.length === 0 && cleanData.labeledAprons?.length) {
          cleanData.aprons = cleanData.labeledAprons.map((a) => a.coords);
        }
        if (!Number.isFinite(cleanData.lat) || !Number.isFinite(cleanData.lon)) {
          const pts = cleanData.runways[0]?.coords ?? [];
          const c = polygonCentroid(pts);
          cleanData.lat = c[0] || lat;
          cleanData.lon = c[1] || lon;
        }
        this.memCache.set(key, cleanData);
        if (cleanData.source === 'osm-overpass') {
          await saveCachedSurface(key, cleanData);
          if (isCompleteOsmSurface(cleanData)) {
            this.retryAfter.delete(key);
          } else {
            this.retryAfter.set(key, Date.now() + 90_000);
          }
        } else {
          this.retryAfter.set(key, Date.now() + 14_000);
        }
        this.onUpdated();
      } else {
        this.retryAfter.set(key, Date.now() + 14_000);
      }
    } catch {
      this.retryAfter.set(key, Date.now() + 14_000);
    } finally {
      this.inFlight.delete(key);
    }
  }

  public async ensureLoaded(
    icao: string,
    iata: string,
    lat: number,
    lon: number,
    detail = false,
    priority = 10,
  ): Promise<void> {
    const key = (icao || iata).toUpperCase();
    if (!key) return;
    const existing = this.memCache.get(key);
    if (existing && (isCompleteOsmSurface(existing) || (!detail && existing.source === 'osm-overpass'))) {
      return;
    }
    const cooldown = this.retryAfter.get(key) ?? 0;
    if (Date.now() < cooldown) return;
    if (this.inFlight.has(key)) return;

    if (this.queuedKeys.has(key)) {
      const idx = this.loadQueue.findIndex((j) => j.key === key);
      if (idx >= 0) {
        if (detail) this.loadQueue[idx].detail = true;
        if (priority < this.loadQueue[idx].priority) this.loadQueue[idx].priority = priority;
      }
      return;
    }

    this.queuedKeys.add(key);
    this.loadQueue.push({key, iata, lat, lon, detail, priority});
    this.pumpQueue();
  }

  public getAllLoaded(): AirfieldSurfaceData[] {
    return Array.from(this.memCache.values());
  }
}
