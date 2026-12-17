export const EXTENSION_DIR: string;
export function zip(entries: Array<[string, Buffer]>): Buffer;
export function plan(dir?: string): { id: string; name: string; publisher: string; version: string; file: string; entries: Array<[string, Buffer]> };
export function buildVsix(o?: { dir?: string; out?: string }): { path: string; bytes: number; sha256: string; id: string; version: string; files: string[] };
export function installText(r: { path: string; bytes: number; sha256: string; id: string; version: string; files: string[] }): string;
