# BC Mapping - Colorado Avalanche Danger Map

Overlays CAIC danger ratings on USGS topo/imagery with hillshade and 3D terrain.
Click a zone for per-elevation ratings, avalanche problems, and an aspect/elevation rose.

## Deploy (hosted, free)
This repo includes a Render Blueprint (`render.yaml`) for a one-click-ish free deploy:
1. Push this repo to your own GitHub account (already done if you're reading this there).
2. Go to https://render.com, sign up/sign in (free), click **New +** -> **Blueprint**, and
   connect this GitHub repo. Render reads `render.yaml` automatically.
3. During setup, Render will prompt you for the optional secret env vars (satellite + NOAA
   token, same ones as `secrets.env` below) - leave any of them blank to skip that feature;
   everything else works without them.
4. Deploy. You'll get a free `*.onrender.com` URL. Open it on your phone and use your
   browser's "Add to Home Screen" (iOS Safari) or "Install app" (Android Chrome / desktop
   Chrome) to add it like a native app - no app-store account or review needed.

Free-tier notes: the service spins down after inactivity (the first load after a quiet
period takes ~30-60s to wake up), and the filesystem is ephemeral, so the CAIC forecast
archive (`history.db`) resets on redeploys/restarts rather than accumulating forever. If you
want that archive to persist indefinitely, upgrade to a paid Render plan with a persistent
disk (or any host that gives you one) - nothing else about the setup changes.

## Run
    python3 server.py            # live CAIC data (needs internet)
    DEMO=1 python3 server.py     # fake sample zones, for testing the UI
Open http://localhost:8000. No pip installs needed (Python 3.8+).

