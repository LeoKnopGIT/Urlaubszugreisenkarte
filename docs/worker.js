// Läuft als Web Worker: fragt Transitous direkt ab und rechnet, ohne die Oberfläche zu blockieren.
import { COLS, EUROPE, init, isFast, isPart, isRail, km, mergeStations, searchPlaces, tidyName, toRow } from './lib.js';

const API = 'https://api.transitous.org/api';
const MIN = 60e3, HOUR = 60 * MIN;
const MODES = { all: 'RAIL', regional: 'REGIONAL_RAIL,SUBURBAN,SUBWAY' };

async function file(path) {
  const r = await fetch(new URL(path, import.meta.url));
  if (!r.ok) throw new Error('Die Ortsdaten konnten nicht geladen werden. Bitte die Seite neu laden.');
  return r;
}
const unzip = async path => new Response((await file(path)).body.pipeThrough(new DecompressionStream('gzip')));
const ready = Promise.all([
  file('data/terrain.json').then(r => r.json()),
  unzip('data/terrain.bin.gz').then(r => r.arrayBuffer()),
  unzip('data/places.tsv.gz').then(r => r.text()),
]).then(([meta, grid, places]) => init(meta, new Uint8Array(grid), places));
ready.catch(() => {}); // wird bei der ersten Anfrage gemeldet

async function api(path, params, signal) {
  let res;
  try {
    // Der Referer sagt Transitous, welche Anwendung anfragt (statt User-Agent)
    res = await fetch(`${API}${path}?${new URLSearchParams(params)}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(120e3)]), referrerPolicy: 'no-referrer-when-downgrade' });
    if (res.ok) return await res.json();
  } catch (e) {
    if (signal.aborted) throw e;
    throw new Error('Der Fahrplandienst Transitous antwortet gerade nicht. Bitte noch einmal versuchen.');
  }
  throw new Error(`Der Fahrplandienst Transitous meldet einen Fehler (${res.status}).`);
}

const store = new Map();
async function cached(key, ttl, make) {
  const hit = store.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const value = await make();
  store.delete(key);
  store.set(key, { at: Date.now(), value });
  if (store.size > 60) store.delete(store.keys().next().value);
  return value;
}

const routing = q => ({
  time: q.time, transitModes: MODES[q.modes] ?? MODES.all, ...(q.transfers && { maxTransfers: q.transfers }),
});
const coord = (lat, lon) => `${(+lat).toFixed(5)},${(+lon).toFixed(5)}`;

const routes = {
  async search({ q }, signal) {
    const text = q.trim().slice(0, 80);
    if (text.length < 2) return [];
    const cities = searchPlaces(text, 5).map(p => ({ kind: 'city', ...p }));
    const stations = await cached('geo' + text.toLowerCase(), 24 * HOUR, async () => {
      const r = await api('/v1/geocode', { text, type: 'STOP', language: 'de', numResults: 20 }, signal);
      return r.filter(x => EUROPE.has(x.country) && isRail(x.modes)).slice(0, 5)
        .map(x => ({ kind: 'station', name: tidyName(x.name), country: x.country, lat: x.lat, lon: x.lon, tz: x.tz }));
    }).catch(() => []); // Städtesuche funktioniert auch ohne Dienst
    return [...cities, ...stations];
  },

  /** Wichtigster Bahnhof nahe einem Ort */
  station(q, signal) {
    const lat = +q.lat, lon = +q.lon;
    return cached(`st${lat},${lon}`, 24 * HOUR, async () => {
      for (const r of [0.05, 0.2]) {
        const w = r / Math.cos(lat * Math.PI / 180);
        const stops = (await api('/v1/map/stops', { min: `${lat - r},${lon - w}`, max: `${lat + r},${lon + w}` }, signal))
          .filter(s => isRail(s.modes));
        const score = s => (s.importance ?? 0) * (isFast(s.modes) ? 10 : 1) * (isPart(s.name) ? 0.3 : 1) / (1 + km(lat, lon, s.lat, s.lon) / 5);
        const s = stops.sort((a, b) => score(b) - score(a))[0];
        if (s) return { name: tidyName(s.name), lat: s.lat, lon: s.lon, tz: s.tz };
      }
      throw new Error('In der Nähe dieses Ortes gibt es keinen Bahnhof im Fahrplan.');
    });
  },

  reach(q, signal) {
    // withFields verkleinert die Antwort; ältere Serverversionen ignorieren es
    const p = { one: coord(q.lat, q.lon), maxTravelTime: q.max, ...routing(q), withFields: 'name,lat,lon,modes,importance,duration,k' };
    return cached('reach' + JSON.stringify(p), HOUR, async () => {
      const r = await api('/v6/one-to-all', p, signal);
      return { cols: COLS, rows: mergeStations(r.all ?? []).map(toRow) };
    });
  },

  trip(q, signal) {
    const p = { fromPlace: coord(q.lat, q.lon), toPlace: coord(q.tolat, q.tolon), numItineraries: 4, ...routing(q) };
    return cached('trip' + JSON.stringify(p), 15 * MIN, async () => {
      const r = await api('/v6/plan', p, signal);
      const stop = (s, t) => ({ name: tidyName(s.name), tz: s.tz, track: s.track, time: t, lat: s.lat, lon: s.lon });
      return r.itineraries.map(i => ({
        legs: i.legs.map(l => ({
          mode: l.mode, line: l.displayName || l.routeShortName || '', headsign: l.headsign,
          cancelled: !!l.cancelled, from: stop(l.from, l.startTime), to: stop(l.to, l.endTime),
          points: l.legGeometry?.points ?? '', precision: l.legGeometry?.precision ?? 6,
        })),
      })).filter(i => i.legs.some(l => l.mode !== 'WALK'))
        .sort((a, b) => Date.parse(a.legs.at(-1).to.time) - Date.parse(b.legs.at(-1).to.time));
    });
  },
};

const running = new Map();
onmessage = async ({ data: { id, route, params, abort } }) => {
  if (abort) return running.get(id)?.abort();
  const ctl = new AbortController();
  running.set(id, ctl);
  try {
    await ready;
    const value = await routes[route](params, ctl.signal);
    postMessage({ id, value });
  } catch (e) {
    if (!ctl.signal.aborted) console.warn(e);
    postMessage({ id, error: e.message });
  } finally { running.delete(id); }
};
