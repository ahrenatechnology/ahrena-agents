import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildArgosPrompt } from "./argos";
import { agentPlugins } from "../agent";
import { PLUGINS } from "../../shared/paths";
import type { ReviewStateT } from "../state";
import type { SkillPacks } from "../skill-packs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");

/**
 * O golden foi gerado pelo código de main (8d32c08), antes do refactor, sobre os estados
 * do próprio arquivo: o prompt e a lista de plugins de uma review sem skill packs.
 */
const golden = JSON.parse(readFileSync(join(here, "fixtures", "argos-states.json"), "utf8")) as {
  plugins: string[];
  cases: { name: string; state: Partial<ReviewStateT>; prompt: string }[];
};

const packs: SkillPacks = {
  pluginPath: "/tmp/argos-skill-packs-x",
  lenses: [
    {
      name: "minha-lente",
      qualified: "argos-skill-packs:minha-lente",
      description: "d",
      skillFile: "/tmp/argos-skill-packs-x/skills/minha-lente/SKILL.md",
      source: "/p",
    },
  ],
};

for (const c of golden.cases) {
  test(`#33/AC-2: without skill packs the prompt is byte-identical to main's (${c.name})`, () => {
    assert.equal(buildArgosPrompt(c.state as ReviewStateT), c.prompt);
  });
}

test("#33/AC-2: without skill packs the plugin list is exactly main's", () => {
  assert.deepEqual(PLUGINS.map((p) => p.slice(root.length + 1)), golden.plugins);
  assert.deepEqual(agentPlugins([]), PLUGINS);
  assert.deepEqual(agentPlugins(), PLUGINS);
});

test("with skill packs the prompt only grows, after the main prompt's sections", () => {
  for (const c of golden.cases) {
    const withPacks = buildArgosPrompt({ ...c.state, skillPacks: packs } as ReviewStateT);
    assert.match(withPacks, /argos-skill-packs:minha-lente/);
    assert.ok(withPacks.includes("/tmp/argos-skill-packs-x/skills/minha-lente/SKILL.md"));
    assert.ok(withPacks.indexOf(c.prompt.split("\n")[0] ?? "") === 0);
  }
});

test("with skill packs the plugin joins the list, last", () => {
  assert.deepEqual(agentPlugins([packs.pluginPath]), [...PLUGINS, packs.pluginPath]);
});
