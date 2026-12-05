/**
 * The authoritative editor. All interaction state lives here — never in Pixi
 * objects. The renderer is a pure projector of `(document, editor)` and, during
 * an active drag, a transient set of world-transform overrides.
 */
import type { AffineTransform, AlphaMaskReference, AssetId, AssetReference, Point, SceneDocument, SceneElementId, SceneElement, RasterElement, GroupElement, TextElement } from '../scene/contracts'
import { asAlphaMaskId, asSceneElementId, IDENTITY_TRANSFORM } from '../scene/contracts'
import { collectLeaves, resolveLeaves, type LeafItem } from '../scene/traversal'
import { sharedTextMeasurer, type TextMeasurer } from '../scene/measure'
import { cloneSubtree, collectSubtreeIds, orderForBringBackward, orderForBringForward, orderForBringToBack, orderForBringToFront } from '../scene/ordering'
import type { Insertion, Removal, ReorderChange } from '../scene/operations'
import type { RasterAssetStore } from '../services/assets'
import {
  angleBetween,
  applyTransform,
  clampZoom,
  composeAbout,
  decomposeTransform,
  distance,
  invertTransform,
  multiplyTransforms,
  rotateMatrix,
  scaleMatrix,
  screenToWorldPoint,
  subPoints,
  translateMatrix,
  viewportToTransform,
  worldToScreenPoint,
  type Viewport,
} from '../geometry/transforms'
import {
  computeSelectionBox,
  ELEMENT_GRAB_PADDING,
  hitTestElement,
  hitTestHandle,
  hitTestSelectionBox,
  marqueeRect,
  selectLeavesInRect,
  type HandleHit,
} from '../interaction/geometry'
import { EditorHistory } from '../history/history'
import {
  makeDuplicateCommand,
  makeGroupCommand,
  makeInsertCommand,
  makeMaskCommand,
  makeRemoveCommand,
  makeReorderCommand,
  makeSplitCommand,
  makeTransformCommand,
  makeUngroupCommand,
  makeUpdateCommand,
  type TransformChange,
  type SplitPiece,
  type UngroupChildRecord,
} from '../history/commands'
import type { SerializableCommand } from '../history/contracts'
import type { SegmentationEmbedding, SegmentationPrompt } from '../services/segmentation'
import { alphaBytesToCanvas, type SniperEngine } from '../services/sniper'
import type { SceneRenderer } from '../renderer/contracts'
import type { EditorState, EditorTool, SelectionState, SniperMode, SniperPointLabel, SniperState } from './contracts'
import { DEFAULT_EDITOR_STATE, createSniperState } from './contracts'
import { createSampleRasterAsset } from './sampleRaster'
import { DEFAULT_STAMPS } from './stamps'
import { decodePixels, encodePng, grayMaskToCanvas, maskFromPng, maskToPngBytes, splitRasterPixels, stampEraseScreenCircle } from './rasterPixels'

const DRAG_COMMIT_EPSILON = 1e-6
const RIGHT_DRAG_THRESHOLD_PX = 3
const SNIPER_POINT_HIT_RADIUS_PX = 12
const SNIPER_BOX_MIN_SIZE = 2

interface PointerRecord {
  id: number
  pointerType: string
  screen: Point
  world: Point
}

type Gesture =
  | { kind: 'pan'; pointerId: number; startX: number; startY: number; lastX: number; lastY: number; deselectOnTap?: boolean }
  | { kind: 'marquee'; pointerId: number; startWorld: Point; additive: boolean }
  | { kind: 'drag'; pointerId: number; startWorld: Point; startLeaves: LeafItem[] }
  | { kind: 'scale-single'; pointerId: number; startWorld: Point; startLeaves: LeafItem[]; anchorWorld: Point; handleLocal: Point; anchorLocal: Point; rotation: number; scaleX: number; scaleY: number; elementId: SceneElementId }
  | { kind: 'scale-multi'; pointerId: number; startWorld: Point; startLeaves: LeafItem[]; anchorWorld: Point; axisX: boolean; axisY: boolean }
  | { kind: 'rotate'; pointerId: number; center: Point; startAngle: number; startLeaves: LeafItem[] }
  | { kind: 'pinch'; startCentroidScreen: Point; startDistanceScreen: number; startZoom: number; startPan: Point; startWorldAnchor: Point }
  | { kind: 'sniper-box'; pointerId: number; startWorld: Point }
  | {
      kind: 'erase'
      pointerId: number
      leafId: SceneElementId
      layerToScreen: AffineTransform
      screenToLayer: AffineTransform
      samples: Point[]
      width: number
      height: number
      /** Working alpha mask for the stroke, loaded lazily (null until ready). */
      pixels: Uint8Array | null
      /** The layer's committed mask before this stroke, or null if none. */
      before: AlphaMaskReference | null
      ready: boolean
      /** Number of samples already stamped into `pixels` (interpolation resumes from here). */
      stampedCount: number
      /** Whether any mask byte changed during the stroke (skip empty commits). */
      dirty: boolean
      /** Pointer up arrived before the mask finished loading; commit when ready. */
      finishRequested: boolean
      /** The last preview canvas built for this stroke, so the commit can tell
       *  whether the live preview still belongs to it before clearing it. */
      previewCanvas: HTMLCanvasElement | null
    }

export interface EditorControllerOptions {
  renderer: SceneRenderer
  host: HTMLElement
  initialDocument: SceneDocument
  onDocumentChange: (document: SceneDocument) => void
  onEditorChange: (editor: EditorState) => void
  measurer?: TextMeasurer
  /** Local asset intake; enables image paste/drop/file-picker import. */
  assets?: RasterAssetStore
  /** Local promptable segmentation + cutout extraction, enables the Sniper tool. */
  sniper?: SniperEngine
  initialEditor?: Partial<EditorState>
}

let elementIdCounter = 0

export class EditorController {
  private renderer: SceneRenderer
  private host: HTMLElement
  private measurer: TextMeasurer
  private onDocumentChange: (document: SceneDocument) => void
  private onEditorChange: (editor: EditorState) => void
  private assets?: RasterAssetStore

  private document: SceneDocument
  private editor: EditorState
  private history: EditorHistory
  private leaves: LeafItem[]

  private pointers = new Map<number, PointerRecord>()
  private gesture: Gesture | null = null
  private overrides = new Map<SceneElementId, AffineTransform>()
  private clipboardText = ''

  private spaceDown = false
  private rightPointerId: number | null = null
  private rightDragActive = false
  private rightDragConsumed = false

  private editorSyncQueued = false

  private sniper?: SniperEngine
  private sniperEmbedding: SegmentationEmbedding | null = null
  private sniperEmbedSeq = 0
  private sniperPromptSeq = 0
  private sniperAbort: AbortController | null = null
  private sniperPointCounter = 0
  private brushCursor: { screen: Point; radius: number } | null = null
  private brushSize = 24
  private splitting = false
  private erasePreview = new Map<SceneElementId, HTMLCanvasElement>()
  private erasePreviewQueued = false

  constructor(options: EditorControllerOptions) {
    this.renderer = options.renderer
    this.host = options.host
    this.measurer = options.measurer ?? sharedTextMeasurer
    this.onDocumentChange = options.onDocumentChange
    this.onEditorChange = options.onEditorChange
    this.document = options.initialDocument
    this.editor = {
      tool: options.initialEditor?.tool ?? DEFAULT_EDITOR_STATE.tool,
      selection: { ...DEFAULT_EDITOR_STATE.selection, ...options.initialEditor?.selection },
      viewport: { ...DEFAULT_EDITOR_STATE.viewport, ...options.initialEditor?.viewport },
      sniper: createSniperState(),
    }
    this.history = new EditorHistory()
    this.leaves = collectLeaves(this.document)
    this.assets = options.assets
    this.sniper = options.sniper
    this.updateCursor()
  }

  // --- Lifecycle -----------------------------------------------------------

  syncDocument(document: SceneDocument): void {
    if (document === this.document) return
    this.document = document
    this.leaves = collectLeaves(document)
    this.render()
  }

  /** Replace the whole document (project import / restore) and reset undo history. */
  openDocument(document: SceneDocument): void {
    this.document = document
    this.history = new EditorHistory()
    this.leaves = collectLeaves(document)
    this.setSelection([], null)
    this.onDocumentChange(document)
    this.render()
  }

  setTool(tool: EditorTool): void {
    // The hand tool is folded into the select tool: one tool pans, moves, and
    // resizes. Normalize here so saved preferences that mention "hand" behave
    // identically to select.
    if (tool === 'hand') tool = 'select'
    if (tool === this.editor.tool) return
    const wasSniper = this.editor.tool === 'sniper'
    this.editor = { ...this.editor, tool }
    if (wasSniper && tool !== 'sniper') this.deactivateSniper()
    if (tool !== 'eraser') {
      this.brushCursor = null
      this.erasePreview.clear()
    }
    if (tool === 'sniper') this.syncSniperTarget()
    this.updateCursor()
    this.queueEditorSync()
    this.render()
  }

  destroy(): void {
    this.pointers.clear()
    this.gesture = null
    this.overrides.clear()
    this.erasePreview.clear()
    this.sniperAbort?.abort()
    this.sniperAbort = null
  }

