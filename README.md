# Meme Boy

A browser meme editor with an infinite canvas, editable text and image layers, and on-device cutouts. [Open Meme Boy](https://meme.boy.dev).

Built with React, TypeScript, Vite, PixiJS, and ONNX Runtime Web. The editor supports undo, portable projects, nondestructive erase and splitting, and flattened image export.

## Start

```sh
npm ci
npm run models:prepare
npm run dev
npm run build
```

`npm run build` creates the static production bundle and `npm run lint` checks the TypeScript source.

## Architecture

- `src/scene` owns the versioned, JSON-safe `SceneDocument` contract: stable IDs, assets, layers, transforms, groups, text, rasters, and raster alpha masks. It also owns the content-addressed `asset://<hash>` locator scheme, paint-order helpers, and structural validation.
- `src/editor` owns ephemeral tool, selection, and viewport state. It may reference scene IDs but never owns persisted scene data.
- `src/history` defines serializable command envelopes and handler boundaries for undo/redo.
- `src/services` defines browser-facing intake, export, and asynchronous segmentation contracts. Concrete storage, workers, and model providers belong behind these interfaces. `LocalAssetService` implements on-device intake: SHA-256 content-hash deduplication, native image decoding, and a typed `RasterAssetEvents` source that downstream services subscribe to. `sceneExport.ts` flattens a document or selected layers to an offscreen canvas without capturing editor chrome.
- `src/storage` owns versioned IndexedDB persistence: asset bytes, masks, scene drafts, and editor preferences, with an explicit recovery path for corrupt drafts and debounced local autosave. The portable `.memboy` project format lives here too.
- `src/renderer` is the sole PixiJS boundary. It turns document snapshots into display objects and owns their lifetime. Pixi objects must never leak into `SceneDocument` or history payloads.
- `src/app` composes the full-screen shell. Feature work should add behavior behind the relevant contract, rather than coupling it directly to a Pixi object.

## Interaction core

The infinite canvas lives in `src/geometry`, `src/interaction`, and `src/editor/EditorController.ts`. World/screen math stays in double precision so the canvas is stable at arbitrarily large coordinates; the renderer projects each element to viewport-local screen space before it ever reaches Pixi's float32 matrices.

Gestures are arbitrated deliberately: wheel/trackpad zoom anchors beneath the pointer, two-finger touch pans and pinches around the touch centroid, and middle- or right-button drag pans (with the context menu suppressed only after a right-drag). The primary select tool is the single move / resize / pan tool: dragging a layer body (or anywhere inside its selection box) repositions it, the scale/rotate handles resize it, and dragging empty canvas pans the view. Space+drag always pans, and Shift+drag on empty canvas keeps marquee selection. The resize and rotate handles are drawn large with a generous hit radius so they are easy to grab. Document edits — transforms, inserts, and removals — are serializable commands with undo/redo, and selection/viewport state is authoritative in the editor, never in Pixi objects.

## Local assets and persistence

Image intake is fully local. Files from the picker, drag/drop, or clipboard are decoded with the browser's native codecs, hashed with SHA-256, and stored as bytes in IndexedDB; the scene only ever references `asset://<hash>` locators. Identical content deduplicates to one stored blob and one shared asset reference. New raster layers are placed centered in the current viewport. The draft is autosaved on a debounce, and a corrupt or version-incompatible draft is preserved as a recoverable record instead of being dropped. Editor preferences (viewport and tool) persist separately.

`Import` / `Export project` move a complete `.memboy` file: the scene JSON plus the base64 asset and mask bytes it references, under a versioned envelope. This is distinct from flattened image export (`ExportService`), which renders a snapshot and never moves document data.

## Layer operations

Layer edits are serializable, undoable commands that keep IDs and world transforms stable: exact reorder, bring forward/backward/to-front/to-back, rename, visibility, lock, duplicate, delete, and group/ungroup. Visibility and lock propagate through groups, and the renderer honors them (hidden layers are not drawn; locked layers are not hit-testable). Grouping preserves child world transforms by using identity group transforms; ungrouping composes the group transform into each promoted child.

## Nondestructive erase and Split

The Eraser edits a per-layer alpha mask instead of touching the source bitmap. During a stroke the mask is stamped live into a working buffer and shown as a real-time renderer preview, so erased pixels disappear as you drag. On release the stroke is rasterized once to a content-addressed grayscale PNG asset, the layer's `alphaMask` reference and revision advance, and exactly one reversible command is pushed. Pointer coordinates are converted through the selected layer's inverse affine transform, the brush size is controlled in screen pixels, and stroke samples are interpolated so the eraser leaves no gaps. Undo/redo simply re-point the mask reference to the previous asset, so the prior mask is restored exactly. Erasing is only available when exactly one unlocked, visible raster layer is selected.

Split is an explicit command on one erased raster layer. It rasterizes the layer's effective alpha (source alpha × mask), thresholds it (`SPLIT_ALPHA_THRESHOLD = 128`), finds 8-connected nontransparent components, and ignores only documented tiny specks (`SPLIT_SPECK_MAX_PIXELS = 16` pixels). Each surviving component is cropped to tight local bounds and becomes an independent raster layer placed in the same z-order neighborhood, with the crop offset through the original affine transform so translation, scale, rotation, and flip are preserved. A single connected component is a safe no-op; a fully erased layer (empty result) is deliberately left unchanged as well. Undo/redo atomically restore and reapply the split. Split is only available when the selected raster has an alpha mask.

## Ownership rules

Scene changes are immutable document snapshots, suitable for persistence and command replay. Asset bytes are intentionally outside the document and referenced by `AssetReference.locator`. Segmentation embeddings are runtime data; decoded alpha masks are represented as serializable asset references that can be saved in a scene.

## On-device segmentation

`BrowserSegmentationService` is a UI-agnostic implementation of the segmentation
contract. It accepts a local asset resolver and an optional `RasterAssetEvents`
source. Emit each accepted raster through that source and it is content-hashed,
deduplicated, and queued for a single image-encoder pass automatically. Points
and boxes then take the fast prompt-decoder path. Embeddings stay only in the
dedicated worker's bounded LRU cache; `dispose()` releases sessions, tensors, and
worker resources.

The worker prefers ONNX Runtime WebGPU and falls back to WASM. It receives an
`ImageBitmap`, uses an `OffscreenCanvas` for resize/normalization, and returns
only local alpha bytes to the service. There is no server inference, telemetry,
upload route, authentication flow, or remote model request at runtime. See
[`models/README.md`](models/README.md) for the pinned model provenance and run
`npm run models:prepare` before `npm run dev`; production builds do this step
automatically.

The Sniper tool is the user-facing promptable segmentation surface. It enables
for exactly one selected raster layer, decodes foreground/background points and
an optional box through the local service into a translucent mask preview, and
extracts the masked region as a tightly cropped, independently selectable raster
cutout — one undoable history command that preserves the source layer, its world
transform, source resolution, and alpha edges. Segmented pixels never leave the
device.

## Privacy and offline use

The installable PWA caches only its small app shell for offline reopening.
Images, drafts, masks, exports, embeddings, and segmentation remain on the
device. Model and ONNX Runtime WASM files are deliberately lazy: they download
only after imported content needs segmentation and are not precached.

WebGPU is preferred, with ONNX Runtime WASM as the local fallback. Browsers
without the needed capabilities can still import, edit, erase, split, save, and
export; the app explains when Sniper is unavailable. The worker retains a small
LRU of embeddings and releases tensors on eviction and disposal.

For a model update, replace the configured release files, update
`models/mobile-sam.lock.json` with provenance/checksums, and run
`npm run models:prepare`. Do not commit the large model binaries. The nginx container applies the cross-origin isolation and response headers required by ONNX Runtime workers and WASM.

The optional Luna panel looks for a compatible local shell over loopback. It shares the scene and a preview with that shell when you send a prompt.

Those response headers live in `security-headers.conf`, and every `location` in
`nginx.conf` includes it. The repetition is load-bearing: nginx's `add_header`
does not merge across levels, so a location that declares even one header of its
own silently drops every header it would otherwise inherit. That shadowing is
invisible until a browser starts — or stops — enforcing a policy nobody meant to
change.

The Content-Security-Policy grants `wasm-unsafe-eval` but not `unsafe-eval`, so
nothing in the bundle may build functions at runtime. Pixi does exactly that by
default for its shader and uniform sync, which is why `src/renderer/pixiRenderer.ts`
imports `pixi.js/unsafe-eval` to swap in the eval-free polyfills. Keep runtime
code generation out of the app: the renderer refuses to initialize without it,
and the canvas comes up empty with no images.
