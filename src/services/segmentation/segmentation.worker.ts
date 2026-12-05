/// <reference lib="webworker" />
import * as ort from 'onnxruntime-web'
import type { SegmentationCapability, SegmentationStatus } from '../segmentation'
import type { MainToSegmentationWorker, SegmentationWorkerToMain, WorkerModelUrls } from './protocol'

const IMAGE_SIZE = 1024

interface CachedEmbedding {
  tensor: ort.Tensor
  width: number
  height: number
  lastUsed: number
}

let urls: WorkerModelUrls | undefined
let encoder: ort.InferenceSession | undefined
let decoder: ort.InferenceSession | undefined
let backend: 'webgpu' | 'wasm' | undefined
let loading: Promise<void> | undefined
let maxEmbeddings = 3
const embeddings = new Map<string, CachedEmbedding>()
const cancelled = new Set<string>()
let embeddingTail: Promise<void> = Promise.resolve()

const capabilities = (): SegmentationCapability => ({
  webgpu: 'gpu' in self.navigator,
  wasm: typeof WebAssembly !== 'undefined',
  offscreenCanvas: typeof OffscreenCanvas !== 'undefined',
  imageBitmap: typeof ImageBitmap !== 'undefined',
})

const status = (phase: SegmentationStatus['phase'], progress: number, message?: string): void => {
  send({ type: 'status', status: { phase, progress, backend, capabilities: capabilities(), message } })
}

self.onmessage = (event: MessageEvent<MainToSegmentationWorker>): void => {
  const message = event.data
  if (message.type === 'initialize') {
    urls = message.urls
    maxEmbeddings = Math.max(1, message.maxEmbeddings)
    status('checking-capabilities', 0, 'Waiting for the first local segmentation request.')
    return
  }
  if (message.type === 'cancel') { cancelled.add(message.jobId); return }
  if (message.type === 'clear-cache') { embeddings.forEach((entry) => disposeTensor(entry.tensor)); embeddings.clear(); status('idle', 0, 'Local segmentation cache cleared.'); return }
  if (message.type === 'dispose') { void dispose(); return }
  if (message.type === 'embed') {
    // Serialize costly encoder work while the main thread deduplicates by hash.
    embeddingTail = embeddingTail.then(() => runEmbed(message), () => runEmbed(message))
  }
  if (message.type === 'decode') void runDecode(message)
}

async function ensureSessions(): Promise<void> {
  if (encoder && decoder) return
  if (loading) return loading
  loading = (async () => {
    if (!urls) throw new Error('Segmentation worker was not initialized.')
    const canUse = capabilities()
    if (!canUse.wasm || !canUse.offscreenCanvas) {
      status('unsupported', 0, 'This browser needs WebAssembly and OffscreenCanvas for private on-device segmentation.')
      throw new Error('On-device segmentation is unsupported by this browser.')
    }
    status('loading-runtime', 0.1, 'Loading local ONNX Runtime.')
    ort.env.wasm.wasmPaths = urls.wasm
    ort.env.wasm.proxy = false
    // Quiet ORT's benign "nodes not assigned to the preferred execution provider"
    // warnings: shape and control-flow ops intentionally fall back to CPU when the
    // WebGPU EP loads. Real session/run failures still surface as errors.
    ort.env.logLevel = 'error'
    const candidates: Array<'webgpu' | 'wasm'> = canUse.webgpu ? ['webgpu', 'wasm'] : ['wasm']
    let lastError: unknown
    for (const candidate of candidates) {
      try {
        status(candidate === 'webgpu' ? 'loading-models' : 'fallback-wasm', 0.35, `Loading local models with ${candidate.toUpperCase()}.`)
        const options: ort.InferenceSession.SessionOptions = { executionProviders: [candidate] }
        const [loadedEncoder, loadedDecoder] = await Promise.all([
          ort.InferenceSession.create(urls.encoder, options),
          ort.InferenceSession.create(urls.decoder, options),
        ])
        encoder = loadedEncoder; decoder = loadedDecoder; backend = candidate
        status('ready', 1, `Ready with ${candidate.toUpperCase()}.`)
        return
      } catch (error) {
        lastError = error
        if (candidate === 'webgpu') status('fallback-wasm', 0.45, 'WebGPU could not load this model; falling back to WASM.')
      }
    }
    status('error', 0, 'Neither WebGPU nor WASM could load the local models.')
    throw lastError instanceof Error ? lastError : new Error('Unable to load local ONNX models.')
  })()
  try { await loading } finally { loading = undefined }
}

