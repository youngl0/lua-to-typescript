import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

export const sha256 = (text: string | Buffer): string => createHash("sha256").update(text).digest("hex");
export interface Artifact { path: string; content: string; role: "code" | "runtime" | "report" }
interface Manifest {
  generator: "lua2ts-offline";
  schemaVersion: 1;
  sources: Record<string, string>;
  artifacts: Record<string, { hash: string; role: Artifact["role"]; owned: boolean; sources: Record<string, string> }>;
}
const key = (file: string): string => process.platform === "win32" ? path.resolve(file).toLowerCase() : path.resolve(file);

/** Reject links even in ancestors: lexical destination checks cannot protect aliased inputs. */
function safePath(file: string): void {
  let current = path.resolve(file);
  for (;;) {
    if (fs.existsSync(current) || (() => { try { fs.lstatSync(current); return true; } catch { return false; } })()) {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || stat.isFile() && stat.nlink > 1) throw new Error(`LUA2TS_OUTPUT_PROTECTED: linked path ${current}`);
      if (current !== path.resolve(file) && !stat.isDirectory()) throw new Error(`LUA2TS_OUTPUT_PROTECTED: non-directory ancestor ${current}`);
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

/** All semantic work precedes publication. Hash checks never trust a generated-file banner. */
export function publishArtifacts(manifestPath: string, artifacts: Artifact[], sources: Record<string, string>, inputFiles: string[]): void {
  const root = path.dirname(manifestPath);
  const inputKeys = new Set(inputFiles.flatMap(file => [key(file), key(fs.realpathSync(file))]));
  const paths = new Set<string>();
  for (const file of [...artifacts.map(item => item.path), manifestPath, `${manifestPath}.lock`]) {
    safePath(file);
    if (inputKeys.has(key(file)) || /\.lua$/i.test(file)) throw new Error(`LUA2TS_OUTPUT_PROTECTED: input/source destination ${file}`);
    if (paths.has(key(file))) throw new Error(`LUA2TS_OUTPUT_PROTECTED: destination collision ${file}`);
    paths.add(key(file));
    if (fs.existsSync(file) && !fs.statSync(file).isFile()) throw new Error(`LUA2TS_OUTPUT_PROTECTED: destination is not a regular file ${file}`);
  }
  for (const file of paths) {
    let parent = path.dirname(file);
    while (parent !== path.dirname(parent)) {
      if (paths.has(parent)) throw new Error(`LUA2TS_OUTPUT_PROTECTED: file/directory destination collision ${parent}`);
      parent = path.dirname(parent);
    }
  }
  let previous: Manifest | undefined;
  const manifestBytes = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath) : undefined;
  if (manifestBytes) {
    try {
      previous = JSON.parse(manifestBytes.toString("utf8"));
      if (previous?.generator !== "lua2ts-offline" || previous.schemaVersion !== 1 || !previous.artifacts || !previous.sources || typeof previous.artifacts !== "object" || Array.isArray(previous.artifacts)) throw new Error("schema");
      for (const [relative, entry] of Object.entries(previous.artifacts)) {
        if (!path.isAbsolute(relative) || !entry || !/^[a-f0-9]{64}$/.test(entry.hash) || typeof entry.owned !== "boolean" || !["code", "runtime", "report"].includes(entry.role)) throw new Error("entry");
      }
    } catch { throw new Error(`LUA2TS_OUTPUT_PROTECTED: invalid/unowned manifest ${manifestPath}`); }
  }
  const manifest: Manifest = { generator: "lua2ts-offline", schemaVersion: 1, sources, artifacts: { ...previous?.artifacts } };
  const changes: Array<{ path: string; content: string; before?: Buffer; temporary?: string }> = [];
  const snapshots = new Map<string, Buffer | undefined>();
  for (const artifact of artifacts) {
    const relative = key(artifact.path).replaceAll("\\", "/");
    const before = fs.existsSync(artifact.path) ? fs.readFileSync(artifact.path) : undefined;
    snapshots.set(artifact.path, before);
    const entry = previous?.artifacts[relative];
    let owned = before === undefined ? true : entry?.owned ?? false;
    if (before && !(entry?.owned && sha256(before) === entry.hash)) {
      // A runtime already shared by another single-file conversion may be reused, never changed.
      if (artifact.role !== "runtime" || !before.equals(Buffer.from(artifact.content))) throw new Error(`LUA2TS_OUTPUT_PROTECTED: unowned or modified file ${artifact.path}`);
      owned = false;
    }
    manifest.artifacts[relative] = { hash: sha256(artifact.content), role: artifact.role, owned, sources };
    if (!before?.equals(Buffer.from(artifact.content))) changes.push({ path: artifact.path, content: artifact.content, before });
  }
  const content = `${JSON.stringify(manifest, null, 2)}\n`;
  if (!manifestBytes?.equals(Buffer.from(content))) changes.push({ path: manifestPath, content, before: manifestBytes });
  if (!changes.length) return;
  fs.mkdirSync(root, { recursive: true });
  const lock = `${manifestPath}.lock`;
  const descriptor = fs.openSync(lock, "wx");
  const committed: typeof changes = [];
  try {
    // Guard against a second publisher changing the manifest since preflight.
    const current = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath) : undefined;
    if (manifestBytes ? !current?.equals(manifestBytes) : current !== undefined) throw new Error("LUA2TS_OUTPUT_PROTECTED: manifest changed during publication");
    for (const change of changes) {
      safePath(change.path);
      fs.mkdirSync(path.dirname(change.path), { recursive: true });
      change.temporary = path.join(path.dirname(change.path), `.${path.basename(change.path)}.${randomUUID()}.tmp`);
      fs.writeFileSync(change.temporary, change.content, { encoding: "utf8", flag: "wx" });
    }
    // Recheck all artifacts, including unchanged/shared runtime files.
    for (const artifact of artifacts) {
      safePath(artifact.path);
      const expected = snapshots.get(artifact.path);
      const actual = fs.existsSync(artifact.path) ? fs.readFileSync(artifact.path) : undefined;
      if (expected ? !actual?.equals(expected) : actual !== undefined) throw new Error(`LUA2TS_OUTPUT_PROTECTED: artifact changed during publication ${artifact.path}`);
    }
    for (const file of inputFiles) if (sources[file] && sha256(fs.readFileSync(file)) !== sources[file]) throw new Error(`Source changed during publication: ${file}`);
    for (const change of changes) {
      const currentBytes = fs.existsSync(change.path) ? fs.readFileSync(change.path) : undefined;
      if (change.before ? !currentBytes?.equals(change.before) : currentBytes !== undefined) throw new Error(`LUA2TS_OUTPUT_PROTECTED: destination changed during publication ${change.path}`);
    }
    for (const change of changes) {
      fs.renameSync(change.temporary!, change.path);
      committed.push(change);
    }
  } catch (error) {
    for (const change of committed.reverse()) {
      if (fs.existsSync(change.path) && sha256(fs.readFileSync(change.path)) === sha256(change.content)) {
        if (change.before) fs.writeFileSync(change.path, change.before);
        else fs.unlinkSync(change.path);
      }
    }
    throw error;
  } finally {
    for (const change of changes) if (change.temporary && fs.existsSync(change.temporary)) fs.unlinkSync(change.temporary);
    fs.closeSync(descriptor);
    fs.unlinkSync(lock);
  }
}
