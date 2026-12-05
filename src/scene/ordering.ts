/**
 * Pure paint-order helpers for the layer commands. All functions return the
 * new order array; none of them mutate their input. They operate on a single
 * parent's explicit order (root order at the top level, `childIds` in a group).
 */
import type { GroupElement, SceneDocument, SceneElement, SceneElementId } from './contracts'

const toSet = (ids: SceneElementId[]): Set<SceneElementId> => new Set(ids)

/** Move the selected block(s) to the very front (end) of the order, preserving relative order. */
export function orderForBringToFront(order: SceneElementId[], selected: SceneElementId[]): SceneElementId[] {
  const chosen = toSet(selected)
  const moved = order.filter((id) => chosen.has(id))
  const rest = order.filter((id) => !chosen.has(id))
  return [...rest, ...moved]
}

/** Move the selected block(s) to the very back (start) of the order, preserving relative order. */
export function orderForBringToBack(order: SceneElementId[], selected: SceneElementId[]): SceneElementId[] {
  const chosen = toSet(selected)
  const moved = order.filter((id) => chosen.has(id))
  const rest = order.filter((id) => !chosen.has(id))
  return [...moved, ...rest]
}

/**
 * Move each selected run one step toward the front (end). A contiguous run of
 * selected IDs moves as a block; a run already at the front stays put.
 */
export function orderForBringForward(order: SceneElementId[], selected: SceneElementId[]): SceneElementId[] {
  const chosen = toSet(selected)
  const result = [...order]
  for (let i = result.length - 2; i >= 0; i--) {
    if (chosen.has(result[i]) && !chosen.has(result[i + 1])) {
      const tmp = result[i]
      result[i] = result[i + 1]
      result[i + 1] = tmp
    }
  }
  return result
}

/** Move each selected run one step toward the back (start). Mirror of bring-forward. */
export function orderForBringBackward(order: SceneElementId[], selected: SceneElementId[]): SceneElementId[] {
  const chosen = toSet(selected)
  const result = [...order]
  for (let i = 1; i < result.length; i++) {
    if (chosen.has(result[i]) && !chosen.has(result[i - 1])) {
      const tmp = result[i]
      result[i] = result[i - 1]
      result[i - 1] = tmp
    }
  }
  return result
}

export interface CloneEntry {
  id: SceneElementId
  element: SceneElement
  parentId: SceneElementId | null
  index: number
}

/**
 * Clone a subtree under a fresh id namespace. Element ids are remapped via
 * `newId`; asset references and alpha masks are shared (they are content-addressed
 * and deduplicated at the asset service). Returns the flat insertion list.
 */
export function cloneSubtree(
  document: SceneDocument,
  rootId: SceneElementId,
  parentId: SceneElementId | null,
  index: number,
  newId: (prefix: string) => SceneElementId,
): CloneEntry[] {
  const root = document.elements[rootId]
  if (!root) return []

  const remap = new Map<SceneElementId, SceneElementId>()
  const visitForIds = (id: SceneElementId): void => {
    const element = document.elements[id]
    if (!element || remap.has(id)) return
    remap.set(id, newId(element.type))
    if (element.type === 'group') element.childIds.forEach(visitForIds)
  }
  visitForIds(rootId)

  const entries: CloneEntry[] = []
  const visit = (id: SceneElementId, newParentId: SceneElementId | null, insertionIndex: number): void => {
    const element = document.elements[id]
    if (!element) return
    if (element.type === 'group') {
      const cloned: GroupElement = { ...element, id: remap.get(id)!, childIds: element.childIds.map((childId) => remap.get(childId)!) }
      entries.push({ id: cloned.id, element: cloned, parentId: newParentId, index: insertionIndex })
      element.childIds.forEach((childId, i) => visit(childId, cloned.id, i))
    } else {
      const cloned = { ...element, id: remap.get(id)! } as SceneElement
      entries.push({ id: cloned.id, element: cloned, parentId: newParentId, index: insertionIndex })
    }
  }
  visit(rootId, parentId, index)
  return entries
}

/** Element ids that make up a subtree rooted at `id` (inclusive), in paint order. */
export function collectSubtreeIds(document: SceneDocument, rootId: SceneElementId): SceneElementId[] {
  const ids: SceneElementId[] = []
  const visit = (id: SceneElementId): void => {
    const element = document.elements[id]
    if (!element) return
    ids.push(id)
    if (element.type === 'group') element.childIds.forEach(visit)
  }
  visit(rootId)
  return ids
}
