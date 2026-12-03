// Measures what a running preview actually costs the machine (memory, CPU), SEPARATELY from model usage.
//   node bench/preview-resources.ts <teamN> [--seconds 30]      (run inside the repository whose preview is running)
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Store } from "../plugins/esspi-ai-dev/engine/state.ts";
import { resolveRepo } from "../plugins/esspi-ai-dev/engine/paths.ts";
import { teamKey } from "../plugins/esspi-ai-dev/engine/types.ts";

export interface ResourceSample { rssMb: number; cpuPercent: number; processes: number }
export interface ResourceSummary { pgid: number; seconds: number; samples: number; rssMbMin: number; rssMbMedian: number; rssMbMax: number; cpuPercentMean: number; processesMax: number; measuredAt: string }

/** One sample: totals over every live member of the process group (launcher + dev server + its workers). */
export function sampleGroup(pgid: number): ResourceSample | null {
  const r = spawnSync("ps", ["-e", "-o", "pgid=", "-o", "rss=", "-o", "pcpu=", "-o", "stat="], { encoding: "utf8" });
  let rss = 0, cpu = 0, n = 0;
  for (const line of (r.stdout ?? "").split("\n")) {
    const [pg, rs, pc, stat] = line.trim().split(/\s+/);
    if (Number(pg) !== pgid || (stat ?? "").startsWith("Z")) continue;
    rss += Number(rs) || 0; cpu += Number(pc) || 0; n += 1;
  }
  return n ? { rssMb: rss / 1024, cpuPercent: cpu, processes: n } : null;
}

export function measureGroup(pgid: number, seconds: number, intervalMs = 1000): ResourceSummary | null {
  const xs: ResourceSample[] = [];
  const end = Date.now() + seconds * 1000;
  do { const s = sampleGroup(pgid); if (s) xs.push(s); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, intervalMs); } while (Date.now() < end);
  if (!xs.length) return null;
  const rss = xs.map((x) => x.rssMb).sort((a, b) => a - b);
  return { pgid, seconds, samples: xs.length, rssMbMin: rss[0]!, rssMbMedian: rss[Math.floor(rss.length / 2)]!, rssMbMax: rss.at(-1)!, cpuPercentMean: xs.reduce((a, x) => a + x.cpuPercent, 0) / xs.length, processesMax: Math.max(...xs.map((x) => x.processes)), measuredAt: new Date().toISOString() };
}

if (import.meta.main) {
  const team = teamKey(process.argv[2] ?? "");
  const seconds = Number(process.argv[process.argv.indexOf("--seconds") + 1] || 30) || 30;
  const store = new Store(resolveRepo(process.cwd()));
  const task = store.activeTask(store.read(), team);
  if (task.preview?.state !== "READY" || !task.preview.pid) { console.error(`Team ${team} has no READY preview to measure.`); process.exit(1); }
  const s = measureGroup(task.preview.pid, seconds);
  if (!s) { console.error("The preview process group is gone."); process.exit(1); }
  const out = resolve(`preview-resources-team${team}.json`);
  writeFileSync(out, JSON.stringify({ team, taskId: task.id, framework: task.preview.framework, mode: task.preview.mode, ...s }, null, 2));
  console.log(`team ${team} preview (${task.preview.framework ?? "?"}): RSS ${s.rssMbMedian.toFixed(0)} MB median (${s.rssMbMin.toFixed(0)}–${s.rssMbMax.toFixed(0)}), CPU ${s.cpuPercentMean.toFixed(1)}% mean, up to ${s.processesMax} processes, ${s.samples} samples over ${seconds}s -> ${out}`);
}
