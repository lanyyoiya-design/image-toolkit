const { test } = require("node:test");
const assert = require("node:assert/strict");
const { applyMaskToPixels } = require("../app/mask-editor.js");

test("keep brush restores source RGB lost by a fully transparent color canvas", () => {
  const original = Uint8ClampedArray.from([255, 255, 255, 255]);
  for (const coverage of [64, 255]) {
    const pixels = Uint8ClampedArray.from([0, 0, 0, 0]);
    applyMaskToPixels(
      pixels,
      original,
      [coverage],
      { coverage: [coverage], value: [255] },
      true,
    );
    assert.deepEqual([...pixels], [255, 255, 255, coverage]);
  }
});

test("mask always multiplies original alpha, including keep strokes", () => {
  const original = Uint8ClampedArray.from([120, 80, 60, 128, 255, 255, 255, 0]);
  const pixels = original.slice();
  applyMaskToPixels(pixels, original, [128, 255], null, false);
  assert.equal(pixels[3], 64);
  assert.equal(pixels[7], 0);
});

test("unpainted color-removal edges retain corrected RGB", () => {
  const pixels = Uint8ClampedArray.from([180, 10, 20, 100]);
  applyMaskToPixels(
    pixels,
    [210, 70, 80, 255],
    [100],
    { coverage: [0], value: [0] },
    true,
  );
  assert.deepEqual([...pixels], [180, 10, 20, 100]);
});
