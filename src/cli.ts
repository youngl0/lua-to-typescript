#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import ts from "typescript";
import { convertLua } from "./converter.js";
import { RUNTIME_FILE_NAME, RUNTIME_SOURCE } from "./runtime-source.js";
import type { ConversionMode, Diagnostic, MigrationProfile } from "./types.js";
import { validateMigrationProfile } from "./migration.js";
import { runAnalysis } from "./analysis-cli.js";
import { runQuery } from "./query-cli.js";
import { publishArtifacts, sha256, type Artifact } from "./publication.js";
import { CLASS_CONTRACT, type ClassContract } from "./class-contract.js";

interface CliOptions {
  input?: string;
  output?: string;
  mode: ConversionMode;
  emitRuntime: boolean;
  report?: string;
  help: boolean;
  classContract?: ClassContract;
  migrationProfile?: string;
}

function usage(): string {
  return `lua2ts-offline

Usage:
  lua2ts <file.lua> [-o file.ts] [--mode syntax|compatible|migration]
  lua2ts <directory> [-o output-directory] [--mode syntax|compatible|migration]
  lua2ts analyze <directory> [--db file.json] [--rebuild]
  lua2ts query <file.lua> [--db file.json] [--transitive] [--json]

Defaults:
  File:      <input>.ts (beside the input file)
  Directory: <input>ts  (beside the input directory; preserves subdirectories)

Options:
  -o, --output <path>       Output file or directory
  --mode <mode>             syntax, compatible or migration (default: compatible)
  --migration-profile <json> ES2015 migration draft imports, table kinds and types
  --no-runtime              Do not emit lua-runtime.ts in compatible mode
  --class-contract <id>      Explicit class contract: ${CLASS_CONTRACT}
  --report <path>           Write a JSON conversion report
  -h, --help                Show this help

Use lua2ts analyze --help for global-variable and dependency analysis options.
Use lua2ts query --help to query an existing database without parsing Lua.
`;
}

function parseArguments(argv: string[]): CliOptions {
  const options: CliOptions = { mode: "compatible", emitRuntime: true, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "-h" || argument === "--help") options.help = true;
    else if (argument === "-o" || argument === "--output") options.output = value(argument);
    else if (argument === "--mode") {
      const mode = value(argument);
      if (mode !== "syntax" && mode !== "compatible" && mode !== "migration") throw new Error(`Unknown mode: ${mode}`);
      options.mode = mode;
    } else if (argument === "--no-runtime") options.emitRuntime = false;
    else if (argument === "--class-contract") {
      const contract = value(argument);
      if (contract !== CLASS_CONTRACT) throw new Error(`Unknown class contract: ${contract}`);
      options.classContract = contract;
    }
    else if (argument === "--migration-profile") options.migrationProfile = value(argument);
    else if (argument === "--report") options.report = value(argument);
    else if (argument.startsWith("-")) throw new Error(`Unknown option: ${argument}`);
    else if (!options.input) options.input = argument;
    else throw new Error(`Unexpected argument: ${argument}`);
    function value(option: string): string {
      const next = argv[++index];
      if (!next || next.startsWith("-")) throw new Error(`Missing value for ${option}`);
      return next;
    }
  }
  if (options.migrationProfile && options.mode !== "migration") throw new Error("--migration-profile requires --mode migration");
  if (options.mode === "migration" && options.classContract) throw new Error("--class-contract applies to compatible mode, not migration drafts");
  return options;
}

