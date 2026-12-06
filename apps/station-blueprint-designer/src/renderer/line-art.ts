import * as THREE from 'three';
import {
  BELT_IN_BACK,
  BELT_IN_LEFT,
  BELT_IN_RIGHT,
  getBeltNodeTopology,
  type BeltInMask,
} from './../core/belt-topology';
import { getBuildableDef } from './../core/catalog';
import {
  FLOOR_VISUAL_SPACING,
  getBuildingCenterM,
  getBuildingSizeCells,
  getBuildingWorldPorts,
  getModuleCenterM,
  getModuleFloorShift,
  isPortToggleable,
  STATION_UNIT_M,
} from './../core/geometry';
import type { BlueprintDocument, BuildableDef, PlacedBuilding, PlacedModule, StationModuleDef } from './../core/types';
import { BELT_HALF_W, BELT_TURN_R_IN, BELT_TURN_R_OUT } from './belt-instanced-layer';
import { createCrispLineSegments, type CrispLineLodTier } from './crisp-lines';
import { CAD_THEMES, type CadThemePalette } from './theme';

/**
 * Restrained architectural line-art geometry builders (unified across buildings & non-platform station modules).
 * - Focus-layer primary & detail strokes use pre-baked ink colors at opacity = 1.0 (zero junction dots!).
 * - Vertical top-down view (pitch ~89 deg): extrudeGroup.scale.y -> ~0.008 (pure flat 2D architectural plan).
 * - Tilted 3D perspectives (64 / 42 / 22 deg): extrudeGroup.scale.y -> 1.0 (sculpted hidden-line 3D forms).
 */

export interface MachineLineArtResult {
  root: THREE.Group;
  extrudeGroup: THREE.Group;
  roofHeight: number;
}

function pushSeg(out: number[], x1: number, z1: number, x2: number, z2: number, y1 = 0, y2 = y1): void {
  out.push(x1, y1, z1, x2, y2, z2);
}

function getChamferLoop(hw: number, hd: number, chamfer: number): Array<[number, number]> {
  if (chamfer <= 0.001) {
    return [
      [-hw, -hd],
      [hw, -hd],
      [hw, hd],
      [-hw, hd],
    ];
  }
  const c = Math.min(chamfer, hw * 0.45, hd * 0.45);
  return [
    [-hw + c, -hd],
    [hw - c, -hd],
    [hw, -hd + c],
    [hw, hd - c],
    [hw - c, hd],
    [-hw + c, hd],
    [-hw, hd - c],
    [-hw, -hd + c],
  ];
}

function pushLoop(out: number[], pts: Array<[number, number]>, y = 0): void {
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    pushSeg(out, a[0], a[1], b[0], b[1], y, y);
  }
}

function pushRect(out: number[], hw: number, hd: number, y = 0, chamfer = 0, cx = 0, cz = 0): void {
  const pts = getChamferLoop(hw, hd, chamfer);
  if (cx === 0 && cz === 0) {
    pushLoop(out, pts, y);
  } else {
    pushLoop(
      out,
      pts.map(([x, z]) => [x + cx, z + cz]),
      y
    );
  }
}

function pushArc(
  out: number[],
  cx: number,
  cz: number,
  radius: number,
  startRad: number,
  endRad: number,
  steps: number,
  y = 0
): void {
  for (let i = 0; i < steps; i++) {
    const a0 = startRad + ((endRad - startRad) * i) / steps;
    const a1 = startRad + ((endRad - startRad) * (i + 1)) / steps;
    pushSeg(
      out,
      cx + Math.cos(a0) * radius,
      cz + Math.sin(a0) * radius,
      cx + Math.cos(a1) * radius,
      cz + Math.sin(a1) * radius,
      y,
      y
    );
  }
}

function pushPolygon(out: number[], r: number, sides: number, y = 0, rotOffset = 0, cx = 0, cz = 0): void {
  for (let i = 0; i < sides; i++) {
    const a0 = rotOffset + (i / sides) * Math.PI * 2;
    const a1 = rotOffset + ((i + 1) / sides) * Math.PI * 2;
    pushSeg(
      out,
      cx + Math.cos(a0) * r,
      cz + Math.sin(a0) * r,
      cx + Math.cos(a1) * r,
      cz + Math.sin(a1) * r,
      y,
      y
    );
  }
}

function pushChevron(out: number[], cx: number, cz: number, size: number, y = 0): void {
  pushSeg(out, cx - size * 0.45, cz - size * 0.48, cx + size * 0.48, cz, y, y);
  pushSeg(out, cx + size * 0.48, cz, cx - size * 0.45, cz + size * 0.48, y, y);
}

function buildLineSegments(
  pts: number[],
  color: number,
  opacity: number,
  widthPx = 1.1,
  lodTier: CrispLineLodTier = 'primary'
): THREE.Object3D {
  return createCrispLineSegments(pts, { color, opacity, widthPx, lodTier });
}

function createOcclusionMat(color: number, opacity: number, isGhost: boolean): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    color,
    transparent: isGhost || opacity < 0.99,
    opacity: isGhost ? opacity * 0.08 : opacity * 0.98,
    polygonOffset: true,
    polygonOffsetFactor: 3,
    polygonOffsetUnits: 6,
    depthWrite: !isGhost && opacity >= 0.95,
  });
}

function addChamferPrism(
  target: THREE.Group,
  hw: number,
  hd: number,
  y0: number,
  y1: number,
  chamfer: number,
  fillMat: THREE.Material,
  primaryPts: number[],
  detailPts: number[],
  opts: { cx?: number; cz?: number; omitBottom?: boolean; verticalToPrimary?: boolean } = {}
): void {
  const cx = opts.cx ?? 0;
  const cz = opts.cz ?? 0;
  const loop = getChamferLoop(hw, hd, chamfer).map(([x, z]) => [x + cx, z + cz] as [number, number]);

  const shape = new THREE.Shape();
  shape.moveTo(loop[0][0], -loop[0][1]);
  for (let i = 1; i < loop.length; i++) {
    shape.lineTo(loop[i][0], -loop[i][1]);
  }
  shape.closePath();
  const h = Math.max(0.01, y1 - y0);
  const geo = new THREE.ExtrudeGeometry(shape, { depth: h, bevelEnabled: false, curveSegments: 1 });
  geo.rotateX(-Math.PI / 2);
  const mesh = new THREE.Mesh(geo, fillMat);
  mesh.position.y = y0;
  target.add(mesh);

  pushLoop(primaryPts, loop, y1 + 0.004);
  if (!opts.omitBottom) {
    pushLoop(detailPts, loop, y0 + 0.002);
  }
  const ribTarget = opts.verticalToPrimary ? primaryPts : detailPts;
  for (const [x, z] of loop) {
    pushSeg(ribTarget, x, z, x, z, y0, y1);
  }
}

function addPolyDrum(
  target: THREE.Group,
  rBottom: number,
  rTop: number,
  sides: number,
  y0: number,
  y1: number,
  rotOffset: number,
  fillMat: THREE.Material,
  primaryPts: number[],
  detailPts: number[],
  opts: { cx?: number; cz?: number; ribCount?: number } = {}
): void {
  const cx = opts.cx ?? 0;
  const cz = opts.cz ?? 0;
  const h = Math.max(0.01, y1 - y0);
  const geo = new THREE.CylinderGeometry(rTop, rBottom, h, sides, 1, false);
  geo.rotateY(Math.PI / 2 - rotOffset);
  const mesh = new THREE.Mesh(geo, fillMat);
  mesh.position.set(cx, y0 + h / 2, cz);
  target.add(mesh);

  pushPolygon(primaryPts, rTop, sides, y1 + 0.004, rotOffset, cx, cz);
  pushPolygon(detailPts, rBottom, sides, y0 + 0.002, rotOffset, cx, cz);

  const ribs = opts.ribCount ?? Math.min(sides, 8);
  const step = Math.max(1, Math.round(sides / ribs));
  for (let i = 0; i < sides; i += step) {
    const a = rotOffset + (i / sides) * Math.PI * 2;
    pushSeg(
      detailPts,
      cx + Math.cos(a) * rBottom,
      cz + Math.sin(a) * rBottom,
      cx + Math.cos(a) * rTop,
      cz + Math.sin(a) * rTop,
      y0,
      y1
    );
  }
}

function addRectBlock(
  target: THREE.Group,
  cx: number,
  cz: number,
  hx: number,
  hz: number,
  y0: number,
  y1: number,
  fillMat: THREE.Material,
  primaryPts: number[],
  detailPts: number[],
  verticalToPrimary = false
): void {
  addChamferPrism(target, hx, hz, y0, y1, 0, fillMat, primaryPts, detailPts, {
    cx,
    cz,
    verticalToPrimary,
  });
}

/**
 * Adds a razor-thin vertical photovoltaic blade sail along X (spanning [x0, x1] and [y0, y1], thin thickness 2*halfZ),
 * with crisp primary silhouette edges and fine PV cell grid lines on both -Z and +Z faces.
 */
function addVerticalSailBlade(
  target: THREE.Group,
  x0: number,
  x1: number,
  cz: number,
  halfZ: number,
  y0: number,
  y1: number,
  fillMat: THREE.Material,
  primaryPts: number[],
  detailPts: number[],
  cols: number,
  rows: number
): void {
  const cx = (x0 + x1) / 2;
  const hx = Math.max(0.05, (x1 - x0) / 2);
  addChamferPrism(target, hx, halfZ, y0, y1, 0, fillMat, primaryPts, detailPts, {
    cx,
    cz,
    verticalToPrimary: true,
  });
  // Ensure the bottom horizontal rim is also a crisp primary silhouette edge when protruding below deck
  pushSeg(primaryPts, x0, cz - halfZ, x1, cz - halfZ, y0, y0);
  pushSeg(primaryPts, x0, cz + halfZ, x1, cz + halfZ, y0, y0);

  // PV cell sub-grid on both -Z and +Z faces of the razor-thin sail
  for (const sz of [-1, 1]) {
    const faceZ = cz + sz * (halfZ + 0.015);
    for (let c = 1; c < cols; c++) {
      const gx = x0 + ((x1 - x0) * c) / cols;
      pushSeg(detailPts, gx, faceZ, gx, faceZ, y0, y1);
    }
    for (let r = 1; r < rows; r++) {
      const gy = y0 + ((y1 - y0) * r) / rows;
      pushSeg(detailPts, x0, faceZ, x1, faceZ, gy, gy);
    }
  }
}

/**
 * Adds a vertical hexagonal/tapered diamond photovoltaic sail petal along X (authentic SM2_SolarPanels_03 Mk.3 blade).
 */
function addHexagonalSailBlade(
  target: THREE.Group,
  cx: number,
  halfW: number,
  cz: number,
  halfZ: number,
  y0: number,
  y1: number,
  fillMat: THREE.Material,
  primaryPts: number[],
  detailPts: number[]
): void {
  const h = y1 - y0;
  const tipW = halfW * 0.42;
  const yLoMid = y0 + h * 0.22;
  const yHiMid = y1 - h * 0.22;
  const profile: Array<[number, number]> = [
    [cx - tipW, y0],
    [cx + tipW, y0],
    [cx + halfW, yLoMid],
    [cx + halfW, yHiMid],
    [cx + tipW, y1],
    [cx - tipW, y1],
    [cx - halfW, yHiMid],
    [cx - halfW, yLoMid],
  ];

  // Extrude 2D XY diamond-hex profile along Z (depth = 2 * halfZ)
  const shape = new THREE.Shape();
  shape.moveTo(profile[0][0], profile[0][1]);
  for (let i = 1; i < profile.length; i++) {
    shape.lineTo(profile[i][0], profile[i][1]);
  }
  shape.closePath();
  const geo = new THREE.ExtrudeGeometry(shape, { depth: halfZ * 2, bevelEnabled: false, curveSegments: 1 });
  geo.translate(0, 0, cz - halfZ);
  target.add(new THREE.Mesh(geo, fillMat));

  // Primary silhouette outline on both -Z and +Z faces + spine rib
  for (const sz of [-1, 1]) {
    const zf = cz + sz * (halfZ + 0.015);
    for (let i = 0; i < profile.length; i++) {
      const a = profile[i];
      const b = profile[(i + 1) % profile.length];
      pushSeg(primaryPts, a[0], zf, b[0], zf, a[1], b[1]);
    }
    // Internal diamond structural ribs
    pushSeg(detailPts, cx, zf, cx, zf, y0, y1);
    pushSeg(detailPts, cx - halfW, zf, cx + halfW, zf, yLoMid, yLoMid);
    pushSeg(detailPts, cx - halfW, zf, cx + halfW, zf, yHiMid, yHiMid);
  }
}

/**
 * Adds a custom 2D XZ polygon prism extruded vertically from y0 to y1 with crisp edges.
 */
function addCustomPolygonPrism(
  target: THREE.Group,
  loop: Array<[number, number]>,
  y0: number,
  y1: number,
  fillMat: THREE.Material,
  primaryPts: number[],
  detailPts: number[],
  opts: { omitBottom?: boolean; verticalToPrimary?: boolean } = {}
): void {
  const shape = new THREE.Shape();
  shape.moveTo(loop[0][0], -loop[0][1]);
  for (let i = 1; i < loop.length; i++) {
    shape.lineTo(loop[i][0], -loop[i][1]);
  }
  shape.closePath();
  const h = Math.max(0.01, y1 - y0);
  const geo = new THREE.ExtrudeGeometry(shape, { depth: h, bevelEnabled: false, curveSegments: 1 });
  geo.rotateX(-Math.PI / 2);
  const mesh = new THREE.Mesh(geo, fillMat);
  mesh.position.y = y0;
  target.add(mesh);

  pushLoop(primaryPts, loop, y1 + 0.004);
  if (!opts.omitBottom) {
    pushLoop(detailPts, loop, y0 + 0.002);
  }
  const ribTarget = opts.verticalToPrimary ? primaryPts : detailPts;
  for (const [x, z] of loop) {
    pushSeg(ribTarget, x, z, x, z, y0, y1);
  }
}

