const NOAA = "https://nowcoast.noaa.gov/geoserver";
const RADAR = NOAA + "/observations/weather_radar/wms";
const CLOUDS = NOAA + "/satellite/wms";
const CLOUD_LAYER = "goes_longwave_imagery";
const TOPO = "https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/export";
const IEM = "https://iem.weather.im";
const MINUTE = 60_000;

function query(endpoint, params) {
  return endpoint + "?" + new URLSearchParams(params);
}

// Read only the selected layer's advertised instants. Asking GeoServer for an
// invented timestamp can return the nearest scan with a misleading label.
export function layerTimes(xml, layer) {
  const start = xml.indexOf(`<Name>${layer}</Name>`);
  if (start < 0) return [];
  const section = xml.slice(start).split("</Layer>", 1)[0];
  const times = section.match(/<Dimension\b[^>]*\bname="time"[^>]*>([^<]+)<\/Dimension>/)?.[1];
  return (times ?? "").split(",").map(value => Date.parse(value.trim()))
    .filter(Number.isFinite).sort((a, b) => a - b);
}

export function radarSources(region, fetchImpl, signal) {
  async function read(url, limit) {
    const response = await fetchImpl(url, {
      headers: { "User-Agent": "PiFrame/1.0 (state radar slideshow)" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
      redirect: "error"
    });
    if (!response.ok || Number(response.headers.get("content-length")) > limit) {
      await response.body?.cancel();
      throw new Error("Weather source unavailable");
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) throw new Error("Oversize weather response");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  }

  async function png(url, width) {
    const bytes = await read(url, 2_500_000);
    if (bytes.length < 45 || bytes.toString("hex", 0, 8) !== "89504e470d0a1a0a" ||
        bytes.readUInt32BE(16) !== width || bytes.readUInt32BE(20) !== width * 9 / 16 ||
        bytes.toString("ascii", bytes.length - 8, bytes.length - 4) !== "IEND") {
      throw new Error("Invalid weather image");
    }
    return bytes;
  }

  async function times(endpoint, layer) {
    const url = query(endpoint, { service: "WMS", version: "1.3.0", request: "GetCapabilities" });
    return layerTimes((await read(url, 256_000)).toString(), layer);
  }

  function image(endpoint, layer, time, width = 960) {
    return png(query(endpoint, {
      service: "WMS", version: "1.1.1", request: "GetMap", format: "image/png",
      transparent: "true", srs: "EPSG:3857", bbox: region.bbox, width, height: width * 9 / 16,
      styles: "", layers: layer, ...(time ? { time: new Date(time).toISOString() } : {})
    }), width);
  }

  async function modelRun(lead) {
    const url = IEM + "/data/gis/images/4326/hrrr/refd_" + lead + ".json";
    const metadata = JSON.parse((await read(url, 4096)).toString());
    const run = Date.parse(metadata.model_init_utc);
    if (!Number.isFinite(run) || run % (60 * MINUTE) !== 0 ||
        metadata.forecast_minute !== Number(lead) ||
        Date.parse(metadata.model_forecast_utc) !== run + Number(lead) * MINUTE) {
      throw new Error("Invalid model timing");
    }
    return run;
  }

  return {
    base: () => png(query(TOPO, {
      bbox: region.bbox, bboxSR: 3857, imageSR: 3857, size: "1280,720", format: "png", f: "image"
    }), 1280),
    radarTimes: () => times(RADAR, region.radarLayer),
    cloudTimes: () => times(CLOUDS, CLOUD_LAYER),
    radar: time => image(RADAR, region.radarLayer, time),
    cloud: time => image(CLOUDS, CLOUD_LAYER, time, 640),
    latestRun: () => modelRun("1080"),
    async forecast(run, valid) {
      // IEM's WMS layer names are lead minutes relative to a moving run.
      // Discard the image if the provider rolls over while we fetch it.
      const lead = String((valid - run) / MINUTE).padStart(4, "0");
      if (await modelRun(lead) !== run) return null;
      const data = await image(IEM + "/cgi-bin/wms/hrrr/refd.cgi", "refd_" + lead);
      return await modelRun(lead) === run ? data : null;
    }
  };
}
