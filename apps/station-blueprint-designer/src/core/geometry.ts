import { getBuildableDef, getModuleDef } from './catalog';
import type {
  BlueprintCategory,
  BlueprintDocument,
  BuildableDef,
  CardinalSide,
  MachinePortDef,
  PlacedBuilding,
  PlacedModule,
  PlacementIssue,
  Rotation,
  StationFloorSurfaceDef,
  StationModuleDef,
} from './types';

export const STATION_UNIT_M = 16; // 1 station grid unit = 16 meters (= 16 building cells)
export const FLOOR_HEIGHT_M = 8; // 1 station floor = 8 meters (real game step)
export const FLOOR_VISUAL_SPACING = 10; // Clean visual spacing in 3D CAD view
/** Vertical clearance below an upper floor slab's underside (`baseY - 0.30..baseY - 0.02`) */
export const MULTI_FLOOR_CAGE_TOP_CLEARANCE_M = 0.3;
export const SHIP_UNIT_M = 8; // 1 ship grid unit = 8 meters (exact half of station unit)
export const SHIP_FLOOR_HEIGHT_M = 4; // 1 ship deck = 4 meters (exact half of station floor)
export const SHIP_FLOOR_VISUAL_SPACING = 4.0; // Exact native 4.0m deck height so hull & top/bottom attachments dock flush
export const BUILDING_CHUNK_SIZE_M = 64; // 64m spatial chunk size for incremental rendering & box queries
/** Generous interactive floor clamp (native GridTransform.Height is signed i32 with no B2/L8 limit) */
export const MIN_FOCUS_FLOOR = -64;
export const MAX_FOCUS_FLOOR = 64;

export function clampFocusFloor(floor: number): number {
  return Math.max(MIN_FOCUS_FLOOR, Math.min(MAX_FOCUS_FLOOR, Math.trunc(floor)));
}

export interface FrameGridSpec {
  category: BlueprintCategory;
  unitM: number;
  floorHeightM: number;
  visualFloorSpacing: number;
  nativeUnitsPerCell: number;
}

const STATION_GRID_SPEC: FrameGridSpec = {
  category: 'station',
  unitM: STATION_UNIT_M,
  floorHeightM: FLOOR_HEIGHT_M,
  visualFloorSpacing: FLOOR_VISUAL_SPACING,
  nativeUnitsPerCell: 4,
};

const SHIP_GRID_SPEC: FrameGridSpec = {
  category: 'ship',
  unitM: SHIP_UNIT_M,
  floorHeightM: SHIP_FLOOR_HEIGHT_M,
  visualFloorSpacing: SHIP_FLOOR_VISUAL_SPACING,
  nativeUnitsPerCell: 2,
};

export function getDocCategory(doc?: Pick<BlueprintDocument, 'category'> | null): BlueprintCategory {
  return doc?.category === 'ship' ? 'ship' : 'station';
}

export function getFrameGridSpec(category?: BlueprintCategory): FrameGridSpec {
  return category === 'ship' ? SHIP_GRID_SPEC : STATION_GRID_SPEC;
}

export function getModuleUnitM(def?: Pick<StationModuleDef, 'domain'> | null): number {
  return def?.domain === 'ship' ? SHIP_UNIT_M : STATION_UNIT_M;
}

export function getModuleFloorSpacing(def?: Pick<StationModuleDef, 'domain'> | null): number {
  return def?.domain === 'ship' ? SHIP_FLOOR_VISUAL_SPACING : FLOOR_VISUAL_SPACING;
}

export function buildingChunkCoord(v: number): number {
  return Math.floor(v / BUILDING_CHUNK_SIZE_M);
}

export function packBuildingChunkKey(cx: number, cy: number): number {
  return (cx + 1024) * 2048 + (cy + 1024);
}

export function packCellKey(x: number, y: number): number {
  return (x + 32768) * 65536 + (y + 32768);
}

export interface ModuleSpatialIndex {
  modulesByFloor: Map<number, PlacedModule[]>;
  moduleGridByFloor: Map<number, Map<number, PlacedModule[]>>;
  moduleById: Map<string, PlacedModule>;
  /** `${mod.id}|${worldConnectorKey}` for every horizontal connector mated with another module. */
  matedHorizontalConnectorKeys: Set<string>;
}

export interface BuildingSpatialIndex {
  buildingsByFloor: Map<number, PlacedBuilding[]>;
  buildingsByFloorChunk: Map<number, Map<number, PlacedBuilding[]>>;
  buildingCellByFloor: Map<number, Map<number, PlacedBuilding | PlacedBuilding[]>>;
  buildingById: Map<string, PlacedBuilding>;
  undergrounds: PlacedBuilding[];
}

export interface DocSpatialIndex extends ModuleSpatialIndex, BuildingSpatialIndex {}

const moduleIndexCache = new WeakMap<PlacedModule[], ModuleSpatialIndex>();
const buildingIndexCache = new WeakMap<PlacedBuilding[], BuildingSpatialIndex>();

/**
 * Lazily-built O(1) module spatial index keyed on `doc.modules` array identity.
 * Editing buildings NEVER invalidates module spatial indexing!
 */
export function getModuleSpatialIndex(modules: PlacedModule[]): ModuleSpatialIndex {
  const cached = moduleIndexCache.get(modules);
  if (cached) return cached;

  const modulesByFloor = new Map<number, PlacedModule[]>();
  const moduleGridByFloor = new Map<number, Map<number, PlacedModule[]>>();
  const moduleById = new Map<string, PlacedModule>();
  const horizConnsByKey = new Map<string, WorldConnector[]>();
  for (let i = 0; i < modules.length; i++) {
    const mod = modules[i];
    moduleById.set(mod.id, mod);
    const def = getModuleDef(mod.type);
    const [wu, du, hu] = def ? getModuleSizeUnits(def, mod.rotation) : [1, 1, 1];
    for (let df = 0; df < hu; df++) {
      const f = mod.floor + df;
      let mList = modulesByFloor.get(f);
      if (!mList) {
        mList = [];
        modulesByFloor.set(f, mList);
      }
      mList.push(mod);

      let grid = moduleGridByFloor.get(f);
      if (!grid) {
        grid = new Map();
        moduleGridByFloor.set(f, grid);
      }
      for (let dx = 0; dx < wu; dx++) {
        for (let dy = 0; dy < du; dy++) {
          const k = packCellKey(mod.gx + dx, mod.gy + dy);
          const cellList = grid.get(k);
          if (cellList) cellList.push(mod);
          else grid.set(k, [mod]);
        }
      }
    }
    if (def && def.domain !== 'ship') {
      const conns = getModuleWorldConnectors(mod, def);
      for (let ci = 0; ci < conns.length; ci++) {
        const c = conns[ci];
        if (c.type.startsWith('Vertical') || c.type === 'ShipTop' || c.type === 'ShipBottom') continue;
        const ck = getWorldConnectorKey(c);
        let list = horizConnsByKey.get(ck);
        if (!list) {
          list = [];
          horizConnsByKey.set(ck, list);
        }
        list.push(c);
      }
    }
  }

  const matedHorizontalConnectorKeys = new Set<string>();
  for (const [ck, list] of horizConnsByKey) {
    if (list.length < 2) continue;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j];
        if (a.moduleId !== b.moduleId && areWorldConnectorsMated(a, b)) {
          matedHorizontalConnectorKeys.add(`${a.moduleId}|${ck}`);
          matedHorizontalConnectorKeys.add(`${b.moduleId}|${ck}`);
        }
      }
    }
  }

  const index: ModuleSpatialIndex = {
    modulesByFloor,
    moduleGridByFloor,
    moduleById,
    matedHorizontalConnectorKeys,
  };
  moduleIndexCache.set(modules, index);
  return index;
}

/**
 * Lazily-built O(1) building spatial index keyed on `doc.buildings` array identity.
 * Editing station modules NEVER invalidates building spatial indexing!
 */
