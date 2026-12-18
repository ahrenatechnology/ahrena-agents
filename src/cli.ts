import { rmSync } from "node:fs";
import { parseArgs } from "node:util";
import { buildGraph } from "./code-review/graph";
import { renderPreview } from "./code-review/preview";
import { renderComment } from "./code-review/comment";
import type { ReviewStateT } from "./code-review/state";
import { fetchGithubChecks, loadChecks, type Check } from "./code-review/checks";
import { resolveExecution } from "./code-review/execution";
import { parseSkillPacks, resolveSkillPacks, SkillPackError, type SkillPacks } from "./code-review/skill-packs";

// Carrega CLAUDE_CODE_OAUTH_TOKEN (e afins) de um .env local, se houver.
try {
  process.loadEnvFile();
} catch {
  // sem .env: segue com o ambiente como está
}

/** Lê um número de CLI/env; vazio ou inválido → undefined (o nó usa o default). */
function numOpt(raw: string | undefined): number | undefined {
  if (raw == null || raw === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

/** Liga/desliga por CLI/env: "true", "1", "yes" ligam; o resto, não. */
function boolOpt(raw: string | boolean | undefined): boolean | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (typeof raw === "boolean") return raw;
  return /^(true|1|yes|sim)$/i.test(raw.trim());
}

/** Default da espera pelas checagens dentro do GitHub Actions: o bastante para um CI típico. */
const DEFAULT_CHECKS_WAIT_SECONDS = 900;

/**
 * As checagens determinísticas que o Argos lê antes de revisar. Um arquivo dado vence
 * (qualquer CI: um array de {name, conclusion}, ou o `needs` de um workflow). Sem ele,
 * dentro do GitHub Actions, lê o commit do PR pela API do GitHub, esperando as outras
 * checagens terminarem até o prazo. Sem nenhum dos dois, ou com erro na leitura, [] —
 * e o Argos revisa como antes.
 */
async function resolveChecks(opts: { file?: string; changed?: string; wait?: number; exclude?: string }): Promise<Check[]> {
  const fromFile = loadChecks(opts.file);
  if (opts.file) return fromFile;
  const repository = process.env.GITHUB_REPOSITORY;
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  const sha = opts.changed?.split("...")[1]?.trim();
  if (!repository || !token || !sha || !/^[0-9a-f]{7,40}$/i.test(sha)) return [];
  const inActions = process.env.GITHUB_ACTIONS === "true";
  try {
    return await fetchGithubChecks({
      repository,
      sha,
      token,
      api: process.env.GITHUB_API_URL,
      selfRunId: process.env.GITHUB_RUN_ID,
      exclude: opts.exclude ? new RegExp(opts.exclude) : undefined,
      waitSeconds: opts.wait ?? (inActions ? DEFAULT_CHECKS_WAIT_SECONDS : 0),
    });
  } catch (error) {
    process.stderr.write(`checagens: não consegui ler do GitHub (${error instanceof Error ? error.message : error}); sigo sem elas\n`);
    return [];
  }
}

/**
 * As lentes extras (skill packs). Falha fechada: uma entrada inválida para a execução
 * aqui, antes de qualquer chamada ao modelo, e nunca vira um comment sem a lente.
 */
function resolvePacks(raw: string | undefined, repoPath: string): SkillPacks | undefined {
  try {
    const packs = resolveSkillPacks(parseSkillPacks(raw), repoPath);
    // A cópia vive em tmp só durante a review. `exit` não roda em SIGINT/SIGTERM:
    // os sinais apagam a cópia e saem com 128 + o número do sinal.
    if (packs) {
      const cleanup = (): void => rmSync(packs.pluginPath, { recursive: true, force: true });
      process.on("exit", cleanup);
      process.on("SIGINT", () => {
        cleanup();
        process.exit(130);
      });
      process.on("SIGTERM", () => {
        cleanup();
        process.exit(143);
      });
    }
    return packs;
  } catch (error) {
    if (!(error instanceof SkillPackError)) throw error;
    process.stderr.write(`skill-packs: ${error.message}\n`);
    process.exit(1);
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      pr: { type: "string" },
      changed: { type: "string" },
      "repo-path": { type: "string" },
      model: { type: "string" },
      "clef-model": { type: "string" },
      "clef-shadow-model": { type: "string" },
      "decisor-provider": { type: "string" },
      "bedrock-model": { type: "string" },
      "auto-merge-min": { type: "string" },
      "regression-max": { type: "string" },
      checks: { type: "string" },
      "checks-wait": { type: "string" },
      "checks-exclude": { type: "string" },
      "exec-commands": { type: "string" },
      "same-repository": { type: "string" },
      "head-ref": { type: "string" },
      fix: { type: "string" },
      "max-rounds": { type: "string" },
      "skill-packs": { type: "string" },
    },
  });

  const repoPath = values["repo-path"] ?? process.cwd();
  // Antes de montar o grafo: com lente inválida, o modelo nem é chamado.
  const skillPacks = resolvePacks(values["skill-packs"] ?? process.env.ARGOS_SKILL_PACKS, repoPath);

  const graph = buildGraph();
  const input = {
    pr: values.pr ? Number(values.pr) : 0,
    changed: values.changed,
    repoPath,
    // Vazio → o nó aplica o default da plataforma (flag vence env).
    model: values.model ?? process.env.ARGOS_MODEL,
    clefModel: values["clef-model"] ?? process.env.CLEF_MODEL,
    clefShadowModel: values["clef-shadow-model"] ?? process.env.CLEF_SHADOW_MODEL,
    provider: values["decisor-provider"] ?? process.env.DECISOR_PROVIDER,
    bedrockModel: values["bedrock-model"] ?? process.env.BEDROCK_MODEL,
    autoMergeMin: numOpt(values["auto-merge-min"] ?? process.env.DECISOR_AUTO_MERGE_MIN),
    regressionMax: numOpt(values["regression-max"] ?? process.env.DECISOR_REGRESSION_MAX),
    checks: await resolveChecks({
      file: values.checks ?? process.env.ARGOS_CHECKS_FILE,
      changed: values.changed,
      wait: numOpt(values["checks-wait"] ?? process.env.ARGOS_CHECKS_WAIT),
      exclude: values["checks-exclude"] ?? process.env.ARGOS_CHECKS_EXCLUDE,
    }),
    execution: resolveExecution({
      commands: values["exec-commands"] ?? process.env.ARGOS_EXEC_COMMANDS,
      sameRepository: boolOpt(values["same-repository"] ?? process.env.ARGOS_SAME_REPOSITORY),
      headRef: values["head-ref"] ?? process.env.ARGOS_HEAD_REF,
    }),
    fix: boolOpt(values.fix ?? process.env.ARGOS_FIX) ?? false,
    maxRounds: numOpt(values["max-rounds"] ?? process.env.ARGOS_MAX_ROUNDS),
    skillPacks,
  };

  // Cospe uma prévia por etapa conforme o grafo avança; acumula o resultado.
  // A entrada também vai para o resultado: as checagens que o Argos leu são parte do parecer.
  const final: Partial<ReviewStateT> = { pr: input.pr, changed: input.changed, checks: input.checks, execution: input.execution };
  const stream = await graph.stream(input, { streamMode: "updates" });
  for await (const update of stream) {
    for (const [node, patch] of Object.entries(update) as [string, Partial<ReviewStateT>][]) {
      process.stderr.write(renderPreview(node, patch) + "\n");
      Object.assign(final, patch);
    }
  }

  // O comentário renderizado (tabela de achados + parecer) vai no mesmo JSON,
  // pra o workflow só postar — a apresentação mora no runtime.
  final.comment = renderComment(final);

  console.log(JSON.stringify(final, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
