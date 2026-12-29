import * as maplibregl from './vendor/maplibre-gl.mjs';
import { typicalDay } from './lib.js';
maplibregl.setWorkerUrl(new URL('./vendor/maplibre-gl-worker.mjs', import.meta.url).href);

const $ = id => document.getElementById(id);
const COLORS = ['#3b1a6e', '#7d2482', '#c23b6b', '#e0653f', '#f0a53a'];
const BUCKETS = [6, 8, 10, 12, 16, 24]; // so viele Stunden werden auf einmal geladen
const NEAR = { sea: 5, mtn: 5, both: 15 }; // km, bis zu denen ein Bahnhof als „am Meer“ / „in den Bergen“ gilt; both: Berge, wenn beides gesucht ist
const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
const region = new Intl.DisplayNames(['de'], { type: 'region' });
const nf = new Intl.NumberFormat('de-DE');

const state = { origin: null, limit: 5, chips: new Set(), sort: 'far', stations: [], ranked: [], loaded: 0, depart: '' };

// --- Hilfen ---------------------------------------------------------------
function el(tag, props = {}, ...kids) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter(k => k != null && k !== ''));
  return e;
}
const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
const waiting = new Map();
let nextId = 0;
worker.onmessage = ({ data }) => { waiting.get(data.id)?.(data); waiting.delete(data.id); };
worker.onerror = () => { for (const f of waiting.values()) f({ error: 'Die App konnte nicht starten. Bitte einen aktuellen Browser verwenden und neu laden.' }); waiting.clear(); };
/** Fragt den Worker; siehe routes in worker.js */
function ask(route, params, signal) {
  return new Promise((ok, fail) => {
    const id = nextId++, stop = () => { worker.postMessage({ id, abort: true }); waiting.delete(id); fail(new DOMException('', 'AbortError')); };
    waiting.set(id, m => { signal?.removeEventListener('abort', stop); 'error' in m ? fail(new Error(m.error)) : ok(m.value); });
    signal?.addEventListener('abort', stop, { once: true });
    worker.postMessage({ id, route, params });
  });
}
const mtnMax = () => state.chips.has('sea') ? NEAR.both : NEAR.mtn;
const dur = m => m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`;
const hours = h => `${nf.format(h)} h`;
const color = min => COLORS[Math.min(4, Math.floor(min / (state.limit * 60) * 5))];
const changes = n => n === 0 ? 'direkt' : n === 1 ? '1 Umstieg' : `${n} Umstiege`;
const clock = (iso, tz) => new Date(iso).toLocaleTimeString('de-DE', { timeZone: tz, hour: '2-digit', minute: '2-digit' });
function km(a, b) {
  const r = Math.PI / 180, h = Math.sin((b.lat - a.lat) * r / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin((b.lon - a.lon) * r / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
/** Ortszeit am Startbahnhof → UTC */
function toUTC(local, tz) {
  const want = Date.parse(local + 'Z');
  const offset = t => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(t).map(x => [x.type, +x.value]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - t;
  };
  let t = want - offset(want);
  t = want - offset(t);
  return new Date(t).toISOString();
}
const query = extra => ({
  lat: state.origin.lat, lon: state.origin.lon, time: toUTC(state.depart, state.origin.tz ?? 'Europe/Berlin'),
  modes: $('modes').value, transfers: $('transfers').value, ...extra,
});

// --- Karte ----------------------------------------------------------------
const map = new maplibregl.Map({
  container: 'map', style: 'https://tiles.openfreemap.org/styles/positron', center: [9, 49.5], zoom: 4.6,
  minZoom: 3, maxZoom: 15, dragRotate: false, pitchWithRotate: false,
  attributionControl: { compact: false },
});
map.touchZoomRotate.disableRotation();
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
map.addControl(new maplibregl.ScaleControl(), 'bottom-right');
const originMarker = new maplibregl.Marker({ element: el('div', { className: 'origin' }) });
const empty = { type: 'FeatureCollection', features: [] };
const mapReady = new Promise(ok => map.once('style.load', ok)).then(() => {
  map.addSource('stations', { type: 'geojson', data: empty });
  map.addSource('route', { type: 'geojson', data: empty });
  for (const l of map.getStyle().layers) // deutsche Ortsnamen
    if (l.type === 'symbol' && /name/.test(JSON.stringify(l.layout?.['text-field'])))
      map.setLayoutProperty(l.id, 'text-field', ['coalesce', ['get', 'name:de'], ['get', 'name:latin'], ['get', 'name']]);
  const label = map.getStyle().layers.find(l => l.type === 'symbol')?.id;
  const radius = k => ['interpolate', ['linear'], ['zoom'], 4, ['case', ['==', ['get', 'fast'], 1], 2.6 * k, 1.5 * k], 8, ['case', ['==', ['get', 'fast'], 1], 6 * k, 4 * k], 13, 10 * k];
  map.addLayer({ id: 'dim', type: 'circle', source: 'stations', paint: { 'circle-radius': radius(.8), 'circle-color': '#a9a5b5', 'circle-opacity': .45 } }, label);
  map.addLayer({ id: 'dots', type: 'circle', source: 'stations', layout: { 'circle-sort-key': ['get', 'fast'] }, paint: { 'circle-radius': radius(1), 'circle-stroke-color': '#fff', 'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 5, 0, 8, 1] } }, label);
  map.addLayer({ id: 'route-case', type: 'line', source: 'route', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#fff', 'line-width': 7 } });
  map.addLayer({ id: 'route', type: 'line', source: 'route', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#1d1a2b', 'line-width': 3.5 } });
  map.on('mousemove', 'dots', e => {
    const s = state.stations[e.features[0].id];
    if (!s) return;
    map.getCanvas().style.cursor = 'pointer';
    const tip = $('tip');
    tip.textContent = `${s.name}: ${dur(s.min)}, ${changes(s.transfers)}`;
    tip.hidden = false;
    tip.style.left = Math.min(e.originalEvent.clientX + 14, innerWidth - tip.offsetWidth - 8) + 'px';
    tip.style.top = Math.max(8, e.originalEvent.clientY - 40) + 'px';
  });
  map.on('mouseleave', 'dots', () => { map.getCanvas().style.cursor = ''; $('tip').hidden = true; });
  map.on('click', e => {
    const box = [[e.point.x - 6, e.point.y - 6], [e.point.x + 6, e.point.y + 6]];
    const hits = map.queryRenderedFeatures(box, { layers: ['dots'] }).map(f => state.stations[f.id]).filter(Boolean);
    const at = s => { const p = map.project([s.lon, s.lat]); return Math.hypot(p.x - e.point.x, p.y - e.point.y); };
    hits.sort((a, b) => at(a) - at(b));
    if (hits[0]) openDetail(hits[0]);
  });
});
map.on('error', e => console.warn('Karte:', e.error?.message));

function paintMap() {
  mapReady.then(() => {
    const lim = state.limit * 60, step = lim / 5, within = ['<=', ['get', 'min'], lim];
    const f = ['all', within];
    if (state.chips.has('sea')) f.push(['<=', ['get', 'sea'], NEAR.sea]);
    if (state.chips.has('mtn')) f.push(['<=', ['get', 'mtn'], mtnMax()]);
    if (state.chips.has('city')) f.push(['>=', ['get', 'pop'], 100000]);
    map.setFilter('dots', f);
    map.setFilter('dim', within);
    map.setLayoutProperty('dim', 'visibility', state.chips.size ? 'visible' : 'none');
    map.setPaintProperty('dots', 'circle-color', ['step', ['get', 'min'], COLORS[0], ...COLORS.slice(1).flatMap((c, i) => [step * (i + 1), c])]);
  });
}
const matches = s => s.min <= state.limit * 60 && (!state.chips.has('sea') || s.sea <= NEAR.sea) &&
  (!state.chips.has('mtn') || s.mtn <= mtnMax()) && (!state.chips.has('city') || s.pop >= 100000);

function fit(points, max = 9) {
  if (!points.length) return;
  const b = new maplibregl.LngLatBounds();
  for (const p of points) b.extend(p);
  map.fitBounds(b, { padding: Math.min(60, innerWidth / 10), maxZoom: max, animate: !still });
}

// --- Laden ----------------------------------------------------------------
let loading, requested = 0;
const showDay = (local, opt) => new Date(local.slice(0, 10) + 'T12:00Z').toLocaleDateString('de-DE', { timeZone: 'UTC', ...opt });
/** Setzt state.depart; hinter dem Fahrplanende auf einen vergleichbaren Tag, mit Hinweis. */
async function chooseDay(signal) {
  const wish = $('when').value;
  let depart = wish;
  if (Date.parse(wish) > Date.now() + 40 * 864e5) { // so weit reicht der Fahrplan immer
    const last = await ask('horizon', {}, signal).catch(e => { if (e.name === 'AbortError') throw e; });
    if (last) depart = typicalDay(wish, last);
  }
  state.depart = depart;
  $('notice').hidden = depart === wish;
  if (depart !== wish) $('notice').textContent = `Für den ${showDay(wish, { day: 'numeric', month: 'long', year: 'numeric' })} gibt es noch keinen Fahrplan. Gezeigt wird ein typischer ${showDay(depart, { weekday: 'long' })} (${showDay(depart, { day: 'numeric', month: 'long' })}). Züge und Zeiten können noch abweichen.`;
}
/** grow: gleiche Suche, nur mehr Reisezeit. Die bisherigen Ziele bleiben dabei gültig und sichtbar. */
async function load(refit = true, grow = false) {
  if (!state.origin || !$('when').value) return;
  loading?.abort();
  const ctl = loading = new AbortController();
  const bucket = requested = BUCKETS.find(b => b >= state.limit);
  document.body.classList.add('loading');
  const wait = text => { if (!grow) message(text); };
  if (!grow) {
    state.loaded = 0;
    closeDetail();
    document.body.classList.add('busy');
    $('list').replaceChildren(...Array.from({ length: 6 }, () => el('li', { className: 'ghost' }, el('i'), el('i'))));
    wait('Fahrpläne werden durchsucht …');
    originMarker.setLngLat([state.origin.lon, state.origin.lat]).addTo(map);
  }
  const slow = setTimeout(() => wait('Der Fahrplandienst antwortet gerade langsam. Lange Reisezeiten können bis zu einer Minute dauern …'), 6000);
  try {
    if (!grow) await chooseDay(ctl.signal);
    const { cols, rows } = await ask('reach', query({ max: bucket * 60 }), ctl.signal);
    if (ctl.signal.aborted) return;
    state.stations = rows.map((r, id) => {
      const s = { id };
      cols.forEach((c, i) => { s[c] = r[i]; });
      s.km = km(state.origin, s);
      s.kmLon = 111.2 * Math.cos(s.lat * Math.PI / 180);
      return s;
    });
    state.ranked = state.stations.map(s => [weight(s), s]).sort((a, b) => b[0] - a[0]).map(x => x[1]);
    state.loaded = bucket;
    clearTimeout(slow);
    document.body.classList.remove('busy');
    refresh(); // die Liste muss nicht auf das Kartenbild warten
    const stations = state.stations;
    await mapReady;
    if (stations !== state.stations) return;
    map.getSource('stations').setData({ type: 'FeatureCollection', features: stations.map(s => ({
      type: 'Feature', id: s.id, geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
      properties: { min: s.min, fast: s.fast, sea: s.sea, mtn: s.mtn, pop: s.pop },
    })) });
    if (refit && $('detail').hidden) fit(stations.filter(s => s.min <= state.limit * 60).map(s => [s.lon, s.lat]));
  } catch (e) {
    if (e.name === 'AbortError' || ctl.signal.aborted) return;
    if (!grow) {
      state.stations = []; state.ranked = []; state.loaded = 0;
      mapReady.then(() => map.getSource('stations').setData(empty));
      $('list').replaceChildren();
    }
    requested = state.loaded;
    message(e.message, true);
  } finally {
    clearTimeout(slow);
    if (loading === ctl) document.body.classList.remove('busy', 'loading');
  }
}
function message(text, error = false) { $('count').textContent = text; $('count').classList.toggle('error', error); }

// --- Liste ----------------------------------------------------------------
const nearness = s => [...state.chips].reduce((n, c) => n + (c === 'city' ? 0 : s[c]), 0);
const SORT = {
  far: (a, b) => b.km - a.km,
  quick: (a, b) => a.min - b.min,
  near: (a, b) => nearness(a) - nearness(b) || (state.chips.has('mtn') ? b.peak - a.peak : b.pop - a.pop) || a.min - b.min,
};
// Die Stationen kommen nach Bedeutung sortiert vom Server, id ist also der Rang.
const weight = s => (s.pop + 5000) * (s.fast ? 4 : 1) / Math.sqrt(s.id + 10);
const apart = (a, b, gap) => { // schnelle Näherung, genügt für kurze Abstände
  const y = (a.lat - b.lat) * 111.2;
  return y > gap || y < -gap || Math.hypot(y, (a.lon - b.lon) * a.kmLon) > gap;
};
/** Je Gegend das bedeutendste Ziel, dann nach Wunsch sortiert. */
function pick() {
  const nature = state.chips.has('sea') || state.chips.has('mtn'), gap = nature ? 12 : 30, out = [];
  const pool = state.ranked.filter(s => matches(s) && s.km > 15 && (nature || s.pop >= 20000));
  for (const s of pool) {
    if (out.every(o => apart(o, s, gap))) out.push(s);
  }
  return out.sort(SORT[state.sort]).slice(0, 40);
}
function hint(s) {
  const h = [];
  if (state.chips.has('sea')) h.push(s.sea <= 1 ? 'direkt am Meer' : `${s.sea} km zum Meer`);
  if (state.chips.has('mtn')) h.push(`Gipfel bis ${nf.format(s.peak)} m`);
  return h.join(', ') || (s.country ? region.of(s.country) : '');
}
function refresh() {
  drawLimit();
  paintMap();
  saveHash();
  drawList();
}
function drawLimit() {
  $('limitOut').textContent = hours(state.limit);
  const pct = (state.limit - 1) / 23 * 100;
  $('limit').style.setProperty('--track', `linear-gradient(90deg, ${COLORS.map((c, i) => `${c} ${pct * i / 5}% ${pct * (i + 1) / 5}%`).join(', ')}, #dcd9e3 ${pct}%)`);
  $('scale').replaceChildren(...COLORS.map((c, i) => {
    const e = el('span', { textContent: dur(Math.round(state.limit * 60 / 5 * (i + 1))).replace(' h 00', ' h') });
    e.style.setProperty('--c', c);
    return e;
  }));
}
function drawList() {
  if (!state.loaded) return;
  const n = state.stations.filter(matches).length;
  if (state.limit > state.loaded) message(`${nf.format(n)} Bahnhöfe bis ${hours(state.loaded)}, weitere werden geladen …`);
  else message(n ? `${nf.format(n)} Bahnhöfe erreichbar` : state.chips.size
    ? 'Kein passendes Ziel in dieser Zeit. Erhöhe die Reisezeit oder nimm einen Filter heraus.'
    : 'In dieser Zeit ist kein Bahnhof erreichbar. Wähle mehr Reisezeit oder eine andere Abfahrt.');
  $('list').replaceChildren(...pick().map(s => {
    const t = el('span', { className: 't', textContent: dur(s.min) });
    t.style.setProperty('--c', color(s.min));
    const b = el('button', { type: 'button' }, el('b', { textContent: s.name }), t,
      el('small', { textContent: hint(s) }), el('small', { textContent: `${nf.format(Math.round(s.km))} km, ${changes(s.transfers)}` }));
    b.onclick = () => openDetail(s, true);
    return el('li', {}, b);
  }));
}

