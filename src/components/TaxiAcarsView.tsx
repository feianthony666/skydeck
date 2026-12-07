import L from 'leaflet';
import {Plane, Radio, RefreshCw, Search} from 'lucide-react';
import React, {useEffect, useMemo, useRef, useState} from 'react';
import {AIRPORT_CATALOG, resolveAirlineLivery, type AirportSpec} from '../data/aviationCatalog';
import {getPackedAirfieldSync, loadAirfieldsPack} from '../services/airfieldsPackClient';
import {apiFetchJson} from '../services/directAviationClient';
import {
  applyDisplacedThresholds,
  computeRunwayWind,
  findNearestMetarWeather,
} from '../utils/airfieldGeometry';
import {buildFr24AircraftSvg, resolveFr24ModelClass} from './aircraftIcons';
import type {
  AcarsMessage,
  AirfieldSurfaceData,
  AirportWeather,
  LiveFlight,
  TaxiwaySegment,
} from '../types/aviation';
import {Badge} from './ui/badge';
import {Button} from './ui/button';
import {Card, CardContent, CardDescription, CardHeader, CardTitle} from './ui/card';
import {Input} from './ui/input';
import {Separator} from './ui/separator';
import {Table, TableBody, TableCell, TableHead, TableHeader, TableRow} from './ui/table';
import {TabsList, TabsTrigger} from './ui/tabs';

interface TaxiAcarsViewProps {
  acarsMessages: AcarsMessage[];
  acarsStatus: string;
  airportsWeather: AirportWeather[];
  theme: 'dark' | 'light';
  onRefreshAcars: () => void;
  onInspectFlight: (flight: LiveFlight) => void;
  onOpenCockpit?: (flight: LiveFlight) => void;
}

