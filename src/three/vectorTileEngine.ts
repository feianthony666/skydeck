import * as THREE from 'three';

/**
 * Custom OpenMapTiles / MapTiler v4 MVT Vector Tile Decoder & GPU-Native Vector Geometry Builder.
 * - Extracts theme-independent semantic terrain masks (water, vegetation, residential/buildings)
 *   and GPU-extruded vector line-ribbon BufferGeometry (roads, borders, railways, waterways, aviation).
 * - Supports instantaneous GPU palette switching between MapTiler Base Light (01a238e0-a121-7062-a771-481942cc8907)
 *   and MapTiler Base Dark (01a238e4-9827-7968-a666-845835ea5876) with zero tile re-fetch or re-rasterization.
 */

export type VectorTheme = 'maptiler-dark' | 'maptiler-light';

export interface MvtFeature {
  type: 1 | 2 | 3; // 1=Point, 2=LineString, 3=Polygon
  props: Record<string, string | number | boolean>;
  rings: Array<Array<[number, number]>>;
}

export interface MvtLayer {
  name: string;
  extent: number;
  features: MvtFeature[];
}

export type ParsedMvtTile = Map<string, MvtLayer>;

export interface GpuThemePalette {
  land: string;
  water: string;
  vegetation: string;
  residential: string;
  building: string;
  river: string;
  motorway: string;
  trunk: string;
  primary: string;
  secondary: string;
  minor: string;
  service: string;
  rail: string;
  aviation: string;
  borderSub: string;
  borderCountry: string;
  labelText: string;
  labelHalo: string;
}

// Exact colors extracted from:
// Light: https://api.maptiler.com/maps/01a238e0-a121-7062-a771-481942cc8907/?key=dpyD4FwxbBpi1ejajPmX
// Dark:  https://api.maptiler.com/maps/01a238e4-9827-7968-a666-845835ea5876/?key=dpyD4FwxbBpi1ejajPmX
export const GPU_THEME_PALETTES: Record<VectorTheme, GpuThemePalette> = {
  'maptiler-light': {
    land: '#f2f2ee', // hsl(60, 13%, 94%)
    water: '#c8dcea', // hsl(205, 45%, 85%)
    vegetation: '#c7dfb3', // hsl(94, 41%, 79%)
    residential: '#dcdcd1', // hsl(60, 13%, 84%)
    building: '#d6d1c2', // hsl(47, 19%, 80%)
    river: '#c8dcea', // hsl(205, 45%, 85%)
    motorway: '#cecfcf', // hsl(199, 1%, 81%)
    trunk: '#cecfcf',
    primary: '#cecfcf',
    secondary: '#d4d5d5',
    minor: '#dcdddd',
    service: '#ffffff',
    rail: '#bdb8b3', // hsl(33, 7%, 72%)
    aviation: '#ffffff', // hsl(0, 0%, 100%)
    borderSub: '#f7f7f5',
    borderCountry: '#ffffff', // hsl(0, 0%, 100%)
    labelText: '#2b2b2b',
    labelHalo: '#ffffff',
  },
  'maptiler-dark': {
    land: '#242423', // hsl(58, 2%, 14%)
    water: '#303436', // hsl(203, 6%, 20%)
    vegetation: '#2f332d', // hsl(93, 5%, 19%)
    residential: '#222221', // hsl(46, 2%, 13%)
    building: '#1f1f1e', // hsl(48, 2%, 12%)
    river: '#303436', // hsl(203, 6%, 20%)
    motorway: '#121212', // hsl(358, 0%, 7%)
    trunk: '#141414',
    primary: '#161616',
    secondary: '#191919',
    minor: '#1b1b1b',
    service: '#0f0f0f',
    rail: '#080808', // hsl(358, 0%, 0%)
    aviation: '#3d3d3d', // hsl(358, 0%, 24%)
    borderSub: '#363636',
    borderCountry: '#3b3b3b', // hsl(358, 0%, 23%)
    labelText: '#b0b0b0', // hsl(358, 0%, 69%)
    labelHalo: '#141414', // hsl(358, 0%, 8%)
  },
};