export function getBuildingSpatialIndex(buildings: PlacedBuilding[]): BuildingSpatialIndex {
  const cached = buildingIndexCache.get(buildings);
  if (cached) return cached;

  const buildingsByFloor = new Map<number, PlacedBuilding[]>();
  const buildingsByFloorChunk = new Map<number, Map<number, PlacedBuilding[]>>();
  const buildingCellByFloor = new Map<number, Map<number, PlacedBuilding | PlacedBuilding[]>>();
  const buildingById = new Map<string, PlacedBuilding>();
  const undergrounds: PlacedBuilding[] = [];

  for (let i = 0; i < buildings.length; i++) {
    const b = buildings[i];
    buildingById.set(b.id, b);
    const def = getBuildableDef(b.type);
    if (!def) continue;
    if (def.kind === 'underground') undergrounds.push(b);

    let bList = buildingsByFloor.get(b.floor);
    if (!bList) {
      bList = [];
      buildingsByFloor.set(b.floor, bList);
    }
    bList.push(b);

    let floorChunks = buildingsByFloorChunk.get(b.floor);
    if (!floorChunks) {
      floorChunks = new Map();
      buildingsByFloorChunk.set(b.floor, floorChunks);
    }
    const ck = packBuildingChunkKey(buildingChunkCoord(b.x), buildingChunkCoord(b.y));
    let cList = floorChunks.get(ck);
    if (!cList) {
      cList = [];
      floorChunks.set(ck, cList);
    }
    cList.push(b);

    let cellMap = buildingCellByFloor.get(b.floor);
    if (!cellMap) {
      cellMap = new Map();
      buildingCellByFloor.set(b.floor, cellMap);
    }
    const [w, d] = getBuildingSizeCells(def, b.rotation);
    for (let dx = 0; dx < w; dx++) {
      for (let dy = 0; dy < d; dy++) {
        const k = packCellKey(b.x + dx, b.y + dy);
        const cur = cellMap.get(k);
        if (!cur) {
          cellMap.set(k, b);
        } else if (Array.isArray(cur)) {
          cur.push(b);
        } else {
          cellMap.set(k, [cur, b]);
        }
      }
    }
  }

  const index: BuildingSpatialIndex = {
    buildingsByFloor,
    buildingsByFloorChunk,
    buildingCellByFloor,
    buildingById,
    undergrounds,
  };
  buildingIndexCache.set(buildings, index);
  return index;
}

/** Combined spatial index accessor (both halves independently cached by array identity) */
export function getDocSpatialIndex(doc: BlueprintDocument): DocSpatialIndex {
  const m = getModuleSpatialIndex(doc.modules);
  const b = getBuildingSpatialIndex(doc.buildings);
  return {
    modulesByFloor: m.modulesByFloor,
    moduleGridByFloor: m.moduleGridByFloor,
    moduleById: m.moduleById,
    matedHorizontalConnectorKeys: m.matedHorizontalConnectorKeys,
    buildingsByFloor: b.buildingsByFloor,
    buildingsByFloorChunk: b.buildingsByFloorChunk,
    buildingCellByFloor: b.buildingCellByFloor,
    buildingById: b.buildingById,
    undergrounds: b.undergrounds,
  };
}

export function normalizeRotation(r: number): Rotation {
  return (((r % 4) + 4) % 4) as Rotation;
}

/** Rotate a 2D vector (x, y) by 90° * rot clockwise in screen-Y-down / world-Z-south convention */
export function rotateVec2(x: number, y: number, rot: Rotation): [number, number] {
  switch (normalizeRotation(rot)) {
    case 0: return [x, y];
    case 1: return [-y, x];
    case 2: return [-x, -y];
    case 3: return [y, -x];
  }
}

export function rotateSide(side: CardinalSide, rot: Rotation): CardinalSide {
  const sides: CardinalSide[] = ['E', 'S', 'W', 'N'];
  const idx = sides.indexOf(side);
  return sides[(idx + normalizeRotation(rot)) % 4];
}

export function sideToDelta(side: CardinalSide): [number, number] {
  switch (side) {
    case 'E': return [1, 0];
    case 'S': return [0, 1];
    case 'W': return [-1, 0];
    case 'N': return [0, -1];
  }
}

export function rotationToDelta(rot: Rotation): [number, number] {
  switch (normalizeRotation(rot)) {
    case 0: return [1, 0];  // E (+X)
    case 1: return [0, 1];  // S (+Y)
    case 2: return [-1, 0]; // W (-X)
    case 3: return [0, -1]; // N (-Y)
  }
}

export function deltaToRotation(dx: number, dy: number): Rotation {
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0 ? 0 : 2;
  }
  return dy >= 0 ? 1 : 3;
}

/** Get rotated station module footprint [widthUnits, depthUnits, floorSpan] */
export function getModuleSizeUnits(def: StationModuleDef, rotation: Rotation): [number, number, number] {
  const [w, d, h] = def.sizeUnits;
  return rotation % 2 === 0 ? [w, d, h] : [d, w, h];
}

/** Get rotated building footprint [widthCells, depthCells] in 1m units */
export function getBuildingSizeCells(def: BuildableDef, rotation: Rotation): [number, number] {
  const [w, d] = def.size;
  return rotation % 2 === 0 ? [w, d] : [d, w];
}

/** World meter center of a placed module (on its base floor) */
export function getModuleCenterM(mod: PlacedModule, def: StationModuleDef): [number, number] {
  const [wu, du] = getModuleSizeUnits(def, mod.rotation);
  const unitM = getModuleUnitM(def);
  return [
    (mod.gx + wu / 2) * unitM,
    (mod.gy + du / 2) * unitM,
  ];
}

/** World meter center of a placed building */
export function getBuildingCenterM(b: PlacedBuilding, def: BuildableDef): [number, number] {
  const [w, d] = getBuildingSizeCells(def, b.rotation);
  return [b.x + w / 2, b.y + d / 2];
}

/** World meter bounds of a placed module: [minX, minY, maxX, maxY] */
export function getModuleBoundsM(mod: PlacedModule, def: StationModuleDef): [number, number, number, number] {
  const [wu, du] = getModuleSizeUnits(def, mod.rotation);
  const unitM = getModuleUnitM(def);
  return [
    mod.gx * unitM,
    mod.gy * unitM,
    (mod.gx + wu) * unitM,
    (mod.gy + du) * unitM,
  ];
}

/**
 * Single source of truth for the vertical height (in visual CAD units) of a multi-floor
 * (`sizeUnits[2] > 1`) station module's enclosing wireframe cage relative to its local anchor `baseYOffset`.
 * A module occupying `[floor, floor + hu)` spans `hu * floorSpacing` (NOT `(hu - 1) * floorSpacing`),
 * stopping flush against the underside of any module slab stacked directly above at `floor + hu`.
 */
export function getModuleWireframeHeight(
  floorSpan: number,
  floorSpacing: number,
  baseYOffset = 0
): number {
  if (floorSpan <= 1) return 0;
  return Math.max(0.5, floorSpan * floorSpacing - MULTI_FLOOR_CAGE_TOP_CLEARANCE_M - baseYOffset);
}

/**
 * Emit the 8 line segments (4 vertical corner pillars + 4 top perimeter edges) of a
 * multi-floor wireframe volume cage spanning `[y0, y1]` over XZ box `[x0, x1] x [z0, z1]`.
 */
export function buildMultiFloorCageSegments(
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  y0: number,
  y1: number
): number[] {
  return [
    x0, y0, z0, x0, y1, z0,
    x1, y0, z0, x1, y1, z0,
    x1, y0, z1, x1, y1, z1,
    x0, y0, z1, x0, y1, z1,
    x0, y1, z0, x1, y1, z0,
    x1, y1, z0, x1, y1, z1,
    x1, y1, z1, x0, y1, z1,
    x0, y1, z1, x0, y1, z0,
  ];
}

export interface WorldConnector {
  moduleId: string;
  type: string;
  x: number; // world meters
  y: number;
  floor: number;
  rotation: Rotation;
  /** Outward perpendicular edge direction for side-by-side connectors (e.g. `LargeSide` on N/S walls). */
  edgeOutDir?: Rotation;
  /** Vertical connector facing ('top' when local floorOffset > 0, 'bottom' when 0). */
  verticalFace?: 'top' | 'bottom';
}

export interface WorldModuleLogisticsPort {
  moduleId: string;
  kind: 'dock' | 'observatory' | 'mining' | 'elevator';
  portIndex: number;
  floor: number;
  portX: number;
  portY: number;
  adjX: number;
  adjY: number;
  /** Exact world midpoint on the 1m wall boundary between `(portX, portY)` and `(adjX, adjY)` */
  edgeX: number;
  edgeY: number;
  /** Outward cardinal side facing into the adjacent buildable floor cell */
  side: CardinalSide;
  /** Outward rotation facing into `(adjX, adjY)` */
  outDir: Rotation;
}

