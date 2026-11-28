// 同一件事，换不同的 Agent 和模型各跑一遍，把结果摆在一张表里对比。
//
// 每个组合都在自己的临时目录里从零起一套中台（互不影响，崩了也不拖累别的），
// 走同一段“提问 → 拍板 → 接着干完”的流程，记下：是否跑通、起了几次进程、
// 用掉多少 Token、花了多久。最后打印表格，并写出 markdown 与 CSV 两份报告。
//
// 用法：
//   node scripts/agent-matrix.ts --dry                    只打印计划，不真的跑
//   node scripts/agent-matrix.ts --only opencode          只跑某个 Agent
//   node scripts/agent-matrix.ts --matrix my-matrix.json  换一份组合清单
//   node scripts/agent-matrix.ts --out .                  报告写到哪里（默认当前目录）
//
// 组合清单（JSON）长这样：
//   { "timeoutSec": 180, "prompt": "…任务…",
//     "cells": [ { "use": "claude", "model": "claude-haiku-5-5" },
//                { "use": "opencode", "model": "deepseek/deepseek-v4-pro" } ] }

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir, cpus } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

type Cell = {
  use: string;
  model?: string;
  effort?: string;
  program?: string;
  command?: string[];
  label?: string;
};
type Spec = { timeoutSec?: number; prompt: string; cells: Cell[] };
type Result = {
  label: string;
  use: string;
  model: string;
  effort: string;
  ok: boolean;
  launches: number;
  runs: number;
  resumed: boolean | null;
  ms: number;
  usage: unknown;
  error?: string;
};

const DEFAULT_PROMPT =
  '这是有限的接入测试，只读给出的资料文件，不执行其他动作。answers 为空时，第一行只写“问了一个问题”，附 agent-autoloop 代码块 {"ask":[{"title":"选一个颜色","text":"试跑","options":["蓝色","绿色"],"key":"color"}]}。answers 不为空时，最后一条消息只写“你选了绿色，试跑通过”，不要再提问。';
const DONE_TEXT = "你选了绿色，试跑通过";

