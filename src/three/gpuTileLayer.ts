import {openDB, type DBSchema, type IDBPDatabase} from 'idb';
import * as THREE from 'three';
import {
  isStaticHostingMode,
  markStaticHostingDetected,
} from '../services/directAviationClient';
import type {WeatherOverlaySettings} from '../types/aviation';
import {
  buildMinimalLabelCanvas,
  buildSemanticTerrainCanvas,
  buildVectorRibbonGeometry,
  createFallbackGridCanvas,
  GPU_THEME_PALETTES,
  parseMvtBuffer,
  type ParsedMvtTile,
  type VectorTheme,
} from './vectorTileEngine';

export const MERCATOR_WORLD_M = 40075016.68557849;
export const MAX_MERCATOR_LAT = 85.05112878;

export function lonToMx(lon: number): number {
  return (lon + 180) / 360;
}

export function latToMy(lat: number): number {
  const clamped = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, lat));
  const rad = (clamped * Math.PI) / 180;
  return (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2;
}

export function mxToLon(mx: number): number {
  return mx * 360 - 180;
}

export function myToLat(my: number): number {
  const n = Math.PI - 2 * Math.PI * my;
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}

export function mercatorScaleAtLat(lat: number): number {
  const rad = (Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, lat)) * Math.PI) / 180;
  return 1 / Math.max(0.18, Math.cos(rad));
}

export function wrapDeltaMx(dmx: number): number {
  const r = ((dmx % 1) + 1) % 1;
  return r > 0.5 ? r - 1 : r;
}

export function shortestWrappedX(lonDeg: number, anchorMx: number): number {
  return wrapDeltaMx(lonToMx(lonDeg) - anchorMx) * MERCATOR_WORLD_M;
}

export type BasemapVariant = 'maptiler-light' | 'maptiler-dark';

interface SemanticTileGpuAsset {
  terrainTex: THREE.CanvasTexture;
  labelTex: THREE.CanvasTexture | null;
  ribbonGeo: THREE.BufferGeometry | null;
  lastUsedMs: number;
  pinned?: boolean;
}

interface TileCacheEntry {
  texture: THREE.Texture | null;
  status: 'loading' | 'ready' | 'error';
  lastUsedMs: number;
  pinned?: boolean;
}

interface MvtCacheEntry {
  tile: ParsedMvtTile | null;
  status: 'loading' | 'ready' | 'error';
  lastUsedMs: number;
  pinned?: boolean;
}

const MAX_SEM_CACHE = 260;
const MAX_TEX_CACHE = 320;
const MAX_MVT_CACHE = 220;
const MAX_CONCURRENT_MVT_FETCHES = 6;
const TILE_CACHE_TTL_MS = 14 * 86400_000;
const MAPTILER_V4_DIRECT_TPL =
  'https://api.maptiler.com/tiles/v4/{z}/{x}/{y}?key=dpyD4FwxbBpi1ejajPmX';

interface TileBufferDB extends DBSchema {
  mvt: {
    key: string;
    value: {
      key: string;
      buf: ArrayBuffer;
      savedAt: number;
    };
  };
}

let tileDbPromise: Promise<IDBPDatabase<TileBufferDB>> | null = null;

function getTileDb() {
  if (!tileDbPromise && typeof indexedDB !== 'undefined') {
    tileDbPromise = openDB<TileBufferDB>('skydeck-tile-cache-v1', 1, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('mvt')) {
          db.createObjectStore('mvt', {keyPath: 'key'});
        }
      },
    });
  }
  return tileDbPromise;
}

async function loadCachedMvtBuffer(key: string): Promise<ArrayBuffer | null> {
  try {
    const db = await getTileDb();
    if (!db) return null;
    const row = await db.get('mvt', key);
    if (!row) return null;
    if (Date.now() - row.savedAt > TILE_CACHE_TTL_MS) return null;
    return row.buf;
  } catch {
    return null;
  }
}

async function saveCachedMvtBuffer(key: string, buf: ArrayBuffer): Promise<void> {
  try {
    const db = await getTileDb();
    if (!db) return;
    await db.put('mvt', {key, buf, savedAt: Date.now()});
  } catch {
    // ignore storage quota errors
  }
}

export class GpuTileManager {
  private group = new THREE.Group();
  private pinnedSemCache = new Map<string, SemanticTileGpuAsset>();
  private semCache = new Map<string, SemanticTileGpuAsset>();
  private texCache = new Map<string, TileCacheEntry>();
  private mvtCache = new Map<string, MvtCacheEntry>();
  private mvtWaiters = new Map<string, Array<() => void>>();
  private fetchQueue: Array<{
    key: string;
    z: number;
    x: number;
    y: number;
    pinned: boolean;
    priority: number;
  }> = [];
  private inFlightFetches = 0;

  private activeTerrainMeshes = new Map<string, THREE.Mesh>();
  private activeRibbonMeshes = new Map<string, THREE.Mesh>();
  private activeRadarMeshes = new Map<string, THREE.Mesh>();
  private unitQuad: THREE.PlaneGeometry;
  private maxAnisotropy: number;
  private onTileReady: () => void;
  private preloadedThemes = new Set<string>();
  private fallbackTextures = new Map<string, THREE.CanvasTexture>();
  private emptyLabelTex: THREE.DataTexture;
  private rasterizedThisFrame = 0;
  private deferredRasterize = false;
  private pendingContinueRaf = false;
  private currentTheme: BasemapVariant | null = null;