/**
 * Compute local actor-origin offset [ox, oy] in meters relative to the geometric grid center
 * of a module's `sizeUnits` bounding box (handles asymmetric full-span modules like BPO_Dock_2,
 * BPO_ShipyardCore_02, BPO_Thruster_03/05, AND sub-cell edge-mounted parts like BPO_Armour_01R/L
 * and BPO_WindowBlock).
 * World position of a local actor coordinate (ax, ay) is `center + rotate(ax - ox, ay - oy)`.
 */
export function getModuleOriginOffsetM(def: StationModuleDef): [number, number] {
  if (!def.blockBoundsM) return [0, 0];
  const unitM = getModuleUnitM(def);
  const b = def.blockBoundsM;
  if (def.domain !== 'ship') {
    const rawOx = b.minX + (def.sizeUnits[0] * unitM) / 2;
    const rawOy = b.minY + (def.sizeUnits[1] * unitM) / 2;
    const ox = Math.abs(rawOx) < 0.5 ? 0 : Math.round(rawOx * 2) / 2;
    const oy = Math.abs(rawOy) < 0.5 ? 0 : Math.round(rawOy * 2) / 2;
    return [ox, oy];
  }

  const resolveShipAxis = (
    minV: number,
    maxV: number,
    spanUnits: number,
    hasZeroConnector: boolean
  ): number => {
    const gridSpan = spanUnits * unitM;
    const actualSpan = maxV - minV;
    const mid = (minV + maxV) / 2;
    if (actualSpan >= gridSpan - 0.5) {
      const raw = minV + gridSpan / 2;
      return Math.abs(raw) < 0.5 ? 0 : Math.round(raw * 2) / 2;
    }
    // Sub-cell ship parts (WindowBlock, Armour_01R/L, DockingCollar):
    // Symmetric around actor origin -> centered (0);
    // Flush-mounted at origin (connector at 0) -> shift onto corresponding cell edge (±4m).
    if (Math.abs(mid) < 0.5) return 0;
    if (hasZeroConnector) {
      return mid > 0 ? unitM / 2 : -unitM / 2;
    }
    return 0;
  };

  const hasZeroXConn = def.connectors.some(
    (c) => c.type === 'ShipSide' && (c.rotation === 0 || c.rotation === 2) && c.gx === 0
  );
  const hasZeroYConn = def.connectors.some(
    (c) => c.type === 'ShipSide' && (c.rotation === 1 || c.rotation === 3) && c.gy === 0
  );

  const ox = resolveShipAxis(b.minX, b.maxX, def.sizeUnits[0], hasZeroXConn);
  const oy = resolveShipAxis(b.minY, b.maxY, def.sizeUnits[1], hasZeroYConn);
  return [ox, oy];
}

/**
 * Class-level negative-Z floor shift derived purely from `blockBoundsM` (zero hardcoded module IDs).
 * Matches native negative-Z pivot convention:
 * - Ceiling-hung single-deck blocks strictly at/below Z=0 (e.g. BPO_StationArmour_01B & ship `_B` turrets)
 * - Belly-protruding dual-deck blocks extending a full floor below Z=0 (e.g. BPO_AstronomicScanner & BPO_BiosampleCollector)
 * Both shift their native `Z=0` connector plane up by `floorShift` decks relative to their canonical lowest occupied floor.
 */
export function getModuleFloorShift(def: StationModuleDef): number {
  const b = def.blockBoundsM;
  if (!b) return 0;
  if (b.maxZ <= 0.05 && b.minZ < -0.5) return 1;
  if (def.domain === 'ship' && def.sizeUnits[2] > 1 && b.minZ <= -SHIP_FLOOR_HEIGHT_M * 0.75) {
    return Math.max(1, Math.round(-b.minZ / SHIP_FLOOR_HEIGHT_M));
  }
  return 0;
}

export interface DockPortLocalDef {
  portIndex: number;
  localX: number; // meters relative to module geometric center at rot=0
  localY: number;
  localOutDir: Rotation; // outward flow direction into adjacent floor cell at rot=0
}

export interface WorldDockPort {
  moduleId: string;
  portIndex: number;
  portX: number;
  portY: number;
  adjX: number;
  adjY: number;
  outDir: Rotation;
  itemId?: string;
  mode?: 'unload' | 'load';
}

const INDUSTRIAL_DOCK_LOCAL_Y = [5.5, 4.5, 3.5, 2.5, -2.5, -3.5, -4.5, -5.5] as const;
const STANDARD_DOCK_LOCAL_Y = [0.5, -0.5] as const;
const OBSERVATORY_PORT_LOCAL_Y = [-0.5, 0.5] as const;
const MINING_BAY_PORT_LOCAL_Y = [0.5, -0.5] as const;
const ROT_TO_SIDE: readonly CardinalSide[] = ['E', 'S', 'W', 'N'];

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

/**
 * Build 26639889 binary-verified local dock port layout for freighter docks.
 * Both BPO_Dock_2 (BPO_IndustrialDock::Filters[8]) and BPO_Dock (BPO_StationBlockDock::Filters[2])
 * mount DefaultMachines[0] at GridRotation = 2 (180° flip), so Filters[0..N-1] run Y-descending
 * in module-local coordinates.
 */
export function getModuleDockPortDefs(def: StationModuleDef): DockPortLocalDef[] {
  if (def.id === 'BPO_Dock_2') {
    return INDUSTRIAL_DOCK_LOCAL_Y.map((ly, i) => ({
      portIndex: i,
      localX: -8.5,
      localY: ly,
      localOutDir: 2 as Rotation,
    }));
  }
  if (def.id === 'BPO_Dock') {
    return STANDARD_DOCK_LOCAL_Y.map((ly, i) => ({
      portIndex: i,
      localX: -7.5,
      localY: ly,
      localOutDir: 2 as Rotation,
    }));
  }
  return [];
}

/** Transform a placed dock module's ports into exact 1m world cell & adjacent floor cell coordinates. */
export function getModuleWorldDockPorts(mod: PlacedModule, def: StationModuleDef): WorldDockPort[] {
  const localDefs = getModuleDockPortDefs(def);
  if (localDefs.length === 0) return [];
  const [cx, cy] = getModuleCenterM(mod, def);
  return localDefs.map((ld) => {
    const outDir = normalizeRotation(ld.localOutDir + mod.rotation);
    const [odx, ody] = rotationToDelta(outDir);
    const [rx, ry] = rotateVec2(ld.localX, ld.localY, mod.rotation);
    const portX = Math.floor(cx + rx);
    const portY = Math.floor(cy + ry);
    const cfg = mod.dockPorts?.find((p) => p.portIndex === ld.portIndex);
    return {
      moduleId: mod.id,
      portIndex: ld.portIndex,
      portX,
      portY,
      adjX: portX + odx,
      adjY: portY + ody,
      outDir,
      itemId: cfg?.itemId,
      mode: cfg?.mode,
    };
  });
}

/**
 * Unified 1m logistics belt-port geometry for ALL functional station modules with built-in conveyor ports
 * (Build 26885430 verified):
 * - BPO_Dock_2 (8 ports), BPO_Dock (2 ports)
 * - BPO_DeepSpaceObservatory (2 ports on West XLarge face)
 * - BPO_MiningDroneBayBlock / BPO_MiningDroneBayBlock_2 (2 ports on West face)
 * - BPO_ElevatorBlock_03 (8 ports) / BPO_ElevatorBlock_02A (24 ports)
 */