async function runEmbed(message: Extract<MainToSegmentationWorker, { type: 'embed' }>): Promise<void> {
  try {
    await ensureSessions()
    if (cancelled.delete(message.jobId)) { message.bitmap.close(); return send({ type: 'cancelled', jobId: message.jobId }) }
    const existing = embeddings.get(message.contentHash)
    if (existing) {
      existing.lastUsed = Date.now()
      message.bitmap.close()
      return send({ type: 'embedded', jobId: message.jobId, assetId: message.assetId, contentHash: message.contentHash })
    }
    let input: ort.Tensor
    try { input = bitmapToTensor(message.bitmap) } finally { message.bitmap.close() }
    if (cancelled.delete(message.jobId)) { disposeTensor(input); return send({ type: 'cancelled', jobId: message.jobId }) }
    let outputs: Record<string, ort.Tensor>
    try { outputs = await encoder!.run({ batched_images: input }) } finally { disposeTensor(input) }
    if (cancelled.delete(message.jobId)) { disposeTensor(outputs.image_embeddings); return send({ type: 'cancelled', jobId: message.jobId }) }
    const tensor = outputs.image_embeddings
    if (!tensor) throw new Error('The encoder did not return image_embeddings.')
    embeddings.set(message.contentHash, { tensor, width: message.width, height: message.height, lastUsed: Date.now() })
    trimEmbeddings()
    send({ type: 'embedded', jobId: message.jobId, assetId: message.assetId, contentHash: message.contentHash })
  } catch (error) { sendError(message.jobId, error) }
}

async function runDecode(message: Extract<MainToSegmentationWorker, { type: 'decode' }>): Promise<void> {
  try {
    await ensureSessions()
    const cached = embeddings.get(message.contentHash)
    if (!cached) throw new Error('The image embedding has expired; embed the image again.')
    cached.lastUsed = Date.now()
    if (cancelled.delete(message.jobId)) return send({ type: 'cancelled', jobId: message.jobId })
    const scale = IMAGE_SIZE / Math.max(message.width, message.height)
    const promptPoints: Array<{ x: number; y: number; label: 0 | 1 | 2 | 3 }> = message.points.map((point) => ({ ...point, x: point.x * scale, y: point.y * scale }))
    for (const box of message.boxes) {
      promptPoints.push({ x: box.x * scale, y: box.y * scale, label: 2 })
      promptPoints.push({ x: (box.x + box.width) * scale, y: (box.y + box.height) * scale, label: 3 })
    }
    const pointCoords = new Float32Array(promptPoints.length * 2)
    const pointLabels = new Float32Array(promptPoints.length)
    promptPoints.forEach((point, index) => { pointCoords[index * 2] = point.x; pointCoords[index * 2 + 1] = point.y; pointLabels[index] = point.label })
    const decoderInputs = {
      image_embeddings: cached.tensor,
      batched_point_coords: new ort.Tensor('float32', pointCoords, [1, 1, promptPoints.length, 2]),
      batched_point_labels: new ort.Tensor('float32', pointLabels, [1, 1, promptPoints.length]),
      orig_im_size: new ort.Tensor('int64', new BigInt64Array([BigInt(message.height), BigInt(message.width)]), [2]),
    }
    let outputs: Record<string, ort.Tensor>
    try { outputs = await decoder!.run(decoderInputs, ['output_masks', 'iou_predictions']) } finally {
      Object.entries(decoderInputs).forEach(([name, tensor]) => { if (name !== 'image_embeddings') disposeTensor(tensor) })
    }
    if (cancelled.delete(message.jobId)) { disposeOutputs(outputs); return send({ type: 'cancelled', jobId: message.jobId }) }
    const alpha = alphaFromMasks(outputs, message.width, message.height)
    disposeOutputs(outputs)
    send({ type: 'decoded', jobId: message.jobId, assetId: message.assetId, width: message.width, height: message.height, alpha: alpha.buffer }, [alpha.buffer])
  } catch (error) { sendError(message.jobId, error) }
}

