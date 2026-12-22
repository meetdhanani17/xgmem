"use client";
import { useEffect, useRef } from "react";

// Ambient line-art diagram of what FlashMemory does, beside the sign-in form:
//   sessions → extract → memory → recall
// Agent sessions shed fragments of conversation; an extraction gate drops the noise and lets facts
// (accent) through; facts land on isometric memory stacks (personal / project / org); now and then a
// memory is recalled: it lifts off its stack, runs along the rail and drops into an agent's context.
// Canvas 2D, one accent colour, no assets. Reduced motion: one still frame after a few seconds of
// simulated activity.

const W = 800;
const H = 300;
const ACCENT = "#7c3aed";
const ACCENT_SOFT = "#ede4ff";
const LINE = "#c9cbd1";
const STROKE = "#8a909a";
const FAINT = "#e4e5e9";
const LABEL = "#9aa0a8";
const AGENTS = ["claude-code", "codex", "cursor"];

// ---------- tiny seeded random, so the scene is the same every load ----------
let seed = 7;
const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;

// ---------- isometric projection for the memory platform ----------
const OX = 452;
const OY = 98;
const K = 1.32; // platform scale
const iso = (x: number, y: number, z = 0): [number, number] => [OX + (x - y) * 0.866 * K, OY + ((x + y) * 0.5 - z) * K];

function poly(ctx: CanvasRenderingContext2D, pts: [number, number][], fill: string | null, stroke: string | null, lw = 0.75) {
  ctx.beginPath();
  pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.closePath();
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lw;
    ctx.stroke();
  }
}

/** A flat isometric box (one memory tile). */
function tile(ctx: CanvasRenderingContext2D, x: number, y: number, z: number, accent = 0) {
  const s = 14;
  const t = 3;
  const stroke = accent > 0.5 ? ACCENT : STROKE;
  const top = accent > 0 ? mix("#ffffff", ACCENT_SOFT, accent) : "#ffffff";
  poly(ctx, [iso(x, y + s, z), iso(x + s, y + s, z), iso(x + s, y + s, z + t), iso(x, y + s, z + t)], "#f4f4f6", stroke);
  poly(ctx, [iso(x + s, y, z), iso(x + s, y + s, z), iso(x + s, y + s, z + t), iso(x + s, y, z + t)], "#ebecef", stroke);
  poly(ctx, [iso(x, y, z + t), iso(x + s, y, z + t), iso(x + s, y + s, z + t), iso(x, y + s, z + t)], top, stroke);
}

function mix(a: string, b: string, p: number) {
  const h = (c: string, i: number) => parseInt(c.slice(1 + i * 2, 3 + i * 2), 16);
  return `rgb(${[0, 1, 2].map((i) => Math.round(h(a, i) + (h(b, i) - h(a, i)) * p)).join(",")})`;
}

const bez = (p0: number, p1: number, p2: number, p3: number, t: number) =>
  (1 - t) ** 3 * p0 + 3 * (1 - t) ** 2 * t * p1 + 3 * (1 - t) * t * t * p2 + t ** 3 * p3;
const ease = (p: number) => (p < 0.5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2);

// ---------- scene ----------

type Stack = { x: number; y: number; base: number; h: number; flash: number; zone: number };
type Frag = { pane: number; line: number; t: number; speed: number; fact: boolean; target: number; gy: number };
type Recall = { stack: number; t: number; agent: number };

const PANES = AGENTS.map((_, i) => ({ x: 22 + i * 24, y: 58 + i * 40, w: 120, h: 64 }));
const GATE = { x: 296, top: 92, bottom: 212 };
const RAIL_Y = 28;
const CTX = AGENTS.map((_, i) => ({ x: 672 + i * 12, y: 62 + i * 58, w: 104, h: 46 }));

function makeScene() {
  seed = 7;
  const stacks: Stack[] = [];
  for (let zone = 0; zone < 3; zone++)
    for (let r = 0; r < 3; r++)
      for (let c = 0; c < 2; c++) {
        const base = 1 + Math.floor(rnd() * 5);
        stacks.push({ x: zone * 58 + c * 22 + 4, y: r * 24 + 6, base, h: base, flash: 0, zone });
      }
  stacks.sort((a, b) => a.x + a.y - (b.x + b.y)); // paint back to front
  const ctxLines: number[][] = AGENTS.map(() => [0.6, 0.4, 0.8]);
  return { stacks, frags: [] as Frag[], recalls: [] as Recall[], ctxLines, ctxFlash: [0, 0, 0], spawn: 0, nextRecall: 1.5, scroll: 0 };
}
type Scene = ReturnType<typeof makeScene>;

