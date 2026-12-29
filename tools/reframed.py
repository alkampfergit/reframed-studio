#!/usr/bin/env python3
"""Quick manipulation of Reframed (.frm) recordings.

Subcommands:
  info      <frm>                      print tracks, size, fps, duration, trim
  extract   <frm> [-o OUT]             copy screen/webcam/mic tracks out of the package
  blur-bg   <frm|webcam.mp4> [opts]    blur the webcam background, keep the person sharp
  normalize-audio <frm|audio> [opts]   two-pass EBU R128 loudness normalization (YouTube: -14 LUFS)
  compose   <frm> [opts]               screen + webcam overlay + mic -> one MP4
  join      <frm> <frm>... -o NEW.frm  join the raw tracks of several recordings into one new recording

Requires: ffmpeg/ffprobe on PATH. blur-bg also needs: python3 -m venv tools/.venv && tools/.venv/bin/pip install -r tools/requirements.txt
"""
import argparse, json, math, shutil, subprocess, sys, tempfile
from pathlib import Path

TRACKS = ("screen.mp4", "webcam.mp4", "mic-audio.m4a")


def run(cmd):
    print("+", " ".join(map(str, cmd)), file=sys.stderr)
    subprocess.run(cmd, check=True)


def probe(path):
    out = subprocess.check_output(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
         "stream=width,height,avg_frame_rate:format=duration", "-of", "json", str(path)])
    j = json.loads(out)
    s = j["streams"][0]
    return s["width"], s["height"], s["avg_frame_rate"], float(j["format"]["duration"])


def load_project(frm):
    return json.loads((Path(frm) / "project.json").read_text())


def cmd_info(a):
    frm = Path(a.frm)
    p = load_project(frm)
    e = p["editorState"]
    print(f"name: {p['name']}  fps: {p['fps']}  screen: {p['screenSize']}  webcam: {p['webcamSize']}")
    print(f"trim: {e['trimStartSeconds']:.2f} -> {e['trimEndSeconds']:.2f}  camera layout: {e['cameraLayout']}")
    total = sum(f.stat().st_size for f in frm.rglob("*") if f.is_file())
    print(f"total size: {total/1e6:.1f} MB")
    for t in TRACKS:
        f = frm / t
        if f.exists():
            print(f"{t}: {f.stat().st_size/1e6:.1f} MB")


def cmd_extract(a):
    frm = Path(a.frm)
    out = Path(a.output) if a.output else frm.parent / "extracted" / frm.stem
    out.mkdir(parents=True, exist_ok=True)
    for t in TRACKS:
        if (frm / t).exists():
            shutil.copy2(frm / t, out / t)
            print("copied", out / t)


# MediaPipe's selfie segmentation model (landscape, 256x144), Apache License 2.0
SEGMENTER = Path(__file__).resolve().parent / "models" / "selfie_segmentation_landscape.tflite"


def cmd_blur_bg(a):
    import queue, threading, time
    import cv2, numpy as np, mediapipe as mp

    src = Path(a.input)
    if src.is_dir():
        src = src / "webcam.mp4"
    dst = Path(a.output) if a.output else src.with_name(src.stem + "_blurred" + src.suffix)
    w, h, fps, dur = probe(src)
    fn, fd = fps.split("/")
    total = max(1, dur * float(fn) / float(fd))
    if a.encoder == "videotoolbox":  # Apple Silicon hardware encoder
        enc = ["-c:v", "h264_videotoolbox", "-b:v", a.bitrate, "-allow_sw", "1"]
    else:
        enc = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "18"]
    ff = subprocess.Popen(
        ["ffmpeg", "-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{w}x{h}",
         "-r", fps, "-i", "-", "-i", str(src), "-map", "0:v", "-map", "1:a?",
         *enc, "-pix_fmt", "yuv420p", "-c:a", "copy", "-shortest", str(dst)],
        stdin=subprocess.PIPE)

    # decode and encode-feed run in their own threads (cv2/pipe IO release the GIL)
    rq, wq = queue.Queue(maxsize=32), queue.Queue(maxsize=32)

    def reader():
        cap = cv2.VideoCapture(str(src))
        while True:
            ok, frame = cap.read()
            rq.put(frame if ok else None)
            if not ok:
                break

    def writer():
        while True:
            buf = wq.get()
            if buf is None:
                break
            ff.stdin.write(buf)

    tr = threading.Thread(target=reader, daemon=True)
    tw = threading.Thread(target=writer, daemon=True)
    tr.start(); tw.start()

    vision = mp.tasks.vision
    seg = vision.ImageSegmenter.create_from_options(vision.ImageSegmenterOptions(
        base_options=mp.tasks.BaseOptions(model_asset_path=str(SEGMENTER)), output_confidence_masks=True))
    # The model works at 256x144 internally, so segment a small frame; blur a small frame too
    # (blurring at 1/4 size then upscaling is visually the same as a 4x larger kernel, far cheaper).
    sw, sh = max(2, int(w * a.seg_scale)), max(2, int(h * a.seg_scale))
    bw, bh = max(2, int(w * a.blur_scale)), max(2, int(h * a.blur_scale))
    k = max(3, int(a.strength * a.blur_scale)) | 1  # kernel must be odd
    fk = max(3, int(15 * a.seg_scale)) | 1          # mask feather
    prev = None
    n, t0 = 0, time.time()
    while True:
        frame = rq.get()
        if frame is None:
            break
        small = cv2.cvtColor(cv2.resize(frame, (sw, sh), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2RGB)
        found = seg.segment(mp.Image(image_format=mp.ImageFormat.SRGB, data=small))
        mask = np.array(found.confidence_masks[0].numpy_view(), dtype=np.float32).reshape(sh, sw)  # 1 = person
        if prev is not None:  # temporal smoothing to reduce edge flicker
            mask = cv2.addWeighted(prev, a.smooth, mask, 1 - a.smooth, 0)
        prev = mask
        m = np.clip((mask - a.threshold) / max(1e-3, 1 - a.threshold), 0, 1)
        m = cv2.GaussianBlur(m, (fk, fk), 0)  # feather edge
        m = cv2.resize(m, (w, h), interpolation=cv2.INTER_LINEAR)
        bg = cv2.GaussianBlur(cv2.resize(frame, (bw, bh), interpolation=cv2.INTER_AREA), (k, k), 0)
        bg = cv2.resize(bg, (w, h), interpolation=cv2.INTER_LINEAR)
        out = cv2.blendLinear(frame, bg, m, 1.0 - m)
        wq.put(out.tobytes())
        n += 1
        if n % 150 == 0:
            print(f"{n} frames ({n / (time.time() - t0):.1f} fps)", file=sys.stderr, flush=True)
            print(f"PROGRESS {min(100.0, n / total * 100):.1f}", file=sys.stderr, flush=True)
    wq.put(None)
    tw.join()
    ff.stdin.close()
    rc = ff.wait()
    dt = time.time() - t0
    print(f"wrote {dst}: {n} frames in {dt:.1f}s ({n / max(dt, 1e-6):.1f} fps), ffmpeg exit {rc}", file=sys.stderr)
    if rc:
        sys.exit(rc)


def both_sides(path):
    """Filter that puts the voice on both sides when a stereo track has sound on one side only, else ''.

    A mono microphone on the first input of an audio interface is recorded as stereo with a silent right side."""
    import re
    r = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", str(path), "-map", "0:a:0", "-af",
                        "astats=measure_overall=none:measure_perchannel=Peak_level", "-f", "null", "-"],
                       capture_output=True, text=True, check=True)
    peaks = [float(v) for v in re.findall(r"Peak level dB: (\S+)", r.stderr)]
    if len(peaks) != 2:
        return ""
    loud = 0 if peaks[0] >= peaks[1] else 1
    if peaks[1 - loud] > -60 or not peaks[loud] - peaks[1 - loud] > 30:
        return ""  # both sides have sound, or both are silent
    print(f"{Path(path).name}: sound only on the {('left', 'right')[loud]} side, using it on both", file=sys.stderr)
    return f"pan=stereo|c0=c{loud}|c1=c{loud}"


