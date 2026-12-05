/**
 * Immutable document operations. Every function returns a new snapshot and
 * keeps `elements`, `rootOrder`, and group `childIds` mutually consistent.
 */
import type {
  AffineTransform,
  AlphaMaskReference,
  AssetId,
  AssetReference,
  SceneDocument,
  SceneElement,
  SceneElementId,
  TextElement,
} from './contracts'

export type ElementPatch = Partial<Pick<SceneElement, 'name' | 'visible' | 'locked' | 'opacity'>>
  & Partial<Pick<TextElement, 'text' | 'style' | 'width'>>

export interface Insertion {
  id: SceneElementId
  element: SceneElement
  parentId: SceneElementId | null
  index: number
}

export interface Removal {
  id: SceneElementId
  element: SceneElement
  parentId: SceneElementId | null
  index: number
}

function withTimestamp(document: SceneDocument): SceneDocument {
  return { ...document, updatedAt: new Date().toISOString() }
}

export function setElementTransforms(
  document: SceneDocument,
  changes: Record<string, AffineTransform>,
): SceneDocument {
  const elements: Record<string, SceneElement> = { ...document.elements }
  for (const [id, transform] of Object.entries(changes)) {
    const element = elements[id]
    if (element) elements[id] = { ...element, transform }
  }
  return withTimestamp({ ...document, elements })
}

export function insertElements(
  document: SceneDocument,
  insertions: Insertion[],
  assets?: Record<AssetId, AssetReference>,
): SceneDocument {
  const elements: Record<string, SceneElement> = { ...document.elements }
  const rootOrder = [...document.rootOrder]
  // Insert in ascending index order so earlier indices stay valid as arrays grow.
  const sorted = [...insertions].sort((a, b) => a.index - b.index)
  for (const insertion of sorted) {
    elements[insertion.id] = insertion.element
    if (insertion.parentId === null) {
      const at = Math.min(insertion.index, rootOrder.length)
      rootOrder.splice(at, 0, insertion.id)
    } else {
      const parent = elements[insertion.parentId]
      if (parent && parent.type === 'group') {
        const childIds = [...parent.childIds]
        childIds.splice(Math.min(insertion.index, childIds.length), 0, insertion.id)
        elements[insertion.parentId] = { ...parent, childIds }
      }
    }
  }
  return withTimestamp({ ...document, elements, rootOrder, assets: assets ? { ...document.assets, ...assets } : document.assets })
}

export function removeElements(document: SceneDocument, removals: Removal[]): SceneDocument {
  const elements: Record<string, SceneElement> = { ...document.elements }
  const rootOrder = [...document.rootOrder]
  // Remove in descending index order so earlier indices stay valid as arrays shrink.
  const sorted = [...removals].sort((a, b) => b.index - a.index)
  for (const removal of sorted) {
    delete elements[removal.id]
    if (removal.parentId === null) {
      const at = rootOrder.indexOf(removal.id)
      if (at >= 0) rootOrder.splice(at, 1)
    } else {
      const parent = elements[removal.parentId]
      if (parent && parent.type === 'group') {
        elements[removal.parentId] = { ...parent, childIds: parent.childIds.filter((id) => id !== removal.id) }
      }
    }
  }
  return withTimestamp({ ...document, elements, rootOrder })
}

/** The explicit paint-order array of a parent: `rootOrder` at the top level, `childIds` inside a group. */
export function parentOrderIds(document: SceneDocument, parentId: SceneElementId | null): SceneElementId[] | null {
  if (parentId === null) return document.rootOrder
  const parent = document.elements[parentId]
  return parent && parent.type === 'group' ? parent.childIds : null
}

export function setParentOrder(
  document: SceneDocument,
  parentId: SceneElementId | null,
  orderedIds: SceneElementId[],
): SceneDocument {
  if (parentId === null) {
    return withTimestamp({ ...document, rootOrder: [...orderedIds] })
  }
  const parent = document.elements[parentId]
  if (!parent || parent.type !== 'group') return document
  return withTimestamp({
    ...document,
    elements: { ...document.elements, [parentId]: { ...parent, childIds: [...orderedIds] } },
  })
}

export interface ReorderChange {
  parentId: SceneElementId | null
  before: SceneElementId[]
  after: SceneElementId[]
}

/**
 * Exact reorder. Each change sets a parent's paint order to exactly `after`,
 * which must be a permutation of the current order (`before`). No IDs change;
 * only paint order moves.
 */
export function reorderElements(document: SceneDocument, changes: ReorderChange[]): SceneDocument {
  let next = document
  for (const change of changes) {
    const current = parentOrderIds(next, change.parentId)
    if (!current) continue
    if (change.after.length !== current.length) continue
    const ids = new Set(change.after)
    if (ids.size !== current.length || !current.every((id) => ids.has(id))) continue
    next = setParentOrder(next, change.parentId, change.after)
  }
  return next
}

/** Apply a set of partial element patches (name/visible/locked/opacity). */
export function updateElements(
  document: SceneDocument,
  changes: Array<{ id: SceneElementId; patch: ElementPatch }>,
): SceneDocument {
  const elements: Record<string, SceneElement> = { ...document.elements }
  for (const change of changes) {
    const element = elements[change.id]
    if (element) elements[change.id] = { ...element, ...change.patch }
  }
  return withTimestamp({ ...document, elements })
}

/**
 * Set (or clear) each raster's non-destructive alpha mask. `null` clears the
 * mask. This is the document half of an eraser stroke; the mask bytes live in
 * the asset store and are referenced by `AlphaMaskReference.asset`.
 */
export function setRasterAlphaMasks(
  document: SceneDocument,
  changes: Array<{ id: SceneElementId; alphaMask: AlphaMaskReference | null }>,
): SceneDocument {
  const elements: Record<string, SceneElement> = { ...document.elements }
  for (const change of changes) {
    const element = elements[change.id]
    if (!element || element.type !== 'raster') continue
    if (change.alphaMask === null) {
      const withoutMask: SceneElement = { ...element }
      delete withoutMask.alphaMask
      elements[change.id] = withoutMask
    } else {
      elements[change.id] = { ...element, alphaMask: change.alphaMask }
    }
  }
  return withTimestamp({ ...document, elements })
}
