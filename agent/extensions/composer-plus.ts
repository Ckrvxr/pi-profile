/**
 * composer-plus — micro-style mouse editing for the pi prompt.
 *
 * Mirrors how micro (internal/action/actions.go: MousePress/MouseDrag/
 * MouseRelease) handles the mouse, adapted to pi's prompt editor:
 *
 *   press         caret goes there at once and the selection resets
 *   drag          selects characters from the press point
 *   double-click  select the word under the click, copy it
 *   triple-click  select the whole logical line
 *   drag after    extends word-wise after a double-click and line-wise after
 *                 a triple-click, like micro's AddWord/AddLineToSelection
 *   same spot     keeps alternating word / line like micro's flags do; one
 *                 click elsewhere (or after 500ms) clears the selection
 *   release       copies the selection to the clipboard, caret ends up at
 *                 the far edge of a dragged selection
 *   while a selection is up: a printable key, Backspace, or Delete replaces it
 *
 * Differences from micro, both deliberate: word bounds follow
 * Intl.Segmenter, so 中文分词 selects 中文 instead of the whole run micro's
 * unicode letter scan would take, and triple-click stops at the line's text
 * rather than swallowing the newline, so typing replaces a line without
 * joining it to the next one.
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
import { appendFileSync } from "node:fs";
import { CustomEditor, copyToClipboard } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";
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
	buildVisualLineMap?: (width: number) => VisualRow[];
};

const WORD_CHAR = /[\p{L}\p{N}_]/u;
/** Same window pi uses for DOUBLE_CLICK_INTERVAL_MS, so the gesture feels native. */
const CLICK_WINDOW_MS = 500;
/** A collapsed paste marker counts as one grapheme to pi, so it must here too. */
const PASTE_MARKER_SCAN = /\[paste #\d+( (\+\d+ lines|\d+ chars))?\]/g;
const BACKSPACE = "\x7f";
const DELETE = "\x1b[3~";
const LEFT = "\x1b[D";
const RIGHT = "\x1b[C";
const UP = "\x1b[A";
const DOWN = "\x1b[B";

const graphemeSegmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
/**
 * "zh" gives dictionary word segmentation for CJK and still handles Latin and
 * mixed text, so a double-click on 中文分词 selects 中文 rather than the whole run.
 */
const wordSegmenter = new Intl.Segmenter("zh", { granularity: "word" });

/** Pi's own grapheme units, so a collapsed paste marker stays a single unit. */
function units(text: string): string[] {
	const out: string[] = [];
	const pushGraphemes = (part: string) => {
		for (const g of graphemeSegmenter.segment(part)) out.push(g.segment);
	};
	let index = 0;
	for (const match of text.matchAll(PASTE_MARKER_SCAN)) {
		pushGraphemes(text.slice(index, match.index));
		out.push(match[0]);
		index = match.index + match[0].length;
	}
	pushGraphemes(text.slice(index));
	return out;
}

function cmp(a: Point, b: Point): number {
	return a.line - b.line || a.col - b.col;
}

const rangeBetween = (a: Point, b: Point): Selection =>
	cmp(a, b) <= 0 ? { start: a, end: b } : { start: b, end: a };

/** Word bounds around a column, in the string indices the editor uses for its caret. */
function wordRange(line: string, col: number): { start: number; end: number } | undefined {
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
	const word = wordAt(col) ?? wordAt(col - 1);
	if (word) return word;

	// micro: double-clicking a non-word character selects exactly that character.
	if (col >= line.length) return undefined;
	const at = units(line.slice(col));
	const first = at[0];
	if (first && !WORD_CHAR.test(first)) return { start: col, end: col + first.length };

	// Fallback for the segmenter answering nothing on a letter.
	let end = col;
	while (end < line.length && WORD_CHAR.test(line[end] ?? "")) end += 1;
	return end > col ? { start: col, end } : undefined;
}

function wordStart(line: string, col: number): number {
	const anchor = col > 0 && !WORD_CHAR.test(line[col] ?? "") ? col - 1 : col;
	return wordRange(line, anchor)?.start ?? col;
}

function wordEnd(line: string, col: number): number {
	return wordRange(line, col)?.end ?? col;
}

/** Reverse video across a cell range, leaving the surrounding styling alone. */
function invertRange(line: string, from: number, to: number): string {
	if (to <= from) return line;
	const head = sliceByColumn(line, 0, from);
	const mid = sliceByColumn(line, from, to - from).replaceAll("\x1b[0m", "\x1b[0m\x1b[7m");
	const tail = sliceByColumn(line, to, Math.max(0, visibleWidth(line) - to));
	return `${head}\x1b[7m${mid}\x1b[27m${tail}`;
}

function createMouseSelectEditor(
	base: EditorComponent & Record<PropertyKey, unknown>,
	tui: { requestRender(): void },
	isEnabled: () => boolean,
	onSelect: (text: string) => void,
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
	let mode: "char" | "word" | "line" = "char";
	/** micro's OrigSelection: the word/line a drag extends. */
	let gestureSelection: Selection | undefined;
	/** True only while THIS press is down; foreign gestures (e.g. zentui's own
	 * scroll tracking) must see releases handed through untouched. */
	let gestureOwned = false;
	let dragging = false;
	let cache: { source: readonly string[]; selection: Selection; out: string[] } | undefined;

	const internals = (): EditorInternals => (base as unknown) as EditorInternals;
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
		for (const unit of units(chunk)) {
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
		for (let guard = 0; guard < 500; guard++) {
			const here = cursor();
			if (!here) return false;
			const order = cmp(here, target);
			if (order === 0) return true;
			if (here.line < target.line) sendKeys(1, DOWN);
			else if (here.line > target.line) sendKeys(1, UP);
			else if (here.col < target.col) sendKeys(1, RIGHT);
			else sendKeys(1, LEFT);
		}
		return false;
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
		for (let i = 0; i < parts.length; i++) total += units(parts[i]).length + (i > 0 ? 1 : 0);
		if (total <= 0) return false;
		if (!gotoPoint(sel.end)) return false;
		sendKeys(total, BACKSPACE);
		selection = undefined;
		gestureSelection = undefined;
		return true;
	}

	function selectFor(gestureMode: "word" | "line", at: Point): Selection | undefined {
		const line = lines()[at.line];
		if (line === undefined) return undefined;
		if (gestureMode === "word") {
			const word = wordRange(line, at.col);
			return word ? { start: { line: at.line, col: word.start }, end: { line: at.line, col: word.end } } : undefined;
		}
		return { start: { line: at.line, col: 0 }, end: { line: at.line, col: line.length } };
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
			const col = mode === "word" ? wordStart(line, current.col) : 0;
			selection = { start: { line: current.line, col }, end: origin.end };
		} else if (cmp(current, origin.end) > 0) {
			const line = lines()[current.line] ?? "";
			const col = mode === "word" ? wordEnd(line, current.col) : line.length;
			selection = { start: origin.start, end: { line: current.line, col } };
		} else {
			selection = origin;
		}
	}

	function onPointerPress(event: TuiMouseEvent): boolean {
		const at = Date.now();
		const previous = gesture;
		const repeat =
			previous !== undefined && previous.x === event.x && previous.y === event.y && at - previous.at <= CLICK_WINDOW_MS;
		const clicks = repeat ? previous.clicks + 1 : 1;
		gesture = { x: event.x, y: event.y, clicks, at };
		// micro's flag model: 2=word, 3=line, 4=word again, 5=line, ... until the
		// pointer moves or the click window closes.
		mode = clicks === 1 ? "char" : clicks % 2 === 0 ? "word" : "line";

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
				onSelect(selectionText(gestureSelection));
			}
		}
		tui.requestRender();
		onDebug(`press clicks=${clicks} mode=${mode} point=${JSON.stringify(point)} sel=${JSON.stringify(selection)}`);
		return true;
	}

	const overrides: Record<PropertyKey, unknown> = {
		render(width: number): readonly string[] {
			const source = base.render(width) as readonly string[];
			const sel = selection;
			if (!sel || !isEnabled() || cmp(sel.start, sel.end) >= 0) return source;
			if (cache && cache.source === source && cache.selection === sel) return cache.out;
			const rows = rowMap(width);
			if (!rows) return source;

			const scroll = internals().scrollOffset ?? 0;
			const pad = textInset(width);
			const all = lines();
			const out = [...source];
			for (let i = 0; i < rows.length; i++) {
				const row = rows[i];
				if (row.logicalLine < sel.start.line || row.logicalLine > sel.end.line) continue;
				const index = 1 + i - scroll; // row 0 is the editor's top border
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
		setText(...args: unknown[]): void {
			drop();
			(base.setText as ((...a: unknown[]) => void) | undefined)?.apply(base, args);
		},
		handleInput(data: string): void {
			if (selection) {
				const printable = data.length > 0 && data[0] !== "\x1b" && !/[\x00-\x1f\u007f]/u.test(data);
				const replaces = isEnabled() && (printable || data === BACKSPACE || data === DELETE);
				if (replaces && deleteSelection()) {
					if (printable) base.handleInput(data);
					tui.requestRender();
					return;
				}
				drop();
			}
			base.handleInput(data);
		},
		handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
			onDebug(`mouse ${event.type}/${event.button} x=${event.x} y=${event.y} count=${event.clickCount}`);
			if (!isEnabled()) {
				drop();
				gesture = undefined;
				anchor = undefined;
				gestureOwned = false;
				return forwardMouse(event);
			}
			// Wheel and motion-without-button are the renderer's business (page
			// scrolling, smooth-scroll tracking); never claim them.
			if (event.button !== "left") return forwardMouse(event);

			if (event.type === "press") {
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
				extendDrag(point);
				tui.requestRender();
				return { handled: true, capture: true };
			}

			if (event.type === "release") {
				if (!gestureOwned) return forwardMouse(event);
				gestureOwned = false;
				if (anchor && isArmed()) {
					// micro copies whatever a release leaves selected, drag or click.
					onSelect(selectionText(selection!));
					// micro parks the caret at the drag's far edge.
					if (dragging) gotoPoint(selection!.end);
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
	let enabled = true;

	const debug = (message: string) => {
		if (!process.env.PI_COMPOSER_PLUS_DEBUG) return;
		try {
			appendFileSync("/tmp/composer-plus.log", message + "\n");
		} catch {}
	};

	pi.registerCommand("composer-plus", {
		description: "Toggle micro-style mouse selection (drag, double-click word, triple-click line) in the prompt",
		handler: async (_args, ctx) => {
			enabled = !enabled;
			ctx.ui.notify(`composer-plus ${enabled ? "enabled" : "disabled"}`, "info");
		},
	});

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
				() => enabled,
				(text) => void copyToClipboard(text).catch(() => {}),
				debug,
			);
		});
	});
}
