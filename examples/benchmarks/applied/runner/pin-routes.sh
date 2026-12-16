#!/bin/sh
# Pin the route modules' current bytes into driver.py, so the plan's driver digest seals them too. Run before seal.
set -eu
cd "$(dirname "$0")"
for name in native graph; do
  upper=$(echo "$name" | tr a-z A-Z)
  sed -i "s/^${upper}_ROUTE_SHA256 = '[0-9a-f]*'/${upper}_ROUTE_SHA256 = '$(sha256sum ${name}_route.py | cut -c1-64)'/" driver.py
done
grep -n '_ROUTE_SHA256 = ' driver.py
