function computeRuns(mask, W, H) {
  var ry = [],
    rx0 = [],
    rx1 = [];
  for (var y = 0; y < H; y++) {
    var off = y * W,
      x = 0;
    while (x < W) {
      while (x < W && mask[off + x] === 0) x++;
      if (x >= W) break;
      var s = x;
      while (x < W && mask[off + x] !== 0) x++;
      ry.push(y);
      rx0.push(s);
      rx1.push(x - 1);
    }
  }
  return {
    ry: Int32Array.from(ry),
    rx0: Int32Array.from(rx0),
    rx1: Int32Array.from(rx1),
  };
}

function labelRuns(runs, gap, H) {
  var ry = runs.ry,
    rx0 = runs.rx0,
    rx1 = runs.rx1,
    n = ry.length;
  var parent = new Int32Array(n);
  for (var i = 0; i < n; i++) parent[i] = i;
  function find(a) {
    var r = a;
    while (parent[r] !== r) r = parent[r];
    while (parent[a] !== r) {
      var nx = parent[a];
      parent[a] = r;
      a = nx;
    }
    return r;
  }
  function union(a, b) {
    var ra = find(a),
      rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  }
  if (n === 0) return parent;

  var dist = Math.max(1, gap + 1);
  var rowStart = new Int32Array(H + 1),
    rowEnd = new Int32Array(H + 1);
  var p = 0;
  for (var y2 = 0; y2 <= H; y2++) {
    while (p < n && ry[p] < y2) p++;
    rowStart[y2] = p;
    var q = p;
    while (q < n && ry[q] === y2) q++;
    rowEnd[y2] = q;
  }
  for (var y = 0; y < H; y++) {
    var a0 = rowStart[y],
      a1 = rowEnd[y];
    if (a0 >= a1) continue;
    var yMax = Math.min(H - 1, y + dist);
    for (var yy = y; yy <= yMax; yy++) {
      var b0 = rowStart[yy],
        b1 = rowEnd[yy];
      if (b0 >= b1) continue;
      var j = b0;
      for (var a = a0; a < a1; a++) {
        var si = rx0[a],
          ei = rx1[a];
        while (j < b1 && rx1[j] < si - dist) j++;
        var k = j;
        while (k < b1 && rx0[k] <= ei + dist) {
          if (yy !== y || k > a) {
            if (rx1[k] >= si - dist) union(a, k);
          }
          k++;
        }
      }
    }
  }
  var roots = new Int32Array(n);
  for (var t = 0; t < n; t++) roots[t] = find(t);
  return roots;
}

function runsToBoxes(runs, roots, includeComponents = false) {
  var n = roots.length;
  if (n === 0) return [];
  var minx = {},
    maxx = {},
    miny = {},
    maxy = {},
    area = {};
  for (var i = 0; i < n; i++) {
    var r = roots[i];
    var x0 = runs.rx0[i],
      x1 = runs.rx1[i],
      y = runs.ry[i],
      len = x1 - x0 + 1;
    var m = minx[r];
    if (m === undefined) {
      minx[r] = x0;
      maxx[r] = x1;
      miny[r] = y;
      maxy[r] = y;
      area[r] = len;
    } else {
      if (x0 < m) minx[r] = x0;
      if (x1 > maxx[r]) maxx[r] = x1;
      if (y < miny[r]) miny[r] = y;
      if (y > maxy[r]) maxy[r] = y;
      area[r] += len;
    }
  }
  var out = [];
  for (var key in minx) {
    var rr = key | 0;
    out.push({
      x: minx[rr],
      y: miny[rr],
      w: maxx[rr] - minx[rr] + 1,
      h: maxy[rr] - miny[rr] + 1,
      area: area[rr],
      ...(includeComponents ? { _component: rr } : {}),
    });
  }
  return out;
}

function sortReadingOrder(boxes) {
  if (boxes.length <= 1) return boxes.slice();
  var b = boxes.slice().sort(function (p, q) {
    return p.y - q.y || p.x - q.x;
  });
  var hs = b
    .map(function (o) {
      return o.h;
    })
    .sort(function (p, q) {
      return p - q;
    });
  var mid =
    hs.length % 2
      ? hs[(hs.length - 1) / 2]
      : (hs[hs.length / 2 - 1] + hs[hs.length / 2]) / 2;
  var tol = Math.max(4, mid * 0.6);
  var row = 0,
    refY = b[0].y;
  for (var i = 0; i < b.length; i++) {
    if (b[i].y > refY + tol) {
      row++;
      refY = b[i].y;
    }
    b[i]._row = row;
  }
  b.sort(function (p, q) {
    return p._row - q._row || p.x - q.x;
  });
  return b;
}

