import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { uid } from "./Annotations.jsx";

const fmtT = (t = 0) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, "0")}`;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// merge overlapping / touching ranges
export const mergeCuts = (cuts) => {
  const out = [];
  for (const c of [...cuts].sort((a, b) => a.start - b.start)) {
    const last = out[out.length - 1];
    if (last && c.start <= last.end + 0.01) last.end = Math.max(last.end, c.end);
    else out.push({ ...c });
  }
  return out;
};

export default function Timeline({ project, duration, time, cuts, fulls, fade, hasCamera, zooms, zfade, activeZoom, onSeek, onCuts, onFulls, onFade, onZooms, onZFade, onActiveZoom, anns, activeAnn, onAnns, onActiveAnn, onEditAnn, sel, onSel: setSel, onSelected }) {
  const [peaks, setPeaks] = useState(null);
  const [zoom, setZoom] = useState(1);
  const [width, setWidth] = useState(0);
  const [dragEnd, setDragEnd] = useState(0);
  const [msg, setMsg] = useState('');
  const innerRef = useRef(), canvasRef = useRef(), scrollRef = useRef(), dragging = useRef(false);

  useEffect(() => {
    fetch(`/api/waveform/${project.name}`).then((r) => (r.ok ? r.json() : null)).then(setPeaks).catch(() => setPeaks(null));
  }, [project.name]);

  useEffect(() => {
    const ro = new ResizeObserver(([e]) => setWidth(e.contentRect.width));
    ro.observe(innerRef.current);
    return () => ro.disconnect();
  }, []);

  // draw the waveform (only when data / size changes; playhead, cuts and selection are plain divs)
  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv || !width) return;
    const dpr = window.devicePixelRatio || 1;
    const W = Math.min(16000, Math.round(width * dpr)), H = Math.round(96 * dpr);
    cv.width = W; cv.height = H;
    const g = cv.getContext("2d");
    g.clearRect(0, 0, W, H);
    if (!peaks?.peaks?.length) return;
    const p = peaks.peaks, max = Math.max(0.05, ...p);
    g.fillStyle = getComputedStyle(cv).color;
    for (let x = 0; x < W; x++) {
      const i0 = Math.floor((x / W) * p.length), i1 = Math.max(i0 + 1, Math.floor(((x + 1) / W) * p.length));
      let m = 0;
      for (let i = i0; i < i1 && i < p.length; i++) m = Math.max(m, p[i]);
      const h = Math.max(1, Math.pow(m / max, 0.7) * (H - 4)); // slight boost so quiet speech is still visible
      g.fillRect(x, (H - h) / 2, 1, h);
    }
  }, [peaks, width]);

  const total = duration || peaks?.duration || 0;
  const parts = project.parts || []; // the recordings a sequence was joined from: {name, start, duration}
  const current = parts.reduce((n, p, i) => (p.start <= time + 0.02 ? i : n), 0);

  // Zoom 1 = the whole clip fits. Zooming keeps the playhead centred; while playing zoomed-in, follow it.
  const centre = () => {
    const sc = scrollRef.current;
    if (sc && total) sc.scrollLeft = (time / total) * sc.scrollWidth - sc.clientWidth / 2;
  };
  useLayoutEffect(centre, [zoom]);
  useEffect(() => {
    const sc = scrollRef.current;
    if (!sc || zoom === 1 || !total || dragging.current) return;
    const x = (time / total) * sc.scrollWidth;
    if (x < sc.scrollLeft || x > sc.scrollLeft + sc.clientWidth) centre();
  }, [time]);
  const pct = (t) => `${(clamp(t / (total || 1), 0, 1)) * 100}%`;
  const timeAt = (clientX) => {
    const r = innerRef.current.getBoundingClientRect();
    return clamp((clientX - r.left) / r.width, 0, 1) * total;
  };

  const down = (e) => {
    if (e.button !== 0 || !total) return;
    setMsg('');
    const x0 = e.clientX, t0 = timeAt(x0);
    let dragged = false, range = null;
    dragging.current = true;
    const move = (ev) => {
      if (!dragged && Math.abs(ev.clientX - x0) < 4) return;
      dragged = true;
      const t1 = timeAt(ev.clientX);
      range = { a: Math.min(t0, t1), b: Math.max(t0, t1) };
      setSel(range);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      dragging.current = false;
      if (!dragged) { setSel(null); onSeek(t0); } else onSelected(range);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  // drag the left / right edge of a cut, a full-screen range or the current selection
  const MIN = 0.1;
  const dragEdge = (kind, idx, edge) => (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    dragging.current = true;
    const list = kind === "cut" ? cuts : kind === "full" ? fulls : kind === "zoom" ? zooms : null;
    const set = kind === "cut" ? onCuts : kind === "full" ? onFulls : onZooms;
    if (kind === "zoom") onActiveZoom(idx);
    // zoom ranges must not overlap: they stop at their neighbours
    const lim = kind === "zoom" ? [idx > 0 ? list[idx - 1].end : 0, idx < list.length - 1 ? list[idx + 1].start : total] : [0, total];
    const base = kind === "sel" ? sel : list[idx];
    const lo = kind === "sel" ? "a" : "start", hi = kind === "sel" ? "b" : "end";
    const apply = (r) => (kind === "sel" ? setSel(r) : set(list.map((x, i) => (i === idx ? r : x))));
    const move = (ev) => {
      const t = +clamp(timeAt(ev.clientX), lim[0], lim[1]).toFixed(3);
      apply(edge === "l" ? { ...base, [lo]: Math.min(t, base[hi] - MIN) } : { ...base, [hi]: Math.max(t, base[lo] + MIN) });
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      dragging.current = false;
      setDragEnd((n) => n + 1); // lets the merge effect run now that the drag is over
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const cut = () => {
    if (!sel || sel.b - sel.a < 0.05) return;
    onCuts(mergeCuts([...cuts, { start: +sel.a.toFixed(3), end: +sel.b.toFixed(3) }]));
    setSel(null);
  };
  useEffect(() => { // overlapping ranges (after a drag) are merged once the drag is over
    if (dragging.current) return;
    const m = mergeCuts(cuts), f = mergeCuts(fulls);
    if (m.length !== cuts.length) onCuts(m);
    if (f.length !== fulls.length) onFulls(f);
  }, [cuts, fulls, dragEnd]);
  const restore = (c) => onCuts(cuts.filter((x) => x !== c));
  const addFull = () => {
    if (!sel || sel.b - sel.a < 0.05) return;
    onFulls(mergeCuts([...fulls, { start: +sel.a.toFixed(3), end: +sel.b.toFixed(3) }]));
    setSel(null);
  };
  const addZoom = () => {
    if (!sel || sel.b - sel.a < 0.2) return;
    const a = +sel.a.toFixed(3), b = +sel.b.toFixed(3);
    if (zooms.some((z) => a < z.end && b > z.start)) { setMsg("Zoom ranges can't overlap – adjust the selection."); return; }
    const next = [...zooms, { start: a, end: b, x: 0.25, y: 0.25, w: 0.5 }].sort((p, q) => p.start - q.start);
    onZooms(next);
    onActiveZoom(next.findIndex((z) => z.start === a));
    setSel(null);
    setMsg("");
  };
  const removeZoom = (i) => {
    onZooms(zooms.filter((_, j) => j !== i));
    onActiveZoom(activeZoom === i ? null : activeZoom > i ? activeZoom - 1 : activeZoom);
  };
  // ---- annotation lane: groups may overlap in time, so they are packed into rows ----
  const placed = [], rowEnd = [];
  for (const g of [...anns].sort((p, q) => p.start - q.start)) {
    let row = rowEnd.findIndex((e) => e <= g.start);
    if (row < 0) row = rowEnd.length;
    rowEnd[row] = g.end;
    placed.push({ g, row });
  }
  const laneRows = Math.max(1, rowEnd.length);
  const bandLabel = (g) => {
    const n = (k) => g.items.filter((i) => i.type === k).length;
    const parts = [n("rect") && `▭${n("rect")}`, n("arrow") && `➚${n("arrow")}`, n("text") && `T${n("text")}`].filter(Boolean);
    return parts.length ? parts.join(" ") : "empty";
  };
  const addAnn = () => {
    if (!sel || sel.b - sel.a < 0.2) return;
    const g = { id: uid(), start: +sel.a.toFixed(3), end: +sel.b.toFixed(3), items: [] };
    onAnns([...anns, g]);
    onEditAnn(g);
    setSel(null);
  };
  const removeAnn = (id) => {
    onAnns(anns.filter((g) => g.id !== id));
    if (activeAnn === id) onActiveAnn(null);
  };
  const dragBand = (g, mode) => (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const t0 = timeAt(e.clientX), g0 = { ...g };
    let moved = false;
    dragging.current = true;
    const mv = (ev) => {
      const dt = timeAt(ev.clientX) - t0;
      if (!moved && Math.abs(ev.clientX - e.clientX) < 4) return;
      moved = true;
      let { start, end } = g0;
      if (mode === "l") start = clamp(g0.start + dt, 0, g0.end - MIN);
      else if (mode === "r") end = clamp(g0.end + dt, g0.start + MIN, total);
      else { const len = g0.end - g0.start, s0 = clamp(g0.start + dt, 0, total - len); start = s0; end = s0 + len; }
      onAnns(anns.map((x) => (x.id === g.id ? { ...x, start: +start.toFixed(3), end: +end.toFixed(3) } : x)));
    };
    const up = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      dragging.current = false;
      if (!moved) { if (g.id === activeAnn && mode === "m") onActiveAnn(null); else onEditAnn(g); }
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
  };
  const removeFull = (c) => onFulls(fulls.filter((x) => x !== c));

  useEffect(() => {
    const key = (e) => {
      if (["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName)) return;
      if (sel && (e.key === "x" || e.key === "Delete" || e.key === "Backspace")) { e.preventDefault(); cut(); }
      if (sel && e.key === "z") { e.preventDefault(); addZoom(); }
      if (sel && e.key === "a") { e.preventDefault(); addAnn(); }
      if (sel && hasCamera && e.key === "f") { e.preventDefault(); addFull(); }
      if (e.key === "Escape") setSel(null);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });

  return (
    <div className="timeline">
      <div className="tlbar">
        <b>Timeline</b>
        <button disabled={!sel} onClick={cut}>Cut selection</button>
        <button disabled={!sel} onClick={addAnn} title="Add rectangles, arrows and text over the selection (key A)">Add annotation</button>
        <button disabled={!sel} onClick={addZoom} title="Zoom into a part of the screen in the selection (key Z)">Zoom screen</button>
        <button disabled={!sel || !hasCamera} onClick={addFull} title="Show the camera full screen in the selection (key F)">Full-screen camera</button>
        <button className="tab" disabled={!sel} onClick={() => onSeek(sel.a)}>Go to start</button>
        <button className="tab" disabled={!sel} onClick={() => setSel(null)}>Clear</button>
        <span className="muted">{msg ? <b className="error">{msg}</b> : sel ? `Selected ${fmtT(sel.a)} – ${fmtT(sel.b)} (${(sel.b - sel.a).toFixed(1)} s)` : "Drag on the waveform to select, click to seek"}</span>
        <label className="vol">Zoom<input type="range" min="1" max="40" step="0.5" value={zoom} onChange={(e) => setZoom(+e.target.value)} /></label>
      </div>
      <div className="tlscroll" ref={scrollRef}>
        <div className="tlinner" ref={innerRef} style={{ width: `${zoom * 100}%` }}>
          {parts.length > 0 && (
            <div className="tlparts">
              {parts.map((p, i) => (
                <button
                  key={i} className={"tlpart" + (i === current ? " current" : "")}
                  style={{ left: pct(p.start), width: `calc(${pct(p.start + p.duration)} - ${pct(p.start)})` }}
                  title={`Recording ${i + 1} of ${parts.length}: ${p.name}\n${fmtT(p.start)} – ${fmtT(p.start + p.duration)} (${fmtT(p.duration)})\nClick to go to its start`}
                  onClick={(e) => { e.currentTarget.blur(); onSeek(p.start); }}
                ><span><b>{i + 1}</b> {p.name}</span></button>
              ))}
            </div>
          )}
          <div className="tlwave" onPointerDown={down}>
          <canvas ref={canvasRef} />
          {cuts.map((c, i) => (
            <div key={i} className="tlcut" style={{ left: pct(c.start), width: `calc(${pct(c.end)} - ${pct(c.start)})` }} title={`Cut ${fmtT(c.start)} – ${fmtT(c.end)}`}>
              <span className="edge l" onPointerDown={dragEdge("cut", i, "l")} /><span className="edge r" onPointerDown={dragEdge("cut", i, "r")} />
              <button title="Remove this cut (restore the section)" onPointerDown={(e) => e.stopPropagation()} onClick={() => restore(c)}>✕</button>
            </div>
          ))}
          {fulls.map((c, i) => (
            <div key={i} className="tlfull" style={{ left: pct(c.start), width: `calc(${pct(c.end)} - ${pct(c.start)})` }} title={`Full-screen camera ${fmtT(c.start)} – ${fmtT(c.end)}`}>
              <span className="edge l" onPointerDown={dragEdge("full", i, "l")} /><span className="edge r" onPointerDown={dragEdge("full", i, "r")} />
              <button title="Remove this full-screen range" onPointerDown={(e) => e.stopPropagation()} onClick={() => removeFull(c)}>✕</button>
            </div>
          ))}
          {zooms.map((z, i) => (
            <div key={i} className={"tlzoom" + (i === activeZoom ? " active" : "")} style={{ left: pct(z.start), width: `calc(${pct(z.end)} - ${pct(z.start)})` }} title={`Zoom ${fmtT(z.start)} – ${fmtT(z.end)}`}>
              <span className="edge l" onPointerDown={dragEdge("zoom", i, "l")} /><span className="edge r" onPointerDown={dragEdge("zoom", i, "r")} />
              <button className="sel" title="Choose the zoomed area" onPointerDown={(e) => e.stopPropagation()} onClick={() => onActiveZoom(i === activeZoom ? null : i)}>⌕</button>
              <button title="Remove this zoom" onPointerDown={(e) => e.stopPropagation()} onClick={() => removeZoom(i)}>✕</button>
            </div>
          ))}
          {sel && (
            <div className="tlsel" style={{ left: pct(sel.a), width: `calc(${pct(sel.b)} - ${pct(sel.a)})` }}>
              <span className="edge l" onPointerDown={dragEdge("sel", 0, "l")} /><span className="edge r" onPointerDown={dragEdge("sel", 0, "r")} />
            </div>
          )}
          {!peaks && <span className="muted tlmsg">Loading waveform…</span>}
          </div>
          <div className="tlann" style={{ height: laneRows * 24 + 6 }} title="Annotations">
            {!anns.length && <span className="muted tlmsg">Annotations: select a range above and press “Add annotation”</span>}
            {placed.map(({ g, row }) => (
              <div
                key={g.id}
                className={"tlband" + (g.id === activeAnn ? " active" : "") + (g.items.length ? "" : " empty")}
                style={{ left: pct(g.start), width: `calc(${pct(g.end)} - ${pct(g.start)})`, top: row * 24 + 3 }}
                title={`${g.items.length} item(s) ${fmtT(g.start)} – ${fmtT(g.end)} (drag to move, drag edges to resize)`}
                onPointerDown={dragBand(g, "m")}
              >
                <span className="edge l" onPointerDown={dragBand(g, "l")} /><span className="edge r" onPointerDown={dragBand(g, "r")} />
                <span className="lbl">{bandLabel(g)}</span>
                <button title="Remove this annotation group" onPointerDown={(e) => e.stopPropagation()} onClick={() => removeAnn(g.id)}>✕</button>
              </div>
            ))}
          </div>
          {parts.slice(1).map((p, i) => <div key={i} className="tljoin" style={{ left: pct(p.start) }} />)}
          <div className="tlhead" style={{ left: pct(time) }} />
        </div>
      </div>
      <div className="cutlist">
        <span className="muted">Annotations:</span>
        {anns.map((g) => (
          <span key={g.id} className={"chip ann" + (g.id === activeAnn ? " active" : "")}>
            <a onClick={() => (g.id === activeAnn ? onActiveAnn(null) : onEditAnn(g))} title="Edit this group">{fmtT(g.start)} – {fmtT(g.end)} · {bandLabel(g)}</a>
            <button title="Remove" onClick={() => removeAnn(g.id)}>✕</button>
          </span>
        ))}
        {anns.length === 0 && <span className="muted">none</span>}
        {anns.length > 0 && <button className="tab" onClick={() => { onAnns([]); onActiveAnn(null); }}>Remove all</button>}
      </div>
      <div className="cutlist">
        <span className="muted">Zoom:</span>
        {zooms.map((z, i) => (
          <span key={i} className={"chip zoom" + (i === activeZoom ? " active" : "")}>
            <a onClick={() => { onActiveZoom(i === activeZoom ? null : i); onSeek(Math.max(0, z.start - 1)); }} title="Choose the zoomed area">{fmtT(z.start)} – {fmtT(z.end)} · {(1 / z.w).toFixed(1)}×</a>
            <button title="Remove" onClick={() => removeZoom(i)}>✕</button>
          </span>
        ))}
        {zooms.length === 0 && <span className="muted">none – select a range and press “Zoom screen” (Z)</span>}
        <label className="vol">Zoom in/out {zfade.toFixed(1)} s
          <input type="range" min="0" max="3" step="0.1" value={zfade} onChange={(e) => onZFade(+e.target.value)} />
        </label>
        {zooms.length > 0 && <button className="tab" onClick={() => { onZooms([]); onActiveZoom(null); }}>Remove all</button>}
      </div>
      {(fulls.length > 0 || hasCamera) && (
        <div className="cutlist">
          <span className="muted">Full-screen camera:</span>
          {fulls.map((c, i) => (
            <span key={i} className="chip full">
              <a onClick={() => onSeek(Math.max(0, c.start - 1))} title="Play from 1 s before">{fmtT(c.start)} – {fmtT(c.end)}</a>
              <button title="Remove" onClick={() => removeFull(c)}>✕</button>
            </span>
          ))}
          {fulls.length === 0 && <span className="muted">none – select a range and press “Full-screen camera” (F)</span>}
          <label className="vol">Transition {fade.toFixed(1)} s
            <input type="range" min="0" max="3" step="0.1" value={fade} onChange={(e) => onFade(+e.target.value)} />
          </label>
          {fulls.length > 0 && <button className="tab" onClick={() => onFulls([])}>Remove all</button>}
        </div>
      )}
      {cuts.length > 0 && (
        <div className="cutlist">
          <span className="muted">Cuts:</span>
          {cuts.map((c, i) => (
            <span key={i} className="chip">
              <a onClick={() => onSeek(Math.max(0, c.start - 2))} title="Play from 2 s before this cut">{fmtT(c.start)} – {fmtT(c.end)}</a>
              <button title="Restore this part" onClick={() => restore(c)}>✕</button>
            </span>
          ))}
          <button className="tab" onClick={() => onCuts([])}>Restore all</button>
        </div>
      )}
    </div>
  );
}
