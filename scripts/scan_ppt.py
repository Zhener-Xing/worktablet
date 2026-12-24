"""Local PPT photo scanning. Geometry follows OpenCV's perspective tutorial.

No OCR or learned reconstruction: retain originals and report uncertain crops.
"""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
import sys
import uuid

try:
    import cv2 as cv
    import numpy as np
except ImportError:
    raise SystemExit("缺少 OpenCV：请运行 .venv/bin/python -m pip install --cert /etc/ssl/cert.pem 'opencv-python-headless>=4.10,<5'")

ROOT = Path(__file__).resolve().parents[1]
EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}


def order_corners(points):
    """Return TL, TR, BR, BL; cyclic sort avoids duplicate sum/diff extrema."""
    points = np.asarray(points, dtype=np.float32)
    if points.shape != (4, 2) or not np.isfinite(points).all():
        raise ValueError("需要四个有限的 x,y 坐标")
    hull = cv.convexHull(points).reshape(-1, 2)
    if len(hull) != 4 or cv.contourArea(hull) < 25:
        raise ValueError("四角必须组成凸四边形，不能重复、共线或落在内部")
    center = points.mean(axis=0)
    ordered = points[np.argsort(np.arctan2(points[:, 1] - center[1], points[:, 0] - center[0]))]
    ordered = np.roll(ordered, -int(np.argmin(ordered.sum(axis=1))), axis=0)
    if cv.contourArea(ordered, oriented=True) < 0:
        ordered = ordered[[0, 3, 2, 1]]
    if min(np.linalg.norm(ordered - np.roll(ordered, 1, axis=0), axis=1)) < 5:
        raise ValueError("四角距离太近")
    return ordered.astype(np.float32)


def validate_corners(points, shape, *, margin=0):
    points = order_corners(points)
    height, width = shape[:2]
    lower = -np.float32([width, height]) * margin
    upper = np.float32([width - 1, height - 1]) + np.float32([width, height]) * margin
    if np.any(points < lower) or np.any(points > upper):
        raise ValueError("四角坐标超出照片范围")
    return points


def rectify(image, points, aspect="auto", max_side=2400, *, allow_partial=False):
    points = validate_corners(points, image.shape, margin=0.15 if allow_partial else 0)
    tl, tr, br, bl = points
    width = max(np.linalg.norm(tr - tl), np.linalg.norm(br - bl))
    height = max(np.linalg.norm(bl - tl), np.linalg.norm(br - tr))
    if aspect != "auto":
        try:
            aw, ah = map(float, aspect.split(":"))
            ratio = aw / ah
        except (ValueError, ZeroDivisionError):
            raise ValueError("页面比例应为 auto、4:3 或 16:9 等宽:高格式") from None
        if not math.isfinite(ratio) or not 0.2 <= ratio <= 5 or aw <= 0 or ah <= 0:
            raise ValueError("页面比例超出范围")
        # Fit into the measured edge lengths rather than inventing resolution.
        if width / height > ratio:
            width = height * ratio
        else:
            height = width / ratio
    scale = min(1, max_side / max(width, height))
    width, height = max(2, round(width * scale)), max(2, round(height * scale))
    destination = np.float32([[0, 0], [width - 1, 0], [width - 1, height - 1], [0, height - 1]])
    transform = cv.getPerspectiveTransform(points, destination)
    return cv.warpPerspective(image, transform, (width, height), flags=cv.INTER_CUBIC,
                              borderValue=(255, 255, 255) if allow_partial else (0, 0, 0))


