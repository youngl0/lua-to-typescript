# 可维护 TS 迁移模式

根据 `F:/testUI3.8` 中手动改写的 BaseMvcs、BaseModel、ModelManager、ScheduleManager 提炼输出风格；用户明确要求 **ES2015 写法，保留 TS 类型声明**。该模式与原 `compatible` 模式独立。

## 固定规则

- `local X = class("X", Parent)` → `export class X extends Parent`；保留原业务类名、方法名、拼写和注释。
- 冒号方法中的隐式 `self` → `this`；父类方法调用 → `super.method()`。闭包用箭头保留外层 `this`，显式命名的 `self` 参数仍是参数。
- `ctor` 保留为普通生命周期方法。工具不推测依赖注入构造器、单例创建顺序或 Creator 生命周期；`Class.new` 阻断并要求适配。
- 全局能力通过配置的 ES import 引入；字面量 `require` 通过模块映射转 import。带运行时参数的类模块 `require` 改用类注册表，根据 name 查找工厂函数；注册表后续由 Cocos Creator 插件按配置生成，规则见下节。
- 方法体直接承载业务逻辑，不生成 `readField/writeField`、source module 或第二套 Manager。已有兼容桥接由工程适配层负责。
- 表的表示必须有依据：纯顺序字面量推导为数组，纯命名字段字面量推导为对象，空表及动态索引由配置指定 `record/array/map`。对象键身份表用 `Map`；数组访问换算 Lua 的 1 起始索引，删除保持空槽。
- `nil` → `undefined`；Map 删除用 `delete(key)`，对象/数组字段删除用 `delete`。`next(t) == nil` 转成对应容器的空判断。
- Lua 的 `0`、空字符串仍为真；不直接改成 JS `||/&&` 默认值。只有需要时生成少量本地辅助函数，处理真值、短路、拼接、取模和 `type`。
- 忽略结果的 `pcall(function() ... end)` 转为 `try/catch`。返回值被读取或回调直接 return 时仍需独立适配；普通函数的单值/多值按下节的返回约定迁移。
- 输出直接检查 ES2015 源码：禁止可选链、空值合并、对象展开、async/await、幂运算符等更晚语法；幂运算转 `Math.pow`。禁止 `Object.entries/values/fromEntries`、`padStart` 等更晚 API。遍历对象使用 `Object.keys`。

工具本身仍使用当前 Node/TypeScript 运行环境；ES2015 限制针对新迁移模式生成的运行时代码。现有 `compatible` 模式的运行时和语义合同保持独立。

## 带参数的 require：类工厂注册表

对于 `require("固定模块前缀" .. name).new(...)` 这类动态类加载，迁移成**根据 name 从类注册表取出工厂函数，再调用工厂创建实例**。注册表保存工厂函数，不保存构造器或已创建实例；调用处不拼接运行时 import 路径，也不直接改成 `new Class(...)`。

BaseView.lua:570 的迁移规则：

```lua
local view = require("game.view." .. name).new(data)
```

```typescript
const viewFactory = Object.prototype.hasOwnProperty.call(GAME_VIEW_REGISTERY, name)
    ? GAME_VIEW_REGISTERY[name] : undefined;
if (typeof viewFactory !== "function") {
    throw new Error("Unregistered factory in GAME_VIEW_REGISTERY: game.view." + name);
}
const view = viewFactory(data);
```

调用处直接导入并使用 `GAME_VIEW_REGISTERY`，不再增加 createView 中间入口。注册表的目标结构如下，实际 import、工厂名称和类型由工程配置及已迁移实现确定：

```typescript
import { createExampleDialog } from "../game/view/feature/ExampleDialog";
import type { BasePopView } from "../base/ui/BasePopView";

type ViewFactory = (data: unknown) => BasePopView;

export const GAME_VIEW_REGISTERY: {
    readonly [name: string]: ViewFactory | undefined;
} = Object.freeze(Object.assign(Object.create(null), {
    ["feature.ExampleDialog"]: createExampleDialog
}));
```

示例假设工程提供可接收并校验 unknown 的统一工厂输入合同。工厂若分别接受不同业务参数，插件应生成按名称区分的类型映射/重载或真实参数适配函数，不能用类型强转或统一 any 掩盖不兼容签名。

