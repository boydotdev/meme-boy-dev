/**
 * Local, on-device asset intake. Files are decoded with the browser's native
 * decoders, hashed with SHA-256, deduplicated by content hash, and stored as
 * raw bytes in IndexedDB. The scene document only ever carries a stable
 * `asset://<hash>` locator; bytes never leave the device.
 */
import { asAssetId, type AssetReference } from '../scene/contracts'
import { ASSET_SCHEME, locatorHash } from '../scene/assetScheme'
import type { StorageService } from '../storage/storage'
import { RasterAssetEvents, type AssetIntakeRequest, type GeneratedAssetRecord, type RasterAssetStore } from './assets'

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource)
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function sniffMimeType(bytes: Uint8Array): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif'
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return 'image/webp'
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp'
  return 'application/octet-stream'
}

/** Decode dimensions without ever touching the document; native codecs only. */
async function decodeDimensions(blob: Blob): Promise<{ width: number; height: number }> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob)
      const result = { width: bitmap.width, height: bitmap.height }
      bitmap.close()
      return result
    } catch {
      // Fall through to the <img> path for codecs createImageBitmap rejects.
    }
  }
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob)
    const image = new Image()
    image.onload = () => {
      URL.revokeObjectURL(url)
      resolve({ width: image.naturalWidth, height: image.naturalHeight })
    }
    image.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('Unsupported image format.'))
    }
    image.src = url
  })
}

export class LocalAssetService implements RasterAssetStore {
  private readonly byHash = new Map<string, AssetReference>()
  private readonly urlCache = new Map<string, string>()

  constructor(
    private readonly storage: StorageService,
    private readonly events: RasterAssetEvents = new RasterAssetEvents(),
  ) {}

  get rasterEvents(): RasterAssetEvents {
    return this.events
  }

  async import(request: AssetIntakeRequest): Promise<AssetReference> {
    const bytes = new Uint8Array(await request.file.arrayBuffer())
    const hash = await sha256Hex(bytes)
    const locator = `${ASSET_SCHEME}${hash}`

    const known = this.byHash.get(hash)
    if (known) {
      this.events.emit(known)
      return known
    }

    const stored = await this.storage.getAsset(hash)
    const mimeType = request.file.type || stored?.mimeType || sniffMimeType(bytes)
    let width = stored?.width
    let height = stored?.height

    if (!stored) {
      const blob = new Blob([bytes as BlobPart], { type: mimeType })
      const dimensions = await decodeDimensions(blob)
      width = dimensions.width
      height = dimensions.height
      await this.storage.putAsset({
        hash,
        blob,
        mimeType,
        byteLength: bytes.byteLength,
        width,
        height,
      })
    }

    const reference: AssetReference = {
      id: asAssetId(`asset-${hash.slice(0, 16)}`),
      kind: 'image',
      mimeType,
      locator,
      originalName: request.file.name || 'pasted-image',
      byteLength: bytes.byteLength,
      width,
      height,
    }

    this.byHash.set(hash, reference)
    this.events.emit(reference)
    return reference
  }

  async store(record: GeneratedAssetRecord): Promise<AssetReference> {
    const bytes = new Uint8Array(await record.blob.arrayBuffer())
    const hash = await sha256Hex(bytes)
    const known = this.byHash.get(hash)
    if (known) return known

    const locator = `${ASSET_SCHEME}${hash}`
    if (!(await this.storage.getAsset(hash))) {
      await this.storage.putAsset({
        hash,
        blob: record.blob,
        mimeType: record.mimeType,
        byteLength: bytes.byteLength,
        width: record.width,
        height: record.height,
      })
    }

    const reference: AssetReference = {
      id: asAssetId(`asset-${hash.slice(0, 16)}`),
      kind: 'image',
      mimeType: record.mimeType,
      locator,
      originalName: record.originalName,
      byteLength: bytes.byteLength,
      width: record.width,
      height: record.height,
    }

    this.byHash.set(hash, reference)
    return reference
  }

  async readBytes(asset: AssetReference): Promise<Uint8Array> {
    if (asset.locator.startsWith('data:')) {
      const encoded = asset.locator.slice(asset.locator.indexOf(',') + 1)
      const binary = atob(encoded)
      return Uint8Array.from(binary, (character) => character.charCodeAt(0))
    }
    return new Uint8Array(await (await this.resolve(asset)).arrayBuffer())
  }

  async writeRaster(record: { bytes: Uint8Array; mimeType: string; width: number; height: number; originalName?: string }): Promise<AssetReference> {
    return this.store({ ...record, blob: new Blob([record.bytes as BlobPart], { type: record.mimeType }) })
  }

  async resolve(asset: AssetReference): Promise<Blob> {
    const hash = locatorHash(asset.locator)
    if (!hash) throw new Error(`Asset ${asset.id} does not use the local asset scheme.`)
    const record = await this.storage.getAsset(hash)
    if (!record) throw new Error(`Asset bytes for ${asset.id} are missing from the local store.`)
    return record.blob
  }

  /** Cached object URL for the raster adapter. URLs live for the page lifetime. */
  async resolveUrl(asset: AssetReference): Promise<string> {
    const cached = this.urlCache.get(asset.id)
    if (cached) return cached
    const blob = await this.resolve(asset)
    const url = URL.createObjectURL(blob)
    this.urlCache.set(asset.id, url)
    return url
  }

  revokeUrls(): void {
    for (const url of this.urlCache.values()) URL.revokeObjectURL(url)
    this.urlCache.clear()
  }
}
