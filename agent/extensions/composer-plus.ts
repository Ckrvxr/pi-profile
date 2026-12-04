/**
 * composer-plus — micro-style mouse editing for the pi prompt.
 *
 * Mirrors how micro (internal/action/actions.go: MousePress/MouseDrag/
 * MouseRelease) handles the mouse, adapted to pi's prompt editor:
 *
 *   press         caret goes there at once and the selection resets
 *   drag          selects characters from the press point; holding at the
 *                 top or bottom edge scrolls through hidden prompt lines
 *   double-click  select the word under the click, copy it
 *   triple-click  select the whole logical line
 *   quadruple     select the entire prompt, then the cycle restarts (this
 *                 escalation follows Ghostty, not micro's two-state flags)
 *   drag after    extends word-wise after a double-click and line-wise after
 *                 a triple-click, like micro's AddWord/AddLineToSelection
 *   same spot     keeps escalating word / line / all; one click elsewhere
 *                 (or after 500ms) clears the selection
 *   shift-click   extends the selection to the clicked cell, from the far
 *                 edge of the current one or from the caret (VS Code); only
 *                 fires when the terminal forwards shift to the app
 *   middle-click  paste the clipboard at the clicked position, replacing any
 *                 selection (micro's middleclick, Ghostty's middle paste);
 *                 not available under tmux, whose mouse protocol maps the
 *                 middle button to right-click paste
 *   release       the caret ends up at the far edge of a dragged selection
 *   while a selection is up: typing, pasting, Backspace, or Delete replaces it
 *
 * Deliberate deviations from micro: word bounds follow Intl.Segmenter, so
 * 中文分词 selects 中文 instead of the whole run micro's unicode letter scan
 * would take, words grow across / - + \ ~ _ . like pi's own transcript word
 * selection (a double-click takes /tmp/foo/bar.ts whole), triple-click stops
 * at the line's text rather than swallowing the newline, and same-spot
 * clicks escalate word→line→all the way Ghostty does.
 *
 * Upstream pi deliberately leaves press/drag/release unhandled so its own
 * screen-level drag works over editor rows, but that selection only feeds
 * copy and vanishes on the next click. Claiming the press here keeps the
 * renderer out of editor gestures, so the selection survives and typing
 * replaces it. Drags started on the transcript still use pi's native
 * select-and-copy path.
 *
 * Deletion replays pi's own keys rather than calling setText(), because setText
 * discards the editor's collapsed paste registry. Backspace across a line
 * start joins lines, so a multi-line selection removes cleanly; grapheme units
 * count a collapsed paste marker as one character, matching pi's segments.
 *
 * Needs fullscreen TUI mode, the default, where pi routes mouse events to
 * components. In regular mode the terminal keeps the mouse and pi never asks.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { copyToClipboard, CustomEditor } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, Key, matchesKey, renderFakeCursor, sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";
import type { EditorComponent, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";

type Point = { line: number; col: number };
type Selection = { start: Point; end: Point };
type VisualRow = { logicalLine: number; startCol: number; length: number };
/** Editor members that are private in the types but present at runtime. */
type EditorInternals = {
	lastWidth?: number;
	paddingX?: number;
	scrollOffset?: number;
	renderedVisibleLineCount?: number;
	tui?: { terminal: { rows: number } };
	buildVisualLineMap?: (width: number) => VisualRow[];
	layoutText?: (width: number) => { hasCursor: boolean; cursorPos?: number }[];
	segment?: (text: string, mode: "grapheme") => Iterable<{ segment: string }>;
};

const WORD_CHAR = /[\p{L}\p{N}_]/u;
/**
 * pi's transcript word selection joins words across these (plus "."), so a
 * double-click takes a whole /tmp/foo/bar.ts rather than one component.
 * Matched here so the composer agrees with the transcript and Ghostty.
 */
const JOINER_CHAR = /[\-+/\\~_.]/u;
/** Same window pi uses for DOUBLE_CLICK_INTERVAL_MS, so the gesture feels native. */
const CLICK_WINDOW_MS = 500;
const BACKSPACE = "\x7f";
const DELETE = "\x1b[3~";
const LEFT = "\x1b[D";
const RIGHT = "\x1b[C";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
// Pi wraps its software cursor with markers; preserve the underlying character.
const [FAKE_CURSOR_START, FAKE_CURSOR_END] = renderFakeCursor("\0").split("\0");

const graphemeSegmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
/**
 * "zh" gives dictionary word segmentation for CJK and still handles Latin and
 * mixed text, so a double-click on 中文分词 selects 中文 rather than the whole run.
 */
const wordSegmenter = new Intl.Segmenter("zh", { granularity: "word" });

/** Fallback for editors without Pi's marker-aware segmenter. */
function units(text: string): string[] {
	return Array.from(graphemeSegmenter.segment(text), (part) => part.segment);
}

function cmp(a: Point, b: Point): number {
	return a.line - b.line || a.col - b.col;
}

const rangeBetween = (a: Point, b: Point): Selection =>
	cmp(a, b) <= 0 ? { start: a, end: b } : { start: b, end: a };

/** Word bounds around a column, in the string indices the editor uses for its caret. */
function wordRange(line: string, col: number, segment: (text: string) => string[] = units): { start: number; end: number } | undefined {
	const wordAt = (index: number) => {
		if (index < 0 || index >= line.length) return undefined;
		for (const seg of wordSegmenter.segment(line)) {
			if (!seg.isWordLike) continue;
			if (index >= seg.index && index < seg.index + seg.segment.length)
				return { start: seg.index, end: seg.index + seg.segment.length };
		}
		return undefined;
	};

	// A caret resting just past a word's end still belongs to that word.
	const raw = wordAt(col) ?? wordAt(col - 1);
	if (raw) {
		// Grow across joiner-bridged runs: joiners, then another word. Words
		// touching with nothing between them (two Chinese words) stay separate.
		let { start, end } = raw;
		for (;;) {
			let i = start - 1;
			while (i >= 0 && JOINER_CHAR.test(line[i]!)) i--;
			if (i === start - 1) break;
			const prev = i >= 0 ? wordAt(i) : undefined;
			if (!prev || prev.end !== i + 1) break;
			start = prev.start;
		}
		for (;;) {
			let j = end;
			while (j < line.length && JOINER_CHAR.test(line[j]!)) j++;
			if (j === end) break;
			if (j >= line.length) {
				// Trailing joiner: attach even without a following word
				// (sentence-final period), so 'end.' selects whole.
				end = j;
				break;
			}
			const next = wordAt(j);
			if (!next || next.start !== j) break;
			end = next.end;
		}
		return { start, end };
	}

	// micro: double-clicking a non-word character selects exactly that character.
	if (col >= line.length) return undefined;
	const at = segment(line.slice(col));
	const first = at[0];
	if (first && !WORD_CHAR.test(first)) return { start: col, end: col + first.length };
	return undefined;
}

function wordStart(line: string, col: number, segment: (text: string) => string[]): number {
	const anchor = col > 0 && !WORD_CHAR.test(line[col] ?? "") ? col - 1 : col;
	return wordRange(line, anchor, segment)?.start ?? col;
}

function wordEnd(line: string, col: number, segment: (text: string) => string[]): number {
	return wordRange(line, col, segment)?.end ?? col;
}

/** Reverse video across a cell range, leaving the surrounding styling alone. */
function invertRange(line: string, from: number, to: number): string {
	if (to <= from) return line;
	const head = sliceByColumn(line, 0, from);
	const mid = sliceByColumn(line, from, to - from).replaceAll("\x1b[0m", "\x1b[0m\x1b[7m");
	const tail = sliceByColumn(line, to, Math.max(0, visibleWidth(line) - to));
	return `${head}\x1b[7m${mid}\x1b[27m${tail}`;
}

/** PI_COMPOSER_PLUS_DEBUG=2 dumps full event payloads; 1 keeps the terse line. */
function verbose(event: TuiMouseEvent): string {
	if (process.env.PI_COMPOSER_PLUS_DEBUG !== "2") return "";
	return ` event=${JSON.stringify({
		...event,
		// fixed fields only noise the log
		screenX: undefined,
		screenY: undefined,
		width: event.width,
		height: event.height,
	})}`;
}

