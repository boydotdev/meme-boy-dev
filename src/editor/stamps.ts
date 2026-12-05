/**
 * Default stamps: bundled images that can be dropped straight onto the canvas
 * with one click, without going through the file picker. Assets are referenced
 * by their bundled public URL; the renderer and exporter load plain URLs
 * directly, so no IndexedDB ingestion is needed.
 */
import { asAssetId, type AssetReference } from '../scene/contracts'

export const DEFAULT_STAMPS: AssetReference[] = [
  {
    id: asAssetId('stamp-for-honored-homie'),
    kind: 'image',
    mimeType: 'image/png',
    locator: '/stamps/for_honored_homie.png',
    originalName: 'for_honored_homie.png',
    width: 398,
    height: 592,
  },
]

/** Find a stamp by its asset id or original filename. */
export function findStamp(reference: string): AssetReference | undefined {
  return DEFAULT_STAMPS.find((stamp) => stamp.id === reference || stamp.originalName === reference)
}
