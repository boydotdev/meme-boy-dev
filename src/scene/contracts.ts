/**
 * The persistent editor model. These contracts deliberately contain no Pixi,
 * DOM, Blob, or ImageBitmap instances so documents can be saved and replayed.
 */
export const SCENE_DOCUMENT_VERSION = 1 as const

declare const brand: unique symbol
type Brand<Value, Name extends string> = Value & { readonly [brand]: Name }

export type SceneElementId = Brand<string, 'SceneElementId'>
export type AssetId = Brand<string, 'AssetId'>
export type CommandId = Brand<string, 'CommandId'>
export type AlphaMaskId = Brand<string, 'AlphaMaskId'>

export const asSceneElementId = (value: string): SceneElementId => value as SceneElementId
export const asAssetId = (value: string): AssetId => value as AssetId
export const asCommandId = (value: string): CommandId => value as CommandId
export const asAlphaMaskId = (value: string): AlphaMaskId => value as AlphaMaskId

export interface Point {
  x: number
  y: number
}

/** Affine matrix in Canvas/Pixi order: [a c tx; b d ty; 0 0 1]. */
export interface AffineTransform {
  a: number
  b: number
  c: number
  d: number
  tx: number
  ty: number
}

export const IDENTITY_TRANSFORM: AffineTransform = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 }

export interface AssetReference {
  id: AssetId
  kind: 'image' | 'font' | 'binary'
  mimeType: string
  /** Stable local key or remote URL; byte storage is owned by the asset service. */
  locator: string
  originalName?: string
  byteLength?: number
  width?: number
  height?: number
}

export interface AlphaMaskReference {
  id: AlphaMaskId
  /** A grayscale, raster-space mask associated with the raster asset dimensions. */
  asset: AssetReference
  width: number
  height: number
  revision: number
}

export interface ElementBase {
  id: SceneElementId
  name: string
  transform: AffineTransform
  zIndex: number
  visible: boolean
  locked: boolean
  opacity: number
}

export interface RasterElement extends ElementBase {
  type: 'raster'
  assetId: AssetId
  /** Optional non-destructive matte, in source-raster coordinates. */
  alphaMask?: AlphaMaskReference
}

export interface TextElement extends ElementBase {
  type: 'text'
  text: string
  style: {
    fontFamily: string
    fontSize: number
    fontWeight: number | 'normal' | 'bold'
    fill: string
    align: 'left' | 'center' | 'right'
    stroke?: { color: string; width: number }
    /** Optional serializable card behind text, rendered by every scene target. */
    background?: { color: string; padding: number; radius: number }
  }
  width?: number
}

export interface GroupElement extends ElementBase {
  type: 'group'
  /** Child ordering is explicit and independent from object insertion order. */
  childIds: SceneElementId[]
}

export type SceneElement = RasterElement | TextElement | GroupElement

export interface SceneDocument {
  version: typeof SCENE_DOCUMENT_VERSION
  id: string
  name: string
  createdAt: string
  updatedAt: string
  size: { width: number; height: number }
  background: { color: string; transparent: boolean }
  assets: Record<AssetId, AssetReference>
  elements: Record<SceneElementId, SceneElement>
  /** Paint order from back to front. IDs are stable across reorder operations. */
  rootOrder: SceneElementId[]
}
