import {AIRPORT_CATALOG} from '../data/aviationCatalog';
import {resolveTimezoneByCoordsAndCode} from '../utils/timezone';
import {haversineNm} from './offlineStore';

export interface TripAirport {
  icao: string;
  iata: string;
  name: string;
  city: string;
  country: string;
  lat: number;
  lon: number;
  /** IANA time zone, when known (global index only) */
  tz?: string;
  /** 1-3, larger = bigger airport; used to order search results */
  rank?: number;
}

export interface TripRecord {
  id: string;
  flightNo: string;
  /** Local departure date, YYYY-MM-DD */
  date: string;
  /** Local departure time at the origin airport, HH:MM (optional) */
  depTime?: string;
  from: string;
  to: string;
  aircraft?: string;
  seat?: string;
  notes?: string;
  /** Minutes before departure to remind; null = no reminder */
  reminderMin: number | null;
  reminded?: boolean;
  createdAt: number;
}

export interface TripStats {
  flights: number;
  distanceNm: number;
  airports: number;
  countries: number;
  hours: number;
  longest: {trip: TripRecord; nm: number} | null;
  topAirport: {code: string; count: number} | null;
}

const STORAGE_KEY = 'skydeck-trips-v1';
const CRUISE_KT = 450;
const OVERHEAD_H = 0.5;

let allAirports: TripAirport[] = AIRPORT_CATALOG.map((a) => ({
  icao: a.icao,
  iata: a.iata,
  name: a.name,
  city: a.city,
  country: a.country,
  lat: a.lat,
  lon: a.lon,
}));
let byCode = new Map<string, TripAirport>();
let indexState: 'idle' | 'loading' | 'ready' | 'failed' = 'idle';
let indexPromise: Promise<void> | null = null;
const indexListeners = new Set<() => void>();

function rebuildLookup(list: TripAirport[]): void {
  allAirports = list;
  byCode = new Map();
  for (const a of list) {
    byCode.set(a.icao.toUpperCase(), a);
    if (a.iata) byCode.set(a.iata.toUpperCase(), a);
  }
  for (const cb of indexListeners) cb();
}
rebuildLookup(allAirports);

export function getAirportIndexState(): typeof indexState {
  return indexState;
}

export function airportCount(): number {
  return allAirports.length;
}

export function subscribeAirportIndex(cb: () => void): () => void {
  indexListeners.add(cb);
  return () => {
    indexListeners.delete(cb);
  };
}

/**
 * Loads the worldwide airport index (~8,400 airports with time zones, built by
 * scripts/build-airport-index.py). Falls back to the built-in 127-airport catalog
 * if the file can't be fetched, so the Trips view always works.
 */
