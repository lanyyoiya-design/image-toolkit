"use strict";

// Compositor-inspired: cache inference, edit an independent mask, debounce real encoded previews.
let editTool = "pan",
  liveVersion = 0,
  liveTimer = null,
  liveRunning = false,
  paintStroke = null;
const preferenceKey = "image-toolbox-v2";
const remembered = [
  "format",
  "quality",
  "colors",
  "lossless",
  "maxSize",
  "trim",
  "jpgBg",
  "removeMethod",
  "model",
  "refine",
  "matteContrast",
  "shiftEdge",
  "tolerance",
  "feather",
  "bgSource",
  "bgColor",
  "autoPreview",
  "seal",
  "smooth",
  "removeFirst",
  "splitMethod",
  "group",
  "cols",
  "rows",
  "gap",
  "minArea",
  "minSize",
  "alpha",
  "padding",
  "sort",
];
let preferences = { modes: {} };
function rememberSettings() {
  const values = {};
  for (const id of remembered)
    values[id] = $(id).type === "checkbox" ? $(id).checked : $(id).value;
  preferences.modes[state.mode] = values;
  preferences.mode = state.mode;
  preferences.version = 4;
  try {
    localStorage.setItem(preferenceKey, JSON.stringify(preferences));
  } catch {}
}
function restoreModeSettings(mode) {
  for (const [id, value] of Object.entries(preferences.modes[mode] || {})) {
    if (!remembered.includes(id)) continue;
    const el = $(id);
    if (el.type === "checkbox") el.checked = !!value;
    else el.value = String(value);
  }
}
function settingsChanged() {
  syncSettings();
  rememberSettings();
  invalidate();
  scheduleLivePreview();
}
function cancelLivePreview() {
  clearTimeout(liveTimer);
  liveVersion++;
}
function previewMessage(text, error = false) {
  $("livePreview").textContent = text;
  $("livePreview").classList.toggle("error", error);
}
function scheduleLivePreview() {
  clearTimeout(liveTimer);
  liveVersion++;
  if (state.busy || state.importing || !current() || !$("autoPreview").checked)
    return;
  const it = current();
  let o;
  try {
    o = settings();
  } catch (e) {
    previewMessage(e.message, true);
    return;
  }
  if (o.mode === "split") {
    previewMessage("切图参数已就绪，点击批量切图生成素材。");
    return;
  }
  if (needsRemoval(o) && resolveRemovalMethod(it, o) === "ai" && !it.rawMask) {
    previewMessage("先点击批量抠图识别主体，之后调整边缘和质量会自动预览。");
    return;
  }
  previewMessage("正在更新当前图片…");
  liveTimer = setTimeout(runLivePreview, 200);
}
async function runLivePreview() {
  if (liveRunning) return;
  const version = liveVersion,
    it = current();
  if (!it || state.busy || state.importing || !$("autoPreview").checked) return;
  const o = settings();
  liveRunning = true;
  if (o.mode === "split") {
    liveRunning = false;
    return;
  }
  try {
    const src = needsRemoval(o) ? await removalSource(it, o) : it.source;
    if (version !== liveVersion || state.busy) return;
    const result = await createOutputs(
      it,
      o,
      src,
      () => version === liveVersion && !state.busy,
    );
    if (!result) return;
    applyOutputs(it, o, src, result);
    it.status = "预览已完成";
    it.error = false;
    state.focused = 0;
    if (editTool === "keep" || editTool === "erase") it.editSurface = src;
    else it.editSurface = null;
    renderQueue();
    showPreview(true);
  } catch (e) {
    if (version === liveVersion) previewMessage(e.message, true);
  } finally {
    liveRunning = false;
    if (version !== liveVersion && !state.busy && $("autoPreview").checked)
      liveTimer = setTimeout(runLivePreview, 200);
  }
}
function sourceProfile(it) {
  return (it.profile ||= backgroundProfile(
    it.source
      .getContext("2d")
      .getImageData(0, 0, it.source.width, it.source.height).data,
    it.source.width,
    it.source.height,
  ));
}
function resolveRemovalMethod(it, o) {
  if (o.removeMethod !== "auto") return o.removeMethod;
  const profile = sourceProfile(it);
  return profile.hasAlpha ? "preserve" : profile.flat ? "illustration" : "ai";
}
function removalNote(it, o) {
  if (!needsRemoval(o)) return "";
  return (
    " · " +
    ({
      illustration: "素材抠图",
      preserve: "保留原有透明",
      ai: "AI 抠图",
      edge: "边缘去色",
      color: "同色去除",
    }[it.removalMethod] || "抠图")
  );
}
function rawKey(o, method) {
  return JSON.stringify(
    method === "ai"
      ? ["ai", o.model]
      : [
          method,
          o.bgSource,
          o.bgColor,
          o.tolerance,
          o.feather,
          o.seal,
          o.smooth,
        ],
  );
}
async function rawMask(it, o) {
  const method = resolveRemovalMethod(it, o),
    key = rawKey(o, method);
  if (it.rawKey === key && it.rawMask) return it.rawMask;
  if (it.rawJob?.key === key) return it.rawJob.promise;
  const job = (async () => {
    let mask = new Uint8ClampedArray(it.source.width * it.source.height);
    if (method === "preserve") {
      mask.fill(255);
      it.colorSource = null;
    } else if (method === "illustration") {
      await yieldUI();
      const data = it.source
        .getContext("2d")
        .getImageData(0, 0, it.source.width, it.source.height).data;
      const result = illustrationMask(data, it.source.width, it.source.height, {
        color:
          o.bgSource === "custom"
            ? backgroundColor(data, it.source.width, it.source.height, o)
            : sourceProfile(it).color,
        tolerance: o.tolerance,
        feather: o.feather,
        seal: o.seal || undefined,
        smooth: o.smooth,
      });
      mask = result.mask;
      it.colorSource = null;
      if (result.pixels) {
        it.colorSource = canvas(it.source.width, it.source.height);
        const ctx = it.colorSource.getContext("2d"),
          image = ctx.createImageData(it.source.width, it.source.height);
        image.data.set(result.pixels);
        ctx.putImageData(image, 0, 0);
      }
    } else if (method === "ai") {
      const poll = setInterval(async () => {
        try {
          const response = await fetch("/api/status"),
            s = await response.json();
          if (state.busy && s.model) $("progressText").textContent = s.message;
        } catch {}
      }, 2000);
      try {
        const gray = await decode(
            await api(
              `/api/mask?model=${encodeURIComponent(o.model)}`,
              it.file,
            ),
          ),
          d = gray
            .getContext("2d")
            .getImageData(0, 0, gray.width, gray.height).data;
        for (let p = 0; p < mask.length; p++) mask[p] = d[p * 4];
        gray.width = gray.height = 1;
        it.colorSource = null;
      } finally {
        clearInterval(poll);
      }
    } else {
      const color = removeColor(it.source, o),
        d = color
          .getContext("2d")
          .getImageData(0, 0, color.width, color.height).data,
        original = it.source
          .getContext("2d")
          .getImageData(0, 0, color.width, color.height).data;
      for (let p = 0; p < mask.length; p++)
        mask[p] = original[p * 4 + 3]
          ? Math.min(
              255,
              Math.round((d[p * 4 + 3] / original[p * 4 + 3]) * 255),
            )
          : 0;
      it.colorSource = color;
    }
    it.rawMask = mask;
    it.rawKey = key;
    it.removalMethod = method;
    it.refinedKey = null;
    it.refinedMask = null;
    if (!it.editor)
      it.editor = new MaskEditor(it.source.width, it.source.height);
    return mask;
  })();
  it.rawJob = { key, promise: job };
  try {
    return await job;
  } finally {
    if (it.rawJob?.promise === job) it.rawJob = null;
  }
}
function rgbaWithMask(it, mask) {
  const w = it.source.width,
    h = it.source.height,
    c = canvas(w, h),
    ctx = c.getContext("2d");
  const image = (it.colorSource || it.source)
    .getContext("2d")
    .getImageData(0, 0, w, h);
  const original = it.source.getContext("2d").getImageData(0, 0, w, h).data;
  applyMaskToPixels(image.data, original, mask, it.editor, !!it.colorSource);
  ctx.putImageData(image, 0, 0);
  return c;
}
async function removalSource(it, o) {
  const mask = await rawMask(it, o),
    key = JSON.stringify([it.rawKey, o.refine, o.matteContrast, o.shiftEdge]);
  let base = mask;
  if (
    resolveRemovalMethod(it, o) === "ai" &&
    (o.refine || o.matteContrast || o.shiftEdge)
  ) {
    if (it.refinedKey === key && it.refinedMask) base = it.refinedMask;
    else {
      // Send guide and matte separately: putting the mask in alpha would discard RGB under transparent pixels.
      const upload = canvas(it.source.width, it.source.height),
        ctx = upload.getContext("2d"),
        pixels = ctx.createImageData(upload.width, upload.height);
      for (let p = 0; p < mask.length; p++) {
        pixels.data[p * 4] =
          pixels.data[p * 4 + 1] =
          pixels.data[p * 4 + 2] =
            mask[p];
        pixels.data[p * 4 + 3] = 255;
      }
      ctx.putImageData(pixels, 0, 0);
      const maskBlob = await blobCanvas(upload);
      upload.width = upload.height = 1;
      const blob = zipStore([
        { name: "guide", data: new Uint8Array(await it.file.arrayBuffer()) },
        { name: "mask", data: new Uint8Array(await maskBlob.arrayBuffer()) },
      ]);
      const gray = await decode(
        await api(
          `/api/refine?radius=${o.refine}&contrast=${o.matteContrast}&shift=${o.shiftEdge}`,
          blob,
        ),
      );
      const d = gray
        .getContext("2d")
        .getImageData(0, 0, gray.width, gray.height).data;
      base = new Uint8ClampedArray(mask.length);
      for (let p = 0; p < base.length; p++) base[p] = d[p * 4];
      gray.width = gray.height = 1;
      it.refinedKey = key;
      it.refinedMask = base;
    }
  }
  it.maskBase = base;
  it.lastMaskOptions = o;
  return rgbaWithMask(it, it.editor?.apply(base) || base);
}
function syncEditor() {
  const it = current(),
    ready = !!(it?.rawMask && needsRemoval(settingsSafe()));
  if ($("removeMethod").value === "auto" && it) {
    const method = resolveRemovalMethod(it, settingsSafe());
    $("aiSettings").hidden = method !== "ai";
    $("illustrationSettings").hidden = method !== "illustration";
    $("colorSettings").hidden = method !== "illustration";
  }
  $("editorTools").hidden = !ready;
  $("undo").disabled = state.busy || !it?.editor?.past.length;
  $("redo").disabled = state.busy || !it?.editor?.future.length;
  $("resetEdits").disabled = state.busy || !it?.editor;
  document.querySelectorAll("[data-edit]").forEach((b) => {
    b.classList.toggle("active", b.dataset.edit === editTool);
    b.disabled = state.busy;
  });
  $("view").classList.toggle(
    "painting",
    ready && (editTool === "keep" || editTool === "erase"),
  );
  $("view").classList.toggle("sampling", editTool === "sample");
}
function settingsSafe() {
  try {
    return settings();
  } catch {
    return { mode: state.mode };
  }
}
function chooseTool(tool) {
  if (state.busy) return;
  editTool = tool;
  const it = current();
  if ((tool === "keep" || tool === "erase") && it?.maskBase) {
    state.original = false;
    it.editSurface = rgbaWithMask(it, it.editor.apply(it.maskBase));
    showPreview(true);
  } else if (tool === "sample") {
    state.original = true;
    showPreview(true);
    toast("点击图片背景取色");
  } else {
    if (it) it.editSurface = null;
    showPreview(true);
  }
  syncEditor();
}
function point(e) {
  const r = $("view").getBoundingClientRect();
  return {
    x: (e.clientX - r.left - state.ox) / state.scale,
    y: (e.clientY - r.top - state.oy) / state.scale,
  };
}
function paintRefresh(it) {
  it.editSurface = rgbaWithMask(it, it.editor.apply(it.maskBase));
  state.original = false;
  draw();
}
function changedMask(it) {
  cleanupResult(it);
  it.status = "修补已更新";
  it.error = false;
  paintRefresh(it);
  paintItem(it);
  updateActions();
  syncEditor();
  scheduleLivePreview();
}
function pickBackground(it, p) {
  const w = it.source.width,
    h = it.source.height,
    x = Math.floor(p.x),
    y = Math.floor(p.y);
  if (x < 0 || y < 0 || x >= w || y >= h) return;
  const radius = (+$("sampleSize").value - 1) / 2,
    left = Math.max(0, x - radius),
    top = Math.max(0, y - radius),
    sw = Math.min(w, x + radius + 1) - left,
    sh = Math.min(h, y + radius + 1) - top;
  const d = it.source.getContext("2d").getImageData(left, top, sw, sh).data;
  const sums = [0, 0, 0];
  let count = 0;
  for (let i = 0; i < d.length; i += 4)
    if (d[i + 3]) {
      for (let k = 0; k < 3; k++) sums[k] += d[i + k];
      count++;
    }
  if (!count) {
    toast("该区域完全透明，请点击有颜色的背景");
    return;
  }
  $("bgColor").value =
    "#" +
    sums
      .map((v) =>
        Math.round(v / count)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("");
  $("bgSource").value = "custom";
  if (["ai", "auto"].includes($("removeMethod").value))
    $("removeMethod").value = "illustration";
  state.original = false;
  editTool = "pan";
  settingsChanged();
  toast("已选背景色 " + $("bgColor").value);
}
const editorView = $("view");
editorView.addEventListener(
  "pointerdown",
  (e) => {
    if (state.busy || editTool === "pan") return;
    const it = current();
    if (!it) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const p = point(e);
    if (editTool === "sample") {
      pickBackground(it, p);
      return;
    }
    if (!it.maskBase || !it.editor) return;
    cancelLivePreview();
    editorView.setPointerCapture(e.pointerId);
    it.editor.begin();
    paintStroke = {
      it,
      last: p,
      size: +$("brushSize").value || 60,
      hardness: +$("brushHardness").value / 100,
      target: editTool === "keep" ? 255 : 0,
    };
    it.editor.stamp(
      p.x,
      p.y,
      paintStroke.size,
      paintStroke.hardness,
      paintStroke.target,
    );
    paintRefresh(it);
  },
  { capture: true },
);
editorView.addEventListener(
  "pointermove",
  (e) => {
    if (!paintStroke) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const p = point(e),
      s = paintStroke;
    s.it.editor.line(s.last, p, s.size, s.hardness, s.target);
    s.last = p;
    paintRefresh(s.it);
  },
  { capture: true },
);
function finishPaint(e) {
  if (!paintStroke) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  const it = paintStroke.it;
  paintStroke = null;
  if (it.editor.end()) changedMask(it);
}
editorView.addEventListener("pointerup", finishPaint, { capture: true });
editorView.addEventListener("pointercancel", finishPaint, { capture: true });
document
  .querySelectorAll("[data-edit]")
  .forEach((b) => (b.onclick = () => chooseTool(b.dataset.edit)));
$("pickColor").onclick = () => chooseTool("sample");
$("undo").onclick = () => {
  const it = current();
  if (it?.editor?.undo()) changedMask(it);
};
$("redo").onclick = () => {
  const it = current();
  if (it?.editor?.redo()) changedMask(it);
};
$("resetEdits").onclick = () => {
  const it = current();
  if (it?.editor?.reset()) changedMask(it);
};
document.addEventListener("keydown", (e) => {
  if (
    !(e.ctrlKey || e.metaKey) ||
    e.target.matches("input,textarea,select") ||
    state.busy
  )
    return;
  if (e.key.toLowerCase() === "z") {
    e.preventDefault();
    $(e.shiftKey ? "redo" : "undo").click();
  } else if (e.key.toLowerCase() === "y") {
    e.preventDefault();
    $("redo").click();
  }
});
$("qualityNumber").addEventListener("input", () => {
  const value = +$("qualityNumber").value;
  if (Number.isInteger(value) && value >= 1 && value <= 100) {
    $("quality").value = value;
    settingsChanged();
  }
});
$("actual").onclick = () => {
  const it = current();
  if (!it) return;
  const src = state.original
    ? it.source
    : it.editSurface || it.resultCanvas || it.source;
  state.scale = 1 / (devicePixelRatio || 1);
  state.ox = ($("canvasWrap").clientWidth - src.width * state.scale) / 2;
  state.oy = ($("canvasWrap").clientHeight - src.height * state.scale) / 2;
  draw();
};
editorView.addEventListener("dblclick", () => {
  if (editTool === "pan")
    Math.abs(state.scale * (devicePixelRatio || 1) - 1) < 0.001
      ? fit()
      : $("actual").click();
});
try {
  const saved = JSON.parse(localStorage.getItem(preferenceKey) || "null");
  if (saved?.modes) {
    preferences = saved;
    if ((saved.version || 0) < 3)
      for (const values of Object.values(preferences.modes)) {
        if (["ai", "edge"].includes(values.removeMethod)) {
          values.removeMethod = "auto";
          values.tolerance = "20";
          values.feather = "10";
        }
      }
    if ((saved.version || 0) < 4) {
      preferences.modes.pipeline ||= {
        ...preferences.modes.split,
        format: "webp",
      };
      preferences.mode = "pipeline";
    }
  }
} catch {}
if (modes[preferences.mode]) changeMode(preferences.mode);
else syncSettings();