### registery.json：注册表与源目录映射

工具根目录的 `registery.json` 已添加以下内容，供后续迁移工具和 Creator 插件共同读取。文件名和常量名使用用户指定的拼写，不更名为 registry：

```json
{
  "GAME_VIEW_REGISTERY": "game\\view\\"
}
```

- key 是生成的 TS 注册表导出名；value 是相对于 Lua script 根目录的源目录。JSON 中的 `\\` 表示一个实际反斜杠，所以上述值实际为 `game\view\`。
- 工具解析时统一识别 `/` 和 `\`，由 `game\view\` 得到模块前缀 `game.view.`；当前 JSON 保留指定写法，不写入本机绝对路径。
- 从 `require("game.view." .. name).new(data)` 识别该前缀后，直接生成 `GAME_VIEW_REGISTERY[name]` 的工厂查找和调用。注册表 key 使用去掉固定前缀后的原始 name，例如 `feature.ExampleDialog` 对应 `game\view\feature\ExampleDialog.lua`。
- 后续增加其他模块目录时扩展同一个 JSON 映射。一个导出名只能映射一个目录；不同注册表可保留相同短 key，必须由原模块前缀选择正确注册表。无法确定前缀归属时报告待配置，不能默认归到 GAME_VIEW_REGISTERY。
- `registery.json` 只描述“注册表名 → 源目录”，不包含已创建实例，也不表示运行时注册表已经生成。源根目录到 Creator TS 根目录的对应关系、工厂导出名、扫描过滤和输出位置由后续插件配置提供。

迁移约定：

- **name 保持原值。** BaseView 使用传入的 `name` 作为 key，例如 `feature.ExampleDialog`；`game.view.` 是注册表对应的固定前缀，不在调用处重复拼接。保留大小写、点号层级和已配置别名。不同前缀分别生成对应注册表，避免 view/model 的短名称冲突。
- **直接取出并调用工厂。** 使用 `GAME_VIEW_REGISTERY[name]` 取出函数，再以普通函数调用传入原实参；不调用 `.new`，不使用 `new`，不把注册表作为 this 或额外首参传入。原参数表达式的顺序、单值/多值调整规则保持不变。
- **工厂保持原创建合同。** 工厂接收原 `.new(...)` 的实参，执行“实例创建工厂”一节约定的“创建原对象 → 接类查找 → 设置 class → ctor”，再返回该对象。调用处不再次调用 ctor，也不替换为另一个实例。
- **同步行为保持一致。** 原同步 require/new 对应同步的工厂查找和调用；BaseView 的 Async 参数控制后续 initUI 资源流程，不据此将类创建改成 Promise 或动态 import。若某条资源加载路径只能异步完成，需要单独迁移其调用合同。
- **查找失败明确报错。** 查找仅接受注册表自有的可调用条目；使用 hasOwnProperty 校验，避免把 constructor、toString 等继承属性当成工厂。未注册 name 或条目不是函数时，报出所属注册表和原模块路径；不返回空对象、不选默认类、不临时回退运行时 require。工厂自身抛出的异常保持传播，调用处原有的错误处理顺序不变。
- **复用工厂，每次创建实例。** 注册表初始化后复用工厂引用，每次请求调用一次。不能通过缓存 view 实例替代 Lua 模块缓存。静态 ES import 的模块初始化时机与首次 Lua require 可能不同，涉及副作用、全局捕获或循环依赖时须核对加载时序，并通过明确的初始化入口/同步惰性适配处理，不能默认等价。
- **调用后的业务逻辑保持位置。** BaseView 中 `view.__ctorParams = data`、maskType、父视图、锁、initUI、弹窗动画等仍留在原调用位置，不塞进注册表或通用工厂包装。
- **限定类工厂场景。** 不带 `.new/.create` 的动态 require 可能加载普通模块，其需求应另设模块注册表合同，不能自动当成实例工厂。

### 后续 Cocos Creator 插件：按配置生成注册表

后续实现一个 Cocos Creator 编辑器插件，读取 `registery.json` 及插件详细配置，定位已迁移的类和导出的工厂函数，并生成 ES2015 + TypeScript 注册表。**本次已保存目录映射，并在 BaseView 诊断草稿中接入直接查找；插件及真实注册表生成仍待实现。** 以下插件 schema 仍属于后续方案，不是当前 migration profile 支持的配置项。

建议独立配置文件 `class-registry.config.json`，示意如下（schema 属于后续插件方案）：

```json
{
  "schemaVersion": 1,
  "registries": [
    {
      "id": "views",
      "registry": "GAME_VIEW_REGISTERY",
      "luaPrefix": "game.view.",
      "scanRoot": "assets/script/game/view",
      "include": ["**/*.ts"],
      "exclude": ["**/*.generated.ts", "**/*.test.ts"],
      "factoryExportPattern": "create{className}",
      "output": "assets/script/generated/GAME_VIEW_REGISTERY.generated.ts",
      "entries": [
        {
          "name": "feature.ExampleDialog",
          "module": "assets/script/game/view/feature/ExampleDialog.ts",
          "factory": "createExampleDialog"
        }
      ]
    }
  ]
}
```

- registry 必须引用 registery.json 中已有的导出名；luaPrefix 与该目录推导的前缀保持一致，冲突时报错。扫描项按配置的根目录、包含/排除规则选取；默认 name 从相对目录生成点号路径，默认工厂导出名按命名模板定位。显式 entries 可补充或覆盖同一文件/导出的自动映射，用于历史 name、路径或工厂名称不一致的情况。不同目标占用同一 name 时报告冲突，不按扫描顺序覆盖。
- 插件检查源文件、真实导出、工厂参数/返回类型、重复 key、别名和循环依赖。只有已实现且符合合同的工厂才能入表；缺少工厂时报告具体文件，不自动补一个绕过原工厂和 ctor 顺序的 new Class 包装。
- 生成稳定排序的静态 import 和以 name 为 key 的只读工厂字典，使用 registery.json 指定的导出名；不再生成 createView 中间入口。字典使用无原型对象，只保存真实工厂。记录配置及输入来源，内容相同时不重复改写。输出到配置的生成文件，不覆盖业务代码或手写文件。
- 提供手动生成命令，后续按配置接入脚本/配置变更时重生成，以及预览/构建前的完整性检查。具体 Creator 扩展 API、触发器和打包时序留到插件实现时核对目标编辑器版本。
- 验收覆盖配置变更、新增/删除/重命名类、重复 key、找不到工厂、未注册 name、参数传递、对象身份、ctor 次数、模块初始化时序和项目构建。

BaseView 诊断草稿已直接查找 `GAME_VIEW_REGISTERY[name]` 并调用工厂；原始 Lua 和正式 Creator 工程未改。通用转换器仍会阻断动态 require，自动匹配 registery.json 的通用改写及插件生成属于后续实现。真实生成模块缺失会继续报告待接入，不补造空注册表。

## 函数返回约定与调用位置

**单返回值保持普通 TS 返回值；多返回值使用元组。** 工具先分析函数自己的 return 分支、无 return 的落空路径及已知被调函数，再按调用位置生成结果调整。嵌套函数的 return 不算外层函数的返回；括号依据 Lua 源码 token 恢复。

```typescript
function one(): number { return 7; }
function pair(): [number, number] { return [7, 8]; }