/**
 * Adds a true-to-game 16x16m station hull armour cap:
 * - BPO_StationArmour_01 (top/roof, Z in [0, +4m]): raised chamfered convex armored roof plate with structural corner ribs & central boss.
 * - BPO_StationArmour_01B (bottom/belly vertical flip, Z in [-4m, 0]): inverted recessed belly plate with internal X-truss keel ribs.
 */
function addStationArmourCap(
  target: THREE.Group,
  hw: number,
  hd: number,
  isBottomMirror: boolean,
  fillBase: THREE.Material,
  fillUpper: THREE.Material,
  primaryPts: number[],
  detailPts: number[]
): number {
  const outerW = hw - 0.35;
  const outerD = hd - 0.35;
  const outerChamfer = 2.0;

  if (!isBottomMirror) {
    // Upper roof armour cap (SM2_StationArmour_01: 16x16m x ~2.4m convex stepped hull cap)
    const baseH = 0.85;
    const crownH = 2.45;
    addChamferPrism(target, outerW, outerD, 0, baseH, outerChamfer, fillBase, primaryPts, detailPts);
    addChamferPrism(target, outerW * 0.78, outerD * 0.78, baseH, crownH, 1.65, fillUpper, primaryPts, detailPts);
    // Central bolted armor boss
    addChamferPrism(target, 2.5, 2.5, crownH, crownH + 0.42, 0.55, fillBase, primaryPts, detailPts);
    // Sloped corner reinforcement ribs linking apron to raised crown
    const cOut = outerW - outerChamfer * 0.5;
    const cIn = outerW * 0.78 - 1.65 * 0.5;
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        pushSeg(detailPts, sx * cOut, sz * cOut, sx * cIn, sz * cIn, baseH + 0.02, crownH + 0.02);
      }
    }
    // Clean 4-quadrant armor panel expansion seams on crown
    pushSeg(detailPts, -outerW * 0.76, 0, -2.5, 0, crownH + 0.02, crownH + 0.02);
    pushSeg(detailPts, 2.5, 0, outerW * 0.76, 0, crownH + 0.02, crownH + 0.02);
    pushSeg(detailPts, 0, -outerD * 0.76, 0, -2.5, crownH + 0.02, crownH + 0.02);
    pushSeg(detailPts, 0, 2.5, 0, outerD * 0.76, crownH + 0.02, crownH + 0.02);
    return crownH + 0.42;
  }

  // Bottom/belly vertically flipped mirror armour cap (SM2_StationArmour_01B):
  // Clings flush against the underside of the station deck slab above (`FLOOR_VISUAL_SPACING - 0.30`) and tapers DOWNWARD!
  const topY = FLOOR_VISUAL_SPACING - 0.32;
  const skirtBottomY = topY - 0.85;
  const bellyBottomY = skirtBottomY - 1.6;
  const bossBottomY = bellyBottomY - 0.4;

  // Upper mounting apron hugging the top of the cell
  addChamferPrism(target, outerW, outerD, skirtBottomY, topY, outerChamfer, fillBase, primaryPts, detailPts);
  // Inverted downward-stepped armored belly plate hanging underneath
  addChamferPrism(target, outerW * 0.78, outerD * 0.78, bellyBottomY, skirtBottomY, 1.65, fillUpper, primaryPts, detailPts);
  // Inverted central keel boss on the underside
  addChamferPrism(target, 2.5, 2.5, bossBottomY, bellyBottomY, 0.55, fillBase, primaryPts, detailPts);

  // Diagonal underside corner gusset ribs sloping downward from outer skirt to belly crown
  const cOut = outerW - outerChamfer * 0.5;
  const cIn = outerW * 0.78 - 1.65 * 0.5;
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      pushSeg(detailPts, sx * cOut, sz * cOut, sx * cIn, sz * cIn, skirtBottomY, bellyBottomY);
    }
  }

  // Distinct inverted X-truss structural keel ribs on top mounting face so 2D top-down instantly separates 底 vs 顶
  const innerW = outerW * 0.72;
  const innerD = outerD * 0.72;
  pushRect(detailPts, innerW, innerD, topY + 0.02, 1.3);
  pushSeg(detailPts, -innerW * 0.82, -innerD * 0.82, innerW * 0.82, innerD * 0.82, topY + 0.02, topY + 0.02);
  pushSeg(detailPts, -innerW * 0.82, innerD * 0.82, innerW * 0.82, -innerD * 0.82, topY + 0.02, topY + 0.02);

  return topY;
}

/**
 * Flush elongated rectangular port marker hugging the building or functional module perimeter edge.
 * Supports `compact` micro-scale for 1×1 Splitters & 1×2 Balancers so small logistics tiles stay delicate!
 */
export function buildFlushPortMarker(
  wx: number,
  y: number,
  wz: number,
  side: 'N' | 'E' | 'S' | 'W',
  enabled: boolean,
  opacity: number,
  palette: CadThemePalette,
  compact = false,
  colorOverride?: number
): THREE.Object3D {
  const pts: number[] = [];
  const along = compact ? 0.145 : 0.27;
  const thick = compact ? 0.038 : 0.068;
  const inset = compact ? 0.055 : 0.08;
  let offX = 0;
  let offZ = 0;
  let hx = along;
  let hz = thick;

  if (side === 'N') {
    offZ = inset;
  } else if (side === 'S') {
    offZ = -inset;
  } else if (side === 'E') {
    offX = -inset;
    hx = thick;
    hz = along;
  } else {
    offX = inset;
    hx = thick;
    hz = along;
  }

  pushRect(pts, hx, hz, 0, 0);

  if (enabled) {
    if (side === 'N' || side === 'S') {
      pushSeg(pts, -hx * 0.6, 0, hx * 0.6, 0, 0, 0);
    } else {
      pushSeg(pts, 0, -hz * 0.6, 0, hz * 0.6, 0, 0);
    }
  } else {
    pushSeg(pts, -hx * 0.8, -hz * 0.8, hx * 0.8, hz * 0.8, 0, 0);
    pushSeg(pts, hx * 0.8, -hz * 0.8, -hx * 0.8, hz * 0.8, 0, 0);
  }

  const segs = buildLineSegments(
    pts,
    colorOverride ?? (enabled ? palette.portActiveLine : palette.portDisabledLine),
    opacity,
    compact ? 0.95 : 1.08,
    'port'
  );
  segs.position.set(wx + offX, y, wz + offZ);
  return segs;
}

/**
 * Delicate micro-chevron priority indicator for Splitter / Balancer priority input or output lane.
 */
function buildPortPriorityMarker(
  wx: number,
  y: number,
  wz: number,
  side: 'N' | 'E' | 'S' | 'W',
  isInput: boolean,
  opacity: number,
  palette: CadThemePalette
): THREE.Object3D {
  // Position tucked slightly inside the wall edge
  const inset = 0.155;
  const offX = side === 'E' ? -inset : side === 'W' ? inset : 0;
  const offZ = side === 'S' ? -inset : side === 'N' ? inset : 0;
  // Base direction: outward from building along `side`; flip for input priority so chevron points along item flow!
  const outRot = side === 'E' ? 0 : side === 'S' ? 1 : side === 'W' ? 2 : 3;
  const flowRot = isInput ? (outRot + 2) % 4 : outRot;

  const pts: number[] = [];
  // Compact double-chevron (» / «)
  pushChevron(pts, -0.032, 0, 0.115, 0);
  pushChevron(pts, 0.042, 0, 0.115, 0);

  const color = palette.isLight ? palette.selectOutline : palette.powerTint;
  const segs = buildLineSegments(pts, color, opacity, 1.15, 'port');
  segs.position.set(wx + offX, y, wz + offZ);
  segs.rotation.y = -flowRot * (Math.PI / 2);
  return segs;
}

/**
 * Tiny crisp diamond pip indicating an active item filter on a Splitter / Balancer output port.
 */
function buildPortFilterPip(
  wx: number,
  y: number,
  wz: number,
  side: 'N' | 'E' | 'S' | 'W',
  hasPriority: boolean,
  opacity: number,
  palette: CadThemePalette
): THREE.Object3D {
  const inset = hasPriority ? 0.255 : 0.165;
  const offX = side === 'E' ? -inset : side === 'W' ? inset : 0;
  const offZ = side === 'S' ? -inset : side === 'N' ? inset : 0;
  const r = 0.058;
  const pts = [
    0, 0, -r, r, 0, 0,
    r, 0, 0, 0, 0, r,
    0, 0, r, -r, 0, 0,
    -r, 0, 0, 0, 0, -r,
  ];
  const segs = buildLineSegments(pts, palette.researchTint, opacity, 1.05, 'port');
  segs.position.set(wx + offX, y, wz + offZ);
  return segs;
}

/** Precompute O(1) spatial lookup of all port-bearing buildings for fast O(N) belt-turn rendering */
export function buildLogisticsCellMap(doc: BlueprintDocument): Map<string, PlacedBuilding> {
  const map = new Map<string, PlacedBuilding>();
  for (const b of doc.buildings) {
    const def = getBuildableDef(b.type);
    if (
      !def ||
      !['belt', 'splitter', 'balancer', 'underground', 'crafter', 'research', 'container', 'reactor'].includes(
        def.kind
      )
    ) {
      continue;
    }
    const [w, d] = getBuildingSizeCells(def, b.rotation);
    for (let dx = 0; dx < w; dx++) {
      for (let dy = 0; dy < d; dy++) {
        map.set(`${b.floor}:${b.x + dx},${b.y + dy}`, b);
      }
    }
  }
  return map;
}

const BELT_TURN_OUT_CX = -BELT_HALF_W + BELT_TURN_R_OUT;
const BELT_TURN_OUT_CZ = BELT_HALF_W - BELT_TURN_R_OUT;
const BELT_TURN_IN_CX = BELT_HALF_W + BELT_TURN_R_IN;
const BELT_TURN_IN_CZ = -BELT_HALF_W - BELT_TURN_R_IN;

/**
 * Emit exact outer-rail silhouette segments for ANY of the 7 native `EConveyorRotation` shapes
 * encoded by `inMask` (`BACK=1 | LEFT=2 | RIGHT=4`) in belt-local XZ coordinates (exit = +X).
 * Matches `BELT_FRAG_GLSL` 1-to-1:
 * - Pure 90° turns use a rounded-rectangle elbow (`BELT_TURN_R_OUT` / `BELT_TURN_R_IN`).
 * - All merge junctions (`merge-left` / `merge-right` / `merge-sides` / `merge-all`) use crisp zero-fillet 90° corners.
 */
export function emitBeltLocalRailsForMask(
  inMask: BeltInMask,
  pushSegLocal: (x1: number, z1: number, x2: number, z2: number) => void,
  pushArcLocal: (cx: number, cz: number, radius: number, startRad: number, endRad: number, steps: number) => void
): void {
  const hasBack = (inMask & BELT_IN_BACK) !== 0;
  const hasLeft = (inMask & BELT_IN_LEFT) !== 0;
  const hasRight = (inMask & BELT_IN_RIGHT) !== 0;
  const w = BELT_HALF_W;

  if (!hasLeft && !hasRight) {
    // STRAIGHT (0-in or back-only)
    pushSegLocal(-0.5, -w, 0.5, -w);
    pushSegLocal(-0.5, w, 0.5, w);
    return;
  }

  if (!hasBack && hasLeft && !hasRight) {
    // TURN_LEFT (-Z -> +X): rounded-rectangle 90° turn
    pushSegLocal(-w, -0.5, -w, BELT_TURN_OUT_CZ);
    pushArcLocal(BELT_TURN_OUT_CX, BELT_TURN_OUT_CZ, BELT_TURN_R_OUT, Math.PI, Math.PI * 0.5, 8);
    pushSegLocal(BELT_TURN_OUT_CX, w, 0.5, w);

    pushSegLocal(w, -0.5, w, BELT_TURN_IN_CZ);
    pushArcLocal(BELT_TURN_IN_CX, BELT_TURN_IN_CZ, BELT_TURN_R_IN, Math.PI, Math.PI * 0.5, 5);
    pushSegLocal(BELT_TURN_IN_CX, -w, 0.5, -w);
    return;
  }

  if (!hasBack && hasRight && !hasLeft) {
    // TURN_RIGHT (+Z -> +X): Z-mirrored rounded-rectangle 90° turn
    pushSegLocal(-w, 0.5, -w, -BELT_TURN_OUT_CZ);
    pushArcLocal(BELT_TURN_OUT_CX, -BELT_TURN_OUT_CZ, BELT_TURN_R_OUT, Math.PI, Math.PI * 1.5, 8);
    pushSegLocal(BELT_TURN_OUT_CX, -w, 0.5, -w);

    pushSegLocal(w, 0.5, w, -BELT_TURN_IN_CZ);
    pushArcLocal(BELT_TURN_IN_CX, -BELT_TURN_IN_CZ, BELT_TURN_R_IN, Math.PI, Math.PI * 1.5, 5);
    pushSegLocal(BELT_TURN_IN_CX, w, 0.5, w);
    return;
  }

  if (hasBack && hasLeft && !hasRight) {
    // MERGE_LEFT (Back + Left -> +X): zero-fillet orthogonal ┴
    pushSegLocal(-0.5, w, 0.5, w);
    pushSegLocal(-0.5, -w, -w, -w);
    pushSegLocal(-w, -w, -w, -0.5);
    pushSegLocal(w, -0.5, w, -w);
    pushSegLocal(w, -w, 0.5, -w);
    return;
  }

  if (hasBack && hasRight && !hasLeft) {
    // MERGE_RIGHT (Back + Right -> +X): zero-fillet orthogonal ┬
    pushSegLocal(-0.5, -w, 0.5, -w);
    pushSegLocal(-0.5, w, -w, w);
    pushSegLocal(-w, w, -w, 0.5);
    pushSegLocal(w, 0.5, w, w);
    pushSegLocal(w, w, 0.5, w);
    return;
  }

  if (!hasBack && hasLeft && hasRight) {
    // MERGE_SIDES (Left + Right -> +X): zero-fillet orthogonal ├
    pushSegLocal(-w, -0.5, -w, 0.5);
    pushSegLocal(w, -0.5, w, -w);
    pushSegLocal(w, -w, 0.5, -w);
    pushSegLocal(w, 0.5, w, w);
    pushSegLocal(w, w, 0.5, w);
    return;
  }

  // MERGE_ALL (Back + Left + Right -> +X): zero-fillet orthogonal ┼
  pushSegLocal(-0.5, -w, -w, -w);
  pushSegLocal(-w, -w, -w, -0.5);
  pushSegLocal(w, -0.5, w, -w);
  pushSegLocal(w, -w, 0.5, -w);
  pushSegLocal(-0.5, w, -w, w);
  pushSegLocal(-w, w, -w, 0.5);
  pushSegLocal(w, 0.5, w, w);
  pushSegLocal(w, w, 0.5, w);
}