export function getModuleWorldLogisticsPorts(
  mod: PlacedModule,
  def: StationModuleDef
): WorldModuleLogisticsPort[] {
  if (def.domain === 'ship') return [];
  const out: WorldModuleLogisticsPort[] = [];
  const pushPort = (
    kind: WorldModuleLogisticsPort['kind'],
    portIndex: number,
    floor: number,
    portX: number,
    portY: number,
    outDir: Rotation
  ) => {
    const [odx, ody] = rotationToDelta(outDir);
    out.push({
      moduleId: mod.id,
      kind,
      portIndex,
      floor,
      portX,
      portY,
      adjX: portX + odx,
      adjY: portY + ody,
      edgeX: portX + 0.5 + odx * 0.5,
      edgeY: portY + 0.5 + ody * 0.5,
      side: ROT_TO_SIDE[outDir],
      outDir,
    });
  };

  if (def.id === 'BPO_Dock_2' || def.id === 'BPO_Dock') {
    const dps = getModuleWorldDockPorts(mod, def);
    for (let i = 0; i < dps.length; i++) {
      const dp = dps[i];
      pushPort('dock', dp.portIndex, mod.floor, dp.portX, dp.portY, dp.outDir);
    }
    return out;
  }

  const [cx, cy] = getModuleCenterM(mod, def);

  if (def.id === 'BPO_DeepSpaceObservatory') {
    const outDir = normalizeRotation(2 + mod.rotation);
    for (let i = 0; i < OBSERVATORY_PORT_LOCAL_Y.length; i++) {
      const [rx, ry] = rotateVec2(-15.5, OBSERVATORY_PORT_LOCAL_Y[i], mod.rotation);
      pushPort('observatory', i, mod.floor, Math.floor(cx + rx), Math.floor(cy + ry), outDir);
    }
    return out;
  }

  if (def.id === 'BPO_MiningDroneBayBlock' || def.id === 'BPO_MiningDroneBayBlock_2') {
    const outDir = normalizeRotation(2 + mod.rotation);
    for (let i = 0; i < MINING_BAY_PORT_LOCAL_Y.length; i++) {
      const [rx, ry] = rotateVec2(-7.5, MINING_BAY_PORT_LOCAL_Y[i], mod.rotation);
      pushPort('mining', i, mod.floor, Math.floor(cx + rx), Math.floor(cy + ry), outDir);
    }
    return out;
  }

  for (let fi = 0; fi < def.floors.length; fi++) {
    const fl = def.floors[fi];
    if (!fl.elevatorPorts || fl.elevatorPorts.length === 0) continue;
    const portFloor = mod.floor + fl.floorOffset;
    for (let pi = 0; pi < fl.elevatorPorts.length; pi++) {
      const ep = fl.elevatorPorts[pi];
      const localCenterX = Number.isInteger(ep.x) ? ep.x + 0.5 : ep.x;
      const localCenterY = Number.isInteger(ep.y) ? ep.y + 0.5 : ep.y;
      const localDir = inferElevatorPortLocalOutDir(def.id, localCenterX, localCenterY);
      const outDir = normalizeRotation(localDir + mod.rotation);
      const [rx, ry] = rotateVec2(localCenterX, localCenterY, mod.rotation);
      pushPort('elevator', pi, portFloor, Math.floor(cx + rx), Math.floor(cy + ry), outDir);
    }
  }

  return out;
}

/** Transform module connectors into world coordinates */
export function getModuleWorldConnectors(
  mod: PlacedModule,
  def: StationModuleDef,
  offset: { gx: number; gy: number; floor: number } = { gx: 0, gy: 0, floor: 0 }
): WorldConnector[] {
  const [wu, du] = getModuleSizeUnits(def, mod.rotation);
  const unitM = getModuleUnitM(def);
  const cx = (mod.gx + offset.gx + wu / 2) * unitM;
  const cy = (mod.gy + offset.gy + du / 2) * unitM;
  const [ox, oy] = getModuleOriginOffsetM(def);
  const zShift = getModuleFloorShift(def);
  return def.connectors.map((c) => {
    // Native GridLocation unit = 4m (both station and ship blocks share 4m native connector coordinates)
    const lx = c.gx * 4 - ox;
    const ly = c.gy * 4 - oy;
    const [rx, ry] = rotateVec2(lx, ly, mod.rotation);
    const isVert = c.type.startsWith('Vertical') || c.type === 'ShipTop' || c.type === 'ShipBottom';
    const verticalFace =
      c.type === 'ShipTop'
        ? 'top'
        : c.type === 'ShipBottom'
          ? 'bottom'
          : isVert
            ? c.floorOffset > 0
              ? 'top'
              : 'bottom'
            : undefined;
    // LargeSide connectors sit on the N/S flanks of shipyard blocks with native co-oriented rotation (0),
    // so derive their outward edge normal from local Y sign for flush visual alignment & side-mating checks.
    const edgeOutDir =
      c.type === 'LargeSide' && Math.abs(ly) > 0.5
        ? normalizeRotation((ly < 0 ? 3 : 1) + mod.rotation)
        : undefined;
    return {
      moduleId: mod.id,
      type: c.type,
      x: cx + rx,
      y: cy + ry,
      floor: mod.floor + offset.floor + c.floorOffset + zShift,
      rotation: normalizeRotation(c.rotation + mod.rotation),
      ...(edgeOutDir !== undefined ? { edgeOutDir } : {}),
      ...(verticalFace ? { verticalFace } : {}),
    };
  });
}

/** Outward facing direction for rendering a horizontal connector mark flush against its hull edge. */
export function getWorldConnectorVisualRotation(
  c: Pick<WorldConnector, 'rotation' | 'edgeOutDir'>
): Rotation {
  return c.edgeOutDir ?? c.rotation;
}

/** Canonical spatial key for a world connector (0.5m resolution). */
export function getWorldConnectorKey(c: Pick<WorldConnector, 'x' | 'y' | 'floor'>): string {
  return `${Math.round(c.x * 2)},${Math.round(c.y * 2)},${c.floor}`;
}

/** Whether two world connectors at the same position/floor mate flush (type + compatible orientation). */
export function areWorldConnectorsMated(a: WorldConnector, b: WorldConnector): boolean {
  if ((a.type === 'ShipTop' && b.type === 'ShipBottom') || (a.type === 'ShipBottom' && b.type === 'ShipTop')) {
    return true;
  }
  if (a.type !== b.type) return false;
  if (a.type.startsWith('Vertical')) {
    return a.verticalFace !== undefined && b.verticalFace !== undefined
      ? a.verticalFace !== b.verticalFace
      : true;
  }
  if (a.type === 'LargeSide') {
    if (a.rotation !== b.rotation) return false;
    if (a.edgeOutDir !== undefined && b.edgeOutDir !== undefined) {
      return normalizeRotation(a.edgeOutDir + 2) === b.edgeOutDir;
    }
    return true;
  }
  return normalizeRotation(a.rotation + 2) === b.rotation;
}

/**
 * Collect open (not internally mated) world connectors of a candidate module set
 * — shared identically by single-module placement and multi-module blueprint pasting.
 */
export function collectOpenGhostConnectors(
  ghostModules: readonly PlacedModule[],
  offset: { gx: number; gy: number; floor: number } = { gx: 0, gy: 0, floor: 0 }
): WorldConnector[] {
  const raw: WorldConnector[] = [];
  const byKey = new Map<string, WorldConnector[]>();
  for (const mod of ghostModules) {
    const def = getModuleDef(mod.type);
    if (!def) continue;
    for (const c of getModuleWorldConnectors(mod, def, offset)) {
      raw.push(c);
      const k = getWorldConnectorKey(c);
      const list = byKey.get(k);
      if (list) list.push(c);
      else byKey.set(k, [c]);
    }
  }
  return raw.filter((c) => {
    const peers = byKey.get(getWorldConnectorKey(c));
    if (!peers || peers.length < 2) return true;
    return !peers.some((p) => p !== c && areWorldConnectorsMated(c, p));
  });
}

const openLocalConnectorsCache = new WeakMap<readonly PlacedModule[], WorldConnector[]>();

/**
 * Cached zero-offset open connectors for an immutable `PlacedModule[]` array (e.g. a stamp blueprint).
 * Callers translate `(c.x + shiftX, c.y + shiftY, c.floor + shiftFloor)` in O(G) with zero allocations.
 */
export function getCachedOpenGhostConnectors(ghostModules: readonly PlacedModule[]): readonly WorldConnector[] {
  const cached = openLocalConnectorsCache.get(ghostModules);
  if (cached) return cached;
  const computed = collectOpenGhostConnectors(ghostModules);
  openLocalConnectorsCache.set(ghostModules, computed);
  return computed;
}

/**
 * Find existing open station connectors that mate flush against `ghostModules`.
 * Used for green alignment lock feedback in both single-module placement and blueprint paste.
 */
export function findMatchedDockConnectors(
  existingConnectors: readonly WorldConnector[],
  existingConnCounts: ReadonlyMap<string, number>,
  ghostModules: readonly PlacedModule[]
): WorldConnector[] {
  const openGhost = collectOpenGhostConnectors(ghostModules);
  if (openGhost.length === 0) return [];
  const ghostByKey = new Map<string, WorldConnector[]>();
  for (const gc of openGhost) {
    const k = getWorldConnectorKey(gc);
    const list = ghostByKey.get(k);
    if (list) list.push(gc);
    else ghostByKey.set(k, [gc]);
  }
  const matched: WorldConnector[] = [];
  for (const c of existingConnectors) {
    const k = getWorldConnectorKey(c);
    if ((existingConnCounts.get(k) ?? 0) >= 2) continue;
    const peers = ghostByKey.get(k);
    if (peers && peers.some((gc) => areWorldConnectorsMated(c, gc))) {
      matched.push(c);
    }
  }
  return matched;
}

