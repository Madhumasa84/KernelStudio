import { Component, useEffect, useRef, useState, type ReactNode } from "react";
import { feature } from "../lib/store";
import { errorText } from "../lib/transport";

// 16px stroke icons (no icon font: nothing to fetch from the network).
const PATHS: Record<string, string> = {
  files: "M4 2h5l3 3v9H4zM9 2v3h3",
  search: "M7 12a5 5 0 1 1 0-10 5 5 0 0 1 0 10zM11 11l3 3",
  git: "M5 3v7M5 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM11 6a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM11 6c0 3-6 2-6 4",
  agents: "M3 4h10v7H8l-3 3v-3H3zM6 7.5h.01M10 7.5h.01",
  models: "M8 2l5 3v6l-5 3-5-3V5zM3 5l5 3 5-3M8 8v6",
  data: "M3 4c0-1 2-2 5-2s5 1 5 2-2 2-5 2-5-1-5-2zM3 4v8c0 1 2 2 5 2s5-1 5-2V4M3 8c0 1 2 2 5 2s5-1 5-2",
  experiments: "M6 2v4l-3 7c0 1 1 1 1 1h8s1 0 1-1l-3-7V2M5 2h6M5 10h6",
  processes: "M2 3h12v10H2zM4 6l2 2-2 2M8 10h4",
  resources: "M2 13h12M4 13V8M7 13V4M10 13V7M13 13V10",
  workspace: "M2 5h12v8H2zM5 5V3h6v2M8 8v3M6.5 9.5L8 11l1.5-1.5",
  templates: "M3 2h10v12H3zM5 5h6M5 8h6M5 11h3",
  settings: "M8 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM8 1v2M8 13v2M1 8h2M13 8h2M3 3l1.5 1.5M11.5 11.5L13 13M3 13l1.5-1.5M11.5 4.5L13 3",
  terminal: "M2 3h12v10H2zM4 6l2 2-2 2M8 10h4",
  plus: "M8 3v10M3 8h10",
  close: "M4 4l8 8M12 4l-8 8",
  refresh: "M13 8a5 5 0 1 1-1.5-3.5M13 2v3h-3",
  folder: "M2 4h4l1 1h7v8H2z",
  folderOpen: "M2 4h4l1 1h6v2M2 13l2-6h10l-2 6z",
  file: "M4 2h5l3 3v9H4z",
  chevronRight: "M6 4l4 4-4 4",
  chevronDown: "M4 6l4 4 4-4",
  play: "M5 3l8 5-8 5z",
  stop: "M4 4h8v8H4z",
  split: "M2 3h12v10H2zM8 3v10",
  lineInput: "M2 5h12v6H2zM4.5 7v2M7 9h4",
  trash: "M3 4h10M6 4V2h4v2M4 4l1 10h6l1-10",
  upload: "M8 11V3M5 6l3-3 3 3M3 13h10",
  download: "M8 3v8M5 8l3 3 3-3M3 13h10",
  newFile: "M4 2h5l3 3v9H4zM8 7v4M6 9h4",
  newFolder: "M2 4h4l1 1h7v8H2zM8 7v4M6 9h4",
  expand: "M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4",
  collapse: "M6 2v4H2M14 6h-4V2M10 14v-4h4M2 10h4v4",
  sidebar: "M2 3h12v10H2zM6 3v10",
  panel: "M2 3h12v10H2zM2 10h12",
  check: "M3 8l3 3 7-7",
  warn: "M8 2l6 11H2zM8 6v3M8 11h.01",
  error: "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM6 6l4 4M10 6l-4 4",
  info: "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 7v4M8 5h.01",
  branch: "M5 3v10M11 3a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM11 7c0 3-6 2-6 4",
  diff: "M5 2v8M2 5h6M8 12h6M11 6v10",
  more: "M3 8h.01M8 8h.01M13 8h.01",
  copy: "M5 5h8v8H5zM3 11V3h8",
  link: "M7 9l2-2M6 11l-1 1a2 2 0 0 1-3-3l2-2a2 2 0 0 1 3 0M10 5l1-1a2 2 0 0 1 3 3l-2 2a2 2 0 0 1-3 0",
};

export function Icon({ name, size = 16, title }: { name: string; size?: number; title?: string }) {
  return (
    <svg className="ks-icon" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.3}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden={title ? undefined : true} role={title ? "img" : undefined}>
      {title ? <title>{title}</title> : null}
      <path d={PATHS[name] ?? PATHS.file} />
    </svg>
  );
}

export function IconButton(props: { icon: string; label: string; onClick?: (e: React.MouseEvent) => void; disabled?: boolean; active?: boolean; danger?: boolean }) {
  return (
    <button type="button" className={`ks-icon-btn${props.active ? " active" : ""}${props.danger ? " danger" : ""}`} title={props.label}
      aria-label={props.label} aria-pressed={props.active} onClick={props.onClick} disabled={props.disabled}>
      <Icon name={props.icon} />
    </button>
  );
}

export function Spinner({ label = "Loading" }: { label?: string }) {
  return <span className="ks-spinner" role="status" aria-label={label} />;
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="ks-empty">{children}</div>;
}

