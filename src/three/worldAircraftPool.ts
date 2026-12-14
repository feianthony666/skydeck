import * as THREE from 'three';
import {mergeGeometries} from 'three/addons/utils/BufferGeometryUtils.js';
import {
  resolveAircraftSpec,
  resolveAirlineLivery,
  resolveSpecialLivery,
} from '../data/aviationCatalog';
import {resolveAirlineManifest} from '../data/modelsAndAirlines';
import {resolveFr24ModelClass, type Fr24ModelClass} from '../components/aircraftIcons';
import type {LiveFlight} from '../types/aviation';
import {
  createChevronNozzleGeometry,
  createCockpitWindshieldGeometry,
  createLoftedFinGeometry,
  createLoftedFuselageGeometry,
  createLoftedWingGeometry,
  createMultiBladeFanGeometry,
  createSculptedNacelleGeometry,
  createSculptedPylonGeometry,
  createWingToBodyFairingGeometry,
} from './airframeGeometry';
import {acquireCompositedLiveryTexture, getWingSurfaceTexture} from './liveryCompositor';
import {
  acquireSvgTailSkinTexture,
} from './svgLiverySkins';

/**
 * High-Detail, Low-Draw-Call 3D World Aircraft Pool (MSFS / X-Plane / GeoFS fidelity).
 * Merges static airframe assemblies per aircraft class into 5 total draw calls per 3D plane
 * while preserving lofted fuselages, NACA UV-textured coroguard wings, sharklets, flap canoes,
 * sculpted turbofans & pylons, faceted optical windshields, retractable gear, strobe beacons,
 * and GeoFS SVG fuselage/tail fin liveries.
 */

interface PreparedGeoOpts {
  translate?: [number, number, number];
  scale?: [number, number, number];
  rotateY?: number;
  rotateX?: number;
  rotateZ?: number;
  colorHex?: string;
}

function preparePartGeo(
  src: THREE.BufferGeometry,
  opts: PreparedGeoOpts = {},
  keepUv = false,
): THREE.BufferGeometry {
  const g = src.index ? src.toNonIndexed() : src.clone();
  if (opts.scale) {
    g.scale(opts.scale[0], opts.scale[1], opts.scale[2]);
    if (opts.scale[0] * opts.scale[1] * opts.scale[2] < 0) {
      const pos = g.getAttribute('position');
      for (let i = 0; i < pos.count; i += 3) {
        const x1 = pos.getX(i + 1), y1 = pos.getY(i + 1), z1 = pos.getZ(i + 1);
        pos.setXYZ(i + 1, pos.getX(i + 2), pos.getY(i + 2), pos.getZ(i + 2));
        pos.setXYZ(i + 2, x1, y1, z1);
      }
      pos.needsUpdate = true;
    }
  }
  if (opts.rotateX) g.rotateX(opts.rotateX);
  if (opts.rotateZ) g.rotateZ(opts.rotateZ);
  if (opts.rotateY) g.rotateY(opts.rotateY);
  if (opts.translate) g.translate(opts.translate[0], opts.translate[1], opts.translate[2]);
  if (!g.getAttribute('normal')) g.computeVertexNormals();
  if (!keepUv && g.getAttribute('uv')) g.deleteAttribute('uv');

  if (opts.colorHex) {
    const col = new THREE.Color(opts.colorHex);
    const count = g.getAttribute('position').count;
    const colors = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      colors[i * 3] = col.r;
      colors[i * 3 + 1] = col.g;
      colors[i * 3 + 2] = col.b;
    }
    g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  }
  return g;
}

interface SharedClassKit {
  fuselageGeo: THREE.BufferGeometry;
  wingsGeo: THREE.BufferGeometry; // UV-mapped wings + flap-track canoes + horizontal tail
  staticAirframeGeo: THREE.BufferGeometry; // windshield, pylons, intakes, chevrons, nav lights (vertex-colored)
  liveryTrimGeo: THREE.BufferGeometry; // vTail, Karman belly fairing, engine cowls, spinners, SATCOM, VHF blades
  finDecalGeo: THREE.BufferGeometry | null; // merged L+R tail SVG decal planes
  fansGeo: THREE.BufferGeometry | null; // merged titanium fan rotors
  gearGeo: THREE.BufferGeometry | null; // merged struts + bogie beams + tires (shown on approach & taxi)
  strobeGeo: THREE.BufferGeometry | null; // anti-collision white strobes (wingtips + tail cone)
  rotorGeo?: THREE.BufferGeometry;
  fuselageRadius: number;
  lengthScale: number;
  groundContactOffsetY: number;
  isFighter: boolean;
  isHeli: boolean;
}

type WorldAirframeVariant =
  | 'a380'
  | 'b748'
  | 'heavy4'
  | 'beluga'
  | 'widebody_chev'
  | 'widebody'
  | 'b737max'
  | 'narrowbody'
  | 'rearjet'
  | 'bizjet'
  | 'turboprop_ttail'
  | 'turboprop'
  | 'vtail_prop'
  | 'high_prop'
  | 'low_prop'
  | 'milcargo'
  | 'fighter'
  | 'heli_attack'
  | 'heli';

