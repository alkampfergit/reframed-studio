import { useEffect, useRef, useState } from "react";
import Timeline from "./Timeline.jsx";
import AnnotationLayer, { COLORS, inGroup, uid, visibleFrom } from "./Annotations.jsx";

const fmtT = (t = 0) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

const EXPORT_DEFAULTS = { height: 0, fps: 30, codec: "h264", quality: "high", encoder: "x264", v: 2 };
const loadExport = () => {
  try {
    const stored = JSON.parse(localStorage.getItem("reframed.export") || "{}");
    if (stored.v !== EXPORT_DEFAULTS.v) delete stored.encoder; // chosen when hardware was the default: use the new one
    return { ...EXPORT_DEFAULTS, ...stored, v: EXPORT_DEFAULTS.v };
  } catch { return EXPORT_DEFAULTS; }
};

// The name given here is also the name of the project's folder and of the exported video.
function ProjectName({ project, busy, onRenamed }) {
  const [text, setText] = useState(project.title);
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);
  useEffect(() => setText(project.title), [project.title]);
  const changed = text.trim() !== project.title;
  const rename = async (e) => {
    e.preventDefault();
    if (!changed || busy || working) return;
    setWorking(true);
    const r = await fetch(`/api/name/${project.name}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: text }) })
      .then((x) => x.json()).catch(() => ({ error: "Not renamed: is the server running?" }));
    setError(r.error || "");
    if (!r.error) { setText(r.title); await onRenamed(); }
    setWorking(false);
  };
  return (
    <section>
      <h2>Project name</h2>
      <form className="nameform" onSubmit={rename}>
        <input type="text" aria-label="Project name" value={text} maxLength={120} placeholder={project.name} spellCheck={false}
          onChange={(e) => { setText(e.target.value); setError(""); }} onKeyDown={(e) => { if (e.key === "Escape") { setText(project.title); setError(""); } }} />
        <button disabled={!changed || busy || working} title={busy ? "Wait until the running job has finished" : undefined}>Rename</button>
      </form>
      {error ? <p className="error" role="alert">{error}</p> : <p className="muted">Folder: extracted/{project.title}/<br />Export: {project.exportFile}</p>}
    </section>
  );
}

const TABS = [["camera", "Camera"], ["audio", "Audio"], ["annotate", "Annotate"], ["zoom", "Zoom"], ["export", "Export"]];
const loadTab = () => {
  try { const t = localStorage.getItem("reframed.editorTab"); if (TABS.some(([k]) => k === t)) return t; } catch {}
  return "camera";
};

export default function Editor({ project, busy, lastJob, onRenamed, onExport, onCancel }) {
  const has = (f) => project.extracted.includes(f);
  const { width: sw, height: sh } = project.screenSize;
  const { width: cw, height: ch } = project.webcamSize || { width: 16, height: 9 };
  // camera height as a fraction of the stage height (a circle is a centre-cropped square)
  const camH = (w, shape) => (shape === "circle" ? (w * sw) / sh : (w * sw * ch) / cw / sh);

  const defaults = {
    camera: has("webcam_blurred.mp4") ? "webcam_blurred.mp4" : has("webcam.mp4") ? "webcam.mp4" : "none",
    audio: has("mic-audio_normalized.m4a") ? "normalized" : "original",
    x: project.camera?.x ?? 0.72, y: project.camera?.y ?? 0.04, w: project.camera?.w ?? 0.25,
    radius: 4, mirror: project.camera?.mirror ?? false, shape: "rect",
    zoom: 1, fx: 0.5, fy: 0.5, cuts: [], fulls: [], fade: 0.5, zooms: [], zfade: 0.6, annotations: [],
  };
  const fit = (c) => {
    const w = clamp(c.w, 0.08, c.shape === "circle" ? Math.min(1, sh / sw) : 1);
    return { ...c, w, x: clamp(c.x, 0, 1 - w), y: clamp(c.y, 0, Math.max(0, 1 - camH(w, c.shape))) };
  };

  const [cfg, setCfg] = useState(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [saveState, setSaveState] = useState("saved"); // saved | saving | error
  const cfgRef = useRef(null), dirty = useRef(false);
  cfgRef.current = cfg;
  const [activeZoom, setActiveZoomRaw] = useState(null); // index of the zoom range whose area is being edited
  const [activeAnn, setActiveAnnRaw] = useState(null);   // id of the annotation group being edited
  const [activeItem, setActiveItem] = useState(null);    // id of the selected annotation item
  const [tool, setTool] = useState(null);                // rect | arrow | text while drawing a new item
  const [annStyle, setAnnStyle] = useState({ color: "#ef4444", lw: 4, fill: false, size: 0.05, bg: true });
  const [tab, setTabRaw] = useState(loadTab);            // which group of settings is shown on the right
  const setTab = (t) => { setTabRaw(t); try { localStorage.setItem("reframed.editorTab", t); } catch {} };
  // choosing a zoom or an annotation (also from the timeline) opens its tab
  const setActiveZoom = (i) => { setActiveZoomRaw(i); if (i != null) { setActiveAnnRaw(null); setTool(null); setTab("zoom"); } };
  const setActiveAnn = (id) => { setActiveAnnRaw(id); setActiveItem(null); if (id != null) { setActiveZoomRaw(null); setTab("annotate"); } };
  // leaving a tab ends the editing that belongs to it, so no drawing tool stays on out of sight
  const openTab = (t) => {
    if (t !== "annotate") { setActiveAnn(null); setTool(null); }
    if (t !== "zoom") setActiveZoom(null);
    setTab(t);
  };
  const delItemRef = useRef(() => {});
  const [sel, setSel] = useState(null);                  // range selected on the timeline { a, b }
  // a group is edited only while the playhead is inside it: moving away releases it, so it is not
  // shown at other times and new drawings are not added to it
  useEffect(() => {
    const g = cfg?.annotations.find((x) => x.id === activeAnn);
    if (g && !inGroup(g, time)) setActiveAnn(null);
  }, [time, activeAnn, cfg?.annotations]);
  const [exportOpen, setExportOpen] = useState(false);
  const [ex, setEx] = useState(loadExport);
  const setExport = (k) => (e) => {
    const next = { ...ex, [k]: ["height", "fps"].includes(k) ? +e.target.value : e.target.value };
    setEx(next);
    try { localStorage.setItem("reframed.export", JSON.stringify(next)); } catch {}
  };
  const audioRef = useRef(), screenRef = useRef(), camRef = useRef(), stageRef = useRef();
  const playingRef = useRef(false), pendingTime = useRef(null), loaded = useRef(false), cutsRef = useRef([]);
  cutsRef.current = cfg?.cuts || [];

  // load saved settings (falling back to what Reframed stored / what files exist)
  useEffect(() => {
    fetch(`/api/editor/${project.name}`).then((r) => r.json()).catch(() => null).then((s) => {
      const c = { ...defaults, ...(s || {}) };
      if (c.camera !== "none" && !has(c.camera)) c.camera = defaults.camera;
      if (c.audio === "normalized" && !has("mic-audio_normalized.m4a")) c.audio = "original";
      setCfg(fit(c));
    });
  }, []);

  // Settings are saved per project. Returns true when the server has stored them.
  const save = async () => {
    const sent = cfgRef.current;
    if (!sent) return false;
    setSaveState("saving");
    const ok = await fetch(`/api/editor/${project.name}`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(sent), keepalive: JSON.stringify(sent).length < 60000, // lets it finish while the tab closes (browsers cap these at 64 KB)
    }).then((r) => r.ok, () => false);
    if (cfgRef.current === sent) { // otherwise a newer change is already waiting for its own save
      if (ok) dirty.current = false;
      setSaveState(ok ? "saved" : "error");
    }
    return ok;
  };
  const saveRef = useRef(save);
  saveRef.current = save;

  // autosave (debounced)
  useEffect(() => {
    if (!cfg) return;
    if (!loaded.current) { loaded.current = true; return; }
    dirty.current = true;
    setSaveState("saving");
    const t = setTimeout(() => saveRef.current(), 400);
    return () => clearTimeout(t);
  }, [cfg]);

  // a change made just before switching project or closing the tab is saved immediately
  useEffect(() => {
    const flush = () => { if (dirty.current) saveRef.current(); };
    const onKey = (e) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") { e.preventDefault(); saveRef.current(); } };
    window.addEventListener("pagehide", flush);
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("pagehide", flush); window.removeEventListener("keydown", onKey); flush(); };
  }, []);

  // The audio element is the master clock; both videos are slaved to it.
  useEffect(() => {
    let raf;
    const tick = () => {
      const a = audioRef.current;
      if (a && pendingTime.current == null && a.readyState >= 1) {
        let t = a.currentTime;
        if (playingRef.current) { // skip over cut ranges while playing
          const c = cutsRef.current.find((c) => t >= c.start && t < c.end - 0.01);
          if (c) {
            if (c.end >= a.duration - 0.05) a.pause();
            else { a.currentTime = c.end; t = c.end; }
          }
        }
        setTime(t);
        for (const v of [screenRef.current, camRef.current]) {
          if (!v || v.readyState < 1 || v.seeking) continue;
          const d = v.currentTime - t;
          if (playingRef.current) {
            if (v.paused && t < v.duration) v.play().catch(() => {});
            if (Math.abs(d) > 0.4) v.currentTime = t + 0.05;       // far off: jump
            else v.playbackRate = d > 0.04 ? 0.94 : d < -0.04 ? 1.06 : 1; // close: nudge speed, no stutter
          } else {
            if (!v.paused) v.pause();
            if (Math.abs(d) > 0.02) v.currentTime = t;
          }
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  useEffect(() => { if (audioRef.current) audioRef.current.volume = volume; }, [volume, cfg?.audio]);

  const toggle = () => {
    const a = audioRef.current;
    if (!a) return;
    if (a.paused) { if (a.ended || a.currentTime >= a.duration) a.currentTime = 0; a.play(); } else a.pause();
  };
  const seek = (t) => { const a = audioRef.current; if (a) { a.currentTime = clamp(t, 0, a.duration || 0); setTime(a.currentTime); } };
  const setPlay = (p) => { playingRef.current = p; setPlaying(p); };

  useEffect(() => {
    const key = (e) => {
      if (["INPUT", "BUTTON", "SELECT", "TEXTAREA"].includes(e.target.tagName)) return;
      if (e.key === "Delete" || e.key === "Backspace") delItemRef.current(e);
      if (e.key === "Escape") { setTool(null); setActiveItem(null); }
      if (e.code === "Space") { e.preventDefault(); toggle(); }
      if (e.code === "ArrowLeft") seek(audioRef.current.currentTime - 5);
      if (e.code === "ArrowRight") seek(audioRef.current.currentTime + 5);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  if (!has("screen.mp4") || !has("mic-audio.m4a"))
    return <p className="muted">This project is not extracted yet – open the Tools tab and run "Extract" first.</p>;
  if (!cfg) return <p className="muted">Loading…</p>;

  // save first: a project that was never changed has no saved settings yet, and the export reads them
  const startExport = async () => {
    setExportOpen(false);
    if (await save()) onExport(ex);
  };
  const update = (patch) => setCfg((c) => fit({ ...c, ...patch }));
  const switchAudio = (audio) => {
    pendingTime.current = audioRef.current?.currentTime ?? 0; // restored in onLoadedMetadata
    update({ audio });
  };

  // drag to move / resize the camera on the stage
  const drag = (mode) => (e) => {
    e.preventDefault();
    e.stopPropagation();
    const rect = stageRef.current.getBoundingClientRect();
    const start = { px: e.clientX, py: e.clientY, x: cfg.x, y: cfg.y, w: cfg.w };
    const move = (ev) => {
      const dx = (ev.clientX - start.px) / rect.width, dy = (ev.clientY - start.py) / rect.height;
      update(mode === "move" ? { x: start.x + dx, y: start.y + dy } : { w: clamp(start.w + dx, 0.08, 1 - start.x) });
    };
    const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const mx = 0.02, my = (0.02 * sw) / sh;
  const corner = (right, bottom) => update({ x: right ? 1 - cfg.w - mx : mx, y: bottom ? 1 - camH(cfg.w, cfg.shape) - my : my });

  const v = project.mediaVersion;
  const audioSrc = cfg.audio === "normalized" ? `/media/${project.name}/mic-audio_normalized.m4a?v=${v}` : `/api/preview-audio/${project.name}`;
  const circle = cfg.shape === "circle";
  // Full-screen camera ranges: p = 0 is the bubble, 1 is full screen, smoothstep in between (same maths as `compose --fulls`)
  const progress = (t) => {
    if (cfg.camera === "none") return 0;
    for (const r of cfg.fulls) {
      if (t < r.start || t >= r.end) continue;
      const d = Math.min(cfg.fade, (r.end - r.start) / 2);
      const u = d < 0.02 ? 1 : Math.min(1, (t - r.start) / d, (r.end - t) / d);
      return u * u * (3 - 2 * u);
    }
    return 0;
  };
  const editingZoom = activeZoom != null && !playing && cfg.zooms[activeZoom] ? cfg.zooms[activeZoom] : null;
  const selGroup = cfg.annotations.find((g) => g.id === activeAnn);
  const selItem = selGroup?.items.find((i) => i.id === activeItem);
  const annEditing = !playing && (selGroup || tool) ? (selGroup ? selGroup.id : "new") : null; // while editing, the whole screen is shown
  const setGroups = (fn) => setCfg((c) => ({ ...c, annotations: fn(c.annotations) }));
  const editAnn = (g) => { audioRef.current?.pause(); setActiveAnn(g.id); seek(visibleFrom(g.start, g.end)); };
  // while annotating, a new selection moves the playhead there and releases the group edited before
  const selected = (r) => { if (tab === "annotate" && !playing) { setActiveAnn(null); seek(visibleFrom(r.a, r.b)); } };
  const annAdd = (item) => {
    let gid = selGroup && inGroup(selGroup, time) ? selGroup.id : null;
    if (!gid) { // no group yet: use the selected range, or start one at the playhead
      gid = uid();
      const useSel = sel && sel.b - sel.a >= 0.2 && time >= sel.a && time <= sel.b;
      const [start, end] = useSel ? [sel.a, sel.b] : [time, Math.min(duration || time + 3, time + 3)];
      const g = { id: gid, start: +start.toFixed(3), end: +end.toFixed(3), items: [item] };
      setGroups((gs) => [...gs, g]);
      setActiveAnnRaw(gid);
      if (useSel) setSel(null); else seek(visibleFrom(g.start, g.end));
    } else setGroups((gs) => gs.map((g) => (g.id === gid ? { ...g, items: [...g.items, item] } : g)));
    return gid;
  };
  const annPatch = (gid, id, patch) => setGroups((gs) => gs.map((g) => (g.id !== gid ? g : { ...g, items: g.items.map((i) => (i.id === id ? { ...i, ...patch } : i)) })));
  const annRemove = (gid, id) => { setGroups((gs) => gs.map((g) => (g.id !== gid ? g : { ...g, items: g.items.filter((i) => i.id !== id) }))); setActiveItem((a) => (a === id ? null : a)); };
  delItemRef.current = (e) => { if (selItem && !playing) { e.preventDefault(); annRemove(selGroup.id, selItem.id); } };
  const setStyle = (patch) => { setAnnStyle((st) => ({ ...st, ...patch })); if (selItem) annPatch(selGroup.id, selItem.id, patch); };
  const sv = (k) => selItem?.[k] ?? annStyle[k];
  // Screen zoom (same maths as `compose --zooms`): window = crop of the screen, aspect ratio unchanged
  const zoomState = () => {
    if (editingZoom || annEditing) return { cw: 1, cx: 0, cy: 0 }; // while choosing the area the whole screen is shown
    for (const r of cfg.zooms) {
      if (time < r.start || time >= r.end) continue;
      const d = Math.max(Math.min(cfg.zfade, (r.end - r.start) / 2), 0.02);
      const u = clamp(Math.min((time - r.start) / d, (r.end - time) / d), 0, 1), q = u * u * (3 - 2 * u);
      return { cw: 1 - (1 - r.w) * q, cx: r.x * q, cy: r.y * q };
    }
    return { cw: 1, cx: 0, cy: 0 };
  };
  const zs = zoomState();
  const zoomStyle = zs.cw < 1 ? { transform: `scale(${1 / zs.cw}) translate(${-zs.cx * 100}%, ${-zs.cy * 100}%)` } : undefined;
  const zdrag = (mode) => (e) => {
    e.preventDefault();
    e.stopPropagation();
    const rect = stageRef.current.getBoundingClientRect(), i = activeZoom, z0 = cfg.zooms[i];
    const move = (ev) => {
      const dx = (ev.clientX - e.clientX) / rect.width, dy = (ev.clientY - e.clientY) / rect.height;
      const nz = mode === "move"
        ? { ...z0, x: clamp(z0.x + dx, 0, 1 - z0.w), y: clamp(z0.y + dy, 0, 1 - z0.w) }
        : { ...z0, w: clamp(z0.w + (dx + dy) / 2, 0.1, 1 - Math.max(z0.x, z0.y)) };
      setCfg((c) => ({ ...c, zooms: c.zooms.map((z, j) => (j === i ? nz : z)) }));
    };
    const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const setZoomW = (w) => {
    const z = cfg.zooms[activeZoom];
    const nz = { ...z, w, x: clamp(z.x + z.w / 2 - w / 2, 0, 1 - w), y: clamp(z.y + z.w / 2 - w / 2, 0, 1 - w) };
    update({ zooms: cfg.zooms.map((q, j) => (j === activeZoom ? nz : q)) });
  };
  const p = progress(time);
  const lerp = (a, b) => a + (b - a) * p;
  // which part of the camera frame is shown (same maths as `compose --cam-zoom/--cam-fx/--cam-fy`)
  const kw0 = (circle ? Math.min(cw, ch) : cw) / cfg.zoom, kh0 = (circle ? Math.min(cw, ch) : ch) / cfg.zoom;
  const cx0 = clamp(cfg.fx * cw - kw0 / 2, 0, cw - kw0), cy0 = clamp(cfg.fy * ch - kh0 / 2, 0, ch - kh0);
  const kwF = Math.min(cw, (ch * sw) / sh), khF = (kwF * sh) / sw; // full screen: cover the screen, centred on the focus point
  const cxF = clamp(cfg.fx * cw - kwF / 2, 0, cw - kwF), cyF = clamp(cfg.fy * ch - khF / 2, 0, ch - khF);
  const kw = lerp(kw0, kwF), kh = lerp(kh0, khF), cropX = lerp(cx0, cxF), cropY = lerp(cy0, cyF);
  // the camera box in fractions of the stage, and its corner radius (as a fraction of the stage width)
  const h0 = camH(cfg.w, cfg.shape);
  const bx = lerp(cfg.x, 0), by = lerp(cfg.y, 0), bw = lerp(cfg.w, 1), bh = lerp(h0, 1);
  const R0 = circle ? 0 : Math.min((cfg.radius / 100) * cfg.w, cfg.w / 2, (h0 * sh) / sw / 2);
  const R = ((circle ? Math.min(bw, (bh * sh) / sw) / 2 : R0)) * (1 - p);
  const camStyle = {
    position: "absolute", maxWidth: "none", objectFit: "fill", width: `${(cw / kw) * 100}%`, height: `${(ch / kh) * 100}%`,
    left: `${(-(cfg.mirror ? cw - kw - cropX : cropX) / kw) * 100}%`, top: `${(-cropY / kh) * 100}%`, transform: cfg.mirror ? "scaleX(-1)" : "none",
  };
  const cutTotal = cfg.cuts.reduce((n, c) => n + (c.end - c.start), 0);
  const exporting = busy && lastJob?.command === "compose";

  return (
    <div className="editor">
      <div className="stagecol">
        <div className="stage" ref={stageRef} style={{ aspectRatio: `${sw} / ${sh}`, maxWidth: `calc(72vh * ${sw / sh})` }} onClick={toggle}>
          <div className="zoomwrap" style={zoomStyle}>
            <video ref={screenRef} className="screen" muted playsInline preload="auto" src={`/media/${project.name}/screen.mp4`} />
            <AnnotationLayer
              groups={cfg.annotations} time={time} sw={sw} sh={sh} editing={annEditing} selected={activeItem} tool={tool} style={annStyle}
              onSelect={setActiveItem} onPatch={annPatch} onAdd={annAdd} onRemove={annRemove} onTool={setTool}
            />
          </div>
          {editingZoom && (
            <div className="zoomrect" style={{ left: `${editingZoom.x * 100}%`, top: `${editingZoom.y * 100}%`, width: `${editingZoom.w * 100}%`, height: `${editingZoom.w * 100}%` }}
              onPointerDown={zdrag("move")} onClick={(e) => e.stopPropagation()}>
              <span className="tag">{(1 / editingZoom.w).toFixed(1)}×</span>
              <span className="handle" onPointerDown={zdrag("resize")} />
            </div>
          )}
          {cfg.camera !== "none" && (
            <div
              className="cam"
              style={{
                left: `${bx * 100}%`, top: `${by * 100}%`, width: `${bw * 100}%`, height: `${bh * 100}%`,
                borderRadius: `${(R / bw) * 100}% / ${((R * sw) / sh / bh) * 100}%`,
                ...(p > 0 ? { pointerEvents: "none", boxShadow: "none" } : null),
              }}
              onPointerDown={drag("move")}
              onClick={(e) => e.stopPropagation()}
            >
              <video
                ref={camRef} key={cfg.camera} muted playsInline preload="auto" draggable={false}
                style={camStyle}
                src={`/media/${project.name}/${cfg.camera}?v=${v}`}
                onLoadedMetadata={(e) => { e.target.currentTime = audioRef.current?.currentTime ?? 0; }}
              />
              <span className="handle" onPointerDown={drag("resize")} />
            </div>
          )}
        </div>

        <div className="transport">
          <button onClick={toggle}>{playing ? "Pause" : "Play"}</button>
          <span className="time">{fmtT(time)} / {fmtT(duration)}{cutTotal > 0 && ` (${fmtT(duration - cutTotal)} after cuts)`}</span>
          <input type="range" min="0" max={duration || 0} step="0.01" value={Math.min(time, duration || 0)} onChange={(e) => seek(+e.target.value)} />
          <label className="vol">Vol<input type="range" min="0" max="1" step="0.05" value={volume} onChange={(e) => setVolume(+e.target.value)} /></label>
        </div>
        <audio
          ref={audioRef} src={audioSrc} preload="auto"
          onLoadedMetadata={(e) => {
            setDuration(e.target.duration);
            if (pendingTime.current != null) { e.target.currentTime = pendingTime.current; pendingTime.current = null; if (playingRef.current) e.target.play(); }
          }}
          onPlay={() => setPlay(true)} onPause={() => { if (pendingTime.current == null) setPlay(false); }} onEnded={() => setPlay(false)}
        />
        <Timeline project={project} duration={duration} time={time} cuts={cfg.cuts} fulls={cfg.fulls} fade={cfg.fade} hasCamera={cfg.camera !== "none"}
          zooms={cfg.zooms} zfade={cfg.zfade} activeZoom={activeZoom} onZooms={(zooms) => update({ zooms })} onZFade={(zfade) => update({ zfade })} onActiveZoom={setActiveZoom}
          anns={cfg.annotations} activeAnn={activeAnn} onAnns={(annotations) => update({ annotations })} onActiveAnn={setActiveAnn} onEditAnn={editAnn}
          sel={sel} onSel={setSel} onSelected={selected}
          onSeek={seek} onCuts={(cuts) => update({ cuts })} onFulls={(fulls) => update({ fulls })} onFade={(fade) => update({ fade })} />
        <p className="muted">Click the video or press Space to play/pause, ←/→ to skip 5 s. Drag the camera to move it, drag its corner handle to resize.</p>
      </div>

      <div className="settings">
        <section className="savebar">
          <button onClick={save} title="Save this project's edits (⌘S)">Save</button>
          <span className={saveState === "error" ? "error" : "muted"} role="status">
            {saveState === "saved" ? "✓ All changes saved" : saveState === "saving" ? "Saving…" : "Not saved: is the server running? Press Save to retry."}
          </span>
        </section>
        <ProjectName project={project} busy={busy} onRenamed={onRenamed} />
        <div className="settabs" role="tablist" aria-label="Editor settings">
          {TABS.map(([k, l]) => (
            <button key={k} type="button" role="tab" aria-selected={tab === k} className={"tab" + (tab === k ? " active" : "")} onClick={() => openTab(k)}>
              {k === "export" && exporting ? `${Math.round(lastJob.progress || 0)}%` : l}
            </button>
          ))}
        </div>
        {tab === "camera" && <section>
          <h2>Camera</h2>
          {[["none", "No camera"], ["webcam.mp4", "Original"], ["webcam_blurred.mp4", "Blurred background"]].map(([f, label]) => (
            <label key={f} className="check">
              <input type="radio" name="camera" checked={cfg.camera === f} disabled={f !== "none" && !has(f)} onChange={() => update({ camera: f })} />
              {label}{f !== "none" && !has(f) && <span className="muted"> (not generated)</span>}
            </label>
          ))}
        </section>}
        {tab === "audio" && <section>
          <h2>Audio</h2>
          {[["original", "Original", true], ["normalized", "Normalized (LUFS)", has("mic-audio_normalized.m4a")]].map(([f, label, ok]) => (
            <label key={f} className="check">
              <input type="radio" name="audio" checked={cfg.audio === f} disabled={!ok} onChange={() => switchAudio(f)} />
              {label}{!ok && <span className="muted"> (not generated)</span>}
            </label>
          ))}
        </section>}
        {tab === "camera" && <section>
          <h2>Picture in picture</h2>
          <div className="corners">
            <button className="tab" onClick={() => corner(false, false)}>↖</button>
            <button className="tab" onClick={() => corner(true, false)}>↗</button>
            <button className="tab" onClick={() => corner(false, true)}>↙</button>
            <button className="tab" onClick={() => corner(true, true)}>↘</button>
          </div>
          <div className="corners">
            <button className={"tab" + (!circle ? " active" : "")} onClick={() => update({ shape: "rect" })}>Rectangle</button>
            <button className={"tab" + (circle ? " active" : "")} onClick={() => update({ shape: "circle" })}>Circle</button>
          </div>
          <label>Size ({Math.round(cfg.w * 100)}% of width)<input type="range" min="0.08" max="1" step="0.01" value={cfg.w} onChange={(e) => update({ w: +e.target.value })} /></label>
          <label>Corner radius ({cfg.radius})<input type="range" min="0" max="50" step="1" disabled={circle} value={cfg.radius} onChange={(e) => update({ radius: +e.target.value })} /></label>
          {(
            <>
              <label>Camera zoom ({cfg.zoom.toFixed(1)}×)<input type="range" min="1" max="4" step="0.05" value={cfg.zoom} onChange={(e) => update({ zoom: +e.target.value })} /></label>
              <label>Move left / right<input type="range" min="0" max="1" step="0.01" value={cfg.fx} onChange={(e) => update({ fx: +e.target.value })} /></label>
              <label>Move up / down<input type="range" min="0" max="1" step="0.01" value={cfg.fy} onChange={(e) => update({ fy: +e.target.value })} /></label>
            </>
          )}
          <label className="check"><input type="checkbox" checked={cfg.mirror} onChange={(e) => update({ mirror: e.target.checked })} /> Mirror camera</label>
          <button className="tab" onClick={() => update({ x: defaults.x, y: defaults.y, w: defaults.w, mirror: defaults.mirror, shape: "rect", zoom: 1, fx: 0.5, fy: 0.5 })}>Reset to Reframed layout</button>
        </section>}
        {tab === "annotate" && <section>
          <h2>Annotations</h2>
          <div className="corners">
            {[["rect", "Rectangle"], ["arrow", "Arrow"], ["text", "Text"]].map(([k, l]) => (
              <button key={k} className={"tab" + (tool === k ? " active" : "")} onClick={() => { setTool(tool === k ? null : k); setActiveZoomRaw(null); }}>{l}</button>
            ))}
          </div>
          {selGroup ? (
            <p className="muted">Group {fmtT(selGroup.start)} – {fmtT(selGroup.end)}: {selGroup.items.length} item(s) share this duration. Pick a tool and drag on the video to add more; click an item to move or resize it.</p>
          ) : (
            <p className="muted">Pick a tool and draw on the video (it starts a group at the playhead), or select a range on the timeline first and draw: the annotation lasts as long as the selection. Items in the same group appear and disappear together.</p>
          )}
          <div className="swatches">
            {COLORS.map((c) => <button key={c} className={"swatch" + (sv("color") === c ? " on" : "")} style={{ background: c }} onClick={() => setStyle({ color: c })} title={c} />)}
          </div>
          {(!selItem || selItem.type !== "text") && <label>Line width ({sv("lw")} px)<input type="range" min="1" max="16" step="1" value={sv("lw")} onChange={(e) => setStyle({ lw: +e.target.value })} /></label>}
          {(!selItem || selItem.type === "rect") && <label className="check"><input type="checkbox" checked={!!sv("fill")} onChange={(e) => setStyle({ fill: e.target.checked })} /> Rectangle: light fill</label>}
          {(!selItem || selItem.type === "text") && (
            <>
              <label>Text size ({Math.round(sv("size") * 100)}% of height)<input type="range" min="0.02" max="0.2" step="0.005" value={sv("size")} onChange={(e) => setStyle({ size: +e.target.value })} /></label>
              <label className="check"><input type="checkbox" checked={sv("bg") !== false} onChange={(e) => setStyle({ bg: e.target.checked })} /> Text: background box</label>
            </>
          )}
          {selItem?.type === "text" && <textarea key={selItem.id} autoFocus rows={3} value={selItem.text} onChange={(e) => annPatch(selGroup.id, selItem.id, { text: e.target.value })} />}
          <div className="corners">
            <button className="tab" disabled={!selItem} onClick={() => annRemove(selGroup.id, selItem.id)}>Delete item</button>
            <button className="tab" disabled={!selGroup} onClick={() => setActiveAnn(null)}>Done</button>
          </div>
        </section>}
        {tab === "zoom" && <section>
          <h2>Screen zoom</h2>
          {editingZoom ? (
            <>
              <p className="muted">Drag the rectangle over the part of the screen to zoom into; drag its corner to resize (the aspect ratio stays the same). Play to see the result.</p>
              <label>Zoom ({(1 / editingZoom.w).toFixed(1)}×)<input type="range" min="1" max="10" step="0.1" value={1 / editingZoom.w} onChange={(e) => setZoomW(1 / +e.target.value)} /></label>
              <button className="tab" onClick={() => update({ zooms: cfg.zooms.map((q, j) => (j === activeZoom ? { ...q, x: 0.25, y: 0.25, w: 0.5 } : q)) })}>Reset area</button>
              <button className="tab" onClick={() => setActiveZoom(null)}>Done</button>
            </>
          ) : (
            <p className="muted">{cfg.zooms.length ? "Click ⌕ on a zoom range (or its chip) to choose the zoomed area." : "Select a range on the timeline and press “Zoom screen” (Z). The screen zooms into an area and back out; the camera stays where it is."}</p>
          )}
        </section>}
        {tab === "export" && <section>
          <h2>Export</h2>
          {!exportOpen && !exporting && <button disabled={busy} title={busy ? "Another job is running" : undefined} onClick={() => setExportOpen(true)}>Export…</button>}
          {exportOpen && !exporting && (
            <div className="exportform">
              <label>Resolution
                <select value={ex.height} onChange={setExport("height")}>
                  <option value={0}>Same as recording ({sw}×{sh})</option>
                  <option value={2160}>2160p (4K)</option>
                  <option value={1440}>1440p</option>
                  <option value={1080}>1080p</option>
                  <option value={720}>720p</option>
                </select>
              </label>
              <label>Frame rate
                <select value={ex.fps} onChange={setExport("fps")}>
                  <option value={30}>30 fps (fastest export)</option>
                  <option value={60}>60 fps</option>
                  <option value={0}>Same as recording (slowest)</option>
                  <option value={24}>24 fps</option>
                </select>
              </label>
              <label>Format
                <select value={ex.codec} onChange={setExport("codec")}>
                  <option value="h264">H.264 (most compatible)</option>
                  <option value="hevc">HEVC / H.265 (smaller file)</option>
                </select>
              </label>
              <label>Quality
                <select value={ex.quality} onChange={setExport("quality")}>
                  <option value="high">High</option>
                  <option value="medium">Medium</option>
                  <option value="low">Low (small file)</option>
                </select>
              </label>
              <label>Encoder
                <select value={ex.encoder} onChange={setExport("encoder")}>
                  <option value="x264">Software (recommended)</option>
                  <option value="videotoolbox">Apple hardware (low CPU use, larger file)</option>
                </select>
              </label>
              <button disabled={busy} title={busy ? "Another job is running" : undefined} onClick={startExport}>Start export</button>
              <button className="tab" onClick={() => setExportOpen(false)}>Cancel</button>
            </div>
          )}
          {exporting && (
            <div>
              <div className="bar"><div style={{ width: `${lastJob.progress || 0}%` }} /></div>
              <p className="muted">Exporting… {Math.round(lastJob.progress || 0)}%</p>
              <button className="tab" onClick={() => onCancel(lastJob.id)}>Cancel export</button>
            </div>
          )}
          {!exporting && lastJob?.command === "compose" && lastJob.project === project.name && (
            <p className={lastJob.status === "failed" ? "error" : "muted"}>
              Last export: {lastJob.status}.{" "}
              {lastJob.status === "done" && <a href={`/media/${project.name}/${encodeURIComponent(project.exportFile)}?v=${lastJob.endedAt}`} target="_blank" rel="noreferrer">Open {project.exportFile}</a>}
              {lastJob.status === "failed" && <span> {lastJob.log.trim().split("\n").slice(-2).join(" ")}</span>}
            </p>
          )}
          <p className="muted">Writes extracted/{project.title}/{project.exportFile} with the selected camera, audio, position, size, shape, cuts, full-screen camera ranges, screen zooms and annotations.</p>
        </section>}
      </div>
    </div>
  );
}
