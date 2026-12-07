import * as THREE from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {isStaticHostingMode} from '../services/directAviationClient';
import {GLOBAL_OVERPASS_MIRRORS} from '../utils/airfieldGeometry';
import {
  deriveRegionalArchitecturalProfile,
  fetchAiBuildingStyle,
  getArchitecturalFacadeTextures,
  type AiBuildingStyleProfile,
} from './aiBuildingsEnhancer';
import {latToMy, lonToMx, MERCATOR_WORLD_M, mercatorScaleAtLat} from './gpuTileLayer';

// Cesium Ion OSM 3D Buildings (Asset 96188) access token
const CESIUM_ION_TOKEN =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJqdGkiOiI4OTNiYWIzMy1jOWQ1LTQ5Y2QtOTEwOC00MjFlZjE0OTc2MmMiLCJpZCI6NDUzNzI5LCJpc3MiOiJodHRwczovL2FwaS5jZXNpdW0uY29tIiwiYXVkIjoidW5kZWZpbmVkX2RlZmF1bHQiLCJpYXQiOjE3ODM0ODQxMjd9.jZ0asOuRVvnWu6W9oXKJ7aE7KHxzbVofMXe16F8Nq-o';
const CESIUM_OSM_BUILDINGS_ASSET_ID = 96188;

interface OsmBuildingPoly {
  coords: Array<[number, number]>;
  heightM: number;
  kind?: string;
}

interface CesiumEndpointInfo {
  url: string;
  accessToken: string;
}

interface TilesetNode {
  boundingVolume?: {
    region?: [number, number, number, number, number, number];
  };
  content?: {uri?: string; url?: string};
  children?: TilesetNode[];
}

function ecefToGeodeticLatLon(x: number, y: number, z: number): {lat: number; lon: number} {
  const lon = Math.atan2(y, x);
  const p = Math.hypot(x, y);
  const lat = Math.atan2(z, p * (1 - 0.00669437999014));
  return {
    lat: THREE.MathUtils.radToDeg(lat),
    lon: THREE.MathUtils.radToDeg(lon),
  };
}

/**
 * Computes the exact WGS84 ECEF (with glTF Y-up convention) -> Three.js local ENU (+X=East, +Y=Up, +Z=South)
 * transformation matrix so Cesium Ion .b3dm 3D buildings align accurately with real runways & terminals.
 */
function buildCesiumGltfToThreeEnuMatrix(latDeg: number, lonDeg: number, mScale: number): THREE.Matrix4 {
  const lat = THREE.MathUtils.degToRad(latDeg);
  const lon = THREE.MathUtils.degToRad(lonDeg);
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const sinLon = Math.sin(lon);
  const cosLon = Math.cos(lon);

  const east = new THREE.Vector3(-sinLon, cosLon, 0);
  const up = new THREE.Vector3(cosLat * cosLon, cosLat * sinLon, sinLat);
  const south = new THREE.Vector3(sinLat * cosLon, sinLat * sinLon, -cosLat);

  // R_threeEnu_from_ecef has rows [east; up; south] -> columns of transpose
  const ecefToEnu = new THREE.Matrix4().makeBasis(east, up, south).transpose();

  // glTF Y-up convention inside Cesium 3D Tiles maps (x, y, z)_gltf -> (x, -z, y)_ecef
  const gltfToEcef = new THREE.Matrix4().set(
    1, 0, 0, 0,
    0, 0, -1, 0,
    0, 1, 0, 0,
    0, 0, 0, 1,
  );

  const scaleM = new THREE.Matrix4().makeScale(mScale, mScale, mScale);
  return new THREE.Matrix4().multiplyMatrices(scaleM, ecefToEnu).multiply(gltfToEcef);
}

