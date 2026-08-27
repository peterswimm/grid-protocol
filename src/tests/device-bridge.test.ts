import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import {
  BRIDGE_PACKAGE_ID,
  BRIDGE_PROTOCOL_VERSION,
  BROADCAST,
  BridgeLua,
  BridgeReportTag,
  DEVICE_AGENT_LUA,
  MidiAutoLua,
  actionFilePath,
  encodeBridgeReport,
  joinScripts,
  luaString,
  parseBridgeReport,
} from "../device-bridge";

const botPath = path.resolve(__dirname, "../grid_protocol_bot.json");
const bot: Record<string, string> = JSON.parse(
  fs.readFileSync(botPath, "utf8"),
);

const shortFunctionNames = new Set(
  Object.entries(bot)
    .filter(
      ([key]) => key.startsWith("GRID_LUA_FNC_") && key.endsWith("_short"),
    )
    .map(([, value]) => value),
);

const humanFunctionNames = new Set(
  Object.entries(bot)
    .filter(
      ([key]) => key.startsWith("GRID_LUA_FNC_") && key.endsWith("_human"),
    )
    .map(([, value]) => value),
);

/**
 * Reproduce how the firmware assembles a `package_send` payload: arguments are
 * concatenated with commas, strings get quotes, numbers are printed as decimals
 * (see l_grid_package_send in grid-fw). The Editor then parses `[<payload>]` as
 * JSON and strips the leading package id.
 */
function simulatePackageSend(args: (string | number | boolean)[]): unknown[] {
  const payload = args
    .map((arg) => (typeof arg === "string" ? `"${arg}"` : String(arg)))
    .join(",");
  const parsed = JSON.parse(`[${payload}]`);
  const packageId = parsed.shift();
  expect(packageId).toBe(BRIDGE_PACKAGE_ID);
  return parsed;
}

describe("parseBridgeReport", () => {
  it("parses an element report coming off the wire", () => {
    const args = simulatePackageSend([
      BRIDGE_PACKAGE_ID,
      BridgeReportTag.ELEMENT,
      3,
      0.5,
    ]);
    expect(parseBridgeReport(args, { dx: 1, dy: 0 })).toEqual({
      kind: "element",
      element: 3,
      value: 0.5,
      source: { dx: 1, dy: 0 },
    });
  });

  it("parses a hello report and keeps the reported version", () => {
    const args = simulatePackageSend([
      BRIDGE_PACKAGE_ID,
      BridgeReportTag.HELLO,
      BRIDGE_PROTOCOL_VERSION,
    ]);
    expect(parseBridgeReport(args)).toEqual({
      kind: "hello",
      version: BRIDGE_PROTOCOL_VERSION,
      source: undefined,
    });
  });

  it("parses a context request", () => {
    const args = simulatePackageSend([
      BRIDGE_PACKAGE_ID,
      BridgeReportTag.REQUEST,
    ]);
    expect(parseBridgeReport(args)).toMatchObject({ kind: "request" });
  });

  it("treats a hello without a version as version 0", () => {
    expect(parseBridgeReport([BridgeReportTag.HELLO])).toMatchObject({
      kind: "hello",
      version: 0,
    });
  });

  it.each([
    ["empty payload", [] as unknown[]],
    ["unknown tag", ["nope", 1]],
    ["element report with no value", [BridgeReportTag.ELEMENT, 3]],
    ["element report with a string value", [BridgeReportTag.ELEMENT, 3, "x"]],
    ["element report with a NaN value", [BridgeReportTag.ELEMENT, 3, NaN]],
  ])("returns undefined for %s", (_name, args) => {
    expect(parseBridgeReport(args as unknown[])).toBeUndefined();
  });

  it("does not throw on a non-array payload", () => {
    expect(
      parseBridgeReport(undefined as unknown as unknown[]),
    ).toBeUndefined();
  });
});

describe("encodeBridgeReport", () => {
  it("round-trips through the firmware's payload format", () => {
    const call = encodeBridgeReport({ kind: "element", element: 7, value: 12 });
    expect(call).toBe(`package_send("context-bridge","ev",7,12)`);

    const args = JSON.parse(`[${call.slice("package_send(".length, -1)}]`);
    args.shift();
    expect(parseBridgeReport(args)).toMatchObject({
      kind: "element",
      element: 7,
      value: 12,
    });
  });

  it("uses package_send, which the firmware actually exposes", () => {
    expect(humanFunctionNames.has("package_send")).toBe(true);
  });
});

describe("luaString", () => {
  it("escapes what would otherwise corrupt the JSON payload", () => {
    expect(luaString(`a"b`)).toBe(`"a\\"b"`);
    expect(luaString(`a\\b`)).toBe(`"a\\\\b"`);
    expect(luaString("a\nb")).toBe(`"a\\nb"`);
  });

  it("keeps an escaped context name parseable as JSON", () => {
    const quoted = luaString(`Rituals "live" set`);
    expect(() => JSON.parse(`[${quoted}]`)).not.toThrow();
    expect(JSON.parse(`[${quoted}]`)[0]).toBe(`Rituals "live" set`);
  });
});

