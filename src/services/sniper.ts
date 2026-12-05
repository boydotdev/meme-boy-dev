/**
 * Sniper orchestration: the glue between the local ONNX segmentation service,
 * local asset intake, and locally generated cutout storage. Everything here
 * stays on-device — raw pixels travel only between the page and its worker.
 */
import type { AlphaMaskReference, AssetId, AssetReference } from '../scene/contracts'
import type { GeneratedAssetSink } from './assets'
import type {
  AssetEmbeddingReadiness,
  SegmentationEmbedding,
  SegmentationPrompt,
  SegmentationService,
  SegmentationStatus,
} from './segmentation'

export interface CropRect {
  x: number
  y: number
  width: number
  height: number
}

export interface SniperCutout {
  asset: AssetReference
  crop: CropRect
}

/** The browser segmentation service plus the asset-readiness surface it exposes. */
export type SniperSegmentationProvider = SegmentationService & {
  getAssetReadiness(assetId: string): AssetEmbeddingReadiness | undefined
  subscribeAssetReadiness(listener: (state: AssetEmbeddingReadiness) => void): () => void
  resolveMask(mask: AlphaMaskReference): Blob | undefined
}

export interface SniperEngine {
  getStatus(): SegmentationStatus
  subscribe(listener: (status: SegmentationStatus) => void): () => void
  getReadiness(assetId: AssetId): AssetEmbeddingReadiness | undefined
  subscribeReadiness(listener: (state: AssetEmbeddingReadiness) => void): () => void
  embed(asset: AssetReference, signal?: AbortSignal): Promise<SegmentationEmbedding>
  decode(embedding: SegmentationEmbedding, prompt: SegmentationPrompt, signal?: AbortSignal): Promise<AlphaMaskReference>
  resolveMask(mask: AlphaMaskReference): Blob | undefined
  /** Crop, composite, and persist a cutout asset; returns the new asset and its source-space crop. */
  extractCutout(source: AssetReference, mask: AlphaMaskReference): Promise<SniperCutout>
  dispose(): void
}

const ALPHA_THRESHOLD = 128
const PREVIEW_COLOR: [number, number, number] = [52, 224, 161]

export class BrowserSniperEngine implements SniperEngine {
  constructor(
    private readonly segmentation: SniperSegmentationProvider,
    private readonly assets: { resolve(asset: AssetReference): Promise<Blob> },
    private readonly generated: GeneratedAssetSink,
  ) {}

  getStatus(): SegmentationStatus { return this.segmentation.getStatus() }

  subscribe(listener: (status: SegmentationStatus) => void): () => void {
    return this.segmentation.subscribe(listener)
  }

  getReadiness(assetId: AssetId): AssetEmbeddingReadiness | undefined {
    return this.segmentation.getAssetReadiness(assetId)
  }

  subscribeReadiness(listener: (state: AssetEmbeddingReadiness) => void): () => void {
    return this.segmentation.subscribeAssetReadiness(listener)
  }

  embed(asset: AssetReference, signal?: AbortSignal): Promise<SegmentationEmbedding> {
    return this.segmentation.embed(asset, signal)
  }

  decode(embedding: SegmentationEmbedding, prompt: SegmentationPrompt, signal?: AbortSignal): Promise<AlphaMaskReference> {
    return this.segmentation.decode(embedding, prompt, signal)
  }

  resolveMask(mask: AlphaMaskReference): Blob | undefined {
    return this.segmentation.resolveMask(mask)
  }

  async extractCutout(source: AssetReference, mask: AlphaMaskReference): Promise<SniperCutout> {
    const sourceBlob = await this.assets.resolve(source)
    const bitmap = await decodeBitmap(sourceBlob)
    const maskBlob = this.segmentation.resolveMask(mask)
    if (!maskBlob) throw new Error('The mask preview expired; decode the prompt again.')
    const alpha = new Uint8Array(await maskBlob.arrayBuffer())
    if (alpha.length < mask.width * mask.height) throw new Error('The mask bytes do not match the source resolution.')

    const crop = tightCrop(alpha, mask.width, mask.height)
    if (crop.width <= 0 || crop.height <= 0) throw new Error('The mask is empty — add a prompt that selects a region.')

    try {
      const canvas = document.createElement('canvas')
      canvas.width = crop.width
      canvas.height = crop.height
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('Canvas rendering is unavailable in this browser.')
      ctx.drawImage(bitmap, crop.x, crop.y, crop.width, crop.height, 0, 0, crop.width, crop.height)

      const matte = document.createElement('canvas')
      matte.width = crop.width
      matte.height = crop.height
      const matteCtx = matte.getContext('2d')
      if (!matteCtx) throw new Error('Canvas rendering is unavailable in this browser.')
      const matteImage = matteCtx.createImageData(crop.width, crop.height)
      for (let index = 0; index < crop.width * crop.height; index += 1) {
        const sourceX = crop.x + (index % crop.width)
        const sourceY = crop.y + Math.floor(index / crop.width)
        matteImage.data[index * 4 + 3] = alpha[sourceY * mask.width + sourceX] ?? 0
      }
      matteCtx.putImageData(matteImage, 0, 0)
      ctx.globalCompositeOperation = 'destination-in'
      ctx.drawImage(matte, 0, 0)

      const blob = await canvasToBlob(canvas, 'image/png')
      const asset = await this.generated.store({
        blob,
        mimeType: 'image/png',
        width: crop.width,
        height: crop.height,
        originalName: `${source.originalName ?? 'image'}-cutout`,
      })
      return { asset, crop }
    } finally {
      bitmap.close()
    }
  }

  dispose(): void {
    this.segmentation.dispose()
  }
}

const decodeBitmap = async (blob: Blob): Promise<ImageBitmap> => {
  if (typeof createImageBitmap === 'undefined') throw new Error('ImageBitmap is required for local segmentation in this browser.')
  return createImageBitmap(blob)
}

const canvasToBlob = (canvas: HTMLCanvasElement, type: string): Promise<Blob> =>
  new Promise((resolve, reject) => canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('The browser could not encode the cutout.')), type))

/** Tight source-space bounding box of the foreground pixels in an alpha mask. */
export function tightCrop(alpha: Uint8Array, width: number, height: number): CropRect {
  let minX = width
  let minY = height
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (alpha[y * width + x] >= ALPHA_THRESHOLD) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }
  if (maxX < minX || maxY < minY) return { x: 0, y: 0, width: 0, height: 0 }
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 }
}

/** Build a tinted RGBA preview canvas from single-channel alpha bytes. */
export function alphaBytesToCanvas(
  bytes: Uint8Array,
  width: number,
  height: number,
  color: [number, number, number] = PREVIEW_COLOR,
): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas rendering is unavailable in this browser.')
  const image = ctx.createImageData(width, height)
  for (let index = 0; index < width * height; index += 1) {
    image.data[index * 4] = color[0]
    image.data[index * 4 + 1] = color[1]
    image.data[index * 4 + 2] = color[2]
    image.data[index * 4 + 3] = bytes[index] ?? 0
  }
  ctx.putImageData(image, 0, 0)
  return canvas
}