let [a, b] = pair();          // local a, b = pair()
let first = pair()[0];       // local first = pair()
consume(1, ...pair());       // consume(1, pair())，仅最后一个实参展开
consume(pair()[0], 9);       // consume(pair(), 9)，非末尾只取首项
consume(pair()[0]);          // consume((pair()))，括号收缩成单值
```

具体规则：

- 已证明每条路径恰好一个结果的函数直接 return；即使返回的是数组或对象，也保持为一个普通值，不根据运行时 `Array.isArray` 猜测它是不是多返回值。
- 多返回值生成元组。例如 BaseView 的 getBgName 返回六个结果，生成 `return [name, color, brightness, contrast, saturation, hue]`；`local name, color, ... = self:getBgName()` 生成解构。同一调用用在单值位置时取 `[0]`。
- 只有表达式列表最后一个、没有外层括号的函数调用可以展开。适用位置包括函数实参、return 列表、局部变量初始化/赋值和数组表示的列表型表字面量。非末尾调用、运算、条件、命名字段值和括号调用都收缩到一个值。多值 return 的尾调用会转发全部结果。
- 多个返回分支使用同一传输约定。若分支返回一个或两个结果，返回类型为 `[T] | [T, U]`，所有分支都生成元组；零个结果分支用 `[]`。这样保留实际结果数量，而不是先填充成统一长度。
- 同文件继承链的覆盖方法若改变结果数量，必须为方法族显式配置共同的 `returns` 元组合同；否则阻断。这样父类方法通过 `this.method()` 调到子类实现时，解构和取首项仍使用一致的传输约定。
- 始终零结果的函数使用普通 `void` 返回；`return nil` 是一个 `undefined` 结果。列表尾部的 void 调用只执行副作用，不增加结果槽；括号包裹后则贡献一个 `undefined`。当函数可能零结果、也可能单结果时使用 `[] | [T]`，以区分这两条路径。
- 局部变量数量多于返回结果时补 `undefined`，少于结果时截断。所有 RHS 表达式仍按顺序求值一次，包含多余的表达式。并行局部变量赋值先保存全部 RHS，再按 Lua 5.1 的顺序从右向左写入；成员/索引的并行赋值仍需单独验证地址求值合同，目前保持阻断。
- 结果数分析和元素类型分开。元素类型使用 `types["Class.method.return"]` 或 `types["function.return"]`；未提供业务类型时仍使用动态 `any` 槽，但元组结果数量来自分析。显式合同与实际 return 数量冲突时阻断。

外部或动态函数无法仅从当前 Lua 文件得知返回数时，用独立的 `returns` 配置声明，不能因为 TS 返回类型是数组就自动当成多返回值：

```json
{
  "globals": { "trycall": { "from": "./verified-call-adapter" } },
  "returns": {
    "trycall": 2,
    "Hooks.flush": 0,
    "External.lookup": [0, 2]
  }
}
```

`returns` 为一个确定结果数，或多个可能结果数；每项是 0–128 的整数。它描述 Lua 结果数，不是函数参数数。通过 `globals/modules` 明确配置的普通 TS 导入默认按单返回值适配；导入若采用 void 或元组传输，必须用 `returns` 标明，且提供真正匹配的 TS 实现。例如 verified-call-adapter 必须实际导出返回 `[boolean, unknown]` 的 trycall，元素类型来自该 TS 实现。配置不会自动实现 trycall/pcall、修改第三方 API 或补造适配器。动态接收者、被重写的方法或无法解析的函数结果读取，在缺少合同的情况下阻断。

当前已接入本地函数、函数表达式、可解析的本类/同文件父类方法及 super 调用。任意 varargs、无限变化的结果数量、跨文件 Lua 函数体分析和不一致的动态覆盖仍需独立处理；本规则不代表整份 BaseView 已能运行。

## 多重继承迁移策略

对于 `class("X", A, B, ...)`，根据 Lua `class` 的定义和父类顺序，复用**已经迁移的 TypeScript 父类**生成组合基类。第一个 Lua 父类使用 `extends`，后续父类通过显式字段和原型方法转发补齐；业务类再继承该组合基类。不要重新迁移或覆盖手写的 BaseMvcs、BaseEvent。

例如 `class("BaseView", BaseMvcs, BaseEvent, factory)` 和 `class("BaseLayer", BaseMvcs, BaseEvent, factory)` 共用 `BaseMvcsBaseEvent`，业务类分别生成 `BaseView extends BaseMvcsBaseEvent`、`BaseLayer extends BaseMvcsBaseEvent`。组合类放在共同依赖目录，通过 import 复用；名称按父类顺序组合，名称冲突时添加稳定后缀，不随扫描顺序变化。

目标形态如下（字段和签名来自已经迁移的 B；这里是完整的最小示例）：

```typescript
export class A {
    ctor(): void {}
}

