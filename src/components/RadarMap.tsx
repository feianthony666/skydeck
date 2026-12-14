import {
  Compass,
  Layers,
  Pause,
  Play,
  RotateCcw,
  SlidersHorizontal,
} from 'lucide-react';
import React, {useEffect, useMemo, useRef, useState} from 'react';
import * as THREE from 'three';
import {RoomEnvironment} from 'three/addons/environments/RoomEnvironment.js';
import {AIRPORT_CATALOG, type RegionPreset} from '../data/aviationCatalog';
import {apiFetchJson, DEFAULT_CF_WORKER_URL} from '../services/directAviationClient';
import {haversineNm} from '../services/offlineStore';
import {AviationOverlaysManager, type AviationHudLabel} from '../three/aviationOverlays';
import {World3DBuildingsManager} from '../three/cesiumBuildingsLayer';
import {
  buildGpuAirfieldGroup,
  PersistentAirfieldStore,
  type AirfieldHudLabel,
  type GpuAirfieldGroupHandle,
} from '../three/gpuAirfieldEngine';
import {
  computeGlobeQuaternionAt,
  computeGlobeSunAndMoonDir,
  EARTH_RADIUS_M,
  globeAltM,
  GlobeEarthManager,
  globeVec3ToLatLon,
  isGlobePointVisible,
  latLonAltToGlobeVec3,
} from '../three/globeEarthEngine';
import {
  GpuTileManager,
  latToMy,
  lonToMx,
  MERCATOR_WORLD_M,
  mercatorScaleAtLat,
  mxToLon,
  myToLat,
  shortestWrappedX,
  wrapDeltaMx,
  type BasemapVariant,
} from '../three/gpuTileLayer';
import {get2DAircraftSpriteAtlas} from '../three/liveryCompositor';
import {
  computeMoonDirectionAndPhase,
  computeSolarDirection,
  createAtmosphereSkyMaterial,
} from '../three/msfsEnvironmentEngine';
import {
  buildHybridCloudField,
  computeCloudSunAttenuation,
  getCachedSatelliteCloudSamples,
  getVolumetricCloudTexture,
  sampleGoesSatelliteCloudTileGrid,
  type PrecipStationCell,
} from '../three/satelliteCloudSampler';
import {buildWorld3DAircraft, type WorldAircraftHandle} from '../three/worldAircraftPool';
import {computeRunwayWind, findNearestMetarWeather} from '../utils/airfieldGeometry';
import type {
  AirportDisruption,
  AirportMarker,
  AirportWeather,
  AtcBoundaryFeature,
  EnrouteChartResponse,
  FlightDetail,
  HazardCategory,
  LiveFlight,
  OceanicTrackSpec,
  PlaneLabelSettings,
  RadarSettings,
  RainViewerMeta,
  SelectedMapRegion,
  SigmetHazard,
  TfrRegion,
  TimeZoneBoundaryFeature,
  WeatherLayersResponse,
  WeatherOverlaySettings,
} from '../types/aviation';
import {
  getDbFlagMeta,
  getEmergencySquawkMeta,
  getFr24OperatorLogoUrl,
  resolveFr24ModelClass,
} from './aircraftIcons';
import {Button} from './ui/button';
import {Popover, PopoverContent, PopoverTrigger} from './ui/popover';
import {Separator} from './ui/separator';

export const DEFAULT_PLANE_LABELS: PlaneLabelSettings = {
  showOnGround: false,
  showAirlineLogo: false,
  showFlightNumber: true,
  showRoute: false,
  showModel: false,
  showRegistration: false,
  showModeS: false,
  showAltitude: true,
  showSpeed: false,
  showSquawk: false,
  showHeading: false,
  showPhotoOnHover: true,
  showDepartureTime: false,
  showTakeOffTime: false,
  showEta: false,
  showDistanceToDest: false,
  showRemainingTime: false,
  showLastPositionReport: false,
  allowOverlap: false,
};

export const DEFAULT_WX_LAYERS: WeatherOverlaySettings = {
  cloudCoverage: false,
  totalPrecip: false,
  intensePrecip: false,
  naRadar: false,
  windBarbs: false,
  sigwx: false,
  airmetsSigmets: false,
  airepsPireps: false,
  volcanic: true,
  turbulence: false,
  icing: false,
  lightning: false,
  fog: false,
};

export const DEFAULT_RADAR_SETTINGS: RadarSettings = {
  planeSize: 20,
  basemapStyle: 'auto',
  flightPathMode: 'all',
  aircraft3DStyle: 'livery',
  locateMeEnabled: false,
  timeDisplayMode: 'airport',
  showPlaneLabels: true,
  planeLabels: DEFAULT_PLANE_LABELS,
  wxLayers: DEFAULT_WX_LAYERS,
  showMetarDots: true,
  showSigmets: true,
  showTurbHazards: true,
  showIceHazards: true,
  showAdvisoryHazards: true,
  showRadar: false,
  radarOpacity: 0.5,
  showGroundTraffic: true,
  showDrRings: true,
  show3DBuildings: false,
  showDayNightLine: true,
  showTimeZones: true,
  showAtcBoundaries: true,
  showOceanicTracks: true,
  showHighAirways: true,
  showLowAirways: true,
  showWaypoints: true,
  preferNoWorkerMode: false,
  apiBaseUrl: '',
  cfWorkerUrl: DEFAULT_CF_WORKER_URL,
};

const BASEMAP_LABEL: Record<RadarSettings['basemapStyle'], string> = {
  auto: 'Auto MapTiler',
  'maptiler-light': 'MapTiler Light',
  'maptiler-dark': 'MapTiler Dark',
};

