// A plain "..." string that contains ${...} prints the placeholder literally (found live: setup-finish ended with "${hostNoun()}"). Every such string must be a template literal.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import ts from "typescript";

const root = join(import.meta.dirname, "..", "plugins", "esspi-ai-dev");
test("no plain string literal in the engine or scripts contains a ${...} placeholder", () => {
  const bad: string[] = [];
  for (const d of ["engine", "scripts"]) for (const f of readdirSync(join(root, d)).filter((x) => x.endsWith(".ts"))) {
    const file = join(root, d, f);
    const src = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const walk = (n: ts.Node): void => {
      if (ts.isStringLiteral(n) && /\$\{[^}]*\}/.test(n.text)) bad.push(`${d}/${f}:${src.getLineAndCharacterOfPosition(n.getStart()).line + 1}: ${n.text.slice(0, 70)}`);
      ts.forEachChild(n, walk);
    };
    walk(src);
  }
  assert.deepEqual(bad, [], `these strings would print a literal \${...}:\n${bad.join("\n")}`);
});