const textDecoder = new TextDecoder();

function readVarint(buf: Uint8Array, pos: {o: number}): number {
  let res = 0;
  let mult = 1;
  while (pos.o < buf.length) {
    const b = buf[pos.o++];
    res += (b & 0x7f) * mult;
    if ((b & 0x80) === 0) return res;
    mult *= 128;
  }
  return res;
}

function readVarint32(buf: Uint8Array, pos: {o: number}): number {
  return readVarint(buf, pos) >>> 0;
}

function unzigzag(n: number): number {
  return (n >>> 1) ^ -(n & 1);
}

function skipField(buf: Uint8Array, pos: {o: number}, wire: number) {
  if (wire === 0) {
    readVarint(buf, pos);
  } else if (wire === 1) {
    pos.o += 8;
  } else if (wire === 2) {
    const len = readVarint(buf, pos);
    pos.o += len;
  } else if (wire === 5) {
    pos.o += 4;
  } else {
    pos.o = buf.length;
  }
}

function readPackedUint32(buf: Uint8Array, end: number): number[] {
  const out: number[] = [];
  const pos = {o: 0};
  const slice = buf.subarray(0, end);
  while (pos.o < slice.length) {
    out.push(readVarint32(slice, pos));
  }
  return out;
}

function decodeValue(buf: Uint8Array, start: number, end: number): string | number | boolean {
  const pos = {o: start};
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let val: string | number | boolean = '';
  while (pos.o < end) {
    const tag = readVarint(buf, pos);
    const field = tag >>> 3;
    const wire = tag & 0x7;
    if (field === 1 && wire === 2) {
      const len = readVarint(buf, pos);
      val = textDecoder.decode(buf.subarray(pos.o, pos.o + len));
      pos.o += len;
    } else if (field === 2 && wire === 5) {
      val = view.getFloat32(pos.o, true);
      pos.o += 4;
    } else if (field === 3 && wire === 1) {
      val = view.getFloat64(pos.o, true);
      pos.o += 8;
    } else if (field === 4 && wire === 0) {
      val = readVarint(buf, pos);
    } else if (field === 5 && wire === 0) {
      val = readVarint(buf, pos);
    } else if (field === 6 && wire === 0) {
      val = unzigzag(readVarint32(buf, pos));
    } else if (field === 7 && wire === 0) {
      val = readVarint(buf, pos) !== 0;
    } else {
      skipField(buf, pos, wire);
    }
  }
  return val;
}

function decodeGeometry(geom: number[], type: number): Array<Array<[number, number]>> {
  const rings: Array<Array<[number, number]>> = [];
  let ring: Array<[number, number]> = [];
  let cx = 0;
  let cy = 0;
  let i = 0;

  while (i < geom.length) {
    const cmdInt = geom[i++];
    const cmd = cmdInt & 0x7;
    const count = cmdInt >>> 3;
    if (cmd === 1) {
      for (let c = 0; c < count && i + 1 < geom.length; c++) {
        if (ring.length > 0) rings.push(ring);
        ring = [];
        cx += unzigzag(geom[i++]);
        cy += unzigzag(geom[i++]);
        ring.push([cx, cy]);
      }
    } else if (cmd === 2) {
      for (let c = 0; c < count && i + 1 < geom.length; c++) {
        cx += unzigzag(geom[i++]);
        cy += unzigzag(geom[i++]);
        ring.push([cx, cy]);
      }
    } else if (cmd === 7) {
      if (ring.length > 0 && type === 3) {
        ring.push([ring[0][0], ring[0][1]]);
      }
    } else {
      break;
    }
  }
  if (ring.length > 0) rings.push(ring);
  return rings;
}

