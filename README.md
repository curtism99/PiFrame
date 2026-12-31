# Pi Picture Kiosk

Local-first Raspberry Pi picture frame and ambience kiosk software.

This project runs a tiny website on the Pi, opens Chromium in kiosk mode at
`http://localhost:8080`, and displays media that has already been copied from a
Synology NAS into a local SD-card cache.

The first target frame is:

```text
hostname: piframe-office
location: office
display: 1080p HDMI landscape monitor
NAS source: //nas-ds223/PiFrame-Media share, office subfolder
local cache: /srv/pi-picture-kiosk/media
```

The system does not depend on Pi-hole, custom DNS, `.home.arpa`, cloud services,
or internet access after media has been cached locally.

## Architecture

```text
Synology NAS folder
  //nas-ds223/PiFrame-Media
        |
        v
SMB mount + rsync timer
        |
        v
Raspberry Pi local cache
  /srv/pi-picture-kiosk/media
        |
        v
Node.js + Express
  /, /admin, /media, /api/*
        |
        v
Chromium kiosk
  http://localhost:8080
```

## Local Dev Quick Start

Install dependencies:

```bash
npm install
```

Put test files here:

```text
sample-media/
  media/
    photos/
      family/
      travel/
      art/
    videos/
      fireplace/
      clouds/
      abstract/
      short-clips/
  playlists/
    slideshow.json
    ambience.json
```

Playlist folder entries are scanned recursively, so `media/photos` includes all
albums underneath it.

Run the development server:

```bash
npm run dev
```

PowerShell helper:

```powershell
.\scripts\run-dev.ps1
```

Open:

```text
http://localhost:8080
http://localhost:8080/admin
```

Useful commands:

```bash
npm run scan
npm run check-media
npm start
```

## API

- `GET /api/health`
- `GET /api/config`
- `GET /api/manifest`
- `POST /api/manifest/refresh`
- `GET /api/radar` returns the current radar timeline or HTTP 204 when unavailable
- `GET /api/radar/:file` returns a cached image named in that timeline
- `GET /api/mode`
- `POST /api/mode` accepts a JSON object with `mode` set to `slideshow`, `radar`, `ambience` or `auto`
- `POST /api/mode/reset` clears the saved override and restores the configured mode
- `POST /api/clock`
- `GET /api/widgets`
- `GET /api/widgets/weather`
- `POST /api/widgets/weather/test-alerts`
- `POST /api/sync`

The admin page is LAN-only and has no authentication in v1. Do not expose it to
the public internet.

## Media Compatibility

Images:

```text
.jpg .jpeg .png .webp
```

Videos:

```text
.mp4 .webm .mkv
```

MP4 with H.264 video is preferred for Chromium kiosk mode. MKV files are indexed
as best-effort and may not play reliably in Chromium.

## Radar only

Open the frame's LAN admin page (for example, `http://piframe-office:8080/admin/`)
and select **Controls → Radar only**. Select **Slideshow** to resume photos with
scheduled radar. The kiosk checks for changes every five seconds. Selections
survive a restart and leave the main configuration unchanged.

From an SSH client with the Office host and login configured, use the same
controls from the command line. Run one command at a time.

```bash
ssh piframe-office node /opt/pi-picture-kiosk/scripts/mode.js radar
ssh piframe-office node /opt/pi-picture-kiosk/scripts/mode.js slideshow
ssh piframe-office node /opt/pi-picture-kiosk/scripts/mode.js status
ssh piframe-office node /opt/pi-picture-kiosk/scripts/mode.js reset
```

The helper uses the kiosk's local API on port 8080. Set `PORT` on the frame
for a custom port. Use `reset` to clear the saved override. To make radar
the configured default, set `display.mode` or Ansible's `frame_display_mode`
to `radar`. Both manual and scheduled radar require `slideshow.radar.enabled`
and a valid state.

Radar only loops the same map under the widgets without requiring local media.
It checks for updates every two minutes, independently of the slideshow interval
and slot duration. During an outage it keeps the last usable loop, drops forecasts
as their times pass and hides the map once the latest scan is 20 minutes old.
If no usable map is available, a status message replaces it while the frame
retries automatically. Photos stay off until you change modes.

## Radar in the slideshow

The example configurations show Kansas radar for 40 seconds every three
minutes, including in clear weather. The map appears behind your widgets with
the normal photo transition. The next photo follows in playlist order. Radar
slots require a slideshow with local media. Both radar modes work independently
of the weather widget and its coordinates.

