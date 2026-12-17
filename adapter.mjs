export const PROVIDER = "gemini-decision-adapter";
export const MODEL = "gemini-decision-1";
export const MODELS = ["gemini-decision-1", "gemini-decision-2"];
export const DEFAULT_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/decisions";

const isLoopback = (hostname) => hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";

export function settings(options = {}) {
  const endpoint = new URL(options.endpoint ?? DEFAULT_ENDPOINT);
  const allowedProtocol = endpoint.protocol === "https:" || (endpoint.protocol === "http:" && isLoopback(endpoint.hostname));
  if (!allowedProtocol || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || !endpoint.pathname.endsWith("/decisions")) {
    throw new Error("endpoint must be an HTTPS /decisions URL (or HTTP on localhost/127.0.0.1) without credentials, query or fragment");
  }
  const authMode = options.authMode ?? "google";
  if (!["bearer", "google"].includes(authMode)) throw new Error("authMode must be bearer or google");
  return { endpoint: endpoint.href, baseURL: new URL(".", endpoint).href.replace(/\/$/, ""), authMode };
}

const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const probability = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;

export function apiKeyOf(auth) {
  if (auth?.type !== "api" || typeof auth.key !== "string") return undefined;
  // Validate before the host or this adapter constructs Headers: native errors can quote the key.
  if (!/^[\x21-\x7e]+$/.test(auth.key)) throw new Error("API key must contain only visible ASCII characters without spaces");
  return auth.key;
}

function asGemini(body) {
  if (!object(body) || !Object.hasOwn(body, "state")) throw new Error("a System One object with state is required");
  if (!MODELS.includes(body.model)) throw new Error(`only ${MODELS.join(" or ")} is supported`);
  if (Object.hasOwn(body, "input")) throw new Error("use System One state, not input");
  for (const key of ["audio", "video", "files"]) {
    if (body[key] != null && !(Array.isArray(body[key]) && body[key].length === 0)) throw new Error("put attachments in the media array");
  }
  if (!object(body.questions) || Object.keys(body.questions).length === 0) throw new Error("questions must be a nonempty name-to-question object");
  const questions = Object.fromEntries(Object.entries(body.questions).map(([name, q]) => {
    if (!object(q) || !["noul", "choice", "score"].includes(q.type)) throw new Error("question type must be noul, choice or score");
    if (q.type === "choice") {
      if (!object(q.criteria) || !Object.keys(q.criteria).length || Object.values(q.criteria).some(v => v != null && typeof v !== "string")) throw new Error("choice criteria must map choices to text or null");
      return [name, { ...q, criteria: Object.fromEntries(Object.entries(q.criteria).map(([key, value]) => [key, value ?? ""])) }];
    }
    if (q.type === "score" && (!Array.isArray(q.criteria) || !q.criteria.length || q.criteria.some(v => typeof v !== "string"))) throw new Error("score criteria must be an ordered array of strings");
    return [name, q];
  }));
  const { state, images, media, audio, video, files, ...rest } = body;
  // The classifier's state includes history and context, not just its last message.
  return { ...rest, input: mediaInput(state, images, media), questions };
}

function asSystemOne(body, questions, fallbackModel = MODEL) {
  if (!object(body) || body.error || !object(body.answers)) throw new Error("invalid upstream response");
  for (const [name, q] of Object.entries(questions)) {
    const a = Object.hasOwn(body.answers, name) ? body.answers[name] : undefined;
    if (!object(a) || a.type !== q.type) throw new Error("missing or mismatched answer");
    if (q.type === "noul" && !probability(a.noul)) throw new Error("invalid noul probability");
    if (q.type === "choice" && (typeof a.choice !== "string" || !Object.hasOwn(q.criteria, a.choice))) throw new Error("invalid choice answer");
    if (q.type === "score" && (typeof a.score !== "number" || !Number.isFinite(a.score) || a.score < 0 || a.score > q.criteria.length - 1)) throw new Error("invalid score answer");
    if (a.confidence !== undefined && !probability(a.confidence)) throw new Error("invalid confidence");
    if (a.probabilities !== undefined && (!object(a.probabilities) || Object.values(a.probabilities).some(v => !probability(v)))) throw new Error("invalid probability distribution");
  }
  const usage = body.usage;
  if (!object(usage) || ![usage.total_input_tokens, usage.total_output_tokens].every(v => Number.isSafeInteger(v) && v >= 0)) throw new Error("invalid upstream token usage");
  const details = usage.input_tokens_by_modality;
  if (details !== undefined && (!Array.isArray(details) || details.some(v => !object(v) || typeof v.modality !== "string" || !Number.isSafeInteger(v.tokens) || v.tokens < 0))) throw new Error("invalid modality token usage");
  return {
    model: typeof body.model === "string" ? body.model : fallbackModel,
    answers: body.answers,
    usage: { input_tokens: usage.total_input_tokens, output_tokens: usage.total_output_tokens, ...(details === undefined ? {} : { input_tokens_by_modality: details }) },
  };
}

