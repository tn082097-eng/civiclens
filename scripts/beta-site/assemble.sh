#!/usr/bin/env bash
# Input is the roster-checked HTML copied by package-launch.sh.
set -euo pipefail
python3 scripts/beta-site/build.py
python3 scripts/beta-site/charts.py
python3 scripts/beta-site/network.py
node scripts/beta-site/export.mjs