// —— 子进程：跑一个组合 ——
if (process.argv.includes("--cell")) {
  const cell = JSON.parse(process.argv[process.argv.indexOf("--cell") + 1]) as Cell & {
    prompt: string;
    timeoutSec: number;
  };
  const home = mkdtempSync(join(tmpdir(), `agent-matrix-${cell.use}-`));
  process.env.AGENT_AUTOLOOP_HOME = home;
  process.env.AGENT_AUTOLOOP_RULES = join(home, "rules.json");
  mkdirSync(join(home, "work"));
  writeFileSync(
    process.env.AGENT_AUTOLOOP_RULES,
    JSON.stringify({
      sources: { app: { name: "矩阵" } },
      agents: {
        real: {
          name: cell.label ?? cell.use,
          worker: "test",
          use: cell.use,
          access: "read",
          timeout: cell.timeoutSec,
          ...(cell.model ? { model: cell.model } : {}),
          ...(cell.effort ? { effort: cell.effort } : {}),
          ...(cell.program ? { program: cell.program } : {}),
          ...(cell.command ? { command: cell.command } : {}),
        },
      },
      channels: {},
      rules: [
        {
          name: "矩阵",
          when: { source: "app", types: ["test"] },
          to: "real",
          cwd: join(home, "work"),
          prompt: cell.prompt,
        },
      ],
    }),
  );
  const { adapterFor } = await import("../worker/agents.ts");
  const adapter = await adapterFor(cell.use);
  const launch = adapter.command;
  let launches = 0;
  // 三轮上限：够走完“提问 → 拍板 → 收尾”，再跑就是死循环。
  adapter.command = (turn) => {
    assert.ok(++launches <= 3, "已用完三轮额度");
    return launch(turn);
  };
  const hub = await import("../host/runtime.ts");
  const { serve } = await import("../host/http.ts");
  const { hubClient } = await import("../protocol/client.ts");
  const { createWorker } = await import("../worker/worker.ts");
  const server = serve(0);
  await new Promise((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  const owner = hubClient(url, hub.addKey("owner", "me"));
  const source = hubClient(url, hub.addKey("source", "app"));
  const worker = createWorker({
    hub: hubClient(url, hub.addKey("worker", "test")),
    name: "test",
    wait: 0,
    capacity: 1,
  });
  const started = Date.now();
  async function until(predicate: (s: any) => boolean, limitMs: number) {
    while (Date.now() - started < limitMs) {
      await worker.tick();
      const state = await owner.state();
      const failed = state.runs.find((r: any) => r.state === "failed" || r.error);
      if (failed) throw new Error(failed.error ?? JSON.stringify(failed));
      if (predicate(state)) return state;
      await delay(200);
    }
    throw new Error(`超过 ${Math.round(limitMs / 1000)} 秒没跑完`);
  }
  let result: Result;
  try {
    const problem = adapter.check?.();
    if (problem) throw new Error(problem);
    await source.event({ id: "matrix", type: "test" });
    const limit = cell.timeoutSec * 1000;
    const waiting = await until((s) => s.cards.some((c: any) => c.kind === "ask"), limit);
    await owner.answer(waiting.cards[0].id, { choice: 1 });
    const finished = await until((s) => s.runs.some((r: any) => r.state === "done" && r.summary === DONE_TEXT), limit);
    const runs = finished.runs;
    result = {
      label: cell.label ?? `${cell.use}${cell.model ? ` · ${cell.model}` : ""}`,
      use: cell.use,
      model: cell.model ?? "",
      effort: cell.effort ?? "",
      ok: true,
      launches,
      runs: runs.length,
      // The generic command adapter reports no session at all, so "no" would be a lie there.
      resumed: runs.length && runs[0].session ? runs[0].session === runs[1]?.session : null,
      ms: Date.now() - started,
      usage: runs.map((r: any) => r.usage),
    };
  } catch (error) {
    result = {
      label: cell.label ?? `${cell.use}${cell.model ? ` · ${cell.model}` : ""}`,
      use: cell.use,
      model: cell.model ?? "",
      effort: cell.effort ?? "",
      ok: false,
      launches,
      runs: 0,
      resumed: null,
      ms: Date.now() - started,
      usage: null,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    for (const entry of worker.entries())
      if (entry.pid) {
        try {
          process.kill(process.platform === "win32" ? entry.pid : -entry.pid, "SIGKILL");
        } catch {}
      }
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    hub.db.close();
    // Windows 上刚被杀掉的子进程还占着临时目录里的文件，删不掉就先留着：清理失败不该盖掉这一轮的结果。
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        rmSync(home, { recursive: true, force: true });
        break;
      } catch {
        await delay(300);
      }
    }
  }
  // 父进程只认最后这一行 JSON。
  console.log(JSON.stringify(result));
  process.exit(0);
}

// —— 父进程：按清单逐个跑，汇总成表 ——
const flag = (name: string) => {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
};
const matrixPath = resolve(flag("--matrix") ?? "scripts/matrix.example.json");
assert.ok(existsSync(matrixPath), `找不到组合清单：${matrixPath}`);
const spec = JSON.parse(readFileSync(matrixPath, "utf8")) as Spec;
assert.ok(Array.isArray(spec.cells) && spec.cells.length, "组合清单里的 cells 不能为空");
const prompt = spec.prompt ?? DEFAULT_PROMPT;
const timeoutSec = spec.timeoutSec ?? 180;
const only = flag("--only");
const outDir = resolve(flag("--out") ?? ".");
const cells = only ? spec.cells.filter((c) => c.use === only || c.label === only) : spec.cells;
assert.ok(cells.length, `清单里没有 ${only}`);

const totalMs = (r: Result) => (r.ok ? `${(r.ms / 1000).toFixed(1)}s` : `${(r.ms / 1000).toFixed(1)}s ✗`);
const tok = (r: Result) => {
  const usage = (r.usage ?? []) as { input?: number; output?: number }[];
  const sum = (k: "input" | "output") => usage.reduce((n, u) => n + (u?.[k] ?? 0), 0);
  return usage.length ? `${sum("input")} / ${sum("output")}` : "—";
};

if (process.argv.includes("--dry")) {
  console.log(`计划跑 ${cells.length} 个组合（每个超时 ${timeoutSec}s）`);
  for (const c of cells)
    console.log(
      `  - ${c.label ?? `${c.use}${c.model ? ` · ${c.model}` : ""}`}${c.program ? ` (program=${c.program})` : ""}`,
    );
  process.exit(0);
}

const results: Result[] = [];
for (const cell of cells) {
  const label = cell.label ?? `${cell.use}${cell.model ? ` · ${cell.model}` : ""}`;
  process.stdout.write(`▶ ${label} … `);
  // MSYS leaves a POSIX PWD (/e/...) in the environment; a Windows CLI takes it as its working directory and fails to
  // find it. Dropping it lets the child use the real Windows path.
  const env = { ...process.env };
  delete env.PWD;
  const child = spawnSync(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      process.argv[1],
      "--cell",
      JSON.stringify({ ...cell, prompt, timeoutSec }),
    ],
    { encoding: "utf8", timeout: (timeoutSec + 60) * 1000, env },
  );
  const line = (child.stdout ?? "")
    .trim()
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .at(-1);
  let result: Result;
  if (line) result = JSON.parse(line);
  else
    result = {
      label,
      use: cell.use,
      model: cell.model ?? "",
      effort: cell.effort ?? "",
      ok: false,
      launches: 0,
      runs: 0,
      resumed: null,
      ms: 0,
      usage: null,
      // 崩溃时最后一行往往只是 "Node.js v24.x"，往前多带几行才看得出原因。
      error: (child.stderr ?? "").trim().split("\n").slice(-6).join(" / ").slice(-400) || "子进程没有输出结果",
    };
  results.push(result);
  console.log(result.ok ? "通过" : `失败：${result.error}`);
}

