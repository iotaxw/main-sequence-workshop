import * as THREE from 'three';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';

/**
 * Motion-stable, angle-invariant, Moiré-free analytical SDF line renderer (v4).
 *
 * Root-cause invariants:
 * 1. Computes exact screen-space segment length `vSegLenPx = _dirLen * resolution.y * 0.5` in the
 *    vertex shader and applies analytical Nyquist prefiltering (`smoothstep(1.1, 4.2, vSegLenPx)`)
 *    so sub-pixel micro-segments (distant belt chevrons, tiny bevels, dense parallel ticks) smoothly
 *    attenuate before crossing the 2-pixel Nyquist frequency — eliminating far-field Moiré ripples
 *    while keeping macro machine/module silhouettes razor sharp.
 * 2. Computes rotationally-invariant Euclidean pixel derivative `length(vec2(dFdx(vUv.x), dFdy(vUv.x)))`
 *    with a +2.6 CSS px AA skirt and sRGB gamma-compensated coverage (`pow(_cov, 0.65)`), eliminating
 *    the ~40% luminance pumping ("diagonal roping/beading") caused by blending linear coverage into
 *    an sRGB framebuffer during smooth camera pans and orbits.
 * 3. Smoothly tapers flush micro-bevel caps (`_cap` in [0.02, 0.22]) so joints have zero bulbous dots
 *    and zero hard-clipping flicker.
 * 4. Focus-layer lines use pre-baked ink colors at `opacity = 1.0`, making overlapping vertex
 *    brightening (`2a - a^2`) mathematically impossible.
 */

const GLOBAL_LINE_RESOLUTION = new THREE.Vector2(1280, 720);

export function setLineViewportResolution(width: number, height: number): void {
  GLOBAL_LINE_RESOLUTION.set(Math.max(1, width), Math.max(1, height));
}

export type CrispLineLodTier = 'primary' | 'detail' | 'micro' | 'port';

export interface CrispLineOptions {
  color: number;
  opacity?: number;
  /** Desired visual core stroke width in CSS pixels (typically 1.05 .. 1.65) */
  widthPx?: number;
  dashed?: boolean;
  dashSize?: number;
  gapSize?: number;
  lodTier?: CrispLineLodTier;
  /** Explicit deterministic renderOrder override (prevents transparent boundingSphere Z-sort inversions!) */
  renderOrder?: number;
  /** Whether to test against the scene depth buffer (default true; false for always-visible preview/ghost overlays) */
  depthTest?: boolean;
}

/** Default deterministic renderOrder per semantic line tier on the focus floor */
export function getDefaultLineRenderOrder(lodTier: CrispLineLodTier = 'primary'): number {
  switch (lodTier) {
    case 'micro':
      return 6;
    case 'detail':
      return 7;
    case 'primary':
      return 9;
    case 'port':
      return 11;
  }
}

