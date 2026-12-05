import type { SceneElementId, Point, AlphaMaskReference } from '../scene/contracts'
import type { Viewport } from '../geometry/transforms'

export type EditorTool = 'select' | 'hand' | 'text' | 'crop' | 'mask-brush' | 'eraser' | 'split' | 'sniper'

export interface MarqueeState {
  origin: Point
  current: Point
}

export interface SelectionState {
  selectedIds: SceneElementId[]
  activeId: SceneElementId | null
  marquee?: MarqueeState
}

export type SniperPointLabel = 'foreground' | 'background'
export type SniperMode = 'point' | 'box'
export type SniperMaskPhase = 'idle' | 'decoding' | 'ready' | 'error'

/** A prompt point in world coordinates. Label is carried until decode. */
export interface SniperPoint {
  id: string
  x: number
  y: number
  label: SniperPointLabel
}

/** A committed box prompt in world coordinates (already axis-normalized). */
export interface SniperBox {
  x: number
  y: number
  width: number
  height: number
}

export interface SniperMaskState {
  phase: SniperMaskPhase
  error: string | null
  /** Renderable preview built from the decoded alpha bytes (transient, not persisted). */
  canvas: HTMLCanvasElement | null
  /** The decoded mask reference, held only while the preview is current. */
  reference: AlphaMaskReference | null
  width: number
  height: number
  /** Monotonic counter so the renderer can cache the preview texture. */
  revision: number
}

export interface SniperState {
  mode: SniperMode
  /** Default label for a plain click; Shift/Alt always places a background point. */
  pointLabel: SniperPointLabel
  /** The single selected raster the tool is enabled against, or null. */
  targetElementId: SceneElementId | null
  points: SniperPoint[]
  box: SniperBox | null
  /** In-progress box drag, in world coordinates. */
  pendingBox: { origin: Point; current: Point } | null
  mask: SniperMaskState
  extracting: boolean
  /** Last session-level error (embedding or extraction), recoverable by retry. */
  error: string | null
}

export interface EditorState {
  tool: EditorTool
  selection: SelectionState
  viewport: Viewport
  sniper: SniperState
}

export const createSniperState = (): SniperState => ({
  mode: 'point',
  pointLabel: 'foreground',
  targetElementId: null,
  points: [],
  box: null,
  pendingBox: null,
  mask: { phase: 'idle', error: null, canvas: null, reference: null, width: 0, height: 0, revision: 0 },
  extracting: false,
  error: null,
})

export const DEFAULT_EDITOR_STATE: EditorState = {
  tool: 'select',
  selection: { selectedIds: [], activeId: null },
  viewport: { zoom: 1, pan: { x: 0, y: 0 } },
  sniper: createSniperState(),
}
