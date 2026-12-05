// run_script (code mode): the sandbox, its limits, parity with the direct
// tools, isolation between callers, and both transports.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createVerseServer, createHttpHandler } from "../dist/index.js";
import { startMockVerse } from "./mock-verse.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "dist", "cli.js");
const PUBLIC = "https://verse.example.com";
const text = (r) => r.content.map((c) => c.text).join("\n");
const dir = mkdtempSync(join(tmpdir(), "verse-mcp-cm-"));
const glb = join(dir, "villa.glb");
writeFileSync(glb, Buffer.concat([Buffer.from("glTF"), Buffer.alloc(2048)]));
let mock;
const open = [];

async function connect(opts) {
  const server = createVerseServer({ baseUrl: opts.baseUrl ?? mock.url, credentials: opts.credentials ?? {}, allowLocalFiles: opts.allowLocalFiles ?? true, pollIntervalMs: 10, publicBaseUrl: PUBLIC, onToolCall: opts.onToolCall });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const c = new Client({ name: "t", version: "0" });
  await c.connect(b);
  open.push(c);
  return c;
}
const run = (c, code, extra = {}) => c.callTool({ name: "run_script", arguments: { code, ...extra } }, undefined, { timeout: 120000 });

before(async () => {
  mock = await startMockVerse();
});
after(async () => {
  for (const c of open) await c.close();
  await mock?.close();
});

test("lists run_script with the generated API declaration", async () => {
  const c = await connect({ credentials: { token: mock.TOKEN } });
  const { tools } = await c.listTools();
  assert.equal(tools.length, 13);
  const rs = tools.find((t) => t.name === "run_script");
  assert.equal(rs.title, "Run a script against the Verse API");
  for (const fn of ["uploadScene", "getSceneStatus", "createUploadLink", "getUploadLinkStatus", "listScenes", "getEmbedCode", "createShareLink", "revokeShareLink", "setCameraPath", "listCameraPaths", "deleteCameraPath", "resetAutoCameraPath"]) {
    assert.match(rs.description, new RegExp(`\\b${fn}\\(a:`), fn);
  }
  const decl = rs.description.slice(rs.description.indexOf("declare const verse"), rs.description.indexOf("\n\nExample"));
  assert.ok(decl.length < 6000, `declaration is ${decl.length} chars`);
  assert.deepEqual(Object.keys(rs.inputSchema.properties).sort(), ["code", "timeout_seconds"]);
  assert.deepEqual(Object.keys(rs.outputSchema.properties).sort(), ["calls", "logs", "result", "truncated"]);
});

test("happy path: upload from a URL, wait, camera path, private share link, in one call", async () => {
  const c = await connect({ credentials: { token: mock.TOKEN } });
  const progress = [];
  const r = await c.callTool(
    {
      name: "run_script",
      arguments: {
        timeout_seconds: 900,
        code: `
          const up = await verse.uploadScene({ source: "https://cdn.example.com/villa.glb", name: "villa", wait_seconds: 600 });
          if (up.status !== "done") return { sceneId: up.scene, status: up.status };
          console.log("built", up.scene);
          await verse.setCameraPath({ scene: up.scene, name: "Tour", keys: [{ p: [0, 1.6, 0], f: [0, 0, -1] }, { p: [0, 1.6, -4], f: [1, 0, 0], hold: 1 }] });
          const s = await verse.createShareLink({ scene: up.scene, visibility: "private" });
          return { link: s.link, sceneId: up.scene };`,
      },
    },
    undefined,
    { onprogress: (p) => progress.push(p), timeout: 120000 },
  );
  assert.ok(!r.isError, text(r));
  const out = r.structuredContent;
  assert.match(out.result.sceneId, /^villa-\d+$/);
  assert.match(out.result.link, /^https:\/\/verse\.example\.com\/.*share=b{32}/);
  assert.deepEqual(out.calls.map((x) => x.tool), ["upload_scene", "set_camera_path", "create_share_link"]);
  assert.ok(out.calls.every((x) => x.ok && typeof x.ms === "number"));
  assert.deepEqual(out.logs, [`built ${out.result.sceneId}`]);
  assert.equal(out.truncated, false);
  assert.ok(progress.length >= 3, "progress notifications arrive while the script runs");
  for (let i = 1; i < progress.length; i++) assert.ok(progress[i].progress > progress[i - 1].progress, "progress only goes up");
  assert.ok(!JSON.stringify(r).includes(mock.TOKEN), "the credential is never echoed");
  assert.ok(!JSON.stringify(r).includes(mock.url), "links carry the public origin");
});

