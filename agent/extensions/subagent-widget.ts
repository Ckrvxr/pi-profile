/**
 * subagent-widget.ts — custom above-editor widget for background subagents.
 *
 * Replaces pi-subagents' built-in widget ("subagents.json": { "widgetMode": "off" }).
 * Same tree layout as the built-in one, with two content changes:
 *   1. turns read `3 turns` (or `3/30 turns` when a max is known) instead of `↻3`.
 *   2. the activity line names the concrete current tool call
 *      (`bash · sleep 3`, `read · docs/x.md`, `grep · "TODO" · src`) or the
 *      reasoning/text being streamed, instead of the generic `reading…` / `thinking…`.
 *
 * State comes from the pi-subagents event bus (agent discovery) plus the live
 * AgentRecord behind `Symbol.for("pi-subagents:manager")` (turns, context %,
 * pending tool calls, streaming message).
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");
const WIDGET_KEY = "subagent-widget";
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const TICK_MS = 100;
/** How long a finished/failed agent stays on the widget after settling. */
const FINISHED_LINGER_MS = 15000;
/** How often session stats (turns, context %) are re-read while an agent runs; usage events invalidate sooner. */
const STATS_TTL_MS = 1000;
/** Tick cadence while only finished agents linger (no spinner animation needed). */
const FINISHED_TICK_MS = 1000;
/** Same cap as the built-in widget (heading included). */
const MAX_WIDGET_LINES = 12;

type Theme = {
  fg(color: string, text: string): string;
  bold(text: string): string;
  style?(text: string, options: { fg?: any }): string;
  colors?: Record<string, any>;
  appearance?: "light" | "dark";
};

interface AgentSnapshot {
  id: string;
  type: string;
  description: string;
  status: string;
  startedAt: number;
  completedAt?: number;
  error?: string;
  toolUses: number;
  depth: number;
  parentAgentId?: string;
  isBackground?: boolean;
  tokens?: { input: number; output: number; total: number };
}

type Activity =
  | { kind: "tool"; text: string }
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "idle" };

interface AgentVM {
  id: string;
  type: string;
  description: string;
  status: string;
  startedAt: number;
  completedAt?: number;
  error?: string;
  toolUses: number;
  turns?: number;
  maxTurns?: number;
  tokens: number;
  percent: number | null;
  compactions: number;
  activity?: Activity;
  model?: string;
}

// ---- ANSI-aware width helpers ----

// Sticky variant for zero-allocation scanning.
// eslint-disable-next-line no-control-regex
const ANSI_STICKY = /\x1b\[[0-9;?]*[ -/]*[@-~]/y;

function charWidth(cp: number): number {
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (
    (cp >= 0x0300 && cp <= 0x036f) || // combining diacritical marks
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x200b && cp <= 0x200f) || // zero-width spaces/joiners, bidi marks
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x2064) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) || // variation selectors
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  ) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) return 2;
  return 1;
}

function visibleWidth(s: string): number {
  let w = 0;
  for (let i = 0; i < s.length; ) {
    if (s.charCodeAt(i) === 0x1b) {
      ANSI_STICKY.lastIndex = i;
      const m = ANSI_STICKY.exec(s);
      if (m) { i += m[0].length; continue; }
    }
    const cp = s.codePointAt(i)!;
    w += charWidth(cp);
    i += cp > 0xffff ? 2 : 1;
  }
  return w;
}

/** Clip a styled line to `width` terminal cells, keeping ANSI sequences intact. */
export function fitLine(s: string, width: number): string {
  if (width <= 0) return "";
  if (visibleWidth(s) <= width) return s;
  let out = "";
  let w = 0;
  const budget = width - 1; // room for the ellipsis
  for (let i = 0; i < s.length; ) {
    if (s.charCodeAt(i) === 0x1b) {
      ANSI_STICKY.lastIndex = i;
      const m = ANSI_STICKY.exec(s);
      if (m) { out += m[0]; i += m[0].length; continue; }
    }
    const cp = s.codePointAt(i)!;
    const cw = charWidth(cp);
    if (w + cw > budget) { out += "…\x1b[0m"; return out; }
    const len = cp > 0xffff ? 2 : 1;
    out += s.slice(i, i + len);
    w += cw;
    i += len;
  }
  return out;
}

// ---- formatting ----

export function formatTurns(turns: number, maxTurns?: number): string {
  if (maxTurns != null) return `${turns}/${maxTurns} turns`;
  return `${turns} turn${turns === 1 ? "" : "s"}`;
}

function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M token`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k token`;
  return `${count} token`;
}

function formatElapsed(ms: number): string {
  const t = Math.max(0, ms);
  if (t < 60_000) return `${Math.floor(t / 1000)}s`;
  let days = Math.floor(t / 86_400_000);
  let hours = Math.floor((t % 86_400_000) / 3_600_000);
  let minutes = Math.floor((t % 3_600_000) / 60_000);
  let seconds = Math.round((t % 60_000) / 1000);
  if (seconds === 60) { seconds = 0; minutes++; }
  if (minutes === 60) { minutes = 0; hours++; }
  if (hours === 24) { hours = 0; days++; }
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  return `${minutes}m ${seconds}s`;
}

