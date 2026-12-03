import { getBuildableDef, getModuleDef } from './catalog';
import {
  getBuildingSpatialIndex,
  getBuildingWorldPorts,
  getModuleCenterM,
  getModuleWorldDockPorts,
  normalizeRotation,
  packCellKey,
  rotateVec2,
  rotationToDelta,
} from './geometry';
import type { Lang } from './i18n';
import type { BlueprintDocument, BuildableDef, CardinalSide, PlacedBuilding, PlacedModule, Rotation } from './types';

/* ===================== Canonical Belt Node Topology Types ===================== */

export const BELT_IN_BACK = 1; // bit 0: incoming from behind (local -X)
export const BELT_IN_LEFT = 2; // bit 1: incoming from left side (local -Z when facing +X)
export const BELT_IN_RIGHT = 4; // bit 2: incoming from right side (local +Z when facing +X)

export type BeltInMask = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

/**
 * 1:1 mirror of native MainSequence C++ `EConveyorRotation` (Build 26885430):
 *   0 STRAIGHT, 1 TURN_LEFT, 2 TURN_RIGHT, 3 MERGE_LEFT, 4 MERGE_RIGHT, 5 MERGE_SIDES, 6 MERGE_ALL
 */
export type BeltShape =
  | 'straight'
  | 'turn-left'
  | 'turn-right'
  | 'merge-left'
  | 'merge-right'
  | 'merge-sides'
  | 'merge-all';

export type BeltSourceKind =
  | 'belt'
  | 'underground-out'
  | 'splitter'
  | 'balancer'
  | 'machine'
  | 'container'
  | 'elevator'
  | 'dock'
  | 'observatory';

export type BeltTargetKind =
  | 'none'
  | 'belt'
  | 'underground-in'
  | 'splitter'
  | 'balancer'
  | 'machine'
  | 'container'
  | 'research'
  | 'reactor'
  | 'elevator'
  | 'dock'
  | 'observatory'
  | 'head-on-belt'
  | 'blocked';

export interface BeltSideConnection {
  side: 'back' | 'left' | 'right';
  /** World direction along which the upstream source pushes items INTO this belt cell */
  pushDir: Rotation;
  sourceKind: BeltSourceKind;
  sourceId: string;
  portIndex?: number;
}

export interface BeltNodeTopology {
  buildingId: string;
  floor: number;
  x: number;
  y: number;
  outDir: Rotation;
  inMask: BeltInMask;
  inCount: 0 | 1 | 2 | 3;
  shape: BeltShape;
  inputs: BeltSideConnection[];
  outTargetKind: BeltTargetKind;
  outTargetId?: string;
  outPortIndex?: number;
}

export interface ModulePortFeedEntry {
  kind: 'elevator' | 'dock' | 'observatory';
  moduleId: string;
  portIndex: number;
  portX: number;
  portY: number;
  adjX: number;
  adjY: number;
  /** World direction items exit FROM this module port INTO `(adjX, adjY)` */
  outDir: Rotation;
  /** True when the port can push items out into `(adjX, adjY)` (false for dock `mode === 'load'`) */
  canOutput: boolean;
  /** True when the port can accept items from `(adjX, adjY)` (false for dock `mode === 'unload'`) */
  canInput: boolean;
}

export interface FloorModulePortIndex {
  /** Keyed by `packCellKey(adjX, adjY)` -> module ports bordering that buildable floor cell */
  byAdjCell: Map<number, ModulePortFeedEntry[]>;
  /** Keyed by `packCellKey(portX, portY)` -> module ports located at that wall/shaft cell */
  byPortCell: Map<number, ModulePortFeedEntry[]>;
}

export interface BeltTopologyIndex {
  getFloorModulePorts(floor: number): FloorModulePortIndex;
  getBelt(beltId: string): BeltNodeTopology | undefined;
  getBeltForBuilding(b: PlacedBuilding): BeltNodeTopology;
  getFloorBelts(floor: number): Map<string, BeltNodeTopology>;
}

/* ===================== Constants & Pure Shape Mapping ===================== */