type FloorDoorwayDef = StationFloorSurfaceDef['doorways'][number];

interface LocalDoorwaySpan {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  connLocalX: number;
  connLocalY: number;
  spanM: number;
  thickM: number;
}

/**
 * Single source of truth for a doorway's local threshold strip rectangle & outer connector midpoint.
 * For standard modules inset >= 1m from the hull edge, this equals the exact outer doorway recess;
 * for flush-ended corridors (e.g. BPO_StationCorridor_01 where maxX === halfW), it reserves the outer 1m bulkhead strip.
 */
function getDoorwayLocalSpan(
  surf: StationFloorSurfaceDef,
  dw: FloorDoorwayDef,
  halfW: number,
  halfD: number
): LocalDoorwaySpan {
  const mid = (dw.start + dw.end) / 2;
  const spanM = Math.abs(dw.end - dw.start);
  if (dw.side === 'E') {
    const innerX = Math.min(surf.maxX, halfW - 1);
    return {
      minX: innerX,
      maxX: halfW,
      minY: dw.start,
      maxY: dw.end,
      connLocalX: halfW,
      connLocalY: mid,
      spanM,
      thickM: Math.max(0.01, halfW - innerX),
    };
  }
  if (dw.side === 'W') {
    const innerX = Math.max(surf.minX, -halfW + 1);
    return {
      minX: -halfW,
      maxX: innerX,
      minY: dw.start,
      maxY: dw.end,
      connLocalX: -halfW,
      connLocalY: mid,
      spanM,
      thickM: Math.max(0.01, innerX - -halfW),
    };
  }
  if (dw.side === 'S') {
    const innerY = Math.min(surf.maxY, halfD - 1);
    return {
      minX: dw.start,
      maxX: dw.end,
      minY: innerY,
      maxY: halfD,
      connLocalX: mid,
      connLocalY: halfD,
      spanM,
      thickM: Math.max(0.01, halfD - innerY),
    };
  }
  const innerY = Math.max(surf.minY, -halfD + 1);
  return {
    minX: dw.start,
    maxX: dw.end,
    minY: -halfD,
    maxY: innerY,
    connLocalX: mid,
    connLocalY: -halfD,
    spanM,
    thickM: Math.max(0.01, innerY - -halfD),
  };
}

function getDoorwayModuleConnectorKey(
  mod: PlacedModule,
  mcx: number,
  mcy: number,
  floor: number,
  span: LocalDoorwaySpan
): string {
  const [rx, ry] = rotateVec2(span.connLocalX, span.connLocalY, mod.rotation);
  return `${mod.id}|${Math.round((mcx + rx) * 2)},${Math.round((mcy + ry) * 2)},${floor}`;
}

export interface WorldDoorwayRect {
  moduleId: string;
  floor: number;
  worldSide: CardinalSide;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  spanM: number;
  thickM: number;
  isOpen: boolean;
}

/**
 * Compute exact world-space doorway threshold rectangles & open/sealed state for a module's floor surface.
 * Shared as the single source of truth between buildability validation and the Building View doorway shader.
 */
export function getModuleFloorDoorways(
  mod: PlacedModule,
  def: StationModuleDef,
  surf: StationFloorSurfaceDef,
  matedHorizontalConnectorKeys?: ReadonlySet<string>
): WorldDoorwayRect[] {
  if (!def.hasFactoryFloor || surf.doorways.length === 0) return [];
  const [wu, du] = getModuleSizeUnits(def, mod.rotation);
  const mcx = (mod.gx + wu / 2) * STATION_UNIT_M;
  const mcy = (mod.gy + du / 2) * STATION_UNIT_M;
  const halfW = (def.sizeUnits[0] * STATION_UNIT_M) / 2;
  const halfD = (def.sizeUnits[1] * STATION_UNIT_M) / 2;
  const floor = mod.floor + surf.floorOffset;
  const out: WorldDoorwayRect[] = [];
  for (let i = 0; i < surf.doorways.length; i++) {
    const dw = surf.doorways[i];
    const span = getDoorwayLocalSpan(surf, dw, halfW, halfD);
    const [wx0, wy0] = rotateVec2(span.minX, span.minY, mod.rotation);
    const [wx1, wy1] = rotateVec2(span.maxX, span.maxY, mod.rotation);
    const key = getDoorwayModuleConnectorKey(mod, mcx, mcy, floor, span);
    const isOpen = matedHorizontalConnectorKeys ? matedHorizontalConnectorKeys.has(key) : true;
    out.push({
      moduleId: mod.id,
      floor,
      worldSide: rotateSide(dw.side, mod.rotation),
      minX: mcx + Math.min(wx0, wx1),
      maxX: mcx + Math.max(wx0, wx1),
      minY: mcy + Math.min(wy0, wy1),
      maxY: mcy + Math.max(wy0, wy1),
      spanM: span.spanM,
      thickM: span.thickM,
      isOpen,
    });
  }
  return out;
}

/** Check if a local meter cell center (lx, ly) is buildable on a station surface (doorways are always buildable for template authoring). */
function isLocalCellOnSurface(
  lx: number,
  ly: number,
  surf: StationFloorSurfaceDef,
  halfW: number,
  halfD: number
): boolean {
  // Doorway threshold strips remain buildable even when unmated so players can freely author standalone templates;
  // Building View visually distinguishes open vs. sealed doorways via color/hatch overlay.
  for (let i = 0; i < surf.doorways.length; i++) {
    const span = getDoorwayLocalSpan(surf, surf.doorways[i], halfW, halfD);
    if (lx >= span.minX && lx <= span.maxX && ly >= span.minY && ly <= span.maxY) {
      return true;
    }
  }

  if (lx < surf.minX || lx > surf.maxX || ly < surf.minY || ly > surf.maxY) {
    return false;
  }

  if (surf.shape === 'ring') {
    if (
      surf.holeMinX !== undefined &&
      surf.holeMaxX !== undefined &&
      surf.holeMinY !== undefined &&
      surf.holeMaxY !== undefined
    ) {
      if (lx > surf.holeMinX && lx < surf.holeMaxX && ly > surf.holeMinY && ly < surf.holeMaxY) {
        return false;
      }
    }
    return true;
  }

  if (surf.shape === 'corner-ws') {
    // Symmetric 45° panoramic bevel cutting off the (+X, -Y) corner (NE): keep lx - ly <= 3.0
    return lx - ly <= 3.0;
  }

  return true;
}

interface ModuleFloorBitmask {
  widthM: number;
  depthM: number;
  mask: Uint8Array;
}

const moduleFloorBitmaskCache = new Map<string, ModuleFloorBitmask | null>();

function getModuleFloorBitmask(
  def: StationModuleDef,
  rotation: Rotation,
  floorOffset: number
): ModuleFloorBitmask | null {
  const key = `${def.id}|${rotation}|${floorOffset}`;
  const cached = moduleFloorBitmaskCache.get(key);
  if (cached !== undefined) return cached;

  let surf: StationFloorSurfaceDef | undefined;
  for (let s = 0; s < def.floors.length; s++) {
    if (def.floors[s].floorOffset === floorOffset) {
      surf = def.floors[s];
      break;
    }
  }
  if (!surf) {
    moduleFloorBitmaskCache.set(key, null);
    return null;
  }

  const [wu, du] = getModuleSizeUnits(def, rotation);
  const widthM = wu * STATION_UNIT_M;
  const depthM = du * STATION_UNIT_M;
  const halfRotW = widthM * 0.5;
  const halfRotD = depthM * 0.5;
  const halfW = (def.sizeUnits[0] * STATION_UNIT_M) * 0.5;
  const halfD = (def.sizeUnits[1] * STATION_UNIT_M) * 0.5;
  const invRot = normalizeRotation(4 - rotation);
  const mask = new Uint8Array(widthM * depthM);

  for (let lyCell = 0; lyCell < depthM; lyCell++) {
    const dy = lyCell + 0.5 - halfRotD;
    const rowOff = lyCell * widthM;
    for (let lxCell = 0; lxCell < widthM; lxCell++) {
      const dx = lxCell + 0.5 - halfRotW;
      const [lx, ly] = rotateVec2(dx, dy, invRot);
      if (isLocalCellOnSurface(lx, ly, surf, halfW, halfD)) {
        mask[rowOff + lxCell] = 1;
      }
    }
  }

  const entry: ModuleFloorBitmask = { widthM, depthM, mask };
  moduleFloorBitmaskCache.set(key, entry);
  return entry;
}

