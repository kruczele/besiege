import { Terminal } from "./vendor/xterm.mjs";
import { FitAddon } from "./vendor/addon-fit.mjs";
import { WebLinksAddon } from "./vendor/addon-web-links.mjs";
import { WebglAddon } from "./vendor/addon-webgl.mjs";

// Colours as in packages/gui/src/renderer/src/theme.ts.
const theme = {
  background: "#151719",
  foreground: "#e9e5dc",
  cursor: "#e86432",
  cursorAccent: "#151719",
  selectionBackground: "#e8643255",
  black: "#2a2e31",
  red: "#e5645a",
  green: "#4fbf8b",
  yellow: "#f0b95a",
  blue: "#7aa7d9",
  magenta: "#c792c7",
  cyan: "#6cc0bd",
  white: "#d8d4cb",
  brightBlack: "#85827b",
  brightRed: "#f2857b",
  brightGreen: "#74d6a8",
  brightYellow: "#f8d083",
  brightBlue: "#9cc2ec",
  brightMagenta: "#dcaedc",
  brightCyan: "#93d9d6",
  brightWhite: "#f2efe8",
};

// xterm measures its cells once, so the font has to be there first.
await Promise.all([
  document.fonts.load('12px "JetBrains Mono"'),
  document.fonts.load('bold 12px "JetBrains Mono"'),
]).catch(() => {});

const EDGE_GAP = 8;
let linkOverlay = null;
let cleanupLinkOverlay = null;

function closeLinkOverlay() {
  if (cleanupLinkOverlay) {
    cleanupLinkOverlay();
    cleanupLinkOverlay = null;
  }
  if (linkOverlay) {
    linkOverlay.remove();
    linkOverlay = null;
  }
}

function createIcon(shapes) {
  const ns = "http://www.w3.org/2000/svg";
  const icon = document.createElementNS(ns, "svg");
  icon.setAttribute("width", "14");
  icon.setAttribute("height", "14");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("fill", "none");
  icon.setAttribute("stroke", "currentColor");
  icon.setAttribute("stroke-width", "2");
  icon.setAttribute("stroke-linecap", "round");
  icon.setAttribute("stroke-linejoin", "round");
  for (const [tag, attrs] of shapes) {
    const el = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    icon.appendChild(el);
  }
  return icon;
}

// Opens under the pointer/tap, so a second tap in the same spot confirms. Shows
// the real address, which a terminal hyperlink's text can hide.
function askToOpenLink(event, uri) {
  const url = URL.canParse(uri) ? new URL(uri) : null;
  if (url?.protocol !== "http:" && url?.protocol !== "https:") return;

  closeLinkOverlay();

  const overlay = document.createElement("div");
  overlay.className = "link-overlay";
  overlay.addEventListener("mousedown", (e) => e.preventDefault());

  const openBtn = document.createElement("button");
  openBtn.type = "button";
  openBtn.className = "link-overlay-open";
  openBtn.addEventListener("click", () => {
    closeLinkOverlay();
    besiege.openLink(url.href);
  });
  openBtn.appendChild(
    createIcon([
      ["path", { d: "M15 3h6v6" }],
      ["path", { d: "M10 14 21 3" }],
      ["path", { d: "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" }],
    ]),
  );

  const label = document.createElement("span");
  label.className = "link-overlay-url";
  label.append("Open ");
  const host = document.createElement("strong");
  host.textContent = url.host;
  label.appendChild(host);
  const rest = url.href.slice(url.href.indexOf(url.host) + url.host.length);
  if (rest !== "/") label.append(rest);
  openBtn.appendChild(label);

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "link-overlay-copy";
  copyBtn.setAttribute("aria-label", "Copy link");
  copyBtn.addEventListener("click", () => {
    closeLinkOverlay();
    besiege.copyLink(url.href);
  });
  copyBtn.appendChild(
    createIcon([
      ["rect", { width: "14", height: "14", x: "8", y: "8", rx: "2", ry: "2" }],
      ["path", { d: "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" }],
    ]),
  );

  overlay.append(openBtn, copyBtn);
  document.body.appendChild(overlay);
  linkOverlay = overlay;

  const clamp = (center, size, max) =>
    Math.max(EDGE_GAP, Math.min(center - size / 2, max - size - EDGE_GAP));
  overlay.style.left = `${clamp(event.clientX, overlay.offsetWidth, window.innerWidth)}px`;
  overlay.style.top = `${clamp(event.clientY, overlay.offsetHeight, window.innerHeight)}px`;

  const onPointerDown = (e) => {
    if (!overlay.contains(e.target)) closeLinkOverlay();
  };
  const onKeyDown = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
    }
    closeLinkOverlay();
  };
  window.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("wheel", closeLinkOverlay, true);
  window.addEventListener("blur", closeLinkOverlay);
  cleanupLinkOverlay = () => {
    window.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("wheel", closeLinkOverlay, true);
    window.removeEventListener("blur", closeLinkOverlay);
  };
}

const container = document.getElementById("terminal");
const term = new Terminal({
  fontSize: 12,
  fontFamily: '"JetBrains Mono", monospace',
  theme,
  linkHandler: { activate: askToOpenLink },
});
const fit = new FitAddon();
term.loadAddon(fit);
term.loadAddon(new WebLinksAddon(askToOpenLink));
term.open(container);
try {
  const webgl = new WebglAddon();
  webgl.onContextLoss(() => webgl.dispose());
  term.loadAddon(webgl);
} catch {}

term.onData((data) => besiege.input(data));
new ResizeObserver(() => {
  fit.fit();
  besiege.resize(term.cols, term.rows);
}).observe(container);

// xterm has no touch scrolling. A program that scrolls itself (full-screen, or
// tracking the mouse) gets the drag as wheel events instead.
let anchorY = null;
container.addEventListener(
  "touchstart",
  (e) => {
    anchorY = e.touches.length === 1 ? e.touches[0].clientY : null;
  },
  { passive: true },
);
container.addEventListener(
  "touchmove",
  (e) => {
    if (anchorY === null || e.touches.length !== 1) return;
    e.preventDefault();
    const screen = container.querySelector(".xterm-screen");
    const { clientX, clientY } = e.touches[0];
    const rowHeight = screen.clientHeight / term.rows;
    const lines = Math.trunc((anchorY - clientY) / rowHeight);
    if (lines === 0) return;
    anchorY -= lines * rowHeight;
    if (term.buffer.active.type === "normal" && term.modes.mouseTrackingMode === "none") {
      term.scrollLines(lines);
      return;
    }
    for (let i = 0; i < Math.abs(lines); i++) {
      screen.dispatchEvent(
        new WheelEvent("wheel", {
          deltaY: Math.sign(lines),
          deltaMode: WheelEvent.DOM_DELTA_LINE,
          clientX,
          clientY,
          bubbles: true,
          cancelable: true,
        }),
      );
    }
  },
  { passive: false },
);

// Called from TerminalWebView.kt.
window.terminal = {
  write(data, fresh) {
    if (fresh) term.reset();
    term.write(data);
  },
  paste: (text) => term.paste(text),
  arrow: (direction) => besiege.input((term.modes.applicationCursorKeysMode ? "\x1bO" : "\x1b[") + direction),
};
besiege.ready();
