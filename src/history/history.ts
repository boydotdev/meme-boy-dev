/**
 * Command history. Applies commands, then replays their inverses for undo and
 * the originals for redo. The document stays an immutable snapshot throughout.
 */
import type { SerializableCommand } from './contracts'
import { SceneCommandRegistry } from './commands'
import type { SceneDocument } from '../scene/contracts'

export interface HistorySnapshot {
  version: 1
  undo: SerializableCommand[]
  redo: SerializableCommand[]
}

export class EditorHistory {
  private undoStack: SerializableCommand[] = []
  private redoStack: SerializableCommand[] = []
  private registry: SceneCommandRegistry

  constructor(registry = new SceneCommandRegistry()) {
    this.registry = registry
  }

  applyCommand(document: SceneDocument, command: SerializableCommand): SceneDocument {
    const next = this.registry.apply(document, command)
    this.undoStack.push(command)
    this.redoStack = []
    return next
  }

  undo(document: SceneDocument): SceneDocument | null {
    const command = this.undoStack.pop()
    if (!command) return null
    const inverse = this.registry.invert(document, command)
    if (!inverse) return null
    const previous = this.registry.apply(document, inverse)
    this.redoStack.push(command)
    return previous
  }

  redo(document: SceneDocument): SceneDocument | null {
    const command = this.redoStack.pop()
    if (!command) return null
    const next = this.registry.apply(document, command)
    this.undoStack.push(command)
    return next
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0
  }

  snapshot(): HistorySnapshot {
    return { version: 1, undo: [...this.undoStack], redo: [...this.redoStack] }
  }
}
