const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const core = vm.createContext({
  Uint8Array,
  Uint8ClampedArray,
  Int32Array,
  TextEncoder,
  Blob,
});
for (const name of ["image-core.js", "sprite-analysis.js"])
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, "../app", name), "utf8"),
    core,
  );
const options = {
  gap: 0,
  minArea: 16,
  minSize: 0,
  alpha: 8,
  sort: "reading",
  group: true,
};
function picture(w, h) {
  const data = new Uint8ClampedArray(w * h * 4).fill(255);
  const rect = (x, y, width, height, color) => {
    for (let yy = y; yy < y + height; yy++)
      for (let xx = x; xx < x + width; xx++) data.set(color, (yy * w + xx) * 4);
  };
  return { data, rect, w, h };
}
const ink = [45, 30, 20, 255],
  brown = [190, 140, 60, 255],
  white = [255, 255, 255, 255];

test("opaque artwork separates into subjects and keeps nearby detached decorations", () => {
  const p = picture(260, 160);
  p.rect(20, 35, 75, 85, brown);
  p.rect(160, 35, 75, 85, brown);
  p.rect(103, 25, 10, 10, [255, 190, 40, 255]);
  const result = core.analyzeSprites(p.data, p.w, p.h, options);
  assert.equal(result.profile.flat, true);
  assert.equal(result.boxes.length, 2);
  assert.equal(result.boxes[0].x, 20);
  assert(result.boxes[0].w >= 93);
  assert.equal(result.mask[30 * p.w + 100], 0);
  assert.equal(
    core.analyzeSprites(p.data, p.w, p.h, { ...options, group: false }).boxes
      .length,
    3,
  );
});

test("white interior survives a broken outline while exterior becomes transparent", () => {
  const p = picture(180, 160);
  p.rect(35, 30, 100, 100, ink);
  p.rect(41, 36, 88, 88, white);
  p.rect(79, 30, 12, 6, white);
  const result = core.illustrationMask(p.data, p.w, p.h, { seal: 8 });
  assert.equal(result.mask[80 * p.w + 85], 255);
  assert.equal(result.mask[5 * p.w + 5], 0);
});

test("outline repair reopens deep narrow exterior slots without removing closed white features", () => {
  const p = picture(180, 160);
  p.rect(30, 25, 110, 110, brown);
  p.rect(72, 25, 10, 55, white);
  p.rect(45, 90, 12, 12, white);
  const mask = core.illustrationMask(p.data, p.w, p.h, { seal: 8 }).mask;
  assert.equal(mask[32 * p.w + 77], 0);
  assert.equal(mask[74 * p.w + 77], 0);
  assert.equal(mask[96 * p.w + 51], 255);
  assert.equal(mask[105 * p.w + 110], 255);
});

test("automatic outline repair keeps an open crotch and arm gap transparent", () => {
  const p = picture(260, 220);
  p.rect(50, 30, 110, 145, brown);
  p.rect(89, 140, 16, 35, white);
  p.rect(160, 55, 18, 20, brown);
  const mask = core.illustrationMask(p.data, p.w, p.h).mask;
  assert.equal(mask[168 * p.w + 96], 0);
  assert.equal(mask[50 * p.w + 163], 0);
  assert.equal(mask[80 * p.w + 90], 255);
});

test("sealing outlines never merges subjects in adjacent rows", () => {
  const p = picture(180, 240);
  p.rect(40, 25, 90, 85, brown);
  p.rect(40, 123, 90, 85, brown);
  const mask = core.illustrationMask(p.data, p.w, p.h, { seal: 15 }).mask;
  const data = p.data.slice();
  for (let i = 0; i < mask.length; i++) data[i * 4 + 3] = mask[i];
  assert.equal(mask[116 * p.w + 80], 0);
  assert.equal(core.analyzeSprites(data, p.w, p.h, options).boxes.length, 2);
});

test("background estimate tolerates a dirty corner and rejects multicolor borders", () => {
  const p = picture(180, 160);
  p.rect(0, 0, 3, 3, ink);
  assert.equal(core.backgroundProfile(p.data, p.w, p.h).flat, true);
  p.rect(0, 0, 90, 160, brown);
  assert.equal(core.backgroundProfile(p.data, p.w, p.h).flat, false);
});