function decodeFeature(
  buf: Uint8Array,
  start: number,
  end: number,
  keys: string[],
  values: Array<string | number | boolean>,
): MvtFeature | null {
  const pos = {o: start};
  let ftype: 1 | 2 | 3 = 1;
  let tags: number[] = [];
  let geom: number[] = [];

  while (pos.o < end) {
    const tag = readVarint(buf, pos);
    const field = tag >>> 3;
    const wire = tag & 0x7;
    if (field === 2 && wire === 2) {
      const len = readVarint(buf, pos);
      tags = readPackedUint32(buf.subarray(pos.o, pos.o + len), len);
      pos.o += len;
    } else if (field === 3 && wire === 0) {
      const t = readVarint(buf, pos);
      ftype = t === 2 ? 2 : t === 3 ? 3 : 1;
    } else if (field === 4 && wire === 2) {
      const len = readVarint(buf, pos);
      geom = readPackedUint32(buf.subarray(pos.o, pos.o + len), len);
      pos.o += len;
    } else {
      skipField(buf, pos, wire);
    }
  }

  const rings = decodeGeometry(geom, ftype);
  if (rings.length === 0) return null;

  const props: Record<string, string | number | boolean> = {};
  for (let i = 0; i + 1 < tags.length; i += 2) {
    const k = keys[tags[i]];
    const v = values[tags[i + 1]];
    if (k !== undefined && v !== undefined) {
      props[k] = v;
    }
  }
  return {type: ftype, props, rings};
}

function decodeLayer(buf: Uint8Array, start: number, end: number): MvtLayer | null {
  const pos = {o: start};
  let name = '';
  let extent = 4096;
  const keys: string[] = [];
  const values: Array<string | number | boolean> = [];
  const featureSlices: Array<[number, number]> = [];

  while (pos.o < end) {
    const tag = readVarint(buf, pos);
    const field = tag >>> 3;
    const wire = tag & 0x7;
    if (field === 1 && wire === 2) {
      const len = readVarint(buf, pos);
      name = textDecoder.decode(buf.subarray(pos.o, pos.o + len));
      pos.o += len;
    } else if (field === 2 && wire === 2) {
      const len = readVarint(buf, pos);
      featureSlices.push([pos.o, pos.o + len]);
      pos.o += len;
    } else if (field === 3 && wire === 2) {
      const len = readVarint(buf, pos);
      keys.push(textDecoder.decode(buf.subarray(pos.o, pos.o + len)));
      pos.o += len;
    } else if (field === 4 && wire === 2) {
      const len = readVarint(buf, pos);
      values.push(decodeValue(buf, pos.o, pos.o + len));
      pos.o += len;
    } else if (field === 5 && wire === 0) {
      extent = readVarint(buf, pos) || 4096;
    } else {
      skipField(buf, pos, wire);
    }
  }

  if (!name) return null;
  const features: MvtFeature[] = [];
  for (const [fs, fe] of featureSlices) {
    const f = decodeFeature(buf, fs, fe, keys, values);
    if (f) features.push(f);
  }
  return {name, extent, features};
}

export async function parseMvtBuffer(rawBuf: ArrayBuffer): Promise<ParsedMvtTile> {
  let bytes = new Uint8Array(rawBuf);
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    if (typeof DecompressionStream !== 'undefined') {
      const ds = new DecompressionStream('gzip');
      const stream = new Response(bytes).body!.pipeThrough(ds);
      const decompressed = await new Response(stream).arrayBuffer();
      bytes = new Uint8Array(decompressed);
    }
  }

  const tile: ParsedMvtTile = new Map();
  const pos = {o: 0};
  while (pos.o < bytes.length) {
    const tag = readVarint(bytes, pos);
    const field = tag >>> 3;
    const wire = tag & 0x7;
    if (field === 3 && wire === 2) {
      const len = readVarint(bytes, pos);
      const layer = decodeLayer(bytes, pos.o, pos.o + len);
      pos.o += len;
      if (layer) tile.set(layer.name, layer);
    } else {
      skipField(bytes, pos, wire);
    }
  }
  return tile;
}

