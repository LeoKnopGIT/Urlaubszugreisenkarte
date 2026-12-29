import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { init, km, mergeStations, placeAt, searchPlaces, terrain, tidyName, typicalDay } from '../docs/lib.js';

const read = f => readFileSync(new URL('../docs/data/' + f, import.meta.url));
init(JSON.parse(read('terrain.json')), gunzipSync(read('terrain.bin.gz')), gunzipSync(read('places.tsv.gz')).toString());

test('Entfernung Frankfurt–Paris', () => assert.ok(Math.abs(km(50.107, 8.664, 48.877, 2.359) - 478) < 8));

test('Küste und Gebirge an bekannten Orten', () => {
  for (const [n, lat, lon] of [['Nizza', 43.7045, 7.262], ['Westerland', 54.907, 8.311], ['Barceloneta', 41.383, 2.187]])
    assert.ok(terrain(lat, lon).sea <= 5, n);
  for (const [n, lat, lon] of [['Zermatt', 46.024, 7.748], ['Garmisch', 47.491, 11.097], ['Innsbruck', 47.263, 11.401]])
    assert.ok(terrain(lat, lon).mtn <= 5, n);
  for (const [n, lat, lon] of [['Glückstadt', 53.788, 9.43], ['Hamburg', 53.553, 10.006], ['Bordeaux', 44.826, -0.556]])
    assert.ok(terrain(lat, lon).sea > 5, n);
  assert.ok(terrain(45.441, 12.321).sea <= 5, 'Venedig');
  assert.ok(terrain(46.024, 7.748).peak > 4000);
  const ffm = terrain(50.107, 8.664);
  assert.ok(ffm.sea > 200 && ffm.mtn > 50, JSON.stringify(ffm));
  assert.ok(terrain(52.525, 13.369).mtn > 100, 'Berlin');
  assert.ok(terrain(52.379, 4.9).mtn > 200, 'Amsterdam');
  assert.ok(terrain(45.688, 5.909).peak < 2500, 'Aix-les-Bains: Ausreißer im Höhenmodell');
  assert.ok(terrain(44.961, 11.761).mtn > 30, 'Po-Ebene');
  assert.equal(terrain(10, 100).sea, 255);
});

test('Ortssuche kennt deutsche Namen', () => {
  const top = q => searchPlaces(q)[0];
  assert.equal(top('Frankfurt').lat.toFixed(0), '50');
  assert.equal(top('Mailand').country, 'IT');
  assert.equal(top('Rom').country, 'IT');
  assert.equal(top('koln').name, 'Köln');
  assert.equal(top('Wien').country, 'AT');
  assert.deepEqual(searchPlaces('x'), []);
});

test('Bahnhof gehört zur richtigen Stadt', () => {
  assert.match(placeAt(50.107, 8.664).name, /Frankfurt/);
  assert.equal(placeAt(46.024, 7.748).name, 'Zermatt');
});

test('Mehrfacheinträge werden zusammengefasst, Busse entfernt', () => {
  const s = (name, lat, min, modes, importance) => ({ place: { name, lat, lon: 8, modes, importance }, duration: min, k: 2 });
  const r = mergeStations([
    s('HBF NORD', 50, 100, ['REGIONAL_RAIL'], .1), s('Gleis 3', 50.001, 90, ['LONG_DISTANCE'], .01),
    s('Weit weg', 50.1, 95, ['SUBURBAN'], .1), s('Bus', 50.2, 10, ['BUS'], 1),
  ]);
  assert.deepEqual(r.map(x => [x.name, x.min, x.fast]), [['Hbf Nord', 90, true], ['Weit weg', 95, false]]);
});

test('Großschreibung', () => { assert.equal(tidyName('ROMA TERMINI'), 'Roma Termini'); assert.equal(tidyName('Köln Hbf'), 'Köln Hbf'); });

test('Ersatztag hinter dem Fahrplanende', () => {
  assert.equal(typicalDay('2027-07-13T08:00', '2027-03-17'), '2027-03-16T08:00'); // Dienstag
  assert.equal(typicalDay('2027-03-24T08:00', '2027-03-17'), '2027-03-17T08:00');
  assert.equal(typicalDay('2027-03-17T23:10', '2027-03-17'), '2027-03-17T23:10');
  assert.equal(typicalDay('2027-01-05T08:00', '2027-03-17'), '2027-01-05T08:00');
});