const classKits = new Map<WorldAirframeVariant, SharedClassKit>();

function resolveWorldAirframeVariant(aircraftType?: string, callsign?: string): WorldAirframeVariant {
  const t = (aircraftType ?? '').trim().toUpperCase();
  const cls: Fr24ModelClass = resolveFr24ModelClass(t, callsign);
  if (cls === 'a380') return 'a380';
  if (cls === 'heavy4') return /^(B748|VC25)/.test(t) ? 'b748' : 'heavy4';
  if (cls === 'heli') return /^(H64|AH64)/.test(t) ? 'heli_attack' : 'heli';
  if (cls === 'fighter') return 'fighter';
  if (cls === 'milcargo') return 'milcargo';
  if (cls === 'widebody') {
    if (/^(A3ST|A306|BLG)/.test(t)) return 'beluga';
    if (/^(B78|A35)/.test(t)) return 'widebody_chev';
    return 'widebody';
  }
  if (cls === 'turboprop') return /^(AT[47]|DH8|BE30|B350|BE20)/.test(t) ? 'turboprop_ttail' : 'turboprop';
  if (cls === 'lightprop') {
    if (/^(BE35|V35)/.test(t)) return 'vtail_prop';
    if (/^(SR2|DA|PA28|M20)/.test(t)) return 'low_prop';
    return 'high_prop';
  }
  if (cls === 'bizjet') return 'bizjet';
  if (cls === 'rearjet') return 'rearjet';
  if (/^(B37|B38|B39|B3J|B73)/.test(t)) return 'b737max';
  return 'narrowbody';
}

