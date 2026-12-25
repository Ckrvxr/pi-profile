import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
	let pending: ReturnType<typeof setTimeout> | null = null;
	let epoch = 0;
	let disposed = false;

	// pi core rewrites the title (`π - {name} - {cwd}`) right after the extension
	// handlers on startup (rebindCurrentSession → updateTerminalTitle), so a
	// synchronous write loses. Defer one tick to land last. The ui context object
	// is captured up front: reading ctx.ui after a session replacement throws.
	// Timers are fenced by epoch/disposed so a callback queued just before
	// session_shutdown cannot touch the replaced session's UI.
	function clearPending(): void {
		if (pending !== null) {
			clearTimeout(pending);
			pending = null;
		}
	}

	function setTitleSoon(ctx: ExtensionContext, title: string | undefined): void {
		clearPending();
		if (!title || disposed) return;

		const ui = ctx.ui;
		const scheduledEpoch = epoch;
		pending = setTimeout(() => {
			pending = null;
			if (disposed || epoch !== scheduledEpoch) return;
			try {
				ui.setTitle(title);
			} catch {
				// Session was replaced or the terminal UI is gone; nothing to update.
			}
		}, 0);
	}

	pi.on("session_start", (_event, ctx) => {
		disposed = false;
		epoch++;
		setTitleSoon(ctx, pi.getSessionName());
	});
	pi.on("session_info_changed", (event, ctx) => setTitleSoon(ctx, event.name));
	pi.on("session_shutdown", () => {
		disposed = true;
		epoch++;
		clearPending();
	});
}
