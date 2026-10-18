import { describe, expect, it } from "vitest";
import { findSshWorkspaceMappingCandidates, getSshWorkspaceFolderIdentity } from "../src/chat/workspaceMappingCandidates";
import type { WorkspaceIdentity } from "../src/chat/workspace";

const PATH = "/home/user/projects/app";
const URI = `vscode-remote://ssh-remote+source${PATH}`;
const SOURCE = { sourceWorkspaceId: "source-id", sourceWorkspaceUri: URI };

function target(id: string, authority = "source", path = PATH): WorkspaceIdentity {
  return { id, uri: `vscode-remote://ssh-remote+${authority}${path}`, basename: "app" };
}

function descriptor(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("hex");
}

describe("SSH workspace folder identities", () => {
  it("normalizes a legacy descriptor and percent encoding once while preserving path case", () => {
    expect(getSshWorkspaceFolderIdentity(`vscode-remote://ssh-remote%2B${descriptor({ hostName: "source" })}/Home/User/app%20folder/`))
      .toEqual({ authority: "ssh-remote+source", path: "/Home/User/app folder" });
    expect(getSshWorkspaceFolderIdentity("VSCODE-REMOTE://ssh-remote+source/a%252Fb"))
      .toEqual({ authority: "ssh-remote+source", path: "/a%2Fb" });
  });

  it("accepts a remote root folder without inventing a path for a bare authority", () => {
    expect(getSshWorkspaceFolderIdentity("vscode-remote://ssh-remote+source/"))
      .toEqual({ authority: "ssh-remote+source", path: "/" });
    expect(getSshWorkspaceFolderIdentity("vscode-remote://ssh-remote+source")).toBeNull();
  });

  it.each([
    "file:///home/user/projects/app", "ssh://source/home/user/projects/app", "vſcode-remote://ssh-remote+source/app",
    "vscode-remote://dev-container+source/home/user/projects/app", "vscode-remote://ssh-remote+/app",
    "vscode-remote://ssh-remote+user@source/app", "vscode-remote://ssh-remote+source:22/app",
    "vscode-remote://ssh-remote+source%2Fother/app", "vscode-remote://ssh-remote+source/app?view=1",
    "vscode-remote://ssh-remote+source/app#section", "vscode-remote://ssh-remote+source/app%00",
    "vscode-remote://ssh-remote+source/app%0A", "vscode-remote://ssh-remote+source/a%2F..%2Fb",
    "vscode-remote://ssh-remote+source/a/./b", "vscode-remote://ssh-remote+source/a/../b",
    "vscode-remote://ssh-remote+source/a\\b", "vscode-remote://ssh-remote+source/app%23section",
    "vscode-remote://ssh-remote+source/%invalid", "vscode-remote://ssh-remote+source/\ud800",
  ])("rejects a non-folder or ambiguous identity: %s", uri => {
    expect(getSshWorkspaceFolderIdentity(uri)).toBeNull();
  });

  it("rejects over-budget URI input", () => {
    expect(getSshWorkspaceFolderIdentity(`vscode-remote://ssh-remote+source/${"x".repeat(16_384)}`)).toBeNull();
  });
});

