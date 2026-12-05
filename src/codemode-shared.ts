// Limits and plain types shared by the server side and the worker thread.
export const LIMITS = {
  codeChars: 20_000,
  defaultTimeoutS: 120,
  maxTimeoutS: 900,
  memoryBytes: 32 * 1024 * 1024,
  stackBytes: 512 * 1024,
  cpuMs: 2_000,
  calls: 50,
  logLines: 200,
  logBytes: 16 * 1024,
  resultBytes: 64 * 1024,
  sleepMs: 30_000,
  argBytes: 1024 * 1024,
  perProcess: 4,
  perAccount: 1,
  /** Extra time the parent waits after the script's own wall clock before killing the worker. */
  killGraceMs: 3_000,
  workerHeapMb: 128,
  workerYoungMb: 16,
  workerStackMb: 4,
} as const;

export type ToolResult = { content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };

/** snake_case tool name -> camelCase function name. */
export const fnName = (tool: string) => tool.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

export interface CallRecord {
  tool: string;
  ms: number;
  ok: boolean;
}

export interface ScriptOutcome {
  ok: boolean;
  result: unknown;
  logs: string[];
  calls: CallRecord[];
  truncated: boolean;
  /** Present when ok is false. */
  error?: { message: string; line?: number };
  /** Notes for the text answer (caps hit). */
  notes: string[];
}

