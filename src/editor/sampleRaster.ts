/**
 * An original, procedurally generated raster used to exercise the raster
 * display adapter and the transform core without shipping third-party artwork.
 */
import { asAssetId, type AssetReference } from '../scene/contracts'

export function createSampleRasterAsset(): AssetReference {
  const width = 520
  const height = 360
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (ctx) {
    const gradient = ctx.createLinearGradient(0, 0, width, height)
    gradient.addColorStop(0, '#ff503c')
    gradient.addColorStop(0.5, '#ffd23c')
    gradient.addColorStop(1, '#2f6bff')
    ctx.fillStyle = gradient
    ctx.fillRect(0, 0, width, height)

    ctx.fillStyle = 'rgba(255, 255, 255, 0.92)'
    ctx.beginPath()
    ctx.arc(width * 0.72, height * 0.42, 74, 0, Math.PI * 2)
    ctx.fill()

    ctx.fillStyle = '#1b1b1d'
    ctx.font = '700 28px Inter, sans-serif'
    ctx.fillText('meme.boy.dev', 28, 56)
  }

  return {
    id: asAssetId(`asset-sample-${Date.now().toString(36)}`),
    kind: 'image',
    mimeType: 'image/png',
    locator: canvas.toDataURL('image/png'),
    originalName: 'sample.png',
    width,
    height,
  }
}
