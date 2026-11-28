# Battery Guardian

Catches EV battery trouble before it strands a vehicle. A real-time pipeline on Condense watches every
vehicle's charge, pack temperature and position, and tells the fleet operator what to do next: stop and cool
an overheating pack, or send a low vehicle to a charger it can still reach.

Built for [Configure 2026](https://www.condense.io/configure-2026), the Condense × Bosch Mobility Platforms
& Solutions hackathon.

**Live dashboard:** <https://bg-feed-111804601174.asia-south1.run.app/> (fed by the pipeline running on
Condense; about half a second from a vehicle reading to the screen). The write-up is in
[docs/WRITEUP.md](docs/WRITEUP.md).

**Demo video (2:39):** <https://youtu.be/3L0NkLXvNjs>

## Who it is for

The operator of an electric delivery fleet: e-vans, e-scooters and e-three-wheelers doing city rounds. Two
things cost them most: a vehicle running flat mid-route (a tow, a lost afternoon of deliveries) and a battery
damaged by overheating. Both give warning signs minutes in advance, but only if someone is watching every
vehicle's readings as they arrive.

## How it works

![Battery Guardian architecture: five Condense deployments joined by Kafka topics, then a feed bridge on Cloud Run and the dashboard](docs/architecture.png)

The diagram's source is `docs/architecture.html`.

Every box inside Condense is one deployment of a custom application built in the Condense IDE from this
repository. They share one image (`Dockerfile`); the `STAGE` environment variable picks the stage. Stages talk
only through Kafka topics, keyed by vehicle, so each vehicle's readings stay in order.

| Stage | Code | What it does |
|---|---|---|
| Data generator | `pipeline/generator.py` | Eight made-up delivery vans in Bengaluru, one reading per vehicle per second: position, speed, charge, pack temperature, current. A two-minute script repeats so a demo always shows the same story, and a few bad readings are mixed in on purpose. |
| Clean and enrich | `pipeline/clean.py` | Drops readings with missing fields, unknown vehicles, impossible values (charge outside 0–100 %, pack outside −20–90 °C), duplicates and out-of-order readings. Adds the plate and an estimated range. |
| Battery check | `pipeline/battery.py` | **Overheating:** warning at 50 °C, or from 45 °C when the pack rose 3 °C within a minute; critical at 55 °C, with the nearest charger or service bay. **Fast drain:** charge falling at 1.8× the usual rate over a minute. Alerts close only after the reading has stayed normal for a while, so they don't flicker. |
| Range and charger check | `pipeline/range_check.py` | **Stranding:** warning under 30 km of range; critical under 25 km when the vehicle is moving away from its nearest free charger. Names that charger, its road distance, travel time and free points. Decides each vehicle's status and turns alert changes into events (see Event contract). |
| Forward | `pipeline/kafka_io.py` (`run_forward`) | The output connector: posts the events to the feed bridge in small batches. |
| Feed bridge | `pipeline/bridge.py` | Outside Condense, on Cloud Run: keeps the latest state, streams events to dashboards with a snapshot first, and serves the dashboard itself. |

The pipeline does all the deciding; the dashboard only shows what it is sent.

## For judges