def cmd_preview_audio(a):
    fill = both_sides(a.input)
    run(["ffmpeg", "-y", "-v", "error", "-i", a.input, "-vn", *(["-af", fill] if fill else []), "-c:a", "aac", "-b:a", "256k", a.output])


def _loudnorm_json(stderr):
    """Extract the JSON block printed by ffmpeg's loudnorm print_format=json."""
    i = stderr.rfind("{")
    j = stderr.rfind("}")
    return json.loads(stderr[i:j + 1])


def cmd_normalize_audio(a):
    src = Path(a.input)
    if src.is_dir():
        src = src / "mic-audio.m4a"
    dst = Path(a.output) if a.output else src.with_name(src.stem + "_normalized.m4a")
    target = f"I={a.lufs}:TP={a.true_peak}:LRA={a.lra}"
    fill = "" if a.keep_channels else both_sides(src)
    fill += "," if fill else ""  # before measuring: the same voice on two sides is 3 LU louder than on one
    # pass 1: measure
    cmd = ["ffmpeg", "-hide_banner", "-nostats", "-i", str(src), "-af",
           f"{fill}loudnorm={target}:print_format=json", "-f", "null", "-"]
    print("+", " ".join(cmd), file=sys.stderr)
    m = _loudnorm_json(subprocess.run(cmd, capture_output=True, text=True, check=True).stderr)
    print(f"measured: {m['input_i']} LUFS, TP {m['input_tp']} dB, LRA {m['input_lra']}", file=sys.stderr)
    if a.measure_only:
        print(json.dumps(m, indent=2))
        return
    # pass 2: apply with measured values (linear = no dynamic compression when possible)
    af = (f"{fill}loudnorm={target}:measured_I={m['input_i']}:measured_TP={m['input_tp']}:"
          f"measured_LRA={m['input_lra']}:measured_thresh={m['input_thresh']}:"
          f"offset={m['target_offset']}:linear=true:print_format=summary")
    run(["ffmpeg", "-y", "-hide_banner", "-i", str(src), "-af", af, "-ar", "48000",
         "-c:a", "aac", "-b:a", "192k", str(dst)])
    print(f"wrote {dst}", file=sys.stderr)


def run_progress(cmd, total_seconds, lo=0.0, hi=100.0):
    """Run ffmpeg with -progress and print 'PROGRESS <percent>' lines (parsed by the web app), scaled to lo..hi."""
    print("+", " ".join(map(str, cmd)), file=sys.stderr, flush=True)
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, text=True)
    last = -1.0
    for line in proc.stdout:
        if line.startswith("out_time_us="):
            try:
                pct = min(100.0, int(line.split("=")[1]) / 1e4 / max(total_seconds, 1e-6))
            except ValueError:
                continue
            if pct - last >= 0.5:
                last = pct
                print(f"PROGRESS {lo + pct * (hi - lo) / 100:.1f}", file=sys.stderr, flush=True)
    if proc.wait():
        sys.exit(proc.returncode)
    print(f"PROGRESS {hi:.1f}", file=sys.stderr, flush=True)