To use radar on an existing frame, add this `radar` object inside `slideshow`
in the active configuration, restart the kiosk service and reload the display.

```json
"radar": {
  "enabled": true,
  "state": "KS",
  "interval_seconds": 180,
  "duration_seconds": 40,
  "history_minutes": 180,
  "forecast_minutes": 180,
  "history_step_minutes": 15,
  "forecast_step_minutes": 15
}
```

Ansible accepts `frame_radar_enabled`, `frame_radar_state`,
`frame_radar_interval_seconds` and `frame_radar_duration_seconds` per frame.
Choose any of the 50 US postal codes. Omitting the state selects Kansas.
Setting `enabled` to `false`, omitting the block or using an unrecognized code
disables radar. Intervals run from one start to the next, rounded up to the next
slide change. The first map appears after one interval. Intervals are limited
to 60–86400 seconds and durations to 10–300 seconds with at least 20 seconds
left for local media.

An enabled frame defaults to three hours of history and three hours of forecasts
at 15-minute steps, including when updating an older four-setting configuration.
The 40-second slot can show all 25 frames and repeat. Shorter slots speed up
the animation if necessary. The pause on **Latest** marks the newest radar scan.

| JSON setting | Ansible variable | Effect |
| --- | --- | --- |
| `history_minutes` | `frame_radar_history_minutes` | Minutes before the latest scan. Zero keeps only the latest observation. |
| `forecast_minutes` | `frame_radar_forecast_minutes` | Minutes ahead of the current time. Zero disables model requests. |
| `history_step_minutes` | `frame_radar_history_step_minutes` | Spacing between historical samples, rounded up to a multiple of 5 minutes. |
| `forecast_step_minutes` | `frame_radar_forecast_step_minutes` | Spacing between forecast samples, rounded up to a multiple of 15 minutes. |

Use whole minutes. Each window is capped at 360 minutes. To limit memory use,
the server increases the step if needed to fit at most 18 samples on either
side of the latest scan. Check `slideshow.radar` in `/api/config` for the
effective values. To approximate the original shorter loop, use 60 minutes
in each direction with 10-minute history and 15-minute forecast steps.

The map shows [NOAA nowCOAST](https://www.nauticalcharts.noaa.gov/learn/nowcoast.html)
radar observations with nearby GOES infrared cloud images when available.
**Forecast** shows simulated radar from the
[NOAA HRRR model via Iowa State](https://iem.weather.im/GIS/model.phtml).
PiFrame selects the model run covering the most requested times and prefers
the newest run on ties. It skips missing or inconsistent images, so a loop
may contain fewer frames. Times use the kiosk's time zone.
Cloud imagery is observational only. Alaska and Hawaii use regional radar
without the continental forecast. Alaska also omits the GOES layer. The map
focuses on the main Hawaiian islands and Alaska's radar coverage is partial.

The server preloads snapshots on demand, reuses images in memory and checks
upstream at most once every two minutes. A brief outage can reuse recent
observations. The slideshow skips the slot if the latest scan would reach
20 minutes old before the slot ends. Photos continue offline. No API key,
media sync change or continuous map connection is needed.

The background uses [USGS The National Map](https://www.usgs.gov/programs/national-geospatial-program/national-map).
State outlines and city labels are bundled from [Natural Earth](https://www.naturalearthdata.com/about/terms-of-use/)
and remain visible if the background is unavailable. Maintainers can regenerate
that data with `node scripts/build-radar-map.js`.

## Widgets

The display app supports multiple overlay widgets. V1 includes:

- clock/date
- NWS weather with current temp, hourly forecast, 7-day high/low forecast, and
  active warning/watch/advisory details

The weather widget is optional and uses latitude/longitude from config. It
caches the last good NWS response so the frame keeps working if internet or NWS
is unavailable. The admin page includes a runtime-only test alert toggle for
previewing severe thunderstorm and tornado alert display.

## Raspberry Pi Deployment

Provisioning starts with Ansible:

```bash
cd ansible
cp inventory.example.ini inventory.ini
cp group_vars/frames.example.yml group_vars/frames.yml
ansible-playbook -i inventory.ini playbook.yml
```

Keep real SMB credentials out of git. Use Ansible Vault or local ignored vars for
the NAS username and password.

See the `docs/` folder for Raspberry Pi setup, Synology media layout, sync
design, kiosk mode, Ansible deployment, and future multi-frame notes.
