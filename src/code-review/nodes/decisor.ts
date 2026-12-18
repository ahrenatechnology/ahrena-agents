import { execFileSync } from "node:child_process";
import type { ReviewStateT } from "../state";
import { runClef, describeFailure, DEFAULT_CLEF_MODEL, type ClefAnswers, type ClefClient, type ClefQuestion, type ClefResult } from "../clef";
import { runBedrockDecision } from "../bedrock";
import { countFindings } from "../findings";
import { countChecks } from "../checks";

/**
 * Perguntas tipadas que o Clef responde sobre o PR — o contrato do decisor.
 * Instruções em inglês (modelo foi avaliado assim); o dossiê pode ser PT.
 */
const QUESTIONS: Record<string, ClefQuestion> = {
  merge: {
    type: "choice",
    instructions: "Given the review dossier, what action should this pull request get?",
    criteria: {
      auto_merge: "Low risk; safe to merge without a human",
      hold_for_human: "Needs a human to look before merging",
      block: "Should not be merged as-is",
    },
  },
  regression: {
    type: "noul",
    instructions: "Is there a relevant risk of a production regression from this change?",
  },
  risk: {
    type: "score",
    instructions: "Overall risk level of merging this pull request now",
    criteria: ["low", "medium", "high", "critical"],
  },
};

/**
 * Defaults da PLATAFORMA para os limiares do gate probabilístico — os valores
 * que a gente já testou. O cliente sobrescreve por parâmetro (--auto-merge-min
 * / --regression-max, ou env DECISOR_*). Primeiro corte; calibrar no uso real.
 */
const DEFAULT_AUTO_MERGE_MIN = 0.85; // prob. mínima de auto_merge
const DEFAULT_REGRESSION_MAX = 0.15; // prob. máxima de regressão tolerada

