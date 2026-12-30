import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Copy, ExternalLink } from "lucide-react";

interface Target {
  url: URL;
  x: number;
  y: number;
}

const EDGE_GAP = 8;

// Terminals live outside React (see terminalCache), hence the module-level hook-up.
let show: (target: Target) => void = () => {};

export function askToOpenLink(event: MouseEvent, uri: string) {
  const url = URL.canParse(uri) ? new URL(uri) : null;
  if (url?.protocol !== "http:" && url?.protocol !== "https:") return;
  show({ url, x: event.clientX, y: event.clientY });
}

// Opens under the pointer, so a second click in the same spot confirms. Shows
// the real address, which a terminal hyperlink's text can hide.
export function LinkOverlay() {
  const [target, setTarget] = useState<Target | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    show = setTarget;
    return () => {
      show = () => {};
    };
  }, []);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !target) return;
    const clamp = (center: number, size: number, max: number) =>
      Math.max(EDGE_GAP, Math.min(center - size / 2, max - size - EDGE_GAP));
    el.style.left = `${clamp(target.x, el.offsetWidth, window.innerWidth)}px`;
    el.style.top = `${clamp(target.y, el.offsetHeight, window.innerHeight)}px`;
  }, [target]);

  useEffect(() => {
    if (!target) return;
    const close = () => setTarget(null);
    const onPointerDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      // Would otherwise also reach the terminal and interrupt the agent.
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
      }
      close();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("wheel", close, true);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("wheel", close, true);
      window.removeEventListener("blur", close);
    };
  }, [target]);

  if (!target) return null;
  const { url } = target;
  const rest = url.href.slice(url.href.indexOf(url.host) + url.host.length);

  return (
    <div
      ref={ref}
      className="link-overlay"
      // Keeps focus in the terminal.
      onMouseDown={(e) => e.preventDefault()}
    >
      <button
        type="button"
        className="link-overlay-open"
        onClick={() => {
          setTarget(null);
          void window.api.openExternal(url.href);
        }}
      >
        <ExternalLink size={14} />
        <span className="link-overlay-url">
          Open <strong>{url.host}</strong>
          {rest !== "/" && rest}
        </span>
      </button>
      <button
        type="button"
        className="link-overlay-copy"
        title="Copy link"
        aria-label="Copy link"
        onClick={() => {
          setTarget(null);
          void navigator.clipboard.writeText(url.href).catch(() => {});
        }}
      >
        <Copy size={14} />
      </button>
    </div>
  );
}
