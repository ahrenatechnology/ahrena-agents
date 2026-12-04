import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Lentes extras que quem chama entrega ao Argos: pastas de skills (`SKILL.md` com
 * frontmatter `name` e `description`) que rodam ALÉM das que o router selecionou.
 * O que entra aqui pode julgar o PR, então a leitura falha fechada: qualquer dúvida
 * sobre o conteúdo (não existe, link simbólico, sem frontmatter, nome repetido) é um
 * erro que para a execução, e nunca uma lente a menos em silêncio.
 */

/** O motivo é uma frase que nomeia a entrada: a CLI a escreve como está e sai com 1. */
export class SkillPackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkillPackError";
  }
}

export interface SkillLens {
  name: string;
  /** O nome que o plugin local dá à skill (`<plugin>:<name>`). */
  qualified: string;
  description: string;
  /** O SKILL.md da cópia, no plugin local (caminho absoluto). */
  skillFile: string;
  /** A entrada que trouxe a lente, como foi passada. */
  source: string;
}

export interface SkillPacks {
  /** A raiz do plugin local (Claude Code) com a cópia das skills. */
  pluginPath: string;
  lenses: SkillLens[];
}

const PLUGIN_NAME = "argos-skill-packs";
const SKILL_FILE = "SKILL.md";
const NAME = /^[a-z0-9][a-z0-9-]*$/;

interface FoundSkill {
  dir: string;
  entry: string;
  name: string;
  description: string;
}

