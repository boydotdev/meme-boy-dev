/**
 * Browser-side raster pixel utilities for the eraser and Split tools. These are
 * the only places the editor touches raw pixel buffers; all of them run off the
 * pointer path (stroke commit and the explicit Split command), never per-frame.
 */
import type { AffineTransform, Point } from '../scene/contracts'
import { applyTransform } from '../geometry/transforms'

export interface RgbaPixels {
  data: Uint8ClampedArray
  width: number
  height: number
}

/**
 * Alpha values at or above this count as "nontransparent" when Split thresholds
 * a layer's effective alpha into connected components.
 */
export const SPLIT_ALPHA_THRESHOLD = 128

/**
 * Connected components this many pixels or fewer are documented "tiny specks"
 * (noise from anti-aliased edges) and are ignored by Split rather than promoted
 * to their own layer.
 */
export const SPLIT_SPECK_MAX_PIXELS = 16

async function loadDrawable(blob: Blob): Promise<ImageBitmap | HTMLImageElement> {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(blob)
    } catch {
      // Fall through to the <img> path for codecs createImageBitmap rejects.
    }
  }
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob)
    const image = new Image()
    image.onload = () => {
      URL.revokeObjectURL(url)
      resolve(image)
    }
    image.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('Unsupported image format.'))
    }
    image.src = url
  })
}

/** Decode encoded image bytes into non-premultiplied RGBA pixels. */
export async function decodePixels(bytes: Uint8Array, mimeType = 'image/png'): Promise<RgbaPixels> {
  const blob = new Blob([bytes as BlobPart], { type: mimeType })
  const image = await loadDrawable(blob)
  const width = 'naturalWidth' in image ? image.naturalWidth : image.width
  const height = 'naturalHeight' in image ? image.naturalHeight : image.height
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('2D canvas is unavailable in this environment.')
  ctx.drawImage(image, 0, 0)
  if ('close' in image) image.close()
  return { data: ctx.getImageData(0, 0, width, height).data, width, height }
}

/** Encode non-premultiplied RGBA pixels as a PNG byte string. */
export async function encodePng(data: Uint8ClampedArray, width: number, height: number): Promise<Uint8Array> {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('2D canvas is unavailable in this environment.')
  ctx.putImageData(new ImageData(data, width, height), 0, 0)
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((result) => (result ? resolve(result) : reject(new Error('PNG encode failed'))), 'image/png')
  })
  return new Uint8Array(await blob.arrayBuffer())
}

/**
 * Decode an opaque grayscale mask PNG (R=G=B=value, A=255) into its single
 * channel. Value 255 means opaque (keep); 0 means fully erased.
 */
export async function maskFromPng(bytes: Uint8Array, width: number, height: number): Promise<Uint8Array> {
  const pixels = await decodePixels(bytes, 'image/png')
  const gray = new Uint8Array(width * height)
  for (let i = 0; i < width * height; i++) gray[i] = pixels.data[i * 4]
  return gray
}

/** Encode a single-channel mask as an opaque grayscale PNG byte string. */
export async function maskToPngBytes(gray: Uint8Array, width: number, height: number): Promise<Uint8Array> {
  const rgba = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    const value = gray[i] ?? 255
    rgba[i * 4] = value
    rgba[i * 4 + 1] = value
    rgba[i * 4 + 2] = value
    rgba[i * 4 + 3] = 255
  }
  return encodePng(rgba, width, height)
}

/**
 * Build an opaque grayscale mask canvas from single-channel alpha bytes. Used
 * for the live erase preview: the renderer applies it as the raster's mask so
 * erased pixels disappear in real time, without touching the asset store.
 */
export function grayMaskToCanvas(gray: Uint8Array, width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas rendering is unavailable in this browser.')
  const image = ctx.createImageData(width, height)
  for (let index = 0; index < width * height; index += 1) {
    const value = gray[index] ?? 255
    image.data[index * 4] = value
    image.data[index * 4 + 1] = value
    image.data[index * 4 + 2] = value
    image.data[index * 4 + 3] = 255
  }
  ctx.putImageData(image, 0, 0)
  return canvas
}

/**
 * Erase a screen-space circle from a layer-local mask. The pointer position is
 * converted through the layer's inverse affine transform, and each candidate
 * layer pixel is tested back in screen space so the brush stays a true circle
 * on screen under translation, scale, rotation, and flip.
 */
