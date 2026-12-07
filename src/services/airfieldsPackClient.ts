import type {AirfieldSurfaceData} from '../types/aviation';

let packMapPromise: Promise<Map<string, AirfieldSurfaceData>> | null = null;
let cachedPackMap: Map<string, AirfieldSurfaceData> | null = null;

function resolvePackUrl(): string {
  if (typeof window === 'undefined') return '/data/airfields-pack.json';
  const base = (import.meta.env?.BASE_URL ?? '/').replace(/\/+$/, '/');
  return `${base}data/airfields-pack.json`;
}

export function getLoadedAirfieldsPackSync(): Map<string, AirfieldSurfaceData> | null {
  return cachedPackMap;
}

export function getPackedAirfieldSync(icao: string): AirfieldSurfaceData | null {
  if (!cachedPackMap) return null;
  return cachedPackMap.get(icao.toUpperCase()) ?? null;
}

export async function loadAirfieldsPack(): Promise<Map<string, AirfieldSurfaceData>> {
  if (cachedPackMap) return cachedPackMap;
  if (!packMapPromise) {
    packMapPromise = (async () => {
      const map = new Map<string, AirfieldSurfaceData>();
      try {
        const res = await fetch(resolvePackUrl(), {cache: 'force-cache'});
        if (!res.ok) return map;
        const raw = (await res.json()) as Record<string, AirfieldSurfaceData> | {airfields?: AirfieldSurfaceData[]};
        if (Array.isArray((raw as {airfields?: AirfieldSurfaceData[]}).airfields)) {
          for (const item of (raw as {airfields: AirfieldSurfaceData[]}).airfields) {
            if (item?.icao) map.set(item.icao.toUpperCase(), item);
          }
        } else if (raw && typeof raw === 'object') {
          for (const [key, item] of Object.entries(raw as Record<string, AirfieldSurfaceData>)) {
            if (item && typeof item === 'object' && Array.isArray(item.runways)) {
              map.set((item.icao || key).toUpperCase(), item);
            }
          }
        }
        cachedPackMap = map;
      } catch {
        // Fallback smoothly to live Overpass/API
      }
      return map;
    })();
  }
  return packMapPromise;
}