export const RadarSettingsPopover: React.FC<{
  settings: RadarSettings;
  onUpdateSettings: (patch: Partial<RadarSettings>) => void;
  onResetSettings: () => void;
}> = ({settings, onUpdateSettings, onResetSettings}) => {
  const pl = settings.planeLabels ?? DEFAULT_PLANE_LABELS;
  const togglePlaneLabelField = (key: Exclude<keyof PlaneLabelSettings, 'allowOverlap'>) => {
    onUpdateSettings({
      planeLabels: {
        ...pl,
        [key]: !pl[key],
        allowOverlap: false,
      },
    });
  };
  return (
  <Popover>
    <PopoverTrigger
      className="inline-flex h-8 items-center gap-1.5 rounded-full border border-border bg-secondary px-3.5 text-xs font-medium text-secondary-foreground hover:bg-accent transition-all cursor-pointer whitespace-nowrap shrink-0"
      aria-label="Open radar settings"
    >
      <SlidersHorizontal className="w-3.5 h-3.5" />
      Settings
    </PopoverTrigger>
    <PopoverContent
      side="top"
      align="center"
      className="w-[min(340px,calc(100vw-24px))] rounded-2xl p-4 space-y-4 max-h-[75vh] overflow-y-auto shadow-xl"
    >
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-xs font-semibold text-foreground">Radar &amp; Overlay Settings</h3>
          <p className="text-[11px] text-muted-foreground">Customize aircraft scale, times &amp; layers</p>
        </div>
        <Button size="sm" variant="ghost" onClick={onResetSettings}>
          <RotateCcw className="w-3 h-3" />
          Reset
        </Button>
      </div>

      <Separator />

      {/* Airplane Size Slider */}
      <div className="space-y-2">
        <div className="flex items-center justify-between text-xs">
          <span className="font-medium text-foreground">Airplane Icon Size</span>
          <span className="font-mono font-semibold text-primary tabular-nums">{settings.planeSize} px</span>
        </div>
        <input
          type="range"
          min={14}
          max={34}
          step={2}
          value={settings.planeSize}
          onChange={(e) => onUpdateSettings({planeSize: Number(e.target.value)})}
          aria-label="Airplane icon size"
          className="w-full accent-[#13233a] dark:accent-sky-400 cursor-pointer"
        />
        <div className="flex justify-between text-[10px] font-mono text-muted-foreground">
          <span>Compact (14px)</span>
          <span>Standard (20px)</span>
          <span>Large (34px)</span>
        </div>
      </div>

      {/* Flight Path Mode */}
      <div className="space-y-1.5">
        <div className="text-xs font-medium text-foreground">Flown Route Paths (FOV Only)</div>
        <div className="grid grid-cols-3 gap-1.5">
          {(['all', 'selected', 'off'] as const).map((mode) => (
            <Button
              key={mode}
              size="sm"
              variant={settings.flightPathMode === mode ? 'default' : 'outline'}
              onClick={() => onUpdateSettings({flightPathMode: mode})}
            >
              {mode === 'all' ? 'All Planes' : mode === 'selected' ? 'Selected' : 'Off'}
            </Button>
          ))}
        </div>
      </div>

      {/* Schedule Time Synchronization */}
      <div className="space-y-1.5">
        <div className="text-xs font-medium text-foreground">Airport Board Timezone</div>
        <div className="grid grid-cols-3 gap-1.5">
          {(
            [
              {id: 'airport', label: 'Airport'},
              {id: 'local', label: 'My Local'},
              {id: 'utc', label: 'UTC'},
            ] as const
          ).map((opt) => (
            <Button
              key={opt.id}
              size="sm"
              variant={settings.timeDisplayMode === opt.id ? 'default' : 'outline'}
              onClick={() => onUpdateSettings({timeDisplayMode: opt.id})}
            >
              {opt.label}
            </Button>
          ))}
        </div>
      </div>

      {/* Map Basemap */}
      <div className="space-y-1.5">
        <div className="text-xs font-medium text-foreground">Map Basemap</div>
        <div className="flex flex-wrap gap-1.5">
          {(['auto', 'maptiler-light', 'maptiler-dark'] as const).map((style) => (
            <Button
              key={style}
              size="sm"
              variant={settings.basemapStyle === style ? 'default' : 'outline'}
              onClick={() => onUpdateSettings({basemapStyle: style})}
            >
              {BASEMAP_LABEL[style]}
            </Button>
          ))}
        </div>
      </div>

      {/* 3D Aircraft Model Style */}
      <div className="space-y-1.5">
        <div className="text-xs font-medium text-foreground">3D World Aircraft Style</div>
        <div className="grid grid-cols-2 gap-1.5">
          <Button
            size="sm"
            variant={(settings.aircraft3DStyle ?? 'livery') === 'livery' ? 'default' : 'outline'}
            onClick={() => onUpdateSettings({aircraft3DStyle: 'livery'})}
          >
            Live Liveries
          </Button>
          <Button
            size="sm"
            variant={settings.aircraft3DStyle === 'airnav-yellow' ? 'default' : 'outline'}
            onClick={() => onUpdateSettings({aircraft3DStyle: 'airnav-yellow'})}
          >
            AirNav Yellow
          </Button>
        </div>
      </div>

      <Separator />

      {/* Aeronautical & World Chart Overlays */}
      <div className="space-y-2">
        <div className="text-xs font-medium text-foreground">Aeronautical Charts &amp; World Layers</div>
        <div className="grid grid-cols-2 gap-1.5">
          {(
            [
              {key: 'showDayNightLine', label: 'Day/Night Line'},
              {key: 'showTimeZones', label: 'Time Zones'},
              {key: 'showAtcBoundaries', label: 'ATC Boundaries'},
              {key: 'showOceanicTracks', label: 'Oceanic Tracks'},
              {key: 'showHighAirways', label: 'High Airways'},
              {key: 'showLowAirways', label: 'Low Airways'},
              {key: 'showWaypoints', label: 'Nav Waypoints'},
            ] as const
          ).map((item) => {
            const active = Boolean(settings[item.key]);
            return (
              <Button
                key={item.key}
                size="sm"
                variant={active ? 'default' : 'outline'}
                onClick={() => onUpdateSettings({[item.key]: !active})}
                className="justify-start"
              >
                {item.label}
              </Button>
            );
          })}
        </div>
      </div>

      <Separator />

      {/* Plane Labels & 18 Granular Fields + Strictly Locked Allow Overlap */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <div className="text-xs font-medium text-foreground">Aircraft Labels (18 Fields)</div>
          <Button
            size="sm"
            variant={settings.showPlaneLabels ? 'default' : 'outline'}
            onClick={() => onUpdateSettings({showPlaneLabels: !settings.showPlaneLabels})}
          >
            {settings.showPlaneLabels ? 'All On' : 'Sel Only'}
          </Button>
        </div>

        <div className="grid grid-cols-2 gap-1">
          {(
            [
              {key: 'showOnGround', label: 'Aircraft on Ground'},
              {key: 'showAirlineLogo', label: 'Airline Logo'},
              {key: 'showFlightNumber', label: 'Flight Number'},
              {key: 'showRoute', label: 'Route'},
              {key: 'showModel', label: 'Model'},
              {key: 'showRegistration', label: 'Registration'},
              {key: 'showModeS', label: 'Mode-S Hex'},
              {key: 'showAltitude', label: 'Altitude'},
              {key: 'showSpeed', label: 'Speed'},
              {key: 'showSquawk', label: 'Squawk'},
              {key: 'showHeading', label: 'Heading'},
              {key: 'showPhotoOnHover', label: 'Photo on Hover'},
              {key: 'showDepartureTime', label: 'Departure Time'},
              {key: 'showTakeOffTime', label: 'Take-Off Time'},
              {key: 'showEta', label: 'Estimated Arr (ETA)'},
              {key: 'showDistanceToDest', label: 'Dist to Dest'},
              {key: 'showRemainingTime', label: 'Remaining Time'},
              {key: 'showLastPositionReport', label: 'Last Pos Report'},
            ] as const
          ).map((item) => (
            <button
              key={item.key}
              type="button"
              onClick={() => togglePlaneLabelField(item.key)}
              className={`h-7 px-2 rounded-md border text-[10.5px] font-medium text-left truncate transition-colors cursor-pointer ${
                pl[item.key]
                  ? 'bg-primary text-primary-foreground border-primary'
                  : 'bg-background text-muted-foreground border-border hover:text-foreground'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        {/* Allow Overlap strictly greyed out & forced OFF */}
        <div
          className="flex items-center justify-between rounded-lg border border-border/60 bg-muted/40 px-2.5 py-1.5 opacity-50 cursor-not-allowed select-none"
          title="Disabled: Non-overlapping collision culling is permanently enforced"
        >
          <div>
            <div className="text-[11px] font-medium text-muted-foreground">Allow Label Overlap</div>
            <div className="text-[9.5px] text-muted-foreground">Locked OFF — collision culling active</div>
          </div>
          <button
            type="button"
            disabled
            aria-disabled="true"
            className="h-5 px-2 rounded-full bg-muted border border-border font-mono text-[10px] font-semibold text-muted-foreground cursor-not-allowed"
          >
            OFF
          </button>
        </div>
      </div>

      <Separator />

      {/* Map Overlay & Locate Toggles */}
      <div className="space-y-2">
        <div className="text-xs font-medium text-foreground">Map Overlays &amp; Locate</div>
        <div className="grid grid-cols-2 gap-1.5">
          {(
            [
              {key: 'locateMeEnabled', label: 'Locate Me'},
              {key: 'showMetarDots', label: 'METAR Colors'},
              {key: 'showSigmets', label: 'WX Hazards'},
              {key: 'showTurbHazards', label: 'Turbulence'},
              {key: 'showIceHazards', label: 'Icing Zones'},
              {key: 'showAdvisoryHazards', label: 'Advisories/TFR'},
              {key: 'showGroundTraffic', label: 'Ground Traffic'},
              {key: 'showDrRings', label: 'DR Rings'},
              {key: 'showRadar', label: 'Precip Radar'},
              {key: 'show3DBuildings', label: '3D Buildings (OSM/Cesium)'},
            ] as const
          ).map((item) => {
            const active = Boolean(settings[item.key]);
            return (
              <Button
                key={item.key}
                size="sm"
                variant={active ? 'default' : 'outline'}
                onClick={() => onUpdateSettings({[item.key]: !active})}
                className="justify-start"
              >
                {item.label}
              </Button>
            );
          })}
        </div>
      </div>

      {settings.showRadar && (
        <div className="space-y-1.5 pt-1">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-foreground">Radar Opacity</span>
            <span className="font-mono text-muted-foreground tabular-nums">
              {Math.round(settings.radarOpacity * 100)}%
            </span>
          </div>
          <input
            type="range"
            min={0.2}
            max={0.9}
            step={0.05}
            value={settings.radarOpacity}
            onChange={(e) => onUpdateSettings({radarOpacity: Number(e.target.value)})}
            aria-label="Precipitation radar opacity"
            className="w-full accent-[#13233a] dark:accent-sky-400 cursor-pointer"
          />
        </div>
      )}

      <Separator />

      {/* Restricted-WiFi / No-Worker Direct CORS Mode */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="text-xs font-medium text-foreground">Strict Wi-Fi / No-Worker Mode</div>
            <div className="text-[10.5px] text-muted-foreground leading-tight">
              Bypass .workers.dev relays using direct ADS-B, China FR24 relays &amp; live snapshots
            </div>
          </div>
          <Button
            size="sm"
            variant={settings.preferNoWorkerMode ? 'default' : 'outline'}
            onClick={() => onUpdateSettings({preferNoWorkerMode: !settings.preferNoWorkerMode})}
          >
            {settings.preferNoWorkerMode ? 'Enabled' : 'Off'}
          </Button>
        </div>
      </div>

      {/* Collapsed Advanced Proxy / Worker Configuration */}
      <details className="rounded-lg border border-border bg-secondary/35 px-2.5 py-2 text-xs">
        <summary className="cursor-pointer font-medium text-foreground select-none">
          Advanced Proxy &amp; Worker Settings
        </summary>
        <div className="mt-2.5 space-y-2.5">
          <div className="space-y-1">
            <div className="flex items-center justify-between text-[11px]">
              <span className="font-medium text-foreground">Cloudflare Worker URL</span>
              <span className="text-[10px] text-muted-foreground font-mono">Optional</span>
            </div>
            <input
              type="url"
              value={settings.cfWorkerUrl ?? ''}
              onChange={(e) => {
                const val = e.target.value;
                onUpdateSettings({cfWorkerUrl: val});
                try {
                  const clean = val.trim().replace(/\/+$/, '');
                  if (clean) window.localStorage.setItem('skydeck-cf-worker', clean);
                  else window.localStorage.removeItem('skydeck-cf-worker');
                } catch {
                  // ignore
                }
              }}
              placeholder={DEFAULT_CF_WORKER_URL}
              aria-label="Cloudflare Worker CORS proxy URL"
              className="h-8 w-full rounded-lg border border-input bg-background px-2.5 text-xs font-mono text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between text-[11px]">
              <span className="font-medium text-foreground">Custom Backend Relay</span>
              <span className="text-[10px] text-muted-foreground font-mono">Node / Netlify</span>
            </div>
            <input
              type="url"
              value={settings.apiBaseUrl ?? ''}
              onChange={(e) => {
                const val = e.target.value;
                onUpdateSettings({apiBaseUrl: val});
                try {
                  const clean = val.trim().replace(/\/+$/, '');
                  if (clean) window.localStorage.setItem('skydeck-api-base', clean);
                  else window.localStorage.removeItem('skydeck-api-base');
                } catch {
                  // ignore storage errors
                }
              }}
              placeholder="Optional https://your-site.netlify.app"
              aria-label="Custom SkyDeck API relay URL"
              className="h-8 w-full rounded-lg border border-input bg-background px-2.5 text-xs font-mono text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          </div>
        </div>
      </details>
    </PopoverContent>
  </Popover>
  );
};

interface RadarMapProps {
  flights: LiveFlight[];
  selectedFlight: LiveFlight | null;
  selectedFlightIds?: string[];
  multiSelectMode?: boolean;
  selectedDetail: FlightDetail | null;
  selectedAirportIcao?: string | null;
  mapAirports?: AirportMarker[];
  airports: AirportWeather[];
  sigmets: SigmetHazard[];
  tfrs?: TfrRegion[];
  disruptions?: AirportDisruption[];
  rainviewer: RainViewerMeta | null;
  activeRegion: RegionPreset;
  theme: 'dark' | 'light';
  loading?: boolean;
  plannedRoute?: {originLat: number; originLon: number; destLat: number; destLon: number} | null;
  userLocation?: {lat: number; lon: number; label?: string} | null;
  flyToLocation?: {lat: number; lon: number; zoom?: number; seq: number} | null;
  followSelected?: boolean;
  isolateSelected?: boolean;
  playbackState?: {enabled: boolean; playing: boolean; progress: number; speed: number};
  isMobilePortrait?: boolean;
  rightPanelOpen?: boolean;
  selectedFlightTrailsOnly?: boolean;
  onUserDragBreakFollow?: () => void;
  settings: RadarSettings;
  onSelectFlight: (flight: LiveFlight, opts?: {in3DMode?: boolean; multiSelect?: boolean}) => void;
  onSelectAirport: (airport: {icao: string; iata: string; name: string}) => void;
  onSelectRegion?: (region: SelectedMapRegion | null) => void;
  onBoundsChange: (
    bounds: {lamin: number; lomin: number; lamax: number; lomax: number},
    zoom: number,
  ) => void;
}

interface GeoBounds {
  south: number;
  north: number;
  west: number;
  east: number;
}

const FLT_CAT_COLOR: Record<string, string> = {
  VFR: '#16A34A',
  MVFR: '#0284C7',
  IFR: '#DC2626',
  LIFR: '#C026D3',
  UNK: '#64748B',
};

const GEOFS_ALT_STOPS: Array<{altFt: number; rgb: [number, number, number]}> = [
  {altFt: 0, rgb: [250, 204, 21]},
  {altFt: 10000, rgb: [34, 197, 94]},
  {altFt: 25000, rgb: [37, 99, 235]},
  {altFt: 30000, rgb: [124, 92, 191]},
  {altFt: 40000, rgb: [190, 24, 93]},
  {altFt: 50000, rgb: [244, 114, 182]},
];

function geofsAltitudeRgbNorm(altitudeFt: number): [number, number, number] {
  const alt = Math.max(0, altitudeFt);
  if (alt >= GEOFS_ALT_STOPS[GEOFS_ALT_STOPS.length - 1].altFt) {
    const [r, g, b] = GEOFS_ALT_STOPS[GEOFS_ALT_STOPS.length - 1].rgb;
    return [r / 255, g / 255, b / 255];
  }
  for (let i = 0; i < GEOFS_ALT_STOPS.length - 1; i++) {
    const a = GEOFS_ALT_STOPS[i];
    const b = GEOFS_ALT_STOPS[i + 1];
    if (alt >= a.altFt && alt <= b.altFt) {
      const t = (alt - a.altFt) / (b.altFt - a.altFt);
      return [
        (a.rgb[0] + (b.rgb[0] - a.rgb[0]) * t) / 255,
        (a.rgb[1] + (b.rgb[1] - a.rgb[1]) * t) / 255,
        (a.rgb[2] + (b.rgb[2] - a.rgb[2]) * t) / 255,
      ];
    }
  }
  return [0.98, 0.8, 0.08];
}

function classifySigmetCategory(sig: SigmetHazard): HazardCategory {
  if (sig.category) return sig.category;
  const text = `${sig.hazard} ${sig.rawText}`.toUpperCase();
  if (/TURB|LLWS|MTW|CAT/.test(text)) return 'turbulence';
  if (/ICE|ICG|FZLVL|FZL|MIX|CLR/.test(text)) return 'icing';
  return 'advisory';
}

function pointInGeoRing(lat: number, lon: number, ring: Array<[number, number]>): boolean {
  if (!ring || ring.length < 3) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const yi = ring[i][0];
    const xi = ring[i][1];
    const yj = ring[j][0];
    const xj = ring[j][1];
    if (Math.abs(xi - xj) > 180) continue;
    const intersect =
      yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function computeGeoRingCenter(ring: Array<[number, number]>): [number, number] {
  if (!ring || ring.length === 0) return [0, 0];
  let sumLat = 0;
  let sumLon = 0;
  for (const pt of ring) {
    sumLat += pt[0];
    sumLon += pt[1];
  }
  return [sumLat / ring.length, sumLon / ring.length];
}

type TrailPt = {lat: number; lon: number; altFt: number};

function sanitizeAndSmoothTrail(
  rawPoints: TrailPt[],
  flight: LiveFlight,
  liveLat?: number,
  liveLon?: number,
): TrailPt[][] {
  const chains: TrailPt[][] = [];
  let current: TrailPt[] = [];

  for (const pt of rawPoints) {
    if (!Number.isFinite(pt.lat) || !Number.isFinite(pt.lon)) continue;
    const prev = current[current.length - 1];
    if (prev) {
      const dLat = Math.abs(pt.lat - prev.lat);
      const dLon = Math.abs(pt.lon - prev.lon);
      if (dLat < 0.00015 && dLon < 0.00015) continue;
      // Only break into a separate chain across antimeridian or extreme teleports (>12 deg)
      if (dLat > 12.0 || dLon > 12.0) {
        if (current.length >= 2) chains.push(current);
        current = [pt];
        continue;
      }
    }
    current.push(pt);
  }

  const tipLat = liveLat ?? flight.lat;
  const tipLon = liveLon ?? flight.lon;
  if (Number.isFinite(tipLat) && Number.isFinite(tipLon)) {
    const liveTip: TrailPt = {lat: tipLat, lon: tipLon, altFt: flight.altitudeFt};
    const last = current[current.length - 1];
    if (!last) {
      current.push(liveTip);
    } else {
      const dLat = Math.abs(liveTip.lat - last.lat);
      const dLon = Math.abs(liveTip.lon - last.lon);
      if (dLat > 12.0 || dLon > 12.0) {
        if (current.length >= 2) chains.push(current);
        current = [liveTip];
      } else if (dLat > 0.00005 || dLon > 0.00005) {
        current.push(liveTip);
      } else {
        current[current.length - 1] = liveTip;
      }
    }
  }
  if (current.length >= 2) chains.push(current);
  if (chains.length === 0) return [];

  const smoothedChains: TrailPt[][] = [];
  for (const chain of chains) {
    const despiked: TrailPt[] = [chain[0]];
    for (let i = 1; i < chain.length - 1; i++) {
      const a = despiked[despiked.length - 1];
      const b = chain[i];
      const c = chain[i + 1];
      const v1x = b.lon - a.lon;
      const v1y = b.lat - a.lat;
      const v2x = c.lon - b.lon;
      const v2y = c.lat - b.lat;
      const m1 = Math.hypot(v1x, v1y);
      const m2 = Math.hypot(v2x, v2y);
      if (m1 > 0 && m2 > 0 && m1 < 0.035 && m2 < 0.035) {
        const cos = (v1x * v2x + v1y * v2y) / (m1 * m2);
        if (cos < -0.82) continue;
      }
      despiked.push(b);
    }
    despiked.push(chain[chain.length - 1]);
    if (despiked.length < 2) continue;

    // 1-pass Chaikin smoothing keeps sharp terminal turns while smoothing cruise legs
    let curr = despiked;
    if (curr.length >= 4 && curr.length <= 260) {
      const next: TrailPt[] = [curr[0]];
      for (let i = 0; i < curr.length - 1; i++) {
        const p0 = curr[i];
        const p1 = curr[i + 1];
        next.push({
          lat: 0.75 * p0.lat + 0.25 * p1.lat,
          lon: 0.75 * p0.lon + 0.25 * p1.lon,
          altFt: 0.75 * p0.altFt + 0.25 * p1.altFt,
        });
        next.push({
          lat: 0.25 * p0.lat + 0.75 * p1.lat,
          lon: 0.25 * p0.lon + 0.75 * p1.lon,
          altFt: 0.25 * p0.altFt + 0.75 * p1.altFt,
        });
      }
      next.push(curr[curr.length - 1]);
      curr = next;
    }
    smoothedChains.push(curr);
  }
  return smoothedChains;
}

function selectFlightsForZoomAndRegion(
  flights: LiveFlight[],
  bounds: GeoBounds,
  selectedFlightId: string | null,
  selectedFlightIds: Set<string>,
  isolateSelected: boolean,
  showGroundTraffic: boolean,
): LiveFlight[] {
  if (isolateSelected && (selectedFlightId || selectedFlightIds.size > 0)) {
    return flights.filter((f) => f.id === selectedFlightId || selectedFlightIds.has(f.id));
  }

  const fullLon = bounds.east - bounds.west >= 340;
  const contains = (lat: number, lon: number) => {
    if (lat < bounds.south || lat > bounds.north) return false;
    if (fullLon) return true;
    return (
      (lon >= bounds.west && lon <= bounds.east) ||
      (lon + 360 >= bounds.west && lon + 360 <= bounds.east) ||
      (lon - 360 >= bounds.west && lon - 360 <= bounds.east)
    );
  };

  // Unlimited flights rendered via single GPU InstancedMesh @ 60fps — only viewport & ground filter
  return flights.filter((f) => {
    if (f.id === selectedFlightId || selectedFlightIds.has(f.id)) return true;
    if (!showGroundTraffic && f.onGround) return false;
    return contains(f.lat, f.lon);
  });
}

interface PooledFlightState {
  flight: LiveFlight;
  sortScore: number;
  renderLat: number;
  renderLon: number;
  renderTrack: number;
  renderAltFt: number;
  drLat: number;
  drLon: number;
  drTrack: number;
  errLat: number;
  errLon: number;
  errTrack: number;
  reportedLat: number;
  reportedLon: number;
  reportedTrack: number;
  reportedContactEpoch: number;
  bankRad: number;
  lastPktMs: number;
}

interface ScreenHitTarget {
  x: number;
  y: number;
  r: number;
  flight: LiveFlight;
}

interface ProjectedAirportBadge {
  icao: string;
  iata: string;
  name: string;
  lat: number;
  lon: number;
  x: number;
  y: number;
  tier: 1 | 2 | 3;
  catColor: string;
  isSelected: boolean;
  wxCat?: string;
}

interface ProjectedPlaneTag {
  id: string;
  flightId: string;
  lat: number;
  lon: number;
  altFt: number;
  onGround: boolean;
  iconPx: number;
  x: number;
  y: number;
  line1: string;
  line2: string;
  line3: string;
  logoUrl: string;
  kind: 'emerg' | 'sel' | 'ladd' | 'mil' | 'pia' | 'std';
}

interface ProjectedSurfaceLabel extends AirfieldHudLabel {
  id: string;
  x: number;
  y: number;
}

interface ProjectedRunwayWindBadge {
  id: string;
  icao: string;
  ident: string;
  lat: number;
  lon: number;
  x: number;
  y: number;
  windDirDeg: number;
  windSpeedKts: number;
  gustKts: number | null;
  hwKts: number;
  xwKts: number;
  crosswindSide: 'L' | 'R' | '';
  favored: boolean;
  stationLabel: string;
  rawWindText: string;
}

interface TrailHoverSegment {
  lat0: number;
  lon0: number;
  alt0: number;
  spd0: number;
  lat1: number;
  lon1: number;
  alt1: number;
  spd1: number;
  y0: number;
  y1: number;
}

function distPointToSeg2D(px: number, py: number, x0: number, y0: number, x1: number, y1: number): {dist: number; t: number} {
  const vx = x1 - x0;
  const vy = y1 - y0;
  const lenSq = vx * vx + vy * vy;
  if (lenSq < 1e-4) return {dist: Math.hypot(px - x0, py - y0), t: 0};
  const t = Math.max(0, Math.min(1, ((px - x0) * vx + (py - y0) * vy) / lenSq));
  return {dist: Math.hypot(px - (x0 + t * vx), py - (y0 + t * vy)), t};
}

const FOV_DEG = 46;
const FOV_HALF_RAD = THREE.MathUtils.degToRad(FOV_DEG * 0.5);
const GROUND_PLANE = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
const GLOBE_ENTER_ZOOM = 5.65;
const MIN_ZOOM_FLAT = 1.65;
const MIN_ZOOM_GLOBE = 1.65;
const EARTH_SPHERE = new THREE.Sphere(new THREE.Vector3(0, 0, 0), EARTH_RADIUS_M);

// Reusable scratch vectors (zero per-frame GC pressure)
const _raycaster = new THREE.Raycaster();
const _ndc = new THREE.Vector2();
const _hitPt = new THREE.Vector3();
const _projVec = new THREE.Vector3();
const _dummyMatrix = new THREE.Matrix4();
const _dummyQuat = new THREE.Quaternion();
const _dummyScale = new THREE.Vector3();
const _tempColor = new THREE.Color();
const _sunDir = new THREE.Vector3(0.4, 0.65, -0.5).normalize();
const _moonDir = new THREE.Vector3(-0.35, 0.5, 0.65).normalize();
const _keyLightDir = new THREE.Vector3();
const _globeTarget = new THREE.Vector3();
const _globeUp = new THREE.Vector3();
const _globeEast = new THREE.Vector3();
const _globeNorth = new THREE.Vector3();
const _globeFwd = new THREE.Vector3();
const _globeLookPos = new THREE.Vector3();
const _globeCamOff = new THREE.Vector3();
const _globePt = new THREE.Vector3();
const _globePt2 = new THREE.Vector3();
const _globeSunWorld = new THREE.Vector3(0.4, 0.2, 0.89).normalize();
const _globeMoonWorld = new THREE.Vector3(-0.6, 0.1, -0.79).normalize();
const _colDaySun = new THREE.Color('#FFF7ED');
const _colDuskSun = new THREE.Color('#FB923C');
const _colMoonKey = new THREE.Color('#93C5FD');
const _colDayHorizon = new THREE.Color('#9EC5E6');
const _colDuskHorizon = new THREE.Color('#C47A5A');
const _colNightHorizon = new THREE.Color('#131E34');
const _colOvercastHorizon = new THREE.Color('#7C8798');

function worldAltY(altitudeFt: number, onGround: boolean, zoom: number, mercScale: number, pitchDeg: number): number {
  if (pitchDeg <= 12) return 1.65;
  if (onGround) return 0.9 * mercScale;
  const altM = Math.max(40, altitudeFt * 0.3048);
  const exag =
    zoom >= 14.5 ? 1.0 : zoom >= 12 ? 1.35 : zoom >= 9.5 ? 2.2 : zoom >= 7 ? 3.8 : 7.0;
  return altM * exag * mercScale;
}

export const RadarMap: React.FC<RadarMapProps> = ({
  flights,
  selectedFlight,
  selectedFlightIds = [],
  multiSelectMode = false,
  selectedDetail,
  selectedAirportIcao,
  mapAirports = [],
  airports,
  sigmets,
  tfrs = [],
  disruptions = [],
  rainviewer,
  activeRegion,
  theme,
  loading = false,
  plannedRoute,
  userLocation,
  flyToLocation,
  followSelected = false,
  isolateSelected = false,
  playbackState,
  isMobilePortrait = false,
  rightPanelOpen: _rightPanelOpen = false,
  selectedFlightTrailsOnly = false,
  onUserDragBreakFollow,
  settings,
  onSelectFlight,
  onSelectAirport,
  onSelectRegion,
  onBoundsChange,
}) => {
  const outerContainerRef = useRef<HTMLDivElement | null>(null);
  const mountDivRef = useRef<HTMLDivElement | null>(null);
  const hoverTooltipRef = useRef<HTMLDivElement | null>(null);
  const airportHudRef = useRef<HTMLDivElement | null>(null);
  const planeHudRef = useRef<HTMLDivElement | null>(null);

  // Zero-jiggle 60Hz direct DOM transform maps for all HUD layers
  const navDomMapRef = useRef<Map<string, HTMLSpanElement>>(new Map());
  const surfaceDomMapRef = useRef<Map<string, HTMLSpanElement>>(new Map());
  const runwayWindDomMapRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const airportDomMapRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const planeDomMapRef = useRef<Map<string, HTMLDivElement>>(new Map());

  const activeNavRef = useRef<Array<AviationHudLabel & {x: number; y: number}>>([]);
  const activeSurfRef = useRef<ProjectedSurfaceLabel[]>([]);
  const activeRunwayWindRef = useRef<ProjectedRunwayWindBadge[]>([]);
  const activeApRef = useRef<ProjectedAirportBadge[]>([]);
  const activePlaneTagsRef = useRef<ProjectedPlaneTag[]>([]);
  const wxLayersDataRef = useRef<WeatherLayersResponse | null>(null);
  const selectedTrailSegsRef = useRef<TrailHoverSegment[]>([]);
  const hoverPhotoCacheRef = useRef<Map<string, {url: string | null; requestedAt: number}>>(new Map());
  const detailMetaCacheRef = useRef<Map<string, FlightDetail>>(new Map());

  const [radarFrameIdx, setRadarFrameIdx] = useState(0);
  const [radarPlaying, setRadarPlaying] = useState(false);
  const [hudCamera, setHudCamera] = useState<{zoom: number; bearing: number; pitch: number}>({
    zoom: activeRegion.zoom,
    bearing: 0,
    pitch: 0,
  });
  const [airportBadges, setAirportBadges] = useState<ProjectedAirportBadge[]>([]);
  const [planeTags, setPlaneTags] = useState<ProjectedPlaneTag[]>([]);
  const [surfaceLabels, setSurfaceLabels] = useState<ProjectedSurfaceLabel[]>([]);
  const [runwayWindBadges, setRunwayWindBadges] = useState<ProjectedRunwayWindBadge[]>([]);
  const [navLabels, setNavLabels] = useState<Array<AviationHudLabel & {x: number; y: number}>>([]);
  const buildingsEnabledRef = useRef<boolean>(Boolean(settings.show3DBuildings));
  buildingsEnabledRef.current = Boolean(settings.show3DBuildings);

  // Live prop refs for stable 60fps WebGL loop
  const flightsRef = useRef(flights);
  flightsRef.current = flights;
  const selectedFlightRef = useRef(selectedFlight);
  selectedFlightRef.current = selectedFlight;
  const selectedFlightIdsRef = useRef<Set<string>>(new Set(selectedFlightIds));
  selectedFlightIdsRef.current = new Set(selectedFlightIds);
  const multiSelectModeRef = useRef(multiSelectMode);
  multiSelectModeRef.current = multiSelectMode;
  const selectedDetailRef = useRef(selectedDetail);
  selectedDetailRef.current = selectedDetail;
  if (selectedDetail) detailMetaCacheRef.current.set(selectedDetail.id, selectedDetail);
  const selectedAirportIcaoRef = useRef(selectedAirportIcao);
  selectedAirportIcaoRef.current = selectedAirportIcao;
  const airportsRef = useRef(airports);
  airportsRef.current = airports;
  const sigmetsRef = useRef(sigmets);
  sigmetsRef.current = sigmets;
  const tfrsRef = useRef(tfrs);
  tfrsRef.current = tfrs;
  const disruptionsRef = useRef(disruptions);
  disruptionsRef.current = disruptions;
  const rainviewerRef = useRef(rainviewer);
  rainviewerRef.current = rainviewer;
  const radarFrameIdxRef = useRef(radarFrameIdx);
  radarFrameIdxRef.current = radarFrameIdx;
  const plannedRouteRef = useRef(plannedRoute);
  plannedRouteRef.current = plannedRoute;
  const userLocationRef = useRef(userLocation);
  userLocationRef.current = userLocation;
  const followSelectedRef = useRef(followSelected);
  followSelectedRef.current = followSelected;
  const isolateSelectedRef = useRef(isolateSelected);
  isolateSelectedRef.current = isolateSelected;
  const playbackRef = useRef(playbackState);
  playbackRef.current = playbackState;
  const selectedFlightTrailsOnlyRef = useRef(selectedFlightTrailsOnly);
  selectedFlightTrailsOnlyRef.current = selectedFlightTrailsOnly;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const themeRef = useRef(theme);
  themeRef.current = theme;

  const onSelectRef = useRef(onSelectFlight);
  onSelectRef.current = onSelectFlight;
  const onSelectAirportRef = useRef(onSelectAirport);
  onSelectAirportRef.current = onSelectAirport;
  const onSelectRegionRef = useRef(onSelectRegion);
  onSelectRegionRef.current = onSelectRegion;
  const onBoundsRef = useRef(onBoundsChange);
  onBoundsRef.current = onBoundsChange;
  const onUserDragBreakFollowRef = useRef(onUserDragBreakFollow);
  onUserDragBreakFollowRef.current = onUserDragBreakFollow;

  const unifiedAirports = useMemo(() => {
    const wxMap = new Map(airports.map((a) => [a.icao, a]));
    const merged = new Map<
      string,
      {
        icao: string;
        iata: string;
        name: string;
        lat: number;
        lon: number;
        tier: 1 | 2 | 3;
        wx?: AirportWeather;
      }
    >();

    for (const a of mapAirports) {
      merged.set(a.icao, {
        icao: a.icao,
        iata: a.iata,
        name: a.name,
        lat: a.lat,
        lon: a.lon,
        tier: a.tier,
        wx: wxMap.get(a.icao),
      });
    }
    for (const spec of AIRPORT_CATALOG) {
      if (!merged.has(spec.icao)) {
        merged.set(spec.icao, {
          icao: spec.icao,
          iata: spec.iata,
          name: spec.name,
          lat: spec.lat,
          lon: spec.lon,
          tier: 1,
          wx: wxMap.get(spec.icao),
        });
      }
    }
    return Array.from(merged.values());
  }, [airports, mapAirports]);

  const unifiedAirportsRef = useRef(unifiedAirports);
  unifiedAirportsRef.current = unifiedAirports;

  const unifiedAirportCodeMap = useMemo(() => {
    const map = new Map<string, (typeof unifiedAirports)[number]>();
    for (const ap of unifiedAirports) {
      if (ap.icao) map.set(ap.icao.toUpperCase(), ap);
      if (ap.iata) map.set(ap.iata.toUpperCase(), ap);
    }
    return map;
  }, [unifiedAirports]);

  const unifiedAirportCodeMapRef = useRef(unifiedAirportCodeMap);
  unifiedAirportCodeMapRef.current = unifiedAirportCodeMap;

  // Camera state managed cleanly inside ref for GPU interpolation + inertia
  const camStateRef = useRef({
    mx: lonToMx(activeRegion.center[1]),
    my: latToMy(activeRegion.center[0]),
    zoom: activeRegion.zoom,
    bearingDeg: 0,
    pitchDeg: 0,
    elevOffsetM: 0,
    targetMx: lonToMx(activeRegion.center[1]),
    targetMy: latToMy(activeRegion.center[0]),
    targetZoom: activeRegion.zoom,
    targetBearingDeg: 0,
    targetPitchDeg: 0,
    targetElevOffsetM: 0,
    velMx: 0,
    velMy: 0,
  });

  const dirtyRef = useRef({
    trails: true,
    hazards: true,
    airfields: true,
    flights: true,
    clouds: true,
    tileAndHud: true,
    dayNight: true,
    atc: true,
    oceanic: true,
    enroute: true,
    wxLayers: true,
  });

  const clientTrailMapRef = useRef<Map<string, TrailPt[]>>(new Map());
  const flightPoolRef = useRef<Map<string, PooledFlightState>>(new Map());
  const hitTargetsRef = useRef<ScreenHitTarget[]>([]);

  // Accumulate & merge client trail breadcrumbs without discarding fresh updates
  useEffect(() => {
    const map = clientTrailMapRef.current;
    for (const f of flights) {
      const key = f.icao24 || f.id;
      const existing = map.get(key);
      const rawInc = f.trail;
      let merged: TrailPt[];
      if (rawInc && rawInc.length > 0) {
        merged = rawInc.map((t) => ({lat: t.lat, lon: t.lon, altFt: t.altFt}));
        if (existing && existing.length > 0) {
          const incLast = merged[merged.length - 1];
          for (let ei = 0; ei < existing.length && merged.length < 380; ei++) {
            const ep = existing[ei];
            const tail = merged[merged.length - 1];
            if (
              Math.hypot(ep.lat - incLast.lat, ep.lon - incLast.lon) > 0.001 &&
              Math.hypot(ep.lat - tail.lat, ep.lon - tail.lon) > 0.0005
            ) {
              merged.push(ep);
            }
          }
        }
      } else {
        merged = existing ?? [];
      }
      const last = merged[merged.length - 1];
      if (!last) {
        merged.push({lat: f.lat, lon: f.lon, altFt: f.altitudeFt});
      } else {
        const dist = Math.hypot(f.lat - last.lat, f.lon - last.lon);
        if (dist > 0.00025 && dist < 12.0) {
          merged.push({lat: f.lat, lon: f.lon, altFt: f.altitudeFt});
        } else if (dist <= 0.00025) {
          last.lat = f.lat;
          last.lon = f.lon;
          last.altFt = f.altitudeFt;
        }
      }
      if (merged.length > 400) merged.splice(0, merged.length - 400);
      if (!existing || merged !== existing) map.set(key, merged);
    }

    // Update Flight Pool with continuous dead reckoning + smooth exponential error correction
    const nowMs = performance.now();
    const nowEpochSec = Date.now() / 1000;
    const pool = flightPoolRef.current;
    const seen = new Set<string>();
    for (const f of flights) {
      seen.add(f.id);
      const isSelected = selectedFlight?.id === f.id;
      const emerg = getEmergencySquawkMeta(f.squawk);
      const sortScore = emerg
        ? 4
        : isSelected
          ? 3
          : f.isLadd
            ? 2
            : f.isMilitary
              ? 1
              : f.onGround
                ? -1
                : 0;

      // Advance reported coordinate gently by current packet age so planes match real time
      const pktAgeSec =
        f.lastContactEpoch > 0
          ? Math.max(0, Math.min(f.onGround ? 5 : 14, nowEpochSec - f.lastContactEpoch))
          : 0;
      const speedFactor = f.onGround ? Math.max(0, Math.min(1, (f.groundSpeedKts - 10) / 28)) : 1;
      let adjLat = f.lat;
      let adjLon = f.lon;
      if (!f.isEstimated && f.groundSpeedKts > (f.onGround ? 12 : 25) && pktAgeSec * speedFactor > 0.05) {
        const distNm = f.groundSpeedKts * ((pktAgeSec * speedFactor) / 3600);
        const trkRad = THREE.MathUtils.degToRad(f.trueTrackDeg);
        adjLat += (distNm / 60) * Math.cos(trkRad);
        adjLon += ((distNm / 60) * Math.sin(trkRad)) / Math.max(0.15, Math.cos(THREE.MathUtils.degToRad(f.lat)));
      }

      const existing = pool.get(f.id);
      if (existing) {
        existing.sortScore = sortScore;
        const moved =
          Math.abs(f.lat - existing.reportedLat) > 1e-6 ||
          Math.abs(f.lon - existing.reportedLon) > 1e-6 ||
          Math.abs(f.trueTrackDeg - existing.reportedTrack) > 0.2 ||
          f.lastContactEpoch !== existing.reportedContactEpoch;
        existing.flight = f;
        if (moved) {
          const jumpDist = Math.hypot(adjLat - existing.renderLat, adjLon - existing.renderLon);
          if (jumpDist > 1.2) {
            existing.errLat = 0;
            existing.errLon = 0;
            existing.errTrack = 0;
            existing.renderLat = adjLat;
            existing.renderLon = adjLon;
            existing.renderTrack = f.trueTrackDeg;
          } else {
            existing.errLat = existing.renderLat - adjLat;
            existing.errLon = existing.renderLon - adjLon;
            existing.errTrack = ((existing.renderTrack - f.trueTrackDeg + 540) % 360) - 180;
          }
          existing.drLat = adjLat;
          existing.drLon = adjLon;
          existing.drTrack = f.trueTrackDeg;
          existing.reportedLat = f.lat;
          existing.reportedLon = f.lon;
          existing.reportedTrack = f.trueTrackDeg;
          existing.reportedContactEpoch = f.lastContactEpoch;
          existing.renderAltFt = f.altitudeFt;
          existing.lastPktMs = nowMs;
        }
      } else {
        pool.set(f.id, {
          flight: f,
          sortScore,
          renderLat: adjLat,
          renderLon: adjLon,
          renderTrack: f.trueTrackDeg,
          renderAltFt: f.altitudeFt,
          drLat: adjLat,
          drLon: adjLon,
          drTrack: f.trueTrackDeg,
          errLat: 0,
          errLon: 0,
          errTrack: 0,
          reportedLat: f.lat,
          reportedLon: f.lon,
          reportedTrack: f.trueTrackDeg,
          reportedContactEpoch: f.lastContactEpoch,
          bankRad: 0,
          lastPktMs: nowMs,
        });
      }
    }
    for (const k of pool.keys()) {
      if (!seen.has(k)) pool.delete(k);
    }
    dirtyRef.current.flights = true;
    dirtyRef.current.trails = true;
  }, [flights, selectedFlight]);

  useEffect(() => {
    dirtyRef.current.trails = true;
  }, [
    selectedFlight,
    selectedFlightIds,
    selectedDetail,
    isolateSelected,
    plannedRoute,
    settings.flightPathMode,
    selectedFlightTrailsOnly,
  ]);

  useEffect(() => {
    dirtyRef.current.hazards = true;
    dirtyRef.current.clouds = true;
  }, [
    sigmets,
    tfrs,
    disruptions,
    airports,
    settings.showSigmets,
    settings.showTurbHazards,
    settings.showIceHazards,
    settings.showAdvisoryHazards,
    settings.showDrRings,
    userLocation,
    settings.locateMeEnabled,
  ]);

  useEffect(() => {
    dirtyRef.current.airfields = true;
    dirtyRef.current.dayNight = true;
    dirtyRef.current.atc = true;
    dirtyRef.current.oceanic = true;
    dirtyRef.current.enroute = true;
    dirtyRef.current.tileAndHud = true;
    dirtyRef.current.wxLayers = true;
  }, [
    theme,
    settings.basemapStyle,
    settings.aircraft3DStyle,
    settings.showDayNightLine,
    settings.showTimeZones,
    settings.showAtcBoundaries,
    settings.showOceanicTracks,
    settings.showHighAirways,
    settings.showLowAirways,
    settings.showWaypoints,
    settings.wxLayers,
  ]);

  // RainViewer auto-loop
  useEffect(() => {
    if (rainviewer && rainviewer.frames.length > 0) {
      setRadarFrameIdx(rainviewer.frames.length - 1);
    }
  }, [rainviewer]);

  useEffect(() => {
    if (!radarPlaying || !rainviewer || rainviewer.frames.length < 2) return;
    const id = window.setInterval(() => {
      setRadarFrameIdx((prev) => (prev + 1) % rainviewer.frames.length);
    }, 900);
    return () => clearInterval(id);
  }, [radarPlaying, rainviewer]);

  // Respond to region switch / flyToLocation / followSelected
  useEffect(() => {
    const cam = camStateRef.current;
    cam.targetMx = lonToMx(activeRegion.center[1]);
    cam.targetMy = latToMy(activeRegion.center[0]);
    cam.targetZoom = activeRegion.zoom;
    cam.velMx = 0;
    cam.velMy = 0;
  }, [activeRegion]);

  useEffect(() => {
    if (!flyToLocation) return;
    const cam = camStateRef.current;
    cam.targetMx = lonToMx(flyToLocation.lon);
    cam.targetMy = latToMy(flyToLocation.lat);
    if (flyToLocation.zoom !== undefined) {
      cam.targetZoom = Math.max(2.2, Math.min(19.0, flyToLocation.zoom));
    }
    cam.velMx = 0;
    cam.velMy = 0;
  }, [flyToLocation]);

  useEffect(() => {
    if (!plannedRoute) return;
    const midLat = (plannedRoute.originLat + plannedRoute.destLat) * 0.5;
    const midLon = (plannedRoute.originLon + plannedRoute.destLon) * 0.5;
    const span = Math.max(
      1,
      Math.abs(plannedRoute.originLat - plannedRoute.destLat),
      Math.abs(plannedRoute.originLon - plannedRoute.destLon),
    );
    const z = Math.max(2.6, Math.min(7.2, Math.round(9 - Math.log2(span) * 1.15)));
    const cam = camStateRef.current;
    cam.targetMx = lonToMx(midLon);
    cam.targetMy = latToMy(midLat);
    cam.targetZoom = z;
  }, [plannedRoute]);

  useEffect(() => {
    if (!followSelected || !selectedFlight) return;
    const cam = camStateRef.current;
    cam.targetMx = lonToMx(selectedFlight.lon);
    cam.targetMy = latToMy(selectedFlight.lat);
  }, [followSelected, selectedFlight?.id]);

  // Preload all AIRFIELD_CATALOG entries + visible airports once OpenStreetMap surface API works cleanly
  const airfieldStoreRef = useRef<PersistentAirfieldStore | null>(null);

  // Main WebGL2 / OpenGL Three.js Engine
  useEffect(() => {
    const container = mountDivRef.current;
    if (!container) return;

    const isSoftwareGl = (() => {
      const probe = document.createElement('canvas').getContext('webgl2');
      if (!probe) return true;
      const ext = probe.getExtension('WEBGL_debug_renderer_info');
      const param = ext ? ext.UNMASKED_RENDERER_WEBGL : probe.RENDERER;
      const gpu = String(probe.getParameter(param));
      probe.getExtension('WEBGL_lose_context')?.loseContext();
      return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
    })();

    const renderer = new THREE.WebGLRenderer({
      antialias: !isSoftwareGl,
      powerPreference: 'high-performance',
    });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, 1.5));
    renderer.shadowMap.enabled = !isSoftwareGl;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.setSize(container.clientWidth || 800, container.clientHeight || 540);
    renderer.domElement.style.display = 'block';
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    renderer.domElement.style.touchAction = 'none';
    const onWebGlContextLost = (ev: Event) => {
      ev.preventDefault();
    };
    renderer.domElement.addEventListener('webglcontextlost', onWebGlContextLost);
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#cad2d3');
    const horizonFog = new THREE.FogExp2('#9EC5E6', 0.000018);

    const pmrem = new THREE.PMREMGenerator(renderer);
    scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    pmrem.dispose();

    const hemi = new THREE.HemisphereLight('#E0F2FE', '#1E293B', 1.0);
    scene.add(hemi);
    const sun = new THREE.DirectionalLight('#FFF7ED', 1.55);
    sun.position.set(1200, 2200, 800);
    sun.castShadow = !isSoftwareGl;
    sun.shadow.mapSize.set(isSoftwareGl ? 512 : 2048, isSoftwareGl ? 512 : 2048);
    sun.shadow.camera.near = 20;
    sun.shadow.camera.far = 14000;
    sun.shadow.camera.left = -800;
    sun.shadow.camera.right = 800;
    sun.shadow.camera.top = 800;
    sun.shadow.camera.bottom = -800;
    sun.shadow.bias = -0.0005;
    sun.shadow.normalBias = 0.025;
    sun.shadow.radius = 2.5;
    scene.add(sun);
    scene.add(sun.target);

    // Astronomical Sky & Horizon Dome (always draws first, encloses camera so it never clips terrain)
    const skyGeo = new THREE.SphereGeometry(420000, 40, 26);
    const skyMat = createAtmosphereSkyMaterial();
    skyMat.depthTest = false;
    skyMat.depthWrite = false;
    const skyDome = new THREE.Mesh(skyGeo, skyMat);
    skyDome.frustumCulled = false;
    skyDome.renderOrder = -200;
    skyDome.visible = false;
    scene.add(skyDome);

    const wInit = container.clientWidth || 800;
    const hInit = container.clientHeight || 540;
    const camera = new THREE.PerspectiveCamera(FOV_DEG, wInit / hInit, 5, 500000);

    // Stable world anchor root:
    // Basemap tiles, airfields/runways, buildings, overlays, hazards, trails & clouds ALL share ONE GPU matrix!
    // Runways and map tiles move identically per frame with ZERO drift!
    const stableAnchorRoot = new THREE.Group();
    scene.add(stableAnchorRoot);
    const initCam = camStateRef.current;
    const worldAnchorRef = {mx: initCam.mx, my: initCam.my};

    const maxAniso = renderer.capabilities.getMaxAnisotropy();
    const globeEarth = new GlobeEarthManager(maxAniso);
    scene.add(globeEarth.group);
    const tileManager = new GpuTileManager(maxAniso, () => {
      dirtyRef.current.tileAndHud = true;
    });
    stableAnchorRoot.add(tileManager.getGroup());

    // Preload global vector tiles immediately on website entry
    const resolveEffectiveStyle = (): BasemapVariant => {
      const s = settingsRef.current;
      if (s.basemapStyle === 'maptiler-dark') return 'maptiler-dark';
      if (s.basemapStyle === 'maptiler-light') return 'maptiler-light';
      return themeRef.current === 'dark' ? 'maptiler-dark' : 'maptiler-light';
    };
    tileManager.preloadWorldAndRegion(resolveEffectiveStyle(), initCam.mx, initCam.my, initCam.zoom);

    const aviationOverlays = new AviationOverlaysManager();
    stableAnchorRoot.add(aviationOverlays.root);

    // Fetch Global ATC/FIR Boundaries, Time Zones, Live NAT/PACOT Oceanic Tracks & Weather Layers
    let lastEnrouteQueryKey = '';
    let lastEnrouteFetchMs = 0;
    let enrouteFetchInFlight = false;
    let lastWxLayerKey = '';
    let lastWxLayerFetchMs = 0;
    let wxLayerFetchInFlight = false;
    let dirtyTimezones = false;
    let dirtyWxLayers = false;

    void apiFetchJson<{boundaries?: AtcBoundaryFeature[]}>('/api/nav/atc-boundaries')
      .then((res) => {
        if (!disposed && res?.boundaries?.length) {
          aviationOverlays.setAtcBoundaries(res.boundaries);
          dirtyRef.current.atc = true;
        }
      })
      .catch(() => {});

    void apiFetchJson<{timezones?: TimeZoneBoundaryFeature[]}>('/api/nav/timezones')
      .then((res) => {
        if (!disposed && res?.timezones?.length) {
          aviationOverlays.setTimeZones(res.timezones);
          dirtyTimezones = true;
        }
      })
      .catch(() => {});

    const fetchOceanic = () => {
      void apiFetchJson<{tracks?: OceanicTrackSpec[]}>('/api/nav/oceanic-tracks')
        .then((res) => {
          if (!disposed && res?.tracks?.length) {
            aviationOverlays.setOceanicTracks(res.tracks);
            dirtyRef.current.oceanic = true;
          }
        })
        .catch(() => {});
    };
    fetchOceanic();
    const oceanicTimer = window.setInterval(fetchOceanic, 15 * 60_000);
    const dayNightTimer = window.setInterval(() => {
      dirtyRef.current.dayNight = true;
    }, 60_000);

    const airfieldsRoot = new THREE.Group();
    stableAnchorRoot.add(airfieldsRoot);
    const buildingsManager = new World3DBuildingsManager(() => {
      dirtyRef.current.tileAndHud = true;
    });
    stableAnchorRoot.add(buildingsManager.getGroup());
    const hazardsRoot = new THREE.Group();
    stableAnchorRoot.add(hazardsRoot);
    const trailsRoot = new THREE.Group();
    stableAnchorRoot.add(trailsRoot);

    // Pre-allocated batched GPU LineSegments for all flight trails (zero per-flight geometries!)
    const MAX_BG_TRAIL_SEGS = 90000;
    const bgTrailPos = new Float32Array(MAX_BG_TRAIL_SEGS * 6);
    const bgTrailCol = new Float32Array(MAX_BG_TRAIL_SEGS * 6);
    const bgTrailGeo = new THREE.BufferGeometry();
    bgTrailGeo.setAttribute('position', new THREE.BufferAttribute(bgTrailPos, 3));
    bgTrailGeo.setAttribute('color', new THREE.BufferAttribute(bgTrailCol, 3));
    bgTrailGeo.setDrawRange(0, 0);
    const bgTrailMat = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
    });
    const bgTrailLines = new THREE.LineSegments(bgTrailGeo, bgTrailMat);
    bgTrailLines.frustumCulled = false;
    bgTrailLines.renderOrder = 8;
    trailsRoot.add(bgTrailLines);

    const MAX_SEL_TRAIL_SEGS = 24000;
    const selTrailPos = new Float32Array(MAX_SEL_TRAIL_SEGS * 6);
    const selTrailCol = new Float32Array(MAX_SEL_TRAIL_SEGS * 6);
    const selTrailGeo = new THREE.BufferGeometry();
    selTrailGeo.setAttribute('position', new THREE.BufferAttribute(selTrailPos, 3));
    selTrailGeo.setAttribute('color', new THREE.BufferAttribute(selTrailCol, 3));
    selTrailGeo.setDrawRange(0, 0);
    const selTrailMat = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.96,
      depthWrite: false,
    });
    const selTrailLines = new THREE.LineSegments(selTrailGeo, selTrailMat);
    selTrailLines.frustumCulled = false;
    selTrailLines.renderOrder = 11;
    trailsRoot.add(selTrailLines);

    const routeDashGroup = new THREE.Group();
    trailsRoot.add(routeDashGroup);

    const cloudsRoot = new THREE.Group();
    stableAnchorRoot.add(cloudsRoot);
    const precipRoot = new THREE.Group();
    scene.add(precipRoot);
    const aircraftRoot = new THREE.Group();
    scene.add(aircraftRoot);

    // Live 60Hz connector tip from last selected flight trail point to moving aircraft nose
    const selectedTipPositions = new Float32Array(6);
    const selectedTipGeo = new THREE.BufferGeometry();
    selectedTipGeo.setAttribute('position', new THREE.BufferAttribute(selectedTipPositions, 3));
    const selectedTipMat = new THREE.LineBasicMaterial({color: '#F59E0B', transparent: true, opacity: 0.96});
    const selectedTipLine = new THREE.Line(selectedTipGeo, selectedTipMat);
    selectedTipLine.frustumCulled = false;
    selectedTipLine.renderOrder = 12;
    selectedTipLine.visible = false;
    scene.add(selectedTipLine);
    let selectedLastTrailPt: TrailPt | null = null;

    const builtAirfields = new Map<string, {handle: GpuAirfieldGroupHandle; versionTag: string; lastSeen: number}>();
    const airfieldStore = new PersistentAirfieldStore(() => {
      dirtyRef.current.airfields = true;
    });
    airfieldStoreRef.current = airfieldStore;

    // Immediately preload ALL catalog airfields from IndexedDB + background OSM fetch at website entry!
    airfieldStore.preloadCatalogAirfields(myToLat(initCam.my), mxToLon(initCam.mx));

    // Aircraft GPU Pools:
    // 1) WebGL2 Attribute-Driven InstancedBufferGeometry Aircraft Sprites (rotation & scale in GLSL!)
    const MAX_2D_PLANES = 24000;
    const atlas = get2DAircraftSpriteAtlas(maxAniso);
    const baseSpriteQuad = new THREE.PlaneGeometry(1, 1);
    baseSpriteQuad.rotateX(-Math.PI / 2);
    const plane2DGeo = new THREE.InstancedBufferGeometry();
    plane2DGeo.index = baseSpriteQuad.index;
    plane2DGeo.attributes.position = baseSpriteQuad.attributes.position;
    plane2DGeo.attributes.uv = baseSpriteQuad.attributes.uv;
    baseSpriteQuad.dispose();

    const instPosAttr = new THREE.InstancedBufferAttribute(new Float32Array(MAX_2D_PLANES * 3), 3);
    instPosAttr.setUsage(THREE.DynamicDrawUsage);
    const instMetaAttr = new THREE.InstancedBufferAttribute(new Float32Array(MAX_2D_PLANES * 4), 4);
    instMetaAttr.setUsage(THREE.DynamicDrawUsage);
    const instColorAttr = new THREE.InstancedBufferAttribute(new Float32Array(MAX_2D_PLANES * 3), 3);
    instColorAttr.setUsage(THREE.DynamicDrawUsage);
    plane2DGeo.setAttribute('aInstPos', instPosAttr);
    plane2DGeo.setAttribute('aInstMeta', instMetaAttr);
    plane2DGeo.setAttribute('aInstColor', instColorAttr);
    plane2DGeo.instanceCount = 0;

    const spriteAtlasMat = new THREE.ShaderMaterial({
      uniforms: {
        uAtlas: {value: atlas.texture},
        uCellCount: {value: atlas.cellCount},
        uGlobeMode: {value: 0.0},
      },
      vertexShader: `
        attribute vec3 aInstPos;
        attribute vec4 aInstMeta;
        attribute vec3 aInstColor;
        uniform float uGlobeMode;
        varying vec2 vUv;
        varying float vCell;
        varying vec3 vFill;
        void main() {
          vUv = uv;
          vCell = aInstMeta.z;
          vFill = aInstColor;
          float rot = aInstMeta.x;
          float sz = aInstMeta.y;
          float c = cos(rot);
          float s = sin(rot);
          vec3 p = position * sz;
          vec3 off = vec3(p.x * c + p.z * s, p.y, -p.x * s + p.z * c);
          vec3 worldP;
          if (uGlobeMode > 0.5) {
            vec3 up = normalize(aInstPos);
            vec3 eastRaw = vec3(up.z, 0.0, -up.x);
            float xzLen = length(eastRaw);
            vec3 east = xzLen > 0.0005 ? eastRaw / xzLen : vec3(1.0, 0.0, 0.0);
            vec3 north = normalize(cross(up, east));
            worldP = aInstPos + east * off.x + up * off.y - north * off.z;
          } else {
            worldP = aInstPos + off;
          }
          gl_Position = projectionMatrix * modelViewMatrix * vec4(worldP, 1.0);
        }
      `,
      fragmentShader: `
        uniform sampler2D uAtlas;
        uniform float uCellCount;
        varying vec2 vUv;
        varying float vCell;
        varying vec3 vFill;
        void main() {
          float cell = floor(vCell + 0.5);
          vec2 uv = vec2((cell + vUv.x) / uCellCount, vUv.y);
          vec4 tex = texture2D(uAtlas, uv);
          if (tex.a < 0.08) discard;
          // Preserve crisp dark outline from atlas while tinting white aircraft fill cleanly
          vec3 rgb = tex.rgb * mix(vec3(1.0), vFill, step(0.35, tex.r));
          gl_FragColor = vec4(rgb, tex.a);
          #include <colorspace_fragment>
        }
      `,
      transparent: true,
      depthTest: false,
      depthWrite: false,
    });
    const plane2DInst = new THREE.Mesh(plane2DGeo, spriteAtlasMat);
    plane2DInst.frustumCulled = false;
    plane2DInst.renderOrder = 21;
    aircraftRoot.add(plane2DInst);

    const MAX_RING_INSTANCES = 512;
    const baseRingQuad = new THREE.RingGeometry(0.62, 0.74, 24);
    baseRingQuad.rotateX(-Math.PI / 2);
    const ringGeo = new THREE.InstancedBufferGeometry();
    ringGeo.index = baseRingQuad.index;
    ringGeo.attributes.position = baseRingQuad.attributes.position;
    baseRingQuad.dispose();

    const ringPosAttr = new THREE.InstancedBufferAttribute(new Float32Array(MAX_RING_INSTANCES * 3), 3);
    ringPosAttr.setUsage(THREE.DynamicDrawUsage);
    const ringSizeAttr = new THREE.InstancedBufferAttribute(new Float32Array(MAX_RING_INSTANCES), 1);
    ringSizeAttr.setUsage(THREE.DynamicDrawUsage);
    const ringColorAttr = new THREE.InstancedBufferAttribute(new Float32Array(MAX_RING_INSTANCES * 3), 3);
    ringColorAttr.setUsage(THREE.DynamicDrawUsage);
    ringGeo.setAttribute('aRingPos', ringPosAttr);
    ringGeo.setAttribute('aRingSize', ringSizeAttr);
    ringGeo.setAttribute('aRingCol', ringColorAttr);
    ringGeo.instanceCount = 0;

    const ringInstMat = new THREE.ShaderMaterial({
      uniforms: {
        uGlobeMode: {value: 0.0},
      },
      vertexShader: `
        attribute vec3 aRingPos;
        attribute float aRingSize;
        attribute vec3 aRingCol;
        uniform float uGlobeMode;
        varying vec3 vCol;
        void main() {
          vCol = aRingCol;
          vec3 p = position * aRingSize;
          vec3 worldP;
          if (uGlobeMode > 0.5) {
            vec3 up = normalize(aRingPos);
            vec3 eastRaw = vec3(up.z, 0.0, -up.x);
            float xzLen = length(eastRaw);
            vec3 east = xzLen > 0.0005 ? eastRaw / xzLen : vec3(1.0, 0.0, 0.0);
            vec3 north = normalize(cross(up, east));
            worldP = aRingPos + east * p.x + up * p.y - north * p.z;
          } else {
            worldP = aRingPos + p;
          }
          gl_Position = projectionMatrix * modelViewMatrix * vec4(worldP, 1.0);
        }
      `,
      fragmentShader: `
        varying vec3 vCol;
        void main() {
          gl_FragColor = vec4(vCol, 0.92);
          #include <colorspace_fragment>
        }
      `,
      transparent: true,
      depthTest: false,
      depthWrite: false,
    });
    const ringInst = new THREE.Mesh(ringGeo, ringInstMat);
    ringInst.frustumCulled = false;
    ringInst.renderOrder = 20;
    aircraftRoot.add(ringInst);

    const stemMat = new THREE.LineBasicMaterial({color: '#38BDF8', transparent: true, opacity: 0.55});
    const stemGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0, -1, 0),
    ]);
    const groundShadowGeo = new THREE.CircleGeometry(0.32, 12);
    groundShadowGeo.rotateX(-Math.PI / 2);
    const groundShadowMat = new THREE.MeshBasicMaterial({color: '#000000', transparent: true, opacity: 0.35, depthWrite: false});

    const world3DPool = new Map<
      string,
      {
        handle: WorldAircraftHandle;
        stem: THREE.Line;
        shadow: THREE.Mesh;
      }
    >();

    // Instanced 3D METAR + Open-Meteo + GOES Satellite Volumetric Clouds
    const MAX_CLOUDS = 420;
    const cloudUnitGeo = new THREE.SphereGeometry(1, 12, 8);
    cloudUnitGeo.scale(2.3, 0.56, 1.75);
    const cloudMat = new THREE.MeshStandardMaterial({
      color: '#FFFFFF',
      map: getVolumetricCloudTexture(),
      transparent: true,
      opacity: 0.72,
      alphaTest: 0.02,
      roughness: 0.94,
      metalness: 0.01,
      depthWrite: false,
    });
    const cloudInst = new THREE.InstancedMesh(cloudUnitGeo, cloudMat, MAX_CLOUDS);
    cloudInst.frustumCulled = false;
    cloudInst.count = 0;
    cloudInst.renderOrder = 14;
    cloudsRoot.add(cloudInst);
    let activePrecipStations: PrecipStationCell[] = [];
    let avgCloudCover01 = 0.25;
    let lastSatSampleKey = '';
    let lastSatSampleMs = 0;

    // 3D Live Falling Precipitation Rain/Snow Shafts
    const MAX_PRECIP_DROPS = 420;
    const precipPos = new Float32Array(MAX_PRECIP_DROPS * 6);
    const precipGeo = new THREE.BufferGeometry();
    precipGeo.setAttribute('position', new THREE.BufferAttribute(precipPos, 3));
    const precipMat = new THREE.LineBasicMaterial({
      color: '#60A5FA',
      transparent: true,
      opacity: 0.58,
      depthWrite: false,
    });
    const precipLines = new THREE.LineSegments(precipGeo, precipMat);
    precipLines.frustumCulled = false;
    precipLines.renderOrder = 13;
    precipLines.visible = false;
    precipRoot.add(precipLines);

    // Helper: update Three.js PerspectiveCamera from camStateRef (Flat Mercator OR 3D WGS84 Globe)
    const syncCameraTransform = () => {
      const cam = camStateRef.current;
      const w = container.clientWidth || 800;
      const h = container.clientHeight || 540;
      const centerLat = myToLat(cam.my);
      const centerLon = mxToLon(cam.mx);
      const mPerPx = MERCATOR_WORLD_M / (256 * Math.pow(2, cam.zoom));
      const halfSpanY = 0.5 * h * mPerPx;
      const camDist = halfSpanY / Math.tan(FOV_HALF_RAD);
      const isGlobe = cam.zoom < GLOBE_ENTER_ZOOM;

      if (isGlobe) {
        const latR = THREE.MathUtils.degToRad(centerLat);
        const lonR = THREE.MathUtils.degToRad(centerLon);
        const cosLat = Math.cos(latR);
        const sinLat = Math.sin(latR);
        const cosLon = Math.cos(lonR);
        const sinLon = Math.sin(lonR);
        const cosCenterLat = Math.max(0.24, cosLat);
        const maxGlobeDist = 21_500_000;
        const globeSurfDist = maxGlobeDist * Math.tanh((camDist * cosCenterLat) / maxGlobeDist);

        const pitchWeight = THREE.MathUtils.smoothstep(cam.pitchDeg, 6, 20);
        const zoomCenterOut = THREE.MathUtils.smoothstep(GLOBE_ENTER_ZOOM - cam.zoom, 0.2, 3.4);
        const centerBlend = zoomCenterOut * (0.35 + 0.65 * pitchWeight);
        const effPitchRad = THREE.MathUtils.degToRad(
          cam.pitchDeg * (1 - 0.68 * zoomCenterOut * pitchWeight),
        );
        const bearRad = THREE.MathUtils.degToRad(cam.bearingDeg);

        _globeUp.set(cosLat * sinLon, sinLat, cosLat * cosLon).normalize();
        _globeEast.set(cosLon, 0, -sinLon).normalize();
        _globeNorth.set(-sinLat * sinLon, cosLat, -sinLat * cosLon).normalize();
        _globeFwd
          .set(
            _globeNorth.x * Math.cos(bearRad) + _globeEast.x * Math.sin(bearRad),
            _globeNorth.y * Math.cos(bearRad) + _globeEast.y * Math.sin(bearRad),
            _globeNorth.z * Math.cos(bearRad) + _globeEast.z * Math.sin(bearRad),
          )
          .normalize();

        _globeTarget.copy(_globeUp).multiplyScalar(EARTH_RADIUS_M);
        _globeCamOff
          .copy(_globeUp)
          .multiplyScalar(Math.cos(effPitchRad))
          .addScaledVector(_globeFwd, -Math.sin(effPitchRad))
          .multiplyScalar(globeSurfDist);
        _globeLookPos.copy(_globeTarget).multiplyScalar(1 - 0.88 * centerBlend);

        camera.aspect = w / Math.max(1, h);
        camera.near = Math.max(3500, globeSurfDist * 0.02);
        camera.far = Math.max(85_000_000, globeSurfDist * 14);
        camera.updateProjectionMatrix();

        camera.position.copy(_globeTarget).add(_globeCamOff);
        camera.up.copy(_globeFwd);
        camera.lookAt(_globeLookPos);
        camera.updateMatrixWorld(true);

        return {camDist: globeSurfDist, mPerPx, centerLat, w, h, isGlobe: true};
      }

      const pitchRad = THREE.MathUtils.degToRad(cam.pitchDeg);
      const bearRad = THREE.MathUtils.degToRad(cam.bearingDeg);
      const fwdX = Math.sin(bearRad);
      const fwdZ = -Math.cos(bearRad);
      const horiz = camDist * Math.sin(pitchRad);
      const vert = Math.max(8, camDist * Math.cos(pitchRad) + cam.elevOffsetM);
      const targetY = Math.max(0, cam.elevOffsetM * 0.65);

      camera.aspect = w / Math.max(1, h);
      camera.near = Math.max(2, Math.min(camDist * 0.015, vert * 0.1));
      camera.far = Math.max(360000, camDist * 24);
      camera.updateProjectionMatrix();

      camera.position.set(-fwdX * horiz, vert, -fwdZ * horiz);
      camera.up.set(fwdX, 0, fwdZ);
      camera.lookAt(0, targetY, 0);
      camera.updateMatrixWorld(true);

      return {camDist, mPerPx, centerLat, w, h, isGlobe: false};
    };

    const rayToGround = (clientX: number, clientY: number, out: THREE.Vector3): boolean => {
      const rect = renderer.domElement.getBoundingClientRect();
      _ndc.x = ((clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
      _ndc.y = -((clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1;
      _raycaster.setFromCamera(_ndc, camera);
      const hit = _raycaster.ray.intersectPlane(GROUND_PLANE, out);
      if (!hit) return false;
      // Reject grazing horizon hits too far away
      if (hit.length() > camera.far * 0.45) return false;
      return true;
    };

    const rayToGlobeSphere = (clientX: number, clientY: number, out: THREE.Vector3): boolean => {
      const rect = renderer.domElement.getBoundingClientRect();
      _ndc.x = ((clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
      _ndc.y = -((clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1;
      _raycaster.setFromCamera(_ndc, camera);
      const hit = _raycaster.ray.intersectSphere(EARTH_SPHERE, out);
      return Boolean(hit);
    };

    // Interactive Pointer & Wheel Controls (Pan, Cursor-Pinned Zoom, Right/Shift Bearing+Pitch)
    let dragMode: 'none' | 'pan' | 'orbit' = 'none';
    let lastClientX = 0;
    let lastClientY = 0;
    let downClientX = 0;
    let downClientY = 0;
    let lastMoveTime = 0;
    const pointers = new Map<number, {x: number; y: number}>();
    let prevPinchDist = 0;
    let prevPinchAngle = 0;
    let prevPinchMidX = 0;
    let prevPinchMidY = 0;
    let disposed = false;

    const canvasEl = renderer.domElement;

    const wheelAnchor = {
      active: false,
      anchorMx: 0,
      anchorMy: 0,
      startZoom: 0,
      startDMx: 0,
      startDMy: 0,
      expiresAt: 0,
    };

    const onPointerDown = (e: PointerEvent) => {
      canvasEl.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, {x: e.clientX, y: e.clientY});
      const cam = camStateRef.current;
      wheelAnchor.active = false;

      if (pointers.size === 2) {
        dragMode = 'none';
        const pts = Array.from(pointers.values());
        prevPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        prevPinchAngle = Math.atan2(pts[1].y - pts[0].y, pts[1].x - pts[0].x);
        prevPinchMidX = (pts[0].x + pts[1].x) * 0.5;
        prevPinchMidY = (pts[0].y + pts[1].y) * 0.5;
        onUserDragBreakFollowRef.current?.();
        return;
      }

      downClientX = e.clientX;
      downClientY = e.clientY;
      lastClientX = e.clientX;
      lastClientY = e.clientY;
      lastMoveTime = performance.now();

      // Ctrl+Drag (or Meta/Shift/Alt/Right-Drag) freely looks/orbits up/down/left/right in 3D without breaking follow!
      if (e.button === 2 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) {
        dragMode = 'orbit';
      } else if (e.button === 0) {
        dragMode = 'pan';
        cam.velMx = 0;
        cam.velMy = 0;
        onUserDragBreakFollowRef.current?.();
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      if (pointers.has(e.pointerId)) {
        pointers.set(e.pointerId, {x: e.clientX, y: e.clientY});
      }
      const cam = camStateRef.current;

      // Two-finger pinch-zoom + rotate + tilt
      if (pointers.size === 2) {
        const pts = Array.from(pointers.values());
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        const angle = Math.atan2(pts[1].y - pts[0].y, pts[1].x - pts[0].x);
        const midX = (pts[0].x + pts[1].x) * 0.5;
        const midY = (pts[0].y + pts[1].y) * 0.5;

        if (prevPinchDist > 10) {
          const zoomDelta = Math.log2(dist / prevPinchDist);
          cam.targetZoom = THREE.MathUtils.clamp(cam.targetZoom + zoomDelta, MIN_ZOOM_GLOBE, 19.2);
        }
        let dAng = angle - prevPinchAngle;
        if (dAng > Math.PI) dAng -= Math.PI * 2;
        if (dAng < -Math.PI) dAng += Math.PI * 2;
        cam.targetBearingDeg = (cam.targetBearingDeg - THREE.MathUtils.radToDeg(dAng) + 360) % 360;
        cam.targetPitchDeg = THREE.MathUtils.clamp(cam.targetPitchDeg - (midY - prevPinchMidY) * 0.25, 0, 84);

        prevPinchDist = dist;
        prevPinchAngle = angle;
        prevPinchMidX = midX;
        prevPinchMidY = midY;
        return;
      }

      if (dragMode === 'orbit') {
        const dx = e.clientX - lastClientX;
        const dy = e.clientY - lastClientY;
        cam.targetBearingDeg = (cam.targetBearingDeg + dx * 0.38 + 360) % 360;
        if (e.altKey) {
          const elevStep = Math.max(8, 280 * Math.pow(2, 12 - cam.zoom));
          cam.targetElevOffsetM = THREE.MathUtils.clamp(cam.targetElevOffsetM - dy * elevStep * 0.04, -500, 18000);
        } else {
          cam.targetPitchDeg = THREE.MathUtils.clamp(cam.targetPitchDeg - dy * 0.36, 0, 84);
        }
        lastClientX = e.clientX;
        lastClientY = e.clientY;
        return;
      }

      if (dragMode === 'pan') {
        const {isGlobe} = syncCameraTransform();
        const prevHit = new THREE.Vector3();
        const now = performance.now();
        const dtMs = Math.max(8, now - lastMoveTime);

        let dMx = 0;
        let dMy = 0;
        if (isGlobe) {
          const ok0 = rayToGlobeSphere(lastClientX, lastClientY, prevHit);
          const ok1 = rayToGlobeSphere(e.clientX, e.clientY, _hitPt);
          if (ok0 && ok1) {
            const ll0 = globeVec3ToLatLon(prevHit);
            const ll1 = globeVec3ToLatLon(_hitPt);
            let dLon = ll0.lon - ll1.lon;
            if (dLon > 180) dLon -= 360;
            if (dLon < -180) dLon += 360;
            const dLat = ll0.lat - ll1.lat;
            dMx = dLon / 360;
            const nextLat = THREE.MathUtils.clamp(myToLat(cam.targetMy) + dLat, -82, 82);
            dMy = latToMy(nextLat) - cam.targetMy;
          } else {
            const dx = e.clientX - lastClientX;
            const dy = e.clientY - lastClientY;
            const degPerPx = THREE.MathUtils.clamp(0.18 * Math.pow(2, 3.0 - cam.zoom), 0.04, 0.35);
            const bearRad = THREE.MathUtils.degToRad(cam.bearingDeg);
            const dLon = (-dx * Math.cos(bearRad) + dy * Math.sin(bearRad)) * degPerPx;
            const dLat = (dx * Math.sin(bearRad) + dy * Math.cos(bearRad)) * degPerPx;
            dMx = dLon / 360;
            const nextLat = THREE.MathUtils.clamp(myToLat(cam.targetMy) + dLat, -82, 82);
            dMy = latToMy(nextLat) - cam.targetMy;
          }
        } else {
          const ok0 = cam.pitchDeg <= 56 && rayToGround(lastClientX, lastClientY, prevHit);
          const ok1 = cam.pitchDeg <= 56 && rayToGround(e.clientX, e.clientY, _hitPt);
          if (ok0 && ok1) {
            dMx = (prevHit.x - _hitPt.x) / MERCATOR_WORLD_M;
            dMy = (prevHit.z - _hitPt.z) / MERCATOR_WORLD_M;
          } else {
            const dx = e.clientX - lastClientX;
            const dy = e.clientY - lastClientY;
            const mPerPx = MERCATOR_WORLD_M / (256 * Math.pow(2, cam.zoom));
            const bearRad = THREE.MathUtils.degToRad(cam.bearingDeg);
            const tiltScale = cam.pitchDeg > 56 ? 1.45 : 1.0;
            const wx = (-dx * Math.cos(bearRad) - dy * Math.sin(bearRad) * tiltScale) * mPerPx;
            const wz = (dx * Math.sin(bearRad) - dy * Math.cos(bearRad) * tiltScale) * mPerPx;
            dMx = wx / MERCATOR_WORLD_M;
            dMy = wz / MERCATOR_WORLD_M;
          }
        }

        cam.targetMx = ((cam.targetMx + dMx) % 1 + 1) % 1;
        cam.targetMy = THREE.MathUtils.clamp(cam.targetMy + dMy, 0.03, 0.97);
        cam.mx = cam.targetMx;
        cam.my = cam.targetMy;

        const instVelX = THREE.MathUtils.clamp((dMx / dtMs) * 16.6, -0.015, 0.015);
        const instVelY = THREE.MathUtils.clamp((dMy / dtMs) * 16.6, -0.015, 0.015);
        cam.velMx = cam.velMx * 0.55 + instVelX * 0.45;
        cam.velMy = cam.velMy * 0.55 + instVelY * 0.45;

        lastClientX = e.clientX;
        lastClientY = e.clientY;
        lastMoveTime = now;
        return;
      }

      // Hover hit-testing against projected aircraft screen positions & selected track polyline
      const rect = canvasEl.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      const targets = hitTargetsRef.current;
      let best: LiveFlight | null = null;
      let bestDist = Infinity;
      for (let i = targets.length - 1; i >= 0; i--) {
        const t = targets[i];
        const d = Math.hypot(t.x - px, t.y - py);
        if (d <= t.r && d < bestDist) {
          bestDist = d;
          best = t.flight;
        }
      }
      const tipEl = hoverTooltipRef.current;
      if (best) {
        canvasEl.style.cursor = 'pointer';
        if (tipEl) {
          const em = getEmergencySquawkMeta(best.squawk);
          const db = getDbFlagMeta(best);
          const showPhoto = Boolean(settingsRef.current.planeLabels?.showPhotoOnHover);
          let photoUrl: string | null = null;
          if (showPhoto) {
            const pKey = best.icao24 || best.id;
            const cached = hoverPhotoCacheRef.current.get(pKey);
            if (cached) {
              photoUrl = cached.url;
            } else {
              hoverPhotoCacheRef.current.set(pKey, {url: null, requestedAt: performance.now()});
              const qs = new URLSearchParams({
                fr24Id: best.fr24Id ?? '',
                icao24: best.icao24,
                callsign: best.callsign,
                reg: best.registration ?? '',
                fnum: best.flightNumber ?? '',
              });
              void apiFetchJson<FlightDetail>(`/api/flight-detail?${qs.toString()}`)
                .then((d) => {
                  if (d) {
                    detailMetaCacheRef.current.set(best!.id, d);
                    hoverPhotoCacheRef.current.set(pKey, {
                      url: d.photo?.thumbUrl || d.photo?.url || null,
                      requestedAt: performance.now(),
                    });
                  }
                })
                .catch(() => {});
            }
          }

          const titleTxt = `${em ? `[${em.shortLabel}] ` : ''}${db ? `[${db.shortLabel}] ` : ''}${
            best.callsign
          } · ${best.aircraftType}${
            best.origin && best.destination ? ` · ${best.origin}→${best.destination}` : ''
          } · ${best.onGround ? 'GND' : `FL${Math.round(best.altitudeFt / 100)}`}${
            best.squawk ? ` · SQK ${best.squawk}` : ''
          }`;

          if (photoUrl) {
            tipEl.innerHTML = '';
            const wrap = document.createElement('div');
            wrap.className = 'flex items-center gap-2';
            const img = document.createElement('img');
            img.src = photoUrl;
            img.referrerPolicy = 'no-referrer';
            img.className = 'w-16 h-10 object-cover rounded border border-border shrink-0';
            const span = document.createElement('span');
            span.textContent = titleTxt;
            wrap.appendChild(img);
            wrap.appendChild(span);
            tipEl.appendChild(wrap);
          } else {
            tipEl.textContent = titleTxt;
          }

          const tx = Math.min(rect.width - (photoUrl ? 280 : 210), Math.max(8, px + 14));
          const ty = Math.min(rect.height - (photoUrl ? 64 : 40), Math.max(8, py - 14));
          tipEl.style.transform = `translate(${Math.round(tx)}px, ${Math.round(ty)}px)`;
          tipEl.style.opacity = '1';
        }
      } else {
        // Track Hover Altitude & Speed Tooltip along selected flight trail
        let bestTrackDist = 14;
        let trackAltFt = 0;
        let trackSpdKts = 0;
        let trackFound = false;
        const cam = camStateRef.current;
        const originMx = cam.mx;
        const originMy = cam.my;
        const isGlobeHover = cam.zoom < GLOBE_ENTER_ZOOM;
        const w = rect.width || 800;
        const h = rect.height || 540;
        if (selectedTrailSegsRef.current.length > 0 && selectedFlightRef.current) {
          for (const seg of selectedTrailSegsRef.current) {
            if (isGlobeHover) {
              latLonAltToGlobeVec3(seg.lat0, seg.lon0, globeAltM(seg.alt0, seg.alt0 < 80), _globePt);
              latLonAltToGlobeVec3(seg.lat1, seg.lon1, globeAltM(seg.alt1, seg.alt1 < 80), _globePt2);
              _projVec.copy(_globePt).project(camera);
            } else {
              const x0w = (lonToMx(seg.lon0) - originMx) * MERCATOR_WORLD_M;
              const z0w = (latToMy(seg.lat0) - originMy) * MERCATOR_WORLD_M;
              _projVec.set(x0w, seg.y0, z0w).project(camera);
            }
            if (_projVec.z < -1 || _projVec.z > 1) continue;
            const sx0 = (_projVec.x * 0.5 + 0.5) * w;
            const sy0 = (-_projVec.y * 0.5 + 0.5) * h;

            if (isGlobeHover) {
              _projVec.copy(_globePt2).project(camera);
            } else {
              const x1w = (lonToMx(seg.lon1) - originMx) * MERCATOR_WORLD_M;
              const z1w = (latToMy(seg.lat1) - originMy) * MERCATOR_WORLD_M;
              _projVec.set(x1w, seg.y1, z1w).project(camera);
            }
            if (_projVec.z < -1 || _projVec.z > 1) continue;
            const sx1 = (_projVec.x * 0.5 + 0.5) * w;
            const sy1 = (-_projVec.y * 0.5 + 0.5) * h;

            const hit = distPointToSeg2D(px, py, sx0, sy0, sx1, sy1);
            if (hit.dist < bestTrackDist) {
              bestTrackDist = hit.dist;
              trackAltFt = Math.round(seg.alt0 + (seg.alt1 - seg.alt0) * hit.t);
              trackSpdKts = Math.round(seg.spd0 + (seg.spd1 - seg.spd0) * hit.t);
              trackFound = true;
            }
          }
        }
        if (trackFound && tipEl) {
          canvasEl.style.cursor = 'crosshair';
          const fl = Math.round(trackAltFt / 100);
          tipEl.textContent = `${selectedFlightRef.current?.callsign ?? 'Track'} · ${trackAltFt.toLocaleString()} ft (FL${String(fl).padStart(3, '0')}) · ${trackSpdKts} kt`;
          const tx = Math.min(rect.width - 230, Math.max(8, px + 14));
          const ty = Math.min(rect.height - 40, Math.max(8, py - 18));
          tipEl.style.transform = `translate(${Math.round(tx)}px, ${Math.round(ty)}px)`;
          tipEl.style.opacity = '1';
        } else {
          canvasEl.style.cursor = 'grab';
          if (tipEl) tipEl.style.opacity = '0';
        }
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      pointers.delete(e.pointerId);
      try {
        canvasEl.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      const moved = Math.hypot(e.clientX - downClientX, e.clientY - downClientY);
      if (dragMode === 'pan' && moved < 6 && e.button === 0 && !e.ctrlKey && !e.metaKey) {
        const rect = canvasEl.getBoundingClientRect();
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;
        const targets = hitTargetsRef.current;
        let best: LiveFlight | null = null;
        let bestDist = Infinity;
        for (let i = targets.length - 1; i >= 0; i--) {
          const t = targets[i];
          const d = Math.hypot(t.x - px, t.y - py);
          if (d <= t.r && d < bestDist) {
            bestDist = d;
            best = t.flight;
          }
        }
        if (best) {
          onSelectRegionRef.current?.(null);
          onSelectRef.current(best, {
            in3DMode: camStateRef.current.pitchDeg > 10,
            multiSelect: e.shiftKey || multiSelectModeRef.current,
          });
        } else if (onSelectRegionRef.current) {
          const camNow = camStateRef.current;
          const isGlobeClick = camNow.zoom < GLOBE_ENTER_ZOOM;
          let clickLat: number | null = null;
          let clickLon: number | null = null;

          if (isGlobeClick) {
            if (rayToGlobeSphere(e.clientX, e.clientY, _hitPt)) {
              const ll = globeVec3ToLatLon(_hitPt);
              clickLat = ll.lat;
              clickLon = ll.lon;
            }
          } else if (rayToGround(e.clientX, e.clientY, _hitPt)) {
            const clickMx = camNow.mx + _hitPt.x / MERCATOR_WORLD_M;
            const clickMy = camNow.my + _hitPt.z / MERCATOR_WORLD_M;
            clickLat = myToLat(THREE.MathUtils.clamp(clickMy, 0.02, 0.98));
            clickLon = mxToLon(((clickMx % 1) + 1) % 1);
          }

          if (clickLat !== null && clickLon !== null && Number.isFinite(clickLat) && Number.isFinite(clickLon)) {
            let matchedRegion: SelectedMapRegion | null = null;
            const s = settingsRef.current;
            const wxData = wxLayersDataRef.current ?? aviationOverlays.getWeatherLayersData();
            const markerTolDeg = Math.max(0.45, Math.min(3.5, 16 / Math.pow(2, camNow.zoom)));

            // 1. Live Volcanoes (USGS HANS / Smithsonian GVP)
            const lonDeltaDeg = (a: number, b: number) => Math.abs((((a - b + 540) % 360) - 180));
            const clickInRing = (ring: Array<[number, number]>) =>
              pointInGeoRing(clickLat!, clickLon!, ring) ||
              pointInGeoRing(clickLat!, clickLon! + 360, ring) ||
              pointInGeoRing(clickLat!, clickLon! - 360, ring);

            if (!matchedRegion && (s.wxLayers?.volcanic ?? true) && wxData?.volcanic?.length) {
              let bestVolc = wxData.volcanic[0];
              let bestVolcDist = Infinity;
              for (const v of wxData.volcanic) {
                const d = Math.hypot(v.lat - clickLat, lonDeltaDeg(v.lon, clickLon));
                if (d < bestVolcDist) {
                  bestVolcDist = d;
                  bestVolc = v;
                }
              }
              if (bestVolcDist <= markerTolDeg) {
                const sevRaw = (bestVolc.alertLevel || '').toUpperCase();
                matchedRegion = {
                  id: bestVolc.id,
                  kind: 'volcano',
                  categoryLabel: 'Volcanic Activity',
                  title: bestVolc.title,
                  subtitle: [bestVolc.region, bestVolc.observatory].filter(Boolean).join(' · ') || 'Volcanic Hazard Monitor',
                  severity:
                    sevRaw === 'WARNING' || bestVolc.colorCode === 'RED'
                      ? 'HIGH'
                      : sevRaw === 'WATCH' || bestVolc.colorCode === 'ORANGE'
                        ? 'MOD'
                        : 'LOW',
                  badgeText: bestVolc.colorCode || bestVolc.alertLevel || 'ELEVATED',
                  colorHex: '#EA580C',
                  centerLat: bestVolc.lat,
                  centerLon: bestVolc.lon,
                  zoomTarget: 7.5,
                  altitudeText: bestVolc.elevationM
                    ? `Summit ${Math.round(bestVolc.elevationM * 3.28084).toLocaleString()} ft`
                    : undefined,
                  validFrom: bestVolc.validFrom,
                  validTo: bestVolc.validTo,
                  rawText: bestVolc.detail,
                  source:
                    bestVolc.source === 'gvp'
                      ? 'Smithsonian GVP Weekly Activity'
                      : 'USGS HANS Elevated Volcanoes',
                  externalUrl: bestVolc.link,
                  metadata: [
                    ...(bestVolc.alertLevel ? [{label: 'Alert Level', value: bestVolc.alertLevel}] : []),
                    ...(bestVolc.colorCode ? [{label: 'Aviation Code', value: bestVolc.colorCode}] : []),
                  ],
                };
              }
            }

            // 2. Live FAA TFR Polygons & Circles
            if (!matchedRegion && s.showSigmets && s.showAdvisoryHazards) {
              for (const tfr of tfrsRef.current) {
                const inPoly = tfr.coords.length >= 3 && clickInRing(tfr.coords);
                const inRad = Math.hypot(tfr.centerLat - clickLat, lonDeltaDeg(tfr.centerLon, clickLon)) <= 0.35;
                if (inPoly || inRad) {
                  const tfrUpper = tfr.type.toUpperCase();
                  const isHigh = /VIP|SECURITY/.test(tfrUpper);
                  matchedRegion = {
                    id: `tfr-${tfr.notamId}`,
                    kind: 'tfr',
                    categoryLabel: 'FAA TFR',
                    title: tfr.title,
                    subtitle: [tfr.type, tfr.facility, tfr.state].filter(Boolean).join(' · ') || `NOTAM ${tfr.notamId}`,
                    severity: isHigh ? 'HIGH' : 'MOD',
                    badgeText: tfrUpper,
                    colorHex: isHigh ? '#EF4444' : '#F59E0B',
                    centerLat: tfr.centerLat,
                    centerLon: tfr.centerLon,
                    zoomTarget: 8,
                    altitudeText: `${Math.max(0, Math.round(tfr.floorFt ?? 0)).toLocaleString()} ft – ${Math.round(tfr.ceilingFt ?? 18000).toLocaleString()} ft MSL`,
                    validFrom: tfr.effectiveAt,
                    validTo: tfr.expiresAt,
                    rawText: tfr.description || `Temporary Flight Restriction ${tfr.notamId}`,
                    source: 'FAA TFR Data Feed (tfr.faa.gov)',
                    externalUrl: `https://tfr.faa.gov/save_pages/detail_${tfr.notamId.replace(/[^\w]+/g, '_')}.html`,
                    metadata: [
                      {label: 'NOTAM', value: tfr.notamId},
                      {label: 'Type', value: tfr.type},
                      ...(tfr.facility ? [{label: 'ARTCC', value: tfr.facility}] : []),
                      ...(tfr.city ? [{label: 'Location', value: `${tfr.city}${tfr.state ? `, ${tfr.state}` : ''}`}] : []),
                    ],
                  };
                  break;
                }
              }
            }

            // 3. Airport GS / GDP / Closure Restriction Rings
            if (!matchedRegion && s.showSigmets && s.showAdvisoryHazards) {
              for (const d of disruptionsRef.current) {
                const ap = unifiedAirportsRef.current.find(
                  (a) => a.icao === d.icao || (d.iata && a.iata === d.iata),
                );
                if (!ap) continue;
                const dDeg = Math.hypot(ap.lat - clickLat, lonDeltaDeg(ap.lon, clickLon));
                if (dDeg <= 0.35) {
                  matchedRegion = {
                    id: `dis-${d.icao}-${d.type}`,
                    kind: 'disruption',
                    categoryLabel: 'Airport Restriction',
                    title: `${d.iata || d.icao} · ${d.type}`,
                    subtitle: `${d.airportName} (${d.icao})`,
                    severity: d.severity === 'HIGH' ? 'HIGH' : d.severity === 'MEDIUM' ? 'MOD' : 'LOW',
                    badgeText: d.type,
                    colorHex: d.type === 'GS' || d.type === 'CLOSURE' ? '#EF4444' : '#F59E0B',
                    centerLat: ap.lat,
                    centerLon: ap.lon,
                    zoomTarget: 10.5,
                    rawText: d.reason,
                    source: d.source || 'FAA NAS Status / Airport Delay Advisory',
                    metadata: [
                      {label: 'Program', value: d.type},
                      ...(d.avgDelayMinutes !== null ? [{label: 'Avg Delay', value: `${d.avgDelayMinutes} min`}] : []),
                      ...(d.trend ? [{label: 'Trend', value: d.trend}] : []),
                    ],
                  };
                  break;
                }
              }
            }

            // 4. NOAA Aviation Weather SIGMETs / AIRMETs
            if (!matchedRegion && s.showSigmets) {
              for (const sig of sigmetsRef.current) {
                if (sig.coords.length >= 3 && clickInRing(sig.coords)) {
                  const [cLat, cLon] = computeGeoRingCenter(sig.coords);
                  const cat = classifySigmetCategory(sig);
                  matchedRegion = {
                    id: sig.id,
                    kind: 'sigmet',
                    categoryLabel: 'SIGMET / AIRMET',
                    title: `${sig.hazard}${sig.qualifier ? ` (${sig.qualifier})` : ''}`,
                    subtitle: 'In-Flight Aviation Weather Advisory',
                    severity:
                      cat === 'turbulence' || cat === 'icing' || /SEV|EXTRM/i.test(sig.qualifier)
                        ? 'HIGH'
                        : 'MOD',
                    badgeText: sig.qualifier || sig.hazard,
                    colorHex: cat === 'turbulence' ? '#F59E0B' : cat === 'icing' ? '#0EA5E9' : '#EF4444',
                    centerLat: cLat,
                    centerLon: cLon,
                    zoomTarget: 6.5,
                    altitudeText: `${Math.round(sig.baseFt ?? 0).toLocaleString()} ft – ${Math.round(sig.topFt ?? 45000).toLocaleString()} ft`,
                    validFrom: sig.validFrom,
                    validTo: sig.validTo,
                    rawText: sig.rawText,
                    source: sig.source || 'NOAA Aviation Weather Center',
                  };
                  break;
                }
              }
            }

            // 5. High-Level SIGWX & Fog Polygons
            if (!matchedRegion && wxData) {
              if ((s.wxLayers?.sigwx || s.wxLayers?.volcanic) && wxData.sigwx?.length) {
                for (const poly of wxData.sigwx) {
                  if (poly.coords && poly.coords.length >= 3 && clickInRing(poly.coords)) {
                    const [cLat, cLon] = computeGeoRingCenter(poly.coords);
                    const isVa = /VOLCAN/i.test(poly.title + ' ' + poly.detail);
                    matchedRegion = {
                      id: poly.id,
                      kind: isVa ? 'volcano' : 'sigwx',
                      categoryLabel: isVa ? 'Volcanic Ash' : 'SIGWX Area',
                      title: poly.title,
                      subtitle: isVa ? 'Volcanic Ash / SIGWX Advisory' : 'High-Level SIGWX Contour',
                      severity: isVa ? 'HIGH' : 'MOD',
                      colorHex: isVa ? '#F97316' : '#E879F9',
                      centerLat: cLat,
                      centerLon: cLon,
                      zoomTarget: 6.5,
                      rawText: poly.detail,
                      source: 'Aviation Weather SIGWX / VAAC',
                    };
                    break;
                  }
                }
              }
              if (!matchedRegion && s.wxLayers?.fog && wxData.fogZones?.length) {
                for (const fz of wxData.fogZones) {
                  if (fz.coords && fz.coords.length >= 3 && clickInRing(fz.coords)) {
                    matchedRegion = {
                      id: fz.id,
                      kind: 'fog',
                      categoryLabel: 'Fog / Low Visibility',
                      title: fz.title,
                      subtitle: 'METAR Surface Visibility / Fog Zone',
                      severity: 'LOW',
                      colorHex: '#94A3B8',
                      centerLat: fz.lat,
                      centerLon: fz.lon,
                      zoomTarget: 8,
                      rawText: fz.detail,
                      source: 'METAR Surface Visibility Grid',
                    };
                    break;
                  }
                }
              }
            }

            // 6. ATC FIR / Oceanic Boundaries (lowest priority so smaller TFRs/SIGMETs win first)
            if (!matchedRegion && s.showAtcBoundaries) {
              const firs = aviationOverlays.getAtcData();
              for (const fir of firs) {
                const hit = fir.rings.some((ring) => clickInRing(ring));
                if (hit) {
                  matchedRegion = {
                    id: `fir-${fir.id}`,
                    kind: 'atc',
                    categoryLabel: 'ATC Airspace',
                    title: `${fir.name} (${fir.id})`,
                    subtitle: fir.oceanic ? 'Oceanic Control Area (OCA / FIR)' : 'Flight Information Region (FIR / ARTCC)',
                    severity: 'INFO',
                    badgeText: fir.oceanic ? 'OCEANIC' : 'FIR',
                    colorHex: '#38BDF8',
                    centerLat: fir.labelLat,
                    centerLon: fir.labelLon,
                    zoomTarget: 5.5,
                    rawText: `${fir.oceanic ? 'Oceanic' : 'Continental'} Air Traffic Control Sector ${fir.id} (${fir.name}).`,
                    source: 'Global FIR / Airspace Sector Boundaries',
                  };
                  break;
                }
              }
            }

            onSelectRegionRef.current(matchedRegion);
          }
        }
      }
      if (pointers.size < 2) dragMode = 'none';
    };

    const onWheel = (e: WheelEvent) => {
      // Allow nested popovers/dashboards marked with data-no-map-wheel to scroll natively
      if ((e.target as HTMLElement | null)?.closest?.('[data-no-map-wheel]')) return;
      e.preventDefault();
      const cam = camStateRef.current;

      // Cross-platform delta normalization (Windows discrete mouse wheels vs macOS trackpad inertia)
      const normDeltaY =
        e.deltaMode === 1
          ? e.deltaY * 32
          : e.deltaMode === 2
            ? e.deltaY * (container.clientHeight || 640)
            : e.deltaY;
      const isDiscreteWheel =
        e.deltaMode !== 0 || (Number.isInteger(e.deltaY) && Math.abs(e.deltaY) >= 50);
      const gain = isDiscreteWheel ? 0.0022 : 0.0028;
      const zoomStep = THREE.MathUtils.clamp(-normDeltaY * gain, -0.82, 0.82);
      if (Math.abs(zoomStep) < 1e-4) return;

      const nextZ = THREE.MathUtils.clamp(cam.targetZoom + zoomStep, MIN_ZOOM_GLOBE, 19.2);

      if (followSelectedRef.current) {
        cam.targetZoom = nextZ;
        wheelAnchor.active = false;
        return;
      }

      const {isGlobe} = syncCameraTransform();
      const hitBefore = new THREE.Vector3();
      const hasHit = isGlobe
        ? rayToGlobeSphere(e.clientX, e.clientY, hitBefore)
        : rayToGround(e.clientX, e.clientY, hitBefore);
      cam.targetZoom = nextZ;

      if (hasHit) {
        let anchorMx: number;
        let anchorMy: number;
        if (isGlobe) {
          const ll = globeVec3ToLatLon(hitBefore);
          anchorMx = lonToMx(ll.lon);
          anchorMy = latToMy(THREE.MathUtils.clamp(ll.lat, -82, 82));
        } else {
          anchorMx = cam.mx + hitBefore.x / MERCATOR_WORLD_M;
          anchorMy = cam.my + hitBefore.z / MERCATOR_WORLD_M;
        }
        let startDMx = anchorMx - cam.mx;
        if (isGlobe) {
          if (startDMx > 0.5) startDMx -= 1;
          else if (startDMx < -0.5) startDMx += 1;
        }
        const startDMy = anchorMy - cam.my;
        const startZoom = cam.zoom;
        const targetScale = Math.pow(2, startZoom - nextZ);

        cam.targetMx = ((anchorMx - startDMx * targetScale) % 1 + 1) % 1;
        cam.targetMy = THREE.MathUtils.clamp(anchorMy - startDMy * targetScale, 0.03, 0.97);

        wheelAnchor.active = true;
        wheelAnchor.anchorMx = anchorMx;
        wheelAnchor.anchorMy = anchorMy;
        wheelAnchor.startZoom = startZoom;
        wheelAnchor.startDMx = startDMx;
        wheelAnchor.startDMy = startDMy;
        wheelAnchor.expiresAt = performance.now() + 720;
      }
    };

    const onContextMenu = (e: MouseEvent) => e.preventDefault();
    const onPointerLeave = () => {
      if (hoverTooltipRef.current) hoverTooltipRef.current.style.opacity = '0';
    };

    const pressedKeys = new Set<string>();
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      pressedKeys.add(e.code);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      pressedKeys.delete(e.code);
    };

    const wheelHostEl = outerContainerRef.current ?? container;
    canvasEl.addEventListener('pointerdown', onPointerDown);
    canvasEl.addEventListener('pointermove', onPointerMove);
    canvasEl.addEventListener('pointerup', onPointerUp);
    canvasEl.addEventListener('pointercancel', onPointerUp);
    canvasEl.addEventListener('pointerleave', onPointerLeave);
    wheelHostEl.addEventListener('wheel', onWheel, {passive: false});
    canvasEl.addEventListener('contextmenu', onContextMenu);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);

    const resizeObserver = new ResizeObserver(() => {
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (w > 0 && h > 0) {
        renderer.setSize(w, h);
        dirtyRef.current.tileAndHud = true;
      }
    });
    resizeObserver.observe(container);

    // Helper: clear a Three.js Group cleanly
    const clearGroup = (grp: THREE.Group) => {
      while (grp.children.length > 0) {
        const ch = grp.children[grp.children.length - 1];
        grp.remove(ch);
        ch.traverse((node) => {
          const m = node as THREE.Mesh;
          if (m.geometry) m.geometry.dispose();
          if (m.material) {
            if (Array.isArray(m.material)) m.material.forEach((mm) => mm.dispose());
            else m.material.dispose();
          }
        });
      }
    };

    // Main Render Loop Helpers
    let frameId = 0;
    let lastFrameMs = performance.now();
    let lastBoundsEmitMs = 0;
    let lastEmittedKey = '';
    let lastHudSyncMs = 0;
    let lastAirfieldScanMs = 0;
    let lastAirfieldSyncMs = 0;
    let lastAirfieldZoom = -1;
    let lastApSig = '';
    let lastTagSig = '';
    let lastSurfSig = '';
    let lastNavSig = '';
    let lastTileHash = '';
    let lastCloudKey = '';
    let lastHazardKey = '';
    let lastTrailKey = '';
    let sortedOrderCache: LiveFlight[] = [];
    let lastSortMs = 0;
    let lastSortCount = -1;
    let lastSortSelId: string | null = null;
    const visibleAirfieldRecs: Array<{handle: GpuAirfieldGroupHandle; versionTag: string; lastSeen: number}> = [];

    let prevIsGlobe = false;

    const getVisibleBoundsApprox = (cam: typeof camStateRef.current, w: number, h: number): GeoBounds => {
      if (cam.zoom < GLOBE_ENTER_ZOOM) {
        if (cam.zoom <= 4.5) {
          return {south: -85, north: 85, west: -180, east: 180};
        }
        const cLat = myToLat(cam.my);
        const cLon = mxToLon(cam.mx);
        return {
          south: Math.max(-85, cLat - 72),
          north: Math.min(85, cLat + 72),
          west: cLon - 125,
          east: cLon + 125,
        };
      }
      const spanMerc = Math.pow(2, -cam.zoom);
      const halfY = (spanMerc * (h / 256) * 0.55) * (cam.pitchDeg > 18 ? 1.5 : 1.1);
      const halfX = (spanMerc * (w / 256) * 0.55) * (cam.pitchDeg > 18 ? 1.5 : 1.1);
      if (halfX * 2 >= 0.85) {
        return {
          south: Math.max(-84, myToLat(Math.min(0.98, cam.my + halfY))),
          north: Math.min(84, myToLat(Math.max(0.02, cam.my - halfY))),
          west: -180,
          east: 180,
        };
      }
      return {
        south: Math.max(-84, myToLat(Math.min(0.98, cam.my + halfY))),
        north: Math.min(84, myToLat(Math.max(0.02, cam.my - halfY))),
        west: mxToLon(cam.mx - halfX),
        east: mxToLon(cam.mx + halfX),
      };
    };

    const rebuildHazards = (
      originMx: number,
      originMy: number,
      is3D: boolean,
      camZoom: number,
      isGlobe: boolean,
    ) => {
      clearGroup(hazardsRoot);
      const s = settingsRef.current;
      const wraps = originMx > 0.62 ? [-1, 0, 1, 2] : originMx < 0.38 ? [-2, -1, 0, 1] : [-1, 0, 1];
      const activeWraps = !isGlobe && camZoom < 8.5 ? wraps : [0];
      const unwrapRingX = (coords: Array<[number, number]>): Array<[number, number]> => {
        if (coords.length === 0) return [];
        const baseShiftM =
          (wrapDeltaMx(lonToMx(coords[0][1]) - originMx) - (lonToMx(coords[0][1]) - originMx)) * MERCATOR_WORLD_M;
        let prevLon = coords[0][1];
        return coords.map(([lat, lon], idx) => {
          let uLon = lon;
          if (idx > 0) {
            if (uLon - prevLon > 180) uLon -= 360;
            else if (uLon - prevLon < -180) uLon += 360;
          }
          prevLon = uLon;
          const x = (lonToMx(uLon) - originMx) * MERCATOR_WORLD_M + baseShiftM;
          const z = (latToMy(lat) - originMy) * MERCATOR_WORLD_M;
          return [x, z];
        });
      };
      const pushGlobeRing = (verts: number[], coords: Array<[number, number]>, altM: number) => {
        for (let i = 0; i < coords.length; i++) {
          const [lat0, lon0] = coords[i];
          const [lat1, lon1] = coords[(i + 1) % coords.length];
          let dLon = lon1 - lon0;
          if (dLon > 180) dLon -= 360;
          else if (dLon < -180) dLon += 360;
          const dLat = lat1 - lat0;
          const steps = Math.max(1, Math.min(16, Math.ceil(Math.max(Math.abs(dLat), Math.abs(dLon)) / 4)));
          for (let k = 0; k < steps; k++) {
            const t0 = k / steps;
            const t1 = (k + 1) / steps;
            latLonAltToGlobeVec3(lat0 + dLat * t0, lon0 + dLon * t0, altM, _globePt);
            latLonAltToGlobeVec3(lat0 + dLat * t1, lon0 + dLon * t1, altM, _globePt2);
            verts.push(_globePt.x, _globePt.y, _globePt.z, _globePt2.x, _globePt2.y, _globePt2.z);
          }
        }
      };
      const pushGlobeCircle = (verts: number[], cLat: number, cLon: number, radM: number, altM: number, segs = 28) => {
        const dLatDeg = radM / 111_320;
        const dLonDeg = dLatDeg / Math.max(0.2, Math.cos(THREE.MathUtils.degToRad(cLat)));
        for (let i = 0; i < segs; i++) {
          const a0 = (i / segs) * Math.PI * 2;
          const a1 = ((i + 1) / segs) * Math.PI * 2;
          latLonAltToGlobeVec3(cLat + Math.sin(a0) * dLatDeg, cLon + Math.cos(a0) * dLonDeg, altM, _globePt);
          latLonAltToGlobeVec3(cLat + Math.sin(a1) * dLatDeg, cLon + Math.cos(a1) * dLonDeg, altM, _globePt2);
          verts.push(_globePt.x, _globePt.y, _globePt.z, _globePt2.x, _globePt2.y, _globePt2.z);
        }
      };
      // Low-profile 3D wireframe ceilings so airspace boxes never occlude or tint the sky dome & clouds
      const capHazardY = (altFt: number, mScale: number) => {
        const raw = worldAltY(altFt, false, camZoom, mScale, 40);
        const roofCap = (camZoom < 7 ? 3200 : 7500) * mScale;
        return Math.min(raw, roofCap);
      };

      const addHazardPoly = (
        coords: Array<[number, number]>,
        color: string,
        fillOpacity: number,
        lineOpacity: number,
        baseFt: number,
        topFt: number,
      ) => {
        if (isGlobe) {
          const verts: number[] = [];
          pushGlobeRing(verts, coords, 10_000);
          const lGeo = new THREE.BufferGeometry();
          lGeo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
          const lMat = new THREE.LineBasicMaterial({
            color,
            transparent: true,
            opacity: lineOpacity,
            depthTest: true,
            depthWrite: false,
            fog: false,
          });
          const segs = new THREE.LineSegments(lGeo, lMat);
          segs.renderOrder = -6;
          segs.frustumCulled = false;
          hazardsRoot.add(segs);
          return;
        }

        const ptsXZ = unwrapRingX(coords);
        if (ptsXZ.length < 3) return;
        const shape = new THREE.Shape();
        ptsXZ.forEach(([x, z], idx) => {
          if (idx === 0) shape.moveTo(x, -z);
          else shape.lineTo(x, -z);
        });
        shape.closePath();

        // Always render ground footprint fill only at ground plane (never vertical sky-tinting walls!)
        const flatGeo = new THREE.ShapeGeometry(shape);
        flatGeo.rotateX(-Math.PI / 2);
        const mat = new THREE.MeshBasicMaterial({
          color,
          transparent: true,
          opacity: is3D ? Math.min(0.14, fillOpacity * 0.72) : fillOpacity,
          side: THREE.DoubleSide,
          depthTest: false,
          depthWrite: false,
          fog: false,
        });

        const lineVerts: number[] = [];
        const mScale = mercatorScaleAtLat(coords[0][0]);
        const topY = is3D ? Math.max(320 * mScale, capHazardY(topFt, mScale)) : 0.98;
        const baseY = is3D ? Math.min(topY * 0.45, Math.max(1.0, capHazardY(baseFt, mScale))) : 0.98;
        const pillarStep = Math.max(1, Math.floor(ptsXZ.length / 8));

        for (let i = 0; i < ptsXZ.length; i++) {
          const a = ptsXZ[i];
          const b = ptsXZ[(i + 1) % ptsXZ.length];
          lineVerts.push(a[0], 0.96, a[1], b[0], 0.96, b[1]);
          if (is3D) {
            lineVerts.push(a[0], topY, a[1], b[0], topY, b[1]);
            if (i % pillarStep === 0) {
              lineVerts.push(a[0], baseY, a[1], a[0], topY, a[1]);
            }
          }
        }
        const lGeo = new THREE.BufferGeometry();
        lGeo.setAttribute('position', new THREE.Float32BufferAttribute(lineVerts, 3));
        const lMat = new THREE.LineBasicMaterial({
          color,
          transparent: true,
          opacity: lineOpacity,
          depthTest: false,
          depthWrite: false,
          fog: false,
        });

        for (const wrap of activeWraps) {
          const m = new THREE.Mesh(flatGeo, mat);
          m.position.set(wrap * MERCATOR_WORLD_M, 0.88, 0);
          m.renderOrder = -12;
          hazardsRoot.add(m);
          const lSeg = new THREE.LineSegments(lGeo, lMat);
          lSeg.position.x = wrap * MERCATOR_WORLD_M;
          lSeg.renderOrder = -3;
          hazardsRoot.add(lSeg);
        }
      };

      // SIGMETs + TFR / Turbulence / Icing volumes (flat ground footprint + crisp 3D wireframe perimeter)
      if (s.showSigmets) {
        for (const sig of sigmetsRef.current) {
          if (sig.coords.length < 3) continue;
          const cat = classifySigmetCategory(sig);
          if (cat === 'turbulence' && !s.showTurbHazards) continue;
          if (cat === 'icing' && !s.showIceHazards) continue;
          if (cat === 'advisory' && !s.showAdvisoryHazards) continue;

          const color = cat === 'turbulence' ? '#F59E0B' : cat === 'icing' ? '#0EA5E9' : '#EF4444';
          addHazardPoly(sig.coords, color, 0.14, 0.78, sig.baseFt ?? 1000, sig.topFt ?? 32000);
        }
      }

      // FAA Live Temporary Flight Restrictions (TFRs)
      if (s.showSigmets && s.showAdvisoryHazards) {
        for (const tfr of tfrsRef.current) {
          const tfrUpper = tfr.type.toUpperCase();
          const color = /VIP|SECURITY/.test(tfrUpper)
            ? '#EF4444'
            : /SPACE|HAZARD/.test(tfrUpper)
              ? '#F97316'
              : '#F59E0B';
          if (tfr.coords && tfr.coords.length >= 3) {
            addHazardPoly(
              tfr.coords,
              color,
              0.20,
              0.9,
              tfr.floorFt ?? 0,
              Math.max(3000, tfr.ceilingFt ?? 18000),
            );
          } else if (isGlobe) {
            const verts: number[] = [];
            pushGlobeCircle(verts, tfr.centerLat, tfr.centerLon, 14_000, 10_500, 24);
            const g = new THREE.BufferGeometry();
            g.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
            const m = new THREE.LineSegments(
              g,
              new THREE.LineBasicMaterial({color, transparent: true, opacity: 0.88, depthTest: true, depthWrite: false, fog: false}),
            );
            m.renderOrder = -6;
            hazardsRoot.add(m);
          } else {
            const mScale = mercatorScaleAtLat(tfr.centerLat);
            const rad = 9500 * mScale;
            const x = shortestWrappedX(tfr.centerLon, originMx);
            const z = (latToMy(tfr.centerLat) - originMy) * MERCATOR_WORLD_M;
            const cGeo = new THREE.RingGeometry(rad * 0.85, rad, 32);
            cGeo.rotateX(-Math.PI / 2);
            const cMat = new THREE.MeshBasicMaterial({
              color,
              transparent: true,
              opacity: 0.85,
              side: THREE.DoubleSide,
              depthTest: false,
              depthWrite: false,
              fog: false,
            });
            for (const wrap of activeWraps) {
              const m = new THREE.Mesh(cGeo, cMat);
              m.position.set(x + wrap * MERCATOR_WORLD_M, 1.02, z);
              m.renderOrder = -11;
              hazardsRoot.add(m);
            }
          }
        }
      }

      // Airport TFR / Disruption Restrictions
      if (s.showSigmets && s.showAdvisoryHazards) {
        for (const d of disruptionsRef.current) {
          const ap = unifiedAirportsRef.current.find(
            (a) => a.icao === d.icao || (d.iata && a.iata === d.iata),
          );
          if (!ap) continue;
          const ringColor =
            d.type === 'GS' || d.type === 'CLOSURE'
              ? '#EF4444'
              : d.type === 'GDP'
                ? '#F59E0B'
                : '#0EA5E9';
          const realRad = d.severity === 'HIGH' ? 28000 : 18000;
          if (isGlobe) {
            const verts: number[] = [];
            pushGlobeCircle(verts, ap.lat, ap.lon, realRad, 9500, 28);
            const g = new THREE.BufferGeometry();
            g.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
            const segs = new THREE.LineSegments(
              g,
              new THREE.LineBasicMaterial({color: ringColor, transparent: true, opacity: 0.8, depthTest: true, depthWrite: false, fog: false}),
            );
            segs.renderOrder = -6;
            hazardsRoot.add(segs);
            continue;
          }

          const mScale = mercatorScaleAtLat(ap.lat);
          const rad = realRad * mScale;
          const x = shortestWrappedX(ap.lon, originMx);
          const z = (latToMy(ap.lat) - originMy) * MERCATOR_WORLD_M;
          const cGeo = new THREE.RingGeometry(rad * 0.94, rad, 36);
          cGeo.rotateX(-Math.PI / 2);
          const cMat = new THREE.MeshBasicMaterial({
            color: ringColor,
            transparent: true,
            opacity: 0.78,
            side: THREE.DoubleSide,
            depthTest: false,
            depthWrite: false,
            fog: false,
          });
          for (const wrap of activeWraps) {
            const m = new THREE.Mesh(cGeo, cMat);
            m.position.set(x + wrap * MERCATOR_WORLD_M, 0.92, z);
            m.renderOrder = -11;
            hazardsRoot.add(m);
          }

          if (is3D) {
            const h = Math.min(capHazardY(14000, mScale), 3400 * mScale);
            const ringVerts: number[] = [];
            const segN = 32;
            for (let i = 0; i < segN; i++) {
              const a0 = (i / segN) * Math.PI * 2;
              const a1 = ((i + 1) / segN) * Math.PI * 2;
              const x0 = Math.cos(a0) * rad;
              const z0 = Math.sin(a0) * rad;
              const x1 = Math.cos(a1) * rad;
              const z1 = Math.sin(a1) * rad;
              ringVerts.push(x0, h, z0, x1, h, z1);
              if (i % 4 === 0) ringVerts.push(x0, 1.0, z0, x0, h, z0);
            }
            const rGeo = new THREE.BufferGeometry();
            rGeo.setAttribute('position', new THREE.Float32BufferAttribute(ringVerts, 3));
            const rMat = new THREE.LineBasicMaterial({
              color: ringColor,
              transparent: true,
              opacity: 0.68,
              depthTest: false,
              depthWrite: false,
              fog: false,
            });
            for (const wrap of activeWraps) {
              const edge = new THREE.LineSegments(rGeo, rMat);
              edge.position.set(x + wrap * MERCATOR_WORLD_M, 0, z);
              edge.renderOrder = -3;
              hazardsRoot.add(edge);
            }
          }
        }
      }

      // User Location Beacon
      const uLoc = userLocationRef.current;
      if (!isGlobe && s.locateMeEnabled && uLoc) {
        const mScale = mercatorScaleAtLat(uLoc.lat);
        const ux = shortestWrappedX(uLoc.lon, originMx);
        const uz = (latToMy(uLoc.lat) - originMy) * MERCATOR_WORLD_M;
        const haloG = new THREE.CircleGeometry(14000 * mScale, 32);
        haloG.rotateX(-Math.PI / 2);
        const haloM = new THREE.MeshBasicMaterial({color: '#38BDF8', transparent: true, opacity: 0.12, depthTest: false, depthWrite: false, fog: false});
        const halo = new THREE.Mesh(haloG, haloM);
        halo.position.set(ux, 0.9, uz);
        const dotG = new THREE.CircleGeometry(1800 * mScale, 20);
        dotG.rotateX(-Math.PI / 2);
        const dotM = new THREE.MeshBasicMaterial({color: '#0284C7', depthTest: false, fog: false});
        const dot = new THREE.Mesh(dotG, dotM);
        dot.position.set(ux, 1.0, uz);
        hazardsRoot.add(halo, dot);
      }

      // Dead-Reckoning Uncertainty Rings
      if (!isGlobe && s.showDrRings) {
        for (const f of flightsRef.current) {
          if (!f.isEstimated || f.uncertaintyNm <= 0) continue;
          const mScale = mercatorScaleAtLat(f.lat);
          const rad = f.uncertaintyNm * 1852 * mScale;
          const fx = shortestWrappedX(f.lon, originMx);
          const fz = (latToMy(f.lat) - originMy) * MERCATOR_WORLD_M;
          const rg = new THREE.RingGeometry(rad * 0.94, rad, 28);
          rg.rotateX(-Math.PI / 2);
          const rm = new THREE.MeshBasicMaterial({color: '#D97706', transparent: true, opacity: 0.45, side: THREE.DoubleSide, depthTest: false, depthWrite: false, fog: false});
          const ring = new THREE.Mesh(rg, rm);
          ring.position.set(fx, 1.1, fz);
          hazardsRoot.add(ring);
        }
      }
    };

    const domTransformCache = new WeakMap<HTMLElement, {tx: string; op: string}>();

    const rebuildTrails = (
      anchorMx: number,
      anchorMy: number,
      is3D: boolean,
      camZoom: number,
      bounds: GeoBounds,
      isGlobe: boolean,
    ) => {
      clearGroup(routeDashGroup);
      selectedLastTrailPt = null;
      selectedTrailSegsRef.current = [];
      let bgSegCount = 0;
      let selSegCount = 0;
      const s = settingsRef.current;
      const sel = selectedFlightRef.current;
      const iso = isolateSelectedRef.current;

      const trailWraps =
        !isGlobe && camZoom < 8.5
          ? anchorMx > 0.62
            ? [-1, 0, 1, 2]
            : anchorMx < 0.38
              ? [-2, -1, 0, 1]
              : [-1, 0, 1]
          : [0];

      const pushSegment = (
        pt0: TrailPt,
        pt1: TrailPt,
        isPrioritySel: boolean,
      ): {y0: number; y1: number} => {
        let baseX0: number, y0: number, z0: number;
        let baseX1: number, y1: number, z1: number;
        if (isGlobe) {
          latLonAltToGlobeVec3(pt0.lat, pt0.lon, globeAltM(pt0.altFt, pt0.altFt < 80), _globePt);
          baseX0 = _globePt.x;
          y0 = _globePt.y;
          z0 = _globePt.z;
          latLonAltToGlobeVec3(pt1.lat, pt1.lon, globeAltM(pt1.altFt, pt1.altFt < 80), _globePt2);
          baseX1 = _globePt2.x;
          y1 = _globePt2.y;
          z1 = _globePt2.z;
        } else {
          const baseShiftM =
            (wrapDeltaMx(lonToMx(pt0.lon) - anchorMx) - (lonToMx(pt0.lon) - anchorMx)) * MERCATOR_WORLD_M;
          let lon1 = pt1.lon;
          if (lon1 - pt0.lon > 180) lon1 -= 360;
          else if (lon1 - pt0.lon < -180) lon1 += 360;
          baseX0 = (lonToMx(pt0.lon) - anchorMx) * MERCATOR_WORLD_M + baseShiftM;
          z0 = (latToMy(pt0.lat) - anchorMy) * MERCATOR_WORLD_M;
          y0 = is3D
            ? worldAltY(pt0.altFt, pt0.altFt < 80, camZoom, mercatorScaleAtLat(pt0.lat), 40)
            : isPrioritySel
              ? 1.5
              : 1.25;
          baseX1 = (lonToMx(lon1) - anchorMx) * MERCATOR_WORLD_M + baseShiftM;
          z1 = (latToMy(pt1.lat) - anchorMy) * MERCATOR_WORLD_M;
          y1 = is3D
            ? worldAltY(pt1.altFt, pt1.altFt < 80, camZoom, mercatorScaleAtLat(pt1.lat), 40)
            : isPrioritySel
              ? 1.5
              : 1.25;
        }
        const [r0, g0, b0] = geofsAltitudeRgbNorm(pt0.altFt);
        const [r1, g1, b1] = geofsAltitudeRgbNorm(pt1.altFt);

        for (const wrap of isGlobe ? [0] : trailWraps) {
          const shift = wrap * MERCATOR_WORLD_M;
          const x0 = baseX0 + shift;
          const x1 = baseX1 + shift;
          if (isPrioritySel) {
            if (selSegCount < MAX_SEL_TRAIL_SEGS) {
              const off = selSegCount * 6;
              selTrailPos[off] = x0;
              selTrailPos[off + 1] = y0;
              selTrailPos[off + 2] = z0;
              selTrailPos[off + 3] = x1;
              selTrailPos[off + 4] = y1;
              selTrailPos[off + 5] = z1;
              selTrailCol[off] = r0;
              selTrailCol[off + 1] = g0;
              selTrailCol[off + 2] = b0;
              selTrailCol[off + 3] = r1;
              selTrailCol[off + 4] = g1;
              selTrailCol[off + 5] = b1;
              selSegCount++;
            }
          } else if (bgSegCount < MAX_BG_TRAIL_SEGS) {
            const off = bgSegCount * 6;
            bgTrailPos[off] = x0;
            bgTrailPos[off + 1] = y0;
            bgTrailPos[off + 2] = z0;
            bgTrailPos[off + 3] = x1;
            bgTrailPos[off + 4] = y1;
            bgTrailPos[off + 5] = z1;
            bgTrailCol[off] = r0;
            bgTrailCol[off + 1] = g0;
            bgTrailCol[off + 2] = b0;
            bgTrailCol[off + 3] = r1;
            bgTrailCol[off + 4] = g1;
            bgTrailCol[off + 5] = b1;
            bgSegCount++;
          }
        }
        return {y0, y1};
      };

      const drawFlightTrail = (f: LiveFlight, isSel: boolean, isPrioritySel: boolean) => {
        const key = f.icao24 || f.id;
        const detailPts =
          isSel && (selectedDetailRef.current?.trail?.length ?? 0) > 1
            ? selectedDetailRef.current!.trail
            : [];
        const detailTrail = detailPts.map((p) => ({lat: p.lat, lon: p.lon, altFt: p.altFt}));
        const clientTrail = clientTrailMapRef.current.get(key) ?? [];
        const raw =
          detailTrail.length > 0
            ? [...detailTrail, ...clientTrail]
            : clientTrail;
        if (raw.length < 1 && !isSel) return;

        const pooled = flightPoolRef.current.get(f.id);
        const chains = sanitizeAndSmoothTrail(
          raw,
          f,
          pooled?.renderLat ?? f.lat,
          pooled?.renderLon ?? f.lon,
        );
        if (isSel && chains.length > 0) {
          const lastChain = chains[chains.length - 1];
          selectedLastTrailPt = lastChain[lastChain.length - 1] ?? null;
        }

        for (const chain of chains) {
          if (chain.length < 2) continue;
          const step = !isPrioritySel && camZoom < 8.5 && chain.length > 24 ? 2 : 1;

          let prevIdx = 0;
          for (let i = step; i < chain.length; i += step) {
            const pt0 = chain[prevIdx];
            const pt1 = chain[i];
            prevIdx = i;
            const {y0, y1} = pushSegment(pt0, pt1, isPrioritySel);

            if (isSel) {
              const matchedSpd0 =
                detailPts.find((dp) => Math.abs(dp.lat - pt0.lat) < 0.05 && Math.abs(dp.lon - pt0.lon) < 0.05)?.speedKts ??
                f.groundSpeedKts;
              const matchedSpd1 =
                detailPts.find((dp) => Math.abs(dp.lat - pt1.lat) < 0.05 && Math.abs(dp.lon - pt1.lon) < 0.05)?.speedKts ??
                f.groundSpeedKts;
              selectedTrailSegsRef.current.push({
                lat0: pt0.lat,
                lon0: pt0.lon,
                alt0: pt0.altFt,
                spd0: matchedSpd0,
                lat1: pt1.lat,
                lon1: pt1.lon,
                alt1: pt1.altFt,
                spd1: matchedSpd1,
                y0,
                y1,
              });
            }
          }

          if (prevIdx < chain.length - 1) {
            pushSegment(chain[prevIdx], chain[chain.length - 1], isPrioritySel);
          }
        }
      };

      const showSelTrails =
        selectedFlightTrailsOnlyRef.current || iso || s.flightPathMode !== 'off';
      if (showSelTrails) {
        if (sel) drawFlightTrail(sel, true, true);
        const selIds = selectedFlightIdsRef.current;
        if (selIds.size > 0) {
          for (const f of flightsRef.current) {
            if (f.id !== sel?.id && selIds.has(f.id)) {
              drawFlightTrail(f, false, true);
            }
          }
        }
      }

      if (s.flightPathMode === 'all' && !iso && camZoom >= 3.8) {
        let count = 0;
        const maxBg = camZoom >= 8.5 ? 130 : isGlobe ? 45 : 65;
        const selIds = selectedFlightIdsRef.current;
        const fullLon = bounds.east - bounds.west >= 340;
        for (const f of flightsRef.current) {
          if (count >= maxBg) break;
          if (f.onGround || f.id === sel?.id || selIds.has(f.id)) continue;
          if (f.lat < bounds.south || f.lat > bounds.north) continue;
          if (
            !fullLon &&
            !(
              (f.lon >= bounds.west && f.lon <= bounds.east) ||
              (f.lon + 360 >= bounds.west && f.lon + 360 <= bounds.east) ||
              (f.lon - 360 >= bounds.west && f.lon - 360 <= bounds.east)
            )
          ) {
            continue;
          }
          drawFlightTrail(f, false, false);
          count++;
        }
      }

      selTrailGeo.setDrawRange(0, selSegCount * 2);
      (selTrailGeo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
      (selTrailGeo.attributes.color as THREE.BufferAttribute).needsUpdate = true;
      selTrailLines.visible = selSegCount > 0;

      bgTrailGeo.setDrawRange(0, bgSegCount * 2);
      (bgTrailGeo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
      (bgTrailGeo.attributes.color as THREE.BufferAttribute).needsUpdate = true;
      bgTrailLines.visible = bgSegCount > 0;

      const buildGlobeArcPoints = (latA: number, lonA: number, altA: number, latB: number, lonB: number, altB: number) => {
        const pts: THREE.Vector3[] = [];
        const vA = latLonAltToGlobeVec3(latA, lonA, altA, new THREE.Vector3()).normalize();
        const vB = latLonAltToGlobeVec3(latB, lonB, altB, new THREE.Vector3()).normalize();
        const segs = 36;
        for (let k = 0; k <= segs; k++) {
          const t = k / segs;
          const v = new THREE.Vector3().lerpVectors(vA, vB, t).normalize();
          const alt = THREE.MathUtils.lerp(altA, altB, t) + Math.sin(t * Math.PI) * 35_000;
          pts.push(v.multiplyScalar(EARTH_RADIUS_M + alt));
        }
        return pts;
      };

      if (sel && iso && !plannedRouteRef.current) {
        const destCode = (selectedDetailRef.current?.destinationIata || sel.destination || '').toUpperCase();
        const destIcao = (selectedDetailRef.current?.destinationIcao || '').toUpperCase();
        const destAp = unifiedAirportsRef.current.find(
          (a) => (destIcao && a.icao === destIcao) || (destCode && a.iata === destCode),
        );
        if (destAp) {
          const pts = isGlobe
            ? buildGlobeArcPoints(sel.lat, sel.lon, globeAltM(sel.altitudeFt, sel.onGround), destAp.lat, destAp.lon, 4000)
            : [
                new THREE.Vector3(
                  shortestWrappedX(sel.lon, anchorMx),
                  is3D ? worldAltY(sel.altitudeFt, sel.onGround, camZoom, mercatorScaleAtLat(sel.lat), 40) : 1.4,
                  (latToMy(sel.lat) - anchorMy) * MERCATOR_WORLD_M,
                ),
                new THREE.Vector3(
                  shortestWrappedX(destAp.lon, anchorMx),
                  2,
                  (latToMy(destAp.lat) - anchorMy) * MERCATOR_WORLD_M,
                ),
              ];
          const pGeo = new THREE.BufferGeometry().setFromPoints(pts);
          const pMat = new THREE.LineDashedMaterial({
            color: '#38BDF8',
            dashSize: isGlobe ? 140000 : 12000,
            gapSize: isGlobe ? 90000 : 8000,
            transparent: true,
            opacity: 0.78,
          });
          const pLine = new THREE.Line(pGeo, pMat);
          pLine.computeLineDistances();
          routeDashGroup.add(pLine);
        }
      }

      const route = plannedRouteRef.current;
      if (route) {
        const pts = isGlobe
          ? buildGlobeArcPoints(route.originLat, route.originLon, 8000, route.destLat, route.destLon, 8000)
          : [
              new THREE.Vector3(
                shortestWrappedX(route.originLon, anchorMx),
                2,
                (latToMy(route.originLat) - anchorMy) * MERCATOR_WORLD_M,
              ),
              new THREE.Vector3(
                shortestWrappedX(route.destLon, anchorMx),
                2,
                (latToMy(route.destLat) - anchorMy) * MERCATOR_WORLD_M,
              ),
            ];
        const rGeo = new THREE.BufferGeometry().setFromPoints(pts);
        const rMat = new THREE.LineDashedMaterial({
          color: '#D946EF',
          dashSize: isGlobe ? 160000 : 15000,
          gapSize: isGlobe ? 100000 : 9000,
        });
        const rLine = new THREE.Line(rGeo, rMat);
        rLine.computeLineDistances();
        routeDashGroup.add(rLine);
      }
    };

    const rebuild3DClouds = (anchorMx: number, anchorMy: number, is3D: boolean, camZoom: number) => {
      if (!is3D || camZoom < 5.0) {
        cloudInst.count = 0;
        avgCloudCover01 = 0.2;
        activePrecipStations = [];
        return;
      }
      const cLat = myToLat(camStateRef.current.my);
      const cLon = mxToLon(camStateRef.current.mx);
      const satSamples = getCachedSatelliteCloudSamples(cLat, cLon, camZoom);
      const windGrid = wxLayersDataRef.current?.windGrid ?? [];
      const effectiveStyle = resolveEffectiveStyle();
      const field = buildHybridCloudField({
        anchorMx,
        anchorMy,
        centerLat: cLat,
        centerLon: cLon,
        camZoom,
        isNight: effectiveStyle === 'maptiler-dark',
        maxPuffs: MAX_CLOUDS,
        metars: airportsRef.current,
        windGrid,
        satelliteSamples: satSamples,
        worldAltYFn: (altFt, onGround, z, mScale) => worldAltY(altFt, onGround, z, mScale, 40),
      });
      avgCloudCover01 = field.avgCloudCover;
      activePrecipStations = field.precipStations;

      for (let idx = 0; idx < field.puffs.length; idx++) {
        const puff = field.puffs[idx];
        _dummyScale.set(puff.sx, puff.sy, puff.sz);
        _dummyQuat.setFromAxisAngle(_projVec.set(0, 1, 0), puff.rotY);
        _dummyMatrix.compose(_projVec.set(puff.x, puff.y, puff.z), _dummyQuat, _dummyScale);
        cloudInst.setMatrixAt(idx, _dummyMatrix);
        _tempColor.set(puff.tintHex);
        cloudInst.setColorAt(idx, _tempColor);
      }
      cloudInst.count = field.puffs.length;
      cloudInst.instanceMatrix.needsUpdate = true;
      if (cloudInst.instanceColor) cloudInst.instanceColor.needsUpdate = true;
    };

    const tick = () => {
      if (disposed) return;
      const nowMs = performance.now();
      const dt = Math.min(0.08, Math.max(0.001, (nowMs - lastFrameMs) / 1000));
      lastFrameMs = nowMs;

      const cam = camStateRef.current;

      // Keyboard Free-Flight Navigation (WASD/Arrows pan, Q/E vertical altitude, R/F pitch up/down toward horizon)
      if (pressedKeys.size > 0) {
        const flySpeed = (Math.pow(2, -cam.zoom) * 0.45) * dt;
        const bearRad = THREE.MathUtils.degToRad(cam.bearingDeg);
        const fwdX = Math.sin(bearRad);
        const fwdZ = -Math.cos(bearRad);
        const rightX = Math.cos(bearRad);
        const rightZ = Math.sin(bearRad);
        let moved = false;
        if (pressedKeys.has('KeyW') || pressedKeys.has('ArrowUp')) {
          cam.targetMx = ((cam.targetMx + fwdX * flySpeed) % 1 + 1) % 1;
          cam.targetMy = THREE.MathUtils.clamp(cam.targetMy + fwdZ * flySpeed, 0.03, 0.97);
          moved = true;
        }
        if (pressedKeys.has('KeyS') || pressedKeys.has('ArrowDown')) {
          cam.targetMx = ((cam.targetMx - fwdX * flySpeed) % 1 + 1) % 1;
          cam.targetMy = THREE.MathUtils.clamp(cam.targetMy - fwdZ * flySpeed, 0.03, 0.97);
          moved = true;
        }
        if (pressedKeys.has('KeyD') || pressedKeys.has('ArrowRight')) {
          cam.targetMx = ((cam.targetMx + rightX * flySpeed) % 1 + 1) % 1;
          cam.targetMy = THREE.MathUtils.clamp(cam.targetMy + rightZ * flySpeed, 0.03, 0.97);
          moved = true;
        }
        if (pressedKeys.has('KeyA') || pressedKeys.has('ArrowLeft')) {
          cam.targetMx = ((cam.targetMx - rightX * flySpeed) % 1 + 1) % 1;
          cam.targetMy = THREE.MathUtils.clamp(cam.targetMy - rightZ * flySpeed, 0.03, 0.97);
          moved = true;
        }
        if (pressedKeys.has('KeyE')) {
          cam.targetElevOffsetM = THREE.MathUtils.clamp(cam.targetElevOffsetM + 1600 * dt, -500, 18000);
        }
        if (pressedKeys.has('KeyQ')) {
          cam.targetElevOffsetM = THREE.MathUtils.clamp(cam.targetElevOffsetM - 1600 * dt, -500, 18000);
        }
        if (pressedKeys.has('KeyR')) {
          cam.targetPitchDeg = THREE.MathUtils.clamp(cam.targetPitchDeg + 38 * dt, 0, 84);
        }
        if (pressedKeys.has('KeyF')) {
          cam.targetPitchDeg = THREE.MathUtils.clamp(cam.targetPitchDeg - 38 * dt, 0, 84);
        }
        if (moved) onUserDragBreakFollowRef.current?.();
      }

      // Apply followSelected gently
      if (followSelectedRef.current && selectedFlightRef.current && dragMode === 'none') {
        const pooled = flightPoolRef.current.get(selectedFlightRef.current.id);
        cam.targetMx = lonToMx(pooled ? pooled.renderLon : selectedFlightRef.current.lon);
        cam.targetMy = latToMy(pooled ? pooled.renderLat : selectedFlightRef.current.lat);
      } else if (dragMode === 'none' && (Math.abs(cam.velMx) > 1e-8 || Math.abs(cam.velMy) > 1e-8)) {
        cam.targetMx = ((cam.targetMx + cam.velMx * (dt * 60)) % 1 + 1) % 1;
        cam.targetMy = THREE.MathUtils.clamp(cam.targetMy + cam.velMy * (dt * 60), 0.03, 0.97);
        const decay = Math.exp(-7.5 * dt);
        cam.velMx *= decay;
        cam.velMy *= decay;
      }

      cam.zoom = THREE.MathUtils.damp(cam.zoom, cam.targetZoom, 15, dt);
      cam.pitchDeg = THREE.MathUtils.damp(cam.pitchDeg, cam.targetPitchDeg, 12, dt);
      cam.elevOffsetM = THREE.MathUtils.damp(cam.elevOffsetM, cam.targetElevOffsetM, 11, dt);

      // Lock horizontal coords cleanly during pan or exact algebraic cursor-pinned wheel zoom
      if (dragMode === 'pan') {
        cam.mx = cam.targetMx;
        cam.my = cam.targetMy;
      } else if (
        wheelAnchor.active &&
        nowMs < wheelAnchor.expiresAt &&
        dragMode === 'none' &&
        !followSelectedRef.current &&
        Math.abs(cam.zoom - cam.targetZoom) > 0.0004
      ) {
        const curScale = Math.pow(2, wheelAnchor.startZoom - cam.zoom);
        cam.mx = ((wheelAnchor.anchorMx - wheelAnchor.startDMx * curScale) % 1 + 1) % 1;
        cam.my = THREE.MathUtils.clamp(wheelAnchor.anchorMy - wheelAnchor.startDMy * curScale, 0.03, 0.97);
      } else {
        if (wheelAnchor.active && (nowMs >= wheelAnchor.expiresAt || Math.abs(cam.zoom - cam.targetZoom) <= 0.0004)) {
          wheelAnchor.active = false;
        }
        // Smooth shortest-path modular horizontal damping across ±180° antimeridian
        const dmx = wrapDeltaMx(cam.targetMx - cam.mx);
        cam.mx = ((cam.mx + dmx * (1 - Math.exp(-16 * dt))) % 1 + 1) % 1;
        cam.my = THREE.MathUtils.damp(cam.my, cam.targetMy, 16, dt);
      }

      const bearDelta = ((cam.targetBearingDeg - cam.bearingDeg + 540) % 360) - 180;
      cam.bearingDeg = (cam.bearingDeg + bearDelta * (1 - Math.exp(-12 * dt)) + 360) % 360;

      if (cam.targetZoom < MIN_ZOOM_GLOBE) {
        cam.targetZoom = MIN_ZOOM_GLOBE;
      }

      const s = settingsRef.current;
      const effectiveStyle = resolveEffectiveStyle();
      const isNightTerrain = effectiveStyle === 'maptiler-dark';

      const {camDist, mPerPx, centerLat, w, h, isGlobe} = syncCameraTransform();
      if (isGlobe !== prevIsGlobe) {
        prevIsGlobe = isGlobe;
        dirtyRef.current.trails = true;
        dirtyRef.current.tileAndHud = true;
        dirtyRef.current.airfields = true;
        dirtyRef.current.hazards = true;
        dirtyRef.current.clouds = true;
        dirtyRef.current.dayNight = true;
        dirtyRef.current.atc = true;
        dirtyRef.current.oceanic = true;
        dirtyRef.current.wxLayers = true;
        dirtyTimezones = true;
        if (!isGlobe) {
          lastTileHash = '';
          lastAirfieldScanMs = 0;
          lastAirfieldSyncMs = 0;
        }
      }
      spriteAtlasMat.uniforms.uGlobeMode.value = isGlobe ? 1.0 : 0.0;
      spriteAtlasMat.depthTest = isGlobe;
      ringInstMat.uniforms.uGlobeMode.value = isGlobe ? 1.0 : 0.0;
      ringInstMat.depthTest = isGlobe;

      const globeOrbitalMix = isGlobe
        ? THREE.MathUtils.smoothstep(GLOBE_ENTER_ZOOM - cam.zoom, 0.15, 1.85)
        : 0;
      const globePitchAlpha = THREE.MathUtils.smoothstep(cam.pitchDeg, 8, 22);
      const globeSpaceAlpha = isGlobe
        ? THREE.MathUtils.clamp(globeOrbitalMix * (0.42 + 0.58 * globePitchAlpha), 0, 1.0)
        : 0;

      tileManager.syncZoomAndTheme(cam.zoom, mPerPx, effectiveStyle);
      const originMx = cam.mx;
      const originMy = cam.my;
      const centerLon = mxToLon(originMx);
      const is3D = cam.pitchDeg > 10;
      const bounds = getVisibleBoundsApprox(cam, w, h);

      // Update Astronomical Sun & Moon, Horizon Sky Dome OR 3D Globe + Space Backdrop
      const utcNowDate = new Date();
      const utcHoursNow =
        utcNowDate.getUTCHours() + utcNowDate.getUTCMinutes() / 60 + utcNowDate.getUTCSeconds() / 3600;
      computeSolarDirection(centerLat, centerLon, utcHoursNow, _sunDir, utcNowDate);
      const moonPhaseNow = computeMoonDirectionAndPhase(utcNowDate, centerLat, centerLon, _moonDir);
      const skyNight = THREE.MathUtils.clamp((-_sunDir.y + 0.06) / 0.22, 0, 1);
      const twilightWeight = THREE.MathUtils.clamp(1.0 - Math.abs(_sunDir.y - 0.05) / 0.22, 0, 1);
      const cloudAtten = computeCloudSunAttenuation(avgCloudCover01);

      // Smoothly blend background sky from map/horizon base into cosmic slate across 2D <-> 3D Globe handoff
      const flatBgBase = new THREE.Color(isNightTerrain ? '#242423' : '#f2f2ee');
      const spaceBgCol = new THREE.Color(isNightTerrain ? '#050811' : '#0b1220');
      const horizonMixCol = _colDayHorizon
        .clone()
        .lerp(_colDuskHorizon, twilightWeight * 0.65)
        .lerp(_colNightHorizon, Math.max(skyNight, isNightTerrain ? 0.55 : 0));
      const bgMixCol = isGlobe
        ? (is3D ? horizonMixCol.lerp(flatBgBase, 1 - globePitchAlpha) : flatBgBase.clone()).lerp(
            spaceBgCol,
            globeSpaceAlpha,
          )
        : is3D
          ? horizonMixCol
          : flatBgBase;
      (scene.background as THREE.Color).copy(bgMixCol);

      if (isGlobe) {
        skyDome.visible = false;
        scene.fog = null;
        const globeMoonPhase = computeGlobeSunAndMoonDir(utcNowDate, _globeSunWorld, _globeMoonWorld);
        globeEarth.update({
          visible: true,
          opacity: 1.0,
          orbitalMix: globeOrbitalMix,
          spaceOpacity: globeSpaceAlpha,
          style: effectiveStyle,
          cameraPos: camera.position,
          cameraFar: camera.far,
          sunDirWorld: _globeSunWorld,
          moonDirWorld: _globeMoonWorld,
          moonPhase: globeMoonPhase,
          timeSec: nowMs * 0.001,
          tileManager,
        });
        sun.target.position.set(0, 0, 0);
        sun.position.copy(_globeSunWorld).multiplyScalar(EARTH_RADIUS_M * 3.0);
        sun.color.copy(_colDaySun);
        sun.intensity = 2.05;
        sun.castShadow = false;
        hemi.intensity = 1.15;
      } else {
        globeEarth.update({
          visible: false,
          orbitalMix: 0,
          style: effectiveStyle,
          cameraPos: camera.position,
          cameraFar: camera.far,
          sunDirWorld: _globeSunWorld,
          moonDirWorld: _globeMoonWorld,
          moonPhase: moonPhaseNow,
          timeSec: nowMs * 0.001,
          tileManager,
        });

        if (cam.pitchDeg > 12) {
          skyDome.visible = true;
          skyDome.position.copy(camera.position);
          const skyR = Math.max(180000, camDist * 5.0);
          skyDome.scale.setScalar(skyR / 420000);
          skyMat.uniforms.uSunDir.value.copy(_sunDir);
          skyMat.uniforms.uMoonDir.value.copy(_moonDir);
          skyMat.uniforms.uMoonPhase.value = moonPhaseNow;
          skyMat.uniforms.uTime.value = nowMs * 0.001;
          skyMat.uniforms.uHaze.value = THREE.MathUtils.clamp(0.24 + avgCloudCover01 * 0.35, 0.15, 0.88);
          skyMat.uniforms.uCloudOvercast.value = avgCloudCover01;
          skyMat.uniforms.uNightFactor.value = skyNight;

          horizonFog.color
            .copy(_colDayHorizon)
            .lerp(_colOvercastHorizon, avgCloudCover01 * 0.55 * (1 - skyNight))
            .lerp(_colDuskHorizon, twilightWeight * 0.72 * (1 - avgCloudCover01 * 0.45))
            .lerp(_colNightHorizon, skyNight);
          const pitchFade = THREE.MathUtils.smoothstep(cam.pitchDeg, 12, 46);
          horizonFog.density = (0.045 / Math.max(8500, camDist * 2.2)) * pitchFade;
          scene.fog = horizonFog;
        } else {
          skyDome.visible = false;
          scene.fog = null;
        }

        const sunRadius = Math.max(1800, camDist * 1.4);
        const shadowHalfSpan = THREE.MathUtils.clamp(camDist * 0.65, 160, 4200);
        sun.target.position.set(0, 0, 0);
        if (skyNight > 0.75) {
          _keyLightDir.copy(_moonDir);
          if (_keyLightDir.y < 0.24) _keyLightDir.y = 0.24;
          _keyLightDir.normalize();
          sun.position.copy(_keyLightDir).multiplyScalar(sunRadius);
          sun.color.copy(_colMoonKey);
          sun.intensity = THREE.MathUtils.lerp(0.85, 1.35, moonPhaseNow) * cloudAtten;
          sun.castShadow = !isSoftwareGl && is3D && cam.zoom >= 10.5 && _moonDir.y > 0.02;
        } else {
          _keyLightDir.copy(_sunDir);
          if (_keyLightDir.y < 0.18) _keyLightDir.y = 0.18;
          _keyLightDir.normalize();
          sun.position.copy(_keyLightDir).multiplyScalar(sunRadius);
          sun.color.copy(_colDaySun).lerp(_colDuskSun, twilightWeight * 0.78);
          sun.intensity = THREE.MathUtils.lerp(2.15, 1.25, skyNight) * cloudAtten;
          sun.castShadow = !isSoftwareGl && is3D && cam.zoom >= 10.5;
        }
        if (sun.castShadow) {
          sun.shadow.camera.left = -shadowHalfSpan;
          sun.shadow.camera.right = shadowHalfSpan;
          sun.shadow.camera.top = shadowHalfSpan;
          sun.shadow.camera.bottom = -shadowHalfSpan;
          sun.shadow.camera.far = sunRadius * 2.4;
          sun.shadow.camera.updateProjectionMatrix();
        }
        hemi.intensity = THREE.MathUtils.lerp(1.32, 0.82, skyNight) * THREE.MathUtils.lerp(1.0, 0.82, avgCloudCover01);
        cloudMat.color
          .set('#FFFFFF')
          .lerp(_colDuskSun, twilightWeight * 0.48)
          .lerp(_colMoonKey, skyNight * 0.72);
      }

      // Rebase stable world anchor ONLY in flat mode if camera drifted > 0.04 Mercator units (~1,600km) across shortest wrap
      let rebasedAnchor = false;
      if (!isGlobe && Math.hypot(wrapDeltaMx(originMx - worldAnchorRef.mx), originMy - worldAnchorRef.my) > 0.04) {
        worldAnchorRef.mx = originMx;
        worldAnchorRef.my = originMy;
        rebasedAnchor = true;
        dirtyRef.current.tileAndHud = true;
        dirtyRef.current.airfields = true;
        dirtyRef.current.hazards = true;
        dirtyRef.current.trails = true;
        dirtyRef.current.clouds = true;
        dirtyRef.current.dayNight = true;
        dirtyRef.current.atc = true;
        dirtyRef.current.oceanic = true;
        dirtyRef.current.enroute = true;
      }
      if (isGlobe) {
        stableAnchorRoot.position.set(0, 0, 0);
      } else {
        stableAnchorRoot.position.set(
          wrapDeltaMx(worldAnchorRef.mx - originMx) * MERCATOR_WORLD_M,
          0,
          (worldAnchorRef.my - originMy) * MERCATOR_WORLD_M,
        );
      }

      // Debounced bounds notification to parent app (with +8% margin and full lon support across ±180°)
      if (nowMs - lastBoundsEmitMs > 360) {
        const bKey = `${cam.mx.toFixed(4)}|${cam.my.toFixed(4)}|${cam.zoom.toFixed(1)}`;
        if (bKey !== lastEmittedKey) {
          lastEmittedKey = bKey;
          lastBoundsEmitMs = nowMs;
          const latPad = Math.max(0.15, (bounds.north - bounds.south) * 0.08);
          const lonPad = Math.max(0.2, (bounds.east - bounds.west) * 0.08);
          const wideAntimeridian =
            bounds.east - bounds.west >= 340 || bounds.west - lonPad < -180 || bounds.east + lonPad > 180;
          onBoundsRef.current(
            {
              lamin: Math.max(-85, bounds.south - latPad),
              lomin: wideAntimeridian ? -180 : bounds.west - lonPad,
              lamax: Math.min(85, bounds.north + latPad),
              lomax: wideAntimeridian ? 180 : bounds.east + lonPad,
            },
            cam.zoom,
          );
        }
      }

      // Keep global aeronautical layers & hazards visible in BOTH flat and globe modes!
      tileManager.getGroup().visible = !isGlobe;
      aviationOverlays.root.visible = true;
      aviationOverlays.rebuildEnrouteVisible(!isGlobe);
      airfieldsRoot.visible = !isGlobe;
      buildingsManager.getGroup().visible = !isGlobe;
      hazardsRoot.visible = true;
      cloudsRoot.visible = !isGlobe;

      // 1b) Update Day/Night Line, Time Zones, ATC Boundaries & Oceanic Tracks (Flat + Globe continuous)
      if (dirtyRef.current.dayNight) {
        dirtyRef.current.dayNight = false;
        aviationOverlays.rebuildDayNight(
          worldAnchorRef.mx,
          worldAnchorRef.my,
          s.showDayNightLine,
          isNightTerrain,
          isGlobe,
        );
      }
      if (dirtyTimezones || rebasedAnchor || dirtyRef.current.atc) {
        dirtyTimezones = false;
        aviationOverlays.rebuildTimeZones(
          worldAnchorRef.mx,
          worldAnchorRef.my,
          Boolean(s.showTimeZones),
          isNightTerrain,
          isGlobe,
        );
      }
      if (dirtyRef.current.atc) {
        dirtyRef.current.atc = false;
        aviationOverlays.rebuildAtcBoundaries(
          worldAnchorRef.mx,
          worldAnchorRef.my,
          s.showAtcBoundaries,
          isNightTerrain,
          isGlobe,
        );
      }
      if (dirtyRef.current.oceanic) {
        dirtyRef.current.oceanic = false;
        aviationOverlays.rebuildOceanicTracks(
          worldAnchorRef.mx,
          worldAnchorRef.my,
          s.showOceanicTracks,
          isNightTerrain,
          isGlobe,
        );
      }

      const wl = s.wxLayers ?? DEFAULT_WX_LAYERS;
      if (dirtyWxLayers || rebasedAnchor || dirtyRef.current.wxLayers) {
        dirtyWxLayers = false;
        dirtyRef.current.wxLayers = false;
        aviationOverlays.rebuildWeatherLayers(worldAnchorRef.mx, worldAnchorRef.my, {
          wxLayers: wl,
          zoom: cam.zoom,
          isNightTerrain,
          isGlobe,
        });
      }

      // 1) Update Basemap Tiles + Enroute Layers (Flat mode)
      const zoomBand = Math.floor(cam.zoom / 1.5);
      const hazardKey = `${isGlobe ? 'G' : worldAnchorRef.mx.toFixed(3)}|${isGlobe ? 'G' : worldAnchorRef.my.toFixed(3)}|${is3D}|${isGlobe}|${zoomBand}`;
      if (dirtyRef.current.hazards || hazardKey !== lastHazardKey) {
        dirtyRef.current.hazards = false;
        lastHazardKey = hazardKey;
        rebuildHazards(worldAnchorRef.mx, worldAnchorRef.my, is3D, cam.zoom, isGlobe);
      }

      if (!isGlobe) {
        const rv = rainviewerRef.current;
        const rvFrame = rv && rv.frames.length > 0 ? rv.frames[radarFrameIdxRef.current] ?? rv.frames[rv.frames.length - 1] : null;
        const rvUrl = rv && rvFrame ? `${rv.host}${rvFrame.path}/256/{z}/{x}/{y}/2/1_1.png` : undefined;
        const tileCellX = Math.floor(cam.mx * 4096);
        const tileCellY = Math.floor(cam.my * 4096);
        const wxMask = `${s.wxLayers?.cloudCoverage ? 1 : 0}${s.wxLayers?.totalPrecip ? 1 : 0}${s.wxLayers?.intensePrecip ? 1 : 0}${s.wxLayers?.naRadar ? 1 : 0}`;
        const pitchBucket = Math.floor(cam.pitchDeg / 8);
        const tileHash = `${tileCellX}|${tileCellY}|${cam.zoom.toFixed(1)}|${effectiveStyle}|${s.showRadar}|${wxMask}|${rvUrl || ''}|${pitchBucket}|${w}|${h}`;

        if (tileHash !== lastTileHash || dirtyRef.current.tileAndHud || rebasedAnchor) {
          lastTileHash = tileHash;
          dirtyRef.current.tileAndHud = false;
          tileManager.update({
            anchorMx: worldAnchorRef.mx,
            anchorMy: worldAnchorRef.my,
            centerMx: cam.mx,
            centerMy: cam.my,
            zoom: cam.zoom,
            style: effectiveStyle,
            showRadar: s.showRadar,
            radarOpacity: s.radarOpacity,
            radarUrlTemplate: rvUrl,
            wxLayers: s.wxLayers,
            aspect: w / Math.max(1, h),
            fovDeg: FOV_DEG,
            pitchDeg: cam.pitchDeg,
          });
        }

        // Fetch viewport enroute airways + waypoints when bounds/zoom bracket shifts
        const wantsEnroute = s.showHighAirways || s.showLowAirways || s.showWaypoints;
        if (wantsEnroute && !enrouteFetchInFlight && nowMs - lastEnrouteFetchMs > 380) {
          const zTier = cam.zoom < 4.5 ? 1 : cam.zoom < 6.5 ? 2 : cam.zoom < 8.8 ? 3 : 4;
          const eqKey = `${bounds.south.toFixed(0)}|${bounds.north.toFixed(0)}|${bounds.west.toFixed(0)}|${bounds.east.toFixed(0)}|${zTier}`;
          if (eqKey !== lastEnrouteQueryKey) {
            lastEnrouteQueryKey = eqKey;
            lastEnrouteFetchMs = nowMs;
            enrouteFetchInFlight = true;
            const qs = new URLSearchParams({
              lamin: bounds.south.toFixed(2),
              lamax: bounds.north.toFixed(2),
              lomin: bounds.west.toFixed(2),
              lomax: bounds.east.toFixed(2),
              zoom: cam.zoom.toFixed(1),
            });
            void apiFetchJson<EnrouteChartResponse>(`/api/nav/enroute?${qs.toString()}`)
              .then((res) => {
                if (!disposed && res) {
                  aviationOverlays.setEnrouteData(res);
                  dirtyRef.current.enroute = true;
                }
              })
              .catch(() => {})
              .finally(() => {
                enrouteFetchInFlight = false;
              });
          }
        }

        if (dirtyRef.current.enroute) {
          dirtyRef.current.enroute = false;
          aviationOverlays.rebuildEnrouteCharts(worldAnchorRef.mx, worldAnchorRef.my, {
            showHighAirways: s.showHighAirways,
            showLowAirways: s.showLowAirways,
            showWaypoints: s.showWaypoints,
            zoom: cam.zoom,
            isNightTerrain,
          });
        }

        // Fetch Weather Hazard / Wind Barb / Volcanic / PIREP / Lightning / Fog + 3D Cloud layers
        const wantsVectorWx =
          wl.windBarbs || wl.sigwx || wl.airepsPireps || wl.volcanic || wl.lightning || wl.fog;
        const wantsGridWx = wantsVectorWx || (is3D && cam.zoom >= 5.0);
        if (wantsGridWx && !wxLayerFetchInFlight && nowMs - lastWxLayerFetchMs > 1400) {
          const wqKey = `${Math.round(bounds.south / 3)}|${Math.round(bounds.north / 3)}|${Math.round(bounds.west / 4)}|${Math.round(bounds.east / 4)}`;
          if (wqKey !== lastWxLayerKey) {
            lastWxLayerKey = wqKey;
            lastWxLayerFetchMs = nowMs;
            wxLayerFetchInFlight = true;
            const qs = new URLSearchParams({
              lamin: bounds.south.toFixed(1),
              lamax: bounds.north.toFixed(1),
              lomin: bounds.west.toFixed(1),
              lomax: bounds.east.toFixed(1),
            });
            void apiFetchJson<WeatherLayersResponse>(`/api/weather/layers?${qs.toString()}`)
              .then((res) => {
                if (!disposed && res) {
                  wxLayersDataRef.current = res;
                  aviationOverlays.setWeatherLayers(res);
                  dirtyWxLayers = true;
                  dirtyRef.current.clouds = true;
                }
              })
              .catch(() => {})
              .finally(() => {
                wxLayerFetchInFlight = false;
              });
          }
        }

        // 2) Persistent GPU Airfields Layer (GLUED to worldAnchorRef inside stableAnchorRoot!)
        const selApCode = (selectedAirportIcaoRef.current || '').toUpperCase();
        if (Math.abs(cam.zoom - lastAirfieldZoom) >= 0.35) {
          lastAirfieldZoom = cam.zoom;
          dirtyRef.current.airfields = true;
          lastAirfieldScanMs = 0;
        }

        if (cam.zoom >= 5.2 && (nowMs - lastAirfieldScanMs > 220 || dirtyRef.current.airfields)) {
          lastAirfieldScanMs = nowMs;
          const padLat = Math.max(2.6, (bounds.north - bounds.south) * 0.85);
          const padLon = Math.max(3.4, (bounds.east - bounds.west) * 0.85);
          const nearbyAps = unifiedAirportsRef.current
            .filter(
              (ap) =>
                Math.abs(ap.lat - centerLat) < padLat &&
                Math.abs((((ap.lon - centerLon + 540) % 360) - 180)) < padLon,
            )
            .sort(
              (a, b) =>
                Math.hypot(a.lat - centerLat, ((a.lon - centerLon + 540) % 360) - 180) -
                Math.hypot(b.lat - centerLat, ((b.lon - centerLon + 540) % 360) - 180),
            )
            .slice(0, 32);

          nearbyAps.forEach((ap, apIdx) => {
            airfieldStore.getInstant(ap.icao, ap.lat, ap.lon);
            const isSelAp =
              Boolean(selApCode) && (ap.icao.toUpperCase() === selApCode || ap.iata.toUpperCase() === selApCode);
            const wantDetail = cam.zoom >= 8.2 || isSelAp;
            void airfieldStore.ensureLoaded(ap.icao, ap.iata, ap.lat, ap.lon, wantDetail, isSelAp ? -1 : apIdx);
          });
        }

        if (dirtyRef.current.airfields || rebasedAnchor || nowMs - lastAirfieldSyncMs > 160) {
          dirtyRef.current.airfields = false;
          lastAirfieldSyncMs = nowMs;
          visibleAirfieldRecs.length = 0;
          const loadedList = airfieldStore.getAllLoaded();
          for (const surf of loadedList) {
            const lonDelta = (((surf.lon - centerLon + 540) % 360) - 180);
            const distDeg = Math.hypot(surf.lat - centerLat, lonDelta);
            const isSelAp =
              Boolean(selApCode) && (surf.icao.toUpperCase() === selApCode || surf.iata.toUpperCase() === selApCode);
            const inRange =
              (cam.zoom >= 5.2 && distDeg < 5.5) ||
              (isSelAp && cam.zoom >= 3.8 && distDeg < 10.0);
            const verTag = `${surf.source}|${surf.runways.length}|${surf.taxiways.length}|${surf.aprons.length}|${surf.terminals?.length ?? 0}|${surf.stands?.length ?? 0}|${surf.holdingPositions?.length ?? 0}|${surf.gates.length}|${isNightTerrain ? 1 : 0}`;
            let rec = builtAirfields.get(surf.icao);

            if (inRange) {
              if (!rec || rec.versionTag !== verTag) {
                if (rec) {
                  airfieldsRoot.remove(rec.handle.group);
                  rec.handle.dispose();
                }
                const handle = buildGpuAirfieldGroup(surf, isNightTerrain);
                airfieldsRoot.add(handle.group);
                rec = {handle, versionTag: verTag, lastSeen: nowMs};
                builtAirfields.set(surf.icao, rec);
              }
              // Always wrap-anchor to active worldAnchorRef so zoom-out + zoom-in across ±180° NEVER drifts!
              rec.handle.group.position.set(
                wrapDeltaMx(rec.handle.anchorMx - worldAnchorRef.mx) * MERCATOR_WORLD_M,
                0,
                (rec.handle.anchorMy - worldAnchorRef.my) * MERCATOR_WORLD_M,
              );
              rec.lastSeen = nowMs;
              rec.handle.group.visible = true;
              visibleAirfieldRecs.push(rec);
            } else if (rec) {
              rec.handle.group.visible = false;
            }
          }

          // Retain up to 96 built airfields persistently in GPU memory
          if (builtAirfields.size > 96) {
            const sortedOld = Array.from(builtAirfields.entries())
              .filter(([, v]) => !v.handle.group.visible)
              .sort((a, b) => a[1].lastSeen - b[1].lastSeen);
            while (builtAirfields.size > 96 && sortedOld.length > 0) {
              const [k, v] = sortedOld.shift()!;
              airfieldsRoot.remove(v.handle.group);
              v.handle.dispose();
              builtAirfields.delete(k);
            }
          }
        }

        const dprLights = isSoftwareGl ? 1 : Math.min(1.5, window.devicePixelRatio || 1);
        const nowSec = nowMs * 0.001;
        for (let ai = 0; ai < visibleAirfieldRecs.length; ai++) {
          const rec = visibleAirfieldRecs[ai];
          rec.handle.set3DMode(is3D);
          rec.handle.setZoom(cam.zoom);
          const nearestMetar = findNearestMetarWeather(
            rec.handle.icao,
            rec.handle.lat,
            rec.handle.lon,
            airportsRef.current,
            180,
          );
          if (nearestMetar) {
            rec.handle.setWind(nearestMetar.weather.windDirDeg, nearestMetar.weather.windSpeedKts);
          } else {
            rec.handle.setWind(null, 0);
          }
          rec.handle.tickAnimation(nowSec);
          if (rec.handle.lightMat) {
            rec.handle.lightMat.uniforms.uZoom.value = cam.zoom;
            rec.handle.lightMat.uniforms.uTime.value = nowSec;
            rec.handle.lightMat.uniforms.uPixelRatio.value = dprLights;
          }
        }

        // Optional 3D Buildings Layer (OSM Overpass primary + Cesium Ion fixed ECEF->ENU + AI night glow)
        buildingsManager.update({
          enabled: buildingsEnabledRef.current,
          is3D,
          zoom: cam.zoom,
          centerLat,
          centerLon,
          originMx: worldAnchorRef.mx,
          originMy: worldAnchorRef.my,
          nightFactor: isNightTerrain ? 0.92 : 0.0,
        });
      }

      // 3) Rebuild Trails (Mercator OR 3D Globe Spherical Arcs)
      const trailKey = `${worldAnchorRef.mx.toFixed(3)}|${worldAnchorRef.my.toFixed(3)}|${is3D}|${isGlobe}|${zoomBand}`;
      if (dirtyRef.current.trails || trailKey !== lastTrailKey) {
        dirtyRef.current.trails = false;
        lastTrailKey = trailKey;
        rebuildTrails(worldAnchorRef.mx, worldAnchorRef.my, is3D, cam.zoom, bounds, isGlobe);
      }

      if (!isGlobe && is3D && cam.zoom >= 5.0 && nowMs - lastSatSampleMs > 10000) {
        const satKey = `${Math.round(centerLat / 3)}|${Math.round(centerLon / 4)}|${Math.round(cam.zoom)}`;
        if (satKey !== lastSatSampleKey) {
          lastSatSampleKey = satKey;
          lastSatSampleMs = nowMs;
          void sampleGoesSatelliteCloudTileGrid(centerLat, centerLon, cam.zoom).then((samples) => {
            if (!disposed && samples.length > 0) dirtyRef.current.clouds = true;
          });
        }
      }

      const cloudKey = `${worldAnchorRef.mx.toFixed(3)}|${worldAnchorRef.my.toFixed(3)}|${is3D}|${isGlobe}|${zoomBand}`;
      if (dirtyRef.current.clouds || cloudKey !== lastCloudKey) {
        dirtyRef.current.clouds = false;
        lastCloudKey = cloudKey;
        rebuild3DClouds(worldAnchorRef.mx, worldAnchorRef.my, is3D && !isGlobe, cam.zoom);
      }

      // Live 3D Falling Precipitation Streaks beneath stormy/rainy METAR & Open-Meteo stations
      const nowSec = nowMs * 0.001;
      if (!isGlobe && is3D && cam.zoom >= 5.0 && activePrecipStations.length > 0) {
        let pIdx = 0;
        const tFall = nowSec % 1;
        for (const ps of activePrecipStations) {
          if (pIdx >= MAX_PRECIP_DROPS) break;
          const mScale = mercatorScaleAtLat(ps.lat);
          const ax = (lonToMx(ps.lon) - originMx) * MERCATOR_WORLD_M;
          const az = (latToMy(ps.lat) - originMy) * MERCATOR_WORLD_M;
          const ceilY = worldAltY(ps.ceilingFt, false, cam.zoom, mScale, 40);
          const radius = (ps.kind === 'storm' ? 7500 : 5500) * mScale;
          const dropsPerCell = ps.kind === 'storm' ? 22 : 14;
          for (let d = 0; d < dropsPerCell && pIdx < MAX_PRECIP_DROPS; d++) {
            const ang = d * 2.399 + ps.lat * 10;
            const rr = ((d * 0.37) % 1) * radius;
            const dx = ax + Math.cos(ang) * rr;
            const dz = az + Math.sin(ang) * rr;
            const phase = (tFall + d * 0.13) % 1;
            const yTop = ceilY * (1 - phase);
            const yBot = Math.max(0, yTop - Math.max(120, ceilY * (ps.kind === 'snow' ? 0.08 : 0.16)));
            const off = pIdx * 6;
            precipPos[off] = dx;
            precipPos[off + 1] = yTop;
            precipPos[off + 2] = dz;
            precipPos[off + 3] = dx;
            precipPos[off + 4] = yBot;
            precipPos[off + 5] = dz;
            pIdx++;
          }
        }
        precipGeo.setDrawRange(0, pIdx * 2);
        (precipGeo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
        precipLines.visible = pIdx > 0;
      } else {
        precipLines.visible = false;
      }

      // 4) Update Live Aircraft (WebGL2 Attribute-Driven InstancedBufferGeometry + Close-Up 3D Pool)
      const selIds = selectedFlightIdsRef.current;
      const activeFlights = selectFlightsForZoomAndRegion(
        flightsRef.current,
        bounds,
        selectedFlightRef.current?.id ?? null,
        selIds,
        isolateSelectedRef.current,
        s.showGroundTraffic,
      );

      const shouldSyncHud = nowMs - lastHudSyncMs > 125;
      const nextHits: ScreenHitTarget[] = [];
      const candidateTags: Array<ProjectedPlaneTag & {priority: number; estW: number; estH: number}> = [];
      const seen3D = new Set<string>();
      let used3DCount = 0;
      let inst2DCount = 0;
      let ringCount = 0;
      const MAX_3D_MODELS = isSoftwareGl ? 18 : cam.zoom >= 9.2 ? 84 : 42;
      const flatHalfScreenWorldX = !isGlobe ? 0.65 * w * mPerPx * (is3D ? 2.4 : 1.35) : 0;
      const planeWraps =
        !isGlobe && cam.zoom < 8.5
          ? originMx > 0.62
            ? [-1, 0, 1, 2]
            : originMx < 0.38
              ? [-2, -1, 0, 1]
              : [-1, 0, 1]
          : [0];

      const selId = selectedFlightRef.current?.id ?? null;
      const useAirnavYellow = s.aircraft3DStyle === 'airnav-yellow';
      const pb = playbackRef.current;
      const plOpts = s.planeLabels ?? DEFAULT_PLANE_LABELS;

      if (
        dirtyRef.current.flights ||
        nowMs - lastSortMs > 220 ||
        activeFlights.length !== lastSortCount ||
        selId !== lastSortSelId
      ) {
        dirtyRef.current.flights = false;
        lastSortMs = nowMs;
        lastSortCount = activeFlights.length;
        lastSortSelId = selId;
        sortedOrderCache = [...activeFlights].sort((a, b) => {
          const aScore =
            a.id === selId || selIds.has(a.id)
              ? 100
              : getEmergencySquawkMeta(a.squawk)
                ? 80
                : a.isLadd
                  ? 60
                  : a.isMilitary
                    ? 40
                    : a.onGround
                      ? -10
                      : 0;
          const bScore =
            b.id === selId || selIds.has(b.id)
              ? 100
              : getEmergencySquawkMeta(b.squawk)
                ? 80
                : b.isLadd
                  ? 60
                  : b.isMilitary
                    ? 40
                    : b.onGround
                      ? -10
                      : 0;
          if (aScore !== bScore) return bScore - aScore;
          const da = (a.lat - centerLat) ** 2 + (a.lon - centerLon) ** 2;
          const db = (b.lat - centerLat) ** 2 + (b.lon - centerLon) ** 2;
          return da - db;
        });
      }

      const sortedForDraw = sortedOrderCache;
      let selLivePos: {wx: number; wy: number; wz: number} | null = null;
      const nowEpochReal = Date.now() / 1000;
      const apCodeMap = unifiedAirportCodeMapRef.current;
      const errPosDecay = Math.exp(-3.4 * dt);
      const errTrkDecay = Math.exp(-5.0 * dt);

      for (let i = 0; i < sortedForDraw.length; i++) {
        const f = sortedForDraw[i];
        const entry = flightPoolRef.current.get(f.id);
        if (!entry) continue;

        let nextLat = entry.renderLat;
        let nextLon = entry.renderLon;
        let nextTrack = entry.renderTrack;
        let nextAltFt = f.altitudeFt;

        // Flight Playback Trail Interpolation when playback mode is enabled
        if (pb?.enabled) {
          const tKey = f.icao24 || f.id;
          const detTrail =
            f.id === selId && (selectedDetailRef.current?.trail?.length ?? 0) > 1
              ? selectedDetailRef.current!.trail
              : null;
          const rawTrail = detTrail ?? clientTrailMapRef.current.get(tKey);
          if (rawTrail && rawTrail.length >= 2) {
            const pNorm = Math.max(0, Math.min(1, pb.progress));
            const fIdx = pNorm * (rawTrail.length - 1);
            const i0 = Math.min(rawTrail.length - 2, Math.floor(fIdx));
            const i1 = i0 + 1;
            const frac = fIdx - i0;
            const p0 = rawTrail[i0];
            const p1 = rawTrail[i1];
            nextLat = p0.lat + (p1.lat - p0.lat) * frac;
            nextLon = p0.lon + (p1.lon - p0.lon) * frac;
            nextAltFt = p0.altFt + (p1.altFt - p0.altFt) * frac;
            const dLat = p1.lat - p0.lat;
            const dLon = (p1.lon - p0.lon) * Math.max(0.15, Math.cos(THREE.MathUtils.degToRad(p0.lat)));
            if (Math.hypot(dLat, dLon) > 1e-6) {
              nextTrack = (THREE.MathUtils.radToDeg(Math.atan2(dLon, dLat)) + 360) % 360;
            }
          }
        } else {
          // 60fps Continuous Velocity Extrapolation (Dead Reckoning) + Smooth Error Correction
          const ageSincePktSec = (nowMs - entry.lastPktMs) / 1000;
          const maxDrSec = f.onGround ? 6 : 26;
          if (!f.isEstimated && ageSincePktSec < maxDrSec && f.groundSpeedKts > (f.onGround ? 12 : 25)) {
            const speedFactor = f.onGround ? Math.max(0, Math.min(1, (f.groundSpeedKts - 10) / 28)) : 1;
            const distNm = f.groundSpeedKts * speedFactor * (dt / 3600);
            const trkRad = THREE.MathUtils.degToRad(entry.drTrack);
            entry.drLat = THREE.MathUtils.clamp(entry.drLat + (distNm / 60) * Math.cos(trkRad), -84.9, 84.9);
            entry.drLon +=
              ((distNm / 60) * Math.sin(trkRad)) /
              Math.max(0.15, Math.cos(THREE.MathUtils.degToRad(entry.drLat)));
            if (entry.drLon > 180) entry.drLon -= 360;
            else if (entry.drLon < -180) entry.drLon += 360;
          }

          entry.errLat *= errPosDecay;
          entry.errLon *= errPosDecay;
          entry.errTrack *= errTrkDecay;

          nextLat = entry.drLat + entry.errLat;
          nextLon = entry.drLon + entry.errLon;
          nextTrack = (entry.drTrack + entry.errTrack + 360) % 360;
        }

        const stepTrackDelta = ((nextTrack - entry.renderTrack + 540) % 360) - 180;
        const turnSignal = Math.abs(stepTrackDelta) > 0.005 ? stepTrackDelta / Math.max(0.016, dt) : entry.errTrack * 0.6;
        const targetBankRad = f.onGround ? 0 : THREE.MathUtils.clamp(turnSignal * 0.018, -0.45, 0.45);
        entry.bankRad = THREE.MathUtils.damp(entry.bankRad, targetBankRad, 6.0, dt);

        entry.renderLat = nextLat;
        entry.renderLon = nextLon;
        entry.renderTrack = nextTrack;
        entry.renderAltFt = nextAltFt;

        const mScale = mercatorScaleAtLat(nextLat);
        let wx: number;
        let wy: number;
        let wz: number;
        let mPerPxLocal = mPerPx;
        if (isGlobe) {
          latLonAltToGlobeVec3(nextLat, nextLon, globeAltM(nextAltFt, f.onGround), _globePt);
          if (!isGlobePointVisible(_globePt, camera.position)) continue;
          wx = _globePt.x;
          wy = _globePt.y;
          wz = _globePt.z;
          const dCam = camera.position.distanceTo(_globePt);
          mPerPxLocal = (2 * dCam * Math.tan(FOV_HALF_RAD)) / Math.max(1, h);
        } else {
          wx = shortestWrappedX(nextLon, originMx);
          wz = (latToMy(nextLat) - originMy) * MERCATOR_WORLD_M;
          wy = worldAltY(nextAltFt, f.onGround, cam.zoom, mScale, cam.pitchDeg);
        }

        const isSelected = f.id === selId || selIds.has(f.id);
        if (f.id === selId) selLivePos = {wx, wy, wz};
        const emerg = getEmergencySquawkMeta(f.squawk);
        const dbMeta = getDbFlagMeta(f);
        const modelClass = resolveFr24ModelClass(f.aircraftType, f.callsign);

        const basePx = s.planeSize;
        const zoomIconScale =
          cam.zoom < 9.2
            ? THREE.MathUtils.clamp(0.26 + ((cam.zoom - 1.65) / (9.2 - 1.65)) * 0.74, 0.26, 1.0)
            : 1.0;
        const rawIconPx = emerg
          ? Math.max(basePx + 4 * zoomIconScale, 10 + 12 * zoomIconScale)
          : isSelected
            ? basePx + 4.5 * zoomIconScale
            : dbMeta
              ? Math.max(basePx + 1.5 * zoomIconScale, 9 + 9 * zoomIconScale)
              : f.onGround
                ? Math.max(11, basePx - 3)
                : basePx;
        const iconPx = Math.max(5.5, Math.min(38, rawIconPx * zoomIconScale));

        const renderAs3D =
          is3D &&
          ((isSelected || Boolean(emerg))
            ? cam.zoom >= 5.6
            : !isGlobe && cam.zoom >= 6.4 && used3DCount < MAX_3D_MODELS);
        let hitRadiusPx = Math.max(13, iconPx * 0.78);

        if (renderAs3D) {
          used3DCount++;
          seen3D.add(f.id);
          const expectedStylePrefix = useAirnavYellow ? 'airnav|' : 'livery|';
          const gearTag = `|g${f.onGround || f.altitudeFt < 2400 ? 1 : 0}|`;
          let rec = world3DPool.get(f.id);
          if (
            !rec ||
            !rec.handle.modelKey.startsWith(expectedStylePrefix) ||
            !rec.handle.modelKey.includes(`|${modelClass}|`) ||
            !rec.handle.modelKey.includes(gearTag) ||
            (isSelected || Boolean(emerg)) !== Boolean(rec.handle.beaconMesh)
          ) {
            if (rec) {
              aircraftRoot.remove(rec.handle.group, rec.stem, rec.shadow);
              rec.handle.dispose();
            }
            const handle = buildWorld3DAircraft(f, maxAniso, isSelected, Boolean(emerg), useAirnavYellow);
            const stem = new THREE.Line(stemGeo, stemMat);
            const shadow = new THREE.Mesh(groundShadowGeo, groundShadowMat);
            aircraftRoot.add(handle.group, stem, shadow);
            rec = {handle, stem, shadow};
            world3DPool.set(f.id, rec);
          }

          const realLenM = (modelClass === 'a380' || modelClass === 'heavy4' ? 68 : modelClass === 'widebody' ? 60 : 42) * mScale;
          const desiredWorldLen = isGlobe
            ? iconPx * 2.15 * mPerPxLocal
            : Math.max(realLenM * 1.75, iconPx * 2.45 * mPerPxLocal);
          const s3 = desiredWorldLen / 6.0;
          hitRadiusPx = Math.max(16, Math.min(84, (desiredWorldLen * 0.55) / Math.max(0.05, mPerPxLocal)));

          const flushWy = !isGlobe && f.onGround ? Math.max(1.2, -rec.handle.groundContactOffsetY * s3) : wy;
          rec.handle.group.visible = true;
          rec.handle.group.position.set(wx, flushWy, wz);
          rec.handle.group.scale.setScalar(s3);
          const pitchBody = f.onGround
            ? 0
            : THREE.MathUtils.clamp(f.verticalRateFpm / 4500, -0.22, 0.25);
          if (isGlobe) {
            computeGlobeQuaternionAt(nextLat, nextLon, nextTrack, entry.bankRad, pitchBody, _dummyQuat);
            rec.handle.group.quaternion.copy(_dummyQuat);
            rec.handle.bodyGroup.rotation.set(0, 0, 0);
          } else {
            rec.handle.group.rotation.set(0, -THREE.MathUtils.degToRad(nextTrack), 0);
            rec.handle.bodyGroup.rotation.x = pitchBody;
            rec.handle.bodyGroup.rotation.z = -entry.bankRad;
          }
          if (rec.handle.rotor) {
            rec.handle.rotor.rotation.y += dt * 16;
          }
          if (rec.handle.strobeLights) {
            const cycle = (((nowMs * 0.001) + (f.id.charCodeAt(0) % 7) * 0.13) % 1.15);
            rec.handle.strobeLights.visible = cycle < 0.08 || (cycle > 0.16 && cycle < 0.24);
          }

          const showStem = !isGlobe && !f.onGround && wy > 12 && (isSelected || Boolean(emerg) || cam.zoom >= 10.2);
          if (showStem) {
            rec.stem.visible = true;
            rec.stem.position.set(wx, wy, wz);
            rec.stem.scale.set(1, wy - 1.2, 1);
            rec.shadow.visible = true;
            rec.shadow.position.set(wx, 1.1, wz);
            rec.shadow.scale.setScalar(s3 * 2.2);
          } else {
            rec.stem.visible = false;
            rec.shadow.visible = false;
          }
        } else {
          const worldSize = isGlobe
            ? iconPx * mPerPxLocal
            : Math.max((f.onGround ? 34 : 40) * mScale * zoomIconScale, iconPx * mPerPxLocal);
          const rotRad = -THREE.MathUtils.degToRad(nextTrack);
          const cellIdx = atlas.getCellIndex(f.aircraftType, f.callsign);
          const iconFill = emerg
            ? isNightTerrain
              ? '#FF3B30'
              : '#EF4444'
            : isSelected
              ? isNightTerrain
                ? '#FF9F0A'
                : '#F59E0B'
              : dbMeta?.kind === 'LADD'
                ? '#C084FC'
                : dbMeta?.kind === 'MIL'
                  ? '#10B981'
                  : dbMeta?.kind === 'PIA'
                    ? '#22D3EE'
                    : isNightTerrain
                      ? '#FFE135'
                      : '#F9D949';
          _tempColor.set(iconFill);
          for (const wrap of planeWraps) {
            const copyWx = wx + wrap * MERCATOR_WORLD_M;
            if (wrap !== 0 && Math.abs(copyWx) > flatHalfScreenWorldX) continue;
            if (inst2DCount < MAX_2D_PLANES) {
              instPosAttr.setXYZ(inst2DCount, copyWx, wy, wz);
              instMetaAttr.setXYZW(inst2DCount, rotRad, worldSize, cellIdx, 0);
              instColorAttr.setXYZ(inst2DCount, _tempColor.r, _tempColor.g, _tempColor.b);
              inst2DCount++;
            }
            if ((emerg || isSelected || dbMeta?.kind === 'LADD') && ringCount < MAX_RING_INSTANCES) {
              ringPosAttr.setXYZ(ringCount, copyWx, isGlobe ? wy : wy - 0.04, wz);
              ringSizeAttr.setX(ringCount, worldSize);
              _tempColor.set(emerg ? '#EF4444' : isSelected ? '#F59E0B' : '#A855F7');
              ringColorAttr.setXYZ(ringCount, _tempColor.r, _tempColor.g, _tempColor.b);
              ringCount++;
              _tempColor.set(iconFill);
            }
          }
        }

        // Screen-space projection for fast picking + zoom-dependent HUD label LOD (~8Hz)
        for (const hitWrap of planeWraps) {
          const hitWx = wx + hitWrap * MERCATOR_WORLD_M;
          if (hitWrap !== 0 && Math.abs(hitWx) > flatHalfScreenWorldX) continue;
          _projVec.set(hitWx, wy, wz).project(camera);
          if (_projVec.z >= -1 && _projVec.z <= 1) {
            const sx = (_projVec.x * 0.5 + 0.5) * w;
            const sy = (-_projVec.y * 0.5 + 0.5) * h;
            if (sx >= -40 && sy >= -40 && sx <= w + 40 && sy <= h + 40) {
              nextHits.push({x: sx, y: sy, r: hitRadiusPx, flight: f});
            }
          }
        }
        _projVec.set(wx, wy, wz).project(camera);
        if (_projVec.z >= -1 && _projVec.z <= 1) {
          const sx = (_projVec.x * 0.5 + 0.5) * w;
          const sy = (-_projVec.y * 0.5 + 0.5) * h;
          if (sx >= -40 && sy >= -40 && sx <= w + 40 && sy <= h + 40) {
            if (shouldSyncHud && candidateTags.length < 180) {
              const allowLowZoomTag = cam.zoom >= 3.2 || isSelected || Boolean(emerg);
              const allowGroundLbl = plOpts.showOnGround || isSelected || Boolean(emerg);
              if (
                allowLowZoomTag &&
                (emerg || isSelected || (s.showPlaneLabels && (!f.onGround || allowGroundLbl)))
              ) {
                const det = f.id === selId ? selectedDetailRef.current : detailMetaCacheRef.current.get(f.id);
                const l1Parts: string[] = [];
                if (emerg) l1Parts.push(`▲${emerg.shortLabel}`);
                else if (dbMeta) l1Parts.push(`[${dbMeta.shortLabel}]`);
                if (plOpts.showFlightNumber) l1Parts.push(f.flightNumber || f.callsign || f.icao24);
                if (cam.zoom >= 8.8 || isSelected || Boolean(emerg)) {
                  if (plOpts.showRoute) {
                    const orig = det?.originIata || f.origin;
                    const dest = det?.destinationIata || f.destination;
                    if (orig && dest) l1Parts.push(`${orig}→${dest}`);
                    else if (orig || dest) l1Parts.push(orig || dest);
                  }
                  if (plOpts.showModel && f.aircraftType) l1Parts.push(f.aircraftType);
                }

                const compactMode = cam.zoom < 8.8 && !isSelected && !emerg;
                const l2Parts: string[] = [];
                const l3Parts: string[] = [];

                if (!compactMode) {
                  if (plOpts.showRegistration && (det?.registration || f.registration)) l2Parts.push(det?.registration || f.registration);
                  if (plOpts.showModeS) l2Parts.push(f.icao24.toUpperCase());
                  if (plOpts.showAltitude) l2Parts.push(f.onGround ? 'GND' : `FL${Math.round(nextAltFt / 100)}`);
                  if (plOpts.showSpeed) l2Parts.push(`${Math.round(f.groundSpeedKts)}kt`);
                  if (plOpts.showSquawk && f.squawk) l2Parts.push(`SQK ${f.squawk}`);
                  if (plOpts.showHeading) l2Parts.push(`${String(Math.round(nextTrack)).padStart(3, '0')}°`);

                  const destCode = (det?.destinationIata || f.destination || '').toUpperCase();
                  const destCoords = destCode ? apCodeMap.get(destCode) : undefined;
                  const remNm = destCoords ? haversineNm(nextLat, nextLon, destCoords.lat, destCoords.lon) : null;
                  const remMin = remNm !== null && f.groundSpeedKts > 60 ? Math.round((remNm / f.groundSpeedKts) * 60) : null;

                  if (plOpts.showDepartureTime && det?.scheduledDep) {
                    l3Parts.push(`DEP ${new Date(det.scheduledDep * 1000).toISOString().slice(11, 16)}Z`);
                  }
                  if (plOpts.showTakeOffTime && det?.actualDep) {
                    l3Parts.push(`T/O ${new Date(det.actualDep * 1000).toISOString().slice(11, 16)}Z`);
                  }
                  if (plOpts.showEta) {
                    const etaSec = det?.estimatedArr ?? (remMin !== null ? Math.floor(nowEpochReal) + remMin * 60 : undefined);
                    if (etaSec) l3Parts.push(`ETA ${new Date(etaSec * 1000).toISOString().slice(11, 16)}Z`);
                  }
                  if (plOpts.showDistanceToDest && remNm !== null) {
                    l3Parts.push(`${Math.round(remNm)}NM`);
                  }
                  if (plOpts.showRemainingTime && remMin !== null) {
                    l3Parts.push(`-${Math.floor(remMin / 60)}h${String(remMin % 60).padStart(2, '0')}m`);
                  }
                  if (plOpts.showLastPositionReport) {
                    const ageS = Math.max(0, Math.round(nowEpochReal - f.lastContactEpoch));
                    l3Parts.push(`${ageS}s ago`);
                  }
                }

                const line1 = l1Parts.join(' ') || f.callsign;
                const line2 = l2Parts.join(' · ');
                const line3 = l3Parts.join(' · ');
                const maxChars = Math.max(line1.length, line2.length, line3.length);
                const linesCount = 1 + (line2 ? 1 : 0) + (line3 ? 1 : 0);
                const showLogo = plOpts.showAirlineLogo && (cam.zoom >= 9.5 || isSelected);

                candidateTags.push({
                  id: f.id,
                  flightId: f.id,
                  lat: nextLat,
                  lon: nextLon,
                  altFt: nextAltFt,
                  onGround: f.onGround,
                  iconPx,
                  x: sx + iconPx * 0.5 + 5,
                  y: sy - 10,
                  line1,
                  line2,
                  line3,
                  logoUrl: showLogo ? getFr24OperatorLogoUrl(f.airlineIcao) : '',
                  kind: emerg
                    ? 'emerg'
                    : isSelected
                      ? 'sel'
                      : dbMeta?.kind === 'LADD'
                        ? 'ladd'
                        : dbMeta?.kind === 'MIL'
                          ? 'mil'
                          : dbMeta?.kind === 'PIA'
                            ? 'pia'
                            : 'std',
                  priority: emerg ? 4 : isSelected ? 3 : f.onGround ? 0 : 1,
                  estW: Math.max(58, maxChars * 6.4 + (showLogo && f.airlineIcao ? 22 : 12)),
                  estH: linesCount * 13 + 8,
                });
              }
            }
          }
        }
      }

      plane2DGeo.instanceCount = inst2DCount;
      instPosAttr.needsUpdate = true;
      instMetaAttr.needsUpdate = true;
      instColorAttr.needsUpdate = true;

      ringGeo.instanceCount = ringCount;
      ringPosAttr.needsUpdate = true;
      ringSizeAttr.needsUpdate = true;
      ringColorAttr.needsUpdate = true;

      // Live 60Hz connector tip from selected flight's trail end to its moving nose
      if (selLivePos && selectedLastTrailPt && (selectedFlightTrailsOnlyRef.current || isolateSelectedRef.current || s.flightPathMode !== 'off')) {
        let lx: number, ly: number, lz: number;
        if (isGlobe) {
          latLonAltToGlobeVec3(
            selectedLastTrailPt.lat,
            selectedLastTrailPt.lon,
            globeAltM(selectedLastTrailPt.altFt, selectedLastTrailPt.altFt < 80),
            _globePt,
          );
          lx = _globePt.x;
          ly = _globePt.y;
          lz = _globePt.z;
        } else {
          lx = shortestWrappedX(selectedLastTrailPt.lon, originMx);
          lz = (latToMy(selectedLastTrailPt.lat) - originMy) * MERCATOR_WORLD_M;
          ly = is3D
            ? worldAltY(selectedLastTrailPt.altFt, selectedLastTrailPt.altFt < 80, cam.zoom, mercatorScaleAtLat(selectedLastTrailPt.lat), 40)
            : 1.5;
        }
        selectedTipPositions[0] = lx;
        selectedTipPositions[1] = ly;
        selectedTipPositions[2] = lz;
        selectedTipPositions[3] = selLivePos.wx;
        selectedTipPositions[4] = selLivePos.wy;
        selectedTipPositions[5] = selLivePos.wz;
        (selectedTipGeo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
        selectedTipLine.visible = true;
      } else {
        selectedTipLine.visible = false;
      }

      for (const [k, rec] of world3DPool.entries()) {
        if (!seen3D.has(k)) {
          aircraftRoot.remove(rec.handle.group, rec.stem, rec.shadow);
          rec.handle.dispose();
          world3DPool.delete(k);
        }
      }

      hitTargetsRef.current = nextHits;

      // 5) 60Hz Direct DOM Transform Updates (dirty-checked to avoid redundant style writes)
      const projectDom = (
        el: HTMLElement | undefined,
        lat: number,
        lon: number,
        wyFlatOrAltFt: number,
        offsetStr: string,
        pxOff = 0,
        pyOff = 0,
        isGroundPin = false,
      ) => {
        if (!el) return;
        const prev = domTransformCache.get(el);
        if (isGlobe) {
          latLonAltToGlobeVec3(
            lat,
            lon,
            isGroundPin ? 2500 : globeAltM(wyFlatOrAltFt, false),
            _globePt,
          );
          if (!isGlobePointVisible(_globePt, camera.position)) {
            if (prev?.op !== '0') {
              el.style.opacity = '0';
              domTransformCache.set(el, {tx: prev?.tx ?? '', op: '0'});
            }
            return;
          }
          _projVec.copy(_globePt).project(camera);
        } else {
          const wx = shortestWrappedX(lon, originMx);
          const wz = (latToMy(lat) - originMy) * MERCATOR_WORLD_M;
          _projVec.set(wx, wyFlatOrAltFt, wz).project(camera);
        }
        if (_projVec.z < -1 || _projVec.z > 1) {
          if (prev?.op !== '0') {
            el.style.opacity = '0';
            domTransformCache.set(el, {tx: prev?.tx ?? '', op: '0'});
          }
          return;
        }
        const sx = (_projVec.x * 0.5 + 0.5) * w + pxOff;
        const sy = (-_projVec.y * 0.5 + 0.5) * h + pyOff;
        const tx = `translate3d(${(Math.round(sx * 2) * 0.5).toFixed(1)}px, ${(Math.round(sy * 2) * 0.5).toFixed(1)}px, 0)${offsetStr}`;
        if (prev?.op !== '1') el.style.opacity = '1';
        if (prev?.tx !== tx) el.style.transform = tx;
        if (prev?.op !== '1' || prev?.tx !== tx) domTransformCache.set(el, {tx, op: '1'});
      };

      for (const ap of activeApRef.current) {
        projectDom(airportDomMapRef.current.get(ap.icao), ap.lat, ap.lon, 2, ' translate(-6px, -50%)', 0, 0, true);
      }
      for (const lbl of activeNavRef.current) {
        projectDom(navDomMapRef.current.get(lbl.id), lbl.lat, lbl.lon, 1, ' translate(-50%, -50%)', 0, 0, true);
      }
      for (const lbl of activeSurfRef.current) {
        projectDom(
          surfaceDomMapRef.current.get(lbl.id),
          lbl.lat,
          lbl.lon,
          is3D && lbl.kind === 'terminal' ? 16 : 1,
          ' translate(-50%, -50%)',
          0,
          0,
          true,
        );
      }
      for (const rw of activeRunwayWindRef.current) {
        projectDom(
          runwayWindDomMapRef.current.get(rw.id),
          rw.lat,
          rw.lon,
          2,
          ' translate(-50%, -50%)',
          0,
          0,
          true,
        );
      }
      for (const tag of activePlaneTagsRef.current) {
        const pooled = flightPoolRef.current.get(tag.flightId);
        const lat = pooled ? pooled.renderLat : tag.lat;
        const lon = pooled ? pooled.renderLon : tag.lon;
        const alt = pooled ? pooled.renderAltFt : tag.altFt;
        const py = isGlobe ? (tag.onGround ? 0 : alt) : worldAltY(alt, tag.onGround, cam.zoom, mercatorScaleAtLat(lat), cam.pitchDeg);
        projectDom(planeDomMapRef.current.get(tag.id), lat, lon, py, '', tag.iconPx * 0.5 + 5, -10, tag.onGround);
      }

      // 6) Throttled (~8Hz) React HUD Membership Sync + Zoom-Dependent LOD + Non-Overlapping Plane Label Culling
      if (shouldSyncHud) {
        lastHudSyncMs = nowMs;
        setHudCamera((prev) => {
          const nz = Number(cam.zoom.toFixed(1));
          const nb = Math.round(cam.bearingDeg);
          const np = Math.round(cam.pitchDeg);
          return prev.zoom === nz && prev.bearing === nb && prev.pitch === np
            ? prev
            : {zoom: nz, bearing: nb, pitch: np};
        });

        // Strict AABB Non-Overlapping Collision Culling (allowOverlap ALWAYS false) + Zoom LOD caps
        candidateTags.sort((a, b) => b.priority - a.priority);
        const maxPlaneTags = cam.zoom < 5.5 ? 6 : cam.zoom < 8.8 ? 16 : 28;
        const placedBoxes: Array<[number, number, number, number]> = [];
        const acceptedTags: ProjectedPlaneTag[] = [];
        for (const cand of candidateTags) {
          if (acceptedTags.length >= maxPlaneTags) break;
          const x0 = cand.x - 3;
          const y0 = cand.y - 3;
          const x1 = cand.x + cand.estW + 3;
          const y1 = cand.y + cand.estH + 3;
          let overlaps = false;
          for (let b = 0; b < placedBoxes.length; b++) {
            const box = placedBoxes[b];
            if (x0 < box[2] && x1 > box[0] && y0 < box[3] && y1 > box[1]) {
              overlaps = true;
              break;
            }
          }
          if (overlaps) continue;
          placedBoxes.push([x0, y0, x1, y1]);
          acceptedTags.push(cand);
        }
        activePlaneTagsRef.current = acceptedTags;
        const tagSig = acceptedTags
          .map((t) => `${t.id}:${t.kind}:${t.line1}:${t.line2}:${t.line3}`)
          .join('|');
        if (tagSig !== lastTagSig || (acceptedTags.length > 0 && planeDomMapRef.current.size !== acceptedTags.length)) {
          lastTagSig = tagSig;
          setPlaneTags(acceptedTags);
        }

        const nextAps: ProjectedAirportBadge[] = [];
        for (const ap of unifiedAirportsRef.current) {
          const isSelAp =
            Boolean(selectedAirportIcaoRef.current) &&
            (selectedAirportIcaoRef.current === ap.icao ||
              (Boolean(ap.iata) && selectedAirportIcaoRef.current === ap.iata));
          if (!isSelAp) {
            if (cam.zoom < 3.4) continue;
            if (cam.zoom < 6.0 && ap.tier > 1) continue;
            if (cam.zoom < 9.5 && ap.tier > 2) continue;
          }
          if (isGlobe) {
            latLonAltToGlobeVec3(ap.lat, ap.lon, 2500, _globePt);
            if (!isGlobePointVisible(_globePt, camera.position)) continue;
            _projVec.copy(_globePt).project(camera);
          } else {
            const ax = shortestWrappedX(ap.lon, originMx);
            const az = (latToMy(ap.lat) - originMy) * MERCATOR_WORLD_M;
            _projVec.set(ax, 2, az).project(camera);
          }
          if (_projVec.z < -1 || _projVec.z > 1) continue;
          const sx = (_projVec.x * 0.5 + 0.5) * w;
          const sy = (-_projVec.y * 0.5 + 0.5) * h;
          if (sx < -60 || sy < -30 || sx > w + 60 || sy > h + 30) continue;
          nextAps.push({
            icao: ap.icao,
            iata: ap.iata || ap.icao,
            name: ap.name,
            lat: ap.lat,
            lon: ap.lon,
            x: sx,
            y: sy,
            tier: ap.tier,
            catColor: ap.wx ? FLT_CAT_COLOR[ap.wx.flightCategory] ?? '#64748B' : '#13233a',
            isSelected: isSelAp,
            wxCat: ap.wx?.flightCategory,
          });
        }
        nextAps.sort((a, b) => (a.isSelected ? -1 : b.isSelected ? 1 : a.tier - b.tier));
        const maxApBadges = cam.zoom < 3.4 ? 1 : cam.zoom < 6.0 ? 10 : cam.zoom < 9.5 ? 14 : 16;
        const slicedAps = nextAps.slice(0, maxApBadges);
        activeApRef.current = slicedAps;
        const apSig = slicedAps.map((a) => `${a.icao}:${a.isSelected ? 1 : 0}:${a.catColor}`).join('|');
        if (apSig !== lastApSig || (slicedAps.length > 0 && airportDomMapRef.current.size !== slicedAps.length)) {
          lastApSig = apSig;
          setAirportBadges(slicedAps);
        }

        // Project Taxiway, Apron, Terminal & Close-Up Gate Labels (Zoom >= 13.4, balanced slots with spacing culling)
        const nextSurfLabels: ProjectedSurfaceLabel[] = [];
        if (cam.zoom >= 13.4) {
          const surfCells = new Set<string>();
          let termApronCount = 0;
          let gateCount = 0;
          let twyCount = 0;
          const tryPushSurf = (lbl: AirfieldHudLabel, icao: string, yW: number) => {
            const lx = shortestWrappedX(lbl.lon, originMx);
            const lz = (latToMy(lbl.lat) - originMy) * MERCATOR_WORLD_M;
            _projVec.set(lx, yW, lz).project(camera);
            if (_projVec.z < -1 || _projVec.z > 1) return false;
            const sx = (_projVec.x * 0.5 + 0.5) * w;
            const sy = (-_projVec.y * 0.5 + 0.5) * h;
            if (sx < 14 || sy < 14 || sx > w - 14 || sy > h - 14) return false;
            const cell = `${lbl.kind}|${Math.round(sx / 68)}|${Math.round(sy / 26)}`;
            if (surfCells.has(cell)) return false;
            surfCells.add(cell);
            nextSurfLabels.push({
              ...lbl,
              id: `${icao}-${lbl.kind}-${lbl.text}-${nextSurfLabels.length}`,
              x: sx,
              y: sy,
            });
            return true;
          };

          for (const rec of visibleAirfieldRecs) {
            if (nextSurfLabels.length >= 20) break;
            for (const lbl of rec.handle.apronLabels) {
              if (nextSurfLabels.length >= 20) break;
              if (lbl.kind === 'gate') {
                if (cam.zoom < 15.8 || gateCount >= 6) continue;
                if (tryPushSurf(lbl, rec.handle.icao, 1)) gateCount++;
              } else {
                if (termApronCount >= 6) continue;
                if (tryPushSurf(lbl, rec.handle.icao, is3D && lbl.kind === 'terminal' ? 16 : 1)) termApronCount++;
              }
            }
            for (const lbl of rec.handle.taxiwayLabels) {
              if (nextSurfLabels.length >= 20 || twyCount >= 8) break;
              if (tryPushSurf(lbl, rec.handle.icao, 1)) twyCount++;
            }
          }
        }
        activeSurfRef.current = nextSurfLabels;
        const surfSig = nextSurfLabels.map((l) => l.id).join('|');
        if (surfSig !== lastSurfSig || (nextSurfLabels.length > 0 && surfaceDomMapRef.current.size !== nextSurfLabels.length)) {
          lastSurfSig = surfSig;
          setSurfaceLabels(nextSurfLabels);
        }

        // Project Nearest-METAR Wind Markers on Visible Runway Ends (Zoom >= 12.6)
        const nextRwyWinds: ProjectedRunwayWindBadge[] = [];
        if (cam.zoom >= 12.6) {
          const rwCells = new Set<string>();
          for (const rec of visibleAirfieldRecs) {
            if (nextRwyWinds.length >= 20) break;
            if (!rec.handle.runwayEndMarkers || rec.handle.runwayEndMarkers.length === 0) continue;
            const nearest = findNearestMetarWeather(
              rec.handle.icao,
              rec.handle.lat,
              rec.handle.lon,
              airportsRef.current,
              180,
            );
            if (!nearest) continue;
            const computed = rec.handle.runwayEndMarkers.map((end) => ({
              end,
              wind: computeRunwayWind(end.headingDeg, nearest),
            }));
            let bestHw = -999;
            for (const c of computed) {
              if (c.wind && c.wind.headwindKts > bestHw) bestHw = c.wind.headwindKts;
            }
            for (const c of computed) {
              if (nextRwyWinds.length >= 20) break;
              const rw = c.wind;
              if (!rw) continue;
              const lx = shortestWrappedX(c.end.lon, originMx);
              const lz = (latToMy(c.end.lat) - originMy) * MERCATOR_WORLD_M;
              _projVec.set(lx, 2, lz).project(camera);
              if (_projVec.z < -1 || _projVec.z > 1) continue;
              const sx = (_projVec.x * 0.5 + 0.5) * w;
              const sy = (-_projVec.y * 0.5 + 0.5) * h;
              if (sx < 18 || sy < 18 || sx > w - 18 || sy > h - 18) continue;
              const cell = `${Math.round(sx / 88)}|${Math.round(sy / 38)}`;
              if (rwCells.has(cell)) continue;
              rwCells.add(cell);
              const favored = !rw.isCalm && !rw.isVariable && rw.headwindKts >= 2 && rw.headwindKts >= bestHw - 1;
              nextRwyWinds.push({
                id: `${rec.handle.icao}-rw-${c.end.ident}-${nextRwyWinds.length}`,
                icao: rec.handle.icao,
                ident: c.end.ident,
                lat: c.end.lat,
                lon: c.end.lon,
                x: sx,
                y: sy,
                windDirDeg: rw.windDirDeg ?? 0,
                windSpeedKts: rw.windSpeedKts,
                gustKts: rw.windGustKts,
                hwKts: rw.headwindKts,
                xwKts: rw.crosswindKts,
                crosswindSide: rw.crosswindSide === 'CALM' ? '' : rw.crosswindSide,
                favored,
                stationLabel: rw.isExactStation ? rw.stationIcao : `${rw.stationIcao} (${rw.distanceNm}nm)`,
                rawWindText: rw.shortLabel,
              });
            }
          }
        }
        activeRunwayWindRef.current = nextRwyWinds;
        setRunwayWindBadges((prev) => {
          const nextSig = nextRwyWinds.map((r) => `${r.id}:${r.rawWindText}:${r.favored ? 1 : 0}`).join('|');
          const prevSig = prev.map((r) => `${r.id}:${r.rawWindText}:${r.favored ? 1 : 0}`).join('|');
          return nextSig === prevSig ? prev : nextRwyWinds;
        });

        // Project collision-culled TimeZone, ATC FIR, Oceanic Track, Airway, Waypoint & WX HUD labels
        const nextNav: Array<AviationHudLabel & {x: number; y: number}> = [];
        {
          const rawNav = aviationOverlays.getHudLabels({
            showAtcBoundaries: s.showAtcBoundaries,
            showTimeZones: Boolean(s.showTimeZones),
            showOceanicTracks: s.showOceanicTracks,
            showHighAirways: !isGlobe && s.showHighAirways,
            showLowAirways: !isGlobe && s.showLowAirways,
            showWaypoints: !isGlobe && s.showWaypoints,
            zoom: cam.zoom,
          });
          const maxNavLabels = cam.zoom < 4.5 ? 10 : 20;
          const occupiedCells = new Set<string>();
          const seenNavIds = new Set<string>();
          for (const lbl of rawNav) {
            if (nextNav.length >= maxNavLabels) break;
            if (seenNavIds.has(lbl.id)) continue;
            if (isGlobe) {
              latLonAltToGlobeVec3(lbl.lat, lbl.lon, 9500, _globePt);
              if (!isGlobePointVisible(_globePt, camera.position)) continue;
              _projVec.copy(_globePt).project(camera);
            } else {
              const lx = shortestWrappedX(lbl.lon, originMx);
              const lz = (latToMy(lbl.lat) - originMy) * MERCATOR_WORLD_M;
              _projVec.set(lx, 1, lz).project(camera);
            }
            if (_projVec.z < -1 || _projVec.z > 1) continue;
            const sx = (_projVec.x * 0.5 + 0.5) * w;
            const sy = (-_projVec.y * 0.5 + 0.5) * h;
            if (sx < 24 || sy < 24 || sx > w - 24 || sy > h - 24) continue;
            const cellKey = `${Math.round(sx / 78)}|${Math.round(sy / 30)}`;
            if (occupiedCells.has(cellKey)) continue;
            occupiedCells.add(cellKey);
            seenNavIds.add(lbl.id);
            nextNav.push({...lbl, x: sx, y: sy});
          }
        }
        activeNavRef.current = nextNav;
        const navSig = nextNav.map((n) => n.id).join('|');
        if (navSig !== lastNavSig || (nextNav.length > 0 && navDomMapRef.current.size !== nextNav.length)) {
          lastNavSig = navSig;
          setNavLabels(nextNav);
        }
      }

      renderer.render(scene, camera);
      if (isSoftwareGl) {
        frameId = window.setTimeout(() => {
          if (!disposed) frameId = requestAnimationFrame(tick);
        }, 16);
      } else {
        frameId = requestAnimationFrame(tick);
      }
    };

    tick();

    return () => {
      disposed = true;
      cancelAnimationFrame(frameId);
      clearTimeout(frameId);
      window.clearInterval(oceanicTimer);
      window.clearInterval(dayNightTimer);
      resizeObserver.disconnect();
      canvasEl.removeEventListener('pointerdown', onPointerDown);
      canvasEl.removeEventListener('pointermove', onPointerMove);
      canvasEl.removeEventListener('pointerup', onPointerUp);
      canvasEl.removeEventListener('pointercancel', onPointerUp);
      canvasEl.removeEventListener('pointerleave', onPointerLeave);
      canvasEl.removeEventListener('webglcontextlost', onWebGlContextLost);
      wheelHostEl.removeEventListener('wheel', onWheel);
      canvasEl.removeEventListener('contextmenu', onContextMenu);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);

      tileManager.dispose();
      aviationOverlays.dispose();
      buildingsManager.dispose();
      for (const rec of builtAirfields.values()) {
        rec.handle.dispose();
      }
      builtAirfields.clear();
      clearGroup(hazardsRoot);
      clearGroup(routeDashGroup);
      bgTrailGeo.dispose();
      bgTrailMat.dispose();
      selTrailGeo.dispose();
      selTrailMat.dispose();

      for (const w3 of world3DPool.values()) {
        w3.handle.dispose();
      }
      world3DPool.clear();

      selectedTipGeo.dispose();
      selectedTipMat.dispose();
      precipGeo.dispose();
      precipMat.dispose();
      plane2DGeo.dispose();
      spriteAtlasMat.dispose();
      ringGeo.dispose();
      ringInstMat.dispose();
      stemGeo.dispose();
      stemMat.dispose();
      groundShadowGeo.dispose();
      groundShadowMat.dispose();
      cloudUnitGeo.dispose();
      cloudMat.dispose();
      skyGeo.dispose();
      skyMat.dispose();
      globeEarth.dispose();
      sun.shadow.map?.dispose();
      renderer.dispose();
      if (canvasEl.parentNode === container) {
        container.removeChild(canvasEl);
      }
    };
  }, []);

  const currentFrameTime =
    rainviewer && rainviewer.frames[radarFrameIdx]
      ? new Date(rainviewer.frames[radarFrameIdx].time * 1000).toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
        })
      : null;

  const isWorld3DActive = hudCamera.pitch > 10;

  return (
    <div ref={outerContainerRef} className={`relative w-full h-full overflow-hidden bg-card ${isMobilePortrait ? 'skydeck-mobile-map' : ''}`}>
      {/* Dedicated Three.js OpenGL/WebGL2 World Map Canvas */}
      <div ref={mountDivRef} className="w-full h-full" />

      {/* Projected TimeZone, ATC FIR, Oceanic Track, Airway, Waypoint & WX Hazard Labels (60Hz direct transform) */}
      {navLabels.length > 0 && (
        <div className="pointer-events-none absolute inset-0 overflow-hidden z-[402]">
          {navLabels.map((lbl) => (
            <span
              key={lbl.id}
              ref={(el) => {
                if (el) navDomMapRef.current.set(lbl.id, el);
                else navDomMapRef.current.delete(lbl.id);
              }}
              style={{
                transform: `translate3d(${lbl.x.toFixed(1)}px, ${lbl.y.toFixed(1)}px, 0) translate(-50%, -50%)`,
              }}
              className={`absolute left-0 top-0 rounded px-1 py-0.5 font-mono font-semibold whitespace-nowrap will-change-transform ${
                (() => {
                  const isDarkMap =
                    settings.basemapStyle === 'maptiler-dark' ||
                    (settings.basemapStyle === 'auto' && theme === 'dark');
                  if (isDarkMap) {
                    return lbl.kind === 'timezone'
                      ? 'text-[9px] tracking-tight bg-zinc-800/70 text-stone-300 border border-stone-400/25'
                      : lbl.kind === 'fir' || lbl.kind === 'oceanic-fir'
                        ? 'text-[9.5px] tracking-wider bg-zinc-900/60 text-slate-300 border border-slate-400/25'
                        : lbl.kind === 'nat'
                          ? lbl.direction === 'east'
                            ? 'text-[9.5px] bg-zinc-900/70 text-stone-200 border border-stone-400/30'
                            : 'text-[9.5px] bg-zinc-900/70 text-slate-200 border border-slate-400/30'
                          : lbl.kind === 'airway-hi' || lbl.kind === 'airway-lo'
                            ? 'text-[8.5px] bg-zinc-900/65 text-zinc-300 border border-zinc-400/25'
                            : lbl.kind === 'wx-volc'
                              ? 'text-[8.5px] bg-orange-950/75 text-orange-200 border border-orange-300/40'
                              : lbl.kind === 'wx-ltg'
                                ? 'text-[8.5px] bg-yellow-950/75 text-yellow-200 border border-yellow-300/40'
                                : lbl.kind === 'wx-fog'
                                  ? 'text-[8.5px] bg-zinc-800/80 text-zinc-200 border border-zinc-400/35'
                                  : lbl.kind === 'wx-pirep'
                                    ? 'text-[8.5px] bg-zinc-800/80 text-slate-200 border border-slate-400/35'
                                    : 'text-[8.5px] bg-zinc-900/70 text-slate-300 border border-slate-400/25 translate-y-3';
                  }
                  return lbl.kind === 'timezone'
                    ? 'text-[9px] tracking-tight bg-amber-950/75 text-amber-200 border border-amber-400/40'
                    : lbl.kind === 'fir' || lbl.kind === 'oceanic-fir'
                      ? 'text-[9.5px] tracking-wider bg-slate-900/65 text-sky-200 border border-sky-400/35'
                      : lbl.kind === 'nat'
                        ? lbl.direction === 'east'
                          ? 'text-[9.5px] bg-fuchsia-950/85 text-fuchsia-200 border border-fuchsia-400/50'
                          : 'text-[9.5px] bg-cyan-950/85 text-cyan-200 border border-cyan-400/50'
                        : lbl.kind === 'airway-hi'
                          ? 'text-[8.5px] bg-blue-950/75 text-blue-200 border border-blue-400/40'
                          : lbl.kind === 'airway-lo'
                            ? 'text-[8.5px] bg-emerald-950/75 text-emerald-200 border border-emerald-400/40'
                            : lbl.kind === 'wx-volc'
                              ? 'text-[8.5px] bg-orange-950/85 text-orange-200 border border-orange-400/60'
                              : lbl.kind === 'wx-ltg'
                                ? 'text-[8.5px] bg-yellow-950/85 text-yellow-200 border border-yellow-400/50'
                                : lbl.kind === 'wx-fog'
                                  ? 'text-[8.5px] bg-slate-800/85 text-slate-200 border border-slate-400/50'
                                  : lbl.kind === 'wx-pirep'
                                    ? 'text-[8.5px] bg-sky-950/85 text-sky-200 border border-sky-400/50'
                                    : 'text-[8.5px] bg-white/80 dark:bg-slate-900/80 text-blue-900 dark:text-sky-200 border border-blue-500/30 translate-y-3';
                })()
              }`}
            >
              {lbl.text}
            </span>
          ))}
        </div>
      )}

      {/* Projected Taxiway, Apron, Terminal & Close-Up Gate Labels */}
      {surfaceLabels.length > 0 && (
        <div className="pointer-events-none absolute inset-0 overflow-hidden z-[405]">
          {surfaceLabels.map((lbl) => (
            <span
              key={lbl.id}
              ref={(el) => {
                if (el) surfaceDomMapRef.current.set(lbl.id, el);
                else surfaceDomMapRef.current.delete(lbl.id);
              }}
              style={{
                transform: `translate3d(${lbl.x.toFixed(1)}px, ${lbl.y.toFixed(1)}px, 0) translate(-50%, -50%)`,
              }}
              className={`absolute left-0 top-0 rounded px-1 py-0.5 font-mono font-bold whitespace-nowrap shadow-xs will-change-transform ${
                lbl.kind === 'taxiway'
                  ? 'bg-amber-400 text-[#0B101B] text-[9.5px] border border-amber-200/80'
                  : lbl.kind === 'terminal'
                    ? 'bg-sky-900/95 text-sky-100 text-[9px] border border-sky-400/50'
                    : lbl.kind === 'apron'
                      ? 'bg-slate-800/95 text-amber-200 text-[9px] border border-amber-400/40'
                      : 'bg-slate-900/90 text-slate-200 text-[8.5px] border border-slate-600'
              }`}
            >
              {lbl.text}
            </span>
          ))}
        </div>
      )}

      {/* Projected Clickable Airport METAR Pins */}
      <div ref={airportHudRef} className="pointer-events-none absolute inset-0 overflow-hidden z-[410]">
        {airportBadges.map((ap) => (
          <button
            key={ap.icao}
            ref={(el) => {
              if (el) airportDomMapRef.current.set(ap.icao, el);
              else airportDomMapRef.current.delete(ap.icao);
            }}
            type="button"
            onClick={() => onSelectAirport({icao: ap.icao, iata: ap.iata, name: ap.name})}
            title={`${ap.iata} (${ap.icao}) · ${ap.name}${ap.wxCat ? ` · ${ap.wxCat}` : ''}`}
            style={{transform: `translate3d(${ap.x.toFixed(1)}px, ${ap.y.toFixed(1)}px, 0) translate(-6px, -50%)`}}
            className="pointer-events-auto absolute left-0 top-0 inline-flex items-center cursor-pointer group will-change-transform"
          >
            <span
              style={{
                backgroundColor: ap.isSelected ? '#F59E0B' : settings.showMetarDots ? ap.catColor : '#13233a',
                width: ap.isSelected ? 12 : ap.tier === 1 ? 10 : 8,
                height: ap.isSelected ? 12 : ap.tier === 1 ? 10 : 8,
              }}
              className="rounded-full border-2 border-white shadow shrink-0"
            />
            <span
              className={`ml-1 px-1.5 py-0.5 rounded-full font-mono font-bold tracking-tight border whitespace-nowrap shadow-xs ${
                ap.isSelected
                  ? 'bg-[#13233a] text-white border-amber-400 text-[10px]'
                  : 'bg-[#F2F7FE]/95 text-[#13233a] border-[#13233a]/25 text-[9.5px] group-hover:border-sky-500'
              }`}
            >
              {ap.iata}
            </span>
          </button>
        ))}
      </div>

      {/* Projected Non-Overlapping Aircraft Labels */}
      <div ref={planeHudRef} className="pointer-events-none absolute inset-0 overflow-hidden z-[420]">
        {planeTags.map((tag) => (
          <div
            key={tag.id}
            ref={(el) => {
              if (el) planeDomMapRef.current.set(tag.id, el);
              else planeDomMapRef.current.delete(tag.id);
            }}
            style={{transform: `translate3d(${tag.x.toFixed(1)}px, ${tag.y.toFixed(1)}px, 0)`}}
            className={`absolute left-0 top-0 rounded-md px-1.5 py-0.5 font-mono text-[9.5px] leading-tight font-bold whitespace-nowrap border shadow-xs will-change-transform ${
              (() => {
                const isDarkMap =
                  settings.basemapStyle === 'maptiler-dark' ||
                  (settings.basemapStyle === 'auto' && theme === 'dark');
                if (isDarkMap) {
                  return tag.kind === 'emerg'
                    ? 'bg-[#FF2D20] text-white border-rose-200/90 shadow-[0_0_12px_rgba(255,45,32,0.72)]'
                    : tag.kind === 'sel'
                      ? 'bg-[#FF9F0A] text-[#070B12] border-[#FFF3C4] shadow-[0_0_14px_rgba(255,159,10,0.72)]'
                      : tag.kind === 'ladd'
                        ? 'bg-[#A855F7] text-white border-purple-200/90 shadow-[0_0_10px_rgba(168,85,247,0.55)]'
                        : tag.kind === 'mil'
                          ? 'bg-[#10B981] text-[#031F14] border-emerald-200/90 shadow-[0_0_10px_rgba(16,185,129,0.55)]'
                          : tag.kind === 'pia'
                            ? 'bg-[#06B6D4] text-[#041B24] border-cyan-200/90 shadow-[0_0_10px_rgba(6,182,212,0.55)]'
                            : 'bg-[#FFE135] text-[#090D16] border-[#FFF59D]/90 shadow-[0_0_10px_rgba(255,225,53,0.42)]';
                }
                return tag.kind === 'emerg'
                  ? 'bg-red-600 text-white border-white'
                  : tag.kind === 'sel'
                    ? 'bg-amber-400 text-[#0B101B] border-white'
                    : tag.kind === 'ladd'
                      ? 'bg-purple-700 text-white border-purple-300'
                      : tag.kind === 'mil'
                        ? 'bg-emerald-800 text-white border-emerald-300'
                        : tag.kind === 'pia'
                          ? 'bg-cyan-500 text-[#041B24] border-cyan-200'
                          : 'bg-[#F9D949] text-[#13233a] border-[#13233a]/40';
              })()
            }`}
          >
            <div className="flex items-center gap-1">
              {tag.logoUrl && (
                <img
                  src={tag.logoUrl}
                  alt=""
                  referrerPolicy="no-referrer"
                  onError={(e) => {
                    (e.currentTarget as HTMLImageElement).style.display = 'none';
                  }}
                  className="h-3 max-w-[24px] object-contain rounded-xs shrink-0"
                />
              )}
              <span>{tag.line1}</span>
            </div>
            {tag.line2 && <div className="text-[8.5px] font-semibold opacity-90">{tag.line2}</div>}
            {tag.line3 && <div className="text-[8px] font-medium opacity-80">{tag.line3}</div>}
          </div>
        ))}
      </div>

      {/* Hover Tooltip (Aircraft Telemetry / Photo / Trail Point Alt & Speed) */}
      <div
        ref={hoverTooltipRef}
        className="pointer-events-none absolute left-0 top-0 z-[720] rounded-lg border border-border bg-card px-2.5 py-1.5 font-mono text-[11px] font-medium text-foreground shadow-lg transition-opacity duration-100 whitespace-nowrap"
        style={{opacity: 0}}
      />

      {/* Top-Right Compact 3D View Toggle & North Compass */}
      <div
        className="absolute top-3 right-3 z-[460] flex flex-col gap-1.5"
        data-no-map-wheel
      >
        <button
          type="button"
          onClick={() => {
            const nextPitch = isWorld3DActive ? 0 : 62;
            camStateRef.current.targetPitchDeg = nextPitch;
            if (isWorld3DActive) {
              camStateRef.current.targetElevOffsetM = 0;
              if (camStateRef.current.targetZoom < MIN_ZOOM_FLAT) {
                camStateRef.current.targetZoom = MIN_ZOOM_FLAT;
              }
            }
          }}
          title={isWorld3DActive ? 'Switch to 2D Top-Down Radar' : 'Tilt into 3D World Map with 3D Planes'}
          className={`h-8 px-2.5 rounded-lg border font-mono text-[11px] font-bold flex items-center gap-1.5 shadow-md transition-colors cursor-pointer ${
            isWorld3DActive
              ? 'bg-sky-600 text-white border-sky-400'
              : 'bg-card text-foreground border-border hover:bg-accent'
          }`}
        >
          <Layers className="w-3.5 h-3.5" />
          {isWorld3DActive ? `3D ${hudCamera.pitch}°` : '2D Map'}
        </button>

        <button
          type="button"
          onClick={() => {
            camStateRef.current.targetBearingDeg = 0;
            camStateRef.current.targetPitchDeg = 0;
            camStateRef.current.targetElevOffsetM = 0;
            if (camStateRef.current.targetZoom < MIN_ZOOM_FLAT) {
              camStateRef.current.targetZoom = MIN_ZOOM_FLAT;
            }
          }}
          title="Reset North Up & Flat 2D"
          className="h-8 px-2.5 rounded-lg border border-border bg-card text-foreground hover:bg-accent font-mono text-[10.5px] flex items-center justify-center gap-1 shadow-md cursor-pointer"
        >
          <Compass
            className="w-3.5 h-3.5 text-sky-400"
            style={{transform: `rotate(${-hudCamera.bearing}deg)`}}
          />
          {hudCamera.bearing}°
        </button>
      </div>

      {/* Top-Right Compact GeoFS Altitude Legend & Optional Weather Radar Player */}
      <div
        className="hidden md:flex absolute top-3 right-24 z-[450] flex-wrap items-center gap-2.5 rounded-full bg-card border border-border px-3.5 py-1.5 text-[10.5px] shadow-sm"
        data-no-map-wheel
      >
        {settings.showRadar && rainviewer && rainviewer.frames.length > 0 && (
          <div className="flex items-center gap-2 pr-2.5 border-r border-border">
            <button
              type="button"
              onClick={() => setRadarPlaying((p) => !p)}
              aria-label={radarPlaying ? 'Pause weather radar loop' : 'Play weather radar loop'}
              className="p-1 rounded-full bg-secondary text-foreground hover:text-primary cursor-pointer"
            >
              {radarPlaying ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
            </button>
            <input
              type="range"
              min={0}
              max={rainviewer.frames.length - 1}
              value={radarFrameIdx}
              onChange={(e) => {
                setRadarPlaying(false);
                setRadarFrameIdx(Number(e.target.value));
              }}
              className="w-16 accent-[#13233a] dark:accent-sky-400"
              aria-label="Precipitation radar frame"
            />
            <span className="font-mono tabular-nums text-muted-foreground">{currentFrameTime}</span>
          </div>
        )}
        <div className="flex items-center gap-2 font-mono text-muted-foreground tabular-nums">
          <span className="inline-flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-[#FACC15]" />
            0k
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-[#22C55E]" />
            10k
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-[#2563EB]" />
            25k
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-[#7C5CBF]" />
            30k
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-[#BE185D]" />
            40k
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-[#F472B6]" />
            50k+
          </span>
          {loading && flights.length === 0 && (
            <span className="text-primary font-semibold ml-1">Syncing…</span>
          )}
        </div>
      </div>
    </div>
  );
};
