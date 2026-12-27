import { Terminal } from "./vendor/xterm.mjs";
import { FitAddon } from "./vendor/addon-fit.mjs";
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

const container = document.getElementById("terminal");
const term = new Terminal({ convertEol: true, fontSize: 12, fontFamily: '"JetBrains Mono", monospace', theme });
const fit = new FitAddon();
term.loadAddon(fit);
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