function displayName(type: string): string {
  if (type === "general-purpose") return "Agent";
  return type;
}

function modeLabel(type: string): string | undefined {
  // general-purpose is the one built-in with promptMode "append".
  return type === "general-purpose" ? "twin" : undefined;
}

function sanitizeText(value: string): string {
  // Strip C0/C1 controls (including ESC) from untrusted content before it is
  // rendered, so model output or tool arguments can't inject terminal escapes.
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
}

function oneLine(value: unknown, max: number): string {
  const raw = sanitizeText(value == null ? "" : String(value));
  const line = raw.split("\n").map(l => l.trim()).find(l => l.length > 0) ?? "";
  const flat = line.replace(/\s+/g, " ");
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
}

function shortenPath(p: unknown, cwd: string): string {
  if (p == null || p === "") return ".";
  let s = sanitizeText(String(p));
  if (cwd && s.startsWith(cwd + "/")) s = s.slice(cwd.length + 1);
  else if (process.env.HOME && s.startsWith(process.env.HOME + "/")) s = "~/" + s.slice(process.env.HOME.length + 1);
  if (s.length > 44) {
    const segs = s.split("/").filter(Boolean);
    if (segs.length > 2) return "…/" + segs.slice(-2).join("/");
  }
  return s || ".";
}

function quote(s: unknown, max = 30): string {
  const t = oneLine(s, max);
  return t ? `"${t}"` : "";
}

function summarizeList(values: unknown[], max: number): string {
  const strings = values.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  if (strings.length === 0) return "";
  const first = oneLine(strings[0], max);
  return strings.length > 1 ? `${first} +${strings.length - 1}` : first;
}

function compactArgs(args: any): string {
  if (!args || typeof args !== "object") return args == null ? "" : oneLine(args, 48);
  for (const key of ["query", "url", "pattern", "path", "prompt", "file", "command"]) {
    if (typeof args[key] === "string" && args[key]) return oneLine(args[key], 48);
  }
  // Multi-value tools (web_search's `queries`, fetch_content's `urls`, …) would
  // otherwise fall through to a raw JSON dump.
  for (const key of ["queries", "urls", "paths", "files"]) {
    const v = args[key];
    if (Array.isArray(v)) {
      const s = summarizeList(v, 40);
      if (s) return s;
    }
  }
  for (const v of Object.values(args)) {
    if (typeof v === "string" && v) return oneLine(v, 48);
    if (Array.isArray(v)) {
      const s = summarizeList(v, 40);
      if (s) return s;
    }
  }
  try { return oneLine(JSON.stringify(args), 48); } catch { return ""; }
}

/** Human-readable, concrete description of one running tool call. */
export function describeToolCall(name: string, rawArgs: unknown, cwd: string): string {
  const a: any = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
  switch (name) {
    case "bash":
      return `bash · ${oneLine(a.command, 56) || "…"}`;
    case "read":
      return `read · ${shortenPath(a.path, cwd)}`;
    case "write":
      return `write · ${shortenPath(a.path, cwd)}`;
    case "edit":
      return `edit · ${shortenPath(a.path, cwd)}`;
    case "ls":
      return `ls · ${shortenPath(a.path ?? ".", cwd)}`;
    case "grep": {
      const parts = ["grep", quote(a.pattern)];
      if (a.path) parts.push(shortenPath(a.path, cwd));
      if (a.glob) parts.push(quote(a.glob));
      return parts.filter(Boolean).join(" · ");
    }
    case "find": {
      const parts = ["find", quote(a.pattern)];
      if (a.path) parts.push(shortenPath(a.path, cwd));
      return parts.filter(Boolean).join(" · ");
    }
    case "codemode":
      return `codemode · ${oneLine(a.code, 50) || "running script"}`;
    case "web_search": {
      const list = Array.isArray(a.queries) ? a.queries : a.query != null ? [a.query] : [];
      const first = quote(list.find((q: unknown) => typeof q === "string" && q.trim()), 44);
      return `web_search · ${first || "…"}${list.length > 1 ? ` +${list.length - 1}` : ""}`;
    }
    default: {
      const summary = compactArgs(a);
      return summary ? `${name} · ${summary}` : name;
    }
  }
}

