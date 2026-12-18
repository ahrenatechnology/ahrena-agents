import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import Cloudflare from "cloudflare";
import * as decisorModule from "./decisor";
import type { ReviewStateT } from "../state";

/* #39: no network and no credential; the Cloudflare client is a stub, and the
   account id / token are fake values set for the duration of each test. */
const FAKE_ACCOUNT = "0123456789abcdef0123456789abcdef";
const FAKE_TOKEN = "fake-token-do-not-leak-9f8e7d";

const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const key of ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"]) saved[key] = process.env[key];
  process.env.CLOUDFLARE_ACCOUNT_ID = FAKE_ACCOUNT;
  process.env.CLOUDFLARE_API_TOKEN = FAKE_TOKEN;
});
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

type Post = { path: string; body: { model: string; state: unknown; questions: unknown } };

/** #39: an envelope in the shape Workers AI returns for the System One API. */
function envelope(model: string, pAuto: number, pReg: number, risk = "low", tokens = { input: 1700, output: 40 }) {
  return {
    success: true,
    errors: [],
    result: {
      model,
      usage: { input_tokens: tokens.input, output_tokens: tokens.output },
      answers: {
        merge: {
          type: "choice",
          choice: pAuto >= 0.5 ? "auto_merge" : "hold_for_human",
          probabilities: { auto_merge: pAuto, hold_for_human: 1 - pAuto, block: 0 },
          confidence: 0.9,
        },
        regression: { type: "noul", noul: pReg },
        risk: {
          type: "score",
          score: 0,
          legend: { "0": risk, "1": "medium", "2": "high", "3": "critical" },
          probabilities: {},
          confidence: 0.9,
        },
      },
    },
  };
}

/** #39: stub of the Cloudflare client; records each post and answers per model path suffix. */
function stubClient(responses: Record<string, unknown | Error>) {
  const posts: Post[] = [];
  return {
    posts,
    client: {
      async post(path: string, opts: { body: Post["body"] }): Promise<unknown> {
        posts.push({ path, body: opts.body });
        const model = path.split("/").pop() as string;
        const response = responses[model];
        if (response instanceof Error) throw response;
        if (response === undefined) throw new Error(`no stub for ${model}`);
        return response;
      },
    },
  };
}

function baseState(extra: Partial<ReviewStateT> = {}): ReviewStateT {
  return { pr: 123, verdict: "approve", findings: [], summary: "looks fine", ...extra } as ReviewStateT;
}

async function run(state: ReviewStateT, responses: Record<string, unknown | Error>) {
  const { posts, client } = stubClient(responses);
  const lines: string[] = [];
  const patch = await decisorModule.runDecisor(state, { client, log: (line: string) => lines.push(line) });
  return { patch, posts, lines };
}

function samples(lines: string[]): Record<string, unknown>[] {
  return lines
    .filter((line) => line.startsWith("decisor-sample "))
    .map((line) => JSON.parse(line.slice("decisor-sample ".length)) as Record<string, unknown>);
}

test("#39/AC-1: with no model configured it posts to clef-2 with model clef-2 in the body", async () => {
  const { posts } = await run(baseState(), { "clef-2": envelope("clef-2", 0.9, 0.05) });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].path, `/accounts/${FAKE_ACCOUNT}/ai/run/@cf/cloudflare/clef-2`);
  assert.equal(posts[0].body.model, "clef-2");
});

test("#39/AC-1: an empty clefModel falls back to the clef-2 default", async () => {
  const { posts } = await run(baseState({ clefModel: "" }), { "clef-2": envelope("clef-2", 0.9, 0.05) });
  assert.equal(posts[0].body.model, "clef-2");
});

test("#39/AC-2: with clefModel clef it posts to clef with model clef in the body", async () => {
  const { posts } = await run(baseState({ clefModel: "clef" }), { clef: envelope("clef", 0.9, 0.05) });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].path, `/accounts/${FAKE_ACCOUNT}/ai/run/@cf/cloudflare/clef`);
  assert.equal(posts[0].body.model, "clef");
});

