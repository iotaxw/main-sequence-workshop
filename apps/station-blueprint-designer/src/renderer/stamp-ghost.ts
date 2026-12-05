import * as THREE from 'three';
import type { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { getBuildableDef, getModuleDef } from '../core/catalog';
import { evaluateStampPlacementStatus } from '../core/commands';
import {
  buildingChunkCoord,
  buildMultiFloorCageSegments,
  computeUndergroundLinks,
  getBuildingSizeCells,
  getModuleBoundsM,
  getModuleCenterM,
  getModuleSizeUnits,
  getModuleWireframeHeight,
  getModuleWorldConnectors,
  packBuildingChunkKey,
} from '../core/geometry';
import type {
  BlueprintDocument,
  PlacedModule,
  StationFloorSurfaceDef,
  StationModuleDef,
} from '../core/types';
import {
  createStampGhostLineSegments,
  type CrispLineLodTier,
  type CrispLineOptions,
  type StampGhostLineUniforms,
} from './crisp-lines';
import {
  buildIndustrialDockGantryArt,
  buildMachineLineArt,
  buildShipModuleArt,
  buildStationModuleArt,
} from './line-art';
import type { CadThemePalette } from './theme';

const STATUS_TEX_WIDTH = 256;
/** Sentinel RGB used during template ingestion to distinguish status-reactive strokes/fills from fixed semantic roles */
const GHOST_STATUS_SENTINEL = 0xfe00fe;

type FixedPaletteRole =
  | 'connXLarge'
  | 'portActiveLine'
  | 'portDisabledLine'
  | 'portFixedInputLine'
  | 'lineDetail'
  | 'linePrimary';

const FIXED_PALETTE_ROLES: readonly FixedPaletteRole[] = [
  'connXLarge',
  'portActiveLine',
  'portDisabledLine',
  'portFixedInputLine',
  'lineDetail',
  'linePrimary',
];

type GhostColorRole = 'status' | FixedPaletteRole | `hex:${number}`;
type BatchLayer = 'flat' | 'extruded';

interface StampLineAccum {
  layer: BatchLayer;
  role: GhostColorRole;
  widthPx: number;
  lodTier: CrispLineLodTier;
  dashed: boolean;
  dashSize: number;
  gapSize: number;
  validOpacity: number;
  invalidOpacity: number;
  positions: number[];
  entityIndices: number[];
}

interface StampMeshAccum {
  layer: BatchLayer;
  role: GhostColorRole;
  opacity: number;
  doubleSide: boolean;
  positions: number[];
  entityIndices: number[];
}

interface StampChunkAccum {
  lines: Map<string, StampLineAccum>;
  meshes: Map<string, StampMeshAccum>;
}

interface StampFloorGroup {
  root: THREE.Group;
  extrudeGroup: THREE.Group;
}

const STAMP_MESH_VERT_GLSL = /* glsl */ `
  attribute float aEntityIndex;
  uniform sampler2D uStatusTex;
  uniform vec2 uStatusTexSize;
  varying float vGhostBad;

  void main() {
    float _gRow = floor( aEntityIndex / uStatusTexSize.x );
    float _gCol = aEntityIndex - _gRow * uStatusTexSize.x;
    vec2 _gUv = vec2( ( _gCol + 0.5 ) / uStatusTexSize.x, ( _gRow + 0.5 ) / uStatusTexSize.y );
    vGhostBad = step( 0.5, texture2D( uStatusTex, _gUv ).r );
    gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
  }
`;

const STAMP_MESH_FRAG_GLSL = /* glsl */ `
  uniform vec3 uValidColor;
  uniform vec3 uInvalidColor;
  uniform float uOpacity;
  uniform float uUseStatusColor;
  varying float vGhostBad;

  void main() {
    float _gBad = step( 0.5, vGhostBad ) * uUseStatusColor;
    vec3 _gCol = mix( uValidColor, uInvalidColor, _gBad );
    gl_FragColor = vec4( _gCol, uOpacity );
    #include <colorspace_fragment>
  }
`;

export function createStampGhostMeshMaterial(
  uniforms: StampGhostLineUniforms,
  opacity: number,
  fixedColor: boolean,
  doubleSide: boolean
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uStatusTex: uniforms.uStatusTex,
      uStatusTexSize: uniforms.uStatusTexSize,
      uValidColor: uniforms.uValidColor,
      uInvalidColor: uniforms.uInvalidColor,
      uOpacity: { value: opacity },
      uUseStatusColor: { value: fixedColor ? 0.0 : 1.0 },
    },
    vertexShader: STAMP_MESH_VERT_GLSL,
    fragmentShader: STAMP_MESH_FRAG_GLSL,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    side: doubleSide ? THREE.DoubleSide : THREE.FrontSide,
  });
}

