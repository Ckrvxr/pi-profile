/**
 * interaction.ts — selection and key/mouse handling for the above-editor widget.
 *
 * Ported from pi-subagents' FleetList (`src/ui/fleet-list.ts`) minus the `main`
 * row: every roster row is selectable, so index 0 is the first workflow/agent.
 * Rows are identified by stable keys so the cursor follows its row when the
 * roster rebuilds (e.g. a nested spawn inserts a row above it).
 *
 * All input handling goes through `ui.onTerminalInput` (which fires before the
 * focused editor and can consume keys) and the widget's `handleMouse`. Key
 * activation is gated on `getEditorText() === ""` so normal typing is untouched.
 */

import { isKeyRelease, Key, matchesKey } from "@earendil-works/pi-tui";

export interface RosterRow {
  /** Stable row key: `workflow:${id}` or `agent:${id}`. */
  key: string;
  kind: "agent" | "workflow";
  id: string;
}

export interface InteractionDeps {
  /** ExtensionUIContext: needs onTerminalInput, getEditorText, optional notify. */
  ui: any;
  /** Current selectable rows in rendered order (no main row, no queued summary). */
  getRoster: () => RosterRow[];
  /** Open a row's overlay; a returned promise resolves when the overlay closes. */
  openRow: (row: RosterRow) => void | Promise<void>;
  /** TUI passed to the widget factory, used for the focusedComponent peek. */
  getTui?: () => any;
  /** Trigger a widget redraw on state changes. */
  requestRender?: () => void;
}

export interface InteractionController {
  readonly active: boolean;
  selectedIndex: number;
  hoverIndex: number | undefined;
  viewingKey: string | undefined;
  /** Register the ui.onTerminalInput handler; returns a detach function. */
  attach(): () => void;
  detach(): void;
  handleKey(data: string): { consume?: boolean } | undefined;
  handleMouse(
    event: any,
    lineToRow: (y: number) => number | undefined,
  ): { handled?: boolean; render?: boolean } | undefined;
  editorHasFocus(): boolean;
  /** Row index the `❯` cursor should sit on, if any. */
  cursorRowIndex(): number | undefined;
  hint(): string;
  clampSelection(): void;
  deactivate(): void;
  markViewing(key: string): void;
  clearViewing(): void;
  isViewing(): boolean;
  /** Alias of detach(). */
  dispose(): void;
}