- **The pipeline** runs in the Condense workspace **Packet Loss**, under
  [Pipelines](https://app.condense.io/pipelines): five deployments, all running (table below). Each deployment's logs show its counts every 30 seconds, for example
  `In 326, out 331, open alerts 1` on the range check.
- **The topics** (`packet-loss_raw`, `_clean`, `_battery`, `_events`) can be read with Batch fetch in the
  Kafka portal; `packet-loss_events` holds what the screen receives.
- **The screen:** open the live dashboard. Within two minutes the scenario shows a pack overheating and
  cooling down, a low van heading away from chargers, a van draining fast, and a van that stops reporting.
- **`/health`** on the bridge shows how many events have arrived from Condense.
- **What is simulated:** the vehicles and their readings, from `pipeline/generator.py`. Everything after that
  is the real pipeline.

## Run it yourself

**Tests** (no Kafka needed; they run the generator and all three checks in memory over simulated time):

```bash
python3 -m unittest discover tests
```

**On Condense.** Create a Python application from this repository and publish it three times: as an input
connector (`bggenerator`), a transform (`bgchecks`) and an output connector (`bgfeedout`). The build needs no
access to PyPI: the Kafka client's wheel is in `vendor/`. Then deploy:

| Deployment | App | STAGE | INPUT_TOPIC | OUTPUT_TOPIC | GROUP_ID |
|---|---|---|---|---|---|
| bg-generator | bggenerator | `generator` | | `packet-loss_raw` | |
| bg-clean | bgchecks | `clean` | `packet-loss_raw` | `packet-loss_clean` | `packet-loss_clean` |
| bg-battery-check | bgchecks | `battery` | `packet-loss_clean` | `packet-loss_battery` | `packet-loss_battery` |
| bg-range-check | bgchecks | `range` | `packet-loss_battery` | `packet-loss_events` | `packet-loss_range` |
| bg-dashboard-feed | bgfeedout | `forward` | `packet-loss_events` | | `packet-loss_feedout` |

Every deployment also needs `BOOTSTRAP_SERVERS`, `SASL_USERNAME` and `SASL_PASSWORD` (the SASL credentials
from the Kafka portal; `SECURITY_PROTOCOL` and `SASL_MECHANISM` default to `SASL_PLAINTEXT` and
`SCRAM-SHA-512`). The forward stage also needs `FEED_URL` (the bridge's `/ingest` address) and `FEED_KEY`.
`LOOP_S` changes the generator's scenario length (default 120 s). No secret is in the code or the image.

**The feed bridge** runs anywhere that gives it a public HTTPS address. On Cloud Run:

```bash
gcloud run deploy bg-feed --source . --region asia-south1 --allow-unauthenticated --max-instances 1 --timeout 3600 --set-env-vars STAGE=bridge,BRIDGE_KEY=choose-a-key
```

`BRIDGE_KEY` must match the forward stage's `FEED_KEY`; posts without it are refused. One instance, because
the bridge keeps state in memory; a restart loses nothing that matters, since the pipeline resends open
alerts every minute and every vehicle every second. With `GEMINI_API_KEY` set, the bridge adds a short
plain-language `summary` to each new or escalated alert (off in the live demo). `/health` shows counts.

**From a terminal**, to try the stages against Kafka before deploying: set the three connection variables
and run `bash scripts/try_pipeline.sh`.

## Run the dashboard

The bridge serves the dashboard at `/`. To work on it alone, it is plain HTML, CSS and JavaScript with no
build step:

```bash
cd dashboard
python3 -m http.server 8080
```

- <http://localhost:8080> shows **preview data**: a scripted, made-up fleet in Bengaluru, so the screen can be
  seen without the pipeline. A banner says so.
- <http://localhost:8080/?feed=https://your-bridge/events> shows the **live feed** from the pipeline.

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
- **Built during the build window (28–29 November 2026):** everything in `pipeline/`, `tests/`, `scripts/`,
  the `Dockerfile`, and the Condense applications and deployments.
- **Data:** all vehicle data is synthetic, made by `pipeline/generator.py`. Vehicles, plates and charger
  availability are made up; charger locations are real Bengaluru areas.
- **Third-party code and data:** [confluent-kafka](https://github.com/confluentinc/confluent-kafka-python)
  2.16.2 (Apache 2.0, bundling librdkafka, BSD 2-Clause), its unmodified wheel committed in `vendor/` because
  the build environment cannot reach PyPI. [Leaflet](https://leafletjs.com) 1.9.4 (BSD 2-Clause), in
  `dashboard/vendor/leaflet`. The [Archivo](https://fonts.google.com/specimen/Archivo) typeface by Omnibus-Type
  (SIL Open Font License), loaded from Google Fonts. Map data and tiles ©
  [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors, used under the
  [tile usage policy](https://operations.osmfoundation.org/policies/tiles/).
- **Outside help:** none beyond the organizers' public answers on Discord and Vapr.
- **AI tools:** Claude Design (Anthropic) produced the layout directions the dashboard follows, and a final polish pass followed the [unslop](https://github.com/heydamir/unslop) checklist by Damir Sokolovsky (CC BY 4.0). Claude Code
  (Anthropic) helped write the pipeline, the bridge, the tests, the dashboard and this README. Vapr, the
  Condense assistant, answered questions about building and deploying applications on Condense. The demo
  video's narration is an AI voice made with ElevenLabs; its footage is a screen recording of the live dashboard on the
  running pipeline, plus screenshots of the Condense console. I set up and
  ran everything on Condense myself, reviewed the code, and checked the pipeline end to end on the live
  dashboard. No event credentials were shared with any AI tool.

## License

[MIT](LICENSE)