test("existing alpha is authoritative for white foreground and transparent holes", () => {
  const p = picture(180, 160);
  p.data.fill(0);
  p.rect(30, 25, 60, 75, white);
  p.rect(40, 35, 10, 10, [0, 0, 0, 0]);
  const result = core.analyzeSprites(p.data, p.w, p.h, options);
  assert.equal(result.profile.hasAlpha, true);
  assert.equal(result.profile.flat, false);
  assert.equal(result.boxes.length, 1);
  assert.equal(result.mask[30 * p.w + 35], 255);
  assert.equal(result.mask[40 * p.w + 45], 0);
});

test("JPEG-like near-white speckles do not create slices", () => {
  const p = picture(180, 160);
  p.rect(40, 40, 70, 70, brown);
  p.rect(120, 20, 15, 15, [247, 247, 247, 255]);
  const result = core.analyzeSprites(p.data, p.w, p.h, options);
  assert.equal(result.boxes.length, 1);
  assert.equal(result.mask[25 * p.w + 125], 0);
});

test("detached underline remains detached after outline repair", () => {
  const p = picture(180, 160);
  p.rect(40, 25, 90, 75, brown);
  p.rect(50, 110, 70, 3, ink);
  const mask = core.illustrationMask(p.data, p.w, p.h, { seal: 15 }).mask;
  assert.equal(mask[105 * p.w + 80], 0);
  assert.equal(mask[111 * p.w + 80], 255);
});

test("overlapping decoration bounds do not assign neighboring subject pixels to the same slice", () => {
  const p = picture(240, 170);
  p.rect(20, 50, 70, 80, brown);
  p.rect(110, 30, 80, 100, brown);
  p.rect(88, 15, 10, 10, [255, 190, 40, 255]);
  const r = core.analyzeSprites(p.data, p.w, p.h, options);
  assert.equal(r.boxes.length, 2);
  assert(r.boxes[1].x < 90);
  assert.equal(r.owners[70 * p.w + 88], 1);
  assert.equal(r.owners[20 * p.w + 95], 2);
});

test("pixel ownership follows a different numbering order", () => {
  const p = picture(260, 180);
  p.rect(20, 55, 70, 80, brown);
  p.rect(150, 30, 70, 80, brown);
  const r = core.analyzeSprites(p.data, p.w, p.h, { ...options, sort: "none" });
  assert.equal(r.boxes[0].x, 150);
  assert.equal(r.owners[60 * p.w + 160], 1);
  assert.equal(r.owners[60 * p.w + 30], 2);
});

test("edge refinement removes a known white matte and creates fractional alpha", () => {
  const p = picture(100, 90),
    mask = new Uint8ClampedArray(p.w * p.h);
  p.rect(20, 20, 60, 50, ink);
  // A 25% covered edge photographed against white.
  const blended = ink.map((v, k) =>
    k === 3 ? 255 : Math.round(v * 0.25 + 255 * 0.75),
  );
  p.rect(20, 20, 1, 50, blended);
  for (let y = 20; y < 70; y++) mask.fill(255, y * p.w + 20, y * p.w + 80);
  const r = core.refineIllustrationEdges(
    p.data,
    p.w,
    p.h,
    mask,
    [255, 255, 255],
  );
  const edge = 40 * p.w + 20,
    interior = 40 * p.w + 50;
  assert(r.mask[edge] > 0 && r.mask[edge] < 128);
  for (let k = 0; k < 3; k++)
    assert(Math.abs(r.pixels[edge * 4 + k] - ink[k]) <= 3);
  assert.equal(r.mask[interior], 255);
  assert.deepEqual(
    Array.from(r.pixels.slice(interior * 4, interior * 4 + 3)),
    ink.slice(0, 3),
  );
  assert.equal(r.mask[40 * p.w + 19], 0);
});

test("edge smoothing keeps thin accents and preserves pixel edges when disabled", () => {
  const p = picture(100, 90),
    mask = new Uint8ClampedArray(p.w * p.h);
  p.rect(30, 20, 3, 50, ink);
  for (let y = 20; y < 70; y++) mask.fill(255, y * p.w + 30, y * p.w + 33);
  const r = core.refineIllustrationEdges(
    p.data,
    p.w,
    p.h,
    mask,
    [255, 255, 255],
  );
  assert(r.mask[40 * p.w + 31] >= 200);
  assert.equal(r.mask[40 * p.w + 29], 0);
  const off = core.refineIllustrationEdges(
    p.data,
    p.w,
    p.h,
    mask,
    [255, 255, 255],
    0,
  );
  assert.deepEqual(off.mask, mask);
  assert.equal(off.pixels, null);
});