def make_mask(w, h, r):
    """Write a grayscale PNG: white rounded rectangle (corner radius r px; r = w/2 on a square = circle)."""
    import tempfile
    path = Path(tempfile.mkstemp(suffix=".png", prefix="reframed-mask-")[1])
    expr = (f"255*clip({r}-hypot(max(abs(X+0.5-{w / 2})-({w / 2}-{r}),0),"
            f"max(abs(Y+0.5-{h / 2})-({h / 2}-{r}),0))+0.5,0,1)")
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", f"color=black:s={w}x{h},format=gray,geq=lum='{expr}'",
                    "-frames:v", "1", str(path)], check=True)
    return path


def encoder_args(a):
    hevc = a.codec == "hevc"
    if a.encoder == "x264":  # software
        return ["-c:v", "libx265" if hevc else "libx264", "-preset", "veryfast",
                "-crf", {"high": "18", "medium": "22", "low": "26"}[a.quality]] + (["-tag:v", "hvc1"] if hevc else [])
    # Apple hardware encoder at constant quality (Apple Silicon only): a still picture then costs almost nothing.
    # 70 matches the software encoder's "high" (CRF 18) on camera footage.
    return ["-c:v", "hevc_videotoolbox" if hevc else "h264_videotoolbox", "-q:v", {"high": "70", "medium": "60", "low": "50"}[a.quality],
            "-allow_sw", "1"] + (["-tag:v", "hvc1"] if hevc else [])


def keep_segments(ts, te, cuts):
    """Complement of the cut ranges inside [ts, te], as (start, end) relative to ts."""
    segs, cur = [], ts
    for cs, ce in sorted(cuts):
        cs, ce = max(cs, ts), min(ce, te)
        if ce <= cs:
            continue
        if cs - cur > 0.02:
            segs.append((cur - ts, cs - ts))
        cur = max(cur, ce)
    if te - cur > 0.02:
        segs.append((cur - ts, te - ts))
    return segs


FONT_FILES = ["/System/Library/Fonts/Helvetica.ttc", "/System/Library/Fonts/HelveticaNeue.ttc",
              "/Library/Fonts/Arial.ttf", "/System/Library/Fonts/Supplemental/Arial Bold.ttf"]


def _rgba(color, alpha=255):
    c = str(color).lstrip("#")
    return (int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16), alpha)


def render_annotations(items, W, H, path):
    """Draw rectangles / arrows / text (coordinates are fractions of the screen, line widths in screen pixels)
    into a transparent PNG of the screen size. Same geometry as the editor preview (Annotations.jsx)."""
    try:
        from PIL import Image, ImageDraw, ImageFont
    except ImportError:
        sys.exit("annotations need Pillow: tools/.venv/bin/pip install -r tools/requirements.txt")
    S = 2  # supersampling for anti-aliased edges
    img = Image.new("RGBA", (W * S, H * S), (0, 0, 0, 0))
    for it in items:
        layer = Image.new("RGBA", img.size, (0, 0, 0, 0))
        d = ImageDraw.Draw(layer)
        col, lw = _rgba(it.get("color", "#ef4444")), max(1, round(float(it.get("lw", 4)) * S))
        kind = it.get("type")
        if kind == "rect":
            x0, y0 = it["x"] * W * S, it["y"] * H * S
            x1, y1 = x0 + it["w"] * W * S, y0 + it["h"] * H * S
            if it.get("fill"):
                d.rectangle([x0, y0, x1, y1], fill=_rgba(it.get("color", "#ef4444"), 46))
            d.rectangle([x0, y0, x1, y1], outline=col, width=lw)
        elif kind == "arrow":
            x1, y1, x2, y2 = it["x1"] * W * S, it["y1"] * H * S, it["x2"] * W * S, it["y2"] * H * S
            ln = max(math.hypot(x2 - x1, y2 - y1), 1e-6)
            ux, uy = (x2 - x1) / ln, (y2 - y1) / ln
            hl, hw = (lw / S * 4 + 14) * S, (lw / S * 3 + 10) * S
            hl = min(hl, ln)
            bx, by = x2 - ux * hl, y2 - uy * hl
            d.line([x1, y1, bx, by], fill=col, width=lw)
            d.ellipse([x1 - lw / 2, y1 - lw / 2, x1 + lw / 2, y1 + lw / 2], fill=col)
            d.polygon([(x2, y2), (bx - uy * hw / 2, by + ux * hw / 2), (bx + uy * hw / 2, by - ux * hw / 2)], fill=col)
        elif kind == "text":
            size = float(it.get("size", 0.05)) * H * S
            font = None
            for f in FONT_FILES:
                try:
                    font = ImageFont.truetype(f, int(size), index=1) if f.endswith(".ttc") else ImageFont.truetype(f, int(size))
                    break
                except OSError:
                    continue
            font = font or ImageFont.load_default()
            lines = str(it.get("text", "")).split("\n")
            asc, desc = font.getmetrics()
            lh, pad = size * 1.2, size * 0.3
            tw = max(d.textlength(l, font=font) for l in lines)
            x0, y0 = it["x"] * W * S, it["y"] * H * S
            r, g_, b, _ = col
            if it.get("bg", True):
                light = (0.299 * r + 0.587 * g_ + 0.114 * b) > 140
                d.rounded_rectangle([x0, y0, x0 + tw + 2 * pad, y0 + lh * len(lines) + 2 * pad], radius=size * 0.25,
                                    fill=(0, 0, 0, 153) if light else (255, 255, 255, 217))
            for i, l in enumerate(lines):
                d.text((x0 + pad, y0 + pad + i * lh + (lh - (asc + desc)) / 2), l, font=font, fill=col, anchor="la")
        img = Image.alpha_composite(img, layer)
    img.resize((W, H), Image.LANCZOS).save(path)


def merge_ranges(rs):
    out = []
    for s, e in sorted(rs):
        if out and s <= out[-1][1] + 0.01:
            out[-1][1] = max(out[-1][1], e)
        else:
            out.append([s, e])
    return [tuple(r) for r in out]


