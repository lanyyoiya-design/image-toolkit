"use strict";

// Flat-background artwork needs topology and spatial grouping, not photographic saliency.
function backgroundProfile(data, w, h, alphaThreshold = 8) {
  const samples = [],
    channels = [[], [], []];
  let transparent = 0;
  const add = (x, y) => {
    const p = (y * w + x) * 4;
    if (data[p + 3] <= alphaThreshold) {
      transparent++;
      return;
    }
    const rgb = Array.from(data.slice(p, p + 3));
    samples.push(rgb);
    rgb.forEach((v, k) => channels[k].push(v));
  };
  const step = Math.max(1, Math.floor(Math.min(w, h) / 160));
  for (let x = 0; x < w; x += step) {
    add(x, 0);
    add(x, h - 1);
  }
  for (let y = 0; y < h; y += step) {
    add(0, y);
    add(w - 1, y);
  }
  const color = channels.map((values) => {
    values.sort((a, b) => a - b);
    return values.length ? values[Math.floor(values.length / 2)] : 255;
  });
  const uniform =
    samples.length &&
    samples.filter((rgb) => rgb.every((v, k) => Math.abs(v - color[k]) <= 18))
      .length /
      samples.length >=
      0.9;
  // Alpha silhouettes remain authoritative even when the border itself is opaque.
  let hasAlpha = transparent > 0;
  for (let p = 3; !hasAlpha && p < data.length; p += 4)
    hasAlpha = data[p] <= alphaThreshold;
  return { color, flat: !!uniform && !hasAlpha, hasAlpha };
}

function binaryMorph(input, w, h, radius, dilate) {
  if (!radius) return input.slice();
  const horizontal = new Uint8Array(w * h),
    output = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    let sum = 0;
    const offset = y * w;
    for (let x = 0; x <= Math.min(radius, w - 1); x++) sum += input[offset + x];
    for (let x = 0; x < w; x++) {
      const count = Math.min(w - 1, x + radius) - Math.max(0, x - radius) + 1;
      horizontal[offset + x] = dilate ? +(sum > 0) : +(sum === count);
      if (x - radius >= 0) sum -= input[offset + x - radius];
      if (x + radius + 1 < w) sum += input[offset + x + radius + 1];
    }
  }
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let y = 0; y <= Math.min(radius, h - 1); y++)
      sum += horizontal[y * w + x];
    for (let y = 0; y < h; y++) {
      const count = Math.min(h - 1, y + radius) - Math.max(0, y - radius) + 1;
      output[y * w + x] = dilate ? +(sum > 0) : +(sum === count);
      if (y - radius >= 0) sum -= horizontal[(y - radius) * w + x];
      if (y + radius + 1 < h) sum += horizontal[(y + radius + 1) * w + x];
    }
  }
  return output;
}

function exteriorBackground(barrier, w, h) {
  const exterior = new Uint8Array(w * h),
    queue = new Int32Array(w * h);
  let head = 0,
    tail = 0;
  const add = (p) => {
    if (!barrier[p] && !exterior[p]) {
      exterior[p] = 1;
      queue[tail++] = p;
    }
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
    if (x) add(p - 1);
    if (x < w - 1) add(p + 1);
    if (p >= w) add(p - w);
    if (p < w * (h - 1)) add(p + w);
  }
  return exterior;
}

function blurMatte(input, w, h, sigma) {
  const radius = Math.ceil(sigma * 2),
    weights = [],
    horizontal = new Float32Array(input.length),
    output = new Float32Array(input.length);
  let total = 0;
  for (let i = -radius; i <= radius; i++) {
    const weight = Math.exp(-(i * i) / (2 * sigma * sigma));
    weights.push(weight);
    total += weight;
  }
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let k = -radius; k <= radius; k++)
        sum +=
          input[y * w + Math.max(0, Math.min(w - 1, x + k))] *
          weights[k + radius];
      horizontal[y * w + x] = sum / total;
    }
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let k = -radius; k <= radius; k++)
        sum +=
          horizontal[Math.max(0, Math.min(h - 1, y + k)) * w + x] *
          weights[k + radius];
      output[y * w + x] = sum / total;
    }
  return output;
}