function reorderBoxes(boxes, mode) {
  if (mode === "area")
    return boxes.slice().sort(function (p, q) {
      return q.area - p.area || p.y - q.y || p.x - q.x;
    });
  if (mode === "x")
    return boxes.slice().sort(function (p, q) {
      return p.x - q.x || p.y - q.y;
    });
  if (mode === "y")
    return boxes.slice().sort(function (p, q) {
      return p.y - q.y || p.x - q.x;
    });
  return sortReadingOrder(boxes);
}

/* mask: Uint8Array ; opts: {gap,minArea,minSize} -> 排序后的素材框 */
function buildSprites(mask, W, H, opts) {
  var runs = computeRuns(mask, W, H);
  var roots = labelRuns(runs, opts.gap, H);
  var boxes = runsToBoxes(runs, roots);
  var keep = [];
  for (var i = 0; i < boxes.length; i++) {
    var b = boxes[i];
    if (b.area >= opts.minArea && b.w >= opts.minSize && b.h >= opts.minSize)
      keep.push(b);
  }
  return reorderBoxes(keep, opts.sort);
}

function gridSprites(W, H, cols, rows) {
  var out = [];
  for (var r = 0; r < rows; r++) {
    for (var c = 0; c < cols; c++) {
      var x0 = Math.round((c * W) / cols),
        x1 = Math.round(((c + 1) * W) / cols);
      var y0 = Math.round((r * H) / rows),
        y1 = Math.round(((r + 1) * H) / rows);
      if (x1 > x0 && y1 > y0)
        out.push({
          x: x0,
          y: y0,
          w: x1 - x0,
          h: y1 - y0,
          area: (x1 - x0) * (y1 - y0),
        });
    }
  }
  return out;
}

/* 生成像素掩码：alpha 通道 + 可选背景色抠图 */
function buildMask(rgba, W, H, th, bgMode, bgHex, bgTol) {
  var mask = new Uint8Array(W * H);
  var key = [255, 255, 255];
  if (bgMode === "auto") {
    var cs = [
        [0, 0],
        [W - 1, 0],
        [0, H - 1],
        [W - 1, H - 1],
      ],
      tally = {};
    for (var i = 0; i < 4; i++) {
      var o = (cs[i][1] * W + cs[i][0]) * 4;
      var k = rgba[o] + "," + rgba[o + 1] + "," + rgba[o + 2];
      tally[k] = (tally[k] || 0) + 1;
    }
    var best = null,
      bc = -1;
    for (var kk in tally)
      if (tally[kk] > bc) {
        bc = tally[kk];
        best = kk;
      }
    key = best.split(",").map(Number);
  } else if (bgMode === "custom") {
    var hx = (bgHex || "#ffffff").replace("#", "");
    key = [
      parseInt(hx.substr(0, 2), 16),
      parseInt(hx.substr(2, 2), 16),
      parseInt(hx.substr(4, 2), 16),
    ];
  }
  var useBg = bgMode !== "none";
  for (var p = 0, q = 0; p < mask.length; p++, q += 4) {
    if (rgba[q + 3] <= th) continue;
    if (useBg) {
      var d = Math.abs(rgba[q] - key[0]);
      var d2 = Math.abs(rgba[q + 1] - key[1]);
      if (d2 > d) d = d2;
      var d3 = Math.abs(rgba[q + 2] - key[2]);
      if (d3 > d) d = d3;
      if (d <= bgTol) continue;
    }
    mask[p] = 1;
  }
  return mask;
}