export class B {
    bValue: number = 0;

    bMethod(value: number): void {
        this.bValue = value;
    }
}

export class AB extends A {
    bValue: number = 0;

    bMethod(value: number): void {
        B.prototype.bMethod.call(this, value);
    }
}

export class X extends AB {}
```

生成时遵循以下规则：

1. **先解析 class，再生成组合类。** 排除注释中的定义；解析字面量 `require` 和局部别名，例如 `GlobalCamera` 实际指向 `GlobalCameraNode`。function 参数是实例创建工厂，不计入 Lua 父类序列：A、B 生成 AB，function 独立迁移为工厂函数，按下节规则接回创建流程。原生类的创建能力通过对应引擎适配器处理；保留工厂选择顺序，不能静默丢弃。
2. **父类查找顺序保持一致。** 当前业务类的成员优先于继承成员；父类按 Lua 声明顺序从前往后查找，包含各父类已有的继承链。第一个父类已有的同名成员不被后续父类覆盖。三个及更多父类按同一规则生成，不能仅将后两个父类交换顺序后复用。
3. **字段和类型依据已迁移 TS 定义。** 补齐后续父类的方法所需字段、可选性、可见性以及依赖的类型 import；保留参数、返回值、重载、泛型和 rest 参数的合同。方法内部使用的辅助方法和访问器也必须可用，不能只转发公开入口。不能用一组 `any` 字段掩盖缺失的成员合同。
4. **补齐实例初始化。** Map、WeakMap、数组和对象等可变字段必须每个实例独立。后续父类的字段初始化器、构造器参数属性及依赖注入必须接入明确的初始化流程。工厂创建路径不会执行 TS 构造器或字段初始化器，不能依赖 `new AB()` 补齐，也不能无条件补默认值覆盖工厂已有字段；依照下节的原始 ctor 和初始化合同处理。实际 BaseEvent 包含 `bindings`、`treeModule` 和私有 `tree()`；只生成 `registerClickEvent` 等公开转发方法并不完整。私有成员、`#private` 品牌、箭头函数字段或构造器闭包不能直接按普通原型方法复制，需通过已有父类提供的初始化/访问适配合同处理；合同缺失时报告待适配。
5. **方法在同一个业务实例上执行。** 普通方法使用 `B.prototype.method.call(this, ...)`，有返回值时保留 `return`；不能改为在单独的 `new B()` 对象上执行业务方法。方法中的 `this.otherMethod()` 仍从最终业务实例查找，使业务类覆盖继续生效。
6. **不额外调用 Lua ctor。** `ctor` 保留为普通生命周期方法；不能为每个父类自动调用一次 ctor。`X.super.ctor(self)` 仍表示第一个 Lua 父类的 ctor；即使生成的组合类补入了后续父类的同名方法，也不能改变这一含义。显式 `B.ctor(self, ...)` 则转发到 B 的对应原型方法。
7. **复用前检查完整性。** 父类顺序、解析到的 TS 导出和初始化合同一致才可共用组合类。缺少父类实现、依赖类型、初始化合同或尚未迁移的方法时报告具体缺口，不把只通过语法检查的草稿认定为完成。

