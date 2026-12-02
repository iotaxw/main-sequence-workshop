import * as THREE from 'three';
import { getModuleDef } from '../core/catalog';
import { getModuleFloorDoorways, getModuleSpatialIndex, type WorldDoorwayRect } from '../core/geometry';
import type { BlueprintDocument } from '../core/types';
import type { CadThemePalette } from './theme';

/**
 * Building-view GPU doorway highlight overlay.
 *
 * Pre-merges every factory module's doorway threshold strips into ONE static BufferGeometry per floor
 * (rebuilt ONLY when `doc.modules` changes — 0ms CPU work during belt/machine edits or camera pan/zoom).
 * A wide, smooth radial spotlight in the fragment shader illuminates nearby open vs. sealed doorways
 * ONLY during interactive building actions in Building View (`viewMode === 'building'`).
 */

export interface DoorwayOverlayUniforms {
  uFocusWorld: { value: THREE.Vector2 };
  uRadius: { value: number };
  uOpacity: { value: number };
  uOpenFill: { value: THREE.Color };
  uOpenLine: { value: THREE.Color };
  uSealedFill: { value: THREE.Color };
  uSealedLine: { value: THREE.Color };
}

const VERTEX_SHADER = /* glsl */ `
  attribute vec2 aDoorCoord;
  attribute vec2 aDoorSize;
  attribute float aOpen;

  varying vec3 vWorldPos;
  varying vec2 vDoorCoord;
  varying vec2 vDoorSize;
  varying float vOpen;

  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    vDoorCoord = aDoorCoord;
    vDoorSize = aDoorSize;
    vOpen = aOpen;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const FRAGMENT_SHADER = /* glsl */ `
  precision highp float;

  varying vec3 vWorldPos;
  varying vec2 vDoorCoord;
  varying vec2 vDoorSize;
  varying float vOpen;

  uniform vec2 uFocusWorld;
  uniform float uRadius;
  uniform float uOpacity;
  uniform vec3 uOpenFill;
  uniform vec3 uOpenLine;
  uniform vec3 uSealedFill;
  uniform vec3 uSealedLine;

  float strokeMask(float distM, float halfWidthM, float aaM) {
    return 1.0 - smoothstep(max(0.0, halfWidthM - aaM), halfWidthM + aaM, distM);
  }

  void main() {
    if (uOpacity <= 0.004) discard;

    // Generous radial spotlight around cursor / viewport center with smooth outer feathering
    float dist = length(vWorldPos.xz - uFocusWorld);
    float radial = 1.0 - smoothstep(uRadius * 0.45, uRadius, dist);
    if (radial <= 0.004) discard;

    float pxAlong = max(fwidth(vDoorCoord.x), 0.006);
    float pxAcross = max(fwidth(vDoorCoord.y), 0.006);
    float lineAlong = max(0.055, pxAlong * 1.15);
    float lineAcross = max(0.055, pxAcross * 1.15);

    float dStart = vDoorCoord.x;
    float dEnd = vDoorSize.x - vDoorCoord.x;
    float dJamb = min(dStart, dEnd);
    float dInner = vDoorCoord.y;               // 0 = room interior wall edge
    float dOuter = vDoorSize.y - vDoorCoord.y; // thickM = outer module seam edge

    vec3 col;
    float alpha = 0.0;

    if (vOpen > 0.5) {
      // OPEN MATED DOORWAY: clear pass-through glow + crisp portal jamb brackets + delicate dashed seam
      float fillAlpha = 0.17;
      float jambLine = strokeMask(dJamb, lineAlong * 1.25, pxAlong * 0.85);
      // Small inward bracket returns (0.65m at each end of the inner edge, center left wide open!)
      float innerReturn = strokeMask(dInner, lineAcross, pxAcross * 0.85) * step(dJamb, 0.68);
      // Subtle dashed seam centerline on the outer edge (1.0m pitch)
      float dashPhase = fract(vDoorCoord.x * 1.0);
      float dashMask = 1.0 - smoothstep(0.52, 0.62, dashPhase);
      float outerSeam = strokeMask(dOuter, lineAcross * 0.85, pxAcross * 0.85) * dashMask * 0.68;

      float lineStrength = clamp(max(max(jambLine, innerReturn * 0.88), outerSeam), 0.0, 1.0);
      col = mix(uOpenFill, uOpenLine, lineStrength);
      alpha = max(fillAlpha, lineStrength * 0.86);
    } else {
      // SEALED UNMATED DOORWAY: muted warm bulkhead fill + anti-aliased 45° architectural hatch + solid closure bar
      float fillAlpha = 0.14;
      float innerBar = strokeMask(dInner, lineAcross * 1.45, pxAcross * 0.85);
      float innerSubBar = strokeMask(abs(dInner - 0.24), lineAcross * 0.65, pxAcross * 0.85) * 0.58;
      float outerFrame = strokeMask(dOuter, lineAcross * 0.9, pxAcross * 0.85) * 0.72;
      float jambFrame = strokeMask(dJamb, lineAlong * 1.0, pxAlong * 0.85) * 0.85;

      // Band-limited 45° diagonal hatch (fades smoothly before Nyquist moiré when zoomed very far out)
      float diagCoord = (vDoorCoord.x + vDoorCoord.y) * 0.85;
      float diagFw = max(fwidth(diagCoord), 0.006);
      float nyquistFade = 1.0 - smoothstep(0.18, 0.42, diagFw);
      float diagDist = abs(fract(diagCoord) - 0.5);
      float hatch = strokeMask(diagDist, max(0.05, diagFw * 0.8), diagFw * 0.75) * nyquistFade * 0.46;

      float lineStrength = clamp(
        max(max(max(innerBar, innerSubBar), max(outerFrame, jambFrame)), hatch),
        0.0,
        1.0
      );
      col = mix(uSealedFill, uSealedLine, lineStrength);
      alpha = max(fillAlpha, lineStrength * 0.84);
    }

    float finalAlpha = alpha * radial * uOpacity;
    if (finalAlpha <= 0.004) discard;
    gl_FragColor = vec4(col, finalAlpha);
  }
