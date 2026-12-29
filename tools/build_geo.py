# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy", "scipy", "pillow"]
# ///
"""Erzeugt terrain.bin.gz, terrain.json und places.tsv.gz in docs/data/.

Aufruf: uv run tools/build_geo.py <rohdaten-ordner>   (vorher tools/fetch_raw.sh)

Raster: je Zelle 3 Bytes = km zur Küste, km zum Gebirge, höchster Punkt im
15-km-Umkreis / 20 m. Gebirge = mindestens 700 m Höhenunterschied im
5-km-Umkreis und Gipfel ab 1000 m.
"""
import csv, gzip, json, math, sys
from pathlib import Path
import numpy as np
from PIL import Image, ImageDraw
from scipy.ndimage import distance_transform_edt, maximum_filter, minimum_filter, rank_filter
from scipy.spatial import cKDTree

raw = Path(sys.argv[1])
out = Path(__file__).resolve().parent.parent / "docs" / "data"
out.mkdir(exist_ok=True)
W, E, S, N, STEP = -11.0, 42.0, 34.0, 71.5, 0.025
Z = 7
COUNTRIES = set("AD AL AT BA BE BG BY CH CZ DE DK EE ES FI FR GB GR HR HU IE IT LI LT LU LV MC MD ME MK MT NL NO PL PT RO RS SE SI SK SM TR UA VA XK".split())

# --- Höhenmodell zusammensetzen ---
tiles = {tuple(map(int, p.stem.split("_"))): p for p in (raw / "t").glob("*.png")}
x0, y0 = min(t[0] for t in tiles), min(t[1] for t in tiles)
x1, y1 = max(t[0] for t in tiles), max(t[1] for t in tiles)
dem = np.zeros(((y1 - y0 + 1) * 256, (x1 - x0 + 1) * 256), np.float32)
for (x, y), p in tiles.items():
    a = np.asarray(Image.open(p).convert("RGB"), np.float32)
    dem[(y - y0) * 256:(y - y0 + 1) * 256, (x - x0) * 256:(x - x0 + 1) * 256] = a[..., 0] * 256 + a[..., 1] + a[..., 2] / 256 - 32768
dem = np.maximum(dem, 0)
# Einzelne Ausreißer-Pixel (z. B. 1700 m in der Po-Ebene) auf Nachbarniveau setzen
third = rank_filter(dem, -3, size=3)
dem = np.where(dem - third > 500, third, dem)
rowlat = np.degrees(np.arctan(np.sinh(math.pi * (1 - 2 * (y0 + (np.arange(dem.shape[0]) + .5) / 256) / 2**Z))))

def window(fn, km):
    """Fensterfilter mit breitengradabhängiger Pixelgröße (in Streifen)."""
    res = np.empty_like(dem)
    for r in range(0, dem.shape[0], 128):
        px = 40075 * math.cos(math.radians(rowlat[min(r + 64, len(rowlat) - 1)])) / 2**Z / 256
        n = max(1, round(km / px))
        lo, hi = max(0, r - n), min(dem.shape[0], r + 128 + n)
        res[r:r + 128] = fn(dem[lo:hi], size=2 * n + 1)[r - lo:r - lo + 128]
    return res

near_max = window(maximum_filter, 5)
mountain = (near_max - window(minimum_filter, 5) >= 700) & (near_max >= 1000)
peak = window(maximum_filter, 15)

# --- Zielraster ---
lons = np.arange(W + STEP / 2, E, STEP)
lats = np.arange(N - STEP / 2, S, -STEP)
def xyz(lat, lon):
    la, lo = np.radians(lat), np.radians(lon)
    return np.stack([np.cos(la) * np.cos(lo), np.cos(la) * np.sin(lo), np.sin(la)], -1) * 6371
glat, glon = np.meshgrid(lats, lons, indexing="ij")
grid = xyz(glat.ravel(), glon.ravel())

pts = []
for f in json.load(open(raw / "ne/coast.json"))["features"]:
    g = f["geometry"]
    for line in ([g["coordinates"]] if g["type"] == "LineString" else g["coordinates"]):
        for a, b in zip(line, line[1:]):
            if not (W - 4 < a[0] < E + 4 and S - 4 < a[1] < N + 3):
                continue
            n = max(1, int(math.hypot(a[0] - b[0], a[1] - b[1]) / .01))
            pts += [(a[1] + (b[1] - a[1]) * i / n, a[0] + (b[0] - a[0]) * i / n) for i in range(n)]