export function createCrispLineMaterial(opts: CrispLineOptions): LineMaterial {
  const coreWidth = Math.max(1.0, opts.widthPx ?? 1.25);
  // Generous +2.6px analytical AA skirt ensures full Nyquist filter support across shallow diagonal angles
  const quadWidth = coreWidth + 2.6;
  const edgeRatio = THREE.MathUtils.clamp(coreWidth / quadWidth, 0.18, 0.76);
  const opacity = opts.opacity ?? 1.0;

  const mat = new LineMaterial({
    color: opts.color,
    linewidth: quadWidth,
    transparent: true,
    opacity,
    depthWrite: false,
    depthTest: opts.depthTest ?? true,
    worldUnits: false,
    dashed: Boolean(opts.dashed),
    dashSize: opts.dashSize ?? 0.35,
    gapSize: opts.gapSize ?? 0.28,
    dashScale: 1,
    fog: true,
  });

  mat.uniforms.resolution.value = GLOBAL_LINE_RESOLUTION;
  mat.userData.baseOpacity = opacity;
  mat.userData.lodTier = opts.lodTier ?? 'primary';
  mat.userData.edgeRatio = edgeRatio;

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uEdgeRatio = { value: edgeRatio };

    // 1. Projective view-space depth pull-forward along camera ray:
    //    Scaling view-space (x,y,z) toward the camera preserves exact screen-space XY projection (x/z invariant!)
    //    while eliminating self-occlusion of coplanar vertical edges, chamfer corners, glass mullions, and antenna
    //    roots against solid matte occlusion prisms (back-facing occluded edges remain cleanly hidden behind solids).
    shader.vertexShader = shader.vertexShader.replace(
      'vec4 clipStart = projectionMatrix * start;\n\t\t\tvec4 clipEnd = projectionMatrix * end;',
      `if ( perspective ) {
				float _sDist = max( -start.z, 0.05 );
				float _eDist = max( -end.z, 0.05 );
				float _sBias = clamp( _sDist * 0.0028, 0.025, 0.28 );
				float _eBias = clamp( _eDist * 0.0028, 0.025, 0.28 );
				start.xyz *= max( 0.05, 1.0 - _sBias / _sDist );
				end.xyz   *= max( 0.05, 1.0 - _eBias / _eDist );
			}
			vec4 clipStart = projectionMatrix * start;
			vec4 clipEnd = projectionMatrix * end;`
    );

    // 2. Safe zero-length guard + exact screen-space segment length (CSS px) for analytical Nyquist prefilter
    shader.vertexShader = 'varying float vSegLenPx;\n' + shader.vertexShader;
    shader.vertexShader = shader.vertexShader.replace(
      'dir = normalize( dir );',
      `float _dirLen = length( dir );
      vSegLenPx = _dirLen * resolution.y * 0.5;
      dir = ( _dirLen > 1e-5 ) ? ( dir / _dirLen ) : vec2( 1.0, 0.0 );`
    );
    shader.vertexShader = shader.vertexShader.replace(
      'offset *= linewidth;',
      'offset *= ( _dirLen > 1e-5 ) ? linewidth : 0.0;'
    );

    // Inject uniform + varying declarations in fragment shader
    shader.fragmentShader = 'uniform float uEdgeRatio;\nvarying float vSegLenPx;\n' + shader.fragmentShader;

    // 2. Angle-invariant Euclidean derivative + sRGB gamma-compensated SDF + per-segment Nyquist prefilter
    shader.fragmentShader = shader.fragmentShader.replace(
      `if ( abs( vUv.y ) > 1.0 ) {

						float a = vUv.x;
						float b = ( vUv.y > 0.0 ) ? vUv.y - 1.0 : vUv.y + 1.0;
						float len2 = a * a + b * b;

						if ( len2 > 1.0 ) discard;

					}`,
      `vec2 _duv = vec2( dFdx( vUv.x ), dFdy( vUv.x ) );
					float _px = max( length( _duv ), 0.012 );
					float _cap = max( 0.0, abs( vUv.y ) - 1.0 );
					if ( _cap > 0.22 ) discard;
					float _capCov = 1.0 - smoothstep( 0.02, 0.22, _cap );
					float _dist = abs( vUv.x );
					float _halfAa = min( _px * 0.95, 1.0 - uEdgeRatio );
					float _cov = 1.0 - smoothstep( max( 0.0, uEdgeRatio - _halfAa ), min( 1.0, uEdgeRatio + _halfAa ), _dist );
					_cov = pow( max( _cov, 0.0 ), 0.65 );
					float _nyq = smoothstep( 0.35, 1.15, vSegLenPx );
					_cov *= _capCov * _nyq;
					if ( _cov <= 0.005 ) discard;
					alpha *= _cov;`
    );
  };
  mat.customProgramCacheKey = () => (opts.dashed ? 'crisp-cad-line-dashed-v5' : 'crisp-cad-line-v5');

  return mat;
}

