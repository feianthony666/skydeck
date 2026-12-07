import * as THREE from 'three';
import {isStaticHostingMode} from '../services/directAviationClient';

export interface AiBuildingStyleProfile {
  archetype: string;
  facadeHex: string;
  glassHex: string;
  roofHex: string;
  accentHex: string;
  glassCurtainRatio: number;
  rooftopDetailDensity: number;
  obstructionBeaconHeightM: number;
  nightEmissiveIntensity: number;
  summary: string;
  source: 'gemini-4-hydrogen' | 'deterministic-zoning';
}

const styleCache = new Map<string, AiBuildingStyleProfile>();
const facadeTextureCache = new Map<string, {albedo: THREE.CanvasTexture; emissive: THREE.CanvasTexture}>();

export function deriveRegionalArchitecturalProfile(
  lat: number,
  lon: number,
  icao?: string,
): AiBuildingStyleProfile {
  const isMiddleEast = lat > 18 && lat < 34 && lon > 34 && lon < 62;
  const isEurope = lat > 36 && lat < 62 && lon > -11 && lon < 28;
  const isEastAsia = lat > 20 && lat < 46 && lon > 100 && lon < 146;

  if (isMiddleEast) {
    return {
      archetype: 'desert-glass',
      facadeHex: '#D6CFC2',
      glassHex: '#0EA5E9',
      roofHex: '#94A3B8',
      accentHex: '#F59E0B',
      glassCurtainRatio: 0.72,
      rooftopDetailDensity: 0.65,
      obstructionBeaconHeightM: 58,
      nightEmissiveIntensity: 0.92,
      summary: `${icao ? `${icao} ` : ''}Sandstone-glass high-reflectance desert modern towers`,
      source: 'deterministic-zoning',
    };
  }
  if (isEurope) {
    return {
      archetype: 'historic-european',
      facadeHex: '#64748B',
      glassHex: '#38BDF8',
      roofHex: '#475569',
      accentHex: '#E2E8F0',
      glassCurtainRatio: 0.44,
      rooftopDetailDensity: 0.52,
      obstructionBeaconHeightM: 48,
      nightEmissiveIntensity: 0.76,
      summary: `${icao ? `${icao} ` : ''}Limestone & slate mid-rise concourses with glass atriums`,
      source: 'deterministic-zoning',
    };
  }
  if (isEastAsia) {
    return {
      archetype: 'glass-megahub',
      facadeHex: '#475569',
      glassHex: '#22D3EE',
      roofHex: '#334155',
      accentHex: '#38BDF8',
      glassCurtainRatio: 0.78,
      rooftopDetailDensity: 0.78,
      obstructionBeaconHeightM: 60,
      nightEmissiveIntensity: 1.05,
      summary: `${icao ? `${icao} ` : ''}High-density glass curtain-wall skyline & diagrid terminal`,
      source: 'deterministic-zoning',
    };
  }
  return {
    archetype: 'coastal-modern',
    facadeHex: '#4B5563',
    glassHex: '#38BDF8',
    roofHex: '#374151',
    accentHex: '#60A5FA',
    glassCurtainRatio: 0.62,
    rooftopDetailDensity: 0.6,
    obstructionBeaconHeightM: 52,
    nightEmissiveIntensity: 0.85,
    summary: `${icao ? `${icao} ` : ''}Contemporary steel-and-glass urban architectural grid`,
    source: 'deterministic-zoning',
  };
}

export async function fetchAiBuildingStyle(params: {
  lat: number;
  lon: number;
  icao?: string;
  city?: string;
  buildingCount?: number;
}): Promise<AiBuildingStyleProfile> {
  const key = `${params.lat.toFixed(2)}|${params.lon.toFixed(2)}|${(params.icao || '').toUpperCase()}`;
  const cached = styleCache.get(key);
  if (cached) return cached;

  const fallback = deriveRegionalArchitecturalProfile(params.lat, params.lon, params.icao);

  if (isStaticHostingMode()) {
    styleCache.set(key, fallback);
    return fallback;
  }

  try {
    const rawRes = await fetch('/api/buildings/enhance', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(8000),
    });
    const res = rawRes.ok
      ? ((await rawRes.json()) as Partial<AiBuildingStyleProfile>)
      : null;
    if (res && res.facadeHex && res.glassHex) {
      const merged: AiBuildingStyleProfile = {
        archetype: res.archetype || fallback.archetype,
        facadeHex: res.facadeHex,
        glassHex: res.glassHex,
        roofHex: res.roofHex || fallback.roofHex,
        accentHex: res.accentHex || fallback.accentHex,
        glassCurtainRatio: Number.isFinite(res.glassCurtainRatio)
          ? THREE.MathUtils.clamp(Number(res.glassCurtainRatio), 0.15, 0.95)
          : fallback.glassCurtainRatio,
        rooftopDetailDensity: Number.isFinite(res.rooftopDetailDensity)
          ? THREE.MathUtils.clamp(Number(res.rooftopDetailDensity), 0.1, 1.0)
          : fallback.rooftopDetailDensity,
        obstructionBeaconHeightM: Number.isFinite(res.obstructionBeaconHeightM)
          ? Math.max(30, Number(res.obstructionBeaconHeightM))
          : fallback.obstructionBeaconHeightM,
        nightEmissiveIntensity: Number.isFinite(res.nightEmissiveIntensity)
          ? THREE.MathUtils.clamp(Number(res.nightEmissiveIntensity), 0.2, 1.6)
          : fallback.nightEmissiveIntensity,
        summary: res.summary || fallback.summary,
        source: 'gemini-4-hydrogen',
      };
      styleCache.set(key, merged);
      return merged;
    }
  } catch {
    // Use deterministic zoning cleanly if GEMINI_API_KEY absent or offline
  }

  styleCache.set(key, fallback);
  return fallback;
}

