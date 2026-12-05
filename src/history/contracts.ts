import type { SceneDocument } from '../scene/contracts'

export const COMMAND_HISTORY_VERSION = 1 as const

/** JSON-safe description of a reversible document edit. */
export interface SerializableCommand<Payload = unknown> {
  version: typeof COMMAND_HISTORY_VERSION
  id: string
  type: string
  createdAt: string
  payload: Payload
}

export interface CommandHistory {
  version: typeof COMMAND_HISTORY_VERSION
  undo: SerializableCommand[]
  redo: SerializableCommand[]
}

export interface CommandHandler<Payload = unknown> {
  type: string
  apply(document: SceneDocument, payload: Payload): SceneDocument
  invert?(documentBefore: SceneDocument, command: SerializableCommand<Payload>): SerializableCommand
}

export interface CommandRegistry {
  apply(document: SceneDocument, command: SerializableCommand): SceneDocument
}