// --- Zielansicht ----------------------------------------------------------
const scroller = () => getComputedStyle($('panel')).display === 'block' ? $('panel') : $('scroll');
let detailCtl, focusBack, listScroll = 0;
function closeDetail() {
  detailCtl?.abort();
  $('detail').hidden = true; $('results').hidden = $('form').hidden = false;
  mapReady.then(() => map.getSource('route').setData(empty));
  if (listScroll) scroller().scrollTop = listScroll;
  listScroll = 0;
  focusBack?.focus({ preventScroll: true }); focusBack = null;
}
async function openDetail(s, fromList = false) {
  const before = fromList ? document.activeElement : null;
  closeDetail();
  focusBack = before;
  const ctl = detailCtl = new AbortController();
  const back = el('button', { type: 'button', className: 'plain', textContent: '‹ Alle Ziele', onclick: goBack });
  const wiki = el('div', { className: 'wiki' });
  const trips = el('div', {}, el('p', { className: 'sub', textContent: 'Verbindungen werden gesucht …' }));
  const facts = [['Schnellste Ankunft', `nach ${dur(s.min)}, ${changes(s.transfers)}`], ['Luftlinie', `${nf.format(Math.round(s.km))} km`]];
  facts.push(['Meer', s.sea >= 255 ? 'über 250 km entfernt' : s.sea <= 1 ? 'direkt an der Küste' : `${s.sea} km entfernt`]);
  facts.push(['Berge', s.mtn >= 255 ? 'über 250 km entfernt' : s.mtn <= NEAR.mtn ? `Gipfel bis etwa ${nf.format(s.peak)} m` : `${s.mtn} km entfernt`]);
  const start = el('button', { type: 'button', textContent: 'Von hier aus starten' });
  start.onclick = () => resolveOrigin({ kind: 'city', name: s.name, lat: s.lat, lon: s.lon });
  $('detail').replaceChildren(back, el('h2', { textContent: s.name }),
    el('p', { className: 'sub', textContent: s.country ? region.of(s.country) : '' }), wiki,
    el('dl', { className: 'facts' }, ...facts.flatMap(([a, b]) => [el('dt', { textContent: a }), el('dd', { textContent: b })])),
    el('h3', { textContent: 'Verbindungen' }), $('notice').hidden ? '' : el('p', { className: 'notice', textContent: $('notice').textContent }), trips, el('div', { className: 'actions' }, start));
  listScroll = scroller().scrollTop;
  history.state?.detail || history.pushState({ detail: true }, '');
  $('results').hidden = $('form').hidden = true; $('detail').hidden = false; scroller().scrollTop = 0;
  if (fromList) back.focus({ preventScroll: true });
  if (s.place) loadWiki(s, wiki, ctl.signal).catch(() => {});
  try {
    const list = await ask('trip', query({ tolat: s.lat, tolon: s.lon }), ctl.signal);
    if (ctl.signal.aborted) return;
    if (!list.length) { trips.replaceChildren(el('p', { textContent: 'Der Fahrplandienst liefert für diese Strecke gerade keine Einzelverbindung.' })); return; }
    trips.replaceChildren(...list.map((t, i) => tripView(t, i === 0)));
    drawTrip(list[0], true);
  } catch (e) {
    if (e.name !== 'AbortError') trips.replaceChildren(el('p', { textContent: e.message }));
  }
}
function tripView(t, open) {
  const ride = t.legs.filter(l => l.mode !== 'WALK'), a = ride[0], b = ride.at(-1);
  const min = Math.round((Date.parse(b.to.time) - Date.parse(a.from.time)) / 60000);
  const day = new Date(a.from.time).toLocaleDateString('de-DE', { timeZone: a.from.tz, weekday: 'short', day: 'numeric', month: 'numeric' });
  const d = el('details', { className: 'trip', open, name: 'trip' },
    el('summary', {}, `${clock(a.from.time, a.from.tz)} – ${clock(b.to.time, b.to.tz)} `, el('small', { textContent: `${day}, ${dur(min)}, ${changes(ride.length - 1)}` })),
    el('ol', {}, ...t.legs.map((l, i) => {
      if (l.mode === 'WALK') {
        const m = Math.round((Date.parse(l.to.time) - Date.parse(l.from.time)) / 60000);
        return i === 0 || i === t.legs.length - 1 || m < 1 ? null : el('li', { className: 'walk', textContent: `${m} min Fußweg` });
      }
      const at = p => p.track ? ` (Gleis ${p.track})` : '';
      return el('li', {}, el('span', { textContent: `${clock(l.from.time, l.from.tz)} ${l.from.name}${at(l.from)}` }),
        el('span', { className: 'line', textContent: [l.line, l.headsign && `Richtung ${l.headsign}`, l.cancelled && 'fällt aus'].filter(Boolean).join(', ') }),
        el('span', { textContent: `${clock(l.to.time, l.to.tz)} ${l.to.name}${at(l.to)}` }));
    })));
  d.ontoggle = () => d.open && drawTrip(t);
  return d;
}
function decode(str, precision) {
  const out = [], f = 10 ** precision; let i = 0, lat = 0, lon = 0;
  const next = () => { let r = 0, m = 1, b; do { b = str.charCodeAt(i++) - 63; r += (b & 31) * m; m *= 32; } while (b >= 32); return r % 2 ? -(r + 1) / 2 : r / 2; };
  while (i < str.length) { lat += next(); lon += next(); out.push([lon / f, lat / f]); }
  return out;
}
function drawTrip(t, refit = false) {
  const lines = t.legs.filter(l => l.mode !== 'WALK').map(l => l.points ? decode(l.points, l.precision) : [[l.from.lon, l.from.lat], [l.to.lon, l.to.lat]]);
  mapReady.then(() => {
    map.getSource('route').setData({ type: 'FeatureCollection', features: lines.map(coordinates => ({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates } })) });
    if (refit) fit(lines.flat(), 11);
  });
}
/** Bild und Kurztext; nur wenn der Artikel nachweislich am selben Ort liegt (sonst wäre „Milan“ ein Vogel). */
async function loadWiki(s, box, signal) {
  const article = async (lang, title) => {
    const p = new URLSearchParams({ action: 'query', format: 'json', formatversion: 2, origin: '*', redirects: 1, titles: title,
      prop: 'coordinates|pageimages|extracts|langlinks|info', inprop: 'url', piprop: 'thumbnail', pithumbsize: 680, exintro: 1, explaintext: 1, exsentences: 2, lllang: 'de' });
    const page = (await (await fetch(`https://${lang}.wikipedia.org/w/api.php?${p}`, { signal })).json()).query?.pages?.[0];
    const c = page?.coordinates?.[0];
    return c && km(s, c) < 25 ? page : null;
  };
  const en = await article('en', s.place), german = en?.langlinks?.[0]?.title ?? s.place;
  const page = await article('de', german) ?? en;
  if (!page || signal.aborted) return;
  const image = page.thumbnail ?? en?.thumbnail;
  if (image) box.append(el('img', { src: image.source, alt: `Ansicht von ${page.title}` }));
  box.append(el('p', { textContent: page.extract }), el('a', { href: page.fullurl, target: '_blank', rel: 'noopener', textContent: 'Artikel bei Wikipedia' }));
}

