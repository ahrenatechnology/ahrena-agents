import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ENGINEERING, FRAMEWORK, PLUGINS } from "./paths";

const ROUTES = join(ENGINEERING, "quality", "skills", "reviewing-diffs", "references", "routes.json");
const PLUGIN_PREFIX = /ahrena-engineering-[a-z0-9-]+(?=:)/g;

/** Maps each plugin `name` (from its plugin.json) to its directory. */
function pluginDirsByName(): Map<string, string> {
  const dirs = [
    ...readdirSync(ENGINEERING, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(ENGINEERING, entry.name)),
    join(FRAMEWORK, "foundation"),
  ];
  const byName = new Map<string, string>();
  for (const dir of dirs) {
    try {
      const manifest: unknown = JSON.parse(readFileSync(join(dir, ".claude-plugin", "plugin.json"), "utf8"));
      const name = (manifest as { name?: unknown }).name;
      if (typeof name === "string") byName.set(name, dir);
    } catch {
      // not a plugin directory
    }
  }
  return byName;
}

test("PLUGINS loads every plugin the route table names (#37/AC-4)", () => {
  const named = new Set(readFileSync(ROUTES, "utf8").match(PLUGIN_PREFIX) ?? []);
  assert.ok(named.size > 0, "routes.json names no plugin; the pattern is stale");
  const byName = pluginDirsByName();
  const missing: string[] = [];
  for (const name of [...named].sort()) {
    const dir = byName.get(name);
    assert.ok(dir, `routes.json names ${name}, which matches no plugin.json in the framework`);
    if (!PLUGINS.includes(dir)) missing.push(name);
  }
  assert.deepEqual(missing, [], `PLUGINS does not load: ${missing.join(", ")}`);
});
