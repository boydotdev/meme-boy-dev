import type { AffineTransform, Point, SceneDocument, SceneElementId } from '../scene/contracts'
import type { SelectionState, SniperState } from '../editor/contracts'
import type { Viewport } from '../geometry/transforms'

export interface RenderState {
  viewport: Viewport
  selection: SelectionState
  sniper?: SniperState | null
  brush?: { screen: Point; radius: number } | null
  /** Live alpha-mask previews during an active erase stroke, keyed by leaf id. */
  erasePreview?: ReadonlyMap<SceneElementId, HTMLCanvasElement> | null
}

/**
 * The only renderer boundary. Implementations own Pixi display-object lifetimes;
 * callers provide immutable, serializable document snapshots plus the current
 * editor view. `overrides` carries transient world transforms during an active
 * drag so the editor never has to materialize an intermediate document snapshot.
 */
export interface SceneRenderer {
  mount(host: HTMLElement): Promise<void>
  render(
    document: SceneDocument,
    state: RenderState,
    overrides?: ReadonlyMap<SceneElementId, AffineTransform>,
  ): void
  resize(width: number, height: number): void
  destroy(): void
}