  // Shared GPU Uniforms — mutated in place in <0.05ms for instant theme & zoom updates!
  private sharedTerrainUniforms = {
    uLand: {value: new THREE.Color('#f2f2ee')},
    uWater: {value: new THREE.Color('#c8dcea')},
    uVeg: {value: new THREE.Color('#c7dfb3')},
    uRes: {value: new THREE.Color('#dcdcd1')},
    uBldg: {value: new THREE.Color('#d6d1c2')},
    uLabelText: {value: new THREE.Color('#2b2b2b')},
    uLabelHalo: {value: new THREE.Color('#ffffff')},
  };

  private sharedRibbonUniforms = {
    uZoom: {value: 4.0},
    uWorldPerPx: {value: 1000.0},
    uPalette: {
      value: Array.from({length: 11}, () => new THREE.Color('#cecfcf')),
    },
  };

  constructor(maxAnisotropy: number, onTileReady: () => void) {
    this.maxAnisotropy = Math.min(4, maxAnisotropy);
    this.onTileReady = onTileReady;
    this.unitQuad = new THREE.PlaneGeometry(1, 1);
    this.unitQuad.rotateX(-Math.PI / 2);
    this.emptyLabelTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1);
    this.emptyLabelTex.needsUpdate = true;
    this.applyThemeToSharedUniforms('maptiler-light');
  }

  public getGroup(): THREE.Group {
    return this.group;
  }

  public getMvtTileIfReady(z: number, x: number, y: number): ParsedMvtTile | null {
    const n = 1 << z;
    if (y < 0 || y >= n) return null;
    const wx = ((x % n) + n) % n;
    const entry = this.mvtCache.get(`${z}|${wx}|${y}`);
    if (entry && entry.status === 'ready' && entry.tile) return entry.tile;
    return null;
  }

  private applyThemeToSharedUniforms(style: BasemapVariant) {
    if (this.currentTheme === style) return;
    this.currentTheme = style;
    const pal = GPU_THEME_PALETTES[style];
    this.sharedTerrainUniforms.uLand.value.set(pal.land);
    this.sharedTerrainUniforms.uWater.value.set(pal.water);
    this.sharedTerrainUniforms.uVeg.value.set(pal.vegetation);
    this.sharedTerrainUniforms.uRes.value.set(pal.residential);
    this.sharedTerrainUniforms.uBldg.value.set(pal.building);
    this.sharedTerrainUniforms.uLabelText.value.set(pal.labelText);
    this.sharedTerrainUniforms.uLabelHalo.value.set(pal.labelHalo);

    const pArr = this.sharedRibbonUniforms.uPalette.value;
    pArr[0].set(pal.river);
    pArr[1].set(pal.motorway);
    pArr[2].set(pal.trunk);
    pArr[3].set(pal.primary);
    pArr[4].set(pal.secondary);
    pArr[5].set(pal.minor);
    pArr[6].set(pal.service);
    pArr[7].set(pal.rail);
    pArr[8].set(pal.aviation);
    pArr[9].set(pal.borderSub);
    pArr[10].set(pal.borderCountry);
  }

  private getFallbackTexture(kind: BasemapVariant): THREE.CanvasTexture {
    let tex = this.fallbackTextures.get(kind);
    if (!tex) {
      const canvas = createFallbackGridCanvas(kind, 256);
      tex = new THREE.CanvasTexture(canvas);
      tex.colorSpace = THREE.NoColorSpace;
      this.fallbackTextures.set(kind, tex);
    }
    return tex;
  }

  private lookupSemCache(key: string): SemanticTileGpuAsset | undefined {
    return this.pinnedSemCache.get(key) ?? this.semCache.get(key);
  }

  private evictOldestSem(count: number) {
    const entries = Array.from(this.semCache.entries())
      .filter(([, v]) => !v.pinned)
      .sort((a, b) => a[1].lastUsedMs - b[1].lastUsedMs);
    for (let i = 0; i < Math.min(count, entries.length); i++) {
      const [k, v] = entries[i];
      v.terrainTex.dispose();
      v.labelTex?.dispose();
      v.ribbonGeo?.dispose();
      this.semCache.delete(k);
    }
  }

  private evictOldestTex(count: number) {
    const entries = Array.from(this.texCache.entries())
      .filter(([, v]) => !v.pinned && v.status !== 'loading')
      .sort((a, b) => a[1].lastUsedMs - b[1].lastUsedMs);
    for (let i = 0; i < Math.min(count, entries.length); i++) {
      const [k, v] = entries[i];
      v.texture?.dispose();
      this.texCache.delete(k);
    }
  }

  private evictOldestMvt(count: number) {
    const entries = Array.from(this.mvtCache.entries())
      .filter(([, v]) => !v.pinned && v.status !== 'loading')
      .sort((a, b) => a[1].lastUsedMs - b[1].lastUsedMs);
    for (let i = 0; i < Math.min(count, entries.length); i++) {
      this.mvtCache.delete(entries[i][0]);
    }
  }

  private pumpMvtQueue() {
    while (this.inFlightFetches < MAX_CONCURRENT_MVT_FETCHES && this.fetchQueue.length > 0) {
      this.fetchQueue.sort((a, b) => a.priority - b.priority);
      const job = this.fetchQueue.shift()!;
      this.inFlightFetches++;
      void this.fetchAndDecodeMvt(job.key, job.z, job.x, job.y).finally(() => {
        this.inFlightFetches--;
        this.pumpMvtQueue();
      });
    }
  }

  private async fetchAndDecodeMvt(key: string, z: number, x: number, y: number) {
    const entry = this.mvtCache.get(key);
    if (!entry) return;

    let parsed: ParsedMvtTile | null = null;
    const cachedBuf = await loadCachedMvtBuffer(key);
    if (cachedBuf) {
      try {
        parsed = cachedBuf.byteLength === 0 ? new Map() : await parseMvtBuffer(cachedBuf);
      } catch {
        parsed = null;
      }
    }

    if (!parsed) {
      const directUrl = MAPTILER_V4_DIRECT_TPL.replace('{z}', String(z))
        .replace('{x}', String(x))
        .replace('{y}', String(y));

      const tryUrls = isStaticHostingMode()
        ? [directUrl]
        : [`./api/vtile/${z}/${x}/${y}`, directUrl];

      for (const url of tryUrls) {
        try {
          const res = await fetch(url, {signal: AbortSignal.timeout(6500)});
          if (res.status === 204) {
            parsed = new Map();
            void saveCachedMvtBuffer(key, new ArrayBuffer(0));
            break;
          }
          const ct = (res.headers.get('content-type') ?? '').toLowerCase();
          if (url.startsWith('./api/') && (res.status === 404 || ct.includes('text/html'))) {
            markStaticHostingDetected();
            continue;
          }
          if (!res.ok) continue;
          const buf = await res.arrayBuffer();
          if (buf.byteLength === 0) {
            parsed = new Map();
            void saveCachedMvtBuffer(key, buf);
            break;
          }
          parsed = await parseMvtBuffer(buf);
          void saveCachedMvtBuffer(key, buf);
          break;
        } catch {
          // try next
        }
      }
    }

    if (parsed) {
      entry.tile = parsed;
      entry.status = 'ready';
    } else {
      entry.status = 'error';
    }
    entry.lastUsedMs = performance.now();

    const waiters = this.mvtWaiters.get(key);
    this.mvtWaiters.delete(key);
    if (waiters) {
      for (const cb of waiters) cb();
    }
    this.onTileReady();
  }

  private ensureMvtLoaded(
    z: number,
    x: number,
    y: number,
    priority: number,
    pinned: boolean,
  ): MvtCacheEntry {
    const n = 1 << z;
    const wx = ((x % n) + n) % n;
    const key = `${z}|${wx}|${y}`;
    let entry = this.mvtCache.get(key);
    if (entry) {
      entry.lastUsedMs = performance.now();
      if (pinned) entry.pinned = true;
      return entry;
    }

    if (this.mvtCache.size >= MAX_MVT_CACHE) {
      this.evictOldestMvt(40);
    }

    entry = {
      tile: null,
      status: 'loading',
      lastUsedMs: performance.now(),
      pinned,
    };
    this.mvtCache.set(key, entry);
    this.fetchQueue.push({key, z, x: wx, y, pinned, priority});
    this.pumpMvtQueue();
    return entry;
  }

  private getOrBuildSemanticTile(
    z: number,
    x: number,
    y: number,
    centerMx: number,
    centerMy: number,
    pin = false,
  ): SemanticTileGpuAsset | null {
    const n = 1 << z;
    if (y < 0 || y >= n) return null;
    const wx = ((x % n) + n) % n;
    const semKey = `sem|${z}|${wx}|${y}`;

    const existing = this.lookupSemCache(semKey);
    if (existing) {
      existing.lastUsedMs = performance.now();
      return existing;
    }

    const tileCenterMx = (wx + 0.5) / n;
    const tileCenterMy = (y + 0.5) / n;
    const dist = Math.hypot(tileCenterMx - centerMx, tileCenterMy - centerMy);
    const priority = pin ? z * 0.1 : z * 0.25 + dist * 10;

    const shouldPin = pin || z <= 3;
    const mvtEntry = this.ensureMvtLoaded(z, wx, y, priority, shouldPin);

    if (mvtEntry.status === 'ready' && mvtEntry.tile) {
      if (this.rasterizedThisFrame >= 2 && !shouldPin) {
        this.deferredRasterize = true;
        return null;
      }
      this.rasterizedThisFrame++;

      if (!shouldPin && this.semCache.size >= MAX_SEM_CACHE) {
        this.evictOldestSem(40);
      }

      const canvas = buildSemanticTerrainCanvas(mvtEntry.tile, 512);
      const terrainTex = new THREE.CanvasTexture(canvas);
      terrainTex.colorSpace = THREE.NoColorSpace;
      terrainTex.anisotropy = this.maxAnisotropy;
      terrainTex.minFilter = THREE.LinearMipmapLinearFilter;
      terrainTex.magFilter = THREE.LinearFilter;
      terrainTex.generateMipmaps = true;
      terrainTex.needsUpdate = true;

      let labelTex: THREE.CanvasTexture | null = null;
      const lblCanvas = buildMinimalLabelCanvas(mvtEntry.tile, z, 512);
      if (lblCanvas) {
        labelTex = new THREE.CanvasTexture(lblCanvas);
        labelTex.colorSpace = THREE.NoColorSpace;
        labelTex.anisotropy = this.maxAnisotropy;
        labelTex.minFilter = THREE.LinearMipmapLinearFilter;
        labelTex.magFilter = THREE.LinearFilter;
        labelTex.generateMipmaps = true;
        labelTex.needsUpdate = true;
      }

      const ribbonGeo = buildVectorRibbonGeometry(mvtEntry.tile);

      const created: SemanticTileGpuAsset = {
        terrainTex,
        labelTex,
        ribbonGeo,
        lastUsedMs: performance.now(),
        pinned: shouldPin,
      };
      if (shouldPin) this.pinnedSemCache.set(semKey, created);
      else this.semCache.set(semKey, created);
      return created;
    }

    return null;
  }

  private getOrLoadRadarTile(
    z: number,
    x: number,
    y: number,
    radarUrlTemplate: string,
  ): TileCacheEntry | null {
    const n = 1 << z;
    if (y < 0 || y >= n) return null;
    const wx = ((x % n) + n) % n;
    const key = `radar|${z}|${wx}|${y}|${radarUrlTemplate}`;
    const existing = this.texCache.get(key);
    if (existing) {
      existing.lastUsedMs = performance.now();
      return existing;
    }
    if (this.texCache.size >= MAX_TEX_CACHE) {
      this.evictOldestTex(48);
    }

    const url = radarUrlTemplate
      .replace('{z}', String(z))
      .replace('{x}', String(wx))
      .replace('{y}', String(y));
    const entry: TileCacheEntry = {
      texture: null,
      status: 'loading',
      lastUsedMs: performance.now(),
    };
    this.texCache.set(key, entry);

    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const current = this.texCache.get(key);
      if (!current) return;
      const tex = new THREE.Texture(img);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = this.maxAnisotropy;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.generateMipmaps = true;
      tex.needsUpdate = true;
      current.texture = tex;
      current.status = 'ready';
      this.onTileReady();
    };
    img.onerror = () => {
      const current = this.texCache.get(key);
      if (current) current.status = 'error';
    };
    img.src = url;
    return entry;
  }

  /**
   * Preloads global z=2 + initial region vector tiles immediately on website entry.
   */
  public preloadWorldAndRegion(
    _style: BasemapVariant,
    centerMx: number,
    centerMy: number,
    zoom: number,
  ) {
    if (!this.preloadedThemes.has('mvt')) {
      this.preloadedThemes.add('mvt');
      for (let ty = 0; ty < 4; ty++) {
        for (let tx = 0; tx < 4; tx++) {
          this.ensureMvtLoaded(2, tx, ty, 0.1, true);
        }
      }
    }

    const warmZ = Math.min(15, Math.max(3, Math.round(zoom)));
    const n = 1 << warmZ;
    const cx = Math.floor(centerMx * n);
    const cy = Math.floor(centerMy * n);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const ty = cy + dy;
        if (ty >= 0 && ty < n) {
          this.ensureMvtLoaded(warmZ, cx + dx, ty, 1.0, false);
        }
      }
    }
  }

  /**
   * Instantaneously updates continuous fractional zoom & theme shader uniforms on the GPU (<0.05ms).
   */
  public syncZoomAndTheme(zoom: number, mPerPx: number, style: BasemapVariant) {
    this.applyThemeToSharedUniforms(style);
    this.sharedRibbonUniforms.uZoom.value = zoom;
    this.sharedRibbonUniforms.uWorldPerPx.value = mPerPx;
  }

  /**
   * Positions all vector tile meshes & weather radar overlays relative to `anchorMx, anchorMy` inside `stableAnchorRoot`.
   */
  public update(params: {
    anchorMx: number;
    anchorMy: number;
    centerMx: number;
    centerMy: number;
    zoom: number;
    style: BasemapVariant;
    showRadar: boolean;
    radarOpacity: number;
    radarUrlTemplate?: string;
    wxLayers?: WeatherOverlaySettings;
    aspect: number;
    fovDeg: number;
    pitchDeg: number;
  }) {
    const {
      anchorMx,
      anchorMy,
      centerMx,
      centerMy,
      zoom,
      style,
      showRadar,
      radarOpacity,
      radarUrlTemplate,
      wxLayers,
      aspect,
      pitchDeg,
    } = params;

    this.applyThemeToSharedUniforms(style);
    this.sharedRibbonUniforms.uZoom.value = zoom;

    this.rasterizedThisFrame = 0;
    this.deferredRasterize = false;
    this.preloadWorldAndRegion(style, centerMx, centerMy, zoom);

    // Vector tiles max out at z=15 on MapTiler v4 and scale seamlessly via GPU vector ribbons from z=15..19.2!
    let baseZ = Math.max(2, Math.min(15, Math.round(zoom)));
    const tiltFactor = pitchDeg > 55 ? 2.15 : pitchDeg > 18 ? 1.55 : 1.18;
    const baseSpanMerc = Math.pow(2, -zoom) * 2.25;
    const halfSpanX = baseSpanMerc * Math.max(1.25, aspect * 0.98) * tiltFactor;
    const halfSpanY = baseSpanMerc * (pitchDeg > 55 ? 2.25 : pitchDeg > 18 ? 1.65 : 1.18);

    while (baseZ > 2) {
      const n = 1 << baseZ;
      const cols = Math.ceil(halfSpanX * 2 * n) + 2;
      const rows = Math.ceil(halfSpanY * 2 * n) + 2;
      if (cols * rows <= 64) break;
      baseZ--;
    }

    const neededTerrainKeys = new Set<string>();
    const neededRibbonKeys = new Set<string>();
    const neededRadarKeys = new Set<string>();
    // Keep centerMx unwrapped relative to anchorMx across the antimeridian seam so horizontal tile copies never jump!
    const effCenterMx = anchorMx + wrapDeltaMx(centerMx - anchorMx);

    // A) Vector Basemap (Terrain Mask + Crisp GPU Extruded Vector Ribbons)
    {
      const z = baseZ;
      const n = 1 << z;
      const txMin = Math.floor((effCenterMx - halfSpanX) * n) - 1;
      const txMax = Math.floor((effCenterMx + halfSpanX) * n) + 1;
      const tyMin = Math.max(0, Math.floor((centerMy - halfSpanY) * n) - 1);
      const tyMax = Math.min(n - 1, Math.floor((centerMy + halfSpanY) * n) + 1);
      const tileSizeWorld = MERCATOR_WORLD_M / n;

      for (let ty = tyMin; ty <= tyMax; ty++) {
        for (let tx = txMin; tx <= txMax; tx++) {
          const wx = ((tx % n) + n) % n;
          let asset = this.getOrBuildSemanticTile(z, wx, ty, centerMx, centerMy, z <= 2);
          let isFallback = false;
          let uvScale = 1;
          let uvOffsetX = 0;
          let uvOffsetY = 0;
          let fallbackTex: THREE.Texture | null = null;
          let ribbonOwnerKey = `${z}|${tx}|${ty}`;
          let ribbonTileSize = tileSizeWorld;
          let ribbonWorldX = ((tx + 0.5) / n - anchorMx) * MERCATOR_WORLD_M;
          let ribbonWorldZ = ((ty + 0.5) / n - anchorMy) * MERCATOR_WORLD_M;
          let activeRibbonGeo = asset?.ribbonGeo ?? null;

          if (!asset) {
            for (let dz = 1; dz <= z - 2; dz++) {
              const pz = z - dz;
              if (pz < 2) break;
              const div = 1 << dz;
              const px = Math.floor(tx / div);
              const py = Math.floor(ty / div);
              const pn = 1 << pz;
              const pwx = ((px % pn) + pn) % pn;
              const parent = this.lookupSemCache(`sem|${pz}|${pwx}|${py}`);
              if (parent) {
                asset = parent;
                uvScale = 1 / div;
                const localX = ((tx % div) + div) % div;
                const localY = ty - py * div;
                uvOffsetX = localX * uvScale;
                uvOffsetY = 1 - (localY + 1) * uvScale;
                ribbonOwnerKey = `${pz}|${px}|${py}`;
                ribbonTileSize = MERCATOR_WORLD_M / pn;
                ribbonWorldX = ((px + 0.5) / pn - anchorMx) * MERCATOR_WORLD_M;
                ribbonWorldZ = ((py + 0.5) / pn - anchorMy) * MERCATOR_WORLD_M;
                activeRibbonGeo = parent.ribbonGeo;
                break;
              }
            }
          }

          if (!asset) {
            isFallback = true;
            fallbackTex = this.getFallbackTexture(style);
          }

          const meshKey = `ter|${z}|${tx}|${ty}`;
          neededTerrainKeys.add(meshKey);
          const worldX = ((tx + 0.5) / n - anchorMx) * MERCATOR_WORLD_M;
          const worldZ = ((ty + 0.5) / n - anchorMy) * MERCATOR_WORLD_M;

          let mesh = this.activeTerrainMeshes.get(meshKey);
          if (!mesh) {
            const mat = new THREE.ShaderMaterial({
              uniforms: {
                uTex: {value: isFallback ? fallbackTex! : asset!.terrainTex},
                uLabelTex: {value: asset?.labelTex ?? this.emptyLabelTex},
                uHasLabel: {value: asset?.labelTex ? 1.0 : 0.0},
                uIsFallback: {value: isFallback ? 1.0 : 0.0},
                uUvRect: {value: new THREE.Vector4(uvOffsetX, uvOffsetY, uvScale, uvScale)},
                uLand: this.sharedTerrainUniforms.uLand,
                uWater: this.sharedTerrainUniforms.uWater,
                uVeg: this.sharedTerrainUniforms.uVeg,
                uRes: this.sharedTerrainUniforms.uRes,
                uBldg: this.sharedTerrainUniforms.uBldg,
                uLabelText: this.sharedTerrainUniforms.uLabelText,
                uLabelHalo: this.sharedTerrainUniforms.uLabelHalo,
              },
              vertexShader: `
                varying vec2 vUv;
                uniform vec4 uUvRect;
                void main() {
                  vUv = uUvRect.xy + uv * uUvRect.zw;
                  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
                }
              `,
              fragmentShader: `
                uniform sampler2D uTex;
                uniform sampler2D uLabelTex;
                uniform float uHasLabel;
                uniform float uIsFallback;
                uniform vec3 uLand;
                uniform vec3 uWater;
                uniform vec3 uVeg;
                uniform vec3 uRes;
                uniform vec3 uBldg;
                uniform vec3 uLabelText;
                uniform vec3 uLabelHalo;
                varying vec2 vUv;
                void main() {
                  vec4 texel = texture2D(uTex, vUv);
                  vec3 col = uLand;
                  if (uIsFallback > 0.5) {
                    col = mix(uLand, uBldg, clamp(texel.r * 0.25, 0.0, 1.0));
                  } else {
                    col = mix(col, uVeg, clamp(texel.g, 0.0, 1.0));
                    float resW = smoothstep(0.08, 0.36, texel.b);
                    float bldgW = smoothstep(0.46, 0.72, texel.b);
                    col = mix(col, uRes, resW * 0.9);
                    col = mix(col, uBldg, bldgW);
                    col = mix(col, uWater, clamp(texel.r, 0.0, 1.0));
                    if (uHasLabel > 0.5) {
                      vec4 lbl = texture2D(uLabelTex, vUv);
                      col = mix(col, uLabelHalo, clamp(lbl.g * 0.92, 0.0, 1.0));
                      col = mix(col, uLabelText, clamp(lbl.r, 0.0, 1.0));
                    }
                  }
                  gl_FragColor = vec4(col, 1.0);
                  #include <colorspace_fragment>
                }
              `,
              transparent: false,
              depthTest: false,
              depthWrite: false,
            });
            mesh = new THREE.Mesh(this.unitQuad, mat);
            mesh.renderOrder = -95 + Math.min(15, z);
            mesh.frustumCulled = false;
            this.group.add(mesh);
            this.activeTerrainMeshes.set(meshKey, mesh);
          } else {
            const mat = mesh.material as THREE.ShaderMaterial;
            const nextTex = isFallback ? fallbackTex! : asset!.terrainTex;
            if (mat.uniforms.uTex.value !== nextTex) mat.uniforms.uTex.value = nextTex;
            const nextLbl = asset?.labelTex ?? this.emptyLabelTex;
            if (mat.uniforms.uLabelTex.value !== nextLbl) mat.uniforms.uLabelTex.value = nextLbl;
            mat.uniforms.uHasLabel.value = asset?.labelTex ? 1.0 : 0.0;
            mat.uniforms.uIsFallback.value = isFallback ? 1.0 : 0.0;
            mat.uniforms.uUvRect.value.set(uvOffsetX, uvOffsetY, uvScale, uvScale);
          }

          mesh.position.set(worldX, 0, worldZ);
          mesh.scale.set(tileSizeWorld * 1.0015, 1, tileSizeWorld * 1.0015);

          // Vector Ribbon Geometry Mesh (renders crisp GPU roads/borders/rail/runways!)
          if (activeRibbonGeo) {
            const ribKey = `rib|${ribbonOwnerKey}`;
            neededRibbonKeys.add(ribKey);
            let rMesh = this.activeRibbonMeshes.get(ribKey);
            if (!rMesh) {
              const rMat = new THREE.ShaderMaterial({
                uniforms: {
                  uZoom: this.sharedRibbonUniforms.uZoom,
                  uWorldPerPx: this.sharedRibbonUniforms.uWorldPerPx,
                  uTileWorldSize: {value: ribbonTileSize},
                  uPalette: this.sharedRibbonUniforms.uPalette,
                },
                vertexShader: `
                  attribute vec2 aNormal;
                  attribute vec3 aSideDash;
                  attribute vec4 aSpec;
                  uniform float uZoom;
                  uniform float uWorldPerPx;
                  uniform float uTileWorldSize;
                  varying float vClass;
                  varying float vSide;
                  varying float vDash;
                  varying float vDashPeriod;
                  varying float vAlpha;
                  void main() {
                    float cls = aSpec.x;
                    float minZ = aSpec.y;
                    if (uZoom < minZ - 0.35) {
                      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
                      vAlpha = 0.0;
                      return;
                    }
                    float zoomFade = smoothstep(minZ - 0.35, minZ + 0.35, uZoom);
                    float zT = clamp((uZoom - minZ) / 7.5, 0.0, 1.0);
                    float widthPx = mix(aSpec.z, aSpec.w, zT);
                    float halfWidthTile = (widthPx * 0.55 * uWorldPerPx) / max(1.0, uTileWorldSize);
                    vec3 pos = position;
                    pos.xz += aNormal * (aSideDash.x * halfWidthTile);
                    vClass = cls;
                    vSide = aSideDash.x;
                    vDash = aSideDash.y;
                    vDashPeriod = aSideDash.z;
                    vAlpha = zoomFade;
                    gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
                  }
                `,
                fragmentShader: `
                  uniform vec3 uPalette[11];
                  varying float vClass;
                  varying float vSide;
                  varying float vDash;
                  varying float vDashPeriod;
                  varying float vAlpha;
                  void main() {
                    if (vAlpha <= 0.01) discard;
                    if (vDashPeriod > 0.0001) {
                      float phase = fract(vDash / vDashPeriod);
                      if (phase > 0.56) discard;
                    }
                    float aa = 1.0 - smoothstep(0.68, 1.0, abs(vSide));
                    int idx = int(clamp(floor(vClass + 0.5), 0.0, 10.0));
                    vec3 col = uPalette[0];
                    if (idx == 1) col = uPalette[1];
                    else if (idx == 2) col = uPalette[2];
                    else if (idx == 3) col = uPalette[3];
                    else if (idx == 4) col = uPalette[4];
                    else if (idx == 5) col = uPalette[5];
                    else if (idx == 6) col = uPalette[6];
                    else if (idx == 7) col = uPalette[7];
                    else if (idx == 8) col = uPalette[8];
                    else if (idx == 9) col = uPalette[9];
                    else if (idx == 10) col = uPalette[10];
                    gl_FragColor = vec4(col, vAlpha * aa);
                    #include <colorspace_fragment>
                  }
                `,
                transparent: true,
                depthTest: false,
                depthWrite: false,
                side: THREE.DoubleSide,
              });
              rMesh = new THREE.Mesh(activeRibbonGeo, rMat);
              rMesh.renderOrder = -72;
              rMesh.frustumCulled = false;
              this.group.add(rMesh);
              this.activeRibbonMeshes.set(ribKey, rMesh);
            } else if (rMesh.geometry !== activeRibbonGeo) {
              rMesh.geometry = activeRibbonGeo;
            }
            const rMat = rMesh.material as THREE.ShaderMaterial;
            rMat.uniforms.uTileWorldSize.value = ribbonTileSize;
            rMesh.position.set(ribbonWorldX, 0.05, ribbonWorldZ);
            rMesh.scale.set(ribbonTileSize, 1, ribbonTileSize);
          }
        }
      }
    }

    // B) Multi-Layer Weather Raster Overlays (RainViewer / Cloud Coverage / NEXRAD)
    const radarLayers: Array<{
      z: number;
      yOrder: number;
      opacity: number;
      tpl: string;
      intenseOnly: number;
      tag: string;
    }> = [];

    if (wxLayers?.cloudCoverage) {
      radarLayers.push({
        z: Math.min(6, Math.max(2, baseZ)),
        yOrder: 1,
        opacity: Math.max(0.45, radarOpacity * 0.85),
        tpl: isStaticHostingMode()
          ? 'https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/goes-east-ir-4km-900913/{z}/{x}/{y}.png'
          : './api/wtile/clouds/{z}/{x}/{y}',
        intenseOnly: 0,
        tag: 'clouds',
      });
    }
    if ((showRadar || wxLayers?.totalPrecip) && radarUrlTemplate) {
      radarLayers.push({
        z: Math.min(7, Math.max(2, baseZ)),
        yOrder: 2,
        opacity: radarOpacity,
        tpl: radarUrlTemplate,
        intenseOnly: 0,
        tag: 'precip',
      });
    }
    if (wxLayers?.intensePrecip && radarUrlTemplate) {
      const intenseTpl = radarUrlTemplate.replace(/\/2\/1_1\.png$/, '/6/1_1.png');
      radarLayers.push({
        z: Math.min(7, Math.max(2, baseZ)),
        yOrder: 3,
        opacity: Math.min(0.95, radarOpacity + 0.15),
        tpl: intenseTpl,
        intenseOnly: 1.0,
        tag: 'intense',
      });
    }
    if (wxLayers?.naRadar) {
      radarLayers.push({
        z: Math.min(8, Math.max(2, baseZ)),
        yOrder: 4,
        opacity: Math.min(0.9, radarOpacity + 0.1),
        tpl: isStaticHostingMode()
          ? 'https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/nexrad-n0q-900913/{z}/{x}/{y}.png'
          : './api/wtile/nexrad/{z}/{x}/{y}',
        intenseOnly: 0,
        tag: 'nexrad',
      });
    }

    for (const lyr of radarLayers) {
      const z = lyr.z;
      const n = 1 << z;
      const txMin = Math.floor((effCenterMx - halfSpanX) * n) - 1;
      const txMax = Math.floor((effCenterMx + halfSpanX) * n) + 1;
      const tyMin = Math.max(0, Math.floor((centerMy - halfSpanY) * n) - 1);
      const tyMax = Math.min(n - 1, Math.floor((centerMy + halfSpanY) * n) + 1);
      const tileSizeWorld = MERCATOR_WORLD_M / n;

      for (let ty = tyMin; ty <= tyMax; ty++) {
        for (let tx = txMin; tx <= txMax; tx++) {
          const wx = ((tx % n) + n) % n;
          const entry = this.getOrLoadRadarTile(z, wx, ty, lyr.tpl);
          const chosenTex = entry?.texture ?? null;
          if (!chosenTex) continue;

          const meshKey = `radar|${lyr.tag}|${z}|${tx}|${ty}|${lyr.tpl}`;
          neededRadarKeys.add(meshKey);
          let mesh = this.activeRadarMeshes.get(meshKey);
          const worldX = ((tx + 0.5) / n - anchorMx) * MERCATOR_WORLD_M;
          const worldZ = ((ty + 0.5) / n - anchorMy) * MERCATOR_WORLD_M;

          if (!mesh) {
            const mat = new THREE.ShaderMaterial({
              uniforms: {
                uTex: {value: chosenTex},
                uOpacity: {value: lyr.opacity},
                uIntenseOnly: {value: lyr.intenseOnly},
              },
              vertexShader: `
                varying vec2 vUv;
                void main() {
                  vUv = uv;
                  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
                }
              `,
              fragmentShader: `
                uniform sampler2D uTex;
                uniform float uOpacity;
                uniform float uIntenseOnly;
                varying vec2 vUv;
                void main() {
                  vec4 texel = texture2D(uTex, vUv);
                  if (uIntenseOnly > 0.5) {
                    float warmness = texel.r + texel.g * 0.45 - texel.b * 0.9;
                    if (warmness < 0.38 || texel.a < 0.2) discard;
                  }
                  gl_FragColor = vec4(texel.rgb, texel.a * uOpacity);
                  #include <colorspace_fragment>
                }
              `,
              transparent: true,
              depthTest: false,
              depthWrite: false,
            });
            mesh = new THREE.Mesh(this.unitQuad, mat);
            mesh.renderOrder = -60 + lyr.yOrder * 4;
            mesh.frustumCulled = false;
            this.group.add(mesh);
            this.activeRadarMeshes.set(meshKey, mesh);
          } else {
            const mat = mesh.material as THREE.ShaderMaterial;
            if (mat.uniforms.uTex.value !== chosenTex) mat.uniforms.uTex.value = chosenTex;
            mat.uniforms.uOpacity.value = lyr.opacity;
            mat.uniforms.uIntenseOnly.value = lyr.intenseOnly;
          }

          mesh.position.set(worldX, 0.12, worldZ);
          mesh.scale.set(tileSizeWorld * 1.0012, 1, tileSizeWorld * 1.0012);
        }
      }
    }

    for (const [k, mesh] of this.activeTerrainMeshes.entries()) {
      if (!neededTerrainKeys.has(k)) {
        this.group.remove(mesh);
        (mesh.material as THREE.Material).dispose();
        this.activeTerrainMeshes.delete(k);
      }
    }
    for (const [k, mesh] of this.activeRibbonMeshes.entries()) {
      if (!neededRibbonKeys.has(k)) {
        this.group.remove(mesh);
        (mesh.material as THREE.Material).dispose();
        this.activeRibbonMeshes.delete(k);
      }
    }
    for (const [k, mesh] of this.activeRadarMeshes.entries()) {
      if (!neededRadarKeys.has(k)) {
        this.group.remove(mesh);
        (mesh.material as THREE.Material).dispose();
        this.activeRadarMeshes.delete(k);
      }
    }

    if (this.deferredRasterize && !this.pendingContinueRaf) {
      this.pendingContinueRaf = true;
      requestAnimationFrame(() => {
        this.pendingContinueRaf = false;
        this.onTileReady();
      });
    }
  }

  public dispose() {
    for (const mesh of this.activeTerrainMeshes.values()) {
      this.group.remove(mesh);
      (mesh.material as THREE.Material).dispose();
    }
    this.activeTerrainMeshes.clear();
    for (const mesh of this.activeRibbonMeshes.values()) {
      this.group.remove(mesh);
      (mesh.material as THREE.Material).dispose();
    }
    this.activeRibbonMeshes.clear();
    for (const mesh of this.activeRadarMeshes.values()) {
      this.group.remove(mesh);
      (mesh.material as THREE.Material).dispose();
    }
    this.activeRadarMeshes.clear();

    for (const asset of this.semCache.values()) {
      asset.terrainTex.dispose();
      asset.labelTex?.dispose();
      asset.ribbonGeo?.dispose();
    }
    this.semCache.clear();
    for (const asset of this.pinnedSemCache.values()) {
      asset.terrainTex.dispose();
      asset.labelTex?.dispose();
      asset.ribbonGeo?.dispose();
    }
    this.pinnedSemCache.clear();
    for (const entry of this.texCache.values()) {
      entry.texture?.dispose();
    }
    this.texCache.clear();
    for (const tex of this.fallbackTextures.values()) {
      tex.dispose();
    }
    this.fallbackTextures.clear();
    this.emptyLabelTex.dispose();
    this.mvtCache.clear();
    this.fetchQueue = [];
    this.unitQuad.dispose();
  }
}
