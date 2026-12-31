// Regenerate the local map overlay with node scripts/build-radar-map.js.
// Natural Earth v5.1.2, public domain (naturalearthdata.com/about/terms-of-use).
import { writeFile } from "node:fs/promises";

async function features(name) {
  const url = "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/v5.1.2/geojson/" + name + ".geojson";
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Unable to read ${name}`);
  const { features } = await response.json();
  return features.filter(item => item.properties.adm0_a3 === "USA");
}

function mercator([lon, lat]) {
  const radians = Math.PI / 180;
  return [6378137 * lon * radians, 6378137 * Math.asinh(Math.tan(lat * radians))];
}

function renderState({ properties, geometry }, cities) {
  const { name, postal } = properties;
  const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
  // Hawaii's remote northwestern islets are outside the radar mosaic.
  const rings = polygons.map(p => p[0]).filter(ring => postal !== "HI" || ring[0][0] > -161);
  const points = rings.flat().map(mercator);
  const xs = points.map(p => p[0]);
  const ys = points.map(p => p[1]);
  const [west, south, east, north] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];

  // Exactly 16:9 so ArcGIS won't expand the extent relative to the WMS
  // overlays. Leave space for incoming weather and the existing widgets.
  const unit = Math.ceil(Math.max((east - west) / 12, (north - south) / 5.5));
  const left = Math.round(Math.max(mercator([-180, 0])[0], (west + east) / 2 - 8 * unit));
  const bottom = Math.round((north + south) / 2 - 4.7 * unit);
  const bbox = [left, bottom, left + unit * 16, bottom + unit * 9].join(",");
  function project(point) {
    const [x, y] = mercator(point);
    return [Math.round((x - left) * 80 / unit), Math.round(720 - (y - bottom) * 80 / unit)];
  }
  const outline = rings.map(ring => "M" + ring.map(project).join(" ") + "Z").join("");
  const places = cities.filter(c => c.properties.adm1name === name)
    .sort((a, b) => b.properties.pop_max - a.properties.pop_max)
    .map(c => [c.properties.name, ...project(c.geometry.coordinates)]);
  return { name, bbox, outline, places };
}

const cities = await features("ne_10m_populated_places_simple");
const states = await features("ne_50m_admin_1_states_provinces");
const entries = states.filter(s => s.properties.postal !== "DC").map(state =>
  `  "${state.properties.postal}": ${JSON.stringify(renderState(state, cities))}`);
if (entries.length !== 50) throw new Error("Incomplete US state coverage");
await writeFile(new URL("../server/radar/states.json", import.meta.url), "{\n" + entries.join(",\n") + "\n}\n");
