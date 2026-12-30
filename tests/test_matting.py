from pathlib import Path
import sys
import unittest
import numpy as np
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
from matting import refine_mask


class MattingTests(unittest.TestCase):
    def setUp(self):
        self.source = Image.new("RGB", (96, 72), "white")
        self.mask = Image.new("L", self.source.size)
        ImageDraw.Draw(self.mask).rectangle((25, 15, 70, 55), fill=255)

    def test_zero_settings_preserve_mask(self):
        self.assertEqual(refine_mask(self.source, self.mask).tobytes(), self.mask.tobytes())

    def test_shift_changes_foreground_area_in_correct_direction(self):
        before = np.sum(np.array(self.mask) > 127)
        contracted = np.array(refine_mask(self.source, self.mask, shift=-4))
        expanded = np.array(refine_mask(self.source, self.mask, shift=4))
        self.assertLess(np.sum(contracted > 127), before)
        self.assertGreater(np.sum(expanded > 127), before)
        self.assertEqual(contracted[35, 45], 255)
        self.assertEqual(expanded[0, 0], 0)

    def test_constant_matte_has_no_tile_seams(self):
        source = Image.new("RGB", (1600, 900), "gray")
        mask = Image.new("L", source.size, 128)
        result = np.array(refine_mask(source, mask, radius=30))
        self.assertTrue(np.all(result == 128))

    def test_contrast_clears_haze(self):
        mask = Image.fromarray(np.array([[10, 80, 128, 180, 245]], dtype=np.uint8))
        result = np.array(refine_mask(self.source.resize(mask.size), mask, contrast=80))[0]
        self.assertLess(result[1], 80)
        self.assertGreater(result[3], 180)
        self.assertEqual(result[0], 0)
        self.assertEqual(result[-1], 255)

    def test_invalid_settings_rejected(self):
        with self.assertRaises(ValueError):
            refine_mask(self.source, self.mask, radius=31)


if __name__ == "__main__":
    unittest.main()