def subtract_cuts(s, e, cuts):
    """[s, e] minus the cut ranges (all on the same clock) -> list of (start, end) pieces longer than 20 ms."""
    out, cur = [], s
    for cs, ce in sorted(cuts):
        cs, ce = max(cs, s), min(ce, e)
        if ce <= cs:
            continue
        if cs - cur > 0.02:
            out.append((cur, cs))
        cur = max(cur, ce)
    if e - cur > 0.02:
        out.append((cur, e))
    return out


def plan_pieces(length, cuts, fulls, fade):
    """Split [0, length] into pieces (start, end, mode, window_start, window_len) with mode in
    pip / grow / hold / shrink, dropping the cut parts. All times are relative to the trim start."""
    modes = []  # (start, end, mode, wstart, wlen)
    cur = 0.0
    for fs, fe in merge_ranges([(max(a, 0.0), min(b, length)) for a, b in fulls if b > a]):
        if fe - fs < 0.02:
            continue
        d = min(max(fade, 0.0), (fe - fs) / 2)
        if fs - cur > 0.0:
            modes.append((cur, fs, "pip", 0.0, 0.0))
        if d >= 0.02:
            modes += [(fs, fs + d, "grow", fs, d), (fs + d, fe - d, "hold", 0.0, 0.0), (fe - d, fe, "shrink", fe - d, d)]
        else:
            modes.append((fs, fe, "hold", 0.0, 0.0))
        cur = fe
    if length - cur > 0.0:
        modes.append((cur, length, "pip", 0.0, 0.0))
    pieces = []
    for s, e, m, ws_, wl in modes:
        if e - s < 0.001:
            continue
        for a, b in subtract_cuts(s, e, cuts):
            pieces.append((a, b, m, ws_, wl))
    return pieces


