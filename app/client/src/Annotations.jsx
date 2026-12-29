import { useRef } from "react";

export const uid = () => Math.random().toString(36).slice(2, 10);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

export const COLORS = ["#ef4444", "#facc15", "#22c55e", "#3b82f6", "#ffffff", "#111111"];

// Opacity of a group at time t: short linear fade in / out (same as the 0.2 s `fade` in `compose --annotations`)
export const groupOpacity = (g, t) => {
  if (t < g.start || t >= g.end) return 0;
  const d = Math.min(0.2, (g.end - g.start) / 2);
  return clamp(Math.min((t - g.start) / d, (g.end - t) / d), 0, 1);
};

// Is t inside the group? (with a small tolerance, as the audio clock does not land exactly on the asked time)
export const inGroup = (g, t) => t >= g.start - 0.05 && t <= g.end + 0.05;
// A moment near the start of a range where a group is already fully visible
export const visibleFrom = (start, end) => start + Math.min(0.2, (end - start) / 2);

const isLight = (hex) => {
  const n = parseInt(hex.slice(1), 16);
  return 0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255) > 140;
};

// Geometry shared with tools/reframed.py `render_annotations` (line widths are in screen pixels, sw x sh)
function Arrow({ it, sw, sh, hit }) {
  const x1 = it.x1 * sw, y1 = it.y1 * sh, x2 = it.x2 * sw, y2 = it.y2 * sh;
  const len = Math.max(Math.hypot(x2 - x1, y2 - y1), 1e-6), ux = (x2 - x1) / len, uy = (y2 - y1) / len;
  const hl = Math.min(it.lw * 4 + 14, len), hw = it.lw * 3 + 10;
  const bx = x2 - ux * hl, by = y2 - uy * hl;
  return (
    <>
      <line x1={x1} y1={y1} x2={bx} y2={by} stroke={it.color} strokeWidth={it.lw} />
      <circle cx={x1} cy={y1} r={it.lw / 2} fill={it.color} />
      <polygon points={`${x2},${y2} ${bx - (uy * hw) / 2},${by + (ux * hw) / 2} ${bx + (uy * hw) / 2},${by - (ux * hw) / 2}`} fill={it.color} />
      {hit && <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="transparent" strokeWidth={Math.max(it.lw, 28)} pointerEvents="stroke" {...hit} />}
    </>
  );
}

/**
 * Draws the annotation groups that are visible at `time` (and the group being edited).
 * Lives inside the zoomed screen wrapper, so annotations zoom together with the screen.
 * While `editing`, items can be selected, moved and resized, and new ones drawn with `tool`.
 */
