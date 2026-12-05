/**
 * Flattens the scene hierarchy into selectable, renderable leaf elements.
 * Groups are structural: a group's `childIds` are group-local, and each
 * element's `transform` maps its local space to its parent's space.
 */
import type { AffineTransform, SceneDocument, SceneElementId, RasterElement, TextElement } from './contracts'
import { identityTransform, multiplyTransforms } from '../geometry/transforms'

export interface LeafItem {
  element: RasterElement | TextElement
  id: SceneElementId
  /** Local -> world transform (all ancestor group transforms composed). */
  worldTransform: AffineTransform
  /** World transform of the parent group, or identity for top-level elements. */
  parentWorldTransform: AffineTransform
  parentId: SceneElementId | null
  indexInParent: number
  depth: number
  /** Effective visibility: the leaf and every ancestor group are visible. */
  visible: boolean
  /** Effective lock: the leaf or any ancestor group is locked. */
  locked: boolean
}

/** Traverse root order (back-to-front) and flatten to leaves. */
export function collectLeaves(document: SceneDocument): LeafItem[] {
  const leaves: LeafItem[] = []
  const visit = (
    id: SceneElementId,
    parentWorld: AffineTransform,
    parentId: SceneElementId | null,
    indexInParent: number,
    depth: number,
    ancestorVisible: boolean,
    ancestorLocked: boolean,
  ) => {
    const element = document.elements[id]
    if (!element) return
    const world = multiplyTransforms(parentWorld, element.transform)
    const visible = ancestorVisible && element.visible
    const locked = ancestorLocked || element.locked
    if (element.type === 'group') {
      element.childIds.forEach((childId, index) => visit(childId, world, id, index, depth + 1, visible, locked))
    } else {
      leaves.push({ element, id, worldTransform: world, parentWorldTransform: parentWorld, parentId, indexInParent, depth, visible, locked })
    }
  }
  document.rootOrder.forEach((id, index) => visit(id, identityTransform(), null, index, 0, true, false))
  return leaves
}

/** Resolve a set of selected ids to their current leaf records, in selection order. */
export function resolveLeaves(document: SceneDocument, ids: SceneElementId[]): LeafItem[] {
  const byId = new Map(collectLeaves(document).map((leaf) => [leaf.id, leaf]))
  const resolved: LeafItem[] = []
  for (const id of ids) {
    const leaf = byId.get(id)
    if (leaf) resolved.push(leaf)
  }
  return resolved
}
