import {BellRing, X} from 'lucide-react';
import React, {useCallback, useEffect, useState} from 'react';
import {
  describeCountdown,
  loadTrips,
  saveTrips,
  tripDepartureMs,
  type TripRecord,
} from '../services/tripStore';

export const TRIPS_CHANGED_EVENT = 'skydeck-trips-changed';

interface DueReminder {
  id: string;
  title: string;
  body: string;
}

interface TripReminderToastsProps {
  onOpenTrips: () => void;
}

/**
 * Lives at app level (tiny, not lazy-loaded) so trip reminders keep working
 * while the user is on the radar. Checks every 30s and when trips change.
 */
export function TripReminderToasts({onOpenTrips}: TripReminderToastsProps) {
  const [due, setDue] = useState<DueReminder[]>([]);

  const check = useCallback(() => {
    const trips = loadTrips();
    const now = Date.now();
    const fired: TripRecord[] = [];
    for (const t of trips) {
      if (t.reminderMin == null || t.reminded) continue;
      const dep = tripDepartureMs(t);
      const remindAt = dep - t.reminderMin * 60_000;
      // Fire once inside the window; ignore trips that departed more than 2h ago.
      if (now >= remindAt && now < dep + 2 * 3600_000) fired.push(t);
    }
    if (!fired.length) return;

    const updated = trips.map((t) => (fired.some((f) => f.id === t.id) ? {...t, reminded: true} : t));
    saveTrips(updated);

    const items: DueReminder[] = fired.map((t) => {
      const dep = tripDepartureMs(t);
      const when = dep > now ? `departs in ${describeCountdown(dep - now)}` : 'is departing now';
      return {
        id: t.id,
        title: `${t.flightNo} · ${t.from} → ${t.to}`,
        body: `Your flight ${when}.`,
      };
    });
    setDue((prev) => [...prev, ...items]);

    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      for (const item of items) {
        try {
          new Notification(item.title, {body: item.body, icon: './icon.svg', tag: `skydeck-trip-${item.id}`});
        } catch {
          // Some mobile browsers only allow notifications via service workers.
        }
      }
    }
    window.dispatchEvent(new Event(TRIPS_CHANGED_EVENT));
  }, []);

  useEffect(() => {
    check();
    const id = window.setInterval(check, 30_000);
    window.addEventListener(TRIPS_CHANGED_EVENT, check);
    return () => {
      window.clearInterval(id);
      window.removeEventListener(TRIPS_CHANGED_EVENT, check);
    };
  }, [check]);

  if (!due.length) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed top-3 left-1/2 -translate-x-1/2 z-[700] w-[min(92vw,380px)] space-y-2"
    >
      {due.map((item) => (
        <div
          key={item.id}
          className="flex items-start gap-3 rounded-2xl border border-border bg-card/96 backdrop-blur-md p-3 shadow-2xl"
        >
          <BellRing className="w-4 h-4 mt-0.5 text-primary shrink-0" />
          <button
            type="button"
            onClick={() => {
              setDue((prev) => prev.filter((d) => d.id !== item.id));
              onOpenTrips();
            }}
            className="flex-1 min-w-0 text-left cursor-pointer"
          >
            <div className="text-xs font-semibold text-foreground truncate">{item.title}</div>
            <div className="text-[11px] text-muted-foreground">{item.body}</div>
          </button>
          <button
            type="button"
            aria-label="Dismiss reminder"
            onClick={() => setDue((prev) => prev.filter((d) => d.id !== item.id))}
            className="text-muted-foreground hover:text-foreground cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      ))}
    </div>
  );
}