def detect_pages(image, limit=8):
    """Rank convex quads using contrast, content and size; scores are heuristics."""
    height, width = image.shape[:2]
    scale = min(1, 1200 / max(height, width))
    small = cv.resize(image, (round(width * scale), round(height * scale)), interpolation=cv.INTER_AREA)
    gray = cv.cvtColor(small, cv.COLOR_BGR2GRAY)
    blur = cv.GaussianBlur(gray, (5, 5), 0)
    edges = cv.Canny(blur, 25, 85)
    kernel = np.ones((3, 3), np.uint8)
    masks = [cv.morphologyEx(edges, cv.MORPH_CLOSE, kernel, iterations=2)]
    faint_edges = cv.Canny(blur, 8, 25)
    masks.append(cv.morphologyEx(faint_edges, cv.MORPH_CLOSE, kernel, iterations=2))
    # Separate bright screens from the classroom; channel thresholds also
    # tolerate a blue projector white balance. No right-angle requirement.
    for channel in [blur, *cv.split(small)]:
        for threshold in (85, 115, 145, 175, 205):
            mask = cv.threshold(channel, threshold, 255, cv.THRESH_BINARY)[1]
            masks.append(cv.morphologyEx(mask, cv.MORPH_CLOSE, kernel))
            # A lamp can touch the page and merge its threshold contour. Opening
            # removes narrow connections before looking for the page boundary.
            masks.append(cv.morphologyEx(mask, cv.MORPH_OPEN, np.ones((9, 9), np.uint8)))
    candidates = []
    sh, sw = gray.shape
    for mask in masks:
        contours = cv.findContours(mask, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE)[0]
        for contour in sorted(contours, key=cv.contourArea, reverse=True)[:60]:
            area = cv.contourArea(contour)
            fraction = area / (sh * sw)
            if not 0.018 <= fraction <= 0.88:
                continue
            perimeter = cv.arcLength(contour, True)
            for epsilon in (0.015, 0.025, 0.04):
                poly = cv.approxPolyDP(contour, epsilon * perimeter, True)
                if len(poly) != 4 or not cv.isContourConvex(poly):
                    continue
                try:
                    points = order_corners(poly.reshape(4, 2))
                except ValueError:
                    continue
                if np.any(points[:, 0] <= 2) or np.any(points[:, 0] >= sw - 3) or np.any(points[:, 1] <= 2) or np.any(points[:, 1] >= sh - 3):
                    continue  # Truncated pages need manual selection.
                lengths = np.linalg.norm(points - np.roll(points, 1, axis=0), axis=1)
                if min(lengths) < 30 or max(lengths) / min(lengths) > 5:
                    continue  # Reject thin lamps.
                if max(lengths[0], lengths[2]) / min(lengths[0], lengths[2]) > 2.5 or max(lengths[1], lengths[3]) / min(lengths[1], lengths[3]) > 2.5:
                    continue
                before = np.roll(points, 1, axis=0) - points
                after = np.roll(points, -1, axis=0) - points
                cosines = np.sum(before * after, axis=1) / (np.linalg.norm(before, axis=1) * np.linalg.norm(after, axis=1))
                if np.any(np.abs(cosines) > math.cos(math.radians(25))):
                    continue  # Accept trapezoids, reject near-collinear corners.
                region = np.zeros_like(gray)
                cv.fillConvexPoly(region, points.astype(np.int32), 255)
                interior = cv.erode(region, np.ones((9, 9), np.uint8))
                ring = cv.subtract(cv.dilate(region, np.ones((15, 15), np.uint8)), region)
                values = gray[interior > 0]
                if len(values) == 0:
                    continue
                brightness = float(values.mean()) / 255
                contrast = max(0, brightness - cv.mean(gray, mask=ring)[0] / 255)
                texture = min(1, float(values.std()) / 30)
                edge_density = cv.mean(edges, mask=interior)[0] / 255
                content = min(1, edge_density / 0.035) * texture
                area_score = min(1, fraction / 0.12)
                score = 0.26 * brightness + 0.27 * min(1, contrast / 0.18) + 0.32 * content + 0.15 * area_score
                full_points = points / np.float32(scale)
                # Keep the outer boundary of near-identical candidates: bright
                # threshold contours can cut off dark text or corner graphics.
                duplicate = next((c for c in candidates if quad_iou(c["corners"], full_points) > 0.82), None)
                if duplicate:
                    duplicate["score"] = max(duplicate["score"], float(score))
                    if cv.contourArea(full_points) > cv.contourArea(np.float32(duplicate["corners"])):
                        duplicate["corners"] = full_points.tolist()
                else:
                    candidates.append({"corners": full_points.tolist(), "score": float(score)})
                break
    candidates.sort(key=lambda c: c["score"], reverse=True)
    return [{"id": i + 1, **c} for i, c in enumerate(candidates[:limit])]


