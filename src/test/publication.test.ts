import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { publishArtifacts } from "../publication.js";

test("publication rolls back completed renames after a later I/O failure", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lua2ts-publish-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const manifest = path.join(root, "manifest.json");
  const a = path.join(root, "a.ts"), b = path.join(root, "b.ts");
  publishArtifacts(manifest, [{ path: a, role: "code", content: "old a" }, { path: b, role: "code", content: "old b" }], {}, []);
  const originalManifest = fs.readFileSync(manifest);
  const rename = fs.renameSync;
  let calls = 0;
  fs.renameSync = ((...args: Parameters<typeof fs.renameSync>) => { if (++calls === 2) throw new Error("injected disk failure"); return rename(...args); }) as typeof fs.renameSync;
  try {
    assert.throws(() => publishArtifacts(manifest, [{ path: a, role: "code", content: "new a" }, { path: b, role: "code", content: "new b" }], {}, []), /injected disk failure/);
  } finally { fs.renameSync = rename; }
  assert.equal(fs.readFileSync(a, "utf8"), "old a");
  assert.equal(fs.readFileSync(b, "utf8"), "old b");
  assert.deepEqual(fs.readFileSync(manifest), originalManifest);
  assert.deepEqual(fs.readdirSync(root).sort(), ["a.ts", "b.ts", "manifest.json"]);
});