export function loadAirportIndex(): Promise<void> {
  if (indexPromise) return indexPromise;
  indexState = 'loading';
  indexPromise = (async () => {
    try {
      const base = (import.meta.env?.BASE_URL ?? './').replace(/\/+$/, '/');
      const res = await fetch(`${base}data/airports-index.json`, {cache: 'force-cache'});
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const rows = (await res.json()) as Array<[string, string, string, string, string, number, number, string, number?]>;
      const list: TripAirport[] = [];
      const seen = new Set<string>();
      for (const [icao, iata, name, city, country, lat, lon, tz, rank] of rows) {
        if (!icao || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
        seen.add(icao);
        list.push({icao, iata, name, city, country, lat, lon, tz: tz || undefined, rank});
      }
      // Keep any catalog airport the index lacks.
      for (const a of AIRPORT_CATALOG) {
        if (!seen.has(a.icao)) {
          list.push({icao: a.icao, iata: a.iata, name: a.name, city: a.city, country: a.country, lat: a.lat, lon: a.lon});
        }
      }
      indexState = 'ready';
      rebuildLookup(list);
    } catch {
      indexState = 'failed';
      indexPromise = null; // allow a retry next time the view opens
      for (const cb of indexListeners) cb();
    }
  })();
  return indexPromise;
}

export function resolveAirport(code: string): TripAirport | null {
  return byCode.get(code.trim().toUpperCase()) ?? null;
}

export function searchAirports(query: string, limit = 6): TripAirport[] {
  const q = query.trim().toLowerCase();
  if (q.length < 2) return [];
  const scored: Array<{a: TripAirport; s: number}> = [];
  for (const a of allAirports) {
    const icao = a.icao.toLowerCase();
    const iata = (a.iata || '').toLowerCase();
    const city = a.city.toLowerCase();
    let s = 0;
    if (icao === q || iata === q) s = 100;
    else if (iata.startsWith(q) || icao.startsWith(q)) s = 60;
    else if (city.startsWith(q)) s = 50;
    else if (city.includes(q) || a.name.toLowerCase().includes(q)) s = 30;
    if (s) scored.push({a, s: s + (a.iata ? 5 : 0) + (a.rank ?? 2) * 4});
  }
  return scored
    .sort((x, y) => y.s - x.s || x.a.icao.localeCompare(y.a.icao))
    .slice(0, limit)
    .map((x) => x.a);
}

export function newTripId(): string {
  return `t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function loadTrips(): TripRecord[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? sanitizeTrips(parsed) : [];
  } catch {
    return [];
  }
}

export function saveTrips(trips: TripRecord[]): boolean {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(trips));
    return true;
  } catch {
    return false;
  }
}

export function sanitizeTrips(input: unknown[]): TripRecord[] {
  const out: TripRecord[] = [];
  for (const item of input) {
    if (!item || typeof item !== 'object') continue;
    const t = item as Partial<TripRecord>;
    const flightNo = String(t.flightNo ?? '').trim().toUpperCase();
    const date = String(t.date ?? '').trim();
    const from = String(t.from ?? '').trim().toUpperCase();
    const to = String(t.to ?? '').trim().toUpperCase();
    if (!flightNo || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !from || !to) continue;
    const reminder = typeof t.reminderMin === 'number' && t.reminderMin > 0 ? t.reminderMin : null;
    out.push({
      id: typeof t.id === 'string' && t.id ? t.id : newTripId(),
      flightNo,
      date,
      depTime: typeof t.depTime === 'string' && /^\d{2}:\d{2}$/.test(t.depTime) ? t.depTime : undefined,
      from,
      to,
      aircraft: t.aircraft ? String(t.aircraft).slice(0, 40) : undefined,
      seat: t.seat ? String(t.seat).slice(0, 8) : undefined,
      notes: t.notes ? String(t.notes).slice(0, 400) : undefined,
      reminderMin: reminder,
      reminded: Boolean(t.reminded),
      createdAt: typeof t.createdAt === 'number' ? t.createdAt : Date.now(),
    });
  }
  return out;
}

export function tripDistanceNm(trip: TripRecord): number {
  const a = resolveAirport(trip.from);
  const b = resolveAirport(trip.to);
  if (!a || !b) return 0;
  return haversineNm(a.lat, a.lon, b.lat, b.lon);
}

/** Departure instant in epoch ms, using the origin airport's timezone when known. */
export function tripDepartureMs(trip: TripRecord): number {
  const [y, m, d] = trip.date.split('-').map(Number);
  const [hh, mm] = (trip.depTime ?? '12:00').split(':').map(Number);
  const origin = resolveAirport(trip.from);
  const naiveUtc = Date.UTC(y, m - 1, d, hh, mm);
  if (!origin) return new Date(y, m - 1, d, hh, mm).getTime();
  const tz = origin.tz
    ? {timezoneName: origin.tz, utcOffsetSec: 0, timezoneAbbr: ''}
    : resolveTimezoneByCoordsAndCode({icao: origin.icao, iata: origin.iata, lat: origin.lat, lon: origin.lon});
  let offsetSec = tz.utcOffsetSec;
  if (tz.timezoneName) {
    // Resolve the offset that was in force at that wall-clock time (handles DST).
    try {
      const fmt = new Intl.DateTimeFormat('en-US', {
        timeZone: tz.timezoneName,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
      const parts = Object.fromEntries(fmt.formatToParts(new Date(naiveUtc)).map((p) => [p.type, p.value]));
      const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute);
      offsetSec = Math.round((asUtc - naiveUtc) / 1000);
    } catch {
      // keep fallback offset
    }
  }
  return naiveUtc - offsetSec * 1000;
}

export function isUpcoming(trip: TripRecord, now = Date.now()): boolean {
  // Without a time, treat the whole local day as still upcoming.
  const end = trip.depTime ? tripDepartureMs(trip) : tripDepartureMs(trip) + 12 * 3600_000;
  return end >= now;
}

export function computeStats(trips: TripRecord[]): TripStats {
  const airports = new Set<string>();
  const countries = new Set<string>();
  const visits = new Map<string, number>();
  let distanceNm = 0;
  let hours = 0;
  let longest: TripStats['longest'] = null;
  for (const t of trips) {
    const nm = tripDistanceNm(t);
    distanceNm += nm;
    if (nm > 0) hours += nm / CRUISE_KT + OVERHEAD_H;
    if (!longest || nm > longest.nm) longest = {trip: t, nm};
    for (const code of [t.from, t.to]) {
      const ap = resolveAirport(code);
      const key = ap?.icao ?? code;
      airports.add(key);
      visits.set(key, (visits.get(key) ?? 0) + 1);
      if (ap?.country) countries.add(ap.country);
    }
  }
  let topAirport: TripStats['topAirport'] = null;
  for (const [code, count] of visits) {
    if (!topAirport || count > topAirport.count) topAirport = {code, count};
  }
  return {
    flights: trips.length,
    distanceNm,
    airports: airports.size,
    countries: countries.size,
    hours,
    longest: longest && longest.nm > 0 ? longest : null,
    topAirport,
  };
}

export function tripsToCsv(trips: TripRecord[]): string {
  const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const head = ['flight', 'date', 'dep_time', 'from', 'to', 'distance_nm', 'aircraft', 'seat', 'notes'];
  const rows = trips.map((t) =>
    [t.flightNo, t.date, t.depTime ?? '', t.from, t.to, Math.round(tripDistanceNm(t)), t.aircraft ?? '', t.seat ?? '', t.notes ?? '']
      .map(esc)
      .join(','),
  );
  return [head.join(','), ...rows].join('\n');
}

export function describeCountdown(ms: number): string {
  if (ms <= 0) return 'now';
  const totalMin = Math.floor(ms / 60_000);
  const d = Math.floor(totalMin / 1440);
  const h = Math.floor((totalMin % 1440) / 60);
  const m = totalMin % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

// ---------------------------------------------------------------------------
// Calendar export: an .ics event with a built-in alarm. Unlike in-page
// reminders, the phone/desktop calendar fires these even when SkyDeck is closed.
// ---------------------------------------------------------------------------

function icsEscape(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

function icsFold(line: string): string {
  const bytes = new TextEncoder();
  if (bytes.encode(line).length <= 75) return line;
  const out: string[] = [];
  let cur = '';
  for (const ch of line) {
    if (bytes.encode(cur + ch).length > (out.length ? 74 : 75)) {
      out.push(cur);
      cur = ch;
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out.join('\r\n ');
}

function icsStamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

export const DEFAULT_ALARM_MIN = 180;

export function tripsToIcs(trips: TripRecord[]): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//SkyDeck//Trips//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
  ];
  for (const t of trips) {
    const start = tripDepartureMs(t);
    const nm = tripDistanceNm(t);
    const durMs = (nm > 0 ? nm / CRUISE_KT + OVERHEAD_H : 2) * 3600_000;
    const a = resolveAirport(t.from);
    const b = resolveAirport(t.to);
    const route = `${a?.iata || t.from} \u2192 ${b?.iata || t.to}`;
    const desc = [
      `Flight ${t.flightNo}: ${a ? `${a.name}, ${a.city}` : t.from} to ${b ? `${b.name}, ${b.city}` : t.to}`,
      t.depTime ? `Departure ${t.depTime} local time at origin` : 'Departure time not set',
      t.aircraft ? `Aircraft ${t.aircraft}` : '',
      t.seat ? `Seat ${t.seat}` : '',
      t.notes ?? '',
    ]
      .filter(Boolean)
      .join('\n');
    lines.push(
      'BEGIN:VEVENT',
      `UID:${t.id}@skydeck`,
      `DTSTAMP:${icsStamp(Date.now())}`,
      `DTSTART:${icsStamp(start)}`,
      `DTEND:${icsStamp(start + durMs)}`,
      `SUMMARY:${icsEscape(`${t.flightNo} ${route}`)}`,
      `LOCATION:${icsEscape(a ? `${a.name} (${a.iata || a.icao})` : t.from)}`,
      `DESCRIPTION:${icsEscape(desc)}`,
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      `DESCRIPTION:${icsEscape(`${t.flightNo} departs soon`)}`,
      `TRIGGER:-PT${t.reminderMin ?? DEFAULT_ALARM_MIN}M`,
      'END:VALARM',
      'END:VEVENT',
    );
  }
  lines.push('END:VCALENDAR');
  return lines.map(icsFold).join('\r\n') + '\r\n';
}
