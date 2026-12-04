import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSkillPacks, resolveSkillPacks as resolveRaw, skillPacksSection, SkillPackError, type SkillPacks } from "./skill-packs";

const created: string[] = [];
const plugins: string[] = [];

/** Resolve e registra o plugin local criado, para o teardown apagar mesmo se a asserção falhar. */
function resolveSkillPacks(entries: string[], baseDir: string): SkillPacks | undefined {
  const packs = resolveRaw(entries, baseDir);
  if (packs) plugins.push(packs.pluginPath);
  return packs;
}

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
  for (const dir of plugins) rmSync(dir, { recursive: true, force: true });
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
});

test("a dir of skills yields each direct subdirectory that has a SKILL.md", () => {
  const root = tmp();
  const pack = join(root, "pack");
  skill(join(pack, "um"), "um");
  skill(join(pack, "dois"), "dois");
  mkdirSync(join(pack, "sem-skill"));
  const packs = resolveSkillPacks([pack], root);
  assert.deepEqual(packs?.lenses.map((l) => l.name).sort(), ["dois", "um"]);
});

test("two packs merge, and a relative entry resolves against the base dir", () => {
  const root = tmp();
  skill(join(root, "a", "alfa"), "alfa");
  skill(join(root, "b", "beta"), "beta");
  const packs = resolveSkillPacks(["a", join(root, "b")], root);
  assert.deepEqual(packs?.lenses.map((l) => l.name).sort(), ["alfa", "beta"]);
  assert.equal(packs?.lenses.find((l) => l.name === "alfa")?.source, "a");
});

test("the copy keeps the skill's extra files", () => {
  const root = tmp();
  const dir = skill(join(root, "lente"), "lente");
  mkdirSync(join(dir, "references"));
  writeFileSync(join(dir, "references", "x.md"), "ref");
  const packs = resolveSkillPacks([dir], root);
  assert.ok(existsSync(join(packs?.pluginPath ?? "", "skills", "lente", "references", "x.md")));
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
  const noFront = join(root, "sem-front");
  mkdirSync(noFront);
  writeFileSync(join(noFront, "SKILL.md"), "só corpo\n");
  assert.match(failure([noFront], root), /sem-front.*frontmatter/s);
  const noDescription = skill(join(root, "sem-desc"), "sem-desc", "name: sem-desc");
  assert.match(failure([noDescription], root), /sem-desc.*description/s);
  const noName = skill(join(root, "sem-nome"), "sem-nome", "description: x");
  assert.match(failure([noName], root), /sem-nome.*name/s);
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

test("fail closed: SKILL.md that is a directory names the entry, not a raw EISDIR", () => {
  const root = tmp();
  const dir = join(root, "lente");
  mkdirSync(join(dir, "SKILL.md"), { recursive: true });
  const message = failure([dir], root);
  assert.match(message, /lente/);
  assert.match(message, /SKILL\.md não é um arquivo/);
});

test("fail closed: an unreadable file maps the fs error to the entry and its errno code", (t) => {
  if (process.getuid?.() === 0) return t.skip("root lê qualquer arquivo");
  const root = tmp();
  const dir = skill(join(root, "lente"), "lente");
  writeFileSync(join(dir, "extra.md"), "x");
  chmodSync(join(dir, "extra.md"), 0o000);
  try {
    const message = failure([dir], root);
    assert.match(message, /lente/);
    assert.match(message, /EACCES/);
  } finally {
    chmodSync(join(dir, "extra.md"), 0o600);
  }
});

test("fail closed: an unreadable subdirectory maps the fs error to the entry", (t) => {
  if (process.getuid?.() === 0) return t.skip("root lê qualquer diretório");
  const root = tmp();
  const dir = skill(join(root, "lente"), "lente");
  mkdirSync(join(dir, "refs"));
  chmodSync(join(dir, "refs"), 0o000);
  try {
    const message = failure([dir], root);
    assert.match(message, /lente/);
    assert.match(message, /EACCES/);
  } finally {
    chmodSync(join(dir, "refs"), 0o700);
  }
});

test("fail closed: a duplicate name or description key in the frontmatter", () => {
  const root = tmp();
  const dupName = skill(join(root, "dup-nome"), "dup-nome", "name: dup-nome\nname: outro\ndescription: x");
  const dupNameMessage = failure([dupName], root);
  assert.match(dupNameMessage, /dup-nome/);
  assert.match(dupNameMessage, /duplicad/);
  assert.match(dupNameMessage, /name/);
  const desc = skill(join(root, "dup-desc"), "dup-desc", "name: dup-desc\ndescription: a\ndescription: b");
  const descMsg = failure([desc], root);
  assert.match(descMsg, /duplicad/);
  assert.match(descMsg, /description/);
});

test("the lens name and description come from the copy, and no staging is left in the plugin", () => {
  const root = tmp();
  const dir = skill(join(root, "pasta-com-outro-nome"), "nome-da-lente");
  const packs = resolveSkillPacks([dir], root);
  assert.ok(packs);
  assert.deepEqual(readdirSync(join(packs.pluginPath, "skills")), ["nome-da-lente"]);
  assert.deepEqual(readdirSync(packs.pluginPath).sort(), [".claude-plugin", "skills"]);
});

test("fail closed: a top-level allowed-tools or hooks key in the frontmatter", () => {
  const root = tmp();
  for (const key of ["allowed-tools", "hooks"]) {
    const dir = skill(join(root, `com-${key}`), `com-${key}`, `name: com-${key}\ndescription: x\n${key}: Bash`);
    const message = failure([dir], root);
    assert.match(message, new RegExp(`com-${key}`));
    assert.match(message, new RegExp(`\`${key}\``));
  }
});

test("fail closed: quoted, spaced and explicit-key spellings of allowed-tools or hooks", () => {
  const root = tmp();
  const spellings = [
    '"allowed-tools": Bash',
    "'allowed-tools': Bash",
    "allowed-tools : Bash",
    "? allowed-tools\n: Bash",
    '"hooks":\n  PreToolUse: x',
    "hooks :\n  PreToolUse: x",
  ];
  spellings.forEach((spelling, i) => {
    const dir = skill(join(root, `grafia-${i}`), `grafia-${i}`, `name: grafia-${i}\ndescription: x\n${spelling}`);
    assert.match(failure([dir], root), new RegExp(`grafia-${i}`));
  });
});

test("block scalars with indented continuation lines and comments still pass", () => {
  const root = tmp();
  const dir = skill(join(root, "bloco"), "bloco", "# comentário\nname: bloco\ndescription: >\n  linha um\n  linha dois\n\nextra: |\n  texto");
  assert.ok(resolveSkillPacks([dir], root));
});

test("fail closed after the copy (frontmatter read on the copy) removes the plugin dir", () => {
  const root = tmp();
  const dir = join(root, "sem-front");
  mkdirSync(dir);
  writeFileSync(join(dir, "SKILL.md"), "só corpo\n");
  const packDirs = () => readdirSync(tmpdir()).filter((n) => n.startsWith("argos-skill-packs-"));
  const before = new Set(packDirs());
  failure([dir], root);
  assert.deepEqual(packDirs().filter((n) => !before.has(n)), []);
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
  assert.match(text, /fora do router/);
  assert.match(text, /rota que disparou/);
  assert.match(text, /nenhuma rota selecionou não roda.*não se aplica/s);
  assert.match(text, /ampliada/);
  assert.match(text, /"rule"/);
  assert.match(text, /bloqueante|blocking/);
});
