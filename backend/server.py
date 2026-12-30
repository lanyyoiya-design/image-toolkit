"""Local image toolbox. Bind only to loopback; images never leave this computer."""
import argparse
import io
import json
import os
from pathlib import Path
import secrets
import threading
import webbrowser
import hashlib
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parent.parent
os.environ.setdefault("U2NET_HOME", str(ROOT / ".models"))
os.environ.setdefault("OMP_NUM_THREADS", "4")
TOKEN = secrets.token_urlsafe(32)
SESSION_LOCK = threading.Lock()
SESSIONS = {}
STATUS = {"model": None, "message": "AI 就绪，首次使用将加载模型"}
STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    **{f"/app/{name}": (f"app/{name}", mime) for name, mime in [
        ("toolbox.css", "text/css; charset=utf-8"),
        ("toolbox.js", "text/javascript; charset=utf-8"),
        ("image-core.js", "text/javascript; charset=utf-8"),
        ("sprite-analysis.js", "text/javascript; charset=utf-8"),
        ("mask-editor.js", "text/javascript; charset=utf-8"),
        ("editing.js", "text/javascript; charset=utf-8"),
    ]},
}
MASK_CACHE = OrderedDict()
MASK_BUDGET = 128 * 1024 * 1024


def inference_mask(source, data, model):
    """Caller owns SESSION_LOCK. Encoded masks share a bounded LRU cache."""
    key = (hashlib.sha256(data).digest(), model)
    if key in MASK_CACHE:
        MASK_CACHE.move_to_end(key)
        from PIL import Image
        return Image.open(io.BytesIO(MASK_CACHE[key])).convert("L")
    from rembg import remove
    mask = remove(source.convert("RGB"), session=get_session(model), only_mask=True).convert("L")
    buf = io.BytesIO()
    mask.save(buf, "PNG")
    MASK_CACHE[key] = buf.getvalue()
    while len(MASK_CACHE) > 12 or sum(map(len, MASK_CACHE.values())) > MASK_BUDGET:
        MASK_CACHE.popitem(last=False)
    return mask


def get_session(model):
    from rembg import new_session
    if model not in SESSIONS:
        STATUS.update(model=model, message="正在下载或加载 AI 模型，首次使用请稍候…")
        try:
            SESSIONS[model] = new_session(model, providers=["CPUExecutionProvider"])
        finally:
            STATUS.update(model=None, message="AI 就绪")
    return SESSIONS[model]


class Handler(BaseHTTPRequestHandler):
    def reply(self, data, mime="application/json; charset=utf-8", code=200):
        if isinstance(data, dict):
            data = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(data)

    def valid_host(self):
        return self.headers.get("Host") in {f"127.0.0.1:{self.server.server_port}", f"localhost:{self.server.server_port}"}

    def do_GET(self):
        if not self.valid_host():
            return self.reply({"error": "Invalid host"}, code=403)
        from urllib.parse import unquote
        path = unquote(urlparse(self.path).path)
        if path == "/api/status":
            return self.reply({"app": "image-toolbox", "version": 2, "ai": True, "token": TOKEN, **STATUS})
        if path not in STATIC:
            return self.reply({"error": "Not found"}, code=404)
        name, mime = STATIC[path]
        self.reply((ROOT / name).read_bytes(), mime)

    def do_POST(self):
        if not self.valid_host() or self.headers.get("X-Toolbox-Token") != TOKEN:
            return self.reply({"error": "请从本机工具页面操作"}, code=403)
        route = urlparse(self.path)
        if route.path not in {"/api/remove", "/api/mask", "/api/refine", "/api/encode"}:
            return self.reply({"error": "Not found"}, code=404)
        try:
            length = int(self.headers.get("Content-Length", 0))
            if not 0 < length <= 80 * 1024 * 1024:
                return self.reply({"error": "单张图片请控制在 80 MB 以内"}, code=413)
            data = self.rfile.read(length)
            from PIL import Image, ImageOps
            supplied_mask = None
            if route.path == "/api/refine":
                import zipfile
                with zipfile.ZipFile(io.BytesIO(data)) as bundle:
                    if len(bundle.infolist()) != 2 or any(e.file_size > 80*1024*1024 for e in bundle.infolist()):
                        raise ValueError("修边数据无效")
                    source = ImageOps.exif_transpose(Image.open(io.BytesIO(bundle.read("guide"))))
                    supplied_mask = Image.open(io.BytesIO(bundle.read("mask"))).convert("L")
            else:
                source = ImageOps.exif_transpose(Image.open(io.BytesIO(data)))
            if source.width * source.height > 40_000_000:
                raise ValueError("图片超过 4000 万像素，请先缩小尺寸")
            source = source.convert("RGBA")
            query = parse_qs(route.query)
            if route.path == "/api/refine":
                from matting import refine_mask
                if supplied_mask.size != source.size:
                    raise ValueError("蒙版与原图尺寸不一致")
                mask = refine_mask(source, supplied_mask,
                    radius=int(query.get("radius", ["0"])[0]),
                    contrast=int(query.get("contrast", ["0"])[0]),
                    shift=int(query.get("shift", ["0"])[0]),
                    preview=query.get("preview", ["0"])[0] == "1")
                buf = io.BytesIO()
                mask.save(buf, "PNG")
                return self.reply(buf.getvalue(), "image/png")
            if route.path in {"/api/remove", "/api/mask"}:
                model = query.get("model", ["u2net"])[0]
                if model not in {"u2net", "u2netp", "u2net_human_seg"}:
                    raise ValueError("不支持的 AI 模型")
                with SESSION_LOCK:
                    mask = inference_mask(source, data, model)
                if route.path == "/api/mask":
                    buf = io.BytesIO()
                    mask.save(buf, "PNG")
                    return self.reply(buf.getvalue(), "image/png")
                # Preserve the original alpha when creating the final transparent image.
                from PIL import ImageChops
                source.putalpha(ImageChops.multiply(source.getchannel("A"), mask))
                buf = io.BytesIO()
                source.save(buf, "PNG")
                return self.reply(buf.getvalue(), "image/png")
            quality = int(query.get("quality", ["85"])[0])
            if not 1 <= quality <= 100:
                raise ValueError("质量必须在 1–100 之间")
            buf = io.BytesIO()
            source.save(buf, "WEBP", lossless=True, quality=quality, method=6)
            self.reply(buf.getvalue(), "image/webp")
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as exc:
            self.reply({"error": f"处理失败：{exc}"}, code=422)

    def log_message(self, fmt, *args):
        print(fmt % args, flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    url = f"http://127.0.0.1:{server.server_port}/"
    print(f"Image Toolbox: {url}\nKeep this window open. Press Ctrl+C to stop.", flush=True)
    if not args.no_browser:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
