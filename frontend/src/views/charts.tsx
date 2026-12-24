// Lightweight canvas line charts (no chart library): one y-axis, 2px lines,
// recessive grid, legend for two or more series, crosshair + tooltip on hover.
// Series colors come from the validated categorical palette in styles.css
// (--ks-series-1..8), assigned in fixed order and never cycled.

import { useEffect, useRef, useState } from "react";

export interface Series {
  label: string;
  x: number[];
  y: number[];
}

export const MAX_SERIES = 8;

function css(el: Element, name: string, fallback: string) {
  return getComputedStyle(el).getPropertyValue(name).trim() || fallback;
}

function niceTicks(min: number, max: number, count = 4): number[] {
  if (!isFinite(min) || !isFinite(max)) return [];
  if (min === max) {
    const d = Math.abs(min) || 1;
    min -= d / 2;
    max += d / 2;
  }
  const span = max - min;
  const step0 = span / count;
  const mag = Math.pow(10, Math.floor(Math.log10(step0)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => span / s <= count) ?? 10 * mag;
  const out: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) out.push(Number(v.toPrecision(12)));
  return out;
}

/** Axis and tooltip numbers: three significant digits below 1, up to two
 * decimals below 100, whole numbers below a million, exponents outside that
 * range. Trailing zeros are dropped, so ticks read 0, 0.25, 0.5, 1, 1.25. */
export function fmtNum(v: number): string {
  if (!isFinite(v)) return String(v);
  if (v === 0) return "0"; // also -0
  const a = Math.abs(v);
  if (a >= 1e6 || a < 1e-3) return v.toExponential(2).replace(/\.?0+e/, "e");
  if (a >= 100) return v.toFixed(0);
  if (a >= 1) return v.toFixed(2).replace(/\.?0+$/, "");
  return String(Number(v.toPrecision(3)));
}

