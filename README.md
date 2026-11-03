# lua2ts-offline

Deterministic, offline Lua 5.1 to TypeScript transpiler. Conversion does not call an AI service.

This repository contains the standalone converter, Lua analyzer, dependency query APIs, and their tests and usage documentation. Agent orchestration and project-specific cocos2d-x-to-Creator migration designs are maintained separately from this tool.

## Install and build

```powershell
npm install
npm run build
```

## Usage

```powershell
node dist/cli.js input.lua
node dist/cli.js ./lua-source
```

Only an input path is required. Successful output stays beside the input:

- File: `D:/scripts/input.lua` → `D:/scripts/input.lua.ts`.
- Directory: `D:/scripts/lua-source` → `D:/scripts/lua-sourcets`.
- Nested files keep their relative paths: `lua-source/sub/view.lua` → `lua-sourcets/sub/view.lua.ts`.
- Empty input directories also create an output directory and ownership manifest.

Relative paths are resolved from the current working directory. Absolute paths and directory paths with a trailing separator are also supported. The default mode is `compatible`.

For readable business classes following the inspected manual migration style,
use `--mode migration --migration-profile rules.json`. This separate mode emits
**ES2015 migration drafts with TypeScript types**, ordinary classes, `this`,
explicit imports and configured records/arrays/Maps, without `lua-runtime.ts`.
The emitted source is checked for newer syntax/APIs. See
[migration rules and configuration](docs/migration-mode.md). Draft publication
does not certify Lua equivalence or Creator integration; unresolved contracts
block the batch. Existing output ownership and manual-edit protection still apply.

Generated `.ts` files use JavaScript-style code: `let`/`const`, functions and
arrows, ordinary objects, destructuring and standard ES module imports/exports.
Keep only the type annotations needed for strict checking and Lua's dynamic
slots/parameters; let TypeScript infer runtime results where possible. The
converter does not generate interfaces, enums, namespaces, decorators or type
assertions in publishable modules. Runtime protocol types live in the separate
pure-language runtime. Strict checking and semantic validation remain required;
this style does not replace Lua semantics with JavaScript behavior.

Optional output paths, modes, and reports:

```powershell
node dist/cli.js input.lua -o output.ts --mode syntax
node dist/cli.js ./lua-source -o ./typescript-output --report ./conversion-report.json
node dist/cli.js input.lua --class-contract cocos2dx-functions-a4066bb9
```

Conversion now fails closed. `ConvertResult.blocked` is true and `code` is empty
when parsing or semantic validation fails. Diagnostics include the Lua source name
and 1-based line/column; generated TypeScript parser diagnostics identify their
separate TypeScript source. Parse failures return structured diagnostics rather
than throwing. Callers must check `blocked` before consuming output.

The current publishable `compatible` subset includes lexical locals/closures,
expression-list assignment, direct local calls, zero/multiple returns, function
varargs, truthiness/short circuit, verified literal arithmetic/ASCII comparisons,
control flow, literal numeric loops, and the restricted table/method/builtin forms below.
This is a corpus-tested subset, not a proof for arbitrary Lua programs.

Unknown table bases, unresolved dispatch, general metatables, unselected class contracts, shared
global environments, require/module caches, generic iterators, byte strings and
unverified operators remain blocked. Global `class` calls require explicit contract
selection. `syntax` mode is always blocked because it is a semantic preview.

The optional [inspected class contract](docs/class-contract.md) supports verified
pure-table multiple inheritance and function-parent factories. It is pinned to
the original functions.lua hash and checked against an original-source Lua oracle.
All parent expressions/results are preserved, including nil registration barriers,
last-factory selection, and factory-before-ctor execution. Native classes/userdata,
metadata mutation and unresolved/recursive dispatch remain blocked. No Agent
configuration or external Creator project is needed to select the converter option.
Class call analysis distinguishes receiver identities and ancestry: explicit
same-name `super.ctor` calls and constructors/factories creating another proven
class no longer merge every class's ctor into a false recursive cycle. Unknown
parent identities, actual cycles and unresolved dispatch still block publication.

Binding resolution distinguishes every local declaration, parameter and loop slot.
All initializer expressions see the preceding bindings; `local function f` binds
`f` before its body is resolved, whereas `local f = function ...` resolves the
initializer before introducing the new `f`. Block locals and parameters may shadow
other locals or builtins. Builtin/class rewrites apply only to unresolved global
names. Repeated names, TypeScript keywords and generated helpers receive distinct
deterministic emitted names; property names are not renamed. Locals use mutable
`let` bindings, preserving captured slots and per-iteration initialization.
Numeric loop control is separate from the mutable user-visible variable.
`repeat` body locals remain visible in the `until` condition.

