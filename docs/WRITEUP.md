# Battery Guardian: write-up

## The problem

An electric delivery fleet loses money in two ways it can see coming. A van runs flat mid-route: a tow, an
afternoon of missed deliveries, an angry customer. Or a battery pack overheats and wears out early, the most
expensive part of the vehicle. Both give warning signs minutes in advance (charge falling faster than usual,
a pack heating up, a low van driving away from every charger), but only to someone watching every vehicle's
readings as they arrive. A fleet operator with dozens of vehicles can't, and a report at the end of the day
is too late.

**Target user:** the operator at an e-van, e-scooter or e-three-wheeler delivery fleet, watching the fleet
during the shift and calling drivers.

## The solution

Battery Guardian reads every vehicle's telemetry as it arrives, decides what is wrong, and tells the operator
what to do next, in words:

- **Pack overheating.** "Pack at 55 °C, up 21 °C in the last 9 min. Stop somewhere safe and let the pack cool.
  Whitefield ITPL is 4.7 km away."
- **About to strand.** "Low charge, heading away from chargers. Send it to Koramangala 5th Block: 8.0 km,
  about 22 min, 1 point free."
- **Draining fast.** "Using about 1.8% charge a minute, against 0.6% normally. Check tyre pressure and cabin
  AC at the next stop."

The screen is a triage desk: the most urgent alert first as a ticket with one next step, the map with a
dashed line from the vehicle to the charger it should go to, and the fleet grouped by status. The operator
marks an alert handled and the next one comes up. An alert that gets worse comes back.

Live: <https://bg-feed-111804601174.asia-south1.run.app/>, about half a second from a vehicle reading to the
screen.

## How it uses Condense

The whole decision path runs on Condense, as five deployments of three custom applications built in the
Condense IDE from the GitHub repository:

| Deployment | Published as | Reads | Writes |
|---|---|---|---|
| bg-generator | input connector | | `packet-loss_raw` |
| bg-clean | transform | `packet-loss_raw` | `packet-loss_clean` |
| bg-battery-check | transform | `packet-loss_clean` | `packet-loss_battery` |
| bg-range-check | transform | `packet-loss_battery` | `packet-loss_events` |
| bg-dashboard-feed | output connector | `packet-loss_events` | HTTPS to the feed bridge |

- **One codebase, three applications.** All five share one image; a `STAGE` variable picks the role. The same
  workspace published the transform and the output connector, and each deployment is configured only through
  its environment variables, with the Kafka password and feed key held as masked secrets.
- **Kafka as the only link.** Stages never call each other. Every message is keyed by vehicle ID, so each
  vehicle's readings stay in order and land on the same consumer, which is what makes per-vehicle state
  (temperature history, charge trend, which alerts are open) correct.
- **Real-time behaviour.** Nothing is batched or scheduled: each reading flows through the chain as it arrives,
  about 9 readings a second across the fleet.
- **Operated through the console.** Topics and team-prefixed consumer groups in the Kafka portal; Batch fetch
  to inspect each topic; deployment logs and observability to debug (see Challenges); Vapr for questions about
  publishing and deploying.

## What each stage decides

- **Clean** drops readings with missing fields, unknown vehicles, impossible values, duplicates and readings
  that arrive out of order, and counts each kind. It adds the plate and an estimated range.
- **Battery check** keeps ten minutes of history per vehicle. Overheating warns at 50 °C, or from 45 °C when
  the pack rose 3 °C within a minute; it turns critical at 55 °C and names the nearest charger or service bay.
  Fast drain compares the last minute's charge slope with the usual rate.
- **Range check** warns under 30 km of range and turns critical under 25 km when the vehicle's road distance
  to its nearest free charger is growing. It names that charger, the distance, the time at city speed and the
  free points, then sets each vehicle's status.
- **Alerts behave like a person would want.** Each has a stable ID for its whole episode; its severity only
  rises; it closes only after the readings stay normal for a while (20 s for heat, 30 s for drain, 10 s for
  range), so it doesn't flicker. Only changes go out, plus a reminder of each open alert every minute so a
  screen that connects later catches up.

## Tech stack

Python 3.12 and confluent-kafka (librdkafka) for every stage; Kafka on Condense with SASL/SCRAM; Docker; the
Condense IDE, application publishing and deployments; Google Cloud Run for the feed bridge (Python standard
library HTTP server, server-sent events); a plain HTML, CSS and JavaScript dashboard with Leaflet and
OpenStreetMap. Eight unit tests run the generator and all three checks in memory over simulated time.

## Challenges

- **No PyPI in the build environment.** The Kafka client wouldn't install, so its wheel ships in the
  repository and the image installs it offline.
- **No HTTP output connector in our library.** The documented connector wasn't available in the workspace, so
  we wrote our own output connector: a stage that reads the events topic and posts batches to the bridge.
- **A feedback loop.** One deployment had its output topic set to its own input. The pipeline looked green
  but the screen stayed empty; the range stage's logs showed it skipping its own results. Fixing the topic
  fixed it, and the output connector now logs every Kafka error and the partitions it gets, so the next
  misconfiguration shows itself.
- **Credentials.** The Kafka portal login and the SASL credentials are different; only the SASL ones work for
  applications.
- **Alerts that don't nag.** Early versions re-sent an alert every second as its numbers changed; now an alert
  goes out when it opens or gets worse.

## Limitations

- **The data is simulated.** Eight made-up vans follow a two-minute script, with bad readings mixed in on
  purpose. Vehicles, plates and charger availability are made up; the charger locations are real areas of
  Bengaluru.
- **Distances are estimates:** straight-line distance × 1.3, and travel time at a fixed 22 km/h, not real
  routing. Range is linear in charge (1.5 km per %).
- **Thresholds are fixed,** not tuned per battery chemistry or per vehicle, and not calibrated on real data.
- **State lives in memory.** If a stage restarts it rebuilds its history within a minute or two, and an open
  alert can be raised again with a new ID. The bridge is a single instance for the same reason.
- **The dashboard has no login;** the demo link is public.
- An AI-written plain-language summary for each alert is built into the bridge (Gemini) but switched off in
  the demo.

## Next steps

1. Replace the generator with real telematics through an input connector (the Condense library already has
   one for Scania), keeping the rest of the pipeline unchanged.
2. Live charger availability (OCPI) and road routing, so "8 km, 22 min" is the real route.
3. Learn each vehicle's normal drain and temperature instead of fixed thresholds.
4. Keep stage state in a compacted Kafka topic so restarts lose nothing, then scale stages with replicas.
5. Tell the driver directly (SMS or WhatsApp) through a second output connector, and switch on the alert
   summaries.
