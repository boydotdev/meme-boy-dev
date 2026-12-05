import type { AssetReference } from '../scene/contracts'
import type { AssetEmbeddingReadiness, SegmentationStatus } from '../services/segmentation'
import type { SniperMode, SniperPointLabel, SniperState } from './contracts'

interface SniperPanelProps {
  sniper: SniperState
  targetName: string | null
  targetAsset: AssetReference | null
  status: SegmentationStatus | null
  readiness: AssetEmbeddingReadiness | undefined
  onMode: (mode: SniperMode) => void
  onPointLabel: (label: SniperPointLabel) => void
  onRemoveLast: () => void
  onReset: () => void
  onCancel: () => void
  onExtract: () => void
  onRetry: () => void
}

function modelPhaseLabel(status: SegmentationStatus | null): string {
  if (!status) return 'Starting local model…'
  switch (status.phase) {
    case 'idle': return 'Waiting for the first request'
    case 'checking-capabilities': return 'Checking browser support…'
    case 'loading-runtime': return 'Loading ONNX Runtime…'
    case 'loading-models': return 'Loading local model (WebGPU)…'
    case 'fallback-wasm': return 'Loading local model (WASM)…'
    case 'ready': return `Ready · ${status.backend?.toUpperCase() ?? 'local'}`
    case 'unsupported': return 'Unsupported browser'
    case 'error': return status.message ?? 'Model error'
  }
}

function readinessLabel(readiness: AssetEmbeddingReadiness | undefined): string {
  if (!readiness) return 'Preparing image…'
  switch (readiness.phase) {
    case 'hashing': return 'Hashing image…'
    case 'queued': return 'Queued for embedding…'
    case 'embedding': return 'Embedding image…'
    case 'ready': return 'Embedding ready'
    case 'error': return readiness.message ?? 'Embedding failed'
  }
}

function maskLabel(sniper: SniperState): string | null {
  switch (sniper.mask.phase) {
    case 'decoding': return 'Decoding prompt…'
    case 'ready': return 'Preview ready'
    case 'error': return sniper.mask.error ?? 'Decode failed'
    case 'idle': return null
  }
}

export function SniperPanel({ sniper, targetName, targetAsset, status, readiness, onMode, onPointLabel, onRemoveLast, onReset, onCancel, onExtract, onRetry }: SniperPanelProps) {
  const modelBusy = status ? ['checking-capabilities', 'loading-runtime', 'loading-models', 'fallback-wasm'].includes(status.phase) : true
  const ready = Boolean(targetAsset) && status?.phase === 'ready' && readiness?.phase === 'ready'
  const recoverable = (readiness?.phase === 'error' || status?.phase === 'error' || status?.phase === 'unsupported' || Boolean(sniper.error)) && Boolean(targetAsset)
  const canExtract = ready && sniper.mask.phase === 'ready' && !sniper.extracting
  const hasPrompts = sniper.points.length > 0 || sniper.box !== null

  return (
    <section className="sniper-panel" aria-label="Sniper tool">
      <p className="eyebrow">Sniper</p>
      {!targetName ? (
        <p className="muted">Select exactly one raster layer to segment it.</p>
      ) : (
        <>
          <p className="sniper-target" title={targetAsset?.originalName ?? targetName}>{targetName}</p>

          <div className="sniper-status" aria-live="polite">
            <div className="sniper-status-row">
              <span>{modelPhaseLabel(status)}</span>
              {status?.backend === 'wasm' && status.phase === 'ready' && <span className="badge">WASM fallback</span>}
            </div>
            {modelBusy && <div className="sniper-progress"><div style={{ width: `${Math.round((status?.progress ?? 0) * 100)}%` }} /></div>}
            {ready && <div className="sniper-status-row"><span className="sniper-ready">{readinessLabel(readiness)}</span><span>{maskLabel(sniper) ?? 'Add a prompt'}</span></div>}
            {!ready && !recoverable && <div className="sniper-status-row"><span>{readinessLabel(readiness)}</span><span>{maskLabel(sniper) ?? ''}</span></div>}
            {recoverable && (
              <div className="sniper-error" role="alert">
                <span>{readiness?.phase === 'error' ? readinessLabel(readiness) : sniper.error ?? (status?.message ?? 'On-device segmentation is unavailable.')}</span>
                <button type="button" onClick={onRetry}>Retry</button>
              </div>
            )}
          </div>

          <div className="sniper-modes" role="group" aria-label="Prompt mode">
            <button type="button" className={sniper.mode === 'point' && sniper.pointLabel === 'foreground' ? 'selected' : ''} title="Add a foreground point" onClick={() => { onMode('point'); onPointLabel('foreground') }}>＋ Point</button>
            <button type="button" className={sniper.mode === 'point' && sniper.pointLabel === 'background' ? 'selected' : ''} title="Add a background point (or hold Shift/Alt)" onClick={() => { onMode('point'); onPointLabel('background') }}>－ Point</button>
            <button type="button" className={sniper.mode === 'box' ? 'selected' : ''} title="Drag a box prompt" onClick={() => onMode('box')}>□ Box</button>
          </div>

          <p className="sniper-hint">{sniper.mode === 'box' ? 'Drag on the layer to place a box.' : 'Click to add points · Shift/Alt for negative · click a point to remove it.'}</p>

          <div className="sniper-actions">
            <button type="button" disabled={!hasPrompts} onClick={onRemoveLast}>Remove last</button>
            <button type="button" disabled={!hasPrompts} onClick={onReset}>Reset</button>
          </div>
          <div className="sniper-actions">
            <button type="button" className="primary-action" disabled={!canExtract} onClick={onExtract}>{sniper.extracting ? 'Extracting…' : 'Extract'}</button>
            <button type="button" onClick={onCancel}>Cancel</button>
          </div>
          <p className="sniper-keys"><kbd>Enter</kbd> extract · <kbd>Esc</kbd> cancel · <kbd>⌫</kbd> remove last</p>
        </>
      )}
    </section>
  )
}
