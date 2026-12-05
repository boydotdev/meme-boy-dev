import { asAssetId } from '../../scene/contracts'
import type { AlphaMaskReference, AssetReference } from '../../scene/contracts'
import type { AssetIntakeService, RasterAssetAddedEventSource } from '../assets'
import type {
  SegmentationEmbedding,
  AssetEmbeddingReadiness,
  SegmentationPrompt,
  SegmentationService,
  SegmentationStatus,
} from '../segmentation'
import { browserCapabilities, type MainToSegmentationWorker, type SegmentationWorkerToMain } from './protocol'

const MODEL_NAME = 'efficientsam-ti-split-2026-08'

export interface BrowserSegmentationOptions {
  assets: Pick<AssetIntakeService, 'resolve'>
  /** Every imported raster is queued once through this source. */
  rasterEvents?: RasterAssetAddedEventSource
  maxEmbeddings?: number
  modelBaseUrl?: string
  wasmBaseUrl?: string
}

interface Deferred<Value> {
  resolve(value: Value): void
  reject(reason: Error): void
}

const initialStatus = (): SegmentationStatus => ({
  phase: 'idle',
  progress: 0,
  capabilities: browserCapabilities(),
})

/**
 * Browser-only segmentation adapter. Raw pixels and tensors are transferred only
 * between this page and its dedicated worker; neither is sent over the network.
 */
export class BrowserSegmentationService implements SegmentationService {
  private readonly worker = new Worker(new URL('./segmentation.worker.ts', import.meta.url), { type: 'module' })
  private readonly embeddingByAsset = new Map<string, SegmentationEmbedding>()
  private readonly sourceByAsset = new Map<string, AssetReference>()
  private readonly embeddingJobs = new Map<string, Promise<SegmentationEmbedding>>()
  private readonly pending = new Map<string, Deferred<unknown>>()
  private readonly masks = new Map<string, Blob>()
  private readonly listeners = new Set<(status: SegmentationStatus) => void>()
  private readonly readiness = new Map<string, AssetEmbeddingReadiness>()
  private readonly readinessListeners = new Set<(state: AssetEmbeddingReadiness) => void>()
  private readonly maxEmbeddings: number
  private readonly unsubscribe?: () => void
  private sequence = 0
  private status = initialStatus()
  private disposed = false

  constructor(private readonly options: BrowserSegmentationOptions) {
    this.maxEmbeddings = Math.max(1, options.maxEmbeddings ?? 3)
    this.worker.onmessage = (event: MessageEvent<SegmentationWorkerToMain>) => this.onWorkerMessage(event.data)
    this.worker.onerror = (event) => this.setStatus({
      ...this.status,
      phase: 'error',
      message: event.message || 'Segmentation worker failed.',
    })
    const base = options.modelBaseUrl ?? `${import.meta.env.BASE_URL}models/`
    const wasmBase = options.wasmBaseUrl ?? `${import.meta.env.BASE_URL}ort/`
    this.post({ type: 'initialize', maxEmbeddings: this.maxEmbeddings, urls: {
      encoder: new URL('efficientsam-ti.encoder.onnx', baseUrl(base)).toString(),
      decoder: new URL('efficientsam-ti.decoder.onnx', baseUrl(base)).toString(),
      wasm: baseUrl(wasmBase),
    } })
    this.unsubscribe = options.rasterEvents?.subscribe((asset) => {
      // A raster-added event is intentionally fire-and-forget. Status exposes readiness.
      void this.embed(asset).catch(() => undefined)
    })
  }

  getStatus(): SegmentationStatus { return this.status }

  subscribe(listener: (status: SegmentationStatus) => void): () => void {
    this.listeners.add(listener)
    listener(this.status)
    return () => this.listeners.delete(listener)
  }

  getAssetReadiness(assetId: string): AssetEmbeddingReadiness | undefined { return this.readiness.get(assetId) }

  subscribeAssetReadiness(listener: (state: AssetEmbeddingReadiness) => void): () => void {
    this.readinessListeners.add(listener)
    this.readiness.forEach(listener)
    return () => this.readinessListeners.delete(listener)
  }

