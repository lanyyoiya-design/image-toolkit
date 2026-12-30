const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function runtime() {
  const core = vm.createContext({
    Uint8Array,
    Uint8ClampedArray,
    Int32Array,
    Float32Array,
    TextEncoder,
    Blob,
    Math,
    setTimeout,
  });
  for (const name of ["image-core.js", "sprite-analysis.js", "toolbox.js"]) {
    let source = fs.readFileSync(path.join(__dirname, "../app", name), "utf8");
    // Load the production functions, before browser event registration.
    if (name === "toolbox.js")
      source = source.split(
        /\r?\ndocument\r?\n\s*\.querySelectorAll\("\.mode"\)/,
      )[0];
    vm.runInContext(source, core);
  }
  return core;
}
function image(two = true, opaque = false) {
  const w = 240,
    h = 140,
    data = new Uint8ClampedArray(w * h * 4);
  if (opaque) data.fill(255);
  else
    for (const left of two ? [20, 150] : [20])
      for (let y = 25; y < 105; y++)
        for (let x = left; x < left + 60; x++)
          data.set([180, 130, 60, 255], (y * w + x) * 4);
  return {
    width: w,
    height: h,
    getContext: () => ({ getImageData: () => ({ data }) }),
  };
}
const options = {
  mode: "pipeline",
  splitMethod: "grid",
  cols: 4,
  rows: 3,
  alpha: 8,
  gap: 0,
  minArea: 16,
  minSize: 0,
  group: true,
  sort: "reading",
  padding: 0,
  maxSize: 0,
  trim: false,
};

test("one-click flow automatically splits multiple subjects regardless of manual grid settings", () => {
  const core = runtime(),
    plan = core.planOutputs(image(), options);
  assert.equal(plan.sliced, true);
  assert.equal(plan.boxes.length, 2);
  assert.deepEqual(
    Array.from(plan.boxes, (b) => [b.x, b.y, b.w, b.h]),
    [
      [20, 25, 60, 80],
      [150, 25, 60, 80],
    ],
  );
  assert.equal(plan.ownership[50 * 240 + 30], 1);
  assert.equal(plan.ownership[50 * 240 + 160], 2);
  assert.equal(
    core.planOutputs(image(), { ...options, mode: "remove" }).boxes.length,
    2,
  );
});

test("automatic single-subject output respects trimming and accepts a full-frame subject", () => {
  const core = runtime();
  const whole = core.planOutputs(image(false), options);
  assert.equal(whole.sliced, false);
  assert.equal(whole.ownership, null);
  assert.deepEqual(Array.from(Object.values(whole.boxes[0])), [0, 0, 240, 140]);
  const trim = core.planOutputs(image(false), { ...options, trim: true });
  assert.deepEqual(Array.from(Object.values(trim.boxes[0])), [20, 25, 60, 80]);
  assert.equal(core.planOutputs(image(false, true), options).sliced, false);
  assert.throws(
    () =>
      core.planOutputs(image(false, true), {
        ...options,
        mode: "split",
        splitMethod: "auto",
        removeFirst: true,
      }),
    /没有可识别/,
  );
});

test("an obsolete multi-slice preview stops before publishing partial results", async () => {
  const core = runtime();
  let active = true,
    calls = 0;
  core.crop = (_src, box) => box;
  core.encode = async (box) => {
    calls++;
    active = false;
    return { blob: new Blob(["image"]), format: "webp", w: box.w, h: box.h };
  };
  const it = { file: { name: "sheet.jpg" }, outputs: [] };
  const result = await core.createOutputs(it, options, image(), () => active);
  assert.equal(result, null);
  assert.equal(calls, 1);
  assert.equal(it.outputs.length, 0);
});

test("ZIP contains only included images at its root and preserves duplicate names", async () => {
  const core = runtime();
  const items = [
    {
      outputs: [
        { included: true, name: "素材_001.webp", blob: new Blob(["first"]) },
        { included: false, name: "excluded.png", blob: new Blob(["skip"]) },
      ],
    },
    {
      outputs: [
        { included: true, name: "素材_001.webp", blob: new Blob(["second"]) },
        { included: true, name: "素材_001_2.webp", blob: new Blob(["third"]) },
      ],
    },
  ];
  const zip = Buffer.from(await (await core.zipFiles(items)).arrayBuffer());
  const entries = [];
  let offset = 0;
  while (zip.readUInt32LE(offset) === 0x04034b50) {
    const size = zip.readUInt32LE(offset + 18),
      nameLength = zip.readUInt16LE(offset + 26),
      extra = zip.readUInt16LE(offset + 28);
    const start = offset + 30 + nameLength + extra;
    entries.push([
      zip.subarray(offset + 30, offset + 30 + nameLength).toString("utf8"),
      zip.subarray(start, start + size).toString(),
    ]);
    offset = start + size;
  }
  assert.deepEqual(entries, [
    ["素材_001.webp", "first"],
    ["素材_001_2.webp", "second"],
    ["素材_001_2_2.webp", "third"],
  ]);
  assert(
    entries.every(([name]) => !name.includes("/") && !name.endsWith(".json")),
  );
});