def cmd_compose(a):
    import time
    frm = Path(a.frm)
    p = load_project(frm)
    if not a.webcam and not (frm / "webcam.mp4").exists():
        a.no_webcam = True  # recorded without a camera
    e = p["editorState"]
    sw, sh = p["screenSize"]["width"], p["screenSize"]["height"]
    lay = e["cameraLayout"]
    rx = lay["relativeX"] if a.cam_x is None else a.cam_x
    ry = lay["relativeY"] if a.cam_y is None else a.cam_y
    rw = lay["relativeWidth"] if a.cam_width is None else a.cam_width
    ts, te = e["trimStartSeconds"], e["trimEndSeconds"]
    t = ["-ss", str(ts), "-to", str(te)]
    hw = ["-hwaccel", "videotoolbox"] if a.encoder == "videotoolbox" else []  # hardware decode
    out = Path(a.output) if a.output else frm.parent / f"{frm.stem}-composed.mp4"
    audio = a.audio or frm / "mic-audio.m4a"
    oh = (a.height or sh) // 2 * 2
    ow = int(sw * oh / sh) // 2 * 2
    post = ",".join(([f"scale={ow}:{oh}"] if a.height else []) + ["format=yuv420p"])
    # Drop to the output frame rate first: the hardware encoder (~250 frames/s at 1080p on an M5) is the
    # bottleneck and the screen track is ~69 fps, so every later stage then handles fewer frames.
    pre_fps, pre_zoom = (f"fps={a.fps}" if a.fps else "null"), ""
    # zoom ranges: 'start-end-x-y-w' (seconds; x, y, w = region top-left and width as fractions of the screen, the
    # aspect ratio is the screen's). The screen zooms into the region and back out with a smoothstep transition.
    zooms = [tuple(float(v) for v in z.split("-")) for z in a.zooms.split(",") if z] if a.zooms else []
    zooms = [(zs - ts, ze - ts, zx, zy, zw) for zs, ze, zx, zy, zw in zooms if ze - zs >= 0.05 and ze > ts and zs < te]
    if zooms:
        zfps = a.fps or 60  # zoompan emits one frame per input frame at this rate, so it must match the fps filter
        zt, xt, yt = [], [], []
        for zs, ze, zx, zy, zw in zooms:
            d = max(min(a.zoom_fade, (ze - zs) / 2), 0.02)
            u = f"clip(min((it-{zs:.4f})/{d:.4f},({ze:.4f}-it)/{d:.4f}),0,1)"
            pz = f"({u}*{u}*(3-2*{u}))"
            zt.append(f"(1-{zw:.5f})*{pz}")
            xt.append(f"{zx:.5f}*{pz}")
            yt.append(f"{zy:.5f}*{pz}")
        pre_fps = f"fps={zfps}"
        pre_zoom = (f"format=yuv420p,zoompan=z='1/(1-({'+'.join(zt)}))':x='iw*({'+'.join(xt)})':"
                    f"y='ih*({'+'.join(yt)})':d=1:s={sw}x{sh}:fps={zfps}")
    pre = pre_fps + ("," + pre_zoom if pre_zoom else "")
    # annotations (rectangles / arrows / text) are drawn onto the screen *before* the zoom, so they zoom with it
    anns = []
    if a.annotations:
        data = json.loads(Path(a.annotations).read_text())
        for grp in (data.get("annotations", []) if isinstance(data, dict) else data):
            gs, ge = max(grp["start"] - ts, 0.0), min(grp["end"] - ts, te - ts)
            if ge - gs >= 0.05 and grp.get("items"):
                anns.append((gs, ge, grp["items"]))
    if anns:
        scr_head, scr_tail = "[sv]", pre_zoom or "null"
    else:
        scr_head, scr_tail = "[0:v]", pre
    ann_pngs = []
    mask = None
    inputs = [*hw, *t, "-i", str(frm / "screen.mp4")]

    # plan the timeline: cut parts are dropped, full-screen camera ranges get grow / hold / shrink pieces
    length = te - ts
    cuts = [tuple(float(v) for v in c.split("-")) for c in a.cuts.split(",") if c] if a.cuts else []
    fulls = [tuple(float(v) for v in c.split("-")) for c in a.fulls.split(",") if c] if a.fulls else []
    use_full = bool(fulls) and not a.no_webcam
    pieces = plan_pieces(length, [(max(cs - ts, 0.0), ce - ts) for cs, ce in cuts if ce > ts],
                         [(fs - ts, fe - ts) for fs, fe in fulls] if use_full else [], a.fade)
    if not pieces:
        sys.exit("nothing left to export: the cuts cover the whole recording")
    total = sum(pb - pa for pa, pb, *_ in pieces)
    simple = not cuts and not use_full
    n_pip = sum(1 for p_ in pieces if p_[2] == "pip")
    n_hold = sum(1 for p_ in pieces if p_[2] == "hold")
    n_tr = sum(1 for p_ in pieces if p_[2] in ("grow", "shrink"))
    g = []  # filtergraph statements

    # 1) picture-in-picture -> [vfull]; for full-screen ranges also the geometry of the camera box
    geo = None
    if a.no_webcam:
        inputs += [*t, "-i", str(audio)]
        ai = 1
        g.append(f"{scr_head}{scr_tail}[vfull]")
    else:
        cam = frm / (a.webcam or "webcam.mp4")
        if not cam.exists():  # allow a processed webcam next to the package
            cam = Path(a.webcam)
        cw = int(sw * rw) // 2 * 2
        x, y = int(sw * rx), int(sh * ry)
        circle = a.cam_shape == "circle"
        ws, hs = p["webcamSize"]["width"], p["webcamSize"]["height"]
        chh = cw if circle else int(cw * hs / ws) // 2 * 2
        radius = cw / 2 if circle else min(max(a.cam_radius, 0) * cw, cw / 2, chh / 2)
        chain = ""
        zoom = max(a.cam_zoom, 1)
        kw0, kh0, cx0, cy0 = ws, hs, 0, 0
        if circle or zoom > 1:  # crop: zoom + focus point choose which part of the camera frame is shown
            kw0 = int((min(ws, hs) if circle else ws) / zoom) // 2 * 2
            kh0 = int((min(ws, hs) if circle else hs) / zoom) // 2 * 2
            cx0 = int(min(max(a.cam_fx * ws - kw0 / 2, 0), ws - kw0))
            cy0 = int(min(max(a.cam_fy * hs - kh0 / 2, 0), hs - kh0))
            chain = f"crop={kw0}:{kh0}:{cx0}:{cy0},"
        chain += f"scale={cw}:{chh}" + (",hflip" if a.mirror else "")
        inputs += [*hw, *t, "-i", str(cam), *t, "-i", str(audio)]
        ai = 2
        extra = n_hold + n_tr
        cam_src = "[1:v]"
        if extra and n_pip:
            g.append(f"[1:v]split={extra + 1}[camP]" + "".join(f"[camX{i}]" for i in range(extra)))
            cam_src = "[camP]"
        elif extra:
            g.append(f"[1:v]split={extra}" + "".join(f"[camX{i}]" for i in range(extra)))
        scr_label = "[scr]"
        scr_outs = (["[scr]"] if n_pip else []) + [f"[scrX{i}]" for i in range(n_tr)]
        if len(scr_outs) > 1:
            g.append(f"{scr_head}{scr_tail},split={len(scr_outs)}" + "".join(scr_outs))
        elif scr_outs:
            g.append(f"{scr_head}{scr_tail}{scr_outs[0]}")
        if n_pip:
            if radius >= 1:  # rounded corners / circle: alpha mask rendered once, then merged per frame
                mask = make_mask(cw, chh, radius)
                inputs += ["-loop", "1", "-i", str(mask)]
                g.append(f"{cam_src}{chain},format=yuva420p[c];[3:v]format=gray[m];[c][m]alphamerge[cam];"
                         f"{scr_label}[cam]overlay={x}:{y}[vfull]")
            else:
                g.append(f"{cam_src}{chain}[cam];{scr_label}[cam]overlay={x}:{y}[vfull]")
        # full-screen geometry in the (mirrored) camera frame: cover the screen, centred on the focus point
        fxm = 1 - a.cam_fx if a.mirror else a.cam_fx
        kwf = min(ws, hs * sw / sh)
        khf = kwf * sh / sw
        geo = dict(
            W=sw, H=sh, ws=ws, hs=hs, x0=x, y0=y, w0=cw, h0=chh, R0=radius, circle=circle,
            k0=(kw0, kh0, (ws - kw0 - cx0) if a.mirror else cx0, cy0),
            kf=(kwf, khf, min(max(fxm * ws - kwf / 2, 0), ws - kwf), min(max(a.cam_fy * hs - khf / 2, 0), hs - khf)),
        )

    # 2) pieces: each piece is trimmed from the right source and joined with concat
    def lerp(p0, p1):
        return f"({p0:.3f}+({p1 - p0:.3f})*ld(1))"

    def anim(tv, tau0, d, grow, parts, final):
        """ffmpeg expression: progress P (0 = bubble, 1 = full screen, smoothstep) is kept in ld(1)."""
        u = f"clip(({tv}+{tau0:.4f})/{d:.4f},0,1)" if grow else f"clip(1-({tv}+{tau0:.4f})/{d:.4f},0,1)"
        return (f"st(0,{u});st(1,ld(0)*ld(0)*(3-2*ld(0)));" + "".join(f"st({i},{e});" for i, e in parts) + final)

    def trans_graph(k, pa, pb, mode, wst, wl, ci, si):
        gm, W, H = geo, geo["W"], geo["H"]
        grow, tau0 = mode == "grow", pa - wst
        box = [(2, lerp(gm["x0"], 0)), (3, lerp(gm["y0"], 0)), (4, lerp(gm["w0"], W)), (5, lerp(gm["h0"], H))]
        radius_expr = "(min(ld(4),ld(5))/2*(1-ld(1)))" if gm["circle"] else f"({gm['R0']:.3f}*(1-ld(1)))"
        crop = [(7, lerp(gm["k0"][0], gm["kf"][0])), (8, lerp(gm["k0"][1], gm["kf"][1])),
                (9, lerp(gm["k0"][2], gm["kf"][2])), (10, lerp(gm["k0"][3], gm["kf"][3]))]
        trimv = f"trim={pa:.3f}:{pb:.3f},setpts=PTS-STARTPTS"
        flip = "hflip," if a.mirror else ""
        sw_expr = anim("t", tau0, wl, grow, [box[2], crop[0]], f"trunc({gm['ws']}*ld(4)/ld(7)/2)*2")
        sh_expr = anim("t", tau0, wl, grow, [box[3], crop[1]], f"trunc({gm['hs']}*ld(5)/ld(8)/2)*2")
        ox = anim("t", tau0, wl, grow, [box[0], box[2], crop[0], crop[2]], "ld(2)-ld(9)*ld(4)/ld(7)")
        oy = anim("t", tau0, wl, grow, [box[1], box[3], crop[1], crop[3]], "ld(3)-ld(10)*ld(5)/ld(8)")
        mk = anim("T", tau0, wl, grow, box + [(6, radius_expr)],
                  "255*clip(ld(6)-hypot(max(abs(X+0.5-ld(2)-ld(4)/2)-(ld(4)/2-ld(6)),0),"
                  "max(abs(Y+0.5-ld(3)-ld(5)/2)-(ld(5)/2-ld(6)),0))+0.5,0,1)")
        return (f"[scrX{si}]{trimv},format=yuv420p,split=3[sa{k}][sb{k}][sc{k}];"
                f"[camX{ci}]{trimv},{flip}scale=w='{sw_expr}':h='{sh_expr}':eval=frame[cs{k}];"
                f"[sa{k}][cs{k}]overlay=x='{ox}':y='{oy}'[ov{k}];"
                f"[sb{k}]format=gray,geq=lum='{mk}'[mk{k}];"
                f"[ov{k}]format=yuv420p[ovf{k}];[ovf{k}][mk{k}]alphamerge[ova{k}];"
                f"[sc{k}][ova{k}]overlay=0:0,setsar=1,format=yuv420p[v{k}]")

    def hold_graph(k, pa, pb, ci):
        gm = geo
        kwf, khf, cxf, cyf = gm["kf"]
        kwi, khi = int(kwf) // 2 * 2, int(khf) // 2 * 2
        cxi, cyi = int(min(max(cxf, 0), gm["ws"] - kwi)), int(min(max(cyf, 0), gm["hs"] - khi))
        return (f"[camX{ci}]trim={pa:.3f}:{pb:.3f},setpts=PTS-STARTPTS,{'hflip,' if a.mirror else ''}"
                f"crop={kwi}:{khi}:{cxi}:{cyi},scale={gm['W']}:{gm['H']},fps={a.fps or 60},setsar=1,format=yuv420p[v{k}]")

    if anns:  # overlay the annotation images (own inputs, looped) with a short fade in / out
        idx = sum(1 for v_ in inputs if v_ == "-i")
        prev = "[an0]"
        g.append(f"[0:v]{pre_fps}[an0]")
        for k, (gs, ge, items) in enumerate(anns):
            png = Path(tempfile.mkstemp(suffix=".png", prefix="reframed-ann-")[1])
            ann_pngs.append(png)
            render_annotations(items, sw, sh, png)
            inputs += ["-loop", "1", "-i", str(png)]
            d = min(0.2, (ge - gs) / 2)
            g.append(f"[{idx + k}:v]format=rgba,fade=t=in:st={gs:.3f}:d={d:.3f}:alpha=1,fade=t=out:st={ge - d:.3f}:d={d:.3f}:alpha=1[ia{k}]")
            out_l = "[sv]" if k == len(anns) - 1 else f"[an{k + 1}]"
            g.append(f"{prev}[ia{k}]overlay=enable='between(t,{gs:.3f},{ge:.3f})'{out_l}")
            prev = out_l
    n = len(pieces)
    mic = f"{ai}:a"
    fill = "" if a.keep_channels else both_sides(audio)
    if fill:  # a normalized file made one-sided keeps its loudness: the same voice on two sides is 3 dB louder
        g.append(f"[{ai}:a]{fill}{',volume=-3.01dB' if a.audio else ''}[mic]")
        mic = "[mic]"
    if simple:
        vlabel, amap = "[vfull]", mic
    else:
        if n_pip:
            g.append(f"[vfull]split={n_pip}" + "".join(f"[vp{i}]" for i in range(n_pip)))
        g.append(("[mic]" if fill else f"[{ai}:a]") + f"asplit={n}" + "".join(f"[as{i}]" for i in range(n)))
        ip = ih = it = 0
        for k, (pa, pb, mode, wst, wl) in enumerate(pieces):
            if mode == "pip":
                g.append(f"[vp{ip}]trim={pa:.3f}:{pb:.3f},setpts=PTS-STARTPTS[v{k}]")
                ip += 1
            elif mode == "hold":
                g.append(hold_graph(k, pa, pb, ih + it))  # cam branches are numbered hold-first-come order below
                ih += 1
            else:
                g.append(trans_graph(k, pa, pb, mode, wst, wl, ih + it, it))
                it += 1
            g.append(f"[as{k}]atrim={pa:.3f}:{pb:.3f},asetpts=PTS-STARTPTS[a{k}]")
        g.append("".join(f"[v{i}][a{i}]" for i in range(n)) + f"concat=n={n}:v=1:a=1[vc][ac]")
        vlabel, amap = "[vc]", "[ac]"
    g.append(f"{vlabel}{post}[v]")
    graph = ";".join(g)

    cmd = ["ffmpeg", "-y", "-hide_banner", "-v", "warning", "-nostats", "-progress", "pipe:1", *inputs,
           "-filter_complex", graph, "-map", "[v]", "-map", amap, *encoder_args(a),
           "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", "-t", f"{total:.3f}", "-shortest", str(out)]
    t0 = time.time()
    try:
        run_progress(cmd, total)
    finally:
        for f_ in [mask, *ann_pngs]:
            if f_:
                f_.unlink(missing_ok=True)
    dt = time.time() - t0
    print(f"wrote {out}: {ow}x{oh}, {total:.1f}s of video ({len(pieces)} piece(s)), {out.stat().st_size / 1e6:.1f} MB "
          f"in {dt:.1f}s ({total / max(dt, 1e-6):.1f}x realtime)", file=sys.stderr)