const DIR_DX = [1, 0, -1, 0] as const;
const DIR_DY = [0, 1, 0, -1] as const;
const SIDE_TO_ROT: Record<CardinalSide, Rotation> = { E: 0, S: 1, W: 2, N: 3 };

export function oppositeRot(r: Rotation): Rotation {
  return ((r + 2) % 4) as Rotation;
}

/** Map 3-bit input mask to the exact native C++ `EConveyorRotation` belt shape. */
export function beltInMaskToShape(inMask: BeltInMask): BeltShape {
  switch (inMask) {
    case 2:
      return 'turn-left';
    case 4:
      return 'turn-right';
    case 3:
      return 'merge-left';
    case 5:
      return 'merge-right';
    case 6:
      return 'merge-sides';
    case 7:
      return 'merge-all';
    case 0:
    case 1:
    default:
      return 'straight';
  }
}

/** Count incoming active edges (0..3) encoded in a `BeltInMask`. */
export function countBeltInputs(inMask: BeltInMask): 0 | 1 | 2 | 3 {
  let c = 0;
  if (inMask & BELT_IN_BACK) c++;
  if (inMask & BELT_IN_LEFT) c++;
  if (inMask & BELT_IN_RIGHT) c++;
  return c as 0 | 1 | 2 | 3;
}

/**
 * Legacy single-turn projection (`-1` left, `0` straight/merge, `+1` right)
 * retained for compatibility where a scalar turn hint is needed.
 */
export function beltInMaskToLocalTurn(inMask: BeltInMask): -1 | 0 | 1 {
  if (inMask === BELT_IN_LEFT) return -1;
  if (inMask === BELT_IN_RIGHT) return 1;
  return 0;
}

export function getBeltShapeLabel(shape: BeltShape, lang: Lang = 'zh'): string {
  const en = lang === 'en';
  switch (shape) {
    case 'straight':
      return en ? 'Straight' : '直行';
    case 'turn-left':
      return en ? 'Left Turn' : '左弯';
    case 'turn-right':
      return en ? 'Right Turn' : '右弯';
    case 'merge-left':
      return en ? 'T-Merge (L)' : 'T字左并';
    case 'merge-right':
      return en ? 'T-Merge (R)' : 'T字右并';
    case 'merge-sides':
      return en ? 'Side Merge (L+R)' : '双侧汇流';
    case 'merge-all':
      return en ? '3-Way Merge' : '三面汇流';
  }
}

export function formatBeltTopologySummary(topo: BeltNodeTopology, lang: Lang = 'zh'): string {
  const en = lang === 'en';
  const dirs = en ? ['E', 'S', 'W', 'N'] : ['东', '南', '西', '北'];
  const sideNames: string[] = [];
  if (topo.inMask & BELT_IN_BACK) sideNames.push(en ? 'B' : '后');
  if (topo.inMask & BELT_IN_LEFT) sideNames.push(en ? 'L' : '左');
  if (topo.inMask & BELT_IN_RIGHT) sideNames.push(en ? 'R' : '右');
  const inDesc =
    topo.inCount === 0
      ? en
        ? '0-in'
        : '0入'
      : en
        ? `${topo.inCount}-in(${sideNames.join('+')})`
        : `${topo.inCount}入(${sideNames.join('+')})`;
  return `${getBeltShapeLabel(topo.shape, lang)} · ${inDesc} → ${dirs[topo.outDir]}`;
}

/* ===================== Unified Module Port Primitives ===================== */

/**
 * Single source of truth for elevator port local outward flow direction (Build 26639889 verified):
 * - 1×1 `BPO_ElevatorBlock_03`: 8 wall ports sit on doorway corridor side walls facing INWARD into the walkway.
 * - 2×2 `BPO_ElevatorBlock_02A`: 24 shaft ports sit on the central shaft perimeter (±8.5) facing OUTWARD into the ring floor.
 */