export function isCellBuildableOnModule(
  mod: PlacedModule,
  def: StationModuleDef,
  cellX: number,
  cellY: number,
  floor: number,
  offset: { gx: number; gy: number; floor: number } = { gx: 0, gy: 0, floor: 0 }
): boolean {
  if (!def.hasFactoryFloor) return false;
  const floorOffset = floor - mod.floor - offset.floor;
  if (floorOffset < 0 || floorOffset >= def.sizeUnits[2]) return false;
  const entry = getModuleFloorBitmask(def, mod.rotation, floorOffset);
  if (!entry) return false;
  const lx = cellX - (mod.gx + offset.gx) * STATION_UNIT_M;
  const ly = cellY - (mod.gy + offset.gy) * STATION_UNIT_M;
  if (lx < 0 || lx >= entry.widthM || ly < 0 || ly >= entry.depthM) return false;
  return entry.mask[ly * entry.widthM + lx] === 1;
}

/** Check whether a 1m world cell (cx, cy) on `floor` lies on ANY buildable station surface — O(1) via module spatial index */
export function isCellBuildable(
  doc: BlueprintDocument,
  cellX: number,
  cellY: number,
  floor: number
): PlacedModule | null {
  const idx = getModuleSpatialIndex(doc.modules);
  const grid = idx.moduleGridByFloor.get(floor);
  if (!grid) return null;
  const ugx = Math.floor(cellX / STATION_UNIT_M);
  const ugy = Math.floor(cellY / STATION_UNIT_M);
  const mods = grid.get(packCellKey(ugx, ugy));
  if (!mods) return null;

  for (let i = 0; i < mods.length; i++) {
    const mod = mods[i];
    const def = getModuleDef(mod.type);
    if (def && isCellBuildableOnModule(mod, def, cellX, cellY, floor)) return mod;
  }
  return null;
}

/** Find module covering world point (wx, wy) on `floor` — O(1) via module spatial index */
export function findModuleAtWorldPoint(
  doc: BlueprintDocument,
  wx: number,
  wy: number,
  floor: number
): PlacedModule | null {
  const idx = getModuleSpatialIndex(doc.modules);
  const grid = idx.moduleGridByFloor.get(floor);
  if (!grid) return null;
  const unitM = getFrameGridSpec(doc.category).unitM;
  const ugx = Math.floor(wx / unitM);
  const ugy = Math.floor(wy / unitM);
  const candidates = grid.get(packCellKey(ugx, ugy));
  if (candidates) {
    for (let i = 0; i < candidates.length; i++) {
      const mod = candidates[i];
      const def = getModuleDef(mod.type);
      if (!def) continue;
      const [minX, minY, maxX, maxY] = getModuleBoundsM(mod, def);
      if (wx >= minX && wx <= maxX && wy >= minY && wy <= maxY) {
        return mod;
      }
    }
  }
  // Handle exact maxX / maxY edge clicks
  const onXEdge = wx === ugx * unitM;
  const onYEdge = wy === ugy * unitM;
  if (onXEdge || onYEdge) {
    const floorMods = idx.modulesByFloor.get(floor);
    if (floorMods) {
      for (const mod of floorMods) {
        const def = getModuleDef(mod.type);
        if (!def) continue;
        const [minX, minY, maxX, maxY] = getModuleBoundsM(mod, def);
        if (wx >= minX && wx <= maxX && wy >= minY && wy <= maxY) {
          return mod;
        }
      }
    }
  }
  return null;
}

/** Check if placing a station module collides in 3D station grid with existing modules — O(wu*du*hu) */
export function validateModulePlacement(
  doc: BlueprintDocument,
  candidate: { type: string; gx: number; gy: number; floor: number; rotation: Rotation },
  ignoreModuleIds?: Set<string>
): PlacementIssue | null {
  const def = getModuleDef(candidate.type);
  if (!def) {
    return { kind: 'unknown-type', message: `未知空间站模块类型：${candidate.type}` };
  }
  const [wu, du, hu] = getModuleSizeUnits(def, candidate.rotation);
  const idx = getModuleSpatialIndex(doc.modules);

  for (let df = 0; df < hu; df++) {
    const grid = idx.moduleGridByFloor.get(candidate.floor + df);
    if (!grid) continue;
    for (let dx = 0; dx < wu; dx++) {
      for (let dy = 0; dy < du; dy++) {
        const hits = grid.get(packCellKey(candidate.gx + dx, candidate.gy + dy));
        if (!hits) continue;
        for (let i = 0; i < hits.length; i++) {
          const mod = hits[i];
          if (ignoreModuleIds && ignoreModuleIds.has(mod.id)) continue;
          const mDef = getModuleDef(mod.type);
          return {
            kind: 'module-overlap',
            message: `与已有模块「${mDef?.nameZh ?? mod.type}」空间重叠`,
          };
        }
      }
    }
  }
  return null;
}

/** Check if placing a building is valid (on buildable floor & non-overlapping) — O(w*d) via spatial index */
export function validateBuildingPlacement(
  doc: BlueprintDocument,
  candidate: { type: string; x: number; y: number; floor: number; rotation: Rotation },
  options: {
    ignoreBuildingIds?: Set<string>;
    allowBeltReplace?: boolean;
    allowForceReplace?: boolean;
  } = {}
): PlacementIssue | null {
  const def = getBuildableDef(candidate.type);
  if (!def) {
    return { kind: 'unknown-type', message: `未知建筑类型：${candidate.type}` };
  }
  const [w, d] = getBuildingSizeCells(def, candidate.rotation);
  const missingCells: Array<[number, number]> = [];
  for (let dx = 0; dx < w; dx++) {
    for (let dy = 0; dy < d; dy++) {
      if (!isCellBuildable(doc, candidate.x + dx, candidate.y + dy, candidate.floor)) {
        missingCells.push([candidate.x + dx, candidate.y + dy]);
      }
    }
  }
  if (missingCells.length > 0) {
    return {
      kind: 'no-floor',
      message: '超出可建造工厂地板范围（墙体、镂空或无地板）',
      cells: missingCells,
    };
  }

  if (options.allowForceReplace) {
    return null;
  }

  const idx = getBuildingSpatialIndex(doc.buildings);
  const cellMap = idx.buildingCellByFloor.get(candidate.floor);
  if (!cellMap) return null;

  const ignore = options.ignoreBuildingIds;
  const allowBeltSwap = Boolean(options.allowBeltReplace && (def.kind === 'belt' || def.kind === 'underground'));

  for (let dx = 0; dx < w; dx++) {
    for (let dy = 0; dy < d; dy++) {
      const entry = cellMap.get(packCellKey(candidate.x + dx, candidate.y + dy));
      if (!entry) continue;
      if (Array.isArray(entry)) {
        for (let i = 0; i < entry.length; i++) {
          const existing = entry[i];
          if (ignore && ignore.has(existing.id)) continue;
          const eDef = getBuildableDef(existing.type);
          if (!eDef) continue;
          if (allowBeltSwap && eDef.kind === 'belt') continue;
          return {
            kind: 'building-overlap',
            message: `与已有「${eDef.nameZh}」占地冲突`,
          };
        }
      } else {
        if (ignore && ignore.has(entry.id)) continue;
        const eDef = getBuildableDef(entry.type);
        if (!eDef) continue;
        if (allowBeltSwap && eDef.kind === 'belt') continue;
        return {
          kind: 'building-overlap',
          message: `与已有「${eDef.nameZh}」占地冲突`,
        };
      }
    }
  }
  return null;
}

/** Find all buildings that overlap a given footprint on a floor — O(w*d) via spatial index */
export function findOverlappingBuildings(
  doc: BlueprintDocument,
  x: number,
  y: number,
  w: number,
  d: number,
  floor: number,
  ignoreIds?: Set<string>
): PlacedBuilding[] {
  const idx = getBuildingSpatialIndex(doc.buildings);
  const cellMap = idx.buildingCellByFloor.get(floor);
  if (!cellMap) return [];

  const hits: PlacedBuilding[] = [];
  const seen = new Set<string>();
  for (let dx = 0; dx < w; dx++) {
    for (let dy = 0; dy < d; dy++) {
      const entry = cellMap.get(packCellKey(x + dx, y + dy));
      if (!entry) continue;
      if (Array.isArray(entry)) {
        for (let i = 0; i < entry.length; i++) {
          const b = entry[i];
          if ((ignoreIds && ignoreIds.has(b.id)) || seen.has(b.id)) continue;
          seen.add(b.id);
          hits.push(b);
        }
      } else {
        if ((ignoreIds && ignoreIds.has(entry.id)) || seen.has(entry.id)) continue;
        seen.add(entry.id);
        hits.push(entry);
      }
    }
  }
  return hits;
}

