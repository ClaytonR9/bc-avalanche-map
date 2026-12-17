// Route builder + offline route maps.
// Draw a route by tapping the map, see distance / climb / steepest terrain crossed and an
// elevation profile, save it on this device, export or import GPX, and download the map
// tiles around it so the map, hillshade, 3D terrain and slope shading work with no signal.
// Routes are kept in this browser's storage (localStorage); offline tiles in the Cache
// Storage the service worker (sw.js) reads from.
(function () {
'use strict';
const LS_KEY = 'bcRoutes.v1';
const CACHE_PREFIX = 'bc-route-';
const FT = 3.28084, MI = 1609.344;
const COLORADO = [-109.1, 36.9, -102.0, 41.1];
const TILE_URL = {
  topo:    (z, x, y) => `https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/tile/${z}/${y}/${x}`,
  imagery: (z, x, y) => `https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/${z}/${y}/${x}`,
  terrain: (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`,
};
const MAXZ = { topo: 16, imagery: 16, terrain: 14 };   // same max zooms the map's sources use
const AVG_KB = { topo: 25, imagery: 45, terrain: 95 }; // rough per-tile sizes, for the estimate
const MAX_TILES = 5000;
const CONCURRENCY = 4;                                  // stay polite to the tile servers
const SLOPE_BANDS = [[0,10,'#ffffff'],[10,25,'#90ee90'],[25,30,'#fff59d'],[30,35,'#cc5500'],
                     [35,40,'#ff0000'],[40,45,'#800080'],[45,999,'#4169e1']];

let map, deps, routes = [], edit = null, vMarkers = [], wMarkers = [], addWptNext = false;
const downloads = {};   // route id -> { cancel:boolean, done, total }
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const fmtFt = m => Math.round(m * FT).toLocaleString();
const fmtMi = m => (m / MI).toFixed(m < 16 * MI ? 2 : 1);
const fmtMB = b => (b / 1048576).toFixed(b < 10485760 ? 1 : 0) + ' MB';
const offlineOk = () => window.isSecureContext && 'serviceWorker' in navigator && 'caches' in window;

// ---------- storage ----------
function load() { try { routes = JSON.parse(localStorage.getItem(LS_KEY)) || []; } catch (e) { routes = []; } }
function save() {
  try { localStorage.setItem(LS_KEY, JSON.stringify(routes)); }
  catch (e) { alert('Could not save routes on this device: ' + e.message); }
}
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

// ---------- geometry ----------
function hav(a, b) {
  const R = 6371008.8, r = Math.PI / 180;
  const dLat = (b[1] - a[1]) * r, dLng = (b[0] - a[0]) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * r) * Math.cos(b[1] * r) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function lengthM(pts) { let d = 0; for (let i = 1; i < pts.length; i++) d += hav(pts[i - 1], pts[i]); return d; }
// Points every stepM metres along the line, each with its distance from the start.
function densify(pts, stepM) {
  const out = [];
  if (!pts.length) return out;
  let along = 0;
  out.push({ p: pts[0], d: 0 });
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], seg = hav(a, b), n = Math.max(1, Math.ceil(seg / stepM));
    for (let k = 1; k <= n; k++) {
      const t = k / n;
      out.push({ p: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], d: along + seg * t });
    }
    along += seg;
  }
  return out;
}
function lngLatToTile(lng, lat, z) {
  const n = 2 ** z, r = lat * Math.PI / 180;
  return [(lng + 180) / 360 * n, (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n];
}
function bbox(pts) {
  let w = 180, s = 90, e = -180, n = -90;
  pts.forEach(([x, y]) => { w = Math.min(w, x); e = Math.max(e, x); s = Math.min(s, y); n = Math.max(n, y); });
  return [w, s, e, n];
}
// Ramer-Douglas-Peucker, for trimming big imported GPX tracks to an editable point count.
function simplify(pts, maxPts) {
  if (pts.length <= maxPts) return pts;
  const lat0 = pts[0][1] * Math.PI / 180, kx = 111320 * Math.cos(lat0), ky = 110540;
  const P = pts.map(([x, y]) => [x * kx, y * ky]);
  const run = tol => {
    const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
    const stack = [[0, pts.length - 1]];
    while (stack.length) {
      const [i, j] = stack.pop(); let best = -1, bd = tol;
      const [ax, ay] = P[i], [bx, by] = P[j], L = Math.hypot(bx - ax, by - ay) || 1;
      for (let k = i + 1; k < j; k++) {
        const d = Math.abs((bx - ax) * (ay - P[k][1]) - (ax - P[k][0]) * (by - ay)) / L;
        if (d > bd) { bd = d; best = k; }
      }
      if (best > 0) { keep[best] = 1; stack.push([i, best], [best, j]); }
    }
    return pts.filter((_, k) => keep[k]);
  };
  let tol = 5, out = run(tol);
  while (out.length > maxPts && tol < 5000) { tol *= 1.6; out = run(tol); }
  return out;
}

// ---------- elevation / slope along the route (AWS terrain tiles, zoom 14 ~ 7 m pixels) ----------
async function profile(pts) {
  const total = lengthM(pts);
  if (pts.length < 2 || !total) return null;
  const step = Math.max(15, total / 800);
  const samples = densify(pts, step), Z = 14;
  const res = 40075016.686 * Math.cos(pts[0][1] * Math.PI / 180) / (256 * 2 ** Z);
  for (const s of samples) {
    const [fx, fy] = lngLatToTile(s.p[0], s.p[1], Z), tx = Math.floor(fx), ty = Math.floor(fy);
    const elev = await deps.fetchElevTile(Z, tx, ty);
    if (!elev) { s.e = null; continue; }
    const px = Math.min(255, Math.max(0, (fx - tx) * 256)), py = Math.min(255, Math.max(0, (fy - ty) * 256));
    const x0 = Math.min(254, Math.floor(px)), y0 = Math.min(254, Math.floor(py)), ax = px - x0, ay = py - y0;
    const E = (x, y) => elev[y * 256 + x];
    s.e = E(x0, y0) * (1 - ax) * (1 - ay) + E(x0 + 1, y0) * ax * (1 - ay)
        + E(x0, y0 + 1) * (1 - ax) * ay + E(x0 + 1, y0 + 1) * ax * ay;
    const xl = Math.max(0, x0 - 1), xr = Math.min(255, x0 + 1), yu = Math.max(0, y0 - 1), yd = Math.min(255, y0 + 1);
    const gx = (E(xr, y0) - E(xl, y0)) / ((xr - xl) * res), gy = (E(x0, yu) - E(x0, yd)) / ((yd - yu) * res);
    s.slope = Math.atan(Math.hypot(gx, gy)) * 180 / Math.PI;
  }
  const ok = samples.filter(s => s.e != null);
  if (!ok.length) return { distM: total, samples, missing: true };
  // climb/descent with a 4 m dead band so DEM noise doesn't inflate the totals
  let gain = 0, loss = 0, ref = ok[0].e, steep = 0, maxSlope = 0;
  for (let i = 0; i < ok.length; i++) {
    const s = ok[i];
    if (s.e - ref > 4) { gain += s.e - ref; ref = s.e; } else if (ref - s.e > 4) { loss += ref - s.e; ref = s.e; }
    maxSlope = Math.max(maxSlope, s.slope || 0);
    if (i && s.slope >= 30) steep += s.d - ok[i - 1].d;
  }
  return { distM: total, gainM: gain, lossM: loss, maxM: Math.max(...ok.map(s => s.e)),
           minM: Math.min(...ok.map(s => s.e)), maxSlope, steepM: steep, samples,
           missing: ok.length < samples.length };
}
function statsText(st, distOnly) {
  if (!st) return 'Add at least two points.';
  let t = `${fmtMi(st.distM)} mi`;
  if (distOnly || st.gainM == null) return t + (distOnly ? ' · working out elevation…' : ' · elevation unavailable');
  t += ` · +${fmtFt(st.gainM)} / −${fmtFt(st.lossM)} ft · high ${fmtFt(st.maxM)} ft · steepest ${Math.round(st.maxSlope)}°`;
  if (st.steepM > 0) t += ` · ${fmtMi(st.steepM)} mi on 30°+`;
  if (st.missing) t += ' · some elevation missing';
  return t;
}
function profileSvg(st) {
  if (!st || !st.samples) return '';
  const ok = st.samples.filter(s => s.e != null);
  if (ok.length < 2) return '';
  const W = 300, H = 70, B = 6, lo = st.minM, hi = Math.max(st.maxM, lo + 10), D = st.distM || 1;
  const X = d => (d / D * W).toFixed(1), Y = e => (H - (e - lo) / (hi - lo) * (H - 4) - 2).toFixed(1);
  let line = ok.map((s, i) => `${i ? 'L' : 'M'}${X(s.d)},${Y(s.e)}`).join('');
  let strip = '';
  for (let i = 1; i < ok.length; i++) {
    const c = (SLOPE_BANDS.find(b => ok[i].slope >= b[0] && ok[i].slope < b[1]) || SLOPE_BANDS[0])[2];
    strip += `<rect x="${X(ok[i - 1].d)}" y="${H + 2}" width="${Math.max(0.6, X(ok[i].d) - X(ok[i - 1].d)).toFixed(1)}" height="${B}" fill="${c}"/>`;
  }
  return `<svg viewBox="0 0 ${W} ${H + B + 4}" width="100%" class="rtProfile" role="img" aria-label="Elevation profile">
    <path d="${line}L${W},${H}L0,${H}Z" fill="#1971c233"/><path d="${line}" fill="none" stroke="#1971c2" stroke-width="1.6"/>
    <text x="2" y="10" font-size="9" fill="currentColor">${fmtFt(hi)} ft</text>
    <text x="2" y="${H - 3}" font-size="9" fill="currentColor">${fmtFt(lo)} ft</text>
    <rect x="0" y="${H + 2}" width="${W}" height="${B}" fill="none" stroke="currentColor" stroke-opacity=".3"/>${strip}</svg>
    <div class="small">Strip under the profile: terrain slope angle along the route (same colors as slope angle shading).</div>`;
}

// ---------- map layers ----------
function routeFeature(r, extra) {
  return { type: 'Feature', properties: Object.assign({ id: r.id, name: r.name }, extra || {}),
           geometry: { type: 'LineString', coordinates: r.pts } };
}
function refreshLayers() {
  if (!map.getSource('routes')) return;
  const vis = routes.filter(r => r.visible !== false && r.pts.length > 1 && !(edit && edit.id === r.id));
  map.getSource('routes').setData({ type: 'FeatureCollection', features: vis.map(r => routeFeature(r)) });
  const w = [];
  vis.forEach(r => (r.wpts || []).forEach(p => w.push({ type: 'Feature', properties: { name: p.name },
    geometry: { type: 'Point', coordinates: [p.lng, p.lat] } })));
  map.getSource('route-wpts').setData({ type: 'FeatureCollection', features: w });
  map.getSource('route-edit').setData({ type: 'FeatureCollection',
    features: edit && edit.pts.length > 1 ? [routeFeature(edit)] : [] });
}
function addLayers() {
  map.addSource('routes', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addSource('route-wpts', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addSource('route-edit', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  const lineLayout = { 'line-cap': 'round', 'line-join': 'round' };
  map.addLayer({ id: 'routes-casing', type: 'line', source: 'routes', layout: lineLayout,
    paint: { 'line-color': '#fff', 'line-width': 6, 'line-opacity': 0.85 } });
  map.addLayer({ id: 'routes-line', type: 'line', source: 'routes', layout: lineLayout,
    paint: { 'line-color': '#e8590c', 'line-width': 3.5 } });
  map.addLayer({ id: 'route-edit-casing', type: 'line', source: 'route-edit', layout: lineLayout,
    paint: { 'line-color': '#fff', 'line-width': 6 } });
  map.addLayer({ id: 'route-edit-line', type: 'line', source: 'route-edit', layout: lineLayout,
    paint: { 'line-color': '#1971c2', 'line-width': 3.5 } });
  map.addLayer({ id: 'route-wpt-dot', type: 'circle', source: 'route-wpts',
    paint: { 'circle-radius': 5, 'circle-color': '#ffd43b', 'circle-stroke-color': '#111', 'circle-stroke-width': 1.5 } });
  map.addLayer({ id: 'route-wpt-label', type: 'symbol', source: 'route-wpts',
    layout: { 'text-field': ['get', 'name'], 'text-size': 12, 'text-font': ['Open Sans Semibold'],
              'text-anchor': 'left', 'text-offset': [0.8, 0], 'text-optional': true },
    paint: { 'text-color': '#111', 'text-halo-color': '#fff', 'text-halo-width': 1.5 } });
  map.on('click', 'routes-line', e => {
    if (edit) return;
    const r = routes.find(x => x.id === e.features[0].properties.id);
    if (!r) return;
    new maplibregl.Popup({ closeButton: true }).setLngLat(e.lngLat)
      .setHTML(`<b>${esc(r.name)}</b><div class="small">${esc(statsText(r.stats))}</div>`).addTo(map);
  });
  map.on('mouseenter', 'routes-line', () => { if (!edit) map.getCanvas().style.cursor = 'pointer'; });
  map.on('mouseleave', 'routes-line', () => { map.getCanvas().style.cursor = edit ? 'crosshair' : ''; });
  refreshLayers();
}

// ---------- editing ----------
function startEdit(r) {
  if (edit) return;
  edit = r ? JSON.parse(JSON.stringify(r)) : { id: newId(), name: 'Route ' + (routes.length + 1), pts: [], wpts: [], isNew: true };
  $('rtName').value = edit.name;
  $('routeBar').style.display = 'block';
  document.body.classList.add('rtEditing');
  map.getCanvas().style.cursor = 'crosshair';
  if (deps.onEditStart) deps.onEditStart();
  rebuildMarkers();
  refreshLayers();
  recompute();
  if (r && r.pts.length) fit(r.pts);
}
function endEdit() {
  vMarkers.forEach(m => m.remove()); wMarkers.forEach(m => m.remove());
  vMarkers = []; wMarkers = []; edit = null; addWptNext = false;
  $('rtWpt').classList.remove('on');
  $('routeBar').style.display = 'none';
  document.body.classList.remove('rtEditing');
  map.getCanvas().style.cursor = '';
  refreshLayers();
  renderList();
}
function vertexEl(i, n) {
  const el = document.createElement('div');
  el.className = 'rtVertex' + (i === 0 ? ' start' : i === n - 1 ? ' end' : '');
  el.title = 'Drag to move. Tap for options.';
  return el;
}
function rebuildMarkers() {
  vMarkers.forEach(m => m.remove()); wMarkers.forEach(m => m.remove());
  vMarkers = edit.pts.map((p, i) => {
    const m = new maplibregl.Marker({ element: vertexEl(i, edit.pts.length), draggable: true }).setLngLat(p).addTo(map);
    let dragged = 0;
    m.on('drag', () => { const ll = m.getLngLat(); edit.pts[i] = [ll.lng, ll.lat]; refreshLayers(); });
    m.on('dragend', () => { dragged = Date.now(); recompute(); });
    m.getElement().addEventListener('click', ev => { ev.stopPropagation(); if (Date.now() - dragged > 300) vertexMenu(i); });
    return m;
  });
  wMarkers = edit.wpts.map((w, i) => {
    const el = document.createElement('div'); el.className = 'rtWptMarker'; el.title = w.name;
    const m = new maplibregl.Marker({ element: el, draggable: true }).setLngLat([w.lng, w.lat]).addTo(map);
    m.on('dragend', () => { const ll = m.getLngLat(); w.lng = ll.lng; w.lat = ll.lat; });
    el.addEventListener('click', ev => { ev.stopPropagation(); wptMenu(i); });
    return m;
  });
}
function menuPopup(lngLat, html, wire) {
  const div = document.createElement('div'); div.className = 'rtMenu'; div.innerHTML = html;
  const pop = new maplibregl.Popup({ closeButton: true, offset: 12 }).setLngLat(lngLat).setDOMContent(div).addTo(map);
  wire(div, pop);
}
function vertexMenu(i) {
  menuPopup(edit.pts[i], `<div class="small">Point ${i + 1} of ${edit.pts.length}</div>
    <button data-a="del">Delete point</button><button data-a="ins">Add point before</button><button data-a="wpt">Name as waypoint</button>`,
  (div, pop) => div.onclick = ev => {
    const a = ev.target.dataset.a; if (!a) return; pop.remove();
    if (a === 'del') edit.pts.splice(i, 1);
    if (a === 'ins' && i > 0) { const p = edit.pts[i - 1], q = edit.pts[i]; edit.pts.splice(i, 0, [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]); }
    if (a === 'wpt') { const name = prompt('Waypoint name', ''); if (name) edit.wpts.push({ lng: edit.pts[i][0], lat: edit.pts[i][1], name }); }
    rebuildMarkers(); refreshLayers(); recompute();
  });
}
function wptMenu(i) {
  const w = edit.wpts[i];
  menuPopup([w.lng, w.lat], `<b>${esc(w.name)}</b><button data-a="ren">Rename</button><button data-a="del">Delete waypoint</button>`,
  (div, pop) => div.onclick = ev => {
    const a = ev.target.dataset.a; if (!a) return; pop.remove();
    if (a === 'del') edit.wpts.splice(i, 1);
    if (a === 'ren') { const n = prompt('Waypoint name', w.name); if (n) w.name = n; }
    rebuildMarkers();
  });
}
function onMapClick(e) {
  if (!edit) return;
  const p = [e.lngLat.lng, e.lngLat.lat];
  if (addWptNext) {
    addWptNext = false; $('rtWpt').classList.remove('on');
    const name = prompt('Waypoint name', 'Waypoint ' + (edit.wpts.length + 1));
    if (name) { edit.wpts.push({ lng: p[0], lat: p[1], name }); rebuildMarkers(); }
    return;
  }
  edit.pts.push(p);
  rebuildMarkers(); refreshLayers(); recompute();
}
let recomputeToken = 0;
async function recompute() {
  const tok = ++recomputeToken;
  if (!edit || edit.pts.length < 2) { edit && (edit.stats = null); $('rtStats').textContent = statsText(null); $('rtProfileBox').innerHTML = ''; return; }
  $('rtStats').textContent = statsText({ distM: lengthM(edit.pts) }, true);
  const st = await profile(edit.pts);
  if (tok !== recomputeToken || !edit) return;
  edit.stats = st;
  $('rtStats').textContent = statsText(st);
  $('rtProfileBox').innerHTML = profileSvg(st);
}
function stripStats(st) {   // keep saved routes small: summary numbers only
  if (!st) return null;
  const { samples, ...rest } = st; return rest;
}
function saveEdit() {
  if (edit.pts.length < 2) return alert('Add at least two points to save a route.');
  edit.name = $('rtName').value.trim() || edit.name;
  const old = routes.find(r => r.id === edit.id);
  const r = { id: edit.id, name: edit.name, pts: edit.pts, wpts: edit.wpts, stats: stripStats(edit.stats),
              created: old ? old.created : new Date().toISOString(), updated: new Date().toISOString(),
              visible: true, offline: old ? old.offline : null };
  if (old && old.offline && JSON.stringify(old.pts) !== JSON.stringify(r.pts)) r.offline = Object.assign({}, old.offline, { stale: true });
  if (old) routes[routes.indexOf(old)] = r; else routes.push(r);
  save(); endEdit();
  if (!r.stats) profile(r.pts).then(st => { r.stats = stripStats(st); save(); renderList(); });
}

// ---------- GPX ----------
const xmlEsc = s => String(s).replace(/[<>&'"]/g, c => ({'<':'&lt;','>':'&gt;','&':'&amp;',"'":'&apos;','"':'&quot;'}[c]));
async function toGpx(r) {
  const st = await profile(r.pts);
  const trk = st && st.samples ? st.samples : r.pts.map(p => ({ p }));
  const pt = (tag, p, e, name) => `<${tag} lat="${p[1].toFixed(6)}" lon="${p[0].toFixed(6)}">` +
    (e != null ? `<ele>${e.toFixed(1)}</ele>` : '') + (name ? `<name>${xmlEsc(name)}</name>` : '') + `</${tag}>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="BC Mapping route builder" xmlns="http://www.topografix.com/GPX/1/1">
<metadata><name>${xmlEsc(r.name)}</name><time>${new Date().toISOString()}</time></metadata>
${(r.wpts || []).map(w => pt('wpt', [w.lng, w.lat], null, w.name)).join('\n')}
<rte><name>${xmlEsc(r.name)}</name>
${r.pts.map(p => pt('rtept', p)).join('\n')}
</rte>
<trk><name>${xmlEsc(r.name)}</name><trkseg>
${trk.map(s => pt('trkpt', s.p, s.e)).join('\n')}
</trkseg></trk>
</gpx>`;
}
async function exportGpx(r) {
  const blob = new Blob([await toGpx(r)], { type: 'application/gpx+xml' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (r.name.replace(/[^\w\- ]+/g, '').trim() || 'route') + '.gpx';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
function parseGpx(text, fallbackName) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('That file is not valid GPX.');
  const ll = el => [parseFloat(el.getAttribute('lon')), parseFloat(el.getAttribute('lat'))];
  const nameOf = el => { const n = el.getElementsByTagName('name')[0]; return n ? n.textContent.trim() : ''; };
  let pts = [...doc.getElementsByTagName('trkpt')].map(ll);
  if (pts.length < 2) pts = [...doc.getElementsByTagName('rtept')].map(ll);
  pts = pts.filter(p => isFinite(p[0]) && isFinite(p[1]));
  if (pts.length < 2) throw new Error('No track or route with at least two points in that file.');
  const wpts = [...doc.getElementsByTagName('wpt')].map(el => { const [lng, lat] = ll(el); return { lng, lat, name: nameOf(el) || 'Waypoint' }; })
    .filter(w => isFinite(w.lng) && isFinite(w.lat));
  const meta = doc.getElementsByTagName('metadata')[0], trkEl = doc.getElementsByTagName('trk')[0] || doc.getElementsByTagName('rte')[0];
  const name = (meta && nameOf(meta)) || (trkEl && nameOf(trkEl)) || fallbackName;
  return { name, pts: simplify(pts, 300).map(p => [+p[0].toFixed(6), +p[1].toFixed(6)]), wpts };
}
async function importGpx(file) {
  try {
    const g = parseGpx(await file.text(), file.name.replace(/\.gpx$/i, ''));
    const r = { id: newId(), name: g.name, pts: g.pts, wpts: g.wpts, created: new Date().toISOString(),
                updated: new Date().toISOString(), visible: true, offline: null, stats: null };
    routes.push(r); save(); renderList(); refreshLayers(); fit(r.pts);
    r.stats = stripStats(await profile(r.pts)); save(); renderList();
  } catch (e) { alert('Could not import that GPX: ' + e.message); }
}

// ---------- offline tiles ----------
function corridorTiles(z, pts, bufferM, set, kind) {
  const tileM = 40075016.686 * Math.cos(pts[0][1] * Math.PI / 180) / 2 ** z;
  const samples = pts.length > 1 ? densify(pts, Math.max(50, Math.min(tileM, bufferM) / 2)) : [{ p: pts[0] }];
  const max = 2 ** z - 1;
  for (const { p } of samples) {
    const dLat = bufferM / 110540, dLng = bufferM / (111320 * Math.cos(p[1] * Math.PI / 180));
    const [x0, y0] = lngLatToTile(p[0] - dLng, p[1] + dLat, z), [x1, y1] = lngLatToTile(p[0] + dLng, p[1] - dLat, z);
    for (let x = Math.max(0, Math.floor(x0)); x <= Math.min(max, Math.floor(x1)); x++)
      for (let y = Math.max(0, Math.floor(y0)); y <= Math.min(max, Math.floor(y1)); y++) set.add(TILE_URL[kind](z, x, y));
  }
}
// Which tiles to save: a statewide overview (zooms 5-7) so the app opens onto a map, ~5 km of
// context around the route (zooms 8-12) and full detail within bufferM of the line (13 up).
function tileList(r, opts) {
  const kinds = ['topo', 'terrain'].concat(opts.imagery ? ['imagery'] : []);
  const byKind = {};
  for (const kind of kinds) {
    const set = new Set();
    for (let z = 5; z <= 7; z++) corridorTiles(z, [[(COLORADO[0] + COLORADO[2]) / 2, (COLORADO[1] + COLORADO[3]) / 2]], 300000, set, kind);
    for (let z = 8; z <= Math.min(12, MAXZ[kind]); z++) corridorTiles(z, r.pts, Math.max(5000, opts.bufferM), set, kind);
    for (let z = 13; z <= MAXZ[kind]; z++) corridorTiles(z, r.pts, opts.bufferM, set, kind);
    byKind[kind] = [...set];
  }
  const urls = kinds.flatMap(k => byKind[k]);
  const estBytes = kinds.reduce((t, k) => t + byKind[k].length * AVG_KB[k] * 1024, 0);
  return { urls, estBytes };
}
async function download(r, opts) {
  const { urls } = tileList(r, opts);
  if (urls.length > MAX_TILES) return alert(`That's ${urls.length.toLocaleString()} tiles, over the ${MAX_TILES.toLocaleString()} limit. Use a smaller buffer or split the route.`);
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  // make sure the offline worker (and its copy of the app itself) is in place first
  await Promise.race([navigator.serviceWorker.ready, new Promise(res => setTimeout(res, 5000))]);
  // New downloads go into a fresh cache; the previous one is only removed once this finishes,
  // so a re-download that fails halfway (e.g. signal lost) never wipes a working offline map.
  const cacheName = CACHE_PREFIX + r.id + '-' + Date.now().toString(36);
  const cache = await caches.open(cacheName);
  const job = downloads[r.id] = { cancel: false, done: 0, total: urls.length, failed: 0, bytes: 0 };
  renderList();
  let next = 0;
  async function worker() {
    while (!job.cancel && next < urls.length) {
      const url = urls[next++];
      try {
        let hit = await caches.match(url, { ignoreVary: true });
        if (!hit) {
          let resp;
          for (let attempt = 0; attempt < 2 && !(resp && resp.ok); attempt++) {
            try { resp = await fetch(url, { mode: 'cors', credentials: 'omit' }); } catch (e) { resp = null; }
          }
          if (!resp || !resp.ok) { job.failed++; continue; }
          await cache.put(url, resp.clone());
          hit = resp;
        } else await cache.put(url, hit.clone());
        job.bytes += (await hit.blob()).size;
      } catch (e) { job.failed++; }
      finally { job.done++; updateProgress(r.id); }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  delete downloads[r.id];
  if (job.cancel) { await caches.delete(cacheName); renderList(); return; }
  await deleteRouteCaches(r.id, cacheName);
  r.offline = { cache: cacheName, tiles: job.done - job.failed, failed: job.failed, bytes: job.bytes, at: new Date().toISOString(),
                bufferM: opts.bufferM, imagery: !!opts.imagery };
  save(); renderList();
}
async function deleteRouteCaches(id, keep) {
  for (const k of await caches.keys()) if ((k === CACHE_PREFIX + id || k.startsWith(CACHE_PREFIX + id + '-')) && k !== keep) await caches.delete(k);
}
async function removeOffline(r) {
  await deleteRouteCaches(r.id);
  r.offline = null; save(); renderList();
}
function updateProgress(id) {
  const job = downloads[id], el = document.querySelector(`[data-rt="${id}"] .rtProg`);
  if (!job || !el) return;
  el.innerHTML = `<progress max="${job.total}" value="${job.done}"></progress>
    <div class="small">${job.done.toLocaleString()} of ${job.total.toLocaleString()} tiles · ${fmtMB(job.bytes)}${job.failed ? ` · ${job.failed} failed` : ''}</div>`;
}

// ---------- list UI ----------
function fit(pts) {
  if (!pts.length) return;
  const [w, s, e, n] = bbox(pts);
  map.fitBounds([[w, s], [e, n]], { padding: 60, maxZoom: 15, duration: 600 });
}
function offlineLine(r) {
  if (downloads[r.id]) return '';
  if (!r.offline) return '<span class="small">Not saved for offline use.</span>';
  const o = r.offline, d = new Date(o.at);
  return `<span class="small" style="color:${o.stale ? '#b7791f' : '#2f9e44'}">${o.stale ? 'Offline map is for the old line. Update it.' : 'Offline map saved'}
    · ${o.tiles.toLocaleString()} tiles · ${fmtMB(o.bytes)} · ${d.toLocaleDateString()}${o.failed ? ` · ${o.failed} tiles failed` : ''}</span>`;
}
function renderList() {
  const box = $('rtList');
  if (!box) return;
  if (!routes.length) { box.innerHTML = '<div class="small" style="margin-top:6px">No routes yet. Tap New route, then tap the map to add points.</div>'; return; }
  box.innerHTML = routes.map(r => `<div class="rtItem" data-rt="${r.id}">
    <div class="rtHead"><input type="checkbox" data-a="vis" ${r.visible !== false ? 'checked' : ''} title="Show on map"><b>${esc(r.name)}</b></div>
    <div class="small">${esc(statsText(r.stats || { distM: lengthM(r.pts) }))}</div>
    <div>${offlineLine(r)}</div>
    <div class="rtProg"></div>
    <div class="rtBtns">
      <button data-a="zoom">Zoom to</button><button data-a="edit">Edit</button><button data-a="gpx">GPX</button>
      ${downloads[r.id] ? '<button data-a="cancel">Stop download</button>'
        : `<button data-a="off">${r.offline ? (r.offline.stale ? 'Update offline map' : 'Offline map…') : 'Download offline map…'}</button>`}
      <button data-a="del">Delete</button>
    </div>
    <div class="rtOffBox"></div>
  </div>`).join('');
  Object.keys(downloads).forEach(updateProgress);
}
function offlineBox(r, item) {
  const box = item.querySelector('.rtOffBox');
  if (box.innerHTML) { box.innerHTML = ''; return; }
  if (!offlineOk()) {
    box.innerHTML = '<div class="small rtWarn">Offline maps need the app opened from an https address or from http://localhost on this device. Over a plain http:// address (like your Mac\'s IP on Wi-Fi) the browser won\'t allow them.</div>';
    return;
  }
  const cur = r.offline || {};
  box.innerHTML = `<label>Detail around the route</label>
    <select data-k="buf"><option value="500">0.5 km each side</option><option value="1000">1 km each side</option><option value="2000">2 km each side</option></select>
    <label style="display:flex;gap:6px;align-items:center;color:var(--fg)"><input type="checkbox" data-k="img"> Include USGS imagery too</label>
    <div class="small rtEst"></div>
    <div class="row"><button data-a="go" class="on">${r.offline ? 'Re-download' : 'Download'}</button>${r.offline ? '<button data-a="rmoff">Remove offline map</button>' : ''}</div>
    <div class="small">Keep this screen open until it finishes. Topo map up to zoom 16 and terrain (hillshade, 3D, slope shading) up to zoom 14 near the route, plus a statewide overview.</div>`;
  box.querySelector('[data-k=buf]').value = String(cur.bufferM || 1000);
  box.querySelector('[data-k=img]').checked = !!cur.imagery;
  const opts = () => ({ bufferM: +box.querySelector('[data-k=buf]').value, imagery: box.querySelector('[data-k=img]').checked });
  const est = () => { const t = tileList(r, opts());
    box.querySelector('.rtEst').textContent = `About ${t.urls.length.toLocaleString()} tiles, roughly ${fmtMB(t.estBytes)}.` +
      (t.urls.length > MAX_TILES ? ` That's over the ${MAX_TILES.toLocaleString()}-tile limit.` : ''); };
  box.onchange = est; est();
  box.onclick = ev => {
    const a = ev.target.dataset.a;
    if (a === 'go') { const o = opts(); box.innerHTML = ''; download(r, o); }
    if (a === 'rmoff') { box.innerHTML = ''; removeOffline(r); }
  };
}
function onListClick(ev) {
  const item = ev.target.closest('.rtItem'); if (!item) return;
  const r = routes.find(x => x.id === item.dataset.rt); if (!r) return;
  const a = ev.target.dataset.a;
  if (a === 'vis') { r.visible = ev.target.checked; save(); refreshLayers(); }
  if (a === 'zoom') { r.visible = true; save(); refreshLayers(); renderList(); fit(r.pts); if (deps.onFocusMap) deps.onFocusMap(); }
  if (a === 'edit') startEdit(r);
  if (a === 'gpx') exportGpx(r);
  if (a === 'off') offlineBox(r, item);
  if (a === 'cancel' && downloads[r.id]) downloads[r.id].cancel = true;
  if (a === 'del' && confirm(`Delete "${r.name}"${r.offline ? ' and its offline map' : ''}?`)) {
    if (downloads[r.id]) downloads[r.id].cancel = true;
    routes.splice(routes.indexOf(r), 1); save();
    if ('caches' in window) deleteRouteCaches(r.id);
    renderList(); refreshLayers();
  }
}

// ---------- offline indicator ----------
function updateOnline() {
  const b = $('offlineBadge'); if (!b) return;
  b.style.display = navigator.onLine ? 'none' : 'block';
}

function init(m, d) {
  map = m; deps = d || {};
  load();
  addLayers();
  map.on('click', onMapClick);
  $('rtNew').onclick = () => startEdit(null);
  $('rtImport').onclick = () => $('rtImportFile').click();
  $('rtImportFile').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) importGpx(f); };
  $('rtList').onclick = onListClick;
  $('rtUndo').onclick = () => { if (edit && edit.pts.length) { edit.pts.pop(); rebuildMarkers(); refreshLayers(); recompute(); } };
  $('rtWpt').onclick = () => { addWptNext = !addWptNext; $('rtWpt').classList.toggle('on', addWptNext); };
  $('rtSave').onclick = saveEdit;
  $('rtCancel').onclick = () => { if (!edit.pts.length || confirm('Discard changes to this route?')) endEdit(); };
  window.addEventListener('online', updateOnline); window.addEventListener('offline', updateOnline);
  updateOnline();
  renderList();
}

window.BCRoutes = { init, isEditing: () => !!edit,
  // exposed for tests
  _t: { tileList, parseGpx, toGpx, profile, simplify, lengthM, routes: () => routes } };
})();
