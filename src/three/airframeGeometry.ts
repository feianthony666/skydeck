import * as THREE from 'three';

export interface LoftedFuselageOptions {
  radius: number;
  totalLen: number;
  subtype?: string;
  isFighter?: boolean;
  isHeli?: boolean;
  radialSegments?: number;
  lengthStations?: number;
}

/**
 * Generates a continuous multi-station lofted aircraft fuselage (Z-axis: -Z = Nose, +Z = Tail)
 * preserving standard CylinderGeometry UVs so GeoFS / SkyDeck livery skins map cleanly without seams.
 */
export function createLoftedFuselageGeometry(opts: LoftedFuselageOptions): THREE.BufferGeometry {
  const {
    radius: r,
    totalLen: len,
    subtype = 'a320',
    isFighter = false,
    isHeli = false,
    radialSegments = 28,
    lengthStations = 34,
  } = opts;

  const isA380 = subtype === 'a380';
  const isBeluga = subtype === 'beluga';
  const isB748 = subtype === 'b748';
  const isB747 = subtype === 'b747' || isB748;
  const isMilCargo = subtype === 'milcargo';
  const isAh64 = subtype === 'ah64';
  const isSleekWide = subtype === 'b787' || subtype === 'a350' || subtype === 'c919';

  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (let s = 0; s <= lengthStations; s++) {
    const f = s / lengthStations; // 0 = nose tip (-Z), 1 = tail tip (+Z)
    const z = (f - 0.5) * len;

    let scale = 1.0;
    let rxScale = 1.0;
    let ryScale = 1.03;
    let cy = 0;

    if (isHeli || isAh64) {
      if (f < 0.25) {
        const t = f / 0.25;
        scale = Math.sin(t * (Math.PI / 2));
        cy = -r * 0.1 * (1 - t);
        if (isAh64) {
          rxScale = 0.68;
          ryScale = 1.12;
        }
      } else if (f < 0.56) {
        scale = 1.0;
        if (isAh64) {
          rxScale = 0.72;
          ryScale = 1.24;
        }
      } else {
        const t = (f - 0.56) / 0.44;
        scale = Math.max(0.14, 1.0 - t * 0.84);
        cy = r * (isAh64 ? 0.36 : 0.28) * t;
        if (isAh64) {
          rxScale = 0.62;
        }
      }
    } else if (isFighter) {
      if (f < 0.26) {
        const t = f / 0.26;
        scale = Math.pow(t, 0.72);
        rxScale = 1.15;
        ryScale = 0.88;
      } else if (f < 0.72) {
        scale = 1.0;
        rxScale = 1.32;
        ryScale = 0.82;
      } else {
        const t = (f - 0.72) / 0.28;
        scale = Math.max(0.45, 1.0 - t * 0.52);
        rxScale = 1.25;
        ryScale = 0.85;
      }
    } else {
      const noseEnd = isSleekWide ? 0.175 : 0.155;
      if (f < noseEnd) {
        const t = f / noseEnd;
        scale = Math.pow(Math.sin(t * (Math.PI / 2)), isSleekWide ? 0.88 : 0.96);
        cy = -r * (isSleekWide ? 0.26 : isBeluga ? 0.34 : 0.20) * (1 - t) * (1 - t);
      } else if (f < 0.75) {
        scale = 1.0;
      } else {
        const t = (f - 0.75) / 0.25;
        // Preserve open APU exhaust ring diameter at tail tip
        scale = Math.max(0.11, Math.pow(1 - t, 0.80));
        cy = (isMilCargo ? r * 0.54 : r * 0.38) * t;
      }

      if (isA380) {
        ryScale = 1.36;
        rxScale = 0.96;
      } else if (isBeluga && f > 0.12 && f < 0.76) {
        const belugaEnv = Math.sin(((f - 0.12) / 0.64) * Math.PI);
        ryScale = 1.05 + 0.58 * Math.pow(belugaEnv, 0.65);
        rxScale = 1.0 + 0.24 * Math.pow(belugaEnv, 0.75);
        cy += r * 0.42 * Math.pow(belugaEnv, 0.7);
      } else if (isB747 && f > 0.09 && f < (isB748 ? 0.55 : 0.48)) {
        const deckSpan = isB748 ? 0.46 : 0.39;
        const humpEnv = Math.sin(((f - 0.09) / deckSpan) * Math.PI);
        ryScale = 1.04 + 0.38 * humpEnv;
        cy += r * 0.24 * humpEnv;
      } else if (isSleekWide) {
        ryScale = 1.08;
        rxScale = 0.98;
      }
    }

    const vCoord = THREE.MathUtils.clamp(1.0 - (f - 0.14) / 0.66, 0.01, 0.99);

    for (let j = 0; j <= radialSegments; j++) {
      const u = j / radialSegments;
      const theta = u * Math.PI * 2;
      const sx = Math.sin(theta);
      const sy = -Math.cos(theta);

      // Flatten lower cargo belly subtly on commercial widebodies
      const bellyFlatten = sy < -0.5 && !isFighter && !isHeli ? 0.94 : 1.0;
      const crownStretch = sy > 0 && isB747 && f > 0.09 && f < 0.48 ? 1.06 : 1.0;
      const x = sx * r * scale * rxScale;
      const y = cy + sy * r * scale * ryScale * crownStretch * bellyFlatten;

      positions.push(x, y, z);
      uvs.push(u, vCoord);
    }
  }

  const stride = radialSegments + 1;
  for (let s = 0; s < lengthStations; s++) {
    for (let j = 0; j < radialSegments; j++) {
      const a = s * stride + j;
      const b = a + 1;
      const c = (s + 1) * stride + j;
      const d = c + 1;
      indices.push(a, c, b);
      indices.push(b, c, d);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Smooth aerodynamic wing-to-body Karman belly fairing (replaces simple CapsuleGeometry stub).
 */
export function createWingToBodyFairingGeometry(r: number, len: number): THREE.BufferGeometry {
  const stations = 14;
  const radSegs = 16;
  const positions: number[] = [];
  const indices: number[] = [];
  const fairingLen = len * 0.30;

  for (let s = 0; s <= stations; s++) {
    const f = s / stations;
    const z = (f - 0.5) * fairingLen + len * 0.015;
    const env = Math.sin(f * Math.PI);
    const rx = r * (0.28 + 0.88 * Math.pow(env, 0.72));
    const ry = r * (0.14 + 0.42 * Math.pow(env, 0.85));
    const cy = -r * 0.56 - r * 0.14 * env;

    for (let j = 0; j <= radSegs; j++) {
      const ang = (j / radSegs) * Math.PI * 2;
      positions.push(Math.sin(ang) * rx, cy + Math.cos(ang) * ry, z);
    }
  }

  const stride = radSegs + 1;
  for (let s = 0; s < stations; s++) {
    for (let j = 0; j < radSegs; j++) {
      const a = s * stride + j;
      const b = a + 1;
      const c = (s + 1) * stride + j;
      const d = c + 1;
      indices.push(a, b, c, b, d, c);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Multi-pane faceted optical cockpit windshield geometry contoured to Boeing / Airbus / A350-B787 silhouettes.
 */
export function createCockpitWindshieldGeometry(
  r: number,
  len: number,
  subtype: string,
): THREE.BufferGeometry {
  const isWideMask = subtype === 'a350' || subtype === 'b787' || subtype === 'c919';
  const isBoeing = subtype === 'b737' || subtype === 'b747' || subtype === 'b748' || subtype === 'b777';
  const isB74x = subtype === 'b747' || subtype === 'b748';
  const isBeluga = subtype === 'beluga';
  const paneCols = isWideMask ? 4 : 6;
  const spanAngle = THREE.MathUtils.degToRad(isWideMask ? 132 : 118);

  const positions: number[] = [];
  const indices: number[] = [];

  const zTop = -len * (isB74x ? 0.355 : isBeluga ? 0.415 : 0.392);
  const zBot = -len * (isB74x ? 0.39 : isBeluga ? 0.448 : 0.432);
  const yTop = isB74x ? r * 0.84 : isBeluga ? r * 0.14 : r * 0.46;
  const yBot = isB74x ? r * 0.64 : isBeluga ? -r * 0.04 : r * 0.24;
  const rTop = r * 0.62;
  const rBot = r * 0.86;

  let vOffset = 0;
  for (let p = 0; p < paneCols; p++) {
    const t0 = (p / paneCols - 0.5) * spanAngle;
    const t1 = ((p + 1) / paneCols - 0.5) * spanAngle;
    // Slight gap between glazing panes to suggest center mullion & pillars
    const inset = 0.018;
    const a0 = t0 + inset;
    const a1 = t1 - inset;

    const vSweep0 = isBoeing ? Math.abs(a0) * 0.055 * len : Math.abs(a0) * 0.03 * len;
    const vSweep1 = isBoeing ? Math.abs(a1) * 0.055 * len : Math.abs(a1) * 0.03 * len;

    const x0t = Math.sin(a0) * rTop;
    const z0t = zTop + vSweep0;
    const x1t = Math.sin(a1) * rTop;
    const z1t = zTop + vSweep1;

    const x0b = Math.sin(a0) * rBot;
    const z0b = zBot + vSweep0 * 1.15;
    const x1b = Math.sin(a1) * rBot;
    const z1b = zBot + vSweep1 * 1.15;

    const yEdgeDrop = Math.max(Math.abs(a0), Math.abs(a1)) * r * 0.06;

    positions.push(
      x0t, yTop - yEdgeDrop, z0t,
      x1t, yTop - yEdgeDrop, z1t,
      x1b, yBot - yEdgeDrop, z1b,
      x0b, yBot - yEdgeDrop, z0b,
    );
    indices.push(vOffset, vOffset + 2, vOffset + 1, vOffset, vOffset + 3, vOffset + 2);
    vOffset += 4;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

export interface LoftedWingOptions {
  halfSpan: number;
  rootChord: number;
  tipChord: number;
  sweepZ: number;
  dihedralY: number;
  rootThick: number;
  tipThick: number;
  winglets?: boolean;
  rakedTip?: boolean;
  splitScimitar?: boolean;
  flapTrackFairings?: number;
}

/**
 * Generates a realistic cambered NACA airfoil swept right (+X) wing with full UV mapping
 * (for coroguard center wingbox, slat/flap seams & underwing markings), blended upturned sharklets,
 * Boeing split-scimitar winglets or raked tips, plus sculpted underwing flap-track canoe fairings.
 */
export function createLoftedWingGeometry(opts: LoftedWingOptions): THREE.BufferGeometry {
  const {
    halfSpan,
    rootChord,
    tipChord,
    sweepZ,
    dihedralY,
    rootThick,
    tipThick,
    winglets = true,
    rakedTip = false,
    splitScimitar = false,
    flapTrackFairings = 3,
  } = opts;

  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  const profilePts: Array<[number, number]> = [
    [0.0, 0.0],
    [0.04, 0.46],
    [0.14, 0.85],
    [0.30, 1.0],
    [0.52, 0.80],
    [0.76, 0.42],
    [1.0, 0.03],
    [1.0, -0.02],
    [0.74, -0.22],
    [0.48, -0.34],
    [0.22, -0.40],
    [0.05, -0.28],
    [0.0, 0.0],
  ];
  const ringCount = profilePts.length;

  interface WingStation {
    x: number;
    y: number;
    zOffset: number;
    chord: number;
    thick: number;
    tiltZ: number;
    spanU: number;
  }

  const stations: WingStation[] = [];
  const spanSteps = 6;
  for (let i = 0; i <= spanSteps; i++) {
    const t = i / spanSteps;
    const chord =
      t < 0.28
        ? THREE.MathUtils.lerp(rootChord, rootChord * 0.62, t / 0.28)
        : THREE.MathUtils.lerp(rootChord * 0.62, tipChord, (t - 0.28) / 0.72);
    stations.push({
      x: t * halfSpan,
      y: t * dihedralY,
      zOffset: t * sweepZ,
      chord,
      thick: THREE.MathUtils.lerp(rootThick, tipThick, Math.pow(t, 0.8)),
      tiltZ: 0,
      spanU: t * 0.88,
    });
  }

  if (winglets) {
    if (rakedTip) {
      stations.push({
        x: halfSpan * 1.075,
        y: dihedralY + halfSpan * 0.03,
        zOffset: sweepZ + rootChord * 0.26,
        chord: tipChord * 0.34,
        thick: tipThick * 0.55,
        tiltZ: 0.16,
        spanU: 1.0,
      });
    } else {
      stations.push({
        x: halfSpan * 1.022,
        y: dihedralY + halfSpan * 0.044,
        zOffset: sweepZ + rootChord * 0.1,
        chord: tipChord * 0.72,
        thick: tipThick * 0.78,
        tiltZ: 0.56,
        spanU: 0.94,
      });
      stations.push({
        x: halfSpan * 1.042,
        y: dihedralY + halfSpan * 0.122,
        zOffset: sweepZ + rootChord * 0.23,
        chord: tipChord * 0.42,
        thick: tipThick * 0.55,
        tiltZ: 1.3,
        spanU: 1.0,
      });
    }
  }

  for (const st of stations) {
    const cosT = Math.cos(st.tiltZ);
    const sinT = Math.sin(st.tiltZ);
    for (const [cf, th] of profilePts) {
      const localZ = st.zOffset + (cf - 0.25) * st.chord;
      const localUp = th * st.thick;
      const x = st.x - localUp * sinT;
      const y = st.y + localUp * cosT;
      positions.push(x, y, localZ);
      // UV: u = spanwise, v = chordwise (upper/lower encoded cleanly on V)
      uvs.push(st.spanU, cf * 0.5 + (th >= 0 ? 0.5 : 0.0));
    }
  }

  for (let s = 0; s < stations.length - 1; s++) {
    for (let j = 0; j < ringCount - 1; j++) {
      const a = s * ringCount + j;
      const b = a + 1;
      const c = (s + 1) * ringCount + j;
      const d = c + 1;
      indices.push(a, b, c);
      indices.push(b, d, c);
    }
  }

  // Tip cap close
  const lastBase = (stations.length - 1) * ringCount;
  for (let j = 1; j < ringCount - 2; j++) {
    indices.push(lastBase, lastBase + j, lastBase + j + 1);
  }

  // Optional downward ventral split-scimitar strake (B737 MAX / NG)
  if (winglets && splitScimitar && !rakedTip) {
    const scim = new THREE.BoxGeometry(tipThick * 0.45, halfSpan * 0.055, tipChord * 0.52);
    scim.rotateX(0.45);
    scim.rotateZ(0.32);
    scim.translate(halfSpan * 1.015, dihedralY - halfSpan * 0.028, sweepZ + tipChord * 0.35);
    const scPos = scim.getAttribute('position');
    const scUv = scim.getAttribute('uv');
    const scIdx = scim.getIndex();
    const baseVertex = positions.length / 3;
    for (let k = 0; k < scPos.count; k++) {
      positions.push(scPos.getX(k), scPos.getY(k), scPos.getZ(k));
      uvs.push(scUv ? scUv.getX(k) : 0.96, scUv ? scUv.getY(k) : 0.8);
    }
    if (scIdx) {
      for (let k = 0; k < scIdx.count; k++) {
        indices.push(baseVertex + scIdx.getX(k));
      }
    }
    scim.dispose();
  }

  // Sculpted underwing flap-track canoe fairings
  for (let f = 0; f < flapTrackFairings; f++) {
    const t = 0.23 + f * 0.21;
    const fx = t * halfSpan;
    const fy = t * dihedralY - rootThick * 0.42;
    const chordAt =
      t < 0.28
        ? THREE.MathUtils.lerp(rootChord, rootChord * 0.62, t / 0.28)
        : THREE.MathUtils.lerp(rootChord * 0.62, tipChord, (t - 0.28) / 0.72);
    const fz = t * sweepZ + chordAt * 0.62;
    const canoe = new THREE.CapsuleGeometry(rootThick * 0.36, chordAt * 0.32, 3, 6);
    canoe.rotateX(Math.PI / 2);
    canoe.translate(fx, fy, fz);
    const cPos = canoe.getAttribute('position');
    const cUv = canoe.getAttribute('uv');
    const cIdx = canoe.getIndex();
    const baseVertex = positions.length / 3;
    for (let k = 0; k < cPos.count; k++) {
      positions.push(cPos.getX(k), cPos.getY(k), cPos.getZ(k));
      uvs.push(t * 0.88, cUv ? cUv.getY(k) : 0.2);
    }
    if (cIdx) {
      for (let k = 0; k < cIdx.count; k++) {
        indices.push(baseVertex + cIdx.getX(k));
      }
    }
    canoe.dispose();
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Generates a swept cambered vertical stabilizer fin with dorsal fairing fillet.
 */
export function createLoftedFinGeometry(
  baseChord: number,
  tipChord: number,
  height: number,
  sweepZ: number,
  thickness: number,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const indices: number[] = [];

  const profile: Array<[number, number]> = [
    [0.0, 0.0],
    [0.14, 0.72],
    [0.35, 1.0],
    [0.68, 0.64],
    [1.0, 0.04],
    [0.68, -0.64],
    [0.35, -1.0],
    [0.14, -0.72],
    [0.0, 0.0],
  ];
  const ring = profile.length;

  const stations = [
    {y: 0, z0: -baseChord * 0.16, chord: baseChord * 1.16, thick: thickness * 1.18},
    {y: height * 0.14, z0: sweepZ * 0.14, chord: baseChord * 0.92, thick: thickness},
    {y: height * 0.6, z0: sweepZ * 0.6, chord: THREE.MathUtils.lerp(baseChord, tipChord, 0.6), thick: thickness * 0.76},
    {y: height, z0: sweepZ, chord: tipChord, thick: thickness * 0.54},
  ];

  for (const st of stations) {
    for (const [cf, th] of profile) {
      positions.push(th * st.thick, st.y, st.z0 + cf * st.chord);
    }
  }

  for (let s = 0; s < stations.length - 1; s++) {
    for (let j = 0; j < ring - 1; j++) {
      const a = s * ring + j;
      const b = a + 1;
      const c = (s + 1) * ring + j;
      const d = c + 1;
      indices.push(a, c, b);
      indices.push(b, c, d);
    }
  }

  const tipBase = (stations.length - 1) * ring;
  for (let j = 1; j < ring - 2; j++) {
    indices.push(tipBase, tipBase + j, tipBase + j + 1);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Generates an aerodynamic sculpted turbofan nacelle cowl (curved intake lip + barrel + tapered fan nozzle).
 */
export function createSculptedNacelleGeometry(radius: number, length: number): THREE.BufferGeometry {
  const pts: THREE.Vector2[] = [
    new THREE.Vector2(radius * 0.78, -length * 0.44),
    new THREE.Vector2(radius * 0.85, -length * 0.50),
    new THREE.Vector2(radius * 0.98, -length * 0.46),
    new THREE.Vector2(radius * 1.05, -length * 0.22),
    new THREE.Vector2(radius * 1.02, length * 0.08),
    new THREE.Vector2(radius * 0.92, length * 0.36),
    new THREE.Vector2(radius * 0.76, length * 0.50),
  ];
  const geo = new THREE.LatheGeometry(pts, 22);
  geo.rotateX(Math.PI / 2);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Sculpted swept wing-to-nacelle pylon geometry (replaces boxy pylon cube).
 */
export function createSculptedPylonGeometry(
  chord: number,
  drop: number,
  thickness: number,
): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(-chord * 0.52, -drop * 0.5);
  shape.lineTo(chord * 0.42, -drop * 0.5);
  shape.lineTo(chord * 0.58, drop * 0.5);
  shape.lineTo(-chord * 0.28, drop * 0.5);
  shape.closePath();

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: thickness,
    bevelEnabled: true,
    bevelThickness: thickness * 0.15,
    bevelSize: thickness * 0.15,
    bevelSegments: 1,
  });
  geo.translate(0, 0, -thickness * 0.5);
  geo.rotateY(Math.PI / 2);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Serrated acoustic chevron exhaust nozzle ring (Boeing 787 / 747-8 / 737 MAX).
 */
export function createChevronNozzleGeometry(
  radius: number,
  depth: number,
  lobes = 14,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const indices: number[] = [];
  let vOff = 0;

  for (let i = 0; i < lobes; i++) {
    const a0 = (i / lobes) * Math.PI * 2;
    const aMid = ((i + 0.5) / lobes) * Math.PI * 2;
    const a1 = ((i + 1) / lobes) * Math.PI * 2;
    const rBase = radius * 0.82;
    const rTip = radius * 0.68;

    positions.push(
      Math.cos(a0) * rBase, Math.sin(a0) * rBase, 0,
      Math.cos(a1) * rBase, Math.sin(a1) * rBase, 0,
      Math.cos(aMid) * rTip, Math.sin(aMid) * rTip, depth,
    );
    indices.push(vOff, vOff + 1, vOff + 2);
    vOff += 3;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Multi-blade titanium radial fan rotor disc geometry (replaces flat cylinder cap).
 */
export function createMultiBladeFanGeometry(radius: number, blades = 14): THREE.BufferGeometry {
  const positions: number[] = [];
  const indices: number[] = [];
  let vOff = 0;

  for (let i = 0; i < blades; i++) {
    const ang = (i / blades) * Math.PI * 2;
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    const px = -sa;
    const py = ca;
    const r0 = radius * 0.22;
    const r1 = radius * 0.96;
    const w0 = radius * 0.07;
    const w1 = radius * 0.14;
    const pitchZ = radius * 0.07;

    positions.push(
      ca * r0 - px * w0, sa * r0 - py * w0, -pitchZ,
      ca * r0 + px * w0, sa * r0 + py * w0, pitchZ,
      ca * r1 + px * w1, sa * r1 + py * w1, pitchZ * 0.7,
      ca * r1 - px * w1, sa * r1 - py * w1, -pitchZ * 0.7,
    );
    indices.push(vOff, vOff + 1, vOff + 2, vOff, vOff + 2, vOff + 3);
    vOff += 4;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}