export function stampEraseScreenCircle(
  gray: Uint8Array,
  width: number,
  height: number,
  centerScreen: Point,
  radiusScreen: number,
  layerToScreen: AffineTransform,
  screenToLayer: AffineTransform,
): boolean {
  const corners: Point[] = [
    { x: centerScreen.x - radiusScreen, y: centerScreen.y - radiusScreen },
    { x: centerScreen.x + radiusScreen, y: centerScreen.y - radiusScreen },
    { x: centerScreen.x + radiusScreen, y: centerScreen.y + radiusScreen },
    { x: centerScreen.x - radiusScreen, y: centerScreen.y + radiusScreen },
  ].map((corner) => applyTransform(screenToLayer, corner))

  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const corner of corners) {
    minX = Math.min(minX, corner.x)
    minY = Math.min(minY, corner.y)
    maxX = Math.max(maxX, corner.x)
    maxY = Math.max(maxY, corner.y)
  }

  const x0 = Math.max(0, Math.floor(minX))
  const x1 = Math.min(width - 1, Math.ceil(maxX))
  const y0 = Math.max(0, Math.floor(minY))
  const y1 = Math.min(height - 1, Math.ceil(maxY))
  const radiusSquared = radiusScreen * radiusScreen
  let changed = false

  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const screen = applyTransform(layerToScreen, { x: x + 0.5, y: y + 0.5 })
      const dx = screen.x - centerScreen.x
      const dy = screen.y - centerScreen.y
      if (dx * dx + dy * dy <= radiusSquared) {
        const index = y * width + x
        if (gray[index] !== 0) {
          gray[index] = 0
          changed = true
        }
      }
    }
  }
  return changed
}

export interface SplitCrop {
  /** Top-left of the crop in the source raster's local coordinates. */
  x: number
  y: number
  width: number
  height: number
  data: Uint8ClampedArray
}

/**
 * Rasterize a raster's effective alpha (source alpha × mask), threshold it, and
 * split the result into 8-connected components. Components no larger than
 * {@link SPLIT_SPECK_MAX_PIXELS} are documented tiny specks and dropped. Each
 * survivor is cropped to tight local bounds with its effective alpha baked in.
 */
export function splitRasterPixels(source: RgbaPixels, mask: Uint8Array, threshold = SPLIT_ALPHA_THRESHOLD): SplitCrop[] {
  const { width, height, data: sourceData } = source
  const total = width * height

  const alpha = new Uint8Array(total)
  for (let i = 0; i < total; i++) {
    const sourceAlpha = sourceData[i * 4 + 3]
    const maskValue = mask[i] ?? 255
    alpha[i] = Math.round((sourceAlpha * maskValue) / 255)
  }

  const label = new Int32Array(total).fill(-1)
  const stack = new Int32Array(total)
  const components: Array<{ count: number; minX: number; minY: number; maxX: number; maxY: number }> = []
  let nextLabel = 0

  for (let startY = 0; startY < height; startY++) {
    for (let startX = 0; startX < width; startX++) {
      const start = startY * width + startX
      if (alpha[start] < threshold || label[start] !== -1) continue

      label[start] = nextLabel
      let top = 0
      stack[top++] = start
      let count = 0
      let minX = startX
      let minY = startY
      let maxX = startX
      let maxY = startY

      while (top > 0) {
        const current = stack[--top]
        const cx = current % width
        const cy = (current / width) | 0
        count++
        if (cx < minX) minX = cx
        if (cx > maxX) maxX = cx
        if (cy < minY) minY = cy
        if (cy > maxY) maxY = cy

        for (let dy = -1; dy <= 1; dy++) {
          const ny = cy + dy
          if (ny < 0 || ny >= height) continue
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue
            const nx = cx + dx
            if (nx < 0 || nx >= width) continue
            const neighbor = ny * width + nx
            if (label[neighbor] === -1 && alpha[neighbor] >= threshold) {
              label[neighbor] = nextLabel
              stack[top++] = neighbor
            }
          }
        }
      }

      components.push({ count, minX, minY, maxX, maxY })
      nextLabel++
    }
  }

  const crops: SplitCrop[] = []
  for (const component of components) {
    if (component.count <= SPLIT_SPECK_MAX_PIXELS) continue
    const cropWidth = component.maxX - component.minX + 1
    const cropHeight = component.maxY - component.minY + 1
    const data = new Uint8ClampedArray(cropWidth * cropHeight * 4)
    for (let y = 0; y < cropHeight; y++) {
      for (let x = 0; x < cropWidth; x++) {
        const sx = component.minX + x
        const sy = component.minY + y
        const sourceIndex = (sy * width + sx) * 4
        const targetIndex = (y * cropWidth + x) * 4
        data[targetIndex] = sourceData[sourceIndex]
        data[targetIndex + 1] = sourceData[sourceIndex + 1]
        data[targetIndex + 2] = sourceData[sourceIndex + 2]
        data[targetIndex + 3] = alpha[sy * width + sx]
      }
    }
    crops.push({ x: component.minX, y: component.minY, width: cropWidth, height: cropHeight, data })
  }
  return crops
}