def quad_iou(a, b):
    a, b = np.float32(a), np.float32(b)
    intersection = cv.intersectConvexConvex(a, b)[0]
    return intersection / max(1, cv.contourArea(a) + cv.contourArea(b) - intersection)


def refine_page_corners(image, points):
    """Refit coarse contour edges to visible straight boundary segments.

    Brightness contours may follow shadows inside a screen, particularly when
    its bottom corner leaves the photo. Require four supported sides; never use
    a photograph edge as a substitute for an unobserved page boundary.
    Bounded intersections may extend just outside the photograph, with that
    missing area explicitly reported.
    """
    points = validate_corners(points, image.shape)
    unchanged = {"method": "candidate", "supported_edges": 0, "partial": False}
    scale = min(1, 1200 / max(image.shape[:2]))
    small = cv.resize(image, None, fx=scale, fy=scale, interpolation=cv.INTER_AREA)
    gray = cv.cvtColor(image, cv.COLOR_BGR2GRAY)
    segments = cv.createLineSegmentDetector(cv.LSD_REFINE_STD).detect(cv.cvtColor(small, cv.COLOR_BGR2GRAY))[0]
    if segments is None:
        return points, unchanged
    segments = segments[:, 0].reshape(-1, 2, 2) / scale
    vectors = segments[:, 1] - segments[:, 0]
    lengths = np.linalg.norm(vectors, axis=1)
    directions = vectors / np.maximum(lengths[:, None], 1e-6)
    midpoints = segments.mean(axis=1)
    short_side = float(np.linalg.norm(points - np.roll(points, 1, axis=0), axis=1).min())
    band = short_side * 0.55
    # Compare sustained illumination on either side of each segment. A screen
    # frame can be longer than the projected page; length alone selected the
    # dark margins, wall and occasionally foreground objects as the page.
    samples = segments[:, :1] + np.linspace(0.1, 0.9, 24)[None, :, None] * vectors[:, None]
    offset = np.clip(short_side * 0.025, 4, 16)
    lines = []
    supported = []
    for start, end in zip(points, np.roll(points, -1, axis=0)):
        direction = end - start
        edge_length = np.linalg.norm(direction)
        direction /= edge_length
        normal = np.float32([-direction[1], direction[0]])
        alignment = np.abs(directions @ direction)
        distance = np.abs((midpoints - start) @ normal)
        position = (midpoints - start) @ direction / edge_length
        inside = samples + normal * offset
        outside = samples - normal * offset
        def sample_luminance(locations):
            return np.median(cv.remap(gray, locations[:, :, 0].astype(np.float32),
                                      locations[:, :, 1].astype(np.float32), cv.INTER_LINEAR,
                                      borderMode=cv.BORDER_REPLICATE), axis=1).astype(np.float32)
        inner_light = sample_luminance(inside)
        contrast = inner_light - sample_luminance(outside)
        eligible = ((lengths >= max(30, 0.20 * edge_length)) &
                    (alignment >= math.cos(math.radians(15))) &
                    (distance <= band) & (position > -0.1) & (position < 1.1) &
                    (contrast >= 4))
        if not eligible.any():
            segment = np.array([start, end])
            supported.append(False)
        else:
            scores = np.where(eligible, lengths * alignment ** 4 * (contrast + 5) *
                              (inner_light / 200) ** 3, -1)
            segment = segments[int(scores.argmax())]
            supported.append(True)
        line = np.cross(np.r_[segment[0], 1.0], np.r_[segment[1], 1.0])
        lines.append(line / np.linalg.norm(line[:2]))
    count = sum(supported)
    unchanged["supported_edges"] = count
    if count < 4:
        return points, unchanged
    intersections = np.array([np.cross(lines[i - 1], lines[i]) for i in range(4)])
    if np.any(np.abs(intersections[:, 2]) < 1e-6):
        return points, unchanged
    refined = (intersections[:, :2] / intersections[:, 2:]).astype(np.float32)
    try:
        ordered = validate_corners(refined, image.shape, margin=0.15)
    except ValueError:
        return points, unchanged
    # Reject swapped corners, remote line intersections and excessive changes.
    if (not np.allclose(ordered, refined) or
            np.linalg.norm(refined - points, axis=1).max() > short_side * 0.75 or
            quad_iou(points, refined) < 0.60):
        return points, unchanged
    lengths = np.linalg.norm(refined - np.roll(refined, -1, axis=0), axis=1)
    before, after = np.roll(refined, 1, axis=0) - refined, np.roll(refined, -1, axis=0) - refined
    cosines = np.sum(before * after, axis=1) / (np.linalg.norm(before, axis=1) * np.linalg.norm(after, axis=1))
    if (np.any(np.abs(cosines) > math.cos(math.radians(25))) or
            max(lengths[0], lengths[2]) / min(lengths[0], lengths[2]) > 2.5 or
            max(lengths[1], lengths[3]) / min(lengths[1], lengths[3]) > 2.5):
        return points, unchanged
    height, width = image.shape[:2]
    partial = bool(np.any(refined < 0) or np.any(refined[:, 0] > width - 1) or np.any(refined[:, 1] > height - 1))
    geometry = {"method": "edge_refit", "supported_edges": count, "partial": partial}
    return refined, geometry


