"""Single-photo localhost corner picker. Only explicitly listed images are served."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import webbrowser

if __package__:
    from .scan_ppt import cv, detect_pages, read_image, scan_file
else:
    from scan_ppt import cv, detect_pages, read_image, scan_file


def make_server(source, output, aspect="auto", port=0):
    source, output = Path(source), Path(output)
    image = read_image(source)
    candidates = detect_pages(image)
    resources = {"/original": source}
    config = {"width": image.shape[1], "height": image.shape[0], "candidates": candidates, "aspect": aspect}
    html = (Path(__file__).with_name("scan_review.html").read_text(encoding="utf-8")
            .replace("/*CONFIG*/", json.dumps(config)))

    class Handler(BaseHTTPRequestHandler):
        def setup(self):
            super().setup()
            self.connection.settimeout(30)

        def log_message(self, *_):
            pass

        def respond(self, body, content_type, status=200):
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.headers.get("Host") != f"127.0.0.1:{self.server.server_port}":
                self.respond(b"Forbidden", "text/plain", 403)
                return
            if self.path == "/":
                self.respond(html.encode(), "text/html; charset=utf-8")
            elif self.path in resources:
                path = resources[self.path]
                mime = "image/png" if path.suffix == ".png" else "image/jpeg" if path.suffix.lower() in {".jpg", ".jpeg"} else "application/octet-stream"
                self.respond(path.read_bytes(), mime)
            else:
                self.respond(b"Not found", "text/plain", 404)

        def do_POST(self):
            if self.path != "/scan":
                self.respond(b"Not found", "text/plain", 404)
                return
            # Require this page's JSON requests; reject cross-origin form posts.
            origin = self.headers.get("Origin")
            local_origin = f"http://127.0.0.1:{self.server.server_port}"
            if self.headers.get("Host") != f"127.0.0.1:{self.server.server_port}" or (origin and origin != local_origin) or self.headers.get("Content-Type") != "application/json":
                self.respond(b"Forbidden", "text/plain", 403)
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 8192:
                    raise ValueError("请求大小无效")
                data = json.loads(self.rfile.read(length))
                if not isinstance(data, dict):
                    raise ValueError("请求格式无效")
                if data.get("rotate", 0) not in (0, 90, 180, 270):
                    raise ValueError("旋转角度无效")
                if data.get("corners") is None:
                    raise ValueError("请先选择四角")
                result = scan_file(source, output, corners=data["corners"], aspect=data.get("aspect", "auto"), flip=bool(data.get("flip", False)), rotate=data.get("rotate", 0))
                key = Path(result["output"]).name
                result["images"] = {}
                for name in ("rectified.png", "enhanced.png", "text.png"):
                    route = f"/result/{key}/{name}"
                    resources[route] = Path(result["output"]) / name
                    result["images"][name] = route
                self.respond(json.dumps(result, ensure_ascii=False).encode(), "application/json")
            except (ValueError, TypeError, KeyError, OSError, cv.error) as error:
                self.respond(json.dumps({"error": str(error)}, ensure_ascii=False).encode(), "application/json", 400)

    # Browsers may open an idle speculative connection before requesting the
    # page. A single-threaded HTTPServer would wait on that connection and block
    # all other tabs, images and scan requests indefinitely.
    return ThreadingHTTPServer(("127.0.0.1", port), Handler)


def serve_review(source, output, aspect):
    server = make_server(source, output, aspect)
    url = f"http://127.0.0.1:{server.server_port}"
    print(f"四角编辑器：{url}\n点击四角或拖动角点，完成后点击‘拉正并保存’。Ctrl+C 退出。", flush=True)
    webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
