import { useEffect, useRef, useState, type RefObject } from 'react'
import type { EditorController } from '../editor/EditorController'
import type { LocalAssetService } from '../services/localAssetService'
import type { AssetId, AssetReference, SceneDocument } from '../scene/contracts'
import { validateSceneDocument } from '../scene/validate'
import { exportScene } from '../services/sceneExport'

const LOCAL_SHELL_URL = 'http://127.0.0.1:4832'
const DEFAULT_SHELL_URL = LOCAL_SHELL_URL
const URL_KEY = 'luna-shell-url'
const SESSION_KEY = 'luna-shell-session-id'
const CANDIDATES = [LOCAL_SHELL_URL, 'http://localhost:4832']

interface LunaPanelProps {
  controllerRef: RefObject<EditorController | null>
  assetsRef: RefObject<LocalAssetService | null>
  document: SceneDocument
  onClose: () => void
}

interface LunaAsset { name: string; url: string; mime: string }

interface StreamEvent {
  type?: string
  text?: string
  error?: string
  run?: { status: string; assets?: LunaAsset[] }
}

type Phase = 'idle' | 'running' | 'done' | 'error'

async function healthy(url: string): Promise<boolean> {
  try {
    const response = await fetch(`${url.replace(/\/+$/, '')}/healthz`, { signal: AbortSignal.timeout(2500) })
    return response.ok
  } catch {
    return false
  }
}

/**
 * Talk to the luna shell (codex + gpt-5.6-luna) for image generation and scene
 * editing. The current scene document is sent with the prompt; if the agent
 * writes deliver/scene.json back, the edited document is applied. Otherwise
 * generated images are ingested locally and dropped onto the canvas as layers.
 */