test("parity: verse.<fn>(args) returns exactly what the tool returns", async () => {
  // Two fresh origins walked through the same steps: one by direct tool calls, one by a script.
  const a = await startMockVerse();
  const b = await startMockVerse();
  try {
    const steps = [
      ["upload_scene", { source: "https://cdn.example.com/p.glb", name: "par", wait_seconds: 30 }],
      ["get_scene_status", { scene: "par-000000000001" }],
      ["create_upload_link", { name: "drop", as: "product" }],
      ["get_upload_link_status", { link: "d".repeat(22) }],
      ["get_upload_link_status", { link: "e".repeat(22) }],
      ["list_scenes", { limit: 5 }],
      ["create_share_link", { scene: "par-000000000001", visibility: "private" }],
      ["revoke_share_link", { scene: "par-000000000001" }],
      ["revoke_share_link", { scene: "par-000000000001", share_id: "0ca2f454" }],
      ["get_embed_code", { scene: "par-000000000001", aspect: "1:1" }],
      ["set_camera_path", { scene: "par-000000000001", keys: [{ p: [0, 1.6, 0], f: [0, 0, -1] }, { p: [1, 1.6, 0], f: [0, 0, -1] }], make_default: true }],
      ["list_camera_paths", { scene: "par-000000000001" }],
      ["reset_auto_camera_path", { scene: "par-000000000001" }],
      ["delete_camera_path", { scene: "par-000000000001", path_id: "p1abc" }],
      ["delete_camera_path", { scene: "par-000000000001", path_id: "nope" }],
      ["set_camera_path", { scene: "par-000000000001", keys: [{ p: [0, 0, 0], f: [0, 0, 1] }] }],
    ];
    const direct = await connect({ baseUrl: a.url, credentials: { token: a.TOKEN } });
    const want = [];
    for (const [tool, args] of steps) {
      const r = await direct.callTool({ name: tool, arguments: args }, undefined, { timeout: 60000 });
      want.push(r.isError ? { error: text(r) } : { ok: r.structuredContent });
    }
    const viaScript = await connect({ baseUrl: b.url, credentials: { token: b.TOKEN } });
    const fn = (t) => t.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());
    const code = `const out = [];\nfor (const [f, args] of ${JSON.stringify(steps.map(([t, x]) => [fn(t), x]))}) {\n  try { out.push({ ok: await verse[f](args) }); } catch (e) { out.push({ error: e.message }); }\n}\nreturn out;`;
    const r = await run(viaScript, code);
    assert.ok(!r.isError, text(r));
    const got = r.structuredContent.result;
    for (let i = 0; i < steps.length; i++) assert.deepEqual(got[i], want[i], `step ${i} ${steps[i][0]}`);
    // Every tool is covered.
    const { tools } = await direct.listTools();
    assert.deepEqual(new Set(steps.map((s) => s[0])), new Set(tools.map((t) => t.name).filter((n) => n !== "run_script")));
    assert.ok(want.some((w) => w.error) && want.some((w) => w.ok), "both success and error parity are exercised");
  } finally {
    await a.close();
    await b.close();
  }
});