export function createInteraction(deps: InteractionDeps): InteractionController {
  let active = false;
  let selectedIndex = 0;
  let hoverIndex: number | undefined;
  let viewingKey: string | undefined;
  /** Row `selectedIndex` pointed at, and that index, as of the last clampSelection. */
  let selectedKey: string | undefined;
  let selectedKeyIndex = 0;
  /** Removes the currently registered input handler, if attached. */
  let currentDetach: (() => void) | undefined;

  function roster(): RosterRow[] {
    const rows = deps.getRoster();
    return Array.isArray(rows) ? rows : [];
  }

  function requestRender(): void {
    try {
      deps.requestRender?.();
    } catch {
      /* render requests are best-effort */
    }
  }

  function editorHasFocus(): boolean {
    let focused: unknown;
    try {
      focused = deps.getTui?.()?.focusedComponent;
    } catch {
      return true;
    }
    if (focused == null) return true;
    const c = focused as { getText?: unknown; setText?: unknown };
    return typeof c.getText === "function" && typeof c.setText === "function";
  }

  function cursorRowIndex(): number | undefined {
    return hoverIndex ?? (active ? selectedIndex : undefined);
  }

  function hint(): string {
    return active
      ? "↑↓ select · enter view · esc back"
      : "esc to interrupt · ← for agents · ↓ to manage";
  }

  function clampSelection(): void {
    const rows = roster();
    if (rows.length === 0) {
      selectedIndex = 0;
      hoverIndex = undefined;
      selectedKey = undefined;
      selectedKeyIndex = 0;
      return;
    }
    // Follow the selected row across roster rebuilds, but only while the cursor
    // is where the last clamp left it — a key/click since then is deliberate.
    if (selectedKey !== undefined && selectedIndex === selectedKeyIndex) {
      const idx = rows.findIndex((row) => row.key === selectedKey);
      if (idx >= 0) selectedIndex = idx;
    }
    const max = rows.length - 1;
    if (selectedIndex > max) selectedIndex = Math.max(0, max);
    if (selectedIndex < 0) selectedIndex = 0;
    if (hoverIndex !== undefined && hoverIndex >= rows.length) hoverIndex = undefined;
    selectedKey = rows[selectedIndex]?.key;
    selectedKeyIndex = selectedIndex;
  }

  function deactivate(): void {
    active = false;
    selectedIndex = 0;
    hoverIndex = undefined;
    selectedKey = undefined;
    selectedKeyIndex = 0;
    requestRender();
  }

  function markViewing(key: string): void {
    viewingKey = key;
    hoverIndex = undefined;
    requestRender();
  }

  function clearViewing(): void {
    viewingKey = undefined;
    requestRender();
  }

  function isViewing(): boolean {
    return viewingKey !== undefined;
  }

  function openSelected(rows?: RosterRow[]): void {
    const list = rows ?? roster();
    const row = list[selectedIndex];
    if (!row) {
      deactivate();
      return;
    }
    const key = row.key;
    markViewing(key);
    let result: void | Promise<void>;
    try {
      result = deps.openRow(row);
    } catch (err) {
      if (viewingKey === key) viewingKey = undefined;
      requestRender();
      try {
        if (typeof deps.ui?.notify === "function") {
          deps.ui.notify(err instanceof Error ? err.message : String(err), "error");
        }
      } catch {
        /* notify is optional */
      }
      return;
    }
    // A promise resolves when the overlay closes: clear only if the same row is
    // still what we're viewing (a stray resolution can't clear a newer overlay).
    if (result != null && typeof (result as { then?: unknown }).then === "function") {
      const clearIfSame = (): void => {
        if (viewingKey === key) viewingKey = undefined;
      };
      Promise.resolve(result).then(clearIfSame, clearIfSame).finally(() => {
        requestRender();
      });
    }
  }

  function handleKey(data: string): { consume?: boolean } | undefined {
    // While an overlay is open, let it own all input. Checked before the focus
    // test, which would otherwise read the overlay holding focus as "the user
    // left the list" and reset the selection out from under it.
    if (viewingKey !== undefined) return undefined;
    // Input listeners receive both key-press and key-release (kitty protocol);
    // act on press only, or every tap would move/fire twice. Repeats pass through.
    if (isKeyRelease(data)) return undefined;
    // A key means the user went back to the keyboard. While navigating, it acts
    // on the row the cursor is on, so adopt the hover; either way drop it, or it
    // would sit wherever the pointer last crossed the list.
    if (active && hoverIndex !== undefined) selectedIndex = hoverIndex;
    hoverIndex = undefined;
    // Input listeners fire before the focused component, and dialogs swap the
    // prompt editor out while getEditorText() still reads the detached editor.
    // When anything but the editor owns the keyboard, stay out of its keys.
    if (!editorHasFocus()) {
      if (active) deactivate();
      return undefined;
    }

    if (!active) {
      // Activate: ↓ or ← at an empty prompt moves focus into the list.
      const isActivator = matchesKey(data, "down") || matchesKey(data, "left");
      if (isActivator && deps.ui.getEditorText() === "" && roster().length > 0) {
        active = true;
        selectedIndex = 0;
        requestRender();
        return { consume: true };
      }
      return undefined;
    }

    // Active — arrows navigate, Enter opens, Esc / Up-past-top exits. Resolve
    // first: the roster may have changed since the last render.
    clampSelection();
    const rows = roster();
    const max = rows.length - 1;

    if (matchesKey(data, "down")) {
      if (rows.length === 0) {
        deactivate();
        return { consume: true };
      }
      selectedIndex = Math.min(max, selectedIndex + 1);
      requestRender();
      return { consume: true };
    }
    if (matchesKey(data, "up")) {
      if (rows.length === 0 || selectedIndex === 0) {
        deactivate();
        return { consume: true };
      }
      selectedIndex -= 1;
      requestRender();
      return { consume: true };
    }
    if (matchesKey(data, "escape")) {
      deactivate();
      return { consume: true };
    }
    if (matchesKey(data, Key.enter)) {
      if (rows.length === 0) {
        deactivate();
        return { consume: true };
      }
      openSelected(rows);
      return { consume: true };
    }

    // Any other key cancels navigation and flows to the editor.
    deactivate();
    return undefined;
  }

  function handleMouse(
    event: any,
    lineToRow: (y: number) => number | undefined,
  ): { handled?: boolean; render?: boolean } | undefined {
    if (viewingKey !== undefined) return undefined;
    if (!editorHasFocus()) return undefined;
    const idx = lineToRow(event.y) ?? undefined;
    if (event.type === "move") {
      // Hover never moves selectedIndex (that would re-window a scrolled list);
      // a key adopts the hover. A move over a non-row line clears it.
      if (idx === hoverIndex) return undefined;
      hoverIndex = idx;
      requestRender();
      return { handled: true, render: true };
    }
    // Row press/click only with the left button. Claim the press so the renderer
    // only sends `click` to the component that handled it (else text selection).
    if (idx === undefined || event.button !== "left") return undefined;
    if (event.type === "press") return { handled: true };
    if (event.type === "click") {
      hoverIndex = undefined;
      selectedIndex = idx;
      openSelected();
      return { handled: true };
    }
    return undefined;
  }

  function detach(): void {
    const off = currentDetach;
    currentDetach = undefined;
    if (off) {
      try {
        off();
      } catch {
        /* already detached */
      }
    }
  }

  function attach(): () => void {
    if (currentDetach) detach();
    let unsub: (() => void) | undefined;
    try {
      if (typeof deps.ui?.onTerminalInput === "function") {
        const maybe = deps.ui.onTerminalInput((data: string) => handleKey(data));
        if (typeof maybe === "function") unsub = maybe;
      }
    } catch {
      unsub = undefined;
    }
    let removed = false;
    const off = (): void => {
      if (removed) return;
      removed = true;
      if (currentDetach === off) currentDetach = undefined;
      if (unsub) {
        try {
          unsub();
        } catch {
          /* ignore */
        }
      }
    };
    currentDetach = off;
    return off;
  }

  function dispose(): void {
    detach();
  }

  return {
    get active() {
      return active;
    },
    get selectedIndex() {
      return selectedIndex;
    },
    set selectedIndex(value: number) {
      selectedIndex = value;
    },
    get hoverIndex() {
      return hoverIndex;
    },
    set hoverIndex(value: number | undefined) {
      hoverIndex = value;
    },
    get viewingKey() {
      return viewingKey;
    },
    set viewingKey(value: string | undefined) {
      viewingKey = value;
    },
    attach,
    detach,
    handleKey,
    handleMouse,
    editorHasFocus,
    cursorRowIndex,
    hint,
    clampSelection,
    deactivate,
    markViewing,
    clearViewing,
    isViewing,
    dispose,
  };
}