/**
 * Generates paired PBR Architectural Facade Albedo + Night Window Emissive Maps
 * customized by AI urban zoning parameters (glass curtain ratio, concrete mullions, warm/cool interior lights).
 */
export function getArchitecturalFacadeTextures(
  profile: AiBuildingStyleProfile,
  maxAnisotropy = 4,
): {albedo: THREE.CanvasTexture; emissive: THREE.CanvasTexture} {
  const key = `${profile.archetype}|${profile.facadeHex}|${profile.glassHex}|${profile.glassCurtainRatio.toFixed(2)}`;
  const existing = facadeTextureCache.get(key);
  if (existing) return existing;

  const size = 256;
  const cAlb = document.createElement('canvas');
  cAlb.width = size;
  cAlb.height = size;
  const ctxA = cAlb.getContext('2d')!;

  const cEm = document.createElement('canvas');
  cEm.width = size;
  cEm.height = size;
  const ctxE = cEm.getContext('2d')!;

  ctxA.fillStyle = profile.facadeHex;
  ctxA.fillRect(0, 0, size, size);
  ctxE.fillStyle = '#000000';
  ctxE.fillRect(0, 0, size, size);

  const cols = 16;
  const rows = 16;
  const cellW = size / cols;
  const cellH = size / rows;
  const winW = cellW * THREE.MathUtils.lerp(0.46, 0.84, profile.glassCurtainRatio);
  const winH = cellH * THREE.MathUtils.lerp(0.48, 0.78, profile.glassCurtainRatio);

  for (let r = 0; r < rows; r++) {
    // Structural floor slab spandrel band
    ctxA.fillStyle = profile.roofHex;
    ctxA.fillRect(0, r * cellH, size, 2.2);

    for (let c = 0; c < cols; c++) {
      const x = c * cellW + (cellW - winW) * 0.5;
      const y = r * cellH + (cellH - winH) * 0.5 + 1;
      const hash = ((r * 31 + c * 17) % 23) / 23;

      ctxA.fillStyle = hash > 0.65 ? profile.accentHex : profile.glassHex;
      ctxA.globalAlpha = 0.72 + hash * 0.25;
      ctxA.fillRect(x, y, winW, winH);
      ctxA.globalAlpha = 1;

      if (hash > 0.42) {
        ctxE.fillStyle = hash > 0.78 ? '#FEF08A' : hash > 0.58 ? '#BAE6FD' : '#FDE68A';
        ctxE.globalAlpha = 0.45 + hash * 0.55;
        ctxE.fillRect(x + 0.5, y + 0.5, winW - 1, winH - 1);
      }
    }
  }
  ctxE.globalAlpha = 1;

  const albedo = new THREE.CanvasTexture(cAlb);
  albedo.colorSpace = THREE.SRGBColorSpace;
  albedo.wrapS = THREE.RepeatWrapping;
  albedo.wrapT = THREE.RepeatWrapping;
  albedo.repeat.set(2, 3);
  albedo.anisotropy = Math.min(8, maxAnisotropy);
  albedo.needsUpdate = true;

  const emissive = new THREE.CanvasTexture(cEm);
  emissive.colorSpace = THREE.SRGBColorSpace;
  emissive.wrapS = THREE.RepeatWrapping;
  emissive.wrapT = THREE.RepeatWrapping;
  emissive.repeat.set(2, 3);
  emissive.anisotropy = Math.min(8, maxAnisotropy);
  emissive.needsUpdate = true;

  const bundle = {albedo, emissive};
  facadeTextureCache.set(key, bundle);
  return bundle;
}
