/**
 * Structural validation for persisted scene documents. Kept deliberately free
 * of Pixi/DOM types so corrupt or version-incompatible drafts can be detected
 * before they reach the editor, and an explicit recovery path can salvage them.
 */
import { SCENE_DOCUMENT_VERSION, type SceneDocument, type SceneElement } from './contracts'

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object'

const isString = (value: unknown): value is string => typeof value === 'string'
const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean'

function validTransform(value: unknown): boolean {
  return (
    isRecord(value) &&
    isNumber(value.a) && isNumber(value.b) && isNumber(value.c) &&
    isNumber(value.d) && isNumber(value.tx) && isNumber(value.ty)
  )
}

function validAsset(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (!isString(value.id) || !isString(value.kind)) return false
  if (value.kind !== 'image' && value.kind !== 'font' && value.kind !== 'binary') return false
  if (!isString(value.mimeType) || !isString(value.locator)) return false
  if (value.width !== undefined && !isNumber(value.width)) return false
  if (value.height !== undefined && !isNumber(value.height)) return false
  if (value.byteLength !== undefined && !isNumber(value.byteLength)) return false
  return true
}

function validAlphaMask(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (!isString(value.id) || !validAsset(value.asset)) return false
  if (!isNumber(value.width) || !isNumber(value.height) || !isNumber(value.revision)) return false
  return true
}

function validElement(value: unknown): value is SceneElement {
  if (!isRecord(value)) return false
  if (!isString(value.id) || !isString(value.type)) return false
  if (!isString(value.name) || !validTransform(value.transform)) return false
  if (!isNumber(value.zIndex) || !isBoolean(value.visible) || !isBoolean(value.locked) || !isNumber(value.opacity)) return false
  if (value.type === 'raster') {
    return isString(value.assetId) && (value.alphaMask === undefined || validAlphaMask(value.alphaMask))
  }
  if (value.type === 'text') return isString(value.text) && isRecord(value.style)
  if (value.type === 'group') return Array.isArray(value.childIds) && value.childIds.every(isString)
  return false
}

/**
 * Validate a persisted scene document against the current schema. Incompatible
 * versions, malformed elements, dangling ids, and invalid transforms all fail.
 */
export function validateSceneDocument(value: unknown): value is SceneDocument {
  if (!isRecord(value)) return false
  if (value.version !== SCENE_DOCUMENT_VERSION) return false
  if (!isString(value.id) || !isString(value.name)) return false
  if (!isString(value.createdAt) || !isString(value.updatedAt)) return false
  if (!isRecord(value.size) || !isNumber(value.size.width) || !isNumber(value.size.height)) return false
  if (!isRecord(value.background) || !isString(value.background.color) || !isBoolean(value.background.transparent)) return false
  if (!isRecord(value.assets)) return false
  if (!isRecord(value.elements)) return false
  if (!Array.isArray(value.rootOrder) || !value.rootOrder.every(isString)) return false

  for (const asset of Object.values(value.assets)) {
    if (!validAsset(asset)) return false
  }
  for (const element of Object.values(value.elements)) {
    if (!validElement(element)) return false
  }
  for (const id of value.rootOrder) {
    if (!(id in value.elements)) return false
  }
  for (const element of Object.values(value.elements) as SceneElement[]) {
    if (element.type === 'group') {
      for (const childId of element.childIds) {
        if (!(childId in value.elements)) return false
      }
    }
  }
  return true
}