function extractGlbFromB3dm(buffer: ArrayBuffer): {
  glbBuffer: ArrayBuffer;
  rtcCenter?: [number, number, number];
} | null {
  if (buffer.byteLength < 28) return null;
  const view = new DataView(buffer);
  const magic =
    String.fromCharCode(view.getUint8(0)) +
    String.fromCharCode(view.getUint8(1)) +
    String.fromCharCode(view.getUint8(2)) +
    String.fromCharCode(view.getUint8(3));
  if (magic !== 'b3dm') return null;

  const ftJsonLen = view.getUint32(12, true);
  const ftBinLen = view.getUint32(16, true);
  const btJsonLen = view.getUint32(20, true);
  const btBinLen = view.getUint32(24, true);

  let rtcCenter: [number, number, number] | undefined;
  if (ftJsonLen > 0) {
    try {
      const jsonStr = new TextDecoder().decode(new Uint8Array(buffer, 28, ftJsonLen));
      const ft = JSON.parse(jsonStr) as {RTC_CENTER?: [number, number, number]};
      if (Array.isArray(ft.RTC_CENTER) && ft.RTC_CENTER.length === 3) {
        rtcCenter = ft.RTC_CENTER;
      }
    } catch {
      // ignore featureTable parse failure
    }
  }

  const glbOffset = 28 + ftJsonLen + ftBinLen + btJsonLen + btBinLen;
  if (glbOffset >= buffer.byteLength) return null;
  return {
    glbBuffer: buffer.slice(glbOffset),
    rtcCenter,
  };
}

export class World3DBuildingsManager {
  private group = new THREE.Group();
  private osmChunkCache = new Map<string, OsmBuildingPoly[]>();
  private inFlightCells = new Set<string>();
  private builtCells = new Map<
    string,
    {
      mesh: THREE.Group;
      lat: number;
      lon: number;
      facadeMat?: THREE.MeshStandardMaterial;
      profile: AiBuildingStyleProfile;
    }
  >();
  private cesiumEndpoint: CesiumEndpointInfo | null = null;
  private cesiumTried = false;
  private gltfLoader = new GLTFLoader();
  private sharedRoofMat = new THREE.MeshStandardMaterial({
    color: '#334155',
    roughness: 0.72,
    metalness: 0.22,
  });
  private sharedBeaconMat = new THREE.MeshBasicMaterial({color: '#EF4444'});
  private onUpdated: () => void;
  private nightIntensity = 0.0;
  private maxAnisotropy = 4;

  constructor(onUpdated: () => void, maxAnisotropy = 4) {
    this.onUpdated = onUpdated;
    this.maxAnisotropy = maxAnisotropy;
  }

  public getGroup(): THREE.Group {
    return this.group;
  }

  private async ensureCesiumEndpoint(): Promise<CesiumEndpointInfo | null> {
    if (this.cesiumEndpoint) return this.cesiumEndpoint;
    if (this.cesiumTried) return null;
    this.cesiumTried = true;
    try {
      const res = await fetch(
        `https://api.cesium.com/v1/assets/${CESIUM_OSM_BUILDINGS_ASSET_ID}/endpoint?access_token=${CESIUM_ION_TOKEN}`,
        {signal: AbortSignal.timeout(4500)},
      );
      if (!res.ok) return null;
      const json = (await res.json()) as {url?: string; accessToken?: string};
      if (json.url && json.accessToken) {
        this.cesiumEndpoint = {url: json.url, accessToken: json.accessToken};
        return this.cesiumEndpoint;
      }
    } catch {
      // fallback silently to OSM building footprints
    }
    return null;
  }

  private findCesiumLeafTileUris(
    node: TilesetNode,
    baseUrl: string,
    latRad: number,
    lonRad: number,
    depth = 0,
    out: Array<{uri: string; centerLat: number; centerLon: number}> = [],
  ): Array<{uri: string; centerLat: number; centerLon: number}> {
    if (depth > 8 || out.length >= 2) return out;
    const reg = node.boundingVolume?.region;
    if (reg) {
      const [w, s, e, n] = reg;
      if (lonRad < w || lonRad > e || latRad < s || latRad > n) {
        return out;
      }
    }
    const contentUri = node.content?.uri ?? node.content?.url;
    if (contentUri && contentUri.endsWith('.b3dm') && depth >= 2) {
      const absUrl = new URL(contentUri, baseUrl).toString();
      const cLat = reg ? THREE.MathUtils.radToDeg((reg[1] + reg[3]) * 0.5) : THREE.MathUtils.radToDeg(latRad);
      const cLon = reg ? THREE.MathUtils.radToDeg((reg[0] + reg[2]) * 0.5) : THREE.MathUtils.radToDeg(lonRad);
      out.push({uri: absUrl, centerLat: cLat, centerLon: cLon});
      return out;
    }
    for (const ch of node.children ?? []) {
      this.findCesiumLeafTileUris(ch, baseUrl, latRad, lonRad, depth + 1, out);
      if (out.length >= 2) break;
    }
    return out;
  }

