import argparse
import base64
import json
import os
import pathlib
import sys
import time
import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

HERE = pathlib.Path(__file__).resolve().parent
DEFAULT_TEMPLATES = HERE / "mb-templates.npz"
CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
LOWER_XHEIGHT_LIKE = set("ckmopsuvwxz")


def _find_exact_font() -> pathlib.Path:
    candidates = []
    try:
        import matplotlib
        candidates.append(pathlib.Path(matplotlib.__file__).resolve().parent / "mpl-data/fonts/ttf/DejaVuSans-Bold.ttf")
    except Exception:
        pass
    candidates.extend([
        HERE / "DejaVuSans-Bold.ttf",
        pathlib.Path("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"),
        pathlib.Path("/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf"),
        pathlib.Path("/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"),
        pathlib.Path(r"C:\Windows\Fonts\verdanab.ttf"),
        pathlib.Path(r"C:\Windows\Fonts\tahomabd.ttf"),
        pathlib.Path(r"C:\Windows\Fonts\arialbd.ttf"),
    ])
    for p in candidates:
        if p.exists():
            return p
    for root in (pathlib.Path("/usr/share/fonts"), pathlib.Path(r"C:\Windows\Fonts")):
        if root.exists():
            for hit in root.rglob("*DejaVuSans-Bold*.ttf"):
                return hit
    raise RuntimeError("DejaVuSans-Bold.ttf not found to build MB Bank template atlas")


def _norm_patch(mask: np.ndarray, size: int = 32) -> np.ndarray:
    h, w = mask.shape
    scale = (size - 4) / max(1, h, w)
    nw = max(1, int(round(w * scale)))
    nh = max(1, int(round(h * scale)))
    resized = cv2.resize(mask, (nw, nh), interpolation=cv2.INTER_AREA)
    canvas = np.zeros((size, size), dtype=np.uint8)
    ox = (size - nw) // 2
    oy = (size - nh) // 2
    canvas[oy : oy + nh, ox : ox + nw] = resized
    return (canvas > 90).astype(np.float32)


def _extract_features(patch: np.ndarray) -> np.ndarray:
    blur = cv2.GaussianBlur(patch, (3, 3), 0.7)
    vec = np.concatenate([(patch.flatten() - 0.35), blur.flatten() * 0.90]).astype(np.float32)
    norm = float(np.linalg.norm(vec))
    return (vec / norm) if norm > 1e-6 else vec


def _hole_count(mask: np.ndarray) -> int:
    padded = cv2.copyMakeBorder(mask, 2, 2, 2, 2, cv2.BORDER_CONSTANT, value=0)
    _, hier = cv2.findContours(padded, cv2.RETR_CCOMP, cv2.CHAIN_APPROX_SIMPLE)
    if hier is None:
        return 0
    return sum(1 for row in hier[0] if row[3] != -1)


def build_template_atlas(out_path: pathlib.Path = DEFAULT_TEMPLATES) -> dict:
    fpath = _find_exact_font()
    font = ImageFont.truetype(str(fpath), 28)
    feats, chars, holes = [], [], []
    for ch in CHARS:
        im = Image.new("L", (56, 56), 0)
        ImageDraw.Draw(im).text((13, 10), ch, fill=255, font=font)
        arr = np.array(im)
        for ang in (-16, -12, -8, -4, 0, 4, 8, 12, 16):
            rot_m = cv2.getRotationMatrix2D((28, 28), ang, 1.0)
            rot = cv2.warpAffine(arr, rot_m, (56, 56), flags=cv2.INTER_LINEAR, borderValue=0)
            ys, xs = np.where(rot > 100)
            if len(ys) == 0:
                continue
            crop = (rot[ys.min() : ys.max() + 1, xs.min() : xs.max() + 1] > 100).astype(np.uint8) * 255
            feats.append(_extract_features(_norm_patch(crop, 32)))
            chars.append(ch)
            holes.append(_hole_count(crop))
    mat = np.vstack(feats).astype(np.float32)
    chars_arr = np.array(chars)
    holes_arr = np.array(holes, dtype=np.int16)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(out_path, feats=mat, chars=chars_arr, holes=holes_arr)
    return {"feats": mat, "chars": chars_arr, "holes": holes_arr}


