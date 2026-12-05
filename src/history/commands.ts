/**
 * Concrete reversible commands. Each handler is pure: it turns a snapshot plus
 * a JSON-safe payload into the next snapshot, and `invert` produces the command
 * that undoes it. Payloads stay free of Pixi, DOM, and Blob values.
 */
import { COMMAND_HISTORY_VERSION, type CommandHandler, type CommandRegistry, type SerializableCommand } from './contracts'
import type { AffineTransform, AlphaMaskReference, AssetId, AssetReference, GroupElement, RasterElement, SceneDocument, SceneElement, SceneElementId } from '../scene/contracts'
import {
  insertElements,
  parentOrderIds,
  removeElements,
  reorderElements,
  setElementTransforms,
  setRasterAlphaMasks,
  updateElements,
  type ElementPatch,
  type Insertion,
  type Removal,
  type ReorderChange,
} from '../scene/operations'
import { multiplyTransforms } from '../geometry/transforms'

export const CommandTypes = {
  transform: 'elements.transform',
  insert: 'elements.insert',
  remove: 'elements.remove',
  reorder: 'elements.reorder',
  update: 'elements.update',
  duplicate: 'elements.duplicate',
  group: 'elements.group',
  ungroup: 'elements.ungroup',
  mask: 'raster.mask',
  split: 'raster.split',
  unsplit: 'raster.unsplit',
} as const

let commandCounter = 0
const nextCommandId = (): string => `cmd-${Date.now().toString(36)}-${(commandCounter++).toString(36)}`

const makeCommand = <Payload>(type: string, payload: Payload): SerializableCommand<Payload> => ({
  version: COMMAND_HISTORY_VERSION,
  id: nextCommandId(),
  type,
  createdAt: new Date().toISOString(),
  payload,
})

export interface TransformChange {
  id: SceneElementId
  before: AffineTransform
  after: AffineTransform
}

export interface TransformPayload {
  changes: TransformChange[]
}

export interface InsertPayload {
  insertions: Insertion[]
  assets?: Record<AssetId, AssetReference>
}

export interface RemovePayload {
  removals: Removal[]
}

export const makeTransformCommand = (changes: TransformChange[]): SerializableCommand<TransformPayload> =>
  makeCommand(CommandTypes.transform, { changes })

export const makeInsertCommand = (insertions: Insertion[], assets?: Record<AssetId, AssetReference>): SerializableCommand<InsertPayload> =>
  makeCommand(CommandTypes.insert, { insertions, assets })

export const makeRemoveCommand = (removals: Removal[]): SerializableCommand<RemovePayload> =>
  makeCommand(CommandTypes.remove, { removals })

export interface ReorderPayload {
  changes: ReorderChange[]
}

export interface ElementUpdateChange {
  id: SceneElementId
  before: ElementPatch
  after: ElementPatch
}

export interface UpdatePayload {
  changes: ElementUpdateChange[]
}

export interface DuplicatePayload {
  copies: Insertion[]
}

export interface GroupChildRecord {
  id: SceneElementId
  /** Full snapshot before grouping; the group command restores it verbatim on undo. */
  element: SceneElement
  index: number
}

export interface GroupPayload {
  groupId: SceneElementId
  groupElement: GroupElement
  parentId: SceneElementId | null
  /** Group insertion index, equal to the first selected child's parent index. */
  index: number
  children: GroupChildRecord[]
}

export interface UngroupChildRecord {
  id: SceneElementId
  /** Full snapshot before ungrouping, carrying the original local transform. */
  element: SceneElement
  /** Original local transform inside the group. */
  transform: AffineTransform
  /** Local transform after promotion so the world transform is preserved. */
  newTransform: AffineTransform
}

export interface UngroupPayload {
  groupId: SceneElementId
  groupElement: GroupElement
  parentId: SceneElementId | null
  /** Group index in the parent at ungroup time. */
  index: number
  children: UngroupChildRecord[]
}

