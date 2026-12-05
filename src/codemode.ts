// Code mode: run a short script against the Verse tools inside a QuickJS
// WebAssembly sandbox. Every `verse.*` call inside the script goes back out to
// the same tool handler a direct call uses; values cross the boundary as JSON
// strings only.
import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import { getParseErrorMessage, normalizeObjectSchema, safeParseAsync } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { ZodTypeAny } from "zod";
import { LIMITS, fnName, type CallRecord, type ScriptOutcome, type ToolResult } from "./codemode-shared.js";
import { wasmModule } from "./sandbox.js";

export { LIMITS, fnName };
export type { CallRecord, ScriptOutcome, ToolResult };

export interface ToolSpec {
  name: string;
  title?: string;
  inputSchema?: Record<string, ZodTypeAny>;
  outputSchema?: Record<string, ZodTypeAny>;
  handler: (args: any, extra: any) => Promise<ToolResult>;
}

/**
 * Call a registered tool the way the MCP server does for tools/call: the
 * same input validation (defaults applied), the same handler, the same
 * output validation and the same error text. Never throws.
 */
export async function callTool(spec: ToolSpec, args: unknown, extra: unknown): Promise<ToolResult> {
  const fail = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });
  try {
    let parsed: unknown = undefined;
    if (spec.inputSchema) {
      const r = await safeParseAsync(normalizeObjectSchema(spec.inputSchema) as any, args ?? {});
      if (!r.success) throw new McpError(ErrorCode.InvalidParams, `Input validation error: Invalid arguments for tool ${spec.name}: ${getParseErrorMessage((r as any).error)}`);
      parsed = r.data;
    }
    const result = await spec.handler(parsed, extra);
    if (spec.outputSchema && !result.isError) {
      if (!result.structuredContent) throw new McpError(ErrorCode.InvalidParams, `Output validation error: Tool ${spec.name} has an output schema but no structured content was provided`);
      const r = await safeParseAsync(normalizeObjectSchema(spec.outputSchema) as any, result.structuredContent);
      if (!r.success) throw new McpError(ErrorCode.InvalidParams, `Output validation error: Invalid structured content for tool ${spec.name}: ${getParseErrorMessage((r as any).error)}`);
    }
    return result;
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
}

// ── TypeScript declaration of `verse`, generated from the zod schemas ──────

function tsType(s: ZodTypeAny): string {
  const d: any = (s as any)?._def ?? {};
  switch (d.typeName) {
    case "ZodString":
      return "string";
    case "ZodNumber":
      return "number";
    case "ZodBoolean":
      return "boolean";
    case "ZodNull":
      return "null";
    case "ZodEnum":
      return (d.values as string[]).map((v) => JSON.stringify(v)).join("|");
    case "ZodLiteral":
      return JSON.stringify(d.value);
    case "ZodOptional":
    case "ZodDefault":
      return tsType(d.innerType);
    case "ZodNullable":
      return `${tsType(d.innerType)}|null`;
    case "ZodArray": {
      const t = tsType(d.type);
      return /[|&]/.test(t) && !t.startsWith("{") ? `(${t})[]` : `${t}[]`;
    }
    case "ZodTuple":
      return `[${(d.items as ZodTypeAny[]).map(tsType).join(",")}]`;
    case "ZodUnion":
      return (d.options as ZodTypeAny[]).map(tsType).join("|");
    case "ZodObject":
      return tsObject(d.shape());
    case "ZodEffects":
      return tsType(d.schema);
    default:
      return "any";
  }
}

function tsObject(shape: Record<string, ZodTypeAny>): string {
  const fields = Object.entries(shape).map(([k, v]) => {
    const d: any = (v as any)._def;
    const opt = typeof (v as any).isOptional === "function" ? (v as any).isOptional() : false;
    const def = d?.typeName === "ZodDefault" ? `/*=${JSON.stringify(d.defaultValue())}*/` : "";
    return `${k}${opt ? "?" : ""}:${tsType(v)}${def}`;
  });
  return `{${fields.join(";")}}`;
}

/** A compact declaration of the `verse` global for the given tools. */
export function declarationFor(specs: ToolSpec[]): string {
  const lines = specs.map((s) => `  /** ${s.title ?? s.name} */\n  ${fnName(s.name)}(a:${s.inputSchema ? tsObject(s.inputSchema) : "{}"}):Promise<${s.outputSchema ? tsObject(s.outputSchema) : "{}"}>;`);
  return [
    "declare const verse:{",
    ...lines,
    "};",
    `declare function sleep(ms:number):Promise<void>; // at most ${LIMITS.sleepMs} ms per call`,
    "declare const console:{log(...a:any[]):void;info(...a:any[]):void;warn(...a:any[]):void;error(...a:any[]):void};",
  ].join("\n");
}

// ── concurrency ────────────────────────────────────────────────────────────

let runningTotal = 0;
const runningAccounts = new Set<string>();

/** A stable, non-reversible key for the caller's credential (never the credential itself). */
export function accountKeyOf(token?: string | null, apiKey?: string | null): string {
  const v = token || apiKey || "";
  return v ? createHash("sha256").update(v).digest("hex").slice(0, 24) : "anonymous";
}


// ── running a script ───────────────────────────────────────────────────────