/** Find all buildings resting inside a station module's bounds (across its floors) — floor-indexed */
export function findBuildingsInsideModule(doc: BlueprintDocument, mod: PlacedModule): PlacedBuilding[] {
  const def = getModuleDef(mod.type);
  if (!def) return [];
  const [minX, minY, maxX, maxY] = getModuleBoundsM(mod, def);
  const idx = getBuildingSpatialIndex(doc.buildings);
  const out: PlacedBuilding[] = [];
  for (let df = 0; df < def.sizeUnits[2]; df++) {
    const floorBlds = idx.buildingsByFloor.get(mod.floor + df);
    if (!floorBlds) continue;
    for (let i = 0; i < floorBlds.length; i++) {
      const b = floorBlds[i];
      const bDef = getBuildableDef(b.type);
      if (!bDef) continue;
      const [cx, cy] = getBuildingCenterM(b, bDef);
      if (cx >= minX && cx <= maxX && cy >= minY && cy <= maxY) {
        out.push(b);
      }
    }
  }
  return out;
}

export interface WorldMachinePort {
  port: MachinePortDef;
  worldX: number; // exact edge point in world meters
  worldY: number;
  side: CardinalSide;
  outsideCellX: number; // adjacent 1m cell directly outside this port
  outsideCellY: number;
  enabled: boolean;
}

/**
 * Build 26885430 binary-verified underground belt maximum grid span (`exit - entry`):
 * Native `UUndergroundBeltObject` stores `Length = clamp(Length, 2, MaxLength)` (total endpoint-inclusive cells),
 * so canonical `span = Length - 1` has maximum `MaxLength - 1` (T1: 7, T2: 9, T3: 11).
 */
export function getUndergroundMaxSpan(def?: BuildableDef | null): number {
  return Math.max(1, (def?.maxLength ?? 8) - 1);
}

/** Return whether a given port on `def` supports being enabled/disabled by the player in the UI. */
export function isPortToggleable(def: BuildableDef, port: MachinePortDef): boolean {
  if (!def.configurablePorts) return false;
  // Splitter's single input port is fixed always-on; only its 3 output ports can be toggled.
  if (def.kind === 'splitter') return port.role === 'out';
  // Belt Balancer lanes are not player-toggled in the UI (priority & item filter only),
  // though native PortStates can still carry disabled output lanes losslessly via `isPortStateSerializable`.
  if (def.kind === 'balancer') return false;
  return true;
}

/**
 * Return whether `port` has a native `PortStates` entry serialized in `.sav` (Build 26885430 `USplitterObject::OnPostLoad`
 * initializes `PortStates` for all output ports on BOTH Splitters and Balancers).
 */
export function isPortStateSerializable(def: BuildableDef, port: MachinePortDef): boolean {
  if (def.kind === 'splitter' || def.kind === 'balancer') return port.role === 'out';
  if (!def.configurablePorts) return false;
  return true;
}

export function getToggleablePorts(def: BuildableDef): MachinePortDef[] {
  return def.ports.filter((p) => isPortToggleable(def, p));
}

/** Compute world positions and enabled states of all ports on a placed building */
export function getBuildingWorldPorts(b: PlacedBuilding, def: BuildableDef): WorldMachinePort[] {
  const [cx, cy] = getBuildingCenterM(b, def);
  const disabled = new Set(b.disabledPorts ?? []);
  return def.ports.map((port) => {
    const lx = port.hx * 0.5;
    const ly = port.hy * 0.5;
    const [rx, ry] = rotateVec2(lx, ly, b.rotation);
    const side = rotateSide(port.side, b.rotation);
    const [dx, dy] = sideToDelta(side);
    const wx = cx + rx;
    const wy = cy + ry;
    const canDisable = isPortStateSerializable(def, port);
    return {
      port,
      worldX: wx,
      worldY: wy,
      side,
      outsideCellX: Math.floor(wx + dx * 0.5),
      outsideCellY: Math.floor(wy + dy * 0.5),
      enabled: canDisable ? !disabled.has(port.index) : true,
    };
  });
}

export interface UndergroundLink {
  fromId: string;
  toId: string;
  floor: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  tier: 1 | 2 | 3;
}

/**
 * Compute underground belt links:
 * 1. Explicit encoded pairs (`undergroundPartnerId`) take priority — supports multiple parallel/braided
 *    underground belts sharing the exact same straight line with zero ambiguity!
 * 2. Fallback for legacy/unencoded blueprints pairs remaining undergrounds same-tier first, then nearest
 *    inline matching 'out' within `maxLength` (default 8 cells).
 */
const undergroundLinksCache = new WeakMap<PlacedBuilding[], UndergroundLink[]>();

export function computeUndergroundLinks(doc: BlueprintDocument): UndergroundLink[] {
  const cached = undergroundLinksCache.get(doc.buildings);
  if (cached) return cached;
  const undergrounds = getBuildingSpatialIndex(doc.buildings).undergrounds;
  const byId = new Map(undergrounds.map((u) => [u.id, u]));
  const links: UndergroundLink[] = [];
  const used = new Set<string>();

  const isInlineValid = (entry: PlacedBuilding, exit: PlacedBuilding, maxSpan: number): boolean => {
    if (entry.id === exit.id) return false;
    if (entry.type !== exit.type) return false;
    if (entry.floor !== exit.floor || entry.rotation !== exit.rotation) return false;
    if (entry.undergroundMode === 'out' || exit.undergroundMode !== 'out') return false;
    const [dx, dy] = rotationToDelta(entry.rotation);
    const rx = exit.x - entry.x;
    const ry = exit.y - entry.y;
    const along = rx * dx + ry * dy;
    const perp = Math.abs(rx * dy - ry * dx);
    return perp === 0 && along >= 1 && along <= maxSpan;
  };

  // Pass 1: Explicit encoded pairs (undergroundPartnerId)
  for (const entry of undergrounds) {
    if (used.has(entry.id) || entry.undergroundMode === 'out' || !entry.undergroundPartnerId) continue;
    const partner = byId.get(entry.undergroundPartnerId);
    if (!partner || used.has(partner.id)) continue;
    const def = getBuildableDef(entry.type)!;
    const maxSpan = getUndergroundMaxSpan(def);
    if (!isInlineValid(entry, partner, maxSpan)) continue;
    used.add(entry.id);
    used.add(partner.id);
    links.push({
      fromId: entry.id,
      toId: partner.id,
      floor: entry.floor,
      x1: entry.x + 0.5,
      y1: entry.y + 0.5,
      x2: partner.x + 0.5,
      y2: partner.y + 0.5,
      tier: def.tier,
    });
  }

  const exitsByCell = new Map<string, PlacedBuilding[]>();
  for (const candidate of undergrounds) {
    if (used.has(candidate.id) || candidate.undergroundMode !== 'out') continue;
    if (candidate.undergroundPartnerId && byId.has(candidate.undergroundPartnerId)) continue;
    const key = `${candidate.floor}|${candidate.rotation}|${packCellKey(candidate.x, candidate.y)}`;
    const list = exitsByCell.get(key);
    if (list) list.push(candidate);
    else exitsByCell.set(key, [candidate]);
  }

  // Pass 2: Backward-compatible fallback for unencoded undergrounds (strict same type within maxSpan)
  for (const entry of undergrounds) {
    if (used.has(entry.id) || entry.undergroundMode === 'out') continue;
    const def = getBuildableDef(entry.type)!;
    const [dx, dy] = rotationToDelta(entry.rotation);
    const maxSpan = getUndergroundMaxSpan(def);
    let best: PlacedBuilding | null = null;

    search: for (let along = 1; along <= maxSpan; along++) {
      const x = entry.x + dx * along;
      const y = entry.y + dy * along;
      const candidates = exitsByCell.get(`${entry.floor}|${entry.rotation}|${packCellKey(x, y)}`);
      if (!candidates) continue;
      for (const candidate of candidates) {
        if (candidate.id === entry.id || used.has(candidate.id)) continue;
        if (candidate.type === entry.type) {
          best = candidate;
          break search;
        }
      }
    }

    if (best) {
      used.add(entry.id);
      used.add(best.id);
      links.push({
        fromId: entry.id,
        toId: best.id,
        floor: entry.floor,
        x1: entry.x + 0.5,
        y1: entry.y + 0.5,
        x2: best.x + 0.5,
        y2: best.y + 0.5,
        tier: def.tier,
      });
    }
  }
  undergroundLinksCache.set(doc.buildings, links);
  return links;
}

