import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const result = spawnSync(process.execPath, ["--test", "--test-isolation=none", fileURLToPath(new URL("./differential.test.js", import.meta.url))], {
  env: { ...process.env, LUA_EXECUTABLE: process.env.LUAJIT_EXECUTABLE ?? "luajit" }, stdio: "inherit", windowsHide: true, shell: false,
});
if (result.error) console.error(`LUA_ORACLE_FAILED: ${result.error.message}`);
process.exitCode = result.status ?? 1;
