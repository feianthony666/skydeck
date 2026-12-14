import {
  Bell,
  BellOff,
  CalendarPlus,
  Download,
  Globe2,
  MapPin,
  Plane,
  PlaneTakeoff,
  Plus,
  Radar,
  Route,
  Timer,
  Trash2,
  Upload,
} from 'lucide-react';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  airportCount,
  computeStats,
  describeCountdown,
  getAirportIndexState,
  isUpcoming,
  loadAirportIndex,
  loadTrips,
  newTripId,
  resolveAirport,
  sanitizeTrips,
  saveTrips,
  searchAirports,
  subscribeAirportIndex,
  tripDepartureMs,
  tripDistanceNm,
  tripsToCsv,
  tripsToIcs,
  type TripAirport,
  type TripRecord,
} from '../services/tripStore';
import {TRIPS_CHANGED_EVENT} from './TripReminderToasts';
import {Badge} from './ui/badge';
import {Button} from './ui/button';
import {Input} from './ui/input';

interface TripLogViewProps {
  onTrackFlight: (flightNo: string) => void;
  onFlyToPoint?: (lat: number, lon: number, zoom?: number) => void;
  onShowOnRadar?: () => void;
}

const REMINDER_OPTIONS: Array<{label: string; value: number | null}> = [
  {label: 'No reminder', value: null},
  {label: '1 hour before', value: 60},
  {label: '3 hours before', value: 180},
  {label: '24 hours before', value: 1440},
];

const NM_TO_KM = 1.852;

