import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSkillPacks, resolveSkillPacks, skillPacksSection, SkillPackError } from "./skill-packs";

const created: string[] = [];

/** Um diretório temporário que o teste apaga no fim. */
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "skill-packs-test-"));
  created.push(dir);
  return dir;
}

function skill(dir: string, name: string, front = `name: ${name}\ndescription: lente ${name}`): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\n${front}\n---\n\nCorpo de ${name}.\n`);
  return dir;
}

function failure(entries: string[], base: string): string {
  try {
    resolveSkillPacks(entries, base);
  } catch (error) {
    assert.ok(error instanceof SkillPackError, `esperava SkillPackError, veio ${String(error)}`);
    return error.message;
  }
  assert.fail("esperava SkillPackError, mas resolveu");
}

test.after(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

test("parseSkillPacks splits on newlines and commas, trims and drops empties", () => {
  assert.deepEqual(parseSkillPacks(" /a , /b\n\n/c ,,\n"), ["/a", "/b", "/c"]);
  assert.deepEqual(parseSkillPacks(undefined), []);
  assert.deepEqual(parseSkillPacks(""), []);
});

test("resolveSkillPacks returns undefined for no entries", () => {
  assert.equal(resolveSkillPacks([], "/qualquer"), undefined);
});

test("a single skill dir becomes one lens in a local plugin", () => {
  const root = tmp();
  const dir = skill(join(root, "pack", "minha-lente"), "minha-lente");
  const packs = resolveSkillPacks([dir], root);
  assert.ok(packs);
  assert.equal(packs.lenses.length, 1);
  const [lens] = packs.lenses;
  assert.equal(lens?.name, "minha-lente");
  assert.equal(lens?.qualified, "argos-skill-packs:minha-lente");
  assert.equal(lens?.description, "lente minha-lente");
  assert.equal(lens?.source, dir);
  assert.equal(lens?.skillFile, join(packs.pluginPath, "skills", "minha-lente", "SKILL.md"));
  assert.match(readFileSync(lens?.skillFile ?? "", "utf8"), /Corpo de minha-lente/);
  const manifest = JSON.parse(readFileSync(join(packs.pluginPath, ".claude-plugin", "plugin.json"), "utf8"));
  assert.equal(manifest.name, "argos-skill-packs");
  rmSync(packs.pluginPath, { recursive: true, force: true });
});

test("a dir of skills yields each direct subdirectory that has a SKILL.md", () => {
  const root = tmp();
  const pack = join(root, "pack");
  skill(join(pack, "um"), "um");
  skill(join(pack, "dois"), "dois");
  mkdirSync(join(pack, "sem-skill"));
  const packs = resolveSkillPacks([pack], root);
  assert.deepEqual(packs?.lenses.map((l) => l.name).sort(), ["dois", "um"]);
  rmSync(packs?.pluginPath ?? "", { recursive: true, force: true });
});

test("two packs merge, and a relative entry resolves against the base dir", () => {
  const root = tmp();
  skill(join(root, "a", "alfa"), "alfa");
  skill(join(root, "b", "beta"), "beta");
  const packs = resolveSkillPacks(["a", join(root, "b")], root);
  assert.deepEqual(packs?.lenses.map((l) => l.name).sort(), ["alfa", "beta"]);
  assert.equal(packs?.lenses.find((l) => l.name === "alfa")?.source, "a");
  rmSync(packs?.pluginPath ?? "", { recursive: true, force: true });
});

test("the copy keeps the skill's extra files", () => {
  const root = tmp();
  const dir = skill(join(root, "lente"), "lente");
  mkdirSync(join(dir, "references"));
  writeFileSync(join(dir, "references", "x.md"), "ref");
  const packs = resolveSkillPacks([dir], root);
  assert.ok(existsSync(join(packs?.pluginPath ?? "", "skills", "lente", "references", "x.md")));
  rmSync(packs?.pluginPath ?? "", { recursive: true, force: true });
});

test("fail closed: an entry that does not exist", () => {
  const root = tmp();
  const message = failure(["nao-existe"], root);
  assert.match(message, /nao-existe/);
  assert.match(message, /não existe/);
});

test("fail closed: an entry that is not a directory", () => {
  const root = tmp();
  writeFileSync(join(root, "arquivo.md"), "x");
  const message = failure([join(root, "arquivo.md")], root);
  assert.match(message, /arquivo\.md/);
  assert.match(message, /não é um diretório/);
});

test("fail closed: no skill found", () => {
  const root = tmp();
  mkdirSync(join(root, "vazio"));
  const message = failure([join(root, "vazio")], root);
  assert.match(message, /vazio/);
  assert.match(message, /nenhuma skill/);
});

test("fail closed: a SKILL.md without frontmatter name and description", () => {
  const root = tmp();
  const semFront = join(root, "sem-front");
  mkdirSync(semFront);
  writeFileSync(join(semFront, "SKILL.md"), "só corpo\n");
  assert.match(failure([semFront], root), /sem-front.*frontmatter/s);
  const semDescricao = skill(join(root, "sem-desc"), "sem-desc", "name: sem-desc");
  assert.match(failure([semDescricao], root), /sem-desc.*description/s);
  const semNome = skill(join(root, "sem-nome"), "sem-nome", "description: x");
  assert.match(failure([semNome], root), /sem-nome.*name/s);
});

test("fail closed: a symlink anywhere inside a skill dir, never followed", () => {
  const root = tmp();
  const dir = skill(join(root, "lente"), "lente");
  mkdirSync(join(dir, "refs"));
  symlinkSync("/proc/self/environ", join(dir, "refs", "env.md"));
  const message = failure([dir], root);
  assert.match(message, /lente/);
  assert.match(message, /link simbólico/);
});

test("fail closed: a symlink as the skill dir itself or as SKILL.md", () => {
  const root = tmp();
  const real = skill(join(root, "real"), "real");
  const pack = join(root, "pack");
  mkdirSync(pack);
  symlinkSync(real, join(pack, "apelido"));
  assert.match(failure([pack], root), /link simbólico/);
  assert.match(failure([join(root, "pack", "apelido")], root), /link simbólico/);
});

test("fail closed: two skills with the same name across packs", () => {
  const root = tmp();
  skill(join(root, "a", "igual"), "igual");
  skill(join(root, "b", "outra-pasta"), "igual");
  const message = failure([join(root, "a"), join(root, "b")], root);
  assert.match(message, /igual/);
  assert.match(message, /duplicad/);
});

test("fail closed: a skill name outside ^[a-z0-9][a-z0-9-]*$", () => {
  const root = tmp();
  const dir = skill(join(root, "ruim"), "Nome_Ruim");
  const message = failure([dir], root);
  assert.match(message, /Nome_Ruim/);
  assert.match(message, /nome/);
  const traversal = skill(join(root, "trav"), "../x");
  assert.match(failure([traversal], root), /nome/);
});

test("fail closed leaves no plugin dir behind", () => {
  const root = tmp();
  const packDirs = () => readdirSync(tmpdir()).filter((n) => n.startsWith("argos-skill-packs-"));
  const before = new Set(packDirs());
  failure([join(root, "nao-existe")], root);
  assert.deepEqual(packDirs().filter((n) => !before.has(n)), []);
});

test("skillPacksSection is empty without packs", () => {
  assert.deepEqual(skillPacksSection(undefined), []);
  assert.deepEqual(skillPacksSection(), []);
});

test("skillPacksSection lists each lens by qualified name and path, and how to apply them", () => {
  const root = tmp();
  const dir = skill(join(root, "lente"), "lente");
  const packs = resolveSkillPacks([dir], root);
  assert.ok(packs);
  const text = skillPacksSection(packs).join("\n");
  assert.match(text, /argos-skill-packs:lente/);
  assert.ok(text.includes(packs.lenses[0]?.skillFile ?? "?"));
  assert.match(text, /TODAS|toda/i);
  assert.match(text, /router/);
  assert.match(text, /"rule"/);
  assert.match(text, /bloqueante|blocking/);
  rmSync(packs.pluginPath, { recursive: true, force: true });
});