export function inferElevatorPortLocalOutDir(modType: string, lx: number, ly: number): Rotation {
  if (modType === 'BPO_ElevatorBlock_03') {
    if (Math.abs(ly) > Math.abs(lx)) return lx > 0 ? 2 : 0;
    return ly > 0 ? 3 : 1;
  }
  if (Math.abs(lx) >= Math.abs(ly)) return lx < 0 ? 2 : 0;
  return ly < 0 ? 3 : 1;
}

const OBSERVATORY_LOCAL_PORTS: ReadonlyArray<readonly [number, number]> = [
  [-16.5, -0.5],
  [-16.5, 0.5],
];

function buildFloorModulePortIndex(modules: readonly PlacedModule[], floor: number): FloorModulePortIndex {
  const byAdjCell = new Map<number, ModulePortFeedEntry[]>();
  const byPortCell = new Map<number, ModulePortFeedEntry[]>();

  const pushEntry = (entry: ModulePortFeedEntry) => {
    const ak = packCellKey(entry.adjX, entry.adjY);
    const aList = byAdjCell.get(ak);
    if (aList) aList.push(entry);
    else byAdjCell.set(ak, [entry]);

    const pk = packCellKey(entry.portX, entry.portY);
    const pList = byPortCell.get(pk);
    if (pList) pList.push(entry);
    else byPortCell.set(pk, [entry]);
  };

  for (let i = 0; i < modules.length; i++) {
    const mod = modules[i];
    const mdef = getModuleDef(mod.type);
    if (!mdef) continue;

    // 1. Elevator ports on this floor (both 1×1 BPO_ElevatorBlock_03 and 2×2 BPO_ElevatorBlock_02A)
    let hasElev = false;
    for (let fi = 0; fi < mdef.floors.length; fi++) {
      const fl = mdef.floors[fi];
      if (fl.elevatorPorts && fl.elevatorPorts.length > 0 && mod.floor + fl.floorOffset === floor) {
        hasElev = true;
        break;
      }
    }
    if (hasElev) {
      const [cx, cy] = getModuleCenterM(mod, mdef);
      for (let fi = 0; fi < mdef.floors.length; fi++) {
        const fl = mdef.floors[fi];
        if (!fl.elevatorPorts || fl.elevatorPorts.length === 0) continue;
        if (mod.floor + fl.floorOffset !== floor) continue;
        for (let pi = 0; pi < fl.elevatorPorts.length; pi++) {
          const ep = fl.elevatorPorts[pi];
          // Convert integer cell-corner coords (1x1 elevator catalog) to cell centers before rotating
          const localCenterX = Number.isInteger(ep.x) ? ep.x + 0.5 : ep.x;
          const localCenterY = Number.isInteger(ep.y) ? ep.y + 0.5 : ep.y;
          const localDir = inferElevatorPortLocalOutDir(mod.type, localCenterX, localCenterY);
          const outDir = normalizeRotation(localDir + mod.rotation);
          const [odx, ody] = rotationToDelta(outDir);
          const [rx, ry] = rotateVec2(localCenterX, localCenterY, mod.rotation);
          const portX = Math.floor(cx + rx);
          const portY = Math.floor(cy + ry);
          pushEntry({
            kind: 'elevator',
            moduleId: mod.id,
            portIndex: pi,
            portX,
            portY,
            adjX: portX + odx,
            adjY: portY + ody,
            outDir,
            canOutput: true,
            canInput: true,
          });
        }
      }
    }

    // 2. Freighter dock ports on this floor (respect explicit `mode: 'load' | 'unload'`)
    if (mod.floor === floor && (mod.type === 'BPO_Dock_2' || mod.type === 'BPO_Dock')) {
      const dps = getModuleWorldDockPorts(mod, mdef);
      for (let di = 0; di < dps.length; di++) {
        const dp = dps[di];
        pushEntry({
          kind: 'dock',
          moduleId: mod.id,
          portIndex: dp.portIndex,
          portX: dp.portX,
          portY: dp.portY,
          adjX: dp.adjX,
          adjY: dp.adjY,
          outDir: dp.outDir,
          canOutput: dp.mode !== 'load',
          canInput: dp.mode !== 'unload',
        });
      }
    }

    // 3. Deep Space Observatory built-in West-face bidirectional ports
    if (mod.floor === floor && mod.type === 'BPO_DeepSpaceObservatory') {
      const [cx, cy] = getModuleCenterM(mod, mdef);
      const outDir = normalizeRotation(2 + mod.rotation);
      const [odx, ody] = rotationToDelta(outDir);
      for (let pi = 0; pi < OBSERVATORY_LOCAL_PORTS.length; pi++) {
        const [lx, ly] = OBSERVATORY_LOCAL_PORTS[pi];
        const [rx, ry] = rotateVec2(lx, ly, mod.rotation);
        const adjX = Math.floor(cx + rx);
        const adjY = Math.floor(cy + ry);
        pushEntry({
          kind: 'observatory',
          moduleId: mod.id,
          portIndex: pi,
          portX: adjX - odx,
          portY: adjY - ody,
          adjX,
          adjY,
          outDir,
          canOutput: true,
          canInput: true,
        });
      }
    }
  }

  return { byAdjCell, byPortCell };
}

