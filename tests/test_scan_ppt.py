"""Synthetic perspective ground truth and scanner failure cases; no BLE required."""
import hashlib
import itertools
import json
import shutil
import subprocess
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

from scripts import scan_ppt as scan

cv, np = scan.cv, scan.np


class ScanTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def synthetic_photo(self):
        page = np.full((240, 320, 3), 230, np.uint8)
        colors = [(20, 40, 210), (30, 200, 40), (210, 50, 20), (30, 190, 210)]
        for point, color in zip([(16, 16), (304, 16), (304, 224), (16, 224)], colors):
            cv.circle(page, point, 10, color, -1)
        cv.putText(page, "PPT page", (60, 65), cv.FONT_HERSHEY_SIMPLEX, 0.8, (10, 10, 10), 2)
        for y in range(95, 185, 20):
            cv.line(page, (55, y), (260, y), (35, 35, 35), 2)
        corners = np.float32([[180, 110], [545, 190], [505, 465], [110, 430]])
        transform = cv.getPerspectiveTransform(np.float32([[0, 0], [319, 0], [319, 239], [0, 239]]), corners)
        photo = cv.warpPerspective(page, transform, (800, 600), borderValue=(45, 45, 45))
        return photo, corners, colors

    def test_corner_order_handles_all_permutations_and_diamond(self):
        expected = np.float32([[40, 30], [250, 70], [220, 200], [20, 170]])
        for permutation in itertools.permutations(expected):
            np.testing.assert_allclose(scan.order_corners(permutation), expected)
        diamond = scan.order_corners([[200, 100], [100, 0], [0, 100], [100, 200]])
        self.assertEqual(len(np.unique(diamond, axis=0)), 4)

    def test_invalid_corners_and_aspects_are_rejected(self):
        for points in ([[0, 0]] * 4, [[0, 0], [10, 0], [20, 0], [30, 0]],
                       [[0, 0], [100, 0], [100, 100], [70, 30]],
                       [[0, 0], [100, 0], [100, 100], [0, float('nan')]]):
            with self.assertRaises(ValueError):
                scan.order_corners(points)
        image, corners, _ = self.synthetic_photo()
        with self.assertRaises(ValueError):
            scan.rectify(image, corners + 800)
        for aspect in ("0:0", "-4:-3", "nan:3", "wide"):
            with self.assertRaises(ValueError):
                scan.rectify(image, corners, aspect)

    def test_rectification_preserves_corner_orientation_and_ratio(self):
        image, corners, colors = self.synthetic_photo()
        page = scan.rectify(image, corners[[2, 0, 3, 1]], "4:3")
        h, w = page.shape[:2]
        self.assertAlmostEqual(w / h, 4 / 3, delta=0.01)
        for (x, y), color in zip([(0.05, 0.07), (0.95, 0.07), (0.95, 0.93), (0.05, 0.93)], colors):
            np.testing.assert_allclose(page[round(y * (h - 1)), round(x * (w - 1))], color, atol=15)

    def test_auto_detector_finds_tilted_page_among_lamps(self):
        image, corners, _ = self.synthetic_photo()
        cv.rectangle(image, (30, 20), (740, 32), (255, 255, 255), -1)
        candidates = scan.detect_pages(image)
        self.assertTrue(candidates)
        self.assertGreater(scan.quad_iou(candidates[0]['corners'], corners), 0.90)

    def test_shadowed_page_keeps_the_dark_table_side(self):
        page = np.full((400, 600, 3), 230, np.uint8)
        page[:, 360:] = 115
        cv.putText(page, 'LIGHT', (40, 170), cv.FONT_HERSHEY_SIMPLEX, 1, (25, 25, 25), 2)
        cv.putText(page, 'DARK', (390, 260), cv.FONT_HERSHEY_SIMPLEX, 1, (30, 30, 30), 2)
        cv.rectangle(page, (350, 90), (570, 340), (35, 35, 35), 2)
        truth = np.float32([[140, 80], [780, 130], [800, 560], [100, 530]])
        transform = cv.getPerspectiveTransform(np.float32([[0, 0], [599, 0], [599, 399], [0, 399]]), truth)
        photo = cv.warpPerspective(page, transform, (900, 650), borderValue=(45, 45, 45))
        candidates = scan.detect_pages(photo)
        self.assertTrue(candidates)
        refined, geometry = scan.refine_page_corners(photo, candidates[0]['corners'])
        self.assertEqual(geometry['method'], 'edge_refit')
        self.assertGreater(scan.quad_iou(refined, truth), 0.97)

    def test_boundary_refit_removes_skew_from_inaccurate_contour_corners(self):
        image, truth, _ = self.synthetic_photo()
        rough = truth + np.float32([[3, -2], [-12, 3], [-22, -25], [4, 0]])
        refined, geometry = scan.refine_page_corners(image, rough)
        self.assertEqual(geometry, {'method': 'edge_refit', 'supported_edges': 4, 'partial': False})
        self.assertLess(float(np.linalg.norm(refined - truth, axis=1).max()), 2)
        # Independent horizontal rules on the photographed page must become
        # horizontal too; a rectangular output alone does not prove deskewing.
        result = scan.rectify(image, refined)
        height, width = result.shape[:2]
        lines = cv.HoughLinesP(cv.Canny(cv.cvtColor(result, cv.COLOR_BGR2GRAY), 30, 90),
                               1, np.pi / 1800, 50, minLineLength=width // 2, maxLineGap=5)
        angles = [abs(float(np.degrees(np.arctan2(y2 - y1, x2 - x1))))
                  for x1, y1, x2, y2 in lines[:, 0]
                  if min(x1, x2) > width * 0.1 and max(x1, x2) < width * 0.9
                  and height * 0.3 < (y1 + y2) / 2 < height * 0.8]
        self.assertGreaterEqual(len(angles), 3)
        self.assertLess(float(np.median(angles)), 0.5)

    def test_partial_page_uses_visible_edges_instead_of_false_bottom_corner(self):
        page = np.full((400, 600, 3), 230, np.uint8)
        for y in (100, 180, 260):
            cv.line(page, (60, y), (540, y), (20, 20, 20), 3)
        truth = np.float32([[180, 100], [800, 210], [830, 730], [60, 520]])
        transform = cv.getPerspectiveTransform(np.float32([[0, 0], [599, 0], [599, 399], [0, 399]]), truth)
        photo = cv.warpPerspective(page, transform, (950, 650), borderValue=(40, 40, 40))
        rough = np.float32([[180, 100], [790, 210], [785, 625], [60, 520]])
        refined, geometry = scan.refine_page_corners(photo, rough)
        self.assertTrue(geometry['partial'])
        self.assertLess(float(np.linalg.norm(refined - truth, axis=1).max()), 2)
        # Manual coordinates remain strictly inside the photo. Only verified
        # automatic edge extrapolation may create a blank unphotographed area.
        with self.assertRaises(ValueError):
            scan.rectify(photo, refined)
        result = scan.rectify(photo, refined, allow_partial=True)
        np.testing.assert_array_equal(result[-10, -10], [255, 255, 255])
        source = self.root / 'partial.png'
        scan.write_image(source, photo)
        with patch.object(scan, 'detect_pages', return_value=[{'id': 1, 'score': 0.7, 'corners': rough.tolist()}]):
            scanned = scan.scan_file(source, self.root / 'output')
        self.assertEqual(scanned['status'], 'needs_review')
        self.assertEqual(scanned['geometry'], geometry)
        self.assertTrue(any('未拍到的区域留白' in warning for warning in scanned['warnings']))
        enhanced = scan.read_image(Path(scanned['output']) / 'enhanced.png')
        np.testing.assert_array_equal(enhanced[-10, -10], [255, 255, 255])

    def test_refit_without_boundary_evidence_keeps_original_quad(self):
        image = np.full((300, 400, 3), 180, np.uint8)
        corners = np.float32([[40, 30], [350, 40], [360, 260], [30, 250]])
        refined, geometry = scan.refine_page_corners(image, corners)
        np.testing.assert_array_equal(refined, corners)
        self.assertEqual(geometry['method'], 'candidate')
        self.assertFalse(geometry['partial'])

    def test_three_visible_sides_keep_original_without_stretching_to_photo_edges(self):
        page = np.full((400, 600, 3), 230, np.uint8)
        for y in (100, 180, 260):
            cv.line(page, (60, y), (540, y), (20, 20, 20), 3)
        truth = np.float32([[180, 100], [800, 210], [830, 600], [60, 520]])
        transform = cv.getPerspectiveTransform(np.float32([[0, 0], [599, 0], [599, 399], [0, 399]]), truth)
        # The right side is entirely outside this photograph.
        photo = cv.warpPerspective(page, transform, (700, 650), borderValue=(40, 40, 40))
        # Dark colored content beyond the former unsupported crop must survive.
        cv.rectangle(photo, (686, 360), (696, 390), (20, 20, 170), -1)
        rough = np.float32([[180, 100], [680, 180], [680, 550], [60, 520]])
        refined, geometry = scan.refine_page_corners(photo, rough)
        self.assertEqual(geometry['method'], 'candidate')
        self.assertEqual(geometry['supported_edges'], 3)
        np.testing.assert_array_equal(refined, rough)
        source = self.root / 'missing-right.png'
        scan.write_image(source, photo)
        with patch.object(scan, 'detect_pages', return_value=[{'id': 1, 'score': 0.7, 'corners': rough.tolist()}]):
            result = scan.scan_file(source, self.root / 'output')
        folder = Path(result['output'])
        self.assertEqual(result['preview'], 'original')
        self.assertIsNone(result['corners'])
        self.assertFalse((folder / 'enhanced.png').exists())
        np.testing.assert_array_equal(scan.read_image(folder / 'original.png'), photo)

    def test_real_projected_page_excludes_screen_margins_and_foreground(self):
        # Real regression: the longer physical screen edges used to beat the
        # actual projected page and drag wall/foreground into the output.
        source = Path(__file__).parent / 'fixtures/projected-page-with-screen-frame.jpg'
        result = scan.scan_file(source, self.root / 'output')
        self.assertEqual(result['geometry']['method'], 'edge_refit')
        self.assertEqual(result['geometry']['supported_edges'], 4)
        truth = np.float32([[890, 671], [1594, 666], [1552, 1334], [783, 1158]])
        actual = np.float32(result['corners'])
        self.assertLess(float(np.linalg.norm(actual - truth, axis=1).max()), 8)
        self.assertLess(cv.pointPolygonTest(actual, (1700, 1200), False), 0)
        for point in ((1200, 730), (1000, 1080), (1490, 1260)):
            self.assertGreater(cv.pointPolygonTest(actual, point, False), 0)

    def test_two_supported_edges_do_not_force_an_unverified_transform(self):
        image, corners, _ = self.synthetic_photo()
        segments = np.float32([[corners[0], corners[1]], [corners[3], corners[0]]]).reshape(-1, 1, 4)
        with patch.object(cv, 'createLineSegmentDetector') as detector:
            detector.return_value.detect.return_value = (segments, None, None, None)
            refined, geometry = scan.refine_page_corners(image, corners)
        np.testing.assert_array_equal(refined, corners)
        self.assertEqual(geometry['method'], 'candidate')
        self.assertEqual(geometry['supported_edges'], 2)
        source = self.root / 'uncertain.png'
        scan.write_image(source, image)
        with patch.object(scan, 'detect_pages', return_value=[{'id': 1, 'score': 0.7, 'corners': corners.tolist()}]), \
                patch.object(cv, 'createLineSegmentDetector') as detector:
            detector.return_value.detect.return_value = (segments, None, None, None)
            result = scan.scan_file(source, self.root / 'output')
        folder = Path(result['output'])
        self.assertEqual(result['preview'], 'original')
        self.assertEqual(result['geometry']['fallback'], 'original')
        np.testing.assert_array_equal(scan.read_image(folder / 'original.png'), image)
        self.assertFalse((folder / 'enhanced.png').exists())

    def test_blank_photo_has_no_fake_full_frame_crop(self):
        source = self.root / 'blank.png'
        scan.write_image(source, np.full((300, 400, 3), 150, np.uint8))
        result = scan.scan_file(source, self.root / 'output')
        self.assertEqual(result['status'], 'not_found')
        folder = Path(result['output'])
        self.assertFalse((folder / 'rectified.png').exists())
        self.assertFalse((folder / 'enhanced.png').exists())
        self.assertEqual(result['preview'], 'original')
        self.assertEqual(result['size'], [400, 300])
        np.testing.assert_array_equal(scan.read_image(folder / 'original.png'), scan.read_image(source))
        self.assertIsNone(json.loads((folder / 'result.json').read_text())['corners'])

    @unittest.skipUnless(shutil.which('node'), '需要 Node 接收入口')
    def test_receiver_publishes_uncropped_photo_when_page_detection_fails(self):
        jpeg = cv.imencode('.jpg', np.full((300, 400, 3), 150, np.uint8))[1].tobytes()
        events = [{'type': 'packet', 'data': (index.to_bytes(2, 'little') + jpeg[offset:offset + 242]).hex()}
                  for index, offset in enumerate(range(0, len(jpeg), 242))]
        events.append({'type': 'packet', 'data': 'ffff'})
        output = self.root / 'received'
        process = subprocess.run(['node', str(scan.ROOT / 'src/worktablet/receive_ble.ts'),
                                  '--stdin', '--output', str(output)],
                                 input='\n'.join(json.dumps(e) for e in events) + '\n',
                                 text=True, capture_output=True, timeout=30)
        self.assertEqual(process.returncode, 0, process.stderr)
        self.assertNotIn('课件处理未完成', process.stderr)
        self.assertIn('当前显示完整原图', process.stdout)
        self.assertEqual(next(output.glob('*.jpg')).read_bytes(), jpeg)
        result = json.loads(next((output / 'scanned').glob('*/result.json')).read_text())
        self.assertEqual(result['status'], 'not_found')
        self.assertTrue((Path(result['output']) / 'original.png').exists())

    def test_manual_scan_preserves_original_and_saves_distinct_color_outputs(self):
        image, corners, _ = self.synthetic_photo()
        source = self.root / '课件.png'
        scan.write_image(source, image)
        before = hashlib.sha256(source.read_bytes()).digest()
        first = scan.scan_file(source, self.root / 'output', corners=corners, aspect='4:3')
        np.testing.assert_array_equal(first['corners'], corners)
        self.assertEqual(first['geometry']['method'], 'manual')
        second = scan.scan_file(source, self.root / 'output', corners=corners, aspect='16:9', flip=True, rotate=90)
        self.assertEqual(hashlib.sha256(source.read_bytes()).digest(), before)
        self.assertNotEqual(first['output'], second['output'])
        for result in (first, second):
            folder = Path(result['output'])
            for name in ('detection.jpg', 'rectified.png', 'enhanced.png', 'text.png', 'result.json'):
                self.assertTrue((folder / name).exists())
            self.assertEqual(result['status'], 'manual')
            self.assertEqual(result['regions'], [])
            self.assertEqual(json.loads((folder / 'result.json').read_text())['regions'], [])
            enhanced = scan.read_image(folder / 'enhanced.png')
            self.assertGreater(float(np.abs(enhanced[:, :, 0].astype(float) - enhanced[:, :, 2]).max()), 30)
        self.assertLess(second['size'][0], second['size'][1])

    def test_invalid_jpeg_and_candidate_do_not_create_results(self):
        bad = self.root / 'bad.jpg'
        bad.write_bytes(b'not an image')
        with self.assertRaises(ValueError):
            scan.scan_file(bad, self.root / 'output')
        image, _, _ = self.synthetic_photo()
        source = self.root / 'page.png'
        scan.write_image(source, image)
        with self.assertRaises(ValueError):
            scan.scan_file(source, self.root / 'output', candidate=100)
        self.assertFalse((self.root / 'output').exists())

    def test_white_background_retains_colored_shapes_and_faint_strokes(self):
        # Ground truth is white paper with dark text, colored charts and a pale
        # line, photographed with a blue cast and uneven illumination.
        page = np.full((400, 600, 3), 255, np.uint8)
        cv.line(page, (30, 50), (360, 50), (25, 25, 25), 3)
        cv.line(page, (30, 90), (360, 90), (230, 230, 230), 2)
        cv.rectangle(page, (35, 140), (165, 290), (40, 45, 220), -1)
        cv.rectangle(page, (210, 140), (340, 290), (220, 45, 40), -1)
        cv.rectangle(page, (385, 140), (515, 290), (40, 210, 45), -1)
        cv.line(page, (30, 330), (360, 330), (240, 215, 200), 3)
        shade = np.linspace(0.72, 1, 600, dtype=np.float32)[None, :, None]
        photo = np.rint(page * shade * np.float32([0.95, 0.78, 0.63])).astype(np.uint8)
        enhanced = scan.enhance_color(photo)
        background = enhanced[365:390, 30:570]
        self.assertGreater(float(background.mean()), 250)
        self.assertGreater(float(np.percentile(background, 5)), 245)
        self.assertLess(float(enhanced[50, 100].mean()), 70)
        self.assertLess(float(enhanced[90, 100].mean()), 249)
        for point, dominant in [((210, 100), 2), ((210, 275), 0), ((210, 450), 1)]:
            color = enhanced[point].astype(float)
            self.assertGreater(color[dominant] - min(color), 100)
        pale = enhanced[330, 150].astype(float)
        self.assertGreater(pale[0] - pale[2], 10)

    def test_uniform_tinted_background_becomes_white_without_content_artifacts(self):
        for color in ((160, 130, 100), (220, 225, 230), (195, 195, 195)):
            page = np.full((180, 240, 3), color, np.uint8)
            self.assertTrue(np.all(scan.enhance_color(page) == 255))

    def test_neutral_compression_blocks_are_not_amplified_as_color(self):
        # Low-amplitude color blocks should remain subordinate to text. These
        # mimic JPEG chroma errors, not a colored diagram to be sharpened.
        page = np.full((240, 400, 3), 245, np.uint8)
        for y in range(0, 240, 8):
            for x in range(0, 400, 8):
                offset = 3 if (x // 8 + y // 8) % 2 else -3
                page[y:y + 8, x:x + 8] = (245 + offset, 245, 245 - offset)
        cv.putText(page, 'Small text', (40, 100), cv.FONT_HERSHEY_SIMPLEX,
                   0.8, (210, 210, 210), 1, cv.LINE_AA)
        enhanced = scan.enhance_color(page)
        background = enhanced[150:210, 30:370].astype(float)
        self.assertLess(float(np.ptp(background, axis=2).mean()), 4)
        self.assertLess(float(cv.cvtColor(enhanced, cv.COLOR_BGR2GRAY)[65:105, 40:210].min()), 200)

    def test_near_white_strokes_keep_continuous_contrast(self):
        # Every band is real content, including the 1-5 level differences the
        # former content mask rounded away. Include strokes wider than 7 px.
        page = np.full((240, 400, 3), 255, np.uint8)
        for row, deficit in enumerate((1, 2, 3, 5, 8, 12, 20)):
            cv.line(page, (50, 25 + row * 30), (350, 25 + row * 30),
                    (255 - deficit,) * 3, 9)
        enhanced = scan.enhance_color(page)
        contrasts = [255 - float(enhanced[25 + row * 30, 200].mean()) for row in range(7)]
        self.assertTrue(all(after >= before for before, after in
                            zip((1, 2, 3, 5, 8, 12, 20), contrasts)), contrasts)
        self.assertTrue(all(a < b for a, b in zip(contrasts, contrasts[1:])), contrasts)

    def test_blurred_faint_text_survives_uneven_light_and_bright_center(self):
        page = np.full((400, 600, 3), 255, np.uint8)
        for y in (80, 180, 280):
            cv.putText(page, 'Faint text 123', (50, y), cv.FONT_HERSHEY_SIMPLEX,
                       1.1, (230, 230, 230), 2, cv.LINE_AA)
        page = cv.GaussianBlur(page, (0, 0), 2)
        x = np.linspace(-1, 1, 600, dtype=np.float32)[None, :, None]
        shade = 0.65 + 0.25 * np.exp(-x * x / 0.15) + 0.08 * x
        background = np.rint(np.full_like(page, 255) * shade * np.float32([0.95, 0.85, 0.75])).astype(np.uint8)
        photo = np.rint(page * shade * np.float32([0.95, 0.85, 0.75])).astype(np.uint8)
        enhanced = scan.enhance_color(photo)
        clean_background = scan.enhance_color(background)
        before = cv.cvtColor(background, cv.COLOR_BGR2GRAY).astype(float) - cv.cvtColor(photo, cv.COLOR_BGR2GRAY)
        after = cv.cvtColor(clean_background, cv.COLOR_BGR2GRAY).astype(float) - cv.cvtColor(enhanced, cv.COLOR_BGR2GRAY)
        # Check weak antialiased edges separately from the stronger core; a
        # single average would hide erased edges behind the surviving centers.
        for low, high in ((1, 3), (3, 6), (6, 10)):
            strokes = (before >= low) & (before < high)
            self.assertGreater(int(strokes.sum()), 100)
            self.assertGreater(float(after[strokes].mean()), float(before[strokes].mean()) * 1.2)
            self.assertGreater(float((after[strokes] > 0).mean()), 0.95)

    @unittest.skipUnless(shutil.which('node'), '需要 Node 接收入口')
    def test_receiver_background_scans_and_retires_previous_captures_after_success(self):
        image, _, _ = self.synthetic_photo()
        jpeg = cv.imencode('.jpg', image)[1].tobytes()
        photos = [jpeg, b'\xff\xd8invalid\xff\xd9', jpeg]
        events = []
        for photo in photos:
            for index, offset in enumerate(range(0, len(photo), 200)):
                packet = index.to_bytes(2, 'little') + photo[offset:offset + 200]
                events.append({'type': 'packet', 'data': packet.hex()})
            events.append({'type': 'packet', 'data': 'ffff'})
        output = self.root / 'received'
        process = subprocess.run(['node', str(scan.ROOT / 'src/worktablet/receive_ble.ts'),
                                  '--stdin', '--aspect', '4:3', '--output', str(output)],
                                 input='\n'.join(json.dumps(e) for e in events) + '\n',
                                 text=True, capture_output=True, timeout=30)
        self.assertEqual(process.returncode, 0, process.stderr)
        self.assertIn('自动课件处理已开启', process.stdout)
        self.assertEqual([p.read_bytes() for p in output.glob('*.jpg')], [jpeg])
        results = list((output / 'scanned').glob('*/result.json'))
        self.assertEqual(len(results), 1, process.stdout)
        self.assertEqual(len(list((output / 'scanned').iterdir())), 1)
        self.assertIn('无法解码', process.stderr)
        for path in results:
            result = json.loads(path.read_text())
            self.assertEqual(result['aspect'], '4:3')
            self.assertAlmostEqual(result['size'][0] / result['size'][1], 4 / 3, delta=0.01)

    @unittest.skipUnless(shutil.which('node'), '需要 Node 接收入口')
    def test_photo_is_processed_while_receiver_is_still_listening(self):
        image, _, _ = self.synthetic_photo()
        jpeg = cv.imencode('.jpg', image)[1].tobytes()
        events = []
        for index, offset in enumerate(range(0, len(jpeg), 200)):
            packet = index.to_bytes(2, 'little') + jpeg[offset:offset + 200]
            events.append({'type': 'packet', 'data': packet.hex()})
        events.append({'type': 'packet', 'data': 'ffff'})
        output = self.root / 'live'
        process = subprocess.Popen(['node', str(scan.ROOT / 'src/worktablet/receive_ble.ts'),
                                    '--stdin', '--output', str(output)],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, text=True)
        try:
            process.stdin.write('\n'.join(json.dumps(e) for e in events) + '\n')
            process.stdin.flush()  # Keep the stream open, as a live BLE bridge does.
            deadline = time.monotonic() + 5
            while not list((output / 'scanned').glob('*/enhanced.png')) and time.monotonic() < deadline:
                time.sleep(0.05)
            self.assertTrue(list((output / 'scanned').glob('*/enhanced.png')))
            self.assertIsNone(process.poll(), '接收程序应继续等待下一张照片')
            first = next((output / 'scanned').glob('*/enhanced.png')).parent
            first_source = next(output.glob('*.jpg'))
            # A failed next photo must not delete the last usable page.
            bad = [{'type': 'packet', 'data': '0000ffd8696e76616c6964ffd9'},
                   {'type': 'packet', 'data': 'ffff'}]
            process.stdin.write('\n'.join(json.dumps(e) for e in bad) + '\n')
            process.stdin.flush()
            deadline = time.monotonic() + 5
            while len(list(output.glob('*.jpg'))) < 2 and time.monotonic() < deadline:
                time.sleep(0.05)
            log, errors = process.communicate(timeout=10)
            self.assertTrue(first_source.exists())
            self.assertTrue((first / 'enhanced.png').exists())
            self.assertEqual(len(list(output.glob('*.jpg'))), 2)
            self.assertIn('无法解码', errors)
            self.assertEqual(process.returncode, 0, errors)
            self.assertIn('白底彩色课件已生成', log)
        finally:
            if process.poll() is None:
                process.kill()
            process.communicate(timeout=10)


if __name__ == '__main__':
    unittest.main()