function refineIllustrationEdges(
  data,
  w,
  h,
  mask,
  color,
  smooth = 1,
  tolerance = 20,
) {
  if (!smooth) return { mask, pixels: null };
  const binary = Uint8Array.from(mask, (value) => +(value >= 128)),
    core = binaryMorph(binary, w, h, 2, false),
    inner = binaryMorph(binary, w, h, 3, false),
    outer = binaryMorph(binary, w, h, 2, true),
    nearest = new Int32Array(mask.length).fill(-1),
    distance = new Float32Array(mask.length).fill(Infinity);
  for (let p = 0; p < core.length; p++)
    if (core[p]) {
      nearest[p] = p;
      distance[p] = 0;
    }
  // Two chamfer passes find an inward reference color without searching every
  // edge pixel's neighborhood. White interiors need no background unmixing.
  const visit = (p, q, step) => {
    if (distance[q] + step < distance[p]) {
      distance[p] = distance[q] + step;
      nearest[p] = nearest[q];
    }
  };
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (x) visit(p, p - 1, 1);
      if (y) {
        visit(p, p - w, 1);
        if (x) visit(p, p - w - 1, Math.SQRT2);
        if (x < w - 1) visit(p, p - w + 1, Math.SQRT2);
      }
    }
  for (let y = h - 1; y >= 0; y--)
    for (let x = w - 1; x >= 0; x--) {
      const p = y * w + x;
      if (x < w - 1) visit(p, p + 1, 1);
      if (y < h - 1) {
        visit(p, p + w, 1);
        if (x) visit(p, p + w - 1, Math.SQRT2);
        if (x < w - 1) visit(p, p + w + 1, Math.SQRT2);
      }
    }
  const matte = Float32Array.from(mask, (value) => value / 255),
    pixels = data.slice();
  for (let p = 0; p < mask.length; p++) {
    if (!mask[p] || !outer[p] || inner[p] || nearest[p] < 0 || distance[p] > 5)
      continue;
    const i = p * 4,
      ref = nearest[p] * 4;
    let norm = 0,
      dot = 0,
      contrast = 0;
    for (let k = 0; k < 3; k++) {
      const delta = data[ref + k] - color[k];
      norm += delta * delta;
      dot += (data[i + k] - color[k]) * delta;
      contrast = Math.max(contrast, Math.abs(data[i + k] - color[k]));
    }
    if (norm <= 2500 || contrast <= tolerance) continue;
    const coverage = Math.max(0, Math.min(1, dot / norm));
    matte[p] = coverage;
    // Unmix against the estimated coverage BEFORE spatial smoothing. Using the
    // smoothed alpha here would turn an opaque colored edge into a dark fringe.
    if (coverage > 0.015 && coverage < 0.99)
      for (let k = 0; k < 3; k++)
        pixels[i + k] = Math.max(
          0,
          Math.min(
            255,
            Math.round((data[i + k] - color[k] * (1 - coverage)) / coverage),
          ),
        );
  }
  const blurred = blurMatte(matte, w, h, smooth * 0.55),
    refined = mask.slice();
  for (let p = 0; p < mask.length; p++) {
    // Never grow into already-cleared background or blur the subject's interior.
    if (!mask[p] || !outer[p] || inner[p]) continue;
    const alpha = Math.max(0, Math.min(1, (blurred[p] - 0.025) / 0.95));
    refined[p] = alpha < 0.015 ? 0 : Math.round(alpha * 255);
  }
  return { mask: refined, pixels };
}