for (const model of ["clef", "clef-2"]) {
  test(`#39/AC-3: ${model} answer above both thresholds becomes auto_merge`, async () => {
    const { patch } = await run(baseState({ clefModel: model }), { [model]: envelope(model, 0.85, 0.15) });
    assert.match(patch.decision as string, /^auto_merge: /);
  });

  test(`#39/AC-3: ${model} answer with P(auto_merge) below the minimum is hold_for_human`, async () => {
    const { patch } = await run(baseState({ clefModel: model }), { [model]: envelope(model, 0.84, 0.01) });
    assert.match(patch.decision as string, /^hold_for_human: /);
  });

  test(`#39/AC-3: ${model} answer with P(regression) above the maximum is hold_for_human`, async () => {
    const { patch } = await run(baseState({ clefModel: model }), { [model]: envelope(model, 0.99, 0.16) });
    assert.match(patch.decision as string, /^hold_for_human: /);
  });

  test(`#39/AC-3: ${model} answer with a missing answer is hold_for_human`, async () => {
    const res = envelope(model, 0.99, 0.01) as { result: { answers: Record<string, unknown> } };
    delete res.result.answers.regression;
    const { patch } = await run(baseState({ clefModel: model }), { [model]: res });
    assert.match(patch.decision as string, /^hold_for_human: /);
  });
}

test("#39/AC-3: custom thresholds from the state are honoured", async () => {
  const { patch } = await run(baseState({ autoMergeMin: 0.7, regressionMax: 0.3 }), {
    "clef-2": envelope("clef-2", 0.75, 0.25),
  });
  assert.match(patch.decision as string, /^auto_merge: /);
});

test("#39/AC-4: the decision line names the model that answered, on one line without backticks", async () => {
  const { patch } = await run(baseState(), { "clef-2": envelope("clef-2", 0.78, 0.08) });
  assert.equal(patch.decision, "hold_for_human: modelo=clef-2, risco=low, auto_merge=0.78, regressão=0.08");
  assert.ok(!(patch.decision as string).includes("\n"));
  assert.ok(!(patch.decision as string).includes("`"));
});

test("#39/AC-4: with the rollback model the line says modelo=clef", async () => {
  const { patch } = await run(baseState({ clefModel: "clef" }), { clef: envelope("clef", 0.9, 0.05) });
  assert.match(patch.decision as string, /^auto_merge: modelo=clef, /);
});

test("#39/AC-5: with a shadow model both are asked the same questions over the same dossier", async () => {
  const { posts } = await run(baseState({ clefShadowModel: "clef" }), {
    "clef-2": envelope("clef-2", 0.9, 0.05),
    clef: envelope("clef", 0.6, 0.3),
  });
  assert.equal(posts.length, 2);
  assert.deepEqual(posts.map((p) => p.body.model).sort(), ["clef", "clef-2"]);
  assert.deepEqual(posts[0].body.state, posts[1].body.state);
  assert.deepEqual(posts[0].body.questions, posts[1].body.questions);
});

test("#39/AC-5: one decisor-sample line per model call, with the comparison fields", async () => {
  const { lines } = await run(baseState({ clefShadowModel: "clef" }), {
    "clef-2": envelope("clef-2", 0.83, 0.08, "low", { input: 1700, output: 40 }),
    clef: envelope("clef", 0.6, 0.3, "medium", { input: 1650, output: 38 }),
  });
  const all = samples(lines);
  assert.equal(all.length, 2);
  assert.equal(lines.length, 2, "nothing else is written to the sink");
  const primary = all.find((s) => s.role === "primary") as Record<string, unknown>;
  const shadow = all.find((s) => s.role === "shadow") as Record<string, unknown>;
  assert.equal(primary.model, "clef-2");
  assert.equal(primary.action, "hold_for_human");
  assert.equal(primary.p_auto_merge, 0.83);
  assert.equal(primary.p_regression, 0.08);
  assert.equal(primary.risk, "low");
  assert.equal(primary.input_tokens, 1700);
  assert.equal(primary.output_tokens, 40);
  assert.equal(primary.pr, 123);
  assert.equal(typeof primary.latency_ms, "number");
  assert.equal(shadow.model, "clef");
  assert.equal(shadow.p_auto_merge, 0.6);
  assert.equal(shadow.risk, "medium");
  assert.equal(shadow.input_tokens, 1650);
});