pts = np.array(pts)

# Flussmündungen und schmale Förden zählen nicht als Meer: Küstenpunkte behalten,
# in deren 5-km-Umkreis Wasser liegt, das mindestens 2 km vom Land entfernt ist.
R, L0, A0 = 0.01, W - 4, N + 3
size = (round((E + 4 - L0) / R), round((A0 - (S - 4)) / R))
img = Image.new("1", size)
draw = ImageDraw.Draw(img)
for f in json.load(open(raw / "ne/land.json"))["features"]:
    g = f["geometry"]
    for poly in ([g["coordinates"]] if g["type"] == "Polygon" else g["coordinates"]):
        for i, ring in enumerate(poly):
            if len(ring) > 2:
                draw.polygon([((p[0] - L0) / R, (A0 - p[1]) / R) for p in ring], fill=int(i == 0))
water = ~np.asarray(img)
opened = []
for r in range(0, size[1], 100):  # streifenweise, damit die Pixelbreite in km stimmt
    lo, hi = max(0, r - 10), min(size[1], r + 110)
    lat = A0 - (r + 50) * R
    d = distance_transform_edt(water[lo:hi], sampling=(R * 111.2, R * 111.2 * math.cos(math.radians(lat))))
    yy, xx = np.nonzero(d[r - lo:r - lo + 100] >= 2)
    near = (d[r - lo:r - lo + 100][yy, xx] < 4)  # nur der küstennahe Rand wird gebraucht
    opened.append(np.stack([A0 - (yy[near] + r + .5) * R, L0 + (xx[near] + .5) * R], 1))
opened = np.concatenate(opened)
keep = cKDTree(xyz(opened[:, 0], opened[:, 1])).query(xyz(pts[:, 0], pts[:, 1]), workers=-1, distance_upper_bound=5)[0] < 5
pts = pts[keep]
sea = cKDTree(xyz(pts[:, 0], pts[:, 1])).query(grid, workers=-1, distance_upper_bound=256)[0]

my, mx = np.nonzero(mountain[::2, ::2])
mlat, mlon = rowlat[my * 2], (x0 + (mx * 2 + .5) / 256) / 2**Z * 360 - 180
mtn = cKDTree(xyz(mlat, mlon)).query(grid, workers=-1, distance_upper_bound=256)[0]

px = np.clip((((lons + 180) / 360 * 2**Z - x0) * 256).astype(int), 0, dem.shape[1] - 1)
py = np.clip((((1 - np.arcsinh(np.tan(np.radians(lats))) / math.pi) / 2 * 2**Z - y0) * 256).astype(int), 0, dem.shape[0] - 1)
pk = peak[np.ix_(py, px)].ravel()
u8 = lambda a: np.clip(np.round(np.nan_to_num(a, posinf=255)), 0, 255).astype(np.uint8)
buf = np.stack([u8(sea), u8(mtn), u8(pk / 20)], 0).tobytes()
(out / "terrain.bin.gz").write_bytes(gzip.compress(buf, 9, mtime=0))
(out / "terrain.json").write_text(json.dumps(dict(west=W, north=N, step=STEP, cols=len(lons), rows=len(lats))))

# --- Orte (GeoNames) ---
rows = []
csv.field_size_limit(10**9)
for r in csv.reader(open(raw / "gn/cities1000.txt", encoding="utf8"), delimiter="\t", quoting=csv.QUOTE_NONE):
    lat, lon, pop = float(r[4]), float(r[5]), int(r[14] or 0)
    # PPLX = Stadtteil: würde sonst die eigentliche Stadt verdrängen
    if r[8] in COUNTRIES and W < lon < E and S < lat < N and r[7] not in ("PPLX", "PPLH", "PPLQ"):
        alt = [a for a in dict.fromkeys(r[3].split(",")) if a and len(a) < 30 and ord(max(a)) < 0x250] if pop >= 5000 else []
        rows.append((pop, "\t".join([r[1], r[8], f"{lat:.4f}", f"{lon:.4f}", str(pop), r[17], "|".join(alt)])))
rows.sort(key=lambda t: -t[0])
(out / "places.tsv.gz").write_bytes(gzip.compress("\n".join(r for _, r in rows).encode(), 9, mtime=0))
print(len(lats), "x", len(lons), "Zellen,", len(rows), "Orte, Gebirgsanteil", round(float(mountain.mean()), 3))