function collectLuaFiles(root: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    if ([".git", ".svn", "node_modules"].includes(entry.name)) continue;
    const absolute = path.join(root, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Linked input is unsupported: ${absolute}`);
    if (entry.isDirectory()) files.push(...collectLuaFiles(absolute));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith(".lua")) files.push(absolute);
  }
  return files;
}

function syntaxDiagnostics(code: string, fileName: string, mode: ConversionMode): Diagnostic[] {
  const result = ts.transpileModule(code, {
    compilerOptions: { target: mode === "migration" ? ts.ScriptTarget.ES2015 : ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    fileName,
    reportDiagnostics: true,
  });
  return (result.diagnostics ?? []).map((diagnostic) => {
    const position = diagnostic.file && diagnostic.start != null
      ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start)
      : undefined;
    return {
      severity: "error" as const,
      code: `TS${diagnostic.code}`,
      message: ts.flattenDiagnosticMessageText(diagnostic.messageText, " "),
      line: position ? position.line + 1 : undefined,
      column: position ? position.character + 1 : undefined,
      sourceName: fileName,
      sourceKind: "typescript" as const,
    };
  });
}

function outputFor(input: string, inputRoot: string, outputRoot: string, directoryMode: boolean): string {
  if (!directoryMode) return outputRoot;
  const relative = `${path.relative(inputRoot, input)}.ts`;
  return path.join(outputRoot, relative);
}

function main(): number {
  let options: CliOptions;
  try {
    options = parseArguments(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(usage());
    return 2;
  }

  if (options.help || !options.input) {
    console.log(usage());
    return options.help ? 0 : 2;
  }

  const input = path.resolve(options.input);
  if (!fs.existsSync(input)) {
    console.error(`Input does not exist: ${input}`);
    return 2;
  }

  const directoryMode = fs.statSync(input).isDirectory();
  const files = directoryMode ? collectLuaFiles(input) : [input];
  const outputRoot = path.resolve(options.output ?? `${input}${directoryMode ? "ts" : ".ts"}`);
  if (directoryMode) {
    const relative = path.relative(input, outputRoot);
    if (!relative || !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative)) throw new Error("LUA2TS_OUTPUT_PROTECTED: output directory must be outside the input tree");
  }
  const report: Array<Record<string, unknown>> = [];
  let migrationProfile: MigrationProfile | undefined;
  const protectedInputs = [...files];
  let profilePath: string | undefined;
  let profileHash: string | undefined;
  if (options.migrationProfile) {
    profilePath = path.resolve(options.migrationProfile);
    const profileSource = fs.readFileSync(profilePath, "utf8");
    const value: unknown = JSON.parse(profileSource.replace(/^\uFEFF/, ""));
    validateMigrationProfile(value);
    migrationProfile = value;
    profileHash = sha256(profileSource);
    protectedInputs.push(profilePath);
  }
  let hasErrors = false;
  const runtimeDirectories = new Set<string>();
  const artifacts: Artifact[] = [];
  const sources: Record<string, string> = {};
  if (profilePath && profileHash) sources[profilePath] = profileHash;

  for (const file of files) {
    const output = outputFor(file, input, outputRoot, directoryMode);
    try {
      const source = fs.readFileSync(file, "utf8");
      sources[file] = sha256(source);
      const result = convertLua(source, {
        mode: options.mode,
        classContract: options.classContract,
        migrationProfile,
        sourceName: (directoryMode ? path.relative(input, file) : path.basename(file)).replaceAll("\\", "/"),
        runtimeImport: "./lua-runtime.js",
      });
      const parserDiagnostics = result.blocked ? [] : syntaxDiagnostics(result.code, output, options.mode);
      const diagnostics = [...result.diagnostics, ...parserDiagnostics];
      hasErrors ||= diagnostics.some((item) => item.severity === "error");
      const blocked = result.blocked || diagnostics.some(item => item.severity === "error");
      if (!blocked) {
        artifacts.push({ path: output, content: result.code, role: "code" });
        if (options.mode === "compatible" && options.emitRuntime) runtimeDirectories.add(path.dirname(output));
      }
      report.push({ input: file, sourceHash: sources[file], output, mode: options.mode, draft: options.mode === "migration", migrationProfile, classContract: options.classContract, blocked, diagnostics, stats: result.stats });
      const warningCount = diagnostics.filter((item) => item.severity === "warning").length;
      const errorCount = diagnostics.filter((item) => item.severity === "error").length;
      console.log(`${blocked ? "Blocked" : "Validated"} ${file} (${errorCount} errors, ${warningCount} warnings)`);
      for (const diagnostic of diagnostics) {
        const location = diagnostic.line ? `:${diagnostic.line}${diagnostic.column ? `:${diagnostic.column}` : ""}` : "";
        console.log(`  ${diagnostic.severity.toUpperCase()} ${diagnostic.code}${location} ${diagnostic.message}`);
      }
    } catch (error) {
      hasErrors = true;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`${file}: ${message}`);
      report.push({ input: file, output, mode: options.mode, failed: true, message });
    }
  }

  for (const file of protectedInputs) if (sources[file] && sha256(fs.readFileSync(file)) !== sources[file]) throw new Error(`Source changed during conversion: ${file}`);
  for (const directory of runtimeDirectories) artifacts.push({ path: path.join(directory, RUNTIME_FILE_NAME), content: RUNTIME_SOURCE, role: "runtime" });
  const reportPath = options.report ? path.resolve(options.report) : undefined;
  const manifestPath = directoryMode ? path.join(outputRoot, ".lua2ts-manifest.json") : `${outputRoot}.lua2ts-manifest.json`;
  const normalize = (file: string): string => process.platform === "win32" ? path.resolve(file).toLowerCase() : path.resolve(file);
  const reserved = [manifestPath, `${manifestPath}.lock`, ...files.flatMap(file => {
    const output = outputFor(file, input, outputRoot, directoryMode);
    return [output, path.join(path.dirname(output), RUNTIME_FILE_NAME)];
  })];
  if (reportPath && reserved.some(file => normalize(file) === normalize(reportPath))) throw new Error("LUA2TS_OUTPUT_PROTECTED: report collides with a conversion artifact");
  const reportArtifact: Artifact | undefined = reportPath ? { path: reportPath, content: `${JSON.stringify({ published: !hasErrors, files: report }, null, 2)}\n`, role: "report" } : undefined;
  if (hasErrors) {
    if (reportArtifact) publishArtifacts(manifestPath, [reportArtifact], sources, protectedInputs);
    console.error("Conversion blocked; no TypeScript/runtime artifacts published.");
    return 1;
  }
  if (reportArtifact) artifacts.push(reportArtifact);
  publishArtifacts(manifestPath, artifacts, sources, protectedInputs);
  if (directoryMode && !files.length) fs.mkdirSync(outputRoot, { recursive: true });
  console.log(`Published ${files.length} Lua file(s).`);
  return 0;
}

try {
  process.exitCode = process.argv[2] === "analyze" ? runAnalysis(process.argv.slice(3))
    : process.argv[2] === "query" ? runQuery(process.argv.slice(3)) : main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
}
