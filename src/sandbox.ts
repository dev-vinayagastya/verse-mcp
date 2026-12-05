// The QuickJS sandbox itself. It runs inside a worker thread (see
// codemode-worker.ts); tool calls leave it through `invoke`, which the worker
// proxies to the main thread.
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { newQuickJSWASMModuleFromVariant, newVariant, type QuickJSContext, type QuickJSDeferredPromise, type QuickJSHandle, type QuickJSRuntime } from "quickjs-emscripten-core";
import releaseSync from "@jitl/quickjs-wasmfile-release-sync";
import { LIMITS, fnName, type CallRecord, type ScriptOutcome, type ToolResult } from "./codemode-shared.js";

// ── the sandbox ────────────────────────────────────────────────────────────

export interface SandboxOptions {
  code: string;
  timeoutSeconds: number;
  tools: string[];
  invoke: (tool: string, args: unknown, signal: AbortSignal, onProgress: (message: string) => void) => Promise<ToolResult>;
  onProgress?: (message: string) => void;
  signal?: AbortSignal;
}

/** The compiled engine can be handed in by the parent so each worker skips compiling it. */
export function useCompiledEngine(m: WebAssembly.Module) {
  compiled = Promise.resolve(m);
}

// The engine's WebAssembly is compiled once per process; every script gets its
// own instance (its own linear memory), which is dropped when the script ends.
let compiled: Promise<WebAssembly.Module> | null = null;
export const wasmModule = (): Promise<WebAssembly.Module> =>
  (compiled ??= readFile(createRequire(import.meta.url).resolve("@jitl/quickjs-wasmfile-release-sync/wasm"))
    .then((b) => WebAssembly.compile(b))
    .catch((e) => {
      compiled = null;
      throw e;
    }));
const quiet = () => {};
/**
 * The engine's own allocation counter cannot see the size of every block in
 * this build, so the hard ceiling is the instance's linear memory: the 16 MB
 * the engine starts with plus the script allowance, never grown past that.
 */
const PAGE = 65536;
const BASE_BYTES = 16 * 1024 * 1024;
export const INSTANCE_MAX_BYTES = BASE_BYTES + LIMITS.memoryBytes;
const freshVariant = () =>
  newVariant(releaseSync as any, {
    wasmModule,
    wasmMemory: new WebAssembly.Memory({ initial: BASE_BYTES / PAGE, maximum: INSTANCE_MAX_BYTES / PAGE }),
    emscriptenModule: { print: quiet, printErr: quiet } as any,
  });

const BOOTSTRAP = String.raw`(function (call, log, sleepHost, done, fail, names) {
  "use strict";
  const stringify = JSON.stringify, parse = JSON.parse, isArray = Array.isArray;
  const ErrorCtor = Error, StringCtor = String, freeze = Object.freeze;
  const resolveP = Promise.resolve.bind(Promise), thenP = Promise.prototype.then;
  const verse = {};
  for (const pair of parse(names)) {
    const tool = pair[1];
    verse[pair[0]] = async function (args) {
      const where = new ErrorCtor("");
      let text;
      try {
        text = stringify(args === undefined ? {} : args);
      } catch (e) {
        where.message = "verse." + pair[0] + ": the arguments are not JSON-serialisable (" + StringCtor(e && e.message) + ")";
        throw where;
      }
      let reply;
      try {
        reply = await call(tool, text === undefined ? "{}" : text);
      } catch (m) {
        where.message = StringCtor(m);
        where.tool = tool;
        throw where;
      }
      return parse(reply);
    };
  }
  const fmt = (v) => {
    if (typeof v === "string") return v;
    try { const s = stringify(v); return s === undefined ? StringCtor(v) : s; } catch (e) { try { return StringCtor(v); } catch (e2) { return "[unprintable]"; } }
  };
  const write = (...a) => { log(a.map(fmt).join(" ")); };
  const g = globalThis;
  for (const k of ["eval"]) { try { delete g[k]; } catch (e) {} }
  const blocked = function () { throw new TypeError("creating code at run time is not available in scripts"); };
  for (const f of [function () {}, async function () {}, function* () {}, async function* () {}]) {
    try { Object.defineProperty(Object.getPrototypeOf(f), "constructor", { value: blocked, writable: false, configurable: false }); } catch (e) {}
  }
  try { blocked.prototype = Function.prototype; g.Function = blocked; } catch (e) {}
  Object.defineProperty(g, "verse", { value: freeze(verse), writable: false, configurable: false, enumerable: false });
  Object.defineProperty(g, "console", { value: freeze({ log: write, info: write, warn: write, error: write, debug: write }), writable: false, configurable: false, enumerable: false });
  Object.defineProperty(g, "sleep", { value: (ms) => sleepHost(Number(ms) || 0), writable: false, configurable: false, enumerable: false });
  const lineOf = (e) => { try { const m = /script\.js:(\d+)/.exec(StringCtor(e && e.stack)); return m ? Number(m[1]) : null; } catch (x) { return null; } };
  const describe = (e) => {
    try {
      if (e instanceof ErrorCtor) return stringify({ message: (e.name && e.name !== "Error" ? e.name + ": " : "") + StringCtor(e.message), line: lineOf(e) });
    } catch (x) {}
    let s;
    try { s = typeof e === "symbol" ? e.toString() : fmt(e); } catch (x) { s = "[unprintable]"; }
    return stringify({ message: "The script threw a non-Error value: " + StringCtor(s).slice(0, 300), line: null });
  };
  return function finish(p) {
    thenP.call(resolveP(p), (v) => {
      const t = typeof v;
      if (t === "function" || t === "symbol" || t === "bigint") { fail(stringify({ message: "The script returned a " + t + "; return a JSON value (object, array, string, number, boolean or null).", line: null })); return; }
      let s;
      try { s = stringify(v === undefined ? null : v); } catch (e) { fail(stringify({ message: "The script's return value is not JSON-serialisable: " + StringCtor(e && e.message), line: null })); return; }
      done(s === undefined ? "null" : s);
    }, (e) => fail(describe(e)));
  };
})`;