test("#39/AC-5: a sample line is a single line of JSON with a fixed prefix", async () => {
  const { lines } = await run(baseState({ clefShadowModel: "clef" }), {
    "clef-2": envelope("clef-2", 0.9, 0.05),
    clef: envelope("clef", 0.9, 0.05),
  });
  for (const line of lines) {
    assert.ok(line.startsWith("decisor-sample {"));
    assert.ok(!line.includes("\n"));
  }
});

test("#39/AC-5: only the primary answer sets the decision", async () => {
  const { patch } = await run(baseState({ clefShadowModel: "clef" }), {
    "clef-2": envelope("clef-2", 0.5, 0.5),
    clef: envelope("clef", 0.99, 0.01),
  });
  assert.match(patch.decision as string, /^hold_for_human: modelo=clef-2, /);
});

test("#39/AC-5: without a shadow model only the primary is asked and one line is written", async () => {
  const { posts, lines } = await run(baseState(), { "clef-2": envelope("clef-2", 0.9, 0.05) });
  assert.equal(posts.length, 1);
  assert.equal(samples(lines).length, 1);
});

test("#39/AC-5: the shadow is ignored when the provider is not cloudflare", async () => {
  const { client, posts } = stubClient({});
  const lines: string[] = [];
  const bedrock = async () => envelope("bedrock-model", 0.9, 0.05).result.answers as never;
  const patch = await decisorModule.runDecisor(baseState({ provider: "bedrock", bedrockModel: "bedrock-model", clefShadowModel: "clef" }), {
    client,
    bedrock,
    log: (line: string) => lines.push(line),
  });
  assert.equal(posts.length, 0);
  assert.match(patch.decision as string, /^auto_merge: modelo=bedrock-model, /);
  assert.equal(samples(lines).length, 1);
});

const ARN_MESSAGE = "AccessDenied: User arn:aws:iam::123456789012:role/ci is not authorized on arn:aws:bedrock:us-east-1::foundation-model/x";

/** #39: an SDK error, the Cloudflare SDK's own class, with a status and a provider message. */
function httpError(status: number, message: string) {
  return new Cloudflare.APIError(status, undefined, message, undefined);
}

test("#39/AC-6: a shadow failure is logged as closed fields and the decision is unchanged", async () => {
  const withShadow = await run(baseState({ clefShadowModel: "clef" }), {
    "clef-2": envelope("clef-2", 0.9, 0.05),
    clef: httpError(503, ARN_MESSAGE),
  });
  const withoutShadow = await run(baseState(), { "clef-2": envelope("clef-2", 0.9, 0.05) });
  assert.equal(withShadow.patch.decision, withoutShadow.patch.decision);
  const shadow = samples(withShadow.lines).find((s) => s.role === "shadow") as Record<string, unknown>;
  assert.equal(shadow.model, "clef");
  assert.equal(shadow.error_type, "http");
  assert.equal(shadow.status, 503);
  assert.ok(!("error" in shadow));
});

test("#39/AC-6: a shadow envelope with success=false logs envelope_failure and the numeric code, never the message", async () => {
  const { patch, lines } = await run(baseState({ clefShadowModel: "clef" }), {
    "clef-2": envelope("clef-2", 0.9, 0.05),
    clef: { success: false, errors: [{ code: 5007, message: "bad model" }] },
  });
  assert.match(patch.decision as string, /^auto_merge: modelo=clef-2/);
  const shadow = samples(lines).find((s) => s.role === "shadow") as Record<string, unknown>;
  assert.equal(shadow.error_type, "envelope_failure");
  assert.equal(shadow.cf_error_code, 5007);
  assert.ok(!lines.join("\n").includes("bad model"));
});