  private createEnhancedFacadeMaterial(profile: AiBuildingStyleProfile): THREE.MeshStandardMaterial {
    const tex = getArchitecturalFacadeTextures(profile, this.maxAnisotropy);
    return new THREE.MeshStandardMaterial({
      map: tex.albedo,
      emissiveMap: tex.emissive,
      emissive: new THREE.Color('#FFFFFF'),
      emissiveIntensity: this.nightIntensity * profile.nightEmissiveIntensity,
      roughness: THREE.MathUtils.lerp(0.62, 0.24, profile.glassCurtainRatio),
      metalness: THREE.MathUtils.lerp(0.16, 0.55, profile.glassCurtainRatio),
    });
  }

  private async loadCell(cellKey: string, centerLat: number, centerLon: number) {
    if (this.inFlightCells.has(cellKey)) return;
    this.inFlightCells.add(cellKey);

    try {
      const stylePromise = fetchAiBuildingStyle({
        lat: centerLat,
        lon: centerLon,
      });

      // 1. OSM building footprints via Overpass
      let polys: OsmBuildingPoly[] = [];
      if (!isStaticHostingMode()) {
        const dLat = 0.014;
        const dLon = 0.018;
        const s = (centerLat - dLat).toFixed(4);
        const w = (centerLon - dLon).toFixed(4);
        const n = (centerLat + dLat).toFixed(4);
        const e = (centerLon + dLon).toFixed(4);
        const q = `[out:json][timeout:8];(way["building"]["building"!="terminal"](${s},${w},${n},${e}););out geom 200;`;

        try {
          const res = await Promise.any(
            GLOBAL_OVERPASS_MIRRORS.slice(1, 3).map(async (mirror) => {
              const r = await fetch(mirror, {
                method: 'POST',
                headers: {'Content-Type': 'application/x-www-form-urlencoded'},
                body: `data=${encodeURIComponent(q)}`,
                signal: AbortSignal.timeout(5500),
              });
              if (!r.ok) throw new Error('HTTP ' + r.status);
              return (await r.json()) as {
                elements?: Array<{
                  geometry?: Array<{lat: number; lon: number}>;
                  tags?: Record<string, string>;
                }>;
              };
            }),
          );
          for (const el of res.elements ?? []) {
            if (!el.geometry || el.geometry.length < 3) continue;
            const coords: Array<[number, number]> = el.geometry.map((p) => [p.lat, p.lon]);
            const hRaw = Number.parseFloat(el.tags?.height ?? '');
            const lvRaw = Number.parseFloat(el.tags?.['building:levels'] ?? '');
            const heightM = Number.isFinite(hRaw)
              ? Math.min(280, Math.max(6, hRaw))
              : Number.isFinite(lvRaw)
                ? Math.min(260, Math.max(6, lvRaw * 3.8))
                : 15;
            polys.push({coords, heightM, kind: el.tags?.building});
          }
        } catch {
          polys = [];
        }

        if (polys.length > 0) {
          const profile = await stylePromise;
          this.osmChunkCache.set(cellKey, polys);
          this.buildOsmCellGroup(cellKey, centerLat, centerLon, polys, profile);
          this.onUpdated();
          return;
        }
      }

      // 2. Cesium Ion 3D Buildings (asset 96188) with exact ECEF -> ENU orientation
      const ep = await this.ensureCesiumEndpoint();
      const profile = await stylePromise;
      if (!ep) return;

      const tsRes = await fetch(ep.url, {
        headers: {Authorization: `Bearer ${ep.accessToken}`},
        signal: AbortSignal.timeout(5000),
      });
      if (!tsRes.ok) return;
      const tileset = (await tsRes.json()) as {root?: TilesetNode};
      if (!tileset.root) return;

      const latRad = THREE.MathUtils.degToRad(centerLat);
      const lonRad = THREE.MathUtils.degToRad(centerLon);
      const leaves = this.findCesiumLeafTileUris(tileset.root, ep.url, latRad, lonRad);
      for (const leaf of leaves) {
        const bRes = await fetch(leaf.uri, {
          headers: {Authorization: `Bearer ${ep.accessToken}`},
          signal: AbortSignal.timeout(6000),
        });
        if (!bRes.ok) continue;
        const arr = await bRes.arrayBuffer();
        const extracted = extractGlbFromB3dm(arr);
        if (!extracted) continue;

        this.gltfLoader.parse(
          extracted.glbBuffer,
          '',
          (gltf) => {
            const tileScene = gltf.scene;
            const grp = new THREE.Group();
            let geoLat = leaf.centerLat;
            let geoLon = leaf.centerLon;
            if (extracted.rtcCenter) {
              const g = ecefToGeodeticLatLon(
                extracted.rtcCenter[0],
                extracted.rtcCenter[1],
                extracted.rtcCenter[2],
              );
              geoLat = g.lat;
              geoLon = g.lon;
            }
            const mScale = mercatorScaleAtLat(geoLat);
            tileScene.matrixAutoUpdate = false;
            tileScene.matrix.copy(buildCesiumGltfToThreeEnuMatrix(geoLat, geoLon, mScale));
            tileScene.matrixWorldNeedsUpdate = true;

            const facadeMat = this.createEnhancedFacadeMaterial(profile);
            tileScene.traverse((obj) => {
              const mesh = obj as THREE.Mesh;
              if (mesh.isMesh) {
                mesh.material = facadeMat;
                mesh.castShadow = true;
                mesh.receiveShadow = true;
              }
            });
            grp.add(tileScene);
            this.builtCells.set(cellKey, {mesh: grp, lat: geoLat, lon: geoLon, facadeMat, profile});
            this.group.add(grp);
            this.onUpdated();
          },
          () => {
            // ignore gltf decode error
          },
        );
      }
    } finally {
      this.inFlightCells.delete(cellKey);
    }
  }