// --- Startort -------------------------------------------------------------
async function resolveOrigin(p) {
  hideSuggest();
  $('from').value = p.name;
  try {
    if (p.kind === 'city') {
      message('Bahnhof wird gesucht …');
      p = await ask('station', { lat: p.lat, lon: p.lon });
      $('from').value = p.name;
    }
    state.origin = { name: p.name, lat: p.lat, lon: p.lon, tz: p.tz };
    load();
  } catch (e) { message(e.message, true); }
}
let options = [], active = -1, searchCtl, searchTimer;
function hideSuggest() { clearTimeout(searchTimer); searchCtl?.abort(); $('suggest').hidden = true; $('from').setAttribute('aria-expanded', 'false'); $('from').removeAttribute('aria-activedescendant'); }
function setActive(i) {
  active = i;
  [...$('suggest').children].forEach((li, j) => { li.setAttribute('aria-selected', j === i); if (j === i) li.scrollIntoView({ block: 'nearest' }); });
  $('from').setAttribute('aria-activedescendant', i >= 0 ? `opt${i}` : '');
}
function showOptions(list, done) {
  const keep = active > 0 ? active : 0;
  options = list;
  $('suggest').replaceChildren(...(list.length ? list.map((o, i) => {
    const li = el('li', { id: `opt${i}`, role: 'option' }, o.name, el('span', { textContent: `${o.kind === 'city' ? 'Ort' : 'Bahnhof'}, ${o.country}` }));
    li.onpointerdown = e => { e.preventDefault(); resolveOrigin(o); };
    li.onpointermove = () => active !== i && setActive(i);
    return li;
  }) : [el('li', { textContent: done ? 'Kein Ort in Europa mit diesem Namen gefunden.' : 'Suche läuft …' })]));
  $('suggest').hidden = false; $('from').setAttribute('aria-expanded', 'true');
  setActive(list.length ? keep : -1);
}
/** Städte sofort, Bahnhöfe vom Fahrplandienst nach einer kurzen Tipppause */
async function suggest() {
  const q = $('from').value.trim();
  searchCtl?.abort();
  clearTimeout(searchTimer);
  if (q.length < 2) return hideSuggest();
  const ctl = searchCtl = new AbortController();
  active = -1;
  try {
    const cities = await ask('cities', { q }, ctl.signal);
    showOptions(cities, false);
    searchTimer = setTimeout(async () => {
      const stations = await ask('stations', { q }, ctl.signal).catch(() => []);
      if (!ctl.signal.aborted) showOptions([...cities, ...stations], true);
    }, 300);
  } catch (e) { if (e.name !== 'AbortError') message(e.message, true); }
}
$('from').oninput = () => suggest();
$('from').onfocus = () => $('from').select();
$('from').onblur = () => { hideSuggest(); if (state.origin) $('from').value = state.origin.name; };
$('from').onkeydown = async e => {
  const open = !$('suggest').hidden;
  if (e.key === 'Escape') hideSuggest();
  else if (open && options.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); setActive((active + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length); }
  else if (e.key === 'Enter') {
    e.preventDefault();
    clearTimeout(searchTimer);
    if (!open) await suggest();
    if (options[active]) resolveOrigin(options[active]);
  }
};
// Zurück-Taste und Escape schließen die Zielansicht, statt die Seite zu verlassen
const goBack = () => history.state?.detail ? history.back() : closeDetail();
addEventListener('popstate', () => { if (!$('detail').hidden) closeDetail(); });
addEventListener('keydown', e => { if (e.key === 'Escape' && !$('detail').hidden) goBack(); });
$('form').onsubmit = e => e.preventDefault();

