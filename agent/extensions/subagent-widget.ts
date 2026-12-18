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
import { createInteraction, type InteractionController, type RosterRow } from "./subagent-widget/interaction.ts";
import { openAgentConversation } from "./subagent-widget/overlays.ts";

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

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
// Sticky variant for zero-allocation scanning.
// eslint-disable-next-line no-control-regex
const ANSI_STICKY = /\x1b\[[0-9;?]*[ -/]*[@-~]/y;

function charWidth(cp: number): number {
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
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

function oneLine(value: unknown, max: number): string {
  const raw = value == null ? "" : String(value);
  const line = raw.split("\n").map(l => l.trim()).find(l => l.length > 0) ?? "";
  const flat = line.replace(/\s+/g, " ");
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
}

/** Clip from the left: keep the most recent tail of a streaming line. */
function tailSnippet(text: string, max: number): string {
  let end = text.length;
  while (end > 0) {
    let nl = end;
    while (nl > 0 && text.charCodeAt(nl - 1) !== 10) nl--;
    const line = text.slice(nl, end).trim().replace(/\s+/g, " ");
    if (line) return line.length > max ? "…" + line.slice(-(max - 1)) : line;
    if (nl === 0) break;
    end = nl - 1;
  }
  return "";
}

function shortenPath(p: unknown, cwd: string): string {
  if (p == null || p === "") return ".";
  let s = String(p);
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

function compactArgs(args: any): string {
  if (!args || typeof args !== "object") return args == null ? "" : oneLine(args, 48);
  for (const key of ["query", "url", "pattern", "path", "prompt", "file", "command"]) {
    if (typeof args[key] === "string" && args[key]) return oneLine(args[key], 48);
  }
  for (const v of Object.values(args)) {
    if (typeof v === "string" && v) return oneLine(v, 48);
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
    if (text.trim()) {
      const s = tailSnippet(text, 90);
      if (s) return { kind: "text", text: s };
    }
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

/** Take only the tail of `text` as a flattened single line, without processing the whole string. */
function takeTailFlat(text: string, width: number): { vis: string; clipped: boolean } {
  let end = text.length;
  while (end > 0 && /\s/.test(text[end - 1])) end--;
  if (end === 0) return { vis: "", clipped: false };
  const chunkLen = Math.max(width * 4, 256);
  let start = Math.max(0, end - chunkLen);
  for (;;) {
    let chunk = text.slice(start, end).replace(/\s+/g, " ");
    if (start === 0) chunk = chunk.trim();
    else if (chunk.charCodeAt(0) === 32) chunk = chunk.slice(1);
    if (chunk.length >= width || start === 0) {
      const clipped = start > 0 || chunk.length > width;
      return { vis: clipped ? chunk.slice(-width) : chunk, clipped };
    }
    start = Math.max(0, start - chunkLen);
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
  const { vis, clipped } = takeTailFlat(text, width);
  if (!vis) return "";

  const L = vis.length;
  // Fade only kicks in once old characters are pushed out; ramps in over 16 overflowed chars.
  const overflow = clipped ? Math.max(0, text.length - width) : 0;
  const fadeStrength = overflow > 0 ? Math.min(1, overflow / THINKING_FADE_CELLS) : 0;

  const colors: any = theme.colors;
  const baseRgb = colorToRgb(colors?.muted ?? colors?.thinkingText ?? colors?.text);
  const bgRgb = colorToRgb(colors?.background ?? colors?.bg)
    ?? (theme.appearance === "dark" ? { r: 0, g: 0, b: 0 } : { r: 255, g: 255, b: 255 });

  const D = Math.min(THINKING_DECODE_CELLS, L);
  let out = "";
  let run = "";
  const flush = () => { if (run) { out += theme.fg("muted", run); run = ""; } };

  for (let j = 0; j < L; j++) {
    let glyph = vis[j];
    const r = L - 1 - j;
    let garbled = false;
    if (r < D) {
      const progress = (r + 0.5) / D;
      const p = 0.95 * Math.pow(1 - progress, 1.45);
      if (hash01(j, tick, seed) < p) {
        glyph = MIX_HALF[Math.floor(hash01(j + 1000, tick + 53, seed ^ 0x5bd1e995) * MIX_HALF.length)];
        garbled = true;
      }
    }
    let alpha = 1;
    if (fadeStrength > 0 && j < THINKING_FADE_CELLS) {
      const t = smooth01((j + 1) / THINKING_FADE_CELLS);
      alpha = 1 - fadeStrength * (1 - t);
    }
    if (alpha < 0.05) { flush(); out += " "; continue; }
    if (alpha < 0.999) {
      flush();
      if (baseRgb) out += styleRgb(glyph, mixRgb(bgRgb, baseRgb, alpha), theme);
      else out += theme.fg(alpha > 0.5 ? "muted" : "dim", glyph);
    } else if (garbled) {
      flush();
      out += theme.fg("muted", glyph);
    } else {
      run += glyph;
    }
  }
  flush();
  return out;
}

/** Render an activity line body for the given available width (cells after the tree prefix). */
export function renderActivity(act: Activity | undefined, availWidth: number, theme: Theme, tick = 0, seed = 0): string {
  if (!act || act.kind === "idle") return theme.fg("dim", "thinking…");
  if (act.kind === "thinking") {
    const label = "thinking · ";
    const win = availWidth > label.length ? availWidth - label.length : 1;
    return theme.fg("dim", label) + renderThinkingWindow(act.text, win, theme, tick, seed);
  }
  return theme.fg("dim", act.text ?? "");
}

// ---- rendering ----

interface WidgetSelection {
  cursorKey?: string;
  viewingKey?: string;
}

interface VMs {
  running: AgentVM[];
  queued: AgentVM[];
  finished: AgentVM[];
  selection?: WidgetSelection;
  hint?: string;
}

const AGENT_HINT = "esc to interrupt · ← for agents · ↓ to manage";

/** Selectable rows in rendered order: running agents, then finished agents. */
export function rosterFromVMs(vms: VMs): RosterRow[] {
  const rows: RosterRow[] = [];
  for (const vm of vms.running) rows.push({ key: `agent:${vm.id}`, kind: "agent", id: vm.id });
  for (const vm of vms.finished) rows.push({ key: `agent:${vm.id}`, kind: "agent", id: vm.id });
  return rows;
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

function statsLine(vm: AgentVM, theme: Theme, now: number): string {
  const segs: string[] = [];
  if (vm.turns != null) segs.push(theme.fg("dim", formatTurns(vm.turns, vm.maxTurns)));
  if (vm.toolUses > 0) segs.push(theme.fg("dim", `${vm.toolUses} tool use${vm.toolUses === 1 ? "" : "s"}`));
  if (vm.tokens > 0) segs.push(tokenSegment(vm, theme));
  if (vm.model) segs.push(theme.fg("dim", vm.model));
  segs.push(theme.fg("dim", formatElapsed((now - vm.startedAt))));
  return segs.join(theme.fg("dim", " · "));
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
  const segs: string[] = [];
  if (vm.turns != null) segs.push(theme.fg("dim", formatTurns(vm.turns, vm.maxTurns)));
  if (vm.toolUses > 0) segs.push(theme.fg("dim", `${vm.toolUses} tool use${vm.toolUses === 1 ? "" : "s"}`));
  if (vm.model) segs.push(theme.fg("dim", vm.model));
  segs.push(theme.fg("dim", formatElapsed((vm.completedAt ?? now) - vm.startedAt)));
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
  rowMap?: (number | undefined)[],
): string[] {
  const running = vms.running ?? [];
  const queued = vms.queued ?? [];
  const finished = vms.finished ?? [];
  const selection = vms.selection;
  const hasActive = running.length > 0 || queued.length > 0;
  if (!hasActive && finished.length === 0) return [];

  const frame = SPINNER[frameIdx % SPINNER.length];
  const headingColor = hasActive ? "accent" : "dim";
  const headingIcon = hasActive ? "●" : "○";

  type Item = {
    kind: "running" | "queued" | "finished";
    lines: string[];
    rowKey?: string;
    rosterIndex?: number;
  };
  const items: Item[] = [];
  let rosterIndex = 0;

  for (const vm of running) {
    // Give each row its own decode seed so concurrent agents don't scramble in lockstep.
    const seed = hashSeed(vm.id);
    items.push({
      kind: "running",
      rowKey: `agent:${vm.id}`,
      rosterIndex: rosterIndex++,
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
      rowKey: `agent:${vm.id}`,
      rosterIndex: rosterIndex++,
      lines: [`${icon} ${body}${statusText}`],
    });
  }

  // Fit within the line cap: heading + body(+overflow) + hint <= MAX_WIDGET_LINES.
  const maxBody = MAX_WIDGET_LINES - 2;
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
  if (rowMap) rowMap.push(undefined);

  const lastIdx = rendered.length - 1;
  rendered.forEach((it, idx) => {
    const isLast = idx === lastIdx;
    const connector = isLast ? "└─" : "├─";
    const childPrefix = isLast ? "   " : "│  ";
    const selected = it.rowKey !== undefined && selection?.cursorKey === it.rowKey;
    const gutter = selected ? `${theme.fg("accent", "❯")} ` : "  ";
    it.lines.forEach((line, li) => {
      if (li === 0) out.push(`${gutter}${theme.fg("dim", connector)} ${line}`);
      else out.push(`  ${theme.fg("dim", childPrefix)}${line}`);
      if (rowMap) rowMap.push(it.rosterIndex);
    });
  });

  const hint = vms.hint ?? AGENT_HINT;
  out.push(`  ${theme.fg("dim", hint)}`);
  if (rowMap) rowMap.push(undefined);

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

// ---- extension ----

export default function (pi: ExtensionAPI): void {
  const agents = new Map<string, AgentSnapshot>();
  const finishedSince = new Map<string, number>();
  const statsCache = new Map<string, StatsCacheEntry>();
  const unsubs: (() => void)[] = [];

  let uiCtx: ExtensionContext["ui"] | undefined;
  let tui: any;
  let registered = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let tickCount = 0;
  let cwd = process.cwd();
  let lastVMs: VMs | undefined;
  let currentCtx: ExtensionContext | undefined;
  let interaction: InteractionController | undefined;
  let refreshing = false;

  function registry(): any {
    return (globalThis as any)[MANAGER_KEY];
  }

  function openRow(row: RosterRow): Promise<void> | void {
    const ctx = currentCtx;
    if (!ctx) return;
    if (row.kind !== "agent") return;
    const rec = registry()?.getRecord?.(row.id);
    if (!rec) {
      try { ctx.ui.notify?.("Agent is no longer available.", "info"); } catch { /* ignore */ }
      return;
    }
    return openAgentConversation({ ctx, record: rec, pi, showCost: false, scrollbarMode: "auto" });
  }

  function ensureInteraction(): void {
    if (interaction || !uiCtx) return;
    interaction = createInteraction({
      ui: uiCtx,
      getRoster: () => rosterFromVMs(lastVMs ?? collectVMs(Date.now())),
      openRow,
      getTui: () => tui,
      requestRender: () => { try { tui?.requestRender?.(); } catch { /* ignore */ } },
    });
    interaction.attach();
  }

  function collectVMs(now: number): VMs {
    const reg = registry();
    const running: AgentVM[] = [];
    const queued: AgentVM[] = [];
    const finished: AgentVM[] = [];

    for (const snap of agents.values()) {
      const rec = typeof reg?.getRecord === "function" ? reg.getRecord(snap.id) : undefined;
      if (!rec && !snap) continue;
      // Background-only surface: a foreground run has its inline result at the Agent call.
      if (rec?.isBackground === false) continue;

      const status: string = rec?.status ?? snap.status;
      const type: string = rec?.type ?? snap.type;
      const description: string = rec?.description ?? snap.description;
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
        else { agents.delete(snap.id); finishedSince.delete(snap.id); statsCache.delete(snap.id); }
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
        try { if (interaction?.active) interaction.deactivate(); } catch { /* ignore */ }
        if (registered) {
          uiCtx.setWidget(WIDGET_KEY, undefined);
          registered = false;
          tui = undefined;
        }
        return;
      }

      try { interaction?.clampSelection(); } catch { /* ignore */ }
      tickCount++;

      if (!registered) {
        uiCtx.setWidget(
          WIDGET_KEY,
          (t: any, theme: Theme) => {
            tui = t;
            let cacheKey = "";
            let cacheLines: string[] = [];
            let hitRows: (number | undefined)[] = [];
            return {
              render: () => {
                const nowNow = Date.now();
                const w = t?.terminal?.columns ?? process.stdout.columns ?? 120;
                const cur = lastVMs ?? collectVMs(nowNow);
                lastVMs = cur;
                const rows = rosterFromVMs(cur);
                const cursorIdx = interaction?.cursorRowIndex();
                const cursorKey = cursorIdx !== undefined ? rows[cursorIdx]?.key : undefined;
                const viewingKey = interaction?.viewingKey;
                const hint = interaction?.hint?.() ?? AGENT_HINT;
                // Reuse the last lines across unrelated TUI redraws within the same tick/second.
                const key = `${w}|${tickCount}|${Math.floor(nowNow / 1000)}|${cursorKey ?? ""}|${viewingKey ?? ""}|${hint}`;
                if (key === cacheKey) return cacheLines;
                cacheKey = key;
                const outRows: (number | undefined)[] = [];
                cacheLines = buildWidgetLines(
                  { ...cur, selection: { cursorKey, viewingKey }, hint },
                  theme,
                  w,
                  nowNow,
                  tickCount,
                  outRows,
                );
                hitRows = outRows;
                return cacheLines;
              },
              handleMouse: (event: any) =>
                interaction ? interaction.handleMouse(event, (y: number) => hitRows[y]) : undefined,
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
        refresh();
      }, hasLive ? TICK_MS : FINISHED_TICK_MS);
    } finally {
      refreshing = false;
    }
  }

  function onAgentEvent(payload: any): void {
    if (!payload?.id) return;
    // Top-level agents only; nested children are not widget rows.
    if (payload.depth !== undefined && payload.depth !== 1) return;
    if (payload.parentAgentId) return;

    const prev = agents.get(payload.id);
    agents.set(payload.id, {
      id: payload.id,
      type: payload.type ?? prev?.type ?? "general-purpose",
      description: payload.description ?? prev?.description ?? "",
      status: payload.status ?? prev?.status ?? "running",
      startedAt: payload.startedAt ?? prev?.startedAt ?? Date.now(),
      completedAt: payload.completedAt ?? prev?.completedAt,
      error: payload.error ?? prev?.error,
      toolUses: payload.toolUses ?? prev?.toolUses ?? 0,
      depth: payload.depth ?? prev?.depth ?? 1,
      isBackground: payload.isBackground ?? prev?.isBackground,
      tokens: payload.tokens ?? prev?.tokens,
    });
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
    currentCtx = ctx;
    uiCtx = ctx.ui;
    cwd = ctx.cwd ?? process.cwd();
    registered = false;
    tui = undefined;
    lastVMs = undefined;
    ensureInteraction();
    refresh();
  });

  pi.on("session_shutdown", () => {
    if (timer) { clearTimeout(timer); timer = undefined; }
    if (uiCtx && registered) {
      try { uiCtx.setWidget(WIDGET_KEY, undefined); } catch { /* ctx gone */ }
    }
    try { interaction?.dispose(); } catch { /* ignore */ }
    interaction = undefined;
    currentCtx = undefined;
    registered = false;
    tui = undefined;
    uiCtx = undefined;
    lastVMs = undefined;
    for (const u of unsubs.splice(0)) {
      try { u(); } catch { /* ignore */ }
    }
  });
}
