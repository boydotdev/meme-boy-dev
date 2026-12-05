// The site is served under a strict CSP with no 'unsafe-eval'. Pixi's default
// shader/uniform sync generators build functions with new Function(), which that
// policy blocks, so the renderer would refuse to initialize. This side-effect
// import swaps those generators for the eval-free polyfills. It must stay in this
// module — the sole Pixi boundary — so it is always evaluated before Application.
import 'pixi.js/unsafe-eval'
import { Application, Container, Graphics, Matrix, Sprite, Texture } from 'pixi.js'
import type { AffineTransform, RasterElement, SceneDocument, SceneElementId, SceneElement } from '../scene/contracts'
import { collectLeaves, type LeafItem } from '../scene/traversal'
import { sharedTextMeasurer } from '../scene/measure'
import { computeScaleHandles, computeSelectionBox, HANDLE_DRAW_HALF, leafWorldBounds, rotateHandleWorld, ROTATE_HANDLE_RADIUS } from '../interaction/geometry'
import {
  applyTransform,
  multiplyTransforms,
  screenToWorldPoint,
  viewportToTransform,
  worldRectToScreen,
  worldToScreenPoint,
  type Viewport,
} from '../geometry/transforms'
import { buildRasterContent, buildTextContent, type RasterUrlResolver } from './adapters'
import type { RenderState, SceneRenderer } from './contracts'

const GRID_COLOR = 0x2c2c30
const GRID_TARGET_STEP_PX = 48
const SELECTION_COLOR = 0x4f8cff
const SNIPER_FOREGROUND_COLOR = 0x34e0a1
const SNIPER_BACKGROUND_COLOR = 0xff5f6b
const SNIPER_BOX_COLOR = 0x34e0a1
const SNIPER_MASK_ALPHA = 0.45

interface ElementView {
  container: Container
  signature: string
  /** Swaps the raster's mask texture for a live erase preview (no-op for non-rasters). */
  setMaskTexture: (texture: Texture | null) => void
  /** The last live-preview canvas applied, so texture swaps only happen on change. */
  lastPreview: HTMLCanvasElement | null
  /** The texture currently applied for the live preview; owned by this view. */
  liveTexture: Texture | null
}

function niceGridStep(zoom: number): number {
  const raw = GRID_TARGET_STEP_PX / zoom
  const power = Math.pow(10, Math.floor(Math.log10(raw)))
  const normalized = raw / power
  const nice = normalized < 1.5 ? 1 : normalized < 3.5 ? 2 : normalized < 7.5 ? 5 : 10
  return nice * power
}

export class PixiSceneRenderer implements SceneRenderer {
  private app: Application | null = null
  private gridLayer: Container | null = null
  private worldLayer: Container | null = null
  private sniperMaskLayer: Container | null = null
  private overlayLayer: Container | null = null
  private gridGfx: Graphics | null = null
  private overlayGfx: Graphics | null = null
  private views = new Map<SceneElementId, ElementView>()
  private sniperMaskSprite: Sprite | null = null
  private sniperMaskTexture: Texture | null = null
  private sniperMaskSource: HTMLCanvasElement | null = null
  private readonly resolveAssetUrl?: RasterUrlResolver

  constructor(resolveAssetUrl?: RasterUrlResolver) {
    this.resolveAssetUrl = resolveAssetUrl
  }

  async mount(host: HTMLElement): Promise<void> {
    const app = new Application()
    await app.init({
      backgroundAlpha: 0,
      resizeTo: host,
      antialias: true,
      resolution: Math.max(1, window.devicePixelRatio || 1),
      autoDensity: true,
    })

    this.gridLayer = new Container()
    this.worldLayer = new Container()
    this.sniperMaskLayer = new Container()
    this.overlayLayer = new Container()
    this.gridGfx = new Graphics()
    this.overlayGfx = new Graphics()

    this.gridLayer.addChild(this.gridGfx)
    this.overlayLayer.addChild(this.overlayGfx)
    app.stage.addChild(this.gridLayer, this.worldLayer, this.sniperMaskLayer, this.overlayLayer)

    this.worldLayer.sortableChildren = true
    this.app = app
    host.appendChild(app.canvas)
  }

