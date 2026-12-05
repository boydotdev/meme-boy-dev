import { SCENE_DOCUMENT_VERSION, type SceneDocument } from './contracts'

export function createEmptyDocument(now = new Date()): SceneDocument {
  const timestamp = now.toISOString()

  return {
    version: SCENE_DOCUMENT_VERSION,
    id: 'scene-untitled',
    name: 'Untitled meme',
    createdAt: timestamp,
    updatedAt: timestamp,
    size: { width: 1080, height: 1080 },
    background: { color: '#f6f3eb', transparent: true },
    assets: {},
    elements: {},
    rootOrder: [],
  }
}
