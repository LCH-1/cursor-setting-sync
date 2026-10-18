import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Command } from "vscode";

const host = vi.hoisted(() => ({
  item: {
    name: "",
    text: "",
    tooltip: undefined as string | undefined,
    command: undefined as Command | undefined,
    backgroundColor: undefined as { id: string } | undefined,
    show: vi.fn(),
    dispose: vi.fn(),
  },
  output: { appendLine: vi.fn(), show: vi.fn(), dispose: vi.fn() },
  executeCommand: vi.fn(async () => undefined),
}));

vi.mock("vscode", () => ({
  window: {
    createStatusBarItem: vi.fn(() => host.item),
    createOutputChannel: vi.fn(() => host.output),
  },
  StatusBarAlignment: { Left: 1 },
  ThemeColor: class {
    constructor(readonly id: string) {}
  },
  commands: { executeCommand: host.executeCommand },
}));

import { MANAGE_COMMAND } from "../src/constants";
import { StatusController } from "../src/ui/status";

beforeEach(() => {
  vi.clearAllMocks();
  host.item.show.mockReset();
  host.item.dispose.mockReset();
  host.output.appendLine.mockReset();
  host.output.show.mockReset();
  host.output.dispose.mockReset();
  host.item.name = "";
  host.item.text = "";
  host.item.tooltip = undefined;
  host.item.command = undefined;
  host.item.backgroundColor = undefined;
});

afterEach(() => vi.restoreAllMocks());

