import assert from "node:assert/strict";
import test from "node:test";
import { createDecisionFetch, settings } from "../adapter.mjs";
import { GeminiDecisionPlugin } from "../index.mjs";

const endpoint = "https://relay.example/v1beta/decisions";
const url = "https://relay.example/v1beta/systemone";
const questions = {
  cancelled: { type: "noul", instructions: "订单是否已取消？" },
  status: { type: "choice", instructions: "选择订单状态", criteria: { pending: "处理中", cancelled: "已取消", other: null } },
  refund: { type: "score", instructions: "退款进度", criteria: ["尚未发起", "处理中", "已到账"] },
};
const answers = {
  cancelled: { type: "noul", noul: 0.01, confidence: 0.99 },
  status: { type: "choice", choice: "pending", confidence: 0.9, probabilities: { pending: 0.9, cancelled: 0.05, other: 0.05 } },
  refund: { type: "score", score: 1.9, confidence: 0.9, legend: { 0: "尚未发起", 1: "处理中", 2: "已到账" }, probabilities: { 0: 0, 1: 0.1, 2: 0.9 } },
};
const request = (state = "订单正在处理。") => ({ model: "gemini-decision-1", state, questions });
const reply = () => ({ model: "gemini-decision-1", answers, usage: { total_input_tokens: 226, total_output_tokens: 0 } });
const post = (body = request(), extra = {}) => ({ method: "POST", body: JSON.stringify(body), ...extra });

test("three question types preserve semantics, full state, answer metadata and zero output usage", async () => {
  const state = { history: [{ role: "user", content: "之前尚未退款" }], message: "退款现已到账", order: { id: "A100" } };
  const f = createDecisionFetch({ endpoint, authMode: "bearer", getAuth: async () => ({ type: "api", key: "test-only-key" }), fetchImpl: async (target, init) => {
    assert.equal(target, endpoint);
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.get("authorization"), "Bearer test-only-key");
    assert.equal(init.headers.has("cookie"), false);
    assert.equal(init.headers.has("x-api-key"), false);
    const body = JSON.parse(init.body);
    assert.equal(body.input, '{"history":[{"role":"user","content":"之前尚未退款"}],"message":"退款现已到账","order":{"id":"A100"}}');
    assert.equal("state" in body, false);
    assert.equal(body.questions.status.criteria.other, "");
    assert.deepEqual(body.questions.refund.criteria, ["尚未发起", "处理中", "已到账"]);
    assert.equal(body.questions.cancelled.type, "noul");
    return Response.json(reply());
  }});
  const res = await f(url, post(request(state), { headers: new Headers({ cookie: "private", "x-api-key": "wrong-key" }) }));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.answers, answers);
  assert.deepEqual(body.usage, { input_tokens: 226, output_tokens: 0 });
});

test("text and array state remain complete; byte bodies are accepted", async () => {
  const seen = [];
  const f = createDecisionFetch({ endpoint, getAuth: async () => ({ type: "api", key: "test-key" }), fetchImpl: async (_url, init) => {
    seen.push(JSON.parse(init.body).input);
    return Response.json(reply());
  }});
  assert.equal((await f(url, post())).status, 200);
  const bytes = new TextEncoder().encode(JSON.stringify(request(["previous", { message: "current" }])));
  assert.equal((await f(url, post(undefined, { body: bytes }))).status, 200);
  assert.deepEqual(seen, ["订单正在处理。", '["previous",{"message":"current"}]']);
});

test("each request uses the currently selected account and supports Google header mode", async () => {
  let key = "first-test-key";
  const seen = [];
  const f = createDecisionFetch({ endpoint, authMode: "google", getAuth: async () => ({ type: "api", key }), fetchImpl: async (_url, init) => {
    seen.push(init.headers.get("x-goog-api-key"));
    assert.equal(init.headers.has("authorization"), false);
    return Response.json(reply());
  }});
  await f(url, post());
  key = "second-test-key";
  await f(url, post());
  assert.deepEqual(seen, ["first-test-key", "second-test-key"]);
});

