import { useEffect, useRef, useState } from "react";

// Sequence tab: pick the recordings to join, in order, and create one new project from them to edit.
const fmtT = (t = 0) => `${Math.floor(t / 60)}:${String(Math.round(t % 60)).padStart(2, "0")}`;
const fmtDate = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "–");
const duration = (p) => (p?.trim ? p.trim[1] - p.trim[0] : null);

export default function Sequence({ projects: all, busy, job, onRun, onCancel, onOpen }) {
  const projects = all.filter((p) => !p.sequence); // sequences already created are not ingredients
  const [items, setItems] = useState(null); // saved order: [{name, include}]
  const [saved, setSaved] = useState(true);
  const [dragFrom, setDragFrom] = useState(null);
  const loaded = useRef(false);

  const byName = Object.fromEntries(projects.map((p) => [p.name, p]));
  // rows = saved order, plus any recording that is new since the list was saved (appended)
  const rows = (items || []).filter((it) => byName[it.name]);
  for (const p of projects) if (!rows.some((r) => r.name === p.name)) rows.push({ name: p.name, include: true });

  useEffect(() => {
    fetch("/api/sequence").then((r) => r.json()).then((d) => setItems(d.items));
  }, []);

  // autosave the order and the selection (debounced)
  useEffect(() => {
    if (!items) return;
    if (!loaded.current) { loaded.current = true; return; }
    setSaved(false);
    const t = setTimeout(() => {
      fetch("/api/sequence", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items: rows }) })
        .then(() => setSaved(true));
    }, 400);
    return () => clearTimeout(t);
  }, [items]);

  const set = (next) => setItems(next);
  const move = (from, to) => {
    if (from == null || to < 0 || to >= rows.length || from === to) return;
    const next = [...rows];
    const [x] = next.splice(from, 1);
    next.splice(to, 0, x);
    set(next);
  };
  const toggle = (name) => set(rows.map((r) => (r.name === name ? { ...r, include: !r.include } : r)));
  const setAll = (include) => set(rows.map((r) => ({ ...r, include })));
  const dateOrder = () => set([...rows].sort((a, b) => Date.parse(byName[a.name].createdAt) - Date.parse(byName[b.name].createdAt)));

  const picked = rows.filter((r) => r.include);
  const total = picked.reduce((n, r) => n + (duration(byName[r.name]) || 0), 0);
  const running = job?.status === "running";
  // recordings can only be joined when they have the same screen size and all or none have a camera
  const size = (p) => (p?.screenSize ? `${p.screenSize.width}×${p.screenSize.height}` : "?");
  const kinds = [...new Set(picked.map((r) => `${size(byName[r.name])} ${byName[r.name].webcamSize ? "with" : "without"} camera`))];

  return (
    <div className="seqwrap">
      <section>
        <h2>Recordings in order</h2>
        <p className="muted">
          Tick the recordings to include and drag them (or use the arrows) into the order they should play. New recordings are added at the bottom.
          {" "}Default order: oldest recording first. {saved ? "Order saved." : "Saving…"}
        </p>
        <div className="seqselect">
          <button className="tab" disabled={picked.length === rows.length} onClick={() => setAll(true)}>Select all</button>
          <button className="tab" disabled={!picked.length} onClick={() => setAll(false)}>Unselect all</button>
        </div>
        <div className="seqlist">
          {rows.map((r, i) => {
            const p = byName[r.name];
            return (
              <div
                key={r.name}
                className={"seqrow" + (r.include ? "" : " off") + (dragFrom === i ? " dragging" : "")}
                draggable
                onDragStart={() => setDragFrom(i)}
                onDragEnd={() => setDragFrom(null)}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => { e.preventDefault(); move(dragFrom, i); setDragFrom(null); }}
              >
                <span className="grip" title="Drag to reorder">⋮⋮</span>
                <span className="seqnum">{r.include ? picked.indexOf(r) + 1 : "–"}</span>
                <label className="check seqcheck">
                  <input type="checkbox" checked={r.include} onChange={() => toggle(r.name)} />
                  <b>{p.title}</b>
                </label>
                <span className="muted seqmeta">
                  {fmtDate(p?.createdAt)} · {duration(p) != null ? fmtT(duration(p)) : "?"} · {size(p)} · {p?.webcamSize ? "camera" : "no camera"}
                </span>
                <span className="seqbtns">
                  <button className="tab" title="Move up" disabled={i === 0} onClick={() => move(i, i - 1)}>↑</button>
                  <button className="tab" title="Move down" disabled={i === rows.length - 1} onClick={() => move(i, i + 1)}>↓</button>
                </span>
              </div>
            );
          })}
          {!rows.length && <p className="muted">No .frm recordings found.</p>}
        </div>
        <div className="seqsummary">
          <span className="muted">{picked.length} of {rows.length} selected · total {fmtT(total)}{picked.some((r) => duration(byName[r.name]) == null) ? " (+ unknown)" : ""}</span>
          <button className="tab" disabled={rows.length < 2} onClick={dateOrder}>Sort by date (oldest first)</button>
        </div>
      </section>

      <section>
        <h2>Create sequence</h2>
        <p className="muted">
          Joins the selected recordings, in this order, into a new project. Nothing is rendered: you then edit the whole sequence in the
          Editor (cuts, zooms, annotations, camera) and export it once. The original recordings are not changed, and edits you made on them
          are not carried over.
        </p>
        {kinds.length > 1 && <p className="error">These recordings cannot be joined, they must all match: {kinds.join(", ")}.</p>}
        {running ? (
          <div>
            <div className="bar"><div style={{ width: `${job.progress || 0}%` }} /></div>
            <p className="muted">Creating… {Math.round(job.progress || 0)}%</p>
            <button className="tab" onClick={() => onCancel(job.id)}>Cancel</button>
          </div>
        ) : (
          <button disabled={busy || picked.length < 2 || kinds.length > 1} onClick={() => onRun({ items: picked.map((r) => r.name) })}>Create sequence</button>
        )}
        {job?.status === "done" && all.some((p) => p.name === job.project) && (
          <p>Created <b>{job.project}</b>. <button onClick={() => onOpen(job.project)}>Open in Editor</button></p>
        )}
        {job?.status === "cancelled" && <p className="muted">Cancelled, nothing was created.</p>}
        {job?.status === "failed" && <><p className="error">The sequence could not be created.</p><pre className="log">{job.log}</pre></>}
      </section>
    </div>
  );
}