const errorResponse = (status, code, message, headers) => Response.json({ error: { type: "gemini_decision_adapter_error", code, message } }, { status, headers });

export function createDecisionFetch({ getAuth, fetchImpl = globalThis.fetch, ...options }) {
  const config = settings(options);
  return async (url, init = {}) => {
    init.signal?.throwIfAborted();
    if (String(url) !== `${config.baseURL}/systemone` || init.method?.toUpperCase() !== "POST") {
      return errorResponse(400, "unsupported_request", "this provider accepts only POST /systemone");
    }
    let request;
    try {
      const text = typeof init.body === "string" ? init.body : new TextDecoder("utf-8", { fatal: true }).decode(init.body);
      request = asGemini(JSON.parse(text));
    } catch (e) {
      // JSON parser errors may quote the input. Keep them out of responses and logs.
      return errorResponse(400, "invalid_request", e instanceof SyntaxError || e instanceof TypeError ? "invalid JSON request body" : e.message);
    }
    let key;
    try {
      key = apiKeyOf(await getAuth());
    } catch {
      init.signal?.throwIfAborted();
      return errorResponse(401, "invalid_api_key", "the selected account has no usable API key");
    }
    init.signal?.throwIfAborted();
    if (!key) return errorResponse(401, "missing_api_key", "sign in to the Gemini Decision Adapter provider");
    // Always use the account currently selected by Magpie; never forward incoming credentials.
    const headers = new Headers({ "content-type": "application/json", accept: "application/json" });
    headers.set(config.authMode === "google" ? "x-goog-api-key" : "authorization", config.authMode === "google" ? key : `Bearer ${key}`);
    let res;
    try {
      res = await fetchImpl(config.endpoint, { method: "POST", headers, body: JSON.stringify(request), signal: init.signal, redirect: "error" });
    } catch (e) {
      init.signal?.throwIfAborted();
      if (e?.name === "AbortError") throw e;
      return errorResponse(502, "upstream_network_error", "Gemini Decisions upstream request failed");
    }
    const responseHeaders = new Headers();
    for (const name of ["retry-after", "x-request-id"]) {
      if (res.headers.has(name)) responseHeaders.set(name, res.headers.get(name));
    }
    if (!res.ok) {
      // Upstreams may echo credentials in errors. Preserve status/retry information, not raw bodies.
      await res.body?.cancel();
      return errorResponse(res.status >= 400 ? res.status : 502, "upstream_http_error", `Gemini Decisions upstream returned HTTP ${res.status}`, responseHeaders);
    }
    let body;
    try {
      body = await res.json();
    } catch {
      init.signal?.throwIfAborted();
      return errorResponse(502, "invalid_upstream_response", "Gemini Decisions returned invalid JSON", responseHeaders);
    }
    if (body?.prompt_feedback?.block_reason && object(body.answers) && Object.keys(body.answers).length === 0) {
      return errorResponse(400, "blocked_input", "Gemini Decisions blocked the input; no answers were evaluated", responseHeaders);
    }
    try {
      return Response.json(asSystemOne(body, request.questions, request.model), { headers: responseHeaders });
    } catch (e) {
      return errorResponse(502, "invalid_upstream_response", e.message, responseHeaders);
    }
  };
}
import { mediaInput } from "./media.mjs";