export async function runIsolated(o: SandboxOptions): Promise<ScriptOutcome> {
  const logs: string[] = [];
  const calls: CallRecord[] = [];
  const notes: string[] = [];
  let logBytes = 0;
  let logsTruncated = false;
  const started = Date.now();
  const wallMs = Math.max(1, Math.min(o.timeoutSeconds, LIMITS.maxTimeoutS)) * 1000;
  const deadline = started + wallMs;
  const abort = new AbortController();
  const onOuterAbort = () => abort.abort();
  o.signal?.addEventListener("abort", onOuterAbort, { once: true });

  let settle!: (v: { ok: true; json: string } | { ok: false; message: string; line?: number }) => void;
  const settled = new Promise<{ ok: true; json: string } | { ok: false; message: string; line?: number }>((r) => (settle = r));
  let finished = false;
  const finishOnce = (v: Parameters<typeof settle>[0]) => {
    if (finished) return;
    finished = true;
    settle(v);
  };

  const mod = await newQuickJSWASMModuleFromVariant(freshVariant());
  const rt: QuickJSRuntime = mod.newRuntime();
  rt.setMemoryLimit(LIMITS.memoryBytes);
  rt.setMaxStackSize(LIMITS.stackBytes);
  const ctx: QuickJSContext = rt.newContext();

  // CPU budget counts only time spent running guest code, not waiting on calls.
  let cpuMs = 0;
  let sliceStart = 0;
  let inGuest = false;
  let stop: string | null = null;
  let hitOom = false;
  rt.setInterruptHandler(() => {
    if (!inGuest) return false;
    if (stop) return true;
    if (cpuMs + (performance.now() - sliceStart) > LIMITS.cpuMs) stop = `The script used more than ${LIMITS.cpuMs / 1000} s of CPU time and was stopped; scripts are for chaining calls, not heavy computation.`;
    else if (Date.now() > deadline) stop = `The script ran past its ${Math.round(wallMs / 1000)} s time limit and was stopped.`;
    return !!stop;
  });
  const guest = <T>(fn: () => T): T => {
    if (inGuest) return fn();
    inGuest = true;
    sliceStart = performance.now();
    try {
      return fn();
    } finally {
      cpuMs += performance.now() - sliceStart;
      inGuest = false;
    }
  };
  const errorText = (h: QuickJSHandle): { message: string; line?: number } => {
    try {
      // Reading the error can run guest getters, so it runs under the CPU interrupt too.
      const v: any = guest(() => ctx.dump(h));
      const m = /script\.js:(\d+)/.exec(String(v?.stack ?? ""));
      const line = m ? Number(m[1]) : typeof v?.lineNumber === "number" && /script\.js/.test(String(v?.fileName)) ? v.lineNumber : undefined;
      const message = v && typeof v === "object" && "message" in v ? `${v.name && v.name !== "Error" ? `${v.name}: ` : ""}${v.message}` : `The script threw a non-Error value: ${String(v).slice(0, 300)}`;
      return { message, line };
    } catch {
      return { message: "The script failed." };
    } finally {
      h.dispose();
    }
  };
  const afterGuest = () => {
    if (stop) finishOnce({ ok: false, message: stop });
  };
  const pump = () => {
    if (finished) return;
    const r = guest(() => rt.executePendingJobs());
    if (r.error) {
      const e = errorText(r.error);
      if (!stop) finishOnce({ ok: false, message: e.message, line: e.line });
    }
    afterGuest();
  };

  const pending = new Set<QuickJSDeferredPromise>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const settleDeferred = (d: QuickJSDeferredPromise, ok: boolean, text: string) => {
    if (!pending.has(d)) return;
    pending.delete(d);
    if (!finished) {
      const s = ctx.newString(text);
      if (ok) d.resolve(s);
      else d.reject(s);
      s.dispose();
    }
    d.dispose();
    pump();
  };

  const allowed = new Set(o.tools);
  let started_calls = 0;
  const callFn = ctx.newFunction("call", (toolH, argsH) => {
    const d = ctx.newPromise();
    pending.add(d);
    const tool = ctx.typeof(toolH) === "string" ? ctx.getString(toolH) : "";
    const args = ctx.typeof(argsH) === "string" ? ctx.getString(argsH) : "";
    const reject = (msg: string) => queueMicrotask(() => settleDeferred(d, false, msg));
    if (!allowed.has(tool)) reject("Unknown Verse function.");
    else if (started_calls >= LIMITS.calls) reject(`The script reached the limit of ${LIMITS.calls} verse calls; split the work into several scripts.`);
    else if (args.length > LIMITS.argBytes) reject(`The arguments to ${tool} are larger than ${LIMITS.argBytes / 1024} KB.`);
    else {
      started_calls++;
      const n = started_calls;
      const t0 = Date.now();
      o.onProgress?.(`Call ${n}: ${tool}`);
      let parsed: unknown;
      try {
        parsed = JSON.parse(args);
      } catch {
        parsed = {};
      }
      o.invoke(tool, parsed, abort.signal, (m) => { if (!finished) o.onProgress?.(`Call ${n}: ${tool}: ${m}`); }).then(
        (r) => {
          const rec = { tool, ms: Date.now() - t0, ok: !r.isError };
          if (!finished) calls.push(rec);
          if (r.isError) settleDeferred(d, false, r.content.map((c) => c.text).join("\n") || `${tool} failed.`);
          else settleDeferred(d, true, JSON.stringify(r.structuredContent ?? {}));
        },
        (e) => {
          if (!finished) calls.push({ tool, ms: Date.now() - t0, ok: false });
          settleDeferred(d, false, e instanceof Error ? e.message : String(e));
        },
      );
    }
    return d.handle;
  });
  const logFn = ctx.newFunction("log", (h) => {
    if (logsTruncated) return;
    const line = ctx.typeof(h) === "string" ? ctx.getString(h) : "";
    if (logs.length >= LIMITS.logLines || logBytes + line.length > LIMITS.logBytes) {
      logsTruncated = true;
      notes.push(`Logs were cut at ${LIMITS.logLines} lines or ${LIMITS.logBytes / 1024} KB.`);
      return;
    }
    logs.push(line);
    logBytes += line.length + 1;
  });
  const sleepFn = ctx.newFunction("sleep", (h) => {
    const d = ctx.newPromise();
    pending.add(d);
    const ms = Math.max(0, Math.min(LIMITS.sleepMs, ctx.typeof(h) === "number" ? ctx.getNumber(h) || 0 : 0));
    const t = setTimeout(() => {
      timers.delete(t);
      settleDeferred(d, true, "");
    }, ms);
    timers.add(t);
    return d.handle;
  });
  const doneFn = ctx.newFunction("done", (h) => {
    finishOnce({ ok: true, json: ctx.typeof(h) === "string" ? ctx.getString(h) : "null" });
  });
  const failFn = ctx.newFunction("fail", (h) => {
    let v: { message?: string; line?: number | null } = {};
    try {
      v = JSON.parse(ctx.typeof(h) === "string" ? ctx.getString(h) : "{}");
    } catch {
      /* keep the default */
    }
    finishOnce({ ok: false, message: String(v.message ?? "The script failed."), line: typeof v.line === "number" ? v.line : undefined });
  });
  const namesH = ctx.newString(JSON.stringify(o.tools.map((t) => [fnName(t), t])));

  let finishH: QuickJSHandle | null = null;
  const heartbeat = setInterval(() => o.onProgress?.(`Script running, ${Math.round((Date.now() - started) / 1000)} s`), 10_000);
  const wall = setTimeout(() => {
    stop ??= `The script ran past its ${Math.round(wallMs / 1000)} s time limit and was stopped.`;
    finishOnce({ ok: false, message: stop });
  }, wallMs);

  try {
    const boot = guest(() => ctx.evalCode(BOOTSTRAP, "verse-api.js"));
    if (boot.error) throw new Error(`sandbox setup failed: ${errorText(boot.error).message}`);
    const made = guest(() => ctx.callFunction(boot.value, ctx.undefined, callFn, logFn, sleepFn, doneFn, failFn, namesH));
    boot.value.dispose();
    if (made.error) throw new Error(`sandbox setup failed: ${errorText(made.error).message}`);
    finishH = made.value;

    // The prefix sits on line 1 with the script so error line numbers match the script.
    const ev = guest(() => ctx.evalCode(`(async function main() {${o.code}\n})()`, "script.js"));
    if (ev.error) {
      const e = errorText(ev.error);
      finishOnce({ ok: false, message: stop ?? e.message, line: e.line });
    } else {
      const fin = guest(() => ctx.callFunction(finishH!, ctx.undefined, ev.value));
      ev.value.dispose();
      if (fin.error) finishOnce({ ok: false, ...errorText(fin.error) });
      else fin.value.dispose();
      afterGuest();
      pump();
    }
    if (o.signal?.aborted) finishOnce({ ok: false, message: "The request was cancelled." });
    const onAbort = () => finishOnce({ ok: false, message: "The request was cancelled." });
    o.signal?.addEventListener("abort", onAbort, { once: true });
    const out = await settled;
    o.signal?.removeEventListener("abort", onAbort);

    if (!out.ok) {
      hitOom = /out of memory/i.test(out.message);
      const message = hitOom ? `The script ran out of memory (limit ${LIMITS.memoryBytes / 1048576} MB).` : out.message;
      return { ok: false, result: null, logs, calls, truncated: logsTruncated, error: { message, ...(out.line ? { line: out.line } : {}) }, notes };
    }
    let truncated = logsTruncated;
    let result: unknown = null;
    if (Buffer.byteLength(out.json) > LIMITS.resultBytes) {
      truncated = true;
      notes.push(`The result was ${Math.ceil(Buffer.byteLength(out.json) / 1024)} KB, over the ${LIMITS.resultBytes / 1024} KB cap, so it was left out; return only the fields you need.`);
    } else {
      result = JSON.parse(out.json);
    }
    return { ok: true, result, logs, calls, truncated, notes };
  } catch (e) {
    return { ok: false, result: null, logs, calls, truncated: logsTruncated, error: { message: e instanceof Error ? e.message : String(e) }, notes };
  } finally {
    finished = true;
    clearInterval(heartbeat);
    clearTimeout(wall);
    for (const t of timers) clearTimeout(t);
    abort.abort();
    o.signal?.removeEventListener("abort", onOuterAbort);
    for (const d of pending) {
      try { d.dispose(); } catch { /* the instance is dropped below anyway */ }
    }
    pending.clear();
    for (const h of [finishH, callFn, logFn, sleepFn, doneFn, failFn, namesH]) {
      try { if (h?.alive) h.dispose(); } catch { /* ignore */ }
    }
    // After a stop or out-of-memory the guest heap can be mid-operation; the
    // whole instance is simply dropped instead of torn down object by object.
    if (!stop && !hitOom) try {
      ctx.dispose();
      rt.dispose();
    } catch {
      /* a leaked guest object only matters to this instance, which is discarded */
    }
  }
}
