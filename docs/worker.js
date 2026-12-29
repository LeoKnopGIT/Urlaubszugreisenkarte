// Läuft als Web Worker: fragt Transitous direkt ab und rechnet, ohne die Oberfläche zu blockieren.
import { COLS, EUROPE, init, isFast, isPart, isRail, km, mergeStations, searchPlaces, tidyName, toRow, warmSearch } from './lib.js';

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

const pause = ms => new Promise(r => setTimeout(r, ms));

async function api(path, params, signal) {
  let res;
  const url = `${API}${path}?${new URLSearchParams(params)}`;
  for (let attempt = 0; ; attempt++) try {
    // Der Referer sagt Transitous, welche Anwendung anfragt (statt User-Agent)
    res = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(120e3)]), referrerPolicy: 'no-referrer-when-downgrade' });
    if (res.ok) return await res.json();
    if (attempt || (res.status !== 429 && res.status < 500)) break;
    await pause(2500);
    signal.throwIfAborted();
  } catch (e) {
    if (signal.aborted) throw e;
    if (!attempt && e.name !== 'TimeoutError') { await pause(1500); continue; } // kurzer Aussetzer
    throw new Error('Der Fahrplandienst Transitous antwortet gerade nicht. Bitte noch einmal versuchen.');
  }
  if (res.status === 429) throw new Error('Gerade gibt es zu viele Anfragen an den Fahrplandienst. Bitte eine Minute warten und noch einmal versuchen.');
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

/** Wie cached, übersteht aber auch das Neuladen der Seite. */
const DISK = 'suchen-v1';
async function kept(key, ttl, make) {
  const url = 'https://cache.invalid/' + encodeURIComponent(key);
  const disk = await self.caches?.open(DISK).catch(() => null); // im privaten Modus evtl. gesperrt
  const age = r => Date.now() - +r.headers.get('x-at');
  const hit = await disk?.match(url).catch(() => null);
  if (hit && age(hit) < ttl) return hit.json();
  const value = await make();
  if (disk) (async () => {
    for (const k of await disk.keys()) if (age(await disk.match(k)) >= ttl) await disk.delete(k);
    await disk.put(url, new Response(JSON.stringify(value), { headers: { 'x-at': Date.now() } }));
  })().catch(() => {});
  return value;
}

const routing = q => ({
  time: q.time, transitModes: MODES[q.modes] ?? MODES.all, ...(q.transfers && { maxTransfers: q.transfers }),
});
const coord = (lat, lon) => `${(+lat).toFixed(5)},${(+lon).toFixed(5)}`;

const routes = {
  /** Städte aus der mitgelieferten Liste: sofort da, ohne Netz */
  async cities({ q }) {
    await ready;
    return searchPlaces(q, 5).map(p => ({ kind: 'city', ...p }));
  },

  stations({ q }, signal) {
    const text = q.slice(0, 80);
    return cached('geo' + text.toLowerCase(), 24 * HOUR, async () => {
      const r = await api('/v1/geocode', { text, type: 'STOP', language: 'de', numResults: 20 }, signal);
      return r.filter(x => EUROPE.has(x.country) && isRail(x.modes)).slice(0, 5)
        .map(x => ({ kind: 'station', name: tidyName(x.name), country: x.country, lat: x.lat, lon: x.lon, tz: x.tz }));
    });
  },

  /** Letzter Tag mit vollständigem Fahrplan: die spätesten Ankünfte in Wien Hbf verraten ihn. */
  horizon(q, signal) {
    return kept('horizon', 12 * HOUR, async () => {
      const r = await api('/v6/stoptimes', { center: '48.18597,16.3783', radius: 300, n: 4, arriveBy: true, direction: 'EARLIER',
        mode: 'HIGHSPEED_RAIL', time: new Date(Date.now() + 400 * 24 * HOUR).toISOString() }, signal);
      const last = Math.max(...r.stopTimes.map(s => Date.parse(s.place.arrival ?? s.place.departure)));
      if (!Number.isFinite(last)) throw new Error('Das Fahrplanende ist unbekannt.');
      // Der letzte Tag enthält nur noch Nachzügler, der davor endet um Mitternacht
      return new Date(last - 48 * HOUR).toISOString().slice(0, 10);
    });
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
    return kept('reach' + JSON.stringify(p), HOUR, async () => {
      const r = await api('/v6/one-to-all', p, signal);
      await ready;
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
    const value = await routes[route](params, ctl.signal);
    postMessage({ id, value });
    if (route === 'reach') setTimeout(() => ready.then(warmSearch), 300);
  } catch (e) {
    if (!ctl.signal.aborted) console.warn(e);
    postMessage({ id, error: e.message });
  } finally { running.delete(id); }
};
