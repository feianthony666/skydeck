import {ExternalLink, Scale, X} from 'lucide-react';
import React from 'react';
import {Badge} from './ui/badge';
import {Button} from './ui/button';
import {Card, CardContent, CardDescription, CardHeader, CardTitle} from './ui/card';
import {Separator} from './ui/separator';

interface CreditsAttributionsModalProps {
  open: boolean;
  onClose: () => void;
}

const ATTRIBUTION_ITEMS = [
  {
    name: 'FlightGear Project',
    badge: 'GPLv2',
    desc: '3D aircraft exterior and cockpit modeling conventions, aerodynamic silhouettes, and open-source flight simulation standards.',
    href: 'https://www.flightgear.org/',
  },
  {
    name: 'Flightradar24 / AirNav Radar / amvlab',
    badge: 'UI & Visual Inspiration',
    desc: 'Radar symbology, operator badge framing, and high-visibility golden-yellow & live-livery 3D aircraft rendering styles.',
    href: 'https://www.airnavradar.com/',
  },
  {
    name: 'OpenSky Network, adsb.lol & adsb.fi',
    badge: 'Live ADS-B Feeds',
    desc: 'Real-time ADS-B state vectors, ICAO24 hex registries, LADD/Military/PIA metadata, and emergency squawk alerts.',
    href: 'https://opensky-network.org/',
  },
  {
    name: 'ViewfinderPanoramas (Jonathan de Ferranti)',
    badge: 'SRTM3 DEM',
    desc: '3D terrain relief elevation grids powering continuous topographic shading underneath global airfields and flight paths.',
    href: 'http://www.viewfinderpanoramas.org/',
  },
  {
    name: 'Open-Meteo, NOAA AWC, RainViewer & LiveATC',
    badge: 'WX & ATC Audio',
    desc: 'Upper-air winds aloft, global cloud/precipitation tiles, SIGMET/AIRMET/PIREP hazards, volcanic alerts, and live ATC tower audio.',
    href: 'https://www.liveatc.net/',
  },
  {
    name: 'MapTiler, OpenStreetMap, Overpass & Cesium Ion',
    badge: 'Cartography & Airfields',
    desc: 'MapTiler Base Light/Dark GPU vector tiles, runway/taxiway/apron surfaces, hold-short markings, and optional 3D terminal/city buildings. Airport ground equipment is placed using OpenStreetMap data: (c) OpenStreetMap contributors, ODbL.',
    href: 'https://www.openstreetmap.org/copyright',
  },
  {
    name: 'OurAirports & timezonefinder',
    badge: 'Public Domain / MIT',
    desc: 'Worldwide airport names, codes and coordinates (OurAirports, public domain) with IANA time zones assigned by timezonefinder, powering the Trips flight log.',
    href: 'https://ourairports.com/data/',
  },
] as const;

const FLIGHTDECK_MODEL_CREDITS = [
  {
    title: 'Detailed Airbus A320 / A320neo exteriors',
    authors:
      'Josh Davidson, Jonathan Redpath, merspieler, Matthew Maring, Thorsten Herrmann, Semir Gebran and the credited FlightGear contributors.',
    source: 'https://github.com/legoboyvdlp/A320-family',
    license: 'GNU GPL version 2',
    licenseHref: 'https://www.gnu.org/licenses/old-licenses/gpl-2.0.html',
  },
  {
    title: 'Lightweight A320, A350, A380, B737 and B787 models',
    authors: 'Copyright (c) 2026 amvlab.',
    source: 'https://github.com/amvlab/aircraft-models',
    license: 'Creative Commons Attribution 4.0',
    licenseHref: 'https://creativecommons.org/licenses/by/4.0/',
  },
  {
    title: 'FlightGear worldwide traffic fleet (FGData)',
    authors: 'Ian (Yves) Tolosa, Brett Harrison, Innis Cunningham and other FlightGear contributors.',
    source: 'https://gitlab.com/flightgear/fgdata',
    license: 'GNU GPL version 2',
    licenseHref: 'https://www.gnu.org/licenses/old-licenses/gpl-2.0.html',
  },
  {
    title: 'FGAddon aircraft packages',
    authors:
      'Emmanuel Baranger and many other FlightGear contributors. CRJ700/900/1000 by Ryan Miller, Henning S. and Daniel Meissner: CC BY 4.0 and GNU GPL version 2 or later.',
    source: 'https://sourceforge.net/p/flightgear/fgaddon/',
    license: 'GNU GPL version 2 or 3, per package',
    licenseHref: 'https://www.gnu.org/licenses/old-licenses/gpl-2.0.html',
  },
] as const;