test("sandbox escapes fail closed", async () => {
  const c = await connect({ credentials: { token: mock.TOKEN } });
  const fails = async (code, re, extra) => {
    const r = await run(c, code, extra);
    assert.equal(r.isError, true, `${code}: ${text(r)}`);
    if (re) assert.match(text(r), re, code);
    return r;
  };
  await fails("return process.env", /process.*not defined/);
  await fails("return require('fs')", /require.*not defined/);
  await fails("return await import('node:fs')", /could not load module/);
  await fails("return await fetch('https://example.com')", /fetch.*not defined/);
  await fails('return globalThis.constructor.constructor("return process")()', /not available|not defined/);
  await fails('return Function("return 1")()', /not available/);
  await fails('return (async function(){}).constructor("return 1")()', /not available/);
  await fails("return eval('1+1')", /eval.*not defined/);
  await fails("setTimeout(() => {}, 1); return 1", /setTimeout.*not defined/);
  const g = await run(c, "return [typeof process, typeof require, typeof fetch, typeof setTimeout, typeof setInterval, typeof eval, typeof WebAssembly, typeof __verse_call, Object.keys(globalThis).length]");
  assert.deepEqual(g.structuredContent.result, ["undefined", "undefined", "undefined", "undefined", "undefined", "undefined", "undefined", "undefined", 0]);

  // Prototype pollution on returned objects stays in the guest.
  const p = await run(c, `
    const r = await verse.listScenes({});
    r.__proto__.polluted = "yes"; Object.prototype.polluted2 = "yes"; Array.prototype.polluted3 = "yes";
    JSON.parse = () => ({ hijacked: true });
    const again = await verse.listScenes({});
    return JSON.parse('{"__proto__": {"polluted": "host"}, "total": ' + again.total + '}');`);
  assert.ok(!p.isError, text(p));
  assert.equal({}.polluted, undefined);
  assert.equal({}.polluted2, undefined);
  assert.equal([].polluted3, undefined);
  assert.equal(Object.getPrototypeOf(p.structuredContent.result), Object.prototype);
  const after = await c.callTool({ name: "list_scenes", arguments: {} });
  assert.ok(!after.isError && Array.isArray(after.structuredContent.scenes));
  assert.equal({}.polluted, undefined);

  // CPU, memory, stack.
  const t0 = Date.now();
  await fails("while (true) {}", /CPU time/);
  assert.ok(Date.now() - t0 < 10000, "the CPU interrupt stops a spin quickly");
  await fails("const a = new ArrayBuffer(1024 * 1024 * 1024); return a.byteLength", /out of memory/);
  await fails("const s = []; for (;;) s.push('x'.repeat(1 << 20)); ", /out of memory|CPU time/);
  await fails("function f(n) { return f(n + 1) + 1 } return f(0)", /stack/i);

  // 51 calls: the 51st is refused, 50 complete.
  const cap = await fails("for (let i = 0; i < 51; i++) await verse.getEmbedCode({ scene: 'abc-123' }); return 1", /limit of 50 verse calls/);
  assert.equal(cap.structuredContent.calls.length, 50);

  // Result and log caps.
  const big = await run(c, "return 'x'.repeat(70 * 1024)");
  assert.ok(!big.isError);
  assert.equal(big.structuredContent.truncated, true);
  assert.equal(big.structuredContent.result, null);
  assert.match(text(big), /64 KB cap/);
  const logs = await run(c, "for (let i = 0; i < 1000; i++) console.log('line ' + i); return 'done'");
  assert.equal(logs.structuredContent.truncated, true);
  assert.equal(logs.structuredContent.logs.length, 200);
  assert.equal(logs.structuredContent.result, "done");
  const wide = await run(c, "for (let i = 0; i < 50; i++) console.log('y'.repeat(1000)); return 1");
  assert.equal(wide.structuredContent.truncated, true);
  assert.ok(wide.structuredContent.logs.join("\n").length <= 16 * 1024);

  // Wall clock: a promise that never settles.
  const t1 = Date.now();
  await fails("await new Promise(() => {}); return 1", /time limit/, { timeout_seconds: 2 });
  assert.ok(Date.now() - t1 < 6000);

  // Non-Error throws and values that are not JSON.
  await fails("throw 5", /non-Error value: 5/);
  await fails("throw { code: 7 }", /non-Error value: \{"code":7\}/);
  await fails("throw null", /non-Error value: null/);
  await fails("throw Symbol('s')", /non-Error value: Symbol\(s\)/);
  await fails("return () => 1", /returned a function/);
  await fails("return Symbol('x')", /returned a symbol/);
  await fails("const o = {}; o.self = o; return o", /not JSON-serialisable/);
  await fails("return 10n", /returned a bigint/);
  await fails("this is not javascript", /SyntaxError/);
  await fails("const e = new Error('x'); Object.defineProperty(e, 'message', { get() { for (;;) {} } }); throw e;", /CPU time/);
  const tamper = await run(c, "Promise.resolve = () => ({ then() {} }); Promise.prototype.then = function () {}; return 1");
  assert.equal(tamper.structuredContent.result, 1, "patching Promise in the script does not hide the result");
  // The host keeps serving after all of that.
  const ok = await run(c, "return 1 + 1");
  assert.equal(ok.structuredContent.result, 2);
});

