# LinkedIn scrape worker

Runs on your own machine — macOS or Linux (a desktop session, not a server). Polls the portal for queued scrape runs, executes `jl harvest`
in the scraper repo, and posts the leads back through the same importer the
manual JSON upload uses.

## Why this is not a serverless function

`jl harvest` attaches to a **real, visible Chrome** over the DevTools protocol
(`scroll_harvest.py` → `chromium.connect_over_cdp`). There is no headless path
and no launch path, so it cannot run on Vercel, in Docker, or in CI.

That constraint is also the safety property. A real browser with a real profile,
a real fingerprint, `navigator.webdriver === false`, randomised scroll delays and
zero clicks is why the LinkedIn account has not been restricted. Moving the
harvest to a datacenter IP with a lifted `li_at` cookie would trade that away.

## Where it runs now: the VM, through the phone

The owner's worker runs in the cloud-worker container `cw-li` (see
`deploy/cloud-worker/RUNBOOK.md` → **LinkedIn worker**). It keeps every property
above — a real Chrome on a virtual display, its own profile logged in by hand
through the screen link, no automation flags — and fixes the IP: that Chrome's
traffic goes out through a Tailscale exit node on the owner's Android phone, so
LinkedIn sees a mobile/home IP, never the datacenter. The cookie is not lifted
from the Mac; the login happens in that browser, through the phone.

Set in that container only (all unset on a Mac, where nothing changes):

| Env | Effect |
|---|---|
| `EGRESS_PROXY` | Before every run, ask an IP echo service through this SOCKS proxy. Unreachable, or equal to this machine's own IP (or `EGRESS_FORBIDDEN_IP`) → run **failed**, LinkedIn not contacted. |
| `CHROME_DEBUG` | Script to run when Chrome is down (the container's supervisord stand-in, not the repo's Mac `chrome-debug.sh`, which would start an unproxied Chrome). |
| `JL_STORE`, `JL_RUNS_DIR` | Passed to `jl harvest` as `--store` / `--runs-dir`, so the lead store lives on the volume, not in the git checkout. |

## Setup

1. Register this machine against your account and put the token it returns in
   `.env` here as `WORKER_SECRET`:

   ```
   curl -X POST https://your-app.vercel.app/api/scrapes/worker-token \
     -H "Cookie: outreach_session=<your session cookie>"
   ```

   The value is shown once. It identifies **which account's** runs this worker
   claims — a run, the leads it ingests and the 7-day LinkedIn block it can
   trigger all belong to one account. Rotate or revoke it from the same endpoint
   if the machine is lost.

   (A single-owner deployment can still use the old shared `WORKER_SECRET` env
   var on the server, but only while exactly one account exists.)
2. Log into LinkedIn once in the debug Chrome profile:
   ```bash
   ~/Desktop/linkdin-post/chrome-debug.sh
   ```
3. Start the worker:
   ```bash
   npm run scrape-worker          # by hand, easiest to watch
   worker/install-worker.sh       # or at login: launchd on macOS, a systemd user unit on Linux
   ```

## Sleep and wake

**A sleeping Mac runs nothing.** Sleep halts the CPU, so the worker and Chrome
both freeze; there is no setting that keeps a process alive through sleep. The
only way to "keep running" is to not sleep.

The worker holds `caffeinate -is -w <its pid>` for its own lifetime, however it
was started (`worker/power.js`):

- `-i` prevents idle system sleep on **any** power source.
- `-s` adds a stronger assertion that is **AC-only** (`man caffeinate`).

`-s` alone was the original mistake: on battery it holds nothing, so the Mac
slept while the worker sat there looking alive. Check with
`pmset -g assertions | grep caffeinate` — you want `PreventUserIdleSystemSleep`
in the list, not just `PreventSystemSleep`.

Two things `caffeinate` cannot do:

- **Closing the lid still sleeps the Mac.** Clamshell sleep is firmware-level;
  no assertion overrides it. Only an external display plus power keeps a
  closed-lid Mac awake.
- **It does not create power.** Holding a laptop awake on battery flattens it.

Each harvest additionally runs under `caffeinate -dimsu`, which holds on battery
too — a run must not die mid-scroll because you unplugged.

To run a *scheduled* scrape while away, give the Mac a scheduled wake a few
minutes earlier:

```bash
sudo pmset repeat wakeorpoweron MTWRFSU 09:25:00
pmset -g sched
```