// --- Regler und Filter ----------------------------------------------------
// Beim Ziehen folgt die Anzeige sofort, Karte und Liste ziehen in kurzen Abständen nach
let dragTimer = 0;
$('limit').oninput = () => {
  state.limit = +$('limit').value;
  drawLimit();
  dragTimer ||= setTimeout(() => { dragTimer = 0; refresh(); }, 110);
};
$('limit').onchange = () => { if (state.limit > Math.max(state.loaded, requested)) load(true, state.loaded > 0); };
let whenTimer;
$('when').onchange = () => { clearTimeout(whenTimer); whenTimer = setTimeout(() => load(false), 600); };
$('transfers').onchange = $('modes').onchange = () => load(false);
for (const b of document.querySelectorAll('[data-chip]')) b.onclick = () => {
  const c = b.dataset.chip, on = !state.chips.has(c);
  on ? state.chips.add(c) : state.chips.delete(c);
  b.setAttribute('aria-pressed', on);
  const nature = state.chips.has('sea') || state.chips.has('mtn'), near = $('sort').querySelector('[value=near]');
  near.hidden = near.disabled = !nature;
  if (!nature && state.sort === 'near') $('sort').value = state.sort = 'far';
  refresh();
};
$('sort').onchange = () => { state.sort = $('sort').value; refresh(); };