/** Build the closed local XZ polygon loop of a canonical `-Z -> +X` rounded-rectangle 90° turn. */
function buildBeltTurnLeftLoop(): Array<[number, number]> {
  const w = BELT_HALF_W;
  const pts: Array<[number, number]> = [
    [-w, -0.5],
    [w, -0.5],
  ];
  const inSteps = 5;
  for (let i = 0; i <= inSteps; i++) {
    const a = Math.PI - (Math.PI * 0.5 * i) / inSteps;
    pts.push([BELT_TURN_IN_CX + Math.cos(a) * BELT_TURN_R_IN, BELT_TURN_IN_CZ + Math.sin(a) * BELT_TURN_R_IN]);
  }
  pts.push([0.5, -w], [0.5, w]);
  const outSteps = 8;
  for (let i = 0; i <= outSteps; i++) {
    const a = Math.PI * 0.5 + (Math.PI * 0.5 * i) / outSteps;
    pts.push([BELT_TURN_OUT_CX + Math.cos(a) * BELT_TURN_R_OUT, BELT_TURN_OUT_CZ + Math.sin(a) * BELT_TURN_R_OUT]);
  }
  return pts;
}

const BELT_TURN_LEFT_LOOP = buildBeltTurnLeftLoop();

/**
 * Minimalist continuous conveyor belt line-art backed by the single-source `BeltNodeTopology.inMask`:
 * renders all 7 native `EConveyorRotation` shapes identically to the GPU instanced SDF shader.
 */
export function buildBeltLineArt(
  doc: BlueprintDocument,
  b: PlacedBuilding,
  def: BuildableDef,
  baseY: number,
  opacity: number,
  isSelected: boolean,
  palette: CadThemePalette = CAD_THEMES['platinum-gold'],
  _cellMap?: Map<string, PlacedBuilding>
): THREE.Group {
  const group = new THREE.Group();
  const cx = b.x + 0.5;
  const cz = b.y + 0.5;
  const y = baseY + 0.04;

  const { inMask } = getBeltNodeTopology(doc, b);
  const hasBack = (inMask & BELT_IN_BACK) !== 0;
  const hasLeft = (inMask & BELT_IN_LEFT) !== 0;
  const hasRight = (inMask & BELT_IN_RIGHT) !== 0;
  const useStraight = hasBack || (!hasLeft && !hasRight);
  const isPureTurn = !hasBack && hasLeft !== hasRight;

  const bedMat = new THREE.MeshBasicMaterial({
    color: isSelected ? palette.baseFillSelected : palette.beltTrackFill,
    transparent: opacity < 0.99,
    opacity: opacity * 0.92,
    polygonOffset: true,
    polygonOffsetFactor: 2,
    polygonOffsetUnits: 4,
    depthWrite: false,
  });

  const addBedMesh = (geo: THREE.BufferGeometry) => {
    const bed = new THREE.Mesh(geo, bedMat);
    bed.position.set(cx, y - 0.01, cz);
    bed.rotation.y = -b.rotation * (Math.PI / 2);
    group.add(bed);
  };

  const addRectBed = (x0: number, z0: number, x1: number, z1: number) => {
    const geo = new THREE.PlaneGeometry(x1 - x0, z1 - z0);
    geo.rotateX(-Math.PI / 2);
    geo.translate((x0 + x1) * 0.5, 0, (z0 + z1) * 0.5);
    addBedMesh(geo);
  };

  const w = BELT_HALF_W;
  if (!hasLeft && !hasRight) {
    addRectBed(-0.5, -w, 0.5, w);
  } else if (isPureTurn) {
    const zSign = hasRight ? -1 : 1;
    const shape = new THREE.Shape();
    shape.moveTo(BELT_TURN_LEFT_LOOP[0][0], -BELT_TURN_LEFT_LOOP[0][1] * zSign);
    for (let i = 1; i < BELT_TURN_LEFT_LOOP.length; i++) {
      shape.lineTo(BELT_TURN_LEFT_LOOP[i][0], -BELT_TURN_LEFT_LOOP[i][1] * zSign);
    }
    shape.closePath();
    const geo = new THREE.ShapeGeometry(shape);
    geo.rotateX(-Math.PI / 2);
    addBedMesh(geo);
  } else if (!hasBack) {
    // MERGE_SIDES (├): vertical spine + exit stub
    addRectBed(-w, -0.5, w, 0.5);
    addRectBed(w, -w, 0.5, w);
  } else {
    // MERGE_LEFT (┴) / MERGE_RIGHT (┬) / MERGE_ALL (┼): horizontal bar + active side stubs
    addRectBed(-0.5, -w, 0.5, w);
    if (hasLeft) addRectBed(-w, -0.5, w, -w);
    if (hasRight) addRectBed(-w, w, w, 0.5);
  }

  const railPts: number[] = [];
  emitBeltLocalRailsForMask(
    inMask,
    (x1, z1, x2, z2) => pushSeg(railPts, x1, z1, x2, z2, 0),
    (acx, acz, rad, a0, a1, steps) => pushArc(railPts, acx, acz, rad, a0, a1, steps, 0)
  );

  const railColor = isSelected
    ? palette.lineSelected
    : def.tier === 3
      ? palette.beltRailMk3
      : def.tier === 2
        ? palette.beltRailMk2
        : palette.beltRailMk1;

  const railLines = buildLineSegments(railPts, railColor, opacity, isSelected ? 1.25 : 1.05, 'detail');
  railLines.position.set(cx, y + 0.01, cz);
  railLines.rotation.y = -b.rotation * (Math.PI / 2);
  group.add(railLines);

  const chevShift = useStraight ? 0 : 0.06;
  const chevPts: number[] = [];
  if (def.tier === 1) {
    pushChevron(chevPts, chevShift, 0, 0.22, 0);
  } else if (def.tier === 2) {
    pushChevron(chevPts, chevShift - 0.09, 0, 0.2, 0);
    pushChevron(chevPts, chevShift + 0.11, 0, 0.2, 0);
  } else {
    pushChevron(chevPts, chevShift - 0.16, 0, 0.18, 0);
    pushChevron(chevPts, chevShift, 0, 0.18, 0);
    pushChevron(chevPts, chevShift + 0.16, 0, 0.18, 0);
  }
  const chevLines = buildLineSegments(
    chevPts,
    isSelected ? palette.lineSelected : palette.beltArrow,
    opacity,
    0.9,
    'micro'
  );
  chevLines.position.set(cx, y + 0.015, cz);
  chevLines.rotation.y = -b.rotation * (Math.PI / 2);
  group.add(chevLines);

  return group;
}

/**
 * Zero-allocation direct belt geometry emitter for batched FloorRenderBucket ingestion.
 * Consumes `getBeltNodeTopology(doc, b).inMask` to emit all 7 native `EConveyorRotation` shapes
 * pixel-identically to `BeltInstancedFloorLayer`.
 */
export function emitBeltDirectToBuffers(
  doc: BlueprintDocument,
  b: PlacedBuilding,
  def: BuildableDef,
  bedTrisOut: number[],
  railPtsOut: number[],
  chevPtsOut: number[]
): void {
  const cx = b.x + 0.5;
  const cz = b.y + 0.5;
  const yBed = 0.03;
  const yRail = 0.05;
  const yChev = 0.055;

  const { inMask } = getBeltNodeTopology(doc, b);
  const hasBack = (inMask & BELT_IN_BACK) !== 0;
  const hasLeft = (inMask & BELT_IN_LEFT) !== 0;
  const hasRight = (inMask & BELT_IN_RIGHT) !== 0;
  const useStraight = hasBack || (!hasLeft && !hasRight);
  const isPureTurn = !hasBack && hasLeft !== hasRight;

  // Rotation around Y by -rot * PI/2 maps local (lx, lz) -> world:
  // rot 0: (+lx, +lz), rot 1: (-lz, +lx), rot 2: (-lx, -lz), rot 3: (+lz, -lx)
  const rot = b.rotation;
  const toWX = (lx: number, lz: number) =>
    cx + (rot === 0 ? lx : rot === 1 ? -lz : rot === 2 ? -lx : lz);
  const toWZ = (lx: number, lz: number) =>
    cz + (rot === 0 ? lz : rot === 1 ? lx : rot === 2 ? -lz : -lx);

  const pushTri = (ax: number, az: number, bx: number, bz: number, dx: number, dz: number) => {
    bedTrisOut.push(
      toWX(ax, az), yBed, toWZ(ax, az),
      toWX(bx, bz), yBed, toWZ(bx, bz),
      toWX(dx, dz), yBed, toWZ(dx, dz)
    );
  };

  const pushRectBed = (x0: number, z0: number, x1: number, z1: number) => {
    pushTri(x0, z0, x0, z1, x1, z1);
    pushTri(x0, z0, x1, z1, x1, z0);
  };

  const pushWorldSeg = (out: number[], x1: number, z1: number, x2: number, z2: number, y: number) => {
    out.push(toWX(x1, z1), y, toWZ(x1, z1), toWX(x2, z2), y, toWZ(x2, z2));
  };

  const w = BELT_HALF_W;
  if (!hasLeft && !hasRight) {
    pushRectBed(-0.5, -w, 0.5, w);
  } else if (isPureTurn) {
    // Rounded-rectangle 90° turn polygon is strictly star-shaped around (0, 0)
    const loop = BELT_TURN_LEFT_LOOP;
    const n = loop.length;
    for (let i = 0; i < n; i++) {
      const a = loop[i];
      const next = loop[(i + 1) % n];
      if (hasRight) {
        pushTri(0, 0, a[0], -a[1], next[0], -next[1]);
      } else {
        pushTri(0, 0, next[0], next[1], a[0], a[1]);
      }
    }
  } else if (!hasBack) {
    // MERGE_SIDES (├): non-overlapping vertical spine + exit stub
    pushRectBed(-w, -0.5, w, 0.5);
    pushRectBed(w, -w, 0.5, w);
  } else {
    // MERGE_LEFT (┴) / MERGE_RIGHT (┬) / MERGE_ALL (┼): non-overlapping horizontal bar + active side stubs
    pushRectBed(-0.5, -w, 0.5, w);
    if (hasLeft) pushRectBed(-w, -0.5, w, -w);
    if (hasRight) pushRectBed(-w, w, w, 0.5);
  }

  emitBeltLocalRailsForMask(
    inMask,
    (x1, z1, x2, z2) => pushWorldSeg(railPtsOut, x1, z1, x2, z2, yRail),
    (acx, acz, rad, a0, a1, steps) => {
      for (let i = 0; i < steps; i++) {
        const t0 = a0 + ((a1 - a0) * i) / steps;
        const t1 = a0 + ((a1 - a0) * (i + 1)) / steps;
        pushWorldSeg(
          railPtsOut,
          acx + Math.cos(t0) * rad,
          acz + Math.sin(t0) * rad,
          acx + Math.cos(t1) * rad,
          acz + Math.sin(t1) * rad,
          yRail
        );
      }
    }
  );

  // Tier 1 / 2 / 3 chevrons
  const chevShift = useStraight ? 0 : 0.06;
  const emitChev = (ox: number, size: number) => {
    const xL = ox - size * 0.45;
    const xR = ox + size * 0.48;
    const zH = size * 0.48;
    pushWorldSeg(chevPtsOut, xL, -zH, xR, 0, yChev);
    pushWorldSeg(chevPtsOut, xR, 0, xL, zH, yChev);
  };
  if (def.tier === 1) {
    emitChev(chevShift, 0.22);
  } else if (def.tier === 2) {
    emitChev(chevShift - 0.09, 0.2);
    emitChev(chevShift + 0.11, 0.2);
  } else {
    emitChev(chevShift - 0.16, 0.18);
    emitChev(chevShift, 0.18);
    emitChev(chevShift + 0.16, 0.18);
  }
}

/**
 * Pitch-responsive sculpted architectural line-art for any non-belt interior building/machine.
 */