def load_atlas(path: pathlib.Path = DEFAULT_TEMPLATES) -> dict:
    if path.exists():
        data = np.load(path, allow_pickle=False)
        return {
            "feats": data["feats"].astype(np.float32),
            "chars": data["chars"],
            "holes": data["holes"].astype(np.int16),
        }
    return build_template_atlas(path)


def _isolate_glyph_mask(img_bgr: np.ndarray) -> np.ndarray:
    inner = img_bgr[1:-1, 1:-1] if (img_bgr.shape[0] > 4 and img_bgr.shape[1] > 4) else img_bgr
    gray = cv2.cvtColor(inner, cv2.COLOR_BGR2GRAY)
    b, g, r = cv2.split(inner)
    chroma = np.maximum(np.maximum(b, g), r).astype(np.int16) - np.minimum(np.minimum(b, g), r).astype(np.int16)
    mask = ((gray < 48) & (chroma < 35)).astype(np.uint8) * 255

    if (mask > 0).sum() > 2600:
        h_k = cv2.getStructuringElement(cv2.MORPH_RECT, (28, 1))
        v_k = cv2.getStructuringElement(cv2.MORPH_RECT, (1, 22))
        mask = cv2.subtract(
            mask,
            cv2.bitwise_or(cv2.morphologyEx(mask, cv2.MORPH_OPEN, h_k), cv2.morphologyEx(mask, cv2.MORPH_OPEN, v_k)),
        )
    return mask


def _best_flip_symmetry(crop: np.ndarray) -> float:
    p = (_norm_patch(crop, 32) > 0.5).astype(np.float32)
    best = 0.0
    for ang in (-16, -12, -8, -4, 0, 4, 8, 12, 16):
        M = cv2.getRotationMatrix2D((16, 16), ang, 1.0)
        rot = cv2.warpAffine(p, M, (32, 32)) > 0.5
        inter = float((rot & rot[:, ::-1]).sum())
        union = float((rot | rot[:, ::-1]).sum())
        if union > 0:
            best = max(best, inter / union)
    return best


def _score_crop(crop: np.ndarray, cap_h: int, atlas: dict, apply_symmetry: bool = True) -> list:
    fv = _extract_features(_norm_patch(crop, 32))
    sims = atlas["feats"] @ fv
    chars = atlas["chars"]
    holes = atlas["holes"]
    hc = _hole_count(crop)
    tall = crop.shape[0] >= max(18, int(round(cap_h * 0.82)))

    scores = {}
    for idx, sim in enumerate(sims):
        c = str(chars[idx])
        sc = float(sim)
        dh = abs(int(holes[idx]) - hc)
        if dh == 0:
            sc += 0.08
        else:
            sc -= 0.06 * dh
        if c.lower() in LOWER_XHEIGHT_LIKE:
            sc += 0.055 if (tall and c.isupper()) or (not tall and c.islower()) else -0.045
        if sc > scores.get(c, -9.0):
            scores[c] = sc

    if apply_symmetry and hc == 1:
        top3 = sorted(scores.items(), key=lambda kv: -kv[1])[:3]
        top_keys = [k for k, _ in top3]
        if "D" in top_keys and ("O" in top_keys or "0" in top_keys):
            sym = _best_flip_symmetry(crop)
            if sym < 0.73:
                scores["D"] += 0.08
            elif sym > 0.78:
                scores["O"] = scores.get("O", 0.0) + 0.04

    return sorted(scores.items(), key=lambda kv: -kv[1])


