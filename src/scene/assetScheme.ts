/**
 * Content-addressed locator scheme shared by the asset store, the renderer,
 * and the portable project format. A scene never references raw bytes; it
 * references `asset://<content-hash>` and the asset service owns the bytes.
 */
export const ASSET_SCHEME = 'asset://'

/** Extract the content-hash key from an `asset://<hash>` locator, or null. */
export function locatorHash(locator: string): string | null {
  return locator.startsWith(ASSET_SCHEME) ? locator.slice(ASSET_SCHEME.length) : null
}
