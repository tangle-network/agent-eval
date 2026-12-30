# Blind comparison of retained pictures

Run from the same directory as the [retained render replay](../scripts/creative-matrix-proof.ts). Reuse its scenarios, adding a private draw seed and the pairs that answer your question. Choose matched work before reading scores. No model, browser, network or training run is needed.

```sh
node --import tsx src/cli.ts blind-pairs manifest.json first
node --import tsx src/cli.ts blind-pairs manifest.json replay human.json judge.json
```

Use a fresh output folder each time. Paths are relative to the working directory. Supply only trusted local manifests and pictures the intended reader may see. Replace the example digests with the original PNGs’ lowercase SHA-256 values.

```json
{
  "seed": "private-draw-1",
  "scenarios": [
    {"id":"first", "png":"one.png", "sha256":"<64 hex digits>", "source":"revision 1"},
    {"id":"second", "png":"two.png", "sha256":"<64 hex digits>", "source":"revision 2"}
  ],
  "pairs": [["first","second","Which screen makes pickup easier?"]]
}
```

Keep the manifest and **evidence.json** private. The latter records side assignments, source references and actual cost per artifact when supplied as `costUsd`. Null means unknown. A list-price estimate or a receipt covering multiple artifacts cannot establish individual charges. Missing files, missing pins, changed bytes and unsupported pictures leave the pair in the record with `ready: false`. Read each artifact’s `problem`. A ready pair passed file, digest and static PNG chunk checks. Inspect it for decoding problems, visible signatures and other identifying content before review.

The optional third field of a pair is the reader’s question. It is visible to readers, so omit names and identifying details. Changing it invalidates prior responses.

Use only **review/** for readers. Open README.md to see the pairs or read ballot.json for filenames. Review copies omit source names, text chunks, EXIF and timestamps while preserving raster data and color profiles. Pixels and profiles can still identify a source. Keep the original files untouched. A seed, source IDs and digests fix the draw and ballot IDs. Changing a draw or replacing a picture invalidates its old responses.

Give both readers the same question and ballot independently. Save their answers in separate files. For example, the shape for a human choice is

```json
{"kind":"human","reader":"reader-1","votes":[{"ballot":"<id from ballot.json>","pick":"A"}]}
```

Use `kind: "judge"` and an exact evaluator revision for a recorded automated reading. The operator is responsible for the attribution. Never turn a machine ranking into a human label. Each response accepts an optional `reason`. Keep `tie`, `both`, `neither` and `unsure` as given. Omit an unseen ballot. Replay once per reader combination and keep disagreements.

Only shared A/B decisions enter [judge calibration](../src/judge-calibration.ts), with A encoded as 1 and B as 0. The mean absolute error is the disagreement fraction. Below two matched decisions calibration stays null. Repeated work, shared position bias and comparisons within one brief limit interpretation. These observations cannot establish improvement, independence or a promotion decision.
