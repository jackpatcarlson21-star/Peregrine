import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import sharp from 'sharp';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;

// ── helpers ────────────────────────────────────────────────────────────────────

function latLngToMerc(lat, lng) {
  const R = 6378137;
  return {
    x: R * (lng * Math.PI / 180),
    y: R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI / 180) / 2)),
  };
}

function mercToLatLng(x, y) {
  const R = 6378137;
  return {
    lat: (2 * Math.atan(Math.exp(y / R)) - Math.PI / 2) * (180 / Math.PI),
    lng: (x / R) * (180 / Math.PI),
  };
}

// Targets orange (45-50 dBZ), red (50-60 dBZ), and magenta (60+ dBZ)
// in the standard NEXRAD reflectivity colormap served by RIDGE2.
function isHighDbz(r, g, b, a) {
  if (a < 100) return false;
  if (r > 200 && g > 60  && g < 160 && b < 50)  return true; // orange
  if (r > 150 && g < 80  && b < 80)              return true; // red
  if (r > 150 && g < 80  && b > 100)             return true; // magenta
  return false;
}

function findClusters(activeGrid, gridW, gridH) {
  const visited = new Uint8Array(gridW * gridH);
  const clusters = [];

  for (let y = 0; y < gridH; y++) {
    for (let x = 0; x < gridW; x++) {
      if (!activeGrid[y * gridW + x] || visited[y * gridW + x]) continue;
      const cells = [];
      const stack = [[x, y]];
      while (stack.length) {
        const [cx, cy] = stack.pop();
        if (cx < 0 || cx >= gridW || cy < 0 || cy >= gridH) continue;
        const idx = cy * gridW + cx;
        if (visited[idx] || !activeGrid[idx]) continue;
        visited[idx] = 1;
        cells.push([cx, cy]);
        stack.push([cx + 1, cy], [cx - 1, cy], [cx, cy + 1], [cx, cy - 1]);
      }
      if (cells.length >= 2) {
        clusters.push({
          cx: cells.reduce((s, [x]) => s + x, 0) / cells.length,
          cy: cells.reduce((s, [, y]) => s + y, 0) / cells.length,
          size: cells.length,
        });
      }
    }
  }

  return clusters.sort((a, b) => b.size - a.size).slice(0, 8);
}

async function parseTimesFromXml(xml) {
  const dimMatch = xml.match(/Dimension[^>]+name="time"[^>]*>([\s\S]*?)<\/Dimension>/i);
  if (!dimMatch) return [];
  const raw = dimMatch[1].trim();
  if (raw.includes(',')) return raw.split(',').map(t => t.trim()).filter(Boolean);
  if (raw.includes('/')) {
    const [start, end, period] = raw.split('/');
    const m = period?.match(/PT?(\d+(?:\.\d+)?)M/);
    if (!m) return [];
    const step = parseFloat(m[1]) * 60000;
    let t = new Date(start).getTime();
    const endT = new Date(end).getTime();
    const times = [];
    while (t <= endT && times.length < 60) {
      times.push(new Date(t).toISOString().replace('.000Z', 'Z'));
      t += step;
    }
    return times;
  }
  return [];
}

// ── /api/radar/times ───────────────────────────────────────────────────────────

app.get('/api/radar/times', async (req, res) => {
  const { station } = req.query;
  if (!station || !/^[A-Za-z0-9]{3,5}$/.test(station)) {
    return res.status(400).json({ error: 'Invalid station' });
  }
  try {
    const url = `https://opengeo.ncep.noaa.gov/geoserver/${station.toLowerCase()}/wms?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetCapabilities`;
    const r = await fetch(url);
    if (!r.ok) throw new Error(`NOAA responded ${r.status}`);
    const xml = await r.text();

    const times = await parseTimesFromXml(xml);

    let elevations = ['0.5'];
    const elevMatch = xml.match(/Dimension[^>]+name="elevation"[^>]*>([\s\S]*?)<\/Dimension>/i);
    if (elevMatch) {
      const elevRaw = elevMatch[1].trim();
      if (elevRaw.includes(',')) {
        elevations = elevRaw.split(',').map(e => e.trim()).filter(Boolean);
      } else if (elevRaw) {
        elevations = [elevRaw.trim()];
      }
    }

    res.json({ times, elevations });
  } catch (e) {
    res.status(500).json({ error: e.message, times: [] });
  }
});

// ── /api/radar/tracks ─────────────────────────────────────────────────────────
// Fetches the last 4 radar frames as images, finds high-reflectivity clusters,
// tracks their centroids across time, and returns extrapolated future paths.

const IMG_SIZE = 256;
const GRID_DIV = 16;
const RADIUS_M = 280000; // ~280 km — just inside WSR-88D max range

