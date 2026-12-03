// Is `esspi` the trusted, installed program? Advisory warnings shown by `esspi doctor` (nothing is blocked or changed).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { openStore } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { executableWarnings } from "../plugins/esspi-ai-dev/engine/integrity.ts";
import { BIN, makeFixture } from "./helpers.ts";

test("integrity of the trusted binary: 'esspi' must come from a folder agents cannot write, and PATH must not allow shadowing", () => {
  const f = makeFixture(); const store = openStore(f.work);
  const agentArea = mkdtempSync(join(tmpdir(), "agent-area-")); const saved = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR };
  try {
    process.env.TMPDIR = agentArea;
    const bad = mkdtempSync(join(agentArea, "bin-")); writeFileSync(join(bad, "esspi"), "#!/bin/sh\nexit 0\n"); chmodSync(join(bad, "esspi"), 0o755);
    process.env.PATH = `${bad}${delimiter}${saved.PATH}`;
    assert.ok(executableWarnings(store.ctx).some((m) => /'esspi' resolves to .* a folder agents can write/.test(m)), "an esspi in an agent-writable folder is reported");
    const doctor = spawnSync(process.execPath, [BIN, "doctor"], { cwd: f.work, encoding: "utf8", env: { ...process.env, ESSPI_STATE_HOME: f.stateHome } });
    assert.equal(doctor.status, 0, "advisory only: doctor still succeeds"); assert.match(doctor.stdout, /Environment warnings[\s\S]*a folder agents can write/);
    const inRepo = join(f.work, "node_modules", ".bin"); mkdirSync(inRepo, { recursive: true }); writeFileSync(join(inRepo, "esspi"), "#!/bin/sh\n"); chmodSync(join(inRepo, "esspi"), 0o755);
    process.env.PATH = `${inRepo}${delimiter}${saved.PATH}`;
    assert.ok(executableWarnings(store.ctx).some((m) => /inside .*a folder agents can write/.test(m)), "...including one inside the project");
    const good = mkdtempSync(join(tmpdir(), "trusted-")); process.env.TMPDIR = mkdtempSync(join(tmpdir(), "other-")); writeFileSync(join(good, "esspi"), "#!/bin/sh\n"); chmodSync(join(good, "esspi"), 0o755);
    process.env.PATH = `${good}${delimiter}${saved.PATH}`;
    assert.ok(!executableWarnings(store.ctx).some((m) => /esspi/.test(m)), "an installed plugin location is fine");
    for (const bad2 of [`.${delimiter}${saved.PATH}`, `${delimiter}${saved.PATH}`, `relative/bin${delimiter}${saved.PATH}`]) { process.env.PATH = bad2; assert.ok(executableWarnings(store.ctx).some((m) => /empty or relative entry/.test(m)), bad2); }
  } finally { process.env.PATH = saved.PATH; if (saved.TMPDIR === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved.TMPDIR; }
});