export function ErrorBox({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <div className="ks-error" role="alert">
      <Icon name="warn" />
      <div>
        <div className="ks-pre">{errorText(error)}</div>
        {onRetry ? <button className="ks-btn small" onClick={onRetry}>Retry</button> : null}
      </div>
    </div>
  );
}

/** Keeps a rendering bug in one area from unmounting the whole IDE. */
export class Boundary extends Component<{ area: string; children: ReactNode }, { error: unknown }> {
  state = { error: null as unknown };
  static getDerivedStateFromError(error: unknown) { return { error }; }
  componentDidCatch(error: unknown) { console.error(`KernelStudio: ${this.props.area} failed to render`, error); }
  render() {
    if (this.state.error == null) return this.props.children;
    return (
      <ErrorBox
        error={`${this.props.area} failed to render: ${errorText(this.state.error)}\nThis is a KernelStudio bug; the rest of the IDE keeps working.`}
        onRetry={() => this.setState({ error: null })}
      />
    );
  }
}

/** Shows why a feature is disabled instead of rendering it. */
export function FeatureGate({ name, children }: { name: string; children: ReactNode }) {
  const f = feature(name);
  if (f.enabled) return <>{children}</>;
  return (
    <div className="ks-disabled" role="note">
      <Icon name="info" />
      <div>
        <strong>Not available here</strong>
        <p>{f.reason || "This feature is turned off for this notebook."}</p>
      </div>
    </div>
  );
}

export function PanelHeader({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="ks-panel-header">
      <h2>{title}</h2>
      <div className="ks-panel-actions">{children}</div>
    </div>
  );
}

export function Section({ title, children, actions, defaultOpen = true }: { title: string; children: ReactNode; actions?: ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className="ks-section">
      <div className="ks-section-head">
        <button className="ks-section-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Icon name={open ? "chevronDown" : "chevronRight"} size={12} /> {title}
        </button>
        <div className="ks-panel-actions">{actions}</div>
      </div>
      {open ? <div className="ks-section-body">{children}</div> : null}
    </section>
  );
}

/** Drag handle for resizable panels; keyboard accessible with arrow keys. */
export function Resizer({ dir, value, onChange, min, max, invert = false, label }: {
  dir: "x" | "y"; value: number; onChange: (v: number) => void; min: number; max: number; invert?: boolean; label: string;
}) {
  const start = useRef<{ pos: number; value: number } | null>(null);
  const clamp = (v: number) => Math.max(min, Math.min(max, v));
  const onDown = (e: React.PointerEvent) => {
    e.preventDefault();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    start.current = { pos: dir === "x" ? e.clientX : e.clientY, value };
  };
  const onMove = (e: React.PointerEvent) => {
    if (!start.current) return;
    const delta = (dir === "x" ? e.clientX : e.clientY) - start.current.pos;
    onChange(clamp(start.current.value + (invert ? -delta : delta)));
  };
  const onUp = () => (start.current = null);
  const onKey = (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 40 : 10;
    const fwd = dir === "x" ? "ArrowRight" : "ArrowDown";
    const back = dir === "x" ? "ArrowLeft" : "ArrowUp";
    if (e.key === fwd) onChange(clamp(value + (invert ? -step : step)));
    else if (e.key === back) onChange(clamp(value - (invert ? -step : step)));
    else return;
    e.preventDefault();
  };
  return (
    <div className={`ks-resizer ks-resizer-${dir}`} role="separator" aria-orientation={dir === "x" ? "vertical" : "horizontal"}
      aria-label={label} aria-valuenow={Math.round(value)} aria-valuemin={min} aria-valuemax={max} tabIndex={0}
      onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} onKeyDown={onKey} />
  );
}

/** Run an async loader with loading/error state. */
export function useAsync<T>(fn: () => Promise<T>, deps: unknown[]): { data: T | undefined; error: unknown; loading: boolean; reload: () => void } {
  const [state, setState] = useState<{ data?: T; error?: unknown; loading: boolean }>({ loading: true });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    setState((s) => ({ ...s, loading: true, error: undefined }));
    fn().then(
      (data) => live && setState({ data, loading: false }),
      (error) => live && setState({ error, loading: false }),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  return { data: state.data, error: state.error, loading: state.loading, reload: () => setTick((t) => t + 1) };
}

/** Call `fn` every `ms` while the component is mounted and the page is visible. */
export function useInterval(fn: () => void, ms: number | null) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (ms == null) return;
    const id = setInterval(() => {
      if (!document.hidden) ref.current();
    }, ms);
    return () => clearInterval(id);
  }, [ms]);
}

export function ProgressBar({ value, label }: { value: number | null; label: string }) {
  return (
    <div className="ks-progress" role="progressbar" aria-label={label} aria-valuenow={value == null ? undefined : Math.round(value * 100)} aria-valuemin={0} aria-valuemax={100}>
      <div className={value == null ? "indeterminate" : ""} style={value == null ? undefined : { width: `${Math.min(100, value * 100)}%` }} />
    </div>
  );
}