function bitmapToTensor(bitmap: ImageBitmap): ort.Tensor {
  const canvas = new OffscreenCanvas(IMAGE_SIZE, IMAGE_SIZE)
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('Unable to create an offscreen 2D canvas.')
  const scale = IMAGE_SIZE / Math.max(bitmap.width, bitmap.height)
  const width = Math.round(bitmap.width * scale); const height = Math.round(bitmap.height * scale)
  context.drawImage(bitmap, 0, 0, width, height)
  const pixels = context.getImageData(0, 0, IMAGE_SIZE, IMAGE_SIZE).data
  // The EfficientSAM encoder expects batched NCHW input ([1, 3, H, W]) in raw
  // [0, 255]; the model graph resizes to 1024, normalizes, and transposes itself.
  const data = new Float32Array(3 * IMAGE_SIZE * IMAGE_SIZE)
  for (let pixel = 0; pixel < IMAGE_SIZE * IMAGE_SIZE; pixel += 1) {
    for (let channel = 0; channel < 3; channel += 1) data[channel * IMAGE_SIZE * IMAGE_SIZE + pixel] = pixels[pixel * 4 + channel]
  }
  return new ort.Tensor('float32', data, [1, 3, IMAGE_SIZE, IMAGE_SIZE])
}

function alphaFromMasks(outputs: Record<string, ort.Tensor>, width: number, height: number): Uint8Array {
  const masks = outputs.output_masks
  const scores = outputs.iou_predictions
  if (!masks || !(masks.data instanceof Float32Array)) throw new Error('Decoder did not return floating-point masks.')
  const candidates = masks.dims.length >= 4 ? masks.dims[masks.dims.length - 3] : 1
  const maskHeight = masks.dims[masks.dims.length - 2]; const maskWidth = masks.dims[masks.dims.length - 1]
  let winner = 0
  if (scores?.data instanceof Float32Array) for (let index = 1; index < Math.min(candidates, scores.data.length); index += 1) if (scores.data[index] > scores.data[winner]) winner = index
  const alpha = new Uint8Array(width * height)
  const source = masks.data
  for (let y = 0; y < height; y += 1) {
    const sourceY = Math.min(maskHeight - 1, Math.floor(y * maskHeight / height))
    for (let x = 0; x < width; x += 1) {
      const sourceX = Math.min(maskWidth - 1, Math.floor(x * maskWidth / width))
      alpha[y * width + x] = source[winner * maskHeight * maskWidth + sourceY * maskWidth + sourceX] > 0 ? 255 : 0
    }
  }
  return alpha
}

function trimEmbeddings(): void {
  while (embeddings.size > maxEmbeddings) {
    let oldestKey: string | undefined; let oldestTime = Infinity
    embeddings.forEach((entry, key) => { if (entry.lastUsed < oldestTime) { oldestTime = entry.lastUsed; oldestKey = key } })
    if (!oldestKey) return
    disposeTensor(embeddings.get(oldestKey)?.tensor)
    embeddings.delete(oldestKey)
  }
}

async function dispose(): Promise<void> {
  embeddings.forEach((entry) => disposeTensor(entry.tensor)); embeddings.clear(); cancelled.clear()
  await encoder?.release?.(); await decoder?.release?.()
  encoder = undefined; decoder = undefined; backend = undefined
}

const disposeTensor = (tensor: ort.Tensor | undefined): void => { tensor?.dispose?.() }
const disposeOutputs = (outputs: Record<string, ort.Tensor>): void => Object.values(outputs).forEach(disposeTensor)
const sendError = (jobId: string, error: unknown): void => send({ type: 'error', jobId, message: error instanceof Error ? error.message : String(error) })
const send = (message: SegmentationWorkerToMain, transfer?: Transferable[]): void => self.postMessage(message, transfer ?? [])
