import * as THREE from 'three';
import type {AirportWeather, WeatherWindPoint} from '../types/aviation';
import {latToMy, lonToMx, MERCATOR_WORLD_M, mercatorScaleAtLat, mxToLon, myToLat} from './gpuTileLayer';

export interface SatelliteCloudSample {
  lat: number;
  lon: number;
  density: number; // 0..1
  topFt: number;
  isConvective: boolean;
}

export interface CloudPuffInstance {
  x: number;
  y: number;
  z: number;
  sx: number;
  sy: number;
  sz: number;
  rotY: number;
  tintHex: string;
}

export interface PrecipStationCell {
  lat: number;
  lon: number;
  ceilingFt: number;
  kind: 'rain' | 'snow' | 'storm';
}

export interface HybridCloudFieldResult {
  puffs: CloudPuffInstance[];
  avgCloudCover: number; // 0..1
  precipStations: PrecipStationCell[];
}

let cachedCloudTex: THREE.CanvasTexture | null = null;

/**
 * Procedural soft multi-lobe volumetric cloud puff texture (zero external image dependencies).
 */
export function getVolumetricCloudTexture(): THREE.CanvasTexture {
  if (cachedCloudTex) return cachedCloudTex;

  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, size, size);
    const lobes = [
      {x: 128, y: 128, r: 96, a: 0.56},
      {x: 84, y: 136, r: 68, a: 0.48},
      {x: 172, y: 132, r: 66, a: 0.46},
      {x: 112, y: 92, r: 62, a: 0.42},
      {x: 150, y: 100, r: 58, a: 0.38},
      {x: 128, y: 152, r: 74, a: 0.44},
    ];
    for (const l of lobes) {
      const grad = ctx.createRadialGradient(l.x, l.y, l.r * 0.08, l.x, l.y, l.r);
      grad.addColorStop(0, `rgba(255, 255, 255, ${l.a})`);
      grad.addColorStop(0.5, `rgba(244, 248, 255, ${l.a * 0.65})`);
      grad.addColorStop(1, 'rgba(226, 232, 240, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(l.x, l.y, l.r, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  cachedCloudTex = tex;
  return tex;
}

const satTileCache = new Map<string, {savedAt: number; samples: SatelliteCloudSample[]}>();
const satTileInFlight = new Map<string, Promise<SatelliteCloudSample[]>>();

async function loadSatelliteTileSamples(z: number, x: number, y: number): Promise<SatelliteCloudSample[]> {
  const n = 1 << z;
  const wrappedX = ((x % n) + n) % n;
  const clampedY = Math.max(0, Math.min(n - 1, y));
  const key = `${z}/${wrappedX}/${clampedY}`;

  const cached = satTileCache.get(key);
  if (cached && Date.now() - cached.savedAt < 6 * 60_000) {
    return cached.samples;
  }
  const inflight = satTileInFlight.get(key);
  if (inflight) return inflight;

  const task = (async (): Promise<SatelliteCloudSample[]> => {
    try {
      const res = await fetch(`/api/wtile/clouds/${z}/${wrappedX}/${clampedY}`);
      if (!res.ok) return [];
      const blob = await res.blob();
      if (blob.size < 180) return [];
      const bmp = await createImageBitmap(blob);
      const S = 32;
      const canvas = document.createElement('canvas');
      canvas.width = S;
      canvas.height = S;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        bmp.close();
        return [];
      }
      ctx.drawImage(bmp, 0, 0, S, S);
      bmp.close();
      const img = ctx.getImageData(0, 0, S, S).data;
      const out: SatelliteCloudSample[] = [];
      // Stride 3 -> up to ~100 samples per tile
      for (let py = 1; py < S; py += 3) {
        for (let px = 1; px < S; px += 3) {
          const i = (py * S + px) * 4;
          const r = img[i];
          const g = img[i + 1];
          const b = img[i + 2];
          const a = img[i + 3];
          if (a < 32) continue;
          const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
          const alphaFrac = a / 255;
          const density = lum * alphaFrac;
          if (density < 0.24) continue;
          const mx = (wrappedX + (px + 0.5) / S) / n;
          const my = (clampedY + (py + 0.5) / S) / n;
          const lat = myToLat(my);
          const lon = mxToLon(mx);
          const isConvective = density > 0.72 || (b > r + 14 && lum > 0.65);
          const topFt = isConvective
            ? 28000 + Math.round((density - 0.7) * 26000)
            : 5500 + Math.round(density * 18000);
          out.push({lat, lon, density: Math.min(1, density), topFt, isConvective});
        }
      }
      satTileCache.set(key, {savedAt: Date.now(), samples: out});
      return out;
    } catch {
      return [];
    } finally {
      satTileInFlight.delete(key);
    }
  })();

  satTileInFlight.set(key, task);
  return task;
}