/** Concrete activity for a live agent: pending tool calls, else streaming text/thinking. */
export function describeLiveActivity(rec: any, cwd: string): Activity {
  const state = rec?.session?.agent?.state;
  if (!state) return { kind: "idle" };

  const pending: Set<string> | undefined = state.pendingToolCalls;
  if (pending && pending.size > 0) {
    const msgs: any[] = Array.isArray(state.messages) ? state.messages : [];
    const calls: { name: string; args: unknown }[] = [];
    outer: for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
      for (let j = m.content.length - 1; j >= 0; j--) {
        const c = m.content[j];
        if (c?.type === "toolCall" && pending.has(c.id)) {
          calls.unshift({ name: c.name, args: c.arguments });
          if (calls.length >= pending.size) break outer;
        }
      }
    }
    if (calls.length > 0) {
      const first = describeToolCall(calls[0].name, calls[0].args, cwd);
      return { kind: "tool", text: calls.length > 1 ? `${first} +${calls.length - 1}` : first };
    }
  }

  const sm = state.streamingMessage;
  if (sm?.role === "assistant" && Array.isArray(sm.content)) {
    const text = sm.content.filter((c: any) => c?.type === "text").map((c: any) => c.text ?? "").join("");
    if (text.trim()) return { kind: "text", text };
    const think = sm.content.filter((c: any) => c?.type === "thinking").map((c: any) => c.thinking ?? c.text ?? "").join("");
    if (think.trim()) {
      return { kind: "thinking", text: think };
    }
  }
  return { kind: "idle" };
}

/** Width of everything before the activity content on a running row (gutter + connector + indent + ⎿). */
const ACTIVITY_PREFIX_CELLS = 10;
/** Cells at the left edge of a clipped thinking window that fade toward the background. */
const THINKING_FADE_CELLS = 16;
/** Cells at the right edge where newly streamed characters are scrambled and decode over ticks. */
const THINKING_DECODE_CELLS = 16;
/** All single-cell (half-width) glyphs used for the decode scramble. */
const MIX_HALF = "ɐɑɒɔəɘɛɜɞɟɢɦɨɪɭɯɴɵɸɹɻɽʀʁʂʃʈʉʊʋʌʍʎʏʐʑʔʕʘｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎﾏﾐﾑﾒﾓﾔﾕﾖﾗﾘﾙﾚﾛﾜﾝABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789#%&@$?*!<>{}[]=+~^";

type GlyphUnit = { text: string; width: number };

/** Split a flattened string into visible units (zero-width marks stay with their base). */
function splitUnits(flat: string): GlyphUnit[] {
  const units: GlyphUnit[] = [];
  for (let i = 0; i < flat.length; ) {
    const cp = flat.codePointAt(i)!;
    const len = cp > 0xffff ? 2 : 1;
    const ch = flat.slice(i, i + len);
    const w = charWidth(cp);
    if (w === 0 && units.length > 0) units[units.length - 1].text += ch;
    else units.push({ text: ch, width: w });
    i += len;
  }
  return units;
}

/**
 * Take only the tail of `text` as flattened glyph units that fits in `maxWidth`
 * cells, without processing the whole string. `overflowCells` is how many cells
 * were dropped from the left (at least up to maxWidth + THINKING_FADE_CELLS).
 */
function tailUnits(text: string, maxWidth: number): { units: GlyphUnit[]; clipped: boolean; overflowCells: number } {
  if (maxWidth <= 0) return { units: [], clipped: text.length > 0, overflowCells: 0 };
  let end = text.length;
  while (end > 0 && /\s/.test(text[end - 1])) end--;
  if (end === 0) return { units: [], clipped: false, overflowCells: 0 };
  const wanted = maxWidth + THINKING_FADE_CELLS;
  let chunkLen = Math.max(maxWidth * 4, 256);
  let start = Math.max(0, end - chunkLen);
  for (;;) {
    if (start > 0) {
      const c = text.charCodeAt(start);
      // Do not start a slice in the middle of a surrogate pair.
      if (c >= 0xdc00 && c <= 0xdfff) start = Math.max(0, start - 1);
    }
    let chunk = sanitizeText(text.slice(start, end)).replace(/\s+/g, " ");
    if (start > 0 && chunk.startsWith(" ")) chunk = chunk.slice(1);
    else if (start === 0) chunk = chunk.trim();
    const all = splitUnits(chunk);
    let total = 0;
    for (const u of all) total += u.width;
    if (total >= wanted || start === 0) {
      let first = 0;
      let overflowCells = 0;
      while (first < all.length && total > maxWidth) {
        const w = all[first].width;
        total -= w;
        overflowCells += w;
        first++;
      }
      // A single unit wider than the window (only possible for tiny widths) is dropped.
      while (first < all.length && all[first].width > maxWidth) {
        overflowCells += all[first].width;
        first++;
      }
      return {
        units: all.slice(first),
        clipped: start > 0 || overflowCells > 0,
        overflowCells,
      };
    }
    start = Math.max(0, start - chunkLen);
    chunkLen *= 2;
  }
}

type Rgb = { r: number; g: number; b: number };

function colorToRgb(value: any): Rgb | null {
  if (!value) return null;
  if (typeof value === "string") {
    const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value);
    if (!m) return null;
    const d = m[1].length === 3 ? [...m[1]].map(c => c + c).join("") : m[1];
    return { r: parseInt(d.slice(0, 2), 16), g: parseInt(d.slice(2, 4), 16), b: parseInt(d.slice(4, 6), 16) };
  }
  if (value.kind === "rgb") return { r: value.r, g: value.g, b: value.b };
  return null;
}