function step(s: Scene, dt: number) {
  s.scroll += dt;
  s.spawn -= dt;
  if (s.spawn <= 0) {
    s.spawn = 0.16 + rnd() * 0.2;
    const fact = rnd() < 0.28;
    s.frags.push({
      pane: Math.floor(rnd() * 3),
      line: rnd(),
      t: 0,
      speed: 0.32 + rnd() * 0.2,
      fact,
      target: Math.floor(rnd() * s.stacks.length),
      gy: GATE.top + 14 + rnd() * (GATE.bottom - GATE.top - 28),
    });
  }
  for (const f of s.frags) f.t += dt * f.speed;
  // facts that reached their stack add a tile (stacks cap at 9, then settle back down)
  for (const f of s.frags)
    if (f.fact && f.t >= 2) {
      const st = s.stacks[f.target];
      st.h = st.h >= 9 ? st.base : st.h + 1;
      st.flash = 1;
    }
  s.frags = s.frags.filter((f) => (f.fact ? f.t < 2 : f.t < 1.15));
  for (const st of s.stacks) st.flash = Math.max(0, st.flash - dt * 0.6);

  s.nextRecall -= dt;
  if (s.nextRecall <= 0) {
    s.nextRecall = 1.6 + rnd() * 1.2;
    s.recalls.push({ stack: Math.floor(rnd() * s.stacks.length), t: 0, agent: Math.floor(rnd() * 3) });
  }
  for (const r of s.recalls) {
    r.t += dt * 0.42;
    if (r.t >= 1 && r.t - dt * 0.42 < 1) {
      const lines = s.ctxLines[r.agent];
      lines.push(0.4 + rnd() * 0.5);
      if (lines.length > 5) lines.shift();
      s.ctxFlash[r.agent] = 1;
    }
  }
  s.recalls = s.recalls.filter((r) => r.t < 1.15);
  s.ctxFlash = s.ctxFlash.map((v) => Math.max(0, v - dt * 0.8));
}

/** Where a fragment is: from a pane's edge to the gate (t 0..1), then for facts on to a stack (1..2). */
function fragPos(s: Scene, f: Frag): [number, number] {
  const p = PANES[f.pane];
  const sx = p.x + p.w;
  const sy = p.y - p.w * 0.18 + 12 + f.line * (p.h - 22);
  if (f.t <= 1) {
    const e = f.t;
    return [bez(sx, sx + 60, GATE.x - 60, GATE.x, e), bez(sy, sy, f.gy, f.gy, e)];
  }
  const st = s.stacks[f.target];
  const [tx, ty] = iso(st.x + 7, st.y + 7, st.h * 4 + 4);
  const e = ease(f.t - 1);
  return [bez(GATE.x, GATE.x + 70, tx - 20, tx, e), bez(f.gy, f.gy, ty - 60, ty, e)];
}