  render(): void {
    this.renderer.render(
      this.document,
      { viewport: this.editor.viewport, selection: this.editor.selection, sniper: this.editor.sniper, brush: this.brushCursor, erasePreview: this.erasePreview },
      this.overrides.size ? this.overrides : undefined,
    )
  }

  fitToView(): void {
    const width = this.host.clientWidth
    const height = this.host.clientHeight
    if (!width || !height) return
    const zoom = clampZoom(Math.min(width / this.document.size.width, height / this.document.size.height) * 0.9)
    const pan = {
      x: (width - this.document.size.width * zoom) / 2,
      y: (height - this.document.size.height * zoom) / 2,
    }
    this.editor = { ...this.editor, viewport: { zoom, pan } }
    this.queueEditorSync()
    this.render()
  }

  // --- Pointer gestures ------------------------------------------------------

  handlePointerDown(event: PointerEvent): void {
    this.recordPointer(event)
    const isTouch = event.pointerType === 'touch'
    if (isTouch) event.preventDefault()

    this.capture(event)

    if (!isTouch) {
      if (event.button === 1 || event.button === 2) {
        if (event.button === 2) {
          this.rightPointerId = event.pointerId
          this.rightDragActive = true
          this.rightDragConsumed = false
        }
        this.beginPan(event)
        return
      }
      if (event.button === 0) {
        this.beginPrimaryGesture(event)
      }
      return
    }

    if (this.touchPointers().length >= 2) {
      this.beginPinch()
    } else if (this.touchPointers().length === 1 && this.gesture === null) {
      this.beginPrimaryGesture(event)
    }
  }

  handlePointerMove(event: PointerEvent): void {
    const screen = this.screenPoint(event)
    const world = screenToWorldPoint(this.editor.viewport, screen)
    this.pointers.set(event.pointerId, { id: event.pointerId, pointerType: event.pointerType, screen, world })

    const gesture = this.gesture
    if (gesture?.kind === 'erase' && gesture.pointerId === event.pointerId) {
      gesture.samples.push(screen)
      this.brushCursor = { screen, radius: this.brushSize }
      if (gesture.ready && gesture.pixels) {
        this.stampEraseSamples(gesture)
        this.queueErasePreview(gesture)
      }
      this.render()
      return
    }
    if (!gesture) {
      if (this.editor.tool === 'eraser') {
        this.brushCursor = { screen, radius: this.brushSize }
        this.render()
      }
      return
    }

    switch (gesture.kind) {
      case 'pan': {
        if (gesture.pointerId !== event.pointerId) return
        const dx = screen.x - gesture.lastX
        const dy = screen.y - gesture.lastY
        gesture.lastX = screen.x
        gesture.lastY = screen.y
        if (event.pointerId === this.rightPointerId && Math.abs(dx) + Math.abs(dy) > RIGHT_DRAG_THRESHOLD_PX) {
          this.rightDragConsumed = true
        }
        this.panBy(dx, dy)
        return
      }
      case 'marquee': {
        if (gesture.pointerId !== event.pointerId) return
        this.editor = { ...this.editor, selection: { ...this.editor.selection, marquee: { origin: gesture.startWorld, current: world } } }
        this.render()
        return
      }
      case 'drag': {
        if (gesture.pointerId !== event.pointerId) return
        const delta = subPoints(world, gesture.startWorld)
        for (const leaf of gesture.startLeaves) {
          this.overrides.set(leaf.id, multiplyTransforms(translateMatrix(delta.x, delta.y), leaf.worldTransform))
        }
        this.render()
        return
      }
      case 'scale-single': {
        if (gesture.pointerId !== event.pointerId) return
        const leaf = gesture.startLeaves[0]
        const local = applyTransform(invertTransform(leaf.worldTransform), world)
        const dx = gesture.handleLocal.x - gesture.anchorLocal.x
        const dy = gesture.handleLocal.y - gesture.anchorLocal.y
        const ratioX = Math.abs(dx) > 1e-9 ? (local.x - gesture.anchorLocal.x) / dx : 1
        const ratioY = Math.abs(dy) > 1e-9 ? (local.y - gesture.anchorLocal.y) / dy : 1
        const transform = composeAbout(gesture.anchorWorld, gesture.rotation, gesture.scaleX * ratioX, gesture.scaleY * ratioY, gesture.anchorLocal)
        this.overrides.set(gesture.elementId, transform)
        this.render()
        return
      }
      case 'scale-multi': {
        if (gesture.pointerId !== event.pointerId) return
        const denomX = gesture.startWorld.x - gesture.anchorWorld.x
        const denomY = gesture.startWorld.y - gesture.anchorWorld.y
        const sx = gesture.axisX && Math.abs(denomX) > 1e-9 ? (world.x - gesture.anchorWorld.x) / denomX : 1
        const sy = gesture.axisY && Math.abs(denomY) > 1e-9 ? (world.y - gesture.anchorWorld.y) / denomY : 1
        const about = multiplyTransforms(
          translateMatrix(gesture.anchorWorld.x, gesture.anchorWorld.y),
          multiplyTransforms(scaleMatrix(sx, sy), translateMatrix(-gesture.anchorWorld.x, -gesture.anchorWorld.y)),
        )
        for (const leaf of gesture.startLeaves) {
          this.overrides.set(leaf.id, multiplyTransforms(about, leaf.worldTransform))
        }
        this.render()
        return
      }
      case 'rotate': {
        if (gesture.pointerId !== event.pointerId) return
        const deltaAngle = angleBetween(gesture.center, world) - gesture.startAngle
        const about = multiplyTransforms(
          translateMatrix(gesture.center.x, gesture.center.y),
          multiplyTransforms(rotateMatrix(deltaAngle), translateMatrix(-gesture.center.x, -gesture.center.y)),
        )
        for (const leaf of gesture.startLeaves) {
          this.overrides.set(leaf.id, multiplyTransforms(about, leaf.worldTransform))
        }
        this.render()
        return
      }
      case 'pinch': {
        this.updatePinch()
        return
      }
      case 'sniper-box': {
        if (gesture.pointerId !== event.pointerId) return
        this.editor = { ...this.editor, sniper: { ...this.editor.sniper, pendingBox: { origin: gesture.startWorld, current: world } } }
        this.render()
        return
      }
    }
  }

  handlePointerUp(event: PointerEvent): void {
    this.releaseCapture(event)
    const world = screenToWorldPoint(this.editor.viewport, this.screenPoint(event))
    const gesture = this.gesture

    if (gesture) {
      switch (gesture.kind) {
        case 'pan':
          if (gesture.pointerId === event.pointerId) {
            if (gesture.deselectOnTap) {
              const screen = this.screenPoint(event)
              if (Math.abs(screen.x - gesture.startX) + Math.abs(screen.y - gesture.startY) < RIGHT_DRAG_THRESHOLD_PX) {
                this.setSelection([], null)
              }
            }
            this.finishGesture()
          }
          break
        case 'marquee':
          if (gesture.pointerId === event.pointerId) this.finishMarquee(world)
          break
        case 'drag':
        case 'scale-single':
        case 'scale-multi':
        case 'rotate':
          if (gesture.pointerId === event.pointerId) this.finishTransform()
          break
        case 'pinch':
          break
        case 'sniper-box':
          if (gesture.pointerId === event.pointerId) this.finishSniperBox(world)
          break
        case 'erase':
          if (gesture.pointerId === event.pointerId) this.finishErase()
          break
      }
    }

    this.pointers.delete(event.pointerId)

    if (event.pointerId === this.rightPointerId) {
      this.rightPointerId = null
      this.rightDragActive = false
    }

    if (this.gesture?.kind === 'pinch' && this.touchPointers().length < 2) {
      this.gesture = null
      this.queueEditorSync()
      this.render()
    }
  }

  handlePointerCancel(event: PointerEvent): void {
    this.releaseCapture(event)
    this.pointers.delete(event.pointerId)
    if (event.pointerId === this.rightPointerId) {
      this.rightPointerId = null
      this.rightDragActive = false
    }
    if (this.gesture?.kind === 'pinch') {
      if (this.touchPointers().length < 2) {
        this.gesture = null
        this.queueEditorSync()
      }
    } else if (this.gesture && this.gesture.pointerId === event.pointerId) {
      this.cancelGesture()
    }
    this.render()
  }

  handlePointerLeave(): void {
    if (this.brushCursor && this.gesture?.kind !== 'erase') {
      this.brushCursor = null
      this.render()
    }
  }

  handleWheel(event: WheelEvent): void {
    event.preventDefault()
    const screen = this.screenPoint(event)
    const isPinch = event.ctrlKey || event.metaKey
    const isTrackpadScroll = !isPinch && event.deltaMode === 0 && Math.abs(event.deltaY) < 40

    if (isTrackpadScroll) {
      this.panBy(-event.deltaX, -event.deltaY)
      return
    }

    // Everything else zooms anchored beneath the pointer: trackpad pinch
    // (ctrl+wheel), physical mouse wheel, and line/page-mode wheel events.
    const sensitivity = isPinch ? 0.015 : event.deltaMode === 0 ? 0.002 : 0.066
    this.zoomAt(screen, Math.exp(-event.deltaY * sensitivity))
  }

