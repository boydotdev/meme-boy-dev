# Meme Boy

**A local-first browser meme editor with an infinite PixiJS canvas, editable text and image layers, nondestructive alpha masking, and on-device ONNX segmentation.**

[![Live App](https://img.shields.io/badge/Live-meme.boy.dev-ff6b4a?style=flat-square&logoColor=fff)](https://meme.boy.dev)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](LICENSE)
[![Stack](https://img.shields.io/badge/Stack-React%2019%20%C2%B7%20TypeScript%20%C2%B7%20PixiJS%208%20%C2%B7%20ONNX%20Runtime%20Web-18181b?style=flat-square)](#architecture--tech-highlights)

<p align="center">
  <img src="docs/screenshots/hero-canvas.png" alt="Meme Boy infinite canvas editor showing an imported illustration, Impact-styled top and bottom captions, transform handles, layer stack, and text inspector" width="100%" />
</p>

## Showcase

<table>
  <tr>
    <td width="68%" align="center">
      <img src="docs/screenshots/export-modal.png" alt="Meme Boy Export dialog supporting PNG, JPEG, and WebP output with scale multipliers, selection-only export, and transparent backgrounds" width="100%" />
      <br />
      <sub><b>Flattened Export</b> — Export full scenes or selected layers as 1×–3× PNG, JPEG, or WebP with optional transparency or clipboard copy</sub>
    </td>
    <td width="32%" align="center">
      <img src="docs/screenshots/mobile-canvas.png" alt="Meme Boy responsive mobile canvas with touch gestures, zoom fit indicator, layer list, and transform controls" width="100%" />
      <br />
      <sub><b>Responsive Touch Canvas</b> — Two-finger pan and pinch-zoom, layer reordering, and quick transform controls</sub>
    </td>
  </tr>
</table>

## Key Features

- **Double-Precision Infinite Canvas** — Smooth wheel/trackpad zoom anchored under the pointer, two-finger touch pan/pinch, Space+drag panning, Shift+drag marquee selection, and generous resize/rotate handles.
- **Full Layer & Text Styling** — Import images via picker, drag-and-drop, or clipboard; add styled text layers with custom fonts, weight, fill, outline stroke, alignment, and optional background pills; reorder, rename, hide, lock, duplicate, and group/ungroup layers with full command undo/redo.
- **On-Device Sniper Cutouts** — Interactive point-and-box subject segmentation powered by **ONNX Runtime Web** (WebGPU preferred, private WASM fallback) in a dedicated Web Worker — images and embeddings never leave the browser.
- **Nondestructive Eraser & Split** — Paint directly into a per-layer alpha mask without altering source pixels, then run **Split** to extract 8-connected components into independent tightly cropped raster layers.
- **Local Autosave & Portable `.memboy` Projects** — Content-addressed `asset://<sha256>` deduplication in IndexedDB, corrupt-draft recovery, and self-contained `.memboy` project import/export alongside flattened PNG/JPEG/WebP image export.

## Architecture & Tech Highlights

| Module | Responsibility |
| --- | --- |
| `src/scene` | Immutable, JSON-safe `SceneDocument` schema, `asset://<hash>` locators, paint-order helpers, and structural validation |
| `src/editor` & `src/geometry` | Ephemeral tool/selection/viewport state and double-precision world-to-viewport math (`EditorController.ts`) |
| `src/history` | Serializable undo/redo command envelopes covering transforms, text, layer hierarchy, masks, splits, and cutouts |
| `src/renderer` | Strict PixiJS 8 boundary (`pixiRenderer.ts`) using `pixi.js/unsafe-eval` for CSP-safe WebGL/WebGPU/Canvas rendering |
| `src/services` | `LocalAssetService` (SHA-256 intake), `BrowserSegmentationService` (EfficientSAM Web Worker with LRU embedding cache), and offscreen `sceneExport.ts` |
| `src/storage` | Versioned IndexedDB persistence for assets, masks, drafts, preferences, and `.memboy` portable archives |

Production nginx deployments apply cross-origin isolation and CSP headers from `security-headers.conf` (including `wasm-unsafe-eval` without `unsafe-eval`) required by ONNX Runtime workers.

## Local Development

```sh
npm ci
npm run models:prepare   # Stage pinned EfficientSAM ONNX weights locally (see models/README.md)
npm run dev              # Start Vite dev server
```

### Build & Lint

```sh
npm run build            # Prepares models, typechecks (tsc -b), and builds dist/
npm run preview          # Preview production bundle locally
npm run lint             # Run ESLint across TypeScript sources
```

## License

Released under the [MIT License](LICENSE).