`;

function pushDoorwayQuad(
  positions: number[],
  coords: number[],
  sizes: number[],
  opens: number[],
  dw: WorldDoorwayRect
): void {
  const y = 0.016;
  const openVal = dw.isOpen ? 1.0 : 0.0;
  let x0: number, z0: number;
  let x1: number, z1: number;
  let x2: number, z2: number;
  let x3: number, z3: number;

  // Map 4 corners so:
  // v0 = (along=0, across=0 [inner]), v1 = (along=0, across=thick [outer]),
  // v2 = (along=span, across=thick [outer]), v3 = (along=span, across=0 [inner])
  if (dw.worldSide === 'E') {
    x0 = dw.minX; z0 = dw.minY;
    x1 = dw.maxX; z1 = dw.minY;
    x2 = dw.maxX; z2 = dw.maxY;
    x3 = dw.minX; z3 = dw.maxY;
  } else if (dw.worldSide === 'W') {
    x0 = dw.maxX; z0 = dw.minY;
    x1 = dw.minX; z1 = dw.minY;
    x2 = dw.minX; z2 = dw.maxY;
    x3 = dw.maxX; z3 = dw.maxY;
  } else if (dw.worldSide === 'S') {
    x0 = dw.minX; z0 = dw.minY;
    x1 = dw.minX; z1 = dw.maxY;
    x2 = dw.maxX; z2 = dw.maxY;
    x3 = dw.maxX; z3 = dw.minY;
  } else {
    // 'N'
    x0 = dw.minX; z0 = dw.maxY;
    x1 = dw.minX; z1 = dw.minY;
    x2 = dw.maxX; z2 = dw.minY;
    x3 = dw.maxX; z3 = dw.maxY;
  }

  // Two triangles: (v0, v1, v2) and (v0, v2, v3)
  positions.push(
    x0, y, z0,
    x1, y, z1,
    x2, y, z2,
    x0, y, z0,
    x2, y, z2,
    x3, y, z3
  );
  coords.push(
    0, 0,
    0, dw.thickM,
    dw.spanM, dw.thickM,
    0, 0,
    dw.spanM, dw.thickM,
    dw.spanM, 0
  );
  for (let i = 0; i < 6; i++) {
    sizes.push(dw.spanM, dw.thickM);
    opens.push(openVal);
  }
}

export class DoorwayOverlayLayer {
  readonly root = new THREE.Group();
  readonly uniforms: DoorwayOverlayUniforms;
  private readonly material: THREE.ShaderMaterial;
  private readonly floorMeshes = new Map<number, THREE.Mesh>();

  constructor(palette: CadThemePalette) {
    this.uniforms = {
      uFocusWorld: { value: new THREE.Vector2(0, 0) },
      uRadius: { value: 68.0 },
      uOpacity: { value: 0.0 },
      uOpenFill: { value: new THREE.Color(palette.doorwayOpenFillHex) },
      uOpenLine: { value: new THREE.Color(palette.doorwayOpenLineHex) },
      uSealedFill: { value: new THREE.Color(palette.doorwaySealedFillHex) },
      uSealedLine: { value: new THREE.Color(palette.doorwaySealedLineHex) },
    };

    this.material = new THREE.ShaderMaterial({
      uniforms: this.uniforms as unknown as Record<string, THREE.IUniform>,
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    this.root.renderOrder = 3;
    this.root.visible = false;
  }

  applyPalette(palette: CadThemePalette): void {
    this.uniforms.uOpenFill.value.set(palette.doorwayOpenFillHex);
    this.uniforms.uOpenLine.value.set(palette.doorwayOpenLineHex);
    this.uniforms.uSealedFill.value.set(palette.doorwaySealedFillHex);
    this.uniforms.uSealedLine.value.set(palette.doorwaySealedLineHex);
  }

  /** Create a 1-quad dummy mesh sharing this ShaderMaterial for startup shader precompilation. */
  createWarmupMesh(): THREE.Mesh {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 1, 0, 1], 3));
    geo.setAttribute('aDoorCoord', new THREE.Float32BufferAttribute([0, 0, 0, 1, 1, 1], 2));
    geo.setAttribute('aDoorSize', new THREE.Float32BufferAttribute([6, 1, 6, 1, 6, 1], 2));
    geo.setAttribute('aOpen', new THREE.Float32BufferAttribute([1, 1, 1], 1));
    return new THREE.Mesh(geo, this.material);
  }

  /**
   * Rebuild static doorway geometry ONLY for floors whose station modules changed (or all floors on full rebuild).
   */
  rebuildFloors(
    doc: BlueprintDocument,
    floorSpacing: number,
    dirtyFloors: ReadonlySet<number> | null
  ): void {
    if (doc.category === 'ship') {
      this.clear();
      return;
    }

    const idx = getModuleSpatialIndex(doc.modules);
    const activeFloors = new Set<number>();
    const doorwaysByFloor = new Map<number, WorldDoorwayRect[]>();

    for (let i = 0; i < doc.modules.length; i++) {
      const mod = doc.modules[i];
      const def = getModuleDef(mod.type);
      if (!def || def.domain === 'ship' || !def.hasFactoryFloor) continue;
      for (let s = 0; s < def.floors.length; s++) {
        const surf = def.floors[s];
        const f = mod.floor + surf.floorOffset;
        activeFloors.add(f);
        if (dirtyFloors && !dirtyFloors.has(f)) continue;
        const dws = getModuleFloorDoorways(mod, def, surf, idx.matedHorizontalConnectorKeys);
        if (dws.length === 0) continue;
        let list = doorwaysByFloor.get(f);
        if (!list) {
          list = [];
          doorwaysByFloor.set(f, list);
        }
        for (let k = 0; k < dws.length; k++) list.push(dws[k]);
      }
    }

    // Dispose meshes for removed or dirty floors
    for (const [f, mesh] of Array.from(this.floorMeshes.entries())) {
      if (!activeFloors.has(f) || !dirtyFloors || dirtyFloors.has(f)) {
        this.root.remove(mesh);
        mesh.geometry.dispose();
        this.floorMeshes.delete(f);
      }
    }

    // Build 1 merged BufferGeometry per rebuilt floor
    for (const [f, list] of doorwaysByFloor) {
      if (list.length === 0) continue;
      const positions: number[] = [];
      const coords: number[] = [];
      const sizes: number[] = [];
      const opens: number[] = [];
      for (let i = 0; i < list.length; i++) {
        pushDoorwayQuad(positions, coords, sizes, opens, list[i]);
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geo.setAttribute('aDoorCoord', new THREE.Float32BufferAttribute(coords, 2));
      geo.setAttribute('aDoorSize', new THREE.Float32BufferAttribute(sizes, 2));
      geo.setAttribute('aOpen', new THREE.Float32BufferAttribute(opens, 1));
      geo.computeBoundingBox();
      geo.computeBoundingSphere();

      const mesh = new THREE.Mesh(geo, this.material);
      mesh.position.y = f * floorSpacing;
      mesh.frustumCulled = false;
      mesh.visible = false;
      this.floorMeshes.set(f, mesh);
      this.root.add(mesh);
    }
  }

  /** Zero-allocation uniform & visibility sync called on tool/cursor/camera updates. */
  syncVisible(
    active: boolean,
    focusFloor: number,
    focusX: number,
    focusZ: number,
    radiusM: number,
    opacity: number
  ): void {
    const show = active && opacity > 0.004 && this.floorMeshes.has(focusFloor);
    this.root.visible = show;
    if (!show) {
      this.uniforms.uOpacity.value = 0.0;
      return;
    }
    this.uniforms.uFocusWorld.value.set(focusX, focusZ);
    this.uniforms.uRadius.value = radiusM;
    this.uniforms.uOpacity.value = opacity;
    for (const [f, mesh] of this.floorMeshes) {
      mesh.visible = f === focusFloor;
    }
  }

  clear(): void {
    for (const mesh of this.floorMeshes.values()) {
      this.root.remove(mesh);
      mesh.geometry.dispose();
    }
    this.floorMeshes.clear();
    this.root.visible = false;
  }

  dispose(): void {
    this.clear();
    this.material.dispose();
  }
}