function buildKitForClass(variant: WorldAirframeVariant): SharedClassKit {
  const isHeli = variant === 'heli' || variant === 'heli_attack';
  const isAh64 = variant === 'heli_attack';
  const isFighter = variant === 'fighter';
  const isSingleProp = variant === 'vtail_prop' || variant === 'high_prop' || variant === 'low_prop';
  const isVTail = variant === 'vtail_prop';
  const isTwinProp = variant === 'turboprop' || variant === 'turboprop_ttail';
  const isTurboprop = isTwinProp || isSingleProp;
  const isMilCargo = variant === 'milcargo';
  const isBeluga = variant === 'beluga';
  const isRear = variant === 'rearjet' || variant === 'bizjet';
  const isTTail = isRear || variant === 'turboprop_ttail' || isMilCargo;
  const engines4 = variant === 'a380' || variant === 'heavy4' || variant === 'b748' || variant === 'milcargo';
  const isWide =
    variant === 'widebody' || variant === 'widebody_chev' || variant === 'beluga';

  const lengthScale =
    variant === 'a380'
      ? 1.38
      : variant === 'b748'
        ? 1.40
        : variant === 'heavy4'
          ? 1.34
          : variant === 'beluga'
            ? 1.22
            : isWide
              ? 1.24
              : variant === 'milcargo'
                ? 1.2
                : variant === 'bizjet'
                  ? 0.78
                  : isTwinProp
                    ? 0.85
                    : isSingleProp
                      ? 0.60
                      : isHeli
                        ? 0.65
                        : isFighter
                          ? 0.76
                          : 1.0;

  const spanScale =
    variant === 'a380'
      ? 1.44
      : variant === 'b748'
        ? 1.38
        : variant === 'heavy4'
          ? 1.32
          : isWide
            ? 1.28
            : variant === 'milcargo'
              ? 1.25
              : isTwinProp
                ? 1.08
                : isSingleProp
                  ? 0.86
                  : isFighter
                    ? 0.72
                    : variant === 'bizjet'
                      ? 0.78
                      : 1.0;

  const r =
    variant === 'a380'
      ? 0.56
      : variant === 'beluga'
        ? 0.54
        : variant === 'heavy4' || variant === 'b748'
          ? 0.50
          : isWide
            ? 0.44
            : variant === 'milcargo'
              ? 0.46
              : isFighter || isSingleProp
                ? 0.22
                : variant === 'bizjet' || isHeli
                  ? 0.25
                  : 0.33;

  const len = 6.0 * lengthScale;
  const span = 5.6 * spanScale;
  const subtype =
    variant === 'a380'
      ? 'a380'
      : variant === 'b748'
        ? 'b748'
        : variant === 'heavy4'
          ? 'b747'
          : variant === 'beluga'
            ? 'beluga'
            : variant === 'milcargo'
              ? 'milcargo'
              : variant === 'heli_attack'
                ? 'ah64'
                : variant === 'widebody_chev'
                  ? 'b787'
                  : isWide
                    ? 'b777'
                    : variant === 'b737max'
                      ? 'b737'
                      : 'a320';

  const fuselageGeo = createLoftedFuselageGeometry({
    radius: r,
    totalLen: len,
    subtype,
    isFighter,
    isHeli,
    radialSegments: 24,
    lengthStations: 26,
  });

  const wingParts: THREE.BufferGeometry[] = [];
  const staticParts: THREE.BufferGeometry[] = [];
  const trimParts: THREE.BufferGeometry[] = [];
  const strobeParts: THREE.BufferGeometry[] = [];
  const gearParts: THREE.BufferGeometry[] = [];
  const tempDisposables: THREE.BufferGeometry[] = [];

  const wingY =
    variant === 'turboprop_ttail' || variant === 'turboprop' || variant === 'high_prop' || isMilCargo
      ? r * 0.68
      : -r * 0.28;

  // 1. Sculpted Karman wing-to-body fairing + Dorsal SATCOM Wi-Fi radome + VHF blades
  if (!isHeli && !isFighter) {
    const fairingBase = createWingToBodyFairingGeometry(r, len);
    tempDisposables.push(fairingBase);
    trimParts.push(preparePartGeo(fairingBase));

    if (isWide || variant === 'narrowbody' || variant === 'b737max' || variant === 'a380' || variant === 'heavy4' || variant === 'b748') {
      const satcom = new THREE.CapsuleGeometry(r * 0.20, len * 0.08, 4, 8);
      satcom.rotateX(Math.PI / 2);
      const vhf = new THREE.BoxGeometry(0.018, 0.12 * lengthScale, 0.18 * lengthScale);
      tempDisposables.push(satcom, vhf);
      trimParts.push(
        preparePartGeo(satcom, {
          scale: [0.85, 0.45, 1.0],
          translate: [0, r * (variant === 'a380' ? 1.32 : isBeluga ? 1.56 : 0.96), -len * 0.04],
        }),
        preparePartGeo(vhf, {
          rotateX: -0.32,
          translate: [0, r * (variant === 'a380' ? 1.35 : isBeluga ? 1.58 : 1.00), -len * 0.22],
        }),
      );
    }
  }

  // 2. Multi-Pane Optical Cockpit Windshield
  if (isFighter || isAh64) {
    const canopyRaw = new THREE.CapsuleGeometry(r * (isAh64 ? 0.5 : 0.56), len * (isAh64 ? 0.24 : 0.18), 8, 12);
    canopyRaw.rotateX(Math.PI / 2);
    tempDisposables.push(canopyRaw);
    staticParts.push(
      preparePartGeo(canopyRaw, {
        translate: [0, r * (isAh64 ? 0.85 : 0.58), -len * (isAh64 ? 0.18 : 0.25)],
        colorHex: '#070E1A',
      }),
    );
  } else {
    const windRaw = createCockpitWindshieldGeometry(r, len, isHeli ? 'a320' : subtype);
    tempDisposables.push(windRaw);
    staticParts.push(
      preparePartGeo(windRaw, {
        colorHex: '#050B16',
      }),
    );
  }

  // 3. Cambered NACA Airfoil Swept Wings + AH-64 stub weapon wings
  const wingRaw = isHeli
    ? new THREE.BoxGeometry(span * (isAh64 ? 0.44 : 0.16), 0.06, isAh64 ? 0.45 : 0.55)
    : createLoftedWingGeometry({
        halfSpan: span * 0.5,
        rootChord: isFighter ? 2.15 : isTurboprop ? 0.72 : 1.38 * lengthScale,
        tipChord: isFighter ? 0.38 : isTurboprop ? 0.34 : 0.32 * lengthScale,
        sweepZ: isFighter ? 1.38 : isTurboprop ? 0.14 : 1.18 * lengthScale,
        dihedralY: isTurboprop || isMilCargo ? -0.06 : 0.22 * spanScale,
        rootThick: isFighter ? 0.065 : 0.095 * lengthScale,
        tipThick: isFighter ? 0.025 : 0.032 * lengthScale,
        winglets: !isFighter && !isTurboprop && !isMilCargo && variant !== 'b748',
        rakedTip: variant === 'widebody_chev' || variant === 'b748',
        splitScimitar: variant === 'b737max',
        flapTrackFairings: isFighter || isTurboprop ? 0 : 3,
      });
  tempDisposables.push(wingRaw);
  if (isHeli) {
    wingParts.push(preparePartGeo(wingRaw, {translate: [0, -r * 0.12, -0.15]}, true));
  } else {
    wingParts.push(
      preparePartGeo(wingRaw, {translate: [r * 0.35, wingY, -0.35]}, true),
      preparePartGeo(
        wingRaw,
        {
          scale: [-1, 1, 1],
          translate: [-r * 0.35, wingY, -0.35],
        },
        true,
      ),
    );
  }

  // 4. Wingtip Navigation Lights + Strobe Beacons
  if (!isHeli) {
    const navRaw = new THREE.SphereGeometry(0.055, 6, 6);
    tempDisposables.push(navRaw);
    staticParts.push(
      preparePartGeo(navRaw, {
        translate: [-(r * 0.35 + span * 0.5), wingY + 0.18, 0.72],
        colorHex: '#EF4444',
      }),
      preparePartGeo(navRaw, {
        translate: [r * 0.35 + span * 0.5, wingY + 0.18, 0.72],
        colorHex: '#22C55E',
      }),
    );
    strobeParts.push(
      preparePartGeo(navRaw, {translate: [-(r * 0.35 + span * 0.51), wingY + 0.22, 0.76]}),
      preparePartGeo(navRaw, {translate: [r * 0.35 + span * 0.51, wingY + 0.22, 0.76]}),
      preparePartGeo(navRaw, {translate: [0, r * 0.25, len * 0.50]}),
    );
  }

  // 5. Vertical Stabilizer Fin + Fin SVG Decal Mesh (skipped for Beech V35 butterfly V-tail!)
  const finH = (isFighter ? 0.85 : isHeli ? 0.62 : 1.28) * lengthScale;
  if (!isVTail) {
    const vTailRaw = createLoftedFinGeometry(
      1.08 * lengthScale,
      0.46 * lengthScale,
      finH,
      0.82 * lengthScale,
      0.055 * lengthScale,
    );
    tempDisposables.push(vTailRaw);
    if (isFighter) {
      const cantL = vTailRaw.clone();
      cantL.rotateZ(0.28);
      const cantR = vTailRaw.clone();
      cantR.rotateZ(-0.28);
      tempDisposables.push(cantL, cantR);
      trimParts.push(
        preparePartGeo(cantL, {translate: [-r * 0.55, r * 0.38, len * 0.24]}),
        preparePartGeo(cantR, {translate: [r * 0.55, r * 0.38, len * 0.24]}),
      );
    } else {
      trimParts.push(
        preparePartGeo(vTailRaw, {translate: [0, r * 0.52, len * 0.24]}),
      );
    }
  }

  let finDecalGeo: THREE.BufferGeometry | null = null;
  if (!isFighter && !isMilCargo && !isVTail) {
    const decRaw = new THREE.PlaneGeometry(0.68 * lengthScale, finH * 0.62);
    const decR = preparePartGeo(
      decRaw,
      {
        rotateY: Math.PI / 2,
        translate: [0.055 * lengthScale, r * 0.52 + finH * 0.52, len * 0.24 + 0.85 * lengthScale],
      },
      true,
    );
    const decL = preparePartGeo(
      decRaw,
      {
        rotateY: -Math.PI / 2,
        translate: [-0.055 * lengthScale, r * 0.52 + finH * 0.52, len * 0.24 + 0.85 * lengthScale],
      },
      true,
    );
    finDecalGeo = mergeGeometries([decR, decL], false);
    decRaw.dispose();
    decR.dispose();
    decL.dispose();
  }

  // 6. Horizontal Stabilizers (plus Beech V35 33-deg butterfly V-tail & Beluga tail endplates)
  if (!isHeli) {
    const hRaw = createLoftedWingGeometry({
      halfSpan: span * (isVTail ? 0.24 : 0.21),
      rootChord: 0.56 * lengthScale,
      tipChord: 0.21 * lengthScale,
      sweepZ: 0.42 * lengthScale,
      dihedralY: isVTail ? span * 0.14 : 0.04 * spanScale,
      rootThick: 0.04 * lengthScale,
      tipThick: 0.018 * lengthScale,
      winglets: false,
      flapTrackFairings: 0,
    });
    tempDisposables.push(hRaw);
    const hY = isTTail ? r * 0.52 + finH * 0.92 : r * 0.26;
    const hZ = len * 0.38;
    wingParts.push(
      preparePartGeo(hRaw, {translate: [0.08, hY, hZ]}, true),
      preparePartGeo(hRaw, {scale: [-1, 1, 1], translate: [-0.08, hY, hZ]}, true),
    );
    if (isBeluga) {
      const endplate = new THREE.BoxGeometry(0.05, 0.65, 0.72);
      tempDisposables.push(endplate);
      trimParts.push(
        preparePartGeo(endplate, {translate: [span * 0.22, hY, hZ + 0.45]}),
        preparePartGeo(endplate, {translate: [-span * 0.22, hY, hZ + 0.45]}),
      );
    }
  }

  // 7. Sculpted Turbofan Nacelles, Twin/Single Propellers, Chevrons, Spinners & Fan Discs
  const engines = isHeli
    ? []
    : isSingleProp
      ? [{x: 0, y: 0, z: -len * 0.44}]
      : isFighter
        ? [
            {x: r * 0.44, y: 0, z: len * 0.36},
            {x: -r * 0.44, y: 0, z: len * 0.36},
          ]
        : isRear
          ? [
              {x: r * 1.15, y: r * 0.24, z: len * 0.25},
              {x: -r * 1.15, y: r * 0.24, z: len * 0.25},
            ]
          : engines4
            ? [
                {x: span * 0.19, y: wingY - r * 0.36, z: -0.22},
                {x: -span * 0.19, y: wingY - r * 0.36, z: -0.22},
                {x: span * 0.34, y: wingY - r * 0.26, z: 0.22},
                {x: -span * 0.34, y: wingY - r * 0.26, z: 0.22},
              ]
            : [
                {x: span * 0.21, y: wingY - (isTwinProp ? 0.04 : r * 0.34), z: -0.22},
                {x: -span * 0.21, y: wingY - (isTwinProp ? 0.04 : r * 0.34), z: -0.22},
              ];

  const fanParts: THREE.BufferGeometry[] = [];
  if (engines.length > 0) {
    const cowlR = isTurboprop ? r * 0.42 : r * 0.56;
    const cowlLen = isTurboprop ? 0.78 : 1.02 * lengthScale;
    const cowlRaw = createSculptedNacelleGeometry(cowlR, cowlLen);
    const intakeRaw = new THREE.CylinderGeometry(cowlR * 0.8, cowlR * 0.74, cowlLen * 0.82, 14);
    intakeRaw.rotateX(Math.PI / 2);
    const fanRaw = createMultiBladeFanGeometry(cowlR * 0.76, 12);
    const propBladeRaw = new THREE.BoxGeometry(0.055, cowlR * 3.1, 0.02);
    const spinnerRaw = new THREE.ConeGeometry(cowlR * 0.24, 0.18, 10);
    spinnerRaw.rotateX(-Math.PI / 2);
    const pylonRaw = createSculptedPylonGeometry(0.68 * lengthScale, 0.30 * lengthScale, 0.05);
    const chevronRaw = createChevronNozzleGeometry(cowlR, 0.14 * lengthScale, 12);
    tempDisposables.push(cowlRaw, intakeRaw, fanRaw, propBladeRaw, spinnerRaw, pylonRaw, chevronRaw);

    for (const pos of engines) {
      if (!isSingleProp) {
        trimParts.push(
          preparePartGeo(cowlRaw, {translate: [pos.x, pos.y, pos.z]}),
        );
        staticParts.push(
          preparePartGeo(intakeRaw, {translate: [pos.x, pos.y, pos.z], colorHex: '#0F172A'}),
        );
      }
      trimParts.push(
        preparePartGeo(spinnerRaw, {
          translate: [pos.x, pos.y, pos.z - (isSingleProp ? 0.06 : 0.42 * lengthScale)],
        }),
      );
      if (variant === 'widebody_chev' || variant === 'b748' || variant === 'b737max') {
        staticParts.push(
          preparePartGeo(chevronRaw, {
            translate: [pos.x, pos.y, pos.z + cowlLen * 0.46],
            colorHex: '#1E293B',
          }),
        );
      }
      if (!isFighter && !isRear && !isSingleProp && !isTwinProp) {
        staticParts.push(
          preparePartGeo(pylonRaw, {
            translate: [pos.x, pos.y + r * 0.34, pos.z + 0.10],
            colorHex: '#CBD5E1',
          }),
        );
      }
      if (isTurboprop) {
        const bladeZ = pos.z - (isSingleProp ? 0.04 : cowlLen * 0.48);
        fanParts.push(
          preparePartGeo(propBladeRaw, {translate: [pos.x, pos.y, bladeZ]}),
          preparePartGeo(propBladeRaw, {rotateZ: Math.PI / 3, translate: [pos.x, pos.y, bladeZ]}),
          preparePartGeo(propBladeRaw, {rotateZ: -Math.PI / 3, translate: [pos.x, pos.y, bladeZ]}),
        );
      } else {
        fanParts.push(
          preparePartGeo(fanRaw, {translate: [pos.x, pos.y, pos.z - 0.32 * lengthScale]}),
        );
      }
    }
  }

  // 8. Retractable Landing Gear Geometry (Nose + Main Struts, Bogies & Tires)
  const gearDrop = isFighter || isSingleProp ? 0.28 : 0.38;
  const tireR = isWide || variant === 'a380' || variant === 'heavy4' || variant === 'b748' ? 0.115 : 0.092;
  const wheelCenterY = -r - gearDrop + 0.04;
  const groundContactOffsetY = wheelCenterY - tireR;
  if (!isHeli) {
    const strutRaw = new THREE.CylinderGeometry(0.032, 0.032, gearDrop, 8);
    const tireRaw = new THREE.CylinderGeometry(tireR, tireR, 0.075, 12);
    tireRaw.rotateZ(Math.PI / 2);
    const beamRaw = new THREE.BoxGeometry(0.045, 0.045, 0.28);
    tempDisposables.push(strutRaw, tireRaw, beamRaw);

    const isQuad = isWide || variant === 'a380' || variant === 'heavy4' || variant === 'b748';
    const gearSpots = [
      {x: 0, z: -len * 0.28, isNose: true},
      {x: span * 0.125, z: 0.24, isNose: false},
      {x: -span * 0.125, z: 0.24, isNose: false},
    ];
    for (const gp of gearSpots) {
      gearParts.push(
        preparePartGeo(strutRaw, {
          translate: [gp.x, -r - gearDrop * 0.45, gp.z],
          colorHex: '#CBD5E1',
        }),
      );
      if (isQuad && !gp.isNose) {
        gearParts.push(
          preparePartGeo(beamRaw, {translate: [gp.x, wheelCenterY, gp.z], colorHex: '#94A3B8'}),
        );
        for (const dz of [-0.11, 0.11]) {
          gearParts.push(
            preparePartGeo(tireRaw, {translate: [gp.x - 0.07, wheelCenterY, gp.z + dz], colorHex: '#1E293B'}),
            preparePartGeo(tireRaw, {translate: [gp.x + 0.07, wheelCenterY, gp.z + dz], colorHex: '#1E293B'}),
          );
        }
      } else {
        gearParts.push(
          preparePartGeo(tireRaw, {translate: [gp.x - 0.055, wheelCenterY, gp.z], colorHex: '#1E293B'}),
          preparePartGeo(tireRaw, {translate: [gp.x + 0.055, wheelCenterY, gp.z], colorHex: '#1E293B'}),
        );
      }
    }
  }

  let rotorGeo: THREE.BufferGeometry | undefined;
  if (isHeli) {
    const b1 = new THREE.BoxGeometry(span * 1.15, 0.04, 0.18);
    const b2 = new THREE.BoxGeometry(0.18, 0.04, span * 1.15);
    const p1 = preparePartGeo(b1);
    const p2 = preparePartGeo(b2);
    rotorGeo = mergeGeometries([p1, p2], false);
    b1.dispose();
    b2.dispose();
    p1.dispose();
    p2.dispose();
  }

  const wingsGeo = mergeGeometries(wingParts, false);
  const staticAirframeGeo = mergeGeometries(staticParts, false);
  const liveryTrimGeo = mergeGeometries(trimParts, false);
  const fansGeo = fanParts.length > 0 ? mergeGeometries(fanParts, false) : null;
  const gearGeo = gearParts.length > 0 ? mergeGeometries(gearParts, false) : null;
  const strobeGeo = strobeParts.length > 0 ? mergeGeometries(strobeParts, false) : null;

  for (const g of tempDisposables) g.dispose();
  for (const g of wingParts) g.dispose();
  for (const g of staticParts) g.dispose();
  for (const g of trimParts) g.dispose();
  for (const g of fanParts) g.dispose();
  for (const g of gearParts) g.dispose();
  for (const g of strobeParts) g.dispose();

  return {
    fuselageGeo,
    wingsGeo,
    staticAirframeGeo,
    liveryTrimGeo,
    finDecalGeo,
    fansGeo,
    gearGeo,
    strobeGeo,
    rotorGeo,
    fuselageRadius: r,
    lengthScale,
    groundContactOffsetY,
    isFighter,
    isHeli,
  };
}

