#!/bin/bash
# Auto-deploy poller — installed to /usr/local/bin/options-arb-update.sh on
# the VPS, run every minute by deploy/options-arb.cron. Pulls the `deploy`
# branch (published by CI after green tests: main + built dashboard + server
# bundle) and restarts the service only when the commit actually changed. The
# box never compiles — dists arrive via the branch. Checks four times a minute
# (cron's floor is one minute), so a merge goes live within ~15 s of CI.
set -euo pipefail
exec 9>/tmp/options-arb-update.lock
flock -n 9 || exit 0
cd /opt/options-arb

check() {
  git fetch -q origin deploy
  local old new
  old=$(git rev-parse HEAD)
  new=$(git rev-parse origin/deploy)
  [ "$old" = "$new" ] && return 0
  git reset -q --hard origin/deploy
  # Dependencies only change with a manifest or lockfile; reinstalling
  # node_modules otherwise added a minute to every deploy.
  if ! git diff --quiet "$old" "$new" -- package-lock.json package.json '*/package.json'; then
    # Runs as root against a root-owned checkout: --ignore-scripts so a dependency
    # install script on the deploy branch never executes as root (esbuild ships its
    # binary as a platform package; bufferutil/utf-8-validate are optional).
    npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null
  fi
  systemctl restart options-arb
  logger -t options-arb "auto-deployed $(git rev-parse --short HEAD)"
}

# A failing step aborts the run (set -e) as before; the next minute retries.
for i in 1 2 3 4; do
  check
  if [ "$i" -lt 4 ]; then sleep 14; fi
done