export const makeReorderCommand = (changes: ReorderChange[]): SerializableCommand<ReorderPayload> =>
  makeCommand(CommandTypes.reorder, { changes })

export const makeUpdateCommand = (changes: ElementUpdateChange[]): SerializableCommand<UpdatePayload> =>
  makeCommand(CommandTypes.update, { changes })

export const makeDuplicateCommand = (copies: Insertion[]): SerializableCommand<DuplicatePayload> =>
  makeCommand(CommandTypes.duplicate, { copies })

export const makeGroupCommand = (payload: GroupPayload): SerializableCommand<GroupPayload> =>
  makeCommand(CommandTypes.group, payload)

export const makeUngroupCommand = (payload: UngroupPayload): SerializableCommand<UngroupPayload> =>
  makeCommand(CommandTypes.ungroup, payload)

/** One raster's alpha mask before/after an eraser stroke. */
export interface MaskChange {
  id: SceneElementId
  before: AlphaMaskReference | null
  after: AlphaMaskReference | null
}

export interface MaskPayload {
  changes: MaskChange[]
  /** New mask assets introduced by this stroke; merged into `document.assets`. */
  assets?: Record<AssetId, AssetReference>
}

export interface SplitPiece {
  id: SceneElementId
  element: RasterElement
  parentId: SceneElementId | null
  index: number
}

export interface SplitPayload {
  sourceId: SceneElementId
  sourceElement: RasterElement
  parentId: SceneElementId | null
  index: number
  pieces: SplitPiece[]
  assets?: Record<AssetId, AssetReference>
}

export interface UnsplitPayload {
  sourceId: SceneElementId
  sourceElement: RasterElement
  parentId: SceneElementId | null
  index: number
  pieces: SplitPiece[]
  assets?: Record<AssetId, AssetReference>
}

export const makeMaskCommand = (changes: MaskChange[], assets?: Record<AssetId, AssetReference>): SerializableCommand<MaskPayload> =>
  makeCommand(CommandTypes.mask, { changes, assets })

export const makeSplitCommand = (payload: SplitPayload): SerializableCommand<SplitPayload> =>
  makeCommand(CommandTypes.split, payload)

export const makeUnsplitCommand = (payload: UnsplitPayload): SerializableCommand<UnsplitPayload> =>
  makeCommand(CommandTypes.unsplit, payload)

const transformHandler: CommandHandler<TransformPayload> = {
  type: CommandTypes.transform,
  apply(document, payload) {
    const changes: Record<string, AffineTransform> = {}
    for (const change of payload.changes) changes[change.id] = change.after
    return setElementTransforms(document, changes)
  },
  invert(_documentBefore, command) {
    return makeTransformCommand(command.payload.changes.map((change) => ({
      id: change.id,
      before: change.after,
      after: change.before,
    })))
  },
}

const insertHandler: CommandHandler<InsertPayload> = {
  type: CommandTypes.insert,
  apply(document, payload) {
    return insertElements(document, payload.insertions, payload.assets)
  },
  invert(_documentBefore, command) {
    return makeRemoveCommand(command.payload.insertions.map((insertion) => ({
      id: insertion.id,
      element: insertion.element,
      parentId: insertion.parentId,
      index: insertion.index,
    })))
  },
}

const removeHandler: CommandHandler<RemovePayload> = {
  type: CommandTypes.remove,
  apply(document, payload) {
    return removeElements(document, payload.removals)
  },
  invert(_documentBefore, command) {
    return makeInsertCommand(command.payload.removals.map((removal) => ({
      id: removal.id,
      element: removal.element,
      parentId: removal.parentId,
      index: removal.index,
    })))
  },
}

const reorderHandler: CommandHandler<ReorderPayload> = {
  type: CommandTypes.reorder,
  apply(document, payload) {
    return reorderElements(document, payload.changes)
  },
  invert(_documentBefore, command) {
    return makeReorderCommand(command.payload.changes.map((change) => ({
      parentId: change.parentId,
      before: change.after,
      after: change.before,
    })))
  },
}