for (const [name, body] of [
  ["absent state", { model: "gemini-decision-1", questions }],
  ["questions array", { ...request(), questions: [] }],
  ["unknown model", { ...request(), model: "chat-model" }],
  ["invalid question type", { ...request(), questions: { q: { type: "predicate" } } }],
  ["invalid score order", { ...request(), questions: { q: { type: "score", criteria: {} } } }],
  ["invalid image URL", { ...request(), images: ["file:///private/image.png"] }],
  ["invalid media block", { ...request(), media: [{ type: "audio", uri: "https://example.com/audio.mp3" }] }],
]) {
  test(`invalid request is refused before sending: ${name}`, async () => {
    const f = createDecisionFetch({ endpoint, getAuth: async () => { assert.fail("must not request credentials"); } });
    assert.equal((await f(url, post(body))).status, 400);
  });
}

test("malformed JSON, an unrelated URL, and missing sign-in cannot reach upstream", async () => {
  const f = createDecisionFetch({ endpoint, getAuth: async () => null, fetchImpl: async () => assert.fail("must not reach upstream") });
  assert.equal((await f(url, post(undefined, { body: "{secret_input" }))).status, 400);
  assert.equal((await f("https://other.example/systemone", post())).status, 400);
  assert.equal((await f(url, post())).status, 401);
});

for (const status of [401, 429, 500]) {
  test(`upstream HTTP ${status} is not retried or turned into success, and cannot echo a key`, async () => {
    let calls = 0;
    const f = createDecisionFetch({ endpoint, getAuth: async () => ({ type: "api", key: "unit-secret" }), fetchImpl: async () => {
      calls++;
      return new Response("diagnostic body: unit-secret", { status, headers: { "retry-after": "7" } });
    }});
    const res = await f(url, post());
    assert.equal(res.status, status);
    assert.equal(res.headers.get("retry-after"), "7");
    assert.doesNotMatch(await res.text(), /unit-secret/);
    assert.equal(calls, 1);
  });
}

for (const [name, modify] of [
  ["empty answers", b => { b.answers = {}; }],
  ["missing answer", b => { delete b.answers.refund; }],
  ["wrong type", b => { b.answers.refund.type = "noul"; }],
  ["invalid noul", b => { b.answers.cancelled.noul = 2; }],
  ["unknown choice", b => { b.answers.status.choice = "nonexistent"; }],
  ["invalid score", b => { b.answers.refund.score = 9; }],
  ["missing usage", b => { delete b.usage; }],
  ["invalid usage", b => { b.usage.total_input_tokens = -1; }],
  ["embedded error", b => { b.error = { message: "upstream failure" }; }],
]) {
  test(`malformed upstream success fails explicitly: ${name}`, async () => {
    const body = structuredClone(reply());
    modify(body);
    const f = createDecisionFetch({ endpoint, getAuth: async () => ({ type: "api", key: "test-key" }), fetchImpl: async () => Response.json(body) });
    assert.equal((await f(url, post())).status, 502);
  });
}

test("blocked input with no answers is an explicit failure", async () => {
  const f = createDecisionFetch({ endpoint, getAuth: async () => ({ type: "api", key: "test-key" }), fetchImpl: async () => Response.json({ answers: {}, prompt_feedback: { block_reason: "SAFETY" } }) });
  const res = await f(url, post());
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, "blocked_input");
});

test("invalid JSON and network failures report safe errors", async () => {
  for (const fetchImpl of [async () => new Response("not JSON"), async () => { throw new Error("unit-secret"); }]) {
    const f = createDecisionFetch({ endpoint, getAuth: async () => ({ type: "api", key: "unit-secret" }), fetchImpl });
    const res = await f(url, post());
    assert.equal(res.status, 502);
    assert.doesNotMatch(await res.text(), /unit-secret/);
  }
});

test("cancellation before credentials or during upstream work remains cancellation", async () => {
  const already = new AbortController();
  already.abort();
  const f = createDecisionFetch({ endpoint, getAuth: async () => assert.fail("already cancelled") });
  await assert.rejects(f(url, post(undefined, { signal: already.signal })), { name: "AbortError" });
  const controller = new AbortController();
  const during = createDecisionFetch({ endpoint, getAuth: async () => ({ type: "api", key: "test-key" }), fetchImpl: async (_url, init) => {
    assert.equal(init.signal, controller.signal);
    controller.abort();
    init.signal.throwIfAborted();
  }});
  await assert.rejects(during(url, post(undefined, { signal: controller.signal })), { name: "AbortError" });
});