const header = ["组合", "Agent", "模型", "结果", "进程数", "轮数", "会话续接", "耗时", "Token(入/出)"];
const rows = results.map((r) => [
  r.label,
  r.use,
  r.model || "—",
  r.ok ? "通过" : `失败：${r.error ?? ""}`.slice(0, 60),
  String(r.launches),
  String(r.runs),
  r.resumed === null ? "—" : r.resumed ? "是" : "否",
  totalMs(r),
  tok(r),
]);
const width = header.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i].length)));
const line = (row: string[]) => row.map((cell, i) => cell.padEnd(width[i])).join("  ");
console.log("\n" + line(header));
console.log(width.map((w) => "-".repeat(w)).join("  "));
for (const row of rows) console.log(line(row));

const md = [
  "# Agent × 模型矩阵",
  "",
  `- 机器：${cpus()[0].model}`,
  `- Node：${process.version}`,
  `- 任务：${prompt.slice(0, 60)}${prompt.length > 60 ? "…" : ""}`,
  `- 时间：${new Date().toISOString()}`,
  "",
  `| ${header.join(" | ")} |`,
  `| ${header.map(() => "---").join(" | ")} |`,
  ...rows.map((row) => `| ${row.join(" | ")} |`),
  "",
].join("\n");
const csv = [header, ...rows].map((row) => row.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\n");
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "agent-matrix.md"), md);
writeFileSync(join(outDir, "agent-matrix.csv"), csv);
console.log(`\n报告已写出：${join(outDir, "agent-matrix.md")} / agent-matrix.csv`);
const failed = results.filter((r) => !r.ok).length;
if (failed) console.log(`${failed} / ${results.length} 个组合没跑通`);
