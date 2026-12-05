/**
 * Pixi-free selection/hit-test geometry. The editor and the renderer share this
 * so that the handles the user grabs are exactly the handles being drawn.
 */
import type { AffineTransform, Point, SceneDocument, SceneElementId } from '../scene/contracts'
import type { LeafItem } from '../scene/traversal'
import { elementLocalBounds, type TextMeasurer } from '../scene/measure'
import {
  applyTransform,
  decomposeTransform,
  distance,
  invertTransform,
  rectIntersects,
  rectFromPoints,
  translateMatrix,
  worldToScreenPoint,
  type Rect,
  type Viewport,
} from '../geometry/transforms'

export type HandleKind = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'rotate'

export const HANDLE_SIZE = 9
export const HANDLE_HIT_RADIUS = 20
export const ROTATE_HANDLE_GAP = 32
/** Screen-space half-extent used to draw the square scale handles. */
export const HANDLE_DRAW_HALF = 8
/** Screen-space radius used to draw the rotate handle. */
export const ROTATE_HANDLE_RADIUS = 8
/** Screen-space padding around an element body that still counts as "grab it". */
export const ELEMENT_GRAB_PADDING = 8
/** Screen-space padding around the selection box border that grabs the selection. */
export const SELECTION_BOX_GRAB_PADDING = 6

export interface SelectionBox {
  size: { width: number; height: number }
  /** Box-local -> world. For a single element this is its world transform. */
  worldTransform: AffineTransform
  rotation: number
  center: Point
  corners: Point[]
  single: boolean
  elementId: SceneElementId | null
}

export interface ScaleHandle {
  kind: Exclude<HandleKind, 'rotate'>
  world: Point
  anchorWorld: Point
  handleLocal: Point
  anchorLocal: Point
}

export interface HandleHit {
  kind: HandleKind
  world: Point
  anchorWorld: Point | null
  handleLocal: Point | null
  anchorLocal: Point | null
}

const localCorners = (size: { width: number; height: number }): Point[] => {
  const { width, height } = size
  return [
    { x: 0, y: 0 },
    { x: width, y: 0 },
    { x: width, y: height },
    { x: 0, y: height },
  ]
}

/** World-space axis-aligned bounding box of a leaf element. */
export function leafWorldBounds(leaf: LeafItem, document: SceneDocument, measurer: TextMeasurer): Rect {
  const local = elementLocalBounds(leaf.element, document, measurer)
  const corners = localCorners(local).map((corner) => applyTransform(leaf.worldTransform, corner))
  return boundsOfPoints(corners)
}

export function boundsOfPoints(points: Point[]): Rect {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const p of points) {
    minX = Math.min(minX, p.x)
    minY = Math.min(minY, p.y)
    maxX = Math.max(maxX, p.x)
    maxY = Math.max(maxY, p.y)
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}

export function computeSelectionBox(
  leaves: LeafItem[],
  document: SceneDocument,
  measurer: TextMeasurer,
): SelectionBox | null {
  if (leaves.length === 0) return null
  if (leaves.length === 1) {
    const leaf = leaves[0]
    const local = elementLocalBounds(leaf.element, document, measurer)
    const size = { width: local.width, height: local.height }
    const worldTransform = leaf.worldTransform
    const corners = localCorners(size).map((corner) => applyTransform(worldTransform, corner))
    const center = applyTransform(worldTransform, { x: size.width / 2, y: size.height / 2 })
    return {
      size,
      worldTransform,
      rotation: decomposeTransform(worldTransform).rotation,
      center,
      corners,
      single: true,
      elementId: leaf.id,
    }
  }

  const all: Point[] = []
  for (const leaf of leaves) all.push(...localCorners(elementLocalBounds(leaf.element, document, measurer)).map((c) => applyTransform(leaf.worldTransform, c)))
  const bounds = boundsOfPoints(all)
  const size = { width: bounds.width, height: bounds.height }
  const worldTransform = translateMatrix(bounds.x, bounds.y)
  const corners = localCorners(size).map((corner) => applyTransform(worldTransform, corner))
  return {
    size,
    worldTransform,
    rotation: 0,
    center: { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 },
    corners,
    single: false,
    elementId: null,
  }
}

const HANDLE_LOCAL_DEFS: Array<{ kind: Exclude<HandleKind, 'rotate'>; handle: Point; anchor: Point }> = [
  { kind: 'nw', handle: { x: 0, y: 0 }, anchor: { x: 1, y: 1 } },
  { kind: 'n', handle: { x: 0.5, y: 0 }, anchor: { x: 0.5, y: 1 } },
  { kind: 'ne', handle: { x: 1, y: 0 }, anchor: { x: 0, y: 1 } },
  { kind: 'e', handle: { x: 1, y: 0.5 }, anchor: { x: 0, y: 0.5 } },
  { kind: 'se', handle: { x: 1, y: 1 }, anchor: { x: 0, y: 0 } },
  { kind: 's', handle: { x: 0.5, y: 1 }, anchor: { x: 0.5, y: 0 } },
  { kind: 'sw', handle: { x: 0, y: 1 }, anchor: { x: 1, y: 0 } },
  { kind: 'w', handle: { x: 0, y: 0.5 }, anchor: { x: 1, y: 0.5 } },
]

