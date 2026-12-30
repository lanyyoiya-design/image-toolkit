"use strict";

// Non-destructive grayscale overlay. History stores touched 64px tiles, not whole images.
class MaskEditor {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    this.value = new Uint8ClampedArray(width * height);
    this.coverage = new Uint8ClampedArray(width * height);
    this.past = [];
    this.future = [];
    this.revision = 0;
    this.bytes = 0;
  }
  tile(key) {
    const columns = Math.ceil(this.width / 64);
    const x = (key % columns) * 64,
      y = Math.floor(key / columns) * 64;
    const w = Math.min(64, this.width - x),
      h = Math.min(64, this.height - y);
    const data = new Uint8ClampedArray(w * h * 2);
    for (let row = 0; row < h; row++)
      for (let col = 0; col < w; col++) {
        const p = (y + row) * this.width + x + col,
          i = (row * w + col) * 2;
        data[i] = this.value[p];
        data[i + 1] = this.coverage[p];
      }
    return { x, y, w, h, data };
  }
  restore(tile) {
    for (let row = 0; row < tile.h; row++)
      for (let col = 0; col < tile.w; col++) {
        const p = (tile.y + row) * this.width + tile.x + col,
          i = (row * tile.w + col) * 2;
        this.value[p] = tile.data[i];
        this.coverage[p] = tile.data[i + 1];
      }
  }
  begin() {
    this.stroke = new Map();
  }
  stamp(x, y, size, hardness, target) {
    if (!this.stroke) this.begin();
    const radius = Math.max(0.5, size / 2),
      columns = Math.ceil(this.width / 64);
    const left = Math.max(0, Math.floor(x - radius)),
      top = Math.max(0, Math.floor(y - radius));
    const right = Math.min(this.width - 1, Math.ceil(x + radius)),
      bottom = Math.min(this.height - 1, Math.ceil(y + radius));
    for (let yy = top; yy <= bottom; yy++)
      for (let xx = left; xx <= right; xx++) {
        const d = Math.hypot(xx + 0.5 - x, yy + 0.5 - y) / radius;
        if (d >= 1) continue;
        const strength =
          d <= hardness ? 1 : (1 - d) / Math.max(0.001, 1 - hardness);
        const key = Math.floor(yy / 64) * columns + Math.floor(xx / 64);
        if (!this.stroke.has(key)) this.stroke.set(key, this.tile(key));
        const p = yy * this.width + xx,
          old = this.coverage[p] / 255,
          next = old + strength * (1 - old);
        this.value[p] =
          (target * strength + this.value[p] * old * (1 - strength)) / next;
        this.coverage[p] = next * 255;
      }
  }
  line(from, to, size, hardness, target) {
    const steps = Math.max(
      1,
      Math.ceil(
        Math.hypot(to.x - from.x, to.y - from.y) / Math.max(1, size * 0.15),
      ),
    );
    for (let i = 0; i <= steps; i++)
      this.stamp(
        from.x + ((to.x - from.x) * i) / steps,
        from.y + ((to.y - from.y) * i) / steps,
        size,
        hardness,
        target,
      );
  }
  end() {
    if (!this.stroke?.size) {
      this.stroke = null;
      return false;
    }
    const entry = Array.from(this.stroke, ([key, before]) => ({
      before,
      after: this.tile(key),
    }));
    this.stroke = null;
    this.past.push(entry);
    this.future = [];
    this.revision++;
    this.trim();
    return true;
  }
  trim() {
    const size = (entries) =>
      entries.reduce(
        (sum, entry) =>
          sum +
          entry.reduce(
            (s, t) => s + t.before.data.byteLength + t.after.data.byteLength,
            0,
          ),
        0,
      );
    this.bytes = size(this.past) + size(this.future);
    while (this.past.length > 30 || this.bytes > 32 * 1024 * 1024) {
      if (this.past.length <= 1) {
        this.past = [];
        this.bytes = 0;
        break;
      }
      this.past.shift();
      this.bytes = size(this.past) + size(this.future);
    }
  }
  undo() {
    const entry = this.past.pop();
    if (!entry) return false;
    entry.forEach((t) => this.restore(t.before));
    this.future.push(entry);
    this.revision++;
    return true;
  }
  redo() {
    const entry = this.future.pop();
    if (!entry) return false;
    entry.forEach((t) => this.restore(t.after));
    this.past.push(entry);
    this.revision++;
    return true;
  }
  reset() {
    const keys = new Set();
    const columns = Math.ceil(this.width / 64);
    for (let p = 0; p < this.coverage.length; p++)
      if (this.coverage[p])
        keys.add(
          Math.floor(p / this.width / 64) * columns +
            Math.floor((p % this.width) / 64),
        );
    if (!keys.size) return false;
    const ids = Array.from(keys),
      before = ids.map((key) => this.tile(key));
    this.value.fill(0);
    this.coverage.fill(0);
    this.past.push(
      before.map((tile, i) => ({ before: tile, after: this.tile(ids[i]) })),
    );
    this.future = [];
    this.revision++;
    this.trim();
    return true;
  }
  apply(base) {
    const result = new Uint8ClampedArray(base.length);
    for (let p = 0; p < base.length; p++) {
      const a = this.coverage[p] / 255;
      result[p] = base[p] * (1 - a) + this.value[p] * a;
    }
    return result;
  }
}
function applyMaskToPixels(pixels, original, mask, editor, restoreColor) {
  for (let p = 0; p < mask.length; p++) {
    // Canvas discards RGB under zero alpha; a keep stroke must use the original color.
    if (restoreColor && editor && mask[p]) {
      const restored = Math.min(
        1,
        (editor.coverage[p] * editor.value[p]) / (255 * mask[p]),
      );
      for (let k = 0; k < 3; k++)
        pixels[p * 4 + k] =
          pixels[p * 4 + k] * (1 - restored) + original[p * 4 + k] * restored;
    }
    pixels[p * 4 + 3] = Math.round((original[p * 4 + 3] * mask[p]) / 255);
  }
}
if (typeof module !== "undefined")
  module.exports = { MaskEditor, applyMaskToPixels };
