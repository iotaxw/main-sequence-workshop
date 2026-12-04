import type { BlueprintCategory, OtherLayerMode, ViewMode } from './types';

/**
 * Unified CAD Visual Optics (SOP V1.0 — Five Orthogonal Axioms).
 * Pure, DOM/WebGL-free mathematical source of truth shared across both
 * Station (unitM = 16m) and Ship (unitM = 8m) blueprints.
 */

export const DEFAULT_OTHER_LAYER_MODE: OtherLayerMode = 'ghost';

/** Uniform non-focus line opacity in 'ghost' (translucent reference) aperture */
export const GHOST_LAYER_OPACITY = 0.26;
/** Fill attenuation multiplier on top of GHOST_LAYER_OPACITY (~0.06 effective solid fill) */
export const GHOST_FILL_ATTENUATION = 0.23;

export type SemanticInfoKind = 'stationNote' | 'stationIcon' | 'buildingIcon' | 'buildingNote';

export interface FloorOpticsResult {
  readonly opacity: number;
  readonly fillAtten: number;
  readonly depthWrite: boolean;
  readonly isFocus: boolean;
}

/**
 * Cycle tri-aperture visibility: full -> ghost -> solo -> full.
 */
export function cycleOtherLayerMode(mode: OtherLayerMode): OtherLayerMode {
  if (mode === 'full') return 'ghost';
  if (mode === 'ghost') return 'solo';
  return 'full';
}

/**
 * Axiom 1 — Dimensional Independence:
 * - Ships are ALWAYS 3D (yScale === 1.0), regardless of pitch.
 * - Stations transition smoothly from flat 2D plan (0.008 at pitch >= 86.5 deg)
 *   to full 3D hidden-line forms (1.0 at pitch <= 77.0 deg) purely by downward pitch.
 * - Completely independent of focusFloor, otherLayerMode, or camera distance.
 */
export function computeDomainExtrusionScale(category: BlueprintCategory, pitchDeg: number): number {
  if (category === 'ship') return 1.0;
  const raw = (86.5 - pitchDeg) / (86.5 - 77.0);
  const t = raw <= 0 ? 0 : raw >= 1 ? 1 : raw;
  const smooth = t * t * (3 - 2 * t);
  return 0.008 + smooth * 0.992;
}

/**
 * Axiom 2 — Minimal Binary Floor Classification x Tri-Aperture Optics:
 * Only distinguishes focal floor (floor === focusFloor) vs other floors (floor !== focusFloor),
 * identical across station and ship domains.
 */
export function resolveFloorOptics(
  floor: number,
  focusFloor: number,
  mode: OtherLayerMode
): FloorOpticsResult {
  const isFocus = floor === focusFloor;
  if (mode === 'full') {
    return { opacity: 1.0, fillAtten: 1.0, depthWrite: true, isFocus };
  }
  if (mode === 'ghost') {
    if (isFocus) {
      return { opacity: 1.0, fillAtten: 1.0, depthWrite: true, isFocus: true };
    }
    return {
      opacity: GHOST_LAYER_OPACITY,
      fillAtten: GHOST_FILL_ATTENUATION,
      depthWrite: false,
      isFocus: false,
    };
  }
  // mode === 'solo'
  if (isFocus) {
    return { opacity: 1.0, fillAtten: 1.0, depthWrite: true, isFocus: true };
  }
  return { opacity: 0, fillAtten: 0, depthWrite: false, isFocus: false };
}

/**
 * Axiom 3 — Uniform Dimensionless Geometry LOD (Span S = cameraDist / unitM):
 * Detail & port lines stay crisp up to 6.5u and fade smoothly to 0 by 16.0u.
 */
export function computeNormalizedDetailLod(cameraDist: number, unitM: number): number {
  const span = cameraDist / Math.max(1, unitM);
  const raw = 1.0 - (span - 6.5) / (16.0 - 6.5);
  return raw <= 0 ? 0 : raw >= 1 ? 1 : raw;
}

/**
 * Axiom 3 — Uniform Dimensionless Micro LOD (Span S = cameraDist / unitM):
 * Micro markings (e.g. belt chevrons) stay crisp up to 2.6u and fade smoothly to 0 by 5.5u.
 */
export function computeNormalizedMicroLod(cameraDist: number, unitM: number): number {
  const span = cameraDist / Math.max(1, unitM);
  const raw = 1.0 - (span - 2.6) / (5.5 - 2.6);
  return raw <= 0 ? 0 : raw >= 1 ? 1 : raw;
}

/**
 * Axiom 4 — Bounded 3D Local View Volume for Semantic Overlays (focal floor only):
 * Returns the maximum 3D Euclidean reading radius (meters) for an overlay kind in the given viewMode,
 * or 0 if that kind is inactive in the current viewMode.
 */
export function resolveSemanticInfoRadiusM(
  kind: SemanticInfoKind,
  viewMode: ViewMode,
  unitM: number
): number {
  const u = Math.max(1, unitM);
  switch (kind) {
    case 'buildingNote':
      return viewMode === 'building' ? 4.5 * u : 0;
    case 'buildingIcon':
      return viewMode === 'building' ? 9.5 * u : 0;
    case 'stationIcon':
      return (viewMode === 'station' ? 13.5 : 9.5) * u;
    case 'stationNote':
      return viewMode === 'station' ? 12.0 * u : 0;
  }
}

/**
 * Axiom 4 — Smooth outer-20% distance fade within the bounded 3D reading sphere:
 * - dist3D <= 0.80 * radiusM -> 1.0 (fully legible)
 * - dist3D >= radiusM        -> 0.0 (hidden — prevents infinite horizon label clutter)
 * - in between               -> linear fade [1 -> 0]
 */
export function computeBoundedInfoFade(dist3D: number, radiusM: number): number {
  if (radiusM <= 0 || dist3D >= radiusM) return 0;
  const inner = radiusM * 0.8;
  if (dist3D <= inner) return 1.0;
  return (radiusM - dist3D) / (radiusM - inner);
}