/** Prende uma probabilidade em [0,1]; fora disso (ou vazio) cai no default. */
function clampProb(value: number | undefined, fallback: number): number {
  if (value == null || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

/** Estatísticas do diff, um sinal forte de risco. Null se não der para medir. */
function diffStats(repoPath: string, changed?: string) {
  if (!changed) return null;
  try {
    const out = execFileSync("git", ["diff", "--numstat", changed], { cwd: repoPath, encoding: "utf8" });
    let files = 0;
    let additions = 0;
    let deletions = 0;
    for (const line of out.trim().split("\n").filter(Boolean)) {
      const [add, del] = line.split("\t");
      files += 1;
      additions += Number(add) || 0;
      deletions += Number(del) || 0;
    }
    return { files, additions, deletions };
  } catch {
    return null;
  }
}

/** Monta o dossiê (o `state` do Clef) com o que o grafo já apurou. */
function buildDossier(state: ReviewStateT) {
  const findings = state.findings ?? [];
  return {
    verdict: state.verdict,
    findings, // achados estruturados: sinal mais objetivo que a prosa
    counts: countFindings(findings),
    // As checagens determinísticas: o Clef pesa o parecer do Argos junto com o que o
    // pipeline provou (todas verdes, quantas, quais).
    checks: countChecks(state.checks ?? []),
    review: (state.summary ?? "").slice(0, 8000),
    diff: diffStats(state.repoPath, state.changed),
    changed: state.changed ?? null,
  };
}

/** A leitura das respostas: a mesma para qualquer modelo e provider (#39). */
interface Reading {
  action: "auto_merge" | "hold_for_human";
  pAuto: number;
  pReg: number;
  risk: string;
}

/** Aplica os limiares (parametrizáveis) sobre as probabilidades; resposta ausente → hold_for_human (#39). */
function interpret(answers: ClefAnswers, autoMergeMin: number, regressionMax: number): Reading {
  const merge = answers.merge;
  const regression = answers.regression;
  const risk = answers.risk;

  let pAuto = 0;
  if (merge && merge.type === "choice") pAuto = merge.probabilities.auto_merge ?? 0;
  let pReg = 1;
  if (regression && regression.type === "noul") pReg = regression.noul;
  let riskLabel = "?";
  if (risk && risk.type === "score") riskLabel = risk.legend[String(Math.round(risk.score))] ?? "?";

  const action = pAuto >= autoMergeMin && pReg <= regressionMax ? "auto_merge" : "hold_for_human";
  return { action, pAuto, pReg, risk: riskLabel };
}

/** A linha de decisão: uma linha curta, sem crases, com o modelo que respondeu (#39). */
function decisionLine(reading: Reading, model: string): string {
  return `${reading.action}: modelo=${model}, risco=${reading.risk}, auto_merge=${reading.pAuto.toFixed(2)}, regressão=${reading.pReg.toFixed(2)}`;
}

/**
 * O nome do modelo que vai para o log e para a decisão: só caracteres de id de modelo, tamanho limitado (#39).
 * Um ARN leva o id da conta AWS, então dele só sai o que vem depois da última `/` (ou da última `:` se não houver `/`), o id do modelo com seu sufixo de versão (#39).
 */
function safeModelName(raw: string): string {
  const cut = raw.includes("/") ? raw.lastIndexOf("/") : raw.lastIndexOf(":");
  const name = raw.startsWith("arn:") ? raw.slice(cut + 1) : raw;
  return name.replace(/[^\w.@/:-]/g, "").slice(0, 64);
}

/** A classe do erro, só `[A-Za-z0-9_]` e até 40 caracteres; nunca a mensagem; ausente se não houver (#39). */
function safeErrorName(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const name = error.name !== "Error" ? error.name : error.constructor.name;
  const clean = String(name).replace(/[^A-Za-z0-9_]/g, "").slice(0, 40);
  return clean || undefined;
}

/** Dependências injetáveis do nó: nos testes, o cliente da Cloudflare e o destino do log são stubs (#39). */
export interface DecisorDeps {
  client?: ClefClient;
  bedrock?: typeof runBedrockDecision;
  /** Destino das linhas `decisor-sample`; default: stderr (#39). */
  log?: (line: string) => void;
}

type Role = "primary" | "shadow";

type Outcome = { ok: true; answers: ClefAnswers; model: string } | { ok: false; errorType: string };

/**
 * Faz UMA chamada de modelo e escreve a linha `decisor-sample` dela (#39). Nunca lança:
 * a falha volta como `ok: false` com o rótulo fechado do erro, para a sombra jamais
 * derrubar o primário (#39). A linha só leva campos nomeados: nada do dossiê, nem
 * o texto de um erro — só `error_type`, `error_name`, `status` e `cf_error_code`.
 */
async function ask(
  role: Role,
  requested: string,
  pr: number | undefined,
  call: () => Promise<ClefResult>,
  reading: (answers: ClefAnswers) => Reading,
  log: (line: string) => void,
): Promise<Outcome> {
  const started = performance.now();
  const emit = (fields: Record<string, unknown>) => {
    try {
      log(`decisor-sample ${JSON.stringify(fields)}`);
    } catch {
      // um sumidouro de log quebrado não pode mudar a decisão (#39)
    }
  };
  try {
    const result = await call();
    const model = safeModelName(result.model || requested) || safeModelName(requested);
    const r = reading(result.answers);
    emit({
      role,
      model,
      action: r.action,
      p_auto_merge: r.pAuto,
      p_regression: r.pReg,
      risk: r.risk,
      latency_ms: result.latencyMs,
      input_tokens: result.inputTokens,
      output_tokens: result.outputTokens,
      pr,
    });
    return { ok: true, answers: result.answers, model };
  } catch (error) {
    const failure = describeFailure(error);
    emit({
      role,
      model: safeModelName(requested),
      error_type: failure.errorType,
      error_name: safeErrorName(error),
      status: failure.status,
      cf_error_code: failure.cfErrorCode,
      latency_ms: Math.round(performance.now() - started),
      pr,
    });
    return { ok: false, errorType: failure.errorType };
  }
}

/**
 * O Decisor com dependências injetáveis: pergunta ao Clef (modelo de decisão,
 * Workers AI) e aplica os limiares — o lado probabilístico do merge gate. Com
 * `clefShadowModel` (provider cloudflare), pergunta também ao modelo em sombra,
 * em paralelo, com as mesmas perguntas sobre o mesmo dossiê: só o primário
 * decide; a sombra só deixa a linha `decisor-sample` para a comparação.
 */
export async function runDecisor(state: ReviewStateT, deps: DecisorDeps = {}): Promise<Partial<ReviewStateT>> {
  const log = deps.log ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const bedrock = deps.bedrock ?? runBedrockDecision;
  let autoMergeMin: number;
  let regressionMax: number;
  let dossier: ReturnType<typeof buildDossier>;
  try {
    autoMergeMin = clampProb(state.autoMergeMin, DEFAULT_AUTO_MERGE_MIN);
    regressionMax = clampProb(state.regressionMax, DEFAULT_REGRESSION_MAX);
    dossier = buildDossier(state);
  } catch (error) {
    return { decision: `hold_for_human: Decisor indisponível (${describeFailure(error).errorType})` };
  }
  const read = (answers: ClefAnswers) => interpret(answers, autoMergeMin, regressionMax);

  /* #39: provider pluggável. Cloudflare (Clef nativo) é o default; bedrock usa um
     LLM on-demand na AWS e devolve a MESMA forma de respostas. */
  const provider = (state.provider || "cloudflare").toLowerCase();
  const askClef = (model: string) => () =>
    runClef({ state: dossier, questions: QUESTIONS, model, client: deps.client });

  let primary: Promise<Outcome>;
  let shadow: Promise<Outcome> | undefined;
  if (provider === "bedrock") {
    const bedrockModel = state.bedrockModel || "bedrock";
    primary = ask(
      "primary",
      bedrockModel,
      state.pr,
      async () => {
        const started = performance.now();
        const answers = await bedrock({ state: dossier, questions: QUESTIONS, model: state.bedrockModel });
        return { answers, model: bedrockModel, latencyMs: Math.round(performance.now() - started) };
      },
      read,
      log,
    );
  } else {
    const clefModel = state.clefModel || DEFAULT_CLEF_MODEL;
    primary = ask("primary", clefModel, state.pr, askClef(clefModel), read, log);
    if (state.clefShadowModel) {
      shadow = ask("shadow", state.clefShadowModel, state.pr, askClef(state.clefShadowModel), read, log);
    }
  }

  /* #39: `ask` nunca lança, então a sombra não derruba o primário. O Promise.all espera
     pela sombra mesmo quando o primário falhou, para a linha dela sair antes de o
     processo terminar; o timeout do SDK limita essa espera. */
  const [outcome] = await Promise.all([primary, shadow]);
  if (!outcome.ok) return { decision: `hold_for_human: Decisor indisponível (${outcome.errorType})` };
  return { decision: decisionLine(read(outcome.answers), outcome.model) };
}

/**
 * Nó do Decisor: o `runDecisor` com as dependências reais. É report-only: escreve
 * a decisão em `state.decision`; quem mergeia é o workflow (gate determinístico).
 * Em falha (sem credencial / indisponível), degrada para "hold_for_human".
 */
export async function decisor(state: ReviewStateT): Promise<Partial<ReviewStateT>> {
  return runDecisor(state);
}
