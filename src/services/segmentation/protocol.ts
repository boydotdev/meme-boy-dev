import type { SegmentationCapability, SegmentationStatus } from '../segmentation'

export interface WorkerModelUrls {
  encoder: string
  decoder: string
  wasm: string
}

export type MainToSegmentationWorker =
  | { type: 'initialize'; urls: WorkerModelUrls; maxEmbeddings: number }
  | {
      type: 'embed'
      jobId: string
      assetId: string
      contentHash: string
      bitmap: ImageBitmap
      width: number
      height: number
    }
  | {
      type: 'decode'
      jobId: string
      assetId: string
      contentHash: string
      width: number
      height: number
      points: Array<{ x: number; y: number; label: 0 | 1 }>
      boxes: Array<{ x: number; y: number; width: number; height: number }>
    }
  | { type: 'cancel'; jobId: string }
  | { type: 'clear-cache' }
  | { type: 'dispose' }

export type SegmentationWorkerToMain =
  | { type: 'status'; status: SegmentationStatus }
  | { type: 'embedded'; jobId: string; assetId: string; contentHash: string }
  | {
      type: 'decoded'
      jobId: string
      assetId: string
      width: number
      height: number
      alpha: ArrayBuffer
    }
  | { type: 'cancelled'; jobId: string }
  | { type: 'error'; jobId?: string; message: string }

export const browserCapabilities = (): SegmentationCapability => ({
  webgpu: typeof navigator !== 'undefined' && 'gpu' in navigator,
  wasm: typeof WebAssembly !== 'undefined',
  offscreenCanvas: typeof OffscreenCanvas !== 'undefined',
  imageBitmap: typeof createImageBitmap !== 'undefined',
})