def video_format(path):
    """What must be identical for two video tracks to be joined without re-encoding (incl. the codec headers)."""
    out = subprocess.check_output(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_data_hash", "md5", "-show_entries",
                                   "stream=codec_name,width,height,pix_fmt,extradata_hash", "-of", "json", str(path)])
    return json.loads(out)["streams"][0]


def cmd_join(a):
    """Join the raw tracks of several recordings into a new .frm package, to be edited like any other recording."""
    from datetime import datetime, timezone
    frms, out = [Path(f) for f in a.frms], Path(a.output)
    if out.suffix != ".frm":
        sys.exit("the output must be a new .frm package")
    if out.exists():
        sys.exit(f"{out} already exists")
    projects = [load_project(f) for f in frms]
    cams = [(f / "webcam.mp4").exists() for f in frms]
    if any(cams) and not all(cams):
        sys.exit("cannot join recordings with and without a camera; without: "
                 + ", ".join(f.stem for f, c in zip(frms, cams) if not c))
    videos = ["screen.mp4"] + (["webcam.mp4"] if cams[0] else [])
    for t in videos:
        first = video_format(frms[0] / t)
        for f in frms[1:]:
            other = video_format(f / t)
            if (other["width"], other["height"]) != (first["width"], first["height"]):
                sys.exit(f"{t} has a different size: {frms[0].stem} is {first['width']}x{first['height']}, "
                         f"{f.stem} is {other['width']}x{other['height']}")
            if other != first:
                sys.exit(f"{t} of {f.stem} was recorded with different video settings than {frms[0].stem}, "
                         "so they cannot be joined without re-encoding")

    # Every track of a recording gets the length of its screen track. Tracks differ by up to ~0.2 s, and
    # without this the difference would add up at every join and the sound would drift.
    lengths = [probe(f / "screen.mp4")[3] for f in frms]
    starts = [sum(lengths[:i]) for i in range(len(frms))]
    total = sum(lengths)
    out.mkdir(parents=True)
    try:
        for k, t in enumerate(videos):
            lst = out / "concat.txt"
            quoted = [str((f / t).resolve()).replace("'", "'\\''") for f in frms]
            lst.write_text("".join(f"file '{q}'\noutpoint {d:.6f}\nduration {d:.6f}\n" for q, d in zip(quoted, lengths)))
            run_progress(["ffmpeg", "-y", "-hide_banner", "-v", "error", "-nostats", "-progress", "pipe:1", "-f", "concat", "-safe", "0",
                          "-i", str(lst), "-map", "0:v:0", "-c", "copy", str(out / t)], total, k * 20, (k + 1) * 20)
            lst.unlink()
        inputs, g = [], []
        for i, (f, d) in enumerate(zip(frms, lengths)):
            mic = f / "mic-audio.m4a"  # a recording without a microphone track becomes silence
            inputs += ["-i", str(mic)] if mic.exists() else ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]
            fill = both_sides(mic) if mic.exists() else ""
            g.append(f"[{i}:a]{fill + ',' if fill else ''}aresample=48000,aformat=channel_layouts=stereo,apad,atrim=duration={d:.6f},asetpts=PTS-STARTPTS[a{i}]")
        g.append("".join(f"[a{i}]" for i in range(len(frms))) + f"concat=n={len(frms)}:v=0:a=1[a]")
        run_progress(["ffmpeg", "-y", "-hide_banner", "-v", "error", "-nostats", "-progress", "pipe:1", *inputs, "-filter_complex", ";".join(g),
                      "-map", "[a]", "-c:a", "alac", str(out / "mic-audio.m4a")], total, len(videos) * 20, 100)

        p = json.loads(json.dumps(projects[0]))
        p.update(name=out.stem, createdAt=datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                 hasMicrophoneAudio=True, hasSystemAudio=False, hasCursorMetadata=False,
                 sequenceOf=[{"name": f.stem, "start": round(s, 3), "duration": round(d, 3)} for f, s, d in zip(frms, starts, lengths)])
        p["editorState"].update(trimStartSeconds=0, trimEndSeconds=total)
        (out / "project.json").write_text(json.dumps(p, indent=2))

        # Parts trimmed in Reframed become cuts in the editor: exact, visible and reversible.
        cuts = []
        for q, s, d in zip(projects, starts, lengths):
            ts, te = q["editorState"]["trimStartSeconds"], q["editorState"]["trimEndSeconds"]
            cuts += [{"start": round(s + x, 3), "end": round(s + y, 3)} for x, y in ((0, ts), (te, d)) if y - x > 0.05]
        if cuts:
            ed = out.parent / "extracted" / out.stem / "editor.json"
            ed.parent.mkdir(parents=True, exist_ok=True)
            ed.write_text(json.dumps({"cuts": cuts}, indent=2))
    except BaseException:
        shutil.rmtree(out, ignore_errors=True)
        raise
    print(f"wrote {out}: {len(frms)} recordings, {total:.1f}s", file=sys.stderr)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sp = ap.add_subparsers(dest="cmd", required=True)
    s = sp.add_parser("info"); s.add_argument("frm"); s.set_defaults(f=cmd_info)
    s = sp.add_parser("extract"); s.add_argument("frm"); s.add_argument("-o", "--output"); s.set_defaults(f=cmd_extract)
    s = sp.add_parser("blur-bg"); s.add_argument("input", help=".frm dir, folder, or webcam.mp4")
    s.add_argument("-o", "--output")
    s.add_argument("--strength", type=int, default=51, help="blur kernel size (bigger = blurrier)")
    s.add_argument("--threshold", type=float, default=0.5, help="person mask cutoff 0-1")
    s.add_argument("--smooth", type=float, default=0.5, help="temporal mask smoothing 0-1")
    s.add_argument("--seg-scale", type=float, default=0.25, help="downscale for segmentation (speed)")
    s.add_argument("--blur-scale", type=float, default=0.25, help="downscale for the background blur (speed)")
    s.add_argument("--encoder", choices=["videotoolbox", "x264"], default="videotoolbox",
                   help="videotoolbox = Apple hardware encoder (fast), x264 = software")
    s.add_argument("--bitrate", default="8M", help="video bitrate for videotoolbox")
    s.set_defaults(f=cmd_blur_bg)
    s = sp.add_parser("normalize-audio"); s.add_argument("input", help=".frm dir, folder, or audio file")
    s.add_argument("-o", "--output")
    s.add_argument("--lufs", type=float, default=-14.0, help="integrated loudness target (YouTube ~ -14)")
    s.add_argument("--true-peak", type=float, default=-1.5, help="true peak ceiling in dBTP")
    s.add_argument("--lra", type=float, default=11.0, help="loudness range target")
    s.add_argument("--measure-only", action="store_true", help="only print measured loudness as JSON")
    s.add_argument("--keep-channels", action="store_true", help="leave a one-sided recording on one side")
    s.set_defaults(f=cmd_normalize_audio)
    s = sp.add_parser("preview-audio", help="AAC copy of a microphone track for the browser")
    s.add_argument("input"); s.add_argument("output"); s.set_defaults(f=cmd_preview_audio)
    s = sp.add_parser("compose"); s.add_argument("frm"); s.add_argument("-o", "--output")
    s.add_argument("--keep-channels", action="store_true", help="leave a one-sided recording on one side")
    s.add_argument("--audio", help="alternate audio file, e.g. mic-audio_normalized.m4a")
    s.add_argument("--webcam", help="alternate webcam file, e.g. webcam_blurred.mp4")
    s.add_argument("--no-webcam", action="store_true", help="screen + audio only")
    s.add_argument("--cam-x", type=float, help="camera left edge, fraction of screen width (default: project.json)")
    s.add_argument("--cam-y", type=float, help="camera top edge, fraction of screen height")
    s.add_argument("--cam-width", type=float, help="camera width, fraction of screen width")
    s.add_argument("--mirror", action="store_true", help="flip the camera horizontally")
    s.add_argument("--cam-shape", choices=["rect", "circle"], default="rect", help="circle = centre-cropped round camera")
    s.add_argument("--cam-radius", type=float, default=0, help="corner radius as a fraction of camera width (rect only)")
    s.add_argument("--cam-zoom", type=float, default=1, help="zoom into the camera frame (1 = widest)")
    s.add_argument("--cam-fx", type=float, default=0.5, help="horizontal focus point 0-1 (used when zoomed or circle)")
    s.add_argument("--cam-fy", type=float, default=0.5, help="vertical focus point 0-1 (used when zoomed or circle)")
    s.add_argument("--cuts", default="", help="ranges to remove, in seconds: 'start-end,start-end'")
    s.add_argument("--fulls", default="", help="ranges where the camera goes full screen, in seconds: 'start-end,start-end'")
    s.add_argument("--annotations", help="JSON file (editor.json) with 'annotations': [{start, end, items: [rect|arrow|text]}]")
    s.add_argument("--zooms", default="", help="screen zoom ranges: 'start-end-x-y-w,...' (x, y, w are fractions of the screen)")
    s.add_argument("--zoom-fade", type=float, default=0.6, help="duration in seconds of the zoom in / zoom out transition")
    s.add_argument("--fade", type=float, default=0.5, help="duration in seconds of the bubble <-> full screen transition")
    s.add_argument("--height", type=int, default=0, help="output height, e.g. 1080 or 720 (0 = same as the recording)")
    s.add_argument("--fps", type=int, default=0, help="output frame rate (0 = same as the recording)")
    s.add_argument("--codec", choices=["h264", "hevc"], default="h264")
    s.add_argument("--quality", choices=["high", "medium", "low"], default="high")
    s.add_argument("--encoder", choices=["videotoolbox", "x264"], default="x264",
                   help="videotoolbox = Apple hardware decode + encode, x264 = software")
    s.set_defaults(f=cmd_compose)
    s = sp.add_parser("join"); s.add_argument("frms", nargs="+"); s.add_argument("-o", "--output", required=True); s.set_defaults(f=cmd_join)
    a = ap.parse_args()
    a.f(a)


if __name__ == "__main__":
    main()