def _viterbi_split_piece(psub: np.ndarray, k: int, cap_h: int, atlas: dict) -> list:
    h, w = psub.shape
    ys_a = np.arange(h, dtype=np.float32) - (h / 2.0)
    cols = np.arange(w)[None, :]
    col_ink = (psub > 0).sum(axis=0).astype(np.float32)

    if k == 2:
        best = (-1e9, None)
        lo, hi = max(13, int(w * 0.34)), min(w - 13, int(w * 0.66))
        cands = sorted(range(lo, hi + 1), key=lambda c: col_ink[c] + 0.15 * abs(c - w / 2.0))[:7]
        for c1 in cands:
            for sl in (-0.16, 0.0, 0.16):
                xs_l = np.rint(c1 + sl * ys_a).astype(np.int32)[:, None]
                m1 = np.where(cols < xs_l, psub, 0)
                m2 = np.where(cols >= xs_l, psub, 0)
                y1, x1 = np.where(m1 > 0)
                y2, x2 = np.where(m2 > 0)
                if len(y1) < 15 or len(y2) < 15:
                    continue
                cr1 = m1[y1.min() : y1.max() + 1, x1.min() : x1.max() + 1]
                cr2 = m2[y2.min() : y2.max() + 1, x2.min() : x2.max() + 1]
                r1 = _score_crop(cr1, cap_h, atlas, apply_symmetry=False)[0]
                r2 = _score_crop(cr2, cap_h, atlas, apply_symmetry=False)[0]
                sc = r1[1] + r2[1] - 0.015 * abs(c1 - w / 2.0)
                if sc > best[0]:
                    best = (sc, [(int(x1.min()), cr1), (c1 + int(x2.min()), cr2)])
        if best[1]:
            return best[1]

    if k == 3:
        best = (-1e9, None)
        c1_lo, c1_hi = max(16, int(w * 0.25)), min(w - 28, int(w * 0.48))
        c2_lo, c2_hi = max(c1_lo + 16, int(w * 0.55)), min(w - 14, int(w * 0.80))
        cands1 = sorted(range(c1_lo, c1_hi + 1), key=lambda c: col_ink[c] + 0.16 * abs(c - w / 3.0))[:6]
        cands2 = sorted(range(c2_lo, c2_hi + 1), key=lambda c: col_ink[c] + 0.16 * abs(c - 2.0 * w / 3.0))[:6]
        for c1 in cands1:
            for c2 in cands2:
                if c2 - c1 < 15:
                    continue
                for sl1 in (-0.15, 0.0, 0.15):
                    b1 = np.rint(c1 + sl1 * ys_a).astype(np.int32)[:, None]
                    for sl2 in (-0.15, 0.0, 0.15):
                        b2 = np.rint(c2 + sl2 * ys_a).astype(np.int32)[:, None]
                        parts = [
                            np.where(cols < b1, psub, 0),
                            np.where((cols >= b1) & (cols < b2), psub, 0),
                            np.where(cols >= b2, psub, 0),
                        ]
                        crops = []
                        ok_p = True
                        for pt in parts:
                            py, px2 = np.where(pt > 0)
                            if len(py) < 15:
                                ok_p = False
                                break
                            crops.append((int(px2.min()), pt[py.min() : py.max() + 1, px2.min() : px2.max() + 1]))
                        if not ok_p:
                            continue
                        sc = sum(_score_crop(cr, cap_h, atlas, apply_symmetry=False)[0][1] for _, cr in crops)
                        if sc > best[0]:
                            best = (sc, crops)
        if best[1]:
            return best[1]

    target = max(14.0, w / max(2, k))
    out = []
    cur = 0
    for step in range(k - 1):
        nxt = min(w - 10, int(round((step + 1) * target)))
        part = psub[:, cur:nxt]
        py, px2 = np.where(part > 0)
        if len(py):
            out.append((cur + int(px2.min()), part[py.min() : py.max() + 1, px2.min() : px2.max() + 1]))
        cur = nxt
    tail = psub[:, cur:]
    py, px2 = np.where(tail > 0)
    if len(py):
        out.append((cur + int(px2.min()), tail[py.min() : py.max() + 1, px2.min() : px2.max() + 1]))
    return out


