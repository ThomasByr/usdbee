// Dev-only MCP bridge: the running app dials OUT to the local MCP server's
// WebSocket host and executes the commands a coding agent sends. The command
// set itself lives in #lib/commands/dispatch, which the palette shares; only
// the transport and its dev-only ping stay here. A production bundle must
// carry none of this: startMcpBridge returns null outside a dev build, and
// the caller imports it dynamically behind the same gate.

import { dispatchCommand, numberArg, type BridgeViewer } from "#lib/commands/dispatch.js";
import { pingTransport } from "#lib/dev/transportKeepAlive.js";

export const MCP_BRIDGE_PORT = 9330;
const RECONNECT_MAX_MS = 30000;

export function reconnectDelay(attempt: number): number {
  return Math.min(1000 * 2 ** attempt, RECONNECT_MAX_MS);
}

function bridgeUrl(): string {
  const port = Number(import.meta.env.VITE_MCP_PORT) || MCP_BRIDGE_PORT;
  return `ws://127.0.0.1:${port}`;
}

// Ids being answered: a duplicate frame for an id already in flight is
// dropped rather than run twice.
const inFlight = new Set<number>();

const LABEL_CAP = 500;

export interface UiActionResult {
  ok: boolean;
  matched: number;
  label?: string;
  value?: string;
  error?: string;
}

function elementLabel(el: Element): string {
  const text = (el.textContent ?? "").trim();
  const fallback = el.getAttribute("title") ?? el.getAttribute("aria-label") ?? "";
  return (text || fallback).slice(0, LABEL_CAP);
}

function elementValue(el: Element): string | undefined {
  const value = (el as HTMLInputElement).value;
  return typeof value === "string" ? value : undefined;
}

// The one DOM seam an agent gets: three kinds, no script. Screenshots cannot
// reach a hover-only control, so this clicks and fills through the DOM the
// way a user would. It sits in this dev-only module, never in the shared
// command set.
export function uiAction(args: Record<string, unknown>): UiActionResult {
  const kind = String(args.kind ?? "");
  const selector = typeof args.selector === "string" && args.selector.trim() !== "" ? args.selector : null;
  const text = typeof args.text === "string" ? args.text.trim() : "";
  const scope = typeof args.scope === "string" && args.scope.trim() !== "" ? args.scope : null;
  if (!selector && !text)
    return { ok: false, matched: 0, error: "ui_action needs a selector or a text target" };

  let candidates: Element[];
  try {
    const roots = scope ? Array.from(document.querySelectorAll(scope)) : [document.documentElement];
    candidates = roots.flatMap((root) => Array.from(root.querySelectorAll(selector ?? "*")));
  } catch (e) {
    return {
      ok: false,
      matched: 0,
      error: `invalid selector: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  const element = (
    text
      ? candidates.filter((el) =>
          [el.textContent ?? "", el.getAttribute("title") ?? "", el.getAttribute("aria-label") ?? ""].some(
            (candidate) => candidate.trim() === text,
          ),
        )
      : candidates
  )[0];
  if (!element) return { ok: false, matched: 0, error: "no element matched" };

  const label = elementLabel(element);
  switch (kind) {
    case "read":
      return { ok: true, matched: 1, label, value: elementValue(element) };
    case "click":
      if (!element.isConnected)
        return { ok: false, matched: 1, error: "element is detached from the document" };
      // Pointer, mouse, then click reaches onmousedown handlers (palette
      // backdrop) as well as pointer and click handlers.
      element.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      element.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      element.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
      element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
      (element as HTMLElement).click();
      return { ok: true, matched: 1, label };
    case "fill": {
      if (typeof args.value !== "string") return { ok: false, matched: 1, error: "kind fill needs a value" };
      const field = element as HTMLInputElement;
      field.value = args.value;
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true, matched: 1, label, value: elementValue(element) };
    }
    default:
      return { ok: false, matched: 1, error: `unknown kind: ${kind}` };
  }
}

// One wire frame in, one envelope out (null for an unusable frame).
export async function handleMessage(viewer: BridgeViewer, raw: string): Promise<string | null> {
  let request: { id?: unknown; cmd?: unknown; args?: unknown };
  try {
    request = JSON.parse(raw);
  } catch {
    return null;
  }
  const id = numberArg(request?.id);
  if (id === null || inFlight.has(id)) return null;
  inFlight.add(id);
  try {
    const args =
      request.args && typeof request.args === "object" ? (request.args as Record<string, unknown>) : {};
    const cmd = String(request.cmd ?? "");
    // The keep-alive's own invoke, timed from the app side: what an idle
    // transport charges the next caller. It measures this dev transport, so
    // it is answered here rather than in the shared command set.
    const result =
      cmd === "ping"
        ? { ms: await pingTransport() }
        : cmd === "ui_action"
          ? uiAction(args)
          : await dispatchCommand(viewer, cmd, args);
    return JSON.stringify({ id, ok: true, result });
  } catch (e) {
    return JSON.stringify({ id, ok: false, error: e instanceof Error ? e.message : String(e) });
  } finally {
    inFlight.delete(id);
  }
}

// Connect the app to the MCP server's host. Null (and no socket) outside a
// dev build, which is what keeps the release bundle free of this module.
export function startMcpBridge(viewer: BridgeViewer): (() => void) | null {
  if (!import.meta.env.DEV) return null;
  const url = bridgeUrl();
  let socket: WebSocket | null = null;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const connect = () => {
    const fresh = new WebSocket(url);
    socket = fresh;
    fresh.onopen = () => {
      attempt = 0;
      console.info("usdbee: dev MCP bridge connected on", url);
    };
    fresh.onmessage = (event) => {
      void handleMessage(viewer, String(event.data)).then((reply) => {
        if (reply !== null && fresh.readyState === WebSocket.OPEN) fresh.send(reply);
      });
    };
    // A refused connection closes too, so one backoff path serves both.
    fresh.onclose = () => {
      if (stopped) return;
      timer = setTimeout(connect, reconnectDelay(attempt++));
    };
  };

  connect();
  return () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    socket?.close();
    socket = null;
  };
}
