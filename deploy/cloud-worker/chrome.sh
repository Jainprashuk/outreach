#!/usr/bin/env bash
# The debug Chrome, run in the foreground by supervisord (which restarts it if
# it exits). Same rules as chrome-debug.sh on the Mac: a real Chrome with its
# own persistent profile and no automation flags, so navigator.webdriver stays
# false. The workers attach to it over CDP; nothing here launches a
# Playwright-controlled browser.
set -euo pipefail

PROFILE="$HOME/.job-leads/chrome-profile"
mkdir -p "$PROFILE"

# A container that was killed leaves Chrome's singleton lock behind, and Chrome
# then refuses to start ("profile in use"). Nothing else runs Chrome in this
# container, so a lock found before we start is always stale.
rm -f "$PROFILE"/Singleton{Lock,Cookie,Socket}

# 9222 binds to 127.0.0.1 by default, and inside the container that loopback is
# private to this one user. The two --disable-* flags stop Chrome freezing tabs
# nobody is looking at (worker/chrome-health.js names that failure); they change
# scheduling, not the fingerprint.
#
# CHROME_PROXY (set by cw only for the LinkedIn container, cw-li): every request
# this browser makes goes through that SOCKS proxy — the Tailscale container,
# whose exit node is the owner's phone — so LinkedIn sees a mobile/home IP and
# never this VM's. With socks5 Chrome resolves hostnames through the proxy too,
# and it never falls back to a direct connection: phone offline means pages fail
# to load, not that they load from the datacenter IP. WebRTC is pinned to the
# proxy as well, or it could reveal the VM's address over UDP.
EXTRA=()
if [ -n "${CHROME_PROXY:-}" ]; then
  EXTRA+=(--proxy-server="$CHROME_PROXY" --force-webrtc-ip-handling-policy=disable_non_proxied_udp)
fi

# It opens one small local page, not the three job sites: those, left open all
# day with nothing throttling them, grew past the container's memory cap
# (watchdog.js has the story). The workers open the sites themselves per run.
exec cw-browser ${EXTRA[@]+"${EXTRA[@]}"} \
  --remote-debugging-port="${CDP_PORT:-9222}" \
  --user-data-dir="$PROFILE" \
  --no-first-run \
  --no-default-browser-check \
  --password-store=basic \
  --lang=en-IN \
  --accept-lang=en-IN,en \
  --window-position=0,0 \
  --window-size=1600,900 \
  --start-maximized \
  --disable-backgrounding-occluded-windows \
  --disable-renderer-backgrounding \
  file:///opt/jl/start.html