test("#39/AC-6: when the primary fails the decision is hold_for_human with the error type and the shadow cannot rescue it", async () => {
  const { patch, lines } = await run(baseState({ clefShadowModel: "clef" }), {
    "clef-2": new Error("boom"),
    clef: envelope("clef", 0.99, 0.01),
  });
  assert.equal(patch.decision, "hold_for_human: Decisor indisponível (unknown)");
  const primary = samples(lines).find((s) => s.role === "primary") as Record<string, unknown>;
  assert.equal(primary.error_type, "unknown");
  assert.ok(!lines.join("\n").includes("boom"));
});

test("#39/AC-6: a timeout is labelled timeout on the sample line and in the decision", async () => {
  const { patch, lines } = await run(baseState(), { "clef-2": new Cloudflare.APIConnectionTimeoutError() });
  assert.equal(patch.decision, "hold_for_human: Decisor indisponível (timeout)");
  assert.equal(samples(lines)[0].error_type, "timeout");
});

test("#39/AC-6: missing credentials are labelled missing_credentials", async () => {
  delete process.env.CLOUDFLARE_API_TOKEN;
  const lines: string[] = [];
  const patch = await decisorModule.runDecisor(baseState(), { log: (line: string) => lines.push(line) });
  assert.equal(patch.decision, "hold_for_human: Decisor indisponível (missing_credentials)");
  assert.equal(samples(lines)[0].error_type, "missing_credentials");
});

test("#39/AC-7: a provider message with infrastructure identifiers never reaches the sample line or the decision", async () => {
  const { patch, lines } = await run(baseState({ clefShadowModel: "clef" }), {
    "clef-2": httpError(403, ARN_MESSAGE),
    clef: new Error(ARN_MESSAGE),
  });
  for (const text of [patch.decision as string, ...lines]) {
    assert.ok(!text.includes("arn:"), text);
    assert.ok(!text.includes("123456789012"), text);
    assert.ok(!text.includes("AccessDenied"), text);
  }
  assert.equal(patch.decision, "hold_for_human: Decisor indisponível (http)");
});

test("#39/AC-7: a Bedrock failure with an ARN in its message is labelled, not echoed", async () => {
  const lines: string[] = [];
  const bedrock = async () => {
    throw Object.assign(new Error(ARN_MESSAGE), { $metadata: { httpStatusCode: 403 } });
  };
  const patch = await decisorModule.runDecisor(baseState({ provider: "bedrock", bedrockModel: "m" }), {
    bedrock,
    log: (line: string) => lines.push(line),
  });
  assert.equal(patch.decision, "hold_for_human: Decisor indisponível (http)");
  const sample = samples(lines)[0];
  assert.equal(sample.error_type, "http");
  assert.equal(sample.status, 403);
  assert.ok(!lines.join("\n").includes("arn:"));
});

test("#39/AC-7: no log line or decision carries the token or the account id, on failure", async () => {
  const leaky = (model: string) =>
    httpError(401, `POST https://api.cloudflare.com/client/v4/accounts/${FAKE_ACCOUNT}/ai/run/@cf/cloudflare/${model} 401 Bearer ${FAKE_TOKEN}`);
  const { patch, lines } = await run(baseState({ clefShadowModel: "clef" }), {
    "clef-2": leaky("clef-2"),
    clef: leaky("clef"),
  });
  for (const text of [patch.decision as string, ...lines]) {
    assert.ok(!text.includes(FAKE_TOKEN), text);
    assert.ok(!text.includes(FAKE_ACCOUNT), text);
  }
  assert.equal(samples(lines).length, 2);
});

test("#39/AC-7: no log line or decision carries the token or the account id, on success", async () => {
  const { patch, lines } = await run(baseState({ clefShadowModel: "clef" }), {
    "clef-2": envelope("clef-2", 0.9, 0.05),
    clef: envelope("clef", 0.9, 0.05),
  });
  for (const text of [patch.decision as string, ...lines]) {
    assert.ok(!text.includes(FAKE_TOKEN));
    assert.ok(!text.includes(FAKE_ACCOUNT));
  }
});