/* ===================== Unified Building Feed & Accept Primitives ===================== */

export interface BuildingFeedMatch {
  sourceKind: BeltSourceKind;
  sourceId: string;
  portIndex?: number;
}

/**
 * Authoritative single-source check: does placed building `nb` actively output logistics flow
 * into `(targetX, targetY)` along `pushDir`?
 *
 * Physical rules (MainSequence Build 26885430):
 * - `belt`: pushes straight forward along `nb.rotation`.
 * - `underground`: only `undergroundMode === 'out'` pushes forward along `nb.rotation`.
 * - `splitter` / `balancer`: enabled `out` ports push into their `outsideCell` along port side.
 * - `crafter` / `container`: enabled `bi` ports push into their `outsideCell` along port side;
 *   disabled ports (`disabledPorts`) NEVER output.
 * - `research` / `reactor`: ports are strictly `role === 'in'` and NEVER output.
 */
export function matchBuildingFeedingCell(
  nb: PlacedBuilding,
  targetX: number,
  targetY: number,
  pushDir: Rotation
): BuildingFeedMatch | null {
  const ndef = getBuildableDef(nb.type);
  if (!ndef) return null;
  if (ndef.kind === 'belt') {
    return nb.rotation === pushDir ? { sourceKind: 'belt', sourceId: nb.id } : null;
  }
  if (ndef.kind === 'underground') {
    return nb.undergroundMode === 'out' && nb.rotation === pushDir
      ? { sourceKind: 'underground-out', sourceId: nb.id }
      : null;
  }
  if (
    ndef.kind === 'splitter' ||
    ndef.kind === 'balancer' ||
    ndef.kind === 'crafter' ||
    ndef.kind === 'container'
  ) {
    const wps = getBuildingWorldPorts(nb, ndef);
    for (let i = 0; i < wps.length; i++) {
      const wp = wps[i];
      if (!wp.enabled || wp.port.role === 'in') continue;
      if (
        wp.outsideCellX === targetX &&
        wp.outsideCellY === targetY &&
        SIDE_TO_ROT[wp.side] === pushDir
      ) {
        const sourceKind: BeltSourceKind =
          ndef.kind === 'splitter'
            ? 'splitter'
            : ndef.kind === 'balancer'
              ? 'balancer'
              : ndef.kind === 'container'
                ? 'container'
                : 'machine';
        return { sourceKind, sourceId: nb.id, portIndex: wp.port.index };
      }
    }
  }
  return null;
}

export function doesBuildingFeedCell(
  nb: PlacedBuilding,
  targetX: number,
  targetY: number,
  pushDir: Rotation
): boolean {
  return matchBuildingFeedingCell(nb, targetX, targetY, pushDir) !== null;
}

/**
 * Determine what downstream target a belt at `(x, y)` pushing along `outDir` feeds into.
 */