Direct calls to known local function initializers/declarations are supported when
their bindings are never reassigned and their call graph has no recursive cycle.
They may return zero, one or multiple values and accept varargs. Calls through
general local aliases and reassigned targets remain blocked. Known function
parameters and local results of unchanged direct function factories can be called
when every possible origin is a generated function and the call graph is acyclic.
Recursive calls remain blocked because proper Lua tail-call/stack behavior has not
been implemented. Local functions shadowing builtin names use the same protocol.
Assignments to local function variables and named function definitions targeting
existing locals preserve their slots; invoking such reassigned targets still
requires a future call/result analysis. Class methods require the explicit class
contract and the receiver/dispatch proofs described in its contract document.

On proven generated plain tables, `function t:m(...)` creates an ordinary field
function with a hidden first `self` parameter. `function t.m(...)`, constructor
function fields and assigned function fields use exactly their explicit parameter
lists. There is no JS `this` binding or prototype dispatch in publishable methods.
`self` is a mutable lexical slot: explicit parameters, block locals and loop locals
can shadow it, and nested functions capture the corresponding slot. An explicit
parameter named `self` in a colon definition shadows the hidden receiver parameter.

Colon calls evaluate their receiver once, fetch the method, then evaluate explicit
arguments and prepend the saved receiver as one argument. Dot calls and calls via
literal identifier-string keys such as `t["m"](...)` pass only explicit arguments.
Neither style binds a function to the table where it was defined. Field replacement,
deletion or receiver-variable rebinding during argument evaluation cannot change
the saved callee/receiver. Varargs, zero/multiple returns and parentheses use the
same result-adjustment protocol as direct local calls. Missing/nonfunction fields
raise the verified Lua field/method error after argument evaluation.

Method admission conservatively collects possible field function origins across
all tables and all writes in the chunk, including aliases and computed field
writes. It checks method/direct-call graph cycles together. Fields can be replaced
when their possible callable origins are known and nonrecursive. Unknown origins,
computed call keys, calls through extracted local aliases, unknown callable parameters
and unresolved function factories remain blocked. Sharing a field name across unrelated
tables can conservatively block an otherwise safe program; this is not a general
points-to or control-flow analysis.

Table access through a method parameter/implicit receiver requires its type to be
proven from all possible known call arguments and later assignments. Colon syntax
alone does not prove that `self` is a table: a dot call may supply a scalar or omit
the argument. Unknown/mixed receiver types and uncalled methods whose body needs
an unproven table receiver remain blocked. These call-derived parameter facts are
limited to known field functions and statically resolved callbacks/factories;
ordinary unknown parameter-call behavior is not enabled.

Scalar contexts take one value (zero results become nil). In arguments, assignments
and returns, only the final unparenthesized call/vararg expands; other expressions
contribute one value. Parenthesized calls/varargs always contract to one value.
`return`, fallthrough, and empty varargs retain zero-result identity rather than
becoming a single nil. Nil positions and trailing nils retain their counts.
The converter recovers parentheses from lexer tokens without rewriting source or
changing Lua ranges/diagnostic locations; call-argument delimiters are excluded.

Chunk-level zero/multiple returns are supported. A generated default export may be
a `LuaMultiple` runtime value: use `luaIsMultiple(value)` and `value.values` when
inspecting it externally, or `luaFirst` to request one value. Ordinary scalar
exports retain their existing shape. Conditional/nested chunk returns and chunk
environment varargs remain blocked until module execution is implemented.

Evaluation tests use Lua 5.1.5 as the current reference. Callees/arguments and RHS
lists evaluate once in order; excess RHS expressions still run. Assignment writes
occur right to left. Indexed destinations preserve Lua 5.1's distinction between
local-register references, eagerly loaded upvalues/computed addresses, and snapshots
at later conflicting local LHS targets. Indexed reads, constructor keys and equality
comparisons also retain local-register reads after a later callback, while
upvalues/computed operands are captured earlier. LuaJIT must pass its own lane before this
implementation can claim equivalent behavior there.