describe("deferred incoming changes in the status bar", () => {
  it("shows a visible hold and opens diagnostics instead of offering an apply", () => {
    const controller = new StatusController();
    controller.setStatus("deferred");

    expect(host.item.text).toBe("$(debug-pause) Cursor Setting Sync: Deferred");
    expect(host.item.backgroundColor?.id).toBe("statusBarItem.warningBackground");
    expect(host.item.tooltip).toContain("reason and required action for each change");
    expect(host.item.command).toEqual({
      command: MANAGE_COMMAND,
      title: "Show deferred changes",
      arguments: ["diagnostics"],
    });
    expect(host.executeCommand).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("keeps the separate workspace and source requirements visible without executing a quit", () => {
    const controller = new StatusController();
    const detail = "1 workspace change needs a verified local match. 1 chat change needs a complete synchronized source.";

    for (let refresh = 0; refresh < 4; refresh += 1) {
      controller.setStatus("deferred", detail);
    }

    expect(host.item.tooltip).toBe(detail);
    expect(host.item.text).toContain("Deferred");
    expect(host.item.command?.arguments).toEqual(["diagnostics"]);
    expect(host.executeCommand).not.toHaveBeenCalled();
    expect(host.output.show).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("returns to the ready queue and then the settled appearance as requirements clear", () => {
    const controller = new StatusController();
    controller.setStatus("deferred");
    expect(host.item.backgroundColor?.id).toBe("statusBarItem.warningBackground");

    controller.setStatus("pending-restart", "1 workspace change is ready to apply offline.");
    expect(host.item.text).toBe("$(debug-restart) Cursor Setting Sync: Queued");
    expect(host.item.tooltip).toBe("1 workspace change is ready to apply offline.");
    expect(host.item.backgroundColor).toBeUndefined();
    expect(host.item.command?.arguments).toEqual(["diagnostics"]);

    controller.setStatus("up-to-date");
    expect(host.item.text).toBe("$(check) Cursor Setting Sync");
    expect(host.item.backgroundColor).toBeUndefined();
    expect(host.item.command?.arguments).toEqual(["sync"]);
    expect(host.executeCommand).not.toHaveBeenCalled();
    controller.dispose();
  });
});

describe("status transport during Cursor shutdown", () => {
  it("does not turn an already closed output channel into a synchronization failure or hide an active warning", () => {
    const controller = new StatusController();
    host.output.appendLine.mockImplementation(() => { throw new Error("Channel has been closed"); });

    expect(() => controller.log("Synchronization cycle completed")).not.toThrow();
    expect(() => controller.log("A later shutdown callback")).not.toThrow();
    expect(() => controller.show()).not.toThrow();
    expect(host.output.appendLine).toHaveBeenCalledOnce();
    expect(host.output.show).not.toHaveBeenCalled();
    controller.setStatus("partial", "A real workspace export remains incomplete.");
    expect(host.item.text).toContain("Partial");
    expect(host.item.backgroundColor?.id).toBe("statusBarItem.warningBackground");
    expect(host.item.tooltip).toBe("A real workspace export remains incomplete.");
    controller.setStatus("error", "A real database integrity check failed.");
    expect(host.item.text).toContain("$(error)");
    expect(host.item.backgroundColor?.id).toBe("statusBarItem.errorBackground");
    expect(host.item.tooltip).toBe("A real database integrity check failed.");
    expect(host.item.command?.arguments).toEqual(["diagnostics"]);
    controller.dispose();
  });

  it("handles a closed output channel while opening it without disabling the status bar", () => {
    const controller = new StatusController();
    host.output.show.mockImplementation(() => { throw new Error("Channel has been closed"); });
    expect(() => controller.show()).not.toThrow();
    controller.log("A callback after the output transport closed");
    expect(host.output.appendLine).not.toHaveBeenCalled();
    controller.setStatus("conflict", "Two edits need review.");
    expect(host.item.tooltip).toBe("Two edits need review.");
    expect(host.item.command?.arguments).toEqual(["conflicts"]);
    controller.dispose();
  });

  it("keeps logging available when only the status-bar transport closes", () => {
    const controller = new StatusController();
    const original = Object.getOwnPropertyDescriptor(host.item, "text")!;
    const write = vi.fn(() => { throw new Error("Channel has been closed"); });
    Object.defineProperty(host.item, "text", { configurable: true, get: () => original.value as string, set: write });
    try {
      expect(() => controller.setStatus("syncing")).not.toThrow();
      expect(() => controller.setStatus("up-to-date")).not.toThrow();
      expect(write).toHaveBeenCalledOnce();
      controller.log("The real synchronization result remains reportable.");
      expect(host.output.appendLine).toHaveBeenCalledWith(expect.stringContaining("The real synchronization result remains reportable."));
    } finally {
      Object.defineProperty(host.item, "text", original);
      controller.dispose();
    }
  });

  it("ignores reentrant and late callbacks once disposal starts and disposes both resources once", () => {
    const controller = new StatusController();
    controller.setStatus("error", "The last real synchronization error.");
    const previous = { text: host.item.text, tooltip: host.item.tooltip, command: host.item.command,
      backgroundColor: host.item.backgroundColor };
    host.item.dispose.mockImplementation(() => {
      controller.log("Reentrant logging from disposal");
      controller.setStatus("up-to-date");
      controller.dispose();
      throw new Error("Channel has been closed");
    });
    host.output.dispose.mockImplementation(() => { throw new Error("Channel has been closed"); });

    expect(() => controller.dispose()).not.toThrow();
    expect(() => controller.dispose()).not.toThrow();
    expect(() => controller.log("Late synchronization callback")).not.toThrow();
    expect(() => controller.show()).not.toThrow();
    expect(() => controller.setStatus("up-to-date")).not.toThrow();
    expect(host.output.appendLine).not.toHaveBeenCalled();
    expect(host.output.show).not.toHaveBeenCalled();
    expect(host.item.dispose).toHaveBeenCalledOnce();
    expect(host.output.dispose).toHaveBeenCalledOnce();
    expect({ text: host.item.text, tooltip: host.item.tooltip, command: host.item.command,
      backgroundColor: host.item.backgroundColor }).toEqual(previous);
    expect(host.executeCommand).not.toHaveBeenCalled();
  });

  it.each([new Error("An unrelated output failure"), new Error("Channel has been closed unexpectedly"),
    { message: "Channel has been closed" }, "Channel has been closed"])("preserves unexpected logger exceptions (%s)", failure => {
    const controller = new StatusController();
    host.output.appendLine.mockImplementation(() => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- Message-shaped non-errors must not bypass the closed-transport guard.
      throw failure;
    });
    let caught: unknown;
    try { controller.log("Actual synchronization activity"); } catch (error) { caught = error; }
    expect(caught).toBe(failure);
    host.output.appendLine.mockReset();
    controller.log("The output transport is still usable.");
    expect(host.output.appendLine).toHaveBeenCalledWith(expect.stringContaining("The output transport is still usable."));
    controller.dispose();
  });

  it("preserves unexpected status update and output-show errors", () => {
    const controller = new StatusController();
    const failure = new Error("Invalid status-bar state");
    const original = Object.getOwnPropertyDescriptor(host.item, "text")!;
    Object.defineProperty(host.item, "text", { configurable: true, get: () => original.value as string,
      set: () => { throw failure; } });
    try { expect(() => controller.setStatus("error", "A real error")).toThrow(failure); }
    finally { Object.defineProperty(host.item, "text", original); }
    const showFailure = new Error("Invalid output state");
    host.output.show.mockImplementation(() => { throw showFailure; });
    expect(() => controller.show()).toThrow(showFailure);
    controller.dispose();
  });

  it("still disposes the output when item disposal fails for an unrelated reason", () => {
    const controller = new StatusController();
    const failure = new Error("Unexpected status disposal failure");
    host.item.dispose.mockImplementation(() => { throw failure; });
    expect(() => controller.dispose()).toThrow(failure);
    expect(host.output.dispose).toHaveBeenCalledOnce();
    controller.dispose();
    expect(host.item.dispose).toHaveBeenCalledOnce();
  });

  it("preserves both unexpected disposal failures", () => {
    const controller = new StatusController();
    const itemFailure = new Error("Unexpected item failure");
    const outputFailure = new Error("Unexpected output failure");
    host.item.dispose.mockImplementation(() => { throw itemFailure; });
    host.output.dispose.mockImplementation(() => { throw outputFailure; });
    let failure: unknown;
    try { controller.dispose(); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors).toEqual([itemFailure, outputFailure]);
  });
});
