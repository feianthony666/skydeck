import {
  AlertTriangle,
  CloudFog,
  CloudLightning,
  ExternalLink,
  Flame,
  LocateFixed,
  Radar,
  ShieldAlert,
  X,
} from 'lucide-react';
import React, {useEffect} from 'react';
import type {SelectedMapRegion} from '../types/aviation';

interface RegionDetailPopoutProps {
  region: SelectedMapRegion | null;
  rightPanelOpen: boolean;
  onClose: () => void;
  onZoomToRegion?: (lat: number, lon: number, zoom?: number) => void;
}

function formatUtcWindow(isoOrRaw?: string): string {
  if (!isoOrRaw) return '';
  const ts = Date.parse(isoOrRaw);
  if (Number.isFinite(ts)) {
    return new Date(ts).toISOString().replace('T', ' ').slice(0, 16) + 'Z';
  }
  return isoOrRaw;
}

export const RegionDetailPopout: React.FC<RegionDetailPopoutProps> = ({
  region,
  rightPanelOpen,
  onClose,
  onZoomToRegion,
}) => {
  useEffect(() => {
    if (!region) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [region, onClose]);

  if (!region) return null;

  const kindMeta = (() => {
    switch (region.kind) {
      case 'tfr':
        return {
          icon: ShieldAlert,
          pillCls: 'bg-red-600/15 text-red-700 dark:text-red-300 border-red-500/35',
          iconCls: 'text-red-500',
          zoom: 8,
        };
      case 'volcano':
        return {
          icon: Flame,
          pillCls: 'bg-orange-600/15 text-orange-700 dark:text-orange-300 border-orange-500/35',
          iconCls: 'text-orange-500',
          zoom: 7.5,
        };
      case 'sigmet':
        return {
          icon: CloudLightning,
          pillCls: 'bg-amber-600/15 text-amber-700 dark:text-amber-300 border-amber-500/35',
          iconCls: 'text-amber-500',
          zoom: 6.5,
        };
      case 'disruption':
        return {
          icon: AlertTriangle,
          pillCls: 'bg-rose-600/15 text-rose-700 dark:text-rose-300 border-rose-500/35',
          iconCls: 'text-rose-500',
          zoom: 10.5,
        };
      case 'fog':
        return {
          icon: CloudFog,
          pillCls: 'bg-slate-600/15 text-slate-700 dark:text-slate-300 border-slate-500/35',
          iconCls: 'text-slate-400',
          zoom: 8,
        };
      case 'sigwx':
        return {
          icon: CloudLightning,
          pillCls: 'bg-fuchsia-600/15 text-fuchsia-700 dark:text-fuchsia-300 border-fuchsia-500/35',
          iconCls: 'text-fuchsia-500',
          zoom: 6.5,
        };
      case 'atc':
      default:
        return {
          icon: Radar,
          pillCls: 'bg-slate-600/15 text-slate-700 dark:text-slate-300 border-slate-500/35',
          iconCls: 'text-sky-500',
          zoom: 5.5,
        };
    }
  })();

  const Icon = kindMeta.icon;
  const severityTone =
    region.severity === 'EXT' || region.severity === 'HIGH'
      ? 'bg-red-600 text-white border-red-700'
      : region.severity === 'MOD'
        ? 'bg-amber-500 text-slate-950 border-amber-600'
        : region.severity === 'LOW'
          ? 'bg-sky-600 text-white border-sky-700'
          : 'bg-secondary text-secondary-foreground border-border';

  const validStart = formatUtcWindow(region.validFrom);
  const validEnd = formatUtcWindow(region.validTo);

  return (
    <aside
      data-no-map-wheel
      role="dialog"
      aria-label={`${region.categoryLabel} details: ${region.title}`}
      className={`fixed z-[550] w-[min(372px,calc(100vw-24px))] rounded-2xl border border-border bg-card text-card-foreground shadow-2xl overflow-hidden transition-[left,right,bottom] duration-200 ${
        rightPanelOpen
          ? 'bottom-20 left-3 sm:top-14 sm:bottom-auto sm:left-[444px]'
          : 'bottom-20 left-3 sm:top-14 sm:bottom-auto sm:right-14 sm:left-auto'
      }`}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-2 px-3.5 py-2.5 border-b border-border bg-muted/40">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider border ${kindMeta.pillCls}`}
            >
              <Icon className={`w-3 h-3 ${kindMeta.iconCls}`} />
              {region.categoryLabel}
            </span>
            <span
              className={`inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider border ${severityTone}`}
            >
              {region.badgeText || region.severity}
            </span>
          </div>
          <h2 className="text-sm font-bold text-foreground leading-snug break-words">
            {region.title}
          </h2>
          {region.subtitle && (
            <p className="text-[11px] font-medium text-muted-foreground leading-snug">
              {region.subtitle}
            </p>
          )}
        </div>

        <button
          type="button"
          onClick={onClose}
          aria-label="Close region details"
          className="inline-flex items-center justify-center w-7 h-7 rounded-lg border border-border bg-background text-muted-foreground hover:text-foreground hover:bg-muted transition-colors shrink-0 cursor-pointer"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Body */}
      <div className="p-3.5 space-y-2.5 max-h-[52vh] overflow-y-auto text-xs">
        <div className="grid grid-cols-2 gap-1.5 rounded-xl border border-border bg-muted/25 p-2.5">
          {region.altitudeText && (
            <div>
              <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                Altitude Band
              </div>
              <div className="font-mono text-[11px] font-semibold text-foreground">
                {region.altitudeText}
              </div>
            </div>
          )}
          <div>
            <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              Coordinates
            </div>
            <div className="font-mono text-[11px] font-semibold text-foreground tabular-nums">
              {region.centerLat.toFixed(2)}°, {region.centerLon.toFixed(2)}°
            </div>
          </div>
          {(validStart || validEnd) && (
            <div className="col-span-2">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                Effective / Expiration
              </div>
              <div className="font-mono text-[11px] text-foreground">
                {validStart || 'Active'}
                {validEnd ? ` → ${validEnd}` : ''}
              </div>
            </div>
          )}
          {region.source && (
            <div className="col-span-2">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                Authority / Source
              </div>
              <div className="text-[11px] font-medium text-foreground">{region.source}</div>
            </div>
          )}
        </div>

        {region.metadata && region.metadata.length > 0 && (
          <div className="grid grid-cols-2 gap-1.5">
            {region.metadata.map((item) => (
              <div
                key={item.label}
                className="rounded-lg border border-border bg-background/70 px-2.5 py-1.5"
              >
                <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
                  {item.label}
                </div>
                <div className="font-mono text-[11px] font-semibold text-foreground truncate" title={item.value}>
                  {item.value}
                </div>
              </div>
            ))}
          </div>
        )}

        {region.rawText && (
          <pre className="whitespace-pre-wrap break-words rounded-xl border border-border bg-muted/30 p-2.5 font-mono text-[10.5px] leading-relaxed text-foreground max-h-40 overflow-y-auto">
            {region.rawText}
          </pre>
        )}

        <div className="flex items-center justify-between gap-2 pt-1">
          {onZoomToRegion && (
            <button
              type="button"
              onClick={() =>
                onZoomToRegion(region.centerLat, region.centerLon, region.zoomTarget ?? kindMeta.zoom)
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-secondary px-2.5 py-1.5 text-[11px] font-semibold text-secondary-foreground hover:bg-accent transition-colors cursor-pointer"
            >
              <LocateFixed className="w-3.5 h-3.5" />
              Focus Region
            </button>
          )}
          {region.externalUrl && (
            <a
              href={region.externalUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-lg border border-border bg-background px-2.5 py-1.5 text-[11px] font-semibold text-primary hover:bg-muted transition-colors ml-auto"
            >
              Official Bulletin
              <ExternalLink className="w-3 h-3" />
            </a>
          )}
        </div>
      </div>
    </aside>
  );
};