  render(document: SceneDocument, state: RenderState, overrides?: ReadonlyMap<SceneElementId, AffineTransform>): void {
    if (!this.app) return
    const leaves = overrides && overrides.size
      ? collectLeaves(document).map((leaf) => overrides.has(leaf.id) ? { ...leaf, worldTransform: overrides.get(leaf.id)! } : leaf)
      : collectLeaves(document)
    this.renderGrid(document, state.viewport)
    this.renderElements(document, state.viewport, leaves, state.erasePreview)
    this.renderSniperMask(state, leaves)
    this.renderOverlay(document, state, leaves)
    this.renderSniperPrompts(state)
  }

  resize(width: number, height: number): void {
    this.app?.renderer.resize(width, height)
  }

  destroy(): void {
    for (const view of this.views.values()) view.container.destroy({ children: true })
    this.views.clear()
    this.sniperMaskSprite?.destroy({ children: true })
    this.sniperMaskSprite = null
    this.sniperMaskTexture?.destroy(true)
    this.sniperMaskTexture = null
    this.sniperMaskSource = null
    this.gridGfx = null
    this.overlayGfx = null
    this.gridLayer = null
    this.worldLayer = null
    this.sniperMaskLayer = null
    this.overlayLayer = null
    this.app?.destroy(true, { children: true })
    this.app = null
  }

  private renderGrid(document: SceneDocument, viewport: Viewport): void {
    const app = this.app
    const gfx = this.gridGfx
    if (!app || !gfx) return
    gfx.clear()

    const width = app.screen.width
    const height = app.screen.height
    const step = niceGridStep(viewport.zoom)
    const topLeft = screenToWorldPoint(viewport, { x: 0, y: 0 })
    const bottomRight = screenToWorldPoint(viewport, { x: width, y: height })

    const startX = Math.floor(topLeft.x / step)
    const endX = Math.ceil(bottomRight.x / step)
    const startY = Math.floor(topLeft.y / step)
    const endY = Math.ceil(bottomRight.y / step)

    // Compute the first line's screen position, then step in screen space so
    // that huge world coordinates never accumulate float error.
    const baseX = startX * step * viewport.zoom + viewport.pan.x
    const baseY = startY * step * viewport.zoom + viewport.pan.y
    const screenStep = step * viewport.zoom

    for (let i = startX; i <= endX; i++) {
      const sx = baseX + (i - startX) * screenStep
      gfx.moveTo(sx, 0).lineTo(sx, height)
    }
    for (let j = startY; j <= endY; j++) {
      const sy = baseY + (j - startY) * screenStep
      gfx.moveTo(0, sy).lineTo(width, sy)
    }
    gfx.stroke({ color: GRID_COLOR, width: 1, alpha: 0.7 })

    const canvasRect = worldRectToScreen(viewport, { x: 0, y: 0, width: document.size.width, height: document.size.height })
    gfx.beginPath()
    if (document.background.transparent) {
      gfx.rect(canvasRect.x, canvasRect.y, canvasRect.width, canvasRect.height).stroke({ color: 0x55555c, width: 1 })
    } else {
      gfx.rect(canvasRect.x, canvasRect.y, canvasRect.width, canvasRect.height).fill({ color: document.background.color })
    }
  }

  private renderElements(
    document: SceneDocument,
    viewport: Viewport,
    leaves: LeafItem[],
    erasePreview?: ReadonlyMap<SceneElementId, HTMLCanvasElement> | null,
  ): void {
    const worldLayer = this.worldLayer
    if (!worldLayer) return

    const seen = new Set<SceneElementId>()
    const screenBase = viewportToTransform(viewport)

    leaves.forEach((leaf, index) => {
      // Invisible leaves (or leaves under a hidden group) are not drawn; their
      // view is dropped by the cleanup loop below and rebuilt if they reappear.
      if (!leaf.visible) return
      seen.add(leaf.id)
      const signature = this.signature(leaf.element, document)
      let view = this.views.get(leaf.id)
      if (!view || view.signature !== signature) {
        if (view) this.destroyView(view)
        const built = this.buildContainer(leaf.element, document)
        view = { container: built.container, signature, setMaskTexture: built.setMaskTexture, lastPreview: null, liveTexture: null }
        this.views.set(leaf.id, view)
        worldLayer.addChild(view.container)
      }
      view.container.zIndex = index
      view.container.alpha = leaf.element.opacity
      const screen = multiplyTransforms(screenBase, leaf.worldTransform)
      view.container.setFromMatrix(new Matrix(screen.a, screen.b, screen.c, screen.d, screen.tx, screen.ty))

      const preview = erasePreview?.get(leaf.id) ?? null
      if (preview !== view.lastPreview) {
        const previous = view.liveTexture
        view.lastPreview = preview
        view.liveTexture = preview ? Texture.from(preview) : null
        view.setMaskTexture(view.liveTexture)
        if (previous) previous.destroy(true)
      }
    })

    for (const [id, view] of this.views) {
      if (!seen.has(id)) {
        this.destroyView(view)
        this.views.delete(id)
      }
    }
  }

