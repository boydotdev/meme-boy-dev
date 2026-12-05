import { createHash } from 'node:crypto'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const lock = JSON.parse(await readFile(path.join(root, 'models/mobile-sam.lock.json'), 'utf8'))
const modelDirectory = path.join(root, 'public/models')
const runtimeDirectory = path.join(root, 'public/ort')
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

await mkdir(modelDirectory, { recursive: true })
await mkdir(runtimeDirectory, { recursive: true })

for (const [fileName, artifact] of Object.entries(lock.artifacts)) await fetchPinned(fileName, artifact)
for (const fileName of ['ort-wasm-simd-threaded.wasm', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.jsep.wasm', 'ort-wasm-simd-threaded.jsep.mjs', 'ort-wasm-simd-threaded.asyncify.wasm', 'ort-wasm-simd-threaded.asyncify.mjs', 'ort-wasm-simd-threaded.jspi.wasm', 'ort-wasm-simd-threaded.jspi.mjs']) {
  await cp(path.join(root, 'node_modules/onnxruntime-web/dist', fileName), path.join(runtimeDirectory, fileName))
}

async function fetchPinned(fileName, artifact) {
  const destination = path.join(modelDirectory, fileName)
  try {
    const existing = await readFile(destination)
    if (sha256(existing) === artifact.sha256) return
  } catch { /* Download the missing local artifact below. */ }

  const response = await fetch(artifact.url, { redirect: 'follow' })
  if (!response.ok) throw new Error(`Could not fetch ${fileName}: ${response.status} ${response.statusText}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (bytes.byteLength !== artifact.bytes) throw new Error(`${fileName} has ${bytes.byteLength} bytes; expected ${artifact.bytes}.`)
  const actual = sha256(bytes)
  if (actual !== artifact.sha256) throw new Error(`${fileName} SHA-256 mismatch: got ${actual}.`)
  const temporary = `${destination}.partial`
  await writeFile(temporary, bytes)
  await rm(destination, { force: true })
  await writeFile(destination, bytes)
  await rm(temporary, { force: true })
  process.stdout.write(`Prepared ${fileName} (${Math.round(bytes.byteLength / 1024 / 1024)} MiB)\n`)
}
