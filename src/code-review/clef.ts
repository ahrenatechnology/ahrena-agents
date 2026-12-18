import Cloudflare from "cloudflare";

/** Modelo de decisão default (Workers AI). `CLEF_MODEL=clef` volta ao modelo anterior sem release. */
export const DEFAULT_CLEF_MODEL = "clef-2";

/** Uma pergunta tipada da System One API do Clef. */
export type ClefQuestion =
  | { type: "noul"; instructions: string }
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] };

/** Uma resposta do Clef — formato depende do tipo da pergunta. */
export type ClefAnswer =
  | { type: "noul"; noul: number }
  | { type: "choice"; choice: string; probabilities: Record<string, number>; confidence: number }
  | {
      type: "score";
      score: number;
      legend: Record<string, string>;
      probabilities: Record<string, number>;
      confidence: number;
    };

/** Respostas do Clef, uma por id de pergunta. */
export type ClefAnswers = Record<string, ClefAnswer | undefined>;

interface ClefEnvelope {
  result: { model: string; answers: ClefAnswers; usage?: { input_tokens: number; output_tokens: number } };
  success: boolean;
  errors: { code: number; message: string }[];
}

/** O pedaço do cliente da Cloudflare que o Decisor usa: injetável nos testes (sem rede, sem credencial). */
export interface ClefClient {
  post(path: string, opts: { body: unknown }): Promise<unknown>;
}

/** O que uma chamada ao Clef devolve: as respostas e o que o Decisor registra de cada chamada. */
export interface ClefResult {
  answers: ClefAnswers;
  /** Modelo que respondeu, segundo o envelope; vazio se o envelope não disse. */
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  latencyMs: number;
}

/**
 * Chama o modelo de decisão Clef (Workers AI) pelo SDK oficial da Cloudflare.
 *
 * Usa `client.post` com path literal de propósito: o helper `ai.run` escapa o
 * id do modelo (`@cf/cloudflare/clef-2`) e quebra a rota (400 "No route"). Pelo
 * `post` a gente mantém o que o SDK dá (auth, retry, timeout, erro tipado) sem
 * o bug de encoding. Requer CLOUDFLARE_ACCOUNT_ID e CLOUDFLARE_API_TOKEN
 * (escopo Workers AI); com `client` injetado só o account id é lido.
 */
export async function runClef(input: {
  state: unknown;
  questions: Record<string, ClefQuestion>;
  model?: string;
  client?: ClefClient;
}): Promise<ClefResult> {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || (!apiToken && !input.client)) {
    throw new Error("CLOUDFLARE_ACCOUNT_ID e CLOUDFLARE_API_TOKEN são obrigatórios para o Decisor");
  }

  const model = input.model || DEFAULT_CLEF_MODEL;
  const client: ClefClient = input.client ?? new Cloudflare({ apiToken });
  const started = performance.now();
  const res = (await client.post(`/accounts/${accountId}/ai/run/@cf/cloudflare/${model}`, {
    body: { model, state: input.state, questions: input.questions },
  })) as ClefEnvelope;
  const latencyMs = Math.round(performance.now() - started);

  // O envelope da Workers AI pode vir com HTTP 200 e success=false (ex.: erro de
  // modelo). Sem validar, a leitura de `result.answers` estoura com um TypeError
  // genérico; validando, o motivo real (errors[].message) chega ao chamador.
  if (!res.success || !res.result) {
    const message =
      res.errors?.map((e) => e.message).filter(Boolean).join("; ") || "resposta sem detalhe de erro";
    throw new Error(`Clef retornou falha: ${message}`);
  }

  return {
    answers: res.result.answers,
    model: res.result.model ?? "",
    inputTokens: res.result.usage?.input_tokens,
    outputTokens: res.result.usage?.output_tokens,
    latencyMs,
  };
}
