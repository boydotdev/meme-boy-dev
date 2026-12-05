/**
 * Authoritative element bounds. These functions never touch Pixi: the editor
 * and the renderer both measure through here so that hit testing, selection
 * boxes, and drawn content agree on where an element is.
 */
import type { Rect } from '../geometry/transforms'
import type { SceneDocument, SceneElement, TextElement } from './contracts'

export interface TextMeasure {
  width: number
  height: number
}

export interface TextMeasurer {
  measure(text: string, style: TextElement['style'], width?: number): TextMeasure
}

const LINE_HEIGHT_FACTOR = 1.2

function fontString(style: TextElement['style']): string {
  const weight = typeof style.fontWeight === 'number' ? style.fontWeight : style.fontWeight === 'bold' ? 700 : 400
  return `${weight} ${style.fontSize}px ${style.fontFamily}`
}

function wrapLine(ctx: CanvasRenderingContext2D, line: string, maxWidth: number): string[] {
  const words = line.split(/\s+/)
  const lines: string[] = []
  let current = ''
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word
    if (current && ctx.measureText(candidate).width > maxWidth) {
      lines.push(current)
      current = word
    } else {
      current = candidate
    }
  }
  if (current) lines.push(current)
  return lines.length ? lines : ['']
}

/**
 * Canvas-2D based measurer. It is a browser-side implementation detail and is
 * the single source of truth shared by hit testing and the renderer adapters.
 */
export class CanvasTextMeasurer implements TextMeasurer {
  private ctx: CanvasRenderingContext2D | null = null
  private cache = new Map<string, TextMeasure>()

  private context(): CanvasRenderingContext2D | null {
    if (!this.ctx) {
      this.ctx = document.createElement('canvas').getContext('2d')
    }
    return this.ctx
  }

  measure(text: string, style: TextElement['style'], width?: number): TextMeasure {
    const key = `${style.fontFamily}|${style.fontSize}|${style.fontWeight}|${style.fill}|${width ?? ''}|${text}`
    const cached = this.cache.get(key)
    if (cached) return cached

    const ctx = this.context()
    const result: TextMeasure = { width: 0, height: 0 }
    if (!ctx) {
      result.width = text.length * style.fontSize * 0.55
      result.height = style.fontSize * LINE_HEIGHT_FACTOR
      this.cache.set(key, result)
      return result
    }

    ctx.font = fontString(style)
    const rawLines = text.split('\n')
    const lines: string[] = []
    if (width && width > 0) {
      for (const raw of rawLines) lines.push(...wrapLine(ctx, raw, width))
    } else {
      lines.push(...rawLines)
    }

    let maxWidth = 0
    for (const line of lines) maxWidth = Math.max(maxWidth, ctx.measureText(line).width)
    result.width = width && width > 0 ? width : maxWidth
    result.height = lines.length * style.fontSize * LINE_HEIGHT_FACTOR

    this.cache.set(key, result)
    return result
  }
}

export const sharedTextMeasurer: TextMeasurer = new CanvasTextMeasurer()

const FALLBACK_RASTER_SIZE = 128

/** Local-space bounds of an element (before its transform is applied). */
export function elementLocalBounds(
  element: SceneElement,
  document: SceneDocument,
  measurer: TextMeasurer = sharedTextMeasurer,
): Rect {
  if (element.type === 'raster') {
    const asset = document.assets[element.assetId]
    return {
      x: 0,
      y: 0,
      width: asset?.width ?? FALLBACK_RASTER_SIZE,
      height: asset?.height ?? FALLBACK_RASTER_SIZE,
    }
  }
  if (element.type === 'text') {
    const measured = measurer.measure(element.text, element.style, element.width)
    const padding = element.style.background?.padding ?? 0
    return { x: -padding, y: -padding, width: measured.width + padding * 2, height: measured.height + padding * 2 }
  }
  // Group: union of children local bounds. Children transforms are group-local,
  // so we transform each child's local bounds through the child's transform.
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const childId of element.childIds) {
    const child = document.elements[childId]
    if (!child || !child.visible) continue
    const local = elementLocalBounds(child, document, measurer)
    const corners: Array<[number, number]> = [
      [local.x, local.y],
      [local.x + local.width, local.y],
      [local.x + local.width, local.y + local.height],
      [local.x, local.y + local.height],
    ]
    for (const [x, y] of corners) {
      const wx = child.transform.a * x + child.transform.c * y + child.transform.tx
      const wy = child.transform.b * x + child.transform.d * y + child.transform.ty
      minX = Math.min(minX, wx)
      minY = Math.min(minY, wy)
      maxX = Math.max(maxX, wx)
      maxY = Math.max(maxY, wy)
    }
  }
  if (!Number.isFinite(minX)) return { x: 0, y: 0, width: 0, height: 0 }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}
