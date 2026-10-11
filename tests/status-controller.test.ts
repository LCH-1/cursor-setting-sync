import { beforeEach, describe, expect, it, vi } from "vitest";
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
  host.item.name = "";
  host.item.text = "";
  host.item.tooltip = undefined;
  host.item.command = undefined;
  host.item.backgroundColor = undefined;
});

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
