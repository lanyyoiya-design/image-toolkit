# Image Toolkit

A local-first image toolbox for asset production: sprite slicing, batch
background removal, and compression/conversion. Everything runs on your own
machine — images are never uploaded.

[中文说明](README.md)

## Features

- **One-click pipeline**: remove background → auto-detect and slice multiple
  assets into individual images → compress to the chosen format/quality.
  Supports batch processing.
- **Sprite slicing**: detects transparent or solid-color backgrounds
  (including white-background JPGs), groups complete assets, merges small
  decorations (stars, hearts) into nearby subjects, supports grid layouts
  and exclusions.
- **Batch matting**: automatically picks asset/photo handling and splits
  multiple subjects; cartoon assets keep white bodies and light areas inside
  broken outlines, photos use a local AI model. Outputs transparent PNG/WebP.
- **Edge refinement**: detail repair, haze removal, edge shrink/expand.
- **Brush repair**: keep/remove brushes with size and hardness controls,
  undo/redo, original image untouched.
- **Compress & convert**: WebP / PNG / JPG / smallest-format auto mode;
  quality, color count and dimensions adjustable, with live encoded-size
  preview.
- **ZIP export**: flat archive of all images, no reports or previews;
  duplicate names auto-numbered.

## Quick start

Windows: double-click `启动工具合集.bat` and keep the launcher window open;
close it to stop the local service. `index.html` can also be opened directly
for offline features.

The first use of an AI matting model downloads it once; afterwards all
processing is local. See [docs/使用说明.md](docs/使用说明.md) for detailed
usage and [docs/开发说明.md](docs/开发说明.md) for the source layout.

## Layout

```text
index.html          Web UI (offline features work standalone)
app/                UI logic, styles, slicing and brush engines
backend/            Local AI matting, mask refinement, lossless WebP, CLI
scripts/            Launcher scripts
docs/               Usage/dev docs and third-party licenses
tests/              Automated tests (fixtures generated in memory)
requirements.txt    Python dependencies
```

## License

MIT — see [LICENSE](LICENSE). Third-party components are listed in
[docs/THIRD_PARTY.md](docs/THIRD_PARTY.md).
