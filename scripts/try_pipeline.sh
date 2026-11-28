#!/usr/bin/env bash
# Runs the whole pipeline from a terminal for a few minutes, to check it against the real Kafka cluster.
# Needs BOOTSTRAP_SERVERS, SASL_USERNAME and SASL_PASSWORD set. Usage: bash scripts/try_pipeline.sh [seconds]
set -u
cd "$(dirname "$0")/.."
SECONDS_TO_RUN=${1:-180}
python3 -c 'import confluent_kafka' 2>/dev/null || pip install -q --no-index --find-links vendor confluent-kafka==2.16.2
for name in BOOTSTRAP_SERVERS SASL_USERNAME SASL_PASSWORD; do
  [ -n "${!name:-}" ] || { echo "Set $name first"; exit 1; }
done

run() {  # stage, input topic, output topic
  STAGE=$1 INPUT_TOPIC=$2 OUTPUT_TOPIC=$3 GROUP_ID=packet-loss_$1 \
    timeout "$SECONDS_TO_RUN" python3 -m pipeline.main > "/tmp/$1.log" 2>&1 &
}
run clean packet-loss_raw packet-loss_clean
run battery packet-loss_clean packet-loss_battery
run range packet-loss_battery packet-loss_events
sleep 5
run generator - packet-loss_raw
echo "Running for $SECONDS_TO_RUN s. Logs: /tmp/{generator,clean,battery,range}.log"
sleep 40
tail -n 4 /tmp/generator.log /tmp/clean.log /tmp/battery.log /tmp/range.log