export function buildMachineLineArt(
  b: PlacedBuilding,
  def: BuildableDef,
  baseY: number,
  opacity: number,
  isSelected: boolean,
  palette: CadThemePalette = CAD_THEMES['platinum-gold'],
  ghostTint?: number
): MachineLineArtResult {
  const root = new THREE.Group();
  const [cx, cz] = getBuildingCenterM(b, def);
  const [w, d] = getBuildingSizeCells(def, b.rotation);
  const floorY = baseY + 0.032;

  const lw = def.size[0];
  const ld = def.size[1];
  const inset = Math.min(lw, ld) >= 3 ? 0.14 : 0.08;
  const hw = lw / 2 - inset;
  const hd = ld / 2 - inset;
  const minH = Math.min(hw, hd);
  const isGhost = ghostTint !== undefined;

  const plateGeo = new THREE.PlaneGeometry(w - inset * 2, d - inset * 2);
  plateGeo.rotateX(-Math.PI / 2);
  const plateMat = new THREE.MeshBasicMaterial({
    color: isGhost ? ghostTint : isSelected ? palette.baseFillSelected : palette.baseFill,
    transparent: isGhost || opacity < 0.99,
    opacity: isGhost ? opacity * 0.08 : opacity * 0.98,
    polygonOffset: true,
    polygonOffsetFactor: 2,
    polygonOffsetUnits: 4,
    depthWrite: false,
  });
  const plate = new THREE.Mesh(plateGeo, plateMat);
  plate.position.set(cx, floorY, cz);
  root.add(plate);

  const extrudeGroup = new THREE.Group();
  extrudeGroup.position.set(cx, floorY + 0.005, cz);
  extrudeGroup.rotation.y = -b.rotation * (Math.PI / 2);

  const fillBase = createOcclusionMat(
    isGhost ? ghostTint : isSelected ? palette.bodyFillSelected : palette.bodyFill,
    opacity,
    isGhost
  );
  const fillUpper = createOcclusionMat(
    isGhost ? ghostTint : isSelected ? palette.bodyFillSelected : palette.bodyFillUpper,
    opacity,
    isGhost
  );

  const primaryPts: number[] = [];
  const detailPts: number[] = [];
  let roofHeight = 1.2;

  const isBeltVariant = def.kind === 'underground' || def.kind === 'splitter' || def.kind === 'balancer';
  const primaryColor = isGhost
    ? ghostTint
    : isSelected
      ? palette.lineSelected
      : def.kind === 'underground'
        ? palette.undergroundNodeColor
        : def.kind === 'splitter' || def.kind === 'balancer'
          ? palette.logisticsNodeColor
          : def.kind === 'research'
            ? palette.researchTint
            : def.kind === 'reactor'
              ? palette.powerTint
              : palette.linePrimary;

  switch (def.id) {
    case 'DAT_Refinery': {
      // Binary real height 3.32m (3x3) -> 2.85m tall smelting furnace stack
      roofHeight = 2.85;
      addChamferPrism(extrudeGroup, hw, hd, 0, 0.78, 0.34, fillBase, primaryPts, detailPts);
      addPolyDrum(extrudeGroup, minH * 0.62, minH * 0.52, 16, 0.78, 2.28, 0, fillUpper, primaryPts, detailPts, {
        ribCount: 8,
      });
      addPolyDrum(extrudeGroup, minH * 0.34, minH * 0.28, 8, 2.28, roofHeight, Math.PI / 8, fillBase, primaryPts, detailPts, {
        ribCount: 4,
      });
      const r0 = minH * 0.54;
      const r1 = minH * 0.92;
      for (let i = 0; i < 4; i++) {
        const a = Math.PI / 4 + (i * Math.PI) / 2;
        pushSeg(detailPts, Math.cos(a) * r1, Math.sin(a) * r1, Math.cos(a) * r0, Math.sin(a) * r0, 0.78, 2.15);
      }
      break;
    }

    case 'DAT_Assembler': {
      // Binary real height 4.10m (5x5) -> 3.50m tall stepped fabricator with overhead gantry crown
      roofHeight = 3.5;
      addChamferPrism(extrudeGroup, hw, hd, 0, 1.05, 0.38, fillBase, primaryPts, detailPts);
      addChamferPrism(extrudeGroup, hw * 0.74, hd * 0.74, 1.05, 2.52, 0.22, fillUpper, primaryPts, detailPts);
      addPolyDrum(extrudeGroup, minH * 0.38, minH * 0.34, 4, 2.52, roofHeight, 0, fillBase, primaryPts, detailPts, {
        ribCount: 4,
      });
      pushSeg(detailPts, -hw * 0.74, 0, -minH * 0.38, 0, 2.53, 2.53);
      pushSeg(detailPts, minH * 0.38, 0, hw * 0.74, 0, 2.53, 2.53);
      pushSeg(detailPts, 0, -hd * 0.74, 0, -minH * 0.38, 2.53, 2.53);
      pushSeg(detailPts, 0, minH * 0.38, 0, hd * 0.74, 2.53, 2.53);
      break;
    }

    case 'DAT_AdvancedAssembler': {
      // Binary real height 3.80m (9x9) -> 3.35m wide heavy multi-stage assembly hall
      roofHeight = 3.35;
      addChamferPrism(extrudeGroup, hw, hd, 0, 1.02, 0.58, fillBase, primaryPts, detailPts);
      addChamferPrism(extrudeGroup, hw * 0.82, hd * 0.82, 1.02, 2.18, 0.34, fillUpper, primaryPts, detailPts);
      addPolyDrum(extrudeGroup, minH * 0.46, minH * 0.38, 4, 2.18, 2.96, 0, fillBase, primaryPts, detailPts, {
        ribCount: 4,
      });
      addChamferPrism(extrudeGroup, minH * 0.2, minH * 0.2, 2.96, roofHeight, 0, fillUpper, primaryPts, detailPts);
      pushSeg(detailPts, -hw * 0.82, 0, hw * 0.82, 0, 2.19, 2.19);
      pushSeg(detailPts, 0, -hd * 0.82, 0, hd * 0.82, 2.19, 2.19);
      break;
    }

    case 'DAT_EnrichmentChamber': {
      // Binary real height 2.49m (9x9) -> 2.22m wide, low-profile centrifuge ring (shorter than AdvancedAssembler!)
      roofHeight = 2.22;
      addChamferPrism(extrudeGroup, hw, hd, 0, 0.58, 0.72, fillBase, primaryPts, detailPts);
      addPolyDrum(extrudeGroup, minH * 0.82, minH * 0.78, 24, 0.58, 1.38, 0, fillUpper, primaryPts, detailPts, {
        ribCount: 8,
      });
      addPolyDrum(extrudeGroup, minH * 0.52, minH * 0.46, 16, 1.38, 1.88, 0, fillBase, primaryPts, detailPts, {
        ribCount: 8,
      });
      addPolyDrum(extrudeGroup, minH * 0.24, minH * 0.18, 12, 1.88, roofHeight, 0, fillUpper, primaryPts, detailPts, {
        ribCount: 4,
      });
      for (let i = 0; i < 6; i++) {
        const a = (i * Math.PI) / 3;
        pushSeg(
          detailPts,
          Math.cos(a) * minH * 0.48,
          Math.sin(a) * minH * 0.48,
          Math.cos(a) * minH * 0.78,
          Math.sin(a) * minH * 0.78,
          1.39,
          1.39
        );
      }
      break;
    }

    case 'DAT_Supercomputer': {
      // Binary real height 4.88m (7x7) -> 4.20m towering 5-blade monolith array + overhead cryo manifold
      roofHeight = 4.2;
      addChamferPrism(extrudeGroup, hw, hd, 0, 0.62, 0.42, fillBase, primaryPts, detailPts);
      const bladeCount = 5;
      const spanX = hw * 1.5;
      for (let i = 0; i < bladeCount; i++) {
        const x = -spanX / 2 + (spanX * i) / (bladeCount - 1);
        addRectBlock(extrudeGroup, x, 0, 0.22, hd * 0.74, 0.62, 3.72, fillUpper, primaryPts, detailPts, true);
        // Horizontal compute-bay shelf seams along the tall blade faces
        for (const gy of [1.45, 2.25, 3.05]) {
          pushSeg(detailPts, x - 0.23, -hd * 0.74, x - 0.23, hd * 0.74, gy, gy);
          pushSeg(detailPts, x + 0.23, -hd * 0.74, x + 0.23, hd * 0.74, gy, gy);
        }
      }
      addRectBlock(extrudeGroup, 0, 0, hw * 0.88, 0.34, 3.72, roofHeight, fillBase, primaryPts, detailPts);
      break;
    }

    case 'DAT_GrowthChamber': {
      // Binary real height 2.73m (7x7) -> 2.42m low hexagonal geodesic bio-dome
      roofHeight = 2.42;
      addChamferPrism(extrudeGroup, hw, hd, 0, 0.64, 0.68, fillBase, primaryPts, detailPts);
      addPolyDrum(extrudeGroup, minH * 0.78, minH * 0.72, 6, 0.64, 1.72, Math.PI / 6, fillUpper, primaryPts, detailPts, {
        ribCount: 6,
      });
      addPolyDrum(extrudeGroup, minH * 0.72, minH * 0.26, 6, 1.72, roofHeight, Math.PI / 6, fillBase, primaryPts, detailPts, {
        ribCount: 6,
      });
      break;
    }

    case 'DAT_RelicSynthesizer': {
      // Binary real height 3.99m (9x9) -> 3.55m harmonic chamber with 4 tall corner emitter pylons
      roofHeight = 3.55;
      addChamferPrism(extrudeGroup, hw, hd, 0, 0.88, 0.9, fillBase, primaryPts, detailPts);
      addPolyDrum(extrudeGroup, minH * 0.68, minH * 0.6, 4, 0.88, 2.05, 0, fillUpper, primaryPts, detailPts, {
        ribCount: 4,
      });
      const pOff = minH * 0.64;
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          addRectBlock(extrudeGroup, sx * pOff, sz * pOff, 0.42, 0.42, 0.88, 3.12, fillBase, primaryPts, detailPts, true);
          pushSeg(detailPts, sx * pOff, sz * pOff, 0, 0, 3.12, roofHeight - 0.12);
        }
      }
      addPolyDrum(extrudeGroup, minH * 0.26, minH * 0.14, 8, 2.05, roofHeight, Math.PI / 8, fillUpper, primaryPts, detailPts, {
        ribCount: 4,
      });
      break;
    }

    case 'DAT_ReactorMachine': {
      // Binary real height 4.54m (6x6) -> 3.95m tall armored fusion core + 3 heavy radial radiator fins
      roofHeight = 3.95;
      addChamferPrism(extrudeGroup, hw, hd, 0, 1.02, 0.62, fillBase, primaryPts, detailPts);
      addPolyDrum(extrudeGroup, minH * 0.48, minH * 0.4, 12, 1.02, 3.42, 0, fillUpper, primaryPts, detailPts, {
        ribCount: 6,
      });
      addPolyDrum(extrudeGroup, minH * 0.36, minH * 0.24, 12, 3.42, roofHeight, 0, fillBase, primaryPts, detailPts, {
        ribCount: 6,
      });
      for (let i = 0; i < 3; i++) {
        const a = (i * Math.PI * 2) / 3 - Math.PI / 2;
        const rIn = minH * 0.44;
        const rOut = minH * 0.92;
        pushSeg(primaryPts, Math.cos(a) * rIn, Math.sin(a) * rIn, Math.cos(a) * rOut, Math.sin(a) * rOut, 3.25, 1.02);
        pushSeg(primaryPts, Math.cos(a) * rOut, Math.sin(a) * rOut, Math.cos(a) * rOut, Math.sin(a) * rOut, 1.02, 1.92);
        pushSeg(detailPts, Math.cos(a) * rIn, Math.sin(a) * rIn, Math.cos(a) * rOut, Math.sin(a) * rOut, 1.02, 1.02);
        pushSeg(detailPts, Math.cos(a) * rIn, Math.sin(a) * rIn, Math.cos(a) * rOut, Math.sin(a) * rOut, 2.35, 1.92);
      }
      break;
    }

    case 'DAT_Container':
    case 'DAT_Container_2': {
      // Binary real heights: Container 2.34m (2x2) -> 1.95m; Container_2 2.40m (4x4) -> 2.10m
      const isLarge = def.id === 'DAT_Container_2';
      roofHeight = isLarge ? 2.1 : 1.95;
      addChamferPrism(extrudeGroup, hw, hd, 0, roofHeight * 0.8, isLarge ? 0.28 : 0.16, fillBase, primaryPts, detailPts);
      addChamferPrism(
        extrudeGroup,
        hw * 0.84,
        hd * 0.84,
        roofHeight * 0.8,
        roofHeight,
        isLarge ? 0.18 : 0.1,
        fillUpper,
        primaryPts,
        detailPts
      );
      const divs = isLarge ? 3 : 2;
      for (let i = 1; i < divs; i++) {
        const t = -1 + (2 * i) / divs;
        pushSeg(detailPts, -hw * 0.84, hd * 0.84 * t, hw * 0.84, hd * 0.84 * t, roofHeight + 0.005, roofHeight + 0.005);
        pushSeg(detailPts, hw * 0.84 * t, -hd * 0.84, hw * 0.84 * t, hd * 0.84, roofHeight + 0.005, roofHeight + 0.005);
      }
      break;
    }

    case 'DAT_Splitter':
    case 'DAT_Splitter_2':
    case 'DAT_Splitter_3': {
      roofHeight = 0.46;
      addChamferPrism(extrudeGroup, hw, hd, 0, roofHeight, 0.12, fillBase, primaryPts, detailPts);
      pushSeg(primaryPts, -hw * 0.72, 0, hw * 0.72, 0, roofHeight + 0.006, roofHeight + 0.006);
      pushSeg(primaryPts, 0, -hd * 0.72, 0, hd * 0.72, roofHeight + 0.006, roofHeight + 0.006);
      pushChevron(primaryPts, hw * 0.24, 0, 0.24, roofHeight + 0.008);
      break;
    }

    case 'DAT_BeltBalancer_01':
    case 'DAT_BeltBalancer_02':
    case 'DAT_BeltBalancer_03': {
      roofHeight = 0.56;
      addChamferPrism(extrudeGroup, hw, hd, 0, 0.34, 0.12, fillBase, primaryPts, detailPts);
      addChamferPrism(extrudeGroup, hw * 0.78, hd * 0.82, 0.34, roofHeight, 0.08, fillUpper, primaryPts, detailPts);
      pushSeg(primaryPts, -hw * 0.62, -hd * 0.52, hw * 0.62, hd * 0.52, roofHeight + 0.008, roofHeight + 0.008);
      pushSeg(primaryPts, -hw * 0.62, hd * 0.52, hw * 0.62, -hd * 0.52, roofHeight + 0.008, roofHeight + 0.008);
      pushChevron(detailPts, hw * 0.34, -hd * 0.48, 0.16, roofHeight + 0.008);
      pushChevron(detailPts, hw * 0.34, hd * 0.48, 0.16, roofHeight + 0.008);
      break;
    }

    case 'DAT_UndergroundBelt':
    case 'DAT_UndergroundBelt_2':
    case 'DAT_UndergroundBelt_3': {
      roofHeight = 0.44;
      const isOut = b.undergroundMode === 'out';
      const hoodCenter = isOut ? -hw * 0.22 : hw * 0.22;
      addRectBlock(extrudeGroup, hoodCenter, 0, hw * 0.68, hd * 0.88, 0, roofHeight, fillBase, primaryPts, detailPts);
      pushChevron(primaryPts, isOut ? 0.18 : -0.18, 0, 0.24, roofHeight + 0.008);
      break;
    }

    case 'DAT_Teleporter': {
      // Binary real height 2.86m (4x4) -> 2.52m circular pad + twin vertical portal arch pylons + overhead lintel
      roofHeight = 2.52;
      addChamferPrism(extrudeGroup, hw, hd, 0, 0.42, 0.52, fillBase, primaryPts, detailPts);
      addPolyDrum(extrudeGroup, minH * 0.76, minH * 0.72, 20, 0.42, 0.74, 0, fillUpper, primaryPts, detailPts, {
        ribCount: 8,
      });
      pushPolygon(detailPts, minH * 0.44, 16, 0.75, 0, 0, 0);
      // Twin portal arch pylons flanking the pad
      const pylonZ = hd * 0.74;
      addRectBlock(extrudeGroup, 0, -pylonZ, 0.34, 0.28, 0.42, roofHeight, fillBase, primaryPts, detailPts, true);
      addRectBlock(extrudeGroup, 0, pylonZ, 0.34, 0.28, 0.42, roofHeight, fillBase, primaryPts, detailPts, true);
      // Overhead portal arch lintel spanning between pylons
      addRectBlock(extrudeGroup, 0, 0, 0.28, pylonZ + 0.28, roofHeight - 0.32, roofHeight, fillUpper, primaryPts, detailPts);
      break;
    }

    case 'DAT_WorkbenchMachine': {
      // Binary real height 2.31m (2x4) -> 1.98m stepped fabrication bench + rear tool canopy
      roofHeight = 1.98;
      addChamferPrism(extrudeGroup, hw, hd, 0, 1.12, 0.18, fillBase, primaryPts, detailPts);
      addRectBlock(extrudeGroup, -hw * 0.28, 0, hw * 0.52, hd * 0.86, 1.12, roofHeight, fillUpper, primaryPts, detailPts);
      break;
    }

    case 'DAT_Armoury': {
      // Binary real height 2.96m (4x4) -> 2.55m armored vault + dorsal rack canopy
      roofHeight = 2.55;
      addChamferPrism(extrudeGroup, hw, hd, 0, 1.48, 0.26, fillBase, primaryPts, detailPts);
      addChamferPrism(extrudeGroup, hw * 0.74, hd * 0.74, 1.48, roofHeight, 0.16, fillUpper, primaryPts, detailPts);
      pushSeg(detailPts, -hw * 0.74, 0, hw * 0.74, 0, roofHeight + 0.006, roofHeight + 0.006);
      break;
    }

    case 'DAT_RelicAnalyzer': {
      // Binary real height 2.33m (3x3) -> 2.02m octagonal relic scanner drum + optical turret
      roofHeight = 2.02;
      addChamferPrism(extrudeGroup, hw, hd, 0, 0.68, 0.28, fillBase, primaryPts, detailPts);
      addPolyDrum(extrudeGroup, minH * 0.7, minH * 0.6, 8, 0.68, 1.58, Math.PI / 8, fillUpper, primaryPts, detailPts, {
        ribCount: 8,
      });
      addPolyDrum(extrudeGroup, minH * 0.32, minH * 0.22, 8, 1.58, roofHeight, Math.PI / 8, fillBase, primaryPts, detailPts, {
        ribCount: 4,
      });
      pushSeg(detailPts, -minH * 0.56, 0, minH * 0.56, 0, 1.59, 1.59);
      pushSeg(detailPts, 0, -minH * 0.56, 0, minH * 0.56, 1.59, 1.59);
      break;
    }

    default: {
      if (def.kind === 'research') {
        if (def.id === 'DAT_QuantumSciLab') {
          // Authentic SM_QuantumSciLab: 9x9 horizontal tokamak torus ring + rear vertical cryo gantry arch
          roofHeight = 4.35;
          addChamferPrism(extrudeGroup, hw, hd, 0, 0.72, 0.62, fillBase, primaryPts, detailPts);
          // Toroidal containment ring (outer drum + raised inner hub + 8 radial toroidal coil bands)
          const rOuter = minH * 0.78;
          const rInner = minH * 0.42;
          const yBot = 0.72;
          const yTop = 2.48;
          addPolyDrum(extrudeGroup, rOuter, rOuter, 16, yBot, yTop, 0, fillUpper, primaryPts, detailPts, {
            ribCount: 8,
          });
          // Inner recessed plasma core bore outline on top
          pushPolygon(primaryPts, rInner, 16, yTop + 0.01, 0, 0, 0);
          pushPolygon(detailPts, (rOuter + rInner) * 0.5, 16, yTop + 0.01, 0, 0, 0);
          // 8 toroidal magnetic coil ribs wrapping over the torus
          for (let i = 0; i < 8; i++) {
            const a = (i * Math.PI) / 4;
            const ca = Math.cos(a);
            const sa = Math.sin(a);
            pushSeg(primaryPts, ca * rInner, sa * rInner, ca * rOuter, sa * rOuter, yTop + 0.015, yTop + 0.015);
            pushSeg(detailPts, ca * rOuter, sa * rOuter, ca * rOuter, sa * rOuter, yBot, yTop);
          }
          // Rear angled cryo-feed gantry pylon rising above one side of the torus
          addRectBlock(extrudeGroup, -hw * 0.58, 0, 0.52, hd * 0.48, yBot, roofHeight, fillBase, primaryPts, detailPts, true);
          pushSeg(primaryPts, -hw * 0.58, -hd * 0.36, -rInner * 0.85, -hd * 0.2, roofHeight, yTop);
          pushSeg(primaryPts, -hw * 0.58, hd * 0.36, -rInner * 0.85, hd * 0.2, roofHeight, yTop);
        } else if (def.id === 'DAT_AstroSciLab') {
          // Binary real height 1.48m (5x5) -> 1.38m sleek LOW wide celestial orrery table!
          roofHeight = 1.38;
          addChamferPrism(extrudeGroup, hw, hd, 0, 0.46, 0.42, fillBase, primaryPts, detailPts);
          addPolyDrum(extrudeGroup, minH * 0.82, minH * 0.74, 16, 0.46, 1.02, 0, fillUpper, primaryPts, detailPts, {
            ribCount: 8,
          });
          addPolyDrum(extrudeGroup, minH * 0.42, minH * 0.16, 12, 1.02, roofHeight, 0, fillBase, primaryPts, detailPts, {
            ribCount: 6,
          });
        } else if (def.id === 'DAT_XenoSciLab') {
          // Binary real height 4.61m (5x5) -> 3.95m tall hexagonal bio-containment tower!
          roofHeight = 3.95;
          addChamferPrism(extrudeGroup, hw, hd, 0, 0.95, 0.42, fillBase, primaryPts, detailPts);
          addPolyDrum(extrudeGroup, minH * 0.7, minH * 0.6, 6, 0.95, 3.15, Math.PI / 6, fillUpper, primaryPts, detailPts, {
            ribCount: 6,
          });
          addPolyDrum(extrudeGroup, minH * 0.38, minH * 0.22, 3, 3.15, roofHeight, 0, fillBase, primaryPts, detailPts, {
            ribCount: 3,
          });
        } else if (def.id === 'DAT_ElectroSciLab') {
          // Binary real height 3.31m (5x5) -> 2.85m diamond high-voltage coil lab
          roofHeight = 2.85;
          addChamferPrism(extrudeGroup, hw, hd, 0, 0.85, 0.4, fillBase, primaryPts, detailPts);
          addPolyDrum(extrudeGroup, minH * 0.74, minH * 0.64, 4, 0.85, 2.08, 0, fillUpper, primaryPts, detailPts, {
            ribCount: 4,
          });
          addPolyDrum(extrudeGroup, minH * 0.28, minH * 0.26, 8, 2.08, roofHeight, 0, fillBase, primaryPts, detailPts, {
            ribCount: 4,
          });
        } else if (def.id === 'DAT_CompSciLab') {
          // Binary real height 2.64m (3x3) -> 2.28m compact dual-rack compute lab
          roofHeight = 2.28;
          addChamferPrism(extrudeGroup, hw, hd, 0, 0.72, 0.24, fillBase, primaryPts, detailPts);
          addChamferPrism(extrudeGroup, hw * 0.68, hd * 0.68, 0.72, roofHeight, 0.14, fillUpper, primaryPts, detailPts, {
            verticalToPrimary: true,
          });
        } else {
          // DAT_MatSciLab (3x3, real 3.01m -> 2.60m) & fallback research lab
          roofHeight = def.id === 'DAT_MatSciLab' ? 2.6 : 2.2;
          addChamferPrism(extrudeGroup, hw, hd, 0, roofHeight * 0.32, Math.min(0.42, minH * 0.24), fillBase, primaryPts, detailPts);
          addPolyDrum(extrudeGroup, minH * 0.68, minH * 0.58, 16, roofHeight * 0.32, roofHeight * 0.82, 0, fillUpper, primaryPts, detailPts, {
            ribCount: 8,
          });
          addPolyDrum(extrudeGroup, minH * 0.42, minH * 0.34, 12, roofHeight * 0.82, roofHeight, 0, fillBase, primaryPts, detailPts, {
            ribCount: 6,
          });
        }
        pushSeg(detailPts, -minH * 0.68, 0, minH * 0.68, 0, roofHeight + 0.005, roofHeight + 0.005);
        pushSeg(detailPts, 0, -minH * 0.68, 0, minH * 0.68, roofHeight + 0.005, roofHeight + 0.005);
      } else {
        roofHeight = def.id === 'DAT_SignWall' ? 1.1 : 0.62;
        addChamferPrism(extrudeGroup, hw * 0.82, hd * 0.82, 0, roofHeight, 0.08, fillBase, primaryPts, detailPts);
      }
      break;
    }
  }

  // Solid pre-baked ink at opacity = 1.0 on focus floor (zero overlapping vertex dots!)
  if (primaryPts.length > 0) {
    extrudeGroup.add(
      buildLineSegments(
        primaryPts,
        primaryColor,
        isGhost ? opacity * 0.94 : opacity,
        isSelected ? 1.5 : isBeltVariant ? 1.16 : 1.22,
        'primary'
      )
    );
  }
  if (detailPts.length > 0) {
    extrudeGroup.add(
      buildLineSegments(
        detailPts,
        isGhost ? ghostTint : isSelected ? palette.linePrimary : palette.lineDetail,
        isGhost ? opacity * 0.62 : opacity,
        0.85,
        'detail'
      )
    );
  }

  root.add(extrudeGroup);

  const isLogistics = def.kind === 'splitter' || def.kind === 'balancer';
  const isFixedInputMachine = def.kind === 'reactor' || def.kind === 'research';
  if (def.configurablePorts || isLogistics || isFixedInputMachine) {
    const worldPorts = getBuildingWorldPorts(b, def);
    const markerOp = isGhost ? opacity * 0.82 : opacity;
    for (const wp of worldPorts) {
      const idx = wp.port.index;
      const canToggle = isPortToggleable(def, wp.port);
      const isPriorityIn = isLogistics && b.priorityIn === idx;
      const isPriorityOut = isLogistics && b.priorityOut === idx;
      const hasFilter = isLogistics && Boolean(b.portFilters?.[idx]);

      // Toggleable ports (crafter, container, splitter outputs): emerald on / crimson off.
      // Fixed input-only machine ports (reactor, research labs): identical flush rectangle in subtle teal-cyan.
      if (canToggle) {
        root.add(
          buildFlushPortMarker(
            wp.worldX,
            floorY + 0.025,
            wp.worldY,
            wp.side,
            wp.enabled,
            markerOp,
            palette,
            isLogistics
          )
        );
      } else if (isFixedInputMachine && wp.port.role === 'in') {
        root.add(
          buildFlushPortMarker(
            wp.worldX,
            floorY + 0.025,
            wp.worldY,
            wp.side,
            true,
            markerOp,
            palette,
            false,
            palette.portFixedInputLine
          )
        );
      }

      if ((isPriorityIn || isPriorityOut) && wp.enabled) {
        root.add(
          buildPortPriorityMarker(
            wp.worldX,
            floorY + 0.036,
            wp.worldY,
            wp.side,
            isPriorityIn,
            markerOp,
            palette
          )
        );
      }

      if (hasFilter && wp.enabled) {
        root.add(
          buildPortFilterPip(
            wp.worldX,
            floorY + 0.038,
            wp.worldY,
            wp.side,
            isPriorityIn || isPriorityOut,
            markerOp,
            palette
          )
        );
      }
    }
  }

  return { root, extrudeGroup, roofHeight };
}