Plain generated tables support list fields, named fields and trailing call/vararg
expansion. Only the final list field expands, and keyed values always contract.
Storage keeps number, string, boolean, generated-table and function keys distinct,
without JavaScript property coercion. Keys can be computed or supplied by function
parameters. Numeric-looking strings (`"1"`) remain separate from numbers, signed
zeros share a numeric entry, and infinite numeric keys are supported. Nil/NaN reads
return nil; nil/NaN writes raise the Lua error, including constructor writes and
nil-valued assignments. Strings remain limited by the separate ASCII/escape guard.
Foreign host objects, symbols and userdata are outside the supported runtime domain.

Both `t.name` and `t["name"]` use the same runtime accessors. Bases must still be
proven generated plain tables from initializers/assignments or known local return
expressions. Prototype names such as `__proto__`, `constructor` and `toString` are
ordinary entries. Aliases share mutations; tables/functions used as keys retain
reference identity. Fresh tables/closures are distinct even with identical contents,
and self/cyclic table references do not copy or stringify keys. Assigning nil
deletes only the selected typed key.

Constructor field callbacks evaluate fields once in source order and stop at the
first error; later keyed fields and an expanding tail do not execute after an
invalid key. Constructors mixing list fields and possibly numeric explicit keys
remain blocked because Lua's list-write batching can change collision results.
Proven string, boolean, table and function keys may coexist with list fields.
Nil keys may also coexist, but always raise an error before returning a table.

Unknown/nested table bases (for example `t.child.name` without a proof of the child's
type), unresolved method calls/receivers, metatables, `pairs`/`ipairs`/`next`,
raw table builtins and `#` remain blocked. This does not claim a general Lua table
implementation or Lua iteration order. For external JavaScript consumers, use
`luaGet(table, key)`/`luaSet(table, key, value)`. Native JS property access on the
inspection facade cannot distinguish numeric and string properties, and does not
represent the supported key/identity contract.

`type` supports argument-list adjustment, including the zero-argument error;
`tostring` remains restricted to verified literal forms. `select` accepts a literal
`"#"` or signed 32-bit integer index, preserves nil counts, returns zero values past
the end, and reports index-zero/negative-underflow errors. `unpack` requires a proven
plain table and explicit literal signed 32-bit start/end bounds, with at most 1000
result slots. Boundary/range arithmetic that could overflow a Lua 5.1 integer is
blocked. Default bounds (which depend on table length) remain blocked.

Diagnostic tools can explicitly request `{ includeBlockedPreview: true }` from
`convertLua`; only then is `previewCode` returned for blocked input. It must never
be published or treated as passing conversion. There is no CLI bypass. Legacy
emitter tests request previews explicitly; differential tests distinguish supported
equivalence from known incompatibilities that must stay blocked.

The CLI validates the entire batch before writing TS/runtime artifacts. Any
semantic/parser failure exits 1 without publishing any TS/runtime from that batch.
An explicitly requested JSON report may still be written with `published: false`.
Previous successful artifacts remain in place on failed reruns; consumers must
honor the exit status/report rather than infer success from file existence.

Successful publication writes `<output-file>.lua2ts-manifest.json`, or
`<output-directory>/.lua2ts-manifest.json` in directory mode. Manifests record
SHA-256 content hashes, source hashes per artifact, role and ownership. Existing
files can be updated only when the manifest owns them and their bytes still match
the recorded hash. Generated-file banners do not grant ownership; existing outputs
from older versions need a new output destination. An identical runtime shared by
another conversion can be reused read-only without claiming ownership.

Input aliases, `.lua` destinations, linked output paths (including ancestor
junctions), hardlinks, destination collisions and output directories inside the
input tree are rejected. Reports and manifests receive the same protection.
Protection/I/O failures exit 2. There is no force-overwrite flag. Unchanged files
are not rewritten. Publication stages sibling temporary files, uses a manifest
lock, rechecks hashes before replacement, and rolls back completed replacements
on ordinary I/O failure. This is not a crash-safe multi-file transaction and does
not guarantee safety against a simultaneous external editor changing paths after
the final checks. A leftover lock after a crash requires manual inspection.

## Differential tests

```powershell
$env:LUA_EXECUTABLE = 'C:/lua-5.1.5_Win64_bin/lua.exe'
npm test
npm run test:differential

# Separate required LuaJIT lane; fails if LuaJIT is unavailable.
$env:LUAJIT_EXECUTABLE = 'C:/path/to/luajit.exe'
npm run test:differential:luajit
```