function todayIso(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function formatDate(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString([], {day: 'numeric', month: 'short', year: 'numeric'});
}

function download(filename: string, text: string, mime: string): void {
  const url = URL.createObjectURL(new Blob([text], {type: mime}));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const FIELD =
  'h-8 w-full rounded-full border border-input bg-background px-3 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';


const CODE_RE = /^[A-Za-z0-9]{3,4}$/;

interface AirportFieldProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  listId: string;
  /** Bumps when the airport index finishes loading so suggestions refresh. */
  indexVersion: number;
}

function AirportField({label, value, onChange, placeholder, listId, indexVersion}: AirportFieldProps) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const matches = useMemo<TripAirport[]>(
    () => (open ? searchAirports(value, 6) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [open, value, indexVersion],
  );
  const pick = (a: TripAirport) => {
    onChange(a.icao);
    setOpen(false);
  };
  const resolved = CODE_RE.test(value) ? resolveAirport(value) : null;

  return (
    <label className="relative block space-y-1 text-[11px] text-muted-foreground">
      {label}
      <Input
        role="combobox"
        aria-expanded={open && matches.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        autoComplete="off"
        value={value}
        placeholder={placeholder}
        maxLength={40}
        required
        className={FIELD}
        onChange={(e) => {
          onChange(e.target.value.toUpperCase());
          setOpen(true);
          setActive(0);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => window.setTimeout(() => setOpen(false), 120)}
        onKeyDown={(e) => {
          if (!open || !matches.length) return;
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setActive((i) => (i + 1) % matches.length);
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActive((i) => (i - 1 + matches.length) % matches.length);
          } else if (e.key === 'Enter') {
            e.preventDefault();
            pick(matches[active]);
          } else if (e.key === 'Escape') {
            setOpen(false);
          }
        }}
      />
      {resolved && (
        <span className="block truncate text-[10.5px] text-foreground/70">
          {resolved.name} · {resolved.city}
        </span>
      )}
      {open && matches.length > 0 && (
        <ul
          id={listId}
          role="listbox"
          className="absolute z-20 left-0 right-0 top-[54px] max-h-56 overflow-y-auto rounded-xl border border-border bg-card shadow-xl"
        >
          {matches.map((a, i) => (
            <li
              key={a.icao}
              role="option"
              aria-selected={i === active}
              onMouseDown={(e) => {
                e.preventDefault();
                pick(a);
              }}
              onMouseEnter={() => setActive(i)}
              className={`px-3 py-1.5 cursor-pointer text-xs text-foreground ${i === active ? 'bg-accent' : ''}`}
            >
              <span className="font-mono font-semibold">{a.iata || a.icao}</span>
              <span className="text-muted-foreground"> · {a.icao} · </span>
              {a.city || a.name}
              <span className="block text-[10.5px] text-muted-foreground truncate">
                {a.name} ({a.country})
              </span>
            </li>
          ))}
        </ul>
      )}
    </label>
  );
}

export function TripLogView({onTrackFlight, onFlyToPoint, onShowOnRadar}: TripLogViewProps) {
  const [trips, setTrips] = useState<TripRecord[]>(() => loadTrips());
  const [tab, setTab] = useState<'upcoming' | 'past'>('upcoming');
  const [formOpen, setFormOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [message, setMessage] = useState<string | null>(null);
  const [storageOk, setStorageOk] = useState(true);
  const fileRef = useRef<HTMLInputElement>(null);
  const [indexVersion, setIndexVersion] = useState(0);

  useEffect(() => {
    const unsub = subscribeAirportIndex(() => setIndexVersion((v) => v + 1));
    void loadAirportIndex();
    return unsub;
  }, []);

  const [flightNo, setFlightNo] = useState('');
  const [date, setDate] = useState(todayIso);
  const [depTime, setDepTime] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [aircraft, setAircraft] = useState('');
  const [seat, setSeat] = useState('');
  const [notes, setNotes] = useState('');
  const [reminderMin, setReminderMin] = useState<number | null>(null);

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    const sync = () => setTrips(loadTrips());
    window.addEventListener(TRIPS_CHANGED_EVENT, sync);
    return () => {
      window.clearInterval(id);
      window.removeEventListener(TRIPS_CHANGED_EVENT, sync);
    };
  }, []);

  const commit = useCallback((next: TripRecord[]) => {
    setTrips(next);
    setStorageOk(saveTrips(next));
    window.dispatchEvent(new Event(TRIPS_CHANGED_EVENT));
  }, []);

  const stats = useMemo(() => computeStats(trips), [trips]);

  const {upcoming, past} = useMemo(() => {
    const up: TripRecord[] = [];
    const pa: TripRecord[] = [];
    for (const t of trips) (isUpcoming(t, now) ? up : pa).push(t);
    up.sort((a, b) => tripDepartureMs(a) - tripDepartureMs(b));
    pa.sort((a, b) => tripDepartureMs(b) - tripDepartureMs(a));
    return {upcoming: up, past: pa};
  }, [trips, now]);

  const visible = tab === 'upcoming' ? upcoming : past;

  const resetForm = () => {
    setFlightNo('');
    setDepTime('');
    setFrom('');
    setTo('');
    setAircraft('');
    setSeat('');
    setNotes('');
    setReminderMin(null);
  };

  const unknownCodes = [from, to].filter((c) => CODE_RE.test(c) && !resolveAirport(c));
  const canSubmit = Boolean(flightNo.trim() && date && CODE_RE.test(from) && CODE_RE.test(to));
  const needsPick = [from, to].some((c) => c.trim() && !CODE_RE.test(c));
  const indexState = getAirportIndexState();

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    const [record] = sanitizeTrips([
      {
        id: newTripId(),
        flightNo,
        date,
        depTime: depTime || undefined,
        from: resolveAirport(from)?.icao ?? from,
        to: resolveAirport(to)?.icao ?? to,
        aircraft,
        seat,
        notes,
        reminderMin: depTime ? reminderMin : null,
        createdAt: Date.now(),
      },
    ]);
    if (!record) return;
    commit([record, ...trips]);
    setTab(isUpcoming(record) ? 'upcoming' : 'past');
    setMessage(`Added ${record.flightNo}.`);
    resetForm();
    setFormOpen(false);
  };

  const pickReminder = (value: number | null) => {
    setReminderMin(value);
    if (value && typeof Notification !== 'undefined' && Notification.permission === 'default') {
      void Notification.requestPermission().catch(() => undefined);
    }
  };

  const importFile = async (file: File) => {
    try {
      const parsed = JSON.parse(await file.text());
      const incoming = sanitizeTrips(Array.isArray(parsed) ? parsed : parsed?.trips ?? []);
      if (!incoming.length) {
        setMessage('No valid trips found in that file.');
        return;
      }
      const known = new Set(trips.map((t) => t.id));
      const fresh = incoming.filter((t) => !known.has(t.id));
      commit([...fresh, ...trips]);
      setMessage(`Imported ${fresh.length} trip${fresh.length === 1 ? '' : 's'}.`);
    } catch {
      setMessage('Could not read that file. Use a JSON export from SkyDeck.');
    }
  };

  const statCards = [
    {icon: <Plane className="w-3.5 h-3.5" />, label: 'Flights', value: stats.flights.toLocaleString()},
    {
      icon: <Route className="w-3.5 h-3.5" />,
      label: 'Distance',
      value: `${Math.round(stats.distanceNm * NM_TO_KM).toLocaleString()} km`,
    },
    {icon: <Timer className="w-3.5 h-3.5" />, label: 'Est. air time', value: `${stats.hours.toFixed(1)} h`},
    {icon: <MapPin className="w-3.5 h-3.5" />, label: 'Airports', value: stats.airports.toLocaleString()},
    {icon: <Globe2 className="w-3.5 h-3.5" />, label: 'Countries', value: stats.countries.toLocaleString()},
  ];

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
        {statCards.map((s) => (
          <div key={s.label} className="rounded-2xl border border-border bg-secondary/60 px-3 py-2">
            <div className="flex items-center gap-1.5 text-[10.5px] uppercase tracking-wide text-muted-foreground">
              {s.icon}
              {s.label}
            </div>
            <div className="font-display text-base font-semibold text-foreground mt-0.5">{s.value}</div>
          </div>
        ))}
      </div>

      {(stats.longest || stats.topAirport) && (
        <div className="text-[11px] text-muted-foreground flex flex-wrap gap-x-4 gap-y-1">
          {stats.longest && (
            <span>
              Longest: {stats.longest.trip.from} → {stats.longest.trip.to} (
              {Math.round(stats.longest.nm * NM_TO_KM).toLocaleString()} km)
            </span>
          )}
          {stats.topAirport && (
            <span>
              Most visited: {stats.topAirport.code} ({stats.topAirport.count}×)
            </span>
          )}
          <span>Air time assumes 450 kt cruise plus 30 min per flight.</span>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-0.5 rounded-full bg-secondary/75 p-0.5">
          {(
            [
              {id: 'upcoming', label: `Upcoming (${upcoming.length})`},
              {id: 'past', label: `Past (${past.length})`},
            ] as const
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={`rounded-full px-3 py-1 text-xs font-medium cursor-pointer ${
                tab === t.id ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div className="flex-1" />
        <Button size="sm" onClick={() => setFormOpen((v) => !v)} aria-expanded={formOpen}>
          <Plus className="w-3.5 h-3.5" />
          Add flight
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={!trips.length}
          onClick={() =>
            download('skydeck-trips.json', JSON.stringify({version: 1, trips}, null, 2), 'application/json')
          }
        >
          <Download className="w-3.5 h-3.5" />
          JSON
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={!trips.length}
          onClick={() => download('skydeck-trips.csv', tripsToCsv(trips), 'text/csv')}
        >
          <Download className="w-3.5 h-3.5" />
          CSV
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={!upcoming.some((t) => t.depTime)}
          title="Calendar events with alarms. They fire even when SkyDeck is closed."
          onClick={() => download('skydeck-trips.ics', tripsToIcs(upcoming.filter((t) => t.depTime)), 'text/calendar')}
        >
          <CalendarPlus className="w-3.5 h-3.5" />
          Calendar
        </Button>
        <Button size="sm" variant="outline" onClick={() => fileRef.current?.click()}>
          <Upload className="w-3.5 h-3.5" />
          Import
        </Button>
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void importFile(f);
            e.target.value = '';
          }}
        />
      </div>

      {message && (
        <div className="text-xs text-foreground rounded-xl bg-secondary/70 px-3 py-2" role="status">
          {message}
        </div>
      )}
      {!storageOk && (
        <div className="text-xs text-destructive rounded-xl border border-destructive/40 px-3 py-2" role="alert">
          Browser storage is unavailable, so trips will be lost on reload. Export a JSON backup to keep them.
        </div>
      )}

      {formOpen && (
        <form onSubmit={submit} className="rounded-2xl border border-border bg-card p-3 sm:p-4 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
            <label className="space-y-1 text-[11px] text-muted-foreground">
              Flight number
              <Input
                value={flightNo}
                onChange={(e) => setFlightNo(e.target.value.toUpperCase())}
                placeholder="CA981"
                maxLength={8}
                required
                className={FIELD}
              />
            </label>
            <label className="space-y-1 text-[11px] text-muted-foreground">
              Departure date
              <input type="date" value={date} onChange={(e) => setDate(e.target.value)} required className={FIELD} />
            </label>
            <label className="space-y-1 text-[11px] text-muted-foreground">
              Departure time (origin local)
              <input type="time" value={depTime} onChange={(e) => setDepTime(e.target.value)} className={FIELD} />
            </label>
            <label className="space-y-1 text-[11px] text-muted-foreground">
              Reminder {depTime ? '' : '(set a time first)'}
              <select
                value={reminderMin ?? ''}
                disabled={!depTime}
                onChange={(e) => pickReminder(e.target.value ? Number(e.target.value) : null)}
                className={FIELD}
              >
                {REMINDER_OPTIONS.map((o) => (
                  <option key={o.label} value={o.value ?? ''}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
            <AirportField
              label="From (city, name, IATA or ICAO)"
              value={from}
              onChange={setFrom}
              placeholder="Beijing or PEK"
              listId="skydeck-trip-from"
              indexVersion={indexVersion}
            />
            <AirportField
              label="To (city, name, IATA or ICAO)"
              value={to}
              onChange={setTo}
              placeholder="Los Angeles or LAX"
              listId="skydeck-trip-to"
              indexVersion={indexVersion}
            />
            <label className="space-y-1 text-[11px] text-muted-foreground">
              Aircraft (optional)
              <Input value={aircraft} onChange={(e) => setAircraft(e.target.value)} placeholder="B77W" maxLength={40} className={FIELD} />
            </label>
            <label className="space-y-1 text-[11px] text-muted-foreground">
              Seat (optional)
              <Input value={seat} onChange={(e) => setSeat(e.target.value.toUpperCase())} placeholder="34K" maxLength={8} className={FIELD} />
            </label>
          </div>
          <label className="block space-y-1 text-[11px] text-muted-foreground">
            Notes (optional)
            <Input value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={400} className={FIELD} />
          </label>
          {unknownCodes.length > 0 && (
            <div className="text-[11px] text-muted-foreground">
              {unknownCodes.join(', ')} isn&apos;t in the airport database, so distance and stats will skip this flight.
              You can still save it.
            </div>
          )}
          {needsPick && (
            <div className="text-[11px] text-muted-foreground">
              Pick an airport from the suggestions, or type its 3-letter IATA or 4-letter ICAO code.
            </div>
          )}
          {indexState === 'failed' && (
            <div className="text-[11px] text-muted-foreground">
              Couldn&apos;t load the full airport database, so only {airportCount()} major airports are searchable right
              now. Reopen this tab to retry.
            </div>
          )}
          <div className="flex gap-2 justify-end">
            <Button type="button" size="sm" variant="ghost" onClick={() => setFormOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={!canSubmit}>
              Save flight
            </Button>
          </div>
        </form>
      )}

      {visible.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-border px-4 py-10 text-center text-sm text-muted-foreground">
          {trips.length === 0
            ? 'No flights logged yet. Add one to start building your flight log, stats and reminders.'
            : tab === 'upcoming'
              ? 'No upcoming flights.'
              : 'No past flights.'}
        </div>
      ) : (
        <ul className="space-y-2">
          {visible.map((t) => {
            const a = resolveAirport(t.from);
            const b = resolveAirport(t.to);
            const nm = tripDistanceNm(t);
            const dep = tripDepartureMs(t);
            const upcomingTrip = tab === 'upcoming';
            return (
              <li key={t.id} className="rounded-2xl border border-border bg-card p-3">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <Badge className="font-mono">{t.flightNo}</Badge>
                  <button
                    type="button"
                    className="font-display text-sm font-semibold text-foreground hover:underline cursor-pointer"
                    onClick={() => a && onFlyToPoint?.(a.lat, a.lon, 6)}
                    title={a ? `${a.name}, ${a.city}` : t.from}
                  >
                    {a?.iata || t.from}
                  </button>
                  <PlaneTakeoff className="w-3.5 h-3.5 text-muted-foreground" />
                  <button
                    type="button"
                    className="font-display text-sm font-semibold text-foreground hover:underline cursor-pointer"
                    onClick={() => b && onFlyToPoint?.(b.lat, b.lon, 6)}
                    title={b ? `${b.name}, ${b.city}` : t.to}
                  >
                    {b?.iata || t.to}
                  </button>
                  <span className="text-xs text-muted-foreground">
                    {formatDate(t.date)}
                    {t.depTime ? ` · ${t.depTime}` : ''}
                  </span>
                  <div className="flex-1" />
                  {upcomingTrip && t.depTime && dep > now && (
                    <Badge variant="outline">in {describeCountdown(dep - now)}</Badge>
                  )}
                  {t.reminderMin != null &&
                    (t.reminded ? (
                      <BellOff className="w-3.5 h-3.5 text-muted-foreground" aria-label="Reminder sent" />
                    ) : (
                      <Bell className="w-3.5 h-3.5 text-primary" aria-label="Reminder set" />
                    ))}
                </div>
                <div className="mt-1 text-[11px] text-muted-foreground flex flex-wrap gap-x-3">
                  {a && b && (
                    <span>
                      {a.city} → {b.city}
                    </span>
                  )}
                  {nm > 0 && <span>{Math.round(nm * NM_TO_KM).toLocaleString()} km</span>}
                  {t.aircraft && <span>{t.aircraft}</span>}
                  {t.seat && <span>Seat {t.seat}</span>}
                </div>
                {t.notes && <div className="mt-1 text-xs text-foreground/80">{t.notes}</div>}
                <div className="mt-2 flex gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => onTrackFlight(t.flightNo)}
                    title="Look this flight up in History"
                  >
                    <Radar className="w-3.5 h-3.5" />
                    Look up
                  </Button>
                  {upcomingTrip && t.depTime && (
                    <Button
                      size="sm"
                      variant="ghost"
                      title="Adds a calendar event with an alarm that works while SkyDeck is closed"
                      onClick={() => download(`${t.flightNo}-${t.date}.ics`, tripsToIcs([t]), 'text/calendar')}
                    >
                      <CalendarPlus className="w-3.5 h-3.5" />
                      Add to calendar
                    </Button>
                  )}
                  {a && b && onShowOnRadar && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        onFlyToPoint?.((a.lat + b.lat) / 2, (a.lon + b.lon) / 2, 3.5);
                        onShowOnRadar();
                      }}
                    >
                      <Route className="w-3.5 h-3.5" />
                      Show on map
                    </Button>
                  )}
                  <div className="flex-1" />
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`Delete ${t.flightNo}`}
                    onClick={() => commit(trips.filter((x) => x.id !== t.id))}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <p className="text-[11px] text-muted-foreground">
        Your flight log is stored only in this browser. In-app reminders and notifications fire while SkyDeck is open;
        for alerts that work when it&apos;s closed, add the flight to your calendar (.ics includes an alarm).
        {indexState === 'ready' && ` Airport database: ${airportCount().toLocaleString()} airports (OurAirports, public domain).`}
      </p>
    </div>
  );
}