  async embed(source: AssetReference, signal?: AbortSignal): Promise<SegmentationEmbedding> {
    this.assertActive()
    if (source.kind !== 'image') throw new Error('Only raster image assets can be segmented.')
    const assetId = String(source.id)
    this.setReadiness({ assetId, phase: 'hashing' })
    try {
      const contentHash = await this.hashAsset(source, signal)
      const cached = this.embeddingByAsset.get(source.id)
      if (cached?.contentHash === contentHash) {
        this.setReadiness({ assetId, phase: 'ready', contentHash })
        return cached
      }
      this.setReadiness({ assetId, phase: 'queued', contentHash })
      const queued = this.embeddingJobs.get(contentHash)
      if (queued) {
        return queued.then((embedding) => {
          const shared: SegmentationEmbedding = { ...embedding, assetId }
          this.embeddingByAsset.set(assetId, shared)
          this.sourceByAsset.set(assetId, source)
          this.setReadiness({ assetId, phase: 'ready', contentHash })
          return shared
        })
      }
      this.setReadiness({ assetId, phase: 'embedding', contentHash })
      const job = this.embedBitmap(source, contentHash, signal)
      this.embeddingJobs.set(contentHash, job)
      try { return await job } finally { this.embeddingJobs.delete(contentHash) }
    } catch (error) {
      this.setReadiness({ assetId, phase: 'error', message: error instanceof Error ? error.message : String(error) })
      throw error
    }
  }

  async decode(embedding: SegmentationEmbedding, prompt: SegmentationPrompt, signal?: AbortSignal): Promise<AlphaMaskReference> {
    this.assertActive()
    const source = this.embeddingByAsset.get(embedding.assetId)
    const asset = this.sourceByAsset.get(embedding.assetId)
    if (!source || !asset || source.contentHash !== embedding.contentHash) throw new Error('Embedding is no longer available; embed the asset again.')
    if (prompt.points.length === 0 && (prompt.boxes?.length ?? 0) === 0) throw new Error('Add at least one point or box prompt.')
    const blob = await this.options.assets.resolve(asset)
    const bitmap = await decodeBitmap(blob)
    const jobId = this.jobId('decode')
    const result = this.waitFor<{ width: number; height: number; alpha: ArrayBuffer }>(jobId, signal)
    this.post({
      type: 'decode', jobId, assetId: embedding.assetId, contentHash: embedding.contentHash,
      width: bitmap.width, height: bitmap.height,
      points: prompt.points.map((point) => ({ x: point.x, y: point.y, label: point.label === 'foreground' ? 1 : 0 })),
      boxes: prompt.boxes ?? [],
    })
    bitmap.close()
    const decoded = await result
    const id = `mask-${embedding.assetId}-${crypto.randomUUID()}`
    this.masks.set(id, new Blob([decoded.alpha], { type: 'application/x-meme-boy-alpha-mask' }))
    return {
      id: id as AlphaMaskReference['id'], width: decoded.width, height: decoded.height, revision: 1,
      asset: { id: asAssetId(id), kind: 'binary', mimeType: 'application/x-meme-boy-alpha-mask', locator: `segmentation-mask:${id}`, byteLength: decoded.alpha.byteLength, width: decoded.width, height: decoded.height },
    }
  }

  /** Resolves locally generated alpha bytes for the existing asset-storage layer. */
  resolveMask(mask: AlphaMaskReference): Blob | undefined { return this.masks.get(String(mask.id)) }

  /** Releases retained image embeddings without touching local images or drafts. */
  clearCache(): void {
    this.embeddingByAsset.clear(); this.sourceByAsset.clear(); this.embeddingJobs.clear(); this.masks.clear(); this.readiness.clear()
    this.post({ type: 'clear-cache' })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribe?.()
    this.post({ type: 'dispose' })
    this.worker.terminate()
    this.pending.forEach((deferred) => deferred.reject(new DOMException('Segmentation service disposed.', 'AbortError')))
    this.pending.clear(); this.embeddingByAsset.clear(); this.sourceByAsset.clear(); this.embeddingJobs.clear(); this.masks.clear(); this.readiness.clear(); this.listeners.clear(); this.readinessListeners.clear()
  }

