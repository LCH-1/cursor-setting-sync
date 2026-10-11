import { describe, expect, it, vi } from "vitest";
import { TextDecoder } from "node:util";
import {
  normalizeWorkspaceUri,
  resolveTargetWorkspace,
  workspaceUriMatchesAny,
} from "../src/chat/workspace";

// {"hostName":"geekdive_local2"} — the exact descriptor observed in a real
// workspaceStorage tree alongside the plain alias for the same server.
const DESCRIPTOR =
  "7b22686f73744e616d65223a226765656b646976655f6c6f63616c32227d";
const ALIAS_URI =
  "vscode-remote://ssh-remote%2Bgeekdive_local2/home/ubuntu/servers/linchpinedu/backend";
const DESCRIPTOR_URI = `vscode-remote://ssh-remote%2B${DESCRIPTOR}/home/ubuntu/servers/linchpinedu/backend`;

describe("the two spellings of one SSH host", () => {
  it("normalizes a hex descriptor to the alias it encodes", () => {
    expect(normalizeWorkspaceUri(DESCRIPTOR_URI, "win32")).toBe(
      normalizeWorkspaceUri(ALIAS_URI, "win32"),
    );
    expect(normalizeWorkspaceUri(DESCRIPTOR_URI, "linux")).toBe(
      "vscode-remote://ssh-remote+geekdive_local2/home/ubuntu/servers/linchpinedu/backend",
    );
  });

  it("accepts an open alias-form workspace for a stored descriptor URI", () => {
    expect(workspaceUriMatchesAny(DESCRIPTOR_URI, [ALIAS_URI], "win32")).toBe(
      true,
    );
    expect(
      workspaceUriMatchesAny(DESCRIPTOR_URI, ["file:///C:/other"], "win32"),
    ).toBe(false);
  });

  it("keeps Remote-SSH paths case-sensitive even in a Windows UI host", () => {
    const upper =
      "vscode-remote://ssh-remote%2Bgeekdive_local2/home/ubuntu/Project/App";
    const lower =
      "vscode-remote://ssh-remote%2Bgeekdive_local2/home/ubuntu/project/app";
    expect(normalizeWorkspaceUri(upper, "win32")).not.toBe(
      normalizeWorkspaceUri(lower, "win32"),
    );
    expect(workspaceUriMatchesAny(upper, [lower], "win32")).toBe(false);
  });

  it("maps an incoming remote workspace onto the local one on the same server", () => {
    // Without this the two are unrelated workspaces, and every chat written in
    // that folder stops at a mapping prompt with no answerable option.
    const resolved = resolveTargetWorkspace(
      "0c47e4bdcfe11e1ab67090eee8c9baf0",
      DESCRIPTOR_URI,
      [
        {
          id: "3948bfec65c8d5c6c74717f13defe2a1",
          uri: ALIAS_URI,
          basename: "backend",
        },
      ],
      {},
      "win32",
    );
    expect(resolved).toBe("3948bfec65c8d5c6c74717f13defe2a1");
  });

  it("honors an explicit alias-to-descriptor mapping when both workspace directories remain", () => {
    const sourceId = "d99145b491294fe5c2001d0f2d208970";
    const targetId = "07072b7cfcdb3269799c0dce8ef3e033";
    const workspaces = [
      { id: sourceId, uri: ALIAS_URI, basename: "backend" },
      { id: targetId, uri: DESCRIPTOR_URI, basename: "backend" },
    ];
    expect(normalizeWorkspaceUri(ALIAS_URI)).toBe(normalizeWorkspaceUri(DESCRIPTOR_URI));
    expect(resolveTargetWorkspace(sourceId, ALIAS_URI, workspaces, {
      [sourceId]: targetId,
    })).toBe(targetId);
    expect(resolveTargetWorkspace(sourceId, ALIAS_URI, workspaces, {})).toBe(sourceId);
  });

  it.each(["", "missing-local-target"])("falls back to the existing source for an unavailable explicit target: %s", (targetId) => {
    expect(resolveTargetWorkspace("source", ALIAS_URI, [
      { id: "source", uri: ALIAS_URI, basename: "backend" },
      { id: "local-descriptor", uri: DESCRIPTOR_URI, basename: "backend" },
    ], { source: targetId })).toBe("source");
  });

  it("retains normalized URI fallback when neither the explicit target nor source ID exists", () => {
    expect(resolveTargetWorkspace("source", ALIAS_URI, [
      { id: "local-descriptor", uri: DESCRIPTOR_URI, basename: "backend" },
    ], { source: "missing-local-target" })).toBe("local-descriptor");
  });

  it("keeps different servers apart", () => {
    // {"hostName":"geekdive_local"} — the other real host, one character off.
    const other =
      "vscode-remote://ssh-remote%2B7b22686f73744e616d65223a226765656b646976655f6c6f63616c227d/home/ubuntu/servers/linchpinedu/backend";
    expect(normalizeWorkspaceUri(other, "win32")).not.toBe(
      normalizeWorkspaceUri(ALIAS_URI, "win32"),
    );
  });

  it("leaves an alias that merely looks like hex alone", () => {
    // "abc123" decodes to bytes that are not JSON, so only a successful parse
    // may rewrite the authority.
    const hexish =
      "vscode-remote://ssh-remote%2Babc123/home/ubuntu/servers/app";
    expect(normalizeWorkspaceUri(hexish, "linux")).toBe(
      "vscode-remote://ssh-remote+abc123/home/ubuntu/servers/app",
    );
  });

  it("leaves a descriptor with no hostName alone", () => {
    // {"port":22} — valid JSON, nothing to substitute.
    const noHost = "vscode-remote://ssh-remote%2B7b22706f7274223a32327d/home/x";
    expect(normalizeWorkspaceUri(noHost, "linux")).toBe(
      "vscode-remote://ssh-remote+7b22706f7274223a32327d/home/x",
    );
  });

  it("does not collapse descriptors carrying a different connection identity", () => {
    const descriptor = Buffer.from(
      JSON.stringify({ hostName: "geekdive_local2", port: 2222 }),
      "utf8",
    ).toString("hex");
    const withPort = `vscode-remote://ssh-remote%2B${descriptor}/home/ubuntu/servers/linchpinedu/backend`;
    expect(normalizeWorkspaceUri(withPort, "win32")).not.toBe(
      normalizeWorkspaceUri(ALIAS_URI, "win32"),
    );
    expect(workspaceUriMatchesAny(withPort, [ALIAS_URI], "win32")).toBe(
      false,
    );
  });

  it("does not inject an unsafe hostName from a descriptor into the URI", () => {
    const descriptor = Buffer.from(
      JSON.stringify({ hostName: "server/other-path" }),
      "utf8",
    ).toString("hex");
    const unsafe = `vscode-remote://ssh-remote%2B${descriptor}/home/project`;
    expect(normalizeWorkspaceUri(unsafe, "win32")).toContain(descriptor);
  });

  it.each([
    ["different duplicate names", '{"hostName":"other","hostName":"safe-host"}'],
    ["identical duplicate names", '{"hostName":"safe-host","hostName":"safe-host"}'],
    ["escaped duplicate names", '{"hostName":"other","host\\u004eame":"safe-host"}'],
    ["unknown connection fields", '{"hostName":"safe-host","user":"other"}'],
    ["comments", '{/* connection */"hostName":"safe-host"}'],
    ["trailing commas", '{"hostName":"safe-host",}'],
    ["trailing objects", '{"hostName":"safe-host"}{}'],
    ["non-string names", '{"hostName":["safe-host"]}'],
    ["byte-order mark", '\uFEFF{"hostName":"safe-host"}'],
  ])("preserves ambiguous or unsupported descriptors: %s", (_label, json) => {
    expectDescriptorPreserved(Buffer.from(json, "utf8"));
  });

  it.each([
    Buffer.concat([
      Buffer.from('{"hostName":"', "utf8"),
      Buffer.from([0xff]),
      Buffer.from('","hostName":"safe-host"}', "utf8"),
    ]),
    Buffer.concat([
      Buffer.from('{"hostName":"safe-host', "utf8"),
      Buffer.from([0xff]),
      Buffer.from('"}', "utf8"),
    ]),
  ])("preserves invalid UTF-8 descriptors", (bytes) => {
    expectDescriptorPreserved(bytes);
  });

  it.each([
    '{ "hostName" : "safe-host" }',
    '{"host\\u004eame":"safe\\u002dhost"}',
  ])("retains strict single-field alias equivalence: %s", (json) => {
    const descriptor = Buffer.from(json, "utf8").toString("hex").toUpperCase();
    const uri = `vscode-remote://ssh-remote%2B${descriptor}/synthetic`;
    const alias = "vscode-remote://ssh-remote%2Bsafe-host/synthetic";
    expect(normalizeWorkspaceUri(uri, "win32")).toBe(
      normalizeWorkspaceUri(alias, "win32"),
    );
    expect(resolveTargetWorkspace("source", uri, [
      { id: "local", uri: alias, basename: "synthetic" },
    ], {}, "win32")).toBe("local");
  });

  it("rejects and memoizes a structurally hostile descriptor before decoding", () => {
    const descriptor = Buffer.from(
      `{"hostName":"hostile","future":[${Array.from(
        { length: 22_000 },
        () => "{}",
      ).join(",")}]}`,
      "utf8",
    ).toString("hex");
    const uri = `vscode-remote://ssh-remote%2B${descriptor}/home/project`;
    const decode = vi.spyOn(TextDecoder.prototype, "decode");
    try {
      expect(normalizeWorkspaceUri(uri, "linux")).toContain(descriptor);
      expect(normalizeWorkspaceUri(uri, "linux")).toContain(descriptor);
      expect(decode).not.toHaveBeenCalled();
    } finally {
      decode.mockRestore();
    }
  });

  it("leaves local file URIs untouched", () => {
    expect(
      normalizeWorkspaceUri(
        "file:///c%3A/Users/ckdgh/Desktop/projects/cursor-setting-sync",
        "win32",
      ),
    ).toBe("file:///c:/users/ckdgh/desktop/projects/cursor-setting-sync");
  });
});

function expectDescriptorPreserved(bytes: Buffer): void {
  const descriptor = bytes.toString("hex");
  const uri = `vscode-remote://ssh-remote%2B${descriptor}/synthetic`;
  const alias = "vscode-remote://ssh-remote%2Bsafe-host/synthetic";
  expect(normalizeWorkspaceUri(uri, "win32")).toBe(
    `vscode-remote://ssh-remote+${descriptor}/synthetic`,
  );
  expect(workspaceUriMatchesAny(uri, [alias], "win32")).toBe(false);
  expect(resolveTargetWorkspace("source", uri, [
    { id: "local", uri: alias, basename: "synthetic" },
  ], {}, "win32")).toBeNull();
}
