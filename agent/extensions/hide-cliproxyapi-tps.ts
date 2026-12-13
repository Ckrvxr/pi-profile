import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Match the CLIProxyAPI TPS notification, not its separate Elapsed footer status.
const tpsSummary = /^TPS (?:\d+\.\d|--) tok\/s\. out .+, in .+, cache r\/w .+\/.+, total .+, \d+\.\ds$/;

export default function (pi: ExtensionAPI) {
  let restoreNotify: (() => void) | undefined;

  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI || ctx.mode !== "tui" || restoreNotify) return;

    const ui = ctx.ui;
    const original = ui.notify;
    const filtered: typeof original = (message, type) => {
      if (type === "info" && tpsSummary.test(message)) return;
      original.call(ui, message, type);
    };
    ui.notify = filtered;
    restoreNotify = () => {
      if (ui.notify === filtered) ui.notify = original;
    };
  });

  pi.on("session_shutdown", () => {
    restoreNotify?.();
    restoreNotify = undefined;
  });
}