/** Best-effort clipboard text: pi core exports the copy side only. */
function readClipboard(): string {
	try {
		let text = "";
		if (process.platform === "darwin") {
			text = spawnSync("pbpaste", { encoding: "utf8" }).stdout ?? "";
		} else if (process.platform === "win32") {
			const r = spawnSync("powershell", ["-NoProfile", "-Command", "[Console]::Out.Write((Get-Clipboard -Raw))"], { encoding: "utf8" });
			text = r.status === 0 ? (r.stdout ?? "") : "";
		} else {
			let r = spawnSync("wl-paste", ["-n"], { encoding: "utf8" });
			if (r.status !== 0) r = spawnSync("xclip", ["-o", "-selection", "clipboard"], { encoding: "utf8" });
			text = r.status === 0 ? (r.stdout ?? "") : "";
		}
		return text;
	} catch {
		return "";
	}
}

function createMouseSelectEditor(
	base: EditorComponent & Record<PropertyKey, unknown>,
	tui: { requestRender(): void; hasActiveSelection?(): boolean; copyActiveSelectionToClipboard?(): Promise<boolean> },
	keybindings: { matches(data: string, action: "app.message.copy"): boolean },
	onDebug: (message: string) => void = () => {},
): EditorComponent {
	let selection: Selection | undefined;
	/**
	 * pi hands out every press and release but synthesizes a `click` for only some
	 * of them, and its counter cycles on %3 where micro alternates word/line — so
	 * repeated clicks are counted here from press events, which always arrive.
	 */
	let gesture: { x: number; y: number; clicks: number; at: number } | undefined;
	/** micro's OrigSelection[0]: the press point a character drag extends from. */
	let anchor: Point | undefined;
	let mode: "char" | "word" | "line" | "all" = "char";
	/** micro's OrigSelection: the word/line a drag extends. */
	let gestureSelection: Selection | undefined;
	/** True only while THIS press is down; foreign gestures (e.g. zentui's own
	 * scroll tracking) must see releases handed through untouched. */
	let gestureOwned = false;
	let dragging = false;
	let dragPoint: Point | undefined;
	let scrollTimer: ReturnType<typeof setInterval> | undefined;
	let scrollEvent: TuiMouseEvent | undefined;
	// A wheel-scrolled viewport stays independent of the editing cursor until input.
	let wheelOffset: number | undefined;
	const stopScrolling = () => {
		if (scrollTimer) clearInterval(scrollTimer);
		scrollTimer = undefined;
		scrollEvent = undefined;
	};
	let cache: { source: readonly string[]; selection: Selection; out: string[] } | undefined;
	const internals = (): EditorInternals => (base as unknown) as EditorInternals;
	const editorUnits = (text: string): string[] => {
		const segment = internals().segment;
		return segment ? Array.from(segment.call(base, text, "grapheme"), (part) => part.segment) : units(text);
	};

	const cursor = (): Point | undefined => (base as unknown as { getCursor?: () => Point }).getCursor?.();
	const lines = (): string[] =>
		typeof base.getLines === "function"
			? (base as unknown as { getLines(): string[] }).getLines()
			: base.getText().split("\n");
	const forwardMouse = (event: TuiMouseEvent) =>
		(base.handleMouse as ((e: TuiMouseEvent) => TuiMouseEventResult | undefined) | undefined)?.(event);
	const sendKeys = (count: number, key: string) => {
		for (let i = 0; i < count; i++) base.handleInput(key);
	};

	/** Editor renders body rows as padding + text, so the text column is its padding. */
	const textInset = (width: number): number =>
		Math.min(internals().paddingX ?? 0, Math.max(0, Math.floor((width - 1) / 2)));

	const rowMap = (width: number): VisualRow[] | undefined =>
		internals().buildVisualLineMap?.(internals().lastWidth ?? width);

	/**
	 * Map a component-relative cell to a logical (line, col) with the same
	 * grapheme walk the base editor's click handler uses, so the anchor agrees
	 * with where pi places the caret. y outside the text rows gives undefined
	 * unless clampRows pulls it back to the nearest one, for drags that leave
	 * the editor while the button is still down.
	 */
	function visualPoint(event: TuiMouseEvent, clampRows = false): Point | undefined {
		const rows = rowMap(event.width);
		const visible = internals().renderedVisibleLineCount;
		if (!rows || rows.length === 0 || visible === undefined) return undefined;
		let y = event.y;
		if (y < 1 || y > visible) {
			if (!clampRows) return undefined;
			y = Math.max(1, Math.min(visible, y));
		}
		const row = rows[y - 1 + (internals().scrollOffset ?? 0)];
		if (!row) return undefined;
		const line = lines()[row.logicalLine];
		if (line === undefined) return undefined;
		const chunk = line.slice(row.startCol, row.startCol + row.length);
		const target = event.x - textInset(event.width);
		if (target <= 0) return { line: row.logicalLine, col: row.startCol };
		let column = 0;
		let offset = 0;
		for (const unit of editorUnits(chunk)) {
			const next = column + visibleWidth(unit);
			if (target < next) return { line: row.logicalLine, col: row.startCol + offset };
			column = next;
			offset += unit.length;
		}
		return { line: row.logicalLine, col: row.startCol + chunk.length };
	}

	const selectionText = (sel: Selection): string => {
		const all = lines();
		const parts: string[] = [];
		for (let line = sel.start.line; line <= sel.end.line; line++) {
			const text = all[line] ?? "";
			const from = line === sel.start.line ? sel.start.col : 0;
			const to = line === sel.end.line ? sel.end.col : text.length;
			parts.push(text.slice(Math.min(from, text.length), Math.min(to, text.length)));
		}
		return parts.join("\n");
	};

	const isArmed = (): boolean => selection !== undefined && cmp(selection.start, selection.end) < 0;

	const drop = () => {
		if (!selection) return;
		selection = undefined;
		gestureSelection = undefined;
		tui.requestRender();
	};

	/** Walk the caret to a logical point with pi's own arrows, verifying the result. */
	function gotoPoint(target: Point): boolean {
		const visited = new Set<string>();
		for (;;) {
			const here = cursor();
			if (!here) return false;
			const order = cmp(here, target);
			if (order === 0) return true;
			const position = `${here.line}:${here.col}`;
			if (visited.has(position)) return false;
			visited.add(position);
			if (here.line < target.line) sendKeys(1, DOWN);
			else if (here.line > target.line) sendKeys(1, UP);
			else if (here.col < target.col) sendKeys(1, RIGHT);
			else sendKeys(1, LEFT);
		}
	}

	/**
	 * Delete the selected span by replaying Backspace from its end: pi joins
	 * lines at column zero and cleans up collapsed pastes itself, which
	 * setText() would undo by dropping the paste registry.
	 */
	function deleteSelection(): boolean {
		const sel = selection;
		if (!sel || !isArmed()) return false;
		const parts = selectionText(sel).split("\n");
		let total = 0;
		for (let i = 0; i < parts.length; i++) total += editorUnits(parts[i]).length + (i > 0 ? 1 : 0);
		if (total <= 0) return false;
		if (!gotoPoint(sel.end)) return false;
		sendKeys(total, BACKSPACE);
		selection = undefined;
		gestureSelection = undefined;
		return true;
	}

	function selectFor(gestureMode: "word" | "line" | "all", at: Point): Selection | undefined {
		const all = lines();
		const line = all[at.line];
		if (line === undefined) return undefined;
		if (gestureMode === "word") {
			const word = wordRange(line, at.col, editorUnits);
			return word ? { start: { line: at.line, col: word.start }, end: { line: at.line, col: word.end } } : undefined;
		}
		if (gestureMode === "line") {
			return { start: { line: at.line, col: 0 }, end: { line: at.line, col: line.length } };
		}
		const last = all.length - 1;
		return { start: { line: 0, col: 0 }, end: { line: last, col: (all[last] ?? "").length } };
	}

	/** micro's SelectTo / AddWordToSelection / AddLineToSelection, per mode. */
	function extendDrag(current: Point): void {
		const from = anchor;
		if (!from) return;
		if (mode === "char") {
			selection = rangeBetween(from, current);
			return;
		}
		const origin = gestureSelection;
		if (!origin) return;
		if (cmp(current, origin.start) < 0) {
			const line = lines()[current.line] ?? "";
			const col = mode === "word" ? wordStart(line, current.col, editorUnits) : 0;
			selection = { start: { line: current.line, col }, end: origin.end };
		} else if (cmp(current, origin.end) > 0) {
			const line = lines()[current.line] ?? "";
			const col = mode === "word" ? wordEnd(line, current.col, editorUnits) : line.length;
			selection = { start: origin.start, end: { line: current.line, col } };
		} else {
			selection = origin;
		}
	}

	function scrollDrag(): void {
		const event = scrollEvent;
		if (!event || !gestureOwned || !anchor) return;
		const visible = internals().renderedVisibleLineCount ?? 0;
		const direction = event.y < 1 ? UP : event.y > visible ? DOWN : undefined;
		if (!direction) return;
		const rows = rowMap(event.width);
		const offset = internals().scrollOffset ?? 0;
		if (!rows || (direction === UP ? offset <= 0 : offset + visible >= rows.length)) return;
		const edge = visualPoint(event, true);
		if (!edge || !gotoPoint(edge)) return;
		base.handleInput(direction);
		const point = cursor();
		if (!point) return;
		dragPoint = { ...point };
		extendDrag(dragPoint);
		tui.requestRender();
	}

	function onPointerPress(event: TuiMouseEvent): boolean {
		const at = Date.now();
		const previous = gesture;
		const repeat =
			previous !== undefined && previous.x === event.x && previous.y === event.y && at - previous.at <= CLICK_WINDOW_MS;
		const clicks = repeat ? previous.clicks + 1 : 1;
		gesture = { x: event.x, y: event.y, clicks, at };
		// Ghostty-style escalation on the same spot: 2=word, 3=line, 4=all,
		// then restart; a click elsewhere or a closed window resets to plain.
		const step = clicks === 1 ? 1 : ((clicks - 2) % 3) + 2;
		mode = step === 1 ? "char" : step === 2 ? "word" : step === 3 ? "line" : "all";

		const point = visualPoint(event);
		if (!point) return false;
		anchor = point;
		dragging = false;
		// micro places the caret on press and drops any earlier selection with it.
		drop();
		forwardMouse({ ...event, type: "click", clickCount: 1 });
		if (mode === "char") {
			gestureSelection = undefined;
		} else {
			gestureSelection = selectFor(mode, point);
			if (gestureSelection) {
				selection = gestureSelection;
				if (mode === "word") {
					void copyToClipboard(selectionText(gestureSelection)).catch(() => onDebug("clipboard copy failed"));
				}
			}
		}
		tui.requestRender();
		onDebug(`press clicks=${clicks} mode=${mode} point=${JSON.stringify(point)} sel=${JSON.stringify(selection)}`);
		return true;
	}

	const overrides: Record<PropertyKey, unknown> = {
		render(width: number): readonly string[] {
			const editor = internals();
			const layout = editor.layoutText;
			let source: readonly string[];
			if (wheelOffset !== undefined && layout) {
				// The base renderer always follows its cursor. When it is outside the
				// requested viewport, supply a cursor-less anchor for this render only.
				editor.layoutText = function (layoutWidth) {
					const rows = layout.call(base, layoutWidth);
					const terminalRows = editor.tui?.terminal.rows;
					const visible = terminalRows === undefined
						? (editor.renderedVisibleLineCount ?? 1)
						: Math.max(5, Math.floor(terminalRows * 0.3));
					const offset = Math.max(0, Math.min(wheelOffset!, Math.max(0, rows.length - visible)));
					wheelOffset = offset;
					editor.scrollOffset = offset;
					const cursorIndex = rows.findIndex((row) => row.hasCursor);
					if (cursorIndex >= offset && cursorIndex < offset + visible) return rows;
					return rows.map((row, index) => ({ ...row, hasCursor: index === offset, cursorPos: undefined }));
				};
				try {
					source = base.render(width) as readonly string[];
				} finally {
					editor.layoutText = layout;
				}
			} else {
				source = base.render(width) as readonly string[];
			}
			const sel = selection;
			if (!sel || cmp(sel.start, sel.end) >= 0) return source;
			if (cache && cache.source === source && cache.selection === sel) return cache.out;
			const rows = rowMap(width);
			if (!rows) return source;

			const scroll = internals().scrollOffset ?? 0;
			const pad = textInset(width);
			const all = lines();
			// A selected range replaces the caret visually. Remove both the hardware
			// cursor marker and the software-cursor wrapper until selection clears.
			const out = source.map((line) => line
				.replaceAll(CURSOR_MARKER, "")
				.replaceAll(FAKE_CURSOR_START!, "")
				.replaceAll(FAKE_CURSOR_END!, ""));
			for (let i = 0; i < rows.length; i++) {
				const row = rows[i];
				if (row.logicalLine < sel.start.line || row.logicalLine > sel.end.line) continue;
				const index = 1 + i - scroll; // row 0 is the editor's top border
				if (index < 1 || index > (internals().renderedVisibleLineCount ?? 0)) continue;
				const target = out[index];
				if (target === undefined) continue;
				const text = all[row.logicalLine] ?? "";
				const from = Math.max(row.startCol, row.logicalLine === sel.start.line ? sel.start.col : 0);
				const to = Math.min(
					row.startCol + row.length,
					row.logicalLine === sel.end.line ? sel.end.col : text.length,
				);
				if (to <= from) continue;
				const x0 = pad + visibleWidth(text.slice(row.startCol, from));
				const x1 = pad + visibleWidth(text.slice(row.startCol, to));
				out[index] = invertRange(target, x0, x1);
			}
			cache = { source, selection: sel, out };
			return out;
		},
		invalidate(): void {
			cache = undefined;
			(base.invalidate as (() => void) | undefined)?.call(base);
		},
		dispose(): void {
			stopScrolling();
			(base.dispose as (() => void) | undefined)?.call(base);
		},
		setText(...args: unknown[]): void {
			wheelOffset = undefined;
			stopScrolling();
			drop();
			(base.setText as ((...a: unknown[]) => void) | undefined)?.apply(base, args);
		},
		handleInput(data: string): void {
			wheelOffset = undefined;
			stopScrolling();
			const copyKey = keybindings.matches(data, "app.message.copy") || matchesKey(data, Key.super("c"));
			if (copyKey && tui.hasActiveSelection?.()) {
				void tui.copyActiveSelectionToClipboard?.().catch(() => onDebug("clipboard copy failed"));
				return;
			}
			if (copyKey && selection && isArmed()) {
				void copyToClipboard(selectionText(selection)).catch(() => onDebug("clipboard copy failed"));
				return;
			}
			if (selection) {
				const printable = data.length > 0 && data[0] !== "\x1b" && !/[\x00-\x1f\u007f]/u.test(data);
				const paste = data.startsWith("\x1b[200~");
				const replaces = printable || paste || data === BACKSPACE || data === DELETE;
				if (replaces && deleteSelection()) {
					if (printable || paste) base.handleInput(data);
					tui.requestRender();
					return;
				}
				drop();
			}
			base.handleInput(data);
		},
		handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
			onDebug(`mouse ${event.type}/${event.button} x=${event.x} y=${event.y} count=${event.clickCount}${verbose(event)}`);
			if (event.type === "wheel" && event.y >= 0 && event.y <= (internals().renderedVisibleLineCount ?? 0) + 1) {
				const rows = rowMap(event.width);
				const visible = internals().renderedVisibleLineCount ?? 0;
				const delta = event.wheelDelta ?? 0;
				if (rows && visible > 0 && rows.length > visible && delta !== 0 && internals().layoutText) {
					wheelOffset = Math.max(0, Math.min((wheelOffset ?? internals().scrollOffset ?? 0) + delta, rows.length - visible));
					tui.requestRender();
					return { handled: true };
				}
				return forwardMouse(event);
			}
			if (event.type === "press") wheelOffset = undefined;
			if (event.button === "middle") {
				// micro's middleclick / Ghostty's middle paste: caret there, clipboard
				// there. Not reachable under tmux: its mouse protocol reports the
				// middle button as right, so the check never fires (and right-click
				// paste is a Windows-only pi path anyway).
				if (event.type === "press") {
					const point = visualPoint(event);
					if (point) {
						const text = readClipboard();
						if (!text) return { handled: true, focus: true };
						gesture = undefined;
						gestureOwned = false;
						dragging = false;
						anchor = point; // swallow the click the renderer synthesizes
						if (selection && !deleteSelection()) drop();
						forwardMouse({ ...event, type: "click", clickCount: 1, button: "left" });
						base.handleInput(`\x1b[200~${text}\x1b[201~`);
						tui.requestRender();
						return { handled: true, focus: true };
					}
				}
				return forwardMouse(event);
			}
			// Other buttons (right, back/forward) are the renderer's business.
			if (event.button !== "left") return forwardMouse(event);

			if (event.type === "press") {
				stopScrolling();
				if (event.shift) {
					// VS Code semantics: extend from the selection edge the click
					// would drop, or from the caret when nothing is selected yet.
					const point = visualPoint(event);
					if (point) {
						// Swap first: the base click-to-caret below would otherwise
						// collapse the selection while we compute the extension from it.
						const previous = selection;
						const here = cursor();
						const from = previous
							? cmp(point, previous.start) <= 0
								? previous.end
								: previous.start
							: here
								? { ...here }
								: undefined;
						selection = undefined; // forwardMouse's plain click no longer sees one
						gesture = undefined;
						gestureOwned = false;
						dragging = false;
						anchor = point; // swallow the click the renderer synthesizes
						forwardMouse({ ...event, type: "click", clickCount: 1 });
						selection = from ? rangeBetween(from, point) : undefined;
						tui.requestRender();
						onDebug(`shift-extend -> ${JSON.stringify(selection)}`);
						return { handled: true, focus: true };
					}
				}
				// Claim the press so the renderer's screen-level selection stays out of
				// editor gestures. Outside the text rows the click belongs to pi's
				// completion menu or the border, so hand it through untouched.
				if (onPointerPress(event)) {
					gestureOwned = true;
					return { handled: true, capture: true, focus: true };
				}
				gesture = undefined;
				anchor = undefined;
				gestureOwned = false;
				return forwardMouse(event);
			}

			if (event.type === "drag" && gestureOwned && anchor) {
				const point = visualPoint(event, true);
				if (!point) return { handled: true, capture: true };
				dragging = true;
				dragPoint = point;
				extendDrag(point);
				const visible = internals().renderedVisibleLineCount ?? 0;
				if (event.y < 1 || event.y > visible) {
					scrollEvent = event;
					if (!scrollTimer) {
						scrollDrag();
						scrollTimer = setInterval(scrollDrag, 80);
						scrollTimer.unref?.();
					}
				} else {
					stopScrolling();
				}
				tui.requestRender();
				return { handled: true, capture: true };
			}

			if (event.type === "release") {
				stopScrolling();
				if (!gestureOwned) return forwardMouse(event);
				gestureOwned = false;
				if (anchor && isArmed() && dragging) {
					// micro parks the caret at the drag's far edge.
					if (dragPoint) gotoPoint(dragPoint);
				}
				dragging = false;
				return { handled: true, focus: true };
			}

			if (event.type === "click") {
				// The press already placed the caret and selected; a click from our own
				// gesture (pi synthesizes one after release) must not re-place it.
				if (gestureOwned || anchor) return { handled: true };
				drop();
				return forwardMouse(event);
			}

			return forwardMouse(event);
		},
	};

	return new Proxy(base as object, {
		get(target, prop) {
			const override = overrides[prop as string];
			if (override !== undefined) return override;
			const value = Reflect.get(target, prop, target);
			return typeof value === "function" && prop !== "constructor" ? value.bind(target) : value;
		},
		set(target, prop, value) {
			// Drop the selection before the prompt is submitted with it still armed.
			if (prop === "onSubmit" && typeof value === "function") {
				const submit = value as (text: string) => void;
				return Reflect.set(target, prop, (text: string) => {
					drop();
					submit(text);
				});
			}
			return Reflect.set(target, prop, value);
		},
	}) as unknown as EditorComponent;
}

export default function (pi: ExtensionAPI) {
	const debug = (message: string) => {
		if (!process.env.PI_COMPOSER_PLUS_DEBUG) return;
		try {
			appendFileSync("/tmp/composer-plus.log", message + "\n");
		} catch {}
	};

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		// Take over the editor that would have been installed, so nothing is dropped.
		const previous = ctx.ui.getEditorComponent();
		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			const base: EditorComponent =
				typeof previous === "function"
					? previous(tui, theme, keybindings)
					: new CustomEditor(tui, theme, keybindings);
			return createMouseSelectEditor(
				base as EditorComponent & Record<PropertyKey, unknown>,
				tui,
				keybindings,
				debug,
			);
		});
	});
}