/**
 * Unified pitch-responsive architectural 3D/2D line-art for ALL non-factory-floor station modules.
 * Styled to match Main Sequence's real in-game volume & negative-space proportions (NO full-grid cubes!):
 * Attachment modules dock cleanly from their real -X connector wall (x = -lw/2) with open space around them.
 */
export function buildStationModuleArt(
  mod: PlacedModule,
  def: StationModuleDef,
  baseY: number,
  opacity: number,
  isSelected: boolean,
  palette: CadThemePalette = CAD_THEMES['platinum-gold'],
  ghostTint?: number
): MachineLineArtResult {
  const root = new THREE.Group();
  const [cx, cz] = getModuleCenterM(mod, def);
  const floorY = baseY;
  const isGhost = ghostTint !== undefined;

  // Local unrotated grid cell span (meters)
  const lw = def.sizeUnits[0] * STATION_UNIT_M;
  const ld = def.sizeUnits[1] * STATION_UNIT_M;
  const hw = lw / 2;
  const hd = ld / 2;

  const extrudeGroup = new THREE.Group();
  extrudeGroup.position.set(cx, floorY, cz);
  extrudeGroup.rotation.y = -mod.rotation * (Math.PI / 2);

  const fillBase = createOcclusionMat(
    isGhost ? ghostTint : isSelected ? palette.bodyFillSelected : palette.bodyFill,
    opacity,
    isGhost
  );
  const fillUpper = createOcclusionMat(
    isGhost ? ghostTint : isSelected ? palette.bodyFillSelected : palette.bodyFillUpper,
    opacity,
    isGhost
  );

  const primaryPts: number[] = [];
  const detailPts: number[] = [];
  let roofHeight = 3.2;

  let accentColor = palette.linePrimary;
  if (def.id.includes('Armour')) accentColor = palette.armourTint;
  else if (def.id.includes('Turret')) accentColor = palette.turretTint;
  else if (def.id.includes('Solar')) accentColor = palette.solarTint;
  else if (def.id.includes('Observatory') || def.id.includes('Scanner')) accentColor = palette.researchTint;
  else if (def.id.includes('Command')) accentColor = palette.powerTint;

  const primaryColor = isGhost ? ghostTint : isSelected ? palette.lineSelected : accentColor;

  // Helper: compact structural docking collar flush against the real -X connector wall (-hw)
  const addWestNeck = (depthX = 2.6, halfZ = 2.9, h = 2.2) => {
    addChamferPrism(extrudeGroup, depthX / 2, halfZ, 0, h, 0.35, fillBase, primaryPts, detailPts, {
      cx: -hw + depthX / 2 + 0.12,
    });
  };

  switch (def.id) {
    case 'BPO_StationArmour_01':
    case 'BPO_StationArmour_01B': {
      // True-to-game 16x16m upper roof armour cap (01) vs ceiling-hung belly armour cap (01B, derived via blockBoundsM)
      const isBottomMirror = getModuleFloorShift(def) > 0;
      roofHeight = addStationArmourCap(
        extrudeGroup,
        hw,
        hd,
        isBottomMirror,
        fillBase,
        fillUpper,
        primaryPts,
        detailPts
      );
      break;
    }

    case 'BPO_StationTurretBlock_01': {
      // Binary real SM2_StationTurret_01: 12.44x9.46x9.25m + symmetric DORSAL (top) AND VENTRAL (inverted bottom) twin-barrel plasma turrets!
      roofHeight = 8.2;
      addWestNeck(2.6, 3.2, 2.8);
      // Central armored gun-pod chassis docked to -X (extends from y=-2.2 to +3.6)
      addChamferPrism(extrudeGroup, 4.6, 4.1, -2.2, 3.6, 1.25, fillBase, primaryPts, detailPts, {
        cx: -2.0,
      });

      // Dorsal (upper) rotating turret assembly + long twin barrels (+X)
      addPolyDrum(extrudeGroup, 3.2, 2.75, 8, 3.6, 5.2, Math.PI / 8, fillBase, primaryPts, detailPts, {
        cx: -1.6,
        ribCount: 8,
      });
      addChamferPrism(extrudeGroup, 2.1, 2.35, 5.2, 7.1, 0.55, fillUpper, primaryPts, detailPts, { cx: -1.6 });
      addPolyDrum(extrudeGroup, 1.25, 0.95, 8, 7.1, roofHeight, Math.PI / 8, fillBase, primaryPts, detailPts, {
        cx: -1.8,
        ribCount: 4,
      });
      addRectBlock(extrudeGroup, 3.1, -0.98, 3.9, 0.36, 5.75, 6.55, fillUpper, primaryPts, detailPts);
      addRectBlock(extrudeGroup, 3.1, 0.98, 3.9, 0.36, 5.75, 6.55, fillUpper, primaryPts, detailPts);

      // Ventral (lower inverted) symmetric turret assembly + twin barrels (+X)
      addPolyDrum(extrudeGroup, 2.75, 3.2, 8, -3.8, -2.2, Math.PI / 8, fillBase, primaryPts, detailPts, {
        cx: -1.6,
        ribCount: 8,
      });
      addChamferPrism(extrudeGroup, 2.1, 2.35, -5.7, -3.8, 0.55, fillUpper, primaryPts, detailPts, { cx: -1.6 });
      addPolyDrum(extrudeGroup, 0.95, 1.25, 8, -6.5, -5.7, Math.PI / 8, fillBase, primaryPts, detailPts, {
        cx: -1.8,
        ribCount: 4,
      });
      addRectBlock(extrudeGroup, 3.1, -0.98, 3.9, 0.36, -5.15, -4.35, fillUpper, primaryPts, detailPts);
      addRectBlock(extrudeGroup, 3.1, 0.98, 3.9, 0.36, -5.15, -4.35, fillUpper, primaryPts, detailPts);
      break;
    }

    case 'BPO_CommandModule': {
      // Verified Build 26885430 SM2_CommandModule_Ext: sleek circular panoramic bridge rotunda
      // Unified single-accent dual-ink palette (NO foreign cyan glass color mixing!)
      roofHeight = 8.4;
      addWestNeck(3.2, 3.25, 3.1);
      // Tapered underside keel dome (-2.5..-0.45)
      addPolyDrum(extrudeGroup, 3.2, 5.55, 16, -2.5, -0.45, 0, fillBase, primaryPts, detailPts, {
        cx: 0.2,
        ribCount: 8,
      });
      // Lower armored hull ring (-0.45..+0.8)
      addPolyDrum(extrudeGroup, 5.85, 5.85, 20, -0.45, 0.8, 0, fillBase, primaryPts, detailPts, {
        cx: 0.2,
        ribCount: 10,
      });
      // 360-degree recessed dark panoramic bridge window band (+0.8..+3.3) with crisp detail mullions
      addPolyDrum(extrudeGroup, 5.72, 5.72, 20, 0.8, 3.3, 0, fillUpper, detailPts, detailPts, {
        cx: 0.2,
        ribCount: 10,
      });
      // Sculpted domed dorsal bridge roof (+3.3..+4.85)
      addPolyDrum(extrudeGroup, 5.85, 4.2, 20, 3.3, 4.85, 0, fillBase, primaryPts, detailPts, {
        cx: 0.2,
        ribCount: 10,
      });
      // Central upper sensor platform & holotable crown (+4.85..+5.55)
      addPolyDrum(extrudeGroup, 2.35, 1.95, 16, 4.85, 5.55, 0, fillUpper, primaryPts, detailPts, {
        cx: 0.2,
        ribCount: 8,
      });
      // Left miniature dorsal comms dish & right tall vertical orbital antenna mast (exact BPO_CommandModule.png layout)
      addPolyDrum(extrudeGroup, 0.28, 0.72, 8, 5.55, 6.45, 0, fillBase, primaryPts, detailPts, {
        cx: -0.55,
        cz: -0.95,
        ribCount: 4,
      });
      pushSeg(primaryPts, -0.25, 0.95, -0.25, 0.95, 5.55, roofHeight);
      pushSeg(detailPts, 0.15, 0.95, 0.15, 0.95, 5.55, roofHeight - 1.1);
      break;
    }

    case 'BPO_ScannerModule': {
      // Verified Build 26885430: shares circular panoramic bridge rotunda hull with elevated deep-space scanner dish crown
      roofHeight = 10.6;
      addWestNeck(3.2, 3.25, 3.1);
      addPolyDrum(extrudeGroup, 3.2, 5.55, 16, -2.5, -0.45, 0, fillBase, primaryPts, detailPts, {
        cx: 0.2,
        ribCount: 8,
      });
      addPolyDrum(extrudeGroup, 5.85, 5.85, 20, -0.45, 0.8, 0, fillBase, primaryPts, detailPts, {
        cx: 0.2,
        ribCount: 10,
      });
      addPolyDrum(extrudeGroup, 5.72, 5.72, 20, 0.8, 3.3, 0, fillUpper, detailPts, detailPts, {
        cx: 0.2,
        ribCount: 10,
      });
      addPolyDrum(extrudeGroup, 5.85, 4.2, 20, 3.3, 4.85, 0, fillBase, primaryPts, detailPts, {
        cx: 0.2,
        ribCount: 10,
      });
      // Elevated rotary sensor pedestal + parabolic scanner dish crown (+4.85..+8.3)
      addPolyDrum(extrudeGroup, 1.65, 3.85, 16, 4.85, 8.2, 0, fillUpper, primaryPts, detailPts, {
        cx: 0.2,
        ribCount: 8,
      });
      pushSeg(primaryPts, 0.2, 0, 0.2, 0, 8.2, roofHeight);
      for (const [ox, oz] of [
        [-2.4, 0],
        [2.4, 0],
        [0, -2.4],
        [0, 2.4],
      ]) {
        pushSeg(detailPts, 0.2 + ox, oz, 0.2, 0, 8.2, roofHeight - 0.25);
      }
      break;
    }

    case 'BPO_MiningDroneBayBlock':
    case 'BPO_MiningDroneBayBlock_2': {
      // Verified Build 26885430 SM2_DroneBay_01/02: low-profile sleek beveled trapezoidal carapace
      // with recessed flank drone launch bays (Mk.1: 2 bays, Mk.2: 4 bays in 2x2) + twin forward guidance antennae
      const mk2 = def.id.endsWith('_2');
      roofHeight = 6.1;
      const rearX = -7.9;
      const frontX = mk2 ? 13.7 : 7.8;
      const shoulderX = mk2 ? 9.8 : 4.1;
      const rearHalfZ = 7.15;
      const prowHalfZ = 3.85;

      // Low-profile beveled trapezoidal hull carapace (-0.6..+4.15)
      const hullLoop: Array<[number, number]> = [
        [rearX, -rearHalfZ + 1.4],
        [rearX + 2.4, -rearHalfZ],
        [shoulderX, -rearHalfZ],
        [frontX, -prowHalfZ],
        [frontX, prowHalfZ],
        [shoulderX, rearHalfZ],
        [rearX + 2.4, rearHalfZ],
        [rearX, rearHalfZ - 1.4],
      ];
      addCustomPolygonPrism(extrudeGroup, hullLoop, -0.6, 4.15, fillBase, primaryPts, detailPts);

      // Sleek raised central spine superstructure (+4.15..+5.05)
      const spineRear = -5.2;
      const spineFront = mk2 ? 10.6 : 4.8;
      const spineCx = (spineRear + spineFront) / 2;
      const spineHx = (spineFront - spineRear) / 2;
      addChamferPrism(extrudeGroup, spineHx, 2.75, 4.15, 5.05, 0.85, fillUpper, primaryPts, detailPts, {
        cx: spineCx,
      });
      // Compact dorsal telemetry pod (+5.05..+6.1)
      addChamferPrism(extrudeGroup, 1.05, 0.95, 5.05, 5.65, 0.2, fillBase, primaryPts, detailPts, {
        cx: spineCx - 0.6,
      });
      pushSeg(primaryPts, spineCx - 0.6, 0, spineCx - 0.6, 0, 5.65, roofHeight);

      // Compact forward panoramic window framing on prow (+X)
      const winX = frontX + 0.03;
      pushSeg(detailPts, winX, -2.5, winX, 2.5, 2.55, 2.55);
      pushSeg(detailPts, winX, -2.5, winX, 2.5, 0.65, 0.65);
      for (const gz of [-2.5, -0.85, 0.85, 2.5]) {
        pushSeg(detailPts, winX, gz, winX, gz, 0.65, 2.55);
      }
      // Twin slender forward guidance antennae protruding +2.4m ahead of the prow
      for (const sz of [-1, 1]) {
        pushSeg(primaryPts, frontX - 0.3, sz * 2.55, frontX + 2.35, sz * 2.55, 2.9, 2.9);
      }

      // Recessed angled flank drone launch hatches (Mk.1: 2 bays at x=0; Mk.2: 4 bays at x=-0.1 & +5.9, z=±5.15)
      const hatchXs = mk2 ? [-0.1, 5.9] : [0.0];
      for (const hxPos of hatchXs) {
        for (const sz of [-1, 1]) {
          addChamferPrism(extrudeGroup, 1.38, 1.32, 3.6, 4.32, 0.3, fillUpper, primaryPts, detailPts, {
            cx: hxPos,
            cz: sz * 5.2,
          });
          pushChevron(detailPts, hxPos, sz * 5.2, 1.35, 4.36);
        }
      }
      break;
    }

    case 'BPO_Dock': {
      // Verified Build 26885430 SM2_Dock_01_Ext (16.0x11.2x7.2m, Z in [-2.68..+4.52]):
      // Stepped T-shaped docking housing: wide rear transfer hall (-8..0m, Y=±5.55m) + narrow central forward airlock probe (0..+8m, Y=±3.0m)
      roofHeight = 4.55;
      // Rear wide docking housing (-8..0m)
      addChamferPrism(extrudeGroup, 3.95, 5.55, -2.4, 4.1, 0.85, fillBase, primaryPts, detailPts, { cx: -4.0 });
      // Upper/lower keel structural rail spanning housing to probe root
      addRectBlock(extrudeGroup, -0.8, 0, 5.2, 1.25, 4.1, roofHeight, fillUpper, primaryPts, detailPts);
      addRectBlock(extrudeGroup, -0.8, 0, 5.2, 1.25, -2.65, -2.0, fillUpper, primaryPts, detailPts);
      // Forward central stepped airlock tunnel (0..+7.3m, halfZ=3.0m)
      addChamferPrism(extrudeGroup, 3.65, 3.0, -2.1, 3.9, 0.65, fillUpper, primaryPts, detailPts, { cx: 3.65 });
      // Forward docking airlock collar face at +X (+7.3..+8.0m)
      addChamferPrism(extrudeGroup, 0.35, 2.55, -1.55, 3.35, 0.55, fillBase, primaryPts, detailPts, { cx: 7.65 });
      // Subtle docking centerline & shoulder structural ribs
      pushSeg(detailPts, -7.8, 0, 7.8, 0, 4.12, 4.12);
      for (const rx of [-5.8, -2.2, 2.0, 5.2]) {
        const hz = rx < 0 ? 5.55 : 3.0;
        pushSeg(detailPts, rx, -hz, rx, -hz, -2.1, 3.9);
        pushSeg(detailPts, rx, hz, rx, hz, -2.1, 3.9);
      }
      break;
    }

    case 'BPO_SolarPanelBlock': {
      // Verified Build 26885430 SM2_SolarPanels_02 (Mk.1, 1x1x1): twin -X/+X end frames clamping 4 parallel horizontal PV louver blades!
      roofHeight = 3.1;
      const wingY = 1.65;
      // Twin structural end yoke beams along -X and +X
      addChamferPrism(extrudeGroup, 0.85, 7.1, -0.55, 2.35, 0.25, fillBase, primaryPts, detailPts, { cx: -7.1 });
      addChamferPrism(extrudeGroup, 0.85, 7.1, -0.55, 2.35, 0.25, fillBase, primaryPts, detailPts, { cx: 7.1 });
      // Central structural spine linking the two end frames
      addRectBlock(extrudeGroup, 0, 0, 6.25, 0.72, -0.35, 1.95, fillBase, primaryPts, detailPts);

      // 4 distinct parallel horizontal photovoltaic louver blades (exact SM2_SolarPanels_02 top-down silhouette!)
      const bladeSpanHx = 6.1;
      const bladeHalfZ = 1.12;
      for (const bz of [-5.25, -1.78, 1.78, 5.25]) {
        addRectBlock(
          extrudeGroup,
          0,
          bz,
          bladeSpanHx,
          bladeHalfZ,
          wingY - 0.14,
          wingY + 0.14,
          fillUpper,
          primaryPts,
          detailPts
        );
        // Fine PV cell divider ribs along X
        for (const gx of [-3.05, 0, 3.05]) {
          pushSeg(detailPts, gx, bz - bladeHalfZ, gx, bz + bladeHalfZ, wingY + 0.16, wingY + 0.16);
        }
      }
      break;
    }

    case 'BPO_SolarPanelBlock_02': {
      // Verified Build 26885430 SM2_SolarPanels_01 (Mk.2, 1x1x2): 4 distinct pairs (upper + lower) of narrow vertical rectangular solar wing columns!
      const sailTopY = 13.2;
      const sailBotY = -10.6;
      roofHeight = sailTopY + 0.25;

      // Central X structural truss spine (-8..+8) + twin end stabilizer collars
      addChamferPrism(extrudeGroup, hw - 0.12, 1.05, -0.75, 2.15, 0.22, fillBase, primaryPts, detailPts);
      for (const ox of [-7.35, 7.35]) {
        addChamferPrism(extrudeGroup, 0.52, 3.15, -0.1, 1.55, 0.2, fillBase, primaryPts, detailPts, { cx: ox });
      }
      // 4 distinct upper & lower narrow vertical rectangular solar columns (exact SM2_SolarPanels_01 silhouette!)
      const colXs = [-5.4, -1.8, 1.8, 5.4];
      for (const cxCol of colXs) {
        addRectBlock(extrudeGroup, cxCol, 0, 0.42, 0.55, -1.05, 2.45, fillBase, primaryPts, detailPts);
        addVerticalSailBlade(extrudeGroup, cxCol - 1.32, cxCol + 1.32, 0, 0.2, 2.45, sailTopY, fillUpper, primaryPts, detailPts, 2, 5);
        addVerticalSailBlade(extrudeGroup, cxCol - 1.32, cxCol + 1.32, 0, 0.2, sailBotY, -1.05, fillUpper, primaryPts, detailPts, 2, 4);
      }
      break;
    }

    case 'BPO_SolarPanelBlock_03': {
      // Verified Build 26885430 SM2_SolarPanels_03 (Mk.3, 2x1x2): 4 distinct pairs (upper + lower) of iconic hexagonal tapered diamond golden sails!
      const sailTopY = 20.0;
      const sailBotY = -17.5;
      roofHeight = sailTopY + 0.35;

      // Full 32m X structural truss spine (-16..+16) + twin outer stabilizer collars
      addChamferPrism(extrudeGroup, hw - 0.12, 1.15, -0.85, 2.35, 0.25, fillBase, primaryPts, detailPts);
      for (const ox of [-15.2, 0, 15.2]) {
        addChamferPrism(extrudeGroup, 0.58, 3.2, -0.15, 1.75, 0.22, fillBase, primaryPts, detailPts, { cx: ox });
      }
      // 4 distinct pairs of iconic hexagonal diamond vertical solar sails along X (exact SM2_SolarPanels_03 silhouette!)
      const petalXs = [-10.8, -3.6, 3.6, 10.8];
      for (const px of petalXs) {
        addRectBlock(extrudeGroup, px, 0, 0.55, 0.62, -1.15, 2.65, fillBase, primaryPts, detailPts);
        addHexagonalSailBlade(extrudeGroup, px, 2.85, 0, 0.22, 2.65, sailTopY, fillUpper, primaryPts, detailPts);
        addHexagonalSailBlade(extrudeGroup, px, 2.85, 0, 0.22, sailBotY, -1.15, fillUpper, primaryPts, detailPts);
      }
      break;
    }

    case 'BPO_DeepSpaceObservatory': {
      // Verified Build 26885430 SM2_DeepSpaceObservatory_Ext:
      // 2-story rectangular panoramic base wall on -X + central gimbal arm + GIANT 24m sideways-facing parabolic radio telescope dish tilted +22° toward +X + forward tripod feed horn!
      roofHeight = 22.8;

      // 1. 2-story rectangular docking/observation base gallery on -X (X in [-15.9..-8.2], Z in [-14.8..+14.8], Y in [-0.4..+14.4])
      addChamferPrism(extrudeGroup, 3.85, 14.8, -0.4, 14.4, 1.1, fillBase, primaryPts, detailPts, {
        cx: -12.05,
        verticalToPrimary: true,
      });
      // Mid-story deck division & panoramic window mullions on the +X gallery face
      pushSeg(primaryPts, -8.2, -13.6, -8.2, 13.6, 7.0, 7.0);
      for (let gz = -12; gz <= 12; gz += 4) {
        pushSeg(detailPts, -8.2, gz, -8.2, gz, 0.6, 13.8);
      }

      // 2. Central armored gimbal mount & azimuth yoke extending from base wall toward dish vertex
      addChamferPrism(extrudeGroup, 3.6, 3.4, 4.2, 10.4, 0.85, fillUpper, primaryPts, detailPts, { cx: -4.6 });
      addChamferPrism(extrudeGroup, 2.4, 2.2, 5.4, 9.8, 0.5, fillBase, primaryPts, detailPts, { cx: 0.2 });

      // 3. Giant 24m parabolic radio dish facing +X tilted +22 deg upward!
      const tilt = (22 * Math.PI) / 180;
      const dirX = Math.cos(tilt);
      const dirY = Math.sin(tilt);
      // Local orthogonal dish frame: u lies in XY plane perpendicular to dir, v lies along Z
      const uX = -dirY;
      const uY = dirX;
      const pivX = 2.6;
      const pivY = 8.4;

      const dishPt = (r: number, theta: number, extraDepth = 0): [number, number, number] => {
        // Parabolic bowl curves forward along +dir as radius grows
        const d = 0.03 * r * r + extraDepth;
        const cu = Math.cos(theta) * r;
        const cv = Math.sin(theta) * r;
        return [pivX + dirX * d + uX * cu, pivY + dirY * d + uY * cu, cv];
      };

      // Matte dark parabolic occlusion dish cone behind the wireframes so background geometry never bleeds through
      const dishSegs = 20;
      const rOuter = 12.0;
      const rMid = 7.4;
      const rHub = 2.6;
      const bowlPos: number[] = [];
      for (let i = 0; i < dishSegs; i++) {
        const a0 = (i / dishSegs) * Math.PI * 2;
        const a1 = ((i + 1) / dishSegs) * Math.PI * 2;
        const pCenter = dishPt(0, 0, -0.15);
        const pMid0 = dishPt(rMid, a0, -0.12);
        const pMid1 = dishPt(rMid, a1, -0.12);
        const pOut0 = dishPt(rOuter, a0, -0.12);
        const pOut1 = dishPt(rOuter, a1, -0.12);
        bowlPos.push(
          pCenter[0], pCenter[1], pCenter[2], pMid0[0], pMid0[1], pMid0[2], pMid1[0], pMid1[1], pMid1[2],
          pMid0[0], pMid0[1], pMid0[2], pOut0[0], pOut0[1], pOut0[2], pOut1[0], pOut1[1], pOut1[2],
          pMid0[0], pMid0[1], pMid0[2], pOut1[0], pOut1[1], pOut1[2], pMid1[0], pMid1[1], pMid1[2]
        );
      }
      const bowlGeo = new THREE.BufferGeometry();
      bowlGeo.setAttribute('position', new THREE.Float32BufferAttribute(bowlPos, 3));
      const bowlMat = createOcclusionMat(
        isGhost ? ghostTint : isSelected ? palette.bodyFillSelected : palette.bodyFillUpper,
        opacity,
        isGhost
      );
      bowlMat.side = THREE.DoubleSide;
      extrudeGroup.add(new THREE.Mesh(bowlGeo, bowlMat));

      // Dish concentric rings + radial structural ribs
      for (let i = 0; i < dishSegs; i++) {
        const a0 = (i / dishSegs) * Math.PI * 2;
        const a1 = ((i + 1) / dishSegs) * Math.PI * 2;
        const o0 = dishPt(rOuter, a0);
        const o1 = dishPt(rOuter, a1);
        const m0 = dishPt(rMid, a0);
        const m1 = dishPt(rMid, a1);
        const h0 = dishPt(rHub, a0);
        const h1 = dishPt(rHub, a1);
        // Outer parabolic rim in bold primary ink
        pushSeg(primaryPts, o0[0], o0[2], o1[0], o1[2], o0[1], o1[1]);
        // Mid & hub structural rings in refined detail ink
        pushSeg(detailPts, m0[0], m0[2], m1[0], m1[2], m0[1], m1[1]);
        pushSeg(detailPts, h0[0], h0[2], h1[0], h1[2], h0[1], h1[1]);
        // Radial structural ribs every 2nd segment (10 clean ribs)
        if (i % 2 === 0) {
          pushSeg(detailPts, h0[0], h0[2], o0[0], o0[2], h0[1], o0[1]);
        }
      }

      // 4. Prominent central forward receiver feed mast + 4-leg tripod pointing straight out along +dir (+X/+22 deg)
      const feedBase = dishPt(0, 0, 0);
      const feedTip = dishPt(0, 0, 12.2);
      pushSeg(primaryPts, feedBase[0], feedBase[2], feedTip[0], feedTip[2], feedBase[1], feedTip[1]);
      // Receiver feed emitter collar ring at tip
      for (let i = 0; i < 8; i++) {
        const a0 = (i / 8) * Math.PI * 2;
        const a1 = ((i + 1) / 8) * Math.PI * 2;
        const f0 = dishPt(1.05, a0, 11.4);
        const f1 = dishPt(1.05, a1, 11.4);
        pushSeg(primaryPts, f0[0], f0[2], f1[0], f1[2], f0[1], f1[1]);
      }
      for (let i = 0; i < 4; i++) {
        const a = Math.PI / 4 + (i * Math.PI) / 2;
        const legBase = dishPt(rMid, a);
        pushSeg(detailPts, legBase[0], legBase[2], feedTip[0], feedTip[2], legBase[1], feedTip[1]);
      }
      break;
    }

    case 'BPO_ShipyardCore':
    case 'BPO_ShipyardCore_02':
    case 'BPO_ShipyardSide': {
      // Verified Build 26885430 SM2_ShipyardCore_01/02 & Side_01 (Z in [-4.85..+11.15]):
      // Modular pressurized drydock observation gallery (X in [-hw..-hw+9.0])
      // + tall vertical overhead & underslung laser-projector portal H-frame gantry beams (Y in [-4.85..+11.15])
      // + central stepped forward docking probe on Core 1 (+8m) and Core 2 (+8m centered, real length 24m).
      // Unified single-accent dual-ink palette (NO foreign cyan glass color clash!)
      const isBig = def.id === 'BPO_ShipyardCore_02';
      const isSide = def.id === 'BPO_ShipyardSide';
      const topY = 11.15;
      const botY = -4.85;
      roofHeight = topY + 0.2;

      // Gallery wall spans X in [-hw .. -hw + 9.0] (i.e. [-8..+1] for 1x1, [-16..-7] for 2x2)
      const galMinX = -hw;
      const galMaxX = -hw + 9.0;
      const galCx = (galMinX + galMaxX) / 2;
      addChamferPrism(extrudeGroup, 4.45, hd - 0.15, -1.6, 4.0, 0.45, fillBase, primaryPts, detailPts, {
        cx: galCx,
      });

      // Panoramic observation window framing along +X face of drydock gallery (clean detailPts mullions)
      const glassX = galMaxX + 0.04;
      const glassSpans: Array<[number, number]> = isSide
        ? [[-hd + 0.6, hd - 0.6]]
        : [
            [-hd + 0.6, -3.55],
            [3.55, hd - 0.6],
          ];
      for (const [z0, z1] of glassSpans) {
        pushSeg(detailPts, glassX, z0, glassX, z1, 3.25, 3.25);
        pushSeg(detailPts, glassX, z0, glassX, z1, -0.55, -0.55);
        pushSeg(detailPts, glassX, z0, glassX, z0, -0.55, 3.25);
        pushSeg(detailPts, glassX, z1, glassX, z1, -0.55, 3.25);
        const span = z1 - z0;
        const step = span > 8 ? 3.2 : 2.2;
        for (let gz = z0 + step; gz < z1 - 0.6; gz += step) {
          pushSeg(detailPts, glassX, gz, glassX, gz, -0.55, 3.25);
        }
      }

      // Vertical overhead (+4..+11.15) & underslung (-4.85..-1.6) laser-projector gantry pylons
      const pylonX = galMaxX - 2.2;
      const pylonZs = isBig ? [-13.2, -5.8, 5.8, 13.2] : [-5.6, 5.6];
      for (const pz of pylonZs) {
        // Upper gantry mast + top laser projector head
        addRectBlock(extrudeGroup, pylonX, pz, 0.9, 1.05, 4.0, topY - 1.55, fillUpper, primaryPts, detailPts, true);
        addChamferPrism(extrudeGroup, 1.4, 1.4, topY - 1.55, topY, 0.25, fillBase, primaryPts, detailPts, {
          cx: pylonX,
          cz: pz,
        });
        // Rear structural brace gusset
        pushSeg(primaryPts, pylonX - 0.9, pz, galMinX + 0.6, pz, topY - 2.1, 4.0);
        pushSeg(detailPts, pylonX - 0.9, pz - 0.8, galMinX + 0.6, pz - 0.8, topY - 2.8, 4.0);
        pushSeg(detailPts, pylonX - 0.9, pz + 0.8, galMinX + 0.6, pz + 0.8, topY - 2.8, 4.0);

        // Lower underslung keel pylon + bottom projector head
        addRectBlock(extrudeGroup, pylonX, pz, 0.9, 1.05, botY + 1.45, -1.6, fillUpper, primaryPts, detailPts, true);
        addChamferPrism(extrudeGroup, 1.4, 1.4, botY, botY + 1.45, 0.25, fillBase, primaryPts, detailPts, {
          cx: pylonX,
          cz: pz,
        });
      }

      // Authentic horizontal top & bottom portal gantry crossbeams spanning between pylons (H-frame drydock gantry!)
      const beamHalfZ = pylonZs[pylonZs.length - 1] - 1.1;
      addRectBlock(extrudeGroup, pylonX, 0, 0.72, beamHalfZ, topY - 1.35, topY - 0.2, fillUpper, primaryPts, detailPts);
      addRectBlock(extrudeGroup, pylonX, 0, 0.72, beamHalfZ, botY + 0.2, botY + 1.3, fillUpper, primaryPts, detailPts);

      // Central stepped forward docking probe (Core 1: X in [-1.5..+8]; Core 2: X in [-9.5..+8], real length 24m)
      if (!isSide) {
        const probeStartX = galMaxX - 1.5;
        const probeEndX = isBig ? 8.0 : hw;
        const probeBodyEndX = probeEndX - 0.7;
        const probeHalfX = (probeBodyEndX - probeStartX) / 2;
        const probeCx = (probeStartX + probeBodyEndX) / 2;
        addChamferPrism(extrudeGroup, probeHalfX, 2.95, -2.1, 3.9, 0.6, fillUpper, primaryPts, detailPts, {
          cx: probeCx,
        });
        addRectBlock(extrudeGroup, probeCx, 0, probeHalfX - 0.3, 1.05, 3.9, 4.4, fillBase, primaryPts, detailPts);
        addChamferPrism(extrudeGroup, 0.35, 2.55, -1.6, 3.4, 0.55, fillBase, primaryPts, detailPts, {
          cx: probeEndX - 0.35,
        });
      }
      break;
    }

    default: {
      roofHeight = 3.2;
      addWestNeck(2.6, 2.8, 2.0);
      addChamferPrism(extrudeGroup, hw * 0.58, hd * 0.58, 0, roofHeight, 1.0, fillBase, primaryPts, detailPts);
      break;
    }
  }

  if (primaryPts.length > 0) {
    extrudeGroup.add(
      buildLineSegments(
        primaryPts,
        primaryColor,
        isGhost ? opacity * 0.94 : opacity,
        isSelected ? 1.55 : 1.28,
        'primary'
      )
    );
  }
  if (detailPts.length > 0) {
    extrudeGroup.add(
      buildLineSegments(
        detailPts,
        isGhost ? ghostTint : isSelected ? palette.linePrimary : palette.lineDetail,
        isGhost ? opacity * 0.62 : opacity,
        0.85,
        'detail'
      )
    );
  }

  root.add(extrudeGroup);
  return { root, extrudeGroup, roofHeight };
}