function getKit(variant: WorldAirframeVariant): SharedClassKit {
  let kit = classKits.get(variant);
  if (!kit) {
    kit = buildKitForClass(variant);
    classKits.set(variant, kit);
  }
  return kit;
}

const sharedVertexColorMat = new THREE.MeshPhysicalMaterial({
  vertexColors: true,
  emissive: '#94A3B8',
  emissiveIntensity: 0.18,
  roughness: 0.22,
  metalness: 0.22,
  clearcoat: 0.92,
  clearcoatRoughness: 0.14,
  envMapIntensity: 1.5,
});
let sharedTexturedWingMat: THREE.MeshPhysicalMaterial | null = null;
function getSharedTexturedWingMat(maxAnisotropy: number): THREE.MeshPhysicalMaterial {
  if (!sharedTexturedWingMat) {
    sharedTexturedWingMat = new THREE.MeshPhysicalMaterial({
      map: getWingSurfaceTexture(maxAnisotropy),
      color: '#FFFFFF',
      emissive: '#CBD5E1',
      emissiveIntensity: 0.34,
      roughness: 0.28,
      metalness: 0.22,
      clearcoat: 0.45,
      clearcoatRoughness: 0.18,
      envMapIntensity: 1.55,
    });
  }
  return sharedTexturedWingMat;
}
const sharedAirnavYellowMat = new THREE.MeshPhysicalMaterial({
  color: '#FACC15',
  emissive: '#CA8A04',
  emissiveIntensity: 0.38,
  roughness: 0.18,
  metalness: 0.22,
  clearcoat: 0.96,
  clearcoatRoughness: 0.08,
  envMapIntensity: 1.55,
});
const sharedAirnavTrimMat = new THREE.MeshPhysicalMaterial({
  color: '#EAB308',
  emissive: '#A16207',
  emissiveIntensity: 0.30,
  roughness: 0.20,
  metalness: 0.24,
  clearcoat: 0.92,
  clearcoatRoughness: 0.10,
  envMapIntensity: 1.5,
});
const sharedAirnavSelectedMat = new THREE.MeshPhysicalMaterial({
  color: '#FEF08A',
  emissive: '#D97706',
  emissiveIntensity: 0.48,
  roughness: 0.15,
  metalness: 0.24,
  clearcoat: 0.98,
  envMapIntensity: 1.6,
});
const sharedIntakeMat = new THREE.MeshStandardMaterial({
  color: '#0F172A',
  roughness: 0.78,
  metalness: 0.25,
});
const sharedTitaniumMat = new THREE.MeshStandardMaterial({
  color: '#E2E8F0',
  emissive: '#475569',
  emissiveIntensity: 0.12,
  roughness: 0.18,
  metalness: 0.88,
});
const sharedStrobeMat = new THREE.MeshBasicMaterial({color: '#FFFFFF'});
const sharedEmissiveSelectedMat = new THREE.MeshBasicMaterial({color: '#F59E0B', depthTest: false});
const sharedEmissiveEmergMat = new THREE.MeshBasicMaterial({color: '#EF4444', depthTest: false});