/* 仅 Store 的 ZIP 打包（无需任何第三方库） */
var CRC_TABLE = (function () {
  var t = new Uint32Array(256);
  for (var n = 0; n < 256; n++) {
    var c = n;
    for (var k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  var c = 0xffffffff;
  for (var i = 0; i < buf.length; i++)
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function zipStore(files) {
  var enc = new TextEncoder();
  var parts = [],
    central = [],
    offset = 0;
  var now = new Date();
  var dosTime =
    ((now.getHours() << 11) |
      (now.getMinutes() << 5) |
      (now.getSeconds() / 2)) &
    0xffff;
  var dosDate =
    (((now.getFullYear() - 1980) << 9) |
      ((now.getMonth() + 1) << 5) |
      now.getDate()) &
    0xffff;
  function u16(v) {
    return [v & 0xff, (v >>> 8) & 0xff];
  }
  function u32(v) {
    return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
  }
  files.forEach(function (f) {
    var name = enc.encode(f.name);
    var data = f.data,
      crc = crc32(data);
    var head = [].concat(
      u32(0x04034b50),
      u16(20),
      u16(0x0800),
      u16(0),
      u16(dosTime),
      u16(dosDate),
      u32(crc),
      u32(data.length),
      u32(data.length),
      u16(name.length),
      u16(0),
    );
    parts.push(new Uint8Array(head), name, data);
    central.push(
      [].concat(
        u32(0x02014b50),
        u16(20),
        u16(20),
        u16(0x0800),
        u16(0),
        u16(dosTime),
        u16(dosDate),
        u32(crc),
        u32(data.length),
        u32(data.length),
        u16(name.length),
        u16(0),
        u16(0),
        u16(0),
        u16(0),
        u32(0),
        u32(offset),
      ),
    );
    central[central.length - 1].nameBytes = name;
    offset += head.length + name.length + data.length;
  });
  var cdParts = [],
    cdSize = 0;
  central.forEach(function (c) {
    var nb = c.nameBytes;
    cdParts.push(new Uint8Array(c), nb);
    cdSize += c.length + nb.length;
  });
  var eocd = new Uint8Array(
    [].concat(
      u32(0x06054b50),
      u16(0),
      u16(0),
      u16(files.length),
      u16(files.length),
      u32(cdSize),
      u32(offset),
      u16(0),
    ),
  );
  var all = parts.concat(cdParts, [eocd]);
  var total = 0;
  all.forEach(function (a) {
    total += a.length;
  });
  var out = new Uint8Array(total),
    pos = 0;
  all.forEach(function (a) {
    out.set(a, pos);
    pos += a.length;
  });
  return new Blob([out], { type: "application/zip" });
}
/* ===================== CORE:END ===================== */

/* ------------- 体积压缩：缩放 + PNG8 调色板量化 + WebP ------------- */

/* zlib 压缩（浏览器原生 CompressionStream，PNG 的 IDAT 就是这种格式） */
function deflateZlib(bytes) {
  if (typeof CompressionStream === "undefined") return Promise.resolve(null);
  try {
    var cs = new CompressionStream("deflate");
    var w = cs.writable.getWriter();
    w.write(bytes);
    w.close();
    return new Response(cs.readable)
      .arrayBuffer()
      .then(function (buf) {
        return new Uint8Array(buf);
      })
      .catch(function () {
        return null;
      });
  } catch (e) {
    return Promise.resolve(null);
  }
}

function pngChunk(type, data) {
  var len = data.length;
  var out = new Uint8Array(12 + len);
  out[0] = (len >>> 24) & 255;
  out[1] = (len >>> 16) & 255;
  out[2] = (len >>> 8) & 255;
  out[3] = len & 255;
  for (var i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  var c = crc32(out.subarray(4, 8 + len));
  out[8 + len] = (c >>> 24) & 255;
  out[9 + len] = (c >>> 16) & 255;
  out[10 + len] = (c >>> 8) & 255;
  out[11 + len] = c & 255;
  return out;
}

/* 中位切分量化（RGBA，预乘平均避免透明边发黑），返回调色板 + 索引图 */
function quantizeRGBA(data, W, H, K) {
  var total = W * H,
    i,
    o;
  var index = new Uint8Array(total);
  var stride = Math.max(1, Math.floor(total / 30000));
  var cap = Math.ceil(total / stride) + 1;
  var sr = new Uint8Array(cap),
    sg = new Uint8Array(cap),
    sb = new Uint8Array(cap),
    sa = new Uint8Array(cap);
  var n = 0;
  for (i = 0; i < total; i += stride) {
    o = i << 2;
    if (data[o + 3] === 0) continue; // 全透明像素不进调色板
    sr[n] = data[o];
    sg[n] = data[o + 1];
    sb[n] = data[o + 2];
    sa[n] = data[o + 3];
    n++;
  }
  if (n === 0) {
    return {
      palette: new Uint8Array([0, 0, 0]),
      alpha: new Uint8Array([0]),
      index: index,
    };
  }
  var chans = [sr, sg, sb, sa];
  var order = new Int32Array(n);
  for (i = 0; i < n; i++) order[i] = i;
  function makeBox(lo, hi) {
    var mn = [255, 255, 255, 255],
      mx = [0, 0, 0, 0];
    for (var k = lo; k < hi; k++) {
      var p = order[k];
      for (var c = 0; c < 4; c++) {
        var v = chans[c][p];
        if (v < mn[c]) mn[c] = v;
        if (v > mx[c]) mx[c] = v;
      }
    }
    return { lo: lo, hi: hi, mn: mn, mx: mx };
  }
  var boxes = [makeBox(0, n)];
  var tmp = new Int32Array(n),
    cnt = new Int32Array(256);
  while (boxes.length < K) {
    var bi = -1,
      bc = 0,
      bestScore = 0;
    for (var b = 0; b < boxes.length; b++) {
      var bx = boxes[b];
      if (bx.hi - bx.lo < 2) continue;
      var c2 = 0,
        r2 = 0;
      for (var c = 0; c < 4; c++) {
        var rg = bx.mx[c] - bx.mn[c];
        if (rg > r2) {
          r2 = rg;
          c2 = c;
        }
      }
      if (r2 === 0) continue;
      var score = r2 * (bx.hi - bx.lo);
      if (score > bestScore) {
        bestScore = score;
        bi = b;
        bc = c2;
      }
    }
    if (bi < 0) break; // 颜色已经够少
    var box = boxes[bi],
      arr = chans[bc],
      lo2 = box.lo,
      hi2 = box.hi;
    cnt.fill(0); // 字节通道计数排序，O(m)
    for (i = lo2; i < hi2; i++) cnt[arr[order[i]]]++;
    var pos = 0;
    for (var v2 = 0; v2 < 256; v2++) {
      var c3 = cnt[v2];
      cnt[v2] = pos;
      pos += c3;
    }
    for (i = lo2; i < hi2; i++) {
      var pv = arr[order[i]];
      tmp[cnt[pv]++] = order[i];
    }
    for (i = lo2; i < hi2; i++) order[i] = tmp[i];
    var mid = lo2 + ((hi2 - lo2) >> 1);
    boxes[bi] = makeBox(lo2, mid);
    boxes.push(makeBox(mid, hi2));
  }
  var K2 = boxes.length;
  var pal = new Uint8Array(K2 * 3),
    palA = new Uint8Array(K2);
  for (var b2 = 0; b2 < K2; b2++) {
    var bb = boxes[b2],
      c4 = bb.hi - bb.lo;
    var sumA = 0,
      sumR = 0,
      sumG = 0,
      sumB = 0;
    for (i = bb.lo; i < bb.hi; i++) {
      var q = order[i],
        a4 = sa[q];
      sumA += a4;
      sumR += (sr[q] * a4) / 255;
      sumG += (sg[q] * a4) / 255;
      sumB += (sb[q] * a4) / 255;
    }
    var aAvg = sumA / c4;
    palA[b2] = Math.round(aAvg);
    if (aAvg > 0.5) {
      pal[b2 * 3] = Math.min(255, Math.round(((sumR / c4) * 255) / aAvg));
      pal[b2 * 3 + 1] = Math.min(255, Math.round(((sumG / c4) * 255) / aAvg));
      pal[b2 * 3 + 2] = Math.min(255, Math.round(((sumB / c4) * 255) / aAvg));
    }
  }
  // 保证有一个 alpha=0 的调色板项，全透明像素直接指过去（不干扰其它颜色的映射）
  var transIdx = -1;
  for (var b3 = 0; b3 < K2; b3++)
    if (palA[b3] === 0) {
      transIdx = b3;
      break;
    }
  if (transIdx < 0) {
    if (K2 < 256) {
      var np = new Uint8Array((K2 + 1) * 3);
      np.set(pal);
      pal = np;
      var na = new Uint8Array(K2 + 1);
      na.set(palA);
      na[K2] = 0;
      palA = na;
      transIdx = K2;
      K2 = K2 + 1;
    } else {
      var loA = 0;
      for (var b4 = 1; b4 < K2; b4++) if (palA[b4] < palA[loA]) loA = b4;
      palA[loA] = 0;
      pal[loA * 3] = 0;
      pal[loA * 3 + 1] = 0;
      pal[loA * 3 + 2] = 0;
      transIdx = loA;
    }
  }
  var pr = new Float32Array(K2),
    pg = new Float32Array(K2),
    pb = new Float32Array(K2);
  for (var k2 = 0; k2 < K2; k2++) {
    var ak = palA[k2] / 255;
    pr[k2] = pal[k2 * 3] * ak;
    pg[k2] = pal[k2 * 3 + 1] * ak;
    pb[k2] = pal[k2 * 3 + 2] * ak;
  }
  var cache = new Int16Array(16384);
  for (i = 0; i < cache.length; i++) cache[i] = -1;
  var errSum = 0,
    errN = 0;
  for (i = 0; i < total; i++) {
    o = i << 2;
    var r = data[o],
      g = data[o + 1],
      b = data[o + 2],
      a = data[o + 3];
    if (a === 0) {
      index[i] = transIdx;
      continue;
    } // 全透明，颜色无所谓
    var key = ((r >> 4) << 10) | ((g >> 4) << 6) | ((b >> 4) << 2) | (a >> 6);
    var hit = cache[key];
    if (hit < 0) {
      var af = a / 255,
        rr = r * af,
        gg = g * af,
        bb2 = b * af;
      var bd = 1e18,
        bk = 0;
      for (var k3 = 0; k3 < K2; k3++) {
        var dr = rr - pr[k3],
          dg = gg - pg[k3],
          db = bb2 - pb[k3],
          da = a - palA[k3];
        var d = dr * dr + dg * dg + db * db + da * da * 2;
        if (d < bd) {
          bd = d;
          bk = k3;
        }
      }
      cache[key] = bk;
      hit = bk;
    }
    index[i] = hit;
    if ((i & 7) === 0) {
      // 抽 1/8 像素估算失真程度
      var pe = hit * 3,
        af2 = a / 255;
      errSum +=
        ((Math.abs(r - pal[pe]) +
          Math.abs(g - pal[pe + 1]) +
          Math.abs(b - pal[pe + 2])) /
          3) *
          af2 +
        Math.abs(a - palA[hit]);
      errN++;
    }
  }
  return {
    palette: pal,
    alpha: palA,
    index: index,
    meanErr: errN ? errSum / errN : 0,
  };
}

/* 手写 8 位调色板 PNG（体积比全彩 PNG 小好几倍） */
function encodePNG8(imgData, K) {
  var W = imgData.width,
    H = imgData.height;
  var qz = quantizeRGBA(imgData.data, W, H, Math.max(2, Math.min(256, K)));
  // 保底：误差大到会"认不出原图"时，宁可不压缩，也不能给你一张废图
  if (qz.meanErr > 45) return Promise.resolve(null);
  var K2 = qz.alpha.length;
  var raw = new Uint8Array(H * (W + 1));
  var prev = new Uint8Array(W);
  var cand = [new Uint8Array(W), new Uint8Array(W), new Uint8Array(W)];
  var idx = qz.index,
    o = 0;
  for (var y = 0; y < H; y++) {
    var rowOff = y * W,
      bestF = 0,
      bestScore = Infinity,
      bestBuf = cand[0];
    for (var f = 0; f < 3; f++) {
      // None / Sub / Up 挑最优
      var dst = cand[f],
        score = 0;
      for (var x = 0; x < W; x++) {
        var v = idx[rowOff + x];
        var left = x > 0 ? idx[rowOff + x - 1] : 0;
        var val = (f === 0 ? v : f === 1 ? v - left : v - prev[x]) & 255;
        dst[x] = val;
        score += val < 128 ? val : 256 - val;
      }
      if (score < bestScore) {
        bestScore = score;
        bestF = f;
        bestBuf = dst;
      }
    }
    raw[o++] = bestF;
    raw.set(bestBuf, o);
    o += W;
    for (var x2 = 0; x2 < W; x2++) prev[x2] = idx[rowOff + x2];
  }
  return deflateZlib(raw).then(function (z) {
    if (!z) return null; // 浏览器太老，退回全彩 PNG
    var ihdr = new Uint8Array(13);
    ihdr[0] = (W >>> 24) & 255;
    ihdr[1] = (W >>> 16) & 255;
    ihdr[2] = (W >>> 8) & 255;
    ihdr[3] = W & 255;
    ihdr[4] = (H >>> 24) & 255;
    ihdr[5] = (H >>> 16) & 255;
    ihdr[6] = (H >>> 8) & 255;
    ihdr[7] = H & 255;
    ihdr[8] = 8;
    ihdr[9] = 3;
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0; // 8bit 调色板
    var hasAlpha = false;
    for (var i = 0; i < K2; i++)
      if (qz.alpha[i] < 255) {
        hasAlpha = true;
        break;
      }
    var parts = [
      new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
      pngChunk("IHDR", ihdr),
      pngChunk("PLTE", qz.palette),
    ];
    if (hasAlpha) parts.push(pngChunk("tRNS", qz.alpha));
    parts.push(pngChunk("IDAT", z), pngChunk("IEND", new Uint8Array(0)));
    var total = 0;
    parts.forEach(function (p) {
      total += p.length;
    });
    var out = new Uint8Array(total),
      pos = 0;
    parts.forEach(function (p) {
      out.set(p, pos);
      pos += p.length;
    });
    return { bytes: out, meanErr: qz.meanErr };
  });
}

function fmtSize(n) {
  return n < 1024
    ? n + " B"
    : n < 1048576
      ? (n / 1024).toFixed(1) + " KB"
      : (n / 1048576).toFixed(2) + " MB";
}