export default function AnnotationLayer({ groups, time, sw, sh, editing, selected, tool, style, onSelect, onPatch, onAdd, onRemove, onTool }) {
  const ref = useRef();
  const frac = (e) => {
    const r = ref.current.getBoundingClientRect();
    return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
  };
  const track = (move, up) => {
    const m = (ev) => move(ev);
    const u = (ev) => { window.removeEventListener("pointermove", m); window.removeEventListener("pointerup", u); up?.(ev); };
    window.addEventListener("pointermove", m);
    window.addEventListener("pointerup", u);
  };

  const editingGroup = editing ? groups.find((g) => g.id === editing) : null;

  // draw a new item on empty space
  const draw = (e) => {
    if (!editing) return;
    e.stopPropagation();
    if (!tool) { onSelect(null); return; }
    e.preventDefault();
    const [x0, y0] = frac(e);
    const id = uid();
    const base = { id, color: style.color, lw: style.lw };
    let item;
    if (tool === "rect") item = { ...base, type: "rect", x: x0, y: y0, w: 0, h: 0, fill: style.fill };
    else if (tool === "arrow") item = { ...base, type: "arrow", x1: x0, y1: y0, x2: x0, y2: y0 };
    else item = { id, type: "text", color: style.color, lw: style.lw, x: x0, y: y0, text: "Text", size: style.size, bg: style.bg };
    const gid = onAdd(item);
    onSelect(id);
    if (tool === "text") { onTool(null); return; }
    track(
      (ev) => {
        const [x, y] = frac(ev);
        onPatch(gid, id, tool === "rect" ? { x: Math.min(x, x0), y: Math.min(y, y0), w: Math.abs(x - x0), h: Math.abs(y - y0) } : { x2: x, y2: y });
      },
      (ev) => {
        const [x, y] = frac(ev);
        if (Math.hypot((x - x0) * sw, (y - y0) * sh) < 12) onRemove(gid, id); // a click, not a drag
        onTool(null);
      },
    );
  };

  // move a selected item
  const move = (g, it) => (e) => {
    if (!editing || tool) return;
    e.preventDefault();
    e.stopPropagation();
    onSelect(it.id);
    const [x0, y0] = frac(e), o = { ...it };
    track((ev) => {
      const [x, y] = frac(ev), dx = x - x0, dy = y - y0;
      onPatch(g.id, it.id, it.type === "arrow" ? { x1: o.x1 + dx, y1: o.y1 + dy, x2: o.x2 + dx, y2: o.y2 + dy } : { x: o.x + dx, y: o.y + dy });
    });
  };
  // resize handles
  const handle = (g, it, which) => (e) => {
    e.preventDefault();
    e.stopPropagation();
    track((ev) => {
      const [x, y] = frac(ev);
      if (it.type === "arrow") return onPatch(g.id, it.id, which === "a" ? { x1: x, y1: y } : { x2: x, y2: y });
      // rect: the corner opposite to the dragged one stays put
      const ox = which.includes("w") ? it.x + it.w : it.x, oy = which.includes("n") ? it.y + it.h : it.y;
      onPatch(g.id, it.id, { x: Math.min(x, ox), y: Math.min(y, oy), w: Math.abs(x - ox), h: Math.abs(y - oy) });
    });
  };

  const visible = groups
    .map((g) => ({ g, op: g.id === editing && inGroup(g, time) ? 1 : groupOpacity(g, time) }))
    .filter((v) => v.op > 0);

  const sel = editingGroup?.items.find((i) => i.id === selected);
  const pts = !sel ? [] : sel.type === "rect"
    ? [["nw", sel.x, sel.y], ["ne", sel.x + sel.w, sel.y], ["sw", sel.x, sel.y + sel.h], ["se", sel.x + sel.w, sel.y + sel.h]]
    : sel.type === "arrow" ? [["a", sel.x1, sel.y1], ["b", sel.x2, sel.y2]] : [];

  return (
    <div ref={ref} className="annlayer" style={{ pointerEvents: editing ? "auto" : "none", cursor: tool ? "crosshair" : "default" }} onPointerDown={draw} onClick={(e) => editing && e.stopPropagation()}>
      {visible.map(({ g, op }) => (
        <div key={g.id} style={{ position: "absolute", inset: 0, opacity: op, pointerEvents: "none" }}>
          <svg viewBox={`0 0 ${sw} ${sh}`} preserveAspectRatio="none" style={{ position: "absolute", inset: 0, width: "100%", height: "100%", overflow: "visible", pointerEvents: "none" }}>
            {g.items.map((it) => {
              const hit = editing && g.id === editing ? { onPointerDown: move(g, it), style: { cursor: tool ? "crosshair" : "move" } } : null;
              if (it.type === "rect")
                return (
                  <g key={it.id}>
                    <rect x={it.x * sw} y={it.y * sh} width={it.w * sw} height={it.h * sh} stroke={it.color} strokeWidth={it.lw} strokeLinejoin="miter"
                      fill={it.fill ? it.color : "none"} fillOpacity={0.18} pointerEvents={hit ? (it.fill ? "all" : "stroke") : "none"} {...(hit || {})} />
                    {hit && !it.fill && <rect x={it.x * sw} y={it.y * sh} width={it.w * sw} height={it.h * sh} fill="none" stroke="transparent" strokeWidth={Math.max(it.lw, 24)} pointerEvents="stroke" {...hit} />}
                  </g>
                );
              if (it.type === "arrow") return <Arrow key={it.id} it={it} sw={sw} sh={sh} hit={hit} />;
              return null;
            })}
          </svg>
          {g.items.filter((it) => it.type === "text").map((it) => (
            <div
              key={it.id}
              className="anntext"
              onPointerDown={editing && g.id === editing ? move(g, it) : undefined}
              style={{
                left: `${it.x * 100}%`, top: `${it.y * 100}%`, fontSize: `${it.size * 100}cqh`, color: it.color,
                background: it.bg ? (isLight(it.color) ? "rgba(0,0,0,.6)" : "rgba(255,255,255,.85)") : "transparent",
                pointerEvents: editing && g.id === editing ? "auto" : "none", cursor: tool ? "crosshair" : "move",
                outline: it.id === selected && g.id === editing ? "2px dashed #9333ea" : "none",
              }}
            >{it.text}</div>
          ))}
        </div>
      ))}
      {pts.map(([k, x, y]) => (
        <span key={k} className="annhandle" style={{ left: `${x * 100}%`, top: `${y * 100}%`, cursor: k === "nw" || k === "se" ? "nwse-resize" : k === "ne" || k === "sw" ? "nesw-resize" : "move" }}
          onPointerDown={handle(editingGroup, sel, k)} />
      ))}
    </div>
  );
}
