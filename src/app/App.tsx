import { useEffect, useMemo, useRef, useState } from 'react'
import { DEFAULT_EDITOR_STATE, type EditorState, type EditorTool } from '../editor/contracts'
import { PixiCanvas } from '../editor/PixiCanvas'
import { SniperPanel } from '../editor/SniperPanel'
import { LunaPanel } from './LunaPanel'
import type { EditorController } from '../editor/EditorController'
import { createEmptyDocument } from '../scene/document'
import type { SceneDocument, SceneElement, SceneElementId, TextElement } from '../scene/contracts'
import { decomposeTransform } from '../geometry/transforms'
import { StorageService } from '../storage/storage'
import { LocalAssetService } from '../services/localAssetService'
import { createBrowserSegmentationService } from '../services/segmentation/browserSegmentationService'
import { BrowserSniperEngine } from '../services/sniper'
import type { AssetEmbeddingReadiness, SegmentationStatus } from '../services/segmentation'
import { exportProjectFile, importProjectFile } from '../storage/projectFile'
import { exportScene, type ImageExportFormat } from '../services/sceneExport'

const tools: Array<{ id: EditorTool; label: string; glyph: string; hint: string }> = [
  { id: 'select', label: 'Move · resize · pan', glyph: '↖', hint: 'V' },
  { id: 'text', label: 'Add text', glyph: 'T', hint: 'T then click' },
  { id: 'sniper', label: 'Sniper segment', glyph: '', hint: 'S' },
  { id: 'eraser', label: 'Erase selected raster', glyph: '', hint: 'E' },
  { id: 'split', label: 'Split erased raster', glyph: '⊘', hint: '—' },
  { id: 'crop', label: 'Crop (coming soon)', glyph: '⌗', hint: '—' },
  { id: 'mask-brush', label: 'Mask brush (coming soon)', glyph: '◉', hint: '—' },
]

/** Original crosshair/sniper scope mark for the tool rail. */
function SniperIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
      <circle cx="12" cy="12" r="7.2" />
      <path d="M12 1.8v3.4M12 18.8v3.4M1.8 12h3.4M18.8 12h3.4" />
      <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
    </svg>
  )
}

/** Eraser glyph for the tool rail. */
function EraserIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21" />
      <path d="M22 21H7" />
      <path d="m5 11 9 9" />
    </svg>
  )
}

interface LayerRow { id: SceneElementId; name: string; type: SceneElement['type']; depth: number; visible: boolean; locked: boolean }
interface RecoveryNotice { reason: string; raw: string; recoveredAt: string }
type SaveState = 'idle' | 'saved'

function flattenLayers(document: SceneDocument): LayerRow[] {
  const rows: LayerRow[] = []
  const visit = (id: SceneElementId, depth: number): void => {
    const element = document.elements[id]
    if (!element) return
    rows.unshift({ id, name: element.name, type: element.type, depth, visible: element.visible, locked: element.locked })
    if (element.type === 'group') [...element.childIds].reverse().forEach((child) => visit(child, depth + 1))
  }
  [...document.rootOrder].reverse().forEach((id) => visit(id, 0))
  return rows
}

function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob)
  const anchor = globalThis.document.createElement('a')
  anchor.href = url; anchor.download = fileName; anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

const iconFor = (type: SceneElement['type']) => type === 'text' ? 'T' : type === 'group' ? '□' : '▧'

