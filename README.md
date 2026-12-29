# Urlaubszugreisenkarte

Interaktive Europakarte: Wie weit komme ich mit dem Zug in X Stunden?
Startort, Abfahrt und Reisezeit wählen, dann zeigt die Karte alle erreichbaren
Bahnhöfe nach Fahrzeit gefärbt, dazu eine Zielliste mit Filtern für Meer,
Berge und Großstadt.

**Zur App: https://leoknopgit.github.io/Urlaubszugreisenkarte/**

Fragen oder Probleme: bitte ein [Issue](https://github.com/LeoKnopGIT/Urlaubszugreisenkarte/issues) anlegen.

## Lokal starten

Reine statische Seite ohne Server und ohne Pakete:

    npm start          # http://localhost:8090 (braucht Python 3)
    npm test           # braucht Node ≥ 20

GitHub Pages liefert den Ordner `docs/` des Zweigs `main` aus.

## Wie gerechnet wird

- Die Reisezeit läuft ab der eingestellten Abfahrt, Warten am Bahnhof zählt mit.
  Eine andere Uhrzeit kann deshalb andere Ziele ergeben.
- Transitous kennt Fahrpläne nur einige Wochen im Voraus. Für spätere Termine rechnet die App mit dem letzten
  verfügbaren gleichen Wochentag und weist darauf hin.
- Fußwege und U-Bahnen zum Umsteigen (z. B. zwischen Pariser Bahnhöfen) sind erlaubt, Busse und Trams nicht.
- **Meer**: höchstens 5 km bis zur Küste. Flussmündungen und schmale Förden zählen nicht.
- **Berge**: höchstens 5 km bis zu Gelände mit mindestens 700 m Höhenunterschied und Gipfeln ab 1000 m.
  Zusammen mit „Meer“ gelten 15 km.
- Die Liste zeigt je Gegend das bedeutendste Ziel, die Karte alle Bahnhöfe.

## Daten

| Quelle | Wofür | Hinweis |
| --- | --- | --- |
| [Transitous](https://transitous.org/) | Fahrpläne, Verbindungen | nur nichtkommerziell; ab ca. 720 Abfragen/Tag vorher absprechen |
| [OpenFreeMap](https://openfreemap.org/), OpenStreetMap | Kartenbild | |
| [GeoNames](https://www.geonames.org/) | Orte, Einwohner | CC BY 4.0 |
| Natural Earth, Terrain Tiles (AWS) | Küste, Höhen | |
| Wikipedia | Bild und Kurztext | |

Der Browser fragt die Dienste direkt ab, einen eigenen Server gibt es nicht. Nicht jedes Land liefert vollständige Fahrpläne,
fehlende Bahnhöfe bedeuten also nicht immer „unerreichbar“.

`docs/data/` ist fertig erzeugt. Neu bauen:

    tools/fetch_raw.sh raw && uv run tools/build_geo.py raw

## Aufbau

    docs/app.js      Oberfläche und Karte (MapLibre liegt in docs/vendor)
    docs/worker.js   Abfragen bei Transitous, im Hintergrund
    docs/lib.js      Gelände, Ortssuche, Zusammenfassen der Haltestellen
    tools/           Erzeugen von docs/data