function tracePolygonsAppend(
  ctx: CanvasRenderingContext2D,
  rings: Array<Array<[number, number]>>,
  sf: number,
) {
  for (const ring of rings) {
    if (ring.length < 3) continue;
    ctx.moveTo(ring[0][0] * sf, ring[0][1] * sf);
    for (let i = 1; i < ring.length; i++) {
      ctx.lineTo(ring[i][0] * sf, ring[i][1] * sf);
    }
    ctx.closePath();
  }
}

/**
 * Renders a theme-independent Semantic Terrain Mask canvas (512x512):
 *   R = Water & Rivers
 *   G = Vegetation (forest, wood, grass, scrub, park)
 *   B = Built environment (residential ~0.35, buildings/bridges/piers ~0.82)
 * Colored purely inside the WebGL2 fragment shader so Light/Dark switches in <0.1ms with zero re-rasterization!
 */
export function buildSemanticTerrainCanvas(mvt: ParsedMvtTile, size = 512): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, size, size);
  ctx.globalCompositeOperation = 'lighter';

  // Channel G: Vegetation / Forests / Grass / Parks
  ctx.beginPath();
  let hasVeg = false;
  for (const lname of ['vegetation', 'forest', 'scrub', 'grass', 'wood', 'park', 'wetland', 'landcover']) {
    const lyr = mvt.get(lname);
    if (!lyr) continue;
    const sf = size / lyr.extent;
    for (const f of lyr.features) {
      if (f.type !== 3) continue;
      if (lname === 'landcover') {
        const cls = String(f.props.class ?? '');
        if (cls !== 'wood' && cls !== 'grass' && cls !== 'wetland') continue;
      }
      tracePolygonsAppend(ctx, f.rings, sf);
      hasVeg = true;
    }
  }
  if (hasVeg) {
    ctx.fillStyle = 'rgb(0, 220, 0)';
    ctx.fill('evenodd');
  }

  // Channel B (low): Residential & Landuse
  ctx.beginPath();
  let hasRes = false;
  for (const lname of ['residential', 'industrial', 'landuse']) {
    const lyr = mvt.get(lname);
    if (!lyr) continue;
    const sf = size / lyr.extent;
    for (const f of lyr.features) {
      if (f.type !== 3) continue;
      tracePolygonsAppend(ctx, f.rings, sf);
      hasRes = true;
    }
  }
  if (hasRes) {
    ctx.fillStyle = 'rgb(0, 0, 96)';
    ctx.fill('evenodd');
  }

  // Channel B (high): Buildings, Bridges, Piers, Aviation Polygons
  ctx.beginPath();
  let hasBldg = false;
  for (const lname of ['building', 'bridge', 'pier', 'aviation', 'aeroway']) {
    const lyr = mvt.get(lname);
    if (!lyr) continue;
    const sf = size / lyr.extent;
    for (const f of lyr.features) {
      if (f.type !== 3) continue;
      tracePolygonsAppend(ctx, f.rings, sf);
      hasBldg = true;
    }
  }
  if (hasBldg) {
    ctx.fillStyle = 'rgb(0, 0, 150)';
    ctx.fill('evenodd');
  }

  // Channel R: Water bodies (drawn with source-over overwrite on R or cleared veg/built beneath water)
  const waterLyr = mvt.get('water');
  if (waterLyr) {
    const sf = size / waterLyr.extent;
    ctx.globalCompositeOperation = 'source-over';
    ctx.beginPath();
    let anyWater = false;
    for (const f of waterLyr.features) {
      if (f.type !== 3) continue;
      tracePolygonsAppend(ctx, f.rings, sf);
      anyWater = true;
    }
    if (anyWater) {
      ctx.fillStyle = 'rgb(255, 0, 0)';
      ctx.fill('evenodd');
    }
  }

  ctx.globalCompositeOperation = 'source-over';
  return canvas;
}

/**
 * Renders a compact, low-workload 2-channel Label Mask canvas (`R = glyph, G = halo`)
 * with ONLY sparse major country/continent/city labels (no road/POI/minor clutter).
 * Colored purely in the GPU fragment shader for instant theme swaps.
 */