const updateHandler: CommandHandler<UpdatePayload> = {
  type: CommandTypes.update,
  apply(document, payload) {
    return updateElements(document, payload.changes.map((change) => ({ id: change.id, patch: change.after })))
  },
  invert(_documentBefore, command) {
    return makeUpdateCommand(command.payload.changes.map((change) => ({
      id: change.id,
      before: change.after,
      after: change.before,
    })))
  },
}

const duplicateHandler: CommandHandler<DuplicatePayload> = {
  type: CommandTypes.duplicate,
  apply(document, payload) {
    return insertElements(document, payload.copies)
  },
  invert(_documentBefore, command) {
    return makeRemoveCommand(command.payload.copies.map((copy) => ({
      id: copy.id,
      element: copy.element,
      parentId: copy.parentId,
      index: copy.index,
    })))
  },
}

const groupHandler: CommandHandler<GroupPayload> = {
  type: CommandTypes.group,
  apply(document, payload) {
    const removals: Removal[] = payload.children.map((child) => ({
      id: child.id,
      element: document.elements[child.id] ?? child.element,
      parentId: payload.parentId,
      index: child.index,
    }))
    let doc = removeElements(document, removals)
    // Insert the group empty; the child insertions below populate childIds.
    const group: GroupElement = { ...payload.groupElement, childIds: [] }
    doc = insertElements(doc, [{ id: payload.groupId, element: group, parentId: payload.parentId, index: payload.index }])
    const childInsertions: Insertion[] = payload.children.map((child, i) => ({
      id: child.id,
      element: { ...child.element, id: child.id },
      parentId: payload.groupId,
      index: i,
    }))
    return insertElements(doc, childInsertions)
  },
  invert(_documentBefore, command) {
    const payload = command.payload
    const order = parentOrderIds(_documentBefore, payload.parentId)
    const groupIndex = order?.indexOf(payload.groupId) ?? payload.index
    const currentGroup = _documentBefore.elements[payload.groupId]
    const group = currentGroup && currentGroup.type === 'group' ? currentGroup : payload.groupElement
    return makeUngroupCommand({
      groupId: payload.groupId,
      groupElement: group,
      parentId: payload.parentId,
      index: groupIndex,
      children: payload.children.map((child) => ({
        id: child.id,
        element: child.element,
        transform: child.element.transform,
        newTransform: multiplyTransforms(group.transform, child.element.transform),
      })),
    })
  },
}

const ungroupHandler: CommandHandler<UngroupPayload> = {
  type: CommandTypes.ungroup,
  apply(document, payload) {
    const order = parentOrderIds(document, payload.parentId)
    const groupIndex = order?.indexOf(payload.groupId) ?? payload.index
    const group = document.elements[payload.groupId]
    const doc = removeElements(document, [{
      id: payload.groupId,
      element: group ?? payload.groupElement,
      parentId: payload.parentId,
      index: groupIndex,
    }])
    const insertions: Insertion[] = payload.children.map((child, i) => ({
      id: child.id,
      element: { ...child.element, id: child.id, transform: child.newTransform },
      parentId: payload.parentId,
      index: groupIndex + i,
    }))
    return insertElements(doc, insertions)
  },
  invert(_documentBefore, command) {
    const payload = command.payload
    const order = parentOrderIds(_documentBefore, payload.parentId) ?? []
    const indices = payload.children
      .map((child) => order.indexOf(child.id))
      .filter((index) => index >= 0)
    const groupIndex = indices.length ? Math.min(...indices) : payload.index
    const children: GroupChildRecord[] = payload.children.map((child) => {
      const at = order.indexOf(child.id)
      return { id: child.id, element: child.element, index: at >= 0 ? at : groupIndex }
    })
    return makeGroupCommand({
      groupId: payload.groupId,
      groupElement: payload.groupElement,
      parentId: payload.parentId,
      index: groupIndex,
      children,
    })
  },
}

