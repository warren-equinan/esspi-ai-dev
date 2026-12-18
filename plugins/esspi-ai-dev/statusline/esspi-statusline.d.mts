// Types for the dependency-free renderer (esspi-statusline.mjs), used by the tests.
export const VERSION: number;
export function clean(text: unknown, max?: number): string;
export function fmtDur(ms: number): string;
export function layout(view: { stages?: any; ready?: { team: string; title: string }; activity?: any; tokens?: any; ticket?: any; input?: any }, opts: { width?: number; height?: number; mode?: "detailed" | "compact"; now?: number; color?: boolean }): string[];
export function readView(input: unknown, env?: Record<string, string | undefined>, now?: number): { stages?: any; ready?: { team: string; title: string }; activity?: any; tokens?: any; ticket?: any; input?: any; home?: string } | null;
export function render(raw: string, env?: Record<string, string | undefined>, now?: number): string;
