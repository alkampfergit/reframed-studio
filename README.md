# Reframed Studio

A small local web editor and command-line tool for recordings made with the
[Reframed](https://reframed.app) macOS screen recorder. It works on the `.frm` project folders
Reframed saves (screen, webcam and microphone as separate tracks) and lets you:

- blur the webcam background while you stay sharp
- normalize the microphone to a loudness target (default -14 LUFS, the YouTube level)
- preview screen + camera + audio together, with the camera as picture-in-picture
  (drag, resize, rectangle or circle, rounded corners, zoom, mirror)
- cut sections out, using an audio waveform to spot the pauses
- export one MP4 with a choice of software or Apple hardware encoding, a progress bar and cancel

Everything runs on your machine. Your original `.frm` projects are never modified; all generated
files go to an `extracted/` folder next to them.

> This is a personal tool, built and tested on one Apple Silicon Mac. It is not affiliated with Reframed.

## Requirements

- macOS on Apple Silicon (blur, and optionally export, use the VideoToolbox hardware encoder)
- [ffmpeg](https://ffmpeg.org) on your `PATH` (`brew install ffmpeg`)
- Node.js 20.19 or newer (22.12 or newer on Node 22)
- Python 3.9 or newer; the background blur and annotations need extra packages, which require Python 3.12 or newer
- A browser that plays HEVC video: Safari, Chrome or Edge on macOS (not Firefox)

## Install

```bash
git clone https://github.com/alkampfergit/reframed-studio.git
cd reframed-studio

# web app
cd app && npm run install:all && cd ..

# optional: Python packages for the background blur and annotations (Python 3.12 or newer)
python3.14 -m venv tools/.venv
tools/.venv/bin/pip install -r tools/requirements.txt
```

## Add your recordings

Copy (or move) your Reframed projects, the folders ending in `.frm`, into the repository folder:

```
reframed-studio/
  My-Recording-2026-01-01.frm/
  app/
  tools/
```

They are ignored by git. To keep recordings somewhere else, start the app with
`REFRAMED_DIR=/path/to/folder` pointing at the folder that contains the `.frm` projects.

## Start the app

```bash
cd app
npm run dev
```

Open <http://localhost:5173>. The API listens on `127.0.0.1:3001` only.

## Typical workflow

The **Help tab** explains how to record a video, starting with how to get a full HD (1920x1080) recording of a
Keynote slideshow or a Visual Studio Code window.

1. **Tools tab → Extract.** Copies the tracks out of the selected project. Do this first.
2. **Tools tab → Blur background** (optional). Creates a blurred copy of the webcam.
3. **Tools tab → Normalize** (optional). Creates a loudness-normalized copy of the microphone.
   Use the two players to compare original and normalized.
   A microphone recorded on one side only is put on both sides, here and in the export.
4. **Editor tab.**
   - Choose the camera (none, original, blurred) and the audio (original, normalized).
   - Give the project a name (optional, see below).
   - Drag the camera to place it, drag its corner to resize, or use the corner buttons.
   - Switch between rectangle and circle, set corner radius, zoom and move the visible area.
   - On the waveform: click to seek, drag to select, then **Cut selection**.
     Each cut has a small ✕ to bring the section back.
5. **Export…** Pick resolution, frame rate, format and quality, then start. The result is
   `extracted/<project>/composed.mp4`, or `extracted/<name>/<name>.mp4` when the project has a name.

New recordings appear in the project list after pressing **↻ Refresh** above it; there is no need to reload the page.

Every recording or sequence is its own project. Edits are saved automatically after each change (**Save** or ⌘S
saves at once, the text next to the button shows the state), so you can close the browser and continue later.

**Project name.** Type a name in the Editor and press **Rename**. The project's folder becomes `extracted/<name>/`
and the export `<name>.mp4`; a video you already exported is renamed too. The recording itself (`.frm`) keeps its
name, which the project list shows in small text. Empty the field and press **Rename** to go back to the original name.

### Sequences (several recordings in one video)

1. **Sequence tab.** Lists every recording, oldest first by default (the capture date). Tick the ones to
   include (**Select all** / **Unselect all** change every tick at once) and drag them, or use the ↑/↓ buttons,
   to set the order.
2. **Create sequence** joins them into a new project, `Sequence-<date>-<time>.frm`. The video is copied, not
   re-encoded, so this takes seconds.
3. **Open in Editor** and edit the whole sequence like any other recording, then export it once. The strip above
   the waveform shows each recording, and dashed lines mark where one ends and the next begins. Click a recording
   to go to its start, hover for its name and times. The markers are only a guide and are not in the export.

The recordings must have the same screen size, and either all or none must have a camera. Edits made on the
individual recordings are not carried over; parts trimmed in Reframed show up as cuts. The original
recordings are not changed. A sequence is a copy: it uses disk space and does not follow later changes to
its recordings. To remove one, delete `Sequence-….frm` and its folder in `extracted/`.

### Keyboard

| Key | Action |
|---|---|
| Space | Play / pause |
| ← / → | Skip 5 seconds |
| x, Delete | Cut the selected section |
| Esc | Clear the selection |

## Command line

Every operation is also a CLI command, which the web app calls under the hood:

```bash
python3 tools/reframed.py info            My-Recording.frm
python3 tools/reframed.py extract         My-Recording.frm
tools/.venv/bin/python tools/reframed.py blur-bg extracted/My-Recording/webcam.mp4
python3 tools/reframed.py normalize-audio extracted/My-Recording/mic-audio.m4a
python3 tools/reframed.py compose My-Recording.frm \
    --webcam extracted/My-Recording/webcam_blurred.mp4 \
    --audio  extracted/My-Recording/mic-audio_normalized.m4a \
    --cam-shape circle --cam-zoom 1.5 --fps 30 --height 1080 \
    --cuts "26.3-39.5,131.7-137.0" \
    --fulls "50-80" --fade 0.5 \
    --zooms "100-120-0.25-0.25-0.4" --zoom-fade 0.6 \
    --annotations extracted/My-Recording/editor.json \
    -o final.mp4
```

Run any command with `--help` for all options.

## Tips

- Exporting at 30 fps is the fastest option. Encoding is the bottleneck, and screen recordings often
  carry more than 60 frames per second.
- Encoder: *Software* (default) gives smaller files and is faster for slides and screens. *Apple
  hardware* can be faster when the camera fills the screen, and leaves the CPU free for other work.
- Low GPU usage during export is normal: neither encoder runs on the GPU cores.
- If the blur edge around you flickers, raise *Smoothing*; if parts of the background stay sharp,
  raise *Mask threshold*.
- Normalization may land a little under the target when the recording has very loud peaks.

## Troubleshooting

| Problem | Fix |
|---|---|
| `No module named 'cv2'` when blurring | Create the virtual environment (see Install). The server uses `tools/.venv` automatically. |
| The video area stays black | Your browser cannot play HEVC. Use Safari, Chrome or Edge. |
| A button is disabled | Extract the project first; blurred / normalized options appear once those files exist. |
| The job list is empty after a restart | Jobs are kept in memory only. Generated files are still there. |

## Documentation

- [`ARCHITECTURE.md`](ARCHITECTURE.md): how the CLI, server and UI fit together
- [`specs/`](specs/README.md): user stories per area, with what is done and what is planned
- [`AGENTS.md`](AGENTS.md): notes on the `.frm` format, measurements and test status, written for coding agents