test("#39/AC-7: sample lines carry no dossier content", async () => {
  const { lines } = await run(baseState({ summary: "SECRET-DOSSIER-TEXT", clefShadowModel: "clef" }), {
    "clef-2": envelope("clef-2", 0.9, 0.05),
    clef: envelope("clef", 0.9, 0.05),
  });
  for (const line of lines) assert.ok(!line.includes("SECRET-DOSSIER-TEXT"));
});

const MODEL_ARN = "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc";

test("#39/AC-7: a Bedrock model given as an ARN reaches the decision and the sample line by its last segment only", async () => {
  const lines: string[] = [];
  const bedrock = async () => envelope("ignored", 0.9, 0.05).result.answers as never;
  const patch = await decisorModule.runDecisor(baseState({ provider: "bedrock", bedrockModel: MODEL_ARN }), {
    bedrock,
    log: (line: string) => lines.push(line),
  });
  for (const text of [patch.decision as string, ...lines]) {
    assert.ok(!text.includes("123456789012"), text);
    assert.ok(!text.includes("arn:"), text);
  }
  assert.match(patch.decision as string, /modelo=abc,/);
  assert.equal(samples(lines)[0].model, "abc");
});

const INFERENCE_PROFILE_ARN =
  "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-3-5-sonnet-20240620-v1:0";

test("#39/AC-7: an ARN whose model id carries a version suffix is logged as the id after the last slash", async () => {
  const lines: string[] = [];
  const bedrock = async () => envelope("ignored", 0.9, 0.05).result.answers as never;
  const patch = await decisorModule.runDecisor(baseState({ provider: "bedrock", bedrockModel: INFERENCE_PROFILE_ARN }), {
    bedrock,
    log: (line: string) => lines.push(line),
  });
  assert.match(patch.decision as string, /modelo=us\.anthropic\.claude-3-5-sonnet-20240620-v1:0,/);
  assert.equal(samples(lines)[0].model, "us.anthropic.claude-3-5-sonnet-20240620-v1:0");
  for (const text of [patch.decision as string, ...lines]) assert.ok(!text.includes("123456789012"), text);
});

test("#39/AC-7: an ARN model on a failed call is also logged by its last segment only", async () => {
  const lines: string[] = [];
  const bedrock = async () => {
    throw new Error("boom");
  };
  await decisorModule.runDecisor(baseState({ provider: "bedrock", bedrockModel: MODEL_ARN }), {
    bedrock,
    log: (line: string) => lines.push(line),
  });
  assert.ok(!lines.join("\n").includes("123456789012"));
  assert.equal(samples(lines)[0].model, "abc");
});

test("#39/AC-6: a failure outside Clef, HTTP and timeout logs the error class name, never its message", async () => {
  class InterpretationError extends Error {}
  const { patch, lines } = await run(baseState(), { "clef-2": new InterpretationError("secret detail 123456789012") });
  assert.equal(patch.decision, "hold_for_human: Decisor indisponível (unknown)");
  const sample = samples(lines)[0];
  assert.equal(sample.error_type, "unknown");
  assert.equal(sample.error_name, "InterpretationError");
  assert.ok(!lines.join("\n").includes("secret detail"));
});

test("#39/AC-6: error_name keeps only word characters, at most 40, and is omitted when the error has no name", async () => {
  const odd = Object.assign(new Error("x"), { name: "Bad Name: arn/role-" + "z".repeat(60) });
  const { lines } = await run(baseState(), { "clef-2": odd });
  const name = samples(lines)[0].error_name as string;
  assert.match(name, /^\w{1,40}$/);
  assert.ok(!name.includes(":") && !name.includes("/") && !name.includes(" "));

  const bareLines: string[] = [];
  const bedrock = async () => {
    throw "not an error object";
  };
  await decisorModule.runDecisor(baseState({ provider: "bedrock", bedrockModel: "m" }), {
    bedrock,
    log: (line: string) => bareLines.push(line),
  });
  assert.ok(!("error_name" in samples(bareLines)[0]));
});
