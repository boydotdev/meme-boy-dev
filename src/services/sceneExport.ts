import { collectLeaves } from '../scene/traversal'
import { elementLocalBounds, sharedTextMeasurer } from '../scene/measure'
import type { AssetReference, SceneDocument, SceneElementId, TextElement } from '../scene/contracts'
import type { RasterUrlResolver } from '../renderer/adapters'

export type ImageExportFormat = 'png' | 'jpeg' | 'webp'

export interface SceneExportOptions {
  format: ImageExportFormat
  scale: number
  transparent: boolean
  selectionIds?: readonly SceneElementId[]
  resolveAssetUrl?: RasterUrlResolver
}

export interface SceneExportResult {
  blob: Blob
  fileName: string
  width: number
  height: number
}

interface Bounds { x: number; y: number; width: number; height: number }

function selectedBounds(document: SceneDocument, ids: readonly SceneElementId[]): Bounds | null {
  const selected = expandedSelection(document, ids)
  const leaves = collectLeaves(document).filter((leaf) => selected.has(leaf.id))
  if (!leaves.length) return null
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity
  for (const leaf of leaves) {
    const local = elementLocalBounds(leaf.element, document, sharedTextMeasurer)
    const points = [
      [local.x, local.y], [local.x + local.width, local.y],
      [local.x + local.width, local.y + local.height], [local.x, local.y + local.height],
    ]
    for (const [x, y] of points) {
      const matrix = leaf.worldTransform
      const px = matrix.a * x + matrix.c * y + matrix.tx
      const py = matrix.b * x + matrix.d * y + matrix.ty
      minX = Math.min(minX, px); minY = Math.min(minY, py)
      maxX = Math.max(maxX, px); maxY = Math.max(maxY, py)
    }
  }
  return { x: Math.floor(minX), y: Math.floor(minY), width: Math.max(1, Math.ceil(maxX - minX)), height: Math.max(1, Math.ceil(maxY - minY)) }
}

function expandedSelection(document: SceneDocument, ids: readonly SceneElementId[]): Set<SceneElementId> {
  const selected = new Set<SceneElementId>()
  const visit = (id: SceneElementId): void => {
    const element = document.elements[id]
    if (!element) return
    if (element.type === 'group') element.childIds.forEach(visit)
    else selected.add(id)
  }
  ids.forEach(visit)
  return selected
}

function drawText(ctx: CanvasRenderingContext2D, element: TextElement): void {
  const style = element.style
  const weight = typeof style.fontWeight === 'number' ? style.fontWeight : style.fontWeight === 'bold' ? 700 : 400
  ctx.font = `${weight} ${style.fontSize}px ${style.fontFamily}`
  ctx.textBaseline = 'top'
  ctx.textAlign = style.align
  const measure = sharedTextMeasurer.measure(element.text, style, element.width)
  const padding = style.background?.padding ?? 0
  if (style.background) {
    ctx.fillStyle = style.background.color
    ctx.beginPath()
    ctx.roundRect(-padding, -padding, measure.width + padding * 2, measure.height + padding * 2, style.background.radius)
    ctx.fill()
  }
  ctx.fillStyle = style.fill
  ctx.strokeStyle = style.stroke?.color ?? 'transparent'
  ctx.lineWidth = style.stroke?.width ?? 0
  const x = style.align === 'center' ? measure.width / 2 : style.align === 'right' ? measure.width : 0
  const lineHeight = style.fontSize * 1.2
  element.text.split('\n').forEach((line, index) => {
    const y = index * lineHeight
    if (style.stroke) ctx.strokeText(line, x, y)
    ctx.fillText(line, x, y)
  })
}

async function imageFor(asset: AssetReference, resolveAssetUrl?: RasterUrlResolver): Promise<HTMLImageElement | null> {
  const source = asset.locator.startsWith('asset://') ? await resolveAssetUrl?.(asset) : asset.locator
  if (!source) return null
  return await new Promise((resolve) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => resolve(null)
    image.src = source
  })
}

function canvasBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('The browser could not encode this image.')), type, quality))
}

/** Render only scene content into an offscreen canvas; viewport chrome is never involved. */
export async function exportScene(document: SceneDocument, options: SceneExportOptions): Promise<SceneExportResult> {
  const bounds = (options.selectionIds?.length ? selectedBounds(document, options.selectionIds) : null)
    ?? { x: 0, y: 0, width: document.size.width, height: document.size.height }
  const scale = Math.min(4, Math.max(0.25, options.scale))
  const canvas = globalThis.document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(bounds.width * scale))
  canvas.height = Math.max(1, Math.round(bounds.height * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas rendering is unavailable in this browser.')
  ctx.scale(scale, scale)
  if (!options.transparent || options.format === 'jpeg') {
    ctx.fillStyle = document.background.color
    ctx.fillRect(0, 0, bounds.width, bounds.height)
  }
  const only = options.selectionIds?.length ? expandedSelection(document, options.selectionIds) : null
  for (const leaf of collectLeaves(document)) {
    if (!leaf.visible || (only && !only.has(leaf.id))) continue
    ctx.save()
    ctx.globalAlpha = leaf.element.opacity
    const matrix = leaf.worldTransform
    ctx.transform(matrix.a, matrix.b, matrix.c, matrix.d, matrix.tx - bounds.x, matrix.ty - bounds.y)
    if (leaf.element.type === 'text') drawText(ctx, leaf.element)
    else {
      const asset = document.assets[leaf.element.assetId]
      if (asset) {
        const image = await imageFor(asset, options.resolveAssetUrl)
        if (image) ctx.drawImage(image, 0, 0, asset.width ?? image.naturalWidth, asset.height ?? image.naturalHeight)
      }
    }
    ctx.restore()
  }
  const mime = options.format === 'png' ? 'image/png' : options.format === 'jpeg' ? 'image/jpeg' : 'image/webp'
  const blob = await canvasBlob(canvas, mime, options.format === 'png' ? undefined : 0.94)
  return { blob, fileName: `${document.name.trim().replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'meme'}.${options.format === 'jpeg' ? 'jpg' : options.format}`, width: bounds.width, height: bounds.height }
}
