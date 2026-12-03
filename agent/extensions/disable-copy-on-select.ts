/** Disable automatic copying of Pi's fullscreen selection. */
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type SelectionTui = {
	mode?: string;
	getCopyOnSelect?: () => boolean;
	setCopyOnSelect?: (enabled: boolean) => void;
};

export default function (pi: ExtensionAPI) {
	const installed = new Map<SelectionTui, boolean>();

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		const previous = ctx.ui.getEditorComponent();
		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			const target = tui as unknown as SelectionTui;
			if (target.mode === "fullscreen" && target.getCopyOnSelect && target.setCopyOnSelect && !installed.has(target)) {
				installed.set(target, target.getCopyOnSelect());
				target.setCopyOnSelect(false);
			}
			return typeof previous === "function"
				? previous(tui, theme, keybindings)
				: new CustomEditor(tui, theme, keybindings);
		});
	});

	pi.on("session_shutdown", () => {
		for (const [target, original] of installed) {
			if (target.getCopyOnSelect?.() === false) target.setCopyOnSelect?.(original);
		}
		installed.clear();
	});
}