  private buildOsmCellGroup(
    cellKey: string,
    anchorLat: number,
    anchorLon: number,
    polys: OsmBuildingPoly[],
    profile: AiBuildingStyleProfile,
  ) {
    const existing = this.builtCells.get(cellKey);
    if (existing) {
      this.group.remove(existing.mesh);
      existing.facadeMat?.dispose();
      existing.mesh.traverse((node) => {
        const m = node as THREE.Mesh;
        if (m.geometry) m.geometry.dispose();
      });
    }

    const anchorMx = lonToMx(anchorLon);
    const anchorMy = latToMy(anchorLat);
    const mScale = mercatorScaleAtLat(anchorLat);
    const verts: number[] = [];
    const uvs: number[] = [];
    const roofVerts: number[] = [];
    const beaconPts: Array<[number, number, number]> = [];

    for (const b of polys) {
      const shape = new THREE.Shape();
      let cx = 0;
      let cz = 0;
      b.coords.forEach(([lat, lon], idx) => {
        const x = (lonToMx(lon) - anchorMx) * MERCATOR_WORLD_M;
        const z = (latToMy(lat) - anchorMy) * MERCATOR_WORLD_M;
        cx += x;
        cz += z;
        if (idx === 0) shape.moveTo(x, -z);
        else shape.lineTo(x, -z);
      });
      shape.closePath();
      const hScaled = b.heightM * mScale;
      const ext = new THREE.ExtrudeGeometry(shape, {
        depth: hScaled,
        bevelEnabled: false,
      });
      ext.rotateX(-Math.PI / 2);
      const nonIdx = ext.index ? ext.toNonIndexed() : ext;
      const pos = nonIdx.getAttribute('position');
      const uvAttr = nonIdx.getAttribute('uv');
      for (let i = 0; i < pos.count; i++) {
        verts.push(pos.getX(i), pos.getY(i) + 0.1, pos.getZ(i));
        uvs.push(
          uvAttr ? uvAttr.getX(i) * 0.12 : pos.getX(i) * 0.08,
          pos.getY(i) * 0.09,
        );
      }
      if (nonIdx !== ext) nonIdx.dispose();
      ext.dispose();

      // AI-enhanced rooftop mechanical penthouse & red aviation obstruction beacons on high-rises
      if (b.coords.length >= 3 && b.heightM >= 22 && profile.rooftopDetailDensity > 0.35) {
        cx /= b.coords.length;
        cz /= b.coords.length;
        const pw = 4.2 * mScale;
        const ph = Math.min(4.5, b.heightM * 0.12) * mScale;
        const pent = new THREE.BoxGeometry(pw, ph, pw);
        const pNon = pent.toNonIndexed();
        const pp = pNon.getAttribute('position');
        for (let k = 0; k < pp.count; k++) {
          roofVerts.push(cx + pp.getX(k), hScaled + ph * 0.5 + 0.1 + pp.getY(k), cz + pp.getZ(k));
        }
        pNon.dispose();
        pent.dispose();

        if (b.heightM >= profile.obstructionBeaconHeightM) {
          beaconPts.push([cx, hScaled + ph + 1.2 * mScale, cz]);
        }
      }
    }

    const grp = new THREE.Group();
    const facadeMat = this.createEnhancedFacadeMaterial(profile);
    if (verts.length > 0) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
      geo.computeVertexNormals();
      const mesh = new THREE.Mesh(geo, facadeMat);
      mesh.renderOrder = 4;
      mesh.frustumCulled = false;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      grp.add(mesh);
    }

