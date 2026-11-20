import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Hide pi-subagents' "N running agent(s)" footer status while keeping its widget. */
export default function (pi: ExtensionAPI) {
  const patchedUis = new WeakSet<object>();

  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI || patchedUis.has(ctx.ui)) return;

    const setStatus = ctx.ui.setStatus.bind(ctx.ui);
    ctx.ui.setStatus = (key, text) => {
      if (key === "subagents") return;
      setStatus(key, text);
    };

    patchedUis.add(ctx.ui);
  });
}