export function buildMinimalLabelCanvas(
  mvt: ParsedMvtTile,
  srcZ: number,
  size = 512,
): HTMLCanvasElement | null {
  if (srcZ > 9) return null;

  const placed: Array<{x0: number; y0: number; x1: number; y1: number}> = [];
  const items: Array<{text: string; x: number; y: number; font: string}> = [];

  const tryQueue = (text: string, cx: number, cy: number, font: string, maxItems: number) => {
    if (items.length >= maxItems) return;
    if (!text || cx < 24 || cy < 16 || cx > size - 24 || cy > size - 16) return;
    const tw = Math.min(180, text.length * 7.2 + 18);
    const th = 22;
    const x0 = cx - tw * 0.5;
    const y0 = cy - th * 0.5;
    const x1 = cx + tw * 0.5;
    const y1 = cy + th * 0.5;
    for (const p of placed) {
      if (!(x1 < p.x0 || x0 > p.x1 || y1 < p.y0 || y0 > p.y1)) return;
    }
    placed.push({x0, y0, x1, y1});
    items.push({text, x: cx, y: cy, font});
  };

  const specs: Array<{layer: string; minZ: number; maxZ: number; font: string; cap: number}> = [
    {layer: 'continent_label', minZ: 1, maxZ: 4, font: '700 13px "Plus Jakarta Sans", system-ui, sans-serif', cap: 3},
    {layer: 'country_label', minZ: 2, maxZ: 7, font: '700 11.5px "Plus Jakarta Sans", system-ui, sans-serif', cap: 6},
    {layer: 'city_label', minZ: 4, maxZ: 9, font: '600 11.5px "Plus Jakarta Sans", system-ui, sans-serif', cap: 7},
  ];

  for (const spec of specs) {
    if (srcZ < spec.minZ || srcZ > spec.maxZ) continue;
    const lyr = mvt.get(spec.layer);
    if (!lyr) continue;
    const sf = size / lyr.extent;
    const sorted = [...lyr.features].sort(
      (a, b) => Number(a.props.rank ?? 99) - Number(b.props.rank ?? 99),
    );
    for (const f of sorted) {
      if (f.type !== 1 || f.rings.length === 0) continue;
      if (spec.layer === 'city_label' && Number(f.props.rank ?? 99) > 4 && srcZ < 7) continue;
      const name = String(f.props['name:en'] ?? f.props.name ?? '').trim();
      if (!name) continue;
      const pt = f.rings[0][0];
      if (!pt) continue;
      tryQueue(name.slice(0, 22), pt[0] * sf, pt[1] * sf, spec.font, 7);
    }
  }

  if (items.length === 0) return null;

  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineWidth = 3.2;

  for (const it of items) {
    ctx.font = it.font;
    // Green channel = halo mask, Red channel = glyph fill
    ctx.strokeStyle = 'rgba(0, 255, 0, 0.85)';
    ctx.strokeText(it.text, it.x, it.y);
    ctx.fillStyle = 'rgba(255, 0, 0, 1)';
    ctx.fillText(it.text, it.x, it.y);
  }
  return canvas;
}

/**
 * Class IDs inside GPU Vector Ribbon shader palette (`uPalette[0..10]`):
 *   0 = river / waterway
 *   1 = motorway
 *   2 = trunk
 *   3 = primary
 *   4 = secondary / tertiary
 *   5 = minor / residential
 *   6 = service / pathway
 *   7 = railway (dashed)
 *   8 = aviation_line (runways/taxiways)
 *   9 = sub_border (dashed)
 *  10 = country_border (solid or disputed dashed)
 */