app.get('/api/radar/tracks', async (req, res) => {
  const { station, lat, lng, product = 'sr_bref', elevation = '0.5' } = req.query;
  if (!station || !lat || !lng) return res.status(400).json({ error: 'Missing params' });

  const sLat = parseFloat(lat);
  const sLng = parseFloat(lng);
  const center = latLngToMerc(sLat, sLng);
  const minX = center.x - RADIUS_M, maxX = center.x + RADIUS_M;
  const minY = center.y - RADIUS_M, maxY = center.y + RADIUS_M;

  const cellW = IMG_SIZE / GRID_DIV;
  const cellH = IMG_SIZE / GRID_DIV;

  const pixToLatLng = (px, py) => {
    const x = minX + (px / IMG_SIZE) * (maxX - minX);
    const y = maxY - (py / IMG_SIZE) * (maxY - minY);
    return mercToLatLng(x, y);
  };

  try {
    // Get timestamps
    const capUrl = `https://opengeo.ncep.noaa.gov/geoserver/${station.toLowerCase()}/wms?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetCapabilities`;
    const capRes = await fetch(capUrl);
    if (!capRes.ok) throw new Error(`Capabilities fetch failed: ${capRes.status}`);
    const xml = await capRes.text();
    const allTimes = await parseTimesFromXml(xml);
    const times = allTimes.slice(-4);
    if (times.length < 2) return res.json({ tracks: [] });

    const layerName = `${station.toLowerCase()}_${product}`;
    const frameData = [];

    for (const time of times) {
      const wmsUrl =
        `https://opengeo.ncep.noaa.gov/geoserver/${station.toLowerCase()}/wms?` +
        `SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap` +
        `&LAYERS=${layerName}&STYLES=` +
        `&CRS=EPSG:3857&BBOX=${minX},${minY},${maxX},${maxY}` +
        `&WIDTH=${IMG_SIZE}&HEIGHT=${IMG_SIZE}` +
        `&FORMAT=image/png&TRANSPARENT=true` +
        `&TIME=${time}&ELEVATION=${elevation}`;

      const imgRes = await fetch(wmsUrl);
      if (!imgRes.ok) continue;

      const buf = Buffer.from(await imgRes.arrayBuffer());
      const { data } = await sharp(buf).raw().ensureAlpha().toBuffer({ resolveWithObject: true });

      // Build coarse boolean grid of high-dBZ cells
      const activeGrid = new Uint8Array(GRID_DIV * GRID_DIV);
      const cellCounts = new Uint16Array(GRID_DIV * GRID_DIV);
      const highCounts = new Uint16Array(GRID_DIV * GRID_DIV);

      for (let py = 0; py < IMG_SIZE; py++) {
        for (let px = 0; px < IMG_SIZE; px++) {
          const base = (py * IMG_SIZE + px) * 4;
          const gx = Math.floor(px / cellW);
          const gy = Math.floor(py / cellH);
          const gi = gy * GRID_DIV + gx;
          cellCounts[gi]++;
          if (isHighDbz(data[base], data[base + 1], data[base + 2], data[base + 3])) {
            highCounts[gi]++;
          }
        }
      }

      for (let i = 0; i < GRID_DIV * GRID_DIV; i++) {
        activeGrid[i] = cellCounts[i] > 0 && highCounts[i] / cellCounts[i] > 0.12 ? 1 : 0;
      }

      const clusters = findClusters(activeGrid, GRID_DIV, GRID_DIV).map(c => ({
        ...pixToLatLng((c.cx + 0.5) * cellW, (c.cy + 0.5) * cellH),
        size: c.size,
      }));

      frameData.push({ time, clusters });
    }

    if (frameData.length < 2) return res.json({ tracks: [] });

    // Match clusters across frames by nearest centroid and compute motion vectors
    const lastFrame = frameData[frameData.length - 1];
    const tracks = [];

    for (const cluster of lastFrame.clusters) {
      const positions = [{ lat: cluster.lat, lng: cluster.lng, time: lastFrame.time }];

      for (let fi = frameData.length - 2; fi >= 0; fi--) {
        const prev = frameData[fi];
        let nearest = null, minDist = Infinity;
        for (const c of prev.clusters) {
          const d = Math.hypot(c.lat - positions[0].lat, c.lng - positions[0].lng);
          if (d < minDist) { minDist = d; nearest = c; }
        }
        if (nearest && minDist < 1.5) {
          positions.unshift({ lat: nearest.lat, lng: nearest.lng, time: prev.time });
        }
      }

      if (positions.length < 2) continue;

      const first = positions[0];
      const last  = positions[positions.length - 1];
      const dtMs  = new Date(last.time) - new Date(first.time);
      if (dtMs <= 0) continue;

      const vLat = (last.lat - first.lat) / dtMs;
      const vLng = (last.lng - first.lng) / dtMs;

      // Only emit tracks with meaningful motion (>1 km/min roughly)
      const speedDegPerMs = Math.hypot(vLat, vLng);
      if (speedDegPerMs * 60000 < 0.009) continue;

      const points = [{ lat: last.lat, lng: last.lng, minsAhead: 0 }];
      for (const mins of [15, 30, 45, 60]) {
        const dt = mins * 60000;
        points.push({ lat: last.lat + vLat * dt, lng: last.lng + vLng * dt, minsAhead: mins });
      }

      tracks.push({ points, size: cluster.size });
    }

    res.json({ tracks });
  } catch (e) {
    console.error('tracks error', e);
    res.status(500).json({ error: e.message, tracks: [] });
  }
});

// Serve Vite build
app.use(express.static(path.join(__dirname, 'dist')));
app.use((_req, res) => res.sendFile(path.join(__dirname, 'dist', 'index.html')));

app.listen(PORT, '0.0.0.0', () => console.log(`Peregrine running on :${PORT}`));