def solve_image_bgr(img_bgr: np.ndarray, atlas: dict, expected_len: int = 6) -> dict:
    t0 = time.perf_counter()
    if img_bgr is None or img_bgr.size == 0:
        return {"ok": False, "error": "INVALID_IMAGE"}
    mask = _isolate_glyph_mask(img_bgr)
    n, _, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=8)
    raw = [stats[i].tolist() for i in range(1, n) if stats[i][4] >= 6]
    raw.sort(key=lambda b: b[0])

    merged = []
    used = set()
    for i, (x, y, w, h, area) in enumerate(raw):
        if i in used:
            continue
        bj = next(
            (j for j, (ox, oy, ow, oh, oa) in enumerate(raw) if j != i and j not in used and min(x + w, ox + ow) - max(x, ox) >= min(w, ow) * 0.45),
            None,
        )
        if bj is not None and min(area, raw[bj][4]) <= 48:
            o = raw[bj]
            used.add(bj)
            nx, ny = min(x, o[0]), min(y, o[1])
            merged.append([nx, ny, max(x + w, o[0] + o[2]) - nx, max(y + h, o[1] + o[3]) - ny])
        elif area >= 15:
            merged.append([x, y, w, h])
    merged.sort(key=lambda b: b[0])

    if not merged:
        return {"ok": False, "error": "NO_GLYPHS"}

    cap_h = max(b[3] for b in merged)
    pieces = []
    for x, y, w, h in merged:
        sub = np.zeros_like(mask[:, x : x + w])
        sub[y : y + h, :] = mask[y : y + h, x : x + w]
        pieces.append((x, w, sub))

    glyph_crops = []
    need_extra = max(0, expected_len - len(pieces))
    for x, w, sub in pieces:
        if w >= 27 and need_extra > 0:
            k = min(need_extra + 1, max(2, round(w / 22.0)))
            splits = _viterbi_split_piece(sub, k, cap_h, atlas)
            for sx, cr in splits:
                glyph_crops.append((x + sx, cr))
            need_extra = max(0, need_extra - (len(splits) - 1))
        else:
            py, px2 = np.where(sub > 0)
            if len(py):
                glyph_crops.append((x + int(px2.min()), sub[py.min() : py.max() + 1, px2.min() : px2.max() + 1]))

    glyph_crops.sort(key=lambda item: item[0])
    if len(glyph_crops) > expected_len:
        glyph_crops = sorted(
            sorted(glyph_crops, key=lambda item: -(item[1] > 0).sum())[:expected_len],
            key=lambda item: item[0],
        )

    chars_out = []
    confs_out = []
    for _, cr in glyph_crops:
        ranked = _score_crop(cr, cap_h, atlas)
        best_ch, best_sc = ranked[0]
        second_sc = ranked[1][1] if len(ranked) > 1 else 0.0
        chars_out.append(best_ch)
        confs_out.append(round(max(0.0, min(1.0, (best_sc - second_sc) * 3.0 + 0.55)), 3))

    text = "".join(chars_out)
    avg_conf = round(sum(confs_out) / len(confs_out), 3) if confs_out else 0.0
    ms = round((time.perf_counter() - t0) * 1000.0, 2)
    return {
        "ok": len(text) == expected_len,
        "text": text,
        "confidence": avg_conf,
        "charConfs": confs_out,
        "segments": len(glyph_crops),
        "ms": ms,
    }


def solve_base64(b64_str: str, atlas: dict) -> dict:
    if "," in b64_str:
        b64_str = b64_str.split(",", 1)[1]
    raw = base64.b64decode(b64_str)
    arr = np.frombuffer(raw, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    return solve_image_bgr(img, atlas)


def main():
    parser = argparse.ArgumentParser(description="MB Bank OpenCV+NumPy Captcha Vision Solver")
    parser.add_argument("--stdio", action="store_true")
    parser.add_argument("--build-templates", action="store_true")
    parser.add_argument("--templates", default=str(DEFAULT_TEMPLATES))
    parser.add_argument("files", nargs="*")
    args = parser.parse_args()

    t_path = pathlib.Path(args.templates)
    if args.build_templates:
        atlas = build_template_atlas(t_path)
        print(json.dumps({"ok": True, "templates": int(len(atlas["chars"])), "path": str(t_path)}))
        if not args.files and not args.stdio:
            return

    atlas = load_atlas(t_path)

    if args.stdio:
        sys.stdout.write(json.dumps({"ready": True, "templates": int(len(atlas["chars"]))}) + "\n")
        sys.stdout.flush()
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            req_id = None
            try:
                msg = json.loads(line)
                req_id = msg.get("id")
                res = solve_base64(msg.get("imageBase64", ""), atlas)
                res["id"] = req_id
                sys.stdout.write(json.dumps(res) + "\n")
            except Exception as exc:
                sys.stdout.write(json.dumps({"id": req_id, "ok": False, "error": str(exc)}) + "\n")
            sys.stdout.flush()
        return

    for f in args.files:
        res = solve_image_bgr(cv2.imread(f), atlas)
        res["file"] = os.path.basename(f)
        print(json.dumps(res))


if __name__ == "__main__":
    main()