function resolveBeltOutgoingTarget(
  x: number,
  y: number,
  outDir: Rotation,
  cellMap: Map<number, PlacedBuilding | PlacedBuilding[]> | undefined,
  modPorts: FloorModulePortIndex
): { outTargetKind: BeltTargetKind; outTargetId?: string; outPortIndex?: number } {
  const fx = x + DIR_DX[outDir];
  const fy = y + DIR_DY[outDir];
  const wantPortOutDir = oppositeRot(outDir);

  // 1. Module port at front cell (elevator / dock / observatory)
  const frontModPorts = modPorts.byPortCell.get(packCellKey(fx, fy));
  if (frontModPorts) {
    for (let i = 0; i < frontModPorts.length; i++) {
      const mp = frontModPorts[i];
      if (mp.outDir === wantPortOutDir && mp.canInput) {
        return { outTargetKind: mp.kind, outTargetId: mp.moduleId, outPortIndex: mp.portIndex };
      }
    }
  }

  // 2. Building at front cell
  const hit = cellMap?.get(packCellKey(fx, fy));
  if (!hit) return { outTargetKind: 'none' };

  const candidates = Array.isArray(hit) ? hit : [hit];
  for (let i = 0; i < candidates.length; i++) {
    const nb = candidates[i];
    const ndef = getBuildableDef(nb.type);
    if (!ndef) continue;
    if (ndef.kind === 'belt') {
      if (nb.rotation === wantPortOutDir) {
        return { outTargetKind: 'head-on-belt', outTargetId: nb.id };
      }
      return { outTargetKind: 'belt', outTargetId: nb.id };
    }
    if (ndef.kind === 'underground') {
      if (nb.undergroundMode === 'in' && nb.rotation === outDir) {
        return { outTargetKind: 'underground-in', outTargetId: nb.id };
      }
      return { outTargetKind: 'blocked', outTargetId: nb.id };
    }
    if (ndef.kind === 'splitter') {
      if (nb.rotation === outDir) {
        return { outTargetKind: 'splitter', outTargetId: nb.id, outPortIndex: 0 };
      }
      return { outTargetKind: 'blocked', outTargetId: nb.id };
    }
    if (ndef.kind === 'balancer') {
      if (nb.rotation === outDir) {
        const wps = getBuildingWorldPorts(nb, ndef);
        for (let pi = 0; pi < wps.length; pi++) {
          const wp = wps[pi];
          if (wp.port.role === 'in' && wp.outsideCellX === x && wp.outsideCellY === y) {
            return { outTargetKind: 'balancer', outTargetId: nb.id, outPortIndex: wp.port.index };
          }
        }
        return { outTargetKind: 'balancer', outTargetId: nb.id, outPortIndex: 0 };
      }
      return { outTargetKind: 'blocked', outTargetId: nb.id };
    }
    if (ndef.kind === 'crafter' || ndef.kind === 'container' || ndef.kind === 'research' || ndef.kind === 'reactor') {
      // Real-game rule: disabling a machine/container port only blocks OUTPUT, never INPUT.
      const wps = getBuildingWorldPorts(nb, ndef);
      for (let pi = 0; pi < wps.length; pi++) {
        const wp = wps[pi];
        if (wp.port.role === 'out') continue;
        if (wp.outsideCellX === x && wp.outsideCellY === y && SIDE_TO_ROT[wp.side] === wantPortOutDir) {
          const kind: BeltTargetKind =
            ndef.kind === 'crafter'
              ? 'machine'
              : ndef.kind === 'container'
                ? 'container'
                : ndef.kind === 'research'
                  ? 'research'
                  : 'reactor';
          return { outTargetKind: kind, outTargetId: nb.id, outPortIndex: wp.port.index };
        }
      }
      return { outTargetKind: 'blocked', outTargetId: nb.id };
    }
  }
  return { outTargetKind: 'blocked' };
}

