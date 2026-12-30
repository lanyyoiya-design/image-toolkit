"use strict";
const $ = (id) => document.getElementById(id);
const state = {
  mode: "pipeline",
  items: [],
  active: null,
  busy: false,
  cancel: false,
  token: null,
  serial: 0,
  original: false,
  scale: 1,
  ox: 0,
  oy: 0,
  focused: 0,
};
const modes = {
  split: [
    "把素材合集切成独立图片",
    "自动识别透明或纯色背景，按完整素材分组，也可以按网格切分。",
    "开始批量切图",
  ],
  remove: [
    "一键去掉背景，留下主体",
    "去掉背景后自动识别多个素材，分别导出透明图片。",
    "开始批量抠图",
  ],
  compress: [
    "压小体积，转换图片格式",
    "自由选择质量和格式，每张图片都显示实际处理后的体积。",
    "开始批量压缩",
  ],
  pipeline: [
    "抠图 → 自动切图 → 压缩，一次完成",
    "一张图里的多个素材自动分开；选择格式和质量，直接打包全部图片。",
    "一键处理全部图片",
  ],
};
function toast(message) {
  $("toast").textContent = message;
  $("toast").classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => $("toast").classList.remove("show"), 4500);
}
const yieldUI = () => new Promise((resolve) => setTimeout(resolve, 0));
function canvas(w, h) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}
function blobCanvas(c, type = "image/png", q = 1) {
  return new Promise((resolve, reject) =>
    c.toBlob(
      (b) =>
        b ? resolve(b) : reject(new Error("图片编码失败，请缩小尺寸后重试")),
      type,
      q,
    ),
  );
}
async function decode(blob) {
  const bitmap = await createImageBitmap(blob);
  if (bitmap.width * bitmap.height > 40000000) {
    bitmap.close();
    throw new Error("图片超过 4000 万像素，请先缩小尺寸");
  }
  const c = canvas(bitmap.width, bitmap.height);
  c.getContext("2d").drawImage(bitmap, 0, 0);
  bitmap.close();
  return c;
}
function stem(name) {
  return (
    name
      .replace(/\.[^.]+$/, "")
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, "_")
      .replace(/[. ]+$/, "")
      .slice(0, 100) || "图片"
  );
}
function save(blob, name) {
  const url = URL.createObjectURL(blob),
    a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
function settings() {
  const number = (id, min, max) => {
    const value = Number($(id).value);
    if (
      !Number.isFinite(value) ||
      !Number.isInteger(value) ||
      value < min ||
      value > max
    )
      throw new Error(
        `${$(id).parentElement.firstChild.textContent.trim()}：请输入 ${min}–${max} 之间的整数`,
      );
    return value;
  };
  return {
    mode: state.mode,
    format: $("format").value,
    quality: number("quality", 1, 100),
    refine: number("refine", 0, 30),
    matteContrast: number("matteContrast", 0, 100),
    shiftEdge: number("shiftEdge", -20, 20),
    seal: number("seal", 0, 60),
    smooth: number("smooth", 0, 3),
    colors: +$("colors").value,
    lossless: $("format").value === "webp" && $("lossless").checked,
    maxSize: number("maxSize", 0, 16384),
    trim: $("trim").checked,
    jpgBg: $("jpgBg").value,
    removeFirst: $("removeFirst").checked,
    removeMethod: $("removeMethod").value,
    model: $("model").value,
    bgSource: $("bgSource").value,
    bgColor: $("bgColor").value,
    tolerance: +$("tolerance").value,
    feather: +$("feather").value,
    splitMethod: $("splitMethod").value,
    group: $("group").checked,
    cols: number("cols", 1, 100),
    rows: number("rows", 1, 100),
    gap: number("gap", 0, 100),
    minArea: number("minArea", 1, 40000000),
    alpha: number("alpha", 0, 254),
    minSize: number("minSize", 0, 16384),
    padding: number("padding", 0, 500),
    sort: $("sort").value,
  };
}
function needsRemoval(o) {
  return (
    o.mode === "remove" ||
    o.mode === "pipeline" ||
    (o.mode === "split" && o.removeFirst)
  );
}
function autoSplit(o) {
  return o.mode === "remove" || o.mode === "pipeline";
}
function hasSlices(it) {
  return !!it?.sliced;
}
function cleanupResult(it) {
  for (const output of it.outputs || []) URL.revokeObjectURL(output.url);
  it.outputs = [];
  it.resultCanvas = null;
  it.editSurface = null;
  it.working = null;
  it.options = null;
  it.boxes = [];
  it.splitOwnership = null;
  it.sliced = false;
}
function invalidate() {
  if (state.busy) return;
  state.focused = 0;
  if (typeof cancelLivePreview === "function") cancelLivePreview();
  for (const it of state.items) {
    if (it.outputs.length) {
      cleanupResult(it);
      it.status = "设置已修改，请重新处理";
      it.error = false;
    }
  }
  renderQueue();
  showPreview(false);
}
function syncSettings() {
  const split = state.mode === "split",
    automatic = autoSplit({ mode: state.mode }),
    removing =
      state.mode === "remove" ||
      state.mode === "pipeline" ||
      (split && $("removeFirst").checked),
    fmt = $("format").value,
    method = $("removeMethod").value,
    ai = method === "ai" || method === "auto";
  $("splitSettings").hidden = !split && !automatic;
  $("splitSettingsTitle").textContent = split ? "切图设置" : "自动切图";
  $("autoSplitHint").hidden = !automatic;
  $("removeFirst").parentElement.hidden = !split;
  $("splitMethod").parentElement.hidden = !split;
  $("removeSettings").hidden = !removing;
  $("aiSettings").hidden = !ai;
  $("colorSettings").hidden = method === "ai";
  $("illustrationSettings").hidden =
    method !== "illustration" && method !== "auto";
  $("gridSettings").hidden = !split || $("splitMethod").value !== "grid";
  $("autoSettings").hidden = split && $("splitMethod").value !== "auto";
  $("qualityField").hidden = fmt === "png";
  $("colorsField").hidden = fmt !== "png" && fmt !== "auto";
  $("losslessField").hidden = fmt !== "webp";
  $("jpgField").hidden = fmt !== "jpg";
  $("quality").disabled =
    state.busy || (fmt === "webp" && $("lossless").checked);
  for (const id of ["quality", "tolerance", "feather", "smooth"])
    $(id + "Value").textContent = $(id).value;
  document
    .querySelectorAll(".presets button")
    .forEach((b) =>
      b.classList.toggle(
        "active",
        fmt === "png"
          ? { 65: 128, 85: 256, 95: 0 }[b.dataset.quality] ===
              +$("colors").value
          : +b.dataset.quality === +$("quality").value &&
              !$("lossless").checked,
      ),
    );
  $("formatHint").textContent =
    fmt === "jpg"
      ? removing
        ? "JPG 不支持透明；要透明图请选 PNG 或 WebP。"
        : "JPG 会将透明区域填充为所选颜色。"
      : fmt === "auto"
        ? "比较可用格式，选择体积最小的结果；透明图只选 PNG / WebP。"
        : "PNG 和 WebP 均可保留透明背景。";
  $("aiHint").textContent = state.token
    ? "模型在本机运行。首次使用下载模型，之后可离线使用。"
    : "AI 抠图请双击「启动工具合集.bat」。直接打开此网页可使用纯色抠图、切图和压缩。";
  $("process").textContent = modes[state.mode][2];
  $("qualityNumber").value = $("quality").value;
  for (const id of ["refine", "matteContrast", "shiftEdge"])
    $(id + "Value").textContent = $(id).value;
  updateActions();
  if (typeof syncEditor === "function") syncEditor();
}
function changeMode(mode) {
  if (state.busy) return;
  state.mode = mode;
  document
    .querySelectorAll(".mode")
    .forEach((b) => b.classList.toggle("active", b.dataset.mode === mode));
  $("modeTitle").textContent = modes[mode][0];
  $("modeDesc").textContent = modes[mode][1];
  $("format").value = mode === "split" || mode === "remove" ? "png" : "webp";
  $("lossless").checked = false;
  invalidate();
  syncSettings();
  if (typeof restoreModeSettings === "function") {
    restoreModeSettings(mode);
    syncSettings();
    scheduleLivePreview();
  }
  if (typeof rememberSettings === "function") rememberSettings();
}
async function connect() {
  if (location.protocol !== "http:") return false;
  try {
    const response = await fetch("/api/status");
    if (!response.ok) throw new Error();
    const data = await response.json();
    state.token = data.token;
    $("connection").textContent = "● 本机 AI 已连接";
    $("connection").classList.add("ready");
    syncSettings();
    return true;
  } catch {
    state.token = null;
    $("connection").textContent = "本地 AI 未连接";
    syncSettings();
    return false;
  }
}
async function api(path, blob) {
  if (!state.token && !(await connect()))
    throw new Error(
      "AI / WebP 无损需要本机服务，请双击「启动工具合集.bat」打开工具",
    );
  let response;
  try {
    response = await fetch(path, {
      method: "POST",
      headers: { "X-Toolbox-Token": state.token },
      body: blob,
    });
  } catch {
    throw new Error("本机服务连接中断，请重新运行「启动工具合集.bat」");
  }
  if (!response.ok) {
    let message = "处理失败";
    try {
      message = (await response.json()).error || message;
    } catch {}
    throw new Error(message);
  }
  return response.blob();
}
function backgroundColor(data, w, h, o) {
  if (o.bgSource === "custom")
    return [1, 3, 5].map((i) => parseInt(o.bgColor.slice(i, i + 2), 16));
  const corners = [0, w - 1, (h - 1) * w, w * h - 1].map((p) =>
    Array.from(data.slice(p * 4, p * 4 + 3)),
  );
  let a = 0,
    b = 1,
    best = Infinity;
  for (let i = 0; i < 4; i++)
    for (let j = i + 1; j < 4; j++) {
      const d = corners[i].reduce(
        (s, v, k) => s + Math.abs(v - corners[j][k]),
        0,
      );
      if (d < best) {
        best = d;
        a = i;
        b = j;
      }
    }
  return corners[a].map((v, k) => Math.round((v + corners[b][k]) / 2));
}
function removeColor(src, o) {
  const w = src.width,
    h = src.height,
    c = canvas(w, h),
    ctx = c.getContext("2d"),
    image = src.getContext("2d").getImageData(0, 0, w, h),
    d = image.data,
    key = backgroundColor(d, w, h, o),
    n = w * h;
  const distance = (p) =>
    Math.max(
      Math.abs(d[p * 4] - key[0]),
      Math.abs(d[p * 4 + 1] - key[1]),
      Math.abs(d[p * 4 + 2] - key[2]),
    );
  const limit = o.tolerance + o.feather,
    mask = new Uint8Array(n);
  if (o.removeMethod === "color") {
    for (let p = 0; p < n; p++)
      if (distance(p) <= limit || d[p * 4 + 3] === 0) mask[p] = 1;
  } else {
    const queue = new Int32Array(n);
    let head = 0,
      tail = 0;
    const add = (p) => {
      if (mask[p]) return;
      if (d[p * 4 + 3] === 0 || distance(p) <= limit) {
        mask[p] = 1;
        queue[tail++] = p;
      } else mask[p] = 2;
    };
    for (let x = 0; x < w; x++) {
      add(x);
      add((h - 1) * w + x);
    }
    for (let y = 0; y < h; y++) {
      add(y * w);
      add(y * w + w - 1);
    }
    while (head < tail) {
      const p = queue[head++],
        x = p % w;
      if (x > 0) add(p - 1);
      if (x < w - 1) add(p + 1);
      if (p >= w) add(p - w);
      if (p < n - w) add(p + w);
    }
  }
  for (let p = 0; p < n; p++)
    if (mask[p] === 1) {
      const i = p * 4;
      const factor = o.feather
        ? Math.max(0, Math.min(1, (distance(p) - o.tolerance) / o.feather))
        : 0;
      if (factor > 0 && factor < 1)
        for (let k = 0; k < 3; k++)
          d[i + k] = Math.max(
            0,
            Math.min(
              255,
              Math.round((d[i + k] - key[k] * (1 - factor)) / factor),
            ),
          );
      d[i + 3] = Math.round(d[i + 3] * factor);
    }
  ctx.putImageData(image, 0, 0);
  return c;
}
async function removed(it, o) {
  return removalSource(it, o);
}

function bounds(src, threshold = 0) {
  const { width: w, height: h } = src,
    d = src.getContext("2d").getImageData(0, 0, w, h).data;
  let x0 = w,
    y0 = h,
    x1 = -1,
    y1 = -1;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (d[(y * w + x) * 4 + 3] > threshold) {
        x0 = Math.min(x, x0);
        x1 = Math.max(x, x1);
        y0 = Math.min(y, y0);
        y1 = Math.max(y, y1);
      }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}
function crop(src, b, pad = 0, max = 0, ownership = null, owner = 0) {
  let w = b.w + 2 * pad,
    h = b.h + 2 * pad;
  const c = canvas(w, h);
  c.getContext("2d").drawImage(src, b.x, b.y, b.w, b.h, pad, pad, b.w, b.h);
  if (ownership) {
    const ctx = c.getContext("2d"),
      image = ctx.getImageData(0, 0, w, h);
    for (let y = 0; y < b.h; y++)
      for (let x = 0; x < b.w; x++)
        if (ownership[(b.y + y) * src.width + b.x + x] !== owner)
          image.data[((y + pad) * w + x + pad) * 4 + 3] = 0;
    ctx.putImageData(image, 0, 0);
  }
  if (max && Math.max(w, h) > max) {
    const ratio = max / Math.max(w, h),
      scaled = canvas(
        Math.max(1, Math.round(w * ratio)),
        Math.max(1, Math.round(h * ratio)),
      );
    const ctx = scaled.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(c, 0, 0, scaled.width, scaled.height);
    return scaled;
  }
  return c;
}
function hasTransparency(src) {
  const d = src.getContext("2d").getImageData(0, 0, src.width, src.height).data;
  for (let i = 3; i < d.length; i += 4) if (d[i] < 255) return true;
  return false;
}
async function encode(src, o) {
  async function one(fmt) {
    let blob;
    if (fmt === "png" && o.colors) {
      const packed = await encodePNG8(
        src.getContext("2d").getImageData(0, 0, src.width, src.height),
        o.colors,
      );
      blob = packed
        ? new Blob([packed.bytes], { type: "image/png" })
        : await blobCanvas(src);
    } else if (fmt === "webp" && o.lossless)
      blob = await api(
        `/api/encode?quality=${o.quality}`,
        await blobCanvas(src),
      );
    else if (fmt === "jpg") {
      const flat = canvas(src.width, src.height),
        ctx = flat.getContext("2d");
      ctx.fillStyle = o.jpgBg;
      ctx.fillRect(0, 0, flat.width, flat.height);
      ctx.drawImage(src, 0, 0);
      blob = await blobCanvas(flat, "image/jpeg", o.quality / 100);
    } else
      blob = await blobCanvas(
        src,
        fmt === "webp" ? "image/webp" : "image/png",
        o.quality / 100,
      );
    const expected = fmt === "jpg" ? "image/jpeg" : `image/${fmt}`;
    if (blob.type !== expected)
      throw new Error(
        `浏览器不支持 ${fmt.toUpperCase()} 编码，请换 Chrome / Edge`,
      );
    return { blob, format: fmt, w: src.width, h: src.height };
  }
  if (o.format !== "auto") return one(o.format);
  const candidates = [];
  for (const fmt of hasTransparency(src)
    ? ["png", "webp"]
    : ["png", "webp", "jpg"])
    candidates.push(await one(fmt));
  return candidates.sort((a, b) => a.blob.size - b.blob.size)[0];
}
function planOutputs(src, o) {
  const manual = o.mode === "split";
  let boxes,
    ownership = null,
    sliced = manual;
  if (manual || autoSplit(o)) {
    if (manual && o.splitMethod === "grid")
      boxes = gridSprites(src.width, src.height, o.cols, o.rows);
    else {
      const image = src
        .getContext("2d")
        .getImageData(0, 0, src.width, src.height);
      const analysis = analyzeSprites(image.data, src.width, src.height, {
        ...o,
        alphaOnly: needsRemoval(o),
      });
      boxes = analysis.boxes;
      if (needsRemoval(o) || analysis.profile.hasAlpha)
        ownership = analysis.owners;
      if (
        manual &&
        boxes.length === 1 &&
        boxes[0].w >= src.width * 0.98 &&
        boxes[0].h >= src.height * 0.98
      )
        throw new Error(
          "这张图没有可识别的透明或纯色间隔。请先抠图，或选择规则网格；工具不会将整图当作切图成功。",
        );
      if (o.sort === "none") boxes.sort((a, b) => a.y - b.y || a.x - b.x);
    }
    if (!boxes.length)
      throw new Error(
        "没有识别到素材，请降低透明阈值 / 最小面积，或检查抠图结果",
      );
    sliced = manual || boxes.length > 1;
  }
  if (!sliced) {
    ownership = null;
    boxes = [
      o.trim
        ? bounds(src) || { x: 0, y: 0, w: 1, h: 1 }
        : { x: 0, y: 0, w: src.width, h: src.height },
    ];
  }
  return { boxes, ownership, sliced };
}
async function createOutputs(
  it,
  o,
  src,
  isCurrent = () => true,
  onProgress = () => {},
) {
  const plan = planOutputs(src, o),
    { boxes } = plan,
    outputs = [];
  for (let i = 0; i < boxes.length; i++) {
    if (!isCurrent()) return null;
    onProgress(i, boxes.length);
    await yieldUI();
    if (!isCurrent()) return null;
    const part = crop(
        src,
        boxes[i],
        plan.sliced ? o.padding : 0,
        o.maxSize,
        plan.ownership,
        i + 1,
      ),
      out = await encode(part, o);
    if (!isCurrent()) return null;
    out.index = i;
    out.box = boxes[i];
    out.included = true;
    out.name = `${stem(it.file.name)}${plan.sliced ? "_" + String(i + 1).padStart(3, "0") : needsRemoval(o) ? "_透明" : "_压缩"}.${out.format}`;
    outputs.push(out);
  }
  const resultCanvas = plan.sliced ? src : await decode(outputs[0].blob);
  if (!isCurrent()) return null;
  return { ...plan, outputs, resultCanvas };
}
function applyOutputs(it, o, src, result) {
  cleanupResult(it);
  it.working = src;
  it.options = o;
  it.boxes = result.boxes;
  it.splitOwnership = result.ownership;
  it.sliced = result.sliced;
  it.resultCanvas = result.resultCanvas;
  it.outputs = result.outputs;
  for (const out of it.outputs) out.url = URL.createObjectURL(out.blob);
  if (
    needsRemoval(o) &&
    typeof editTool !== "undefined" &&
    (editTool === "keep" || editTool === "erase")
  )
    it.editSurface = src;
  it.status = "完成";
  it.error = false;
}
async function processOne(it, o) {
  cleanupResult(it);
  const src = needsRemoval(o) ? await removed(it, o) : it.source;
  const result = await createOutputs(
    it,
    o,
    src,
    () => !state.cancel,
    (i, count) => {
      if (count > 1) {
        it.status = `正在编码 ${i + 1}/${count} 个素材`;
        paintItem(it);
      }
    },
  );
  if (!result) throw new Error("已停止，本张未完成");
  applyOutputs(it, o, src, result);
}
async function processAll() {
  if (state.busy || state.importing) return;
  cancelLivePreview();
  let o;
  try {
    o = settings();
  } catch (e) {
    toast(e.message);
    return;
  }
  const selected = state.items.filter((it) => it.checked);
  if (!selected.length) return;
  if (
    (needsRemoval(o) &&
      selected.some((it) => resolveRemovalMethod(it, o) === "ai")) ||
    (o.format === "webp" && o.lossless)
  )
    if (!(await connect())) {
      toast("请双击「启动工具合集.bat」打开工具后使用 AI / WebP 无损");
      return;
    }
  state.busy = true;
  state.cancel = false;
  setLocked(true);
  $("cancel").hidden = false;
  $("cancel").disabled = false;
  $("progress").max = selected.length;
  $("progress").value = 0;
  let success = 0,
    failed = 0,
    processed = 0;
  for (const it of selected) {
    if (state.cancel) break;
    it.error = false;
    it.status = "正在处理…";
    paintItem(it);
    $("progressText").textContent =
      `正在处理 ${processed + 1}/${selected.length}：${it.file.name}`;
    await yieldUI();
    try {
      await processOne(it, o);
      success++;
      state.active = it.id;
      state.focused = 0;
    } catch (e) {
      cleanupResult(it);
      it.status = e.message;
      it.error = true;
      failed++;
    }
    processed++;
    $("progress").value = processed;
    renderQueue();
    showPreview(true);
  }
  state.busy = false;
  setLocked(false);
  renderQueue();
  $("cancel").hidden = true;
  $("progressText").textContent =
    `${state.cancel ? "已停止" : "处理完成"}：${success} 张成功${failed ? "，" + failed + " 张失败" : ""}${processed < selected.length ? "，" + (selected.length - processed) + " 张未处理" : ""}`;
  updateActions();
  showPreview(false);
  toast($("progressText").textContent);
}
function setLocked(locked) {
  document
    .querySelectorAll(
      ".settings input,.settings select,.presets button,.mode,#pick,#folder,#clear,#all",
    )
    .forEach((el) => (el.disabled = locked));
  document
    .querySelectorAll(".item input,.item .remove")
    .forEach((el) => (el.disabled = locked));
  $("process").disabled = locked;
  syncSettings();
}
function included(it) {
  return it.outputs.filter((out) => out.included);
}
function totals() {
  const ready = state.items.filter((it) => it.checked && included(it).length);
  return {
    ready,
    bytes: ready.reduce(
      (sum, it) => sum + included(it).reduce((s, out) => s + out.blob.size, 0),
      0,
    ),
    original: ready.reduce((s, it) => s + it.file.size, 0),
    count: ready.reduce((s, it) => s + included(it).length, 0),
  };
}
function reduction(before, after) {
  if (!before) return "";
  const percent = (1 - after / before) * 100;
  return percent >= 0
    ? `节省 ${percent.toFixed(1)}%`
    : `增加 ${(-percent).toFixed(1)}%`;
}
function updateActions() {
  const t = totals();
  $("process").disabled =
    state.busy || state.importing || !state.items.some((it) => it.checked);
  $("download").disabled = state.busy || !t.count;
  $("count").textContent = state.items.length;
  $("summary").textContent = t.count
    ? `${t.count} 个结果 · ${fmtSize(t.bytes)} · ${reduction(t.original, t.bytes)}`
    : state.items.length
      ? `${state.items.filter((it) => it.checked).length} 张待处理`
      : "等待添加图片";
  $("all").checked =
    state.items.length > 0 && state.items.every((it) => it.checked);
  $("all").indeterminate =
    state.items.some((it) => it.checked) && !$("all").checked;
  $("empty").hidden = state.items.length > 0;
}
function itemDetail(it) {
  const size = `${it.source.width} × ${it.source.height} · 原图 ${fmtSize(it.file.size)}`;
  if (!it.outputs.length) return `${size} · ${it.status}`;
  const outs = included(it),
    total = outs.reduce((s, out) => s + out.blob.size, 0),
    formats = [...new Set(outs.map((out) => out.format.toUpperCase()))].join(
      " / ",
    );
  return `${size} → ${fmtSize(total)} · ${outs.length} 张 ${formats} · ${reduction(it.file.size, total)}`;
}
function paintItem(it) {
  const row = it.row;
  if (!row) return;
  row.querySelector(".detail").textContent = itemDetail(it);
  row.querySelector(".detail").className =
    "detail" + (it.error ? " error" : it.outputs.length ? " done" : "");
  row.querySelector(".download").disabled = state.busy || !included(it).length;
  row.classList.toggle("selected", state.active === it.id);
}
function renderQueue() {
  $("queue").replaceChildren();
  for (const it of state.items) {
    const row = document.createElement("div");
    row.className = "item";
    const check = document.createElement("input");
    check.type = "checkbox";
    check.checked = it.checked;
    check.disabled = state.busy;
    check.setAttribute("aria-label", "选择 " + it.file.name);
    check.onchange = () => {
      it.checked = check.checked;
      updateActions();
    };
    const img = document.createElement("img");
    img.src = it.url;
    img.alt = it.file.name;
    img.onclick = () => selectItem(it);
    const meta = document.createElement("div");
    meta.className = "meta";
    const name = document.createElement("div");
    name.className = "name";
    name.textContent = it.file.name;
    name.title = it.file.name;
    const detail = document.createElement("div");
    detail.className = "detail";
    meta.append(name, detail);
    const operations = document.createElement("div");
    operations.className = "operations";
    for (const [text, klass, fn] of [
      ["预览", "", () => selectItem(it)],
      ["下载", "download", () => downloadItem(it)],
      ["×", "remove", () => removeItem(it)],
    ]) {
      const b = document.createElement("button");
      b.className = "button small " + klass;
      b.textContent = text;
      b.onclick = fn;
      if (klass === "remove") {
        b.disabled = state.busy;
        b.setAttribute("aria-label", "移除 " + it.file.name);
      }
      operations.append(b);
    }
    row.append(check, img, meta, operations);
    it.row = row;
    $("queue").append(row);
    paintItem(it);
  }
  updateActions();
}
async function addFiles(files) {
  if (state.busy || state.importing) return;
  state.importing = true;
  cancelLivePreview();
  updateActions();
  const supported = Array.from(files).filter(
    (f) =>
      /^image\//.test(f.type) ||
      /\.(png|jpe?g|webp|bmp|gif|avif)$/i.test(f.name),
  );
  let failed = 0;
  for (const file of supported) {
    try {
      if (file.size > 80 * 1024 * 1024) throw new Error("超过 80 MB");
      const source = await decode(file);
      const it = {
        id: ++state.serial,
        file,
        source,
        url: URL.createObjectURL(file),
        outputs: [],
        boxes: [],
        checked: true,
        status: "待处理",
        error: false,
      };
      if (
        state.items.reduce(
          (n, item) => n + item.source.width * item.source.height * 4,
          0,
        ) +
          source.width * source.height * 4 >
        384 * 1024 * 1024
      ) {
        source.width = source.height = 1;
        throw new Error("本批图片超过内存预算，请先导出并清空列表");
      }
      state.items.push(it);
      if (!state.active) state.active = it.id;
    } catch (e) {
      failed++;
      toast(`${file.name}：${e.message}`);
    }
  }
  state.importing = false;
  renderQueue();
  showPreview(true);
  scheduleLivePreview();
  if (!supported.length) toast("请选择可读取的图片文件");
  else if (failed) toast(`${failed} 张图片读取失败，其余已添加`);
}
function removeItem(it) {
  if (state.busy || state.importing) return;
  cancelLivePreview();
  cleanupResult(it);
  URL.revokeObjectURL(it.url);
  state.items = state.items.filter((x) => x !== it);
  if (state.active === it.id) state.active = state.items[0]?.id || null;
  renderQueue();
  showPreview(true);
}
function selectItem(it) {
  cancelLivePreview();
  state.active = it.id;
  state.focused = 0;
  renderQueue();
  showPreview(true);
  scheduleLivePreview();
}
function current() {
  return state.items.find((it) => it.id === state.active);
}
function fit() {
  const it = current();
  if (!it) return;
  const src = state.original
      ? it.source
      : it.editSurface || it.resultCanvas || it.source,
    wrap = $("canvasWrap");
  state.scale =
    Math.min(wrap.clientWidth / src.width, wrap.clientHeight / src.height) *
    0.9;
  state.ox = (wrap.clientWidth - src.width * state.scale) / 2;
  state.oy = (wrap.clientHeight - src.height * state.scale) / 2;
  draw();
}
function draw() {
  const it = current();
  if (!it) return;
  const c = $("view"),
    wrap = $("canvasWrap"),
    ratio = devicePixelRatio || 1;
  c.width = Math.round(wrap.clientWidth * ratio);
  c.height = Math.round(wrap.clientHeight * ratio);
  const ctx = c.getContext("2d");
  ctx.scale(ratio, ratio);
  ctx.translate(state.ox, state.oy);
  ctx.scale(state.scale, state.scale);
  ctx.imageSmoothingEnabled = state.scale < 1;
  ctx.drawImage(
    state.original ? it.source : it.editSurface || it.resultCanvas || it.source,
    0,
    0,
  );
  if (!state.original && hasSlices(it))
    for (const out of it.outputs) {
      const b = out.box;
      ctx.strokeStyle = out.included ? "#a3e635" : "#f87171";
      ctx.lineWidth = 1.5 / state.scale;
      ctx.setLineDash(out.included ? [] : [5 / state.scale, 4 / state.scale]);
      ctx.strokeRect(b.x, b.y, b.w, b.h);
      ctx.fillStyle = out.included ? "#a3e635" : "#f87171";
      ctx.font = `${12 / state.scale}px sans-serif`;
      ctx.fillText(
        String(out.index + 1),
        b.x + 3 / state.scale,
        b.y + 14 / state.scale,
      );
    }
}
function showPreview(refit) {
  const it = current();
  $("previewPanel").hidden = !it;
  if (!it) return;
  $("previewTitle").textContent = it.file.name;
  $("original").classList.toggle("active", state.original);
  $("result").classList.toggle("active", !state.original);
  $("saveCurrent").disabled =
    state.busy || !it.outputs[state.focused]?.included;
  if (!state.busy && hasSlices(it)) {
    const outs = included(it),
      bytes = outs.reduce((n, out) => n + out.blob.size, 0);
    previewMessage(
      `${outs.length} 张独立素材 · ${fmtSize(bytes)} · ${reduction(it.file.size, bytes)}${removalNote(it, it.options)}`,
    );
  } else if (!state.busy && it.outputs[0]) {
    const out = it.outputs[0];
    previewMessage(
      `${out.format.toUpperCase()} · ${out.w} × ${out.h} · ${fmtSize(out.blob.size)} · ${reduction(it.file.size, out.blob.size)}${removalNote(it, it.options)}`,
    );
  }
  $("previewHint").textContent = hasSlices(it)
    ? "滚轮缩放 · 拖动平移 · 点击方框或缩略图可排除 / 恢复；下载当前图片可保存所点的切片。"
    : "滚轮缩放 · 拖动平移 · 点击原图 / 处理结果查看对比，棋盘格表示透明。";
  $("slices").replaceChildren();
  if (hasSlices(it))
    for (const out of it.outputs) {
      const b = document.createElement("button");
      b.className = "slice" + (out.included ? "" : " excluded");
      b.title = `${out.name} · ${fmtSize(out.blob.size)} · 点击排除 / 恢复`;
      const img = document.createElement("img");
      img.src = out.url;
      img.alt = out.name;
      const text = document.createElement("div");
      text.textContent = `${out.index + 1} · ${fmtSize(out.blob.size)}`;
      b.append(img, text);
      b.onclick = () => toggleSlice(it, out);
      $("slices").append(b);
    }
  refit ? fit() : draw();
  if (typeof syncEditor === "function") syncEditor();
}
function toggleSlice(it, out) {
  if (state.busy) return;
  out.included = !out.included;
  state.focused = out.index;
  paintItem(it);
  updateActions();
  showPreview(false);
}
async function zipFiles(items) {
  const entries = [],
    used = new Set();
  for (const it of items)
    for (const out of included(it)) {
      const dot = out.name.lastIndexOf("."),
        base = dot < 0 ? out.name : out.name.slice(0, dot),
        extension = dot < 0 ? "" : out.name.slice(dot);
      let name = out.name,
        suffix = 2;
      while (used.has(name.toLowerCase()))
        name = `${base}_${suffix++}${extension}`;
      used.add(name.toLowerCase());
      entries.push({
        name,
        data: new Uint8Array(await out.blob.arrayBuffer()),
      });
    }
  return zipStore(entries);
}

function archiveName(mode = state.mode, time = new Date()) {
  const type = {
    pipeline: "一键处理",
    split: "素材切图",
    remove: "一键抠图",
    compress: "压缩与转换",
  }[mode] || "图片处理";
  const pad = (value) => String(value).padStart(2, "0");
  const date = `${time.getFullYear()}${pad(time.getMonth() + 1)}${pad(time.getDate())}`;
  const clock = `${pad(time.getHours())}${pad(time.getMinutes())}${pad(time.getSeconds())}`;
  return `${type}_${date}_${clock}.zip`;
}

async function downloadItem(it) {
  if (state.busy) return;
  try {
    const outs = included(it);
    if (outs.length === 1 && !hasSlices(it)) save(outs[0].blob, outs[0].name);
    else if (outs.length) {
      const name = archiveName();
      save(await zipFiles([it]), name);
    }
  } catch (e) {
    toast(e.message);
  }
}
async function downloadAll() {
  if (state.busy) return;
  const items = totals().ready;
  if (!items.length) return;
  $("download").disabled = true;
  try {
    const name = archiveName();
    save(await zipFiles(items), name);
    toast("已打包全部所选图片");
  } catch (e) {
    toast(e.message);
  } finally {
    updateActions();
  }
}
document
  .querySelectorAll(".mode")
  .forEach((b) => (b.onclick = () => changeMode(b.dataset.mode)));
document.querySelectorAll(".settings input,.settings select").forEach((el) => {
  el.addEventListener(el.type === "range" ? "input" : "change", () => {
    settingsChanged();
  });
});
document.querySelectorAll(".presets button").forEach(
  (b) =>
    (b.onclick = () => {
      $("quality").value = b.dataset.quality;
      $("lossless").checked = false;
      if ($("format").value === "png")
        $("colors").value = { 65: 128, 85: 256, 95: 0 }[b.dataset.quality];
      settingsChanged();
    }),
);
$("pick").onclick = () => {
  if (!state.busy) $("files").click();
};
$("folder").onclick = () => {
  if (!state.busy) $("directories").click();
};
$("drop").onclick = $("pick").onclick;
$("drop").onkeydown = (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    $("pick").click();
  }
};
for (const id of ["files", "directories"])
  $(id).onchange = async (e) => {
    await addFiles(e.target.files);
    e.target.value = "";
  };