function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  return {
    r: Math.round(a.r + (b.r - a.r) * t),
    g: Math.round(a.g + (b.g - a.g) * t),
    b: Math.round(a.b + (b.b - a.b) * t),
  };
}

function styleRgb(text: string, rgb: Rgb, theme: Theme): string {
  if (typeof theme.style === "function") {
    return theme.style(text, { fg: { kind: "rgb", r: rgb.r, g: rgb.g, b: rgb.b } });
  }
  return `\x1b[38;2;${rgb.r};${rgb.g};${rgb.b}m${text}\x1b[39m`;
}

function hashSeed(value: string): number {
  let h = 2166136261;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h | 0;
}

function hash01(a: number, b: number, seed = 0): number {
  let h = 2166136261;
  h = Math.imul(h ^ (a + 0x9e3779b9), 16777619);
  h = Math.imul(h ^ (b + 0x85ebca6b), 16777619);
  h = Math.imul(h ^ seed, 16777619);
  h ^= h >>> 13;
  h = Math.imul(h, 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function smooth01(t: number): number {
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return t * t * (3 - 2 * t);
}

/**
 * Render a thinking text as a single-line window: the left 16 cells fade toward the
 * background once the text has overflowed the window (smoothly ramped in), and the
 * right 16 cells show half-width scrambled glyphs that decode as the text streams.
 * Newlines/whitespace are collapsed so the row never wraps.
 */
export function renderThinkingWindow(text: string, width: number, theme: Theme, tick = 0, seed = 0): string {
  if (width <= 0) return "";
  const { units, clipped, overflowCells } = tailUnits(text, width);
  if (units.length === 0) return "";

  const totalWidth = units.reduce((sum, u) => sum + u.width, 0);
  // Fade only kicks in once old characters are pushed out; ramps in over 16 overflowed cells.
  const fadeStrength = clipped ? Math.min(1, overflowCells / THINKING_FADE_CELLS) : 0;

  const colors: any = theme.colors;
  const baseRgb = colorToRgb(colors?.muted ?? colors?.thinkingText ?? colors?.text);
  const bgRgb = colorToRgb(colors?.background ?? colors?.bg)
    ?? (theme.appearance === "dark" ? { r: 0, g: 0, b: 0 } : { r: 255, g: 255, b: 255 });

  const D = Math.min(THINKING_DECODE_CELLS, totalWidth);
  let out = "";
  let run = "";
  const flush = () => { if (run) { out += theme.fg("muted", run); run = ""; } };

  let cellPos = 0;
  for (let j = 0; j < units.length; j++) {
    const unit = units[j];
    let glyph = unit.text;
    const after = totalWidth - cellPos - unit.width;
    let garbled = false;
    if (after < D && unit.width === 1) {
      const progress = (after + 0.5) / Math.max(1, D);
      const p = 0.95 * Math.pow(1 - Math.min(1, progress), 1.45);
      if (hash01(j, tick, seed) < p) {
        glyph = MIX_HALF[Math.floor(hash01(j + 1000, tick + 53, seed ^ 0x5bd1e995) * MIX_HALF.length)]!;
        garbled = true;
      }
    }
    let alpha = 1;
    if (fadeStrength > 0 && cellPos < THINKING_FADE_CELLS) {
      const t = smooth01((cellPos + 1) / THINKING_FADE_CELLS);
      alpha = 1 - fadeStrength * (1 - t);
    }
    if (alpha < 0.05) {
      flush();
      out += " ".repeat(unit.width);
    } else if (alpha < 0.999) {
      flush();
      if (baseRgb) out += styleRgb(glyph, mixRgb(bgRgb, baseRgb, alpha), theme);
      else out += theme.fg(alpha > 0.5 ? "muted" : "dim", glyph);
    } else if (garbled) {
      flush();
      out += theme.fg("muted", glyph);
    } else {
      run += glyph;
    }
    cellPos += unit.width;
  }
  flush();
  return out;
}

/** Plain streaming text: keep the newest tail, clipped to `width` cells with an ellipsis. */
function renderTailText(text: string, width: number, theme: Theme): string {
  if (width <= 0) return "";
  const { units, clipped } = tailUnits(text, width);
  if (units.length === 0) return "";
  let total = units.reduce((sum, u) => sum + u.width, 0);
  let first = 0;
  if (clipped) {
    // Reserve one cell for the leading ellipsis.
    while (first < units.length && total > width - 1) {
      total -= units[first].width;
      first++;
    }
  }
  const body = units.slice(first).map(u => u.text).join("");
  return theme.fg("dim", (clipped ? "…" : "") + body);
}

/** Render an activity line body for the given available width (cells after the tree prefix). */
export function renderActivity(act: Activity | undefined, availWidth: number, theme: Theme, tick = 0, seed = 0): string {
  if (!act || act.kind === "idle") return theme.fg("dim", "thinking…");
  if (act.kind === "thinking") {
    const label = "thinking · ";
    const win = availWidth > label.length ? availWidth - label.length : 1;
    return theme.fg("dim", label) + renderThinkingWindow(act.text, win, theme, tick, seed);
  }
  if (act.kind === "text") return renderTailText(act.text, availWidth, theme);
  return theme.fg("dim", act.text ?? "");
}

// ---- rendering ----

interface VMs {
  running: AgentVM[];
  queued: AgentVM[];
  finished: AgentVM[];
}

function tokenSegment(vm: AgentVM, theme: Theme): string {
  let s = theme.fg("dim", formatTokens(vm.tokens));
  const annot: string[] = [];
  if (vm.percent != null) {
    const color = vm.percent >= 85 ? "error" : vm.percent >= 70 ? "warning" : "dim";
    annot.push(theme.fg(color, `${Math.round(vm.percent)}%`));
  }
  if (vm.compactions > 0) annot.push(theme.fg("dim", `⇊${vm.compactions}`));
  if (annot.length > 0) {
    s += theme.fg("dim", " (") + annot.join(theme.fg("dim", " · ")) + theme.fg("dim", ")");
  }
  return s;
}

function statsSegments(vm: AgentVM, theme: Theme, now: number): string[] {
  const end = vm.completedAt ?? now;
  const segs: string[] = [];
  if (vm.model) segs.push(theme.fg("dim", vm.model));
  if (vm.toolUses > 0) segs.push(theme.fg("dim", `${vm.toolUses} tool use${vm.toolUses === 1 ? "" : "s"}`));
  if (vm.turns != null) segs.push(theme.fg("dim", formatTurns(vm.turns, vm.maxTurns)));
  if (vm.tokens > 0) segs.push(tokenSegment(vm, theme));
  segs.push(theme.fg("dim", formatElapsed(end - vm.startedAt)));
  return segs;
}

function statsLine(vm: AgentVM, theme: Theme, now: number): string {
  return statsSegments(vm, theme, now).join(theme.fg("dim", " · "));
}

function nameLine(vm: AgentVM, theme: Theme, now: number): string {
  const lbl = modeLabel(vm.type);
  const modeTag = lbl ? ` ${theme.fg("dim", `(${lbl})`)}` : "";
  return `${theme.bold(displayName(vm.type))}${modeTag}  ${theme.fg("muted", vm.description)} ${theme.fg("dim", "·")} ${statsLine(vm, theme, now)}`;
}

function finishedLineParts(vm: AgentVM, theme: Theme, now: number): { icon: string; body: string; statusText: string } {
  let icon: string;
  let statusText = "";
  if (vm.status === "completed") {
    icon = theme.fg("success", "✓");
  } else if (vm.status === "steered") {
    icon = theme.fg("warning", "✓");
    statusText = theme.fg("warning", " (turn limit)");
  } else if (vm.status === "stopped") {
    icon = theme.fg("dim", "■");
    statusText = theme.fg("dim", " stopped");
  } else if (vm.status === "error") {
    icon = theme.fg("error", "✗");
    const errMsg = vm.error ? `: ${oneLine(vm.error, 60)}` : "";
    statusText = theme.fg("error", ` error${errMsg}`);
  } else {
    icon = theme.fg("error", "✗");
    statusText = theme.fg("warning", " aborted");
  }
  const lbl = modeLabel(vm.type);
  const modeTag = lbl ? ` ${theme.fg("dim", `(${lbl})`)}` : "";
  const segs = statsSegments(vm, theme, now);
  const name = theme.fg("dim", displayName(vm.type));
  const body = `${name}${modeTag}  ${theme.fg("dim", vm.description)} ${theme.fg("dim", "·")} ${segs.join(theme.fg("dim", " · "))}`;
  return { icon, body, statusText };
}

/** Build the widget's lines from view models. Exported for offline previewing. */
export function buildWidgetLines(
  vms: VMs,
  theme: Theme,
  width: number,
  now = Date.now(),
  frameIdx = 0,
): string[] {
  const running = vms.running ?? [];
  const queued = vms.queued ?? [];
  const finished = vms.finished ?? [];
  const hasActive = running.length > 0 || queued.length > 0;
  if (!hasActive && finished.length === 0) return [];

  const frame = SPINNER[frameIdx % SPINNER.length];
  const headingColor = hasActive ? "accent" : "dim";
  const headingIcon = hasActive ? "●" : "○";

  type Item = {
    kind: "running" | "queued" | "finished";
    lines: string[];
  };
  const items: Item[] = [];

  for (const vm of running) {
    // Give each row its own decode seed so concurrent agents don't scramble in lockstep.
    const seed = hashSeed(vm.id);
    items.push({
      kind: "running",
      lines: [
        `${theme.fg("accent", frame)} ${nameLine(vm, theme, now)}`,
        `  ⎿  ${renderActivity(vm.activity, Math.max(8, width - ACTIVITY_PREFIX_CELLS), theme, frameIdx, seed)}`,
      ],
    });
  }
  if (queued.length > 0) {
    items.push({
      kind: "queued",
      lines: [`${theme.fg("muted", "◦")} ${theme.fg("dim", `${queued.length} queued`)}`],
    });
  }
  for (const vm of finished) {
    const { icon, body, statusText } = finishedLineParts(vm, theme, now);
    items.push({
      kind: "finished",
      lines: [`${icon} ${body}${statusText}`],
    });
  }

  // Fit within the line cap: heading + body(+overflow) <= MAX_WIDGET_LINES.
  const maxBody = MAX_WIDGET_LINES - 1;
  const totalBody = items.reduce((n, it) => n + it.lines.length, 0);

  const rendered: Item[] = [];
  if (totalBody <= maxBody) {
    rendered.push(...items);
  } else {
    const budget = maxBody - 1; // reserve the overflow line
    let used = 0;
    let hiddenRunning = 0;
    let hiddenFinished = 0;
    let queuedDropped = false;
    for (const it of items) {
      if (used + it.lines.length <= budget) {
        rendered.push(it);
        used += it.lines.length;
      } else if (it.kind === "running") hiddenRunning++;
      else if (it.kind === "queued") queuedDropped = true;
      else hiddenFinished++;
    }
    const parts: string[] = [];
    if (hiddenRunning > 0) parts.push(`${hiddenRunning} running`);
    if (queuedDropped) parts.push(`${queued.length} queued`);
    if (hiddenFinished > 0) parts.push(`${hiddenFinished} finished`);
    const hiddenTotal = hiddenRunning + (queuedDropped ? queued.length : 0) + hiddenFinished;
    rendered.push({ kind: "finished", lines: [`${theme.fg("dim", `+${hiddenTotal} more (${parts.join(", ")})`)}`] });
  }

  const out: string[] = [
    `${theme.fg(headingColor, headingIcon)} ${theme.fg(headingColor, "I, the Omniscient and Omnipotent.")}`,
  ];

  const lastIdx = rendered.length - 1;
  rendered.forEach((it, idx) => {
    const isLast = idx === lastIdx;
    const connector = isLast ? "└─" : "├─";
    const childPrefix = isLast ? "   " : "│  ";
    it.lines.forEach((line, li) => {
      if (li === 0) out.push(`  ${theme.fg("dim", connector)} ${line}`);
      else out.push(`  ${theme.fg("dim", childPrefix)}${line}`);
    });
  });

  return out.map(l => fitLine(l, width));
}

interface StatsCacheEntry {
  session: unknown;
  status: string;
  turns: number | undefined;
  percent: number | null;
  at: number;
  final: boolean;
}

interface TurnTracker {
  session: unknown;
  turns: number;
  unsubscribe?: () => void;
}

// ---- extension ----

export default function (pi: ExtensionAPI): void {
  const agents = new Map<string, AgentSnapshot>();
  const finishedSince = new Map<string, number>();
  const statsCache = new Map<string, StatsCacheEntry>();
  const turnTrackers = new Map<string, TurnTracker>();
  const unsubs: (() => void)[] = [];

  let uiCtx: ExtensionContext["ui"] | undefined;
  let tui: any;
  let registered = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let tickCount = 0;
  let cwd = process.cwd();
  let lastVMs: VMs | undefined;
  let refreshing = false;

  function registry(): any {
    return (globalThis as any)[MANAGER_KEY];
  }

  function stopTurnTracker(id: string): void {
    const tracker = turnTrackers.get(id);
    if (!tracker) return;
    turnTrackers.delete(id);
    try { tracker.unsubscribe?.(); } catch { /* session gone */ }
  }

  /**
   * Count turns from the live session's `turn_end` events — the same signal
   * pi-subagents uses for its `↻N` counter and for enforcing maxTurns.
   * `getSessionStats().assistantMessages` is session-lifetime and keeps earlier
   * runs of a resumed session, so it can drift from the enforced turn limit.
   */
  function turnTrackerFor(id: string, session: any): TurnTracker | undefined {
    const existing = turnTrackers.get(id);
    if (existing && existing.session === session) return existing;
    if (existing) stopTurnTracker(id);
    if (typeof session?.subscribe !== "function") return undefined;
    const tracker: TurnTracker = { session, turns: 0 };
    try {
      const off = session.subscribe((event: any) => {
        if (event?.type === "turn_end") tracker.turns++;
      });
      if (typeof off === "function") tracker.unsubscribe = off;
      else if (off && typeof off.unsubscribe === "function") tracker.unsubscribe = () => off.unsubscribe();
    } catch {
      return undefined;
    }
    turnTrackers.set(id, tracker);
    return tracker;
  }

  function collectVMs(now: number): VMs {
    const reg = registry();
    const running: AgentVM[] = [];
    const queued: AgentVM[] = [];
    const finished: AgentVM[] = [];

    for (const snap of agents.values()) {
      const rec = typeof reg?.getRecord === "function" ? reg.getRecord(snap.id) : undefined;
      // Background-only surface: a foreground run has its inline result at the Agent call.
      // Drop it from the snapshot map too, otherwise every foreground run leaks an entry.
      if ((rec?.isBackground ?? snap.isBackground) === false) {
        agents.delete(snap.id);
        finishedSince.delete(snap.id);
        statsCache.delete(snap.id);
        stopTurnTracker(snap.id);
        continue;
      }

      const status: string = rec?.status ?? snap.status;
      const type: string = sanitizeText(rec?.type ?? snap.type);
      const description: string = sanitizeText(rec?.description ?? snap.description);
      const startedAt: number = rec?.startedAt ?? snap.startedAt;
      const completedAt: number | undefined = rec?.completedAt ?? snap.completedAt;
      const error: string | undefined = rec?.error ?? snap.error;
      const toolUses: number = rec ? (rec.toolUses ?? 0) : (snap.toolUses ?? 0);
      const session = rec?.session;
      let turns: number | undefined;
      let percent: number | null = null;
      let model: string | undefined;
      const sm = session?.model;
      if (sm) model = sm.id || sm.name || undefined;
      if (session) {
        // getSessionStats() walks every session entry, so cache it: refreshed at
        // most once per STATS_TTL_MS while running, invalidated by usage events,
        // and frozen once the agent has settled.
        const cached = statsCache.get(snap.id);
        const isFinal = status !== "running" && status !== "queued";
        if (
          cached &&
          cached.session === session &&
          cached.status === status &&
          (cached.final || now - cached.at < STATS_TTL_MS)
        ) {
          turns = cached.turns;
          percent = cached.percent;
        } else {
          try {
            const st = session.getSessionStats();
            turns = typeof st?.assistantMessages === "number" ? st.assistantMessages : undefined;
            percent = st?.contextUsage?.percent ?? null;
          } catch { /* session gone */ }
          statsCache.set(snap.id, { session, status, turns, percent, at: now, final: isFinal });
        }
      } else {
        statsCache.delete(snap.id);
      }
      // Prefer the live turn_end count while the run is active (and preserve the
      // final count after it settles); fall back to session stats when the
      // session can't be observed.
      if (session) {
        const tracker = status === "running" ? turnTrackerFor(snap.id, session) : turnTrackers.get(snap.id);
        if (tracker) turns = Math.max(1, tracker.turns);
      }
      const u = rec?.lifetimeUsage;
      let tokens = u ? u.input + u.output + u.cacheWrite : 0;
      if (!u && snap.tokens?.total) tokens = snap.tokens.total;

      const vm: AgentVM = {
        id: snap.id,
        type,
        description,
        status,
        startedAt,
        completedAt,
        error,
        toolUses,
        turns,
        maxTurns: rec?.invocation?.maxTurns,
        tokens,
        percent,
        compactions: rec?.compactionCount ?? 0,
        activity: status === "running" ? describeLiveActivity(rec, cwd) : undefined,
        model,
      };

      if (status === "running") { finishedSince.delete(snap.id); running.push(vm); }
      else if (status === "queued") { finishedSince.delete(snap.id); queued.push(vm); }
      else {
        if (!finishedSince.has(snap.id)) finishedSince.set(snap.id, now);
        if (now - finishedSince.get(snap.id)! <= FINISHED_LINGER_MS) finished.push(vm);
        else {
          agents.delete(snap.id);
          finishedSince.delete(snap.id);
          statsCache.delete(snap.id);
          stopTurnTracker(snap.id);
        }
      }
    }
    const byStart = (a: AgentVM, b: AgentVM) => a.startedAt - b.startedAt;
    running.sort(byStart); queued.sort(byStart); finished.sort(byStart);
    return { running, queued, finished };
  }

  function refresh(): void {
    if (!uiCtx) return;
    if (refreshing) return;
    refreshing = true;
    try {
      // Any explicit refresh restarts the cadence so state changes show immediately.
      if (timer) { clearTimeout(timer); timer = undefined; }
      const now = Date.now();
      const vms = collectVMs(now);
      lastVMs = vms;
      const empty = vms.running.length === 0 && vms.queued.length === 0 && vms.finished.length === 0;

      if (empty) {
        if (registered) {
          uiCtx.setWidget(WIDGET_KEY, undefined);
          registered = false;
          tui = undefined;
        }
        return;
      }

      tickCount++;

      if (!registered) {
        uiCtx.setWidget(
          WIDGET_KEY,
          (t: any, theme: Theme) => {
            tui = t;
            let cacheKey = "";
            let cacheLines: string[] = [];
            return {
              render: () => {
                const nowNow = Date.now();
                const w = t?.terminal?.columns ?? process.stdout.columns ?? 120;
                const cur = lastVMs ?? collectVMs(nowNow);
                lastVMs = cur;
                // Reuse the last lines across unrelated TUI redraws within the same tick/second.
                const key = `${w}|${tickCount}|${Math.floor(nowNow / 1000)}`;
                if (key === cacheKey) return cacheLines;
                cacheKey = key;
                cacheLines = buildWidgetLines(cur, theme, w, nowNow, tickCount);
                return cacheLines;
              },
              invalidate: () => {
                // Theme changed — re-register so the factory captures the new theme.
                registered = false;
                tui = undefined;
                cacheKey = "";
                cacheLines = [];
              },
            };
          },
          { placement: "aboveEditor" },
        );
        registered = true;
      } else {
        tui?.requestRender?.();
      }

      const hasLive = vms.running.length > 0 || vms.queued.length > 0;
      timer = setTimeout(() => {
        timer = undefined;
        // Timer callbacks are outside Pi's extension error boundary: an exception
        // here would be uncaught and could take down the whole process. Swallow
        // transient UI/session races (the next event restarts the cadence).
        try {
          refresh();
        } catch {
          /* session/UI raced with teardown; stop until the next explicit refresh */
        }
      }, hasLive ? TICK_MS : FINISHED_TICK_MS);
    } finally {
      refreshing = false;
    }
  }

  function onAgentEvent(payload: any): void {
    if (!payload?.id) return;
    const reg = registry();
    const rec = typeof reg?.getRecord === "function" ? reg.getRecord(payload.id) : undefined;
    const prev = agents.get(payload.id);

    // Top-level agents only: nested children and workflow-owned children are not widget rows.
    const depth = payload.depth ?? rec?.depth ?? prev?.depth ?? 1;
    if (depth !== 1) return;
    if ((payload.parentAgentId ?? rec?.parentAgentId ?? prev?.parentAgentId) !== undefined) return;
    if ((payload.workflowId ?? rec?.workflowId ?? prev?.workflowId) !== undefined) return;

    // Full lifecycle payloads carry status + startedAt; minimal payloads (e.g.
    // steer_subagent's { id, message }) must be completed from the live record.
    const full = typeof payload.status === "string" && typeof payload.startedAt === "number";
    if (!full && !rec && !prev) return;

    const base = rec ?? prev;
    const status = payload.status ?? base?.status ?? "running";
    // A fresh run of a resumed agent must start its own turn count.
    if (status === "running" && prev?.status !== "running") stopTurnTracker(payload.id);
    agents.set(payload.id, {
      id: payload.id,
      type: sanitizeText(payload.type ?? base?.type ?? "general-purpose"),
      description: sanitizeText(payload.description ?? base?.description ?? ""),
      status,
      startedAt: payload.startedAt ?? base?.startedAt ?? Date.now(),
      // Full payloads are authoritative for optional fields so a resumed run
      // clears the previous run's completedAt/error instead of inheriting them.
      completedAt: full ? payload.completedAt : (base?.completedAt ?? payload.completedAt),
      error: full ? payload.error : (base?.error ?? payload.error),
      toolUses: payload.toolUses ?? base?.toolUses ?? 0,
      depth,
      isBackground: rec?.isBackground ?? payload.isBackground ?? prev?.isBackground,
      tokens: full ? payload.tokens : prev?.tokens,
    });
    // Drop cached stats on every lifecycle event (including compaction, whose
    // context % must not wait out the TTL) so the next refresh re-reads them.
    statsCache.delete(payload.id);
    refresh();
  }

  // Usage reports arrive as turns finish; drop the cached stats so the next tick re-reads them.
  function onUsageEvent(payload: any): void {
    if (!payload?.id) return;
    statsCache.delete(payload.id);
  }

  for (const ev of [
    "subagents:created",
    "subagents:started",
    "subagents:completed",
    "subagents:failed",
    "subagents:steered",
    "subagents:compacted",
  ]) {
    unsubs.push(pi.events.on(ev, onAgentEvent));
  }
  unsubs.push(pi.events.on("subagents:usage", onUsageEvent));

  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI) return;
    uiCtx = ctx.ui;
    cwd = ctx.cwd ?? process.cwd();
    registered = false;
    tui = undefined;
    lastVMs = undefined;
    for (const id of [...turnTrackers.keys()]) stopTurnTracker(id);
    refresh();
  });

  pi.on("session_shutdown", () => {
    if (timer) { clearTimeout(timer); timer = undefined; }
    if (uiCtx && registered) {
      try { uiCtx.setWidget(WIDGET_KEY, undefined); } catch { /* ctx gone */ }
    }
    registered = false;
    tui = undefined;
    uiCtx = undefined;
    lastVMs = undefined;
    tickCount = 0;
    agents.clear();
    finishedSince.clear();
    statsCache.clear();
    for (const id of [...turnTrackers.keys()]) stopTurnTracker(id);
    for (const u of unsubs.splice(0)) {
      try { u(); } catch { /* ignore */ }
    }
  });
}