function findSourceFeedingCell(
  targetX: number,
  targetY: number,
  pushDir: Rotation,
  cellMap: Map<number, PlacedBuilding | PlacedBuilding[]> | undefined,
  modPorts: FloorModulePortIndex
): BuildingFeedMatch | null {
  // 1. Check module ports bordering (targetX, targetY)
  const adjMods = modPorts.byAdjCell.get(packCellKey(targetX, targetY));
  if (adjMods) {
    for (let i = 0; i < adjMods.length; i++) {
      const mp = adjMods[i];
      if (mp.canOutput && mp.outDir === pushDir) {
        return { sourceKind: mp.kind, sourceId: mp.moduleId, portIndex: mp.portIndex };
      }
    }
  }

  // 2. Check neighbor building at `(targetX - dx, targetY - dy)`
  if (!cellMap) return null;
  const nx = targetX - DIR_DX[pushDir];
  const ny = targetY - DIR_DY[pushDir];
  const hit = cellMap.get(packCellKey(nx, ny));
  if (!hit) return null;
  if (Array.isArray(hit)) {
    for (let i = 0; i < hit.length; i++) {
      const m = matchBuildingFeedingCell(hit[i], targetX, targetY, pushDir);
      if (m) return m;
    }
    return null;
  }
  return matchBuildingFeedingCell(hit, targetX, targetY, pushDir);
}

/** Compute the complete explicit `BeltNodeTopology` for one belt node. */
function computeBeltNodeTopologyInternal(
  b: PlacedBuilding,
  cellMap: Map<number, PlacedBuilding | PlacedBuilding[]> | undefined,
  modPorts: FloorModulePortIndex
): BeltNodeTopology {
  const outDir = normalizeRotation(b.rotation);
  const inputs: BeltSideConnection[] = [];
  let mask = 0;

  // Back: source pushes along `outDir`
  const backSrc = findSourceFeedingCell(b.x, b.y, outDir, cellMap, modPorts);
  if (backSrc) {
    mask |= BELT_IN_BACK;
    inputs.push({ side: 'back', pushDir: outDir, ...backSrc });
  }

  // Left (local -Z when facing +X): source sits at (outDir+3)%4 side and pushes along (outDir+1)%4
  const fromLeftPushDir = ((outDir + 1) % 4) as Rotation;
  const leftSrc = findSourceFeedingCell(b.x, b.y, fromLeftPushDir, cellMap, modPorts);
  if (leftSrc) {
    mask |= BELT_IN_LEFT;
    inputs.push({ side: 'left', pushDir: fromLeftPushDir, ...leftSrc });
  }

  // Right (local +Z when facing +X): source sits at (outDir+1)%4 side and pushes along (outDir+3)%4
  const fromRightPushDir = ((outDir + 3) % 4) as Rotation;
  const rightSrc = findSourceFeedingCell(b.x, b.y, fromRightPushDir, cellMap, modPorts);
  if (rightSrc) {
    mask |= BELT_IN_RIGHT;
    inputs.push({ side: 'right', pushDir: fromRightPushDir, ...rightSrc });
  }

  const inMask = mask as BeltInMask;
  const outgoing = resolveBeltOutgoingTarget(b.x, b.y, outDir, cellMap, modPorts);

  return {
    buildingId: b.id,
    floor: b.floor,
    x: b.x,
    y: b.y,
    outDir,
    inMask,
    inCount: countBeltInputs(inMask),
    shape: beltInMaskToShape(inMask),
    inputs,
    ...outgoing,
  };
}

/* ===================== Dual-Key WeakMap Document Cache ===================== */

const topologyCache = new WeakMap<PlacedModule[], WeakMap<PlacedBuilding[], BeltTopologyIndex>>();

/**
 * Lazily-built, per-floor cached Belt Topology Index keyed on `(doc.modules, doc.buildings)` identity.
 * Single source of truth for belt input masks, native 7-shape `EConveyorRotation`, outgoing targets,
 * and floor module ports (1×1 & 2×2 elevators, freighter docks respecting `load`/`unload`, observatories).
 */
