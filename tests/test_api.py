"""Exercise the real HTTP upload/encoding contract without downloading an AI model."""
import io
from pathlib import Path
import sys
import threading
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen
import zipfile

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
import server


def png(image):
    output = io.BytesIO()
    image.save(output, "PNG")
    return output.getvalue()


class ApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.service = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        cls.worker = threading.Thread(target=cls.service.serve_forever, daemon=True)
        cls.worker.start()
        cls.url = f"http://127.0.0.1:{cls.service.server_port}"

    @classmethod
    def tearDownClass(cls):
        cls.service.shutdown()
        cls.service.server_close()
        cls.worker.join()

    def post(self, route, data, token=server.TOKEN):
        request = Request(self.url + route, data=data,
                          headers={"X-Toolbox-Token": token})
        with urlopen(request, timeout=10) as response:
            return response.read()

    def bundle(self, mask):
        output = io.BytesIO()
        with zipfile.ZipFile(output, "w") as archive:
            archive.writestr("guide", png(Image.new("RGBA", (16, 12), (120, 30, 200, 128))))
            archive.writestr("mask", png(mask))
        return output.getvalue()

    def test_refine_separate_guide_preserves_gray_mask(self):
        mask = Image.new("L", (16, 12), 64)
        mask.putpixel((8, 6), 255)
        result = Image.open(io.BytesIO(self.post("/api/refine", self.bundle(mask))))
        self.assertEqual(result.size, mask.size)
        self.assertEqual(result.tobytes(), mask.tobytes())

    def test_wrong_mask_dimensions_rejected(self):
        with self.assertRaises(HTTPError) as error:
            self.post("/api/refine", self.bundle(Image.new("L", (3, 4))))
        self.assertEqual(error.exception.code, 422)

    def test_refine_range_rejected(self):
        with self.assertRaises(HTTPError) as error:
            self.post("/api/refine?radius=31", self.bundle(Image.new("L", (16, 12))))
        self.assertEqual(error.exception.code, 422)

    def test_remove_multiplies_existing_transparency(self):
        source = Image.new("RGBA", (16, 12), (200, 100, 30, 128))
        source.putpixel((0, 0), (200, 100, 30, 0))
        with patch.object(server, "inference_mask", return_value=Image.new("L", source.size, 128)):
            result = Image.open(io.BytesIO(self.post("/api/remove", png(source))))
        self.assertEqual(result.getpixel((0, 0))[3], 0)
        self.assertEqual(result.getpixel((8, 6))[3], 64)

    def test_lossless_webp_preserves_pixels_and_alpha(self):
        source = Image.new("RGBA", (16, 12), (200, 100, 30, 128))
        result = Image.open(io.BytesIO(self.post("/api/encode?quality=65", png(source)))).convert("RGBA")
        self.assertEqual(result.tobytes(), source.tobytes())

    def test_missing_token_rejected(self):
        with self.assertRaises(HTTPError) as error:
            self.post("/api/refine", self.bundle(Image.new("L", (16, 12))), token="")
        self.assertEqual(error.exception.code, 403)


if __name__ == "__main__":
    unittest.main()