function illustrationMask(data, w, h, options = {}) {
  const key = options.color || backgroundProfile(data, w, h).color;
  const tolerance = options.tolerance ?? 20,
    feather = options.feather ?? 10;
  const seal =
    options.seal ??
    Math.min(8, Math.max(1, Math.round(Math.min(w, h) * 0.004)));
  const distance = new Uint8Array(w * h),
    seed = new Uint8Array(w * h);
  for (let p = 0; p < seed.length; p++) {
    distance[p] = Math.max(
      Math.abs(data[p * 4] - key[0]),
      Math.abs(data[p * 4 + 1] - key[1]),
      Math.abs(data[p * 4 + 2] - key[2]),
    );
    seed[p] = +(data[p * 4 + 3] > 8 && distance[p] > tolerance + feather);
  }
  // Seal outlines within each subject. Global closing can join neighboring rows of artwork.
  const runs = computeRuns(seed, w, h),
    roots = labelRuns(runs, 0, h);
  const components = runsToBoxes(runs, roots, true).filter((b) => b.area >= 16);
  const subjects = groupSpriteBoxes(components, w, h);
  const barrierSeed = seed.slice(),
    largest = components.reduce((largest, b) => Math.max(largest, b.area), 0);
  // Detached thin accents remain visible, but must not form a filled white bridge to the subject.
  for (const b of components)
    if (
      b.area < largest * 0.065 &&
      Math.max(b.w, b.h) > Math.min(b.w, b.h) * 5 &&
      Math.min(b.w, b.h) < seal
    )
      for (let y = b.y; y < b.y + b.h; y++)
        barrierSeed.fill(0, y * w + b.x, y * w + b.x + b.w);
  const componentOwner = new Map(),
    primary = new Set(subjects.map((b) => b._component));
  subjects.forEach((b, i) =>
    (b._parts || [b._component]).forEach((root) =>
      componentOwner.set(root, i + 1),
    ),
  );
  const owners = new Int32Array(w * h),
    brightness = new Map();
  for (let i = 0; i < roots.length; i++) {
    const root = roots[i],
      offset = runs.ry[i] * w;
    let sum = brightness.get(root) || 0;
    for (let x = runs.rx0[i]; x <= runs.rx1[i]; x++) {
      const p = offset + x;
      owners[p] = componentOwner.get(root) || 0;
      sum += (data[p * 4] + data[p * 4 + 1] + data[p * 4 + 2]) / 3;
    }
    brightness.set(root, sum);
  }
  for (const b of components)
    if (
      !primary.has(b._component) &&
      brightness.get(b._component) / b.area > 150
    )
      for (let y = b.y; y < b.y + b.h; y++)
        barrierSeed.fill(0, y * w + b.x, y * w + b.x + b.w);
  const protection = new Uint8Array(w * h);
  for (let groupIndex = 0; groupIndex < subjects.length; groupIndex++) {
    const b = subjects[groupIndex];
    const margin = seal + 1,
      rw = b.w + margin * 2,
      rh = b.h + margin * 2;
    const region = new Uint8Array(rw * rh);
    for (let y = 0; y < b.h; y++)
      for (let x = 0; x < b.w; x++) {
        const p = (b.y + y) * w + b.x + x;
        if (owners[p] === groupIndex + 1)
          region[(y + margin) * rw + x + margin] = barrierSeed[p];
      }
    const grown = binaryMorph(region, rw, rh, seal, true);
    const outside = exteriorBackground(grown, rw, rh);
    const filled = Uint8Array.from(outside, (value) => +!value);
    const silhouette = binaryMorph(filled, rw, rh, seal, false);
    // Closing repairs outline gaps but also fills narrow exterior notches. Reopen
    // background paths along the silhouette's rim using the original colored
    // pixels as barriers. A protected core stops an outline break leaking into
    // the white subject; complete original outlines protect even thin interiors.
    const core = binaryMorph(silhouette, rw, rh, seal + 1, false);
    const whiteInside = Uint8Array.from(
      silhouette,
      (value, p) => +(value && !region[p]),
    );
    const broadWhite = binaryMorph(
      binaryMorph(whiteInside, rw, rh, seal + 1, false),
      rw,
      rh,
      seal + 1,
      true,
    );
    const cleanupBarrier = Uint8Array.from(
      region,
      (value, p) => +(value || (core[p] && broadWhite[p])),
    );
    const reopened = exteriorBackground(cleanupBarrier, rw, rh);
    for (let y = 0; y < b.h; y++)
      for (let x = 0; x < b.w; x++) {
        const p = (y + margin) * rw + x + margin;
        if (silhouette[p] && !reopened[p])
          protection[(b.y + y) * w + b.x + x] = 1;
      }
  }
  const mask = new Uint8ClampedArray(w * h);
  for (let p = 0; p < mask.length; p++) {
    mask[p] = protection[p]
      ? 255
      : Math.round(
          Math.max(
            0,
            Math.min(1, (distance[p] - tolerance) / Math.max(1, feather)),
          ) * 255,
        );
    if (!data[p * 4 + 3]) mask[p] = 0;
  }
  return {
    ...refineIllustrationEdges(
      data,
      w,
      h,
      mask,
      key,
      options.smooth ?? 1,
      tolerance,
    ),
    color: key,
  };
}

