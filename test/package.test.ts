import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";

const run = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const npm = join(dirname(process.execPath), "npm");

test("package manifest has the release shape and no lifecycle scripts", async () => {
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as Record<string, unknown> & { scripts: Record<string, string> };
  assert.equal(manifest.name, "pi-leftovers");
  assert.match(String(manifest.version), /^\d+\.\d+\.\d+$/);
  assert.equal(manifest.license, "MIT");
  assert.deepEqual(manifest.files, ["src/", "assets/hero.gif", "assets/hero.png"]);
  assert.deepEqual((manifest.pi as { extensions: string[] }).extensions, ["./src/index.ts"]);
  assert.ok((manifest.keywords as string[]).includes("pi-package"));
  for (const hook of ["preinstall", "install", "postinstall", "prepare", "prepublish", "prepublishOnly", "prepack", "postpack"]) {
    assert.equal(manifest.scripts[hook], undefined, `unexpected lifecycle script: ${hook}`);
  }
});

// Needs the npm that ships next to Node; skipped under `npm exec --package=node@...`, which has none.
test("npm pack contains only license, readme, manifest and src, and every relative import resolves", { skip: !existsSync(npm) && "npm is not next to this Node" }, async () => {
  const { stdout } = await run(npm, ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: root, env: { PATH: dirname(process.execPath), HOME: process.env.HOME ?? "" } });
  const start = ["{", "["].map((ch) => stdout.indexOf(ch)).filter((i) => i >= 0).sort((a, b) => a - b)[0];
  assert.equal(typeof start, "number");
  const parsed = JSON.parse(stdout.slice(start)) as { files: { path: string }[] } | [{ files: { path: string }[] }];
  const pack = Array.isArray(parsed) ? parsed[0] : parsed;
  assert.ok(pack?.files);
  const paths = pack.files.map(({ path }) => path);
  assert.deepEqual(
    paths.filter((path) => !path.startsWith("src/") && !path.startsWith("assets/")).sort(),
    ["LICENSE", "README.md", "package.json"],
  );
  assert.ok(paths.includes("assets/hero.gif"));
  assert.ok(paths.includes("assets/hero.png"));
  assert.ok(paths.every((path) => !/(^|\/)(test|fixtures|node_modules|docs|scripts)\//.test(path) && !/\.(test|spec)\.|\.env|\.log$|\.map$|state\.json/.test(path)), "unexpected file in the package");
  assert.ok(paths.includes("src/index.ts"));
  const shipped = new Set(paths);
  for (const path of paths.filter((item) => item.endsWith(".ts"))) {
    const source = await readFile(join(root, path), "utf8");
    for (const [, specifier] of source.matchAll(/from "(\.[^"]+)"/g)) {
      assert.ok(shipped.has(join(dirname(path), specifier)), `${path} imports ${specifier}, which is not packed`);
    }
  }
});
