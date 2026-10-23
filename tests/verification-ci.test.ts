import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

const require = createRequire(resolve("package.json"));
const { verifyVsix } = require("./scripts/package-verified.cjs") as { verifyVsix: (file: string, root: string) => Promise<{ entries: number; bundles: Record<string, string>; version: string; sha256: string }> };
const { ZipFile } = require("yazl") as { ZipFile: new () => { addBuffer(bytes: Buffer, name: string): void; end(): void; outputStream: NodeJS.ReadableStream } };
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

async function fixture(change: (entries: Map<string, Buffer>) => void = () => {}) {
  const root = await mkdtemp(join(tmpdir(), "cursor-verification-vsix-")); roots.push(root);
  await mkdir(join(root, "dist"));
  const manifest = { name: "cursor-setting-sync", publisher: "lch", version: "1.2.3", main: "./dist/extension.js" };
  await writeFile(join(root, "package.json"), JSON.stringify(manifest));
  const entries = new Map<string, Buffer>([
    "[Content_Types].xml", "extension/LICENSE.txt", "extension/README.ko.md", "extension/THIRD_PARTY_NOTICES.md",
    "extension/changelog.md", "extension/icon.png", "extension/readme.md", "extension/dist/LICENSE.typescript.txt",
    "extension/docs/compatibility.md", "extension/docs/protocol.md", "extension/docs/security.md", "extension/docs/usage.md",
  ].map(name => [name, Buffer.from("public asset")]));
  entries.set("extension/package.json", Buffer.from(JSON.stringify(manifest)));
  entries.set("extension.vsixmanifest", Buffer.from('<PackageManifest><Metadata><Identity Id="cursor-setting-sync" Version="1.2.3" Publisher="lch" /></Metadata></PackageManifest>'));
  for (const name of ["extension.js", "helper.js", "schema-inspector.js"]) {
    const bytes = Buffer.from(`module.exports = ${JSON.stringify(name)};`);
    entries.set(`extension/dist/${name}`, bytes); await writeFile(join(root, "dist", name), bytes);
  }
  change(entries);
  const zip = new ZipFile();
  for (const [name, bytes] of entries) zip.addBuffer(bytes, name);
  const path = join(root, "verified.vsix");
  await new Promise<void>((resolveWrite, reject) => {
    const output = createWriteStream(path);
    zip.outputStream.on("error", reject); output.on("error", reject); output.on("finish", resolveWrite);
    zip.outputStream.pipe(output); zip.end();
  });
  return { root, path };
}

describe("independent verification CI gates", () => {
  it("runs full isolated verification before packaging without a publisher or write permission", () => {
    const workflow = readFileSync(".github/workflows/verify.yml", "utf8");
    for (const required of ["branches: [main]", "pull_request:", "workflow_dispatch:", "contents: read", "node-version: 24", 'REQUIRE_SQLITE_BACKUP: "1"', "npm ci"]) expect(workflow).toContain(required);
    const commands = ["typescript/bin/tsc --noEmit", "eslint/bin/eslint.js src tests", "node esbuild.mjs", "node scripts/smoke-bundle.cjs", "vitest/vitest.mjs run --dir tests --maxWorkers 2", "node scripts/package-verified.cjs"];
    let previous = -1;
    for (const command of commands) { const index = workflow.indexOf(command); expect(index).toBeGreaterThan(previous); previous = index; }
    expect(workflow).not.toMatch(/contents:\s*write|secrets\.|publish-vscode-extension|ovsx publish|gh release|pull_request_target/);
    expect(workflow).toContain("tmp/verification-artifact/*");
    expect(workflow).toContain("tmp/verification-tests.json");
    expect(readFileSync(".github/workflows/cursor-schema-watch.yml", "utf8")).toContain("tests/runtime-cursor-schema.test.ts tests/runtime-schema-diagnostics.test.ts");
    const packer = readFileSync("scripts/package-verified.cjs", "utf8");
    expect(packer).toContain("await pack(");
    expect(packer).not.toMatch(/await createVSIX\(|await packageCommand\(/);
  });

  it("verifies manifest identity, the complete artifact inventory and all three built bundle hashes", async () => {
    const f = await fixture();
    const report = await verifyVsix(f.path, f.root);
    expect(report).toMatchObject({ version: "1.2.3", entries: 17 });
    expect(Object.keys(report.bundles)).toEqual(["extension.js", "helper.js", "schema-inspector.js"]);
    expect(report.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it.each(["extension.js", "helper.js", "schema-inspector.js"])("rejects an artifact whose tested %s bundle was replaced", async name => {
    const f = await fixture(entries => { entries.set(`extension/dist/${name}`, Buffer.from("changed after tests")); });
    await expect(verifyVsix(f.path, f.root)).rejects.toThrow("Packaged bundle differs");
  });

  it.each(["unexpected", "missing", "package-version", "xml-version", "xml-publisher", "xml-id"])("rejects mismatched or unwanted VSIX contents: %s", async mode => {
    const f = await fixture(entries => {
      if (mode === "unexpected") entries.set("extension/private.txt", Buffer.from("must not ship"));
      else if (mode === "missing") entries.delete("extension/docs/usage.md");
      else if (mode === "package-version") entries.set("extension/package.json", Buffer.from(JSON.stringify({ name: "cursor-setting-sync", publisher: "lch", version: "1.2.4" })));
      else entries.set("extension.vsixmanifest", Buffer.from(`<Identity Id="${mode === "xml-id" ? "other" : "cursor-setting-sync"}" Version="${mode === "xml-version" ? "1.2.4" : "1.2.3"}" Publisher="${mode === "xml-publisher" ? "other" : "lch"}" />`));
    });
    await expect(verifyVsix(f.path, f.root)).rejects.toThrow();
  });
});
