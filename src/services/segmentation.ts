import type { AlphaMaskReference, AssetReference } from '../scene/contracts'

export interface SegmentationEmbedding {
  version: 1
  assetId: string
  model: string
  /** Content-addressed key. Feature tensors stay in the inference worker. */
  contentHash: string
  readyAt: string
}

export interface SegmentationPrompt {
  points: Array<{ x: number; y: number; label: 'foreground' | 'background' }>
  boxes?: Array<{ x: number; y: number; width: number; height: number }>
}

export type SegmentationPhase =
  | 'idle'
  | 'checking-capabilities'
  | 'loading-runtime'
  | 'loading-models'
  | 'ready'
  | 'fallback-wasm'
  | 'unsupported'
  | 'error'

export interface SegmentationCapability {
  webgpu: boolean
  wasm: boolean
  offscreenCanvas: boolean
  imageBitmap: boolean
}

export interface SegmentationStatus {
  phase: SegmentationPhase
  progress: number
  backend?: 'webgpu' | 'wasm'
  capabilities: SegmentationCapability
  message?: string
}

export interface AssetEmbeddingReadiness {
  assetId: string
  phase: 'hashing' | 'queued' | 'embedding' | 'ready' | 'error'
  contentHash?: string
  message?: string
}

export interface SegmentationService {
  /** Potentially expensive worker operation that creates reusable image features. */
  embed(source: AssetReference, signal?: AbortSignal): Promise<SegmentationEmbedding>
  /** Decodes a prompt against an embedding into a serializable raster alpha mask. */
  decode(embedding: SegmentationEmbedding, prompt: SegmentationPrompt, signal?: AbortSignal): Promise<AlphaMaskReference>
  /** Starts and observes browser-only runtime/model loading. */
  getStatus(): SegmentationStatus
  subscribe(listener: (status: SegmentationStatus) => void): () => void
  /** Per-asset readiness for UI consumers without coupling this service to a UI. */
  getAssetReadiness(assetId: string): AssetEmbeddingReadiness | undefined
  subscribeAssetReadiness(listener: (state: AssetEmbeddingReadiness) => void): () => void
  /** Releases worker tensors, sessions, object URLs, and GPU allocations. */
  dispose(): void
}