  private async embedBitmap(asset: AssetReference, contentHash: string, signal?: AbortSignal): Promise<SegmentationEmbedding> {
    const blob = await this.options.assets.resolve(asset)
    if (signal?.aborted) throw new DOMException('Embedding cancelled.', 'AbortError')
    const bitmap = await decodeBitmap(blob)
    this.sourceByAsset.set(String(asset.id), asset)
    const jobId = this.jobId('embed')
    const result = this.waitFor<SegmentationEmbedding>(jobId, signal)
    this.post({ type: 'embed', jobId, assetId: String(asset.id), contentHash, bitmap, width: bitmap.width, height: bitmap.height }, [bitmap])
    return result
  }

  private async hashAsset(asset: AssetReference, signal?: AbortSignal): Promise<string> {
    const blob = await this.options.assets.resolve(asset)
    if (signal?.aborted) throw new DOMException('Embedding cancelled.', 'AbortError')
    const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
  }

  private waitFor<Value>(jobId: string, signal?: AbortSignal): Promise<Value> {
    return new Promise<Value>((resolve, reject) => {
      this.pending.set(jobId, { resolve: resolve as (value: unknown) => void, reject })
      signal?.addEventListener('abort', () => {
        this.post({ type: 'cancel', jobId }); this.pending.delete(jobId)
        reject(new DOMException('Segmentation cancelled.', 'AbortError'))
      }, { once: true })
    })
  }

  private onWorkerMessage(message: SegmentationWorkerToMain): void {
    if (message.type === 'status') return this.setStatus(message.status)
    if (message.type === 'error') {
      if (message.jobId) this.pending.get(message.jobId)?.reject(new Error(message.message))
      else this.setStatus({ ...this.status, phase: 'error', message: message.message })
      this.pending.delete(message.jobId ?? '')
      return
    }
    if (message.type === 'cancelled') { this.pending.delete(message.jobId); return }
    const deferred = this.pending.get(message.jobId)
    if (!deferred) return
    this.pending.delete(message.jobId)
    if (message.type === 'embedded') {
      const embedding: SegmentationEmbedding = { version: 1, assetId: message.assetId, model: MODEL_NAME, contentHash: message.contentHash, readyAt: new Date().toISOString() }
      this.embeddingByAsset.set(message.assetId, embedding)
      this.setReadiness({ assetId: message.assetId, phase: 'ready', contentHash: message.contentHash })
      while (this.embeddingByAsset.size > this.maxEmbeddings) {
        const oldest = this.embeddingByAsset.keys().next().value as string
        this.embeddingByAsset.delete(oldest)
        this.sourceByAsset.delete(oldest)
      }
      deferred.resolve(embedding)
    } else if (message.type === 'decoded') deferred.resolve(message)
  }

  private post(message: MainToSegmentationWorker, transfer?: Transferable[]): void { this.worker.postMessage(message, transfer ?? []) }
  private jobId(kind: string): string { this.sequence += 1; return `${kind}-${this.sequence}` }
  private setStatus(status: SegmentationStatus): void { this.status = status; this.listeners.forEach((listener) => listener(status)) }
  private setReadiness(state: AssetEmbeddingReadiness): void { this.readiness.set(state.assetId, state); this.readinessListeners.forEach((listener) => listener(state)) }
  private assertActive(): void { if (this.disposed) throw new Error('Segmentation service has been disposed.') }
}

const baseUrl = (path: string): string => new URL(path, window.location.href).toString()

const decodeBitmap = async (blob: Blob): Promise<ImageBitmap> => {
  if (typeof createImageBitmap === 'undefined') throw new Error('ImageBitmap is required for local segmentation in this browser.')
  return createImageBitmap(blob)
}

export const createBrowserSegmentationService = (options: BrowserSegmentationOptions): BrowserSegmentationService => new BrowserSegmentationService(options)
