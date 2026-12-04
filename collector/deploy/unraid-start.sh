#!/bin/sh
set -eu

base=${1:?Supply the absolute path to the collector appdata directory}
image=${2:-seven-seats/catalog-collector:unraid}
for file in catalog/catalog.sqlite catalog/settings.json secrets/collector-token secrets/publish-token secrets/publish-url; do
  test -s "$base/$file" || { echo "Missing $base/$file" >&2; exit 1; }
done

set --
if [ -n "${COLLECTOR_NETWORK:-}" ]; then
  set -- --network "$COLLECTOR_NETWORK" -e COLLECTOR_HOST=0.0.0.0
else
  set -- -e COLLECTOR_HOST=127.0.0.1
fi

exec docker run -d --name seven-seats-collector \
  --restart unless-stopped --stop-timeout 120 --init \
  --user 1000:1000 --read-only --cap-drop ALL --security-opt no-new-privileges \
  --log-opt max-size=5m --log-opt max-file=2 \
  --mount "type=bind,src=$base/catalog,dst=/data" \
  --mount "type=bind,src=$base/secrets,dst=/run/collector-secrets,readonly" \
  "$@" \
  -e COLLECTOR_TOKEN_FILE=/run/collector-secrets/collector-token \
  -e SEVEN_SEATS_PUBLISH_TOKEN_FILE=/run/collector-secrets/publish-token \
  -e SEVEN_SEATS_PUBLISH_URL="$(cat "$base/secrets/publish-url")" \
  "$image"