本节记录目标迁移策略。**当前 `migration` 发射器仍会阻断多重继承与创建函数，尚未自动生成上述组合类。** 现阶段可以用现有工具重新迁移已支持的 Lua 类并测试；多重继承通过下面的专项验证逐项接入，不能把策略示例误报为工具已支持。

### function 参数：实例创建工厂

项目 `cocos/cocos2d/functions.lua:229-303` 中的 `class()` 将 function 参数保存为实例创建工厂 `__create`。`class("C", A, B, factory)` 应拆成两个独立产物：A、B → AB，负责继承的方法和字段约定；factory → 工厂函数，负责创建实例，然后接回类查找和原来的 ctor。

原 Lua 的顺序必须保持：**执行工厂 → 给返回对象接上类查找关系 → 设置 `instance.class` → 调用该对象的 ctor → 返回同一个对象**。工厂和 ctor 各执行一次，收到各自合同规定的原始实参；调用 `instance.ctor(...)` 保留工厂对象自身提供的 ctor 以及最终业务类的覆盖。

对于经确认返回**全新、可扩展的普通对象**的工厂，可以使用 ES2015 `Object.setPrototypeOf`。以下示例接在上面的 A、B、AB 定义后，展示最小的类型、元信息和单个 number 参数合同：

```typescript
export class C extends AB {
    static readonly __cname: string = "C";
    static readonly super = A;
    static readonly __supers = [A, B];

    seed!: number;
    class!: typeof C;

    ctor(value: number = 0): void {
        this.bMethod(value);
    }
}

export function factory(value: number): { seed: number } {
    return { seed: value };
}

export function createC(value: number): C {
    const created = factory(value);
    // 类型来自已确认的工厂结果、C 的原型成员及 ctor 初始化合同。
    const instance: C = Object.setPrototypeOf(created, C.prototype);
    instance.class = C;
    instance.ctor(value);
    return instance;
}
```

