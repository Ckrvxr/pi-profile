import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Braille spinner shown in the terminal title / Ghostty tab while the agent runs. */
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SPINNER_INTERVAL_MS = 100;

type Status = "idle" | "working" | "done" | "error";
type Outcome = "done" | "error" | "cancelled";

/**
 * Terminal title / status extension.
 *
 * Rewrites the terminal title (OSC 0), which Ghostty shows as the tab title:
 *
 *   ○ name   idle / cancelled
 *   ⠋ name   working (animated braille spinner)
 *   ? name   waiting for user input (extension dialog / tool prompt)
 *   ✓ name   finished successfully
 *   ✗ name   finished with an error
 */
export default function (pi: ExtensionAPI): void {
	let writer: ((title: string) => void) | null = null;
	let sessionName: string | undefined;
	let cwd = process.cwd();
	let status: Status = "idle";
	let runOutcome: Outcome = "done";
	let promptDepth = 0;
	let frame = 0;
	let spinner: ReturnType<typeof setInterval> | null = null;
	let deferred: ReturnType<typeof setTimeout> | null = null;

	function baseName(): string {
		return sessionName || path.basename(cwd) || "pi";
	}

	function currentIcon(): string {
		if (promptDepth > 0) return "?";
		switch (status) {
			case "working":
				return SPINNER_FRAMES[frame % SPINNER_FRAMES.length]!;
			case "done":
				return "✓";
			case "error":
				return "✗";
			default:
				return "○";
		}
	}

	function render(): void {
		writer?.(`${currentIcon()} ${baseName()}`);
	}

	// pi core rewrites the title (`π - {name} - {cwd}`) right after extension
	// handlers on startup (rebindCurrentSession → updateTerminalTitle) and on
	// session renames, so defer one tick for those to land last. The ui context
	// object is captured up front: reading ctx.ui after a session replacement
	// throws.
	function renderSoon(): void {
		if (deferred) clearTimeout(deferred);
		deferred = null;
		if (!writer) return;
		deferred = setTimeout(() => {
			deferred = null;
			render();
		}, 0);
	}

	function stopSpinner(): void {
		if (!spinner) return;
		clearInterval(spinner);
		spinner = null;
	}

	function syncSpinner(): void {
		const shouldSpin = writer !== null && status === "working" && promptDepth === 0;
		if (shouldSpin && !spinner) {
			spinner = setInterval(() => {
				frame++;
				render();
			}, SPINNER_INTERVAL_MS);
		} else if (!shouldSpin) {
			stopSpinner();
		}
	}

	pi.on("session_start", (_event, ctx) => {
		stopSpinner();
		if (deferred) {
			clearTimeout(deferred);
			deferred = null;
		}
		sessionName = pi.getSessionName();
		cwd = ctx.cwd || process.cwd();
		status = "idle";
		runOutcome = "done";
		promptDepth = 0;
		frame = 0;
		writer = null;
		if (!ctx.hasUI) return;

		const ui = ctx.ui;
		writer = (title) => ui.setTitle(title);
		renderSoon();
	});

	pi.on("session_info_changed", (event) => {
		sessionName = event.name;
		renderSoon();
	});

	pi.on("agent_start", () => {
		status = "working";
		runOutcome = "done";
		frame = 0;
		syncSpinner();
		render();
	});

	pi.on("message_end", (event) => {
		if (event.message.role !== "assistant") return;
		const reason = event.message.stopReason;
		runOutcome = reason === "error" ? "error" : reason === "aborted" ? "cancelled" : "done";
	});

	pi.on("agent_settled", (event) => {
		status = event.aborted || runOutcome === "cancelled" ? "idle" : runOutcome;
		syncSpinner();
		render();
	});

	pi.on("ui_prompt_start", () => {
		promptDepth++;
		syncSpinner();
		render();
	});

	pi.on("ui_prompt_end", () => {
		promptDepth = Math.max(0, promptDepth - 1);
		syncSpinner();
		render();
	});

	pi.on("session_shutdown", () => {
		stopSpinner();
		if (deferred) {
			clearTimeout(deferred);
			deferred = null;
		}
		writer = null;
	});
}