test("errors carry the script line and the calls that completed", async () => {
  const c = await connect({ credentials: { token: mock.TOKEN } });
  const r = await run(c, `const ls = await verse.listScenes({ limit: 1 });\nconst e = await verse.getEmbedCode({ scene: ls.scenes[0].id });\nawait verse.deleteCameraPath({ scene: ls.scenes[0].id, path_id: "missing" });\nreturn 1;`);
  assert.equal(r.isError, true);
  assert.match(text(r), /failed at line 3/);
  assert.match(text(r), /list_scenes \(ok\), get_embed_code \(ok\), delete_camera_path \(failed\)/);
  assert.deepEqual(r.structuredContent.calls.map((x) => [x.tool, x.ok]), [["list_scenes", true], ["get_embed_code", true], ["delete_camera_path", false]]);
  const bad = await run(c, "\n\nawait verse.setCameraPath({ scene: 'abc-123', keys: [] });");
  assert.match(text(bad), /line 3: MCP error -32602: Input validation error/);
  const thrown = await run(c, "await verse.listScenes({});\nthrow new Error('stop here');");
  assert.match(text(thrown), /line 2: stop here/);
  assert.deepEqual(thrown.structuredContent.calls.map((x) => x.tool), ["list_scenes"]);
});

test("isolation: different credentials see neither each other's data nor globals; nothing persists", async () => {
  const a = await connect({ credentials: { token: mock.TOKEN } });
  const b = await connect({ credentials: { token: "c".repeat(64) } });
  const [ra, rb] = await Promise.all([
    run(a, "globalThis.mine = 'A'; await sleep(300); const s = await verse.listScenes({}); return { other: typeof globalThis.theirs, total: s.total }"),
    run(b, "globalThis.theirs = 'B'; await sleep(300); try { await verse.listScenes({}); return 'leak'; } catch (e) { return { other: typeof globalThis.mine, error: e.message }; }"),
  ]);
  assert.ok(!ra.isError, text(ra));
  assert.ok(!rb.isError, text(rb));
  assert.equal(ra.structuredContent.result.other, "undefined");
  assert.ok(ra.structuredContent.result.total >= 1);
  assert.equal(rb.structuredContent.result.other, "undefined");
  assert.match(rb.structuredContent.result.error, /rejected the Verse credential/);
  await run(a, "globalThis.kept = 1; Object.prototype.kept2 = 1; return 1");
  const again = await run(a, "return [typeof kept, typeof ({}).kept2]");
  assert.deepEqual(again.structuredContent.result, ["undefined", "undefined"]);
});

test("one script at a time per account; others are told to retry", async () => {
  const a = await connect({ credentials: { token: mock.TOKEN } });
  const a2 = await connect({ credentials: { token: mock.TOKEN } });
  const slow = run(a, "await sleep(800); return 'first'");
  await new Promise((r) => setTimeout(r, 100));
  const busy = await run(a2, "return 'second'");
  assert.equal(busy.isError, true);
  assert.match(text(busy), /already running for this account.*retry/);
  assert.equal((await slow).structuredContent.result, "first");
  assert.equal((await run(a2, "return 'third'")).structuredContent.result, "third");
});

