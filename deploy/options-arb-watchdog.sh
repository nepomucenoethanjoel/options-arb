#!/bin/bash
# options-arb health watchdog — run from cron every 5 min
# (deploy/options-arb-watchdog.cron). Checks the local health endpoint:
#   - unreachable twice, 15 s apart → restart the service, alert
#   - degraded (server rollup: venue not ok, cycle stale, realtime stream
#     not live >2min, frozen market file) → alert; still degraded on the
#     NEXT run → restart once per episode (stopgap for wedged state)
#   - recovered   → alert
# Alerts go via Telegram (TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID in
# server/.env) and only on state CHANGE, so it never spams. No Telegram
# creds → silent monitoring, restart still happens.
set -euo pipefail
ENV_FILE=/opt/options-arb/server/.env
STATE=/var/lib/options-arb-watchdog
mkdir -p "$(dirname "$STATE")"
kv() { { grep -E "^$1=" "$ENV_FILE" 2>/dev/null || true; } | head -1 | cut -d= -f2-; }
TOKEN=$(kv TELEGRAM_BOT_TOKEN)
CHAT=$(kv TELEGRAM_CHAT_ID)
DISCORD=$(kv DISCORD_WEBHOOK_URL)
notify() {
  if [ -n "$DISCORD" ]; then
    curl -fsS --max-time 10 -X POST "$DISCORD" -H 'Content-Type: application/json' \
      -d "$(node -e 'console.log(JSON.stringify({username:"options-arb",content:process.argv[1]}))' "$1")" >/dev/null 2>&1 || true
  elif [ -n "$TOKEN" ] && [ -n "$CHAT" ]; then
    curl -fsS --max-time 10 -X POST "https://api.telegram.org/bot$TOKEN/sendMessage" \
      -d chat_id="$CHAT" --data-urlencode text="$1" >/dev/null 2>&1 || true
  fi
}

status=ok
detail=""
# A busy spell can hold one answer past 10 s: ask again before calling it down
# (2026-12-28 15:05 UTC: one missed answer restarted a working app).
health() { curl -fsS --max-time 10 http://127.0.0.1:8799/api/health 2>/dev/null; }
out=$(health) || { sleep 15; out=$(health); } || {
  status=down
  detail="health endpoint unreachable"
}
if [ "$status" = ok ]; then
  # Post-restart warm-up: health is null until the first cycle completes
  # (~30s). That's "starting", not broken — alert only if it persists.
  up_since=$(systemctl show options-arb -p ActiveEnterTimestampMonotonic --value 2>/dev/null || echo 0)
  verdict=$(node -e '
    const h = JSON.parse(process.argv[1]);
    if (!h.health) {
      console.log(Number(process.argv[2]) > 15 * 60_000_000 ? "bad: no cycle after 15min uptime" : "starting");
      process.exit(0);
    }
    // Server-side rollup (status/reasons) when the build has it.
    if (h.status === "ok") { console.log("ok"); process.exit(0); }
    if (h.status === "degraded") { console.log("bad: " + (h.reasons ?? []).join(" ")); process.exit(0); }
    const bad = [];
    for (const v of ["derive", "olive"]) {
      const vh = h.health?.venues?.[v] ?? h.health?.[v];
      if (vh?.status !== "ok") bad.push(v + "=" + (vh?.status ?? "?"));
    }
    const cyc = h.health?.lastCycleMs ?? 0;
    if (cyc && Date.now() - cyc > 10 * 60_000) {
      bad.push("cycle stale " + Math.round((Date.now() - cyc) / 60000) + "min");
    }
    console.log(bad.length ? "bad: " + bad.join(" ") : "ok");
  ' "$out" "$up_since" 2>/dev/null) || verdict="bad: health response unparseable"
  if [[ "$verdict" == bad:* ]]; then
    status=degraded
    detail="$verdict"
  elif [ "$verdict" = starting ]; then
    status=starting
    detail="warming up after restart"
  fi
fi

prev=$(cat "$STATE" 2>/dev/null || echo unknown)

if [ "$status" = down ]; then
  systemctl restart options-arb || true
elif [ "$status" = degraded ] && [ "$prev" = degraded ] && [ ! -e "$STATE.restarted" ]; then
  # Persisted across two checks (≥5 min) — one restart per episode.
  touch "$STATE.restarted"
  systemctl restart options-arb || true
  notify "🔁 options-arb restarted — degraded for 2 checks: $detail"
elif [ "$status" = ok ]; then
  rm -f "$STATE.restarted"
fi

if [ "$status" != "$prev" ]; then
  case "$status" in
    ok)
      if [ "$prev" != unknown ] && [ "$prev" != starting ]; then notify "✅ options-arb recovered (was: $prev)"; fi
      ;;
    starting) ;; # transient — no alert
    *) notify "⚠️ options-arb $status — $detail" ;;
  esac
  echo "$status" > "$STATE"
fi