// --- Start: Zustand aus der Adresse ---------------------------------------
function saveHash() {
  const o = state.origin;
  if (o) history.replaceState(null, '', '#' + new URLSearchParams({ ab: o.name, lat: o.lat, lon: o.lon, tz: o.tz ?? '', zeit: $('when').value, h: state.limit }));
}
const h = new URLSearchParams(location.hash.slice(1));
const tomorrow = new Date(Date.now() + 864e5), pad = n => String(n).padStart(2, '0');
const today = `${new Date().getFullYear()}-${pad(new Date().getMonth() + 1)}-${pad(new Date().getDate())}`;
$('when').min = today + 'T00:00';
$('when').value = h.get('zeit')?.slice(0, 10) >= today ? h.get('zeit') : `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}T08:00`;
state.limit = Math.min(24, Math.max(1, +h.get('h') || 5));
$('limit').value = state.limit;
state.origin = +h.get('lat') && +h.get('lon')
  ? { name: h.get('ab') || 'Start', lat: +h.get('lat'), lon: +h.get('lon'), tz: h.get('tz') || 'Europe/Berlin' }
  : { name: 'Frankfurt (Main) Hbf', lat: 50.1063, lon: 8.662, tz: 'Europe/Berlin' };
$('from').value = state.origin.name;
refresh();
load();