export const CreditsAttributionsModal: React.FC<CreditsAttributionsModalProps> = ({
  open,
  onClose,
}) => {
  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Credits, data sources, and legal attributions"
      className="fixed inset-0 z-[750] bg-black/65 flex items-center justify-center p-3 sm:p-6"
      onClick={onClose}
    >
      <Card
        className="w-[min(680px,100%)] max-h-[86dvh] bg-card border border-border rounded-2xl shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <CardHeader className="px-4 py-3 border-b border-border flex flex-row items-center justify-between gap-2 space-y-0">
          <div className="flex items-center gap-2 min-w-0">
            <Scale className="w-4 h-4 text-primary shrink-0" />
            <div className="min-w-0">
              <CardTitle className="text-sm font-semibold">Credits &amp; Data Attributions</CardTitle>
              <CardDescription className="text-xs">
                FlightDeck 3D aircraft credits, OpenStreetMap ground equipment, and aviation data sources
              </CardDescription>
            </div>
          </div>
          <Button
            size="icon"
            variant="ghost"
            onClick={onClose}
            aria-label="Close credits modal"
            className="h-8 w-8 shrink-0"
          >
            <X className="w-4 h-4" />
          </Button>
        </CardHeader>

        <CardContent className="p-4 overflow-y-auto overscroll-contain space-y-3 [scrollbar-width:thin]">
          <div className="space-y-2">
            {ATTRIBUTION_ITEMS.map((item) => (
              <div
                key={item.name}
                className="rounded-xl border border-border bg-background/70 p-3 space-y-1"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">{item.name}</span>
                  <Badge variant="outline" className="text-[10px] font-mono">
                    {item.badge}
                  </Badge>
                </div>
                <p className="text-[11.5px] text-muted-foreground leading-relaxed">{item.desc}</p>
                <a
                  href={item.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:underline"
                >
                  Source Reference
                  <ExternalLink className="w-3 h-3" />
                </a>
              </div>
            ))}
          </div>

          <Separator />

          <div className="rounded-xl border border-border bg-background/70 p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-foreground">
                FlightDeck aircraft model credits
              </span>
              <Badge variant="secondary" className="text-[10px] font-mono">
                Updated 3 December 2026
              </Badge>
            </div>
            <p className="text-[11px] text-muted-foreground leading-relaxed">
              A large part of FlightDeck&apos;s 3D aircraft is FlightDeck&apos;s own work. Some models
              come from open-source projects, credited below with their sources and licences.
            </p>
            <div className="space-y-2">
              {FLIGHTDECK_MODEL_CREDITS.map((m) => (
                <div key={m.title} className="rounded-lg border border-border/70 bg-card/60 p-2.5 space-y-1">
                  <div className="text-[11.5px] font-semibold text-foreground">{m.title}</div>
                  <p className="text-[11px] text-muted-foreground leading-relaxed">{m.authors}</p>
                  <div className="flex flex-wrap items-center gap-3 text-[10.5px]">
                    <a
                      href={m.source}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-primary hover:underline"
                    >
                      Source
                      <ExternalLink className="w-2.5 h-2.5" />
                    </a>
                    <a
                      href={m.licenseHref}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground hover:underline"
                    >
                      License: {m.license}
                    </a>
                  </div>
                </div>
              ))}
            </div>
            <div className="text-[11px] text-muted-foreground leading-relaxed space-y-1 pt-1">
              <p>
                <strong className="text-foreground">Airliners:</strong> Southwest 737-800 and 737-700
                (YV3399), 737 MAX 7/8/9/10 (REXO-77), A321neo (LemiCandy), Embraer
                E170/E175/E190/E195 (YV3399 and others), 777 (franck-vmd), 787-8/9/10 (IskenderWang
                and others), A350-900 (im_frustrated45 and others), A330-200/300 (Josh Davidson, J
                Maverick 16 and others), A380 (Muraleedharan and others), A220/CSeries (ACJZA and
                others), A300-600ST Beluga (Pierre Duval), 767-400ER (FGMEMBERS).
              </p>
              <p>
                <strong className="text-foreground">Business, utility and military aircraft:</strong>{' '}
                King Air 350, Gulfstream G550, Citation X, Beech V35, Cirrus SR22T, A400M, C-17
                (Adam Fothergill, Dave Austin), C-130, AH-64 Apache, C-32A/B, T-45, Metro (FGAddon
                and FGMEMBERS). <strong className="text-foreground">Helicopters:</strong> Bell 407,
                AS350, EC145 (FGUK), AW139, Bell 212, MD 500E (FGUK).
              </p>
              <p>
                Boeing VC-25A and 747-8: derived from the FGData 747 by Ian (Yves) Tolosa. Cessna
                182RG: derived from the FGAddon c182s. Both GNU GPL version 2.
              </p>
              <p>
                These models come with no warranty, as their licences state. For the source of the
                GPL models as used in FlightDeck, email jad@tryflightdeck.com.
              </p>
              <p>
                Airport ground equipment is placed using OpenStreetMap data: (c) OpenStreetMap
                contributors, ODbL,{' '}
                <a
                  href="https://www.openstreetmap.org/copyright"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-primary hover:underline"
                >
                  https://www.openstreetmap.org/copyright
                </a>
              </p>
            </div>
          </div>

          <Separator />

          <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 space-y-1">
            <div className="text-xs font-semibold text-foreground">
              Airline Trademark &amp; Operational Disclaimer
            </div>
            <p className="text-[11px] text-muted-foreground leading-relaxed">
              All airline names, ICAO/IATA designators, aircraft tail registrations, operator badges, and
              3D/2D livery schemes remain the trademarks and property of their respective carriers and
              airframe owners. SkyDeck is an independent aviation radar enthusiast and educational
              visualization tool not affiliated with or endorsed by any airline, ATC authority, or
              commercial tracker. Do not use for real-world navigation or separation.
            </p>
          </div>
        </CardContent>
      </Card>
    </div>
  );
};
