# Architecture

Local, single-user tooling for recordings made with the Reframed macOS app. Runs only on this
machine (Apple M5, macOS). Three layers, each usable on its own:

```
browser (React, Vite :5173)  --/api, /media-->  Express (127.0.0.1:3001)  --spawn-->  tools/reframed.py  --> ffmpeg / OpenCV+MediaPipe
```

- `tools/reframed.py` does all media work. The web app never touches media itself, except two small
  ffmpeg calls in the server for browser previews (AAC preview audio, waveform peaks).
- The server is a thin job runner + file server. The UI holds the editing state and saves it as JSON.
- Source recordings (`*.frm/`) are never modified. Everything generated goes to `extracted/<project>/`.

See `AGENTS.md` for the `.frm` package format, measured performance numbers and test notes, and
`specs/` for the user stories per area (with Done / Partial / Planned status).

## Directory map

| Path | Role |
|---|---|
| `*.frm/` | Reframed packages: `screen.mp4`, `webcam.mp4`, `mic-audio.m4a`, `project.json`, ... (git-ignored, read-only) |
| `extracted/<project>/` | Working folder per project (git-ignored): copied tracks, `webcam_blurred.mp4`, `mic-audio_normalized.m4a`, `composed.mp4`, `editor.json`, `.preview/` cache |
| `tools/reframed.py` | CLI: `info`, `extract`, `blur-bg`, `normalize-audio`, `compose`, `join` |
| `tools/.venv/` | Python venv (`tools/requirements.txt`, Python 3.12+): mediapipe and OpenCV for `blur-bg`, Pillow for annotations |
| `tools/models/` | MediaPipe's selfie segmentation model used by `blur-bg` (Apache License 2.0) |
| `app/server/index.js` | Express API, job runner, media server |
| `app/client/src/App.jsx` | Shell: project list, Editor/Sequence/Tools/Help tabs, job polling |
| `app/client/src/Help.jsx` | Help tab: how to record a video (static text) |
| `app/client/src/Sequence.jsx` | Sequence tab: include / order recordings, create a sequence, open it in the Editor |
| `app/client/src/Editor.jsx` | Player + picture-in-picture + settings + export dialog |
| `app/client/src/Annotations.jsx` | Annotation layer (SVG rectangles/arrows + HTML text), drawing / move / resize |
| `app/client/src/Timeline.jsx` | Waveform, selection, cuts, full-screen camera ranges |
| `.claude/skills/reframed/SKILL.md` | Skill wrapping the CLI |

## CLI (`tools/reframed.py`)

Plain Python 3.9, standard library only, except `blur-bg` (imports cv2/mediapipe lazily).

- `blur-bg`: OpenCV decode thread -> MediaPipe selfie segmentation on a 1/4-size frame -> mask
  smoothing/feather -> blur on a 1/4-size frame -> `cv2.blendLinear` -> raw frames piped to ffmpeg
  (`h264_videotoolbox`). Output frame rate = source *average* frame rate (webcam is VFR).
- `normalize-audio`: two-pass ffmpeg `loudnorm` (default -14 LUFS, -1.5 dBTP, LRA 11).
- `both_sides`: a stereo mic track with one silent side is put on both sides in `normalize-audio`, `compose`, `join` and
  the browser preview (`--keep-channels` turns it off for the first two).
- `compose`: builds one ffmpeg `-filter_complex` graph:
  1. screen `[0:v]` -> optional `fps=N` first (fewer frames for everything after it)
  2. camera `[1:v]` -> optional `crop` (zoom / focus point; square when circle) -> `scale` -> optional `hflip`
     -> optional alpha mask (`make_mask` renders a rounded-rect/circle PNG once; `alphamerge`) -> `overlay` => `[vfull]`
  2a. annotations: `render_annotations` (Pillow) draws each group into a transparent PNG; the PNGs are looped inputs
      overlaid on the screen with `enable=between(t,..)` and a 0.2 s alpha fade, before the zoom (so they zoom with it)
  2b. zooms: the screen stream goes through `zoompan` (z/x/y are smoothstep expressions of `it`, summed over the ranges)
      before anything else, so the camera bubble / full-screen camera are composited on top of the zoomed screen
  3. `plan_pieces`: the timeline is split into pieces (`pip`, `grow`, `hold`, `shrink`) minus the cuts; each piece is
     `trim`/`atrim`med from its own source and joined with `concat` => `[vc][ac]`. `pip` pieces come from `[vfull]`,
     `hold` pieces are the camera cropped to cover the screen, `grow`/`shrink` pieces animate the camera box from the
     bubble to the full frame (`scale eval=frame` + `overlay` expressions, rounded mask from `geq`, smoothstep progress)
  4. `scale` to output size, `format=yuv420p`, encode (`h264_videotoolbox`/`hevc_videotoolbox`, or libx264/libx265)