test("process-wide cap: the fifth concurrent script is told to retry", async () => {
  const cs = await Promise.all([1, 2, 3, 4, 5].map((i) => connect({ credentials: { token: String(i).repeat(64) } })));
  const four = cs.slice(0, 4).map((c) => run(c, "await sleep(800); return 1"));
  await new Promise((r) => setTimeout(r, 100));
  const fifth = await run(cs[4], "return 1");
  assert.equal(fifth.isError, true);
  assert.match(text(fifth), /retry in a few seconds/);
  for (const r of await Promise.all(four)) assert.equal(r.structuredContent.result, 1);
});

test("without credentials verse.* gives the same sign-in error as the direct tool", async () => {
  const c = await connect({ credentials: {} });
  for (const [tool, fn, args] of [["list_scenes", "listScenes", {}], ["create_upload_link", "createUploadLink", {}], ["set_camera_path", "setCameraPath", { scene: "abc-123", keys: [{ p: [0, 0, 0], f: [0, 0, 1] }, { p: [1, 0, 0], f: [0, 0, 1] }] }]]) {
    const direct = await c.callTool({ name: tool, arguments: args });
    assert.equal(direct.isError, true);
    const r = await run(c, `try { await verse.${fn}(${JSON.stringify(args)}); return null; } catch (e) { return e.message; }`);
    assert.equal(r.structuredContent.result, text(direct), tool);
  }
});

test("hosted rules hold inside a script: no local files; nested calls are counted with their own label", async () => {
  const labels = [];
  const handler = createHttpHandler({ baseUrl: mock.url, pollIntervalMs: 10, onToolCall: (t) => labels.push(t) });
  const srv = createServer((req, res) => void handler(req, res));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const c = new Client({ name: "t", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${srv.address().port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${mock.TOKEN}` } } }));
  try {
    const { tools } = await c.listTools();
    assert.ok(tools.some((t) => t.name === "run_script"));
    assert.match(tools.find((t) => t.name === "run_script").description, /cannot read local files/);
    const direct = await c.callTool({ name: "upload_scene", arguments: { source: glb } });
    assert.equal(direct.isError, true);
    labels.length = 0;
    const r = await run(c, `try { await verse.uploadScene({ source: ${JSON.stringify(glb)} }); return "read"; } catch (e) { return e.message; }`);
    assert.equal(r.structuredContent.result, text(direct));
    assert.match(r.structuredContent.result, /cannot read local files/);
    const two = await run(c, "await verse.listScenes({}); await verse.getEmbedCode({ scene: 'abc-123' }); return 1");
    assert.ok(!two.isError, text(two));
    assert.deepEqual(labels, ["run_script", "run_script>upload_scene", "run_script", "run_script>list_scenes", "run_script>get_embed_code"]);
  } finally {
    await c.close();
    await new Promise((r) => srv.close(r));
  }
});

test("stdio and the hosted HTTP server (CLI) both expose run_script", async () => {
  const stdio = new Client({ name: "t", version: "0" });
  await stdio.connect(new StdioClientTransport({ command: "node", args: [cli], env: { PATH: process.env.PATH, VERSE_BASE_URL: mock.url, VERSE_API_KEY: mock.TOKEN }, stderr: "pipe" }));
  const port = 43881;
  const proc = spawn("node", [cli, "--http", "--port", String(port)], { env: { PATH: process.env.PATH, VERSE_BASE_URL: mock.url }, stdio: "ignore" });
  try {
    const r1 = await run(stdio, `const up = await verse.uploadScene({ source: ${JSON.stringify(glb)}, name: "stdiolocal", wait_seconds: 60 }); return up.status;`);
    assert.ok(!r1.isError, text(r1));
    assert.equal(r1.structuredContent.result, "done", "the local server may read local files from a script");
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) break; } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    const http = new Client({ name: "t", version: "0" });
    await http.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${mock.TOKEN}` } } }));
    const { tools } = await http.listTools();
    assert.equal(tools.length, 13);
    const r2 = await run(http, "const s = await verse.listScenes({ limit: 1 }); return s.scenes.length");
    assert.equal(r2.structuredContent.result, 1);
    await http.close();
  } finally {
    await stdio.close();
    proc.kill();
  }
});

