"use client";
import {
  forceCenter,
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
  type SimulationLinkDatum,
  type SimulationNodeDatum,
} from "d3-force";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { groupOf, humanize, statusLabel, TYPE_GROUPS, typeLabel } from "@/lib/knowledge";

export type GNode = {
  id: string;
  name: string;
  type: string;
  claims: number;
  current: number;
  disputed: number;
  replaced: number;
  mentions: number;
  degree: number;
};
export type GEdge = { source: string; target: string; kind: "relation" | "together"; predicate: string | null; status: string | null; weight: number };

type N = GNode & SimulationNodeDatum & { r: number };
type L = SimulationLinkDatum<N> & GEdge & { source: N; target: N };

const W = 960;
const H = 560;
const MAX_LABELS = 45; // beyond this, only the best-connected nodes are named (and the hovered one)

const radius = (n: GNode) => Math.min(20, 6 + 3 * Math.sqrt(n.current + n.replaced));

/** Force-directed picture of a knowledge graph: entities as dots (colour = kind, size = how much is
 * known), lines for relations (dashed red where sources conflict) and, optionally, dotted lines for
 * things mentioned together. Drag to move, scroll or the buttons to zoom, click a dot to open it. */
export function KnowledgeGraph({ nodes, edges, space }: { nodes: GNode[]; edges: GEdge[]; space: string }) {
  const router = useRouter();
  const svg = useRef<SVGSVGElement>(null);
  const [together, setTogether] = useState(true);
  const [, setTick] = useState(0);
  const [hover, setHover] = useState<{ node?: N; link?: L; x: number; y: number } | null>(null);
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const drag = useRef<{ node?: N; panFrom?: { x: number; y: number; vx: number; vy: number }; moved: boolean } | null>(null);
  const touched = useRef(false); // the user zoomed or panned: stop fitting automatically

  // The simulation's objects keep their positions across re-renders; only the data rebuilds them.
  const sim = useMemo(() => {
    const ns: N[] = nodes.map((n, i) => {
      const a = (i / Math.max(1, nodes.length)) * Math.PI * 2;
      return { ...n, r: radius(n), x: W / 2 + Math.cos(a) * 200, y: H / 2 + Math.sin(a) * 160 };
    });
    const byId = new Map(ns.map((n) => [n.id, n]));
    const ls = edges
      .filter((e) => byId.has(e.source) && byId.has(e.target))
      .map((e) => ({ ...e, source: byId.get(e.source)!, target: byId.get(e.target)! })) as L[];
    return { ns, ls };
  }, [nodes, edges]);
  const links = useMemo(() => sim.ls.filter((l) => together || l.kind === "relation"), [sim, together]);

  /** Zoom and pan so every dot fits the frame, leaving room for names (at most 2.5x apart). Zoom
   * spreads the dots; dots and text keep their size. */
  const fit = () => {
    if (!sim.ns.length) return;
    const xs = sim.ns.map((n) => n.x ?? 0);
    const ys = sim.ns.map((n) => n.y ?? 0);
    const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    const longest = Math.min(180, Math.max(...sim.ns.map((n) => n.name.length)) * 6.8);
    const k = Math.min(2.5, (W - 80 - longest) / Math.max(1, x1 - x0), (H - 90) / Math.max(1, y1 - y0));
    setView({ k, x: (W - longest) / 2 - k * ((x0 + x1) / 2) + 10, y: H / 2 - k * ((y0 + y1) / 2) });
  };

  useEffect(() => {
    const s = forceSimulation<N>(sim.ns)
      .force("charge", forceManyBody<N>().strength(-260))
      .force(
        "link",
        forceLink<N, L>(links)
          .distance((l) => (l.kind === "relation" ? 110 : 140))
          .strength((l) => (l.kind === "relation" ? 0.6 : 0.15)),
      )
      .force(
        "collide",
        forceCollide<N>().radius((n) => n.r + 14),
      )
      .force("center", forceCenter(W / 2, H / 2))
      .force("x", forceX<N>(W / 2).strength(0.04))
      .force("y", forceY<N>(H / 2).strength(0.06))
      .on("tick", () => setTick((t) => t + 1))
      .on("end", () => !touched.current && fit());
    return () => void s.stop();
  }, [sim, links]);

  const neighbours = useMemo(() => {
    const m = new Map<string, Set<string>>();
    for (const l of links) {
      for (const [a, b] of [
        [l.source.id, l.target.id],
        [l.target.id, l.source.id],
      ])
        m.set(a, (m.get(a) ?? new Set()).add(b));
    }
    return m;
  }, [links]);
  const named = useMemo(() => {
    const top = [...sim.ns].sort((a, b) => b.degree + b.current - (a.degree + a.current)).slice(0, MAX_LABELS);
    return new Set(top.map((n) => n.id));
  }, [sim]);
  const groups = useMemo(() => TYPE_GROUPS.filter((g) => sim.ns.some((n) => groupOf(n.type).key === g.key)), [sim]);

  /** Pointer position in graph coordinates. */
  const point = (e: { clientX: number; clientY: number }) => {
    const box = svg.current!.getBoundingClientRect();
    const sx = ((e.clientX - box.left) / box.width) * W;
    const sy = ((e.clientY - box.top) / box.height) * H;
    return { x: (sx - view.x) / view.k, y: (sy - view.y) / view.k, sx, sy };
  };
  const zoom = (f: number, cx = W / 2, cy = H / 2) => {
    touched.current = true;
    setView((v) => {
      const k = Math.min(6, Math.max(0.2, v.k * f));
      return { k, x: cx - ((cx - v.x) * k) / v.k, y: cy - ((cy - v.y) * k) / v.k };
    });
  };

  useEffect(() => {
    const el = svg.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const p = point(e);
      zoom(e.deltaY < 0 ? 1.15 : 1 / 1.15, p.sx, p.sy);
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  });

  const at = (n: N) => ({ x: (n.x ?? 0) * view.k + view.x, y: (n.y ?? 0) * view.k + view.y });
  const focus = hover?.node?.id;
  const near = focus ? neighbours.get(focus) : undefined;
  const dim = (id: string) => (focus ? id !== focus && !near?.has(id) : false);
  const open = (n: N) => router.push(`/knowledge/${space}/${n.id}`);
  const relationCount = links.filter((l) => l.kind === "relation").length;

  if (!sim.ns.length) return <p className="muted">Nothing to draw yet.</p>;

  return (
    <div className="kg">
      <div className="kg-bar">
        <div className="kg-legend" aria-label="Legend">
          {groups.map((g) => (
            <span key={g.key}>
              <i style={{ background: g.color }} />
              {g.label}
            </span>
          ))}
          <span>
            <svg width="22" height="8" aria-hidden>
              <line x1="0" y1="4" x2="22" y2="4" className="kg-link" />
            </svg>
            relation
          </span>
          <span>
            <svg width="22" height="8" aria-hidden>
              <line x1="0" y1="4" x2="22" y2="4" className="kg-link conflict" />
            </svg>
            conflicting
          </span>
          {together && (
            <span>
              <svg width="22" height="8" aria-hidden>
                <line x1="0" y1="4" x2="22" y2="4" className="kg-link together" />
              </svg>
              mentioned together
            </span>
          )}
        </div>
        <div className="kg-tools">
          <label>
            <input type="checkbox" checked={together} onChange={(e) => setTogether(e.target.checked)} />
            Mentioned together
          </label>
          <button type="button" className="secondary" onClick={() => zoom(1.25)} aria-label="Zoom in">
            +
          </button>
          <button type="button" className="secondary" onClick={() => zoom(0.8)} aria-label="Zoom out">
            −
          </button>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              touched.current = false;
              fit();
            }}
          >
            Fit
          </button>
        </div>
      </div>

      <div className="kg-stage">
        <svg
          ref={svg}
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label={`Knowledge graph: ${sim.ns.length} entities, ${relationCount} relations`}
          onPointerDown={(e) => {
            const p = point(e);
            drag.current = { panFrom: { x: p.sx, y: p.sy, vx: view.x, vy: view.y }, moved: false };
          }}
          onPointerMove={(e) => {
            const d = drag.current;
            if (!d) return;
            const p = point(e);
            if (d.node) {
              d.node.fx = p.x;
              d.node.fy = p.y;
              d.moved = true;
              setTick((t) => t + 1);
            } else if (d.panFrom) {
              touched.current = true;
              setView((v) => ({ ...v, x: d.panFrom!.vx + p.sx - d.panFrom!.x, y: d.panFrom!.vy + p.sy - d.panFrom!.y }));
            }
          }}
          onPointerUp={() => {
            const d = drag.current;
            if (d?.node) {
              if (!d.moved) open(d.node);
              d.node.fx = d.node.fy = undefined;
            }
            drag.current = null;
          }}
          onPointerLeave={() => {
            if (drag.current?.node) drag.current.node.fx = drag.current.node.fy = undefined;
            drag.current = null;
            setHover(null);
          }}
        >
          <defs>
            <marker id="kg-arrow" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M0,0 L10,5 L0,10 z" fill="#9aa0ab" />
            </marker>
            <marker id="kg-arrow-conflict" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M0,0 L10,5 L0,10 z" fill="#b42318" />
            </marker>
          </defs>
          <g>
            {links.map((l, i) => {
              const { x: x1, y: y1 } = at(l.source);
              const { x: x2, y: y2 } = at(l.target);
              const len = Math.hypot(x2 - x1, y2 - y1) || 1;
              // Stop the line at the target's edge so the arrow head is visible.
              const ex = x2 - ((x2 - x1) / len) * (l.target.r + 3);
              const ey = y2 - ((y2 - y1) / len) * (l.target.r + 3);
              const conflict = l.status === "DISPUTED";
              const faded = focus && l.source.id !== focus && l.target.id !== focus;
              return (
                <g key={i} opacity={faded ? 0.12 : 1}>
                  <line
                    x1={x1}
                    y1={y1}
                    x2={ex}
                    y2={ey}
                    className={`kg-link ${l.kind === "together" ? "together" : ""} ${conflict ? "conflict" : ""}`}
                    markerEnd={l.kind === "relation" ? `url(#${conflict ? "kg-arrow-conflict" : "kg-arrow"})` : undefined}
                  />
                  <line
                    x1={x1}
                    y1={y1}
                    x2={x2}
                    y2={y2}
                    className="kg-hit"
                    onPointerEnter={(e) => {
                      const p = point(e);
                      setHover({ link: l, x: p.sx, y: p.sy });
                    }}
                    onPointerLeave={() => setHover(null)}
                  />
                  {l.kind === "relation" && relationCount <= 24 && !faded && (
                    <text x={(x1 + x2) / 2} y={(y1 + y2) / 2 - 4} className="kg-edge-label">
                      {humanize(l.predicate ?? "")}
                    </text>
                  )}
                </g>
              );
            })}
            {sim.ns.map((n) => {
              const g = groupOf(n.type);
              const showName = named.has(n.id) || n.id === focus || near?.has(n.id);
              return (
                <g
                  key={n.id}
                  transform={`translate(${at(n).x},${at(n).y})`}
                  opacity={dim(n.id) ? 0.15 : 1}
                  className="kg-node"
                  tabIndex={0}
                  role="link"
                  aria-label={`${n.name}, ${typeLabel(n.type)}: ${n.current} facts now`}
                  onKeyDown={(e) => e.key === "Enter" && open(n)}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    (e.target as Element).setPointerCapture?.(e.pointerId);
                    drag.current = { node: n, moved: false };
                  }}
                  onPointerEnter={(e) => {
                    const p = point(e);
                    setHover({ node: n, x: p.sx, y: p.sy });
                  }}
                  onPointerLeave={() => !drag.current && setHover(null)}
                >
                  <circle r={n.r + 6} className="kg-node-hit" />
                  {n.disputed > 0 && <circle r={n.r + 4} className="kg-node-conflict" />}
                  <circle r={n.r} fill={g.color} className="kg-dot" />
                  {showName && (
                    <text x={n.r + 5} y={4} className="kg-label">
                      {n.name}
                    </text>
                  )}
                </g>
              );
            })}
          </g>
        </svg>

        {hover && (
          <div className="kg-tip" style={{ left: `${(hover.x / W) * 100}%`, top: `${(hover.y / H) * 100}%` }}>
            {hover.node && (
              <>
                <strong>{hover.node.name}</strong>
                <div className="muted">{typeLabel(hover.node.type)}</div>
                <div>
                  {hover.node.current} fact{hover.node.current === 1 ? "" : "s"} now
                  {hover.node.replaced > 0 && ` · ${hover.node.replaced} changed`}
                </div>
                {hover.node.disputed > 0 && <div className="danger-text">⚠ {hover.node.disputed} conflicting</div>}
                <div className="muted">Click to open</div>
              </>
            )}
            {hover.link && (
              <>
                <strong>
                  {hover.link.source.name} → {hover.link.target.name}
                </strong>
                <div>
                  {hover.link.kind === "relation"
                    ? humanize(hover.link.predicate ?? "")
                    : `mentioned together in ${hover.link.weight} memor${hover.link.weight === 1 ? "y" : "ies"}`}
                </div>
                {hover.link.status && hover.link.status !== "ACTIVE" && (
                  <div className={hover.link.status === "DISPUTED" ? "danger-text" : "muted"}>{statusLabel[hover.link.status]?.text}</div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