$("all").onchange = () => {
  state.items.forEach((it) => (it.checked = $("all").checked));
  renderQueue();
};
$("clear").onclick = () => {
  if (state.busy || state.importing) return;
  cancelLivePreview();
  for (const it of state.items) {
    cleanupResult(it);
    URL.revokeObjectURL(it.url);
  }
  state.items = [];
  state.active = null;
  renderQueue();
  showPreview(false);
  $("progressText").textContent = "添加图片后即可开始";
  $("progress").value = 0;
};
$("process").onclick = processAll;
$("cancel").onclick = () => {
  state.cancel = true;
  $("cancel").disabled = true;
  $("progressText").textContent = "正在停止… 当前 AI 运算完成后结束";
};
$("download").onclick = downloadAll;
$("saveCurrent").onclick = () => {
  const it = current(),
    out = it?.outputs[state.focused];
  if (out?.included && !state.busy) save(out.blob, out.name);
};
$("original").onclick = () => {
  state.original = true;
  showPreview(true);
};
$("result").onclick = () => {
  state.original = false;
  showPreview(true);
};
$("fit").onclick = fit;
document.addEventListener("paste", (e) => {
  const images = Array.from(e.clipboardData?.items || [])
    .filter((x) => x.type.startsWith("image/"))
    .map((x) => x.getAsFile())
    .filter(Boolean);
  if (images.length) {
    e.preventDefault();
    addFiles(images);
  }
});
async function droppedFiles(transfer) {
  const result = [];
  async function visit(entry) {
    if (entry.isFile) {
      const f = await new Promise((res, rej) => entry.file(res, rej));
      result.push(f);
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      let entries;
      do {
        entries = await new Promise((res, rej) => reader.readEntries(res, rej));
        for (const child of entries) await visit(child);
      } while (entries.length);
    }
  }
  const entries = Array.from(transfer.items || [])
    .map((x) => x.webkitGetAsEntry?.())
    .filter(Boolean);
  if (entries.length) {
    for (const entry of entries) await visit(entry);
    return result;
  }
  return Array.from(transfer.files);
}
document.addEventListener("dragover", (e) => {
  e.preventDefault();
  $("drop").classList.add("hot");
});
document.addEventListener("dragleave", (e) => {
  if (!e.relatedTarget) $("drop").classList.remove("hot");
});
document.addEventListener("drop", async (e) => {
  e.preventDefault();
  $("drop").classList.remove("hot");
  if (state.busy) return;
  try {
    await addFiles(await droppedFiles(e.dataTransfer));
  } catch (err) {
    toast("文件夹读取失败：" + err.message);
  }
});
let drag = null;
const view = $("view");
view.addEventListener("pointerdown", (e) => {
  if (e.defaultPrevented) return;
  view.setPointerCapture(e.pointerId);
  drag = {
    x: e.clientX,
    y: e.clientY,
    ox: state.ox,
    oy: state.oy,
    moved: false,
  };
});
view.addEventListener("pointermove", (e) => {
  if (e.defaultPrevented) return;
  if (!drag) return;
  const dx = e.clientX - drag.x,
    dy = e.clientY - drag.y;
  if (Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true;
  if (drag.moved) {
    state.ox = drag.ox + dx;
    state.oy = drag.oy + dy;
    draw();
  }
});
view.addEventListener("pointerup", (e) => {
  if (e.defaultPrevented) return;
  if (!drag) return;
  if (!drag.moved && !state.original) {
    const it = current(),
      rect = view.getBoundingClientRect(),
      x = (e.clientX - rect.left - state.ox) / state.scale,
      y = (e.clientY - rect.top - state.oy) / state.scale;
    if (hasSlices(it)) {
      const out = it.outputs.find(
        (out) =>
          x >= out.box.x &&
          x <= out.box.x + out.box.w &&
          y >= out.box.y &&
          y <= out.box.y + out.box.h,
      );
      if (out) toggleSlice(it, out);
    }
  }
  drag = null;
});
view.addEventListener("pointercancel", () => (drag = null));
view.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    if (!current()) return;
    const rect = view.getBoundingClientRect(),
      x = e.clientX - rect.left,
      y = e.clientY - rect.top,
      old = state.scale;
    state.scale = Math.max(
      0.005,
      Math.min(40, old * Math.exp(-e.deltaY * 0.0015)),
    );
    state.ox = x - ((x - state.ox) * state.scale) / old;
    state.oy = y - ((y - state.oy) * state.scale) / old;
    draw();
  },
  { passive: false },
);
new ResizeObserver(() => {
  if (current()) fit();
}).observe($("canvasWrap"));
changeMode("pipeline");
connect();
