import * as THREE from 'three';
import type { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import type { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import {
  findActivePendingUndergroundEntry,
  getMatchingUndergroundType,
  resolveUndergroundExitTarget,
  type BeltCellSpec,
} from '../core/belt-router';
import { computePreviewBeltInMask, type PreviewOverlaySegment } from '../core/belt-topology';
import { getBuildableDef, getItemIconUrl, getItemShortCode, getModuleDef, getRecipeDef } from '../core/catalog';
import { getBlueprintBoundsM } from '../core/commands';
import {
  areWorldConnectorsMated,
  buildingChunkCoord,
  buildMultiFloorCageSegments,
  collectOpenGhostConnectors,
  computeUndergroundLinks,
  findBuildingAtCell,
  findModuleAtWorldPoint,
  FLOOR_VISUAL_SPACING,
  getBuildingCenterM,
  getBuildingSizeCells,
  getBuildingSpatialIndex,
  getCachedOpenGhostConnectors,
  getDocCategory,
  getDocSpatialIndex,
  getFrameGridSpec,
  getModuleBoundsM,
  getModuleCenterM,
  getModuleSizeUnits,
  getModuleSpatialIndex,
  getModuleWireframeHeight,
  getModuleWorldConnectors,
  getModuleWorldLogisticsPorts,
  getUndergroundMaxSpan,
  getWorldConnectorKey,
  getWorldConnectorVisualRotation,
  packBuildingChunkKey,
  packCellKey,
  rotateVec2,
  rotationToDelta,
  STATION_UNIT_M,
  validateBuildingPlacement,
  validateModulePlacement,
  type WorldConnector,
} from '../core/geometry';
import type {
  ActiveTool,
  BlueprintCategory,
  BlueprintDocument,
  OtherLayerMode,
  PlacedBuilding,
  PlacedModule,
  SelectionLayerMode,
  SelectionState,
  StationFloorSurfaceDef,
  StationModuleDef,
  ViewMode,
} from '../core/types';
import {
  computeBoundedInfoFade,
  computeDomainExtrusionScale,
  computeNormalizedDetailLod,
  computeNormalizedMicroLod,
  resolveFloorOptics,
  resolveSemanticInfoRadiusM,
  type FloorOpticsResult,
  type SemanticInfoKind,
} from '../core/visual-optics';
import { BeltInstancedFloorLayer, createBeltShaderMaterial } from './belt-instanced-layer';
import { CadCameraRig } from './camera-rig';
import {
  CrispLineBatcher,
  createCrispLineSegments,
  createStampGhostLineSegments,
  getDefaultLineRenderOrder,
  setLineViewportResolution,
  type CrispLineLodTier,
  type CrispLineOptions,
} from './crisp-lines';
import { DoorwayOverlayLayer } from './doorway-overlay-shader';
import {
  buildFlushPortMarker,
  buildIndustrialDockGantryArt,
  buildMachineLineArt,
  buildShipModuleArt,
  buildStationModuleArt,
  emitBeltLocalRailsForMask,
} from './line-art';
import { CadPerfMetrics, type CadPerfSnapshot } from './perf-metrics';
import { createRoundedGridOverlay } from './rounded-grid-shader';
import { createStampGhostMeshMaterial, StampGhostTemplate } from './stamp-ghost';
import { CAD_THEMES, type CadThemeId, type CadThemePalette } from './theme';

export type BoxSelectMode = 'replace' | 'add' | 'sub' | 'demolish';

export interface SceneRenderState {
  doc: BlueprintDocument;
  theme: CadThemeId;
  viewMode: ViewMode;
  focusFloor: number;
  otherLayerMode: OtherLayerMode;
  selection: SelectionState;
  selectionLayerMode: SelectionLayerMode;
  activeTool: ActiveTool;
  cursorWorld: { x: number; y: number } | null;
  beltPreview: BeltCellSpec[];
  boxSelectRect: { minX: number; minY: number; maxX: number; maxY: number } | null;
  forceReplaceHeld: boolean;
  simulationIssues?: Array<{
    floor: number;
    x: number;
    y: number;
    severity: 'error' | 'warn';
    code?: string;
    active?: boolean;
  }>;
}

const _projScreenMat = new THREE.Matrix4();
const _labelWorldPos = new THREE.Vector3();
const _frustum = new THREE.Frustum();
const _fallbackFogColor = new THREE.Color(0x090d16);
const SHARED_LABEL_PLANE_GEO = (() => {
  const geo = new THREE.PlaneGeometry(1, 0.375);
  geo.rotateX(-Math.PI / 2);
  return geo;
})();

function packMachineBucketKey(floor: number, chunkKey: number): string {
  return `${floor}|${chunkKey}`;
}

const labelTextureCache = new Map<string, THREE.CanvasTexture>();
const iconBadgeTextureCache = new Map<string, THREE.CanvasTexture>();
const loadedIconImages = new Map<string, HTMLImageElement>();
const pendingIconCallbacks = new Map<string, Array<(img: HTMLImageElement) => void>>();

/**
 * Dyson Sphere Program (DSP)-inspired high-DPI centered circular icon badge (256x256):
 * - Soft translucent radial backing + crisp hairline ring keeps dark metallic icons razor-sharp
 *   over CAD wireframes without heavy boxy clutter.
 * - Rendered on an always-camera-facing THREE.Sprite (depthTest: false, renderOrder: 25) so
 *   machine roof geometry never slices through the icon and oblique views never cause foreshortening blur.
 */
function drawIconBadgeCanvas(
  canvas: HTMLCanvasElement,
  itemId: string,
  palette: CadThemePalette,
  img: HTMLImageElement | null
): void {
  const ctx = canvas.getContext('2d')!;
  const s = canvas.width;
  const c = s / 2;
  ctx.clearRect(0, 0, s, s);
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const r = s * 0.445;

  // Soft translucent circular radial backing (DSP-style floating hologram disc)
  const grad = ctx.createRadialGradient(c, c, r * 0.12, c, c, r);
  if (palette.isLight) {
    grad.addColorStop(0, 'rgba(255, 255, 255, 0.94)');
    grad.addColorStop(0.78, 'rgba(246, 250, 255, 0.88)');
    grad.addColorStop(1, 'rgba(232, 240, 250, 0.78)');
  } else {
    grad.addColorStop(0, 'rgba(13, 21, 34, 0.88)');
    grad.addColorStop(0.78, 'rgba(9, 15, 25, 0.80)');
    grad.addColorStop(1, 'rgba(7, 12, 20, 0.62)');
  }
  ctx.beginPath();
  ctx.arc(c, c, r, 0, Math.PI * 2);
  ctx.fillStyle = grad;
  ctx.fill();

  // Crisp delicate outer hairline ring
  ctx.lineWidth = 4;
  ctx.strokeStyle = palette.isLight ? 'rgba(66, 88, 118, 0.56)' : 'rgba(168, 204, 240, 0.58)';
  ctx.stroke();

  if (img && img.complete && img.naturalWidth > 0) {
    const imgPad = Math.round(s * 0.135);
    const drawSize = s - imgPad * 2;
    ctx.save();
    ctx.filter = palette.isLight ? 'contrast(1.06)' : 'brightness(1.13) contrast(1.12)';
    ctx.shadowColor = palette.isLight ? 'rgba(15, 25, 42, 0.18)' : 'rgba(0, 0, 0, 0.65)';
    ctx.shadowBlur = 10;
    ctx.shadowOffsetY = 2;
    ctx.drawImage(img, imgPad, imgPad, drawSize, drawSize);
    ctx.restore();
  } else {
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = palette.labelTitleHex;
    ctx.font = '600 72px "JetBrains Mono", Consolas, sans-serif';
    ctx.fillText(getItemShortCode(itemId).slice(0, 3), c, c + 3, s * 0.68);
  }
  ctx.restore();
}

function getIconBadgeTexture(
  itemId: string,
  palette: CadThemePalette,
  maxAniso = 8
): THREE.CanvasTexture {
  const key = `${palette.id}||icon-dsp||${itemId}`;
  const cached = iconBadgeTextureCache.get(key);
  if (cached) return cached;

  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;

  const existingImg = loadedIconImages.get(itemId) ?? null;
  drawIconBadgeCanvas(canvas, itemId, palette, existingImg);

  const tex = new THREE.CanvasTexture(canvas);
  tex.anisotropy = Math.min(16, Math.max(4, maxAniso));
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  iconBadgeTextureCache.set(key, tex);

  const url = !existingImg ? getItemIconUrl(itemId) : null;
  if (url && typeof Image !== 'undefined') {
    const onReady = (img: HTMLImageElement) => {
      drawIconBadgeCanvas(canvas, itemId, palette, img);
      tex.needsUpdate = true;
    };
    const queue = pendingIconCallbacks.get(itemId);
    if (queue) {
      queue.push(onReady);
    } else {
      pendingIconCallbacks.set(itemId, [onReady]);
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => {
        loadedIconImages.set(itemId, img);
        const cbs = pendingIconCallbacks.get(itemId);
        pendingIconCallbacks.delete(itemId);
        if (cbs) {
          for (const cb of cbs) cb(img);
        }
      };
      img.onerror = () => {
        pendingIconCallbacks.delete(itemId);
      };
      img.src = url;
    }
  }

  return tex;
}

function getLabelTexture(
  title: string,
  subtitle: string | null,
  palette: CadThemePalette,
  maxAniso = 8
): THREE.CanvasTexture {
  const key = `${palette.id}||${title}||${subtitle ?? ''}`;
  const cached = labelTextureCache.get(key);
  if (cached) return cached;

  // 512x192 cuts VRAM and first-switch upload cost by 4x while staying crisp with mipmaps + anisotropy
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 192;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = palette.labelTitleHex;
  ctx.font = '500 42px "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
  const yTitle = subtitle ? 66 : 96;
  ctx.fillText(title.slice(0, 10), 256, yTitle, 470);

  if (subtitle) {
    ctx.fillStyle = palette.labelSubHex;
    ctx.font = '400 33px "JetBrains Mono", Consolas, "Microsoft YaHei", monospace';
    ctx.fillText(subtitle.slice(0, 14), 256, 133, 470);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.anisotropy = Math.min(8, Math.max(4, maxAniso));
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  labelTextureCache.set(key, tex);
  return tex;
}

/**
 * Creates a clean 2D XZ floor surface polygon.
 * Note: Three.js Shape in XY rotated by -PI/2 around X maps (x, y) -> (x, 0, -y).
 * For 'corner-ws' (W & S connectors, NE panoramic window bevel): symmetric 45° line lx - ly = 3.0!
 */
function createFloorShapeGeometry(surf: StationFloorSurfaceDef, bevelC = 3.0): THREE.ShapeGeometry {
  const shape = new THREE.Shape();
  if (surf.shape === 'corner-ws') {
    const northCutX = THREE.MathUtils.clamp(surf.minY + bevelC, surf.minX + 1, surf.maxX - 1);
    const eastCutY = THREE.MathUtils.clamp(surf.maxX - bevelC, surf.minY + 1, surf.maxY - 1);
    shape.moveTo(surf.minX, -surf.minY);
    shape.lineTo(northCutX, -surf.minY);
    shape.lineTo(surf.maxX, -eastCutY);
    shape.lineTo(surf.maxX, -surf.maxY);
    shape.lineTo(surf.minX, -surf.maxY);
    shape.closePath();
  } else {
    shape.moveTo(surf.minX, -surf.minY);
    shape.lineTo(surf.maxX, -surf.minY);
    shape.lineTo(surf.maxX, -surf.maxY);
    shape.lineTo(surf.minX, -surf.maxY);
    shape.closePath();

    if (
      surf.shape === 'ring' &&
      surf.holeMinX !== undefined &&
      surf.holeMaxX !== undefined &&
      surf.holeMinY !== undefined &&
      surf.holeMaxY !== undefined
    ) {
      const hole = new THREE.Path();
      hole.moveTo(surf.holeMinX, -surf.holeMinY);
      hole.lineTo(surf.holeMinX, -surf.holeMaxY);
      hole.lineTo(surf.holeMaxX, -surf.holeMaxY);
      hole.lineTo(surf.holeMaxX, -surf.holeMinY);
      hole.closePath();
      shape.holes.push(hole);
    }
  }
  const geo = new THREE.ShapeGeometry(shape);
  geo.rotateX(-Math.PI / 2);
  return geo;
}

function edgesToPositions(edgeGeo: THREE.EdgesGeometry): number[] {
  const pos = edgeGeo.attributes.position;
  const out: number[] = [];
  for (let i = 0; i < pos.count; i++) {
    out.push(pos.getX(i), pos.getY(i), pos.getZ(i));
  }
  edgeGeo.dispose();
  return out;
}

function addDirectionalChevron(
  batch: CrispLineBatcher,
  size: number,
  color: number,
  opacity: number,
  x: number,
  y: number,
  z: number,
  rotation: number
): void {
  const pts = [
    -size * 0.45, 0, -size * 0.45, size * 0.5, 0, 0,
    size * 0.5, 0, 0, -size * 0.45, 0, size * 0.45,
  ];
  batch.addTransformed(pts, { color, opacity, widthPx: 1.25 }, x, y, z, -rotation * (Math.PI / 2));
}

type StationConnectorMarkMode = 'open' | 'mated' | 'ghost' | 'hint-match' | 'hint-dim';
type StationConnectorVariant = 'large' | 'xlarge' | 'side';

function getStationConnectorVariant(type: string): StationConnectorVariant {
  if (type === 'XLarge') return 'xlarge';
  if (type === 'LargeSide') return 'side';
  return 'large';
}

function getStationConnectorSpan(type: string): number {
  if (type === 'XLarge') return 18;
  if (type === 'LargeSide') return 6.0;
  return 5.2;
}

function getStationConnectorColor(type: string, palette: CadThemePalette): number {
  if (type === 'XLarge') return palette.connXLarge;
  if (type === 'LargeSide') return palette.connLargeSide;
  return palette.connLarge;
}

function getStationConnectorMarkPositions(
  span: number,
  mode: StationConnectorMarkMode,
  variant: StationConnectorVariant = 'large'
): number[] {
  const hs = span / 2;
  if (variant === 'side') {
    if (mode === 'mated') {
      return [
        -0.14, 0, -hs * 0.72, -0.14, 0, hs * 0.72,
        0.14, 0, -hs * 0.72, 0.14, 0, hs * 0.72,
      ];
    }
    if (mode === 'hint-match') {
      return [
        -0.36, 0, -hs, -0.36, 0, hs,
        -0.06, 0, -hs, -0.06, 0, hs,
        0.24, 0, -hs, 0.24, 0, hs,
        -0.48, 0, -hs, 0.92, 0, -hs,
        -0.48, 0, hs, 0.92, 0, hs,
        0.24, 0, -0.82, 1.55, 0, 0,
        1.55, 0, 0, 0.24, 0, 0.82,
        2.3, 0, 0, 4.2, 0, 0,
      ];
    }
    const arrowOut = mode === 'ghost' ? 0.98 : mode === 'hint-dim' ? 0.52 : 0.52;
    return [
      // Dual parallel flank rails + end cross-ties distinguish LargeSide drydock couplers from doorway Large brackets
      -0.06, 0, -hs, -0.06, 0, hs,
      -0.34, 0, -hs, -0.34, 0, hs,
      -0.34, 0, -hs, -0.06, 0, -hs,
      -0.34, 0, hs, -0.06, 0, hs,
      -0.06, 0, -0.46, arrowOut, 0, 0,
      arrowOut, 0, 0, -0.06, 0, 0.46,
    ];
  }
  if (mode === 'mated') return [0, 0, -hs * 0.72, 0, 0, hs * 0.72];
  if (mode === 'hint-match') {
    return [
      -0.1, 0, -hs, -0.1, 0, hs,
      0.22, 0, -hs, 0.22, 0, hs,
      -0.45, 0, -hs, 0.95, 0, -hs,
      -0.45, 0, hs, 0.95, 0, hs,
      0.22, 0, -0.85, 1.55, 0, 0,
      1.55, 0, 0, 0.22, 0, 0.85,
      2.3, 0, 0, 4.2, 0, 0,
    ];
  }
  const tickIn = 0.3;
  const arrowOut = mode === 'ghost' ? 1.0 : mode === 'hint-dim' ? 0.5 : 0.48;
  return [
    -0.06, 0, -hs, -0.06, 0, hs,
    -tickIn, 0, -hs, -0.06, 0, -hs,
    -tickIn, 0, hs, -0.06, 0, hs,
    -0.06, 0, -0.48, arrowOut, 0, 0,
    arrowOut, 0, 0, -0.06, 0, 0.48,
  ];
}

function getStationConnectorMarkOptions(
  color: number,
  opacity: number,
  mode: StationConnectorMarkMode
): CrispLineOptions {
  if (mode === 'mated') return { color, opacity: opacity * 0.55, widthPx: 1.0, lodTier: 'detail' };
  if (mode === 'hint-match') return { color, opacity: Math.min(1, opacity), widthPx: 1.45 };
  return { color, opacity, widthPx: mode === 'ghost' ? 1.4 : 1.08 };
}

function createStationConnectorMark(
  span: number,
  color: number,
  opacity: number,
  mode: StationConnectorMarkMode,
  variant: StationConnectorVariant = 'large'
): THREE.Object3D {
  return createCrispLineSegments(
    getStationConnectorMarkPositions(span, mode, variant),
    getStationConnectorMarkOptions(color, opacity, mode)
  );
}

function addStationConnectorMark(
  batch: CrispLineBatcher,
  span: number,
  color: number,
  opacity: number,
  mode: StationConnectorMarkMode,
  x: number,
  y: number,
  z: number,
  rotationY: number,
  variant: StationConnectorVariant = 'large'
): void {
  batch.addTransformed(
    getStationConnectorMarkPositions(span, mode, variant),
    getStationConnectorMarkOptions(color, opacity, mode),
    x,
    y,
    z,
    rotationY
  );
}

function connectorKey(x: number, y: number, floor: number): string {
  return `${Math.round(x * 2)},${Math.round(y * 2)},${floor}`;
}

type BatchLayer = 'flat' | 'extruded';
type BatchSubMode = 'always' | 'station' | 'building';

interface LineBucketAccum {
  layer: BatchLayer;
  subMode: BatchSubMode;
  color: number;
  widthPx: number;
  lodTier: CrispLineLodTier;
  dashed: boolean;
  dashSize: number;
  gapSize: number;
  alphaScale: number;
  positions: number[];
}

interface MeshBucketAccum {
  layer: BatchLayer;
  subMode: BatchSubMode;
  color: number;
  alphaScale: number;
  alwaysTransparent: boolean;
  doubleSide: boolean;
  positions: number[];
}

interface ManagedMaterialEntry {
  mat: THREE.Material;
  alphaScale: number;
  alwaysTransparent: boolean;
  isLine: boolean;
  lodTier?: CrispLineLodTier;
  obj?: THREE.Object3D;
}

interface LabelEntry {
  obj: THREE.Mesh | THREE.Sprite;
  kind: SemanticInfoKind;
  isBillboard: boolean;
  wx: number;
  wz: number;
  roofHeight: number;
  baseOffsetY: number;
  alphaScale: number;
}

/**
 * Per-floor batched render bucket.
 * Holds merged LineSegments2 + merged MeshBasicMaterial solids so changing focusFloor (Q/E),
 * otherLayerMode (V), viewMode, or selection requires ZERO geometry rebuild!
 */
class FloorRenderBucket {
  readonly floor: number;
  readonly baseY: number;
  readonly root = new THREE.Group();
  readonly flatAlways = new THREE.Group();
  readonly flatStation = new THREE.Group();
  readonly flatBuilding = new THREE.Group();
  readonly extrudedAlways = new THREE.Group();
  readonly stationNotes = new THREE.Group();
  readonly stationIcons = new THREE.Group();
  readonly buildingIcons = new THREE.Group();
  readonly buildingNotes = new THREE.Group();

  readonly materials: ManagedMaterialEntry[] = [];
  readonly labelEntries: LabelEntry[] = [];
  readonly worldBounds = new THREE.Box3();
  isEmpty = true;
  isDisposed = false;
  gpuWarmed = false;

  private lineAccums = new Map<string, LineBucketAccum>();
  private meshAccums = new Map<string, MeshBucketAccum>();
  private minX = Infinity;
  private minZ = Infinity;
  private maxX = -Infinity;
  private maxZ = -Infinity;
  private minYRel = 0;
  private maxYRel = 0;

  private appliedOpacity = -1;
  private appliedFillAtten = -1;
  private appliedDepthWrite: boolean | null = null;
  private appliedViewMode: ViewMode | null = null;
  private appliedDetailLod = -1;
  private appliedMicroLod = -1;
  private appliedExtrusion = -1;

  constructor(floor: number, private readonly floorSpacing = FLOOR_VISUAL_SPACING) {
    this.floor = floor;
    this.baseY = floor * floorSpacing;
    this.root.position.set(0, this.baseY, 0);
    // Keep extrudedAlways pivot cleanly above floor (+0.005) & machine base plate (+0.032) so 89° flat 2D lines never sink below floor!
    this.extrudedAlways.position.y = 0.038;
    this.root.add(
      this.flatAlways,
      this.flatStation,
      this.flatBuilding,
      this.extrudedAlways,
      this.stationNotes,
      this.stationIcons,
      this.buildingIcons,
      this.buildingNotes
    );
  }

  private expandBounds(x: number, yRel: number, z: number): void {
    if (x < this.minX) this.minX = x;
    if (x > this.maxX) this.maxX = x;
    if (z < this.minZ) this.minZ = z;
    if (z > this.maxZ) this.maxZ = z;
    if (yRel < this.minYRel) this.minYRel = yRel;
    if (yRel > this.maxYRel) this.maxYRel = yRel;
  }

  addLineSegments(
    pts: number[],
    layer: BatchLayer,
    subMode: BatchSubMode,
    opts: {
      color: number;
      widthPx?: number;
      lodTier?: CrispLineLodTier;
      dashed?: boolean;
      dashSize?: number;
      gapSize?: number;
      alphaScale?: number;
    }
  ): void {
    if (pts.length < 6) return;
    const widthPx = Math.round((opts.widthPx ?? 1.2) * 20) / 20;
    const lodTier = opts.lodTier ?? 'primary';
    const dashed = Boolean(opts.dashed);
    const dashSize = opts.dashSize ?? 0.35;
    const gapSize = opts.gapSize ?? 0.28;
    const alphaScale = Math.round((opts.alphaScale ?? 1.0) * 100) / 100;
    const key = `${layer}|${subMode}|${opts.color}|${widthPx}|${lodTier}|${dashed ? `${dashSize}:${gapSize}` : 'S'}|${alphaScale}`;
    let acc = this.lineAccums.get(key);
    if (!acc) {
      acc = {
        layer,
        subMode,
        color: opts.color,
        widthPx,
        lodTier,
        dashed,
        dashSize,
        gapSize,
        alphaScale,
        positions: [],
      };
      this.lineAccums.set(key, acc);
    }
    const out = acc.positions;
    for (let i = 0; i < pts.length; i += 3) {
      const x = pts[i];
      const y = pts[i + 1];
      const z = pts[i + 2];
      out.push(x, y, z);
      this.expandBounds(x, y, z);
    }
  }

  addRawTriangles(
    pts: number[],
    layer: BatchLayer,
    subMode: BatchSubMode,
    color: number,
    alphaScale = 0.92,
    alwaysTransparent = false,
    doubleSide = false
  ): void {
    if (pts.length < 9) return;
    const aScale = Math.round(alphaScale * 100) / 100;
    const key = `${layer}|${subMode}|${color}|${aScale}|${alwaysTransparent ? 1 : 0}|${doubleSide ? 1 : 0}`;
    let acc = this.meshAccums.get(key);
    if (!acc) {
      acc = {
        layer,
        subMode,
        color,
        alphaScale: aScale,
        alwaysTransparent,
        doubleSide,
        positions: [],
      };
      this.meshAccums.set(key, acc);
    }
    const out = acc.positions;
    for (let i = 0; i < pts.length; i += 3) {
      const x = pts[i];
      const y = pts[i + 1];
      const z = pts[i + 2];
      out.push(x, y, z);
      this.expandBounds(x, y, z);
    }
  }

  addGeometryTriangles(
    geo: THREE.BufferGeometry,
    matrix: THREE.Matrix4,
    layer: BatchLayer,
    subMode: BatchSubMode,
    color: number,
    alphaScale = 0.98,
    alwaysTransparent = false,
    doubleSide = false
  ): void {
    const posAttr = geo.attributes.position;
    if (!posAttr || posAttr.count < 3) return;
    const aScale = Math.round(alphaScale * 100) / 100;
    const key = `${layer}|${subMode}|${color}|${aScale}|${alwaysTransparent ? 1 : 0}|${doubleSide ? 1 : 0}`;
    let acc = this.meshAccums.get(key);
    if (!acc) {
      acc = {
        layer,
        subMode,
        color,
        alphaScale: aScale,
        alwaysTransparent,
        doubleSide,
        positions: [],
      };
      this.meshAccums.set(key, acc);
    }
    const out = acc.positions;
    const v = new THREE.Vector3();
    const index = geo.index;
    if (index) {
      for (let i = 0; i < index.count; i++) {
        const idx = index.getX(i);
        v.fromBufferAttribute(posAttr, idx).applyMatrix4(matrix);
        out.push(v.x, v.y, v.z);
        this.expandBounds(v.x, v.y, v.z);
      }
    } else {
      for (let i = 0; i < posAttr.count; i++) {
        v.fromBufferAttribute(posAttr, i).applyMatrix4(matrix);
        out.push(v.x, v.y, v.z);
        this.expandBounds(v.x, v.y, v.z);
      }
    }
  }

  /**
   * Flattens an entire temporary Object3D subtree (produced by line-art builders) into this floor's merged buffers
   * and disposes the temporary geometries/materials immediately!
   */
  ingestObject(
    obj: THREE.Object3D,
    extrudeSubtree: THREE.Object3D | null,
    subMode: BatchSubMode = 'always'
  ): void {
    obj.updateMatrixWorld(true);
    const invFlatOffset = new THREE.Matrix4().makeTranslation(0, -this.baseY, 0);
    const invExtrudeOffset = new THREE.Matrix4().makeTranslation(0, -(this.baseY + 0.038), 0);
    const relMat = new THREE.Matrix4();
    const v = new THREE.Vector3();

    const isInsideExtrude = (node: THREE.Object3D): boolean => {
      if (!extrudeSubtree) return false;
      let cur: THREE.Object3D | null = node;
      while (cur) {
        if (cur === extrudeSubtree) return true;
        cur = cur.parent;
      }
      return false;
    };

    obj.traverse((node) => {
      const rawPts = node.userData?.rawPositions as number[] | undefined;
      if (rawPts && rawPts.length >= 6) {
        const opts = (node.userData.lineOpts ?? {}) as CrispLineOptions;
        const layer: BatchLayer = isInsideExtrude(node) ? 'extruded' : 'flat';
        relMat.multiplyMatrices(layer === 'extruded' ? invExtrudeOffset : invFlatOffset, node.matrixWorld);
        const transformed: number[] = new Array(rawPts.length);
        for (let i = 0; i < rawPts.length; i += 3) {
          v.set(rawPts[i], rawPts[i + 1], rawPts[i + 2]).applyMatrix4(relMat);
          transformed[i] = v.x;
          transformed[i + 1] = v.y;
          transformed[i + 2] = v.z;
        }
        this.addLineSegments(transformed, layer, subMode, {
          color: opts.color ?? 0xcbd8e6,
          widthPx: opts.widthPx,
          lodTier: opts.lodTier,
          dashed: opts.dashed,
          dashSize: opts.dashSize,
          gapSize: opts.gapSize,
          alphaScale: opts.opacity ?? 1.0,
        });
        return;
      }

      if ((node as THREE.Mesh).isMesh && !(node as LineSegments2).isLineSegments2) {
        const mesh = node as THREE.Mesh;
        const mat = mesh.material as THREE.MeshBasicMaterial | undefined;
        if (!mat || mat.map) return; // Labels are added separately
        const layer: BatchLayer = isInsideExtrude(node) ? 'extruded' : 'flat';
        relMat.multiplyMatrices(layer === 'extruded' ? invExtrudeOffset : invFlatOffset, node.matrixWorld);
        this.addGeometryTriangles(
          mesh.geometry,
          relMat,
          layer,
          subMode,
          mat.color.getHex(),
          mat.opacity,
          mat.opacity < 0.94,
          mat.side === THREE.DoubleSide
        );
      }
    });

    // Dispose temporary geometries & materials immediately
    obj.traverse((node) => {
      if ((node as THREE.Mesh).geometry) {
        (node as THREE.Mesh).geometry.dispose();
      }
      const m = (node as THREE.Mesh).material;
      if (Array.isArray(m)) m.forEach((x) => x.dispose());
      else if (m) m.dispose();
    });
  }

  addLabel(
    kind: 'stationNote' | 'stationIcon' | 'buildingIcon' | 'buildingNote',
    tex: THREE.CanvasTexture,
    width: number,
    cx: number,
    cz: number,
    baseOffsetY: number,
    roofHeight: number,
    alphaScale: number
  ): void {
    const isIcon = kind === 'stationIcon' || kind === 'buildingIcon';
    let obj: THREE.Mesh | THREE.Sprite;
    if (isIcon) {
      // DSP-style always-camera-facing centered sprite rendered cleanly above building wireframes
      const mat = new THREE.SpriteMaterial({
        map: tex,
        transparent: true,
        opacity: alphaScale,
        depthTest: false,
        depthWrite: false,
        sizeAttenuation: true,
      });
      const sprite = new THREE.Sprite(mat);
      sprite.scale.set(width, width, 1);
      sprite.position.set(cx, baseOffsetY + roofHeight, cz);
      sprite.renderOrder = 25;
      obj = sprite;
    } else {
      const mat = new THREE.MeshBasicMaterial({
        map: tex,
        transparent: true,
        opacity: alphaScale,
        depthTest: false,
        depthWrite: false,
      });
      const mesh = new THREE.Mesh(SHARED_LABEL_PLANE_GEO, mat);
      mesh.scale.set(width, 1, width);
      mesh.position.set(cx, baseOffsetY + roofHeight, cz);
      mesh.renderOrder = 24;
      obj = mesh;
    }
    if (kind === 'stationNote') this.stationNotes.add(obj);
    else if (kind === 'stationIcon') this.stationIcons.add(obj);
    else if (kind === 'buildingIcon') this.buildingIcons.add(obj);
    else this.buildingNotes.add(obj);
    this.labelEntries.push({ obj, kind, isBillboard: isIcon, wx: cx, wz: cz, roofHeight, baseOffsetY, alphaScale });
    const hw = width * 0.5;
    this.expandBounds(cx - hw, baseOffsetY + roofHeight, cz - hw * (isIcon ? 1 : 0.375));
    this.expandBounds(cx + hw, baseOffsetY + roofHeight, cz + hw * (isIcon ? 1 : 0.375));
  }

  private getTargetGroup(layer: BatchLayer, subMode: BatchSubMode): THREE.Group {
    if (layer === 'extruded') return this.extrudedAlways;
    if (subMode === 'station') return this.flatStation;
    if (subMode === 'building') return this.flatBuilding;
    return this.flatAlways;
  }

  finalize(): void {
    // 1. Emit merged matte occlusion meshes (all with polygonOffset so lines never depth-fight!)
    for (const acc of this.meshAccums.values()) {
      if (acc.positions.length < 9) continue;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(acc.positions, 3));
      geo.computeBoundingSphere();
      const mat = new THREE.MeshBasicMaterial({
        color: acc.color,
        transparent: acc.alwaysTransparent,
        opacity: acc.alphaScale,
        side: acc.doubleSide ? THREE.DoubleSide : THREE.FrontSide,
        polygonOffset: true,
        polygonOffsetFactor: 3,
        polygonOffsetUnits: 6,
        depthWrite: !acc.alwaysTransparent,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.renderOrder = acc.alwaysTransparent ? 1 : 0;
      this.getTargetGroup(acc.layer, acc.subMode).add(mesh);
      this.materials.push({
        mat,
        alphaScale: acc.alphaScale,
        alwaysTransparent: acc.alwaysTransparent,
        isLine: false,
        obj: mesh,
      });
    }
    this.meshAccums.clear();

    // 2. Emit merged crisp LineSegments2 batches in deterministic semantic tier order
    //    (micro=6 < detail=7 < primary=9 < port=11) so transparent boundingSphere.center Z-sorting
    //    NEVER flips detail lines on top of primary silhouettes across chunk boundaries or camera yaw!
    const sortedLines = Array.from(this.lineAccums.values()).sort(
      (a, b) =>
        getDefaultLineRenderOrder(a.lodTier) - getDefaultLineRenderOrder(b.lodTier) ||
        a.color - b.color ||
        a.widthPx - b.widthPx
    );
    for (const acc of sortedLines) {
      if (acc.positions.length < 6) continue;
      const segs = createCrispLineSegments(acc.positions, {
        color: acc.color,
        opacity: acc.alphaScale,
        widthPx: acc.widthPx,
        lodTier: acc.lodTier,
        dashed: acc.dashed,
        dashSize: acc.dashSize,
        gapSize: acc.gapSize,
      });
      delete segs.userData.rawPositions;
      this.getTargetGroup(acc.layer, acc.subMode).add(segs);
      this.materials.push({
        mat: segs.material,
        alphaScale: acc.alphaScale,
        alwaysTransparent: true,
        isLine: true,
        lodTier: acc.lodTier,
        obj: segs,
      });
    }
    this.lineAccums.clear();

    this.isEmpty = !Number.isFinite(this.minX) || (this.materials.length === 0 && this.labelEntries.length === 0);
    if (!this.isEmpty) {
      this.worldBounds.min.set(
        this.minX - 2,
        this.baseY + Math.min(-1, this.minYRel - 2),
        this.minZ - 2
      );
      this.worldBounds.max.set(
        this.maxX + 2,
        this.baseY + Math.max(this.floorSpacing, this.maxYRel + 2),
        this.maxZ + 2
      );
    }
  }

  /**
   * Lazy dirty-sync called ONLY for frustum-visible buckets!
   * - Non-focus floors automatically shed 3D extruded walls & detail/micro lines (flat translucent reference).
   * - Never triggers `meshMat.needsUpdate = true` on floor switches (eliminates first-switch shader stalls!).
   */
  syncVisuals(
    optics: FloorOpticsResult,
    viewMode: ViewMode,
    detailLod: number,
    microLod: number,
    yScale: number,
    cameraPos: THREE.Vector3,
    frustum: THREE.Frustum,
    unitM: number,
    cameraYaw = 0
  ): void {
    const { opacity, fillAtten, depthWrite: solidDepthWrite, isFocus } = optics;

    if (this.appliedViewMode !== viewMode) {
      this.appliedViewMode = viewMode;
      this.flatStation.visible = viewMode === 'station';
      this.flatBuilding.visible = viewMode === 'building';
    }

    // Axiom 1 — Dimensional Independence: all visible floors share identical yScale (never hide non-focus extruded geometry!)
    const extrusionChanged = Math.abs(yScale - this.appliedExtrusion) > 1e-4;
    if (extrusionChanged) {
      this.appliedExtrusion = yScale;
      this.extrudedAlways.scale.y = yScale;
    }

    // Axiom 2 & 3 — Binary Focal/Other Optics + Uniform Dimensionless Geometry LOD across all floors
    const opChanged = Math.abs(opacity - this.appliedOpacity) > 0.002;
    const fillChanged = Math.abs(fillAtten - this.appliedFillAtten) > 0.002;
    const depthWriteChanged = this.appliedDepthWrite !== solidDepthWrite;
    const lodChanged =
      Math.abs(detailLod - this.appliedDetailLod) > 0.01 ||
      Math.abs(microLod - this.appliedMicroLod) > 0.01;

    if (opChanged || fillChanged || depthWriteChanged || lodChanged) {
      for (let i = 0; i < this.materials.length; i++) {
        const entry = this.materials[i];
        if (entry.isLine) {
          if (depthWriteChanged && entry.obj) {
            entry.obj.renderOrder = solidDepthWrite ? getDefaultLineRenderOrder(entry.lodTier) : 1;
          }
          if (!opChanged && !depthWriteChanged && entry.lodTier === 'primary') continue;
          const lineMat = entry.mat as LineMaterial;
          const lodMult =
            entry.lodTier === 'micro'
              ? microLod
              : entry.lodTier === 'detail' || entry.lodTier === 'port'
                ? detailLod
                : 1.0;
          const nextOp = opacity * entry.alphaScale * lodMult;
          lineMat.opacity = nextOp;
          if (entry.obj) entry.obj.visible = nextOp > 0.008;
        } else if (opChanged || fillChanged || depthWriteChanged) {
          const meshMat = entry.mat as THREE.MeshBasicMaterial;
          const shouldBeTrans = entry.alwaysTransparent || !solidDepthWrite || opacity < 0.99;
          if (meshMat.transparent !== shouldBeTrans) {
            meshMat.transparent = shouldBeTrans;
            meshMat.depthWrite = !shouldBeTrans;
          }
          meshMat.opacity = opacity * entry.alphaScale * fillAtten;
          if (entry.obj) {
            entry.obj.renderOrder = solidDepthWrite ? (entry.alwaysTransparent ? 1 : 0) : 0;
          }
        }
      }
      this.appliedOpacity = opacity;
      this.appliedFillAtten = fillAtten;
      this.appliedDepthWrite = solidDepthWrite;
      this.appliedDetailLod = detailLod;
      this.appliedMicroLod = microLod;
    }

    // Axiom 4 — Bounded 3D Local View Volume for Semantic Overlays (focal floor only, zero infinite horizon clutter!)
    if (!isFocus || this.labelEntries.length === 0) {
      this.stationNotes.visible = false;
      this.stationIcons.visible = false;
      this.buildingIcons.visible = false;
      this.buildingNotes.visible = false;
      return;
    }

    const rStNote = resolveSemanticInfoRadiusM('stationNote', viewMode, unitM);
    const rStIcon = resolveSemanticInfoRadiusM('stationIcon', viewMode, unitM);
    const rBldIcon = resolveSemanticInfoRadiusM('buildingIcon', viewMode, unitM);
    const rBldNote = resolveSemanticInfoRadiusM('buildingNote', viewMode, unitM);

    this.stationNotes.visible = rStNote > 0;
    this.stationIcons.visible = rStIcon > 0;
    this.buildingIcons.visible = rBldIcon > 0;
    this.buildingNotes.visible = rBldNote > 0;

    const camX = cameraPos.x;
    const camY = cameraPos.y;
    const camZ = cameraPos.z;

    for (let i = 0; i < this.labelEntries.length; i++) {
      const lbl = this.labelEntries[i];
      const radiusM =
        lbl.kind === 'stationNote'
          ? rStNote
          : lbl.kind === 'stationIcon'
            ? rStIcon
            : lbl.kind === 'buildingIcon'
              ? rBldIcon
              : rBldNote;
      if (radiusM <= 0) continue;

      const localY = lbl.baseOffsetY + lbl.roofHeight * yScale;
      const worldY = this.baseY + localY;
      const dx = lbl.wx - camX;
      const dy = worldY - camY;
      const dz = lbl.wz - camZ;
      const distSq = dx * dx + dy * dy + dz * dz;
      if (distSq >= radiusM * radiusM) {
        lbl.obj.visible = false;
        continue;
      }

      _labelWorldPos.set(lbl.wx, worldY, lbl.wz);
      if (!frustum.containsPoint(_labelWorldPos)) {
        lbl.obj.visible = false;
        continue;
      }

      const fade = computeBoundedInfoFade(Math.sqrt(distSq), radiusM);
      if (fade <= 0.01) {
        lbl.obj.visible = false;
        continue;
      }

      lbl.obj.visible = true;
      lbl.obj.position.y = localY;
      (lbl.obj.material as THREE.Material).opacity = fade * lbl.alphaScale;
      if (!lbl.isBillboard) {
        lbl.obj.rotation.y = cameraYaw;
      }
    }
  }

  dispose(): void {
    this.isDisposed = true;
    this.root.traverse((obj) => {
      if (!(obj as THREE.Sprite).isSprite) {
        const geo = (obj as THREE.Mesh).geometry;
        if (geo && geo !== SHARED_LABEL_PLANE_GEO) {
          geo.dispose();
        }
      }
      const mat = (obj as THREE.Mesh).material;
      if (Array.isArray(mat)) {
        mat.forEach((m) => {
          // Do not dispose shared cached label CanvasTexture!
          m.dispose();
        });
      } else if (mat) {
        mat.dispose();
      }
    });
  }
}

export class CadSceneController {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly rig: CadCameraRig;

  private container: HTMLElement;
  private rafId = 0;
  private lastTime = 0;
  private disposed = false;
  private readonly perf = new CadPerfMetrics();
  private perfWindowGetter: (() => CadPerfSnapshot) | null = null;
  private beforeRender: (() => void) | null = null;
  private cameraDragging = false;

  private referenceGroup = new THREE.Group();
  private worldGroup = new THREE.Group();
  private selectionGroup = new THREE.Group();
  private dockHintsGroup = new THREE.Group();
  private dockBaseGroup = new THREE.Group();
  private dockSealsGroup = new THREE.Group();
  private previewGroup = new THREE.Group();
  private stampGhostGroup = new THREE.Group();
  private boxSelectGroup = new THREE.Group();
  private doorwayOverlay: DoorwayOverlayLayer;
  private roundedGrid: ReturnType<typeof createRoundedGridOverlay>;

  private stationFloorBuckets = new Map<number, FloorRenderBucket>();
  private machineChunkBuckets = new Map<string, FloorRenderBucket>();
  private beltFloorLayers = new Map<number, BeltInstancedFloorLayer>();
  private cachedAllConnectors: WorldConnector[] = [];
  private cachedMatedHorizKeys: ReadonlySet<string> = new Set();
  private cachedOpenConnsByKey = new Map<string, WorldConnector[]>();

  private uploadedTextures = new WeakSet<THREE.CanvasTexture>();
  private pendingTextureUploads: THREE.CanvasTexture[] = [];
  private warmupScene = new THREE.Scene();
  private pendingWarmupBuckets: FloorRenderBucket[] = [];

  private keysDown = new Set<string>();
  private lastState: SceneRenderState | null = null;
  private liveCursorWorld: { x: number; y: number } | null = null;
  private liveBoxRect: { minX: number; minY: number; maxX: number; maxY: number } | null = null;
  private liveBoxMode: BoxSelectMode = 'replace';
  private livePreviewSelection: SelectionState | null = null;
  private lastLiveSelSig = '';
  private lastPreviewKey = '';
  private lastDockHintKey = '';
  private lastDockBaseKey = '';
  private lastBoxSelectKey = '';
  private previewLineBatch: CrispLineBatcher | null = null;
  private bpRevIds = new WeakMap<BlueprintDocument, number>();
  private nextBpRevId = 1;
  private docModulesRev = 0;
  private docBuildingsRev = 0;
  private stampTemplateCache = new Map<BlueprintDocument, StampGhostTemplate>();
  private activeStampTemplate: StampGhostTemplate | null = null;
  private activePalette: CadThemePalette = CAD_THEMES['platinum-gold'];
  private activeCategory: BlueprintCategory = 'station';
  private activeUnitM = STATION_UNIT_M;
  private activeFloorSpacing = FLOOR_VISUAL_SPACING;
  private maxAniso = 16;

  private ghostExtrudeTargets: THREE.Group[] = [];
  private lastExtrusionScale = -1;

  constructor(
    container: HTMLElement,
    callbacks: {
      onAutoViewModeChange?: (mode: ViewMode) => void;
      onTelemetryChange?: (info: { yawDeg: number; pitchDeg: number; distance: number }) => void;
    } = {}
  ) {
    this.container = container;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.setClearColor(this.activePalette.bg, 1);
    const initW = container.clientWidth || 800;
    const initH = container.clientHeight || 600;
    this.renderer.setSize(initW, initH);
    setLineViewportResolution(initW, initH);
    this.maxAniso = this.renderer.capabilities.getMaxAnisotropy();
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.FogExp2(this.activePalette.bg, 0.00018);
    // Share exact FogExp2 instance so progressive VBO warmup uses the identical USE_FOG shader programs!
    this.warmupScene.fog = this.scene.fog;

    const hemi = new THREE.HemisphereLight(0xb8cade, this.activePalette.bg, 0.9);
    this.scene.add(hemi);

    this.rig = new CadCameraRig(initW / Math.max(1, initH), callbacks);

    this.doorwayOverlay = new DoorwayOverlayLayer(this.activePalette);
    this.roundedGrid = createRoundedGridOverlay();
    this.dockHintsGroup.add(this.dockBaseGroup, this.dockSealsGroup);
    this.stampGhostGroup.visible = false;
    this.scene.add(this.referenceGroup);
    this.scene.add(this.worldGroup);
    this.scene.add(this.selectionGroup);
    this.scene.add(this.dockHintsGroup);
    this.scene.add(this.doorwayOverlay.root);
    this.scene.add(this.roundedGrid.mesh);
    this.scene.add(this.previewGroup);
    this.scene.add(this.stampGhostGroup);
    this.scene.add(this.boxSelectGroup);

    this.buildMinimalReferenceAxes(this.activePalette);
    this.prewarmShaders();
    const perfGetter = () => this.getPerfSnapshot();
    this.perfWindowGetter = perfGetter;
    Object.defineProperty(window, '__MS_CAD_PERF__', {
      configurable: true,
      enumerable: false,
      get: perfGetter,
    });
    this.tick(performance.now());
  }

  /**
   * Pre-compile EVERY GLSL shader variant used by `this.scene` ONCE at startup (with exact `this.scene.fog`)
   * so switching floors, hovering, or zooming NEVER triggers a mid-session shader compilation stall!
   */
  private prewarmShaders(): void {
    const dummySolid = createCrispLineSegments([0, 0, 0, 1, 0, 0], { color: 0xffffff, opacity: 1, widthPx: 1.2 });
    const dummyDashed = createCrispLineSegments([0, 0, 0, 1, 0, 0], {
      color: 0xffffff,
      opacity: 1,
      widthPx: 1.2,
      dashed: true,
    });
    const dummyTriGeo = new THREE.BufferGeometry();
    dummyTriGeo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 0, 1], 3));
    const dummyOpaqueMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
    const dummyOpaqueMesh = new THREE.Mesh(dummyTriGeo, dummyOpaqueMat);
    const dummyTransMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.5, depthWrite: false });
    const dummyTransMesh = new THREE.Mesh(dummyTriGeo, dummyTransMat);
    const dummyTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    dummyTex.needsUpdate = true;
    const dummyLabelMat = new THREE.MeshBasicMaterial({ map: dummyTex, transparent: true, depthWrite: false });
    const dummyLabelMesh = new THREE.Mesh(SHARED_LABEL_PLANE_GEO, dummyLabelMat);

    const dummyBeltGeo = new THREE.InstancedBufferGeometry();
    dummyBeltGeo.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, 0, -0.5, -0.5, 0, 0.5, 0.5, 0, 0.5, 0.5, 0, -0.5], 3));
    dummyBeltGeo.setIndex([0, 1, 2, 0, 2, 3]);
    dummyBeltGeo.setAttribute('aBeltData', new THREE.InstancedBufferAttribute(new Float32Array([0, 0, 0, 5]), 4));
    dummyBeltGeo.instanceCount = 1;
    const dummyBeltMat = createBeltShaderMaterial(0, this.activePalette);
    const dummyBeltMesh = new THREE.Mesh(dummyBeltGeo, dummyBeltMat);

    const dummyDoorwayMesh = this.doorwayOverlay.createWarmupMesh();
    const dummyStatusTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1, THREE.RGBAFormat);
    dummyStatusTex.magFilter = THREE.NearestFilter;
    dummyStatusTex.minFilter = THREE.NearestFilter;
    dummyStatusTex.needsUpdate = true;
    const dummyStampUniforms = {
      uStatusTex: { value: dummyStatusTex },
      uStatusTexSize: { value: new THREE.Vector2(1, 1) },
      uValidColor: { value: new THREE.Color(this.activePalette.validGhost) },
      uInvalidColor: { value: new THREE.Color(this.activePalette.invalidGhost) },
    };
    const dummyStampLineSolid = createStampGhostLineSegments(
      new Float32Array([0, 0, 0, 1, 0, 0]),
      new Float32Array([0]),
      { uniforms: dummyStampUniforms }
    );
    const dummyStampLineDashed = createStampGhostLineSegments(
      new Float32Array([0, 0, 0, 1, 0, 0]),
      new Float32Array([0]),
      { dashed: true, uniforms: dummyStampUniforms }
    );
    const dummyStampMeshGeo = new THREE.BufferGeometry();
    dummyStampMeshGeo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 0, 1], 3));
    dummyStampMeshGeo.setAttribute('aEntityIndex', new THREE.Float32BufferAttribute([0, 0, 0], 1));
    const dummyStampMeshMat = createStampGhostMeshMaterial(dummyStampUniforms, 0.2, false, true);
    const dummyStampMesh = new THREE.Mesh(dummyStampMeshGeo, dummyStampMeshMat);

    const prevGridVis = this.roundedGrid.mesh.visible;
    this.roundedGrid.mesh.visible = true;
    this.scene.add(
      dummySolid,
      dummyDashed,
      dummyOpaqueMesh,
      dummyTransMesh,
      dummyLabelMesh,
      dummyBeltMesh,
      dummyDoorwayMesh,
      dummyStampLineSolid,
      dummyStampLineDashed,
      dummyStampMesh
    );
    try {
      this.renderer.compile(this.scene, this.rig.camera);
    } finally {
      this.scene.remove(
        dummySolid,
        dummyDashed,
        dummyOpaqueMesh,
        dummyTransMesh,
        dummyLabelMesh,
        dummyBeltMesh,
        dummyDoorwayMesh,
        dummyStampLineSolid,
        dummyStampLineDashed,
        dummyStampMesh
      );
      this.roundedGrid.mesh.visible = prevGridVis;
      dummySolid.geometry.dispose();
      dummySolid.material.dispose();
      dummyDashed.geometry.dispose();
      dummyDashed.material.dispose();
      dummyTriGeo.dispose();
      dummyOpaqueMat.dispose();
      dummyTransMat.dispose();
      dummyLabelMat.dispose();
      dummyTex.dispose();
      dummyBeltGeo.dispose();
      dummyBeltMat.dispose();
      dummyDoorwayMesh.geometry.dispose();
      dummyStampLineSolid.geometry.dispose();
      dummyStampLineSolid.material.dispose();
      dummyStampLineDashed.geometry.dispose();
      dummyStampLineDashed.material.dispose();
      dummyStampMeshGeo.dispose();
      dummyStampMeshMat.dispose();
      dummyStatusTex.dispose();
    }
  }

  private queueTextureWarmup(tex: THREE.CanvasTexture): void {
    if (this.uploadedTextures.has(tex)) return;
    this.uploadedTextures.add(tex);
    this.pendingTextureUploads.push(tex);
  }

  /**
   * Silently pre-upload 1 bucket's GPU VBOs/VAOs via a 1x1 color/depth-masked scissor pass
   * using the shared fog-matched `warmupScene` so first Q/E floor switches and zoom-outs NEVER spike!
   */
  private warmupBucketGpu(bucket: FloorRenderBucket): void {
    if (bucket.isDisposed || bucket.isEmpty || bucket.gpuWarmed) return;
    bucket.gpuWarmed = true;

    const gl = this.renderer.getContext();
    const prevAutoClear = this.renderer.autoClear;
    const prevScissorTest = this.renderer.getScissorTest();
    const savedVis: Array<{ obj: THREE.Object3D; vis: boolean; cull: boolean }> = [];
    bucket.root.traverse((obj) => {
      savedVis.push({ obj, vis: obj.visible, cull: obj.frustumCulled });
      obj.visible = true;
      obj.frustumCulled = false;
    });

    this.worldGroup.remove(bucket.root);
    this.warmupScene.add(bucket.root);

    this.renderer.autoClear = false;
    this.renderer.setScissorTest(true);
    this.renderer.setScissor(0, 0, 1, 1);
    gl.colorMask(false, false, false, false);
    gl.depthMask(false);
    try {
      this.renderer.render(this.warmupScene, this.rig.camera);
    } finally {
      gl.colorMask(true, true, true, true);
      gl.depthMask(true);
      this.renderer.setScissorTest(prevScissorTest);
      this.renderer.autoClear = prevAutoClear;
      this.renderer.state.reset();
      this.warmupScene.remove(bucket.root);
      this.worldGroup.add(bucket.root);
      for (let i = 0; i < savedVis.length; i++) {
        const s = savedVis[i];
        s.obj.visible = s.vis;
        s.obj.frustumCulled = s.cull;
      }
    }
  }

  private buildMinimalReferenceAxes(palette: CadThemePalette): void {
    this.clearGroup(this.referenceGroup);
    const pts: number[] = [];
    const unitM = this.activeUnitM;
    const extent = unitM * 30;
    pts.push(-extent, 0, 0, extent, 0, 0);
    pts.push(0, 0, -extent, 0, 0, extent);

    for (let gx = -10; gx <= 10; gx++) {
      for (let gz = -10; gz <= 10; gz++) {
        if (gx === 0 && gz === 0) continue;
        const x = gx * unitM;
        const z = gz * unitM;
        const tick = unitM >= 16 ? 0.55 : 0.35;
        pts.push(x - tick, 0, z, x + tick, 0, z);
        pts.push(x, 0, z - tick, x, 0, z + tick);
      }
    }
    this.referenceGroup.add(
      createCrispLineSegments(pts, {
        color: palette.refAxis,
        opacity: 1.0,
        widthPx: 1.0,
        renderOrder: -2,
      })
    );

    // Subtle bow (+X forward) centerline indicator for ship blueprints
    if (this.activeCategory === 'ship') {
      const bowPts: number[] = [];
      const tipX = unitM * 4.5;
      const tailX = unitM * 2.5;
      bowPts.push(tailX, 0.02, 0, tipX, 0.02, 0);
      bowPts.push(tipX - 2.2, 0.02, -1.6, tipX, 0.02, 0);
      bowPts.push(tipX - 2.2, 0.02, 1.6, tipX, 0.02, 0);
      this.referenceGroup.add(
        createCrispLineSegments(bowPts, {
          color: palette.lineDetail,
          opacity: 0.72,
          widthPx: 1.15,
          renderOrder: -2,
        })
      );
    }
  }

  private applyThemeToScene(palette: CadThemePalette): void {
    this.activePalette = palette;
    this.renderer.setClearColor(palette.bg, 1);
    if (this.scene.fog instanceof THREE.FogExp2) {
      this.scene.fog.color.setHex(palette.bg);
    }
    this.roundedGrid.uniforms.uLineColor.value.set(palette.gridLineHex);
    this.roundedGrid.uniforms.uFillColor.value.set(palette.gridFillHex);
    this.doorwayOverlay.applyPalette(palette);
    for (const beltLayer of this.beltFloorLayers.values()) {
      beltLayer.applyPalette(palette);
    }
    for (const tpl of this.stampTemplateCache.values()) {
      tpl.applyPalette(palette);
    }
    this.buildMinimalReferenceAxes(palette);
  }

  private clearStampTemplates(): void {
    if (this.activeStampTemplate) {
      this.stampGhostGroup.remove(this.activeStampTemplate.root);
      this.activeStampTemplate = null;
    }
    for (const tpl of this.stampTemplateCache.values()) {
      tpl.dispose();
    }
    this.stampTemplateCache.clear();
    this.stampGhostGroup.visible = false;
  }

  private getOrCreateStampTemplate(bp: BlueprintDocument, palette: CadThemePalette): StampGhostTemplate {
    const existing = this.stampTemplateCache.get(bp);
    if (existing && existing.unitM === this.activeUnitM && existing.floorSpacing === this.activeFloorSpacing) {
      // Refresh LRU order
      this.stampTemplateCache.delete(bp);
      this.stampTemplateCache.set(bp, existing);
      return existing;
    }
    if (existing) {
      if (this.activeStampTemplate === existing) {
        this.stampGhostGroup.remove(existing.root);
        this.activeStampTemplate = null;
      }
      existing.dispose();
      this.stampTemplateCache.delete(bp);
    }

    const tpl = new StampGhostTemplate(bp, palette, this.activeUnitM, this.activeFloorSpacing);
    this.stampTemplateCache.set(bp, tpl);

    // Bounded LRU GPU cache (keeps up to 4 recent orientations/blueprints for instant R/F flip reuse)
    const MAX_STAMP_CACHE = 4;
    while (this.stampTemplateCache.size > MAX_STAMP_CACHE) {
      const oldestKey = this.stampTemplateCache.keys().next().value;
      if (!oldestKey || oldestKey === bp) break;
      const oldest = this.stampTemplateCache.get(oldestKey)!;
      if (this.activeStampTemplate === oldest) {
        this.stampGhostGroup.remove(oldest.root);
        this.activeStampTemplate = null;
      }
      oldest.dispose();
      this.stampTemplateCache.delete(oldestKey);
    }
    return tpl;
  }

  private syncStampGhost(state: SceneRenderState, palette: CadThemePalette): void {
    const startedAt = performance.now();
    if (this.previewGroup.children.length > 0) {
      this.clearGroup(this.previewGroup);
      this.ghostExtrudeTargets = [];
    }
    if (state.activeTool.kind !== 'stamp-blueprint' || !state.cursorWorld) {
      this.stampGhostGroup.visible = false;
      this.perf.recordStage('preview', startedAt);
      return;
    }

    const tool = state.activeTool;
    const tpl = this.getOrCreateStampTemplate(tool.blueprint, palette);
    if (this.activeStampTemplate !== tpl) {
      if (this.activeStampTemplate) {
        this.stampGhostGroup.remove(this.activeStampTemplate.root);
      }
      this.activeStampTemplate = tpl;
      this.stampGhostGroup.add(tpl.root);
    }
    this.stampGhostGroup.visible = true;
    tpl.syncExtrusion(this.getCurrentExtrusionScale());
    tpl.syncAnchorAndStatus(
      state.doc,
      {
        x: Math.floor(state.cursorWorld.x),
        y: Math.floor(state.cursorWorld.y),
        floor: state.focusFloor + tool.floorOffset,
      },
      state.forceReplaceHeld,
      `${this.docModulesRev}:${this.docBuildingsRev}`
    );
    this.perf.recordStage('preview', startedAt);
  }

  resize(): void {
    const w = this.container.clientWidth || 800;
    const h = this.container.clientHeight || 600;
    this.renderer.setSize(w, h);
    setLineViewportResolution(w, h);
    this.rig.setAspect(w / Math.max(1, h));
  }

  getPerfSnapshot(): CadPerfSnapshot {
    return this.perf.snapshot(this.renderer.info);
  }

  setBeforeRender(callback: (() => void) | null): void {
    this.beforeRender = callback;
  }

  setCameraDragging(active: boolean): void {
    if (this.cameraDragging === active) return;
    this.cameraDragging = active;
    if (this.lastState) this.updateRoundedGrid(this.lastState);
  }

  setKeyDown(code: string, down: boolean): void {
    if (down) this.keysDown.add(code);
    else this.keysDown.delete(code);
  }

  clearKeys(): void {
    this.keysDown.clear();
  }

  private getOrCreateStationFloorBucket(floor: number): FloorRenderBucket {
    let bucket = this.stationFloorBuckets.get(floor);
    if (!bucket) {
      bucket = new FloorRenderBucket(floor, this.activeFloorSpacing);
      this.stationFloorBuckets.set(floor, bucket);
      this.worldGroup.add(bucket.root);
    }
    return bucket;
  }

  private getOrCreateMachineChunkBucket(floor: number, chunkKey: number): FloorRenderBucket {
    const key = packMachineBucketKey(floor, chunkKey);
    let bucket = this.machineChunkBuckets.get(key);
    if (!bucket) {
      bucket = new FloorRenderBucket(floor, this.activeFloorSpacing);
      this.machineChunkBuckets.set(key, bucket);
      this.worldGroup.add(bucket.root);
    }
    return bucket;
  }

  private getOrCreateBeltFloorLayer(floor: number, palette: CadThemePalette): BeltInstancedFloorLayer {
    let layer = this.beltFloorLayers.get(floor);
    if (!layer) {
      layer = new BeltInstancedFloorLayer(floor, palette);
      this.beltFloorLayers.set(floor, layer);
      this.worldGroup.add(layer.root);
    }
    return layer;
  }

  private clearWorldBuckets(): void {
    this.pendingWarmupBuckets.length = 0;
    for (const bucket of this.stationFloorBuckets.values()) {
      this.worldGroup.remove(bucket.root);
      bucket.dispose();
    }
    this.stationFloorBuckets.clear();
    for (const bucket of this.machineChunkBuckets.values()) {
      this.worldGroup.remove(bucket.root);
      bucket.dispose();
    }
    this.machineChunkBuckets.clear();
    for (const layer of this.beltFloorLayers.values()) {
      this.worldGroup.remove(layer.root);
      layer.dispose();
    }
    this.beltFloorLayers.clear();
    this.doorwayOverlay.clear();
  }

  private getBlueprintRevId(bp: BlueprintDocument): number {
    let rev = this.bpRevIds.get(bp);
    if (rev === undefined) {
      rev = this.nextBpRevId++;
      this.bpRevIds.set(bp, rev);
    }
    return rev;
  }

  private computePreviewKey(state: SceneRenderState, cursor: { x: number; y: number } | null): string {
    if (state.beltPreview.length > 0 && state.activeTool.kind === 'place-building') {
      const first = state.beltPreview[0];
      const last = state.beltPreview[state.beltPreview.length - 1];
      let ugCount = 0;
      for (let i = 0; i < state.beltPreview.length; i++) {
        if (state.beltPreview[i].kind && state.beltPreview[i].kind !== 'belt') ugCount++;
      }
      return `belt:${state.activeTool.buildingType}:${state.focusFloor}:${state.beltPreview.length}:${ugCount}:${first.x},${first.y},${first.rotation},${first.kind ?? 'b'}:${last.x},${last.y},${last.rotation},${last.kind ?? 'b'}`;
    }
    const tool = state.activeTool;
    if (!cursor) return 'none';
    if (tool.kind === 'select') {
      if (state.boxSelectRect) return 'none';
      if (state.viewMode === 'station') {
        const gx = Math.floor(cursor.x / this.activeUnitM);
        const gy = Math.floor(cursor.y / this.activeUnitM);
        return `hov:m:${state.focusFloor}:${gx},${gy}`;
      }
      const cx = Math.floor(cursor.x);
      const cy = Math.floor(cursor.y);
      return `hov:b:${state.focusFloor}:${cx},${cy}`;
    }
    if (tool.kind === 'demolish') {
      if (state.boxSelectRect) return 'none';
      if (state.viewMode === 'station') {
        const gx = Math.floor(cursor.x / this.activeUnitM);
        const gy = Math.floor(cursor.y / this.activeUnitM);
        return `dem:m:${state.focusFloor}:${gx},${gy}`;
      }
      const cx = Math.floor(cursor.x);
      const cy = Math.floor(cursor.y);
      return `dem:b:${state.focusFloor}:${cx},${cy}`;
    }
    if (tool.kind === 'place-module') {
      const gx = Math.floor(cursor.x / this.activeUnitM);
      const gy = Math.floor(cursor.y / this.activeUnitM);
      return `mod:${state.viewMode}:${tool.moduleType}:${tool.rotation}:${state.focusFloor}:${gx},${gy}`;
    }
    if (tool.kind === 'place-building') {
      const def = getBuildableDef(tool.buildingType);
      if (!def) return 'none';
      if (def.kind === 'underground') {
        const pendingEntry = findActivePendingUndergroundEntry(state.doc, tool, state.focusFloor);
        if (pendingEntry) {
          const target = resolveUndergroundExitTarget(pendingEntry, def, cursor);
          return `ug:out:${tool.buildingType}:${pendingEntry.id}:${pendingEntry.rotation}:${state.focusFloor}:${state.forceReplaceHeld ? 1 : 0}:${target.x},${target.y}:${target.validDirection ? 1 : 0}:${target.clamped ? 1 : 0}`;
        }
        const bx = Math.floor(cursor.x);
        const by = Math.floor(cursor.y);
        return `ug:in:${tool.buildingType}:${tool.rotation}:${state.focusFloor}:${state.forceReplaceHeld ? 1 : 0}:${bx},${by}`;
      }
      const [w, d] = getBuildingSizeCells(def, tool.rotation);
      const bx = Math.floor(cursor.x - w / 2 + 0.5);
      const by = Math.floor(cursor.y - d / 2 + 0.5);
      return `bld:${tool.buildingType}:${tool.rotation}:${tool.undergroundMode ?? ''}:${state.focusFloor}:${state.forceReplaceHeld ? 1 : 0}:${bx},${by}`;
    }
    // stamp-blueprint
    const hasMods = tool.blueprint.modules.length > 0;
    const ax = hasMods ? Math.floor(cursor.x / this.activeUnitM) * this.activeUnitM : Math.floor(cursor.x);
    const ay = hasMods ? Math.floor(cursor.y / this.activeUnitM) * this.activeUnitM : Math.floor(cursor.y);
    const bpRev = this.getBlueprintRevId(tool.blueprint);
    return `stamp:${bpRev}:${tool.rotation}:${tool.floorOffset}:${state.focusFloor}:${state.forceReplaceHeld ? 1 : 0}:${ax},${ay}`;
  }

  private computeDockHintKey(state: SceneRenderState, cursor: { x: number; y: number } | null): string {
    const tool = state.activeTool;
    const isPlacingMod = tool.kind === 'place-module';
    const isStampingMods = tool.kind === 'stamp-blueprint' && tool.blueprint.modules.length > 0;
    if (!isPlacingMod && !isStampingMods) return 'none';
    const gx = cursor ? Math.floor(cursor.x / this.activeUnitM) : -99999;
    const gy = cursor ? Math.floor(cursor.y / this.activeUnitM) : -99999;
    if (tool.kind === 'place-module') {
      return `mod:${tool.moduleType}:${tool.rotation}:${state.focusFloor}:${gx},${gy}`;
    }
    const bpRev = this.getBlueprintRevId(tool.blueprint);
    return `stamp:${bpRev}:${tool.rotation}:${tool.floorOffset}:${state.focusFloor}:${gx},${gy}`;
  }

  private computeSelectionSig(sel: SelectionState, mode: BoxSelectMode, isLive: boolean): string {
    const ml = sel.moduleIds.length;
    const bl = sel.buildingIds.length;
    const mHead = ml > 0 ? sel.moduleIds[0] : '';
    const mTail = ml > 1 ? sel.moduleIds[ml - 1] : '';
    const bHead = bl > 0 ? sel.buildingIds[0] : '';
    const bTail = bl > 1 ? sel.buildingIds[bl - 1] : '';
    return `${isLive ? mode : 'idle'}|${ml}:${mHead}:${mTail}|${bl}:${bHead}:${bTail}`;
  }

  /**
   * Shapez 2 style real-time area selection & area demolish highlighter (ZERO React re-renders!).
   * Continuously updates the 3D drag box + ground grid glow AND highlights every entity inside
   * the box live as the user drags.
   */
  setLiveBoxSelect(
    rect: { minX: number; minY: number; maxX: number; maxY: number } | null,
    mode: BoxSelectMode = 'replace',
    previewSelection: SelectionState | null = null
  ): void {
    this.liveBoxRect = rect;
    this.liveBoxMode = mode;
    this.livePreviewSelection = rect ? previewSelection : null;

    const state = this.lastState;
    if (!state) return;
    const palette = CAD_THEMES[state.theme];
    const effState: SceneRenderState = {
      ...state,
      cursorWorld: this.liveCursorWorld,
      boxSelectRect: rect,
    };

    this.updateRoundedGrid(effState);
    this.rebuildBoxSelect(effState, palette, mode);

    const nextPrevKey = this.computePreviewKey(effState, this.liveCursorWorld);
    if (nextPrevKey !== this.lastPreviewKey) {
      this.lastPreviewKey = nextPrevKey;
      this.rebuildPreview(effState, palette);
    }

    const activeSel = this.livePreviewSelection ?? state.selection;
    const nextSig = this.computeSelectionSig(activeSel, mode, Boolean(rect));
    if (nextSig !== this.lastLiveSelSig) {
      this.lastLiveSelSig = nextSig;
      this.rebuildSelectionOverlay(effState, palette);
    }
  }

  /**
   * Direct high-frequency cursor update called from pointermove WITHOUT triggering React re-renders!
   * Updates GPU rounded-grid uniform continuously and only rebuilds ghost/dock hints when snapped grid cell changes.
   */
  setCursorWorld(world: { x: number; y: number } | null): void {
    this.liveCursorWorld = world;
    if (this.cameraDragging) return;
    const state = this.lastState;
    if (!state) return;
    const effState: SceneRenderState = { ...state, cursorWorld: world, boxSelectRect: this.liveBoxRect };
    this.updateRoundedGrid(effState);

    const palette = CAD_THEMES[state.theme];
    const nextDockKey = this.computeDockHintKey(effState, world);
    if (nextDockKey !== this.lastDockHintKey) {
      this.lastDockHintKey = nextDockKey;
      this.rebuildDockHints(effState, palette);
    }

    const nextPrevKey = this.computePreviewKey(effState, world);
    if (nextPrevKey !== this.lastPreviewKey) {
      this.lastPreviewKey = nextPrevKey;
      this.rebuildPreview(effState, palette);
    }
  }

  syncState(state: SceneRenderState): void {
    const startedAt = performance.now();
    const prev = this.lastState;
    const effCursor = state.cursorWorld ?? this.liveCursorWorld;
    const effBox = state.boxSelectRect ?? this.liveBoxRect;
    const effState: SceneRenderState = { ...state, cursorWorld: effCursor, boxSelectRect: effBox };
    this.lastState = effState;

    const palette = CAD_THEMES[effState.theme];
    const themeChanged = !prev || prev.theme !== effState.theme;
    const nextCategory = getDocCategory(effState.doc);
    const categoryChanged = !prev || nextCategory !== this.activeCategory;
    if (categoryChanged) {
      const spec = getFrameGridSpec(nextCategory);
      this.activeCategory = nextCategory;
      this.activeUnitM = spec.unitM;
      this.activeFloorSpacing = spec.visualFloorSpacing;
      this.clearStampTemplates();
      this.rig.setFrameSpacing(spec.visualFloorSpacing, nextCategory === 'ship', nextCategory === 'ship' ? Math.PI : 0);
      if (!themeChanged) {
        this.buildMinimalReferenceAxes(palette);
      }
    }
    if (themeChanged) {
      this.applyThemeToScene(palette);
    }

    this.rig.setFocusFloor(effState.focusFloor);
    this.referenceGroup.position.y = effState.focusFloor * this.activeFloorSpacing - 0.06;

    // Incremental 3-layer world rebuild: station floors, 64m belt chunks, and 64m machine chunks rebuild independently!
    const modulesChanged = !prev || categoryChanged || prev.doc.modules !== effState.doc.modules;
    const buildingsChanged = !prev || categoryChanged || prev.doc.buildings !== effState.doc.buildings;
    if (modulesChanged) this.docModulesRev++;
    if (buildingsChanged) this.docBuildingsRev++;
    const geometryDocChanged = modulesChanged || buildingsChanged;
    const docOrThemeChanged = themeChanged || geometryDocChanged;
    if (docOrThemeChanged) {
      this.rebuildWorldBatches(effState.doc, palette, themeChanged || categoryChanged ? null : prev?.doc ?? null);
    }

    const visibilityChanged =
      docOrThemeChanged ||
      prev.focusFloor !== effState.focusFloor ||
      prev.otherLayerMode !== effState.otherLayerMode ||
      prev.viewMode !== effState.viewMode;

    if (visibilityChanged) {
      this.syncPerFrameWorldVisuals(false);
    }

    const selectionChanged =
      visibilityChanged ||
      prev.selection !== effState.selection ||
      prev.simulationIssues !== effState.simulationIssues;
    if (selectionChanged) {
      const activeSel = this.livePreviewSelection ?? effState.selection;
      this.lastLiveSelSig = this.computeSelectionSig(activeSel, this.liveBoxMode, Boolean(effBox));
      this.rebuildSelectionOverlay(effState, palette);
    }

    const nextDockKey = this.computeDockHintKey(effState, effCursor);
    if (!this.cameraDragging && (docOrThemeChanged || nextDockKey !== this.lastDockHintKey)) {
      this.lastDockHintKey = nextDockKey;
      this.rebuildDockHints(effState, palette);
    }

    this.updateRoundedGrid(effState);

    const nextPrevKey = this.computePreviewKey(effState, effCursor);
    if (
      !this.cameraDragging &&
      (docOrThemeChanged || prev?.beltPreview !== effState.beltPreview || nextPrevKey !== this.lastPreviewKey)
    ) {
      this.lastPreviewKey = nextPrevKey;
      this.rebuildPreview(effState, palette);
    }

    if (
      !prev ||
      themeChanged ||
      prev.boxSelectRect !== effState.boxSelectRect ||
      prev.selectionLayerMode !== effState.selectionLayerMode ||
      prev.focusFloor !== effState.focusFloor ||
      prev.otherLayerMode !== effState.otherLayerMode
    ) {
      this.rebuildBoxSelect(effState, palette, this.liveBoxMode);
    }
    this.perf.recordStage('syncState', startedAt);
  }

  private clearGroup(group: THREE.Group): void {
    while (group.children.length > 0) {
      const child = group.children.pop()!;
      child.traverse((obj) => {
        if ((obj as THREE.Mesh).geometry) {
          (obj as THREE.Mesh).geometry.dispose();
        }
        const mat = (obj as THREE.Mesh).material;
        if (Array.isArray(mat)) {
          mat.forEach((m) => m.dispose());
        } else if (mat) {
          mat.dispose();
        }
      });
    }
  }

  private computeDirtyStationFloors(prevDoc: BlueprintDocument, nextDoc: BlueprintDocument): Set<number> {
    const dirty = new Set<number>();
    if (prevDoc.modules === nextDoc.modules) return dirty;

    const prevModMap = new Map<string, PlacedModule>();
    for (let i = 0; i < prevDoc.modules.length; i++) {
      prevModMap.set(prevDoc.modules[i].id, prevDoc.modules[i]);
    }
    const markModFloors = (m: PlacedModule) => {
      const def = getModuleDef(m.type);
      const span = def?.sizeUnits[2] ?? 1;
      for (let df = 0; df < span; df++) dirty.add(m.floor + df);
      if (def) {
        for (const c of def.connectors) dirty.add(m.floor + c.floorOffset);
      }
    };
    const seenMods = new Set<string>();
    for (let i = 0; i < nextDoc.modules.length; i++) {
      const m = nextDoc.modules[i];
      seenMods.add(m.id);
      const pm = prevModMap.get(m.id);
      if (pm !== m) {
        markModFloors(m);
        if (pm) markModFloors(pm);
      }
    }
    for (let i = 0; i < prevDoc.modules.length; i++) {
      const pm = prevDoc.modules[i];
      if (!seenMods.has(pm.id)) markModFloors(pm);
    }
    return dirty;
  }

  private computeDirtyBuildingChunks(
    prevDoc: BlueprintDocument,
    nextDoc: BlueprintDocument
  ): {
    dirtyBeltChunksByFloor: Map<number, Set<number>>;
    dirtyMachineChunks: Set<string>;
  } {
    const dirtyBeltChunksByFloor = new Map<number, Set<number>>();
    const dirtyMachineChunks = new Set<string>();
    if (prevDoc.buildings === nextDoc.buildings) {
      return { dirtyBeltChunksByFloor, dirtyMachineChunks };
    }

    const markBeltChunk = (floor: number, cx: number, cy: number) => {
      let set = dirtyBeltChunksByFloor.get(floor);
      if (!set) {
        set = new Set<number>();
        dirtyBeltChunksByFloor.set(floor, set);
      }
      set.add(packBuildingChunkKey(cx, cy));
    };

    const markBuilding = (b: PlacedBuilding) => {
      const def = getBuildableDef(b.type);
      const cx = buildingChunkCoord(b.x);
      const cy = buildingChunkCoord(b.y);
      if (def?.kind === 'belt') {
        markBeltChunk(b.floor, cx, cy);
        // Neighboring belts on chunk borders may change straight <-> curve turn state
        const cxMin = buildingChunkCoord(b.x - 1);
        const cxMax = buildingChunkCoord(b.x + 1);
        const cyMin = buildingChunkCoord(b.y - 1);
        const cyMax = buildingChunkCoord(b.y + 1);
        if (cxMin !== cx) markBeltChunk(b.floor, cxMin, cy);
        if (cxMax !== cx) markBeltChunk(b.floor, cxMax, cy);
        if (cyMin !== cy) markBeltChunk(b.floor, cx, cyMin);
        if (cyMax !== cy) markBeltChunk(b.floor, cx, cyMax);
        return;
      }

      dirtyMachineChunks.add(packMachineBucketKey(b.floor, packBuildingChunkKey(cx, cy)));
      // Any non-belt change (machine/container/splitter/balancer/ug-out placement, rotation, deletion,
      // or disabledPorts toggle) can change adjacent belts' inMask/turn/merge shape!
      const [bw, bd] = def ? getBuildingSizeCells(def, b.rotation) : [1, 1];
      const bxMin = buildingChunkCoord(b.x - 1);
      const bxMax = buildingChunkCoord(b.x + bw);
      const byMin = buildingChunkCoord(b.y - 1);
      const byMax = buildingChunkCoord(b.y + bd);
      for (let gx = bxMin; gx <= bxMax; gx++) {
        for (let gy = byMin; gy <= byMax; gy++) {
          markBeltChunk(b.floor, gx, gy);
        }
      }
      if (def?.kind === 'underground') {
        const reach = getUndergroundMaxSpan(def);
        const rxMin = buildingChunkCoord(b.x - reach);
        const rxMax = buildingChunkCoord(b.x + reach);
        const ryMin = buildingChunkCoord(b.y - reach);
        const ryMax = buildingChunkCoord(b.y + reach);
        for (let gx = rxMin; gx <= rxMax; gx++) {
          for (let gy = ryMin; gy <= ryMax; gy++) {
            dirtyMachineChunks.add(packMachineBucketKey(b.floor, packBuildingChunkKey(gx, gy)));
          }
        }
      }
    };

    const prevBldMap = new Map<string, PlacedBuilding>();
    for (let i = 0; i < prevDoc.buildings.length; i++) {
      prevBldMap.set(prevDoc.buildings[i].id, prevDoc.buildings[i]);
    }
    const seenBlds = new Set<string>();
    for (let i = 0; i < nextDoc.buildings.length; i++) {
      const b = nextDoc.buildings[i];
      seenBlds.add(b.id);
      const pb = prevBldMap.get(b.id);
      if (pb !== b) {
        markBuilding(b);
        if (pb) markBuilding(pb);
      }
    }
    for (let i = 0; i < prevDoc.buildings.length; i++) {
      const pb = prevDoc.buildings[i];
      if (!seenBlds.has(pb.id)) markBuilding(pb);
    }

    return { dirtyBeltChunksByFloor, dirtyMachineChunks };
  }

  /**
   * 3-Layer decoupled world batcher (B1 + B2 unified):
   * - Layer 1 (`stationFloorBuckets`): 1 compact bucket per floor for all station modules (0 ms on interior edits!)
   * - Layer 2 (`beltFloorLayers`): 1 analytic-SDF `InstancedMesh` Draw Call per floor backed by 64m spatial chunks
   *   with frustum culling & sub-ms incremental dirty-chunk rebuilds
   * - Layer 3 (`machineChunkBuckets`): 64m spatial chunks for non-belt machines & underground links with frustum
   *   culling & incremental dirty-chunk rebuilds
   */
  private rebuildWorldBatches(
    doc: BlueprintDocument,
    palette: CadThemePalette,
    prevDoc: BlueprintDocument | null = null
  ): void {
    const fullRebuild =
      !prevDoc ||
      (this.stationFloorBuckets.size === 0 && this.machineChunkBuckets.size === 0 && this.beltFloorLayers.size === 0);

    const dirtyStationFloors = fullRebuild ? null : this.computeDirtyStationFloors(prevDoc, doc);
    const { dirtyBeltChunksByFloor, dirtyMachineChunks } = fullRebuild
      ? { dirtyBeltChunksByFloor: null, dirtyMachineChunks: null }
      : this.computeDirtyBuildingChunks(prevDoc, doc);

    const idx = getDocSpatialIndex(doc);

    // 1. Pre-compute station connectors & open-socket lookup ONLY when modules changed or full rebuild
    const activeStationFloors = new Set<number>();
    if (fullRebuild || !prevDoc || prevDoc.modules !== doc.modules) {
      const allConns: WorldConnector[] = [];
      const openByKey = new Map<string, WorldConnector[]>();
      const matedHoriz = idx.matedHorizontalConnectorKeys;
      for (let i = 0; i < doc.modules.length; i++) {
        const mod = doc.modules[i];
        const def = getModuleDef(mod.type);
        if (!def) continue;
        for (let df = 0; df < def.sizeUnits[2]; df++) activeStationFloors.add(mod.floor + df);
        for (const c of getModuleWorldConnectors(mod, def)) {
          allConns.push(c);
          activeStationFloors.add(c.floor);
        }
      }
      for (let i = 0; i < allConns.length; i++) {
        const c = allConns[i];
        const isVert = c.type.startsWith('Vertical');
        const key = getWorldConnectorKey(c);
        if (!isVert && matedHoriz.has(`${c.moduleId}|${key}`)) continue;
        const list = openByKey.get(key);
        if (list) list.push(c);
        else openByKey.set(key, [c]);
      }
      this.cachedAllConnectors = allConns;
      this.cachedMatedHorizKeys = matedHoriz;
      this.cachedOpenConnsByKey = openByKey;
    }

    const matedHorizKeys = this.cachedMatedHorizKeys;

    if (fullRebuild) {
      this.clearWorldBuckets();
    } else {
      if (dirtyStationFloors && dirtyStationFloors.size > 0) {
        for (const f of Array.from(this.stationFloorBuckets.keys())) {
          if (!activeStationFloors.has(f) || dirtyStationFloors.has(f)) {
            const b = this.stationFloorBuckets.get(f)!;
            this.worldGroup.remove(b.root);
            b.dispose();
            this.stationFloorBuckets.delete(f);
          }
        }
      }
      if (dirtyMachineChunks && dirtyMachineChunks.size > 0) {
        for (const mk of dirtyMachineChunks) {
          const b = this.machineChunkBuckets.get(mk);
          if (b) {
            this.worldGroup.remove(b.root);
            b.dispose();
            this.machineChunkBuckets.delete(mk);
          }
        }
      }
    }

    // 2. Rebuild Layer 1 (Station modules on dirty station floors ONLY)
    const stationFloorsToBuild = fullRebuild ? activeStationFloors : dirtyStationFloors!;
    if (stationFloorsToBuild.size > 0) {
      const drawnMated = new Set<string>();
      for (let i = 0; i < doc.modules.length; i++) {
        const mod = doc.modules[i];
        const def = getModuleDef(mod.type);
        if (!def) continue;
        let touchesDirty = false;
        for (let df = 0; df < def.sizeUnits[2]; df++) {
          if (stationFloorsToBuild.has(mod.floor + df)) {
            touchesDirty = true;
            break;
          }
        }
        if (!touchesDirty) {
          for (const c of def.connectors) {
            if (stationFloorsToBuild.has(mod.floor + c.floorOffset)) {
              touchesDirty = true;
              break;
            }
          }
        }
        if (!touchesDirty) continue;
        this.ingestStationModule(mod, def, palette, matedHorizKeys, drawnMated, stationFloorsToBuild);
      }
      for (const f of stationFloorsToBuild) {
        const bucket = this.stationFloorBuckets.get(f);
        if (bucket) {
          bucket.finalize();
          if (!bucket.isEmpty) this.pendingWarmupBuckets.push(bucket);
        }
      }
      this.doorwayOverlay.rebuildFloors(doc, this.activeFloorSpacing, fullRebuild ? null : stationFloorsToBuild);
    } else if (fullRebuild) {
      this.doorwayOverlay.rebuildFloors(doc, this.activeFloorSpacing, null);
    }

    // 3. Rebuild Layer 2 (Analytic-SDF Instanced Belts: full on load, per-dirty-chunk on edit!)
    if (fullRebuild) {
      for (const floor of idx.buildingsByFloor.keys()) {
        const layer = this.getOrCreateBeltFloorLayer(floor, palette);
        layer.rebuildFromDoc(doc, null);
        if (layer.beltCount === 0) {
          this.worldGroup.remove(layer.root);
          layer.dispose();
          this.beltFloorLayers.delete(floor);
        }
      }
    } else {
      const fullRebuildBeltFloors = new Set<number>();
      if (dirtyStationFloors && dirtyStationFloors.size > 0) {
        // Module changes (elevators, docks, observatories, dockPort load/unload) may affect belts on those floors
        for (const f of dirtyStationFloors) {
          if (this.beltFloorLayers.has(f) || idx.buildingsByFloor.has(f)) {
            fullRebuildBeltFloors.add(f);
          }
        }
      }
      for (const floor of fullRebuildBeltFloors) {
        const layer = this.getOrCreateBeltFloorLayer(floor, palette);
        layer.rebuildFromDoc(doc, null);
        if (layer.beltCount === 0) {
          this.worldGroup.remove(layer.root);
          layer.dispose();
          this.beltFloorLayers.delete(floor);
        }
      }
      if (dirtyBeltChunksByFloor && dirtyBeltChunksByFloor.size > 0) {
        for (const [floor, dirtyChunks] of dirtyBeltChunksByFloor) {
          if (fullRebuildBeltFloors.has(floor)) continue;
          const layer = this.getOrCreateBeltFloorLayer(floor, palette);
          layer.rebuildFromDoc(doc, dirtyChunks);
          if (layer.beltCount === 0) {
            this.worldGroup.remove(layer.root);
            layer.dispose();
            this.beltFloorLayers.delete(floor);
          }
        }
      }
    }

    // 4. Rebuild Layer 3 (64m spatial chunks for non-belt machines + underground links)
    const touchedMachineKeys = new Set<string>();
    const ingestMachineList = (floor: number, ck: number, list: PlacedBuilding[]) => {
      const baseY = floor * this.activeFloorSpacing;
      let bucket: FloorRenderBucket | null = null;
      for (let i = 0; i < list.length; i++) {
        const b = list[i];
        const def = getBuildableDef(b.type);
        if (!def || def.kind === 'belt') continue;
        if (!bucket) {
          bucket = this.getOrCreateMachineChunkBucket(floor, ck);
          touchedMachineKeys.add(packMachineBucketKey(floor, ck));
        }
        const { root, extrudeGroup, roofHeight } = buildMachineLineArt(b, def, baseY, 1.0, false, palette);
        bucket.ingestObject(root, extrudeGroup, 'always');

        const recipe = b.recipeId ? getRecipeDef(b.recipeId) : null;
        const badgeItemId = recipe?.outputs[0]?.itemId ?? b.filterItems?.[0] ?? null;
        const userNote = b.label?.trim() || null;
        const [w, d] = getBuildingSizeCells(def, b.rotation);
        const minSpan = Math.min(w, d);
        if (badgeItemId && minSpan >= 2) {
          const [cx, cz] = getBuildingCenterM(b, def);
          const iconTex = getIconBadgeTexture(badgeItemId, palette, this.maxAniso);
          this.queueTextureWarmup(iconTex);
          // DSP-style centered billboard icon: crisp, well-proportioned to machine footprint, centered vertically at core height
          const badgeSize = THREE.MathUtils.clamp(minSpan * 0.54, 1.4, 3.05);
          bucket.addLabel('buildingIcon', iconTex, badgeSize, cx, cz, 0.22, roofHeight * 0.62, 0.98);
          if (userNote) {
            const noteTex = getLabelTexture(userNote, null, palette, this.maxAniso);
            this.queueTextureWarmup(noteTex);
            const noteW = Math.min(w - 0.35, 3.6);
            bucket.addLabel('buildingNote', noteTex, noteW, cx, cz + badgeSize * 0.66, 0.14, roofHeight, 0.9);
          }
        } else if (userNote && (minSpan >= 2 || def.kind === 'sign')) {
          const [cx, cz] = getBuildingCenterM(b, def);
          const noteTex = getLabelTexture(userNote, null, palette, this.maxAniso);
          this.queueTextureWarmup(noteTex);
          const noteW = def.kind === 'sign' ? 1.45 : Math.min(w - 0.35, 3.6);
          bucket.addLabel('buildingNote', noteTex, noteW, cx, cz, 0.11, roofHeight, 0.92);
        }
      }
    };

    if (fullRebuild) {
      for (const [floor, floorChunks] of idx.buildingsByFloorChunk) {
        for (const [ck, list] of floorChunks) {
          ingestMachineList(floor, ck, list);
        }
      }
    } else if (dirtyMachineChunks && dirtyMachineChunks.size > 0) {
      for (const mk of dirtyMachineChunks) {
        const sep = mk.indexOf('|');
        const floor = Number(mk.slice(0, sep));
        const ck = Number(mk.slice(sep + 1));
        const list = idx.buildingsByFloorChunk.get(floor)?.get(ck);
        if (list && list.length > 0) ingestMachineList(floor, ck, list);
      }
    }

    // 5. Underground belt dashed links placed into their corresponding 64m machine chunk
    if (fullRebuild || (dirtyMachineChunks && dirtyMachineChunks.size > 0)) {
      const links = computeUndergroundLinks(doc);
      for (let i = 0; i < links.length; i++) {
        const link = links[i];
        const lck = packBuildingChunkKey(
          buildingChunkCoord((link.x1 + link.x2) * 0.5),
          buildingChunkCoord((link.y1 + link.y2) * 0.5)
        );
        const mk = packMachineBucketKey(link.floor, lck);
        if (!fullRebuild && !dirtyMachineChunks!.has(mk)) continue;
        const bucket = this.getOrCreateMachineChunkBucket(link.floor, lck);
        touchedMachineKeys.add(mk);
        bucket.addLineSegments([link.x1, 0.05, link.y1, link.x2, 0.05, link.y2], 'flat', 'always', {
          color: palette.undergroundLink,
          alphaScale: 0.8,
          widthPx: 1.1,
          lodTier: 'detail',
          dashed: true,
          dashSize: 0.32,
          gapSize: 0.28,
        });
      }
    }

    for (const mk of touchedMachineKeys) {
      const bucket = this.machineChunkBuckets.get(mk);
      if (bucket) {
        bucket.finalize();
        if (!bucket.isEmpty) this.pendingWarmupBuckets.push(bucket);
      }
    }
  }

  private ingestStationModule(
    mod: PlacedModule,
    def: StationModuleDef,
    palette: CadThemePalette,
    matedHorizKeys: ReadonlySet<string>,
    drawnMated: Set<string>,
    allowedFloors?: Set<number>
  ): void {
    const baseAllowed = !allowedFloors || allowedFloors.has(mod.floor);
    const bucket = baseAllowed ? this.getOrCreateStationFloorBucket(mod.floor) : null;
    const [cx, cy] = getModuleCenterM(mod, def);
    const [wu, du, hu] = getModuleSizeUnits(def, mod.rotation);
    const wM = wu * this.activeUnitM;
    const dM = du * this.activeUnitM;
    const baseY = mod.floor * this.activeFloorSpacing;
    const rotY = -mod.rotation * (Math.PI / 2);

    let labelRoofHeight = 0.02;

    if (!def.hasFactoryFloor) {
      if (bucket) {
        const art =
          def.domain === 'ship'
            ? buildShipModuleArt(mod, def, baseY, 1.0, false, palette)
            : buildStationModuleArt(mod, def, baseY, 1.0, false, palette);
        labelRoofHeight = art.roofHeight;
        bucket.ingestObject(art.root, art.extrudeGroup, 'always');
      }
    } else {
      if (bucket) {
        const tempGroup = new THREE.Group();
        const slabMat = new THREE.MeshBasicMaterial({
          color: palette.slabFill,
          opacity: 0.98,
          side: THREE.DoubleSide,
        });

        if (def.id === 'BPO_StationCorridor_01' || def.id === 'BPO_StationCorner_01') {
          const f0 = def.floors[0];
          const padSurf: StationFloorSurfaceDef =
            def.id === 'BPO_StationCorridor_01'
              ? { ...f0, minX: -8, maxX: 8, minY: -3.7, maxY: 3.7 }
              : { ...f0, minX: -7.9, maxX: 7.9, minY: -7.9, maxY: 7.9 };
          const slabShapeGeo = createFloorShapeGeometry(padSurf, 3.2);
          const slabMesh = new THREE.Mesh(slabShapeGeo, slabMat);
          slabMesh.position.set(cx, baseY - 0.02, cy);
          slabMesh.rotation.y = rotY;
          tempGroup.add(slabMesh);

          const rimPts = edgesToPositions(new THREE.EdgesGeometry(slabShapeGeo));
          const rimLine = createCrispLineSegments(rimPts, {
            color: palette.slabEdge,
            opacity: 1.0,
            widthPx: 1.12,
          });
          rimLine.position.set(cx, baseY - 0.012, cy);
          rimLine.rotation.y = rotY;
          tempGroup.add(rimLine);

          // Panoramic corner glass window double-mullion accent along the 45° NE bevel
          if (def.id === 'BPO_StationCorner_01') {
            const glassPts = [
              -4.7, 0, -7.9, 7.9, 0, 4.7,
              -4.2, 0, -7.4, 7.4, 0, 4.2,
            ];
            const glassLine = createCrispLineSegments(glassPts, {
              color: palette.researchTint,
              opacity: 0.85,
              widthPx: 1.2,
              lodTier: 'primary',
            });
            glassLine.position.set(cx, baseY + 0.03, cy);
            glassLine.rotation.y = rotY;
            tempGroup.add(glassLine);
          }
        } else if (def.id === 'BPO_Dock_2') {
          const bayHolder = new THREE.Group();
          bayHolder.position.set(cx, baseY, cy);
          bayHolder.rotation.y = rotY;

          const bayGeo = new THREE.BoxGeometry(15.9, 0.28, 31.8);
          const bayMesh = new THREE.Mesh(bayGeo, slabMat);
          bayMesh.position.set(-15.95, -0.16, 0);
          bayHolder.add(bayMesh);

          const bayRimPts = [
            -23.9, -0.015, -15.9, -8.0, -0.015, -15.9,
            -8.0, -0.015, -15.9, -8.0, -0.015, 15.9,
            -8.0, -0.015, 15.9, -23.9, -0.015, 15.9,
            -23.9, -0.015, 15.9, -23.9, -0.015, -15.9,
          ];
          bayHolder.add(createCrispLineSegments(bayRimPts, { color: palette.slabEdge, opacity: 1.0, widthPx: 1.15 }));
          tempGroup.add(bayHolder);

          const gantryArt = buildIndustrialDockGantryArt(mod, def, baseY, 1.0, false, palette);
          bucket.ingestObject(gantryArt.root, gantryArt.extrudeGroup, 'always');
        } else {
          const slabThickness = 0.28;
          const slabW = wM - 0.1;
          const slabD = dM - 0.1;
          const slabGeo = new THREE.BoxGeometry(slabW, slabThickness, slabD);
          const slab = new THREE.Mesh(slabGeo, slabMat);
          slab.position.set(cx, baseY - slabThickness / 2 - 0.02, cy);
          tempGroup.add(slab);

          const shw = slabW / 2;
          const shd = slabD / 2;
          const topRimY = baseY - 0.015;
          const slabTopPts = [
            cx - shw, topRimY, cy - shd, cx + shw, topRimY, cy - shd,
            cx + shw, topRimY, cy - shd, cx + shw, topRimY, cy + shd,
            cx + shw, topRimY, cy + shd, cx - shw, topRimY, cy + shd,
            cx - shw, topRimY, cy + shd, cx - shw, topRimY, cy - shd,
          ];
          tempGroup.add(createCrispLineSegments(slabTopPts, { color: palette.slabEdge, opacity: 1.0, widthPx: 1.12 }));
        }
        bucket.ingestObject(tempGroup, null, 'always');
      }

      // Floor surface(s) placed into their respective floor bucket (only if dirty)!
      for (const surf of def.floors) {
        const surfFloor = mod.floor + surf.floorOffset;
        if (allowedFloors && !allowedFloors.has(surfFloor)) continue;
        const surfBucket = this.getOrCreateStationFloorBucket(surfFloor);
        const surfY = surfFloor * this.activeFloorSpacing;

        const floorGeo = createFloorShapeGeometry(surf, 3.0);
        const floorMat = new THREE.MeshBasicMaterial({
          color: surf.floorOffset > 0 ? palette.floorBalconyFill : palette.floorFill,
          opacity: surf.floorOffset > 0 ? 0.92 : 0.98,
          side: THREE.DoubleSide,
        });
        const floorMesh = new THREE.Mesh(floorGeo, floorMat);
        floorMesh.position.set(cx, surfY + 0.005, cy);
        floorMesh.rotation.y = rotY;

        const floorWrap = new THREE.Group();
        floorWrap.add(floorMesh);
        surfBucket.ingestObject(floorWrap, null, 'always');

        const borderPts = edgesToPositions(new THREE.EdgesGeometry(floorGeo));
        const borderLine = createCrispLineSegments(borderPts, {
          color: surf.floorOffset > 0 ? palette.floorBalconyEdge : palette.floorEdge,
          opacity: 1.0,
          widthPx: 0.95,
          lodTier: surf.floorOffset > 0 ? 'primary' : 'detail',
        });
        borderLine.position.set(cx, surfY + 0.009, cy);
        borderLine.rotation.y = rotY;
        const borderWrap = new THREE.Group();
        borderWrap.add(borderLine);
        const borderSubMode: BatchSubMode =
          surf.floorOffset > 0 || surf.shape === 'ring' ? 'always' : 'building';
        surfBucket.ingestObject(borderWrap, null, borderSubMode);
      }

      // Multi-floor enclosing corner wireframe cage (full hu * floorSpacing height; pitch-responsive per Axiom 1)
      if (bucket && hu > 1) {
        const topRelY = getModuleWireframeHeight(hu, this.activeFloorSpacing, 0.038);
        const hw = wM / 2 - 0.25;
        const hd = dM / 2 - 0.25;
        const pts = buildMultiFloorCageSegments(cx - hw, cy - hd, cx + hw, cy + hd, 0, topRelY);
        bucket.addLineSegments(pts, 'extruded', 'always', {
          color: palette.heightFrame,
          alphaScale: 0.55,
          widthPx: 1.0,
        });
      }
    }

    // Connectors placed into their own connector floor bucket (only if dirty)!
    for (const c of getModuleWorldConnectors(mod, def)) {
      if (allowedFloors && !allowedFloors.has(c.floor)) continue;
      const cBucket = this.getOrCreateStationFloorBucket(c.floor);
      const cyWorld = c.floor * this.activeFloorSpacing + 0.05;
      if (c.type.startsWith('Vertical')) {
        const r = c.type === 'Vertical2x2' ? 3.2 : 1.7;
        const pts = [
          c.x, 0.05, c.y - r, c.x + r, 0.05, c.y,
          c.x + r, 0.05, c.y, c.x, 0.05, c.y + r,
          c.x, 0.05, c.y + r, c.x - r, 0.05, c.y,
          c.x - r, 0.05, c.y, c.x, 0.05, c.y - r,
        ];
        cBucket.addLineSegments(pts, 'flat', 'always', {
          color: palette.connVertical,
          alphaScale: 1.0,
          widthPx: 1.12,
        });
      } else {
        const key = connectorKey(c.x, c.y, c.floor);
        const isMated = matedHorizKeys.has(`${c.moduleId}|${key}`);
        if (isMated) {
          const matedKey = `${c.type}|${key}`;
          if (drawnMated.has(matedKey)) continue;
          drawnMated.add(matedKey);
        }
        const span = getStationConnectorSpan(c.type);
        const col = getStationConnectorColor(c.type, palette);
        const variant = getStationConnectorVariant(c.type);
        const mark = createStationConnectorMark(span, col, 1.0, isMated ? 'mated' : 'open', variant);
        mark.position.set(c.x, cyWorld, c.y);
        mark.rotation.y = -getWorldConnectorVisualRotation(c) * (Math.PI / 2);
        const wrap = new THREE.Group();
        wrap.add(mark);
        cBucket.ingestObject(wrap, null, 'station');
      }
    }

    // Functional module 1m logistics belt ports (Building View, unified with reactor/lab flush port markers)
    const logisticsPorts = getModuleWorldLogisticsPorts(mod, def);
    if (logisticsPorts.length > 0) {
      for (let pi = 0; pi < logisticsPorts.length; pi++) {
        const lp = logisticsPorts[pi];
        if (allowedFloors && !allowedFloors.has(lp.floor)) continue;
        const pBucket = this.getOrCreateStationFloorBucket(lp.floor);
        const portY = lp.floor * this.activeFloorSpacing + 0.057;
        pBucket.ingestObject(
          buildFlushPortMarker(
            lp.edgeX,
            portY,
            lp.edgeY,
            lp.side,
            true,
            1.0,
            palette,
            false,
            palette.portFixedInputLine
          ),
          null,
          'building'
        );
      }
    }

    if (!bucket) return;

    // Unified De-Texted Station/Ship Semantic Overlays:
    // - Functional modules with configured recipe/mining target show a crisp item icon badge (zero default type text!).
    // - Only explicitly user-authored notes (`mod.label` / `mod.dockName`) render as text labels in mid-range overview.
    let anchorX = cx;
    let anchorZ = cy;
    if (def.id === 'BPO_Dock_2') {
      const [rx, ry] = rotateVec2(-15.5, 0, mod.rotation);
      anchorX = cx + rx;
      anchorZ = cy + ry;
    }

    const modRecipe = mod.recipeId ? getRecipeDef(mod.recipeId) : null;
    const modIconItemId = modRecipe?.outputs[0]?.itemId ?? mod.miningItem ?? null;
    if (modIconItemId) {
      const iconTex = getIconBadgeTexture(modIconItemId, palette, this.maxAniso);
      this.queueTextureWarmup(iconTex);
      const badgeSize = THREE.MathUtils.clamp(wM * 0.25, 3.6, 5.4);
      bucket.addLabel('stationIcon', iconTex, badgeSize, anchorX, anchorZ, 0.3, labelRoofHeight * 0.68, 0.98);
    }

    const explicitNote = mod.dockName?.trim() || mod.label?.trim() || null;
    if (explicitNote) {
      const noteTex = getLabelTexture(explicitNote, null, palette, this.maxAniso);
      this.queueTextureWarmup(noteTex);
      const labelW = Math.min(wM * 0.54, 11);
      const noteZ = modIconItemId ? anchorZ + Math.min(wM * 0.24, 4.2) : anchorZ;
      bucket.addLabel('stationNote', noteTex, labelW, anchorX, noteZ, 0.08, labelRoofHeight, 0.88);
    }
  }

  /**
   * Ultra-fast O(|selected|) Shapez 2 selection highlight overlay (never rebuilds world batches!).
   * Renders BOTH crisp perimeter outlines AND merged luminous translucent top pads so every
   * entity being selected (or targeted for Shift area-demolish) glows unmistakably in real time.
   */
  private rebuildSelectionOverlay(state: SceneRenderState, palette: CadThemePalette): void {
    this.clearGroup(this.selectionGroup);
    const activeSel = this.livePreviewSelection ?? state.selection;
    const isDemolishPreview = Boolean(this.liveBoxRect && this.liveBoxMode === 'demolish');
    const highlightColor = isDemolishPreview ? palette.invalidGhost : palette.selectOutline;
    const hasSelection = activeSel.moduleIds.length > 0 || activeSel.buildingIds.length > 0;
    const simIssues = state.simulationIssues ?? [];
    if (!hasSelection && simIssues.length === 0) return;

    const pts: number[] = [];
    const fillTris: number[] = [];

    if (activeSel.moduleIds.length > 0) {
      const modById = getModuleSpatialIndex(state.doc.modules).moduleById;
      for (let i = 0; i < activeSel.moduleIds.length; i++) {
        const mod = modById.get(activeSel.moduleIds[i]);
        if (!mod) continue;
        const def = getModuleDef(mod.type);
        if (!def) continue;
        const hu = def.sizeUnits[2];
        const baseVisible = resolveFloorOptics(mod.floor, state.focusFloor, state.otherLayerMode).opacity > 0.01;
        const upperFocusVisible =
          !baseVisible &&
          hu > 1 &&
          state.focusFloor > mod.floor &&
          state.focusFloor < mod.floor + hu;
        if (!baseVisible && !upperFocusVisible) continue;
        const highlightFloor = baseVisible ? mod.floor : state.focusFloor;
        const [x0, z0, x1, z1] = getModuleBoundsM(mod, def);
        const y = highlightFloor * this.activeFloorSpacing + 0.11;
        const yf = y - 0.012;
        const pad = 0.08;
        const fx0 = x0 + pad;
        const fz0 = z0 + pad;
        const fx1 = x1 - pad;
        const fz1 = z1 - pad;
        fillTris.push(
          fx0, yf, fz0, fx0, yf, fz1, fx1, yf, fz1,
          fx0, yf, fz0, fx1, yf, fz1, fx1, yf, fz0
        );
        pts.push(
          fx0, y, fz0, fx1, y, fz0,
          fx1, y, fz0, fx1, y, fz1,
          fx1, y, fz1, fx0, y, fz1,
          fx0, y, fz1, fx0, y, fz0
        );
        // Corner bracket ticks for crisp CAD selection emphasis
        const cLen = 1.6;
        pts.push(
          x0 - 0.15, y, z0 - 0.15, x0 + cLen, y, z0 - 0.15,
          x0 - 0.15, y, z0 - 0.15, x0 - 0.15, y, z0 + cLen,
          x1 + 0.15, y, z0 - 0.15, x1 - cLen, y, z0 - 0.15,
          x1 + 0.15, y, z0 - 0.15, x1 + 0.15, y, z0 + cLen,
          x1 + 0.15, y, z1 + 0.15, x1 - cLen, y, z1 + 0.15,
          x1 + 0.15, y, z1 + 0.15, x1 + 0.15, y, z1 - cLen,
          x0 - 0.15, y, z1 + 0.15, x0 + cLen, y, z1 + 0.15,
          x0 - 0.15, y, z1 + 0.15, x0 - 0.15, y, z1 - cLen
        );
      }
    }

    if (activeSel.buildingIds.length > 0) {
      const bldById = getBuildingSpatialIndex(state.doc.buildings).buildingById;
      for (let i = 0; i < activeSel.buildingIds.length; i++) {
        const b = bldById.get(activeSel.buildingIds[i]);
        if (!b) continue;
        const def = getBuildableDef(b.type);
        if (!def) continue;
        const op = resolveFloorOptics(b.floor, state.focusFloor, state.otherLayerMode).opacity;
        if (op <= 0.01) continue;
        const [w, d] = getBuildingSizeCells(def, b.rotation);
        const y = b.floor * this.activeFloorSpacing + 0.125;
        const yf = y - 0.012;
        const x0 = b.x + 0.04;
        const z0 = b.y + 0.04;
        const x1 = b.x + w - 0.04;
        const z1 = b.y + d - 0.04;
        fillTris.push(
          x0, yf, z0, x0, yf, z1, x1, yf, z1,
          x0, yf, z0, x1, yf, z1, x1, yf, z0
        );
        pts.push(
          x0, y, z0, x1, y, z0,
          x1, y, z0, x1, y, z1,
          x1, y, z1, x0, y, z1,
          x0, y, z1, x0, y, z0
        );
      }
    }

    if (fillTris.length >= 9) {
      const fillGeo = new THREE.BufferGeometry();
      fillGeo.setAttribute('position', new THREE.Float32BufferAttribute(fillTris, 3));
      const fillMat = new THREE.MeshBasicMaterial({
        color: highlightColor,
        transparent: true,
        opacity: isDemolishPreview ? 0.24 : palette.isLight ? 0.18 : 0.15,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      const fillMesh = new THREE.Mesh(fillGeo, fillMat);
      fillMesh.renderOrder = 13;
      this.selectionGroup.add(fillMesh);
    }

    if (pts.length >= 6) {
      this.selectionGroup.add(
        createCrispLineSegments(pts, {
          color: highlightColor,
          opacity: 1.0,
          widthPx: isDemolishPreview ? 1.9 : 1.75,
          renderOrder: 14,
        })
      );
    }

    if (simIssues.length > 0) {
      const errPts: number[] = [];
      const warnPts: number[] = [];
      const inputWarnPts: number[] = [];
      for (const issue of simIssues) {
        const op = resolveFloorOptics(issue.floor, state.focusFloor, state.otherLayerMode).opacity;
        if (op <= 0.01) continue;
        const y = issue.floor * this.activeFloorSpacing + 0.16;
        const x0 = issue.x + 0.08;
        const z0 = issue.y + 0.08;
        const x1 = issue.x + 0.92;
        const z1 = issue.y + 0.92;
        if (issue.active) {
          const ax0 = issue.x - 0.08;
          const az0 = issue.y - 0.08;
          const ax1 = issue.x + 1.08;
          const az1 = issue.y + 1.08;
          const targetPts = issue.severity === 'error' ? errPts : inputWarnPts;
          targetPts.push(
            ax0, y + 0.03, az0, ax1, y + 0.03, az0,
            ax1, y + 0.03, az0, ax1, y + 0.03, az1,
            ax1, y + 0.03, az1, ax0, y + 0.03, az1,
            ax0, y + 0.03, az1, ax0, y + 0.03, az0
          );
        }
        if (issue.severity === 'error') {
          errPts.push(
            x0, y, z0, x1, y, z0,
            x1, y, z0, x1, y, z1,
            x1, y, z1, x0, y, z1,
            x0, y, z1, x0, y, z0,
            x0 + 0.12, y, z0 + 0.12, x1 - 0.12, y, z1 - 0.12,
            x1 - 0.12, y, z0 + 0.12, x0 + 0.12, y, z1 - 0.12
          );
        } else if (issue.code === 'external-input-needed') {
          // Crisp amber-yellow outer frame + inner diamond pip marking every raw-material HEAD (首)!
          const cx = issue.x + 0.5;
          const cz = issue.y + 0.5;
          const r = 0.24;
          inputWarnPts.push(
            x0, y, z0, x1, y, z0,
            x1, y, z0, x1, y, z1,
            x1, y, z1, x0, y, z1,
            x0, y, z1, x0, y, z0,
            cx, y, cz - r, cx + r, y, cz,
            cx + r, y, cz, cx, y, cz + r,
            cx, y, cz + r, cx - r, y, cz,
            cx - r, y, cz, cx, y, cz - r
          );
        } else if (issue.code === 'blueprint-output') {
          // Crisp amber-yellow outer frame + nested inner square marking every blueprint output TAIL (尾)!
          const ix0 = issue.x + 0.27;
          const iz0 = issue.y + 0.27;
          const ix1 = issue.x + 0.73;
          const iz1 = issue.y + 0.73;
          inputWarnPts.push(
            x0, y, z0, x1, y, z0,
            x1, y, z0, x1, y, z1,
            x1, y, z1, x0, y, z1,
            x0, y, z1, x0, y, z0,
            ix0, y, iz0, ix1, y, iz0,
            ix1, y, iz0, ix1, y, iz1,
            ix1, y, iz1, ix0, y, iz1,
            ix0, y, iz1, ix0, y, iz0
          );
        } else {
          warnPts.push(
            x0, y, z0, x1, y, z0,
            x1, y, z0, x1, y, z1,
            x1, y, z1, x0, y, z1,
            x0, y, z1, x0, y, z0,
            x0 + 0.16, y, z0 + 0.16, x1 - 0.16, y, z1 - 0.16
          );
        }
      }
      if (errPts.length >= 6) {
        this.selectionGroup.add(
          createCrispLineSegments(errPts, {
            color: palette.simErrorColor,
            opacity: 0.96,
            widthPx: 2.1,
            renderOrder: 15,
          })
        );
      }
      if (inputWarnPts.length >= 6) {
        this.selectionGroup.add(
          createCrispLineSegments(inputWarnPts, {
            color: palette.simWarnColor,
            opacity: 0.96,
            widthPx: 1.8,
            renderOrder: 15,
          })
        );
      }
      if (warnPts.length >= 6) {
        this.selectionGroup.add(
          createCrispLineSegments(warnPts, {
            color: palette.simWarnColor,
            opacity: 0.92,
            widthPx: 1.7,
            renderOrder: 15,
          })
        );
      }
    }
  }

  /**
   * Live buildability & docking connector cues when holding a station module (or station stamp blueprint).
   * Split into two decoupled layers so cursor panning across cells NEVER rebuilds the full open-socket base:
   * 1. `dockBaseGroup`: cached open sockets on relevant floors (rebuilt only on docModulesRev / theme / floor / heldTypes change).
   * 2. `dockSealsGroup`: O(G + matches) dynamic mated-lock seals queried directly via `cachedOpenConnsByKey`.
   */
  private rebuildDockHints(state: SceneRenderState, palette: CadThemePalette): void {
    this.clearGroup(this.dockSealsGroup);

    const tool = state.activeTool;
    const isPlacingMod = tool.kind === 'place-module';
    const isStampingMods =
      tool.kind === 'stamp-blueprint' && tool.blueprint.modules.length > 0;
    if (!isPlacingMod && !isStampingMods) {
      if (this.lastDockBaseKey !== 'none') {
        this.clearGroup(this.dockBaseGroup);
        this.lastDockBaseKey = 'none';
      }
      return;
    }

    const heldTypes = new Set<string>();
    const relevantFloors = new Set<number>([state.focusFloor]);
    let localGhostConns: readonly WorldConnector[] = [];
    let shiftX = 0;
    let shiftY = 0;
    let shiftFloor = 0;
    let hasCursorAnchor = false;

    if (tool.kind === 'place-module') {
      const def = getModuleDef(tool.moduleType);
      if (!def) {
        if (this.lastDockBaseKey !== 'none') {
          this.clearGroup(this.dockBaseGroup);
          this.lastDockBaseKey = 'none';
        }
        return;
      }
      for (const c of def.connectors) heldTypes.add(c.type);
      if (state.cursorWorld) {
        hasCursorAnchor = true;
        const gx = Math.floor(state.cursorWorld.x / this.activeUnitM);
        const gy = Math.floor(state.cursorWorld.y / this.activeUnitM);
        localGhostConns = collectOpenGhostConnectors(
          [
            {
              id: '__ghost_mod',
              type: def.id,
              gx,
              gy,
              floor: state.focusFloor,
              rotation: tool.rotation,
            },
          ],
          { gx: 0, gy: 0, floor: 0 }
        );
        for (let i = 0; i < localGhostConns.length; i++) {
          relevantFloors.add(localGhostConns[i].floor);
        }
      }
    } else if (tool.kind === 'stamp-blueprint') {
      localGhostConns = getCachedOpenGhostConnectors(tool.blueprint.modules);
      const anchorFloor = state.focusFloor + tool.floorOffset;
      for (let i = 0; i < localGhostConns.length; i++) {
        const gc = localGhostConns[i];
        heldTypes.add(gc.type);
        relevantFloors.add(gc.floor + anchorFloor);
      }
      if (state.cursorWorld) {
        hasCursorAnchor = true;
        shiftX = Math.floor(Math.floor(state.cursorWorld.x) / this.activeUnitM) * this.activeUnitM;
        shiftY = Math.floor(Math.floor(state.cursorWorld.y) / this.activeUnitM) * this.activeUnitM;
        shiftFloor = anchorFloor;
      }
    }

    // 1. Rebuild static open-socket base ONLY when doc modules, theme, floors, or compatible connector types change
    const sortedTypes = Array.from(heldTypes).sort().join(',');
    const sortedFloors = Array.from(relevantFloors).sort((a, b) => a - b).join(',');
    const nextBaseKey = `${this.docModulesRev}|${palette.id}|${state.focusFloor}|${sortedFloors}|${sortedTypes}`;
    if (nextBaseKey !== this.lastDockBaseKey) {
      this.lastDockBaseKey = nextBaseKey;
      this.clearGroup(this.dockBaseGroup);
      const baseLines = new CrispLineBatcher();

      for (let i = 0; i < this.cachedAllConnectors.length; i++) {
        const c = this.cachedAllConnectors[i];
        const isVertical = c.type.startsWith('Vertical');
        const key = getWorldConnectorKey(c);
        if (!isVertical && this.cachedMatedHorizKeys.has(`${c.moduleId}|${key}`)) continue;

        if (!isVertical && !relevantFloors.has(c.floor)) continue;
        if (isVertical && !relevantFloors.has(c.floor) && Math.abs(c.floor - state.focusFloor) > 1) continue;

        const compatible = heldTypes.size === 0 || heldTypes.has(c.type);
        const cyWorld = c.floor * this.activeFloorSpacing + 0.13;

        if (isVertical) {
          if (!compatible) continue;
          const r = c.type === 'Vertical2x2' ? 3.7 : 2.1;
          baseLines.add(
            [
              c.x, cyWorld, c.y - r, c.x + r, cyWorld, c.y,
              c.x + r, cyWorld, c.y, c.x, cyWorld, c.y + r,
              c.x, cyWorld, c.y + r, c.x - r, cyWorld, c.y,
              c.x - r, cyWorld, c.y, c.x, cyWorld, c.y - r,
            ],
            {
              color: palette.connVertical,
              opacity: c.floor === state.focusFloor ? 0.95 : 0.45,
              widthPx: 1.5,
            }
          );
          continue;
        }

        const span = getStationConnectorSpan(c.type);
        const variant = getStationConnectorVariant(c.type);
        const baseCol = getStationConnectorColor(c.type, palette);
        const col = compatible ? (c.type === 'Large' ? palette.validGhost : baseCol) : baseCol;
        addStationConnectorMark(
          baseLines,
          span,
          col,
          compatible ? 0.92 : 0.32,
          compatible ? 'hint-match' : 'hint-dim',
          c.x,
          cyWorld,
          c.y,
          -getWorldConnectorVisualRotation(c) * (Math.PI / 2),
          variant
        );
      }

      baseLines.flush(this.dockBaseGroup, 14);
    }

    // 2. Dynamic mated-lock seals in O(G + matches) using cachedOpenConnsByKey
    if (!hasCursorAnchor || localGhostConns.length === 0 || this.cachedOpenConnsByKey.size === 0) return;

    const matchSealsPts: number[] = [];
    const sealedKeys = new Set<string>();

    for (let i = 0; i < localGhostConns.length; i++) {
      const gc = localGhostConns[i];
      const wx = gc.x + shiftX;
      const wy = gc.y + shiftY;
      const wf = gc.floor + shiftFloor;
      const key = `${Math.round(wx * 2)},${Math.round(wy * 2)},${wf}`;
      if (sealedKeys.has(key)) continue;
      const peers = this.cachedOpenConnsByKey.get(key);
      if (!peers) continue;

      let matched: WorldConnector | null = null;
      for (let j = 0; j < peers.length; j++) {
        if (areWorldConnectorsMated(peers[j], gc)) {
          matched = peers[j];
          break;
        }
      }
      if (!matched) continue;
      sealedKeys.add(key);

      const cyWorld = matched.floor * this.activeFloorSpacing + 0.13;
      if (matched.type.startsWith('Vertical')) {
        const rOuter = matched.type === 'Vertical2x2' ? 4.0 : 2.35;
        const rInner = rOuter * 0.62;
        for (const r of [rOuter, rInner]) {
          matchSealsPts.push(
            matched.x, cyWorld + 0.04, matched.y - r, matched.x + r, cyWorld + 0.04, matched.y,
            matched.x + r, cyWorld + 0.04, matched.y, matched.x, cyWorld + 0.04, matched.y + r,
            matched.x, cyWorld + 0.04, matched.y + r, matched.x - r, cyWorld + 0.04, matched.y,
            matched.x - r, cyWorld + 0.04, matched.y, matched.x, cyWorld + 0.04, matched.y - r
          );
        }
      } else {
        const span = getStationConnectorSpan(matched.type) + 0.6;
        const hs = span / 2;
        const visRot = getWorldConnectorVisualRotation(matched);
        const cosR = Math.cos(visRot * (Math.PI / 2));
        const sinR = Math.sin(visRot * (Math.PI / 2));
        const tx = -sinR;
        const tz = cosR;
        const nx = cosR;
        const nz = sinR;
        for (const off of [-0.32, 0.32]) {
          matchSealsPts.push(
            matched.x + nx * off - tx * hs, cyWorld + 0.04, matched.y + nz * off - tz * hs,
            matched.x + nx * off + tx * hs, cyWorld + 0.04, matched.y + nz * off + tz * hs
          );
        }
        const dr = 0.95;
        matchSealsPts.push(
          matched.x + nx * dr, cyWorld + 0.04, matched.y + nz * dr, matched.x + tx * dr, cyWorld + 0.04, matched.y + tz * dr,
          matched.x + tx * dr, cyWorld + 0.04, matched.y + tz * dr, matched.x - nx * dr, cyWorld + 0.04, matched.y - nz * dr,
          matched.x - nx * dr, cyWorld + 0.04, matched.y - nz * dr, matched.x - tx * dr, cyWorld + 0.04, matched.y - tz * dr,
          matched.x - tx * dr, cyWorld + 0.04, matched.y - tz * dr, matched.x + nx * dr, cyWorld + 0.04, matched.y + nz * dr
        );
      }
    }

    if (matchSealsPts.length >= 6) {
      this.dockSealsGroup.add(
        createCrispLineSegments(matchSealsPts, {
          color: palette.dockMatchHint,
          opacity: 1.0,
          widthPx: 1.9,
          renderOrder: 15,
        })
      );
    }
  }

  private addGhostConnectors(
    target: CrispLineBatcher,
    mod: PlacedModule,
    def: StationModuleDef,
    palette: CadThemePalette,
    ghostColor: number,
    offset: { gx: number; gy: number; floor: number } = { gx: 0, gy: 0, floor: 0 }
  ): void {
    for (const c of getModuleWorldConnectors(mod, def, offset)) {
      const cyWorld = c.floor * this.activeFloorSpacing + 0.1;
      if (c.type.startsWith('Vertical')) {
        const r = c.type === 'Vertical2x2' ? 3.2 : 1.7;
        const pts = [
          c.x, cyWorld, c.y - r, c.x + r, cyWorld, c.y,
          c.x + r, cyWorld, c.y, c.x, cyWorld, c.y + r,
          c.x, cyWorld, c.y + r, c.x - r, cyWorld, c.y,
          c.x - r, cyWorld, c.y, c.x, cyWorld, c.y - r,
        ];
        target.add(pts, { color: ghostColor, opacity: 0.96, widthPx: 1.4 });
      } else {
        const span = getStationConnectorSpan(c.type);
        const variant = getStationConnectorVariant(c.type);
        const col =
          c.type === 'XLarge'
            ? palette.connXLarge
            : c.type === 'LargeSide'
              ? palette.connLargeSide
              : ghostColor;
        addStationConnectorMark(
          target,
          span,
          col,
          0.96,
          'ghost',
          c.x,
          cyWorld,
          c.y,
          -getWorldConnectorVisualRotation(c) * (Math.PI / 2),
          variant
        );
      }
    }
  }

  private getCurrentExtrusionScale(): number {
    const pitchDeg = THREE.MathUtils.radToDeg(this.rig.currentPitchRad);
    return computeDomainExtrusionScale(this.activeCategory, pitchDeg);
  }

  private computeDistanceLod(dist = this.rig.currentDistance): number {
    return computeNormalizedDetailLod(dist, this.activeUnitM);
  }

  private computeMicroLod(dist = this.rig.currentDistance): number {
    return computeNormalizedMicroLod(dist, this.activeUnitM);
  }

  /**
   * Unified per-frame frustum culling, tri-aperture floor optics, instanced SDF belt sync,
   * fog sync, and silent non-blocking label texture pre-upload (strictly inside single continuous `tick()`).
   */
  private syncPerFrameWorldVisuals(uploadWarmupTextures = true): void {
    const state = this.lastState;
    if (!state) return;

    const cam = this.rig.camera;
    cam.updateMatrixWorld();
    _projScreenMat.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_projScreenMat);

    const dist = this.rig.currentDistance;
    const detailLod = this.computeDistanceLod(dist);
    const microLod = this.computeMicroLod(dist);
    const yScale = this.getCurrentExtrusionScale();

    // Attenuate atmospheric fog cleanly on macro overview zoom so 560m mega-stations stay crystal clear!
    let fogColor = _fallbackFogColor;
    let fogDensity = 0.00018;
    if (this.scene.fog instanceof THREE.FogExp2) {
      const baseDensity = this.activePalette.isLight ? 0.00008 : 0.00018;
      const farAtten = THREE.MathUtils.clamp(1.0 - (dist - 160) / 300, 0.05, 1.0);
      this.scene.fog.density = baseDensity * farAtten;
      fogColor = this.scene.fog.color;
      fogDensity = this.scene.fog.density;
    }

    const camYaw = this.rig.currentYawRad;
    const camPos = cam.position;
    const unitM = this.activeUnitM;

    // Layer 1: Compact per-floor station & ship hulls/slabs/connectors (~5 buckets, always crisp!)
    for (const bucket of this.stationFloorBuckets.values()) {
      if (bucket.isEmpty) {
        bucket.root.visible = false;
        continue;
      }
      const optics = resolveFloorOptics(bucket.floor, state.focusFloor, state.otherLayerMode);
      if (optics.opacity <= 0.01 || !_frustum.intersectsBox(bucket.worldBounds)) {
        bucket.root.visible = false;
        continue;
      }
      bucket.root.visible = true;
      bucket.syncVisuals(optics, state.viewMode, detailLod, microLod, yScale, camPos, _frustum, unitM, camYaw);
    }

    // Layer 2: Analytic-SDF Instanced Belts (1 Draw Call per visible floor, unified geometry parity!)
    for (const beltLayer of this.beltFloorLayers.values()) {
      const optics = resolveFloorOptics(beltLayer.floor, state.focusFloor, state.otherLayerMode);
      beltLayer.syncVisible(_frustum, optics.opacity, detailLod, microLod, fogColor, fogDensity);
    }

    // Layer 3: 64m frustum-culled non-belt machines & underground links (unified across all floors, zero focus-cull pop!)
    for (const bucket of this.machineChunkBuckets.values()) {
      if (bucket.isEmpty) {
        bucket.root.visible = false;
        continue;
      }
      const optics = resolveFloorOptics(bucket.floor, state.focusFloor, state.otherLayerMode);
      if (optics.opacity <= 0.01 || !_frustum.intersectsBox(bucket.worldBounds)) {
        bucket.root.visible = false;
        continue;
      }
      bucket.root.visible = true;
      bucket.syncVisuals(optics, state.viewMode, detailLod, microLod, yScale, camPos, _frustum, unitM, camYaw);
    }

    if (Math.abs(yScale - this.lastExtrusionScale) > 1e-4) {
      this.lastExtrusionScale = yScale;
      for (let i = 0; i < this.ghostExtrudeTargets.length; i++) {
        this.ghostExtrudeTargets[i].scale.y = yScale;
      }
    }
    if (this.activeStampTemplate && this.stampGhostGroup.visible) {
      this.activeStampTemplate.syncExtrusion(yScale);
    }

    this.updateDoorwayOverlay(state);

    // Progressive silent label texture & offscreen bucket VBO pre-upload (strictly inside single tick())
    // so first Q/E floor switch and rapid zoom-out NEVER stall on synchronous GPU uploads!
    if (uploadWarmupTextures) {
      if (this.pendingTextureUploads.length > 0) {
        const batch = Math.min(4, this.pendingTextureUploads.length);
        for (let i = 0; i < batch; i++) {
          const tex = this.pendingTextureUploads.pop()!;
          this.renderer.initTexture(tex);
        }
      }
      if (this.pendingWarmupBuckets.length > 0 && !this.cameraDragging) {
        let warmed = 0;
        while (this.pendingWarmupBuckets.length > 0 && warmed < 2) {
          const bucket = this.pendingWarmupBuckets.pop()!;
          if (!bucket.isDisposed && !bucket.isEmpty && !bucket.gpuWarmed) {
            this.warmupBucketGpu(bucket);
            warmed++;
          }
        }
      }
    }
  }

  private updateRoundedGrid(state: SceneRenderState): void {
    const u = this.roundedGrid.uniforms;
    const mesh = this.roundedGrid.mesh;
    mesh.position.y = state.focusFloor * this.activeFloorSpacing + 0.018;

    const isStation = state.viewMode === 'station';
    const cellSize = isStation ? this.activeUnitM : 1.0;
    const cursorRadius = isStation ? 44.0 : 6.8;
    u.uCellSize.value = cellSize;
    u.uCursorRadius.value = cursorRadius;
    u.uCornerRadius.value = isStation ? 0.06 : 0.14;

    const cursor = state.cursorWorld;
    const showForTool =
      state.activeTool.kind !== 'select' || state.boxSelectRect !== null || state.beltPreview.length > 0;
    u.uCursorActive.value = cursor ? 1.0 : 0.0;
    if (cursor) {
      u.uCursorWorld.value.set(cursor.x, cursor.y);
      u.uOpacity.value = showForTool ? 0.64 : isStation ? 0.3 : 0.42;
    }

    let hasFocusRect = false;
    if (state.boxSelectRect) {
      u.uFocusRect.value.set(
        state.boxSelectRect.minX,
        state.boxSelectRect.minY,
        state.boxSelectRect.maxX,
        state.boxSelectRect.maxY
      );
      hasFocusRect = true;
    } else if (state.beltPreview.length > 0) {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const s of state.beltPreview) {
        minX = Math.min(minX, s.x);
        minY = Math.min(minY, s.y);
        maxX = Math.max(maxX, s.x + 1);
        maxY = Math.max(maxY, s.y + 1);
      }
      u.uFocusRect.value.set(minX, minY, maxX, maxY);
      hasFocusRect = true;
    } else if (cursor && state.activeTool.kind === 'place-building') {
      const def = getBuildableDef(state.activeTool.buildingType);
      if (def) {
        const pendingEntry =
          def.kind === 'underground'
            ? findActivePendingUndergroundEntry(state.doc, state.activeTool, state.focusFloor)
            : null;
        if (pendingEntry) {
          const target = resolveUndergroundExitTarget(pendingEntry, def, cursor);
          u.uFocusRect.value.set(
            Math.min(pendingEntry.x, target.x),
            Math.min(pendingEntry.y, target.y),
            Math.max(pendingEntry.x, target.x) + 1,
            Math.max(pendingEntry.y, target.y) + 1
          );
          hasFocusRect = true;
        } else {
          const [w, d] = getBuildingSizeCells(def, state.activeTool.rotation);
          const bx = Math.floor(cursor.x - w / 2 + 0.5);
          const by = Math.floor(cursor.y - d / 2 + 0.5);
          u.uFocusRect.value.set(bx, by, bx + w, by + d);
          hasFocusRect = true;
        }
      }
    } else if (cursor && state.activeTool.kind === 'stamp-blueprint') {
      const bounds = getBlueprintBoundsM(state.activeTool.blueprint);
      const hasMods = state.activeTool.blueprint.modules.length > 0;
      const ax = hasMods ? Math.floor(cursor.x / this.activeUnitM) * this.activeUnitM : Math.floor(cursor.x);
      const ay = hasMods ? Math.floor(cursor.y / this.activeUnitM) * this.activeUnitM : Math.floor(cursor.y);
      u.uFocusRect.value.set(ax, ay, ax + bounds.width, ay + bounds.depth);
      hasFocusRect = true;
    }
    u.uHasFocusRect.value = hasFocusRect ? 1.0 : 0.0;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    if (cursor) {
      minX = cursor.x - cursorRadius;
      minY = cursor.y - cursorRadius;
      maxX = cursor.x + cursorRadius;
      maxY = cursor.y + cursorRadius;
    }
    if (hasFocusRect) {
      const rect = u.uFocusRect.value;
      const padding = cellSize * 2.5;
      minX = Math.min(minX, rect.x - padding);
      minY = Math.min(minY, rect.y - padding);
      maxX = Math.max(maxX, rect.z + padding);
      maxY = Math.max(maxY, rect.w + padding);
    }

    mesh.visible = !this.cameraDragging && (cursor !== null || hasFocusRect);
    if (mesh.visible) {
      mesh.position.x = (minX + maxX) * 0.5;
      mesh.position.z = (minY + maxY) * 0.5;
      mesh.scale.set(Math.max(0.001, maxX - minX), 1, Math.max(0.001, maxY - minY));
    }
    this.updateDoorwayOverlay(state);
  }

  /**
   * Zero-CPU-rebuild Building View doorway highlight controller.
   * Illuminates open (mated) vs. sealed (unmated) doorways in a generous viewport-scaled radius
   * ONLY during interactive building actions in Building View (strictly off in Station View & Ship mode).
   */
  private updateDoorwayOverlay(state: SceneRenderState): void {
    const isInteractive =
      state.activeTool.kind === 'place-building' ||
      state.activeTool.kind === 'stamp-blueprint' ||
      state.activeTool.kind === 'demolish' ||
      (this.liveBoxRect ?? state.boxSelectRect) !== null ||
      state.beltPreview.length > 0;
    const active =
      this.activeCategory === 'station' && state.viewMode === 'building' && isInteractive;
    if (!active) {
      this.doorwayOverlay.syncVisible(false, state.focusFloor, 0, 0, 68, 0);
      return;
    }
    const cursor = this.liveCursorWorld ?? state.cursorWorld;
    const focusX = cursor && !this.cameraDragging ? cursor.x : this.rig.targetX;
    const focusZ = cursor && !this.cameraDragging ? cursor.y : this.rig.targetZ;
    // Generous viewport-scaled radius (68m..185m) so panning/routing never feels clipped or pops in
    const radiusM = Math.max(68, Math.min(185, this.rig.currentDistance * 1.15));
    const opacity = this.activePalette.isLight ? 0.92 : 0.95;
    this.doorwayOverlay.syncVisible(true, state.focusFloor, focusX, focusZ, radiusM, opacity);
  }

  private addFlatRectGhost(x0: number, z0: number, x1: number, z1: number, y: number, color: number, opacity = 0.88): void {
    const pts = [
      x0, y, z0, x1, y, z0,
      x1, y, z0, x1, y, z1,
      x1, y, z1, x0, y, z1,
      x0, y, z1, x0, y, z0,
    ];
    this.previewLineBatch!.add(pts, { color, opacity, widthPx: 1.3 });
  }

  private rebuildPreview(state: SceneRenderState, palette: CadThemePalette): void {
    // Fast-path: Blueprint Stamp Ghost uses pre-compiled GPU-batched template + DataTexture status (ZERO rebuild on move!)
    if (state.activeTool.kind === 'stamp-blueprint' && state.beltPreview.length === 0) {
      this.syncStampGhost(state, palette);
      return;
    }

    this.stampGhostGroup.visible = false;
    const startedAt = performance.now();
    const batch = new CrispLineBatcher();
    this.previewLineBatch = batch;
    try {
      this.rebuildPreviewContent(state, palette);
    } finally {
      batch.flush(this.previewGroup, 18);
      this.previewGroup.traverse((obj) => {
        if ((obj as LineSegments2).isLineSegments2) {
          const seg = obj as LineSegments2;
          const tier = (seg.material?.userData?.lodTier ?? 'primary') as CrispLineLodTier;
          seg.renderOrder = tier === 'micro' || tier === 'detail' ? 17 : 18;
          if (seg.material) {
            seg.material.depthTest = false;
            seg.material.depthWrite = false;
          }
        } else if ((obj as THREE.Mesh).isMesh) {
          const mesh = obj as THREE.Mesh;
          mesh.renderOrder = 16;
          const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
          for (const mat of mats) {
            if (mat) {
              mat.depthTest = false;
              mat.depthWrite = false;
            }
          }
        }
      });
      this.previewLineBatch = null;
      this.perf.recordStage('preview', startedAt);
    }
  }

  private rebuildPreviewContent(state: SceneRenderState, palette: CadThemePalette): void {
    this.clearGroup(this.previewGroup);
    this.ghostExtrudeTargets = [];
    const yScale = this.getCurrentExtrusionScale();

    if (state.beltPreview.length > 0 && state.activeTool.kind === 'place-building') {
      const beltType = state.activeTool.buildingType;
      const ugType = getMatchingUndergroundType(beltType) ?? beltType;
      const baseY = state.focusFloor * this.activeFloorSpacing + 0.07;
      const lines = this.previewLineBatch!;
      const validPadTris: number[] = [];
      const invalidPadTris: number[] = [];
      const pairEndpoints = new Map<number, { inSeg?: BeltCellSpec; outSeg?: BeltCellSpec; valid: boolean }>();

      const overlayByCell = new Map<number, PreviewOverlaySegment>();
      for (let i = 0; i < state.beltPreview.length; i++) {
        const seg = state.beltPreview[i];
        overlayByCell.set(packCellKey(seg.x, seg.y), seg);
      }
      const validRailPts: number[] = [];
      const invalidRailPts: number[] = [];

      for (const seg of state.beltPreview) {
        const isUg = seg.kind === 'underground-in' || seg.kind === 'underground-out';
        const issue = validateBuildingPlacement(
          state.doc,
          { type: isUg ? ugType : beltType, x: seg.x, y: seg.y, floor: state.focusFloor, rotation: seg.rotation },
          { allowBeltReplace: true }
        );
        const col = issue ? palette.invalidGhost : palette.validGhost;
        if (isUg) {
          // Crisp double-framed underground hood preview (IN / OUT)
          this.addFlatRectGhost(seg.x + 0.06, seg.y + 0.06, seg.x + 0.94, seg.y + 0.94, baseY + 0.02, col, 0.96);
          this.addFlatRectGhost(seg.x + 0.2, seg.y + 0.2, seg.x + 0.8, seg.y + 0.8, baseY + 0.02, col, 0.72);
          const padTris = issue ? invalidPadTris : validPadTris;
          const px0 = seg.x + 0.08;
          const px1 = seg.x + 0.92;
          const pz0 = seg.y + 0.08;
          const pz1 = seg.y + 0.92;
          const py = baseY + 0.01;
          padTris.push(
            px0, py, pz0, px0, py, pz1, px1, py, pz1,
            px0, py, pz0, px1, py, pz1, px1, py, pz0
          );
          addDirectionalChevron(lines, 0.32, col, 0.98, seg.x + 0.5, baseY + 0.03, seg.y + 0.5, seg.rotation);

          if (seg.pairIndex !== undefined) {
            const p = pairEndpoints.get(seg.pairIndex) ?? { valid: true };
            if (seg.kind === 'underground-in') p.inSeg = seg;
            else p.outSeg = seg;
            if (issue) p.valid = false;
            pairEndpoints.set(seg.pairIndex, p);
          } else if (seg.kind === 'underground-in') {
            // Armed underground dive (distance 0): draw dashed reach guide ray forward up to native max span (maxLength - 1)
            const ugMaxSpan = Math.max(1, (getBuildableDef(ugType)?.maxLength ?? 8) - 1);
            const dx = seg.rotation === 0 ? 1 : seg.rotation === 2 ? -1 : 0;
            const dy = seg.rotation === 1 ? 1 : seg.rotation === 3 ? -1 : 0;
            lines.add(
              [seg.x + 0.5, baseY + 0.04, seg.y + 0.5, seg.x + 0.5 + dx * ugMaxSpan, baseY + 0.04, seg.y + 0.5 + dy * ugMaxSpan],
              { color: col, opacity: 0.85, widthPx: 1.4, dashed: true, dashSize: 0.35, gapSize: 0.24 }
            );
          }
        } else {
          // WYSIWYG preview using exact unified `BeltInMask` 7-shape rail contours!
          const inMask = computePreviewBeltInMask(
            state.doc,
            state.focusFloor,
            seg.x,
            seg.y,
            seg.rotation,
            overlayByCell
          );
          const cx = seg.x + 0.5;
          const cz = seg.y + 0.5;
          const rot = seg.rotation;
          const toWX = (lx: number, lz: number) =>
            cx + (rot === 0 ? lx : rot === 1 ? -lz : rot === 2 ? -lx : lz);
          const toWZ = (lx: number, lz: number) =>
            cz + (rot === 0 ? lz : rot === 1 ? lx : rot === 2 ? -lz : -lx);
          const targetRails = issue ? invalidRailPts : validRailPts;
          emitBeltLocalRailsForMask(
            inMask,
            (x1, z1, x2, z2) => {
              targetRails.push(toWX(x1, z1), baseY, toWZ(x1, z1), toWX(x2, z2), baseY, toWZ(x2, z2));
            },
            (acx, acz, rad, a0, a1, steps) => {
              for (let si = 0; si < steps; si++) {
                const t0 = a0 + ((a1 - a0) * si) / steps;
                const t1 = a0 + ((a1 - a0) * (si + 1)) / steps;
                targetRails.push(
                  toWX(acx + Math.cos(t0) * rad, acz + Math.sin(t0) * rad),
                  baseY,
                  toWZ(acx + Math.cos(t0) * rad, acz + Math.sin(t0) * rad),
                  toWX(acx + Math.cos(t1) * rad, acz + Math.sin(t1) * rad),
                  baseY,
                  toWZ(acx + Math.cos(t1) * rad, acz + Math.sin(t1) * rad)
                );
              }
            }
          );
          addDirectionalChevron(lines, 0.26, col, 0.94, cx, baseY + 0.01, cz, seg.rotation);
        }

        if (seg.isWaypoint) {
          const cx = seg.x + 0.5;
          const cz = seg.y + 0.5;
          const r = 0.44;
          const wy = baseY + 0.045;
          lines.add(
            [
              cx, wy, cz - r, cx + r, wy, cz,
              cx + r, wy, cz, cx, wy, cz + r,
              cx, wy, cz + r, cx - r, wy, cz,
              cx - r, wy, cz, cx, wy, cz - r,
            ],
            { color: palette.selectOutline, opacity: 0.98, widthPx: 1.8 }
          );
        }
      }

      if (validRailPts.length >= 6) {
        lines.add(validRailPts, { color: palette.validGhost, opacity: 0.9, widthPx: 1.5 });
      }
      if (invalidRailPts.length >= 6) {
        lines.add(invalidRailPts, { color: palette.invalidGhost, opacity: 0.92, widthPx: 1.6 });
      }

      // Draw crisp dashed underground tunnel bridges between each matched IN/OUT pair
      for (const pair of pairEndpoints.values()) {
        if (!pair.inSeg || !pair.outSeg) continue;
        const linkCol = pair.valid ? palette.validGhost : palette.invalidGhost;
        lines.add(
          [
            pair.inSeg.x + 0.5, baseY + 0.04, pair.inSeg.y + 0.5,
            pair.outSeg.x + 0.5, baseY + 0.04, pair.outSeg.y + 0.5,
          ],
          { color: linkCol, opacity: 0.94, widthPx: 1.7, dashed: true, dashSize: 0.34, gapSize: 0.22 }
        );
      }
      for (const [tris, color] of [
        [validPadTris, palette.validGhost],
        [invalidPadTris, palette.invalidGhost],
      ] as const) {
        if (tris.length < 9) continue;
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.Float32BufferAttribute(tris, 3));
        this.previewGroup.add(new THREE.Mesh(
          geo,
          new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.22, depthWrite: false, side: THREE.DoubleSide })
        ));
      }
      return;
    }

    if (!state.cursorWorld) return;
    const baseY = state.focusFloor * this.activeFloorSpacing;

    // 1a. Select mode live hover highlight (shapez 2 whisper-light outline around hovered machine/belt/module)
    if (state.activeTool.kind === 'select') {
      if (state.boxSelectRect) return;
      const col = palette.selectOutline;
      if (state.viewMode === 'building') {
        const cx = Math.floor(state.cursorWorld.x);
        const cy = Math.floor(state.cursorWorld.y);
        const hit = findBuildingAtCell(state.doc, cx, cy, state.focusFloor);
        if (hit) {
          const def = getBuildableDef(hit.type);
          const [w, d] = def ? getBuildingSizeCells(def, hit.rotation) : [1, 1];
          const x0 = hit.x + 0.03;
          const z0 = hit.y + 0.03;
          const x1 = hit.x + w - 0.03;
          const z1 = hit.y + d - 0.03;
          const y = baseY + 0.13;
          const pad = new THREE.Mesh(
            new THREE.PlaneGeometry(Math.max(0.1, x1 - x0), Math.max(0.1, z1 - z0)),
            new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.08, depthWrite: false, side: THREE.DoubleSide })
          );
          pad.rotation.x = -Math.PI / 2;
          pad.position.set((x0 + x1) / 2, y - 0.01, (z0 + z1) / 2);
          this.previewGroup.add(pad);
          this.addFlatRectGhost(x0, z0, x1, z1, y, col, 0.72);
        }
      } else {
        const hit = findModuleAtWorldPoint(state.doc, state.cursorWorld.x, state.cursorWorld.y, state.focusFloor);
        if (hit) {
          const def = getModuleDef(hit.type);
          if (def) {
            const [minX, minY, maxX, maxY] = getModuleBoundsM(hit, def);
            const x0 = minX + 0.16;
            const z0 = minY + 0.16;
            const x1 = maxX - 0.16;
            const z1 = maxY - 0.16;
            const y = baseY + 0.14;
            const pad = new THREE.Mesh(
              new THREE.PlaneGeometry(Math.max(1, x1 - x0), Math.max(1, z1 - z0)),
              new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.055, depthWrite: false, side: THREE.DoubleSide })
            );
            pad.rotation.x = -Math.PI / 2;
            pad.position.set((x0 + x1) / 2, y - 0.01, (z0 + z1) / 2);
            this.previewGroup.add(pad);
            this.addFlatRectGhost(x0, z0, x1, z1, y, col, 0.62);
          }
        }
      }
      return;
    }

    // 1b. Demolish brush live target highlight (red footprint + subtle diagonal X on hovered target)
    if (state.activeTool.kind === 'demolish') {
      if (state.boxSelectRect) return;
      const col = palette.invalidGhost;
      if (state.viewMode === 'building') {
        const cx = Math.floor(state.cursorWorld.x);
        const cy = Math.floor(state.cursorWorld.y);
        const hit = findBuildingAtCell(state.doc, cx, cy, state.focusFloor);
        if (hit) {
          const def = getBuildableDef(hit.type);
          const [w, d] = def ? getBuildingSizeCells(def, hit.rotation) : [1, 1];
          const x0 = hit.x + 0.04;
          const z0 = hit.y + 0.04;
          const x1 = hit.x + w - 0.04;
          const z1 = hit.y + d - 0.04;
          const y = baseY + 0.14;
          const pad = new THREE.Mesh(
            new THREE.PlaneGeometry(Math.max(0.1, x1 - x0), Math.max(0.1, z1 - z0)),
            new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.22, depthWrite: false, side: THREE.DoubleSide })
          );
          pad.rotation.x = -Math.PI / 2;
          pad.position.set((x0 + x1) / 2, y - 0.01, (z0 + z1) / 2);
          this.previewGroup.add(pad);
          const inset = Math.min(0.22, Math.min(w, d) * 0.22);
          const pts = [
            x0, y, z0, x1, y, z0,
            x1, y, z0, x1, y, z1,
            x1, y, z1, x0, y, z1,
            x0, y, z1, x0, y, z0,
            x0 + inset, y + 0.01, z0 + inset, x1 - inset, y + 0.01, z1 - inset,
            x1 - inset, y + 0.01, z0 + inset, x0 + inset, y + 0.01, z1 - inset,
          ];
          this.previewLineBatch!.add(pts, { color: col, opacity: 0.98, widthPx: 2.0 });
        } else {
          this.addFlatRectGhost(cx + 0.1, cy + 0.1, cx + 0.9, cy + 0.9, baseY + 0.1, col, 0.42);
        }
      } else {
        const hit = findModuleAtWorldPoint(state.doc, state.cursorWorld.x, state.cursorWorld.y, state.focusFloor);
        if (hit) {
          const def = getModuleDef(hit.type);
          if (def) {
            const [minX, minY, maxX, maxY] = getModuleBoundsM(hit, def);
            const x0 = minX + 0.18;
            const z0 = minY + 0.18;
            const x1 = maxX - 0.18;
            const z1 = maxY - 0.18;
            const y = baseY + 0.16;
            const pad = new THREE.Mesh(
              new THREE.PlaneGeometry(Math.max(1, x1 - x0), Math.max(1, z1 - z0)),
              new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.18, depthWrite: false, side: THREE.DoubleSide })
            );
            pad.rotation.x = -Math.PI / 2;
            pad.position.set((x0 + x1) / 2, y - 0.01, (z0 + z1) / 2);
            this.previewGroup.add(pad);
            const cxM = (x0 + x1) / 2;
            const czM = (z0 + z1) / 2;
            const arm = Math.min(3.2, Math.min(x1 - x0, z1 - z0) * 0.22);
            const pts = [
              x0, y, z0, x1, y, z0,
              x1, y, z0, x1, y, z1,
              x1, y, z1, x0, y, z1,
              x0, y, z1, x0, y, z0,
              cxM - arm, y + 0.01, czM - arm, cxM + arm, y + 0.01, czM + arm,
              cxM + arm, y + 0.01, czM - arm, cxM - arm, y + 0.01, czM + arm,
            ];
            this.previewLineBatch!.add(pts, { color: col, opacity: 0.98, widthPx: 2.2 });
          }
        } else {
          const gx = Math.floor(state.cursorWorld.x / this.activeUnitM);
          const gy = Math.floor(state.cursorWorld.y / this.activeUnitM);
          this.addFlatRectGhost(
            gx * this.activeUnitM + 0.3,
            gy * this.activeUnitM + 0.3,
            (gx + 1) * this.activeUnitM - 0.3,
            (gy + 1) * this.activeUnitM - 0.3,
            baseY + 0.12,
            col,
            0.35
          );
        }
      }
      return;
    }

    // 2. Single Station Module placement ghost
    if (state.activeTool.kind === 'place-module') {
      const def = getModuleDef(state.activeTool.moduleType);
      if (!def) return;
      const [wu, du, hu] = getModuleSizeUnits(def, state.activeTool.rotation);
      const gx = Math.floor(state.cursorWorld.x / this.activeUnitM);
      const gy = Math.floor(state.cursorWorld.y / this.activeUnitM);
      const issue = validateModulePlacement(state.doc, {
        type: def.id,
        gx,
        gy,
        floor: state.focusFloor,
        rotation: state.activeTool.rotation,
      });
      const col = issue ? palette.invalidGhost : palette.validGhost;
      const x0 = gx * this.activeUnitM + 0.12;
      const z0 = gy * this.activeUnitM + 0.12;
      const x1 = (gx + wu) * this.activeUnitM - 0.12;
      const z1 = (gy + du) * this.activeUnitM - 0.12;

      const ghostMod: PlacedModule = {
        id: '__ghost_mod',
        type: def.id,
        gx,
        gy,
        floor: state.focusFloor,
        rotation: state.activeTool.rotation,
        label: state.activeTool.label,
      };

      if (!def.hasFactoryFloor) {
        const ghostArt =
          def.domain === 'ship'
            ? buildShipModuleArt(ghostMod, def, baseY + 0.04, 0.96, false, palette, col)
            : buildStationModuleArt(ghostMod, def, baseY + 0.04, 0.96, false, palette, col);
        ghostArt.extrudeGroup.scale.y = yScale;
        this.ghostExtrudeTargets.push(ghostArt.extrudeGroup);
        this.previewGroup.add(ghostArt.root);
        this.addFlatRectGhost(x0, z0, x1, z1, baseY + 0.06, col, 0.28);
      } else if (def.id === 'BPO_StationCorner_01') {
        const [cx, cy] = getModuleCenterM(ghostMod, def);
        const padSurf: StationFloorSurfaceDef = { ...def.floors[0], minX: -7.9, maxX: 7.9, minY: -7.9, maxY: 7.9 };
        const shapeGeo = createFloorShapeGeometry(padSurf, 3.2);
        const rimLine = createCrispLineSegments(edgesToPositions(new THREE.EdgesGeometry(shapeGeo)), {
          color: col,
          opacity: 0.96,
          widthPx: 1.4,
        });
        shapeGeo.dispose();
        rimLine.position.set(cx, baseY + 0.08, cy);
        rimLine.rotation.y = -ghostMod.rotation * (Math.PI / 2);
        this.previewGroup.add(rimLine);
      } else if (def.id === 'BPO_Dock_2') {
        const ghostGantry = buildIndustrialDockGantryArt(ghostMod, def, baseY + 0.04, 0.96, false, palette, col);
        ghostGantry.extrudeGroup.scale.y = yScale;
        this.ghostExtrudeTargets.push(ghostGantry.extrudeGroup);
        this.previewGroup.add(ghostGantry.root);
        this.addFlatRectGhost(x0, z0, x1, z1, baseY + 0.08, col, 0.65);
      } else {
        this.addFlatRectGhost(x0, z0, x1, z1, baseY + 0.08, col, 0.94);
        if (hu > 1) {
          const ghostExtrude = new THREE.Group();
          ghostExtrude.position.set(0, baseY + 0.08, 0);
          const topRelY = getModuleWireframeHeight(hu, this.activeFloorSpacing, 0.08);
          const cagePts = buildMultiFloorCageSegments(x0, z0, x1, z1, 0, topRelY);
          ghostExtrude.add(
            createCrispLineSegments(cagePts, {
              color: col,
              opacity: 0.62,
              widthPx: 1.25,
            })
          );
          for (const surf of def.floors) {
            if (surf.floorOffset <= 0) continue;
            const midY = surf.floorOffset * this.activeFloorSpacing;
            ghostExtrude.add(
              createCrispLineSegments(
                [
                  x0, midY, z0, x1, midY, z0,
                  x1, midY, z0, x1, midY, z1,
                  x1, midY, z1, x0, midY, z1,
                  x0, midY, z1, x0, midY, z0,
                ],
                { color: col, opacity: 0.45, widthPx: 1.0, lodTier: 'detail' }
              )
            );
          }
          ghostExtrude.scale.y = yScale;
          this.ghostExtrudeTargets.push(ghostExtrude);
          this.previewGroup.add(ghostExtrude);
        }
      }

      this.addGhostConnectors(this.previewLineBatch!, ghostMod, def, palette, col);
      if (state.viewMode === 'building') {
        const ghostPorts = getModuleWorldLogisticsPorts(ghostMod, def);
        const portColor = issue ? palette.invalidGhost : palette.portFixedInputLine;
        for (let pi = 0; pi < ghostPorts.length; pi++) {
          const lp = ghostPorts[pi];
          const py = lp.floor * this.activeFloorSpacing + 0.085;
          this.previewGroup.add(
            buildFlushPortMarker(lp.edgeX, py, lp.edgeY, lp.side, true, 0.92, palette, false, portColor)
          );
        }
      }
      return;
    }

    // 3. Single Building placement ghost
    if (state.activeTool.kind === 'place-building') {
      const def = getBuildableDef(state.activeTool.buildingType);
      if (!def) return;

      if (def.kind === 'underground') {
        const maxSpan = getUndergroundMaxSpan(def);
        const pendingEntry = findActivePendingUndergroundEntry(state.doc, state.activeTool, state.focusFloor);
        const lines = this.previewLineBatch!;

        if (pendingEntry) {
          // Step 2: Paired EXIT (OUT) preview — highlight anchored entry, max-span guide rail, and live tunnel link
          const [dx, dy] = rotationToDelta(pendingEntry.rotation);
          const px = -dy;
          const py = dx;
          const ex0 = pendingEntry.x + 0.5;
          const ez0 = pendingEntry.y + 0.5;
          const maxEndX = ex0 + dx * maxSpan;
          const maxEndZ = ez0 + dy * maxSpan;

          // Anchored IN highlight ring
          this.addFlatRectGhost(
            pendingEntry.x + 0.04,
            pendingEntry.y + 0.04,
            pendingEntry.x + 0.96,
            pendingEntry.y + 0.96,
            baseY + 0.11,
            palette.selectOutline,
            0.96
          );
          this.addFlatRectGhost(
            pendingEntry.x + 0.14,
            pendingEntry.y + 0.14,
            pendingEntry.x + 0.86,
            pendingEntry.y + 0.86,
            baseY + 0.11,
            palette.validGhost,
            0.78
          );

          // Soft full-range reach rail + end cap tick
          lines.add(
            [ex0, baseY + 0.08, ez0, maxEndX, baseY + 0.08, maxEndZ],
            { color: palette.validGhost, opacity: 0.36, widthPx: 1.05, dashed: true, dashSize: 0.35, gapSize: 0.25 }
          );
          lines.add(
            [maxEndX - px * 0.32, baseY + 0.09, maxEndZ - py * 0.32, maxEndX + px * 0.32, baseY + 0.09, maxEndZ + py * 0.32],
            { color: palette.validGhost, opacity: 0.58, widthPx: 1.2 }
          );

          const target = resolveUndergroundExitTarget(pendingEntry, def, state.cursorWorld);
          const placementIssue = target.validDirection
            ? validateBuildingPlacement(
                state.doc,
                {
                  type: def.id,
                  x: target.x,
                  y: target.y,
                  floor: state.focusFloor,
                  rotation: pendingEntry.rotation,
                },
                { allowBeltReplace: true, allowForceReplace: state.forceReplaceHeld }
              )
            : { kind: 'building-overlap' as const, message: 'invalid-direction' };
          const col = placementIssue ? palette.invalidGhost : palette.validGhost;

          const ghostBld: PlacedBuilding = {
            id: '__ghost',
            type: def.id,
            x: target.x,
            y: target.y,
            floor: state.focusFloor,
            rotation: pendingEntry.rotation,
            undergroundMode: 'out',
          };
          const ghostArt = buildMachineLineArt(ghostBld, def, baseY + 0.05, 0.96, false, palette, col);
          ghostArt.extrudeGroup.scale.y = yScale;
          this.ghostExtrudeTargets.push(ghostArt.extrudeGroup);
          this.previewGroup.add(ghostArt.root);
          this.addFlatRectGhost(target.x + 0.04, target.y + 0.04, target.x + 0.96, target.y + 0.96, baseY + 0.1, col, 0.88);

          if (target.validDirection) {
            const tx = target.x + 0.5;
            const tz = target.y + 0.5;
            lines.add(
              [ex0, baseY + 0.11, ez0, tx, baseY + 0.11, tz],
              { color: col, opacity: 0.96, widthPx: 1.8, dashed: true, dashSize: 0.36, gapSize: 0.22 }
            );
            if (target.clamped) {
              // Extra double-tick at max span cap to signal clamped reach
              const capX = tx + dx * 0.44;
              const capZ = tz + dy * 0.44;
              lines.add(
                [capX - px * 0.38, baseY + 0.12, capZ - py * 0.38, capX + px * 0.38, baseY + 0.12, capZ + py * 0.38],
                { color: col, opacity: 0.95, widthPx: 1.7 }
              );
            }
          }
          return;
        }

        // Step 1: Entry (IN) preview — also highlights resumable unpaired same-type IN under cursor
        const bx = Math.floor(state.cursorWorld.x);
        const by = Math.floor(state.cursorWorld.y);
        const existingAtCell = !state.forceReplaceHeld
          ? findBuildingAtCell(state.doc, bx, by, state.focusFloor)
          : null;
        const canResumeExistingIn = Boolean(
          existingAtCell &&
            existingAtCell.type === def.id &&
            existingAtCell.undergroundMode !== 'out' &&
            (!existingAtCell.undergroundPartnerId ||
              !getBuildingSpatialIndex(state.doc.buildings).buildingById.has(existingAtCell.undergroundPartnerId))
        );
        const previewRot = canResumeExistingIn ? existingAtCell!.rotation : state.activeTool.rotation;
        const issue = canResumeExistingIn
          ? null
          : validateBuildingPlacement(
              state.doc,
              { type: def.id, x: bx, y: by, floor: state.focusFloor, rotation: previewRot },
              { allowBeltReplace: true, allowForceReplace: state.forceReplaceHeld }
            );
        const col = canResumeExistingIn
          ? palette.selectOutline
          : issue
            ? palette.invalidGhost
            : palette.validGhost;

        if (!canResumeExistingIn) {
          const ghostBld: PlacedBuilding = {
            id: '__ghost',
            type: def.id,
            x: bx,
            y: by,
            floor: state.focusFloor,
            rotation: previewRot,
            undergroundMode: 'in',
          };
          const ghostArt = buildMachineLineArt(ghostBld, def, baseY + 0.05, 0.96, false, palette, col);
          ghostArt.extrudeGroup.scale.y = yScale;
          this.ghostExtrudeTargets.push(ghostArt.extrudeGroup);
          this.previewGroup.add(ghostArt.root);
        }
        this.addFlatRectGhost(bx + 0.04, by + 0.04, bx + 0.96, by + 0.96, baseY + 0.1, col, 0.84);

        const [dx, dy] = rotationToDelta(previewRot);
        const px = -dy;
        const py = dx;
        const endX = bx + 0.5 + dx * maxSpan;
        const endZ = by + 0.5 + dy * maxSpan;
        lines.add(
          [bx + 0.5, baseY + 0.1, by + 0.5, endX, baseY + 0.1, endZ],
          { color: col, opacity: 0.78, widthPx: 1.2, dashed: true, dashSize: 0.35, gapSize: 0.25 }
        );
        lines.add(
          [endX - px * 0.28, baseY + 0.1, endZ - py * 0.28, endX + px * 0.28, baseY + 0.1, endZ + py * 0.28],
          { color: col, opacity: 0.78, widthPx: 1.25 }
        );
        return;
      }

      const [w, d] = getBuildingSizeCells(def, state.activeTool.rotation);
      const bx = Math.floor(state.cursorWorld.x - w / 2 + 0.5);
      const by = Math.floor(state.cursorWorld.y - d / 2 + 0.5);
      const issue = validateBuildingPlacement(
        state.doc,
        { type: def.id, x: bx, y: by, floor: state.focusFloor, rotation: state.activeTool.rotation },
        { allowBeltReplace: def.kind === 'belt', allowForceReplace: state.forceReplaceHeld }
      );
      const col = issue ? palette.invalidGhost : palette.validGhost;
      if (def.kind === 'belt') {
        this.addFlatRectGhost(bx + 0.14, by + 0.14, bx + 0.86, by + 0.86, baseY + 0.09, col, 0.88);
        addDirectionalChevron(
          this.previewLineBatch!,
          0.32,
          col,
          0.96,
          bx + 0.5,
          baseY + 0.1,
          by + 0.5,
          state.activeTool.rotation
        );
      } else {
        const ghostBld = {
          id: '__ghost',
          type: def.id,
          x: bx,
          y: by,
          floor: state.focusFloor,
          rotation: state.activeTool.rotation,
          undergroundMode: state.activeTool.undergroundMode,
          recipeId: state.activeTool.recipeId,
          label: state.activeTool.label,
          disabledPorts: state.activeTool.disabledPorts,
          priorityIn: state.activeTool.priorityIn,
          priorityOut: state.activeTool.priorityOut,
          portFilters: state.activeTool.portFilters,
          filterItems: state.activeTool.filterItems,
        };
        const ghostArt = buildMachineLineArt(ghostBld, def, baseY + 0.05, 0.96, false, palette, col);
        ghostArt.extrudeGroup.scale.y = yScale;
        this.ghostExtrudeTargets.push(ghostArt.extrudeGroup);
        this.previewGroup.add(ghostArt.root);
        this.addFlatRectGhost(bx + 0.04, by + 0.04, bx + w - 0.04, by + d - 0.04, baseY + 0.09, col, 0.72);
      }
      return;
    }
  }

  private rebuildBoxSelect(
    state: SceneRenderState,
    palette: CadThemePalette,
    mode: BoxSelectMode = 'replace'
  ): void {
    const rect = state.boxSelectRect;
    const key = rect
      ? `${palette.id}|${mode}|${state.selectionLayerMode}|${state.focusFloor}|${state.otherLayerMode}|${rect.minX},${rect.minY},${rect.maxX},${rect.maxY}`
      : 'none';
    if (key === this.lastBoxSelectKey) return;
    const startedAt = performance.now();
    this.lastBoxSelectKey = key;
    this.clearGroup(this.boxSelectGroup);
    if (!rect) {
      this.perf.recordStage('boxSelect', startedAt);
      return;
    }
    const { minX, minY, maxX, maxY } = rect;
    const w = Math.max(0.2, maxX - minX);
    const d = Math.max(0.2, maxY - minY);
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;

    let lowFloor = state.focusFloor;
    let highFloor = state.focusFloor;
    if (
      state.selectionLayerMode === 'all' ||
      (state.selectionLayerMode === 'visible' && state.otherLayerMode !== 'solo')
    ) {
      let docMin = Math.min(0, state.focusFloor);
      let docMax = Math.max(state.focusFloor + 2, state.selectionLayerMode === 'all' ? 3 : 2);
      for (let i = 0; i < state.doc.modules.length; i++) {
        const m = state.doc.modules[i];
        const span = getModuleDef(m.type)?.sizeUnits[2] ?? 1;
        if (m.floor < docMin) docMin = m.floor;
        if (m.floor + span - 1 > docMax) docMax = m.floor + span - 1;
      }
      for (let i = 0; i < state.doc.buildings.length; i++) {
        const f = state.doc.buildings[i].floor;
        if (f < docMin) docMin = f;
        if (f > docMax) docMax = f;
      }
      lowFloor = docMin;
      highFloor = docMax;
    }

    const y0 = lowFloor * this.activeFloorSpacing - 0.05;
    const y1 = highFloor * this.activeFloorSpacing + (highFloor === lowFloor ? 0.6 : 1.6);
    const h = Math.max(0.55, y1 - y0);

    const boxColor =
      mode === 'demolish'
        ? palette.invalidGhost
        : mode === 'sub'
          ? palette.simWarnColor
          : palette.selectOutline;
    const fillOpacity = mode === 'demolish' ? 0.11 : 0.07;

    const geo = new THREE.BoxGeometry(w, h, d);
    const fill = new THREE.Mesh(
      geo,
      new THREE.MeshBasicMaterial({ color: boxColor, transparent: true, opacity: fillOpacity, depthWrite: false })
    );
    fill.position.set(cx, (y0 + y1) / 2, cy);
    fill.renderOrder = 16;
    this.boxSelectGroup.add(fill);

    const edges = createCrispLineSegments(edgesToPositions(new THREE.EdgesGeometry(geo)), {
      color: boxColor,
      opacity: mode === 'demolish' ? 0.96 : 0.88,
      widthPx: mode === 'demolish' ? 1.55 : 1.35,
      renderOrder: 18,
    });
    edges.position.copy(fill.position);
    this.boxSelectGroup.add(edges);
    this.perf.recordStage('boxSelect', startedAt);
  }

  private tick = (now: number): void => {
    if (this.disposed) return;
    const workStartedAt = performance.now();
    this.perf.noteRafFired();
    this.rafId = requestAnimationFrame(this.tick);
    this.perf.noteRafScheduled();
    const dt = Math.min(0.05, (now - this.lastTime) / 1000);
    this.lastTime = now;

    let right = 0;
    let forward = 0;
    if (this.keysDown.has('KeyD') || this.keysDown.has('ArrowRight')) right += 1;
    if (this.keysDown.has('KeyA') || this.keysDown.has('ArrowLeft')) right -= 1;
    if (this.keysDown.has('KeyW') || this.keysDown.has('ArrowUp')) forward += 1;
    if (this.keysDown.has('KeyS') || this.keysDown.has('ArrowDown')) forward -= 1;
    if (right !== 0 || forward !== 0) {
      this.rig.panByAxes(right, forward, dt);
    }

    this.rig.update(dt, now);
    this.beforeRender?.();
    this.syncPerFrameWorldVisuals(true);
    const renderStartedAt = performance.now();
    this.renderer.render(this.scene, this.rig.camera);
    this.perf.recordStage('render', renderStartedAt);
    this.perf.recordFrame(now, workStartedAt);
  };

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.rafId);
    this.perf.noteRafCancelled();
    this.beforeRender = null;
    this.pendingTextureUploads.length = 0;
    this.clearWorldBuckets();
    this.clearStampTemplates();
    this.clearGroup(this.referenceGroup);
    this.clearGroup(this.selectionGroup);
    this.clearGroup(this.dockBaseGroup);
    this.clearGroup(this.dockSealsGroup);
    this.clearGroup(this.previewGroup);
    this.clearGroup(this.boxSelectGroup);
    this.doorwayOverlay.dispose();
    this.roundedGrid.mesh.geometry.dispose();
    (this.roundedGrid.mesh.material as THREE.Material).dispose();
    if (Object.getOwnPropertyDescriptor(window, '__MS_CAD_PERF__')?.get === this.perfWindowGetter) {
      delete (window as { __MS_CAD_PERF__?: CadPerfSnapshot }).__MS_CAD_PERF__;
    }
    this.renderer.dispose();
    if (this.renderer.domElement.parentElement === this.container) {
      this.container.removeChild(this.renderer.domElement);
    }
  }
}