export function buildVectorRibbonGeometry(mvt: ParsedMvtTile): THREE.BufferGeometry | null {
  type SegRec = {
    x0: number;
    z0: number;
    x1: number;
    z1: number;
    nx: number;
    nz: number;
    d0: number;
    d1: number;
    cls: number;
    minZ: number;
    wBase: number;
    wZoom: number;
    dash: number;
  };

  const segs: SegRec[] = [];
  const pushPolyline = (
    rings: Array<Array<[number, number]>>,
    ext: number,
    cls: number,
    minZ: number,
    wBase: number,
    wZoom: number,
    dash: number,
  ) => {
    const inv = 1 / ext;
    for (const line of rings) {
      if (line.length < 2) continue;
      let dist = 0;
      for (let i = 0; i < line.length - 1; i++) {
        const x0 = line[i][0] * inv - 0.5;
        const z0 = line[i][1] * inv - 0.5;
        const x1 = line[i + 1][0] * inv - 0.5;
        const z1 = line[i + 1][1] * inv - 0.5;
        const dx = x1 - x0;
        const dz = z1 - z0;
        const len = Math.hypot(dx, dz);
        if (len < 1e-6) continue;
        // Normal perpendicular in XZ ground plane
        const nx = -dz / len;
        const nz = dx / len;
        const nextDist = dist + len;
        segs.push({x0, z0, x1, z1, nx, nz, d0: dist, d1: nextDist, cls, minZ, wBase, wZoom, dash});
        dist = nextDist;
      }
    }
  };

  // 1. Waterways (rivers)
  const waterLyr = mvt.get('waterway');
  if (waterLyr) {
    for (const f of waterLyr.features) {
      if (f.type !== 2) continue;
      const isRiver = String(f.props.class ?? '') === 'river';
      pushPolyline(f.rings, waterLyr.extent, 0, isRiver ? 6 : 10, isRiver ? 1.4 : 0.9, isRiver ? 3.2 : 1.8, 0);
    }
  }

  // 2. Roads & Highways (`road` in MapTiler v4, `transportation` fallback)
  for (const rName of ['road', 'transportation']) {
    const roadLyr = mvt.get(rName);
    if (!roadLyr) continue;
    for (const f of roadLyr.features) {
      if (f.type !== 2) continue;
      const cls = String(f.props.class ?? '');
      if (cls === 'motorway') {
        pushPolyline(f.rings, roadLyr.extent, 1, 4, 1.4, 5.2, 0);
      } else if (cls === 'trunk') {
        pushPolyline(f.rings, roadLyr.extent, 2, 5, 1.2, 4.2, 0);
      } else if (cls === 'primary') {
        pushPolyline(f.rings, roadLyr.extent, 3, 7, 1.0, 3.6, 0);
      } else if (cls === 'secondary' || cls === 'tertiary') {
        pushPolyline(f.rings, roadLyr.extent, 4, 9.5, 0.85, 2.8, 0);
      } else if (cls === 'minor' || cls === 'residential' || cls === 'street') {
        pushPolyline(f.rings, roadLyr.extent, 5, 11.5, 0.7, 2.0, 0);
      } else if (cls === 'service' || cls === 'track' || cls === 'path') {
        pushPolyline(f.rings, roadLyr.extent, 6, 13, 0.55, 1.3, 0);
      }
    }
  }

  // 3. Railways
  const railLyr = mvt.get('railway');
  if (railLyr) {
    for (const f of railLyr.features) {
      if (f.type !== 2) continue;
      pushPolyline(f.rings, railLyr.extent, 7, 9, 0.7, 1.6, 0.012);
    }
  }

  // 4. Aviation lines
  for (const aName of ['aviation_line', 'aeroway']) {
    const aLyr = mvt.get(aName);
    if (!aLyr) continue;
    for (const f of aLyr.features) {
      if (f.type !== 2) continue;
      const isRwy = String(f.props.class ?? '') === 'runway';
      pushPolyline(f.rings, aLyr.extent, 8, 9, isRwy ? 1.8 : 0.9, isRwy ? 6.5 : 3.2, 0);
    }
  }

  // 5. Political Boundaries
  for (const bName of ['sub_border', 'country_border_disputed', 'country_border', 'boundary']) {
    const bLyr = mvt.get(bName);
    if (!bLyr) continue;
    for (const f of bLyr.features) {
      if (f.type !== 2) continue;
      if (f.props.maritime === 1 || f.props.maritime === true) continue;
      const lvl = Number(f.props.admin_level ?? (bName === 'sub_border' ? 40 : 2));
      const isCountry = bName === 'country_border' || bName === 'country_border_disputed' || lvl <= 2;
      if (isCountry) {
        const disputed = bName === 'country_border_disputed';
        pushPolyline(f.rings, bLyr.extent, 10, 1, 1.2, 2.6, disputed ? 0.025 : 0);
      } else {
        pushPolyline(f.rings, bLyr.extent, 9, 3, 0.85, 1.5, 0.018);
      }
    }
  }

  if (segs.length === 0) return null;

  const vCount = segs.length * 4;
  const iCount = segs.length * 6;
  const posArr = new Float32Array(vCount * 3);
  const normArr = new Float32Array(vCount * 2);
  const sideDashArr = new Float32Array(vCount * 3); // (side -1/+1, dashCoord, dashPeriod)
  const specArr = new Float32Array(vCount * 4); // (classId, minZoom, wBase, wZoom)
  const idxArr = vCount > 65535 ? new Uint32Array(iCount) : new Uint16Array(iCount);

  for (let s = 0; s < segs.length; s++) {
    const g = segs[s];
    const vBase = s * 4;
    const yOff = g.cls * 0.00015;

    const coords: Array<[number, number, number, number]> = [
      [g.x0, g.z0, -1, g.d0],
      [g.x0, g.z0, 1, g.d0],
      [g.x1, g.z1, 1, g.d1],
      [g.x1, g.z1, -1, g.d1],
    ];

    for (let k = 0; k < 4; k++) {
      const vi = vBase + k;
      posArr[vi * 3] = coords[k][0];
      posArr[vi * 3 + 1] = yOff;
      posArr[vi * 3 + 2] = coords[k][1];

      normArr[vi * 2] = g.nx;
      normArr[vi * 2 + 1] = g.nz;

      sideDashArr[vi * 3] = coords[k][2];
      sideDashArr[vi * 3 + 1] = coords[k][3];
      sideDashArr[vi * 3 + 2] = g.dash;

      specArr[vi * 4] = g.cls;
      specArr[vi * 4 + 1] = g.minZ;
      specArr[vi * 4 + 2] = g.wBase;
      specArr[vi * 4 + 3] = g.wZoom;
    }

    const iBase = s * 6;
    idxArr[iBase] = vBase;
    idxArr[iBase + 1] = vBase + 1;
    idxArr[iBase + 2] = vBase + 2;
    idxArr[iBase + 3] = vBase;
    idxArr[iBase + 4] = vBase + 2;
    idxArr[iBase + 5] = vBase + 3;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
  geo.setAttribute('aNormal', new THREE.BufferAttribute(normArr, 2));
  geo.setAttribute('aSideDash', new THREE.BufferAttribute(sideDashArr, 3));
  geo.setAttribute('aSpec', new THREE.BufferAttribute(specArr, 4));
  geo.setIndex(new THREE.BufferAttribute(idxArr, 1));
  return geo;
}

/**
 * Generates an instant clean base canvas for immediate zero-flash display while MVT loads.
 */
export function createFallbackGridCanvas(theme: VectorTheme, size = 256): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const pal = GPU_THEME_PALETTES[theme];
  ctx.fillStyle = pal.land;
  ctx.fillRect(0, 0, size, size);
  ctx.strokeStyle = theme === 'maptiler-dark' ? 'rgba(255,255,255,0.04)' : 'rgba(15,23,42,0.045)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let i = 0; i <= 4; i++) {
    const p = (i * size) / 4;
    ctx.moveTo(p, 0);
    ctx.lineTo(p, size);
    ctx.moveTo(0, p);
    ctx.lineTo(size, p);
  }
  ctx.stroke();
  return canvas;
}
