# Local segmentation model delivery

`npm run models:prepare` copies the ONNX Runtime WASM files and downloads the two
version-pinned ONNX artifacts into `public/`. The browser only ever loads those
same-origin files: it never contacts a model host and no image bytes, prompts,
embeddings, or masks leave the page.

The model is **EfficientSAM-Ti** (Apache-2.0), the tiny variant of Meta's
EfficientSAM. Per the EfficientSAM paper (arXiv:2312.00863) it is more accurate
than the Apache-2.0 MobileSAM ViT-T it replaces, and the split ONNX bundle is
slightly smaller (~41 MB vs ~44.5 MB total), so it stays comfortably within the
"not too big" budget for lazy, on-device model delivery.

The official `yformer/EfficientSAM` repository publishes split encoder and
decoder ONNX exports on its Hugging Face Space
(`yunyangx/EfficientSAM`, ONNX export contributed by Kentaro Wada). EdgeSAM-3x
remains excluded because its NTU S-Lab License 1.0 permits source and binary
redistribution only for non-commercial purposes.

`mobile-sam.lock.json` is the release record. It pins upstream commits, license,
artifact URLs, byte sizes, and SHA-256 checksums. The preparation script fails
closed on any mismatch, so an upstream overwrite cannot silently enter a build.
The model binaries are intentionally ignored: they are reproducibly fetched at
build time, not requested at application runtime.

The split artifacts used here are provenance-linked to the official
`yformer/EfficientSAM` source (Apache-2.0) and its ONNX export Space. Keep the
license notice and this lock record with any redistribution of the compiled
site.
