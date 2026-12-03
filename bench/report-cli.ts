// node bench/report-cli.ts <results-dir>  -> regenerates REPORT.md from the saved result files
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildReport } from "./lib/report.ts";
const dir = resolve(process.argv[2] ?? "");
const md = buildReport(dir);
writeFileSync(join(dir, "REPORT.md"), md);
console.log(md);