The default required oracle is `LUA_EXECUTABLE` or `lua`; it must identify as Lua
5.1 or LuaJIT 2.x. The separate LuaJIT command uses `LUAJIT_EXECUTABLE` or `luajit`.
Neither lane skips missing interpreters, startup failures, nonzero exits, timeouts
or malformed oracle output. Interpreter availability is checked before cases are
registered. No engine/framework dependencies or interpreter downloads are needed.

For runs that remove input files, old artifacts are retained rather than deleted;
use the current report's file list to select outputs. Failed runs also leave earlier
successful files in place. Manifests track ownership, not a clean output tree.

Original Lua executes in a separate process over UTF-8 stdin; generated TS and the
runtime execute in a fresh VM. A private observation protocol compares result
counts (including nil slots), scalar types/values, string bytes, reference alias
identity, print event order and captured errors. Numeric values compare as doubles;
NaN/Infinity spellings are normalized. Table contents must be observed explicitly
through scalar expressions; opaque reference tokens do not compare table shapes.
The corpus checks explicit user errors, nil/NaN table-key errors, plain-table
field/method call errors and supported `type`/`select` argument
errors, without claiming that all Lua/JS messages or stack traces are equivalent.
Process/VM timeouts bound execution. Publishable fixtures and the runtime also
pass strict TypeScript checking in memory.

Known regressions assert the original Lua result, a structured conversion blocker
and empty normal output. Most previews must still differ. Dynamic concatenation
in the original mixed-key example and two local-class shadowing fixtures explicitly
assert equivalent previews but retain independent operator blockers; partial
fixes do not authorize those features.
Fully verified fixes promote their fixtures into the passing equivalence corpus
and remove only the corresponding blockers. These are not skipped/expected-failure
tests. Promoted cases include block scope, declaration timing, builtin shadowing,
argument expansion, parenthesized result contraction, assignment addresses,
table-tail expansion, prototype leakage, ordinary colon methods and self shadowing.
The mixed-key example now passes
when observing its two fields directly; its original dynamic concatenation remains
blocked independently. Table cases also check typed keys, aliases/cycles, function
identity, member access, nil deletion, fault timing and callback/register behavior.
Method cases check colon/dot definitions and calls, self scope/rebinding, receiver
evaluation, callee capture, field replacement, varargs/results and argument-error
ordering. Recursive dispatch and unresolved receiver/target proofs retain explicit
blockers. Class contract cases cover ordered inheritance, false fallback, live
parent fields, factory selection/timing, construction, metadata identity, nil
barriers, multi-return parent expansion, same-name super ctor chains, creation of
other classes, instance-owned ctor fields, callback receiver/argument separation,
live ctor replacement and callee capture before argument effects. CLI tests cover
successful dispatch regeneration and preservation of previous output/runtime on
recursive or unknown dispatch, together with manual-edit protection. Diagnostic class previews remain
unpublishable and no longer discard extra parent arguments.

The converter's parser is fixed to the Lua 5.1 grammar. Lua 5.2/5.3-only syntax such as `goto`, labels, integer division, and native bitwise operators is rejected during conversion parsing. Directory analysis has the separate compatibility policy below.

Lua 5.1 environment functions (`setfenv`, `getfenv`, `module`, `loadstring`), generic
iterators, native userdata and framework-specific loading are blockers.
`unpack`/`select` support only the verified forms documented above.

## Analyze a Lua directory

```powershell
node dist/cli.js analyze D:/scripts
```

This recursively analyzes Lua 5.1 source files and writes `D:/scripts/lua-analysis.json`. It parses source only and does not execute Lua. `.git`, `.svn`, `node_modules`, and symbolic links are skipped.

Analysis first tries Lua 5.1. If that fails, it tries LuaJIT and then Lua 5.2 against the original source, accepting the first successful parse. This supports legacy `break;`, multiline long-string chained calls such as `load[[...]]()`, and LuaJIT `LL`/`ULL` numeric suffixes. Source text, comments, line/column positions, and hash inputs are preserved. Embedded code in strings is never executed or treated as the containing file's globals. If every mode fails, the original Lua 5.1 error remains a parse error; no partial file index is retained.

Each successfully analyzed file records `parseMode` (`5.1`, `LuaJIT`, or `5.2`). Fallbacks add an informational `LUA_ANALYSIS_COMPATIBILITY_MODE` diagnostic, not a warning/error. This describes the analysis dialect only; it does not claim the converter supports that dialect. Analyzer v2 invalidates older cached records automatically, while retaining annotations and configuration. Existing database schema version 1 remains readable; older records may lack `parseMode` until updated.

