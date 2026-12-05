/**
 * Display adapters: turn scene elements into Pixi content. Each adapter owns
 * its content object's lifetime and never mutates scene or editor state.
 */
import { Assets, Container, Graphics, Sprite, Text, type Texture } from 'pixi.js'
import type { AlphaMaskReference, AssetReference, RasterElement, TextElement } from '../scene/contracts'
import { ASSET_SCHEME } from '../scene/assetScheme'

const RASTER_FALLBACK_SIZE = 128
const RASTER_PLACEHOLDER_FILL = 0x2e2e31

type PixiFontWeight = 'normal' | 'bold' | 'bolder' | 'lighter' | '100' | '200' | '300' | '400' | '500' | '600' | '700' | '800' | '900'

function normalizeFontWeight(weight: TextElement['style']['fontWeight']): PixiFontWeight {
  if (weight === 'normal' || weight === 'bold') return weight
  const rounded = Math.round(weight / 100) * 100
  const clamped = Math.min(900, Math.max(100, rounded))
  return String(clamped) as PixiFontWeight
}

export function buildTextContent(element: TextElement): Container {
  const container = new Container()
  const text = new Text({
    text: element.text,
    style: {
      fontFamily: element.style.fontFamily,
      fontSize: element.style.fontSize,
      fontWeight: normalizeFontWeight(element.style.fontWeight),
      fill: element.style.fill,
      align: element.style.align,
      ...(element.style.stroke ? { stroke: element.style.stroke } : {}),
      ...(element.width ? { wordWrap: true, wordWrapWidth: element.width } : {}),
    },
  })
  text.anchor.set(0, 0)
  if (element.style.background) {
    const { color, padding, radius } = element.style.background
    const card = new Graphics()
      .roundRect(-padding, -padding, text.width + padding * 2, text.height + padding * 2, radius)
      .fill({ color })
    container.addChild(card)
  }
  container.addChild(text)
  return container
}

/**
 * Resolves an asset reference to a URL Pixi can load. Injected by the app so
 * the renderer stays a pure projector: `asset://` locators (bytes owned by the
 * local asset store) resolve through this callback, while plain URLs and data
 * URLs load directly.
 */
export type RasterUrlResolver = (asset: AssetReference) => Promise<string | null>

const loadTexture = (url: string): Promise<Texture> => Assets.load<Texture>({ src: url, parser: 'texture' })

export interface RasterContentHandle {
  container: Container
  /**
   * Swap the alpha mask texture used for display. Pass a texture to show a
   * live erase preview in place of the committed mask; pass null to restore
   * the committed mask (or unmasked) appearance.
   */
  setMaskTexture(texture: Texture | null): void
}

/**
 * Raster adapter. It shows an immediate placeholder sized from the asset
 * reference, then swaps in the resolved texture once the locator loads. An
 * optional per-layer alpha mask is applied as a grayscale Pixi sprite mask:
 * the source bitmap is never modified, only masked for display.
 */
export function buildRasterContent(
  _element: RasterElement,
  asset: AssetReference | undefined,
  resolveUrl?: RasterUrlResolver,
  mask?: AlphaMaskReference,
): RasterContentHandle {
  const container = new Container()
  const width = asset?.width ?? RASTER_FALLBACK_SIZE
  const height = asset?.height ?? RASTER_FALLBACK_SIZE

  const placeholder = new Graphics()
    .rect(0, 0, width, height)
    .fill({ color: RASTER_PLACEHOLDER_FILL })
    .stroke({ color: 0x44444a, width: 1 })
  container.addChild(placeholder)

  let sourceSprite: Sprite | null = null
  let maskSprite: Sprite | null = null
  let committedMaskTexture: Texture | null = null
  let liveMaskTexture: Texture | null = null

  const currentMaskTexture = (): Texture | null => liveMaskTexture ?? committedMaskTexture

  const applyMask = (): void => {
    if (!sourceSprite) return
    const texture = currentMaskTexture()
    if (texture) {
      if (!maskSprite) {
        maskSprite = new Sprite(texture)
        maskSprite.anchor.set(0, 0)
        maskSprite.width = width
        maskSprite.height = height
        container.addChild(maskSprite)
      } else {
        maskSprite.texture = texture
      }
      sourceSprite.setMask({ mask: maskSprite, channel: 'red' })
    } else if (maskSprite) {
      sourceSprite.mask = null
      container.removeChild(maskSprite)
      maskSprite.destroy()
      maskSprite = null
    }
  }

  const setMaskTexture = (texture: Texture | null): void => {
    liveMaskTexture = texture
    applyMask()
  }

  const locator = asset?.locator
  if (locator && asset) {
    const source = locator.startsWith(ASSET_SCHEME)
      ? resolveUrl?.(asset) ?? Promise.resolve(null)
      : Promise.resolve(locator)
    void source.then((url) => {
      if (!url) return
      return loadTexture(url).then((texture) => {
        if (container.destroyed) return
        const sprite = new Sprite(texture)
        sprite.anchor.set(0, 0)
        sprite.width = width
        sprite.height = height
        container.removeChild(placeholder)
        placeholder.destroy()
        sourceSprite = sprite
        container.addChild(sprite)
        applyMask()
      })
    }).catch(() => {
      // Unresolvable locator: keep the placeholder so the element stays visible.
    })
  }

  const maskAsset = mask?.asset
  const maskLocator = maskAsset?.locator
  if (maskLocator && maskAsset) {
    const source = maskLocator.startsWith(ASSET_SCHEME)
      ? resolveUrl?.(maskAsset) ?? Promise.resolve(null)
      : Promise.resolve(maskLocator)
    void source.then((url) => {
      if (!url) return
      return loadTexture(url).then((texture) => {
        if (container.destroyed) return
        committedMaskTexture = texture
        // A live erase preview (if any) keeps precedence over the committed mask.
        if (!liveMaskTexture) applyMask()
      })
    }).catch(() => {
      // Unresolvable mask locator: render the raster unmasked.
    })
  }

  return { container, setMaskTexture }
}