Two things that fail silently and are worth knowing:

- **The lid must be open.** A scheduled wake with the lid shut is a *dark wake*:
  the system comes up but nothing renders, and LinkedIn's virtualised results
  column only mounts rows that are actually laid out. The harvest returns zero.
  Screen off and locked is fine. The worker treats `rendered === 0` as a failure
  rather than "no new leads" so this is never mistaken for a quiet day.
- `wakeorpoweron` wakes from sleep, **not** from a full shutdown.

The portal cannot wake the Mac on demand — it runs on Vercel and your laptop is
behind your router. Wake-on-LAN is not a workaround: it produces a dark wake.

## Linux

Same worker, same rules, with these differences (all in `worker/power.js`):

- Sleep is held off with `systemd-inhibit --what=sleep:idle` instead of
  `caffeinate`. It is probed once at startup; if logind refuses the lock (no
  session, a polkit rule), the worker runs without one and you keep the machine
  awake yourself.
- There is no `pmset`, so the portal shows no "next wake" time. `rtcwake` can
  schedule one, but needs root and is one-shot.
- `chrome-debug.sh` finds `google-chrome` / `google-chrome-stable` on PATH.
- It needs a real desktop session. The debug Chrome has to draw into a visible
  window, so a headless server or an SSH-only box cannot harvest — for the same
  reason a dark wake on the Mac cannot.
- `install-worker.sh` writes `~/.config/systemd/user/outreach-scrape-worker.service`.
  Run it from a terminal inside the desktop session so it can capture `DISPLAY`
  / `WAYLAND_DISPLAY`.

Windows is not supported: no process groups for the harvest teardown, a
different venv layout, and a bash-only Chrome launcher.

## Failure handling

| Situation | Behaviour |
|---|---|
| Chrome not running | Worker runs `chrome-debug.sh` and retries once |
| Not logged into LinkedIn | Run fails immediately with a readable reason — no retry, it needs a human |
| `jl` exits 2 (LinkedIn checkpoint) | Run marked `blocked`, worker **stops**, server blocks all harvesting for 7 days |
| `rendered === 0` | Run marked `failed` — usually a dark wake or a LinkedIn DOM change |
| Worker killed mid-run | Server fails the run after 90 minutes so the queue unblocks |

The 7-day block is deliberate and lives server-side, so a restarted worker
cannot shrug it off and the schedule obeys it too. `TRACK-SCROLL.md` in the
scraper repo explains why: a checkpoint means stop, not retry.

Only one worker may run at a time — `jl` rewrites `data/leads.json` wholesale
with no locking. A PID lock at `~/.job-leads/worker.lock` enforces it.

## Job platform workers (Naukri, Instahyre, Hirist)

One loop, `worker/platform-worker.js`, started once per platform:

    npm run naukri-worker        # = PLATFORM=naukri (worker/naukri-worker.js is an alias)
    npm run instahyre-worker
    npm run hirist-worker
    npm run instahyre-worker:stub   # no browser, fake data — test the loop end to end

Each process has its own lock (`~/.job-leads/<id>-worker.lock`), outbox
(`<id>-outbox.json`) and API path (`/api/p/<id>/…`; Naukri keeps `/api/naukri`).
A captcha blocks only that platform for 7 days. They share the debug Chrome
through `chrome-lock.js`, so one drives it at a time.

`npm run workers` starts the platforms listed in `PLATFORMS` in `.env`
(default all three: `naukri instahyre hirist`; set e.g. `PLATFORMS="naukri"` to
run fewer — a worker for a platform you have not switched on just idles). To start one at
login: `bash worker/install-worker.sh instahyre` (one launchd / systemd unit per
platform; no argument still installs the LinkedIn worker).

Drivers: Naukri's is `worker/naukri/` (unchanged). Instahyre and Hirist use the
shared driver in `worker/platforms/shared/`, configured by each
`worker/platforms/<id>/meta.js`. Their URLs, cookies and field names are not yet
verified on the live sites — fill in `worker/platforms/<id>/RECON.md` from
DevTools and update `meta.js`. Real apply is locked off for both
(`lib/platforms.js` capabilities.apply); only a dry run exists.

### In the cloud instead

The same platform workers can run on a cloud VM, one container per user, with a
browser each user reaches from a private link. Nothing in this directory changes
for it. See `deploy/cloud-worker/README.md`. LinkedIn stays here.