  /** Suppress the context menu only when the canvas consumed a right-drag pan. */
  handleContextMenu(event: MouseEvent): void {
    if (this.rightDragActive || this.rightDragConsumed) {
      event.preventDefault()
      this.rightDragConsumed = false
    }
  }

  // --- Keyboard and clipboard ------------------------------------------------

  handleKeyDown(event: KeyboardEvent): void {
    const target = event.target as HTMLElement | null
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
    const isButton = target?.tagName === 'BUTTON'

    const mod = event.metaKey || event.ctrlKey

    if (event.code === 'Space') {
      if (!this.spaceDown) {
        this.spaceDown = true
        this.updateCursor()
      }
      event.preventDefault()
      return
    }

    if (mod) {
      const key = event.key.toLowerCase()
      if (key === 'z') {
        event.preventDefault()
        if (event.shiftKey) this.redo()
        else this.undo()
        return
      }
      if (key === 'y') {
        event.preventDefault()
        this.redo()
        return
      }
      if (key === 'a') {
        event.preventDefault()
        this.selectAll()
        return
      }
      if (key === 'd') {
        event.preventDefault()
        this.duplicateSelection()
        return
      }
      if (key === 'c') {
        if (this.hasNativeTextSelection()) return
        event.preventDefault()
        this.copySelection()
        return
      }
      if (key === 'x') {
        if (this.hasNativeTextSelection()) return
        event.preventDefault()
        this.cutSelection()
        return
      }
      if (key === 'v') {
        event.preventDefault()
        void this.pasteClipboard()
        return
      }
      if (key === 'Enter' && this.editor.tool === 'sniper' && !isButton) {
        event.preventDefault()
        void this.extractSniper()
        return
      }
      return
    }

    if (event.key === 'Escape') {
      event.preventDefault()
      this.escape()
      return
    }
    if (event.key === 'Enter' && this.editor.tool === 'sniper' && !isButton) {
      event.preventDefault()
      void this.extractSniper()
      return
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault()
      if (this.editor.tool === 'sniper') this.removeLastSniperPrompt()
      else this.deleteSelection()
      return
    }
    if (event.key === 'v' || event.key === 'V') {
      this.setTool('select')
      return
    }
    if (event.key === 'h' || event.key === 'H') {
      this.setTool('hand')
      return
    }
    if (event.key === 's' || event.key === 'S') {
      this.setTool('sniper')
    }
  }

  handleKeyUp(event: KeyboardEvent): void {
    if (event.code === 'Space') {
      this.spaceDown = false
      this.updateCursor()
    }
  }

  handleCopy(event: ClipboardEvent): void {
    if (this.hasNativeTextSelection()) return
    const data = this.serializeSelection()
    if (!data) return
    event.preventDefault()
    event.clipboardData?.setData('text/plain', data)
    this.clipboardText = data
  }

  handleCut(event: ClipboardEvent): void {
    if (this.hasNativeTextSelection()) return
    this.handleCopy(event)
    this.deleteSelection()
  }

  handlePaste(event: ClipboardEvent): void {
    const text = event.clipboardData?.getData('text/plain')
    if (text && this.pasteText(text)) {
      event.preventDefault()
      return
    }
    const files = this.imageFilesFromClipboard(event.clipboardData)
    if (files.length) {
      event.preventDefault()
      void this.importFiles(files, 'paste')
    }
  }

  // --- Public commands ---------------------------------------------------------

  undo(): void {
    const previous = this.history.undo(this.document)
    if (!previous) return
    this.document = previous
    this.leaves = collectLeaves(previous)
    this.setSelection([], null)
    this.onDocumentChange(previous)
    this.render()
  }

  redo(): void {
    const next = this.history.redo(this.document)
    if (!next) return
    this.document = next
    this.leaves = collectLeaves(next)
    this.setSelection([], null)
    this.onDocumentChange(next)
    this.render()
  }

  selectAll(): void {
    const selectable = this.leaves.filter((leaf) => leaf.visible && !leaf.locked)
    const ids = selectable.map((leaf) => leaf.id)
    this.setSelection(ids, ids.length ? ids[ids.length - 1] : null)
  }

  duplicateSelection(): void {
    const selected = this.selectedLeaves()
    if (selected.length === 0) return
    this.duplicateElements(selected.map((leaf) => leaf.id), 16)
  }

  deleteSelection(): void {
    const selected = this.selectedLeaves()
    if (selected.length === 0) return
    this.deleteElements(selected.map((leaf) => leaf.id))
  }

  escape(): void {
    if (this.gesture) {
      this.cancelGesture()
      return
    }
    if (this.editor.tool === 'sniper') {
      this.cancelSniper()
      return
    }
    this.setSelection([], null)
  }

  copySelection(): void {
    const data = this.serializeSelection()
    if (!data) return
    this.clipboardText = data
    void navigator.clipboard?.writeText(data).catch(() => {})
  }

  cutSelection(): void {
    this.copySelection()
    this.deleteSelection()
  }

  async pasteClipboard(): Promise<void> {
    try {
      const text = await navigator.clipboard?.readText()
      if (text) this.pasteText(text)
    } catch {
      if (this.clipboardText) this.pasteText(this.clipboardText)
    }
  }

  /** Minimal control that inserts an original, generated raster so the core can be exercised. */
  addSampleRaster(): void {
    const asset = createSampleRasterAsset()
    const id = this.newElementId('raster')
    const element: RasterElement = {
      id,
      type: 'raster',
      name: 'Raster sample',
      transform: { a: 1, b: 0, c: 0, d: 1, tx: 240, ty: 320 },
      zIndex: this.document.rootOrder.length,
      visible: true,
      locked: false,
      opacity: 1,
      assetId: asset.id,
    }
    this.applyInsert([{ id, element, parentId: null, index: this.document.rootOrder.length }], [id], { [asset.id]: asset })
  }

  /** Add a bundled default stamp as a raster layer at the viewport center. */
  addStamp(index = 0): void {
    const stamp = DEFAULT_STAMPS[index]
    if (stamp) this.addRasterForAsset(stamp)
  }

  /** Add an already-ingested local asset (e.g. a Luna-generated image) as a raster layer. */
  addAssetLayer(asset: AssetReference): void {
    this.addRasterForAsset(asset)
  }

  setBrushSize(size: number): void { this.brushSize = Math.max(2, Math.min(160, Math.round(size))) }

  private singleSelectedRasterLeaf(): LeafItem | null {
    const selected = this.selectedLeaves()
    return selected.length === 1 && selected[0].element.type === 'raster' && selected[0].visible && !selected[0].locked ? selected[0] : null
  }

  private beginErase(event: PointerEvent): void {
    const leaf = this.singleSelectedRasterLeaf()
    if (!leaf || !this.assets) return
    const raster = leaf.element
    if (raster.type !== 'raster') return
    const asset = this.document.assets[raster.assetId]
    if (!asset) return
    const screen = this.screenPoint(event)
    const layerToScreen = multiplyTransforms(viewportToTransform(this.editor.viewport), leaf.worldTransform)
    const stroke: Extract<Gesture, { kind: 'erase' }> = {
      kind: 'erase',
      pointerId: event.pointerId,
      leafId: leaf.id,
      layerToScreen,
      screenToLayer: invertTransform(layerToScreen),
      samples: [screen],
      width: asset.width ?? 128,
      height: asset.height ?? 128,
      pixels: null,
      before: null,
      ready: false,
      stampedCount: 0,
      dirty: false,
      finishRequested: false,
      previewCanvas: null,
    }
    this.gesture = stroke
    this.brushCursor = { screen, radius: this.brushSize }
    this.render()
    void this.prepareErase(stroke).catch(() => undefined)
  }

  /**
   * Load the layer's committed mask into the working stroke buffer. Until it is
   * ready the stroke only accumulates pointer samples; once ready, everything
   * (including the pre-load samples) is stamped and the live preview appears.
   */
  private async prepareErase(stroke: Extract<Gesture, { kind: 'erase' }>): Promise<void> {
    if (!this.assets) return
    const raster = this.document.elements[stroke.leafId]
    if (!raster || raster.type !== 'raster') return
    const before = raster.alphaMask ?? null
    let pixels: Uint8Array
    if (before) {
      try {
        const maskBytes = await this.assets.readBytes(before.asset)
        pixels = await maskFromPng(maskBytes, before.width, before.height)
      } catch {
        pixels = new Uint8Array(stroke.width * stroke.height).fill(255)
      }
    } else {
      pixels = new Uint8Array(stroke.width * stroke.height).fill(255)
    }
    // The gesture may already be gone when the pointer was released before the
    // mask finished loading; only a genuine cancel aborts the preparation.
    if (this.gesture !== stroke && !stroke.finishRequested) return
    stroke.pixels = pixels
    stroke.before = before
    stroke.ready = true
    this.stampEraseSamples(stroke)
    this.updateErasePreview(stroke)
    if (stroke.finishRequested) {
      void this.commitErase(stroke).catch(() => undefined)
    } else {
      this.render()
    }
  }