  private destroyView(view: ElementView): void {
    view.setMaskTexture(null)
    view.container.destroy({ children: true })
    if (view.liveTexture) {
      view.liveTexture.destroy(true)
      view.liveTexture = null
    }
    view.lastPreview = null
  }

  private buildContainer(element: SceneElement, document: SceneDocument): { container: Container; setMaskTexture: (texture: Texture | null) => void } {
    const container = new Container()
    if (element.type === 'text') {
      container.addChild(buildTextContent(element))
      return { container, setMaskTexture: () => undefined }
    }
    if (element.type === 'raster') {
      return buildRasterContent(element, document.assets[element.assetId], this.resolveAssetUrl, element.alphaMask)
    }
    container.addChild(new Graphics().rect(0, 0, 16, 16).fill({ color: 0x666666 }))
    return { container, setMaskTexture: () => undefined }
  }

  private signature(element: SceneElement, document: SceneDocument): string {
    if (element.type === 'text') {
      return `t|${element.text}|${JSON.stringify(element.style)}|${element.width ?? ''}|${element.opacity}|${element.visible}`
    }
    if (element.type === 'raster') {
      const asset = document.assets[element.assetId]
      const mask = element.alphaMask
      const maskSignature = mask ? `|${mask.id}:${mask.revision}:${mask.asset?.locator ?? ''}` : '|'
      return `r|${element.assetId}|${asset?.locator ?? ''}|${asset?.width ?? ''}|${asset?.height ?? ''}|${element.opacity}|${element.visible}${maskSignature}`
    }
    return `g|${element.childIds.join(',')}`
  }

  private renderOverlay(document: SceneDocument, state: RenderState, leaves: LeafItem[]): void {
    const gfx = this.overlayGfx
    if (!gfx) return
    gfx.clear()
    const viewport = state.viewport
    const selection = state.selection

    if (state.brush) {
      const brush = state.brush
      gfx.beginPath()
      gfx.circle(brush.screen.x, brush.screen.y, brush.radius)
        .fill({ color: 0xffffff, alpha: 0.08 })
        .stroke({ color: 0xffffff, width: 1.5, alpha: 0.9 })
    }

    if (selection.marquee) {
      const rect = worldRectToScreen(viewport, {
        x: Math.min(selection.marquee.origin.x, selection.marquee.current.x),
        y: Math.min(selection.marquee.origin.y, selection.marquee.current.y),
        width: Math.abs(selection.marquee.current.x - selection.marquee.origin.x),
        height: Math.abs(selection.marquee.current.y - selection.marquee.origin.y),
      })
      gfx.beginPath()
      gfx.rect(rect.x, rect.y, rect.width, rect.height)
        .fill({ color: SELECTION_COLOR, alpha: 0.14 })
        .stroke({ color: SELECTION_COLOR, width: 1 })
    }

    if (selection.selectedIds.length === 0) return

    const selectedLeaves = leaves.filter((leaf) => leaf.visible && selection.selectedIds.includes(leaf.id))
    if (selectedLeaves.length === 0) return

    // Per-element outlines.
    for (const leaf of selectedLeaves) {
      const bounds = leafWorldBounds(leaf, document, sharedTextMeasurer)
      const rect = worldRectToScreen(viewport, bounds)
      gfx.beginPath()
      gfx.rect(rect.x, rect.y, rect.width, rect.height).stroke({ color: SELECTION_COLOR, width: 1, alpha: 0.55 })
    }

    const box = computeSelectionBox(selectedLeaves, document, sharedTextMeasurer)
    if (!box) return

    const corners = box.corners.map((corner) => worldToScreenPoint(viewport, corner))
    gfx.beginPath()
    gfx.moveTo(corners[0].x, corners[0].y)
    for (let i = 1; i < corners.length; i++) gfx.lineTo(corners[i].x, corners[i].y)
    gfx.closePath().stroke({ color: SELECTION_COLOR, width: 1 })

    for (const handle of computeScaleHandles(box)) {
      const screen = worldToScreenPoint(viewport, handle.world)
      this.drawHandle(gfx, screen.x, screen.y)
    }

    const rotateWorld = rotateHandleWorld(box, viewport)
    const rotateScreen = worldToScreenPoint(viewport, rotateWorld)
    const topCenter = applyTransform(box.worldTransform, { x: box.size.width / 2, y: 0 })
    const topScreen = worldToScreenPoint(viewport, topCenter)
    gfx.beginPath()
    gfx.moveTo(topScreen.x, topScreen.y).lineTo(rotateScreen.x, rotateScreen.y).stroke({ color: SELECTION_COLOR, width: 1 })
    gfx.beginPath()
    gfx.circle(rotateScreen.x, rotateScreen.y, ROTATE_HANDLE_RADIUS).fill({ color: 0xffffff }).stroke({ color: SELECTION_COLOR, width: 2 })
    gfx.beginPath()
    gfx.circle(rotateScreen.x, rotateScreen.y, 2.5).fill({ color: SELECTION_COLOR })
  }

