// Worker-thread entry for run_script. The QuickJS sandbox runs here; every
// verse.* call is proxied to the main thread, which runs the real tool handler
// with the caller's own credentials and context.
import { parentPort, workerData } from "node:worker_threads";
import { runIsolated, useCompiledEngine } from "./sandbox.js";
import type { ToolResult } from "./codemode-shared.js";

const port = parentPort!;
const { code, timeoutSeconds, tools, wasm } = workerData as { code: string; timeoutSeconds: number; tools: string[]; wasm: WebAssembly.Module };
if (wasm) useCompiledEngine(wasm);

let nextId = 0;
const waiting = new Map<number, (r: { result?: ToolResult; error?: string }) => void>();
port.on("message", (m: { t: string; id: number; result?: ToolResult; error?: string }) => {
  if (m.t !== "reply") return;
  const w = waiting.get(m.id);
  waiting.delete(m.id);
  w?.({ result: m.result, error: m.error });
});

runIsolated({
  code,
  timeoutSeconds,
  tools,
  onProgress: (msg) => port.postMessage({ t: "progress", msg }),
  invoke: (tool, args) =>
    new Promise<ToolResult>((resolve, reject) => {
      const id = ++nextId;
      waiting.set(id, (r) => (r.error !== undefined ? reject(new Error(r.error)) : resolve(r.result!)));
      port.postMessage({ t: "call", id, tool, args });
    }),
}).then(
  (outcome) => port.postMessage({ t: "done", outcome }),
  (e) => port.postMessage({ t: "done", outcome: { ok: false, result: null, logs: [], calls: [], truncated: false, error: { message: e instanceof Error ? e.message : String(e) }, notes: [] } }),
);