def enhance_color(image):
    """Normalize a light slide background to white, retaining colored content.

    Estimate the illumination from bright, background-colored samples in each
    tile. Colored illustrations are excluded from this estimate, even when
    larger than a morphology kernel. A continuous tone curve retains faint
    strokes instead of classifying near-background pixels as disposable.
    """
    pixels = image.astype(np.float32)
    gray = cv.cvtColor(image, cv.COLOR_BGR2GRAY).astype(np.float32)
    reference = np.median(pixels[gray >= np.percentile(gray, 55)], axis=0)
    reference = np.maximum(reference, 1)
    chromaticity = pixels / np.maximum(pixels.sum(axis=2, keepdims=True), 1)
    reference_chroma = reference / reference.sum()
    similar_color = np.linalg.norm(chromaticity - reference_chroma, axis=2) < 0.065
    background_samples = similar_color & (gray > float(reference.mean()) * 0.65)
    height, width = image.shape[:2]
    rows, columns = min(height, max(2, min(6, height // 80))), min(width, max(2, min(6, width // 80)))
    background = np.empty((rows, columns, 3), np.float32)
    for row in range(rows):
        for column in range(columns):
            ys = slice(row * height // rows, (row + 1) * height // rows)
            xs = slice(column * width // columns, (column + 1) * width // columns)
            samples = pixels[ys, xs][background_samples[ys, xs]]
            background[row, column] = np.percentile(samples, 80, axis=0) if len(samples) >= 12 else reference
    field = cv.resize(background, (width, height), interpolation=cv.INTER_LINEAR)
    field = cv.GaussianBlur(field, (0, 0), max(1, min(height, width) / 40))
    # Keep values above 1 until local illumination is corrected. Clipping here
    # destroys faint strokes in highlights brighter than the coarse tile field.
    normalized = pixels / np.maximum(field, 1)
    normalized_gray = cv.cvtColor(normalized, cv.COLOR_BGR2GRAY)
    # Bridge blurred strokes wider than the old 7 px kernel. Only the estimated
    # lighting is smoothed; the output pixels retain the source's spatial detail.
    kernel_size = max(15, min(81, round(min(height, width) / 12))) | 1
    local_background = cv.morphologyEx(normalized_gray, cv.MORPH_CLOSE,
                                       np.ones((kernel_size, kernel_size), np.uint8))
    local_background = cv.GaussianBlur(local_background, (0, 0), kernel_size / 6)
    normalized = np.clip(normalized / np.maximum(local_background[:, :, None], 0.01), 0, 1)
    deficit = 1 - normalized
    darkness = deficit.max(axis=2)
    normalized_gray = cv.cvtColor(normalized, cv.COLOR_BGR2GRAY)
    # Sharpen luminance only, with a small bounded correction. Keep faint edges
    # continuous and avoid magnifying colored JPEG blocks along with the text.
    detail = normalized_gray - cv.GaussianBlur(normalized_gray, (0, 0), 0.9)
    luminance = np.clip(normalized_gray + np.clip(detail * 0.4, -0.012, 0.012), 0, 1)
    chroma = normalized - normalized_gray[:, :, None]
    spread = normalized.max(axis=2) - normalized.min(axis=2)
    color_weight = np.clip((spread - 0.025) / 0.075, 0, 1)
    color_weight = 0.35 + 0.65 * color_weight * color_weight * (3 - 2 * color_weight)
    # Positive slope all the way to white preserves weak gray strokes. Color
    # gain is capped independently: near-neutral block noise must not triple.
    gain = 3 / (1 + 2 * darkness)
    result = np.clip((1 - (1 - luminance) * gain)[:, :, None] +
                     chroma * (np.minimum(gain, 1.15) * color_weight)[:, :, None], 0, 1)
    return np.rint(result * 255).astype(np.uint8)


def read_image(path):
    image = cv.imdecode(np.frombuffer(Path(path).read_bytes(), np.uint8), cv.IMREAD_COLOR)
    if image is None:
        raise ValueError(f"无法解码照片：{path}")
    return image


def write_image(path, image):
    ok, encoded = cv.imencode(Path(path).suffix, image)
    if not ok:
        raise ValueError(f"无法编码：{path}")
    with Path(path).open("xb") as output:
        output.write(encoded.tobytes())


def scan_file(source, output_root, *, corners=None, candidate=1, aspect="auto", flip=False, rotate=0):
    source = Path(source).resolve()
    image = read_image(source)
    candidates = detect_pages(image)
    manual = corners is not None
    geometry = {"method": "manual" if manual else "candidate", "partial": False}
    if manual:
        selected = validate_corners(corners, image.shape)
    elif candidates:
        if not 1 <= candidate <= len(candidates):
            raise ValueError(f"候选编号应在 1 到 {len(candidates)} 之间")
        selected = np.float32(candidates[candidate - 1]["corners"])
        selected, geometry = refine_page_corners(image, selected)
        if geometry["method"] == "candidate":
            selected = None
            geometry["fallback"] = "original"
    else:
        selected = None
    folder = Path(output_root).resolve() / f"{source.stem}-{uuid.uuid4().hex[:8]}"
    folder.mkdir(parents=True, exist_ok=False)
    overlay = image.copy()
    for c in candidates:
        pts = np.int32(c["corners"])
        cv.polylines(overlay, [pts], True, (0, 220, 0), 3)
        cv.putText(overlay, f'{c["id"]}: {c["score"]:.2f}', tuple(pts[0]), cv.FONT_HERSHEY_SIMPLEX, 0.8, (0, 220, 0), 2)
    if manual or geometry["method"] == "edge_refit":
        cv.polylines(overlay, [selected.astype(np.int32)], True, (0, 180, 255), 3)
    write_image(folder / "detection.jpg", overlay)
    warnings = []
    if not manual:
        warnings.append("自动检测仅按几何和画面特征评分，请核对 detection.jpg；不保证找到的是 PPT。")
        if candidates and (candidates[candidate - 1]["score"] < 0.58 or (len(candidates) > 1 and candidates[0]["score"] - candidates[1]["score"] < 0.08)):
            warnings.append("候选较弱或有多个相近区域，建议打开 --review 手动确认四角。")
    if aspect == "auto":
        warnings.append("auto 使用拍摄边长估算比例；侧拍可能仍有拉伸，知道原课件比例时请选择 4:3 或 16:9。")
    if geometry["partial"]:
        warnings.append("页面部分超出拍摄范围；按可见边缘校正，未拍到的区域留白，无法恢复内容。")
    if geometry.get("fallback") == "original":
        warnings.append("页面边界证据不足，已保留完整原图，避免误裁暗部；可手动确认四角后再拉正。")
    result = {"source": str(source), "output": str(folder), "status": "needs_review" if selected is not None and not manual else "manual" if manual else "not_found", "candidates": candidates, "corners": selected.tolist() if selected is not None else None, "geometry": geometry, "aspect": aspect, "warnings": warnings}
    if selected is not None:
        page = rectify(image, selected, aspect, allow_partial=geometry["partial"])
        if flip:
            page = cv.flip(page, 1)
        if rotate:
            page = np.ascontiguousarray(np.rot90(page, -rotate // 90))
        enhanced = enhance_color(page)
        gray = cv.cvtColor(enhanced, cv.COLOR_BGR2GRAY)
        block = min(31, min(gray.shape) // 2 * 2 - 1)
        text = cv.adaptiveThreshold(gray, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, max(3, block), 9)
        write_image(folder / "rectified.png", page)
        write_image(folder / "enhanced.png", enhanced)
        write_image(folder / "text.png", text)
        result.update(size=[page.shape[1], page.shape[0]], flip=flip, rotate=rotate,
                      regions=[])
    else:
        # Detection failure must not hide a successfully received photo. Keep
        # this distinct from rectified/enhanced output: no crop was inferred.
        write_image(folder / "original.png", image)
        result.update(preview='original', size=[image.shape[1], image.shape[0]], regions=[])
        warnings.append("边界未确认；当前显示完整原图，未自动裁切，可直接手动画框。" if geometry.get("fallback") else
                        "未检测到完整四边形；当前显示完整原图，未自动拉正，可直接手动画框。")
    (folder / "result.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    return result


def parse_corners(value):
    try:
        return order_corners([list(map(float, pair.split(","))) for pair in value.split(";")]).tolist()
    except ValueError as error:
        raise argparse.ArgumentTypeError(str(error)) from error


def main():
    parser = argparse.ArgumentParser(description="提取课堂照片里的 PPT 页面：四角透视校正、彩色增强、文字黑白版。")
    parser.add_argument("input", type=Path, help="单张照片或照片目录（只处理目录顶层）")
    parser.add_argument("--output", type=Path, default=ROOT / "received/scanned")
    parser.add_argument("--aspect", default="auto", help="auto / 4:3 / 16:9 / 自定义宽:高")
    parser.add_argument("--candidate", type=int, default=1, help="选择 detection.jpg 中的候选编号")
    parser.add_argument("--corners", type=parse_corners, help='原图四角像素坐标："x,y;x,y;x,y;x,y"')
    parser.add_argument("--flip", action="store_true", help="输出左右翻转，修正镜像照片")
    parser.add_argument("--rotate", type=int, choices=(0, 90, 180, 270), default=0, help="输出顺时针旋转")
    parser.add_argument("--review", action="store_true", help="浏览器中手动选四角、调整比例并预览（单张照片）")
    args = parser.parse_args()
    if args.input.is_dir() and (args.review or args.corners):
        parser.error("--review 和 --corners 只用于单张照片")
    try:
        if args.review:
            from scan_review import serve_review
            serve_review(args.input.resolve(), args.output.resolve(), args.aspect)
            return 0
        sources = sorted(p for p in args.input.iterdir() if p.suffix.lower() in EXTENSIONS and p.is_file()) if args.input.is_dir() else [args.input]
        if not sources:
            raise ValueError("目录中没有可处理的照片")
        failed = False
        for source in sources:
            try:
                result = scan_file(source, args.output, corners=args.corners, candidate=args.candidate, aspect=args.aspect, flip=args.flip, rotate=args.rotate)
                print(json.dumps(result, ensure_ascii=False), flush=True)
                failed |= result["status"] == "not_found" and result.get('preview') != 'original'
            except (ValueError, OSError, cv.error) as error:
                print(f"{source}: {error}", file=sys.stderr)
                failed = True
        return int(failed)
    except (ValueError, OSError, cv.error) as error:
        print(error, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
