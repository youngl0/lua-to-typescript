export type ConversionMode = "syntax" | "compatible" | "migration";

export type MigrationTableKind = "record" | "array" | "map";
export interface MigrationImport {
  from: string;
  /** Named export by default; use "default" or "*" for other import forms. */
  imported?: string;
}
/** Explicit project contracts for readable, ES2015 migration drafts. */
export interface MigrationProfile {
  globals?: Record<string, MigrationImport>;
  modules?: Record<string, MigrationImport>;
  /** Lua paths, e.g. self.__listeners or data. No automatic key-type guessing. */
  tables?: Record<string, MigrationTableKind>;
  /** Lua paths or Class.method.parameter; unknown dynamic slots use any. */
  types?: Record<string, string>;
  /** Exact Lua result counts for external/dynamic calls (0 = none, 1 = scalar).
   * Multiple possible counts use tuple unions, including [] for zero results. */
  returns?: Record<string, number | number[]>;
}

export interface Diagnostic {
  severity: "info" | "warning" | "error";
  code: string;
  message: string;
  line?: number;
  column?: number;
  sourceName?: string;
  sourceKind?: "lua" | "typescript";
}

export interface ConvertOptions {
  mode: ConversionMode;
  sourceName?: string;
  runtimeImport?: string;
  /** Explicitly select the inspected pure-table class contract. Other globals remain unverified. */
  classContract?: import("./class-contract.js").ClassContract;
  /** Diagnostic tooling only. Blocked previews are not publishable output. */
  includeBlockedPreview?: boolean;
  migrationProfile?: MigrationProfile;
}

export interface ConvertResult {
  code: string;
  blocked: boolean;
  previewCode?: string;
  diagnostics: Diagnostic[];
  stats: {
    statements: number;
    functions: number;
    tables: number;
  };
}
