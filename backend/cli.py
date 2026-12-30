#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
backend/cli.py —— 把一张透明背景的大图（素材合集 / sprite sheet）自动拆成一张张独立透明 PNG。

原理：
  1. 读取图片的 alpha 通道（或用背景色抠图），得到 "有内容" 的像素掩码；
  2. 逐行扫描行程(run)，用并查集把空隙 <= gap 像素的行程连成一块（连通域标记）；
  3. 每块算出紧贴内容的外接矩形，过滤掉太小的噪点；
  4. 按阅读顺序（从上到下、从左到右）重新编号，逐块裁剪并保存为带透明通道的 PNG；
  5. 顺带输出 sprites.json（坐标清单）和 _preview.png（带框预览图，方便核对）。

依赖：Python 3.8+ / Pillow / numpy

示例：
  python backend/cli.py sheet.png
  python backend/cli.py sheet.png -g 4 -a 40 -p 2 -o out
  python backend/cli.py ./素材文件夹 -o ./切片结果
  python backend/cli.py sheet.png --bg auto --bg-tol 20      # 没有透明通道的白底图
  python backend/cli.py sheet.png --grid 4x3                 # 规则网格，素材互相贴合时用
"""

from __future__ import annotations

import argparse
import io
import json
import os
import sys
import time
from typing import List, Optional, Sequence, Tuple

import numpy as np
from PIL import Image, ImageDraw

IMAGE_EXT = {".png", ".webp", ".bmp", ".gif", ".tif", ".tiff", ".jpg", ".jpeg"}

# 预览图长边超过这个尺寸就等比缩小，避免预览图过大
PREVIEW_MAX_SIDE = 1600

FILL = 0  # 透明像素的 RGB 填充值


# --------------------------------------------------------------------------- #
#  并查集
# --------------------------------------------------------------------------- #
class DSU:
    __slots__ = ("parent",)

    def __init__(self, n: int) -> None:
        self.parent = np.arange(n, dtype=np.int64)

    def find(self, x: int) -> int:
        p = self.parent
        root = x
        while p[root] != root:
            root = p[root]
        while p[x] != root:          # 路径压缩
            p[x], x = root, p[x]
        return int(root)

    def union(self, a: int, b: int) -> None:
        ra, rb = self.find(a), self.find(b)
        if ra != rb:
            self.parent[rb] = ra


# --------------------------------------------------------------------------- #
#  1. 像素掩码
# --------------------------------------------------------------------------- #
def load_rgba(path: str) -> Tuple[np.ndarray, bool]:
    """读图 -> (H,W,4) uint8 数组；第二个返回值表示原图是否自带透明通道。"""
    with Image.open(path) as im:
        has_alpha = ("A" in im.mode) or ("transparency" in im.info)
        try:
            im.seek(0)
        except Exception:
            pass
        arr = np.asarray(im.convert("RGBA"), dtype=np.uint8)
    return arr, bool(has_alpha)


def build_mask(arr: np.ndarray, has_alpha: bool, alpha_th: int,
               bg: str = "none", bg_tol: int = 16) -> np.ndarray:
    """生成 bool 掩码：True = 该像素属于素材。"""
    alpha = arr[:, :, 3]
    if not has_alpha:
        # 原图没有透明通道：alpha 全不透明，只能靠背景色
        if bg == "none":
            bg = "auto"
    if bg == "none":
        mask = alpha > alpha_th
    else:
        if bg == "auto":
            # 取四角中出现次数最多的颜色当背景色
            corners = np.stack([arr[0, 0, :3], arr[0, -1, :3],
                                arr[-1, 0, :3], arr[-1, -1, :3]])
            vals, counts = np.unique(corners, axis=0, return_counts=True)
            key = vals[int(np.argmax(counts))].astype(np.int16)
        else:
            h = bg.lstrip("#")
            key = np.array([int(h[i:i + 2], 16) for i in (0, 2, 4)], dtype=np.int16)
        rgb = arr[:, :, :3].astype(np.int16)
        dist = np.abs(rgb - key).max(axis=2)          # 与背景色的最大通道差
        mask = (dist > bg_tol) & (alpha > alpha_th)
    return mask


# --------------------------------------------------------------------------- #
#  2. 行程 + 连通域标记
# --------------------------------------------------------------------------- #
def rows_to_runs(mask: np.ndarray):
    """把 bool 掩码转成行程：返回 (y, x0, x1) 三个数组，x1 为闭区间结束列。"""
    h, w = mask.shape
    if w == 0 or h == 0:
        z = np.zeros(0, dtype=np.int32)
        return z, z, z
    padded = np.zeros((h, w + 2), dtype=np.int8)
    padded[:, 1:-1] = mask
    diff = np.diff(padded, axis=1)
    si, sj = np.nonzero(diff == 1)      # 0 -> 1，内容起始列 = j
    ei, ej = np.nonzero(diff == -1)     # 1 -> 0，内容结束列 = j - 1
    assert si.shape == ei.shape, "行程解析异常"
    return (si.astype(np.int32), sj.astype(np.int32),
            (ej - 1).astype(np.int32))


def label_runs(ry: np.ndarray, rx0: np.ndarray, rx1: np.ndarray,
               gap: int, height: int) -> np.ndarray:
    """连通域标记：两个行程归为同一块 <=> 行距和水平空隙都不超过 gap+1 像素。

    gap 表示"两块之间最多允许几个透明像素的空隙"，gap=0 即常规的 8 邻接。
    """
    n = ry.shape[0]
    dsu = DSU(max(n, 1))
    if n == 0:
        return np.zeros(0, dtype=np.int64)

    dist = max(1, gap + 1)          # 切比雪夫距离阈值

    # 每一行行程的下标区间
    row_start = np.searchsorted(ry, np.arange(height + 1), side="left")
    row_end = np.searchsorted(ry, np.arange(height + 1), side="right")

    for y in range(height):
        a0, a1 = int(row_start[y]), int(row_end[y])
        if a0 >= a1:
            continue
        y_max = min(height - 1, y + dist)
        for yy in range(y, y_max + 1):
            b0, b1 = int(row_start[yy]), int(row_end[yy])
            if b0 >= b1:
                continue
            j = b0
            for i in range(a0, a1):
                si, ei = int(rx0[i]), int(rx1[i])
                while j < b1 and int(rx1[j]) < si - dist:
                    j += 1
                k = j
                while k < b1 and int(rx0[k]) <= ei + dist:
                    if yy != y or k > i:
                        if int(rx1[k]) >= si - dist:
                            dsu.union(i, k)
                    k += 1
        # 同一行内相邻行程的空隙由上面的 yy == y 分支一并覆盖
    roots = np.empty(n, dtype=np.int64)
    for i in range(n):
        roots[i] = dsu.find(i)
    return roots


def runs_to_boxes(roots: np.ndarray, ry: np.ndarray, rx0: np.ndarray,
                  rx1: np.ndarray):
    """按根汇总出 (x, y, w, h, area)。"""
    if roots.shape[0] == 0:
        return np.zeros((0, 5), dtype=np.int64)
    order = np.argsort(roots, kind="stable")
    r = roots[order]
    x0 = rx0[order].astype(np.int64)
    x1 = rx1[order].astype(np.int64)
    y = ry[order].astype(np.int64)
    bounds = np.flatnonzero(np.r_[True, r[1:] != r[:-1]])
    bx0 = np.minimum.reduceat(x0, bounds)
    bx1 = np.maximum.reduceat(x1, bounds)
    by0 = np.minimum.reduceat(y, bounds)
    by1 = np.maximum.reduceat(y, bounds)
    area = np.add.reduceat(x1 - x0 + 1, bounds)
    boxes = np.stack([bx0, by0, bx1 - bx0 + 1, by1 - by0 + 1, area], axis=1)
    return boxes


# --------------------------------------------------------------------------- #
#  3. 排序 / 命名
# --------------------------------------------------------------------------- #
def sort_reading_order(boxes: np.ndarray) -> np.ndarray:
    """阅读顺序：先按 y 分行，行内按 x 排列。"""
    if boxes.shape[0] <= 1:
        return boxes
    idx = np.lexsort((boxes[:, 0], boxes[:, 1]))
    b = boxes[idx]
    h = b[:, 3]
    tol = max(4.0, float(np.median(h)) * 0.6)
    keys: List[Tuple[int, int]] = []
    row = 0
    ref_y = float(b[0, 1])
    for_x = b[:, 0]
    for i in range(b.shape[0]):
        if float(b[i, 1]) > ref_y + tol:
            row += 1
            ref_y = float(b[i, 1])
        keys.append((row, int(for_x[i])))
    order2 = sorted(range(b.shape[0]), key=lambda i: keys[i])
    return b[order2]


def reorder(boxes: np.ndarray, mode: str) -> np.ndarray:
    if mode == "reading":
        return sort_reading_order(boxes)
    if mode == "area":   # 面积相同时按 y、再按 x，保证结果稳定可复现
        return boxes[np.lexsort((boxes[:, 0], boxes[:, 1], -boxes[:, 4]))]
    if mode == "x":
        return boxes[np.lexsort((boxes[:, 1], boxes[:, 0]))]
    if mode == "y":
        return boxes[np.lexsort((boxes[:, 0], boxes[:, 1]))]
    return boxes  # none：保持扫描顺序


# --------------------------------------------------------------------------- #
#  4. 主流程
# --------------------------------------------------------------------------- #
def make_preview(arr: np.ndarray, boxes: np.ndarray, out_path: str) -> None:
    """生成带编号方框的预览图（棋盘格打底，方便看清透明区域）。"""
    h, w = arr.shape[:2]
    base = Image.new("RGB", (w, h), (255, 255, 255))
    rgb = np.asarray(base, dtype=np.uint8).copy()
    tile = 16
    yy, xx = np.mgrid[0:h, 0:w]
    checker = (((yy // tile) + (xx // tile)) % 2).astype(bool)
    rgb[checker] = (222, 222, 222)
    base = Image.fromarray(rgb, "RGB")
    rgba = Image.fromarray(arr, "RGBA")
    base.paste(rgba, (0, 0), rgba)
    draw = ImageDraw.Draw(base)
    for i, (x, y, bw, bh, _a) in enumerate(boxes.tolist()):
        hue = (i * 47) % 255
        color = (255 - hue, 60 + (hue % 160), 40 + (hue // 2 % 200))
        draw.rectangle([x, y, x + bw - 1, y + bh - 1], outline=color, width=1)
        if bw > 8 and bh > 8:
            draw.rectangle([x, y, x + 1, y + 1], fill=color)
        draw.text((x + 1, max(0, y - 11)), str(i + 1), fill=(200, 0, 0))
    if max(base.size) > PREVIEW_MAX_SIDE:
        scale = PREVIEW_MAX_SIDE / max(base.size)
        base = base.resize((max(1, int(w * scale)), max(1, int(h * scale))),
                           Image.LANCZOS)
    base.save(out_path)


def human(n: float) -> str:
    return f"{n / 1024:.1f} KB" if n < 1024 * 1024 else f"{n / 1048576:.2f} MB"


def pack_note(args) -> str:
    """当前压缩设置的说明文字。"""
    bits = []
    if args.max_size:
        bits.append(f"最长边≤{args.max_size}px")
    if args.format == "auto":
        bits.append("自动挑最小格式")
    elif args.format == "webp":
        bits.append("WebP 无损" if args.webp_lossless else f"WebP 质量{args.quality}")
    elif args.format == "jpg":
        bits.append(f"JPG 质量{args.quality}")
    elif args.colors:
        bits.append(f"PNG {args.colors} 色")
    return " + ".join(bits) if bits else "原始 PNG（无损）"


def encode_sprite(crop: Image.Image, args) -> Tuple[bytes, str]:
    """按设置缩放 / 量化 / 编码，返回 (字节, 扩展名)。

    - --max-size : 最长边超过它就先等比缩小（LANCZOS，质量最好）
    - --colors   : PNG 调色板量化到 N 色（体积能降几倍，透明过渡仍然保留）
    - --format   : png（默认）或 webp
    """
    if args.max_size:
        w, h = crop.size
        m = max(w, h)
        if m > args.max_size:
            s = args.max_size / float(m)
            crop = crop.resize((max(1, round(w * s)), max(1, round(h * s))),
                               Image.LANCZOS)
    buf = io.BytesIO()
    if args.format == "auto":
        # 自动：把可用的格式都编一遍，挑体积最小的（和网页版一致）
        outs = []
        n = int(args.colors or 256)
        q = crop.quantize(colors=min(256, max(2, n)), method=Image.FASTOCTREE) \
            if n >= 2 else crop
        b = io.BytesIO()
        q.save(b, "PNG", optimize=True)
        outs.append((b.getvalue(), ".png"))
        b = io.BytesIO()
        crop.save(b, "WEBP", quality=args.quality, method=6)
        outs.append((b.getvalue(), ".webp"))
        if crop.getchannel("A").getextrema()[0] == 255:      # 完全不透明，可以试 JPG
            b = io.BytesIO()
            crop.convert("RGB").save(b, "JPEG", quality=args.quality,
                                     optimize=True, progressive=True)
            outs.append((b.getvalue(), ".jpg"))
        return min(outs, key=lambda t: len(t[0]))
    if args.format == "jpg":
        b = io.BytesIO()
        crop.convert("RGB").save(b, "JPEG", quality=args.quality, optimize=True,
                                 progressive=True)
        return b.getvalue(), ".jpg"
    if args.format == "webp":
        crop.save(buf, "WEBP", quality=100 if args.webp_lossless else args.quality,
                  lossless=bool(args.webp_lossless), method=6)
        return buf.getvalue(), ".webp"
    n = int(args.colors or 0)
    if n >= 2:
        # FASTOCTREE 量化会保留 alpha，存成带 tRNS 的调色板 PNG
        crop = crop.quantize(colors=min(256, n), method=Image.FASTOCTREE)
        crop.save(buf, "PNG", optimize=True)
    else:
        crop.save(buf, "PNG", optimize=True)
    return buf.getvalue(), ".png"


def slice_image(path: str, out_dir: str, args) -> dict:
    t0 = time.time()
    arr, has_alpha = load_rgba(path)
    h, w = arr.shape[:2]
    stem = os.path.splitext(os.path.basename(path))[0]
    prefix = args.prefix if args.prefix else stem

    if args.whole:
        # 不切图：整张图当成一个素材，只做压缩（配合 --preset / --max-size / --colors / --format webp）
        if args.trim:
            m = arr[:, :, 3] > max(1, args.alpha)
            ys, xs = np.nonzero(m)
            if len(xs):
                arr = np.ascontiguousarray(
                    arr[ys.min():ys.max() + 1, xs.min():xs.max() + 1])
                h, w = arr.shape[:2]
        boxes = np.array([[0, 0, w, h, w * h]], dtype=np.int64)
        note = "整图压缩（不切分）" + ("，已裁掉透明边" if args.trim else "")
    elif args.trim and not args.whole:
        print("  [提示] --trim 只在 --whole（整图压缩）下有效；切图模式本来就是贴着内容裁的")
    elif args.grid:
        cols, rows = args.grid
        boxes = []
        for r in range(rows):
            for c in range(cols):
                x0 = round(c * w / cols)
                x1 = round((c + 1) * w / cols)
                y0 = round(r * h / rows)
                y1 = round((r + 1) * h / rows)
                if x1 > x0 and y1 > y0:
                    boxes.append([x0, y0, x1 - x0, y1 - y0, (x1 - x0) * (y1 - y0)])
        boxes = np.array(boxes, dtype=np.int64) if boxes else np.zeros((0, 5), np.int64)
        note = f"网格模式 {cols}x{rows}"
    else:
        mask = build_mask(arr, has_alpha, args.alpha, args.bg, args.bg_tol)
        ry, rx0, rx1 = rows_to_runs(mask)
        roots = label_runs(ry, rx0, rx1, args.gap, h)
        boxes = runs_to_boxes(roots, ry, rx0, rx1)
        note = f"自动识别（阈值{args.alpha} 间隔{args.gap}）"
        if boxes.shape[0]:
            keep = (boxes[:, 4] >= args.min_area) & \
                   (boxes[:, 2] >= args.min_size) & (boxes[:, 3] >= args.min_size)
            dropped = int((~keep).sum())
            boxes = boxes[keep]
        else:
            dropped = 0
        if not has_alpha and args.bg == "none" and boxes.shape[0] <= 1:
            print(f"  [提示] {os.path.basename(path)} 没有透明通道，"
                  f"已按整图处理；若是白底图请加 --bg auto")

    boxes = reorder(boxes, args.sort)

    os.makedirs(out_dir, exist_ok=True)
    digits = max(3, len(str(boxes.shape[0])))
    pad = max(0, args.pad)
    rgba = Image.fromarray(arr, "RGBA")
    records = []
    for i, (x, y, bw, bh, area) in enumerate(boxes.tolist(), start=1):
        x, y, bw, bh = int(x), int(y), int(bw), int(bh)
        x0 = max(0, x - pad)
        y0 = max(0, y - pad)
        x1 = min(w, x + bw + pad)
        y1 = min(h, y + bh + pad)
        crop = rgba.crop((x0, y0, x1, y1))
        if pad:  # 保证四周留出完全透明的边距
            canvas = Image.new("RGBA", (bw + 2 * pad, bh + 2 * pad), (0, 0, 0, 0))
            canvas.paste(crop, (x - x0, y - y0))
            crop = canvas
        data, ext = encode_sprite(crop, args)
        name = f"{prefix}_{i:0{digits}d}{ext}"
        with open(os.path.join(out_dir, name), "wb") as fp:
            fp.write(data)
        records.append({"name": name, "x": x, "y": y, "w": bw, "h": bh,
                        "area": int(area), "bytes": len(data)})

    if not args.no_json:
        meta = {
            "source": os.path.abspath(path),
            "size": [w, h],
            "mode": note,
            "params": {"alpha": args.alpha, "gap": args.gap,
                       "min_area": args.min_area, "min_size": args.min_size,
                       "pad": args.pad, "bg": args.bg, "bg_tol": args.bg_tol,
                       "sort": args.sort,
                       "format": args.format, "max_size": args.max_size,
                       "colors": args.colors if args.format == "png" else 0,
                       "quality": args.quality if args.format == "webp" else None},
            "packing": pack_note(args),
            "total_bytes": sum(r["bytes"] for r in records),
            "count": len(records),
            "sprites": records,
        }
        with open(os.path.join(out_dir, "sprites.json"), "w", encoding="utf-8") as f:
            json.dump(meta, f, ensure_ascii=False, indent=2)

    if not args.no_preview and not args.grid and not args.whole:
        make_preview(arr, boxes, os.path.join(out_dir, "_preview.png"))

    dt = time.time() - t0
    print(f"  {os.path.basename(path)}  {w}x{h}  ->  {len(records)} 个素材  "
          f"[{note}]  {dt:.2f}s")
    if records:
        sizes = [r["bytes"] for r in records]
        total = sum(sizes)
        print(f"  体积: 合计 {human(total)}   平均 {human(total / len(sizes))}   "
              f"最大 {human(max(sizes))}   最小 {human(min(sizes))}   "
              f"[{pack_note(args)}]")
    print(f"  输出目录: {out_dir}")
    return {"file": path, "count": len(records), "out": out_dir,
            "bytes": sum(r["bytes"] for r in records)}


def collect_inputs(items: Sequence[str]) -> List[str]:
    files: List[str] = []
    for it in items:
        if os.path.isdir(it):
            for nm in sorted(os.listdir(it)):
                p = os.path.join(it, nm)
                if os.path.isfile(p) and os.path.splitext(nm)[1].lower() in IMAGE_EXT:
                    files.append(p)
        elif os.path.isfile(it):
            files.append(it)
        else:
            print(f"  [警告] 找不到: {it}")
    return files


def parse_grid(text: str):
    t = text.lower().replace("×", "x").replace("*", "x").replace(" ", "")
    for sep in ("x", ",", "-"):
        if sep in t:
            a, b = t.split(sep, 1)
            return int(a), int(b)
    raise argparse.ArgumentTypeError("网格格式应为 列x行，例如 4x3")


def main(argv: Optional[Sequence[str]] = None) -> int:
    ap = argparse.ArgumentParser(
        prog="backend/cli.py",
        description="把一张透明背景的大图自动切成多张独立透明 PNG。",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="使用图形界面请双击 启动工具合集.bat，或参考 docs/使用说明.md。")
    ap.add_argument("inputs", nargs="+", help="图片文件或图片文件夹（可多个）")
    ap.add_argument("-o", "--out", help="输出目录（默认：图片同级 <名字>_切片）")
    ap.add_argument("-t", "--alpha", type=int, default=8,
                    help="alpha 阈值 0-255，大于它才算有内容（默认 8）")
    ap.add_argument("-g", "--gap", type=int, default=0, metavar="N",
                    help="合并间隔像素：相距不超过 N 像素的碎片算同一个素材（默认 0）")
    ap.add_argument("-a", "--min-area", type=int, default=16,
                    help="最小像素数，小于它的碎屑丢弃（默认 16）")
    ap.add_argument("-s", "--min-size", type=int, default=0,
                    help="最小宽/高像素，小于它的丢弃（默认 0）")
    ap.add_argument("-p", "--pad", type=int, default=0,
                    help="每个素材四周额外保留的透明边距（默认 0）")
    ap.add_argument("--prefix", help="输出文件名前缀（默认用原图名）")
    ap.add_argument("--sort", choices=["reading", "area", "x", "y", "none"],
                    default="reading", help="编号顺序（默认阅读顺序）")
    ap.add_argument("--grid", type=parse_grid, metavar="列x行",
                    help="按规则网格切分，例如 4x3（素材互相贴合时用）")
    ap.add_argument("--bg", default="none", metavar="none|auto|#RRGGBB",
                    help="按背景色抠图（默认 none 只用透明通道）")
    ap.add_argument("--bg-tol", type=int, default=16, help="背景色容差（默认 16）")
    ap.add_argument("--no-preview", action="store_true", help="不生成 _preview.png")
    ap.add_argument("--no-json", action="store_true", help="不生成 sprites.json")
    g2 = ap.add_argument_group("体积控制（导出的图太大时用这些）")
    g2.add_argument("--whole", action="store_true",
                    help="不切图：把整张图直接压缩成一个小文件（保持透明）")
    g2.add_argument("--trim", action="store_true",
                    help="配合 --whole：先裁掉四周透明边（不损画面，尺寸更小）")
    g2.add_argument("--preset", choices=["clear", "small", "tiny", "lossless"],
                    help="压缩档位：clear=原尺寸+256色(推荐，清晰不糊) / small=最长边512+256色 / "
                         "tiny=最长边256+128色(会糊) / lossless=原尺寸全彩")
    g2.add_argument("--small", action="store_true",
                    help="小体积预设：最长边 256px + PNG 256 色（一般能压到 10KB 上下）")
    g2.add_argument("--max-size", type=int, default=0, metavar="N",
                    help="输出最长边不超过 N 像素（0=不缩放）")
    g2.add_argument("--colors", type=int, default=0, metavar="N",
                    help="PNG 调色板量化到 N 色，2-256（0=全彩无损）")
    g2.add_argument("--format", choices=["auto", "png", "webp", "jpg"], default="png",
                    help="输出格式：auto=自动挑体积最小的（推荐；透明图选 PNG/WebP，照片选 WebP/JPG）")
    g2.add_argument("--quality", type=int, default=85,
                    help="WebP 有损质量 1-100（默认 85）")
    g2.add_argument("--webp-lossless", action="store_true", help="WebP 无损")
    args = ap.parse_args(argv)

    if args.preset:
        table = {"clear": (0, 256), "small": (512, 256), "tiny": (256, 128), "lossless": (0, 0)}
        mx, col = table[args.preset]
        args.max_size = args.max_size or mx
        args.colors = args.colors or col
    if args.small:
        args.max_size = args.max_size or 256
        args.colors = args.colors or 256
    if args.colors and not 2 <= args.colors <= 256:
        print("--colors 只支持 2-256，已按 256 处理")
        args.colors = 256

    files = collect_inputs(args.inputs)
    if not files:
        print("没有找到可处理的图片。")
        return 1

    print(f"共 {len(files)} 张图待处理")
    results = []
    for path in files:
        stem = os.path.splitext(os.path.basename(path))[0]
        if args.out:
            out_dir = args.out if len(files) == 1 else os.path.join(args.out, stem)
        else:
            suffix = "压缩" if args.whole else "切片"
            out_dir = os.path.join(os.path.dirname(os.path.abspath(path)), f"{stem}_{suffix}")
        try:
            results.append(slice_image(path, out_dir, args))
        except Exception as e:  # 单张失败不影响其它
            print(f"  [失败] {path}: {e}")

    total = sum(r["count"] for r in results)
    total_bytes = sum(r.get("bytes", 0) for r in results)
    print(f"\n完成：{len(results)} 张图，共切出 {total} 个素材，"
          f"合计 {human(total_bytes)}"
          + (f"（平均 {human(total_bytes / total)}）" if total else "")
          + f"　[{pack_note(args)}]")
    return 0


if __name__ == "__main__":
    sys.exit(main())