这里直接使用工厂返回的对象，保留它的身份、已有字段和字段描述符。过程中不调用 `new C()`、`new AB()` 或任何父类 TS 构造器，所以不会提前执行构造器、参数属性或字段初始化器。示例 AB 中的 `bValue = 0` 也不会在该路径执行；值由原始 ctor 对应的 `bMethod(value)` 写入。组合类的字段类型声明不等于运行时初始化。

工厂路径还须遵循以下合同：

- **初始化位置不变。** Lua 中由工厂创建的字段留在工厂，由 ctor 初始化的字段留在 ctor；不能把 TS 的默认字段初始化器提前或额外执行一遍。已迁移父类若将必要状态放进 TS 构造器，必须先定义如何在该工厂对象上初始化、何时初始化及是否覆盖已有值，再迁移调用。`Object.setPrototypeOf` 不会赋予 `#private` 品牌，不能据此调用依赖该品牌的方法。
- **保留 class 元信息。** `instance.class` 必须在 ctor 前指向对应类；`__cname`、`super`、`__supers` 保留原业务类和 Lua 父类身份，不能用生成的 AB 替代 `super` 或把 AB 当成原始父类列表。项目如读取 `__create`、调用 `.new/.create` 或使用 `iskindof`，需一并生成相应元信息和调用适配；ES `instanceof` 无法替代对第二父类的 Lua `iskindof` 判断。上面的示例仅展示明确列出的元信息。
- **参数与调用边界明确。** 工厂和 ctor 的参数类型、可选参数、默认值、varargs/多返回值调整各自依据源码确定；不能只从 ctor 反推工厂签名。迁移 Lua `C.new(...)`、`C:create(...)` 时保持参数传递与接收者规则，不额外注入一个 C 参数。无返回值、nil、基本类型或不符合约定的结果不转换成新的空对象；工厂抛错则停止，ctor 抛错也不重试或再次创建。
- **工厂选择保持源码规则。** 当前 class 实现中的重复创建工厂断言已注释；按实际遍历顺序，后面的 function 或原生类创建能力可以覆盖前面的 `__create`，不是将所有工厂依次执行。类未直接设置工厂时，还需保留通过原 Lua 类查找取得继承工厂的行为。父类表达式仍按源码求值，不能因为最后只选中一个工厂而丢掉其他表达式的副作用。
- **普通对象与引擎对象分开处理。** 原 Lua 使用 `setmetatableindex`，会处理已有查找关系和 userdata peer；直接替换 JS 原型仅适用于上述已确认的全新普通对象合同。已有自定义原型/元表、复用对象或原生实例需要相应适配，不能套用该分支。当前项目的 `function() return ccNode:create() end` 属于引擎对象工厂，不能仅因它是 function 就认定返回普通对象。

这仍是迁移策略，当前工具的工厂自动生成支持状态不变。

### 重新迁移与测试

