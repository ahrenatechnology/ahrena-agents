import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { runClef, ClefError, DEFAULT_CLEF_MODEL, type ClefClient, type ClefQuestion } from "./clef";

// #39: the seam is exercised through the injected client, with no network and a fake account id.
const FAKE_ACCOUNT = "0123456789abcdef0123456789abcdef";
const questions: Record<string, ClefQuestion> = { regression: { type: "noul", instructions: "q" } };

const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const key of ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"]) saved[key] = process.env[key];
  process.env.CLOUDFLARE_ACCOUNT_ID = FAKE_ACCOUNT;
  process.env.CLOUDFLARE_API_TOKEN = "fake-token";
});
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function recording(response: unknown) {
  const posts: { path: string; body: { model: string } }[] = [];
  const client: ClefClient = {
    async post(path, opts) {
      posts.push({ path, body: opts.body as { model: string } });
      return response;
    },
  };
  return { posts, client };
}

const ok = {
  success: true,
  errors: [],
  result: { model: "clef-2", answers: { regression: { type: "noul", noul: 0.1 } }, usage: { input_tokens: 11, output_tokens: 3 } },
};

test("#39/AC-1: with no model it posts to the clef-2 path with model clef-2 in the body", async () => {
  const { posts, client } = recording(ok);
  await runClef({ state: {}, questions, client });
  assert.equal(DEFAULT_CLEF_MODEL, "clef-2");
  assert.equal(posts[0].path, `/accounts/${FAKE_ACCOUNT}/ai/run/@cf/cloudflare/clef-2`);
  assert.equal(posts[0].body.model, "clef-2");
});

test("#39/AC-2: an explicit model clef goes in the path and the body", async () => {
  const { posts, client } = recording(ok);
  await runClef({ state: {}, questions, model: "clef", client });
  assert.equal(posts[0].path, `/accounts/${FAKE_ACCOUNT}/ai/run/@cf/cloudflare/clef`);
  assert.equal(posts[0].body.model, "clef");
});

test("#39/AC-4: it returns the model the envelope names, the usage and a latency", async () => {
  const { client } = recording(ok);
  const result = await runClef({ state: {}, questions, client });
  assert.equal(result.model, "clef-2");
  assert.equal(result.inputTokens, 11);
  assert.equal(result.outputTokens, 3);
  assert.equal(typeof result.latencyMs, "number");
  assert.deepEqual(result.answers, ok.result.answers);
});

test("#39/AC-4: an envelope without model or usage yields an empty model and no tokens", async () => {
  const { client } = recording({ success: true, errors: [], result: { answers: {} } });
  const result = await runClef({ state: {}, questions, client });
  assert.equal(result.model, "");
  assert.equal(result.inputTokens, undefined);
});

test("#39/AC-6: an envelope with success=false throws a ClefError carrying the numeric code and not the provider message", async () => {
  const { client } = recording({ success: false, errors: [{ code: 5007, message: "arn:aws:iam::1:role/x" }] });
  await assert.rejects(runClef({ state: {}, questions, client }), (error: unknown) => {
    assert.ok(error instanceof ClefError);
    assert.equal(error.kind, "envelope_failure");
    assert.equal(error.cfErrorCode, 5007);
    assert.ok(!error.message.includes("arn:"));
    return true;
  });
});

test("#39/AC-6: an envelope with success=false and no errors throws without a code", async () => {
  const { client } = recording({ success: false });
  await assert.rejects(runClef({ state: {}, questions, client }), (error: unknown) => {
    assert.ok(error instanceof ClefError);
    assert.equal(error.cfErrorCode, undefined);
    return true;
  });
});

test("#39/AC-6: without an account id it throws a missing_credentials ClefError before any call", async () => {
  delete process.env.CLOUDFLARE_ACCOUNT_ID;
  const { posts, client } = recording(ok);
  await assert.rejects(runClef({ state: {}, questions, client }), (error: unknown) => {
    assert.ok(error instanceof ClefError);
    assert.equal(error.kind, "missing_credentials");
    return true;
  });
  assert.equal(posts.length, 0);
});