function createFloorCornerGeometry(surf: StationFloorSurfaceDef, bevelC = 3.2): THREE.ShapeGeometry {
  const shape = new THREE.Shape();
  const northCutX = THREE.MathUtils.clamp(surf.minY + bevelC, surf.minX + 1, surf.maxX - 1);
  const eastCutY = THREE.MathUtils.clamp(surf.maxX - bevelC, surf.minY + 1, surf.maxY - 1);
  shape.moveTo(surf.minX, -surf.minY);
  shape.lineTo(northCutX, -surf.minY);
  shape.lineTo(surf.maxX, -eastCutY);
  shape.lineTo(surf.maxX, -surf.maxY);
  shape.lineTo(surf.minX, -surf.maxY);
  shape.closePath();
  const geo = new THREE.ShapeGeometry(shape);
  geo.rotateX(-Math.PI / 2);
  return geo;
}

function getGhostConnectorMarkPositions(span: number): number[] {
  const hs = span / 2;
  const tickIn = 0.3;
  const arrowOut = 1.0;
  return [
    -0.06, 0, -hs, -0.06, 0, hs,
    -tickIn, 0, -hs, -0.06, 0, -hs,
    -tickIn, 0, hs, -0.06, 0, hs,
    -0.06, 0, -0.48, arrowOut, 0, 0,
    arrowOut, 0, 0, -0.06, 0, 0.48,
  ];
}

function pushTransformedSegs(
  dstPts: number[],
  dstIdx: number[],
  entityIndex: number,
  pts: readonly number[],
  tx: number,
  ty: number,
  tz: number,
  rotationY: number
): void {
  const c = Math.cos(rotationY);
  const s = Math.sin(rotationY);
  for (let i = 0; i < pts.length; i += 6) {
    const ax = pts[i];
    const ay = pts[i + 1];
    const az = pts[i + 2];
    const bx = pts[i + 3];
    const by = pts[i + 4];
    const bz = pts[i + 5];
    dstPts.push(
      tx + c * ax + s * az,
      ty + ay,
      tz - s * ax + c * az,
      tx + c * bx + s * bz,
      ty + by,
      tz - s * bx + c * bz
    );
    dstIdx.push(entityIndex);
  }
}

/**
 * Pre-compiled, GPU-batched Blueprint Stamp Ghost template.
 *
 * Separates 4 orthogonal axes so cursor movement NEVER rebuilds geometry:
 * 1. Blueprint content -> compiled ONCE into per-(relFloor, 64m chunk) merged LineSegments2 + Mesh VBOs.
 * 2. World anchor (X, Y, floor) -> O(1) `root.position.set(shiftX, anchorFloor * floorSpacing, shiftY)`.
 * 3. Per-entity valid/invalid status -> 1-byte-per-entity RGBA DataTexture upload (only when bytes change).
 * 4. Theme & pitch extrusion -> uniform color updates + `floorGroup.extrudeGroup.scale.y = yScale`.
 */
export class StampGhostTemplate {
  readonly bp: BlueprintDocument;
  readonly floorSpacing: number;
  readonly unitM: number;
  readonly root = new THREE.Group();

  private readonly floorGroups = new Map<number, StampFloorGroup>();
  private readonly modCount: number;
  private readonly bldCount: number;
  private readonly linkEndpoints: Array<{ fromBldIdx: number; toBldIdx: number }> = [];

  private readonly statusRaw: Uint8Array;
  private readonly statusTexData: Uint8Array;
  private readonly statusTex: THREE.DataTexture;
  private readonly statusTexSize: THREE.Vector2;

  private readonly statusUniforms: StampGhostLineUniforms;
  private readonly fixedRoleUniforms = new Map<FixedPaletteRole, StampGhostLineUniforms>();
  private readonly literalUniforms = new Map<number, StampGhostLineUniforms>();