## Data
All CAIC data comes from the National Avalanche Center's public API (api.avalanche.org). The app
never scrapes avalanche.state.co.us, whose terms of use prohibit robots and data mining.
- Regions + overall ratings: https://api.avalanche.org/v2/public/products/map-layer/CAIC
  (CAIC's 9 forecast regions; no avalanche problems in this layer)
- Sub-zone names per region: https://api.avalanche.org/v2/public/products?type=forecast&center_id=CAIC
- Elevation bands, avalanche problems, bottom line: https://api.avalanche.org/v2/public/product/{id}
- Each forecast the server serves is also saved into history.db (SQLite), so history accumulates
  from the first day you run it. /api/days, /api/forecast?date=YYYY-MM-DD and
  /api/history?zone=ID read it back (no history UI yet).

## Daily forecast file (fetch_caic.py)
`python3 fetch_caic.py` fetches today's forecast (standard library only) and saves it as
`data/caic/YYYY-MM-DD.json` (Colorado date). If today's file already exists it does nothing,
so it is safe to run several times a day. If the fetch fails or any region's forecast isn't
currently valid, it saves nothing and exits non-zero, so the next run retries.
`--force` re-fetches; `--show` prints the newest saved file.

To run it every morning on a Mac, install a launchd agent (see "Scheduling with launchd" below).

## How the server picks the forecast
For today, `server.py` serves the newest `data/caic/*.json` if it is today's file. Otherwise it
fetches live from api.avalanche.org. If that live fetch fails, it serves the newest saved file
with a "may be out of date" banner. A background thread re-checks this at startup and every 30
minutes (`REFRESH_MINUTES=60 python3 server.py` to change it, minimum 5). While a daily file
exists that check is just a local file read. On failure it retries every 5 minutes. The
terminal logs each refresh and says which source it used. Hosted deploys (Render) have no daily
file, so they always use the live fetch.

## Scheduling with launchd
Save this as `~/Library/LaunchAgents/com.bcmapping.fetch-caic.plist`, with the paths changed
to your clone. It runs at 6:15 and 9:15 local time. The second run is a no-op unless the first
one failed. If the Mac was asleep at either time, launchd runs the job on wake.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.bcmapping.fetch-caic</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/python3</string>
    <string>/path/to/bc-mapping-app/fetch_caic.py</string>
  </array>
  <key>WorkingDirectory</key><string>/path/to/bc-mapping-app</string>
  <key>StartCalendarInterval</key>
  <array>
    <dict><key>Hour</key><integer>6</integer><key>Minute</key><integer>15</integer></dict>
    <dict><key>Hour</key><integer>9</integer><key>Minute</key><integer>15</integer></dict>
  </array>
  <key>StandardOutPath</key><string>/path/to/bc-mapping-app/data/fetch-caic.log</string>
  <key>StandardErrorPath</key><string>/path/to/bc-mapping-app/data/fetch-caic.log</string>
</dict>
</plist>
```
Load it with `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.bcmapping.fetch-caic.plist`.
Test it now with `launchctl kickstart -p gui/$(id -u)/com.bcmapping.fetch-caic`. Remove it with
`launchctl bootout gui/$(id -u)/com.bcmapping.fetch-caic`. If the clone is in Downloads,
Documents or Desktop, macOS privacy protection may block the background job. The log will then
show "Operation not permitted". Either move the clone elsewhere (for example `~/bc-mapping-app`),
or give `/usr/bin/python3` Full Disk Access in System Settings > Privacy & Security.

In the browser, while you're viewing today's forecast (not a past date from the date
picker), the page checks the server every 10 minutes and whenever you switch back to the
tab or app, and quietly redraws only if there's new data. The status line shows when the
data was last updated.

Caveat for the free Render plan: the service sleeps after ~15 minutes with no visitors, and
nothing runs while it's asleep. Opening the page wakes it and fetches fresh data right away,
so what you see is still current, but days when nobody opens it won't be archived. To keep
it awake, point a free uptime pinger (for example UptimeRobot or cron-job.org) at your
`*.onrender.com/api/forecast` URL every 10-14 minutes, or use a paid plan.

## Notes / to verify
- Off-season, zones return "no rating" (-1) and no problems.
- The product field names (danger, forecast_avalanche_problems, forecast_zone) and the
  map-layer id == forecast_zone id join were written from docs, not tested against live data.
- Third-party display of avalanche info should not alter its meaning; keep the attribution
  and link back to avalanche.state.co.us.

## Per-slope shading (added)
Slopes inside each zone are colored by aspect (8 compass directions) and elevation band
(above / near / below treeline), computed in the browser from free AWS terrain tiles.
- Cells named in an avalanche problem (e.g. "southwest upper") get that band's danger rating.
- Other cells are shown one level lower (minimum Low/green). If a zone lists no problems,
  every slope gets the band rating.
- Only slopes steeper than the cutoff (default 30 deg) are shaded.
- Treeline is fixed at 11,500 ft; near treeline = 11,250-11,750 ft (edit TREELINE_FT / NEAR_FT in static/index.html).
This is a derived visualization, NOT a CAIC product. CAIC does not publish per-slope ratings.

## Satellite imagery (added)
The "Base map" dropdown has two live-updating satellite options, in addition to the static
USGS imagery (which is NAIP aerial photography, refreshed only about once every 3 years per
USGS's own FAQ - fine for a basemap, but it won't show anything recent).

### Daily, low-res (no setup needed)
"Daily satellite" pulls NASA's VIIRS true-color imagery from their free GIBS service
(~250m/pixel, no account, no API key). It shows yesterday's pass (UTC) - new imagery
lands in GIBS a few hours after capture, and the app rolls over to the new date
automatically if you leave the tab open overnight.

### Weekly, hi-res (needs a free account)
"Weekly satellite" pulls real Sentinel-2 imagery (~10m/pixel, ESA/Copernicus) through a
server-side proxy (`/api/sat-tile/{z}/{x}/{y}` in server.py), so it refreshes to whatever
the most recent cloud-permitting pass is - in practice close to Sentinel-2's own ~5 day
revisit, so roughly weekly. This needs a free Copernicus Data Space Ecosystem account:

1. Create a free account at https://dataspace.copernicus.eu (sign up, verify your email).
2. Go to https://shapps.dataspace.copernicus.eu/dashboard/ and sign in with that account.
3. Create OAuth client credentials: in the dashboard, find the OAuth client / API
   credentials section (a self-service "register new OAuth client" option), create one,
   and copy the **Client ID** and **Client Secret** it gives you immediately - the secret
   is normally only shown once.
4. Create a Sentinel Hub configuration: in the same dashboard, open the Configuration
   Utility, create a new configuration based on the Sentinel-2 L2A data source, and copy
   its **Instance ID**. A default configuration should already include a true-color layer
   (often named `TRUE_COLOR` or `TRUE-COLOR-S2L2A` - check the layer name in that
   configuration's layer list).
5. Open `secrets.env` in this folder (plain text, already created with placeholders - NOT
   committed anywhere, NOT something to paste into a chat) and fill in:
       SH_CLIENT_ID=<your client id>
       SH_CLIENT_SECRET=<your client secret>
       SH_INSTANCE_ID=<your instance id>
       SH_LAYER_NAME=<only change if step 4's layer isn't named TRUE_COLOR>
6. Restart the server and pick "Weekly satellite" from the Base map dropdown. The small
   note under the dropdown will say whether it's working or still missing something.

Free accounts get 10,000 "processing units" per month; the server caches each map tile for
the rest of the day it was first requested, so ordinary panning/zooming reuses cached tiles
instead of spending new ones. This is modified Copernicus Sentinel data.

## Snow depth - SNOTEL (added)
The "Snow depth (SNOTEL)" layer (off by default) plots USDA/NRCS SNOTEL stations statewide,
colored by current snow depth using a 7-step gradient (gray = 0", tan/yellow-green for
shallow, blues for moderate, purple for 60"+). Data comes from NRCS's free AWDB REST API
(no key, open CORS) - station list is fetched once, depth readings use a rolling 7-day
window per station and take the latest actual value, since "today" hasn't always posted
yet. Click a station dot for its exact depth, elevation, and a link to its NRCS station page.
Refreshes every 30 minutes while the layer is on.

## Weather stations (added)
The "Weather stations" layer (off by default) shows NWS official airport/ASOS stations
across Colorado as a broadcast-tower icon. We deliberately only show the ~55 ICAO-coded
(K***) stations (e.g. "KAPA / Denver - Centennial Airport") rather than api.weather.gov's
full 2,000+ station list for the state - the rest are almost all crowd-sourced mesonet
sensors with cryptic IDs ("008BH"), generic names ("5719 HWY 9"), and inconsistent
reporting (~40% returned no live data when sampled). The ICAO set gives clean, recognizable
stations that match a real public forecast page.

Click a station for today's forecast (temperature, conditions, wind speed and direction
shown separately, and the detailed forecast text), pulled live from api.weather.gov's
points -> gridpoint forecast endpoints (no key needed, CORS-open, fetched lazily per click -
nothing is pre-fetched for all 55 stations). The panel also links out to that location's
full forecast at forecast.weather.gov. The station list itself is fetched once and cached,
since airports rarely change; only the forecast is fetched fresh per click.

## Historical weather data (added)
Double-click anywhere on the map (long-press on a phone) to bring up a "See historical data for the area" button,
which opens a full-screen chart view for that point with five time-range tabs: Previous 7
Days, This Month, Past 3 Months, Past 6 Months, and Historical Monthly Trends (a 10+ year
average by calendar month, when the nearby station has that much history). Each tab shows
one range at a time (not a crowded all-at-once view), with a card per metric - snow depth,
new snowfall, precipitation, temperature, cloud coverage, wind speed, wind gust, and wind
direction - each with its own icon, headline stat, and chart.

Three free data sources feed this, chosen per metric/range for whichever actually has the
history:
- **Snow depth, new snowfall (derived from day-over-day depth change), precipitation, and
  temperature** come from the nearest USDA/NRCS SNOTEL station (same free AWDB REST API as
  the Snow depth layer above) - most Colorado SNOTEL stations have decades of daily
  history, so these are available on every tab including Historical Monthly Trends.
- **Wind and cloud data for the Previous 7 Days tab** come from the nearest NWS/ICAO
  airport station (same stations as the Weather stations layer above) - free, no key
  needed, but NWS only retains about a week of observation history, which is why this
  source is only used for that one tab.
- **Wind and cloud data for This Month / Past 3 Months / Past 6 Months / Historical Monthly
  Trends** come from NOAA's National Centers for Environmental Information (NCEI) Climate
  Data Online (CDO) API, via a small server-side proxy (`/api/noaa-wx` in server.py) - this
  is the one piece that needs a free account, since the CDO API requires a token and (like
  the Sentinel Hub setup above) the token should never be shipped to the browser:
  1. Get a free token at https://www.ncdc.noaa.gov/cdo-web/token (just an email address,
     arrives instantly, no approval wait).
  2. Open `secrets.env` in this folder and add:
         NOAA_TOKEN=<your token>
  3. Restart the server. If the token is missing, those four cards show "Connect a free
     NOAA climate token (see README) to see this for this time range/monthly trends"
     instead of an error, and every other card (snow depth, new snowfall, precipitation,
     temperature) still works normally.

NOAA's free tier allows 10,000 requests/day and 5/second; the server paces requests to stay
under that and caches each year of a station's data in memory indefinitely (history doesn't
change), so repeated clicks near the same area don't re-fetch from NOAA each time.

**Station selection for wind data**: the server doesn't just use the literal nearest GHCND
station - most nearby stations in Colorado's network are basic COOP stations that only ever
report temperature/precipitation, with wind coming from a much sparser set of airport-type
stations. `find_nearest_ghcnd_station()` searches specifically for a station that reports
wind (datatypes AWND/WSFG/WSF5/WSF2), widening its search radius more aggressively than the
plain-nearest search, since a wind-reporting station can legitimately be much farther away,
especially out in the backcountry.

**Cloud coverage may often say "No data for this period"** even with wind data working fine
- that's expected, not a bug. Cloud-cover reporting (GHCND's ACMH/ACSH datatypes) is
genuinely rare nationwide; most stations, including many airports, don't report it at all
in this dataset. If no nearby station has it, the cloud card will keep saying "No data for
this period" (distinct from "Connect a free NOAA climate token", which only shows when the
token itself is missing/misconfigured).

Verified live (by Clayton, running the real server with his own NOAA token): wind/cloud
cards correctly distinguish "token not configured" vs. "no data at this station" vs. real
data. If wind speed/gust/direction *still* show "No data for this period" everywhere after
this fix, or numbers look clearly wrong (implausible units, etc.), that's worth flagging -
most likely cause would be a field-name or unit mismatch in `_normalize_ghcnd_day()` in
server.py.

## Routes and offline maps (added)
"Routes & offline maps" in the controls panel (just under Base map):
- **New route**: tap the map to add points. Drag a point to move it; tap a point to delete it,
  insert a point before it, or name it as a waypoint. **Waypoint** drops a named marker on your
  next tap. **Undo** removes the last point. **Save** keeps the route on this device
  (browser localStorage), so routes made on your Mac don't appear on your phone; move one
  across with GPX.
- While drawing, the bar shows distance, climb and descent, high point, the steepest terrain
  the line crosses and how far it runs on 30°+ terrain, plus an elevation profile with a
  slope-angle strip underneath. Elevation comes from the same AWS terrain tiles as the slope
  shading (zoom 14, about 7 m pixels), so steepness is terrain slope from a ~10 m DEM, not a
  measured slope: small cliffs and short rolls can be missed or exaggerated.
- **GPX** exports the route (track with elevations, plus waypoints), which CalTopo, Gaia and
  most GPS apps import. **Import GPX** loads a track or route (big tracks are simplified to
  300 editable points).
- **Download offline map** saves the map tiles around a route: USGS topo to zoom 16 and terrain
  (hillshade, 3D, slope shading, slope readout) to zoom 14 within 0.5, 1 or 2 km of the line,
  about 5 km of context at zooms 8 to 12, and a statewide overview at zooms 5 to 7. USGS
  imagery is optional. A typical day tour is a few hundred tiles, roughly 5 to 15 MB. The
  limit is 5,000 tiles per route. Keep the screen open until it finishes.
- With no signal, the app itself, the saved tiles, your routes and the last forecast the
  device loaded all still work, and the locate button shows your GPS position. Anything
  outside a downloaded area is blank, and SNOTEL, weather, land ownership, history and
  satellite layers need a connection.

How offline works: `static/sw.js` is a service worker. It serves the app from a saved copy
when the network is gone, and serves map tiles from a route's saved copy (Cache Storage,
one cache per route) before going to the network. It never saves tiles just from browsing,
so storage only grows when you download a route. Browsers only allow service workers and GPS
on https pages or `http://localhost`, so offline maps work on the Mac at
http://localhost:8000 and on a phone only from an https address (for example the Render
deploy above), not from `http://<your Mac's IP>:8000`. On iPhone, add the app to the Home
Screen first and download routes from inside the Home Screen app, because it keeps its own
storage separate from Safari.

Tile sources and terms: USGS The National Map basemaps are public domain with no use
restrictions (USGS asks for credit, shown in the map attribution). AWS Terrain Tiles
(Mapzen/Tilezen, Registry of Open Data on AWS) are open data that need attribution, also
shown. Downloads run 4 requests at a time and only fetch tiles the route needs.