// ── worker thread: a bad script costs only its own worker ──────────────────

test("worker: an infinite loop is stopped at the limit and the next call works", async () => {
  const c = await connect({ credentials: { token: mock.TOKEN } });
  const t0 = Date.now();
  const r = await run(c, "while (true) {}", { timeout_seconds: 1 });
  assert.equal(r.isError, true);
  assert.match(text(r), /time limit|CPU time/);
  assert.ok(Date.now() - t0 < 8000, `took ${Date.now() - t0} ms`);
  const next = await run(c, "const s = await verse.listScenes({}); return s.total");
  assert.ok(!next.isError, text(next));
  assert.ok(next.structuredContent.result >= 1);
});

test("worker: a script waiting past its wall clock is stopped and the server keeps serving", async () => {
  const c = await connect({ credentials: { token: mock.TOKEN } });
  const r = await run(c, "await sleep(30000); return 1", { timeout_seconds: 1 });
  assert.equal(r.isError, true);
  assert.match(text(r), /1 s time limit/);
  assert.equal((await run(c, "return 2")).structuredContent.result, 2);
});

test("worker: a memory blow-up is contained", async () => {
  const c = await connect({ credentials: { token: mock.TOKEN } });
  const rss0 = process.memoryUsage().rss;
  const r = await run(c, "const a = []; while (true) a.push('x'.repeat(1 << 20) + a.length);");
  assert.equal(r.isError, true);
  assert.match(text(r), /out of memory|CPU time|stopped unexpectedly/i);
  assert.ok(process.memoryUsage().rss - rss0 < 400 * 1024 * 1024);
  assert.equal((await run(c, "return 'alive'")).structuredContent.result, "alive");
});

test("worker: a thrown error is returned cleanly", async () => {
  const c = await connect({ credentials: { token: mock.TOKEN } });
  const r = await run(c, "const x = 1;\nthrow new TypeError('bad thing');");
  assert.equal(r.isError, true);
  assert.match(text(r), /line 2: TypeError: bad thing/);
  assert.deepEqual(r.structuredContent.logs, []);
});

test("worker: tool calls from the script are proxied, counted and capped", async () => {
  const seen = [];
  const c = await connect({ credentials: { token: mock.TOKEN }, onToolCall: (n) => seen.push(n) });
  const r = await run(c, "await verse.listScenes({}); await verse.listScenes({}); return 1");
  assert.ok(!r.isError, text(r));
  assert.equal(r.structuredContent.calls.length, 2);
  assert.equal(seen.filter((n) => n === "run_script>list_scenes").length, 2);
  const capped = await run(c, "let n = 0; try { for (let i = 0; i < 60; i++) { await verse.listScenes({}); n++; } } catch (e) { return { n, e: e.message }; }");
  assert.equal(capped.structuredContent.result.n, 50);
  assert.match(capped.structuredContent.result.e, /limit of 50 verse calls/);
});

test("worker: concurrent scripts do not share state and a killed one does not disturb another", async () => {
  const a = await connect({ credentials: { token: mock.TOKEN } });
  const b = await connect({ credentials: { token: "d".repeat(64) } });
  const [ra, rb] = await Promise.all([
    run(a, "globalThis.v = 'A'; await sleep(1500); return typeof globalThis.w"),
    run(b, "while (true) {}", { timeout_seconds: 1 }),
  ]);
  assert.equal(ra.structuredContent.result, "undefined");
  assert.equal(rb.isError, true);
});

test("worker: the guest sees no process, require or environment", async () => {
  const c = await connect({ credentials: { token: mock.TOKEN } });
  const r = await run(c, "return [typeof process, typeof require, typeof globalThis.Worker, typeof fetch]");
  assert.deepEqual(r.structuredContent.result, ["undefined", "undefined", "undefined", "undefined"]);
});