export function computeScaleHandles(box: SelectionBox): ScaleHandle[] {
  return HANDLE_LOCAL_DEFS.map((def) => {
    const handleLocal = { x: def.handle.x * box.size.width, y: def.handle.y * box.size.height }
    const anchorLocal = { x: def.anchor.x * box.size.width, y: def.anchor.y * box.size.height }
    return {
      kind: def.kind,
      world: applyTransform(box.worldTransform, handleLocal),
      anchorWorld: applyTransform(box.worldTransform, anchorLocal),
      handleLocal,
      anchorLocal,
    }
  })
}

export function rotateHandleWorld(box: SelectionBox, viewport: Viewport): Point {
  const topCenter = applyTransform(box.worldTransform, { x: box.size.width / 2, y: 0 })
  const up = { x: Math.sin(box.rotation), y: -Math.cos(box.rotation) }
  const gap = ROTATE_HANDLE_GAP / viewport.zoom
  return { x: topCenter.x + up.x * gap, y: topCenter.y + up.y * gap }
}

export function hitTestHandle(
  box: SelectionBox,
  viewport: Viewport,
  screenPoint: Point,
): HandleHit | null {
  let best: HandleHit | null = null
  let bestDistance = Infinity
  const consider = (hit: HandleHit) => {
    const screen = worldToScreenPoint(viewport, hit.world)
    const d = distance(screen, screenPoint)
    if (d < bestDistance) {
      best = hit
      bestDistance = d
    }
  }
  for (const handle of computeScaleHandles(box)) {
    consider({
      kind: handle.kind,
      world: handle.world,
      anchorWorld: handle.anchorWorld,
      handleLocal: handle.handleLocal,
      anchorLocal: handle.anchorLocal,
    })
  }
  const rotateWorld = rotateHandleWorld(box, viewport)
  consider({ kind: 'rotate', world: rotateWorld, anchorWorld: null, handleLocal: null, anchorLocal: null })

  return bestDistance <= HANDLE_HIT_RADIUS ? best : null
}

/**
 * True when a screen point is inside the selection box (or near its border).
 * The box may be rotated, so the four screen-space corners are tested as a
 * convex polygon with an edge-distance pad for easy grabbing.
 */
export function hitTestSelectionBox(
  box: SelectionBox,
  viewport: Viewport,
  screenPoint: Point,
): boolean {
  const corners = box.corners.map((corner) => worldToScreenPoint(viewport, corner))
  if (pointInConvexPolygon(screenPoint, corners)) return true
  for (let i = 0; i < corners.length; i++) {
    const a = corners[i]
    const b = corners[(i + 1) % corners.length]
    if (distanceToSegment(screenPoint, a, b) <= SELECTION_BOX_GRAB_PADDING) return true
  }
  return false
}

function pointInConvexPolygon(p: Point, polygon: Point[]): boolean {
  let inside = false
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].x, yi = polygon[i].y
    const xj = polygon[j].x, yj = polygon[j].y
    if ((yi > p.y) !== (yj > p.y) && p.x < ((xj - xi) * (p.y - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

function distanceToSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const lengthSquared = dx * dx + dy * dy
  if (lengthSquared === 0) return Math.hypot(p.x - a.x, p.y - a.y)
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lengthSquared))
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy))
}

/**
 * Hit-test a leaf element in world space, with an optional world-space padding
 * so layer bodies are easy to grab even when they are thin or far apart.
 */
export function hitTestElement(
  leaves: LeafItem[],
  worldPoint: Point,
  document: SceneDocument,
  measurer: TextMeasurer,
  padding = 0,
): LeafItem | null {
  for (let i = leaves.length - 1; i >= 0; i--) {
    const leaf = leaves[i]
    if (!leaf.visible || leaf.locked) continue
    const local = applyTransform(invertTransform(leaf.worldTransform), worldPoint)
    const bounds = elementLocalBounds(leaf.element, document, measurer)
    if (
      local.x >= bounds.x - padding && local.x <= bounds.x + bounds.width + padding &&
      local.y >= bounds.y - padding && local.y <= bounds.y + bounds.height + padding
    ) {
      return leaf
    }
  }
  return null
}

export function selectLeavesInRect(
  leaves: LeafItem[],
  rect: Rect,
  document: SceneDocument,
  measurer: TextMeasurer,
): LeafItem[] {
  const selected: LeafItem[] = []
  for (const leaf of leaves) {
    if (!leaf.visible || leaf.locked) continue
    if (rectIntersects(rect, leafWorldBounds(leaf, document, measurer))) selected.push(leaf)
  }
  return selected
}

/** Convenience: a marquee stored as two world points becomes a normalized rect. */
export function marqueeRect(origin: Point, current: Point): Rect {
  return rectFromPoints(origin, current)
}
