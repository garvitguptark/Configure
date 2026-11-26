# Battery Guardian

Catches EV battery trouble before it strands a vehicle. A real-time pipeline on Condense watches every
vehicle's charge, pack temperature and position, and tells the fleet operator what to do next: stop and cool
an overheating pack, or send a low vehicle to a charger it can still reach.

Built for [Configure 2026](https://www.condense.io/configure-2026), the Condense × Bosch Mobility Platforms
& Solutions hackathon.

> **Work in progress.** The dashboard is done and runs on preview data. The data generator, the Condense
> pipeline and the live feed are built during the hackathon's 48-hour build window (28–29 November 2026).

## Who it is for

The operator of an electric delivery fleet: e-vans, e-scooters and e-three-wheelers doing city rounds. Two
things cost them most: a vehicle running flat mid-route (a tow, a lost afternoon of deliveries) and a battery
damaged by overheating. Both give warning signs minutes in advance, but only if someone is watching every
vehicle's readings as they arrive.

## How it works

```mermaid
flowchart LR
  G[Vehicle data generator] -->|telemetry| T1[(Kafka: raw readings)]
  subgraph Condense
    T1 --> C[Clean and enrich]
    C --> A[Battery anomaly check]
    A --> R[Range and charger check]
  end
  R -->|vehicle state and alerts| F[Live feed]
  F -->|server-sent events| D[Dashboard]
```

The pipeline does all the processing; the dashboard only shows what the pipeline sends. Stage names are the
plan and may change during the build.

## Run the dashboard

It is plain HTML, CSS and JavaScript, with no build step. Serve the `dashboard` folder over HTTP:

```bash
cd dashboard
python3 -m http.server 8080
```

- <http://localhost:8080> shows **preview data**: a scripted, made-up fleet in Bengaluru, so the screen can be
  seen before the pipeline runs. A banner says so.
- <http://localhost:8080/?feed=https://your-feed/events> shows the **live feed** from the pipeline.

## Event contract

The live feed is a [server-sent events](https://developer.mozilla.org/docs/Web/API/Server-sent_events)
stream. Each message's `data` is one JSON object with a `type`. Times are milliseconds since the Unix epoch.
Unknown types and fields are ignored, so new ones can be added safely. A feed on another origin must send
`Access-Control-Allow-Origin`.

**`snapshot`**: sent first on every connection, so the screen fills at once.

```json
{ "type": "snapshot", "chargers": [], "vehicles": [], "alerts": [] }
```

**`vehicle`**: the latest reading for one vehicle, after the pipeline has processed it.

```json
{
  "type": "vehicle",
  "id": "EV-06",
  "plate": "KA 05 AK 1206",
  "ts": 1795701234000,
  "lat": 12.925,
  "lon": 77.5938,
  "speedKmh": 22,
  "socPct": 12.7,
  "packTempC": 34.1,
  "rangeKm": 19,
  "status": "critical"
}
```

`status` is one of `ok`, `warning`, `critical` or `charging`, and decides where the vehicle is listed and
how it is coloured. `plate`, the registration number, is optional. A vehicle with no reading for over 60
seconds is marked as not reporting.

**`alert`**: raised by the pipeline. Sending an alert again with the same `id` replaces it, for example to
escalate it from `warning` to `critical`.

```json
{
  "type": "alert",
  "id": "stranding-ev06-1",
  "vehicleId": "EV-06",
  "ts": 1795701236000,
  "kind": "stranding",
  "severity": "critical",
  "title": "Won't reach a charger",
  "detail": "About 19 km of range left and heading away from every charger.",
  "action": "Send it to Koramangala 5th Block now: 4.8 km, about 14 min.",
  "chargerId": "CH-KOR",
  "summary": "Optional plain-language explanation, written by an AI model."
}
```

`severity` is `warning` or `critical`. `action`, `chargerId` and `summary` are optional. With a `chargerId`,
the map draws a dashed line from the vehicle to that charger.

**`resolved`**: the alert with this `id` is over.

```json
{ "type": "resolved", "id": "stranding-ev06-1", "ts": 1795701300000 }
```

**Charger**, as listed in `snapshot.chargers`:

```json
{ "id": "CH-KOR", "name": "Koramangala 5th Block", "lat": 12.9345, "lon": 77.619, "kw": 30, "free": 1, "total": 2 }
```

## The screen

A triage desk for the operator, in three columns under a strip that shows the data path: vehicles, then
the Condense stages, then the live feed, then this screen.

- **What to do now**: the most urgent open alert as a ticket, with the problem, the next step and, when the
  pipeline sends one, an AI-written explanation of why it matters. "Mark handled" moves on to the next alert.
  Below it: the alerts up next, the ones already handled (they stay until the pipeline resolves them, with
  an undo) and the ones resolved this shift. When nothing needs the operator, it says so and shows what the
  pipeline is watching: the lowest range, the warmest pack, any vehicle not reporting, and the last alert.
- **The map**: every vehicle, coloured by status; every charger with its free points and power; and a
  dashed line from a vehicle to the charger an alert sends it to. Selecting a vehicle slides up a sheet with
  its readings and its charge and pack-temperature trends over the last 10 minutes.
- **The fleet**: every vehicle as a tile, grouped by status, most urgent first, then the chargers.

Colour comes only from the status the pipeline sends; charge bars and numbers stay neutral, so the screen
never makes its own call. The layout follows a direction made in Claude Design.

## Accessibility

Status is always shown by shape and words as well as colour (◆ needs action now, ▲ keep an eye on,
⚡ charging, ● running fine, ◌ no recent reading). Every vehicle on the map is also in the fleet list, pins
can be reached and opened with the keyboard, focus follows the triage ("Mark handled" moves it to the next
alert), new and escalated alerts are announced to screen readers, and animation stops when the system asks
for reduced motion.

## Declarations

- **Built before the build window**, which the rules allow for frontend work: the dashboard in `dashboard/`,
  including its preview script `dashboard/preview.js`. The preview is a fixed script with made-up values for
  showing the screen; it is not the pipeline's data generator.
- **Built during the build window:** everything else (to come).
- **Third-party code and data:** [Leaflet](https://leafletjs.com) 1.9.4 (BSD 2-Clause), in
  `dashboard/vendor/leaflet`. The [Archivo](https://fonts.google.com/specimen/Archivo) typeface by Omnibus-Type
  (SIL Open Font License), loaded from Google Fonts. Map data and tiles ©
  [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors, used under the
  [tile usage policy](https://operations.osmfoundation.org/policies/tiles/). The preview's number plates are
  made up.
- **AI tools:** Claude Design (Anthropic) produced the layout directions the dashboard follows. Claude Code
  (Anthropic) helped write the dashboard code and this README. I reviewed the code and tested the dashboard
  in a browser, including an automated accessibility check.

## License

[MIT](LICENSE)
