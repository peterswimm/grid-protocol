/**
 * Device mapping bridge — wire contract.
 *
 * The bridge is a host-side process (today: a Grid Editor package) that keeps a
 * mapping between the desktop's *context* — which application has focus, which
 * document is open, where a module physically sits — and what the modules on the
 * desk actually do.
 *
 * This module owns the contract between the two sides so the Editor, an Editor
 * package and any future standalone daemon all agree on it. It deliberately
 * contains no transport: the host sends Lua with `execute-lua-script` and the
 * device answers with `package_send()`.
 *
 * Direction of travel:
 *
 *   device -> host   `package_send("context-bridge", "<tag>", ...)`
 *                    arrives as an argument array (the package id is stripped
 *                    by the Editor's package manager). See `parseBridgeReport`.
 *
 *   host -> device   a Lua snippet, executed immediately on one module or
 *                    broadcast to all of them. See `BridgeLua`.
 *
 * The host never hand-writes element feedback (LED colours, element names): the
 * call syntax for those differs per element type, so they live in the on-device
 * agent (`DEVICE_AGENT_LUA`) where they can be edited and tested in the Editor.
 * The host only moves *data* across.
 */

/** Package id the bridge registers under. Also the first `package_send` argument. */
export const BRIDGE_PACKAGE_ID = "context-bridge";

/** Version of this contract. Reported by the device agent so the host can refuse mismatches. */
export const BRIDGE_PROTOCOL_VERSION = 1;

/** Physical address of a module in the connected chain. */
export interface DeviceAddress {
  dx: number;
  dy: number;
}

/** Broadcast address — every module on the chain. */
export const BROADCAST: DeviceAddress = { dx: -127, dy: -127 };

/** Wire tags. Kept to two characters: `package_send` builds its payload in a 1024 byte buffer. */
export enum BridgeReportTag {
  /** Module announced itself (boot, reconnect, page change). */
  HELLO = "hi",
  /** An element moved. */
  ELEMENT = "ev",
  /** Device lost its context (Lua state reset) and wants it re-sent. */
  REQUEST = "rq",
}

export interface BridgeHelloReport {
  kind: "hello";
  version: number;
  source?: DeviceAddress;
}

export interface BridgeElementReport {
  kind: "element";
  element: number;
  value: number;
  source?: DeviceAddress;
}

export interface BridgeRequestReport {
  kind: "request";
  source?: DeviceAddress;
}

export type BridgeReport =
  | BridgeHelloReport
  | BridgeElementReport
  | BridgeRequestReport;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Parse the argument array of a `package_send("context-bridge", ...)` call.
 *
 * Returns `undefined` rather than throwing: the payload is assembled by string
 * concatenation on the module, so a malformed report is an expected condition
 * and must never take the bridge down.
 *
 * @param args   arguments after the package id, as delivered by the package manager
 * @param source physical address of the reporting module, if the Editor supplied it
 */
export function parseBridgeReport(
  args: unknown[],
  source?: DeviceAddress,
): BridgeReport | undefined {
  if (!Array.isArray(args) || args.length === 0) {
    return undefined;
  }

  const [tag, ...rest] = args;

  switch (tag) {
    case BridgeReportTag.HELLO: {
      const version = isFiniteNumber(rest[0]) ? rest[0] : 0;
      return { kind: "hello", version, source };
    }
    case BridgeReportTag.ELEMENT: {
      const [element, value] = rest;
      if (!isFiniteNumber(element) || !isFiniteNumber(value)) {
        return undefined;
      }
      return { kind: "element", element, value, source };
    }
    case BridgeReportTag.REQUEST: {
      return { kind: "request", source };
    }
    default:
      return undefined;
  }
}

/**
 * Build the `package_send` call a device-side script would use for a report.
 * Used by the agent template, the docs and the host's own tests.
 */
export function encodeBridgeReport(report: BridgeReport): string {
  const args: string[] = [luaString(BRIDGE_PACKAGE_ID)];
  switch (report.kind) {
    case "hello":
      args.push(luaString(BridgeReportTag.HELLO), String(report.version));
      break;
    case "element":
      args.push(
        luaString(BridgeReportTag.ELEMENT),
        String(report.element),
        String(report.value),
      );
      break;
    case "request":
      args.push(luaString(BridgeReportTag.REQUEST));
      break;
  }
  return `package_send(${args.join(",")})`;
}

/**
 * Quote a value as a Lua string literal.
 *
 * `package_send` on the module does not escape anything it concatenates, and the
 * Editor parses the result as JSON, so an unescaped quote in a context name
 * would corrupt the whole payload. Escape aggressively in both directions.
 */
export function luaString(value: string): string {
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r");
  return `"${escaped}"`;
}

/** Join snippets into one script, so a context switch costs one packet instead of several. */
export function joinScripts(...scripts: (string | undefined)[]): string {
  return scripts
    .filter((e): e is string => !!e && e.trim().length > 0)
    .join(" ");
}

/**
 * Host -> device commands, as human-readable Lua.
 *
 * The Editor compresses these with `GridScript.compressScript` before they go on
 * the wire, so they are written with the long function names throughout.
 *
 * Only two grid globals are called directly — `page_load` and `action_set` —
 * because those are the two whose call signature is pinned down by
 * `grid_protocol_bot.json` (see `device-bridge.test.ts`, which enforces it).
 * Everything else goes through the on-device agent.
 */
export const BridgeLua = {
  /** Tell the module which context it is now in. */
  setContext(id: number, name: string): string {
    return `ctx_set(${Math.trunc(id)},${luaString(name)})`;
  },

  /** Switch the module's active page. Pages are chain-global on Grid hardware. */
  pageLoad(page: number): string {
    return `page_load(${Math.trunc(page)})`;
  },

  /**
   * Swap the script bound to one element event, reading it from a file already
   * on the module. This is a RAM-level remap: nothing is written to flash.
   */
  actionSet(element: number, event: number, path: string): string {
    return `action_set(${Math.trunc(element)},${Math.trunc(event)},${luaString(path)})`;
  },

  /** Ask the agent to re-announce itself. */
  requestHello(): string {
    return `ctx_hello()`;
  },

  /** Run the agent's feedback hook — LEDs, element names, whatever the user put there. */
  applyFeedback(): string {
    return `ctx_feedback()`;
  },
};

/**
 * The on-device agent.
 *
 * Store this once as the SYSTEM element's setup action on each module you want
 * the bridge to drive. It holds the module's idea of the current context and
 * gives the host a stable set of entry points to call.
 *
 * `ctx_feedback` is intentionally empty. Element feedback calls (`led_color`,
 * `element_name_set`, the `gui_draw_*` family) are methods on an element and
 * their arguments differ per element type, so they belong here — in the Editor,
 * on the user's own hardware — rather than being generated blind by the host.
 */
export const DEVICE_AGENT_LUA = `
CTX = CTX or { id = 0, name = "" }

function ctx_set(id, name)
  CTX.id = id
  CTX.name = name
  ctx_feedback()
end

function ctx_hello()
  ${encodeBridgeReport({ kind: "hello", version: BRIDGE_PROTOCOL_VERSION })}
end

function ctx_request()
  ${encodeBridgeReport({ kind: "request" })}
end

-- Override with whatever should light up or relabel when the context changes.
function ctx_feedback()
end
`.trim();