  private drawHandle(gfx: Graphics, x: number, y: number): void {
    const half = HANDLE_DRAW_HALF
    gfx.beginPath()
    gfx.rect(x - half, y - half, half * 2, half * 2)
      .fill({ color: 0xffffff })
      .stroke({ color: SELECTION_COLOR, width: 2 })
  }

  private renderSniperMask(state: RenderState, leaves: LeafItem[]): void {
    const layer = this.sniperMaskLayer
    if (!layer) return
    const sniper = state.sniper
    const target = sniper?.targetElementId
      ? leaves.find((leaf): leaf is LeafItem & { element: RasterElement } =>
          leaf.id === sniper.targetElementId && leaf.element.type === 'raster')
      : undefined
    const canvas = sniper && sniper.mask.phase === 'ready' ? sniper.mask.canvas : null

    if (canvas !== this.sniperMaskSource) {
      this.sniperMaskSprite?.destroy({ children: true })
      this.sniperMaskSprite = null
      this.sniperMaskTexture?.destroy(true)
      this.sniperMaskTexture = null
      this.sniperMaskSource = canvas
      if (canvas) {
        this.sniperMaskTexture = Texture.from(canvas)
        this.sniperMaskSprite = new Sprite(this.sniperMaskTexture)
        this.sniperMaskSprite.anchor.set(0, 0)
        this.sniperMaskSprite.alpha = SNIPER_MASK_ALPHA
        layer.addChild(this.sniperMaskSprite)
      }
    }

    const sprite = this.sniperMaskSprite
    if (!sprite) return
    if (canvas && target && sniper) {
      sprite.width = sniper.mask.width
      sprite.height = sniper.mask.height
      const screenBase = viewportToTransform(state.viewport)
      const screen = multiplyTransforms(screenBase, target.worldTransform)
      sprite.setFromMatrix(new Matrix(screen.a, screen.b, screen.c, screen.d, screen.tx, screen.ty))
      sprite.visible = true
    } else {
      sprite.visible = false
    }
  }

  private renderSniperPrompts(state: RenderState): void {
    const gfx = this.overlayGfx
    const sniper = state.sniper
    if (!gfx || !sniper || !sniper.targetElementId) return
    const viewport = state.viewport

    for (const point of sniper.points) {
      const screen = worldToScreenPoint(viewport, point)
      const color = point.label === 'foreground' ? SNIPER_FOREGROUND_COLOR : SNIPER_BACKGROUND_COLOR
      gfx.beginPath()
      gfx.circle(screen.x, screen.y, 5.5).fill({ color: 0xffffff })
      gfx.beginPath()
      gfx.circle(screen.x, screen.y, 3.25).fill({ color })
    }

    if (sniper.box) {
      const rect = worldRectToScreen(viewport, sniper.box)
      gfx.beginPath()
      gfx.rect(rect.x, rect.y, rect.width, rect.height).stroke({ color: SNIPER_BOX_COLOR, width: 1.5 })
    }

    if (sniper.pendingBox) {
      const rect = worldRectToScreen(viewport, {
        x: Math.min(sniper.pendingBox.origin.x, sniper.pendingBox.current.x),
        y: Math.min(sniper.pendingBox.origin.y, sniper.pendingBox.current.y),
        width: Math.abs(sniper.pendingBox.current.x - sniper.pendingBox.origin.x),
        height: Math.abs(sniper.pendingBox.current.y - sniper.pendingBox.origin.y),
      })
      gfx.beginPath()
      gfx.rect(rect.x, rect.y, rect.width, rect.height).stroke({ color: SNIPER_BOX_COLOR, width: 1, alpha: 0.7 })
    }
  }}
