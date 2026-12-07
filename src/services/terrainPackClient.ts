import {apiFetchJson, isStaticHostingMode} from './directAviationClient';

export interface TerrainGridResponse {
  lat: number;
  lon: number;
  spanDeg: number;
  gridN: number;
  heightsM: number[];
  source: string;
}

interface HubDemEntry {
  lat: number;
  lon: number;
  spanDeg: number;
  gridN: number;
  heightsM: number[];
  source: string;
}

let cachedDemPack: Record<string, HubDemEntry> | null = null;
let loadPromise: Promise<Record<string, HubDemEntry>> | null = null;
const gridMemCache = new Map<string, TerrainGridResponse>();

function resolveBaseUrl(): string {
  const base = (import.meta as unknown as {env?: {BASE_URL?: string}}).env?.BASE_URL ?? '/';
  return base.endsWith('/') ? base : `${base}/`;
}

export async function loadBundledTerrainPack(): Promise<Record<string, HubDemEntry>> {
  if (cachedDemPack) return cachedDemPack;
  if (loadPromise) return loadPromise;

  loadPromise = (async () => {
    try {
      const res = await fetch(`${resolveBaseUrl()}packs/hub-dem-pack.json`, {
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const parsed = (await res.json()) as {hubs?: Record<string, HubDemEntry>};
      cachedDemPack = parsed.hubs ?? {};
      return cachedDemPack;
    } catch {
      cachedDemPack = {};
      return cachedDemPack;
    }
  })();

  return loadPromise;
}

function sampleFromPack(
  hubs: Record<string, HubDemEntry>,
  lat: number,
  lon: number,
  spanDeg: number,
  gridN: number,
): TerrainGridResponse | null {
  for (const h of Object.values(hubs)) {
    const half = h.spanDeg * 0.5;
    if (Math.abs(lat - h.lat) <= half * 0.7 && Math.abs(lon - h.lon) <= half * 0.7) {
      const heightsM: number[] = [];
      let allInside = true;
      for (let r = 0; r < gridN; r++) {
        const rLat = lat - spanDeg * 0.5 + (r / Math.max(1, gridN - 1)) * spanDeg;
        for (let c = 0; c < gridN; c++) {
          const cLon = lon - spanDeg * 0.5 + (c / Math.max(1, gridN - 1)) * spanDeg;
          if (Math.abs(rLat - h.lat) > half || Math.abs(cLon - h.lon) > half) {
            allInside = false;
            break;
          }
          const u = ((cLon - (h.lon - half)) / h.spanDeg) * (h.gridN - 1);
          const v = ((rLat - (h.lat - half)) / h.spanDeg) * (h.gridN - 1);
          const c0 = Math.max(0, Math.min(h.gridN - 1, Math.floor(u)));
          const c1 = Math.max(0, Math.min(h.gridN - 1, c0 + 1));
          const r0 = Math.max(0, Math.min(h.gridN - 1, Math.floor(v)));
          const r1 = Math.max(0, Math.min(h.gridN - 1, r0 + 1));
          const fc = Math.max(0, Math.min(1, u - c0));
          const fr = Math.max(0, Math.min(1, v - r0));
          const h00 = h.heightsM[r0 * h.gridN + c0] ?? 0;
          const h10 = h.heightsM[r0 * h.gridN + c1] ?? 0;
          const h01 = h.heightsM[r1 * h.gridN + c0] ?? 0;
          const h11 = h.heightsM[r1 * h.gridN + c1] ?? 0;
          const top = h00 + (h10 - h00) * fc;
          const bot = h01 + (h11 - h01) * fc;
          heightsM.push(Math.round(top + (bot - top) * fr));
        }
        if (!allInside) break;
      }
      if (allInside && heightsM.length === gridN * gridN) {
        return {lat, lon, spanDeg, gridN, heightsM, source: h.source};
      }
    }
  }
  return null;
}

function buildCoastalReliefGrid(
  lat: number,
  lon: number,
  spanDeg: number,
  gridN: number,
): TerrainGridResponse {
  const heightsM: number[] = [];
  for (let r = 0; r < gridN; r++) {
    const rLat = lat - spanDeg * 0.5 + (r / Math.max(1, gridN - 1)) * spanDeg;
    for (let c = 0; c < gridN; c++) {
      const cLon = lon - spanDeg * 0.5 + (c / Math.max(1, gridN - 1)) * spanDeg;
      const ridge1 = Math.sin(rLat * 0.28 + cLon * 0.12) * Math.cos(cLon * 0.19 - rLat * 0.14);
      const ridge2 = Math.sin(rLat * 0.72 - cLon * 0.45) * 0.5 + Math.cos(rLat * 1.4 + cLon * 0.9) * 0.25;
      heightsM.push(Math.max(0, Math.round((ridge1 + ridge2 + 0.55) * 95)));
    }
  }
  return {lat, lon, spanDeg, gridN, heightsM, source: 'local-relief-model'};
}

export async function fetchTerrainElevationGrid(
  lat: number,
  lon: number,
  spanDeg = 0.40,
  gridN = 16,
): Promise<TerrainGridResponse> {
  const key = `${lat.toFixed(2)}|${lon.toFixed(2)}|${spanDeg.toFixed(2)}|${gridN}`;
  const cached = gridMemCache.get(key);
  if (cached) return cached;

  const hubs = await loadBundledTerrainPack();
  const packed = sampleFromPack(hubs, lat, lon, spanDeg, gridN);
  if (packed) {
    gridMemCache.set(key, packed);
    return packed;
  }

  if (!isStaticHostingMode()) {
    try {
      const remote = await apiFetchJson<TerrainGridResponse>(
        `/api/terrain/grid?lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}&spanDeg=${spanDeg}&n=${gridN}`,
      );
      if (Array.isArray(remote?.heightsM) && remote.heightsM.length === gridN * gridN) {
        gridMemCache.set(key, remote);
        return remote;
      }
    } catch {
      // fall through to smooth deterministic relief
    }
  }

  const fallback = buildCoastalReliefGrid(lat, lon, spanDeg, gridN);
  gridMemCache.set(key, fallback);
  return fallback;
}