export function getBeltTopologyIndex(doc: BlueprintDocument): BeltTopologyIndex {
  let byBuildings = topologyCache.get(doc.modules);
  if (!byBuildings) {
    byBuildings = new WeakMap();
    topologyCache.set(doc.modules, byBuildings);
  }
  const cached = byBuildings.get(doc.buildings);
  if (cached) return cached;

  const bIdx = getBuildingSpatialIndex(doc.buildings);
  const floorModPortsCache = new Map<number, FloorModulePortIndex>();
  const floorBeltsCache = new Map<number, Map<string, BeltNodeTopology>>();

  const getFloorModulePorts = (floor: number): FloorModulePortIndex => {
    let mp = floorModPortsCache.get(floor);
    if (!mp) {
      mp = buildFloorModulePortIndex(doc.modules, floor);
      floorModPortsCache.set(floor, mp);
    }
    return mp;
  };

  const getFloorBelts = (floor: number): Map<string, BeltNodeTopology> => {
    let map = floorBeltsCache.get(floor);
    if (map) return map;
    map = new Map<string, BeltNodeTopology>();
    const floorBlds = bIdx.buildingsByFloor.get(floor);
    if (floorBlds && floorBlds.length > 0) {
      const cellMap = bIdx.buildingCellByFloor.get(floor);
      const modPorts = getFloorModulePorts(floor);
      for (let i = 0; i < floorBlds.length; i++) {
        const b = floorBlds[i];
        const def = getBuildableDef(b.type);
        if (def?.kind !== 'belt') continue;
        map.set(b.id, computeBeltNodeTopologyInternal(b, cellMap, modPorts));
      }
    }
    floorBeltsCache.set(floor, map);
    return map;
  };

  const getBeltForBuilding = (b: PlacedBuilding): BeltNodeTopology => {
    const floorMap = getFloorBelts(b.floor);
    const hit = floorMap.get(b.id);
    if (hit) return hit;
    const cellMap = bIdx.buildingCellByFloor.get(b.floor);
    const modPorts = getFloorModulePorts(b.floor);
    return computeBeltNodeTopologyInternal(b, cellMap, modPorts);
  };

  const getBelt = (beltId: string): BeltNodeTopology | undefined => {
    const b = bIdx.buildingById.get(beltId);
    if (!b) return undefined;
    const def = getBuildableDef(b.type);
    if (def?.kind !== 'belt') return undefined;
    return getBeltForBuilding(b);
  };

  const index: BeltTopologyIndex = {
    getFloorModulePorts,
    getBelt,
    getBeltForBuilding,
    getFloorBelts,
  };
  byBuildings.set(doc.buildings, index);
  return index;
}

/** Convenience O(1) cached lookup for a placed belt's explicit topology attributes. */
export function getBeltNodeTopology(doc: BlueprintDocument, b: PlacedBuilding): BeltNodeTopology {
  return getBeltTopologyIndex(doc).getBeltForBuilding(b);
}

/**
 * Query all upstream sources actively feeding into a floor cell `(x, y)` from any of the 4 cardinal sides.
 * Returns each upstream push direction (`pushDir`) along with its source metadata.
 * Useful for smart player belt routing (inferring initial corner axis from machine/splitter/belt outlets).
 */
export function getCellUpstreamFeedDirs(
  doc: BlueprintDocument,
  floor: number,
  x: number,
  y: number
): Array<{ pushDir: Rotation } & BuildingFeedMatch> {
  const bIdx = getBuildingSpatialIndex(doc.buildings);
  const cellMap = bIdx.buildingCellByFloor.get(floor);
  const modPorts = getBeltTopologyIndex(doc).getFloorModulePorts(floor);
  const out: Array<{ pushDir: Rotation } & BuildingFeedMatch> = [];
  for (let dir = 0 as Rotation; dir < 4; dir = (dir + 1) as Rotation) {
    const src = findSourceFeedingCell(x, y, dir, cellMap, modPorts);
    if (src) out.push({ pushDir: dir, ...src });
  }
  return out;
}

/* ===================== Live Preview Overlay Topology ===================== */

export interface PreviewOverlaySegment {
  x: number;
  y: number;
  rotation: Rotation;
  kind?: 'belt' | 'underground-in' | 'underground-out';
}

/**
 * Compute exact `BeltInMask` for a candidate preview belt tile at `(x, y, rotation)` when an uncommitted
 * `overlayByCell` (e.g. active belt routing preview) is temporarily overlaid on top of `doc`.
 */