- 输出到独立验证目录，复用现有迁移配置和已迁移父类，不覆盖正式工程或手工修改的 TS。
- 重新迁移原始 BaseMvcs、BaseModel，执行 ES2015 严格 TypeScript 检查及现有行为回归。
- 多重继承专项验证覆盖：父类冲突顺序、最终业务类覆盖、方法返回值与参数、辅助方法调用、每实例字段隔离、初始化次数、显式 ctor 调用，以及三个父类和父类继承链。
- 工厂专项验证覆盖：返回对象身份与已有字段/描述符、工厂到 ctor 的执行顺序、原型和 class 在 ctor 前可见、工厂自带 ctor 优先、构造器及字段初始化器不执行、实参传递、错误传播，以及多个工厂只执行最终选中的工厂。普通对象测试通过不代表 Node/Widget 工厂集成已通过。
- BaseMvcs + BaseEvent 验证应使用已迁移实现，至少测试事件注册、重复注册、回调中的接收者、树模块注入和两个实例互不串状态。原生 Widget/Node 的集成行为还需在 Creator 工程测试。
- 逐项保存成功输出、阻断诊断及测试结果。多重继承当前应保持明确阻断；只有生成能力和上述测试落地后才更新支持状态。

## 使用

```powershell
npm run build
node dist/cli.js input.lua --mode migration --migration-profile rules.json -o drafts/input.ts --report drafts/report.json
```

目录输入同样可用，保持原来的目录及 `.lua.ts` 输出命名。配置里的 import 路径相对于各个目标 TS 文件；不同目录需要不同依赖映射时分批转换。

配置示例（`ports` 必须由工程提供真实实现，示例不创建空能力）：

```json
{
  "globals": {
    "BaseMvcs": { "from": "./BaseMvcs" },
    "ModelManager": { "from": "./ports" },
    "ServerManager": { "from": "./ports" },
    "specialize": { "from": "../../../_G" }
  },
  "modules": {
    "game.util": { "from": "./Util", "imported": "default" }
  },
  "tables": {
    "self._data": "record",
    "self.__listeners": "map",
    "self.__eventTarget": "record",
    "data": "record",
    "tableName": "record",
    "tableName[]": "record"
  },
  "types": {
    "self.__lock": "boolean",
    "BaseModel.listenReflash.modelname": "string",
    "BaseModel.isEmpty.return": "boolean"
  }
}
```

`globals` 键为 Lua 全局名，默认使用同名导出；`imported` 可为导出名、`default` 或 `*`。`modules` 默认导入 default。`tables` 使用 Lua 路径，`tableName[]` 表示嵌套索引得到的表；简单局部别名继承 self 字段的表类型。`types` 可指定 Lua 路径、`Class.method.parameter`、`Class.method.return`；未明确的动态位置使用 `any`，不会假造业务接口。

配置是显式迁移合同，不能从 `{}`、一次调用或一次回包推断全部业务类型。`record` 合同应确认字符串键与对象原型限制，`array` 应确认稠密顺序与删除/遍历行为，`map` 应确认迭代及监听增删合同。对象遍历使用键快照，不能自动保证 Lua 修改遍历中表时的行为。原有 ES2015 API 检查对常见较晚方法名采取保守策略，同名自定义方法也需调整或适配。

## 验证和边界

`BaseMvcs.lua`、`BaseModel.lua` 的原源码固定为测试 fixture，对照检查显式导入、继承、Map 监听身份及删除、刷新错误隔离、递归合并；生成结果使用仅 `lib.es2015` 的严格 TypeScript 检查和实际执行测试。测试中的端口只用于离线合同验证，不是工程运行能力。

手动实现中的依赖注入、Creator 调度器、平台时间、存储与序列化规则、单例和动态模型工厂，涉及工程合同，不能只根据代码风格自动推导。例如手动 `UserDefault.getStringForKey` 与原 Lua 的默认值参数签名不同，仍需适配层及实际工程类型检查。当前 ScheduleManager 的可变参数、ModelManager 的动态 require 会明确阻断，不能把其诊断草稿当作迁移完成。

成功输出仍带 `LUA2TS_MIGRATION_DRAFT` 警告，JSON 文件报告中 `draft: true`；`published` 仅表示草稿文件已发布。解析失败、未知全局、歧义表、未支持语句等使 `blocked: true`、`code: ""`，CLI 不发布该批 TS。API 可显式请求 `includeBlockedPreview` 用于诊断。不会覆盖用户手改输出，不修改输入 Lua，也不向正式 Creator 工程自动写入或提交。
