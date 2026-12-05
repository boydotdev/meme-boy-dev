/**
 * World/screen transform math. Everything here is computed in JavaScript
 * double precision so that an infinite canvas stays stable far from the
 * origin. Renderers and editors pass these results on as small, viewport-local
 * values so that GPU-side float32 math never sees the raw world magnitude.
 */
import type { AffineTransform, Point } from '../scene/contracts'

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface Viewport {
  zoom: number
  pan: Point
}

export const identityTransform = (): AffineTransform => ({ a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 })

/** Point arithmetic in world or screen space. */
export const addPoints = (a: Point, b: Point): Point => ({ x: a.x + b.x, y: a.y + b.y })
export const subPoints = (a: Point, b: Point): Point => ({ x: a.x - b.x, y: a.y - b.y })
export const scalePoint = (p: Point, s: number): Point => ({ x: p.x * s, y: p.y * s })
export const distance = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y)
export const angleBetween = (origin: Point, target: Point): number => Math.atan2(target.y - origin.y, target.x - origin.x)

export const rectFromPoints = (a: Point, b: Point): Rect => ({
  x: Math.min(a.x, b.x),
  y: Math.min(a.y, b.y),
  width: Math.abs(a.x - b.x),
  height: Math.abs(a.y - b.y),
})

export const rectCenter = (r: Rect): Point => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 })

export const rectContains = (r: Rect, p: Point): boolean =>
  p.x >= r.x && p.x <= r.x + r.width && p.y >= r.y && p.y <= r.y + r.height

export const rectIntersects = (a: Rect, b: Rect): boolean =>
  a.x <= b.x + b.width && a.x + a.width >= b.x && a.y <= b.y + b.height && a.y + a.height >= b.y

/**
 * Matrix product `a ∘ b`: apply `b` first, then `a`. Matrices are column-vector
 * affine transforms `[a c tx; b d ty; 0 0 1]` exactly as `AffineTransform`.
 */
export const multiplyTransforms = (a: AffineTransform, b: AffineTransform): AffineTransform => ({
  a: a.a * b.a + a.c * b.b,
  b: a.b * b.a + a.d * b.b,
  c: a.a * b.c + a.c * b.d,
  d: a.b * b.c + a.d * b.d,
  tx: a.a * b.tx + a.c * b.ty + a.tx,
  ty: a.b * b.tx + a.d * b.ty + a.ty,
})

export const invertTransform = (t: AffineTransform): AffineTransform => {
  const det = t.a * t.d - t.b * t.c
  if (det === 0) return identityTransform()
  return {
    a: t.d / det,
    b: -t.b / det,
    c: -t.c / det,
    d: t.a / det,
    tx: (t.c * t.ty - t.d * t.tx) / det,
    ty: (t.b * t.tx - t.a * t.ty) / det,
  }
}

export const applyTransform = (t: AffineTransform, p: Point): Point => ({
  x: t.a * p.x + t.c * p.y + t.tx,
  y: t.b * p.x + t.d * p.y + t.ty,
})

export const translateMatrix = (x: number, y: number): AffineTransform => ({ a: 1, b: 0, c: 0, d: 1, tx: x, ty: y })
export const rotateMatrix = (radians: number): AffineTransform => {
  const cos = Math.cos(radians)
  const sin = Math.sin(radians)
  return { a: cos, b: sin, c: -sin, d: cos, tx: 0, ty: 0 }
}
export const scaleMatrix = (x: number, y: number): AffineTransform => ({ a: x, b: 0, c: 0, d: y, tx: 0, ty: 0 })

/** `T(tx,ty) ∘ R(rotation) ∘ S(sx,sy)` — the classic rotate/scale/translate shape. */
export const composeTransform = (tx: number, ty: number, rotation: number, sx: number, sy: number): AffineTransform => {
  const cos = Math.cos(rotation)
  const sin = Math.sin(rotation)
  return { a: cos * sx, b: sin * sx, c: -sin * sy, d: cos * sy, tx, ty }
}

/**
 * Scale/rotate about a fixed world anchor while keeping the object's local axes.
 * Maps `localAnchor` to `anchor` (world): `T(anchor) ∘ R(rotation) ∘ S(sx,sy) ∘ T(-localAnchor)`.
 */
export const composeAbout = (
  anchor: Point,
  rotation: number,
  sx: number,
  sy: number,
  localAnchor: Point,
): AffineTransform => {
  const rs = composeTransform(0, 0, rotation, sx, sy)
  return multiplyTransforms(translateMatrix(anchor.x, anchor.y), multiplyTransforms(rs, translateMatrix(-localAnchor.x, -localAnchor.y)))
}

/**
 * Decompose a rotation+scale (no skew) transform. Transform should be of the
 * form `T * R * S`; the interaction core always produces that shape.
 */
export const decomposeTransform = (t: AffineTransform): { rotation: number; scaleX: number; scaleY: number; tx: number; ty: number } => {
  const scaleX = Math.hypot(t.a, t.b)
  const scaleY = Math.hypot(t.c, t.d)
  const rotation = Math.atan2(t.b, t.a)
  return { rotation, scaleX, scaleY, tx: t.tx, ty: t.ty }
}

// --- Viewport projection ---------------------------------------------------

export const viewportToTransform = (vp: Viewport): AffineTransform => ({ a: vp.zoom, b: 0, c: 0, d: vp.zoom, tx: vp.pan.x, ty: vp.pan.y })

export const worldToScreenPoint = (vp: Viewport, world: Point): Point => ({
  x: world.x * vp.zoom + vp.pan.x,
  y: world.y * vp.zoom + vp.pan.y,
})

export const screenToWorldPoint = (vp: Viewport, screen: Point): Point => ({
  x: (screen.x - vp.pan.x) / vp.zoom,
  y: (screen.y - vp.pan.y) / vp.zoom,
})

export const worldRectToScreen = (vp: Viewport, r: Rect): Rect => {
  const a = worldToScreenPoint(vp, { x: r.x, y: r.y })
  const b = worldToScreenPoint(vp, { x: r.x + r.width, y: r.y + r.height })
  return rectFromPoints(a, b)
}

/** Clamp zoom to a sane, non-degenerate range. */
export const clampZoom = (zoom: number): number => Math.min(64, Math.max(0.02, zoom))
