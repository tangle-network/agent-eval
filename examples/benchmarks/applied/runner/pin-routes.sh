#!/bin/sh
# Pin the route modules' current bytes into driver.py, so the plan's driver digest seals them too. Run before seal.
set -eu
cd "$(dirname "$0")"
for name in native graph; do
  upper=$(echo "$name" | tr a-z A-Z)
  sed -i "s/^${upper}_ROUTE_SHA256 = '[0-9a-f]*'/${upper}_ROUTE_SHA256 = '$(sha256sum ${name}_route.py | cut -c1-64)'/" driver.py
done
sed -i "s/^HARDWARE_SHA256 = '[0-9a-f]*'/HARDWARE_SHA256 = '$(sha256sum hardware.py | cut -c1-64)'/" driver.py
sed -i "s/^LEDGER_SHA256 = '[0-9a-f]*'/LEDGER_SHA256 = '$(sha256sum ledger.py | cut -c1-64)'/" driver.py
sed -i "s/^FRONTIER_GRADER_SHA256 = '[0-9a-f]*'/FRONTIER_GRADER_SHA256 = '$(sha256sum frontier-cs/grade.mjs | cut -c1-64)'/" driver.py
grep -nE '^(LEDGER|HARDWARE|FRONTIER_GRADER|[A-Z]+_ROUTE)_SHA256 = ' driver.py