- Progress protocol: long commands print `PROGRESS <0-100>` lines on stderr (`run_progress` parses
  ffmpeg `-progress pipe:1`). Anything else on stdout/stderr is log text.
- Conventions: camera x/y/width are fractions of the screen size (same as `cameraLayout` in
  `project.json`); radius is a fraction of camera width; cut times are seconds on the original timeline;
  trim start/end always come from `project.json`.

## Server (`app/server/index.js`)

Single file, no database. Binds to 127.0.0.1. Env: `REFRAMED_DIR` (folder holding the `*.frm` projects and `extracted/`; defaults to the repo root, tools are always loaded from the repo), `PYTHON` (defaults to `tools/.venv/bin/python` when present), `PORT`.

| Route | Purpose |
|---|---|
| `GET /api/projects` | Lists `*.frm` dirs with size, fps, sizes, Reframed camera layout, files present in `extracted/` |
| `GET/PUT /api/sequence` | Order and selection of recordings, stored in `extracted/_sequence/sequence.json`. GET merges with the current recordings: saved order first, new ones appended, oldest first when nothing is saved. Sequences themselves are left out |
| `GET/PUT /api/editor/:project` | Editor settings, stored in `extracted/<project>/editor.json`; PUT validates/clamps every field |
| `GET /api/preview-audio/:project` | AAC copy of the ALAC mic track for browser playback (cached in `.preview/`) |
| `GET /api/waveform/:project` | ~8000 peak values of the mic track (ffmpeg -> 8 kHz mono PCM -> max per bucket; cached in `.preview/waveform.json`) |
| `POST /api/jobs` | `{command, project, options}` -> spawns the CLI. `buildArgs()` is the only place that turns UI options into CLI arguments (whitelist + clamping) |
| `GET /api/jobs`, `GET /api/jobs/:id` | Status, `progress` (0-100), log |
| `PUT /api/name/:project` | `{name}`: give a project a name (empty = back to the package's name). Refused while a job runs, when the name is taken or not a valid file name |
| `DELETE /api/jobs/:id` | Cancel: kills the whole process group (python + ffmpeg), deletes partial output (`composed.mp4`, or the new sequence project) |
| `/media/<project>/<file>` | Static files from `extracted/` (range requests for video) |

Jobs live in memory (lost on restart; `node --watch` restarts on every server edit). Children are
spawned `detached` so the group can be killed. `compose` with `options.fromEditor` reads `editor.json`
and `options.export` (`height`, `fps`, `codec`, `quality`, `encoder`).

## Project names

The `.frm` package name identifies a project everywhere in the API and is never changed. A name given in the Editor
is stored in `extracted/_names.json` (`{package: name}`) and only decides where files go: the working folder is
`extracted/<name>/` and the export `<name>.mp4` (without a name: `extracted/<package>/composed.mp4`). In the server,
always use `folder(project)` and `exportFile(project)` instead of building these paths. `/media/<package>/...` serves
the named folder. The CLI doesn't know the names; the server passes it the paths.

## Sequences

A sequence is an ordinary `.frm` project made by joining raw recordings, so the Editor and `compose` need no
special handling. `POST /api/jobs` with `command: "sequence"` and `options: {items}` runs two steps (`runSteps`):
1. `reframed.py join A.frm B.frm ... -o Sequence-<date>-<time>.frm`
2. `reframed.py extract` on the new package.

How `join` works:
- Video tracks are stream-copied with the concat demuxer. This keeps only the first file's codec headers, so
  size, pixel format and header hash must match; otherwise it stops with a message.
- Every track of a recording gets the length of its screen track. Track lengths differ by up to ~0.2 s and the
  difference would otherwise add up at each join and make the sound drift. The mic is padded or trimmed to
  the sample and stored as ALAC (lossless).
- Full tracks are joined. Parts trimmed in Reframed become `cuts` in the new project's `editor.json`
  (stream copy can only start on a keyframe, cuts are exact).
- `project.json` is the first recording's, with a new name, date and trim, plus `sequenceOf: [{name, start, duration}]`,
  which marks the project as a sequence. No cursor metadata is written. `/api/projects` returns that list as `parts`,
  and the Timeline draws the recording strip and the join lines from it.

## Client

- `App.jsx`: polls `/api/jobs` every second, reloads projects when jobs finish, switches Editor / Tools.
  Tools view = one section per CLI command plus preview tabs and job log.
- `Editor.jsx`: state object `cfg` = exactly what is saved in `editor.json`:
  `camera` (`none|webcam.mp4|webcam_blurred.mp4`), `audio` (`original|normalized`), `x, y, w`, `shape` (`rect|circle`),
  `radius`, `zoom, fx, fy` (camera crop), `mirror`, `cuts: [{start, end}]`, `fulls: [{start, end}]` (full-screen camera ranges), `fade` (transition seconds, 0-3), `zooms: [{start, end, x, y, w}]` (screen zoom: region top-left and width as fractions of the screen, aspect ratio locked, ranges never overlap), `zfade`, `annotations: [{id, start, end, items: [rect|arrow|text]}]` (a group shares one time range; coordinates are fractions of the screen, line widths in screen px). Autosaved (400 ms debounce).
  - Playback: three media elements. The `<audio>` is the master clock; the muted screen and camera
    `<video>`s are slaved in a requestAnimationFrame loop (drift < 0.4 s -> playbackRate nudge, else seek).
    Cut ranges are skipped by jumping the audio clock.
  - The camera crop/zoom is done with CSS (oversized absolutely positioned video inside an
    `overflow:hidden` box) using the same maths as `compose`, so preview and export match.
  - Export dialog options are per-browser (`localStorage` key `reframed.export`), not per project.
- `Timeline.jsx`: canvas draws the waveform once per size change; playhead, selection and cut ranges
  are absolutely positioned divs. Zoom 1 fits the whole clip; zooming re-centres on the playhead.
  Drag = select, click = seek, `x`/Delete = cut selection, Esc = clear.

## Performance notes (measured on this M5)

- Export uses the software encoder (libx264/libx265 `veryfast`) by default: about 1080 frames/s on slides (1362x766)
  against ~480 for the hardware encoder, whose speed hardly depends on content or bitrate. With a full-screen camera
  (1080p) hardware is ~15% faster.
- Both encoders run at constant quality: CRF 18/22/26 (software), `-q:v` 70/60/50 (hardware) for high/medium/low. SSIM for
  high, H.264: camera 0.984 both; slides 0.998 software, 0.995 hardware, which also needs ~3x the data there. The hardware
  encoder used a fixed bitrate before, which made slides ~10x larger for no visible gain.
- With `--encoder videotoolbox`, export speed is limited by the hardware encoder: about 250 frames/s at 1920x1112,
  with or without filters, H.264 or HEVC, hardware or software decode. Decode alone is 12-20x realtime.
- Decode/encode run on the media engine, not the GPU, so Activity Monitor's GPU graph stays low.
  This ffmpeg build has no GPU overlay filter (only `scale_vt`, `transpose_vt`), so compositing is on CPU;
  it is not the bottleneck.
- The screen track averages ~69 fps, so exporting at 30 fps halves the frames to encode
  (about 7.5x realtime simple, about 5x with circle mask + cuts, vs about 4x at source frame rate).

## Known gaps / ideas

- No undo; no trim handles (trim comes from `project.json`); cuts are only on the mic/screen/camera together.
- No automatic silence detection yet (waveform is visual only). `ffmpeg silencedetect` would fit as a CLI subcommand.
- Jobs are not persisted; one job at a time is assumed by the UI (`busy`).
- Preview needs a browser with HEVC 10-bit support (Edge/Safari/Chrome on macOS; not Firefox).
- No automated tests. UI checks were done with `playwright-core` driving installed Edge (`channel: "msedge"`).
