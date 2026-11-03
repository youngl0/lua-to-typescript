import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { CLASS_CONTRACT } from "../class-contract.js";

const snapshot = fs.readFileSync(new URL("../../src/test/fixtures/cocos2dx-class.lua", import.meta.url));
const metadata = JSON.parse(fs.readFileSync(new URL("../../src/test/fixtures/cocos2dx-class.json", import.meta.url), "utf8"));
assert.equal(metadata.contract, CLASS_CONTRACT);
assert.equal(metadata.sourceSha256, "a4066bb99e7218e1c4adb0ae9da117e2d1b3171de8b2e1697c09f738c9cdf5ba");
assert.equal(createHash("sha256").update(snapshot).digest("hex"), metadata.snapshotSha256, "Original Lua class oracle snapshot changed");
export const CLASS_ORACLE = snapshot.toString("utf8");
