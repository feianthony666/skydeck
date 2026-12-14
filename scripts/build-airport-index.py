#!/usr/bin/env python3
"""Build public/data/airports-index.json from OurAirports (public domain).

Usage:
  curl -L -o /tmp/airports.csv https://raw.githubusercontent.com/davidmegginson/ourairports-data/main/airports.csv
  pip install timezonefinder
  python3 scripts/build-airport-index.py /tmp/airports.csv public/data/airports-index.json

Row format: [icao, iata, name, city, country(ISO-2), lat, lon, tz, rank]
rank: 3 = large airport, 2 = medium / scheduled service, 1 = other (used to sort search results)
"""
import csv, json, re, sys
from timezonefinder import TimezoneFinder

src, dst = sys.argv[1], sys.argv[2]
tf = TimezoneFinder()
rows = []
with open(src, newline='', encoding='utf-8') as f:
    for r in csv.DictReader(f):
        if r['type'] in ('closed', 'heliport', 'seaplane_base', 'balloonport'):
            continue
        iata = (r['iata_code'] or '').strip().upper()
        scheduled = r['scheduled_service'] == 'yes'
        if not (iata or scheduled or r['type'] == 'large_airport'):
            continue
        icao = (r['icao_code'] or r['gps_code'] or r['ident'] or '').strip().upper()
        if not re.fullmatch(r'[A-Z0-9]{4}', icao):
            continue
        lat, lon = float(r['latitude_deg']), float(r['longitude_deg'])
        tz = tf.timezone_at(lat=lat, lng=lon) or ''
        rank = 3 if r['type'] == 'large_airport' else 2 if (r['type'] == 'medium_airport' or scheduled) else 1
        rows.append([icao, iata, r['name'].strip(), (r['municipality'] or '').strip(),
                     r['iso_country'], round(lat, 4), round(lon, 4), tz, rank])
rows.sort(key=lambda x: x[0])
with open(dst, 'w', encoding='utf-8') as f:
    json.dump(rows, f, ensure_ascii=False, separators=(',', ':'))
print(len(rows), 'airports')
