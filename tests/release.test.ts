// Release metadata stays consistent: one version everywhere it is stated, a CHANGELOG entry for it, and no "unreleased" heading left on a released version.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = join(import.meta.dirname, "..");
const read = (...p: string[]): string => readFileSync(join(ROOT, ...p), "utf8");
const json = (...p: string[]): any => JSON.parse(read(...p));

const VERSION = json("package.json").version as string;

test("package.json, package-lock.json and plugin.json state the same release version", () => {
  assert.match(VERSION, /^\d+\.\d+\.\d+(-beta\.\d+)?$/, "a plain version like 0.1.0-beta.12");
  const lock = json("package-lock.json");
  assert.equal(lock.version, VERSION, "package-lock.json (top level)");
  assert.equal(lock.packages[""].version, VERSION, "package-lock.json (root package)");
  assert.equal(json("plugins", "esspi-ai-dev", ".claude-plugin", "plugin.json").version, VERSION, "plugin.json");
});

test("the marketplace manifest lists the plugin and carries no version that could disagree", () => {
  const m = json(".claude-plugin", "marketplace.json");
  const p = m.plugins.find((x: { name: string }) => x.name === "esspi-ai-dev");
  assert.ok(p, "the plugin is listed");
  assert.equal(p.source, "./plugins/esspi-ai-dev");
  assert.equal(m.version, undefined, "a marketplace version would be a second place to keep in step");
  assert.equal(p.version, undefined, "the plugin's version is read from plugin.json only");
});

test("the README and the CHANGELOG describe this version, and a released version has no 'Unreleased' heading", () => {
  const readme = read("README.md").split("\n").slice(0, 6).join("\n");
  assert.ok(readme.includes(`\`${VERSION}\``), `the README header names ${VERSION}`);
  const log = read("CHANGELOG.md");
  const headings = [...log.matchAll(/^## (.+)$/gm)].map((m) => m[1]!);
  assert.ok(headings[0]!.startsWith(VERSION), `the newest CHANGELOG entry is for ${VERSION} (found: ${headings[0]})`);
  assert.ok(!headings.some((h) => /^unreleased/i.test(h)), "no 'Unreleased' heading");
  assert.equal(new Set(headings).size, headings.length, "no CHANGELOG heading is repeated");
});

test("both hosting providers are named in the places a user chooses the plugin from", () => {
  for (const [name, text] of [["README.md", read("README.md")], ["plugin.json", read("plugins", "esspi-ai-dev", ".claude-plugin", "plugin.json")], ["marketplace.json", read(".claude-plugin", "marketplace.json")]] as const) {
    assert.match(text, /Bitbucket/i, `${name} mentions Bitbucket`);
    assert.match(text, /GitHub/i, `${name} mentions GitHub`);
  }
});
