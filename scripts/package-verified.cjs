"use strict";

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { readFile, writeFile, mkdir, stat } = require("node:fs/promises");
const { basename, join, resolve } = require("node:path");
const yauzl = require("yauzl");

const BUNDLES = ["extension.js", "helper.js", "schema-inspector.js"];
const ENTRIES = [
  "[Content_Types].xml", "extension.vsixmanifest", "extension/LICENSE.txt", "extension/README.ko.md",
  "extension/THIRD_PARTY_NOTICES.md", "extension/changelog.md", "extension/icon.png", "extension/package.json",
  "extension/readme.md", "extension/dist/LICENSE.typescript.txt", ...BUNDLES.map(name => `extension/dist/${name}`),
  "extension/docs/compatibility.md", "extension/docs/protocol.md", "extension/docs/security.md", "extension/docs/usage.md",
];
const selectedEntries = new Set(["extension.vsixmanifest", "extension/package.json", ...BUNDLES.map(name => `extension/dist/${name}`)]);
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

async function verifyVsix(file, root = process.cwd()) {
  const expected = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  assert.equal(expected.name, "cursor-setting-sync");
  assert.equal(expected.publisher, "lch");
  assert.match(expected.version, /^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/);
  assert((await stat(file)).size <= 30 * 1024 * 1024, "VSIX exceeds verification limit");
  const bytes = await readFile(file);
  const contents = await readSelectedEntries(bytes);
  const packaged = JSON.parse(contents.get("extension/package.json").toString("utf8"));
  for (const key of ["name", "publisher", "version", "main"]) assert.equal(packaged[key], expected[key], `Packaged ${key} differs`);
  const xml = contents.get("extension.vsixmanifest").toString("utf8");
  const identity = xml.match(/<Identity\b([^>]*?)\/?\s*>/)?.[1];
  assert(identity, "VSIX Identity missing");
  const attributes = Object.fromEntries([...identity.matchAll(/([A-Za-z]+)="([^"]*)"/g)].map(match => [match[1], match[2]]));
  assert.equal(attributes.Version, expected.version);
  assert.equal(attributes.Publisher, expected.publisher);
  assert.equal(attributes.Id, expected.name);
  const bundles = {};
  for (const name of BUNDLES) {
    const packagedHash = hash(contents.get(`extension/dist/${name}`));
    assert.equal(packagedHash, hash(await readFile(join(root, "dist", name))), `Packaged bundle differs: ${name}`);
    bundles[name] = packagedHash;
  }
  return { version: expected.version, file: basename(file), bytes: bytes.length, sha256: hash(bytes), entries: ENTRIES.length, bundles };
}

function readSelectedEntries(bytes) {
  return new Promise((resolveRead, rejectRead) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true }, (error, zip) => {
      if (error) return rejectRead(error);
      const names = new Set();
      const contents = new Map();
      const fail = error => { zip.close(); rejectRead(error); };
      zip.on("error", fail);
      zip.on("entry", entry => {
        if (!ENTRIES.includes(entry.fileName) || names.has(entry.fileName)) return fail(new Error("Unexpected or duplicate VSIX entry"));
        names.add(entry.fileName);
        if (entry.uncompressedSize > 16 * 1024 * 1024) return fail(new Error("VSIX entry exceeds verification limit"));
        if (!selectedEntries.has(entry.fileName)) return zip.readEntry();
        zip.openReadStream(entry, (error, stream) => {
          if (error) return fail(error);
          const chunks = [];
          let size = 0;
          stream.on("error", fail);
          stream.on("data", chunk => {
            size += chunk.length;
            if (size > 16 * 1024 * 1024) stream.destroy(new Error("VSIX entry exceeds verification limit"));
            else chunks.push(chunk);
          });
          stream.on("end", () => { contents.set(entry.fileName, Buffer.concat(chunks)); zip.readEntry(); });
        });
      });
      zip.on("end", () => {
        try { assert.deepEqual([...names].sort(), [...ENTRIES].sort(), "VSIX entry inventory differs"); resolveRead(contents); }
        catch (error) { rejectRead(error); }
      });
      zip.readEntry();
    });
  });
}

async function main() {
  const root = process.cwd();
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const directory = resolve("tmp/verification-artifact");
  await mkdir(directory, { recursive: true });
  const file = join(directory, `cursor-setting-sync-${manifest.version}.vsix`);
  const { pack } = require("@vscode/vsce/out/package");
  // The preceding CI gates already tested these bundles; packageCommand reruns prepublish and rebuilds them.
  await pack({ cwd: root, packagePath: file, dependencies: false });
  const report = await verifyVsix(file, root);
  await writeFile(join(directory, "vsix-verification.json"), JSON.stringify(report, null, 2) + "\n");
  await writeFile(join(directory, "SHA256SUMS"), `${report.sha256}  ${basename(file)}\n`);
  process.stdout.write(JSON.stringify(report) + "\n");
}

module.exports = { verifyVsix };
if (require.main === module) main().catch(error => { process.stderr.write(String(error.stack ?? error) + "\n"); process.exitCode = 1; });
