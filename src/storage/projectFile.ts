/**
 * Versioned portable project format. A project file is a complete, self-contained
 * scene document plus the local asset and mask bytes it references, base64-encoded
 * into one JSON envelope. It is deliberately distinct from flattened image export
 * (PNG/JPEG/WebP), which renders a snapshot and never moves document data.
 */
import type { SceneDocument } from '../scene/contracts'
import { locatorHash } from '../scene/assetScheme'
import { validateSceneDocument } from '../scene/validate'
import type { StorageService } from './storage'

export const PROJECT_FORMAT = 'meme.boy/project'
export const PROJECT_VERSION = 1 as const
export { locatorHash }

export interface ProjectAssetEntry {
  mimeType: string
  byteLength: number
  width: number
  height: number
  data: string
}

export interface ProjectMaskEntry {
  width: number
  height: number
  revision: number
  data: string
}

export interface ProjectFile {
  format: typeof PROJECT_FORMAT
  version: typeof PROJECT_VERSION
  createdAt: string
  document: SceneDocument
  assets: Record<string, ProjectAssetEntry>
  masks?: Record<string, ProjectMaskEntry>
}

export interface ProjectExportResult {
  blob: Blob
  fileName: string
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function sanitizeFileName(name: string): string {
  const cleaned = name.replace(/[^a-z0-9-_ ]/gi, '').trim().replace(/\s+/g, '-').toLowerCase()
  return cleaned || 'untitled'
}

async function collectMasks(
  document: SceneDocument,
  storage: StorageService,
): Promise<Record<string, ProjectMaskEntry> | undefined> {
  const out: Record<string, ProjectMaskEntry> = {}
  const seen = new Set<string>()
  for (const element of Object.values(document.elements)) {
    if (element.type !== 'raster' || !element.alphaMask) continue
    const mask = element.alphaMask
    if (seen.has(mask.id)) continue
    seen.add(mask.id)
    const record = await storage.getMask(mask.id)
    if (!record) continue
    out[mask.id] = {
      width: record.width,
      height: record.height,
      revision: record.revision,
      data: bytesToBase64(new Uint8Array(await record.blob.arrayBuffer())),
    }
  }
  return Object.keys(out).length ? out : undefined
}

export async function exportProjectFile(
  document: SceneDocument,
  storage: StorageService,
  now = new Date(),
): Promise<ProjectExportResult> {
  const assets: Record<string, ProjectAssetEntry> = {}
  for (const reference of Object.values(document.assets)) {
    const hash = locatorHash(reference.locator)
    if (!hash) continue
    const record = await storage.getAsset(hash)
    if (!record) continue
    assets[hash] = {
      mimeType: record.mimeType,
      byteLength: record.byteLength,
      width: record.width,
      height: record.height,
      data: bytesToBase64(new Uint8Array(await record.blob.arrayBuffer())),
    }
  }

  const envelope: ProjectFile = {
    format: PROJECT_FORMAT,
    version: PROJECT_VERSION,
    createdAt: now.toISOString(),
    document,
    assets,
    ...(await collectMasks(document, storage)),
  }

  const fileName = `${sanitizeFileName(document.name)}.memboy`
  return { blob: new Blob([JSON.stringify(envelope, null, 2)], { type: 'application/json' }), fileName }
}

export interface ProjectImportResult {
  document: SceneDocument
  assetCount: number
  maskCount: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

function validateEnvelope(value: unknown): value is ProjectFile {
  if (!isRecord(value)) return false
  if (value.format !== PROJECT_FORMAT) return false
  if (value.version !== PROJECT_VERSION) return false
  if (!isRecord(value.document) || !isRecord(value.assets)) return false
  return true
}

/**
 * Import a project file: validate the envelope, write any missing asset/mask
 * bytes into the local store (content-hash deduplicated), and return the
 * document with stable `asset://` locators intact.
 */
export async function importProjectFile(file: File, storage: StorageService): Promise<ProjectImportResult> {
  const raw = await file.text()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('Project file is not valid JSON.')
  }
  if (!validateEnvelope(parsed)) {
    throw new Error(`Unsupported project format or version (expected ${PROJECT_FORMAT} v${PROJECT_VERSION}).`)
  }
  if (!validateSceneDocument(parsed.document)) {
    throw new Error('Project file contains a scene document that does not match the current schema.')
  }

  const { document, assets, masks } = parsed
  for (const reference of Object.values(document.assets)) {
    const hash = locatorHash(reference.locator)
    if (hash && !(hash in assets) && !(await storage.hasAsset(hash))) {
      throw new Error(`Project file is missing asset bytes for "${reference.originalName ?? reference.id}".`)
    }
  }

  let assetCount = 0
  for (const [hash, entry] of Object.entries(assets)) {
    if (!(await storage.hasAsset(hash))) {
      const bytes = base64ToBytes(entry.data)
      await storage.putAsset({
        hash,
        blob: new Blob([bytes as BlobPart], { type: entry.mimeType }),
        mimeType: entry.mimeType,
        byteLength: entry.byteLength,
        width: entry.width,
        height: entry.height,
      })
      assetCount += 1
    }
  }

  let maskCount = 0
  if (masks) {
    for (const [id, entry] of Object.entries(masks)) {
      if (!(await storage.getMask(id))) {
        const bytes = base64ToBytes(entry.data)
        await storage.putMask({
          id,
          blob: new Blob([bytes as BlobPart]),
          width: entry.width,
          height: entry.height,
          revision: entry.revision,
        })
        maskCount += 1
      }
    }
  }

  return { document, assetCount, maskCount }
}