In an interactive terminal, analysis displays a live progress bar on stderr with the processed/total file count, percentage, parsed/reused counts, and current file. Scanning, dependency resolution, index building, database writing, and completion have separate stage messages. The percentage describes file processing; completion is shown only after database persistence succeeds. Updates are throttled to avoid slowing large analyses.

Use `--no-progress` to hide progress. Redirected/non-interactive stderr is quiet by default; use `--progress` to enable plain progress lines in logs. Analysis summaries and diagnostics continue to use stdout.

```powershell
node dist/cli.js analyze D:/scripts --no-progress
node dist/cli.js analyze D:/scripts --progress
```

The library API also supports `analyzeDirectory(directory, { onProgress(event) { /* ... */ } })`. Events include `stage`, `completed`, `total`, `parsed`, `reused`, and an optional root-relative `file`. During scanning, `total` is the discovered count so far; file totals become final at the `files` stage. No callback/terminal output is enabled by default for library callers, and progress does not affect the saved database.

Run the same command again after editing sources. The analyzer hashes every file, reuses unchanged file records, reparses changed/new files, removes deleted records, and rebuilds all indexes and dependency links. This also resolves previously missing modules when files are added, even if their consumers have not changed. Output uses stable ordering and relative paths, and an unchanged database is not rewritten. Database replacement uses a temporary file followed by an atomic rename.

```powershell
# Choose a database location or force a full reparse
node dist/cli.js analyze D:/scripts --db D:/analysis/project.json
node dist/cli.js analyze D:/scripts --rebuild

# Recognize project-specific global loaders and module search paths
node dist/cli.js analyze D:/scripts --loader import --loader utils.import --module-path "?.lua" --module-path "lib/?.lua" --module-path "?/init.lua"
```

Custom loaders use `require`-style resolution. Loader names and ordered search templates are saved in `config` and reused on subsequent runs. Supplied `--loader` values replace the previous custom loader list; the three built-in loaders always remain enabled. Supplied `--module-path` values replace the previous template list. Changes to configuration, including manual edits to `config`, invalidate cached analyses. `--rebuild` preserves the saved configuration and annotations.

### What is indexed

- **Global variables:** bare global assignments/functions, reads, and writes through `_G.name`, `_G["name"]`, `rawget(_G, "name")`, and `rawset(_G, "name", value)`. Local declarations, parameters, loop variables, lexical shadowing, and implicit method `self` are excluded. Global-table field mutations such as `Global.member = ...` are recorded as `member-write`, rather than definitions of a new global. Every occurrence has a 1-based line and column.
- **Explicit dependencies:** global `require`, `dofile`, `loadfile`, configured custom loaders, and `pcall(require, "module")`. String literals, Lua long strings, and concatenations of string literals are resolved. `require("a.b")` searches `a/b.lua` and `a/b/init.lua` by default, in that order. `dofile`/`loadfile` paths are resolved against the analyzed root, which is treated as the runtime working directory. Targets outside the scanned tree remain external/unresolved.
- **Potential global dependencies:** a file reading or mutating a global table is linked to every other file assigning that global. These edges are candidates, not proof of runtime load order; assignments in functions/branches and multiple providers are all retained. Reverse dependencies are indexed too.

### Database format and maintenance

The database is readable JSON with exported TypeScript interfaces in `src/analysis-types.ts`:

| Field | Contents |
| --- | --- |
| `schemaVersion`, `analyzerVersion`, `analysisKey` | Format version and cache/configuration fingerprint |
| `root` | Source directory relative to the database file |
| `config` | Recognized loaders and ordered module search templates |
| `files` | Relative file paths mapped to SHA-256 hashes, successful `parseMode`, global accesses, module calls, and diagnostics |
| `globals` | All observed global names, definitions, references, and `defined` / `builtin` / `external` status |
| `dependencies` | Directed `from` → `to` edges with `load` / `global` kind, loader/symbol, and source position |
| `dependents` | File → unique files that depend on it |
| `annotations` | User-maintained metadata, preserved on incremental updates and full rebuilds |

For example, add migration ownership and notes under `annotations`:

```json
{
  "annotations": {
    "globals": {
      "ModelManager": { "owner": "gameplay", "note": "Migrate after BaseModel" }
    },
    "files": {
      "main.lua": { "status": "pending" }
    }
  }
}
```

Edit `annotations` inside the existing database, rather than replacing the database with this fragment. Generated indexes are refreshed each run. Notes for removed files/symbols remain in `annotations` for manual review. Keep the database in version control if it should be shared. Moving the source and database together preserves their relative relationship. An incompatible schema, invalid database, or database belonging to another source directory is rejected without overwriting it; choose a new `--db` path if starting a separate analysis.

