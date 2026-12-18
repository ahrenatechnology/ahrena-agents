import Cloudflare from "cloudflare";

/** Default decision model (Workers AI). `CLEF_MODEL=clef` goes back to the previous model without a release (#39). */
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

/** The closed failure labels the Decisor records in place of the error text (#39). */
export type FailureType = "envelope_failure" | "missing_credentials" | "timeout" | "http" | "connection" | "unknown";

/** A failure of Clef itself: carries the label and the numeric code, never the provider's text (#39). */
export class ClefError extends Error {
  constructor(
    readonly kind: "envelope_failure" | "missing_credentials",
    readonly cfErrorCode?: number,
  ) {
    super(`Clef: ${kind}`);
    this.name = "ClefError";
  }
}

/** The closed fields of a failure: what may go to the log and the decision in place of the message (#39). */
export interface FailureFields {
  errorType: FailureType;
  status?: number;
  cfErrorCode?: number;
}

/**
 * Classifies a failure only by the error's class and shape, never by its text:
 * a provider's message can carry an ARN, an account id or other infrastructure (#39).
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

/** The part of the Cloudflare client the Decisor uses: injectable in tests (no network, no credential) (#39). */
export interface ClefClient {
  post(path: string, opts: { body: unknown }): Promise<unknown>;
}

/** What a call to Clef returns: the answers and what the Decisor records for each call (#39). */
export interface ClefResult {
  answers: ClefAnswers;
  /** The model that answered, according to the envelope; empty if the envelope did not say (#39). */
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  latencyMs: number;
}

/**
 * Calls the Clef decision model (Workers AI) through Cloudflare's official SDK.
 *
 * Uses `client.post` with a literal path on purpose: the `ai.run` helper escapes the
 * model id (`@cf/cloudflare/clef-2`) and breaks the route (400 "No route"). Through
 * `post` we keep what the SDK gives (auth, retry, timeout, typed error) without
 * the encoding bug. Requires CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN
 * (Workers AI scope); with an injected `client` only the account id is read.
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

  /* #39: the Workers AI envelope can come with HTTP 200 and success=false. The text of
     errors[].message does not leave here: only the numeric code, which the Decisor records. */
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