  private lastExtrusionScale = -1;
  private lastStatusKey = '';
  private disposed = false;

  constructor(
    bp: BlueprintDocument,
    palette: CadThemePalette,
    unitM: number,
    floorSpacing: number
  ) {
    this.bp = bp;
    this.unitM = unitM;
    this.floorSpacing = floorSpacing;
    this.modCount = bp.modules.length;
    this.bldCount = bp.buildings.length;

    const bldIndexById = new Map<string, number>();
    for (let i = 0; i < bp.buildings.length; i++) {
      bldIndexById.set(bp.buildings[i].id, i);
    }
    const ugLinks = computeUndergroundLinks(bp);
    for (let i = 0; i < ugLinks.length; i++) {
      const fromIdx = bldIndexById.get(ugLinks[i].fromId);
      const toIdx = bldIndexById.get(ugLinks[i].toId);
      if (fromIdx !== undefined && toIdx !== undefined) {
        this.linkEndpoints.push({ fromBldIdx: fromIdx, toBldIdx: toIdx });
      }
    }

    const totalSlots = Math.max(1, this.modCount + this.bldCount + this.linkEndpoints.length);
    const texH = Math.max(1, Math.ceil(totalSlots / STATUS_TEX_WIDTH));
    this.statusRaw = new Uint8Array(Math.max(1, this.modCount + this.bldCount));
    this.statusTexData = new Uint8Array(STATUS_TEX_WIDTH * texH * 4);
    this.statusTex = new THREE.DataTexture(this.statusTexData, STATUS_TEX_WIDTH, texH, THREE.RGBAFormat);
    this.statusTex.magFilter = THREE.NearestFilter;
    this.statusTex.minFilter = THREE.NearestFilter;
    this.statusTex.generateMipmaps = false;
    this.statusTex.unpackAlignment = 1;
    this.statusTex.flipY = false;
    this.statusTex.needsUpdate = true;
    this.statusTexSize = new THREE.Vector2(STATUS_TEX_WIDTH, texH);

    this.statusUniforms = {
      uStatusTex: { value: this.statusTex },
      uStatusTexSize: { value: this.statusTexSize },
      uValidColor: { value: new THREE.Color(palette.validGhost) },
      uInvalidColor: { value: new THREE.Color(palette.invalidGhost) },
    };

    const hexToRole = new Map<number, FixedPaletteRole>();
    for (const role of FIXED_PALETTE_ROLES) {
      const hex = palette[role];
      if (!hexToRole.has(hex)) {
        hexToRole.set(hex, role);
      }
    }
    const resolveRole = (hex: number): GhostColorRole => {
      if (hex === GHOST_STATUS_SENTINEL) return 'status';
      const role = hexToRole.get(hex);
      if (role) return role;
      return `hex:${hex}`;
    };

    const chunkAccums = new Map<string, StampChunkAccum>();
    const getChunk = (relFloor: number, worldX: number, worldZ: number): StampChunkAccum => {
      const ck = packBuildingChunkKey(buildingChunkCoord(worldX), buildingChunkCoord(worldZ));
      const key = `${relFloor}|${ck}`;
      let c = chunkAccums.get(key);
      if (!c) {
        c = { lines: new Map(), meshes: new Map() };
        chunkAccums.set(key, c);
      }
      return c;
    };

    const getLineAccum = (
      chunk: StampChunkAccum,
      layer: BatchLayer,
      role: GhostColorRole,
      opts: {
        widthPx?: number;
        lodTier?: CrispLineLodTier;
        dashed?: boolean;
        dashSize?: number;
        gapSize?: number;
        validOpacity?: number;
        invalidOpacity?: number;
      }
    ): StampLineAccum => {
      const widthPx = Math.round((opts.widthPx ?? 1.25) * 20) / 20;
      const lodTier = opts.lodTier ?? 'primary';
      const dashed = Boolean(opts.dashed);
      const dashSize = opts.dashSize ?? 0.35;
      const gapSize = opts.gapSize ?? 0.28;
      const validOpacity = Math.round((opts.validOpacity ?? 0.9) * 100) / 100;
      const invalidOpacity = Math.round((opts.invalidOpacity ?? Math.min(1.0, validOpacity + 0.04)) * 100) / 100;
      const key = `${layer}|${role}|${widthPx}|${lodTier}|${dashed ? `${dashSize}:${gapSize}` : 'S'}|${validOpacity}:${invalidOpacity}`;
      let acc = chunk.lines.get(key);
      if (!acc) {
        acc = {
          layer,
          role,
          widthPx,
          lodTier,
          dashed,
          dashSize,
          gapSize,
          validOpacity,
          invalidOpacity,
          positions: [],
          entityIndices: [],
        };
        chunk.lines.set(key, acc);
      }
      return acc;
    };

    const addLineSegs = (
      chunk: StampChunkAccum,
      layer: BatchLayer,
      role: GhostColorRole,
      entityIndex: number,
      pts: readonly number[],
      opts: {
        widthPx?: number;
        lodTier?: CrispLineLodTier;
        dashed?: boolean;
        dashSize?: number;
        gapSize?: number;
        validOpacity?: number;
        invalidOpacity?: number;
      }
    ): void => {
      if (pts.length < 6) return;
      const acc = getLineAccum(chunk, layer, role, opts);
      const out = acc.positions;
      const idx = acc.entityIndices;
      for (let i = 0; i < pts.length; i += 6) {
        out.push(pts[i], pts[i + 1], pts[i + 2], pts[i + 3], pts[i + 4], pts[i + 5]);
        idx.push(entityIndex);
      }
    };

    const addMeshTris = (
      chunk: StampChunkAccum,
      layer: BatchLayer,
      role: GhostColorRole,
      entityIndex: number,
      geo: THREE.BufferGeometry,
      matrix: THREE.Matrix4,
      opacity: number,
      doubleSide: boolean
    ): void => {
      const posAttr = geo.attributes.position;
      if (!posAttr || posAttr.count < 3) return;
      const op = Math.round(opacity * 100) / 100;
      const key = `${layer}|${role}|${op}|${doubleSide ? 1 : 0}`;
      let acc = chunk.meshes.get(key);
      if (!acc) {
        acc = {
          layer,
          role,
          opacity: op,
          doubleSide,
          positions: [],
          entityIndices: [],
        };
        chunk.meshes.set(key, acc);
      }
      const out = acc.positions;
      const idx = acc.entityIndices;
      const v = new THREE.Vector3();
      const index = geo.index;
      if (index) {
        for (let i = 0; i < index.count; i++) {
          v.fromBufferAttribute(posAttr, index.getX(i)).applyMatrix4(matrix);
          out.push(v.x, v.y, v.z);
          idx.push(entityIndex);
        }
      } else {
        for (let i = 0; i < posAttr.count; i++) {
          v.fromBufferAttribute(posAttr, i).applyMatrix4(matrix);
          out.push(v.x, v.y, v.z);
          idx.push(entityIndex);
        }
      }
    };

    const invFlatMat = new THREE.Matrix4();
    const invExtrudeMat = new THREE.Matrix4();
    const relMat = new THREE.Matrix4();
    const tmpV = new THREE.Vector3();

    const ingestSubtree = (
      obj: THREE.Object3D,
      extrudeSubtree: THREE.Object3D | null,
      relFloor: number,
      entityIndex: number,
      chunk: StampChunkAccum
    ): void => {
      obj.updateMatrixWorld(true);
      const floorBaseY = relFloor * floorSpacing;
      invFlatMat.makeTranslation(0, -floorBaseY, 0);
      invExtrudeMat.makeTranslation(0, -(floorBaseY + 0.038), 0);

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
          relMat.multiplyMatrices(layer === 'extruded' ? invExtrudeMat : invFlatMat, node.matrixWorld);
          const acc = getLineAccum(chunk, layer, resolveRole(opts.color ?? GHOST_STATUS_SENTINEL), {
            widthPx: opts.widthPx,
            lodTier: opts.lodTier,
            dashed: opts.dashed,
            dashSize: opts.dashSize,
            gapSize: opts.gapSize,
            validOpacity: opts.opacity ?? 0.94,
            invalidOpacity: Math.min(1.0, (opts.opacity ?? 0.94) + 0.04),
          });
          const out = acc.positions;
          const idx = acc.entityIndices;
          for (let i = 0; i < rawPts.length; i += 6) {
            tmpV.set(rawPts[i], rawPts[i + 1], rawPts[i + 2]).applyMatrix4(relMat);
            const ax = tmpV.x;
            const ay = tmpV.y;
            const az = tmpV.z;
            tmpV.set(rawPts[i + 3], rawPts[i + 4], rawPts[i + 5]).applyMatrix4(relMat);
            out.push(ax, ay, az, tmpV.x, tmpV.y, tmpV.z);
            idx.push(entityIndex);
          }
          return;
        }

        if ((node as THREE.Mesh).isMesh && !(node as LineSegments2).isLineSegments2) {
          const mesh = node as THREE.Mesh;
          const mat = mesh.material as THREE.MeshBasicMaterial | undefined;
          if (!mat || mat.map) return;
          const layer: BatchLayer = isInsideExtrude(node) ? 'extruded' : 'flat';
          relMat.multiplyMatrices(layer === 'extruded' ? invExtrudeMat : invFlatMat, node.matrixWorld);
          addMeshTris(
            chunk,
            layer,
            resolveRole(mat.color.getHex()),
            entityIndex,
            mesh.geometry,
            relMat,
            mat.opacity,
            mat.side === THREE.DoubleSide
          );
        }
      });

      obj.traverse((node) => {
        if ((node as THREE.Mesh).geometry) {
          (node as THREE.Mesh).geometry.dispose();
        }
        const m = (node as THREE.Mesh).material;
        if (Array.isArray(m)) m.forEach((x) => x.dispose());
        else if (m) m.dispose();
      });
    };

    const addRectFlat = (
      chunk: StampChunkAccum,
      entityIndex: number,
      x0: number,
      z0: number,
      x1: number,
      z1: number,
      y: number,
      validOpacity = 0.88,
      invalidOpacity = 0.92,
      widthPx = 1.3
    ): void => {
      addLineSegs(
        chunk,
        'flat',
        'status',
        entityIndex,
        [
          x0, y, z0, x1, y, z0,
          x1, y, z0, x1, y, z1,
          x1, y, z1, x0, y, z1,
          x0, y, z1, x0, y, z0,
        ],
        { widthPx, validOpacity, invalidOpacity }
      );
    };

    const addModuleConnectors = (
      mod: PlacedModule,
      def: StationModuleDef,
      entityIndex: number
    ): void => {
      for (const c of getModuleWorldConnectors(mod, def)) {
        const chunk = getChunk(c.floor, c.x, c.y);
        const cy = 0.1;
        if (c.type.startsWith('Vertical')) {
          const r = c.type === 'Vertical2x2' ? 3.2 : 1.7;
          addLineSegs(
            chunk,
            'flat',
            'status',
            entityIndex,
            [
              c.x, cy, c.y - r, c.x + r, cy, c.y,
              c.x + r, cy, c.y, c.x, cy, c.y + r,
              c.x, cy, c.y + r, c.x - r, cy, c.y,
              c.x - r, cy, c.y, c.x, cy, c.y - r,
            ],
            { widthPx: 1.4, validOpacity: 0.96, invalidOpacity: 0.98 }
          );
        } else {
          const isXL = c.type === 'XLarge';
          const span = isXL ? 18 : 5.2;
          const acc = getLineAccum(chunk, 'flat', isXL ? 'connXLarge' : 'status', {
            widthPx: 1.4,
            validOpacity: 0.96,
            invalidOpacity: 0.98,
          });
          pushTransformedSegs(
            acc.positions,
            acc.entityIndices,
            entityIndex,
            getGhostConnectorMarkPositions(span),
            c.x,
            cy,
            c.y,
            -c.rotation * (Math.PI / 2)
          );
        }
      }
    };

    // 1. Ingest all station/ship modules in blueprint local space (zero 48-module cliff!)
    for (let i = 0; i < bp.modules.length; i++) {
      const m = bp.modules[i];
      const def = getModuleDef(m.type);
      if (!def) continue;
      const [, , hu] = getModuleSizeUnits(def, m.rotation);
      const [minX, minY, maxX, maxY] = getModuleBoundsM(m, def);
      const cxM = (minX + maxX) * 0.5;
      const czM = (minY + maxY) * 0.5;
      const modBaseY = m.floor * floorSpacing;
      const chunk = getChunk(m.floor, cxM, czM);
      const x0 = minX + 0.14;
      const z0 = minY + 0.14;
      const x1 = maxX - 0.14;
      const z1 = maxY - 0.14;

      if (!def.hasFactoryFloor) {
        const ghostArt =
          def.domain === 'ship'
            ? buildShipModuleArt(m, def, modBaseY + 0.04, 0.94, false, palette, GHOST_STATUS_SENTINEL)
            : buildStationModuleArt(m, def, modBaseY + 0.04, 0.94, false, palette, GHOST_STATUS_SENTINEL);
        ingestSubtree(ghostArt.root, ghostArt.extrudeGroup, m.floor, i, chunk);
        addRectFlat(chunk, i, x0, z0, x1, z1, 0.06, 0.34, 0.52, 1.3);
      } else if (def.id === 'BPO_StationCorner_01') {
        const [cx, cy] = getModuleCenterM(m, def);
        const padSurf: StationFloorSurfaceDef = {
          ...def.floors[0],
          minX: -7.9,
          maxX: 7.9,
          minY: -7.9,
          maxY: 7.9,
        };
        const shapeGeo = createFloorCornerGeometry(padSurf, 3.2);
        const edgeGeo = new THREE.EdgesGeometry(shapeGeo);
        shapeGeo.dispose();
        const pos = edgeGeo.attributes.position;
        const localPts: number[] = new Array(pos.count * 3);
        for (let vi = 0; vi < pos.count; vi++) {
          localPts[vi * 3] = pos.getX(vi);
          localPts[vi * 3 + 1] = pos.getY(vi);
          localPts[vi * 3 + 2] = pos.getZ(vi);
        }
        edgeGeo.dispose();
        const acc = getLineAccum(chunk, 'flat', 'status', {
          widthPx: 1.35,
          validOpacity: 0.94,
          invalidOpacity: 0.98,
        });
        pushTransformedSegs(
          acc.positions,
          acc.entityIndices,
          i,
          localPts,
          cx,
          0.08,
          cy,
          -m.rotation * (Math.PI / 2)
        );
      } else if (def.id === 'BPO_Dock_2') {
        const ghostGantry = buildIndustrialDockGantryArt(
          m,
          def,
          modBaseY + 0.04,
          0.94,
          false,
          palette,
          GHOST_STATUS_SENTINEL
        );
        ingestSubtree(ghostGantry.root, ghostGantry.extrudeGroup, m.floor, i, chunk);
        addRectFlat(chunk, i, x0, z0, x1, z1, 0.08, 0.88, 0.92, 1.3);
      } else {
        addRectFlat(chunk, i, x0, z0, x1, z1, 0.08, 0.88, 0.92, 1.3);
        if (hu > 1) {
          const topRelY = getModuleWireframeHeight(hu, floorSpacing, 0.038);
          const cagePts = buildMultiFloorCageSegments(x0, z0, x1, z1, 0, topRelY);
          addLineSegs(chunk, 'extruded', 'status', i, cagePts, {
            widthPx: 1.2,
            validOpacity: 0.62,
            invalidOpacity: 0.78,
          });
          for (const surf of def.floors) {
            if (surf.floorOffset <= 0) continue;
            const upperChunk = getChunk(m.floor + surf.floorOffset, cxM, czM);
            addRectFlat(upperChunk, i, x0, z0, x1, z1, 0.08, 0.55, 0.72, 1.05);
          }
        }
      }

      addModuleConnectors(m, def, i);
    }

    // 2. Ingest all buildings in blueprint local space (full detailed line art, chunk-batched!)
    const chevSize = 0.3;
    const chevBasePts = [
      -chevSize * 0.45, 0, -chevSize * 0.45, chevSize * 0.5, 0, 0,
      chevSize * 0.5, 0, 0, -chevSize * 0.45, 0, chevSize * 0.45,
    ];

    for (let i = 0; i < bp.buildings.length; i++) {
      const b = bp.buildings[i];
      const def = getBuildableDef(b.type);
      if (!def) continue;
      const entityIdx = this.modCount + i;
      const [w, d] = getBuildingSizeCells(def, b.rotation);
      const chunk = getChunk(b.floor, b.x + w * 0.5, b.y + d * 0.5);
      const drawY = 0.09;

      if (def.kind === 'belt') {
        addRectFlat(chunk, entityIdx, b.x + 0.14, b.y + 0.14, b.x + 0.86, b.y + 0.86, drawY, 0.88, 0.92, 1.3);
        const chevAcc = getLineAccum(chunk, 'flat', 'status', {
          widthPx: 1.25,
          lodTier: 'micro',
          validOpacity: 0.94,
          invalidOpacity: 0.96,
        });
        pushTransformedSegs(
          chevAcc.positions,
          chevAcc.entityIndices,
          entityIdx,
          chevBasePts,
          b.x + 0.5,
          drawY + 0.01,
          b.y + 0.5,
          -b.rotation * (Math.PI / 2)
        );
      } else {
        const bldBaseY = b.floor * floorSpacing;
        const ghostArt = buildMachineLineArt(b, def, bldBaseY + 0.05, 0.94, false, palette, GHOST_STATUS_SENTINEL);
        ingestSubtree(ghostArt.root, ghostArt.extrudeGroup, b.floor, entityIdx, chunk);
        addRectFlat(chunk, entityIdx, b.x + 0.05, b.y + 0.05, b.x + w - 0.05, b.y + d - 0.05, drawY, 0.88, 0.92, 1.3);
      }
    }

    // 3. Ingest paired underground tunnel dashed links (reactive to either endpoint turning invalid)
    for (let k = 0; k < this.linkEndpoints.length; k++) {
      const link = ugLinks[k];
      const entityIdx = this.modCount + this.bldCount + k;
      const chunk = getChunk(link.floor, (link.x1 + link.x2) * 0.5, (link.y1 + link.y2) * 0.5);
      addLineSegs(
        chunk,
        'flat',
        'status',
        entityIdx,
        [link.x1, 0.11, link.y1, link.x2, 0.11, link.y2],
        {
          widthPx: 1.5,
          dashed: true,
          dashSize: 0.34,
          gapSize: 0.22,
          validOpacity: 0.9,
          invalidOpacity: 0.96,
        }
      );
    }

    // 4. Finalize merged per-(relFloor, chunk) LineSegments2 and Mesh buffers
    const getRoleUniforms = (role: GhostColorRole): { uniforms: StampGhostLineUniforms; fixed: boolean } => {
      if (role === 'status') {
        return { uniforms: this.statusUniforms, fixed: false };
      }
      if (role.startsWith('hex:')) {
        const hex = Number(role.slice(4));
        let u = this.literalUniforms.get(hex);
        if (!u) {
          u = {
            uStatusTex: { value: this.statusTex },
            uStatusTexSize: { value: this.statusTexSize },
            uValidColor: { value: new THREE.Color(hex) },
            uInvalidColor: this.statusUniforms.uInvalidColor,
          };
          this.literalUniforms.set(hex, u);
        }
        return { uniforms: u, fixed: true };
      }
      const pRole = role as FixedPaletteRole;
      let u = this.fixedRoleUniforms.get(pRole);
      if (!u) {
        u = {
          uStatusTex: { value: this.statusTex },
          uStatusTexSize: { value: this.statusTexSize },
          uValidColor: { value: new THREE.Color(palette[pRole]) },
          uInvalidColor: this.statusUniforms.uInvalidColor,
        };
        this.fixedRoleUniforms.set(pRole, u);
      }
      return { uniforms: u, fixed: true };
    };

    const getFloorGroup = (relFloor: number): StampFloorGroup => {
      let fg = this.floorGroups.get(relFloor);
      if (!fg) {
        const root = new THREE.Group();
        root.position.y = relFloor * floorSpacing;
        const extrudeGroup = new THREE.Group();
        extrudeGroup.position.y = 0.038;
        root.add(extrudeGroup);
        this.root.add(root);
        fg = { root, extrudeGroup };
        this.floorGroups.set(relFloor, fg);
      }
      return fg;
    };

    for (const [key, chunk] of chunkAccums) {
      const sep = key.indexOf('|');
      const relFloor = Number(key.slice(0, sep));
      const fg = getFloorGroup(relFloor);

      for (const acc of chunk.meshes.values()) {
        if (acc.positions.length < 9) continue;
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.Float32BufferAttribute(acc.positions, 3));
        geo.setAttribute('aEntityIndex', new THREE.Float32BufferAttribute(acc.entityIndices, 1));
        geo.computeBoundingSphere();
        const { uniforms, fixed } = getRoleUniforms(acc.role);
        const mat = createStampGhostMeshMaterial(uniforms, acc.opacity, fixed, acc.doubleSide);
        const mesh = new THREE.Mesh(geo, mat);
        mesh.renderOrder = 16;
        (acc.layer === 'extruded' ? fg.extrudeGroup : fg.root).add(mesh);
      }

      const sortedLines = Array.from(chunk.lines.values()).sort(
        (a, b) =>
          (a.lodTier === 'micro' || a.lodTier === 'detail' ? 17 : 18) -
            (b.lodTier === 'micro' || b.lodTier === 'detail' ? 17 : 18) ||
          a.widthPx - b.widthPx
      );
      for (const acc of sortedLines) {
        if (acc.positions.length < 6) continue;
        const { uniforms, fixed } = getRoleUniforms(acc.role);
        const segs = createStampGhostLineSegments(
          new Float32Array(acc.positions),
          new Float32Array(acc.entityIndices),
          {
            widthPx: acc.widthPx,
            validOpacity: acc.validOpacity,
            invalidOpacity: acc.invalidOpacity,
            dashed: acc.dashed,
            dashSize: acc.dashSize,
            gapSize: acc.gapSize,
            lodTier: acc.lodTier,
            fixedColor: fixed,
            uniforms,
          }
        );
        (acc.layer === 'extruded' ? fg.extrudeGroup : fg.root).add(segs);
      }
    }
  }

  applyPalette(palette: CadThemePalette): void {
    this.statusUniforms.uValidColor.value.setHex(palette.validGhost);
    this.statusUniforms.uInvalidColor.value.setHex(palette.invalidGhost);
    for (const [role, u] of this.fixedRoleUniforms) {
      u.uValidColor.value.setHex(palette[role]);
    }
  }

  syncExtrusion(yScale: number): void {
    if (Math.abs(yScale - this.lastExtrusionScale) <= 1e-4) return;
    this.lastExtrusionScale = yScale;
    for (const fg of this.floorGroups.values()) {
      fg.extrudeGroup.scale.y = yScale;
    }
  }

  /**
   * O(1) transform + zero-allocation status texture update for cursor movement, floor change, or Shift toggle.
   */
  syncAnchorAndStatus(
    doc: BlueprintDocument,
    anchor: { x: number; y: number; floor: number },
    forceReplace: boolean,
    docRevKey: string
  ): void {
    const hasModules = this.modCount > 0;
    const shiftGx = hasModules ? Math.floor(anchor.x / this.unitM) : 0;
    const shiftGy = hasModules ? Math.floor(anchor.y / this.unitM) : 0;
    const shiftX = hasModules ? shiftGx * this.unitM : anchor.x;
    const shiftY = hasModules ? shiftGy * this.unitM : anchor.y;

    this.root.position.set(shiftX, anchor.floor * this.floorSpacing, shiftY);

    const statusKey = `${docRevKey}|${shiftX},${shiftY},${anchor.floor}|${forceReplace ? 1 : 0}`;
    if (statusKey === this.lastStatusKey) return;
    this.lastStatusKey = statusKey;

    evaluateStampPlacementStatus(doc, this.bp, anchor, this.statusRaw, { forceReplace });

    let dirty = false;
    const mb = this.modCount + this.bldCount;
    const texData = this.statusTexData;
    const raw = this.statusRaw;
    for (let i = 0; i < mb; i++) {
      const v = raw[i];
      const off = i * 4;
      if (texData[off] !== v) {
        texData[off] = v;
        dirty = true;
      }
    }
    const modCount = this.modCount;
    for (let k = 0; k < this.linkEndpoints.length; k++) {
      const lk = this.linkEndpoints[k];
      const v = (raw[modCount + lk.fromBldIdx] | raw[modCount + lk.toBldIdx]) !== 0 ? 255 : 0;
      const off = (mb + k) * 4;
      if (texData[off] !== v) {
        texData[off] = v;
        dirty = true;
      }
    }
    if (dirty) {
      this.statusTex.needsUpdate = true;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.root.traverse((obj) => {
      const geo = (obj as THREE.Mesh).geometry;
      if (geo) geo.dispose();
      const mat = (obj as THREE.Mesh).material;
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
      else if (mat) mat.dispose();
    });
    this.statusTex.dispose();
  }
}