### Static analysis limits

`external` means no definition/target was found in the scanned tree; it can be a native binding, external module, missing file, or configuration mismatch. Built-in globals are classified only when observed; the analyzer does not invent unused globals.

Computed `_G` keys, dynamic module names, loader references through aliases, and environment/dynamic-code calls such as `module`, `setfenv`, `load`, and `loadstring` produce diagnostics. The analyzer does not follow arbitrary aliases, execute metatables, emulate `package.path` mutations, inspect native modules, or infer globals generated at runtime. Thus it inventories statically identifiable globals and dependencies; runtime behavior may add more. Syntax errors are recorded per file, while other files remain indexed. The command exits with `1` if any file has parse errors, `2` for command/database/I/O failures, and `0` otherwise; warnings do not fail the command.

## Query file dependencies

After analyzing a directory, query a file directly:

```powershell
node dist/cli.js query D:/scripts/game/view.lua
```

The command finds the nearest `lua-analysis.json` in the file's parent directories. Without `--db`, relative file paths use the current working directory. With an explicit database, relative file paths use the database's analyzed source root:

```powershell
node dist/cli.js query game/view.lua --db D:/scripts/lua-analysis.json
node dist/cli.js query game/view.lua --db D:/scripts/lua-analysis.json --json
node dist/cli.js query game/view.lua --db D:/scripts/lua-analysis.json --transitive --no-builtins
```

Default output lists global names, known definition files, read/member-write positions, direct file dependencies, and the source location and loader/global responsible for each edge. Unresolved and dynamic module calls and analysis diagnostics are also shown. Global writes that are never read or mutated in the selected file are definitions, so they are excluded from its dependency list. A global both defined and used in the selected file has `definedInFile: true`; all known provider definitions are retained. Multiple edges to the same target file are grouped together.

`--transitive` follows load edges and potential global edges recursively, handles cycles, and reports the shortest dependency depth. It includes indirect file dependencies; global variables, module calls, and diagnostics still describe the selected file. `--no-builtins` hides observed Lua built-ins from the global list, while project overrides of built-ins remain visible. `--json` emits only a structured result on stdout, suitable for another tool to consume.

### Reusable JavaScript / TypeScript API

```javascript
import { openDependencyQuery } from "./dist/index.js";

// Read the saved database and build lookup maps once.
const query = openDependencyQuery("D:/scripts/lua-analysis.json");

const direct = query.getFileDependencies("game/view.lua");
const recursive = query.getFileDependencies("game/view.lua", {
  transitive: true,
  includeBuiltins: false,
});

console.log(direct.globals); // Global uses and candidate definitions
console.log(direct.files);   // Unique dependent files with dependency reasons
console.log(direct.modules); // Resolved, external, and dynamic module calls
```

Reuse the same instance to query many files. Initial loading reads the JSON once and builds maps for file names, global symbols, and outgoing dependency edges. Subsequent queries access the selected file's records and its outgoing edges; transitive queries traverse only reachable nodes/edges, followed by sorting and copying the result. They do not scan all files/symbols/edges or parse/read Lua source. A new CLI process pays the initial database loading cost each time, so use the reusable API for frequent queries.

For an existing in-memory analysis result, use `new DependencyQuery(database, sourceRoot)`. `sourceRoot` is optional for root-relative queries and required for absolute file queries. Returned records are detached copies. Treat the input database as immutable, and open a new query instance after updating the database; an existing instance keeps its original snapshot. Both API forms work when the original source files are unavailable. File paths accept `/` and `\`; Windows file matching is case-insensitive, while global names remain case-sensitive.

| Result field | Contents |
| --- | --- |
| `file`, `transitive` | Canonical root-relative input file and traversal mode |
| `globals` | Used global names, status, `definedInFile`, candidate definition positions, and accesses |
| `files` | Unique target files with minimum `depth`, `direct`, and source-position `reasons` |
| `modules` | Every loader call in the selected file, including unresolved/dynamic requests |
| `diagnostics` | Analysis warnings/errors for the selected file |

Queries use the saved analysis snapshot and do not modify it or check source freshness. Run `analyze` again after source changes. Potential global edges retain the static-analysis limits described above. A file missing from the database is an error rather than an empty result. Query exits with `1` for analysis errors in the selected file, `2` for command/database/query failures, and `0` otherwise.
