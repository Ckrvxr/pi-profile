/**
 * overlays.ts — conversation viewer overlay for the custom subagent widget.
 *
 * Reuses pi-subagents' own ConversationViewer so the live conversation overlay
 * behaves exactly as it did when opened from pi-subagents' FleetView.
 */

import {
  ConversationViewer,
  getConversationOverlayOptions,
} from "/Users/ckrvxr/.pi/agent/npm/node_modules/@tintinweb/pi-subagents/src/ui/conversation-viewer.ts";

type ViewerMarkdownMode = "off" | "assistant" | "all";
type ScrollbarMode = "auto" | "always" | "hidden";

export interface OpenAgentConversationOptions {
  /** ExtensionContext / ExtensionCommandContext with `ui` (custom/notify). */
  ctx: any;
  /** pi-subagents AgentRecord (needs `session` to open a viewer). */
  record: any;
  /** Optional pi-subagents AgentActivity; undefined is supported by the viewer. */
  activity?: any;
  /** ExtensionAPI used for default stop/steer over the cross-extension RPC. */
  pi?: any;
  /** Show estimated cost in the header. Default false. */
  showCost?: boolean;
  /** pi-subagents ViewerMarkdownMode (string) or a live getter returning it. */
  viewerMarkdown?: any;
  onViewerMarkdown?: (mode: any) => void;
  scrollbarMode?: ScrollbarMode;
  /** Stop handler; truthy return means the agent was stopped. */
  onAbort?: (record: any) => boolean | void;
  /** Steer handler; when omitted (and no pi), the steer composer is hidden. */
  onSteer?: (record: any, message: string) => void;
  /** Override the overlay options (static object or getter). */
  overlayOptions?: any;
  /** Called just before the overlay opens. */
  onOpen?: () => void;
  /** Called when the overlay closes (always, including errors). */
  onClose?: () => void;
}

let rpcCounter = 0;

/** Fire-and-forget cross-extension RPC over `pi.events`. */
function emitRpc(pi: any, channel: string, params: Record<string, unknown>): boolean {
  const events = pi?.events;
  if (!events || typeof events.emit !== "function") return false;
  const requestId = `subagent-widget-${++rpcCounter}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    events.emit(channel, { requestId, ...params });
    return true;
  } catch {
    return false;
  }
}

function normalizeViewerMarkdown(value: any): (() => ViewerMarkdownMode) | undefined {
  if (typeof value === "function") return value;
  if (typeof value === "string") return () => value as ViewerMarkdownMode;
  return undefined;
}

/**
 * Open the original live ConversationViewer overlay for one agent record.
 *
 * Mirrors FleetList.openSelected: no session -> notify and return; otherwise
 * open a pi overlay whose options follow the TUI mode (regular vs fullscreen).
 */
export async function openAgentConversation(opts: OpenAgentConversationOptions): Promise<void> {
  const { ctx, record } = opts;
  const notify = (message: string, level: "info" | "warning" | "error" = "info"): void => {
    try {
      ctx?.ui?.notify?.(message, level);
    } catch {
      /* UI torn down */
    }
  };

  if (!record || !record.session) {
    notify(`Agent is ${record?.status} — no session available.`, "info");
    return;
  }

  const hasRpc = !!(
    opts.pi &&
    opts.pi.events &&
    typeof opts.pi.events.emit === "function"
  );

  const onStop =
    typeof opts.onAbort === "function" ||
    hasRpc ||
    typeof record.abortController?.abort === "function"
      ? () => {
          let stopped = false;
          if (typeof opts.onAbort === "function") {
            try {
              stopped = Boolean(opts.onAbort(record));
            } catch {
              stopped = false;
            }
          } else if (hasRpc) {
            stopped = emitRpc(opts.pi, "subagents:rpc:stop", { agentId: record.id });
            if (!stopped && typeof record.abortController?.abort === "function") {
              try {
                record.abortController.abort();
                stopped = true;
              } catch {
                stopped = false;
              }
            }
          } else if (typeof record.abortController?.abort === "function") {
            try {
              record.abortController.abort();
              stopped = true;
            } catch {
              stopped = false;
            }
          }
          if (stopped) notify(`Stopped "${record.description}".`, "info");
        }
      : undefined;

  const onSteer =
    typeof opts.onSteer === "function" || hasRpc
      ? (message: string) => {
          if (typeof opts.onSteer === "function") {
            try {
              opts.onSteer(record, message);
            } catch (err) {
              notify(
                `Could not steer: ${err instanceof Error ? err.message : String(err)}`,
                "warning",
              );
            }
            return;
          }
          if (!emitRpc(opts.pi, "subagents:rpc:steer", { agentId: record.id, message })) {
            notify("Could not steer agent.", "warning");
          }
        }
      : undefined;

  const viewerMarkdown = normalizeViewerMarkdown(opts.viewerMarkdown);
  const showCost = opts.showCost === true;
  const scrollbarMode: ScrollbarMode = opts.scrollbarMode ?? "auto";
  let overlayOptions = getConversationOverlayOptions({ mode: "regular" });

  try {
    opts.onOpen?.();
    await ctx.ui.custom<undefined>(
      (tui: any, theme: any, keybindings: any, done: (result: undefined) => void) => {
        if (opts.overlayOptions === undefined) {
          overlayOptions = getConversationOverlayOptions(tui);
        }
        const session = record.session;
        const activity = opts.activity;
        return new ConversationViewer(
          tui,
          session,
          record,
          activity,
          theme,
          done,
          onStop,
          keybindings,
          onSteer,
          showCost,
          viewerMarkdown,
          opts.onViewerMarkdown,
          scrollbarMode,
        );
      },
      {
        overlay: true,
        overlayOptions: () => {
          const override = opts.overlayOptions;
          if (typeof override === "function") return override();
          return override ?? overlayOptions;
        },
      },
    );
  } catch (err) {
    notify(
      `Could not open conversation: ${err instanceof Error ? err.message : String(err)}`,
      "warning",
    );
  } finally {
    try {
      opts.onClose?.();
    } catch {
      /* ignore callbacks throwing during teardown */
    }
  }
}

