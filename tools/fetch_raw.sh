#!/usr/bin/env bash
# Lädt die Rohdaten für build_geo.py (~80 MB) in den angegebenen Ordner.
set -euo pipefail
raw=${1:?Zielordner angeben}; mkdir -p "$raw"/{t,gn,ne}
python3 - "$raw" <<'P' > "$raw/tiles.txt"
import math, sys
z = 7; n = 2**z
X = lambda l: int((l + 180) / 360 * n)
Y = lambda a: int((1 - math.asinh(math.tan(math.radians(a))) / math.pi) / 2 * n)
for x in range(X(-12), X(43) + 1):
    for y in range(Y(72), Y(33.5) + 1):
        print(f'url = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"\noutput = "{sys.argv[1]}/t/{x}_{y}.png"')
P
curl -sS --fail --retry 3 -Z --parallel-max 16 -K "$raw/tiles.txt"
curl -sS --fail -o "$raw/gn/c.zip" https://download.geonames.org/export/dump/cities1000.zip
unzip -qo "$raw/gn/c.zip" -d "$raw/gn"
ne=https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson
curl -sSL --fail -o "$raw/ne/coast.json" "$ne/ne_10m_coastline.geojson"
curl -sSL --fail -o "$raw/ne/land.json" "$ne/ne_10m_land.geojson"