export interface RunScriptOptions {
  code: string;
  timeoutSeconds: number;
  accountKey: string;
  /** Tool names callable from the script. */
  tools: string[];
  /** Run one tool through its real handler. */
  invoke: (tool: string, args: unknown, signal: AbortSignal, onProgress: (message: string) => void) => Promise<ToolResult>;
  /** Progress line for the client (heartbeat, call started, nested progress). */
  onProgress?: (message: string) => void;
  /** The caller's own cancellation. */
  signal?: AbortSignal;
}

export class BusyError extends Error {}

/**
 * Run `code` (the body of an async function) in a QuickJS sandbox inside its
 * own worker thread, terminated afterwards. Throws BusyError when the process
 * or the account is at its concurrency cap; every other failure, including a
 * killed or crashed worker, is reported in the outcome.
 */
export async function runScript(o: RunScriptOptions): Promise<ScriptOutcome> {
  if (runningAccounts.has(o.accountKey)) throw new BusyError("Another script is already running for this account; wait for it to finish and retry.");
  if (runningTotal >= LIMITS.perProcess) throw new BusyError("The server is running as many scripts as it allows right now; retry in a few seconds.");
  runningTotal++;
  runningAccounts.add(o.accountKey);
  try {
    return await runInWorker(o);
  } finally {
    runningTotal--;
    runningAccounts.delete(o.accountKey);
  }
}

async function runInWorker(o: RunScriptOptions): Promise<ScriptOutcome> {
  const fail = (message: string, notes: string[] = []): ScriptOutcome => ({ ok: false, result: null, logs: [], calls: [], truncated: false, error: { message }, notes });
  const wallMs = Math.max(1, Math.min(o.timeoutSeconds, LIMITS.maxTimeoutS)) * 1000;
  if (o.signal?.aborted) return fail("The request was cancelled.");
  let wasm: WebAssembly.Module;
  try {
    wasm = await wasmModule();
  } catch (e) {
    return fail(`sandbox setup failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  const worker = new Worker(new URL("./codemode-worker.js", import.meta.url), {
    workerData: { code: o.code, timeoutSeconds: o.timeoutSeconds, tools: o.tools, wasm },
    // The worker sees no environment variables; the guest inside it sees nothing at all.
    env: {},
    stdout: true,
    stderr: true,
    resourceLimits: { maxOldGenerationSizeMb: LIMITS.workerHeapMb, maxYoungGenerationSizeMb: LIMITS.workerYoungMb, stackSizeMb: LIMITS.workerStackMb },
  });
  worker.stdout.resume();
  worker.stderr.resume();

  const inflight = new AbortController();
  let calls = 0;
  let done = false;
  let finish!: (v: ScriptOutcome) => void;
  const outcome = new Promise<ScriptOutcome>((r) => (finish = r));
  const end = (v: ScriptOutcome) => {
    if (done) return;
    done = true;
    finish(v);
  };

  worker.on("message", (m: any) => {
    if (done || !m) return;
    if (m.t === "progress") o.onProgress?.(String(m.msg));
    else if (m.t === "done") end(m.outcome as ScriptOutcome);
    else if (m.t === "call") {
      const id = m.id as number;
      const tool = String(m.tool);
      const reply = (r: { result?: ToolResult; error?: string }) => {
        if (!done) worker.postMessage({ t: "reply", id, ...r });
      };
      if (!o.tools.includes(tool)) return reply({ error: "Unknown Verse function." });
      // The worker enforces the same cap; this one holds even if it did not.
      if (++calls > LIMITS.calls) return reply({ error: `The script reached the limit of ${LIMITS.calls} verse calls; split the work into several scripts.` });
      const n = calls;
      o.invoke(tool, m.args, inflight.signal, (p) => { if (!done) o.onProgress?.(`Call ${n}: ${tool}: ${p}`); }).then(
        (result) => reply({ result }),
        (e) => reply({ error: e instanceof Error ? e.message : String(e) }),
      );
    }
  });
  worker.on("error", (e: any) => {
    const oom = e?.code === "ERR_WORKER_OUT_OF_MEMORY" || /out of memory/i.test(String(e?.message));
    end(fail(oom ? `The script ran out of memory (limit ${LIMITS.memoryBytes / 1048576} MB).` : `The script's sandbox stopped unexpectedly: ${String(e?.message ?? e).slice(0, 300)}`));
  });
  worker.on("exit", () => end(fail("The script's sandbox stopped unexpectedly.")));

  const started = Date.now();
  const heartbeat = setInterval(() => o.onProgress?.(`Script running, ${Math.round((Date.now() - started) / 1000)} s`), 10_000);
  // The sandbox stops itself at the wall clock; this is the backstop for a worker that cannot.
  const kill = setTimeout(() => end(fail(`The script ran past its ${Math.round(wallMs / 1000)} s time limit and was stopped.`)), wallMs + LIMITS.killGraceMs);
  const onAbort = () => end(fail("The request was cancelled."));
  o.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    return await outcome;
  } finally {
    done = true;
    clearInterval(heartbeat);
    clearTimeout(kill);
    o.signal?.removeEventListener("abort", onAbort);
    inflight.abort();
    void worker.terminate().catch(() => {});
  }
}
