import Cloudflare from "cloudflare";

/** Modelo de decisão default (Workers AI). `CLEF_MODEL=clef` volta ao modelo anterior sem release (#39). */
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

/** Os rótulos fechados de falha que o Decisor registra no lugar do texto do erro (#39). */
export type FailureType = "envelope_failure" | "missing_credentials" | "timeout" | "http" | "connection" | "unknown";

/** Falha do próprio Clef: carrega o rótulo e o código numérico, nunca o texto do provedor (#39). */
export class ClefError extends Error {
  constructor(
    readonly kind: "envelope_failure" | "missing_credentials",
    readonly cfErrorCode?: number,
  ) {
    super(`Clef: ${kind}`);
    this.name = "ClefError";
  }
}

/** Os campos fechados de uma falha: o que pode ir ao log e à decisão no lugar da mensagem (#39). */
export interface FailureFields {
  errorType: FailureType;
  status?: number;
  cfErrorCode?: number;
}

/**
 * Classifica uma falha só pela classe e pela forma do erro, nunca pelo texto:
 * a mensagem de um provedor pode trazer ARN, id de conta ou outra infraestrutura (#39).
 */
export function describeFailure(error: unknown): FailureFields {
  if (error instanceof ClefError) {
    return { errorType: error.kind, cfErrorCode: error.cfErrorCode };
  }
  if (error instanceof Cloudflare.APIConnectionTimeoutError) return { errorType: "timeout" };
  if (error instanceof Cloudflare.APIConnectionError) return { errorType: "connection" };
  const shaped = error as { status?: unknown; $metadata?: { httpStatusCode?: unknown } } | null;
  const status = typeof shaped?.status === "number" ? shaped.status : shaped?.$metadata?.httpStatusCode;
  if (typeof status === "number") return { errorType: "http", status };
  return { errorType: "unknown" };
}

/** O pedaço do cliente da Cloudflare que o Decisor usa: injetável nos testes (sem rede, sem credencial) (#39). */
export interface ClefClient {
  post(path: string, opts: { body: unknown }): Promise<unknown>;
}

/** O que uma chamada ao Clef devolve: as respostas e o que o Decisor registra de cada chamada (#39). */
export interface ClefResult {
  answers: ClefAnswers;
  /** Modelo que respondeu, segundo o envelope; vazio se o envelope não disse (#39). */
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
    throw new ClefError("missing_credentials");
  }

  const model = input.model || DEFAULT_CLEF_MODEL;
  const client: ClefClient = input.client ?? new Cloudflare({ apiToken });
  const started = performance.now();
  const res = (await client.post(`/accounts/${accountId}/ai/run/@cf/cloudflare/${model}`, {
    body: { model, state: input.state, questions: input.questions },
  })) as ClefEnvelope;
  const latencyMs = Math.round(performance.now() - started);

  /* #39: o envelope da Workers AI pode vir com HTTP 200 e success=false. O texto de
     errors[].message não sai daqui: só o código numérico, que o Decisor registra. */
  if (!res.success || !res.result) {
    const code = res.errors?.[0]?.code;
    throw new ClefError("envelope_failure", typeof code === "number" ? code : undefined);
  }

  return {
    answers: res.result.answers,
    model: res.result.model ?? "",
    inputTokens: res.result.usage?.input_tokens,
    outputTokens: res.result.usage?.output_tokens,
    latencyMs,
  };
}