function groupSpriteBoxes(boxes, w, h, options = {}) {
  if (boxes.length < 2) return boxes;
  const largest = boxes.reduce((largest, b) => Math.max(largest, b.area), 0);
  // Small decorations attach to a substantial nearby subject without chaining subjects together.
  const threshold = Math.max(options.minArea || 16, largest * 0.065);
  const subjects = boxes
    .filter((b) => b.area >= threshold)
    .map((b) => ({
      ...b,
      _parts: b._component === undefined ? [] : [b._component],
    }));
  if (!subjects.length) return boxes;
  const anchors = subjects.map((b) => ({ ...b }));
  for (const part of boxes.filter((b) => b.area < threshold)) {
    let best = -1,
      score = Infinity;
    for (let i = 0; i < anchors.length; i++) {
      const b = anchors[i];
      const dx = Math.max(0, b.x - part.x - part.w, part.x - b.x - b.w);
      const dy = Math.max(0, b.y - part.y - part.h, part.y - b.y - b.h);
      const reach = Math.max(Math.min(b.w, b.h) * 0.5, Math.min(w, h) * 0.025);
      const d = Math.hypot(dx, dy) / reach;
      // Tie breaking prefers the nearest center, avoiding overlapping expansions.
      const center =
        Math.hypot(
          part.x + part.w / 2 - b.x - b.w / 2,
          part.y + part.h / 2 - b.y - b.h / 2,
        ) / Math.max(b.w, b.h);
      const candidate = center + d * 0.02;
      if (d <= 1 && candidate < score) {
        best = i;
        score = candidate;
      }
    }
    if (best < 0) {
      // Keep clearly visible standalone small artwork; suppress compression speckles.
      if (part.area >= Math.max(options.minArea || 16, largest * 0.012))
        subjects.push({
          ...part,
          _parts: part._component === undefined ? [] : [part._component],
        });
      continue;
    }
    const b = subjects[best],
      x = Math.min(b.x, part.x),
      y = Math.min(b.y, part.y);
    b.w = Math.max(b.x + b.w, part.x + part.w) - x;
    b.h = Math.max(b.y + b.h, part.y + part.h) - y;
    b.x = x;
    b.y = y;
    b.area += part.area;
    if (part._component !== undefined) b._parts.push(part._component);
  }
  return reorderBoxes(subjects, options.sort);
}

function analyzeSprites(data, w, h, options = {}) {
  options = {
    gap: 0,
    minArea: 16,
    minSize: 0,
    alpha: 8,
    sort: "reading",
    ...options,
  };
  const profile = backgroundProfile(data, w, h, options.alpha ?? 8);
  let mask;
  if (profile.flat && !options.alphaOnly)
    mask = illustrationMask(data, w, h, {
      color: profile.color,
      tolerance: 20,
      feather: 10,
    }).mask;
  else
    mask = Uint8ClampedArray.from(
      buildMask(data, w, h, options.alpha ?? 8, "none", "#ffffff", 0),
      (value) => value * 255,
    );
  const binary = Uint8Array.from(mask, (a) => +(a > (options.alpha ?? 8)));
  const runs = computeRuns(binary, w, h),
    roots = labelRuns(runs, options.gap, h);
  let boxes = runsToBoxes(runs, roots, true).filter(
    (b) =>
      b.area >= options.minArea &&
      b.w >= options.minSize &&
      b.h >= options.minSize,
  );
  boxes = reorderBoxes(boxes, options.sort);
  if (options.group !== false) boxes = groupSpriteBoxes(boxes, w, h, options);
  if (options.sort === "none") boxes.sort((a, b) => a.y - b.y || a.x - b.x);
  const componentOwner = new Map(),
    owners = new Int32Array(w * h);
  boxes.forEach((b, index) =>
    (b._parts?.length ? b._parts : [b._component]).forEach((root) =>
      componentOwner.set(root, index + 1),
    ),
  );
  for (let i = 0; i < roots.length; i++) {
    const owner = componentOwner.get(roots[i]) || 0,
      offset = runs.ry[i] * w;
    owners.fill(owner, offset + runs.rx0[i], offset + runs.rx1[i] + 1);
  }
  boxes = boxes.map(({ _parts, _component, ...box }) => box);
  return { boxes, profile, mask, owners };
}

if (typeof module !== "undefined")
  module.exports = {
    backgroundProfile,
    illustrationMask,
    binaryMorph,
    exteriorBackground,
    groupSpriteBoxes,
    analyzeSprites,
    refineIllustrationEdges,
  };