describe("BridgeLua", () => {
  it("only calls grid globals that exist in bot.json", () => {
    const scripts = [
      BridgeLua.pageLoad(2),
      BridgeLua.actionSet(3, 0, "/ctx/ableton.lua"),
    ];
    for (const script of scripts) {
      const called = script.slice(0, script.indexOf("("));
      expect(humanFunctionNames, `${called} missing from bot.json`).toContain(
        called,
      );
    }
  });

  it("builds a page load", () => {
    expect(BridgeLua.pageLoad(2)).toBe("page_load(2)");
  });

  it("builds a runtime action swap with the documented argument order", () => {
    expect(BridgeLua.actionSet(3, 0, "/ctx/live.lua")).toBe(
      `action_set(3,0,"/ctx/live.lua")`,
    );
    expect(bot["GRID_LUA_FNC_G_ACTION_SET_usage"]).toContain(
      "action_set(element, event, path)",
    );
  });

  it("truncates non-integer addresses rather than emitting invalid Lua", () => {
    expect(BridgeLua.pageLoad(2.7)).toBe("page_load(2)");
    expect(BridgeLua.setContext(1.9, "x")).toBe(`ctx_set(1,"x")`);
  });

  it("escapes the context name", () => {
    expect(BridgeLua.setContext(1, `davinci "color"`)).toBe(
      `ctx_set(1,"davinci \\"color\\"")`,
    );
  });
});

describe("joinScripts", () => {
  it("drops empty entries so one packet carries the whole switch", () => {
    expect(
      joinScripts(
        BridgeLua.pageLoad(1),
        undefined,
        "",
        BridgeLua.applyFeedback(),
      ),
    ).toBe("page_load(1)\nctx_feedback()");
  });
});

describe("DEVICE_AGENT_LUA", () => {
  it("defines every entry point the host calls", () => {
    for (const entry of [
      "ctx_set",
      "ctx_hello",
      "ctx_request",
      "ctx_feedback",
    ]) {
      expect(DEVICE_AGENT_LUA).toContain(`function ${entry}(`);
    }
  });

  it("reports under the bridge package id", () => {
    expect(DEVICE_AGENT_LUA).toContain(`package_send("${BRIDGE_PACKAGE_ID}"`);
  });

  it("announces the current protocol version", () => {
    expect(DEVICE_AGENT_LUA).toContain(
      `"${BridgeReportTag.HELLO}",${BRIDGE_PROTOCOL_VERSION}`,
    );
  });
});

describe("BROADCAST", () => {
  it("matches the address the Editor uses for chain-wide instructions", () => {
    expect(BROADCAST).toEqual({ dx: -127, dy: -127 });
  });
});

describe("actionFilePath", () => {
  it("matches the layout the firmware's init.lua scans at boot", () => {
    // init.lua builds "%02x/%02x" directories and reads "%x%x.cfg" files.
    expect(actionFilePath(0, 3, 0)).toBe("00/03/00.cfg");
    expect(actionFilePath(1, 16, 10)).toBe("01/10/0a.cfg");
    expect(actionFilePath(3, 255, 255)).toBe("03/ff/ff.cfg");
  });

  it("truncates rather than emitting a fractional path", () => {
    expect(actionFilePath(1.9, 3.2, 0)).toBe("01/03/00.cfg");
  });
});

describe("MidiAutoLua", () => {
  it("reproduces the firmware defaults when nothing is pinned", () => {
    // Verbatim from grid-fw common/src/lua/simplemidi.lua.
    expect(MidiAutoLua.channel()).toBe(
      "midi_auto_ch=function(self) return (gmy()*4+gpc())%16 end",
    );
    expect(MidiAutoLua.parameter1()).toBe(
      "midi_auto_p1=function(self) return (32+gmx()*16+self:ind())%128 end",
    );
    expect(MidiAutoLua.command()).toContain('event_function_name()=="bc"');
  });

  it("pins values when a context asks", () => {
    expect(MidiAutoLua.channel(5)).toBe(
      "midi_auto_ch=function(self) return 5%16 end",
    );
    expect(MidiAutoLua.command(176)).toBe(
      "midi_auto_cmd=function(self) return 176 end",
    );
    expect(MidiAutoLua.parameter1(64)).toBe(
      "midi_auto_p1=function(self) return (64+self:ind())%128 end",
    );
  });

  it("builds a lookup table for pinned elements, with a fallback", () => {
    const script = MidiAutoLua.parameter1(64, { 3: 80, 4: 81 });
    expect(script).toContain("local _ctx_p1={[3]=80,[4]=81}");
    expect(script).toContain("_ctx_p1[self:ind()] or (64+self:ind())%128");
  });

  it("only calls firmware functions that exist in bot.json", () => {
    const scripts = [
      MidiAutoLua.channel(),
      MidiAutoLua.command(),
      MidiAutoLua.parameter1(),
    ].join(" ");

    for (const called of ["gmy", "gpc", "gmx", "ind"]) {
      expect(shortFunctionNames, `${called} missing from bot.json`).toContain(
        called,
      );
      expect(scripts).toContain(`${called}(`);
    }
  });

  it("overrides the same globals the firmware declares user overridable", () => {
    for (const global of ["midi_auto_ch", "midi_auto_cmd", "midi_auto_p1"]) {
      expect(humanFunctionNames, `${global} missing from bot.json`).toContain(
        global,
      );
    }
  });

  it("truncates fractional values rather than emitting invalid Lua", () => {
    expect(MidiAutoLua.channel(5.7)).toContain("return 5%16");
    expect(MidiAutoLua.parameter1(64.9, { 3.2: 80.6 })).toContain("[3]=80");
  });
});
