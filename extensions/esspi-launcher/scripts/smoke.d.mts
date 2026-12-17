export interface SmokeResult { name: string; status: "PASS" | "FAIL" | "SKIP"; detail: string }
export interface SmokeReport { results: SmokeResult[]; ok: boolean; id: string; version: string; vsix: string }
export function runSmoke(o?: {
  dir?: string; vsix?: string; home?: string; esspi?: string; code?: string; extensionsDirs?: string[]; maxAge?: number;
  deps?: { run?: (cmd: string, args: string[], opts?: Record<string, unknown>) => { status: number | null; stdout?: string; stderr?: string; error?: { code?: string; message: string } }; now?: () => number };
}): SmokeReport;
export function formatSmoke(r: SmokeReport): string;