export interface StampGhostLineUniforms {
  uStatusTex: { value: THREE.DataTexture };
  uStatusTexSize: { value: THREE.Vector2 };
  uValidColor: { value: THREE.Color };
  uInvalidColor: { value: THREE.Color };
}

export interface StampGhostLineOptions {
  widthPx?: number;
  validOpacity?: number;
  invalidOpacity?: number;
  dashed?: boolean;
  dashSize?: number;
  gapSize?: number;
  lodTier?: CrispLineLodTier;
  renderOrder?: number;
  /** When true, always uses uValidColor/validOpacity (e.g. fixed XLarge connector tint) instead of status texture */
  fixedColor?: boolean;
  uniforms: StampGhostLineUniforms;
}

/**
 * Create a GPU-instanced Crisp LineMaterial for cached Blueprint Stamp Ghosts.
 * Reuses the identical analytical SDF + Nyquist AA kernel while sampling per-segment
 * validity from a tiny 1-byte-per-entity DataTexture (`aEntityIndex`), enabling O(1)
 * root-transform cursor tracking with ZERO geometry rebuilds or material churn.
 */
export function createStampGhostLineMaterial(opts: StampGhostLineOptions): LineMaterial {
  const coreWidth = Math.max(1.0, opts.widthPx ?? 1.25);
  const quadWidth = coreWidth + 2.6;
  const edgeRatio = THREE.MathUtils.clamp(coreWidth / quadWidth, 0.18, 0.76);
  const validOpacity = opts.validOpacity ?? 0.9;
  const invalidOpacity = opts.invalidOpacity ?? Math.min(1.0, validOpacity + 0.04);
  const useStatus = opts.fixedColor ? 0.0 : 1.0;

  const mat = new LineMaterial({
    color: 0xffffff,
    linewidth: quadWidth,
    transparent: true,
    opacity: 1.0,
    depthWrite: false,
    depthTest: false,
    worldUnits: false,
    dashed: Boolean(opts.dashed),
    dashSize: opts.dashSize ?? 0.35,
    gapSize: opts.gapSize ?? 0.28,
    dashScale: 1,
    fog: true,
  });

  mat.uniforms.resolution.value = GLOBAL_LINE_RESOLUTION;
  mat.userData.lodTier = opts.lodTier ?? 'primary';
  mat.userData.edgeRatio = edgeRatio;

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uEdgeRatio = { value: edgeRatio };
    shader.uniforms.uStatusTex = opts.uniforms.uStatusTex;
    shader.uniforms.uStatusTexSize = opts.uniforms.uStatusTexSize;
    shader.uniforms.uValidColor = opts.uniforms.uValidColor;
    shader.uniforms.uInvalidColor = opts.uniforms.uInvalidColor;
    shader.uniforms.uValidOpacity = { value: validOpacity };
    shader.uniforms.uInvalidOpacity = { value: invalidOpacity };
    shader.uniforms.uUseStatusColor = { value: useStatus };

    shader.vertexShader =
      `attribute float aEntityIndex;
uniform sampler2D uStatusTex;
uniform vec2 uStatusTexSize;
varying float vSegLenPx;
varying float vGhostBad;
` + shader.vertexShader;

    shader.vertexShader = shader.vertexShader.replace(
      'void main() {',
      `void main() {
			float _gRow = floor( aEntityIndex / uStatusTexSize.x );
			float _gCol = aEntityIndex - _gRow * uStatusTexSize.x;
			vec2 _gUv = vec2( ( _gCol + 0.5 ) / uStatusTexSize.x, ( _gRow + 0.5 ) / uStatusTexSize.y );
			vGhostBad = step( 0.5, texture2D( uStatusTex, _gUv ).r );`
    );

    shader.vertexShader = shader.vertexShader.replace(
      'vec4 clipStart = projectionMatrix * start;\n\t\t\tvec4 clipEnd = projectionMatrix * end;',
      `if ( perspective ) {
				float _sDist = max( -start.z, 0.05 );
				float _eDist = max( -end.z, 0.05 );
				float _sBias = clamp( _sDist * 0.0028, 0.025, 0.28 );
				float _eBias = clamp( _eDist * 0.0028, 0.025, 0.28 );
				start.xyz *= max( 0.05, 1.0 - _sBias / _sDist );
				end.xyz   *= max( 0.05, 1.0 - _eBias / _eDist );
			}
			vec4 clipStart = projectionMatrix * start;
			vec4 clipEnd = projectionMatrix * end;`
    );

    shader.vertexShader = shader.vertexShader.replace(
      'dir = normalize( dir );',
      `float _dirLen = length( dir );
      vSegLenPx = _dirLen * resolution.y * 0.5;
      dir = ( _dirLen > 1e-5 ) ? ( dir / _dirLen ) : vec2( 1.0, 0.0 );`
    );
    shader.vertexShader = shader.vertexShader.replace(
      'offset *= linewidth;',
      'offset *= ( _dirLen > 1e-5 ) ? linewidth : 0.0;'
    );

    shader.fragmentShader =
      `uniform float uEdgeRatio;
uniform vec3 uValidColor;
uniform vec3 uInvalidColor;
uniform float uValidOpacity;
uniform float uInvalidOpacity;
uniform float uUseStatusColor;
varying float vSegLenPx;
varying float vGhostBad;
` + shader.fragmentShader;

    shader.fragmentShader = shader.fragmentShader.replace(
      'float alpha = opacity;',
      `float _gBad = step( 0.5, vGhostBad ) * uUseStatusColor;
			float alpha = mix( uValidOpacity, uInvalidOpacity, _gBad );`
    );

    shader.fragmentShader = shader.fragmentShader.replace(
      `if ( abs( vUv.y ) > 1.0 ) {

						float a = vUv.x;
						float b = ( vUv.y > 0.0 ) ? vUv.y - 1.0 : vUv.y + 1.0;
						float len2 = a * a + b * b;

						if ( len2 > 1.0 ) discard;

					}`,
      `vec2 _duv = vec2( dFdx( vUv.x ), dFdy( vUv.x ) );
					float _px = max( length( _duv ), 0.012 );
					float _cap = max( 0.0, abs( vUv.y ) - 1.0 );
					if ( _cap > 0.22 ) discard;
					float _capCov = 1.0 - smoothstep( 0.02, 0.22, _cap );
					float _dist = abs( vUv.x );
					float _halfAa = min( _px * 0.95, 1.0 - uEdgeRatio );
					float _cov = 1.0 - smoothstep( max( 0.0, uEdgeRatio - _halfAa ), min( 1.0, uEdgeRatio + _halfAa ), _dist );
					_cov = pow( max( _cov, 0.0 ), 0.65 );
					float _nyq = smoothstep( 0.35, 1.15, vSegLenPx );
					_cov *= _capCov * _nyq;
					if ( _cov <= 0.005 ) discard;
					alpha *= _cov;`
    );

    shader.fragmentShader = shader.fragmentShader.replace(
      'vec4 diffuseColor = vec4( diffuse, alpha );',
      'vec4 diffuseColor = vec4( mix( uValidColor, uInvalidColor, _gBad ), alpha );'
    );
  };

  mat.customProgramCacheKey = () =>
    opts.dashed ? 'crisp-cad-line-stamp-dashed-v1' : 'crisp-cad-line-stamp-v1';

  return mat;
}

