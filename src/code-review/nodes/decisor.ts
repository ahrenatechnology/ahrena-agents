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

/** The reading of the answers: the same for any model and provider (#39). */
interface Reading {
  action: "auto_merge" | "hold_for_human";
  pAuto: number;
  pReg: number;
  risk: string;
}

/** Applies the (configurable) thresholds to the probabilities; a missing answer → hold_for_human (#39). */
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

/** The decision line: one short line, without backticks, with the model that answered (#39). */
function decisionLine(reading: Reading, model: string): string {
  return `${reading.action}: modelo=${model}, risco=${reading.risk}, auto_merge=${reading.pAuto.toFixed(2)}, regressão=${reading.pReg.toFixed(2)}`;
}

/**
 * The model name that goes to the log and to the decision: only model-id characters, limited length (#39).
 * An ARN carries the AWS account id, so only what comes after the last `/` leaves it (or after the last `:` if there is no `/`): the model id with its version suffix (#39).
 */
function safeModelName(raw: string): string {
  const cut = raw.includes("/") ? raw.lastIndexOf("/") : raw.lastIndexOf(":");
  const name = raw.startsWith("arn:") ? raw.slice(cut + 1) : raw;
  return name.replace(/[^\w.@/:-]/g, "").slice(0, 64);
}

/** The error's class, only `[A-Za-z0-9_]` and up to 40 characters; never the message; absent if there is none (#39). */
function safeErrorName(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const name = error.name !== "Error" ? error.name : error.constructor.name;
  const clean = String(name).replace(/[^A-Za-z0-9_]/g, "").slice(0, 40);
  return clean || undefined;
}

/** The node's injectable dependencies: in tests, the Cloudflare client and the log destination are stubs (#39). */
export interface DecisorDeps {
  client?: ClefClient;
  bedrock?: typeof runBedrockDecision;
  /** Destination of the `decisor-sample` lines; default: stderr (#39). */
  log?: (line: string) => void;
}

type Role = "primary" | "shadow";

type Outcome = { ok: true; answers: ClefAnswers; model: string } | { ok: false; errorType: string };

/**
 * Makes ONE model call and writes its `decisor-sample` line (#39). Never throws:
 * the failure comes back as `ok: false` with the error's closed label, so the shadow never
 * brings down the primary (#39). The line carries only named fields: nothing from the dossier, nor
 * an error's text — only `error_type`, `error_name`, `status` and `cf_error_code`.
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
      // a broken log sink must not change the decision (#39)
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
 * The Decisor with injectable dependencies: asks Clef (decision model,
 * Workers AI) and applies the thresholds — the probabilistic side of the merge gate. With
 * `clefShadowModel` (cloudflare provider), it also asks the shadow model,
 * in parallel, the same questions about the same dossier: only the primary
 * decides; the shadow only leaves the `decisor-sample` line for the comparison.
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

  /* #39: pluggable provider. Cloudflare (native Clef) is the default; bedrock uses an
     on-demand LLM on AWS and returns the SAME shape of answers. */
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

  /* #39: `ask` never throws, so the shadow does not bring down the primary. Promise.all waits
     for the shadow even when the primary failed, so its line is written before the
     process ends; the SDK timeout bounds that wait. */
  const [outcome] = await Promise.all([primary, shadow]);
  if (!outcome.ok) return { decision: `hold_for_human: Decisor indisponível (${outcome.errorType})` };
  return { decision: decisionLine(read(outcome.answers), outcome.model) };
}

/**
 * The Decisor node: `runDecisor` with the real dependencies. It is report-only: it writes
 * the decision to `state.decision`; the workflow is what merges (deterministic gate).
 * On failure (no credential / unavailable), it degrades to "hold_for_human".
 */
export async function decisor(state: ReviewStateT): Promise<Partial<ReviewStateT>> {
  return runDecisor(state);
}