/** Find building covering a 1m world cell (x, y) on `floor` — O(1) via spatial index */
export function findBuildingAtCell(
  doc: BlueprintDocument,
  cellX: number,
  cellY: number,
  floor: number
): PlacedBuilding | null {
  const cellMap = getBuildingSpatialIndex(doc.buildings).buildingCellByFloor.get(floor);
  if (!cellMap) return null;
  const entry = cellMap.get(packCellKey(cellX, cellY));
  if (!entry) return null;
  return Array.isArray(entry) ? entry[0] ?? null : entry;
}

/** Compute connected floors present in the document */
export function getDocumentFloorRange(doc: BlueprintDocument): { min: number; max: number } {
  let min = 0;
  let max = 0;
  for (const m of doc.modules) {
    const def = getModuleDef(m.type);
    const span = def?.sizeUnits[2] ?? 1;
    if (m.floor < min) min = m.floor;
    if (m.floor + span - 1 > max) max = m.floor + span - 1;
  }
  for (const b of doc.buildings) {
    if (b.floor < min) min = b.floor;
    if (b.floor > max) max = b.floor;
  }
  return { min, max };
}

/** World axis along which a reflection flips coordinates ('x': X -> -X, 'y': Y -> -Y). */
export type MirrorAxis = 'x' | 'y';

export function mirrorVec2(x: number, y: number, axis: MirrorAxis): [number, number] {
  return axis === 'x' ? [-x, y] : [x, -y];
}

export function mirrorSide(side: CardinalSide, axis: MirrorAxis): CardinalSide {
  if (axis === 'x') {
    if (side === 'E') return 'W';
    if (side === 'W') return 'E';
    return side;
  }
  if (side === 'N') return 'S';
  if (side === 'S') return 'N';
  return side;
}

/** Reflect a cardinal direction (0=E, 1=S, 2=W, 3=N) across the given world axis. */
export function flipDirection(rot: Rotation, axis: MirrorAxis): Rotation {
  const n = normalizeRotation(rot);
  if (axis === 'x') {
    if (n === 0) return 2;
    if (n === 2) return 0;
    return n;
  }
  if (n === 1) return 3;
  if (n === 3) return 1;
  return n;
}

/**
 * Class-level exact mirrored rotation for any building derived purely from footprint + port geometry
 * (handles diagonal-port buildings like DAT_QuantumSciLab with zero hardcoded IDs).
 */
export function getMirroredBuildingRotation(
  def: BuildableDef | undefined,
  rot: Rotation,
  axis: MirrorAxis
): Rotation {
  const cur = normalizeRotation(rot);
  const base = flipDirection(cur, axis);
  if (!def) return base;
  const [w0, d0] = getBuildingSizeCells(def, cur);
  const candidates: Rotation[] = [base, ...([0, 1, 2, 3] as Rotation[]).filter((r) => r !== base)];

  for (const cand of candidates) {
    const [wc, dc] = getBuildingSizeCells(def, cand);
    if (wc !== w0 || dc !== d0) continue;
    if (def.ports.length === 0) return cand;
    const invCand = normalizeRotation(4 - cand);
    let ok = true;
    for (let i = 0; i < def.ports.length; i++) {
      const p = def.ports[i];
      const [wx, wy] = rotateVec2(p.hx, p.hy, cur);
      const [mx, my] = mirrorVec2(wx, wy, axis);
      const [lx, ly] = rotateVec2(mx, my, invCand);
      const expectedSide = mirrorSide(rotateSide(p.side, cur), axis);
      const hit = def.ports.find(
        (q) => q.hx === lx && q.hy === ly && q.role === p.role && rotateSide(q.side, cand) === expectedSide
      );
      if (!hit) {
        ok = false;
        break;
      }
    }
    if (ok) return cand;
  }
  return base;
}

/**
 * Class-level exact mirrored rotation for any station module derived purely from `sizeUnits`,
 * `blockBoundsM` pivot offset, and `connectors` (handles diagonal modules like BPO_StationCorner_01
 * and asymmetric docks like BPO_Dock_2 with zero hardcoded IDs).
 */
export function getMirroredModuleRotation(
  def: StationModuleDef | undefined,
  rot: Rotation,
  axis: MirrorAxis
): Rotation {
  const cur = normalizeRotation(rot);
  const base = flipDirection(cur, axis);
  if (!def || !def.canRotate) return cur;
  const [wu0, du0] = getModuleSizeUnits(def, cur);
  const [ox, oy] = getModuleOriginOffsetM(def);
  const candidates: Rotation[] = [base, ...([0, 1, 2, 3] as Rotation[]).filter((r) => r !== base)];

  for (const cand of candidates) {
    const [wuc, duc] = getModuleSizeUnits(def, cand);
    if (wuc !== wu0 || duc !== du0) continue;
    if (def.connectors.length === 0) return cand;
    const invCand = normalizeRotation(4 - cand);
    let ok = true;
    for (let i = 0; i < def.connectors.length; i++) {
      const c = def.connectors[i];
      const [wx, wy] = rotateVec2(c.gx * 4 - ox, c.gy * 4 - oy, cur);
      const [mx, my] = mirrorVec2(wx, wy, axis);
      const [tx, ty] = rotateVec2(mx, my, invCand);
      const isVertical = c.type.startsWith('Vertical');
      const mWorldRot = isVertical ? c.rotation : flipDirection(normalizeRotation(c.rotation + cur), axis);
      const expectedLocalRot = isVertical ? c.rotation : normalizeRotation(mWorldRot - cand);
      const hit = def.connectors.find(
        (q) =>
          q.type === c.type &&
          q.floorOffset === c.floorOffset &&
          Math.abs(q.gx * 4 - ox - tx) < 0.1 &&
          Math.abs(q.gy * 4 - oy - ty) < 0.1 &&
          (isVertical || q.rotation === expectedLocalRot)
      );
      if (!hit) {
        ok = false;
        break;
      }
    }
    if (ok) return cand;
  }
  return base;
}

/** Remap a building's local port index when mirroring across `axis` from `rot` to `nextRot`. */
export function remapPortIndexMirror(
  def: BuildableDef | undefined,
  rot: Rotation,
  nextRot: Rotation,
  axis: MirrorAxis,
  portIndex: number
): number {
  if (!def) return portIndex;
  const src = def.ports.find((p) => p.index === portIndex);
  if (!src) return portIndex;
  const [wx, wy] = rotateVec2(src.hx, src.hy, rot);
  const [mx, my] = mirrorVec2(wx, wy, axis);
  const [lx, ly] = rotateVec2(mx, my, normalizeRotation(4 - nextRot));
  const hit = def.ports.find((p) => p.hx === lx && p.hy === ly);
  return hit ? hit.index : portIndex;
}

/** Remap a dock module's per-port filter config when mirroring across `axis` from `rot` to `nextRot`. */
export function remapDockPortsMirror(
  def: StationModuleDef | undefined,
  rot: Rotation,
  nextRot: Rotation,
  axis: MirrorAxis,
  dockPorts: PlacedModule['dockPorts']
): PlacedModule['dockPorts'] {
  if (!dockPorts || dockPorts.length === 0) return undefined;
  const cloned = dockPorts.map((p) => ({ ...p }));
  if (!def) return cloned;
  const portDefs = getModuleDockPortDefs(def);
  if (portDefs.length === 0) return cloned;
  const invNextRot = normalizeRotation(4 - nextRot);
  return cloned
    .map((p) => {
      const src = portDefs.find((pd) => pd.portIndex === p.portIndex);
      if (!src) return p;
      const [wx, wy] = rotateVec2(src.localX, src.localY, rot);
      const [mx, my] = mirrorVec2(wx, wy, axis);
      const [lx, ly] = rotateVec2(mx, my, invNextRot);
      const hit = portDefs.find(
        (pd) => Math.abs(pd.localX - lx) < 0.01 && Math.abs(pd.localY - ly) < 0.01
      );
      return hit ? { ...p, portIndex: hit.portIndex } : p;
    })
    .sort((a, b) => a.portIndex - b.portIndex);
}