interface LiveryMaterialEntry {
  fuselageMat: THREE.MeshStandardMaterial;
  tailMat: THREE.MeshStandardMaterial;
  noseMat: THREE.MeshStandardMaterial;
  releaseFus: () => void;
  releaseTail: () => void;
  refCount: number;
}

const liveryMatCache = new Map<string, LiveryMaterialEntry>();

function acquireWorldLiveryMaterials(
  flight: LiveFlight,
  maxAnisotropy: number,
): {entry: LiveryMaterialEntry; release: () => void} {
  const livery = resolveAirlineLivery(flight.airlineIcao, flight.callsign);
  const special = resolveSpecialLivery(flight.registration, flight.callsign);
  const manifestAirline = resolveAirlineManifest(flight.airlineIcao, flight.callsign);
  const spec = resolveAircraftSpec(flight.aircraftType);
  const acCode = (flight.aircraftType || spec.code || 'A320').toUpperCase();
  const key = `${acCode}_${manifestAirline.icao}_${special?.theme ?? 'std'}`;

  let entry = liveryMatCache.get(key);
  if (!entry) {
    const fus = acquireCompositedLiveryTexture(acCode, manifestAirline.icao, flight.callsign, maxAnisotropy);
    const tail = acquireSvgTailSkinTexture(livery, special, maxAnisotropy);
    const fuselageMat = new THREE.MeshStandardMaterial({
      map: fus.texture,
      emissive: '#F1F5F9',
      emissiveMap: fus.texture,
      emissiveIntensity: 0.36,
      roughness: 0.22,
      metalness: 0.14,
      envMapIntensity: 1.55,
    });
    const tailMat = new THREE.MeshStandardMaterial({
      map: tail.texture,
      color: '#FFFFFF',
      emissive: '#FFFFFF',
      emissiveMap: tail.texture,
      emissiveIntensity: 0.34,
      roughness: 0.24,
      metalness: 0.12,
      envMapIntensity: 1.5,
    });
    const trimHex = special?.primaryHex || manifestAirline.primaryHex || livery.tailHex;
    const noseMat = new THREE.MeshStandardMaterial({
      color: trimHex,
      emissive: trimHex,
      emissiveIntensity: 0.28,
      roughness: 0.24,
      metalness: 0.16,
      envMapIntensity: 1.45,
    });
    entry = {
      fuselageMat,
      tailMat,
      noseMat,
      releaseFus: fus.release,
      releaseTail: tail.release,
      refCount: 0,
    };
    liveryMatCache.set(key, entry);
  }
  entry.refCount++;
  const captured = entry;
  return {
    entry: captured,
    release: () => {
      captured.refCount--;
      if (captured.refCount <= 0 && liveryMatCache.size > 96) {
        captured.fuselageMat.dispose();
        captured.tailMat.dispose();
        captured.noseMat.dispose();
        captured.releaseFus();
        captured.releaseTail();
        liveryMatCache.delete(key);
      }
    },
  };
}