function draw(ctx: CanvasRenderingContext2D, s: Scene) {
  ctx.clearRect(0, 0, W, H);

  // ---------- sessions: three agent panes with scrolling conversation lines ----------
  PANES.forEach((p, i) => {
    const skew = p.w * 0.18;
    const corners: [number, number][] = [[p.x, p.y], [p.x + p.w, p.y - skew], [p.x + p.w, p.y - skew + p.h], [p.x, p.y + p.h]];
    poly(ctx, corners, "rgba(255,255,255,0.92)", STROKE);
    ctx.save();
    ctx.beginPath();
    corners.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
    ctx.clip();
    const off = (s.scroll * 9 + i * 5) % 8;
    for (let k = 0; k < 10; k++) {
      const y0 = p.y + 20 + k * 8 - off;
      if (y0 < p.y + 14) continue;
      const len = 30 + ((k * 37 + i * 11) % 60);
      ctx.strokeStyle = (k + i) % 7 === 3 ? ACCENT : LINE;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(p.x + 8, y0);
      ctx.lineTo(p.x + 8 + len, y0 - len * 0.18);
      ctx.stroke();
    }
    ctx.restore();
    title(ctx, AGENTS[i], p.x, p.y, p.w, skew);
  });

  // ---------- flow lines from panes to the gate ----------
  ctx.lineWidth = 0.75;
  ctx.strokeStyle = FAINT;
  for (let k = 0; k < 14; k++) {
    const p = PANES[k % 3];
    const sy = p.y - p.w * 0.18 + 12 + ((k * 0.37) % 1) * (p.h - 22);
    const gy = GATE.top + 10 + (k / 13) * (GATE.bottom - GATE.top - 20);
    ctx.beginPath();
    ctx.moveTo(p.x + p.w, sy);
    ctx.bezierCurveTo(p.x + p.w + 60, sy, GATE.x - 60, gy, GATE.x, gy);
    ctx.stroke();
  }

  // ---------- extract: a slatted gate ----------
  const gx = GATE.x;
  poly(ctx, [[gx, GATE.top], [gx + 26, GATE.top - 15], [gx + 26, GATE.bottom - 15], [gx, GATE.bottom]], "rgba(255,255,255,0.7)", STROKE, 1);
  ctx.strokeStyle = LINE;
  for (let y = GATE.top + 10; y < GATE.bottom; y += 10) {
    ctx.beginPath();
    ctx.moveTo(gx + 2, y);
    ctx.lineTo(gx + 24, y - 14);
    ctx.stroke();
  }

  // ---------- memory: platform with three zones of stacks ----------
  const P = { x0: -6, y0: -4, x1: 172, y1: 82 };
  poly(ctx, [iso(P.x0, P.y1, -6), iso(P.x1, P.y1, -6), iso(P.x1, P.y1, 0), iso(P.x0, P.y1, 0)], "#f1f1f4", STROKE);
  poly(ctx, [iso(P.x1, P.y0, -6), iso(P.x1, P.y1, -6), iso(P.x1, P.y1, 0), iso(P.x1, P.y0, 0)], "#e8e9ed", STROKE);
  poly(ctx, [iso(P.x0, P.y0), iso(P.x1, P.y0), iso(P.x1, P.y1), iso(P.x0, P.y1)], "#fafafb", STROKE);
  ctx.fillStyle = LINE;
  for (let x = P.x0 + 6; x < P.x1; x += 8)
    for (let y = P.y0 + 6; y < P.y1; y += 8) {
      const [px, py] = iso(x, y);
      ctx.fillRect(px, py, 1, 1);
    }
  ["personal", "project", "org"].forEach((z, i) => {
    const [lx, ly] = iso(i * 58 + 30, P.y1 + 24);
    label(ctx, z, lx, ly, "center");
    if (i) {
      // faint divider between zones
      ctx.setLineDash([2, 3]);
      ctx.strokeStyle = LINE;
      ctx.beginPath();
      ctx.moveTo(...iso(i * 58 - 4, P.y0));
      ctx.lineTo(...iso(i * 58 - 4, P.y1));
      ctx.stroke();
      ctx.setLineDash([]);
    }
  });

  const recalling = new Map(s.recalls.map((r) => [r.stack, r]));
  s.stacks.forEach((st, i) => {
    for (let k = 0; k < st.h; k++) {
      const top = k === st.h - 1;
      // a recalled memory glows on its stack while a copy travels to the agent
      tile(ctx, st.x, st.y, k * 4, top ? Math.max(st.flash, recalling.has(i) ? 1 : 0) : 0);
    }
  });

  // ---------- recall: lift → rail → agent context ----------
  ctx.strokeStyle = LINE;
  ctx.lineWidth = 0.75;
  ctx.beginPath();
  ctx.moveTo(430, RAIL_Y);
  ctx.lineTo(W - 10, RAIL_Y);
  ctx.stroke();
  // the context frame on the rail
  poly(ctx, [[640, RAIL_Y - 22], [652, RAIL_Y - 30], [652, RAIL_Y + 18], [640, RAIL_Y + 26]], null, STROKE, 1.2);

  for (const r of s.recalls) {
    const st = s.stacks[r.stack];
    const [bx, by] = iso(st.x + 7, st.y + 7, st.h * 4);
    let x: number;
    let y: number;
    if (r.t < 0.35) {
      const e = ease(r.t / 0.35);
      x = bx;
      y = by + (RAIL_Y - by) * e;
      ctx.setLineDash([2, 3]);
      ctx.strokeStyle = ACCENT;
      ctx.beginPath();
      ctx.moveTo(bx, by);
      ctx.lineTo(x, y);
      ctx.stroke();
      ctx.setLineDash([]);
    } else if (r.t < 0.75) {
      const e = ease((r.t - 0.35) / 0.4);
      x = bx + (660 - bx) * e;
      y = RAIL_Y;
    } else {
      const c = CTX[r.agent];
      const e = ease(Math.min(1, (r.t - 0.75) / 0.25));
      x = 660 + (c.x + 20 - 660) * e;
      y = RAIL_Y + (c.y + 10 - RAIL_Y) * e;
    }
    const fade = r.t > 1 ? 1 - (r.t - 1) / 0.15 : 1;
    ctx.globalAlpha = Math.max(0, fade);
    poly(ctx, [[x - 7, y], [x, y - 4], [x + 7, y], [x, y + 4]], ACCENT_SOFT, ACCENT, 1);
    ctx.globalAlpha = 1;
  }

  // agent context windows filling with recalled memories
  CTX.forEach((c, i) => {
    const skew = 8;
    poly(ctx, [[c.x, c.y + skew], [c.x + c.w, c.y], [c.x + c.w, c.y + c.h], [c.x, c.y + c.h + skew]], "rgba(255,255,255,0.92)", s.ctxFlash[i] > 0.3 ? ACCENT : STROKE);
    title(ctx, AGENTS[i], c.x, c.y + skew, c.w, skew);
    s.ctxLines[i].forEach((len, k) => {
      const y = c.y + skew + 17 + k * 5;
      const newest = k === s.ctxLines[i].length - 1 && s.ctxFlash[i] > 0;
      ctx.strokeStyle = newest ? ACCENT : LINE;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(c.x + 6, y);
      ctx.lineTo(c.x + 6 + len * (c.w - 14), y - len * (c.w - 14) * (skew / c.w));
      ctx.stroke();
    });
  });

  // ---------- fragments ----------
  for (const f of s.frags) {
    const [x, y] = fragPos(s, f);
    const gone = !f.fact && f.t > 0.95 ? 1 - (f.t - 0.95) / 0.2 : 1;
    if (gone <= 0) continue;
    ctx.globalAlpha = gone;
    if (f.fact) poly(ctx, [[x - 4, y - 1.5], [x + 4, y - 3], [x + 4, y + 1.5], [x - 4, y + 3]], ACCENT_SOFT, ACCENT, 1);
    else poly(ctx, [[x - 4, y - 1.5], [x + 4, y - 3], [x + 4, y + 1.5], [x - 4, y + 3]], "#ffffff", STROKE, 0.75);
    ctx.globalAlpha = 1;
  }

  // ---------- stage labels ----------
  label(ctx, "sessions", 80, H - 10, "center");
  label(ctx, "extract", GATE.x + 13, H - 10, "center");
  label(ctx, "memory", 470, H - 10, "center");
  label(ctx, "recall", 700, H - 10, "center");
}

