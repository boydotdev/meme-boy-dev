import { useEffect, useRef } from 'react'
import type { SceneDocument } from '../scene/contracts'
import { PixiSceneRenderer } from '../renderer/pixiRenderer'
import type { RasterUrlResolver } from '../renderer/adapters'
import { EditorController } from './EditorController'
import type { EditorState } from './contracts'
import type { RasterAssetStore } from '../services/assets'
import type { SniperEngine } from '../services/sniper'

interface PixiCanvasProps {
  document: SceneDocument
  resolveAssetUrl?: RasterUrlResolver
  assets?: RasterAssetStore
  sniper?: SniperEngine
  onReady?: (controller: EditorController) => void
  onDocumentChange?: (document: SceneDocument) => void
  onEditorChange?: (editor: EditorState) => void
}

export function PixiCanvas({ document, resolveAssetUrl, assets, sniper, onReady, onDocumentChange, onEditorChange }: PixiCanvasProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const controllerRef = useRef<EditorController | null>(null)

  const documentRef = useRef(document)
  const callbacksRef = useRef({ onReady, onDocumentChange, onEditorChange, resolveAssetUrl, assets, sniper })
  callbacksRef.current = { onReady, onDocumentChange, onEditorChange, resolveAssetUrl, assets, sniper }

  useEffect(() => {
    documentRef.current = document
    controllerRef.current?.syncDocument(document)
  }, [document])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    const renderer = new PixiSceneRenderer(callbacksRef.current.resolveAssetUrl)
    const controller = new EditorController({
      renderer,
      host,
      initialDocument: documentRef.current,
      assets: callbacksRef.current.assets,
      sniper: callbacksRef.current.sniper,
      onDocumentChange: (next) => callbacksRef.current.onDocumentChange?.(next),
      onEditorChange: (next) => callbacksRef.current.onEditorChange?.(next),
    })
    controllerRef.current = controller

    let disposed = false
    void renderer.mount(host).then(() => {
      if (disposed) {
        renderer.destroy()
        return
      }
      controller.fitToView()
      controller.render()
      callbacksRef.current.onReady?.(controller)
    })

    const onPointerDown = (event: PointerEvent) => controller.handlePointerDown(event)
    const onPointerMove = (event: PointerEvent) => controller.handlePointerMove(event)
    const onPointerUp = (event: PointerEvent) => controller.handlePointerUp(event)
    const onPointerCancel = (event: PointerEvent) => controller.handlePointerCancel(event)
    const onPointerLeave = () => controller.handlePointerLeave()
    const onWheel = (event: WheelEvent) => controller.handleWheel(event)
    const onContextMenu = (event: MouseEvent) => controller.handleContextMenu(event)
    const onKeyDown = (event: KeyboardEvent) => controller.handleKeyDown(event)
    const onKeyUp = (event: KeyboardEvent) => controller.handleKeyUp(event)
    const onCopy = (event: ClipboardEvent) => controller.handleCopy(event)
    const onCut = (event: ClipboardEvent) => controller.handleCut(event)
    const onPaste = (event: ClipboardEvent) => controller.handlePaste(event)

    host.addEventListener('pointerdown', onPointerDown)
    host.addEventListener('pointermove', onPointerMove)
    host.addEventListener('pointerup', onPointerUp)
    host.addEventListener('pointercancel', onPointerCancel)
    host.addEventListener('pointerleave', onPointerLeave)
    host.addEventListener('wheel', onWheel, { passive: false })
    host.addEventListener('contextmenu', onContextMenu)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('copy', onCopy)
    window.addEventListener('cut', onCut)
    window.addEventListener('paste', onPaste)

    return () => {
      disposed = true
      host.removeEventListener('pointerdown', onPointerDown)
      host.removeEventListener('pointermove', onPointerMove)
      host.removeEventListener('pointerup', onPointerUp)
      host.removeEventListener('pointercancel', onPointerCancel)
      host.removeEventListener('pointerleave', onPointerLeave)
      host.removeEventListener('wheel', onWheel)
      host.removeEventListener('contextmenu', onContextMenu)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('copy', onCopy)
      window.removeEventListener('cut', onCut)
      window.removeEventListener('paste', onPaste)
      controllerRef.current = null
      controller.destroy()
      renderer.destroy()
    }
  }, [])

  return <div className="pixi-host" ref={hostRef} aria-label="Meme canvas" />
}
