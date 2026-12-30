"""Guided matte refinement, adapted from Compositor v1.4.5 (MIT).

See docs/THIRD_PARTY.md and docs/licenses/Compositor-MIT.txt.
Keep inference masks separate from edits; refine in bounded tiles at export resolution.
"""
import cv2
import numpy as np
from PIL import Image


def guided_filter(mask, guide, radius, epsilon=1e-4):
    size = (radius * 2 + 1,) * 2
    mean = lambda array: cv2.boxFilter(array, -1, size, borderType=cv2.BORDER_REPLICATE)
    mi, mp = mean(guide), mean(mask)
    variance = np.maximum(0, mean(guide * guide) - mi * mi)
    a = (mean(guide * mask) - mi * mp) / (variance + epsilon)
    b = mp - a * mi
    return np.clip(mean(a) * guide + mean(b), 0, 1)


def refine_mask(source, mask, radius=0, contrast=0, shift=0, preview=False):
    """Return a grayscale matte; zero settings preserve mask bytes exactly."""
    if not (0 <= radius <= 30 and 0 <= contrast <= 100 and -20 <= shift <= 20):
        raise ValueError("修边参数超出范围")
    original_size = mask.size
    factor = min(1, 1400 / max(mask.size)) if preview else 1
    if factor < 1:
        size = tuple(max(1, round(v * factor)) for v in mask.size)
        source = source.resize(size, Image.Resampling.LANCZOS)
        mask = mask.resize(size, Image.Resampling.BILINEAR)
    values = np.asarray(mask, dtype=np.float32) / 255
    if radius:
        r = max(1, round(radius * factor))
        guide = np.asarray(source.convert("L"), dtype=np.float32) / 255
        refined = np.empty_like(values)
        h, w = values.shape
        # Two box-filter passes reach 2r outside each tile. Clipping uses real image edges.
        for y in range(0, h, 768):
            for x in range(0, w, 768):
                y1, x1 = min(h, y + 768), min(w, x + 768)
                top, left = max(0, y - 2*r), max(0, x - 2*r)
                bottom, right = min(h, y1 + 2*r), min(w, x1 + 2*r)
                tile = guided_filter(values[top:bottom, left:right], guide[top:bottom, left:right], r)
                refined[y:y1, x:x1] = tile[y-top:y1-top, x-left:x1-left]
        values = refined
    if shift:
        # Preserve the upstream sign convention: negative contracts, positive expands.
        sigma = max(0.1, abs(shift) * factor / 2)
        blurred = cv2.GaussianBlur(values, (0, 0), sigma, borderType=cv2.BORDER_REPLICATE)
        level = 0.75 if shift < 0 else 0.25
        values = np.clip((blurred - level) / 0.001, 0, 1)
    if contrast:
        slope = 1 / max(0.02, 1 - contrast / 100 * 0.98)
        values = np.clip(slope * values + (1-slope)/2, 0, 1)
    result = Image.fromarray(np.round(values * 255).astype(np.uint8))
    if result.size != original_size:
        result = result.resize(original_size, Image.Resampling.BILINEAR)
    return result