test("unsafe endpoint configuration is refused before sign-in", () => {
  for (const endpoint of ["http://relay.example/decisions", "https://user:password@relay.example/decisions", "https://relay.example/decisions?key=secret", "https://relay.example/chat/completions"]) {
    assert.throws(() => settings({ endpoint }));
  }
  assert.throws(() => settings({ authMode: "unknown" }));
});

test("HTTP endpoint is allowed on loopback addresses", () => {
  for (const endpoint of ["http://127.0.0.1:2048/v1beta/decisions", "http://localhost:2048/v1beta/decisions", "http://[::1]:2048/v1beta/decisions"]) {
    assert.equal(settings({ endpoint }).endpoint, endpoint);
  }
});

test("plugin registers only its decision provider and leaves other providers intact", async () => {
  const plugin = await GeminiDecisionPlugin({}, { endpoint });
  const old = { name: "existing", models: {} };
  const config = { provider: { existing: old } };
  await plugin.config(config);
  assert.equal(config.provider.existing, old);
  assert.equal(config.provider[plugin.auth.provider].decide, true);
  const model = config.provider[plugin.auth.provider].models["gemini-decision-1"];
  assert.equal(model.decides, true);
  assert.equal(model.tool_call, false);
  assert.deepEqual(model.modalities.input, ["text", "image", "audio", "video", "pdf"]);
  assert.deepEqual(await plugin.auth.loader(async () => null), {});
  const loaded = await plugin.auth.loader(async () => ({ type: "api", key: "test-key" }));
  assert.equal(loaded.baseURL, "https://relay.example/v1beta");
  assert.equal(typeof loaded.fetch, "function");
  const normalized = { "gemini-decision-1": { api: { url: loaded.baseURL }, capabilities: { input: { text: true } } } };
  assert.equal(await plugin.provider.models({ models: normalized }), normalized);
});

test("default configuration uses Google official Decisions with Google API key auth", () => {
  assert.deepEqual(settings(), { endpoint: "https://generativelanguage.googleapis.com/v1beta/decisions", baseURL: "https://generativelanguage.googleapis.com/v1beta", authMode: "google" });
});

test("business objects with a type field are preserved as JSON text", async () => {
  const f = createDecisionFetch({ endpoint, getAuth: async () => ({ type: "api", key: "test-key" }), fetchImpl: async (_url, init) => {
    assert.equal(JSON.parse(init.body).input, '{"order":{"type":"file","status":"ready"}}');
    return Response.json(reply());
  }});
  assert.equal((await f(url, post(request({ order: { type: "file", status: "ready" } })))).status, 200);
});

test("invalid key cannot leak through native Headers errors in loader or adapter", async () => {
  const getAuth = async () => ({ type: "api", key: "unit-secret\ninjected" });
  const f = createDecisionFetch({ endpoint, getAuth, fetchImpl: async () => assert.fail("invalid key must not be sent") });
  const res = await f(url, post());
  assert.equal(res.status, 401);
  assert.doesNotMatch(await res.text(), /unit-secret|injected/);
  const plugin = await GeminiDecisionPlugin();
  await assert.rejects(plugin.auth.loader(getAuth), e => { assert.doesNotMatch(e.message, /unit-secret|injected/); return true; });
});

test("gemini-decision-2 is registered and forwarded with matching model", async () => {
  const plugin = await GeminiDecisionPlugin({}, { endpoint });
  const config = { provider: {} };
  await plugin.config(config);
  const registered = config.provider[plugin.auth.provider].models["gemini-decision-2"];
  assert.equal(registered.decides, true);
  assert.equal(registered.id, "gemini-decision-2");
  const f = createDecisionFetch({ endpoint, getAuth: async () => ({ type: "api", key: "test-key" }), fetchImpl: async (_url, init) => {
    const sent = JSON.parse(init.body);
    assert.equal(sent.model, "gemini-decision-2");
    return Response.json({ answers, usage: { total_input_tokens: 120, total_output_tokens: 0 } });
  }});
  const res = await f(url, post({ ...request(), model: "gemini-decision-2" }));
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.equal(out.model, "gemini-decision-2");
});