export function LineChart({ series, height = 200, yMin, yMax, unit = "", xLabel = "step" }: {
  series: Series[]; height?: number; yMin?: number; yMax?: number; unit?: string; xLabel?: string;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(400);
  const [hover, setHover] = useState<{ px: number; x: number; rows: { label: string; color: string; y: number }[] } | null>(null);
  const shown = series.slice(0, MAX_SERIES);
  const pad = { l: 48, r: 12, t: 8, b: 22 };

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(Math.max(120, el.clientWidth)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  let xmin = Infinity, xmax = -Infinity, ymin = Infinity, ymax = -Infinity;
  for (const s of shown) {
    for (let i = 0; i < s.x.length; i++) {
      xmin = Math.min(xmin, s.x[i]); xmax = Math.max(xmax, s.x[i]);
      if (isFinite(s.y[i])) { ymin = Math.min(ymin, s.y[i]); ymax = Math.max(ymax, s.y[i]); }
    }
  }
  if (yMin != null) ymin = Math.min(ymin, yMin);
  if (yMax != null) ymax = Math.max(ymax, yMax);
  const yt = niceTicks(ymin, ymax);
  if (yt.length) { ymin = Math.min(ymin, yt[0]); ymax = Math.max(ymax, yt[yt.length - 1]); }
  if (xmin === xmax) { xmin -= 1; xmax += 1; }
  const W = width, H = height;
  const sx = (x: number) => pad.l + ((x - xmin) / (xmax - xmin)) * (W - pad.l - pad.r);
  const sy = (y: number) => pad.t + (1 - (y - ymin) / (ymax - ymin || 1)) * (H - pad.t - pad.b);

  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = W * dpr;
    c.height = H * dpr;
    const g = c.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const grid = css(c, "--ks-grid", "#8884");
    const text = css(c, "--ks-fg-dim", "#888");
    g.font = "11px system-ui, sans-serif";
    g.lineWidth = 1;
    g.strokeStyle = grid;
    g.fillStyle = text;
    g.textAlign = "right";
    g.textBaseline = "middle";
    for (const t of yt) {
      const y = Math.round(sy(t)) + 0.5;
      g.beginPath(); g.moveTo(pad.l, y); g.lineTo(W - pad.r, y); g.stroke();
      g.fillText(fmtNum(t) + unit, pad.l - 6, y);
    }
    g.textAlign = "center";
    g.textBaseline = "top";
    for (const t of niceTicks(xmin, xmax, Math.max(2, Math.floor(W / 90)))) {
      if (t < xmin || t > xmax) continue;
      g.fillText(fmtNum(t), sx(t), H - pad.b + 6);
    }
    g.lineWidth = 2;
    g.lineJoin = "round";
    g.lineCap = "round";
    shown.forEach((s, i) => {
      g.strokeStyle = css(c, `--ks-series-${i + 1}`, "#257de0");
      g.beginPath();
      let started = false;
      for (let j = 0; j < s.x.length; j++) {
        if (!isFinite(s.y[j])) { started = false; continue; }
        const X = sx(s.x[j]), Y = sy(s.y[j]);
        if (!started) { g.moveTo(X, Y); started = true; } else g.lineTo(X, Y);
      }
      g.stroke();
      if (s.x.length === 1) { g.fillStyle = g.strokeStyle; g.beginPath(); g.arc(sx(s.x[0]), sy(s.y[0]), 4, 0, 7); g.fill(); }
    });
  });

  const onMove = (e: React.PointerEvent) => {
    const r = canvas.current!.getBoundingClientRect();
    const px = e.clientX - r.left;
    if (px < pad.l || px > W - pad.r) return setHover(null);
    const x = xmin + ((px - pad.l) / (W - pad.l - pad.r)) * (xmax - xmin);
    const rows = shown.map((s, i) => {
      let best = -1, bd = Infinity;
      for (let j = 0; j < s.x.length; j++) { const d = Math.abs(s.x[j] - x); if (d < bd) { bd = d; best = j; } }
      return { label: s.label, color: `var(--ks-series-${i + 1})`, y: best >= 0 ? s.y[best] : NaN, x: best >= 0 ? s.x[best] : NaN };
    }).filter((r) => isFinite(r.y));
    const nx = rows.length ? (rows[0] as any).x : x;
    setHover({ px: sx(nx), x: nx, rows });
  };

  return (
    <div className="ks-chart" ref={wrap}>
      {shown.length >= 2 ? (
        <ul className="ks-legend" aria-label="Legend">
          {shown.map((s, i) => <li key={i}><span className="swatch" style={{ background: `var(--ks-series-${i + 1})` }} />{s.label}</li>)}
          {series.length > MAX_SERIES ? <li className="ks-dim">+{series.length - MAX_SERIES} more not shown</li> : null}
        </ul>
      ) : null}
      <div className="ks-chart-plot" style={{ height }} onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
        <canvas ref={canvas} style={{ width: W, height: H }} role="img"
          aria-label={`Line chart of ${shown.map((s) => s.label).join(", ")} by ${xLabel}`} />
        {hover ? (
          <>
            <div className="ks-crosshair" style={{ left: hover.px, top: pad.t, height: H - pad.t - pad.b }} />
            <div className="ks-tooltip" style={{ left: Math.min(hover.px + 10, W - 170), top: pad.t }}>
              <div className="ks-dim">{xLabel} {fmtNum(hover.x)}</div>
              {hover.rows.map((r, i) => (
                <div key={i}><span className="swatch" style={{ background: r.color }} />{r.label}: <strong>{fmtNum(r.y)}{unit}</strong></div>
              ))}
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}

/** Tiny trend line for the status bar and dashboard tiles (no axes). */
export function Sparkline({ values, max, width = 60, height = 16, label }: { values: number[]; max?: number; width?: number; height?: number; label: string }) {
  const m = max ?? Math.max(1, ...values);
  const pts = values.map((v, i) => `${(i / Math.max(1, values.length - 1)) * width},${height - (Math.min(v, m) / m) * (height - 2) - 1}`).join(" ");
  return (
    <svg width={width} height={height} className="ks-spark" role="img" aria-label={label}>
      <polyline points={pts} fill="none" stroke="var(--ks-series-1)" strokeWidth={1.5} strokeLinejoin="round" />
    </svg>
  );
}