/**
 * Verified Build 26885430 architectural 3D/2D structure for BPO_Dock_2 (Industrial Dock 3x2, pakX in [-16..+32]).
 * Centered local space (`localX = pakX - 8`): X in [-24, +24], Z in [-16, +16].
 * Faithful to in-game BPO_Dock_2.png silhouette:
 * - West 1x2 indoor factory bay: X in [-24, -8] (handled by slab + buildable floor surface)
 * - Flush integrated 45-degree chamfered panoramic front bulkhead nose: X in [-8, +0.9], Z in [-15.85, +15.85], Y in [-0.45, +4.45]
 * - Single sleek continuous octagonal freighter docking boom: X in [+0.9, +24.0], halfZ = 2.65m, dorsal guide spine & front airlock collar
 * - Zero visual clutter: berth clearance dashed outline shown ONLY when selected or ghost-placing!
 */
export function buildIndustrialDockGantryArt(
  mod: PlacedModule,
  def: StationModuleDef,
  baseY: number,
  opacity: number,
  isSelected: boolean,
  palette: CadThemePalette = CAD_THEMES['platinum-gold'],
  ghostTint?: number
): MachineLineArtResult {
  const root = new THREE.Group();
  const [cx, cz] = getModuleCenterM(mod, def);
  const isGhost = ghostTint !== undefined;

  const extrudeGroup = new THREE.Group();
  extrudeGroup.position.set(cx, baseY, cz);
  extrudeGroup.rotation.y = -mod.rotation * (Math.PI / 2);

  const fillBase = createOcclusionMat(
    isGhost ? ghostTint : isSelected ? palette.bodyFillSelected : palette.bodyFill,
    opacity,
    isGhost
  );
  const fillUpper = createOcclusionMat(
    isGhost ? ghostTint : isSelected ? palette.bodyFillSelected : palette.bodyFillUpper,
    opacity,
    isGhost
  );

  const primaryPts: number[] = [];
  const detailPts: number[] = [];
  const dashedPts: number[] = [];
  const roofHeight = 4.55;

  // 1. Flush integrated chamfered panoramic front bulkhead nose (localX in [-8.0..+0.85], Z in [-15.85..+15.85])
  // Smooth 45-degree beveled front corners matching in-game BPO_Dock_2's unified wide body (NO detached tall boxy ears!)
  const noseLoop: Array<[number, number]> = [
    [-8.0, -15.85],
    [-3.15, -15.85],
    [0.85, -12.35],
    [0.85, 12.35],
    [-3.15, 15.85],
    [-8.0, 15.85],
  ];
  addCustomPolygonPrism(extrudeGroup, noseLoop, -0.45, 4.35, fillBase, primaryPts, detailPts);

  // Subtle recessed panoramic corner window framing along the left & right front bays (clean detailPts mullions, zero color clash)
  for (const sz of [-1, 1]) {
    const yLo = 0.65;
    const yHi = 3.55;
    const fx = 0.88;
    const zIn = sz * 4.35;
    const zMid = sz * 12.25;
    const zOut = sz * 15.75;
    const xOut = -3.1;
    // Front panoramic glass frame + 45-deg corner wrap
    pushSeg(detailPts, fx, zIn, fx, zMid, yHi, yHi);
    pushSeg(detailPts, fx, zIn, fx, zMid, yLo, yLo);
    pushSeg(detailPts, fx, zMid, xOut, zOut, yHi, yHi);
    pushSeg(detailPts, fx, zMid, xOut, zOut, yLo, yLo);
    pushSeg(detailPts, fx, zIn, fx, zIn, yLo, yHi);
    pushSeg(detailPts, fx, zMid, fx, zMid, yLo, yHi);
    pushSeg(detailPts, xOut, zOut, xOut, zOut, yLo, yHi);
    pushSeg(detailPts, fx, sz * 8.3, fx, sz * 8.3, yLo, yHi);
  }

  // Sleek central bridge shoulder fairing joining bulkhead to the docking boom (localX in [-2.6..+1.35])
  addChamferPrism(extrudeGroup, 1.98, 4.05, -0.75, 4.55, 0.7, fillUpper, primaryPts, detailPts, { cx: -0.62 });

  // 2. Single sleek continuous octagonal-beveled industrial freighter docking boom (localX in [+1.35..+23.25])
  const boomStart = 1.35;
  const boomEnd = 23.25;
  const boomCx = (boomStart + boomEnd) / 2;
  const boomHx = (boomEnd - boomStart) / 2;
  addChamferPrism(extrudeGroup, boomHx, 2.65, -1.45, 3.35, 0.55, fillUpper, primaryPts, detailPts, { cx: boomCx });

  // Integrated slender central dorsal guide rail & front latch cap (authentic BPO_Dock_2.png spine silhouette)
  addRectBlock(extrudeGroup, 11.4, 0, 9.8, 0.82, 3.35, 3.92, fillBase, primaryPts, detailPts);
  addChamferPrism(extrudeGroup, 1.55, 1.02, 3.35, 4.22, 0.25, fillBase, primaryPts, detailPts, { cx: 20.4 });
  addRectBlock(extrudeGroup, 12.2, 0, 9.6, 0.85, -1.8, -1.45, fillBase, primaryPts, detailPts);

  // Clean front beveled airlock docking collar at +24m (+23.25..+24.0)
  addChamferPrism(extrudeGroup, 0.38, 2.35, -1.15, 3.05, 0.5, fillBase, primaryPts, detailPts, { cx: 23.62 });
  // Compact recessed airlock gate outline on front tip face
  pushSeg(detailPts, 24.02, -1.05, 24.02, 1.05, 2.15, 2.15);
  pushSeg(detailPts, 24.02, -1.05, 24.02, 1.05, -0.25, -0.25);
  pushSeg(detailPts, 24.02, -1.05, 24.02, -1.05, -0.25, 2.15);
  pushSeg(detailPts, 24.02, 1.05, 24.02, 1.05, -0.25, 2.15);

  // Subtle fuselage bulkhead rib seams along the docking boom
  for (const rx of [6.2, 11.8, 17.4]) {
    pushSeg(detailPts, rx, -2.65, rx, -2.65, -1.45, 3.35);
    pushSeg(detailPts, rx, 2.65, rx, 2.65, -1.45, 3.35);
  }

  // 3. Restrained berth clearance dashed envelope shown ONLY when selected or ghost-placing (clean overview!)
  if (isSelected || isGhost) {
    pushSeg(dashedPts, 1.0, -15.85, 23.85, -15.85, 0.08, 0.08);
    pushSeg(dashedPts, 23.85, -15.85, 23.85, 15.85, 0.08, 0.08);
    pushSeg(dashedPts, 23.85, 15.85, 1.0, 15.85, 0.08, 0.08);
  }

  const primaryColor = isGhost ? ghostTint : isSelected ? palette.lineSelected : palette.linePrimary;
  if (primaryPts.length > 0) {
    extrudeGroup.add(
      buildLineSegments(primaryPts, primaryColor, isGhost ? opacity * 0.94 : opacity, isSelected ? 1.55 : 1.28, 'primary')
    );
  }
  if (detailPts.length > 0) {
    extrudeGroup.add(
      buildLineSegments(
        detailPts,
        isGhost ? ghostTint : isSelected ? palette.linePrimary : palette.lineDetail,
        isGhost ? opacity * 0.65 : opacity,
        0.9,
        'detail'
      )
    );
  }
  if (dashedPts.length > 0) {
    extrudeGroup.add(
      createCrispLineSegments(dashedPts, {
        color: isGhost ? ghostTint : isSelected ? palette.lineSelected : palette.lineDetail,
        opacity: isGhost ? opacity * 0.45 : opacity * 0.72,
        widthPx: 0.95,
        dashed: true,
        dashSize: 1.2,
        gapSize: 0.85,
        lodTier: 'detail',
      })
    );
  }

  root.add(extrudeGroup);
  return { root, extrudeGroup, roofHeight };
}

export { buildShipModuleArt } from './ship-line-art';
