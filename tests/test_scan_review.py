"""The editor stays responsive when a browser pre-opens an idle connection."""
import json
from pathlib import Path
import socket
import tempfile
import threading
import unittest
from urllib.request import Request, urlopen

from scripts.scan_review import make_server
from scripts.scan_ppt import np, write_image


class ReviewTests(unittest.TestCase):
    def test_idle_browser_connection_does_not_block_page_or_scan(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'photo.png'
            write_image(source, np.full((240, 320, 3), (190, 150, 125), np.uint8))
            server = make_server(source, root / 'output', '4:3')
            worker = threading.Thread(target=server.serve_forever, daemon=True)
            worker.start()
            idle = socket.create_connection(server.server_address, timeout=3)
            try:
                url = f'http://127.0.0.1:{server.server_port}'
                with urlopen(url + '/', timeout=3) as response:
                    self.assertEqual(response.status, 200)
                    self.assertIn('白底彩色', response.read().decode())
                request = Request(url + '/scan', data=json.dumps({
                    'corners': [[10, 10], [309, 10], [309, 229], [10, 229]],
                    'aspect': '4:3',
                }).encode(), headers={'Content-Type': 'application/json', 'Origin': url})
                with urlopen(request, timeout=3) as response:
                    result = json.loads(response.read())
                with urlopen(url + result['images']['enhanced.png'], timeout=3) as response:
                    self.assertTrue(response.read().startswith(b'\x89PNG'))
            finally:
                idle.close()
                server.shutdown()
                server.server_close()
                worker.join(timeout=3)


if __name__ == '__main__':
    unittest.main()