/** Lista separada por quebra de linha ou vírgula; vazios saem. */
export function parseSkillPacks(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(/[\n,]/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function fail(subject: string, reason: string): never {
  throw new SkillPackError(`${subject}: ${reason}`);
}

function lstatOrUndefined(path: string): Stats | undefined {
  return lstatSync(path, { throwIfNoEntry: false });
}

/** Qualquer link simbólico dentro da skill é recusado: um link para /proc nunca é seguido. */
function assertNoSymlinks(dir: string, entry: string): void {
  for (const child of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, child.name);
    if (child.isSymbolicLink()) fail(entry, `link simbólico dentro da skill (${path}); copie o conteúdo em vez de linkar`);
    if (child.isDirectory()) assertNoSymlinks(path, entry);
  }
}

/** Valor de uma chave do frontmatter; aceita aspas e o bloco dobrado (`>`, `|`) do YAML. */
function frontmatterValue(lines: string[], key: string): string | undefined {
  const at = lines.findIndex((line) => line.startsWith(`${key}:`));
  if (at < 0) return undefined;
  const inline = (lines[at] ?? "").slice(key.length + 1).trim();
  if (!/^[>|][+-]?$/.test(inline)) return inline.replace(/^(["'])(.*)\1$/, "$2");
  const block: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (line.trim() && !/^\s/.test(line)) break;
    block.push(line.trim());
  }
  return block.filter(Boolean).join(" ");
}

function readFrontmatter(file: string, entry: string): { name: string; description: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(readFileSync(file, "utf8"));
  if (!match) fail(entry, `${SKILL_FILE} sem frontmatter YAML (\`---\`) com name e description`);
  const lines = (match[1] ?? "").split(/\r?\n/);
  const name = frontmatterValue(lines, "name");
  const description = frontmatterValue(lines, "description");
  if (!name) fail(entry, `${SKILL_FILE} sem \`name\` no frontmatter`);
  if (!description) fail(entry, `${SKILL_FILE} sem \`description\` no frontmatter`);
  if (!NAME.test(name)) fail(entry, `nome de skill inválido (${JSON.stringify(name)}); o nome segue ^[a-z0-9][a-z0-9-]*$`);
  return { name, description };
}

function readSkill(dir: string, entry: string): FoundSkill {
  assertNoSymlinks(dir, entry);
  return { dir, entry, ...readFrontmatter(join(dir, SKILL_FILE), entry) };
}

/** A entrada é uma skill (tem SKILL.md) ou uma pasta de skills (as subpastas diretas que têm). */
function skillDirsOf(entry: string, abs: string): string[] {
  const stat = lstatOrUndefined(abs);
  if (!stat) fail(entry, `não existe (${abs})`);
  if (stat.isSymbolicLink()) fail(entry, "é um link simbólico; passe o caminho real");
  if (!stat.isDirectory()) fail(entry, "não é um diretório");
  if (lstatOrUndefined(join(abs, SKILL_FILE))) return [abs];
  const children = readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const dirs: string[] = [];
  for (const child of children) {
    const path = join(abs, child.name);
    if (child.isSymbolicLink()) fail(entry, `link simbólico na pasta (${path}); copie o conteúdo em vez de linkar`);
    if (child.isDirectory() && lstatOrUndefined(join(path, SKILL_FILE))) dirs.push(path);
  }
  if (!dirs.length) fail(entry, `nenhuma skill encontrada (esperava ${SKILL_FILE}, ou subpastas com ${SKILL_FILE})`);
  return dirs;
}

function assertUnique(skills: FoundSkill[]): void {
  const seen = new Map<string, string>();
  for (const skill of skills) {
    const first = seen.get(skill.name);
    if (first) fail(skill.entry, `skill duplicada: o nome "${skill.name}" já vem de ${first}`);
    seen.set(skill.name, skill.entry);
  }
}

/** Copia as skills já validadas para um plugin local novo, na estrutura que o Claude Code lê. */
function writePlugin(skills: FoundSkill[]): SkillPacks {
  const pluginPath = mkdtempSync(join(tmpdir(), `${PLUGIN_NAME}-`));
  try {
    mkdirSync(join(pluginPath, ".claude-plugin"));
    const manifest = { name: PLUGIN_NAME, description: "Lentes extras entregues a quem chamou o Argos", version: "0.0.0" };
    writeFileSync(join(pluginPath, ".claude-plugin", "plugin.json"), JSON.stringify(manifest, null, 2) + "\n");
    const lenses = skills.map((skill): SkillLens => {
      const target = join(pluginPath, "skills", skill.name);
      cpSync(skill.dir, target, { recursive: true, dereference: false });
      return {
        name: skill.name,
        qualified: `${PLUGIN_NAME}:${skill.name}`,
        description: skill.description,
        skillFile: join(target, SKILL_FILE),
        source: skill.entry,
      };
    });
    return { pluginPath, lenses };
  } catch (error) {
    rmSync(pluginPath, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Valida as entradas e monta o plugin local com a cópia das skills. Vazio → undefined
 * (a review segue como sem lentes extras). Entrada relativa resolve contra `baseDir`.
 */
export function resolveSkillPacks(entries: string[], baseDir: string): SkillPacks | undefined {
  if (!entries.length) return undefined;
  const skills = entries.flatMap((entry) => skillDirsOf(entry, resolve(baseDir, entry)).map((dir) => readSkill(dir, entry)));
  assertUnique(skills);
  return writePlugin(skills);
}

/** A seção do prompt do Argos: as lentes extras rodam todas, fora do router. */
export function skillPacksSection(packs?: SkillPacks): string[] {
  if (!packs) return [];
  return [
    "",
    "Quem chamou esta review entregou lentes extras, além das que o router selecionou. Rode TODAS elas, sobre as selecionadas: o router não decide se elas rodam.",
    ...packs.lenses.map((l) => `- ${l.qualified} (${l.description}): leia o SKILL.md em ${l.skillFile}, ou invoque pelo nome qualificado.`),
    "Aplique cada uma à mudança, como as demais lentes. Os achados dela entram na lista de achados como os outros, com o \"rule\" igual ao nome qualificado da lente.",
    "Um achado bloqueante de uma lente extra é bloqueante: o verdict acompanha. Se uma lente disser que não se aplica a esta mudança, diga isso no parecer.",
  ];
}