/**
 * Samples live GOES-IR / weather satellite cloud tiles around the viewport center.
 * Safe and throttled: triggers async fetches for the current sector and returns cached samples immediately.
 */
export async function sampleGoesSatelliteCloudTileGrid(
  centerLat: number,
  centerLon: number,
  zoom: number,
): Promise<SatelliteCloudSample[]> {
  const z = Math.max(3, Math.min(6, Math.round(zoom - 1)));
  const n = 1 << z;
  const cx = Math.floor(lonToMx(centerLon) * n);
  const cy = Math.floor(latToMy(centerLat) * n);
  const promises: Array<Promise<SatelliteCloudSample[]>> = [];
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      promises.push(loadSatelliteTileSamples(z, cx + dx, cy + dy));
    }
  }
  const chunks = await Promise.all(promises);
  return chunks.flat();
}

export function getCachedSatelliteCloudSamples(
  centerLat: number,
  centerLon: number,
  zoom: number,
): SatelliteCloudSample[] {
  const z = Math.max(3, Math.min(6, Math.round(zoom - 1)));
  const n = 1 << z;
  const cx = Math.floor(lonToMx(centerLon) * n);
  const cy = Math.floor(latToMy(centerLat) * n);
  const out: SatelliteCloudSample[] = [];
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const wx = (((cx + dx) % n) + n) % n;
      const wy = Math.max(0, Math.min(n - 1, cy + dy));
      const c = satTileCache.get(`${z}/${wx}/${wy}`);
      if (c && c.samples.length > 0) {
        for (const s of c.samples) out.push(s);
      }
    }
  }
  return out;
}

function parseMetarCloudFraction(rawMetar: string | undefined, ceilingFt: number | null): number {
  const raw = (rawMetar || '').toUpperCase();
  if (/\bOVC/.test(raw)) return 0.94;
  if (/\bBKN/.test(raw)) return 0.72;
  if (/\bSCT/.test(raw)) return 0.45;
  if (/\bFEW/.test(raw)) return 0.22;
  if (/\bTS|\bCB/.test(raw)) return 0.88;
  if (/\bRA|\bSN|\bFG/.test(raw)) return 0.82;
  if (ceilingFt !== null && ceilingFt < 24000) return 0.6;
  return 0.0;
}

export function computeCloudSunAttenuation(cloudCover01: number): number {
  const c = THREE.MathUtils.clamp(cloudCover01, 0, 1);
  return THREE.MathUtils.lerp(1.0, 0.34, Math.pow(c, 1.35));
}