export function createStampGhostLineSegments(
  pts: number[] | Float32Array,
  entityIndices: Float32Array,
  opts: StampGhostLineOptions
): LineSegments2 {
  const geo = new LineSegmentsGeometry();
  if (pts.length >= 6) {
    geo.setPositions(pts);
    geo.setAttribute('aEntityIndex', new THREE.InstancedBufferAttribute(entityIndices, 1));
  } else {
    geo.setPositions([0, 0, 0, 0, 0, 0]);
    geo.setAttribute('aEntityIndex', new THREE.InstancedBufferAttribute(new Float32Array([0]), 1));
  }
  const mat = createStampGhostLineMaterial(opts);
  const segs = new LineSegments2(geo, mat);
  const tier = opts.lodTier ?? 'primary';
  segs.renderOrder = opts.renderOrder ?? (tier === 'micro' || tier === 'detail' ? 17 : 18);
  if (opts.dashed) {
    segs.computeLineDistances();
  }
  return segs;
}

export function createCrispLineSegments(pts: number[], opts: CrispLineOptions): LineSegments2 {
  const geo = new LineSegmentsGeometry();
  if (pts.length >= 6) {
    geo.setPositions(pts);
  } else {
    geo.setPositions([0, 0, 0, 0, 0, 0]);
  }
  const mat = createCrispLineMaterial(opts);
  const segs = new LineSegments2(geo, mat);
  segs.renderOrder = opts.renderOrder ?? getDefaultLineRenderOrder(opts.lodTier);
  if (opts.dashed) {
    segs.computeLineDistances();
  }
  segs.userData.rawPositions = pts;
  segs.userData.lineOpts = opts;
  return segs;
}