  /** Stamp the erase segments that have not yet been applied into `pixels`. */
  private stampEraseSamples(stroke: Extract<Gesture, { kind: 'erase' }>): void {
    if (!stroke.ready || !stroke.pixels) return
    const { pixels, width, height } = stroke
    const stamp = (point: Point): boolean =>
      stampEraseScreenCircle(pixels, width, height, point, this.brushSize, stroke.layerToScreen, stroke.screenToLayer)
    let changed = false
    if (stroke.stampedCount === 0 && stroke.samples.length > 0) changed = stamp(stroke.samples[0]) || changed
    for (let index = Math.max(1, stroke.stampedCount); index < stroke.samples.length; index += 1) {
      const a = stroke.samples[index - 1], b = stroke.samples[index]
      const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / (this.brushSize * .5)))
      for (let step = 1; step <= steps; step += 1) changed = stamp({ x: a.x + (b.x - a.x) * step / steps, y: a.y + (b.y - a.y) * step / steps }) || changed
    }
    stroke.stampedCount = stroke.samples.length
    if (changed) stroke.dirty = true
  }

  /** Build the live preview canvas at most once per animation frame. */
  private queueErasePreview(stroke: Extract<Gesture, { kind: 'erase' }>): void {
    if (this.erasePreviewQueued) return
    this.erasePreviewQueued = true
    requestAnimationFrame(() => {
      this.erasePreviewQueued = false
      if (!stroke.ready || !stroke.pixels || this.gesture !== stroke) return
      this.updateErasePreview(stroke)
      this.render()
    })
  }

  private updateErasePreview(stroke: Extract<Gesture, { kind: 'erase' }>): void {
    if (!stroke.pixels) return
    try {
      const canvas = grayMaskToCanvas(stroke.pixels, stroke.width, stroke.height)
      stroke.previewCanvas = canvas
      this.erasePreview.set(stroke.leafId, canvas)
    } catch {
      // Preview painting is best-effort; the committed erase still lands on release.
    }
  }

  private finishErase(): void {
    const stroke = this.gesture
    if (!stroke || stroke.kind !== 'erase') return
    this.gesture = null
    this.brushCursor = null
    if (!stroke.ready) {
      // The committed mask is still loading; commit as soon as it is ready.
      stroke.finishRequested = true
      this.render()
      return
    }
    // The live preview stays up until the commit lands so the erase never
    // "flashes back"; commitErase clears it once the real mask is applied.
    void this.commitErase(stroke).catch(() => undefined)
  }

  private async commitErase(stroke: Extract<Gesture, { kind: 'erase' }>): Promise<void> {
    try {
      if (!this.assets || !stroke.ready || !stroke.pixels || !stroke.dirty) return
      const raster = this.document.elements[stroke.leafId]
      if (!raster || raster.type !== 'raster') return
      const { width, height } = stroke
      const before = stroke.before
      const maskAsset = await this.assets.writeRaster({ bytes: await maskToPngBytes(stroke.pixels, width, height), mimeType: 'image/png', width, height, originalName: 'alpha-mask' })
      if (this.document.elements[raster.id] !== raster) return
      const after: AlphaMaskReference = { id: before?.id ?? asAlphaMaskId(`mask-${Date.now().toString(36)}-${elementIdCounter++}`), asset: maskAsset, width, height, revision: (before?.revision ?? 0) + 1 }
      this.applyCommand(makeMaskCommand([{ id: raster.id, before, after }], { [maskAsset.id]: maskAsset }))
    } finally {
      // Only clear the preview if it still belongs to this stroke; a newer
      // stroke on the same layer keeps its own live preview.
      if (this.erasePreview.get(stroke.leafId) === stroke.previewCanvas) {
        this.erasePreview.delete(stroke.leafId)
        this.render()
      }
    }
  }

  async splitSelectedRaster(): Promise<void> {
    const leaf = this.singleSelectedRasterLeaf()
    if (this.splitting || !this.assets || !leaf || leaf.element.type !== 'raster' || !leaf.element.alphaMask) return
    this.splitting = true
    try {
      const source = leaf.element, mask = leaf.element.alphaMask, asset = this.document.assets[source.assetId]
      if (!asset || !mask) return
      const crops = splitRasterPixels(await decodePixels(await this.assets.readBytes(asset), asset.mimeType), await maskFromPng(await this.assets.readBytes(mask.asset), mask.width, mask.height))
      if (crops.length <= 1 || this.document.elements[source.id] !== source) return
      const pieces: SplitPiece[] = [], assets: Record<AssetId, AssetReference> = {}
      for (let index = 0; index < crops.length; index += 1) {
        const crop = crops[index], pieceAsset = await this.assets.writeRaster({ bytes: await encodePng(crop.data, crop.width, crop.height), mimeType: 'image/png', width: crop.width, height: crop.height, originalName: `${source.name} piece ${index + 1}` })
        assets[pieceAsset.id] = pieceAsset
        const id = this.newElementId('raster')
        pieces.push({ id, parentId: leaf.parentId, index: leaf.indexInParent + index, element: { ...source, id, name: `${source.name} · ${index + 1}`, transform: multiplyTransforms(source.transform, translateMatrix(crop.x, crop.y)), assetId: pieceAsset.id, alphaMask: undefined } })
      }
      this.applyCommand(makeSplitCommand({ sourceId: source.id, sourceElement: source, parentId: leaf.parentId, index: leaf.indexInParent, pieces, assets }), pieces.map((piece) => piece.id))
      // Pieces are now independent selectable layers; hand the user straight to
      // the move tool so they can reposition the result without a mode change.
      this.setTool('select')
    } catch { /* Failed raster work never mutates the authoritative document. */ } finally { this.splitting = false }
  }

  /** Insert a native text layer at a world point (or the canvas centre). */
  addTextLayer(point?: Point): void {
    const position = point ?? this.viewportCenter()
    const id = this.newElementId('text')
    const element: TextElement = {
      id,
      type: 'text',
      name: 'Text',
      text: 'Double-click to edit',
      transform: { ...IDENTITY_TRANSFORM, tx: position.x, ty: position.y },
      zIndex: this.document.rootOrder.length,
      visible: true,
      locked: false,
      opacity: 1,
      style: { fontFamily: 'Arial, Helvetica, sans-serif', fontSize: 48, fontWeight: 700, fill: '#111111', align: 'left' },
    }
    this.applyInsert([{ id, element, parentId: null, index: this.document.rootOrder.length }], [id])
  }

  /** Text updates share the same command path as all other layer edits. */
  updateTextElement(id: SceneElementId, patch: Partial<Pick<TextElement, 'text' | 'style' | 'width'>>): void {
    const element = this.document.elements[id]
    if (!element || element.type !== 'text') return
    const before: Partial<Pick<TextElement, 'text' | 'style' | 'width'>> = {}
    if (patch.text !== undefined && patch.text !== element.text) before.text = element.text
    if (patch.style !== undefined && patch.style !== element.style) before.style = element.style
    if (patch.width !== undefined && patch.width !== element.width) before.width = element.width
    if (!Object.keys(before).length) return
    this.applyCommand(makeUpdateCommand([{ id, before, after: patch }]))
  }

  updateElementTransform(id: SceneElementId, patch: { rotation?: number; scale?: number }): void {
    const element = this.document.elements[id]
    if (!element) return
    const base = decomposeTransform(element.transform)
    const rotation = patch.rotation ?? base.rotation
    const scale = patch.scale ?? (Math.abs(base.scaleX) + Math.abs(base.scaleY)) / 2
    const next = {
      a: Math.cos(rotation) * scale,
      b: Math.sin(rotation) * scale,
      c: -Math.sin(rotation) * scale,
      d: Math.cos(rotation) * scale,
      tx: element.transform.tx,
      ty: element.transform.ty,
    }
    if (!this.transformsEqual(element.transform, next)) this.applyCommand(makeTransformCommand([{ id, before: element.transform, after: next }]))
  }

  // --- Local asset intake -------------------------------------------------------

  /** Import files (file picker, drag/drop, clipboard paste) into new raster layers. */
  async importFiles(files: File[], source: 'drop' | 'paste' | 'file-picker'): Promise<void> {
    if (!this.assets) return
    for (const file of files) {
      if (!file.type.startsWith('image/')) continue
      try {
        const asset = await this.assets.import({ file, source })
        this.addRasterForAsset(asset)
      } catch {
        // A single unreadable file never blocks the rest of the batch.
      }
    }
  }

  setViewport(viewport: Viewport): void {
    this.editor = { ...this.editor, viewport }
    this.queueEditorSync()
    this.render()
  }

  // --- Layer operations ---------------------------------------------------------

  /** Set the exact selection, which may include group ids when driven from a panel. */
  selectOnly(ids: SceneElementId[]): void {
    this.setSelection(ids, ids.length ? ids[ids.length - 1] : null)
  }

  renameElement(id: SceneElementId, name: string): void {
    const element = this.document.elements[id]
    if (!element || element.name === name) return
    this.applyCommand(makeUpdateCommand([{ id, before: { name: element.name }, after: { name } }]))
  }

  setElementVisible(id: SceneElementId, visible: boolean): void {
    const element = this.document.elements[id]
    if (!element || element.visible === visible) return
    this.applyCommand(makeUpdateCommand([{ id, before: { visible: element.visible }, after: { visible } }]))
  }

  setElementLocked(id: SceneElementId, locked: boolean): void {
    const element = this.document.elements[id]
    if (!element || element.locked === locked) return
    this.applyCommand(makeUpdateCommand([{ id, before: { locked: element.locked }, after: { locked } }]))
  }

  deleteElements(ids: SceneElementId[]): void {
    const toRemove = new Set<SceneElementId>()
    for (const id of ids) {
      const element = this.document.elements[id]
      if (!element) continue
      if (element.type === 'group') {
        for (const descendant of collectSubtreeIds(this.document, id)) toRemove.add(descendant)
      } else {
        toRemove.add(id)
      }
    }
    const removals: Removal[] = []
    for (const id of toRemove) {
      const parentId = this.elementParentId(id)
      if (parentId === undefined) continue
      const index = this.orderOf(parentId).indexOf(id)
      if (index < 0) continue
      removals.push({ id, element: this.document.elements[id], parentId, index })
    }
    if (!removals.length) return
    this.applyCommand(makeRemoveCommand(removals), [])
  }

  duplicateElements(ids: SceneElementId[], offset = 0): void {
    const filtered = this.topLevelSelection(ids)
    if (!filtered.length) return

    const byParent = new Map<string, { parentId: SceneElementId | null; ids: SceneElementId[] }>()
    for (const id of filtered) {
      const parentId = this.elementParentId(id)
      if (parentId === undefined) continue
      const key = parentId ?? '__root'
      const entry = byParent.get(key) ?? { parentId, ids: [] }
      entry.ids.push(id)
      byParent.set(key, entry)
    }

    const entries: Insertion[] = []
    const newIds: SceneElementId[] = []
    for (const { parentId, ids } of byParent.values()) {
      const order = this.orderOf(parentId)
      const present = ids.filter((id) => order.includes(id))
      if (!present.length) continue
      const lastIndex = Math.max(...present.map((id) => order.indexOf(id)))
      present.forEach((id, position) => {
        const copies = cloneSubtree(this.document, id, parentId, lastIndex + 1 + position, (prefix) => this.newElementId(prefix))
        if (offset) {
          const root = copies[0]
          if (root && root.element.type !== 'group') {
            root.element = { ...root.element, transform: { ...root.element.transform, tx: root.element.transform.tx + offset, ty: root.element.transform.ty + offset } }
          }
        }
        entries.push(...copies)
        newIds.push(...copies.map((copy) => copy.id))
      })
    }
    if (!entries.length) return
    this.applyCommand(makeDuplicateCommand(entries), newIds)
  }

  groupElements(ids: SceneElementId[]): void {
    const filtered = this.topLevelSelection(ids)
    if (filtered.length < 2) return

    const byParent = new Map<string, { parentId: SceneElementId | null; ids: SceneElementId[] }>()
    for (const id of filtered) {
      const parentId = this.elementParentId(id)
      if (parentId === undefined) continue
      const key = parentId ?? '__root'
      const entry = byParent.get(key) ?? { parentId, ids: [] }
      entry.ids.push(id)
      byParent.set(key, entry)
    }

    for (const { parentId, ids } of byParent.values()) {
      const order = this.orderOf(parentId)
      const sorted = ids
        .filter((id) => order.includes(id))
        .sort((a, b) => order.indexOf(a) - order.indexOf(b))
      if (sorted.length < 2) continue
      const groupId = this.newElementId('group')
      const firstIndex = order.indexOf(sorted[0])
      const groupElement: GroupElement = {
        id: groupId,
        type: 'group',
        name: 'Group',
        transform: { ...IDENTITY_TRANSFORM },
        zIndex: Math.min(...sorted.map((id) => this.document.elements[id].zIndex)),
        visible: true,
        locked: false,
        opacity: 1,
        childIds: sorted,
      }
      const children = sorted.map((id) => ({
        id,
        element: this.document.elements[id],
        index: order.indexOf(id),
      }))
      this.applyCommand(makeGroupCommand({ groupId, groupElement, parentId, index: firstIndex, children }), [groupId])
    }
  }

  ungroupElement(id: SceneElementId): void {
    const element = this.document.elements[id]
    if (!element || element.type !== 'group') return
    const parentId = this.elementParentId(id)
    if (parentId === undefined) return
    const order = this.orderOf(parentId)
    const index = order.indexOf(id)
    if (index < 0) return
    const children: UngroupChildRecord[] = element.childIds.map((childId) => {
      const child = this.document.elements[childId]
      return {
        id: childId,
        element: child,
        transform: child.transform,
        newTransform: multiplyTransforms(element.transform, child.transform),
      }
    })
    this.applyCommand(makeUngroupCommand({ groupId: id, groupElement: element, parentId, index, children }), element.childIds)
  }

  bringToFront(ids: SceneElementId[]): void {
    this.applyBring(ids, orderForBringToFront)
  }

  bringForward(ids: SceneElementId[]): void {
    this.applyBring(ids, orderForBringForward)
  }

  bringBackward(ids: SceneElementId[]): void {
    this.applyBring(ids, orderForBringBackward)
  }

  bringToBack(ids: SceneElementId[]): void {
    this.applyBring(ids, orderForBringToBack)
  }

  /** Exact reorder: set a parent's paint order to exactly `orderedIds`. */
  reorder(parentId: SceneElementId | null, orderedIds: SceneElementId[]): void {
    const order = this.orderOf(parentId)
    if (orderedIds.length !== order.length) return
    const ids = new Set(orderedIds)
    if (ids.size !== order.length || !order.every((id) => ids.has(id))) return
    if (this.arraysEqual(order, orderedIds)) return
    this.applyCommand(makeReorderCommand([{ parentId, before: [...order], after: [...orderedIds] }]))
  }

  /** Reorder a layer immediately before another layer in its current parent. */
  reorderBefore(id: SceneElementId, targetId: SceneElementId): void {
    const parentId = this.elementParentId(id)
    if (parentId === undefined || parentId !== this.elementParentId(targetId) || id === targetId) return
    const order = this.orderOf(parentId)
    const next = order.filter((candidate) => candidate !== id)
    const targetIndex = next.indexOf(targetId)
    if (targetIndex < 0) return
    next.splice(targetIndex, 0, id)
    this.reorder(parentId, next)
  }

  // --- Sniper tool -------------------------------------------------------------

  setSniperMode(mode: SniperMode): void {
    if (this.editor.sniper.mode === mode) return
    this.setSniper({ mode, pendingBox: null })
    this.updateCursor()
  }

  setSniperPointLabel(label: SniperPointLabel): void {
    if (this.editor.sniper.pointLabel === label) return
    this.setSniper({ pointLabel: label })
  }

  removeLastSniperPrompt(): void {
    const sniper = this.editor.sniper
    if (sniper.points.length === 0 && !sniper.box) return
    const points = sniper.points.slice()
    if (points.length) {
      points.pop()
      this.setSniper({ points })
    } else {
      this.setSniper({ box: null })
    }
    this.maybeDecodeSniper()
    this.render()
  }

  resetSniperPrompts(): void {
    this.setSniper({ points: [], box: null, pendingBox: null })
    this.maybeDecodeSniper()
    this.render()
  }

  cancelSniper(): void {
    this.sniperAbort?.abort()
    this.sniperAbort = null
    this.sniperPromptSeq += 1
    this.setSniper({
      points: [],
      box: null,
      pendingBox: null,
      error: null,
      mask: { phase: 'idle', error: null, canvas: null, reference: null, width: 0, height: 0, revision: this.editor.sniper.mask.revision + 1 },
    })
    this.render()
  }

  retrySniperEmbedding(): void {
    const target = this.sniperTargetLeaf()
    if (!target) return
    const asset = this.document.assets[target.element.assetId]
    if (!asset) return
    this.setSniper({ error: null })
    void this.ensureSniperEmbedded(asset)
  }

  async extractSniper(): Promise<void> {
    if (this.editor.tool !== 'sniper' || this.editor.sniper.extracting) return
    const target = this.sniperTargetLeaf()
    const mask = this.editor.sniper.mask
    if (!target || !mask.reference || mask.phase !== 'ready') return
    const source = this.document.assets[target.element.assetId]
    if (!source) {
      this.setSniper({ error: 'The source image is missing from local storage.' })
      return
    }
    if (!this.sniper) return

    this.setSniper({ extracting: true, error: null })
    try {
      const { asset, crop } = await this.sniper.extractCutout(source, mask.reference)
      const current = this.sniperTargetLeaf()
      if (!current || current.id !== target.id) {
        this.setSniper({ extracting: false })
        return
      }
      const id = this.newElementId('sniper-cutout')
      const element: RasterElement = {
        id,
        type: 'raster',
        name: `${target.element.name} cutout`,
        // Cutouts land at the root in world space so they are never tied to the
        // source layer's group (or to later moves of the source layer).
        transform: multiplyTransforms(target.worldTransform, translateMatrix(crop.x, crop.y)),
        zIndex: target.element.zIndex + 1,
        visible: true,
        locked: false,
        opacity: 1,
        assetId: asset.id,
      }
      this.applyInsert(
        [{ id, element, parentId: null, index: this.document.rootOrder.length }],
        [id],
        { [asset.id]: asset },
      )
    } catch (error) {
      this.setSniper({ extracting: false, error: error instanceof Error ? error.message : String(error) })
    }
  }

  // --- Internals ---------------------------------------------------------------

  private applyInsert(
    insertions: Array<{ id: SceneElementId; element: SceneElement; parentId: SceneElementId | null; index: number }>,
    newIds: SceneElementId[],
    assets?: Record<AssetId, AssetReference>,
  ): void {
    this.document = this.history.applyCommand(this.document, makeInsertCommand(insertions, assets))
    this.leaves = collectLeaves(this.document)
    this.setSelection(newIds, newIds.length ? newIds[newIds.length - 1] : null)
    this.onDocumentChange(this.document)
    this.render()
  }

  private applyCommand(command: SerializableCommand, selectIds?: SceneElementId[]): void {
    this.document = this.history.applyCommand(this.document, command)
    this.leaves = collectLeaves(this.document)
    if (selectIds !== undefined) {
      this.setSelection(selectIds, selectIds.length ? selectIds[selectIds.length - 1] : null)
    }
    this.onDocumentChange(this.document)
    this.render()
  }

  private sniperTargetLeaf(): (LeafItem & { element: RasterElement }) | null {
    const id = this.editor.sniper.targetElementId
    if (!id) return null
    return this.leaves.find((leaf): leaf is LeafItem & { element: RasterElement } =>
      leaf.id === id && leaf.visible && leaf.element.type === 'raster',
    ) ?? null
  }

  private setSniper(patch: Partial<SniperState>): void {
    this.editor = { ...this.editor, sniper: { ...this.editor.sniper, ...patch } }
    this.queueEditorSync()
    this.render()
  }

  private deactivateSniper(): void {
    this.sniperAbort?.abort()
    this.sniperAbort = null
    this.sniperEmbedding = null
    this.sniperEmbedSeq += 1
    this.sniperPromptSeq += 1
    this.editor = { ...this.editor, sniper: createSniperState() }
  }

  private syncSniperTarget(): void {
    if (this.editor.tool !== 'sniper') return
    const selectedRasters = this.leaves.filter((leaf): leaf is LeafItem & { element: RasterElement } =>
      leaf.element.type === 'raster' && leaf.visible && this.editor.selection.selectedIds.includes(leaf.id),
    )
    const target = selectedRasters.length === 1 ? selectedRasters[0] : null
    if (target?.id === this.editor.sniper.targetElementId) return

    this.sniperAbort?.abort()
    this.sniperAbort = null
    this.sniperEmbedding = null
    this.sniperEmbedSeq += 1
    this.sniperPromptSeq += 1
    const mode = this.editor.sniper.mode
    const pointLabel = this.editor.sniper.pointLabel
    this.editor = { ...this.editor, sniper: { ...createSniperState(), mode, pointLabel, targetElementId: target?.id ?? null } }

    if (target) {
      const asset = this.document.assets[target.element.assetId]
      if (asset) void this.ensureSniperEmbedded(asset)
    }
    this.updateCursor()
    this.render()
  }

  private async ensureSniperEmbedded(asset: AssetReference): Promise<void> {
    if (!this.sniper) return
    const token = ++this.sniperEmbedSeq
    try {
      const embedding = await this.sniper.embed(asset)
      if (token !== this.sniperEmbedSeq || this.editor.tool !== 'sniper') return
      const target = this.sniperTargetLeaf()
      if (!target || target.element.assetId !== asset.id) return
      this.sniperEmbedding = embedding
      this.setSniper({ error: null })
      this.maybeDecodeSniper()
    } catch (error) {
      if (token !== this.sniperEmbedSeq || this.editor.tool !== 'sniper') return
      this.setSniper({ error: error instanceof Error ? error.message : String(error) })
    }
  }

  private sniperPrompt(): SegmentationPrompt | null {
    const target = this.sniperTargetLeaf()
    if (!target) return null
    const inverse = invertTransform(target.worldTransform)
    const points = this.editor.sniper.points.map((point) => {
      const local = applyTransform(inverse, point)
      return { x: local.x, y: local.y, label: point.label }
    })
    const prompt: SegmentationPrompt = { points }
    const box = this.editor.sniper.box
    if (box) {
      const a = applyTransform(inverse, { x: box.x, y: box.y })
      const b = applyTransform(inverse, { x: box.x + box.width, y: box.y + box.height })
      prompt.boxes = [{
        x: Math.min(a.x, b.x),
        y: Math.min(a.y, b.y),
        width: Math.abs(a.x - b.x),
        height: Math.abs(a.y - b.y),
      }]
    }
    return prompt
  }

  private maybeDecodeSniper(): void {
    const prompt = this.sniperPrompt()
    if (!prompt || (prompt.points.length === 0 && (!prompt.boxes || prompt.boxes.length === 0))) {
      this.clearSniperMask()
      return
    }
    if (!this.sniperEmbedding) return
    void this.decodeSniperPrompt()
  }

  private clearSniperMask(): void {
    this.sniperAbort?.abort()
    this.sniperAbort = null
    this.sniperPromptSeq += 1
    if (this.editor.sniper.mask.phase !== 'idle' || this.editor.sniper.mask.canvas !== null || this.editor.sniper.mask.reference !== null) {
      this.setSniper({ mask: { phase: 'idle', error: null, canvas: null, reference: null, width: 0, height: 0, revision: this.editor.sniper.mask.revision + 1 } })
    }
  }

  private async decodeSniperPrompt(): Promise<void> {
    if (!this.sniper) return
    const embedding = this.sniperEmbedding
    const prompt = this.sniperPrompt()
    if (!embedding || !prompt || (prompt.points.length === 0 && (!prompt.boxes || prompt.boxes.length === 0))) return

    const sequence = ++this.sniperPromptSeq
    this.sniperAbort?.abort()
    this.sniperAbort = new AbortController()
    const signal = this.sniperAbort.signal
    this.setSniper({ mask: { ...this.editor.sniper.mask, phase: 'decoding', error: null } })

    try {
      const mask = await this.sniper.decode(embedding, prompt, signal)
      if (sequence !== this.sniperPromptSeq || signal.aborted) return
      const blob = this.sniper.resolveMask(mask)
      if (!blob) throw new Error('The decoded mask is no longer available; decode again.')
      const bytes = new Uint8Array(await blob.arrayBuffer())
      if (sequence !== this.sniperPromptSeq || signal.aborted) return
      const canvas = alphaBytesToCanvas(bytes, mask.width, mask.height)
      this.setSniper({
        mask: {
          phase: 'ready',
          error: null,
          canvas,
          reference: mask,
          width: mask.width,
          height: mask.height,
          revision: this.editor.sniper.mask.revision + 1,
        },
      })
    } catch (error) {
      if (sequence !== this.sniperPromptSeq || signal.aborted) return
      const message = error instanceof Error ? error.message : String(error)
      if (/embed|expired|no longer available/i.test(message)) {
        // The worker evicted the embedding (LRU) or the asset re-hashed; re-embed and retry.
        this.setSniper({ mask: { ...this.editor.sniper.mask, phase: 'idle', error: null, canvas: null, reference: null } })
        const target = this.sniperTargetLeaf()
        const asset = target ? this.document.assets[target.element.assetId] : undefined
        if (asset) void this.ensureSniperEmbedded(asset)
        return
      }
      this.setSniper({ mask: { ...this.editor.sniper.mask, phase: 'error', error: message } })
    }
  }

  private placeSniperPoint(world: Point, label: SniperPointLabel): void {
    const point = { id: `sp-${(this.sniperPointCounter += 1)}`, x: world.x, y: world.y, label }
    this.setSniper({ points: [...this.editor.sniper.points, point] })
    this.maybeDecodeSniper()
    this.render()
  }

  private removeSniperPoint(id: string): void {
    const points = this.editor.sniper.points.filter((point) => point.id !== id)
    if (points.length === this.editor.sniper.points.length) return
    this.setSniper({ points })
    this.maybeDecodeSniper()
    this.render()
  }

  private addRasterForAsset(asset: AssetReference): void {
    const width = asset.width ?? 128
    const height = asset.height ?? 128
    const center = this.viewportCenter()
    const id = this.newElementId('raster')
    const element: RasterElement = {
      id,
      type: 'raster',
      name: asset.originalName ?? 'Image',
      transform: { a: 1, b: 0, c: 0, d: 1, tx: center.x - width / 2, ty: center.y - height / 2 },
      zIndex: this.document.rootOrder.length,
      visible: true,
      locked: false,
      opacity: 1,
      assetId: asset.id,
    }
    this.applyInsert([{ id, element, parentId: null, index: this.document.rootOrder.length }], [id], { [asset.id]: asset })
  }

  private viewportCenter(): Point {
    const width = this.host.clientWidth
    const height = this.host.clientHeight
    return screenToWorldPoint(this.editor.viewport, { x: width / 2, y: height / 2 })
  }

  /** Parent of any element id (leaf or group), or `undefined` if orphaned. */
  private elementParentId(id: SceneElementId): SceneElementId | null | undefined {
    if (this.document.rootOrder.includes(id)) return null
    for (const element of Object.values(this.document.elements)) {
      if (element.type === 'group' && element.childIds.includes(id)) return element.id
    }
    return undefined
  }

  private orderOf(parentId: SceneElementId | null): SceneElementId[] {
    if (parentId === null) return this.document.rootOrder
    const parent = this.document.elements[parentId]
    return parent && parent.type === 'group' ? parent.childIds : []
  }

  /** Drop ids that are descendants of another selected id so a subtree is never duplicated. */
  private topLevelSelection(ids: SceneElementId[]): SceneElementId[] {
    const set = new Set(ids)
    return ids.filter((id) => {
      let parent = this.elementParentId(id)
      while (parent !== undefined && parent !== null) {
        if (set.has(parent)) return false
        parent = this.elementParentId(parent)
      }
      return this.document.elements[id] !== undefined
    })
  }

  private applyBring(
    ids: SceneElementId[],
    reorderFn: (order: SceneElementId[], selected: SceneElementId[]) => SceneElementId[],
  ): void {
    const byParent = new Map<string, { parentId: SceneElementId | null; ids: SceneElementId[] }>()
    for (const id of this.topLevelSelection(ids)) {
      const parentId = this.elementParentId(id)
      if (parentId === undefined) continue
      const key = parentId ?? '__root'
      const entry = byParent.get(key) ?? { parentId, ids: [] }
      entry.ids.push(id)
      byParent.set(key, entry)
    }

    const changes: ReorderChange[] = []
    for (const { parentId, ids } of byParent.values()) {
      const order = this.orderOf(parentId)
      const present = ids.filter((id) => order.includes(id))
      if (!present.length) continue
      const after = reorderFn(order, present)
      if (this.arraysEqual(order, after)) continue
      changes.push({ parentId, before: [...order], after })
    }
    if (!changes.length) return
    this.applyCommand(makeReorderCommand(changes))
  }

  private arraysEqual(a: readonly SceneElementId[], b: readonly SceneElementId[]): boolean {
    return a.length === b.length && a.every((id, index) => id === b[index])
  }

  private imageFilesFromClipboard(data: DataTransfer | null): File[] {
    if (!data) return []
    const files: File[] = []
    const seen = new Set<File>()
    for (const item of Array.from(data.items)) {
      if (item.kind !== 'file') continue
      const file = item.getAsFile()
      if (file && file.type.startsWith('image/') && !seen.has(file)) {
        seen.add(file)
        files.push(file)
      }
    }
    for (const file of Array.from(data.files)) {
      if (file.type.startsWith('image/') && !seen.has(file)) {
        seen.add(file)
        files.push(file)
      }
    }
    return files
  }

  private beginPan(event: PointerEvent, options?: { deselectOnTap?: boolean }): void {
    const screen = this.screenPoint(event)
    this.gesture = {
      kind: 'pan',
      pointerId: event.pointerId,
      startX: screen.x,
      startY: screen.y,
      lastX: screen.x,
      lastY: screen.y,
      deselectOnTap: options?.deselectOnTap,
    }
    this.updateCursor()
  }

  private beginPrimaryGesture(event: PointerEvent): void {
    const screen = this.screenPoint(event)

    // Space always pans, regardless of the active tool.
    if (this.spaceDown) {
      this.beginPan(event)
      return
    }

    if (this.editor.tool === 'eraser') {
      this.beginErase(event)
      return
    }

    const world = screenToWorldPoint(this.editor.viewport, screen)
    if (this.editor.tool === 'text') {
      this.addTextLayer(world)
      return
    }
    if (this.editor.tool === 'sniper') {
      this.beginSniperGesture(event, world)
      return
    }

    // The select tool is the single move / resize / pan tool.
    const selected = this.selectedLeaves()
    const box = selected.length ? computeSelectionBox(selected, this.document, this.measurer) : null

    // Resize / rotate handles take priority — they are the small, precise targets.
    if (box) {
      const hit = hitTestHandle(box, this.editor.viewport, screen)
      if (hit) {
        this.beginHandleGesture(event, hit, box, selected, world)
        return
      }
    }

    // Hit a layer body (plus a generous grab padding) → select and reposition it.
    const grabPadding = ELEMENT_GRAB_PADDING / this.editor.viewport.zoom
    const hitLeaf = hitTestElement(this.leaves, world, this.document, this.measurer, grabPadding)
    if (hitLeaf) {
      if (event.shiftKey) {
        this.toggleSelection(hitLeaf.id)
        return
      }
      const alreadySelected = selected.some((leaf) => leaf.id === hitLeaf.id)
      if (!alreadySelected) {
        this.setSelection([hitLeaf.id], hitLeaf.id)
      } else {
        this.setSelection(this.editor.selection.selectedIds, hitLeaf.id)
      }
      const startLeaves = this.selectedLeaves()
      if (startLeaves.length) this.gesture = { kind: 'drag', pointerId: event.pointerId, startWorld: world, startLeaves }
      this.updateCursor()
      return
    }

    // Inside the existing selection box → grab the whole selection and move it,
    // so repositioning never needs pixel-perfect aim at the layer body. Locked
    // layers stay put, so the box only grabs when every selected layer moves.
    if (box && !event.shiftKey && this.editor.selection.selectedIds.length && selected.every((leaf) => !leaf.locked)) {
      if (hitTestSelectionBox(box, this.editor.viewport, screen)) {
        const startLeaves = this.selectedLeaves()
        if (startLeaves.length) {
          this.gesture = { kind: 'drag', pointerId: event.pointerId, startWorld: world, startLeaves }
          this.updateCursor()
          return
        }
      }
    }

    // Empty space: Shift+drag keeps marquee selection; a plain drag pans the
    // canvas. A plain tap still clears the selection.
    if (event.shiftKey) {
      this.gesture = { kind: 'marquee', pointerId: event.pointerId, startWorld: world, additive: true }
      this.editor = { ...this.editor, selection: { ...this.editor.selection, marquee: { origin: world, current: world } } }
      this.render()
      return
    }

    this.beginPan(event, { deselectOnTap: true })
  }

  private beginSniperGesture(event: PointerEvent, world: Point): void {
    if (!this.sniperTargetLeaf()) {
      // The tool needs exactly one raster target; a click on a raster selects it.
      const hit = hitTestElement(this.leaves, world, this.document, this.measurer)
      if (hit && hit.element.type === 'raster') this.setSelection([hit.id], hit.id)
      return
    }

    if (this.editor.sniper.mode === 'box') {
      this.setSniper({ pendingBox: { origin: world, current: world } })
      this.gesture = { kind: 'sniper-box', pointerId: event.pointerId, startWorld: world }
      this.updateCursor()
      this.render()
      return
    }

    const label: SniperPointLabel = event.shiftKey || event.altKey ? 'background' : this.editor.sniper.pointLabel
    const screen = this.screenPoint(event)
    const existing = this.editor.sniper.points.find((point) => {
      const pointScreen = worldToScreenPoint(this.editor.viewport, point)
      return distance(pointScreen, screen) <= SNIPER_POINT_HIT_RADIUS_PX
    })
    if (existing) {
      this.removeSniperPoint(existing.id)
      return
    }
    this.placeSniperPoint(world, label)
  }

  private beginHandleGesture(
    event: PointerEvent,
    hit: HandleHit,
    box: NonNullable<ReturnType<typeof computeSelectionBox>>,
    selected: LeafItem[],
    world: Point,
  ): void {
    if (hit.kind === 'rotate') {
      this.gesture = {
        kind: 'rotate',
        pointerId: event.pointerId,
        center: box.center,
        startAngle: angleBetween(box.center, world),
        startLeaves: selected,
      }
      return
    }

    if (box.single && box.elementId && selected.length === 1) {
      const base = decomposeTransform(selected[0].worldTransform)
      this.gesture = {
        kind: 'scale-single',
        pointerId: event.pointerId,
        startWorld: world,
        startLeaves: selected,
        anchorWorld: hit.anchorWorld ?? world,
        handleLocal: hit.handleLocal ?? { x: 0, y: 0 },
        anchorLocal: hit.anchorLocal ?? { x: 0, y: 0 },
        rotation: base.rotation,
        scaleX: base.scaleX,
        scaleY: base.scaleY,
        elementId: box.elementId,
      }
      return
    }

    const axisX = hit.kind === 'nw' || hit.kind === 'ne' || hit.kind === 'se' || hit.kind === 'sw' || hit.kind === 'e' || hit.kind === 'w'
    const axisY = hit.kind === 'nw' || hit.kind === 'ne' || hit.kind === 'se' || hit.kind === 'sw' || hit.kind === 'n' || hit.kind === 's'
    this.gesture = {
      kind: 'scale-multi',
      pointerId: event.pointerId,
      startWorld: world,
      startLeaves: selected,
      anchorWorld: hit.anchorWorld ?? world,
      axisX,
      axisY,
    }
  }

  private beginPinch(): void {
    this.cancelGesture()
    const pointers = this.touchPointers()
    if (pointers.length < 2) return
    const [a, b] = pointers
    const centroid = { x: (a.screen.x + b.screen.x) / 2, y: (a.screen.y + b.screen.y) / 2 }
    const screenDistance = Math.max(distance(a.screen, b.screen), 1)
    this.gesture = {
      kind: 'pinch',
      startCentroidScreen: centroid,
      startDistanceScreen: screenDistance,
      startZoom: this.editor.viewport.zoom,
      startPan: { ...this.editor.viewport.pan },
      startWorldAnchor: screenToWorldPoint(this.editor.viewport, centroid),
    }
  }

  private updatePinch(): void {
    const gesture = this.gesture
    if (!gesture || gesture.kind !== 'pinch') return
    const pointers = this.touchPointers()
    if (pointers.length < 2) return
    const [a, b] = pointers
    const centroid = { x: (a.screen.x + b.screen.x) / 2, y: (a.screen.y + b.screen.y) / 2 }
    const screenDistance = Math.max(distance(a.screen, b.screen), 1)
    const zoom = clampZoom(gesture.startZoom * (screenDistance / gesture.startDistanceScreen))
    const anchor = gesture.startWorldAnchor
    const pan = {
      x: centroid.x - anchor.x * zoom,
      y: centroid.y - anchor.y * zoom,
    }
    this.editor = { ...this.editor, viewport: { zoom, pan } }
    this.queueEditorSync()
    this.render()
  }

  private finishGesture(): void {
    this.gesture = null
    this.updateCursor()
    this.queueEditorSync()
    this.render()
  }

  private finishMarquee(world: Point): void {
    const gesture = this.gesture
    if (!gesture || gesture.kind !== 'marquee') return
    const hits = selectLeavesInRect(this.leaves, marqueeRect(gesture.startWorld, world), this.document, this.measurer)
    const ids = hits.map((leaf) => leaf.id)
    if (gesture.additive) {
      const merged = [...this.editor.selection.selectedIds]
      for (const id of ids) if (!merged.includes(id)) merged.push(id)
      this.setSelection(merged, merged.length ? merged[merged.length - 1] : null)
    } else {
      this.setSelection(ids, ids.length ? ids[ids.length - 1] : null)
    }
    this.gesture = null
    this.render()
  }

  private finishSniperBox(world: Point): void {
    const gesture = this.gesture
    if (!gesture || gesture.kind !== 'sniper-box') return
    this.gesture = null
    const start = gesture.startWorld
    const width = Math.abs(world.x - start.x)
    const height = Math.abs(world.y - start.y)
    this.setSniper({ pendingBox: null })
    if (width < SNIPER_BOX_MIN_SIZE && height < SNIPER_BOX_MIN_SIZE) {
      this.updateCursor()
      this.render()
      return
    }
    this.setSniper({ box: { x: Math.min(start.x, world.x), y: Math.min(start.y, world.y), width, height } })
    this.maybeDecodeSniper()
    this.updateCursor()
    this.render()
  }

  private finishTransform(): void {
    const gesture = this.gesture
    if (!gesture || (gesture.kind !== 'drag' && gesture.kind !== 'scale-single' && gesture.kind !== 'scale-multi' && gesture.kind !== 'rotate')) return

    const changes: TransformChange[] = []
    for (const leaf of gesture.startLeaves) {
      const finalWorld = this.overrides.get(leaf.id) ?? leaf.worldTransform
      changes.push({
        id: leaf.id,
        before: leaf.element.transform,
        after: this.worldToLocal(leaf.parentWorldTransform, finalWorld),
      })
    }

    const meaningful = changes.some((change) => !this.transformsEqual(change.before, change.after))
    if (meaningful) {
      this.document = this.history.applyCommand(this.document, makeTransformCommand(changes))
      this.leaves = collectLeaves(this.document)
      this.onDocumentChange(this.document)
    }

    this.overrides.clear()
    this.gesture = null
    this.updateCursor()
    this.render()
  }

  private cancelGesture(): void {
    if (this.gesture?.kind === 'marquee') {
      this.editor = { ...this.editor, selection: { ...this.editor.selection, marquee: undefined } }
    }
    if (this.gesture?.kind === 'sniper-box') {
      this.setSniper({ pendingBox: null })
    }
    if (this.gesture?.kind === 'erase') {
      this.brushCursor = null
      this.erasePreview.clear()
    }
    this.overrides.clear()
    this.gesture = null
    this.updateCursor()
    this.render()
  }

  private panBy(dx: number, dy: number): void {
    const pan = this.editor.viewport.pan
    this.editor = { ...this.editor, viewport: { ...this.editor.viewport, pan: { x: pan.x + dx, y: pan.y + dy } } }
    this.queueEditorSync()
    this.render()
  }

  private zoomAt(screen: Point, factor: number): void {
    const viewport = this.editor.viewport
    const world = screenToWorldPoint(viewport, screen)
    const zoom = clampZoom(viewport.zoom * factor)
    const pan = { x: screen.x - world.x * zoom, y: screen.y - world.y * zoom }
    this.editor = { ...this.editor, viewport: { zoom, pan } }
    this.queueEditorSync()
    this.render()
  }

  private setSelection(ids: SceneElementId[], activeId: SceneElementId | null): void {
    this.editor = { ...this.editor, selection: { selectedIds: ids, activeId } }
    if (this.editor.tool === 'sniper') this.syncSniperTarget()
    this.queueEditorSync()
    this.render()
  }

  private toggleSelection(id: SceneElementId): void {
    const ids = this.editor.selection.selectedIds
    if (ids.includes(id)) {
      const next = ids.filter((existing) => existing !== id)
      this.setSelection(next, next.length ? next[next.length - 1] : null)
    } else {
      this.setSelection([...ids, id], id)
    }
  }

  private selectedLeaves(): LeafItem[] {
    return resolveLeaves(this.document, this.editor.selection.selectedIds)
  }

  private hasNativeTextSelection(): boolean {
    const selection = window.getSelection()
    return Boolean(selection && !selection.isCollapsed && selection.toString())
  }

  private serializeSelection(): string | null {
    const selected = this.selectedLeaves()
    if (selected.length === 0) return null
    const elements = selected.map((leaf) => ({ ...leaf.element, transform: leaf.worldTransform }))
    return JSON.stringify({ kind: 'meme.boy/clipboard', version: 1, elements })
  }

  private pasteText(text: string): boolean {
    let parsed: { kind?: string; elements?: SceneElement[] } | null = null
    try {
      parsed = JSON.parse(text)
    } catch {
      return false
    }
    if (parsed?.kind !== 'meme.boy/clipboard' || !Array.isArray(parsed.elements)) return false
    const insertions = (parsed.elements as SceneElement[]).map((element, index) => {
      const id = this.newElementId('paste')
      const cloned = {
        ...element,
        id,
        transform: { ...element.transform, tx: element.transform.tx + 24, ty: element.transform.ty + 24 },
      } as SceneElement
      return { id, element: cloned, parentId: null as SceneElementId | null, index: this.document.rootOrder.length + index }
    })
    this.applyInsert(insertions, insertions.map((insertion) => insertion.id))
    return true
  }

  private worldToLocal(parentWorld: AffineTransform, world: AffineTransform): AffineTransform {
    return multiplyTransforms(invertTransform(parentWorld), world)
  }

  private transformsEqual(a: AffineTransform, b: AffineTransform): boolean {
    return (
      Math.abs(a.a - b.a) < DRAG_COMMIT_EPSILON &&
      Math.abs(a.b - b.b) < DRAG_COMMIT_EPSILON &&
      Math.abs(a.c - b.c) < DRAG_COMMIT_EPSILON &&
      Math.abs(a.d - b.d) < DRAG_COMMIT_EPSILON &&
      Math.abs(a.tx - b.tx) < DRAG_COMMIT_EPSILON &&
      Math.abs(a.ty - b.ty) < DRAG_COMMIT_EPSILON
    )
  }

  private recordPointer(event: PointerEvent): void {
    const screen = this.screenPoint(event)
    const world = screenToWorldPoint(this.editor.viewport, screen)
    this.pointers.set(event.pointerId, { id: event.pointerId, pointerType: event.pointerType, screen, world })
  }

  private touchPointers(): PointerRecord[] {
    return [...this.pointers.values()].filter((pointer) => pointer.pointerType === 'touch')
  }

  private screenPoint(event: PointerEvent | WheelEvent | MouseEvent): Point {
    const rect = this.host.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }

  private capture(event: PointerEvent): void {
    try {
      this.host.setPointerCapture(event.pointerId)
    } catch {
      // Capture can be rejected if the pointer is already released.
    }
  }

  private releaseCapture(event: PointerEvent): void {
    try {
      if (this.host.hasPointerCapture(event.pointerId)) this.host.releasePointerCapture(event.pointerId)
    } catch {
      // Ignore release failures during teardown.
    }
  }

  private newElementId(prefix: string): SceneElementId {
    return asSceneElementId(`${prefix}-${Date.now().toString(36)}-${(elementIdCounter++).toString(36)}`)
  }

  private updateCursor(): void {
    let cursor = 'default'
    if (this.spaceDown) cursor = 'grab'
    if (this.gesture?.kind === 'pan') cursor = 'grabbing'
    if ((this.editor.tool === 'sniper' || this.editor.tool === 'eraser') && !this.spaceDown && this.gesture?.kind !== 'pan') cursor = 'crosshair'
    this.host.style.cursor = cursor
  }

  private queueEditorSync(): void {
    if (this.editorSyncQueued) return
    this.editorSyncQueued = true
    requestAnimationFrame(() => {
      this.editorSyncQueued = false
      this.onEditorChange(this.editor)
    })
  }

  get state(): EditorState {
    return this.editor
  }

  get selection(): SelectionState {
    return this.editor.selection
  }

  get viewport(): Viewport {
    return this.editor.viewport
  }

  get canUndo(): boolean {
    return this.history.canUndo
  }

  get canRedo(): boolean {
    return this.history.canRedo
  }
}