export function LunaPanel({ controllerRef, assetsRef, document, onClose }: LunaPanelProps) {
  const [shellUrl, setShellUrl] = useState(() => localStorage.getItem(URL_KEY) ?? DEFAULT_SHELL_URL)
  const [prompt, setPrompt] = useState('')
  const [phase, setPhase] = useState<Phase>('idle')
  const [output, setOutput] = useState('')
  const [error, setError] = useState('')
  const [added, setAdded] = useState(0)
  const busyRef = useRef(false)

  // Auto-detect a reachable shell: keep the saved URL if it answers, otherwise
  // pick the first candidate that does (loopback addresses only).
  useEffect(() => {
    let cancelled = false
    void (async () => {
      const saved = localStorage.getItem(URL_KEY) ?? DEFAULT_SHELL_URL
      if (await healthy(saved)) return
      for (const candidate of CANDIDATES) {
        if (candidate === saved) continue
        if (await healthy(candidate)) {
          if (!cancelled) {
            setShellUrl(candidate)
            localStorage.setItem(URL_KEY, candidate)
          }
          return
        }
      }
    })()
    return () => { cancelled = true }
  }, [])

  const changeUrl = (value: string): void => {
    setShellUrl(value)
    localStorage.setItem(URL_KEY, value)
  }

  const ensureSession = async (base: string): Promise<string> => {
    const existing = localStorage.getItem(SESSION_KEY)
    if (existing) return existing
    const response = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
    if (!response.ok) throw new Error(`Luna could not create a session (HTTP ${response.status}).`)
    const data = (await response.json()) as { session: { id: string } }
    localStorage.setItem(SESSION_KEY, data.session.id)
    return data.session.id
  }

  const addGeneratedAssets = async (base: string, assets: LunaAsset[], controller: EditorController, service: LocalAssetService): Promise<number> => {
    let count = 0
    for (const asset of assets) {
      if (asset.name.endsWith('.json')) continue
      try {
        const imageResponse = await fetch(`${base}${asset.url}`)
        if (!imageResponse.ok) continue
        const blob = await imageResponse.blob()
        const file = new File([blob], asset.name.split('/').pop() ?? 'luna-image.png', { type: asset.mime || blob.type || 'image/png' })
        const reference = await service.import({ file, source: 'luna' })
        controller.addAssetLayer(reference)
        count += 1
      } catch {
        // A single failed fetch/import never aborts the batch.
      }
    }
    return count
  }

  /** Apply an agent-edited scene, fetching any luna:// generated images locally. */
  const applyScene = async (base: string, sessionId: string, sceneAsset: LunaAsset, controller: EditorController, service: LocalAssetService): Promise<void> => {
    const response = await fetch(`${base}${sceneAsset.url}`)
    if (!response.ok) throw new Error('Could not fetch the edited scene from Luna.')
    const parsed = (await response.json()) as unknown
    if (!validateSceneDocument(parsed)) throw new Error('Luna returned a scene document that did not validate.')

    const doc = structuredClone(parsed) as SceneDocument
    const idMap = new Map<string, AssetId>()
    const newAssets: Record<string, AssetReference> = {}
    const deliverables = await listDeliverables(base, sessionId)
    for (const [id, asset] of Object.entries(doc.assets)) {
      if (asset.locator.startsWith('luna://')) {
        const name = asset.locator.slice('luna://'.length)
        const deliverable = deliverables.find((item) => item.name === name)
        if (!deliverable) continue
        try {
          const imageResponse = await fetch(`${base}${deliverable.url}`)
          if (!imageResponse.ok) continue
          const blob = await imageResponse.blob()
          const file = new File([blob], name.split('/').pop() ?? 'luna-image.png', { type: asset.mimeType || blob.type || 'image/png' })
          const local = await service.import({ file, source: 'luna' })
          idMap.set(id, local.id)
          newAssets[local.id] = local
        } catch {
          continue
        }
      } else {
        newAssets[id] = asset
      }
    }
    doc.assets = newAssets
    for (const element of Object.values(doc.elements)) {
      if (element.type === 'raster') {
        const mapped = idMap.get(element.assetId)
        if (mapped) element.assetId = mapped
      }
    }

    controller.openDocument(doc)
  }

  /** Export the current canvas to a PNG, upload it, and return an attachable ref. */
  const attachPreview = async (base: string, sessionId: string, service: LocalAssetService, scene: SceneDocument): Promise<string[]> => {
    try {
      const result = await exportScene(scene, {
        format: 'png',
        scale: 0.5,
        transparent: false,
        resolveAssetUrl: (asset) => service.resolveUrl(asset),
      })
      const response = await fetch(`${base}/api/sessions/${sessionId}/assets?name=canvas-preview.png`, {
        method: 'POST',
        body: result.blob,
      })
      return response.ok ? ['inbox/canvas-preview.png'] : []
    } catch {
      return []
    }
  }

  const listDeliverables = async (base: string, sessionId: string): Promise<LunaAsset[]> => {
    try {
      const response = await fetch(`${base}/api/sessions/${sessionId}/assets`)
      if (!response.ok) return []
      const data = (await response.json()) as { assets: LunaAsset[] }
      return data.assets ?? []
    } catch {
      return []
    }
  }

  const generate = async (): Promise<void> => {
    if (busyRef.current || !prompt.trim()) return
    const controller = controllerRef.current
    const service = assetsRef.current
    if (!controller || !service) {
      setError('The editor is still loading — try again in a second.')
      setPhase('error')
      return
    }

    busyRef.current = true
    setPhase('running')
    setOutput('')
    setError('')
    setAdded(0)

    try {
      const base = shellUrl.trim().replace(/\/+$/, '')
      const sessionId = await ensureSession(base)
      const previewImages = await attachPreview(base, sessionId, service, document)
      const response = await fetch(`${base}/api/sessions/${sessionId}/prompt?stream=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: prompt.trim(), document, images: previewImages }),
      })
      if (!response.ok || !response.body) {
        const text = await response.text().catch(() => '')
        throw new Error(text ? `Luna responded: ${text}` : `Luna request failed (HTTP ${response.status}).`)
      }

      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let runDone = false
      let count = 0
      let appliedScene = false

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let newline = buffer.indexOf('\n')
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim()
          buffer = buffer.slice(newline + 1)
          if (!line.startsWith('data: ')) {
            newline = buffer.indexOf('\n')
            continue
          }
          try {
            const event = JSON.parse(line.slice(6)) as StreamEvent
            if (event.type === 'text' && event.text) {
              setOutput((previous) => (previous ? previous + '\n' : '') + event.text)
            } else if (event.type === 'error') {
              throw new Error(event.error || 'Luna run failed.')
            } else if (event.type === 'run_done') {
              runDone = true
              if (event.run?.status === 'error') throw new Error('Luna run failed.')
              const sceneAsset = event.run?.assets?.find((asset) => asset.name === 'deliver/scene.json')
              if (sceneAsset) {
                await applyScene(base, sessionId, sceneAsset, controller, service)
                appliedScene = true
              }
              if (!appliedScene) {
                count = await addGeneratedAssets(base, event.run?.assets ?? [], controller, service)
              }
            }
          } catch (parseError) {
            if (parseError instanceof Error) throw parseError
          }
          newline = buffer.indexOf('\n')
        }
      }

      if (!runDone) {
        throw new Error('Luna closed the stream before finishing. Is the shell still running?')
      }
      setAdded(count)
      setPhase('done')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not reach the Luna shell.')
      setPhase('error')
    } finally {
      busyRef.current = false
    }
  }

  return (
    <section className="luna-panel">
      <div className="panel-head">
        <div><p className="eyebrow">Luna image gen</p><strong>Generate with Luna</strong></div>
        <button className="luna-close" onClick={onClose} aria-label="Close Luna panel">×</button>
      </div>
      <label>Shell URL
        <input value={shellUrl} onChange={(event) => changeUrl(event.target.value)} placeholder={DEFAULT_SHELL_URL} spellCheck={false} />
      </label>
      <label>Prompt
        <textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} placeholder="e.g. make the cat layer bigger and add a stamp in the corner" rows={3} />
      </label>
      <button className="primary-action" disabled={phase === 'running' || !prompt.trim()} onClick={() => void generate()}>
        {phase === 'running' ? 'Generating…' : 'Generate'}
      </button>
      {phase === 'running' && <p className="luna-status">Luna is working — edits land on the canvas when it finishes.</p>}
      {output && <pre className="luna-output">{output}</pre>}
      {added > 0 && <p className="luna-status">Added {added} generated image{added === 1 ? '' : 's'} to the canvas.</p>}
      {error && <p className="luna-error">{error}</p>}
    </section>
  )
}