export function computePreviewBeltInMask(
  doc: BlueprintDocument,
  floor: number,
  x: number,
  y: number,
  rotation: Rotation,
  overlayByCell: ReadonlyMap<number, PreviewOverlaySegment>
): BeltInMask {
  const bIdx = getBuildingSpatialIndex(doc.buildings);
  const cellMap = bIdx.buildingCellByFloor.get(floor);
  const modPorts = getBeltTopologyIndex(doc).getFloorModulePorts(floor);
  const outDir = normalizeRotation(rotation);

  const isFedAlong = (pushDir: Rotation): boolean => {
    const nx = x - DIR_DX[pushDir];
    const ny = y - DIR_DY[pushDir];
    const ov = overlayByCell.get(packCellKey(nx, ny));
    if (ov) {
      if (ov.kind === 'underground-in') return false;
      return normalizeRotation(ov.rotation) === pushDir;
    }
    return findSourceFeedingCell(x, y, pushDir, cellMap, modPorts) !== null;
  };

  let mask = 0;
  if (isFedAlong(outDir)) mask |= BELT_IN_BACK;
  if (isFedAlong(((outDir + 1) % 4) as Rotation)) mask |= BELT_IN_LEFT;
  if (isFedAlong(((outDir + 3) % 4) as Rotation)) mask |= BELT_IN_RIGHT;
  return mask as BeltInMask;
}

/**
 * Helper to check whether two adjacent logistics buildings (`belt` / `underground` / `splitter` / `balancer`)
 * have a real directed logistics connection between them (used by `selectConnectedBeltChain`).
 */
export function areLogisticsNeighborsConnected(
  a: PlacedBuilding,
  aDef: BuildableDef,
  b: PlacedBuilding,
  bDef: BuildableDef
): boolean {
  if (a.floor !== b.floor) return false;
  const checkOneWay = (src: PlacedBuilding, srcDef: BuildableDef, dst: PlacedBuilding, dstDef: BuildableDef): boolean => {
    // Determine every (outCellX, outCellY, pushDir) produced by `src`
    const pushTargets: Array<[number, number, Rotation]> = [];
    if (srcDef.kind === 'belt') {
      const [dx, dy] = rotationToDelta(src.rotation);
      pushTargets.push([src.x + dx, src.y + dy, src.rotation]);
    } else if (srcDef.kind === 'underground') {
      if (src.undergroundMode !== 'out') return false;
      const [dx, dy] = rotationToDelta(src.rotation);
      pushTargets.push([src.x + dx, src.y + dy, src.rotation]);
    } else if (srcDef.kind === 'splitter' || srcDef.kind === 'balancer') {
      const wps = getBuildingWorldPorts(src, srcDef);
      for (const wp of wps) {
        if (!wp.enabled || wp.port.role !== 'out') continue;
        pushTargets.push([wp.outsideCellX, wp.outsideCellY, SIDE_TO_ROT[wp.side]]);
      }
    } else {
      return false;
    }

    for (const [tx, ty, pushDir] of pushTargets) {
      if (dstDef.kind === 'belt') {
        if (dst.x === tx && dst.y === ty && dst.rotation !== oppositeRot(pushDir)) return true;
      } else if (dstDef.kind === 'underground') {
        if (dst.x === tx && dst.y === ty && dst.undergroundMode === 'in' && dst.rotation === pushDir) return true;
      } else if (dstDef.kind === 'splitter') {
        if (dst.x === tx && dst.y === ty && dst.rotation === pushDir) return true;
      } else if (dstDef.kind === 'balancer') {
        if (dst.rotation !== pushDir) continue;
        const wps = getBuildingWorldPorts(dst, dstDef);
        const [pdx, pdy] = rotationToDelta(pushDir);
        for (const wp of wps) {
          if (wp.port.role !== 'in') continue;
          const cellX = Math.floor(wp.worldX + pdx * 0.5);
          const cellY = Math.floor(wp.worldY + pdy * 0.5);
          if (cellX === tx && cellY === ty) return true;
        }
      }
    }
    return false;
  };

  return checkOneWay(a, aDef, b, bDef) || checkOneWay(b, bDef, a, aDef);
}