    if (roofVerts.length > 0) {
      const rGeo = new THREE.BufferGeometry();
      rGeo.setAttribute('position', new THREE.Float32BufferAttribute(roofVerts, 3));
      rGeo.computeVertexNormals();
      const rMesh = new THREE.Mesh(rGeo, this.sharedRoofMat);
      rMesh.renderOrder = 5;
      grp.add(rMesh);
    }

    if (beaconPts.length > 0) {
      const bGeo = new THREE.SphereGeometry(0.65 * mScale, 6, 6);
      const bInst = new THREE.InstancedMesh(bGeo, this.sharedBeaconMat, beaconPts.length);
      const dummy = new THREE.Object3D();
      beaconPts.forEach(([bx, by, bz], idx) => {
        dummy.position.set(bx, by, bz);
        dummy.updateMatrix();
        bInst.setMatrixAt(idx, dummy.matrix);
      });
      bInst.instanceMatrix.needsUpdate = true;
      bInst.renderOrder = 16;
      grp.add(bInst);
    }

    this.builtCells.set(cellKey, {mesh: grp, lat: anchorLat, lon: anchorLon, facadeMat, profile});
    this.group.add(grp);
  }

  public update(params: {
    enabled: boolean;
    is3D: boolean;
    zoom: number;
    centerLat: number;
    centerLon: number;
    originMx: number;
    originMy: number;
    nightFactor?: number;
  }) {
    const active = params.enabled && params.is3D && params.zoom >= 13.4;
    this.group.visible = active;
    if (!active) return;

    this.nightIntensity = THREE.MathUtils.clamp(params.nightFactor ?? 0, 0, 1);

    const cellLat = Math.round(params.centerLat / 0.024) * 0.024;
    const cellLon = Math.round(params.centerLon / 0.03) * 0.03;
    const cellKey = `${cellLat.toFixed(3)}|${cellLon.toFixed(3)}`;

    if (!this.builtCells.has(cellKey)) {
      const cached = this.osmChunkCache.get(cellKey);
      if (cached) {
        const profile = deriveRegionalArchitecturalProfile(cellLat, cellLon);
        this.buildOsmCellGroup(cellKey, cellLat, cellLon, cached, profile);
      } else {
        void this.loadCell(cellKey, cellLat, cellLon);
      }
    }

    for (const [k, rec] of this.builtCells.entries()) {
      const dist = Math.hypot(rec.lat - params.centerLat, rec.lon - params.centerLon);
      rec.mesh.visible = dist < 0.09;
      if (rec.mesh.visible) {
        rec.mesh.position.set(
          (lonToMx(rec.lon) - params.originMx) * MERCATOR_WORLD_M,
          0,
          (latToMy(rec.lat) - params.originMy) * MERCATOR_WORLD_M,
        );
        if (rec.facadeMat) {
          rec.facadeMat.emissiveIntensity = this.nightIntensity * rec.profile.nightEmissiveIntensity;
        }
      } else if (this.builtCells.size > 10) {
        this.group.remove(rec.mesh);
        rec.facadeMat?.dispose();
        rec.mesh.traverse((node) => {
          const m = node as THREE.Mesh;
          if (m.geometry) m.geometry.dispose();
        });
        this.builtCells.delete(k);
      }
    }
  }

  public dispose() {
    for (const rec of this.builtCells.values()) {
      this.group.remove(rec.mesh);
      rec.facadeMat?.dispose();
      rec.mesh.traverse((node) => {
        const m = node as THREE.Mesh;
        if (m.geometry) m.geometry.dispose();
      });
    }
    this.builtCells.clear();
    this.sharedRoofMat.dispose();
    this.sharedBeaconMat.dispose();
  }
}
