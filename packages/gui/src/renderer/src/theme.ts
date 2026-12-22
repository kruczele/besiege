// Colours for the two canvas-ish surfaces that can't read App.css variables.
// Keep background/foreground/accent in step with :root there.
export const MONO_FONT =
  '"JetBrains Mono", Menlo, "SF Mono", Monaco, Consolas, "DejaVu Sans Mono", monospace';

const background = "#151719";
const foreground = "#e9e5dc";
const accent = "#e86432";

export const terminalTheme = {
  background,
  foreground,
  cursor: accent,
  cursorAccent: background,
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

export const editorColors = {
  "editor.background": background,
  "editor.foreground": foreground,
  "editorCursor.foreground": accent,
  "editor.selectionBackground": "#e8643244",
  "editor.inactiveSelectionBackground": "#e8643222",
  "editor.lineHighlightBackground": "#f2efe808",
  "editor.lineHighlightBorder": "#00000000",
  "editorLineNumber.foreground": "#f2efe840",
  "editorLineNumber.activeForeground": "#f2efe8b0",
  "editorWidget.background": "#24282a",
  "editorWidget.border": "#f2efe81a",
  focusBorder: accent,
};

// xterm and Monaco measure their cell width once, on creation: rendering
// before the font is ready would leave every glyph misaligned.
export async function fontsReady(): Promise<void> {
  const loads = Promise.all([
    document.fonts.load('13px "JetBrains Mono"'),
    document.fonts.load('bold 13px "JetBrains Mono"'),
  ]).catch(() => {});
  await Promise.race([loads, new Promise((r) => setTimeout(r, 1500))]);
}