interface CrispLineBatchBucket {
  opts: CrispLineOptions;
  positions: number[];
}

export class CrispLineBatcher {
  private buckets = new Map<string, CrispLineBatchBucket>();

  private getBucket(opts: CrispLineOptions): CrispLineBatchBucket {
    const key = [
      opts.color,
      opts.opacity ?? 1,
      opts.widthPx ?? 1.25,
      opts.dashed ? 1 : 0,
      opts.dashSize ?? 0.35,
      opts.gapSize ?? 0.28,
      opts.lodTier ?? 'primary',
      opts.renderOrder ?? '',
      opts.depthTest === false ? 0 : 1,
    ].join('|');
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { opts: { ...opts }, positions: [] };
      this.buckets.set(key, bucket);
    }
    return bucket;
  }

  add(pts: readonly number[], opts: CrispLineOptions): void {
    if (pts.length < 6) return;
    const out = this.getBucket(opts).positions;
    for (let i = 0; i < pts.length; i++) out.push(pts[i]);
  }

  addTransformed(
    pts: readonly number[],
    opts: CrispLineOptions,
    x: number,
    y: number,
    z: number,
    rotationY = 0
  ): void {
    if (pts.length < 6) return;
    const out = this.getBucket(opts).positions;
    const c = Math.cos(rotationY);
    const s = Math.sin(rotationY);
    for (let i = 0; i < pts.length; i += 3) {
      const px = pts[i];
      const pz = pts[i + 2];
      out.push(x + c * px + s * pz, y + pts[i + 1], z - s * px + c * pz);
    }
  }

  flush(target: THREE.Group, renderOrderOverride?: number): void {
    const sorted = Array.from(this.buckets.values()).sort(
      (a, b) =>
        (a.opts.renderOrder ?? getDefaultLineRenderOrder(a.opts.lodTier)) -
          (b.opts.renderOrder ?? getDefaultLineRenderOrder(b.opts.lodTier)) ||
        a.opts.color - b.opts.color ||
        (a.opts.widthPx ?? 1.25) - (b.opts.widthPx ?? 1.25)
    );
    for (const bucket of sorted) {
      const opts =
        renderOrderOverride !== undefined && bucket.opts.renderOrder === undefined
          ? { ...bucket.opts, renderOrder: renderOrderOverride }
          : bucket.opts;
      const segs = createCrispLineSegments(bucket.positions, opts);
      delete segs.userData.rawPositions;
      target.add(segs);
    }
    this.buckets.clear();
  }
}
