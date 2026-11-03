# Inspected class contract

The optional contract identifier is `cocos2dx-functions-a4066bb9`. It pins the
inspected `cocos/cocos2d/functions.lua`, rather than treating a global named
`class` as a language builtin. The inspected whole-file SHA-256 is
`a4066bb99e7218e1c4adb0ae9da117e2d1b3171de8b2e1697c09f738c9cdf5ba`.

The read-only source audit found `setmetatableindex` at lines 166–186 and `class`
at lines 229–300. The original MIT notice, module-local captures and those source
sections are retained in `src/test/fixtures/cocos2dx-class.lua`. Snapshot SHA-256:
`636b0700631b8ae75c7fef6cd1376118793b4b03609983a74071a0356afc8174`.
`class-oracle.ts` verifies the provenance and snapshot hash before differential
cases run. Tests execute this original Lua snapshot; they do not execute the
rest of the effectful functions.lua module or its engine initialization.

Select it explicitly:

```powershell
node dist/cli.js input.lua --class-contract cocos2dx-functions-a4066bb9
```

```js
import { convertLua, CLASS_CONTRACT } from "lua2ts-offline";
const result = convertLua(source, {
    mode: "compatible",
    classContract: CLASS_CONTRACT,
});
```

Selection asserts that the external global `class` has this contract and its
captured primitives/public helper bindings have not been replaced. Source global
mutation and Lua environment manipulation remain blocked. A local function named
`class` keeps its own source-defined behavior, with or without this option.
There is no implicit contract selection based on a variable name or file path.

The inspected behavior is specific:

- Every class argument evaluates before the call. Only the final unparenthesized
  call/vararg expands. Registration uses `ipairs({...})`, so its first nil stops
  registration, while expressions after that nil have already run.
- Table parents remain in order in `__supers`; `super` is the first table parent.
  Function parents do not occupy table-parent slots. The last function parent
  wins as `__create`; the source assertions against multiple factories are comments.
- A single table parent uses normal nil-only fallback and preserves false.
  Multiple table parents return the first Lua-truthy value, skipping nil/false
  while accepting zero and the empty string. Lookup remains live after ordinary
  parent fields change. It is not JavaScript `extends` or a flattened copy.
- The class is a table with `__index == class`. Constructor selection is checked
  at class definition: a falsy inherited ctor installs an own no-op; a truthy
  inherited ctor stays inherited. Constructors are not automatically chained.
- `new(...)` looks up the current/inherited factory, invokes it once, contracts
  its result to one instance, attaches class lookup, writes `instance.class`, then
  invokes `instance:ctor(...)`. Constructor results are discarded. Factory errors
  prevent constructor execution. Without a factory, each call creates a fresh table.
- `create(_, ...)` forwards all remaining arguments to `new`. A colon call to
  `create` drops the class receiver; a dot call drops its first explicit argument.
  A colon call to `new` instead passes the class as a constructor argument.

The runtime represents these classes/instances with the same typed-key table
storage as other Lua tables, plus an internal class lookup link. Generated code
uses ordinary functions, explicit receiver arguments and runtime accessors. It
does not synthesize JS classes, prototypes, `this`, interfaces or type assertions.

Admission remains conservative. Class names must be literal strings. All possible
function parents must be statically known functions whose explicit return paths
end in a fresh table constructor. Cached/previously metatabled instances, arbitrary
factory return types, native `.isclass` parents and userdata peers remain blocked.
The runtime also raises explicit unsupported errors for native/metatable domains.

Class metadata (`__cname`, `__index`, `__supers`, `__create`, `super`, `new`, `create`,
`class`) is read-only in converted source under this contract. The guard rejects
parent-list writes through aliases and computed writes that could target metadata.
Plain fields and ctor/method definitions remain mutable. General metatables,
reflection/raw table builtins and table iteration are not enabled by class support.

The call graph includes factories and ctors reached by creation calls, together
with ordinary functions/methods. Unknown callable origins and recursive cycles
remain blocked. Field writes retain their table/class receiver identity. Explicit
`Child.super.ctor(self, ...)` follows the first table parent's ancestry; it does
not acquire the child's ctor merely because both fields are named `ctor`.
Creation follows the selected class, its parent tables and inherited factories,
including factories inherited through an instance used as a parent table. A ctor
or factory may create a different proven class without an artificial self edge.
Each creation site seeds its own instance receiver and constructor arguments;
factories receive only that creation's factory arguments.

Alias writes, instance-owned ctor fields returned by factories, mutable parent
fields and unresolved write receivers remain in the possible target sets.
Dynamic instance dispatch retains child overrides, so `self:ctor()` and cycles
through other classes, inherited methods or aliased ctor assignments remain
blocked. Known parent-returning direct functions can resolve ordinary ctor field
calls; this does not enable creation through arbitrary class-returning functions.

This is still a conservative, flow-insensitive analysis. All possible ancestor
field writes/return paths and function parents participate, even if a later own
field, a nil registration barrier, parentheses or last-factory selection would
exclude some of them at runtime. Such cases may retain false cycle blockers.
Unproven table-parent identity is blocked rather than losing its inherited call
edges. A possibly runtime-installed default ctor is safe as a ctor call, but
cannot prove a fresh-table factory return; using such a ctor as a function parent
remains blocked. Creation through unresolved class expressions, extracted `new`/`create`
aliases or instance-level creation aliases is also blocked. These limits must
not be bypassed by publishing diagnostic previews.

Known direct function factories may return callable closures, and known function
arguments may be called when all possible origins are generated, nonrecursive
functions. Local results from unchanged direct factory calls can be invoked;
general local function aliases, mixed/unknown callable types and method-returned
callable factories remain blocked. Captured slots, nil counts and result expansion
continue to use the ordinary verified protocol.

The old class counter regressions also contain dynamic `count + 1`, which remains
an independent operator blocker. They retain their original source/observations.
Promoted cases use explicit phase transitions to verify argument effects and one
factory invocation without claiming general dynamic arithmetic support.
