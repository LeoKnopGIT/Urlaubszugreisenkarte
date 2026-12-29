// Reine Funktionen: Geländeraster, Ortssuche, Zusammenfassen von Haltestellen.
const COUNTRIES = 'AD AL AT BA BE BG BY CH CZ DE DK EE ES FI FR GB GR HR HU IE IT LI LT LU LV MC MD ME MK MT NL NO PL PT RO RS SE SI SK SM TR UA VA XK'.split(' ');
export const EUROPE = new Set(COUNTRIES);

export function km(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180;
  const h = Math.sin((lat2 - lat1) * r / 2) ** 2 +
    Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin((lon2 - lon1) * r / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

export const fold = s => s.toLowerCase().replace(/ß/g, 'ss').normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// --- Gelände -------------------------------------------------------------
let T, grid, cells;

/** { sea: km zur Küste, mtn: km zum Gebirge, peak: höchster Punkt (m) im Umkreis von 15 km }; 255 = weit weg */
export function terrain(lat, lon) {
  const c = Math.floor((lon - T.west) / T.step), r = Math.floor((T.north - lat) / T.step);
  if (c < 0 || r < 0 || c >= T.cols || r >= T.rows) return { sea: 255, mtn: 255, peak: 0 };
  const i = r * T.cols + c;
  return { sea: grid[i], mtn: grid[cells + i], peak: grid[2 * cells + i] * 20 };
}

// --- Orte ----------------------------------------------------------------
export let places = [];
/** Suchschlüssel erst bei Bedarf: für alle Orte zusammen kostet das spürbar Zeit. */
const keysOf = p => p.keys ??= [...new Set([p.name, ...p.alt].map(fold))];
export const warmSearch = () => { places.forEach(keysOf); };
const placeGrid = new Map();
const cell = (a, b) => a * 10000 + b;

/** Muss einmal mit dem Inhalt von data/ aufgerufen werden. */
export function init(meta, raster, tsv) {
  T = meta; grid = raster; cells = T.cols * T.rows;
  places = tsv.split('\n').map(l => {
    const [name, country, lat, lon, pop, tz, alt] = l.split('\t');
    const p = { name, country, lat: +lat, lon: +lon, pop: +pop, tz, alt: alt ? alt.split('|') : [] };
    return p;
  });
  placeGrid.clear();
  for (const p of places) {
    const k = cell(Math.floor(p.lat * 10), Math.floor(p.lon * 10));
    placeGrid.has(k) ? placeGrid.get(k).push(p) : placeGrid.set(k, [p]);
  }
}

/** Der Ort, zu dem ein Bahnhof gehört: nah und möglichst groß. */
export function placeAt(lat, lon) {
  const r = Math.floor(lat * 10), c = Math.floor(lon * 10);
  let best = null, score = -Infinity;
  for (let i = r - 1; i <= r + 1; i++) for (let j = c - 2; j <= c + 2; j++) {
    for (const p of placeGrid.get(cell(i, j)) ?? []) {
      const d = km(lat, lon, p.lat, p.lon);
      if (d > 10) continue;
      const s = Math.log10(p.pop + 100) - d * 0.45;
      if (s > score) { score = s; best = p; }
    }
  }
  return best;
}

export function searchPlaces(q, limit = 6) {
  const f = fold(q);
  if (f.length < 2) return [];
  const exact = [], prefix = [];
  for (const p of places) { // nach Einwohnern sortiert
    if (keysOf(p).includes(f)) exact.push(p);
    else if (prefix.length < limit && keysOf(p).some(k => k.startsWith(f))) prefix.push(p);
  }
  // Ein exakt gleichnamiges Dorf soll die gemeinte Großstadt nicht verdrängen
  const weight = p => p.pop * (keysOf(p).includes(f) ? 20 : 1);
  return [...exact, ...prefix].sort((a, b) => weight(b) - weight(a)).slice(0, limit)
    .map(p => ({ name: [p.name, ...p.alt].find(n => fold(n) === f) ?? p.name, country: p.country, lat: p.lat, lon: p.lon, tz: p.tz }));
}

// --- Haltestellen --------------------------------------------------------
const FAST = ['HIGHSPEED_RAIL', 'LONG_DISTANCE', 'NIGHT_RAIL'];
const RAIL = [...FAST, 'REGIONAL_RAIL', 'REGIONAL_FAST_RAIL', 'SUBURBAN'];
export const isRail = m => !!m && RAIL.some(x => m.includes(x));
export const isFast = m => !!m && FAST.some(x => m.includes(x));

export function tidyName(s) {
  s = s.replace(/\s+/g, ' ').trim();
  if (s !== s.toUpperCase() || !/\p{L}{4}/u.test(s)) return s;
  return s.toLowerCase().replace(/(^|[\s\-(./'])(\p{L})/gu, (_, a, b) => a + b.toUpperCase());
}

/** Namen von Bahnsteigen, Hallen und Bushaltebuchten – als Bahnhofsname zweite Wahl */
export const isPart = n => /haltestelle|\bhall\b|gleis|\bquai\b|bstg|reisebüro|\bzob\b|\bbus|[\/,]/i.test(n);

/** Fasst Bahnsteige und Mehrfacheinträge verschiedener Fahrplanquellen zu Bahnhöfen zusammen. */
export function mergeStations(all) {
  // Namen wiederholen sich je Gleis und Quelle, daher nur einmal umformen
  const names = new Map();
  const tidy = raw => {
    let n = names.get(raw);
    if (!n) { const name = tidyName(raw); names.set(raw, n = { name, key: fold(name) }); }
    return n;
  };
  const rail = all.filter(x => isRail(x.place.modes))
    .sort((a, b) => (b.place.importance ?? 0) - (a.place.importance ?? 0));
  const buckets = new Map(), out = [];
  for (const { place, duration, k } of rail) {
    const { name, key } = tidy(place.name);
    const r = Math.floor(place.lat * 50), c = Math.floor(place.lon * 50);
    let hit = null;
    search: for (let i = r - 1; i <= r + 1; i++) for (let j = c - 1; j <= c + 1; j++) {
      for (const s of buckets.get(cell(i, j)) ?? []) {
        const d = km(place.lat, place.lon, s.lat, s.lon);
        if (d < 0.35 || (d < 1.5 && s.key === key)) { hit = s; break search; }
      }
    }
    if (hit) {
      if (duration < hit.min) { hit.min = duration; hit.k = k; }
      hit.fast ||= isFast(place.modes);
      if (isPart(hit.name) && !isPart(name)) hit.name = name;
      continue;
    }
    const s = { key, name, lat: place.lat, lon: place.lon, min: duration, k, fast: isFast(place.modes) };
    out.push(s);
    const b = cell(r, c);
    buckets.has(b) ? buckets.get(b).push(s) : buckets.set(b, [s]);
  }
  return out;
}

/** Kompakte Zeile für den Browser; Spalten siehe COLS. */
export const COLS = ['name', 'lat', 'lon', 'min', 'transfers', 'fast', 'sea', 'mtn', 'peak', 'place', 'pop', 'country'];
export function toRow(s) {
  const t = terrain(s.lat, s.lon), p = placeAt(s.lat, s.lon);
  // „Gare du Nord“ allein sagt wenig: bei Großstädten den Ort voranstellen
  const f = fold(s.name);
  const name = p?.pop >= 100000 && !keysOf(p).some(k => k.length > 3 && f.includes(k)) ? `${p.name}, ${s.name}` : s.name;
  return [name, +s.lat.toFixed(5), +s.lon.toFixed(5), s.min, Math.max(0, s.k - 1), s.fast ? 1 : 0,
    t.sea, t.mtn, t.peak, p?.name ?? '', p?.pop ?? 0, p?.country ?? ''];
}

/**
 * Liegt ein Termin hinter dem letzten Fahrplantag, liefert dies den spätesten
 * gleichen Wochentag, für den es Daten gibt. local: 'JJJJ-MM-TTThh:mm', last: 'JJJJ-MM-TT'
 */
export function typicalDay(local, last) {
  const day = Date.parse(local.slice(0, 10) + 'T00:00Z'), end = Date.parse(last + 'T00:00Z'), WEEK = 7 * 864e5;
  if (!(day > end)) return local;
  return new Date(day - Math.ceil((day - end) / WEEK) * WEEK).toISOString().slice(0, 10) + local.slice(10);
}