describe("SSH workspace mapping review candidates", () => {
  it("returns every ID with the same normalized URI instead of resolving an ambiguity", () => {
    const targets = [target("local-z"), target("local-a", descriptor({ hostName: "source" }))];
    expect(findSshWorkspaceMappingCandidates(SOURCE, targets)).toEqual({ candidates: [
      { ...SOURCE, targetWorkspaceId: "local-a", targetWorkspaceUri: targets[1]!.uri, reason: "same-uri", remotePath: PATH,
        sourceAuthority: "ssh-remote+source", targetAuthority: "ssh-remote+source" },
      { ...SOURCE, targetWorkspaceId: "local-z", targetWorkspaceUri: targets[0]!.uri, reason: "same-uri", remotePath: PATH,
        sourceAuthority: "ssh-remote+source", targetAuthority: "ssh-remote+source" },
    ], truncated: false });
  });

  it("proposes a different alias only as a same-path review choice", () => {
    const choice = target("local", "other-alias");
    expect(findSshWorkspaceMappingCandidates(SOURCE, [choice])).toEqual({ candidates: [{
      ...SOURCE, targetWorkspaceId: choice.id, targetWorkspaceUri: choice.uri, reason: "same-path", remotePath: PATH,
      sourceAuthority: "ssh-remote+source", targetAuthority: "ssh-remote+other-alias",
    }], truncated: false });
  });

  it("does not equate basenames, partial paths, remote case, user homes or different schemes", () => {
    expect(findSshWorkspaceMappingCandidates(SOURCE, [
      target("same-basename", "source", "/other/app"), target("prefix", "other", `${PATH}/child`),
      target("case", "other", "/home/user/projects/App"), target("other-user", "other", "/home/other/projects/app"),
      { id: "local-file", uri: `file://${PATH}`, basename: "app" },
    ])).toEqual({ candidates: [], truncated: false });
  });

  it.each([{ hostName: "source", port: 2222 }, { hostName: "source", user: "different" },
    { hostName: "source", proxyJump: "other" }, { hostName: "source", future: "unknown" }])(
    "keeps additional connection fields opaque rather than creating a cross-alias candidate: %j", value => {
      const opaque = target("opaque-local", descriptor(value));
      const source = { ...SOURCE, sourceWorkspaceUri: opaque.uri };
      expect(getSshWorkspaceFolderIdentity(opaque.uri)?.authority).toBe(`ssh-remote+${descriptor(value)}`);
      expect(findSshWorkspaceMappingCandidates(SOURCE, [opaque]).candidates).toEqual([]);
      expect(findSshWorkspaceMappingCandidates(source, [target("alias-local")]).candidates).toEqual([]);
      expect(findSshWorkspaceMappingCandidates(source, [opaque]).candidates).toEqual([
        expect.objectContaining({ reason: "same-uri", targetWorkspaceId: "opaque-local" }),
      ]);
    },
  );

  it("retains an ordinary hex alias without treating it as a descriptor", () => {
    expect(findSshWorkspaceMappingCandidates(SOURCE, [target("hex-alias", "abc123")]).candidates)
      .toEqual([expect.objectContaining({ reason: "same-path", targetAuthority: "ssh-remote+abc123" })]);
  });

  it("keeps bounded, deterministic choices and prioritizes exact URIs without modifying inputs", () => {
    const targets = [target("z", "other"), target("b"), target("a"), target("a")];
    const before = structuredClone(targets);
    const sourceBefore = { ...SOURCE };
    const forward = findSshWorkspaceMappingCandidates(SOURCE, targets, { maxCandidates: 2 });
    const reversed = findSshWorkspaceMappingCandidates(SOURCE, [...targets].reverse(), { maxCandidates: 2 });
    expect(forward).toEqual(reversed);
    expect(forward.truncated).toBe(true);
    expect(forward.candidates.map(choice => choice.targetWorkspaceId)).toEqual(["a", "b"]);
    expect(targets).toEqual(before);
    expect(SOURCE).toEqual(sourceBefore);
    expect(findSshWorkspaceMappingCandidates(SOURCE, Array.from({ length: 150 }, (_, index) => target(String(index)))).candidates).toHaveLength(128);
  });

  it("deduplicates the same target ID and normalized URI deterministically", () => {
    const targets = [target("local"), { ...target("local"), uri: `${URI}/` }];
    expect(findSshWorkspaceMappingCandidates(SOURCE, targets))
      .toEqual(findSshWorkspaceMappingCandidates(SOURCE, [...targets].reverse()));
    expect(findSshWorkspaceMappingCandidates(SOURCE, targets).candidates).toHaveLength(1);
    expect(findSshWorkspaceMappingCandidates(SOURCE, targets).truncated).toBe(false);
  });

  it("returns no choices for an invalid source URI", () => {
    expect(findSshWorkspaceMappingCandidates({ ...SOURCE, sourceWorkspaceUri: "file:///project" }, [target("local")]))
      .toEqual({ candidates: [], truncated: false });
  });

  it.each([0, -1, 129, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects a candidate bound outside the fixed maximum: %s", maxCandidates => {
    expect(() => findSshWorkspaceMappingCandidates(SOURCE, [], { maxCandidates })).toThrow("between 1 and 128");
  });
});