export interface WorldAircraftHandle {
  group: THREE.Group;
  bodyGroup: THREE.Group;
  fansMesh?: THREE.Mesh;
  strobeLights?: THREE.Mesh;
  rotor?: THREE.Mesh;
  beaconMesh?: THREE.Mesh;
  groundContactOffsetY: number;
  modelKey: string;
  dispose: () => void;
}

export function buildWorld3DAircraft(
  flight: LiveFlight,
  maxAnisotropy: number,
  isSelected: boolean,
  isEmergency: boolean,
  useAirnavYellow = false,
): WorldAircraftHandle {
  const variant = resolveWorldAirframeVariant(flight.aircraftType, flight.callsign);
  const kit = getKit(variant);
  const liv = useAirnavYellow ? null : acquireWorldLiveryMaterials(flight, maxAnisotropy);
  const gearDown = Boolean(flight.onGround || flight.altitudeFt < 2400);

  const group = new THREE.Group();
  const bodyGroup = new THREE.Group();
  group.add(bodyGroup);

  // Draw Call 1: Multi-Station Lofted Fuselage (Live Canvas UV Compositor OR AirNav Golden Yellow)
  const fusMesh = new THREE.Mesh(
    kit.fuselageGeo,
    useAirnavYellow
      ? isSelected
        ? sharedAirnavSelectedMat
        : sharedAirnavYellowMat
      : liv!.entry.fuselageMat,
  );
  fusMesh.castShadow = true;
  fusMesh.receiveShadow = true;
  fusMesh.renderOrder = isSelected ? 26 : 18;
  bodyGroup.add(fusMesh);

  // Draw Call 2: UV-Textured Coroguard / Slat / Flap Wings & Stabilizers
  const wingMesh = new THREE.Mesh(
    kit.wingsGeo,
    useAirnavYellow ? sharedAirnavYellowMat : getSharedTexturedWingMat(maxAnisotropy),
  );
  wingMesh.castShadow = true;
  wingMesh.receiveShadow = true;
  wingMesh.renderOrder = isSelected ? 26 : 18;
  bodyGroup.add(wingMesh);

  // Draw Call 3: Merged Static Airframe (Optical Windshield, Pylons, Intakes, Chevrons, Nav Lights)
  const staticMesh = new THREE.Mesh(kit.staticAirframeGeo, sharedVertexColorMat);
  staticMesh.castShadow = true;
  staticMesh.renderOrder = isSelected ? 26 : 18;
  bodyGroup.add(staticMesh);

  // Draw Call 4: Merged Vertical Fin, Nacelle Cowls, Karman Fairing, Spinners, SATCOM, VHF
  const trimMesh = new THREE.Mesh(
    kit.liveryTrimGeo,
    useAirnavYellow ? sharedAirnavTrimMat : liv!.entry.noseMat,
  );
  trimMesh.castShadow = true;
  trimMesh.renderOrder = isSelected ? 26 : 18;
  bodyGroup.add(trimMesh);

  // Draw Call 4b (Live Livery Mode): Fin Airline Tail Emblem
  if (!useAirnavYellow && kit.finDecalGeo && liv) {
    const finMesh = new THREE.Mesh(kit.finDecalGeo, liv.entry.tailMat);
    finMesh.renderOrder = isSelected ? 27 : 19;
    bodyGroup.add(finMesh);
  }

  // Draw Call 5: Merged Multi-Blade Titanium Fans / Propellers
  let fansMesh: THREE.Mesh | undefined;
  if (kit.fansGeo) {
    fansMesh = new THREE.Mesh(kit.fansGeo, sharedTitaniumMat);
    fansMesh.renderOrder = isSelected ? 26 : 18;
    bodyGroup.add(fansMesh);
  }

  // Optional Retractable Landing Gear (extended on taxi & final approach < 2,400 ft)
  if (gearDown && kit.gearGeo) {
    const gearMesh = new THREE.Mesh(kit.gearGeo, sharedVertexColorMat);
    gearMesh.castShadow = true;
    gearMesh.renderOrder = isSelected ? 26 : 18;
    bodyGroup.add(gearMesh);
  }

  // Wingtip + Tail Strobe Lights
  let strobeLights: THREE.Mesh | undefined;
  if (kit.strobeGeo) {
    strobeLights = new THREE.Mesh(kit.strobeGeo, sharedStrobeMat);
    strobeLights.renderOrder = 28;
    bodyGroup.add(strobeLights);
  }

  let rotor: THREE.Mesh | undefined;
  if (kit.isHeli && kit.rotorGeo) {
    rotor = new THREE.Mesh(kit.rotorGeo, sharedIntakeMat);
    rotor.castShadow = true;
    rotor.position.set(0, kit.fuselageRadius * 1.15, 0);
    bodyGroup.add(rotor);
  }

  let beaconMesh: THREE.Mesh | undefined;
  if (isSelected || isEmergency) {
    const haloGeo = new THREE.RingGeometry(2.15, 2.52, 28);
    haloGeo.rotateX(-Math.PI / 2);
    const halo = new THREE.Mesh(
      haloGeo,
      isEmergency ? sharedEmissiveEmergMat : sharedEmissiveSelectedMat,
    );
    halo.position.y = 0.05;
    halo.renderOrder = 25;
    group.add(halo);
    beaconMesh = halo;
  }

  const styleTag = useAirnavYellow ? 'airnav' : `livery|${flight.airlineIcao || flight.callsign.slice(0, 3)}`;
  return {
    group,
    bodyGroup,
    fansMesh,
    strobeLights,
    rotor,
    beaconMesh,
    groundContactOffsetY: kit.groundContactOffsetY,
    modelKey: `${styleTag}|${variant}|g${gearDown ? 1 : 0}|${isSelected ? 1 : 0}|${isEmergency ? 1 : 0}`,
    dispose: () => {
      if (beaconMesh) beaconMesh.geometry.dispose();
      liv?.release();
    },
  };
}