export function buildHybridCloudField(params: {
  anchorMx: number;
  anchorMy: number;
  centerLat: number;
  centerLon: number;
  camZoom: number;
  isNight: boolean;
  maxPuffs: number;
  metars: AirportWeather[];
  windGrid: WeatherWindPoint[];
  satelliteSamples: SatelliteCloudSample[];
  worldAltYFn: (altFt: number, onGround: boolean, zoom: number, mScale: number) => number;
}): HybridCloudFieldResult {
  const {
    anchorMx,
    anchorMy,
    centerLat,
    centerLon,
    camZoom,
    isNight,
    maxPuffs,
    metars,
    windGrid,
    satelliteSamples,
    worldAltYFn,
  } = params;

  const puffs: CloudPuffInstance[] = [];
  const precipStations: PrecipStationCell[] = [];
  let coverSum = 0;
  let coverCount = 0;

  const baseScalePxWorld = (MERCATOR_WORLD_M / (256 * Math.pow(2, camZoom))) * 22;
  const colDayHigh = isNight ? '#475569' : '#F8FAFC';
  const colDayMid = isNight ? '#334155' : '#E2E8F0';
  const colDayLow = isNight ? '#1E293B' : '#CBD5E1';
  const colStorm = isNight ? '#1E293B' : '#64748B';

  // 1) Station-precise METAR cloud decks & convective cumulonimbus towers
  for (const wx of metars) {
    if (puffs.length >= maxPuffs - 6) break;
    const cov = parseMetarCloudFraction(wx.rawMetar, wx.ceilingFt);
    if (Math.abs(wx.lat - centerLat) < 12 && Math.abs(wx.lon - centerLon) < 16) {
      coverSum += cov;
      coverCount++;
    }
    const raw = (wx.rawMetar || '').toUpperCase();
    const isStorm = /TS|CB|TCU/.test(raw);
    const isPrecip = /RA|TS|SH|SN|DZ/.test(raw);
    if (isPrecip) {
      precipStations.push({
        lat: wx.lat,
        lon: wx.lon,
        ceilingFt: wx.ceilingFt ?? 4500,
        kind: /TS/.test(raw) ? 'storm' : /SN/.test(raw) ? 'snow' : 'rain',
      });
    }
    if (cov <= 0.08) continue;

    const mScale = mercatorScaleAtLat(wx.lat);
    const ax = (lonToMx(wx.lon) - anchorMx) * MERCATOR_WORLD_M;
    const az = (latToMy(wx.lat) - anchorMy) * MERCATOR_WORLD_M;
    const baseFt = wx.ceilingFt ?? (isStorm ? 3500 : 6500);
    const ceilY = worldAltYFn(baseFt, false, camZoom, mScale);
    const puffCount = isStorm ? 5 : cov > 0.8 ? 4 : cov > 0.4 ? 3 : 2;
    const spread = (wx.flightCategory === 'IFR' || wx.flightCategory === 'LIFR' ? 11000 : 7500) * mScale;
    const baseRad = Math.max(1500 * mScale, baseScalePxWorld);

    for (let p = 0; p < puffCount && puffs.length < maxPuffs; p++) {
      const ang = (p * 2.09 + wx.lat * 1.3 + wx.lon * 0.7) % (Math.PI * 2);
      const off = (p === 0 ? 0.12 : 0.45 + (p % 3) * 0.28) * spread;
      const yOff = isStorm && p === puffCount - 1 ? ceilY * 0.75 + 420 : p * 165;
      puffs.push({
        x: ax + Math.cos(ang) * off,
        y: ceilY + yOff,
        z: az + Math.sin(ang) * off,
        sx: baseRad * (1.25 + (p % 2) * 0.4),
        sy: baseRad * (isStorm && p === puffCount - 1 ? 0.92 : 0.36),
        sz: baseRad * (1.1 + ((p + 1) % 2) * 0.3),
        rotY: ang,
        tintHex: isStorm ? colStorm : baseFt > 14000 ? colDayHigh : baseFt > 6000 ? colDayMid : colDayLow,
      });
    }
  }

  // 2) Open-Meteo 3-layer synoptic cloud grid (Low / Mid / High)
  for (let i = 0; i < windGrid.length && puffs.length < maxPuffs - 4; i++) {
    const pt = windGrid[i];
    const low = (pt.cloudLowPct ?? pt.cloudCoverPct * 0.65) / 100;
    const mid = (pt.cloudMidPct ?? pt.cloudCoverPct * 0.5) / 100;
    const high = (pt.cloudHighPct ?? pt.cloudCoverPct * 0.4) / 100;
    const tot = Math.max(pt.cloudCoverPct / 100, low, mid, high);

    if (Math.abs(pt.lat - centerLat) < 14 && Math.abs(pt.lon - centerLon) < 18) {
      coverSum += tot;
      coverCount++;
    }
    if (pt.precipMm > 0.25 || pt.weatherCode >= 61) {
      precipStations.push({
        lat: pt.lat,
        lon: pt.lon,
        ceilingFt: 4800,
        kind: pt.weatherCode >= 95 ? 'storm' : pt.weatherCode >= 71 && pt.weatherCode <= 77 ? 'snow' : 'rain',
      });
    }

    const mScale = mercatorScaleAtLat(pt.lat);
    const gx = (lonToMx(pt.lon) - anchorMx) * MERCATOR_WORLD_M;
    const gz = (latToMy(pt.lat) - anchorMy) * MERCATOR_WORLD_M;
    const rad = Math.max(4200 * mScale, baseScalePxWorld * 1.45);

    const bands: Array<{frac: number; altFt: number; tint: string; scaleMul: number}> = [
      {frac: low, altFt: 3600, tint: pt.weatherCode >= 95 ? colStorm : colDayLow, scaleMul: 1.05},
      {frac: mid, altFt: 12500, tint: colDayMid, scaleMul: 1.25},
      {frac: high, altFt: 26500, tint: colDayHigh, scaleMul: 1.5},
    ];
    for (let b = 0; b < bands.length && puffs.length < maxPuffs; b++) {
      const band = bands[b];
      if (band.frac < 0.22) continue;
      const copies = band.frac > 0.68 ? 2 : 1;
      for (let c = 0; c < copies && puffs.length < maxPuffs; c++) {
        const ang = (i * 1.7 + b * 2.1 + c * 3.1) % (Math.PI * 2);
        const shift = c * 11000 * mScale;
        puffs.push({
          x: gx + Math.cos(ang) * shift,
          y: worldAltYFn(band.altFt, false, camZoom, mScale),
          z: gz + Math.sin(ang) * shift,
          sx: rad * band.scaleMul * (1.2 + band.frac * 0.6),
          sy: rad * 0.28,
          sz: rad * band.scaleMul * (1.0 + band.frac * 0.45),
          rotY: ang,
          tintHex: band.tint,
        });
      }
    }
  }

  // 3) GOES-IR live satellite cloud-top mosaic samples
  for (let i = 0; i < satelliteSamples.length && puffs.length < maxPuffs; i++) {
    const sat = satelliteSamples[i];
    if (Math.abs(sat.lat - centerLat) > 16 || Math.abs(sat.lon - centerLon) > 22) continue;
    const mScale = mercatorScaleAtLat(sat.lat);
    const sxPos = (lonToMx(sat.lon) - anchorMx) * MERCATOR_WORLD_M;
    const szPos = (latToMy(sat.lat) - anchorMy) * MERCATOR_WORLD_M;
    const rad = Math.max(5200 * mScale, baseScalePxWorld * 1.6);
    puffs.push({
      x: sxPos,
      y: worldAltYFn(sat.topFt, false, camZoom, mScale),
      z: szPos,
      sx: rad * (1.1 + sat.density * 0.7),
      sy: rad * (sat.isConvective ? 0.58 : 0.26),
      sz: rad * (0.95 + sat.density * 0.55),
      rotY: (sat.lat + sat.lon) * 0.35,
      tintHex: sat.isConvective ? colStorm : sat.topFt > 18000 ? colDayHigh : colDayMid,
    });
  }

  const avgCloudCover = coverCount > 0 ? THREE.MathUtils.clamp(coverSum / coverCount, 0, 1) : 0.25;
  return {puffs, avgCloudCover, precipStations};
}