export const TaxiAcarsView: React.FC<TaxiAcarsViewProps> = ({
  acarsMessages,
  acarsStatus,
  airportsWeather,
  theme,
  onRefreshAcars,
  onInspectFlight,
  onOpenCockpit,
}) => {
  const [selectedIcao, setSelectedIcao] = useState<string>('ZBAA');
  const [groundTraffic, setGroundTraffic] = useState<LiveFlight[]>([]);
  const [nearbyAirborne, setNearbyAirborne] = useState<LiveFlight[]>([]);
  const [segments, setSegments] = useState<TaxiwaySegment[]>([]);
  const [surfaceData, setSurfaceData] = useState<AirfieldSurfaceData | null>(null);
  const [taxiLoading, setTaxiLoading] = useState(false);
  const [acarsFilter, setAcarsFilter] = useState<'ALL' | 'OOOI' | 'POS' | 'WX' | 'ATC' | 'MAINT'>('ALL');
  const [searchQuery, setSearchQuery] = useState('');

  const taxiMapDivRef = useRef<HTMLDivElement | null>(null);
  const taxiMapRef = useRef<L.Map | null>(null);
  const taxiTileRef = useRef<L.TileLayer[]>([]);
  const taxiGeomRef = useRef<L.LayerGroup | null>(null);
  const taxiPlaneRef = useRef<L.LayerGroup | null>(null);

  const airportSpec: AirportSpec = useMemo(
    () => AIRPORT_CATALOG.find((a) => a.icao === selectedIcao) ?? AIRPORT_CATALOG[0],
    [selectedIcao],
  );

  const nearestMetar = useMemo(
    () =>
      findNearestMetarWeather(
        selectedIcao,
        airportSpec.lat,
        airportSpec.lon,
        airportsWeather,
      ),
    [airportsWeather, selectedIcao, airportSpec.lat, airportSpec.lon],
  );
  const airportWx = nearestMetar?.weather;

  const fetchAirportTaxi = async (icao: string) => {
    setTaxiLoading(true);
    const spec = AIRPORT_CATALOG.find((a) => a.icao === icao) ?? AIRPORT_CATALOG[0];
    try {
      const [taxiRes, surfRes] = await Promise.all([
        apiFetchJson<{
          groundTraffic: LiveFlight[];
          nearbyAirborne: LiveFlight[];
          segments: TaxiwaySegment[];
        }>(`/api/airport-taxi?icao=${encodeURIComponent(icao)}`),
        apiFetchJson<AirfieldSurfaceData>(
          `/api/surface?icao=${encodeURIComponent(icao)}&lat=${spec.lat}&lon=${spec.lon}`,
        ).catch(() => null),
      ]);
      setGroundTraffic(taxiRes.groundTraffic ?? []);
      setNearbyAirborne(taxiRes.nearbyAirborne ?? []);
      setSegments(taxiRes.segments ?? []);
      if (surfRes) setSurfaceData(surfRes);
    } catch {
      // Keep cached state when offline
    } finally {
      setTaxiLoading(false);
    }
  };

  useEffect(() => {
    const packedSync = getPackedAirfieldSync(selectedIcao);
    setSurfaceData(packedSync);
    if (!packedSync) {
      void loadAirfieldsPack().then((pack) => {
        const hit = pack.get(selectedIcao.toUpperCase());
        if (hit) setSurfaceData((prev) => prev ?? hit);
      });
    }
    fetchAirportTaxi(selectedIcao);
    const id = window.setInterval(() => fetchAirportTaxi(selectedIcao), 10000);
    return () => clearInterval(id);
  }, [selectedIcao]);

  useEffect(() => {
    const el = taxiMapDivRef.current;
    if (!el) return;
    const map = L.map(el, {
      center: [airportSpec.lat, airportSpec.lon],
      zoom: 13,
      minZoom: 11,
      maxZoom: 20,
    });
    const geomLayer = L.layerGroup().addTo(map);
    const planeLayer = L.layerGroup().addTo(map);

    taxiMapRef.current = map;
    taxiGeomRef.current = geomLayer;
    taxiPlaneRef.current = planeLayer;

    const ro = new ResizeObserver(() => map.invalidateSize());
    ro.observe(el);

    return () => {
      ro.disconnect();
      map.remove();
      taxiMapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const map = taxiMapRef.current;
    if (!map) return;
    map.setView([airportSpec.lat, airportSpec.lon], 13, {animate: true});
  }, [airportSpec]);

  // Verified zero-API-key real surface tiles with maxNativeZoom upscaling up to z20
  useEffect(() => {
    const map = taxiMapRef.current;
    if (!map) return;
    for (const old of taxiTileRef.current) map.removeLayer(old);
    taxiTileRef.current = [];

    const tileOpts = {keepBuffer: 4, updateWhenIdle: true, updateWhenZooming: false};
    const layers: L.TileLayer[] =
      theme === 'dark'
        ? [
            L.tileLayer(
              'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
              {
                ...tileOpts,
                maxNativeZoom: 16,
                maxZoom: 20,
                attribution: 'Tiles &copy; Esri',
              },
            ),
            L.tileLayer(
              'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}',
              {
                ...tileOpts,
                maxNativeZoom: 15,
                maxZoom: 20,
              },
            ),
          ]
        : [
            L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
              ...tileOpts,
              maxNativeZoom: 19,
              maxZoom: 20,
              attribution: '&copy; OpenStreetMap',
            }),
          ];

    for (const tile of layers) {
      tile.addTo(map);
      tile.bringToBack();
    }
    taxiTileRef.current = layers;
  }, [theme]);

  useEffect(() => {
    const layer = taxiGeomRef.current;
    if (!layer) return;
    layer.clearLayers();

    const calcBearing = (p1: [number, number], p2: [number, number]) => {
      const toRad = Math.PI / 180;
      const lat1 = p1[0] * toRad;
      const lat2 = p2[0] * toRad;
      const dLon = (p2[1] - p1[1]) * toRad;
      const y = Math.sin(dLon) * Math.cos(lat2);
      const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
      return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
    };
    const offsetM = (lat: number, lon: number, brg: number, fwdM: number, rightM: number): [number, number] => {
      const b = (brg * Math.PI) / 180;
      const nM = Math.cos(b) * fwdM - Math.sin(b) * rightM;
      const eM = Math.sin(b) * fwdM + Math.cos(b) * rightM;
      return [lat + nM / 111320, lon + eM / (111320 * Math.cos((lat * Math.PI) / 180))];
    };
    const deriveEnds = (ref: string | undefined, brg: number): [string, string] => {
      if (ref && ref.includes('/')) {
        const parts = ref.split('/').map((s) => s.trim());
        if (parts.length === 2 && parts[0] && parts[1]) {
          const m = parts[0].match(/^(\d{1,2})/);
          if (m) {
            const expected = (parseInt(m[1], 10) % 36) * 10;
            const diff = Math.abs((((brg - expected) + 540) % 360) - 180);
            if (diff > 90) return [parts[1], parts[0]];
          }
          return [parts[0], parts[1]];
        }
      }
      const num = Math.max(1, Math.min(36, Math.round(brg / 10) || 36));
      const opp = num > 18 ? num - 18 : num + 18;
      return [String(num).padStart(2, '0'), String(opp).padStart(2, '0')];
    };

    // 1. Aprons + Names/Numbers
    const apronItems =
      surfaceData?.labeledAprons && surfaceData.labeledAprons.length > 0
        ? surfaceData.labeledAprons
        : (surfaceData?.aprons ?? []).map((coords, idx) => {
            let sLat = 0;
            let sLon = 0;
            for (const c of coords) {
              sLat += c[0];
              sLon += c[1];
            }
            return {
              id: `apron-${idx}`,
              coords,
              center: [sLat / Math.max(1, coords.length), sLon / Math.max(1, coords.length)] as [number, number],
              ref: undefined as string | undefined,
              name: undefined as string | undefined,
            };
          });

    const apronLabelSeen = new Set<string>();
    let autoApronIdx = 1;
    for (const ap of apronItems) {
      if (ap.coords.length < 3) continue;
      const apHoles = 'holes' in ap && Array.isArray(ap.holes) && ap.holes.length > 0 ? ap.holes : null;
      L.polygon(apHoles ? [ap.coords, ...apHoles] : ap.coords, {
        color: 'rgba(250, 204, 21, 0.3)',
        weight: 0.9,
        fillColor: theme === 'dark' ? '#0f141e' : '#334155',
        fillOpacity: theme === 'dark' ? 0.62 : 0.45,
        interactive: false,
      }).addTo(layer);

      let minLat = Infinity;
      let maxLat = -Infinity;
      let minLon = Infinity;
      let maxLon = -Infinity;
      for (const [aLat, aLon] of ap.coords) {
        if (aLat < minLat) minLat = aLat;
        if (aLat > maxLat) maxLat = aLat;
        if (aLon < minLon) minLon = aLon;
        if (aLon > maxLon) maxLon = aLon;
      }
      const span = Math.hypot(maxLat - minLat, maxLon - minLon);
      const lbl = ap.ref || ap.name || (span >= 0.0022 ? `APRON ${autoApronIdx++}` : '');
      if (lbl) {
        const key = `${Math.round(ap.center[0] * 300)}-${Math.round(ap.center[1] * 300)}`;
        if (!apronLabelSeen.has(key)) {
          apronLabelSeen.add(key);
          L.marker(ap.center, {
            interactive: false,
            icon: L.divIcon({
              className: 'skydeck-apron-badge',
              iconSize: [90, 16],
              iconAnchor: [45, 8],
              html: `<span style="display:inline-block;padding:1px 5px;border-radius:4px;background:rgba(15,23,42,0.75);border:1px solid rgba(250,204,21,0.35);font-family:'JetBrains Mono',monospace;font-size:8.5px;font-weight:700;color:#FDE68A;white-space:nowrap;">${lbl.slice(0, 18)}</span>`,
            }),
          }).addTo(layer);
        }
      }
    }

    // 2. Airport Terminals & Concourses (with courtyard holes)
    const termSeen = new Set<string>();
    for (const term of surfaceData?.terminals ?? []) {
      if (term.coords.length < 3) continue;
      L.polygon(term.holes?.length ? [term.coords, ...term.holes] : term.coords, {
        color: theme === 'dark' ? 'rgba(56, 189, 248, 0.65)' : 'rgba(14, 165, 233, 0.85)',
        weight: 1.3,
        fillColor: theme === 'dark' ? '#1a2538' : '#3b4a62',
        fillOpacity: theme === 'dark' ? 0.88 : 0.82,
        interactive: false,
      }).addTo(layer);
      const tLbl = term.name || term.ref;
      if (tLbl) {
        const tKey = `${tLbl.toUpperCase()}-${Math.round(term.center[0] * 240)}-${Math.round(term.center[1] * 240)}`;
        if (!termSeen.has(tKey)) {
          termSeen.add(tKey);
          L.marker(term.center, {
            interactive: false,
            icon: L.divIcon({
              className: 'skydeck-term-badge',
              iconSize: [110, 18],
              iconAnchor: [55, 9],
              html: `<span style="display:inline-block;padding:1px 6px;border-radius:4px;background:rgba(12,20,34,0.82);border:1px solid rgba(56,189,248,0.45);font-family:'JetBrains Mono',monospace;font-size:9px;font-weight:700;color:#E0F2FE;white-space:nowrap;">${tLbl.slice(0, 22)}</span>`,
            }),
          }).addTo(layer);
        }
      }
    }

    // 3. Apron Parking Stand Lead-Ins & Numbered Stands/Gates
    const standSeen = new Set<string>();
    for (const st of surfaceData?.stands ?? []) {
      if (st.coords && st.coords.length >= 2) {
        L.polyline(st.coords, {
          color: '#FACC15',
          weight: 1.1,
          opacity: 0.62,
          interactive: false,
        }).addTo(layer);
      }
      if (st.ref) {
        const sk = `${Math.round(st.lat * 1400)}-${Math.round(st.lon * 1400)}`;
        if (!standSeen.has(sk)) {
          standSeen.add(sk);
          L.marker([st.lat, st.lon], {
            interactive: false,
            icon: L.divIcon({
              className: 'skydeck-taxi-badge',
              iconSize: [28, 14],
              iconAnchor: [14, 7],
              html: `<span style="display:inline-block;padding:0 3px;border-radius:3px;background:rgba(11,16,27,0.78);border:1px solid rgba(250,204,21,0.38);font-family:'JetBrains Mono',monospace;font-size:8px;font-weight:700;color:#FEF08A;white-space:nowrap;">${st.ref}</span>`,
            }),
          }).addTo(layer);
        }
      }
    }

    // 4. All Taxiways & Taxilanes
    const taxiways =
      surfaceData && surfaceData.taxiways.length > 0
        ? surfaceData.taxiways
        : segments.filter((s) => s.kind === 'taxiway' || s.kind === 'taxilane');

    const placedRefs = new Set<string>();
    for (const seg of taxiways) {
      if (seg.coords.length < 2) continue;
      const isLane = seg.kind === 'taxilane';
      L.polyline(seg.coords, {
        color: 'rgba(250, 204, 21, 0.36)',
        weight: isLane ? 4.8 : 7,
        opacity: isLane ? 0.68 : 0.9,
        interactive: false,
      }).addTo(layer);
      L.polyline(seg.coords, {
        color: theme === 'dark' ? '#0b101b' : '#334155',
        weight: isLane ? 3.2 : 4.5,
        opacity: 0.95,
        interactive: false,
      }).addTo(layer);
      L.polyline(seg.coords, {
        color: '#FACC15',
        weight: isLane ? 0.8 : 1.05,
        opacity: isLane ? 0.55 : 0.68,
        interactive: false,
      }).addTo(layer);

      const cleanRef = seg.ref ? seg.ref.replace(/^(taxiway|taxilane|twy)\s+/i, '').trim() : '';
      const mid = seg.coords[Math.floor(seg.coords.length / 2)];
      if (cleanRef) {
        const badgeKey = `${cleanRef}-${Math.round(mid[0] * 320)}-${Math.round(mid[1] * 320)}`;
        if (!placedRefs.has(badgeKey)) {
          placedRefs.add(badgeKey);
          L.marker(mid, {
            interactive: false,
            icon: L.divIcon({
              className: 'skydeck-taxi-badge',
              iconSize: [28, 14],
              iconAnchor: [14, 7],
              html: `<span style="display:inline-flex;align-items:center;justify-content:center;font-family:'JetBrains Mono',monospace;font-size:9px;font-weight:800;color:#FDE047;text-shadow:0 1px 3px rgba(0,0,0,0.95);">${cleanRef}</span>`,
            }),
          }).addTo(layer);
        }
      }

      if (!isLane) {
        for (let i = 0; i < seg.coords.length; i += Math.max(1, Math.floor(seg.coords.length / 3))) {
          L.circleMarker(seg.coords[i], {
            radius: 1.3,
            color: '#22c55e',
            fillColor: '#4ade80',
            fillOpacity: 0.88,
            weight: 0,
            interactive: false,
          }).addTo(layer);
        }
      }
    }

    // 5. Luminous Runways + KSFO Emerald Green Overlay + Displaced Thresholds + Upright Threshold Numbers
    const rawRunways =
      surfaceData && surfaceData.runways.length > 0
        ? surfaceData.runways
        : segments.filter((s) => s.kind === 'runway');
    const runways = applyDisplacedThresholds(selectedIcao, rawRunways);
    const isSfo = selectedIcao.toUpperCase() === 'KSFO';

    for (const rwy of runways) {
      if (rwy.coords.length < 2) continue;
      const pA = rwy.coords[0];
      const pB = rwy.coords[rwy.coords.length - 1];
      const brg = calcBearing(pA, pB);
      const revBrg = (brg + 180) % 360;
      const [aLbl, bLbl] = deriveEnds(rwy.ref, brg);
      const dispA = Math.max(0, rwy.dispStartM ?? 0);
      const dispB = Math.max(0, rwy.dispEndM ?? 0);
      const threshA: [number, number] = dispA > 15 ? offsetM(pA[0], pA[1], brg, dispA, 0) : pA;
      const threshB: [number, number] = dispB > 15 ? offsetM(pB[0], pB[1], revBrg, dispB, 0) : pB;

      for (const [pt, hdg] of [
        [threshA, brg] as const,
        [threshB, revBrg] as const,
      ]) {
        const outBrg = (hdg + 180) % 360;
        const appEnd = offsetM(pt[0], pt[1], outBrg, 2800, 0);
        const farEnd = offsetM(pt[0], pt[1], outBrg, 8500, 0);
        L.polyline([pt, appEnd], {
          color: isSfo ? 'rgba(16, 185, 129, 0.42)' : 'rgba(255, 255, 255, 0.34)',
          weight: 5,
          opacity: 0.9,
          interactive: false,
        }).addTo(layer);
        L.polyline([pt, appEnd], {
          color: isSfo ? '#34D399' : '#FFFFFF',
          weight: 1.8,
          opacity: 0.95,
          interactive: false,
        }).addTo(layer);
        L.polyline([appEnd, farEnd], {
          color: isSfo ? 'rgba(110, 231, 183, 0.58)' : 'rgba(248, 250, 252, 0.52)',
          weight: 1.3,
          dashArray: '6 6',
          interactive: false,
        }).addTo(layer);
        L.circleMarker(pt, {
          radius: 3.4,
          color: '#22c55e',
          fillColor: '#4ade80',
          fillOpacity: 0.95,
          weight: 1,
          interactive: false,
        }).addTo(layer);
      }

      L.polyline(rwy.coords, {
        color: isSfo ? 'rgba(16,185,129,0.52)' : 'rgba(255,255,255,0.28)',
        weight: 16,
        opacity: 0.95,
        lineCap: 'butt',
        interactive: false,
      }).addTo(layer);
      L.polyline(rwy.coords, {
        color: isSfo ? '#064E3B' : '#060910',
        weight: 11,
        opacity: 1,
        lineCap: 'butt',
        interactive: false,
      }).addTo(layer);
      L.polyline([threshA, threshB], {
        color: isSfo ? '#A7F3D0' : '#FFFFFF',
        weight: 1.8,
        dashArray: '8 8',
        opacity: 0.95,
        interactive: false,
      }).addTo(layer);

      // Displaced threshold yellow lead-in + transverse white threshold bar
      for (const [endPt, threshPt, hdg, disp] of [
        [pA, threshA, brg, dispA] as const,
        [pB, threshB, revBrg, dispB] as const,
      ]) {
        if (disp < 15) continue;
        L.polyline([endPt, threshPt], {
          color: '#FACC15',
          weight: 2.2,
          dashArray: '4 5',
          opacity: 0.9,
          interactive: false,
        }).addTo(layer);
        const barL = offsetM(threshPt[0], threshPt[1], hdg, 0, -22);
        const barR = offsetM(threshPt[0], threshPt[1], hdg, 0, 22);
        L.polyline([barL, barR], {
          color: isSfo ? '#A7F3D0' : '#FFFFFF',
          weight: 2.6,
          opacity: 0.98,
          interactive: false,
        }).addTo(layer);
      }

      const drawNum = (pt: [number, number], endBrg: number, numLbl: string) => {
        const numPos = offsetM(pt[0], pt[1], endBrg, 88, 0);
        const normDeg = ((endBrg % 360) + 360) % 360;
        const uprightDeg = normDeg > 90 && normDeg < 270 ? normDeg - 180 : normDeg;
        const rwyWind = computeRunwayWind(normDeg, nearestMetar);
        const favored = Boolean(rwyWind?.favored);
        const windChipHtml = rwyWind
          ? (() => {
              const rotArrow = rwyWind.windDirDeg != null ? (rwyWind.windDirDeg + 180) % 360 : 0;
              const arrowSvg =
                rwyWind.windDirDeg != null && !rwyWind.isCalm
                  ? `<svg width="11" height="11" viewBox="0 0 12 12" style="transform:rotate(${rotArrow}deg);flex-shrink:0;"><path d="M6 1v8M6 9l-2.6-2.8M6 9l2.6-2.8" stroke="${favored ? '#4ADE80' : '#38BDF8'}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>`
                  : '';
              return `<div style="margin-top:2px;display:inline-flex;align-items:center;gap:3px;padding:1px 5px;border-radius:4px;background:${
                favored ? 'rgba(6, 78, 59, 0.9)' : 'rgba(15, 23, 42, 0.88)'
              };border:1px solid ${favored ? 'rgba(74, 222, 128, 0.7)' : 'rgba(56, 189, 248, 0.45)'};color:${
                favored ? '#BBF7D0' : '#E2E8F0'
              };font-family:'JetBrains Mono',monospace;font-size:8.5px;font-weight:700;white-space:nowrap;box-shadow:0 2px 6px rgba(0,0,0,0.45);">${arrowSvg}<span>${rwyWind.shortLabel}</span><span style="opacity:0.85;">${rwyWind.componentLabel}</span></div>`;
            })()
          : '';

        if (favored) {
          L.circleMarker(pt, {
            radius: 7,
            color: '#4ADE80',
            weight: 1.5,
            fillColor: '#22C55E',
            fillOpacity: 0.25,
            interactive: false,
          }).addTo(layer);
        }

        L.marker(numPos, {
          interactive: false,
          icon: L.divIcon({
            className: 'skydeck-runway-num',
            iconSize: [144, 34],
            iconAnchor: [72, 12],
            html: `<div style="display:flex;flex-direction:column;align-items:center;pointer-events:none;"><span style="display:inline-block;font-family:'JetBrains Mono',monospace;font-size:10px;font-weight:800;color:${
              favored ? '#86EFAC' : isSfo ? '#D1FAE5' : '#FFFFFF'
            };text-shadow:0 0 4px #000,0 1px 4px #000;transform:rotate(${Math.round(uprightDeg)}deg);">${numLbl}</span>${windChipHtml}</div>`,
          }),
        }).addTo(layer);
      };
      drawNum(threshA, brg, aLbl);
      drawNum(threshB, revBrg, bLbl);
    }

    // Airfield METAR Windsock marker near primary runway / ARP
    if (nearestMetar) {
      const sockWind = computeRunwayWind(0, nearestMetar);
      if (sockWind) {
        const sockLat = airportSpec.lat + 0.0022;
        const sockLon = airportSpec.lon + 0.0026;
        const pointDeg = sockWind.windDirDeg != null ? (sockWind.windDirDeg + 180) % 360 : 90;
        const m = L.marker([sockLat, sockLon], {
          interactive: true,
          icon: L.divIcon({
            className: 'skydeck-windsock',
            iconSize: [110, 26],
            iconAnchor: [16, 13],
            html: `<div style="display:inline-flex;align-items:center;gap:4px;padding:2px 6px;border-radius:4px;background:rgba(15,23,42,0.88);border:1px solid rgba(249,115,22,0.7);color:#FED7AA;font-family:'JetBrains Mono',monospace;font-size:9px;font-weight:700;white-space:nowrap;box-shadow:0 2px 6px rgba(0,0,0,0.5);"><span style="display:inline-block;width:12px;height:6px;background:repeating-linear-gradient(90deg,#F97316 0 3px,#FFFFFF 3px 6px);transform:rotate(${pointDeg}deg);border-radius:1px 4px 4px 1px;"></span><span>${sockWind.stationIcao}${sockWind.isExactStation ? '' : `(${sockWind.distanceNm}nm)`} ${sockWind.shortLabel}</span></div>`,
          }),
        }).addTo(layer);
        m.bindTooltip(nearestMetar.weather.rawMetar || `Nearest METAR ${sockWind.stationIcao}`, {direction: 'top'});
      }
    }
  }, [segments, surfaceData, selectedIcao, theme, nearestMetar, airportSpec.lat, airportSpec.lon]);

  useEffect(() => {
    const layer = taxiPlaneRef.current;
    if (!layer) return;
    layer.clearLayers();

    for (const f of [...groundTraffic, ...nearbyAirborne]) {
      const color = f.onGround ? '#22C55E' : '#38BDF8';
      const svg = buildFr24AircraftSvg(
        resolveFr24ModelClass(f.aircraftType, f.callsign),
        22,
        color,
        '#141923',
      );
      const icon = L.divIcon({
        className: 'skydeck-taxi-icon',
        iconSize: [22, 22],
        iconAnchor: [11, 11],
        html: `<div style="transform:rotate(${Math.round(f.trueTrackDeg)}deg);width:22px;height:22px;display:flex;align-items:center;justify-content:center;">${svg}</div>`,
      });
      const m = L.marker([f.lat, f.lon], {icon});
      m.on('click', () => onInspectFlight(f));
      m.bindTooltip(
        `${f.callsign} · ${f.aircraftType} · ${f.groundSpeedKts} KT${f.onGround ? ' (GND)' : ''}`,
        {direction: 'top'},
      );
      m.addTo(layer);
    }
  }, [groundTraffic, nearbyAirborne, onInspectFlight]);

  const filteredAcars = useMemo(() => {
    const q = searchQuery.trim().toUpperCase();
    return acarsMessages.filter((m) => {
      if (acarsFilter !== 'ALL' && m.category !== acarsFilter) return false;
      if (!q) return true;
      return (
        m.callsign.toUpperCase().includes(q) ||
        m.tail.toUpperCase().includes(q) ||
        m.rawText.toUpperCase().includes(q)
      );
    });
  }, [acarsMessages, acarsFilter, searchQuery]);

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
      {/* Left: Airport Surface ADS-B Taxiing Feed */}
      <Card className="lg:col-span-7 flex flex-col">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-4 pb-4">
          <div className="space-y-1">
            <CardTitle className="text-base">Airport Surface ADS-B Feed</CardTitle>
            <CardDescription>
              Live ground transponders over OpenStreetMap runways and taxiways
            </CardDescription>
          </div>

          <div className="flex items-center gap-2">
            <select
              value={selectedIcao}
              onChange={(e) => setSelectedIcao(e.target.value)}
              aria-label="Select airport for ground taxi feed"
              className="h-8 rounded-md bg-background border border-input px-3 text-xs font-mono font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {AIRPORT_CATALOG.map((ap) => (
                <option key={ap.icao} value={ap.icao}>
                  {ap.icao} ({ap.iata}) — {ap.city}
                </option>
              ))}
            </select>
            <Button variant="outline" size="default" onClick={() => fetchAirportTaxi(selectedIcao)}>
              <RefreshCw className={`w-3.5 h-3.5 ${taxiLoading ? 'animate-spin' : ''}`} />
              Refresh
            </Button>
          </div>
        </CardHeader>

        <CardContent className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-4 border-y border-border py-2.5 text-xs font-mono tabular-nums text-muted-foreground">
            <span>
              Ground <strong className="text-foreground ml-1">{groundTraffic.length}</strong>
            </span>
            <Separator orientation="vertical" className="h-3.5" />
            <span>
              Approach/Dep <strong className="text-foreground ml-1">{nearbyAirborne.length}</strong>
            </span>
            <Separator orientation="vertical" className="h-3.5" />
            <span>
              Runways <strong className="text-foreground ml-1">{airportSpec.runways.map((r) => r.ident).join(', ')}</strong>
            </span>
            {airportWx && (
              <>
                <Separator orientation="vertical" className="h-3.5" />
                <span className="inline-flex items-center gap-1.5">
                  <Badge variant="secondary">{airportWx.flightCategory}</Badge>
                  {airportWx.windSpeedKts === 0
                    ? 'CALM'
                    : `${airportWx.windDirDeg != null ? `${String(Math.round(airportWx.windDirDeg)).padStart(3, '0')}°` : 'VRB'}/${airportWx.windSpeedKts}${airportWx.windGustKts ? `G${airportWx.windGustKts}` : ''}kt`}
                  {!nearestMetar?.isExact && (
                    <span className="text-[10px] text-amber-400">
                      (Nearest: {airportWx.icao} · {nearestMetar?.distanceNm}nm)
                    </span>
                  )}
                </span>
              </>
            )}
          </div>

          <div className="h-[340px] rounded-md overflow-hidden border border-border">
            <div ref={taxiMapDivRef} className="w-full h-full" />
          </div>

          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Callsign</TableHead>
                <TableHead>Type / Reg</TableHead>
                <TableHead>Phase</TableHead>
                <TableHead className="text-right">GS</TableHead>
                <TableHead className="text-right">Hdg</TableHead>
                <TableHead className="text-right">Inspect</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {groundTraffic.length === 0 && nearbyAirborne.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={6} className="py-8 text-center text-muted-foreground">
                    {taxiLoading
                      ? `Polling live surface receivers around ${selectedIcao}`
                      : `No live ground transponders currently broadcasting at ${selectedIcao}`}
                  </TableCell>
                </TableRow>
              ) : (
                [...groundTraffic, ...nearbyAirborne].slice(0, 12).map((f) => {
                  const liv = resolveAirlineLivery(f.airlineIcao, f.callsign);
                  return (
                    <TableRow key={f.id}>
                      <TableCell className="font-mono font-semibold text-foreground">
                        {f.callsign}
                        <span className="ml-2 font-sans font-normal text-muted-foreground">{liv.name}</span>
                      </TableCell>
                      <TableCell className="font-mono text-muted-foreground">
                        {f.aircraftType} {f.registration ? `· ${f.registration}` : ''}
                      </TableCell>
                      <TableCell className="font-mono text-foreground">
                        {f.onGround ? (f.groundSpeedKts > 4 ? 'TAXIING' : 'STAND') : `APP ${f.altitudeFt} ft`}
                      </TableCell>
                      <TableCell className="font-mono tabular-nums text-right text-foreground">
                        {f.groundSpeedKts} kt
                      </TableCell>
                      <TableCell className="font-mono tabular-nums text-right text-foreground">
                        {String(Math.round(f.trueTrackDeg)).padStart(3, '0')}°
                      </TableCell>
                      <TableCell className="text-right">
                        <Button
                          variant="link"
                          size="sm"
                          onClick={() => (onOpenCockpit ? onOpenCockpit(f) : onInspectFlight(f))}
                        >
                          <Plane className="w-3.5 h-3.5" />
                          Cockpit
                        </Button>
                      </TableCell>
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {/* Right: Live ACARS & VDL2 Datalink Feed */}
      <Card className="lg:col-span-5 flex flex-col">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 pb-4">
          <div className="space-y-1">
            <CardTitle className="text-base">Live ACARS Datalink</CardTitle>
            <CardDescription>{acarsStatus}</CardDescription>
          </div>
          <Button variant="outline" size="default" onClick={onRefreshAcars}>
            <Radio className="w-3.5 h-3.5" />
            Poll ACARS
          </Button>
        </CardHeader>

        <CardContent className="flex flex-col gap-4 flex-1">
          <div className="flex flex-col gap-3">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2" />
              <Input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter callsign, tail, message"
                className="pl-8"
              />
            </div>

            <TabsList className="w-full justify-start overflow-x-auto">
              {(['ALL', 'OOOI', 'POS', 'WX', 'ATC', 'MAINT'] as const).map((cat) => (
                <TabsTrigger key={cat} active={acarsFilter === cat} onClick={() => setAcarsFilter(cat)}>
                  {cat}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>

          <div className="flex-1 max-h-[600px] overflow-y-auto divide-y divide-border">
            {filteredAcars.length === 0 ? (
              <div className="py-12 text-center text-xs text-muted-foreground">
                No ACARS messages matched the active filter
              </div>
            ) : (
              filteredAcars.map((msg) => (
                <div key={msg.id} className="py-3 first:pt-0">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2 font-mono font-semibold">
                      <span className="text-primary">{msg.callsign}</span>
                      {msg.tail && <span className="text-muted-foreground">{msg.tail}</span>}
                      <Badge variant="warning">{msg.labelName}</Badge>
                    </div>
                    <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                      {new Date(msg.epochMs).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                      })}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground leading-relaxed">{msg.decodedSummary}</p>
                  <pre className="mt-1.5 rounded-md bg-secondary border border-border px-2.5 py-1.5 font-mono text-[11px] text-foreground overflow-x-auto whitespace-pre-wrap">
                    {msg.rawText}
                  </pre>
                </div>
              ))
            )}
          </div>
        </CardContent>
      </Card>
    </div>
  );
};