export function App() {
  const [document, setDocument] = useState<SceneDocument>(createEmptyDocument)
  const [editor, setEditor] = useState<EditorState>(DEFAULT_EDITOR_STATE)
  const [recovery, setRecovery] = useState<RecoveryNotice | null>(null)
  const [saveState, setSaveState] = useState<SaveState>('idle')
  const [dropActive, setDropActive] = useState(false)
  const [booted, setBooted] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const [lunaOpen, setLunaOpen] = useState(false)
  const [exportFormat, setExportFormat] = useState<ImageExportFormat>('png')
  const [exportScale, setExportScale] = useState(1)
  const [exportTransparent, setExportTransparent] = useState(false)
  const [exportSelection, setExportSelection] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [draggedLayer, setDraggedLayer] = useState<SceneElementId | null>(null)
  const [segStatus, setSegStatus] = useState<SegmentationStatus | null>(null)
  const [readiness, setReadiness] = useState<Record<string, AssetEmbeddingReadiness>>({})
  const [brushSize, setBrushSize] = useState(24)

  const controllerRef = useRef<EditorController | null>(null)
  const storageRef = useRef<StorageService | null>(null)
  const assetRef = useRef<LocalAssetService | null>(null)
  const segmentationRef = useRef<ReturnType<typeof createBrowserSegmentationService> | null>(null)
  const sniperRef = useRef<BrowserSniperEngine | null>(null)
  const imageInputRef = useRef<HTMLInputElement>(null)
  const projectInputRef = useRef<HTMLInputElement>(null)
  const saveTimerRef = useRef<number | null>(null)
  const prefTimerRef = useRef<number | null>(null)
  const pendingPrefsRef = useRef<{ viewport?: { zoom: number; pan: { x: number; y: number } }; tool?: EditorTool } | null>(null)
  const dragDepthRef = useRef(0)

  useEffect(() => {
    let disposed = false
    let unsubscribeStatus: (() => void) | undefined
    let unsubscribeReadiness: (() => void) | undefined
    void (async () => {
      try {
        const storage = await StorageService.open()
        if (disposed) return storage.close()
        storageRef.current = storage; assetRef.current = new LocalAssetService(storage)
        const segmentation = createBrowserSegmentationService({
          assets: assetRef.current,
          rasterEvents: assetRef.current.rasterEvents,
        })
        segmentationRef.current = segmentation
        sniperRef.current = new BrowserSniperEngine(segmentation, assetRef.current, assetRef.current)
        unsubscribeStatus = segmentation.subscribe((status) => setSegStatus(status))
        unsubscribeReadiness = segmentation.subscribeAssetReadiness((state) => setReadiness((previous) => ({ ...previous, [state.assetId]: state })))
        const result = await storage.loadDraft()
        if (result.status === 'ok') setDocument(result.document)
        else if (result.status === 'corrupt') setRecovery({ reason: result.error, raw: result.raw, recoveredAt: result.recoveredAt })
        const prefs = await storage.loadPreferences()
        if (prefs && typeof prefs === 'object' && !Array.isArray(prefs)) {
          const record = prefs as { viewport?: EditorState['viewport']; tool?: EditorTool }
          pendingPrefsRef.current = { viewport: record.viewport, tool: record.tool }
        }
      } catch { /* The editor stays fully usable when IndexedDB is unavailable. */ }
      finally { if (!disposed) setBooted(true) }
    })()
    return () => {
      disposed = true
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current)
      if (prefTimerRef.current !== null) window.clearTimeout(prefTimerRef.current)
      unsubscribeStatus?.()
      unsubscribeReadiness?.()
      segmentationRef.current?.dispose()
      sniperRef.current = null
      assetRef.current?.revokeUrls(); storageRef.current?.close()
    }
  }, [])

  const onEditorChange = (next: EditorState) => {
    setEditor(next)
    if (prefTimerRef.current !== null) window.clearTimeout(prefTimerRef.current)
    prefTimerRef.current = window.setTimeout(() => void storageRef.current?.savePreferences({ viewport: next.viewport, tool: next.tool }), 500)
  }
  const onDocumentChange = (next: SceneDocument) => {
    setDocument(next); setSaveState('idle')
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current)
    saveTimerRef.current = window.setTimeout(() => void storageRef.current?.saveDraft(next).then(() => setSaveState('saved')), 700)
  }
  const selectedIds = editor.selection.selectedIds
  const active = editor.selection.activeId ? document.elements[editor.selection.activeId] : undefined
  const activeText = active?.type === 'text' ? active : null
  const activeTransform = active ? decomposeTransform(active.transform) : null
  const rows = useMemo(() => flattenLayers(document), [document])
  const sniperTargetElement = editor.sniper.targetElementId ? document.elements[editor.sniper.targetElementId] : undefined
  const sniperTargetAsset = sniperTargetElement?.type === 'raster' ? document.assets[sniperTargetElement.assetId] : undefined
  const sniperReadiness = sniperTargetAsset ? readiness[sniperTargetAsset.id] : undefined
  const sniperConfirmEnabled = Boolean(sniperTargetAsset) && segStatus?.phase === 'ready' && sniperReadiness?.phase === 'ready' && editor.sniper.mask.phase === 'ready' && !editor.sniper.extracting
  const segmentationMessage = segStatus?.phase === 'unsupported' ? 'Segmentation needs WebAssembly and OffscreenCanvas in this browser.' : segStatus?.backend === 'wasm' ? 'Using private WASM segmentation (WebGPU unavailable).' : null

  const importFiles = (files: FileList | File[], source: 'drop' | 'paste' | 'file-picker') => void controllerRef.current?.importFiles(Array.from(files), source)
  const selectLayer = (id: SceneElementId, additive: boolean) => {
    const next = additive ? (selectedIds.includes(id) ? selectedIds.filter((item) => item !== id) : [...selectedIds, id]) : [id]
    controllerRef.current?.selectOnly(next)
  }
  const updateText = (patch: Partial<Pick<TextElement, 'text' | 'style' | 'width'>>) => activeText && controllerRef.current?.updateTextElement(activeText.id, patch)
  const updateStyle = (patch: Partial<TextElement['style']>) => activeText && updateText({ style: { ...activeText.style, ...patch } })
  const exportImage = async (copy = false) => {
    setExporting(true)
    try {
      const result = await exportScene(document, { format: exportFormat, scale: exportScale, transparent: exportFormat !== 'jpeg' && exportTransparent, selectionIds: exportSelection ? selectedIds : undefined, resolveAssetUrl: assetRef.current ? (asset) => assetRef.current!.resolveUrl(asset) : undefined })
      if (copy && navigator.clipboard && 'ClipboardItem' in window) await navigator.clipboard.write([new ClipboardItem({ [result.blob.type]: result.blob })])
      else downloadBlob(result.blob, result.fileName)
      setExportOpen(false)
    } catch (error) { window.alert(error instanceof Error ? error.message : 'Could not export the image.') }
    finally { setExporting(false) }
  }

  return <main className="editor-shell">
    <header className="topbar">
      <a className="wordmark" href="/" aria-label="meme.boy.dev home">meme<span>.boy.dev</span></a>
      <div className="document-title"><span className="status-dot" />{document.name}<small>{saveState === 'saved' ? 'saved' : 'local draft'}</small></div>
      <div className="topbar-actions">
        <button className="icon-button" title="Undo (⌘Z)" onClick={() => controllerRef.current?.undo()} disabled={!controllerRef.current?.canUndo}>↶</button>
        <button className="icon-button" title="Redo (⌘⇧Z)" onClick={() => controllerRef.current?.redo()} disabled={!controllerRef.current?.canRedo}>↷</button>
        <button className="quiet-button import-button" title="Import images from your device" onClick={() => imageInputRef.current?.click()}>Import</button>
        <button className="primary-button" title="Export a flattened image" onClick={() => setExportOpen(true)}>Export</button>
      </div>
    </header>
    {recovery && <div className="recovery-banner" role="alert">Draft recovery available: {recovery.reason}<button onClick={() => downloadBlob(new Blob([recovery.raw]), `recovered-${recovery.recoveredAt}.json`)}>Download</button><button onClick={() => setRecovery(null)}>Dismiss</button></div>}
    {segmentationMessage && <div className="recovery-banner" role="status">{segmentationMessage}</div>}
    <aside className="toolbar" aria-label="Tools">
      {tools.map((tool) => <button key={tool.id} className={editor.tool === tool.id ? 'tool active' : 'tool'} onClick={() => tool.id === 'split' ? void controllerRef.current?.splitSelectedRaster() : controllerRef.current?.setTool(tool.id)} title={`${tool.label} · ${tool.hint}`} aria-label={tool.label}>{tool.id === 'sniper' ? <SniperIcon /> : tool.id === 'eraser' ? <EraserIcon /> : tool.glyph}</button>)}
      <span className="toolbar-divider" />
      <button className={lunaOpen ? 'tool active' : 'tool'} title="Generate images with Luna" aria-label="Generate images with Luna" onClick={() => setLunaOpen((open) => !open)}>✦</button>
      <button className="tool" title="Add the Honored Homie stamp" aria-label="Add Honored Homie stamp" onClick={() => controllerRef.current?.addStamp()}><img className="stamp-icon" src="/stamps/for_honored_homie.png" alt="" draggable={false} /></button>
      <button className="tool" title="Import images (drop or paste also works)" onClick={() => imageInputRef.current?.click()}>＋</button>
    </aside>
    <section className="workspace" onDragEnter={(event) => { event.preventDefault(); dragDepthRef.current += 1; setDropActive(true) }} onDragOver={(event) => event.preventDefault()} onDragLeave={() => { dragDepthRef.current = Math.max(0, dragDepthRef.current - 1); if (!dragDepthRef.current) setDropActive(false) }} onDrop={(event) => { event.preventDefault(); dragDepthRef.current = 0; setDropActive(false); if (event.dataTransfer.files.length) importFiles(event.dataTransfer.files, 'drop') }}>
      {booted && <PixiCanvas document={document} assets={assetRef.current ?? undefined} sniper={sniperRef.current ?? undefined} resolveAssetUrl={assetRef.current ? (asset) => assetRef.current!.resolveUrl(asset) : undefined} onReady={(controller) => { controllerRef.current = controller; const pending = pendingPrefsRef.current; if (pending?.viewport) controller.setViewport(pending.viewport); if (pending?.tool) controller.setTool(pending.tool) }} onDocumentChange={onDocumentChange} onEditorChange={onEditorChange} />}
      {selectedIds.length > 0 && <div className="selection-strip"><button title="Duplicate (⌘D)" onClick={() => controllerRef.current?.duplicateElements(selectedIds, 16)}>Duplicate</button><button title="Delete (Delete)" onClick={() => controllerRef.current?.deleteElements(selectedIds)}>Delete</button><button title="Bring forward" onClick={() => controllerRef.current?.bringForward(selectedIds)}>Forward</button><button title="Send backward" onClick={() => controllerRef.current?.bringBackward(selectedIds)}>Backward</button></div>}
      {editor.tool === 'sniper' && <div className="sniper-confirm-bar" role="group" aria-label="Confirm cutout"><button type="button" className="primary-action" disabled={!sniperConfirmEnabled} onClick={() => void controllerRef.current?.extractSniper()}>{editor.sniper.extracting ? 'Extracting…' : 'Extract'}</button><button type="button" onClick={() => controllerRef.current?.cancelSniper()}>Cancel</button></div>}
      {dropActive && <div className="drop-overlay">Release to add image layers</div>}
      <button className="zoom-indicator" title="Reset zoom to fit canvas" onClick={() => controllerRef.current?.fitToView()}>{Math.round(editor.viewport.zoom * 100)}% <span>Fit</span></button>
      <div className="canvas-hint">Drag a layer to move · drag empty space to pan · <kbd>Shift</kbd>+drag to marquee · <kbd>⌘Z</kbd> undo</div>
    </section>
    <aside className="inspector" aria-label="Layer inspector">
      {lunaOpen && <LunaPanel controllerRef={controllerRef} assetsRef={assetRef} document={document} onClose={() => setLunaOpen(false)} />}
      <section className="panel-head"><div><p className="eyebrow">Layers</p><strong>{rows.length} objects</strong></div><button className="add-text" title="Add text layer" onClick={() => controllerRef.current?.addTextLayer()}>+ Text</button></section>
      <div className="layer-list">{rows.length ? rows.map((row) => <div key={row.id} draggable onDragStart={() => setDraggedLayer(row.id)} onDragOver={(event) => event.preventDefault()} onDrop={() => { if (draggedLayer) controllerRef.current?.reorderBefore(draggedLayer, row.id); setDraggedLayer(null) }} className={selectedIds.includes(row.id) ? 'layer-row selected' : 'layer-row'} style={{ paddingLeft: `${10 + row.depth * 15}px` }}>
        <button className="layer-row-select" onClick={(event) => selectLayer(row.id, event.shiftKey)} onDoubleClick={() => { const next = window.prompt('Layer name', row.name); if (next?.trim()) controllerRef.current?.renameElement(row.id, next.trim()) }} title="Click to select · Shift-click for multi-select · Double-click to rename"><span className={`layer-thumb ${row.type}`}>{iconFor(row.type)}</span><span className="layer-name">{row.name}</span></button>
        <button className="layer-icon" title={row.visible ? 'Hide layer' : 'Show layer'} onClick={() => controllerRef.current?.setElementVisible(row.id, !row.visible)}>{row.visible ? '◉' : '○'}</button><button className="layer-icon" title={row.locked ? 'Unlock layer' : 'Lock layer'} onClick={() => controllerRef.current?.setElementLocked(row.id, !row.locked)}>{row.locked ? '▣' : '□'}</button>
      </div>) : <p className="muted">Use Import or + Text to begin.</p>}</div>
      <section className="properties">
        {editor.tool === 'sniper' ? (
          <SniperPanel
            sniper={editor.sniper}
            targetName={sniperTargetElement?.name ?? null}
            targetAsset={sniperTargetAsset ?? null}
            status={segStatus}
            readiness={sniperReadiness}
            onMode={(mode) => controllerRef.current?.setSniperMode(mode)}
            onPointLabel={(label) => controllerRef.current?.setSniperPointLabel(label)}
            onRemoveLast={() => controllerRef.current?.removeLastSniperPrompt()}
            onReset={() => controllerRef.current?.resetSniperPrompts()}
            onCancel={() => controllerRef.current?.cancelSniper()}
            onExtract={() => void controllerRef.current?.extractSniper()}
            onRetry={() => controllerRef.current?.retrySniperEmbedding()}
          />
        ) : editor.tool === 'eraser' ? (
          <><p className="eyebrow">Nondestructive eraser</p><label>Brush size<input aria-label="Eraser brush size" type="range" min="2" max="160" value={brushSize} onChange={(event) => { const size = Number(event.target.value); setBrushSize(size); controllerRef.current?.setBrushSize(size) }} /></label></>
        ) : (
          <>
            <p className="eyebrow">{activeText ? 'Text' : selectedIds.length ? 'Arrange' : 'Selection'}</p>
            {activeText ? <div className="text-controls"><textarea value={activeText.text} aria-label="Text content" onChange={(event) => updateText({ text: event.target.value })} /><label>Font<select value={activeText.style.fontFamily} onChange={(event) => updateStyle({ fontFamily: event.target.value })}><option>Arial, Helvetica, sans-serif</option><option>Impact, Haettenschweiler, sans-serif</option><option>Georgia, serif</option><option>Courier New, monospace</option></select></label><div className="control-pair"><label>Size<input type="number" min="8" max="300" value={activeText.style.fontSize} onChange={(event) => updateStyle({ fontSize: Number(event.target.value) || 8 })} /></label><label>Weight<select value={String(activeText.style.fontWeight)} onChange={(event) => updateStyle({ fontWeight: Number(event.target.value) })}><option value="400">Regular</option><option value="700">Bold</option><option value="900">Black</option></select></label></div><div className="control-pair"><label>Fill<input type="color" value={activeText.style.fill} onChange={(event) => updateStyle({ fill: event.target.value })} /></label><label>Outline<input type="color" value={activeText.style.stroke?.color ?? '#000000'} onChange={(event) => updateStyle({ stroke: { color: event.target.value, width: activeText.style.stroke?.width ?? 0 } })} /></label></div><label>Outline width<input type="range" min="0" max="16" value={activeText.style.stroke?.width ?? 0} onChange={(event) => updateStyle({ stroke: { color: activeText.style.stroke?.color ?? '#000000', width: Number(event.target.value) } })} /></label><div className="align-row"><span>Align</span>{(['left', 'center', 'right'] as const).map((align) => <button key={align} className={activeText.style.align === align ? 'selected' : ''} onClick={() => updateStyle({ align })}>{align[0].toUpperCase()}</button>)}</div><label className="toggle"><input type="checkbox" checked={Boolean(activeText.style.background)} onChange={(event) => updateStyle({ background: event.target.checked ? { color: '#ffffff', padding: 10, radius: 8 } : undefined })} /> Text background</label>{activeText.style.background && <label>Background color<input type="color" value={activeText.style.background.color} onChange={(event) => updateStyle({ background: { ...activeText.style.background!, color: event.target.value } })} /></label>}</div> : <p className="muted">Select a layer to arrange it or style a text block.</p>}
            {active && <div className="transform-controls"><div className="control-pair"><label>Rotate<input type="number" value={Math.round((activeTransform?.rotation ?? 0) * 180 / Math.PI)} onChange={(event) => controllerRef.current?.updateElementTransform(active.id, { rotation: Number(event.target.value) * Math.PI / 180 })} /></label><label>Scale<input type="number" min="10" max="400" value={Math.round(((Math.abs(activeTransform?.scaleX ?? 1) + Math.abs(activeTransform?.scaleY ?? 1)) / 2) * 100)} onChange={(event) => controllerRef.current?.updateElementTransform(active.id, { scale: Math.max(.1, Number(event.target.value) / 100) })} /></label></div></div>}
            {selectedIds.length > 0 && <div className="action-grid"><button onClick={() => controllerRef.current?.bringToFront(selectedIds)}>To front</button><button onClick={() => controllerRef.current?.bringToBack(selectedIds)}>To back</button><button onClick={() => controllerRef.current?.duplicateElements(selectedIds, 16)}>Duplicate</button><button onClick={() => controllerRef.current?.deleteElements(selectedIds)}>Delete</button><button disabled={selectedIds.length < 2} onClick={() => controllerRef.current?.groupElements(selectedIds)}>Group</button><button onClick={() => { const group = selectedIds.find((id) => document.elements[id]?.type === 'group'); if (group) controllerRef.current?.ungroupElement(group) }}>Ungroup</button></div>}
          </>
        )}
      </section>
      <section className="project-row"><button onClick={() => projectInputRef.current?.click()} title="Open a .memboy project">Open project</button><button onClick={async () => { if (storageRef.current) { const result = await exportProjectFile(document, storageRef.current); downloadBlob(result.blob, result.fileName) } }}>Save project</button></section>
      <section className="project-row"><button onClick={() => segmentationRef.current?.clearCache()} title="Release cached local image embeddings">Reset model cache</button></section>
    </aside>
    {exportOpen && <div className="export-scrim" role="dialog" aria-modal="true" aria-label="Export image"><div className="export-card"><button className="close-button" onClick={() => setExportOpen(false)}>×</button><p className="eyebrow">Export image</p><div className="format-tabs">{(['png', 'jpeg', 'webp'] as ImageExportFormat[]).map((format) => <button key={format} className={exportFormat === format ? 'selected' : ''} onClick={() => setExportFormat(format)}>{format.toUpperCase()}</button>)}</div><label>Scale<select value={exportScale} onChange={(event) => setExportScale(Number(event.target.value))}><option value="1">1×</option><option value="2">2×</option><option value="3">3×</option></select></label><label className="toggle"><input type="checkbox" checked={exportSelection} disabled={!selectedIds.length} onChange={(event) => setExportSelection(event.target.checked)} /> Export selected layers only</label><label className="toggle"><input type="checkbox" checked={exportTransparent} disabled={exportFormat === 'jpeg'} onChange={(event) => setExportTransparent(event.target.checked)} /> Transparent background</label><div className="export-actions"><button className="quiet-button" disabled={exporting || !('ClipboardItem' in window)} onClick={() => void exportImage(true)}>Copy</button><button className="primary-button" disabled={exporting} onClick={() => void exportImage()}>{exporting ? 'Rendering…' : 'Download'}</button></div></div></div>}
    <input ref={imageInputRef} type="file" accept="image/*" multiple hidden onChange={(event) => { if (event.target.files?.length) importFiles(event.target.files, 'file-picker'); event.target.value = '' }} />
    <input ref={projectInputRef} type="file" accept=".memboy,application/json" hidden onChange={async (event) => { const file = event.target.files?.[0]; event.target.value = ''; if (!file || !storageRef.current || !controllerRef.current) return; try { const result = await importProjectFile(file, storageRef.current); controllerRef.current.openDocument(result.document) } catch (error) { window.alert(error instanceof Error ? error.message : 'Could not open this project.') } }} />
  </main>
}