/** A window title along a skewed pane's top edge, with a rule under it. */
function title(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, w: number, skew: number) {
  ctx.save();
  ctx.translate(x + 7, y + 9);
  ctx.transform(1, -skew / w, 0, 1, 0, 0);
  ctx.font = "8px ui-monospace, Menlo, monospace";
  ctx.fillStyle = LABEL;
  ctx.textAlign = "left";
  ctx.fillText(text, 0, 0);
  ctx.restore();
  ctx.strokeStyle = FAINT;
  ctx.lineWidth = 0.75;
  ctx.beginPath();
  ctx.moveTo(x, y + 13);
  ctx.lineTo(x + w, y + 13 - skew);
  ctx.stroke();
}

function label(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, align: CanvasTextAlign) {
  ctx.font = "9px ui-monospace, Menlo, monospace";
  ctx.fillStyle = LABEL;
  ctx.textAlign = align;
  ctx.fillText(text, x, y);
}

export function MemoryFlow() {
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext("2d");
    if (!el || !ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    el.width = W * dpr;
    el.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const scene = makeScene();
    for (let i = 0; i < 240; i++) step(scene, 1 / 30); // start mid-flow, not empty
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      draw(ctx, scene);
      return;
    }
    let raf = 0;
    let last = performance.now();
    const frame = (now: number) => {
      step(scene, Math.min(0.05, (now - last) / 1000)); // a background tab doesn't jump ahead
      last = now;
      draw(ctx, scene);
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, []);

  return (
    <section className="story" aria-label="Agents forget between sessions. FlashMemory extracts what matters, keeps it, and recalls it into every agent.">
      <h2>Agents forget. FlashMemory remembers.</h2>
      <canvas ref={canvas} style={{ aspectRatio: `${W} / ${H}` }} aria-hidden="true" />
      <p className="story-caption">Sessions in, noise out. What matters is kept, and recalled into any agent, any session.</p>
    </section>
  );
}