const maskHandler: CommandHandler<MaskPayload> = {
  type: CommandTypes.mask,
  apply(document, payload) {
    const withMasks = setRasterAlphaMasks(document, payload.changes.map((change) => ({ id: change.id, alphaMask: change.after })))
    if (!payload.assets) return withMasks
    return { ...withMasks, assets: { ...withMasks.assets, ...payload.assets } }
  },
  invert(_documentBefore, command) {
    return makeMaskCommand(command.payload.changes.map((change) => ({
      id: change.id,
      before: change.after,
      after: change.before,
    })))
  },
}

const splitHandler: CommandHandler<SplitPayload> = {
  type: CommandTypes.split,
  apply(document, payload) {
    const removals: Removal[] = [{
      id: payload.sourceId,
      element: document.elements[payload.sourceId] ?? payload.sourceElement,
      parentId: payload.parentId,
      index: payload.index,
    }]
    const doc = removeElements(document, removals)
    const insertions: Insertion[] = payload.pieces.map((piece) => ({
      id: piece.id,
      element: piece.element,
      parentId: piece.parentId,
      index: piece.index,
    }))
    return insertElements(doc, insertions, payload.assets)
  },
  invert(_documentBefore, command) {
    const payload = command.payload
    const order = parentOrderIds(_documentBefore, payload.parentId) ?? []
    const index = order.indexOf(payload.sourceId)
    return makeUnsplitCommand({
      sourceId: payload.sourceId,
      sourceElement: payload.sourceElement,
      parentId: payload.parentId,
      index: index >= 0 ? index : payload.index,
      pieces: payload.pieces,
      assets: payload.assets,
    })
  },
}

const unsplitHandler: CommandHandler<UnsplitPayload> = {
  type: CommandTypes.unsplit,
  apply(document, payload) {
    const removals: Removal[] = payload.pieces.map((piece) => ({
      id: piece.id,
      element: document.elements[piece.id] ?? piece.element,
      parentId: piece.parentId,
      index: piece.index,
    }))
    const doc = removeElements(document, removals)
    const insertion: Insertion = {
      id: payload.sourceId,
      element: payload.sourceElement,
      parentId: payload.parentId,
      index: payload.index,
    }
    return insertElements(doc, [insertion], payload.assets)
  },
  invert(_documentBefore, command) {
    const payload = command.payload
    const order = parentOrderIds(_documentBefore, payload.parentId) ?? []
    const firstIndex = payload.pieces
      .map((piece) => order.indexOf(piece.id))
      .filter((index) => index >= 0)
    const index = firstIndex.length ? Math.min(...firstIndex) : payload.index
    return makeSplitCommand({
      sourceId: payload.sourceId,
      sourceElement: payload.sourceElement,
      parentId: payload.parentId,
      index,
      pieces: payload.pieces,
      assets: payload.assets,
    })
  },
}

export class SceneCommandRegistry implements CommandRegistry {
  private handlers = new Map<string, CommandHandler>()

  constructor() {
    for (const handler of [
      transformHandler,
      insertHandler,
      removeHandler,
      reorderHandler,
      updateHandler,
      duplicateHandler,
      groupHandler,
      ungroupHandler,
      maskHandler,
      splitHandler,
      unsplitHandler,
    ]) this.handlers.set(handler.type, handler)
  }

  handlerFor(type: string): CommandHandler | undefined {
    return this.handlers.get(type)
  }

  apply(document: SceneDocument, command: SerializableCommand): SceneDocument {
    return this.handlers.get(command.type)?.apply(document, command.payload) ?? document
  }

  invert(documentBefore: SceneDocument, command: SerializableCommand): SerializableCommand | null {
    const handler = this.handlers.get(command.type)
    return handler?.invert ? handler.invert(documentBefore, command) : null
  }
}
