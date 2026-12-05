/**
 * Versioned on-device persistence. Scene JSON, asset bytes, raster masks, and
 * editor preferences each live in their own IndexedDB object store. Drafts are
 * autosaved on a debounce; a corrupt or version-incompatible draft is preserved
 * in a recovery record instead of being silently dropped.
 */
import type { SceneDocument } from '../scene/contracts'
import { validateSceneDocument } from '../scene/validate'
import { Database } from './idb'

export interface StoredAssetRecord {
  hash: string
  blob: Blob
  mimeType: string
  byteLength: number
  width: number
  height: number
}

export interface StoredMaskRecord {
  id: string
  blob: Blob
  width: number
  height: number
  revision: number
}

export interface DraftRecord {
  key: string
  document: SceneDocument
  savedAt: string
}

export interface PreferencesRecord {
  key: string
  value: unknown
  updatedAt: string
}

export type DraftLoadResult =
  | { status: 'ok'; document: SceneDocument; savedAt: string }
  | { status: 'empty' }
  | { status: 'corrupt'; error: string; raw: string; recoveredAt: string }

export interface RecoveryRecord {
  key: string
  raw: string
  reason: string
  savedAt: string
}

const DRAFT_KEY = 'current'
const PREFS_KEY = 'editor'
const RECOVERY_PREFIX = 'recovery:'

/**
 * The pre-transparency default background. The editor has no background editor,
 * so a solid #f6f3eb background in a saved draft is always the untouched legacy
 * default — migrate it to transparent so the canvas no longer opens on the
 * solid off-white square.
 */
const LEGACY_DEFAULT_BACKGROUND_COLOR = '#f6f3eb'

function migrateLegacyBackground(document: SceneDocument): SceneDocument {
  const background = document.background
  if (background && background.transparent === false && background.color === LEGACY_DEFAULT_BACKGROUND_COLOR) {
    return { ...document, background: { ...background, transparent: true } }
  }
  return document
}

export class StorageService {
  private constructor(private readonly db: Database) {}

  static async open(): Promise<StorageService> {
    return new StorageService(await Database.open())
  }

  close(): void {
    this.db.close()
  }

  // --- Assets ---------------------------------------------------------------

  getAsset(hash: string): Promise<StoredAssetRecord | undefined> {
    return this.db.get<StoredAssetRecord>('assets', hash)
  }

  hasAsset(hash: string): Promise<boolean> {
    return this.db.get('assets', hash).then((record) => record !== undefined)
  }

  putAsset(record: StoredAssetRecord): Promise<void> {
    return this.db.put('assets', record)
  }

  deleteAsset(hash: string): Promise<void> {
    return this.db.delete('assets', hash)
  }

  getAllAssets(): Promise<StoredAssetRecord[]> {
    return this.db.getAll<StoredAssetRecord>('assets')
  }

  // --- Masks ----------------------------------------------------------------

  getMask(id: string): Promise<StoredMaskRecord | undefined> {
    return this.db.get<StoredMaskRecord>('masks', id)
  }

  putMask(record: StoredMaskRecord): Promise<void> {
    return this.db.put('masks', record)
  }

  deleteMask(id: string): Promise<void> {
    return this.db.delete('masks', id)
  }

  getAllMasks(): Promise<StoredMaskRecord[]> {
    return this.db.getAll<StoredMaskRecord>('masks')
  }

  // --- Drafts ---------------------------------------------------------------

  /** Load the autosaved draft with an explicit corrupt/incompatible outcome. */
  async loadDraft(): Promise<DraftLoadResult> {
    const record = await this.db.get<DraftRecord>('drafts', DRAFT_KEY)
    if (!record) return { status: 'empty' }
    const raw = JSON.stringify(record.document, null, 2)
    const version = (record.document as { version?: unknown } | null)?.version
    if (!validateSceneDocument(record.document)) {
      const reason = `Draft failed structural validation (scene version ${String(version ?? 'unknown')}).`
      const recoveredAt = await this.saveRecovery(raw, reason)
      // Move the broken draft out of the autosave slot so it cannot re-trigger
      // a duplicate recovery record on every load. The recovery record keeps it.
      await this.db.delete('drafts', DRAFT_KEY)
      return { status: 'corrupt', error: reason, raw, recoveredAt }
    }
    const document = migrateLegacyBackground(record.document)
    if (document !== record.document) await this.saveDraft(document, record.savedAt)
    return { status: 'ok', document, savedAt: record.savedAt }
  }

  saveDraft(document: SceneDocument, savedAt = new Date().toISOString()): Promise<void> {
    return this.db.put('drafts', { key: DRAFT_KEY, document, savedAt } satisfies DraftRecord)
  }

  /** Keep a recoverable copy of an unparseable draft; returns the recovery key. */
  async saveRecovery(raw: string, reason: string): Promise<string> {
    const key = `${RECOVERY_PREFIX}${Date.now().toString(36)}`
    await this.db.put('drafts', { key, raw, reason, savedAt: new Date().toISOString() } satisfies RecoveryRecord)
    return key
  }

  listRecoveryRecords(): Promise<RecoveryRecord[]> {
    return this.db.getAllKeys('drafts').then((keys) => {
      const recoveryKeys = keys
        .filter((key): key is string => typeof key === 'string' && key.startsWith(RECOVERY_PREFIX))
        .slice(-10)
      return Promise.all(recoveryKeys.map((key) => this.db.get<RecoveryRecord>('drafts', key).then((r) => r!)))
    })
  }

  // --- Preferences ----------------------------------------------------------

  async loadPreferences(): Promise<unknown> {
    const record = await this.db.get<PreferencesRecord>('prefs', PREFS_KEY)
    return record?.value
  }

  savePreferences(value: unknown, updatedAt = new Date().toISOString()): Promise<void> {
    return this.db.put('prefs', { key: PREFS_KEY, value, updatedAt } satisfies PreferencesRecord)
  }
}
