// SPDX-License-Identifier: Apache-2.0
/**
 * The transport and safety pipeline used by generated SDK methods.
 *
 * {@link ClientCore} validates arguments, resolves credentials and replay
 * protection, sends requests and returns diagnostic results. Construction
 * can throw for an invalid confirmation key; call failures are represented
 * by {@link Result}. See the public options for response, retry and stream
 * budgets rather than treating an HTTP success as verification of an effect.
 */
import { type AuthPlan, credentialHeader, insecureHttp, INSECURE_HTTP_AUTH, isSafeMethod, resolveAuth, TokenError, type TokenSource } from "./auth.js";
import {
  type CallContext,
  changeOf,
  classifyError,
  decodeBody,
  isMutation,
  matchResponse,
  type OutcomeCheck,
  outcomeUnknown,
  requestIdOf,
  verifyCallable,
} from "./classify.js";
import { checkpointBinding, checkpointStatus, type CheckpointStatus, openCheckpoint, sealCheckpoint } from "./checkpoint.js";
import { argumentSnapshot, argsDigest, checkToken, CONFIRMATION_TTL_MS, issueToken } from "./confirm.js";
import { diagnostic, scrubDiagnostic, scrubText } from "./envelope.js";
import { OAuthFlow, OAuthSession } from "./oauth.js";
import {
  containsPlaceholder,
  describePredicate,
  evaluateDry,
  evaluateExpr,
  evaluatePredicate,
  placeholdersIn,
  resolveRef,
  type Scope,
} from "./expr.js";
import { checkKeyFormat, hasReplayProtection, keyFormatDescription, keyHeader, MemoryIdempotencyStore, reserveKey } from "./idempotency.js";
import {
  bodyValue,
  encodeBody,
  HeaderBag,
  SerializationError,
  serializeCookieParam,
  serializeHeaderParam,
  serializePathParam,
  serializeQueryParam,
  validHeaderName,
  validHeaderValue,
} from "./serialize.js";
import { DEFAULT_MAX_EVENT_BYTES, SseParser, type SseEvent } from "./sse.js";
import { declaredLength, Download, type DownloadFailure } from "./download.js";
import { EventStream } from "./streams.js";
import { type UploadAttempt, UploadSource } from "./upload.js";
import { attempt, type AttemptOutcome, nextLink, parseRetryAfter, StreamBody } from "./transport.js";
import { type Permit, type Rejection, RequestScheduler } from "./scheduler.js";
import { Telemetry, type TelemetryEntry, type TelemetryQueueReason, type TelemetrySpan } from "./telemetry.js";
import type {
  ApiDescriptor,
  CallOptions,
  CheckpointOptions,
  CheckpointPage,
  ClientCoreApi,
  ClientCoreExtensions,
  ClientOptions,
  Diagnostic,
  DownloadOptions,
  HttpMethod,
  IdempotencyStore,
  MacroDescriptor,
  MacroStep,
  MacroStepPreview,
  Middleware,
  OperationDescriptor,
  Page,
  ParamDescriptor,
  Predicate,
  PreviewResult,
  RenderedRequest,
  RequestContext,
  ResponseMeta,
  Result,
  RetryOptions,
  SchemaLike,
  StreamDescriptor,
  StreamItem,
  Verification,
} from "./types.js";
import {
  canonicalJson,
  describeError,
  envelopeValue,
  getPath,
  isRecord,
  looksSensitive,
  MAX_TIMER_MS,
  mergeAccept,
  REDACTED,
  redactPaths,
  redactSensitiveKeys,
  sha256Hex,
  timingSafeEqual,
  sleep,
  splitPath,
} from "./util.js";
import { RUNTIME_VERSION } from "./version.js";

type Failure = { ok: false; error: Diagnostic; partial?: unknown; applied?: string[] };
type Step<T> = { ok: true; value: T } | Failure;

const METHODS: ReadonlySet<string> = new Set(["GET", "PUT", "POST", "DELETE", "OPTIONS", "HEAD", "PATCH", "TRACE", "QUERY"]);
const METHOD_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const FORBIDDEN_METHODS: ReadonlySet<string> = new Set(["CONNECT", "TRACK"]);

/** A standard method, or an OpenAPI 3.2 custom method token that is not a case variant of one and not forbidden. */
function isMethod(method: string): boolean {
  if (METHODS.has(method)) return true;
  const upper = method.toUpperCase();
  return METHOD_TOKEN.test(method) && !METHODS.has(upper) && !FORBIDDEN_METHODS.has(upper);
}
const SAFETIES: ReadonlySet<string> = new Set(["read_only", "mutating", "destructive", "irreversible"]);
const POLICIES: ReadonlySet<string> = new Set(["none", "auto", "caller_owned", "content_hash", "content_identity"]);
const RETRY_CATEGORIES: ReadonlySet<string> = new Set(["RATE_LIMITED", "UPSTREAM_UNAVAILABLE", "TRANSPORT_FAILED", "OUTCOME_UNKNOWN"]);
const DEFAULT_RETRIES: RetryOptions = { max: 3, baseMs: 200, maxMs: 5000, jitter: "full", honorRetryAfter: true };
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_VERIFY_BUDGET_MS = 30_000;
const DEFAULT_MACRO_BUDGET_MS = 30_000;
const MACRO_PAGE_LIMIT = 100;
/** Same-origin redirects followed for one read attempt. */
const pageRequestUrls = new WeakMap<object, string>();
/** The decoded body bytes behind a result, by its metadata or its diagnostic (telemetry). */
const answerBytes = new WeakMap<object, number>();
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** Why a traversal stopped while the server still offered a page. */
type PageStop = "cycle" | "max" | "origin" | null;

/** Hooks of a checkpointed traversal: the saved position to start from,
 * and the real next-page value and stop reason of the last page. */
interface PageControl {
  start?: unknown;
  last?: { next: unknown; stop: PageStop };
}

/** Why a request is being prepared. `macro_preview` renders a macro step
 * from a dry evaluation: argument values that are placeholders for earlier
 * results are not validated. */
type Purpose = "call" | "preview" | "server_preview" | "macro_preview";

/** Marks the call options of a macro step whose run was confirmed at the
 * macro level. Module-private, so callers cannot set it. */
const MACRO_CONFIRMED: unique symbol = Symbol("tungsten.macroConfirmed");
/** A macro step's hook that spends the macro's confirmation token; called
 * once a step's request passed pre-flight and is about to be sent, so a
 * step that fails pre-flight leaves the token unspent. */
const MACRO_CLAIM: unique symbol = Symbol("tungsten.macroClaim");
const POLL_DEADLINE: unique symbol = Symbol("tungsten.pollDeadline");
/** Absolute monotonic deadline (`performance.now()` ms) of one logical
 * call, fixed when a public entry point resolves `deadlineMs`. Nested work
 * (pages, polls, verification, macro steps) inherits it and cannot restart it. */
const CALL_DEADLINE: unique symbol = Symbol("tungsten.callDeadline");
/** The telemetry span of the operation a public entry point started; only
 * work belonging to that operation reads it. */
const TELEMETRY_SPAN: unique symbol = Symbol("tungsten.telemetrySpan");
type StepOptions = CallOptions & { [POLL_DEADLINE]?: number | undefined; [CALL_DEADLINE]?: number | undefined; [TELEMETRY_SPAN]?: TelemetrySpan | undefined; [MACRO_CONFIRMED]?: true; [MACRO_CLAIM]?: () => Failure | null };

/** `#untilDeadline` gave up waiting. */
const DEADLINE_EXPIRED: unique symbol = Symbol("tungsten.deadlineExpired");

/** `#untilDeadline` gave up waiting because the caller's signal aborted. */
const CALLER_CANCELLED: unique symbol = Symbol("tungsten.callerCancelled");

const SAFETY_RANK: Readonly<Record<string, number>> = { read_only: 0, mutating: 1, destructive: 2, irreversible: 3 };

/** Stands in for a verification reference that did not resolve; equal to nothing. */
const UNRESOLVED: unique symbol = Symbol("tungsten.unresolved");

/** A request ready to send, with its redacted rendering. */
interface Prepared {
  op: OperationDescriptor;
  args: Record<string, unknown>;
  method: HttpMethod;
  url: string;
  displayUrl: string;
  headers: HeaderBag;
  body: BodyInit | null;
  /** The body middleware sees: `body`, or its redacted rendering when
   * redaction changed a JSON or form body. */
  observedBody: BodyInit | null;
  displayBody: unknown;
  key: string | null;
  keyHeader: string;
  /** Auth query parameters (API keys in the query), re-applied on a followed redirect. */
  authQuery: Array<{ name: string; value: string }>;
  /** Wire names of query parameters whose values are shown redacted. */
  hiddenQuery: string[];
  secrets: Set<string>;
  /** The authorization-code scheme whose stored token this request carries. */
  oauth: string | null;
  /** The client-credentials tokens this request carries, by scheme. */
  clientTokens: ReadonlyMap<string, string>;
  /** The last unknown outcome of this mutation's attempts, kept across an OAuth resend. */
  unknown?: Failure;
  /** A streamed body (`body` is then null): each attempt reads it anew. */
  upload: UploadSource | null;
}

/** The failure of an attempt whose upload source ended it. */
function uploadFailure(op: OperationDescriptor, callCtx: CallContext, sent: UploadAttempt, mutation: boolean): Failure | null {
  const why = sent.failure();
  if (why === null) return null;
  const parameter = op.body?.shape.kind === "arg" ? argumentPath(op, [op.body.shape.arg]) : "body";
  const bytes = sent.sent();
  if (why.kind === "source") {
    const cause = `The upload source failed (${why.detail}) after ${bytes} ${bytes === 1 ? "byte was" : "bytes were"} sent; the request was abandoned with an incomplete body.`;
    return fail(mutation
      ? outcomeUnknown(callCtx, cause, { code: "UPLOAD_SOURCE_FAILED" })
      : diagnostic(op.id, "TRANSPORT_FAILED", {
          code: "UPLOAD_SOURCE_FAILED", failed_parameter: parameter, retryable: "never", trace: { attempts: callCtx.attempts },
          remediation: `${cause} This read has no side effects; fix the source and call again.`,
        }));
  }
  const declared = why.kind === "length" ? `${why.read} bytes, not the declared length` : "bytes whose SHA-256 differs from the declared sha256";
  return fail(diagnostic(op.id, "VALIDATION_FAILED", {
    code: "UPLOAD_MISMATCH", failed_parameter: parameter, retryable: "never", trace: { attempts: callCtx.attempts },
    expected: why.kind === "length" ? "exactly the declared length of the upload" : "bytes matching the declared sha256 of the upload",
    remediation: `The upload source produced ${declared}; the request was abandoned before its last bytes were sent, so the server did not receive a complete body. Fix the source or its declaration and call again.`,
  }));
}

/** The note on a failure that is not retried because its one-shot upload was read. */
function oneShotSpent(failure: Failure): Failure {
  const note = " The upload body is one-shot and was already read, so it was not sent again; pass UploadSource.recreatable(...) to allow retries.";
  const error = { ...failure.error, remediation: `${failure.error.remediation}${note}` };
  const bytes = answerBytes.get(failure.error);
  if (bytes !== undefined) answerBytes.set(error, bytes);
  return { ...failure, error };
}

/** Largest client-credentials token response, in decoded bytes. */
const MAX_CLIENT_TOKEN_RESPONSE_BYTES = 1024 * 1024;

/** Reconnects of a dropped stream when `ClientOptions.maxReconnects` is unset. */
const DEFAULT_MAX_RECONNECTS = 3;
/** The wait before a reconnect when the server sent no `retry`, in milliseconds. */
const DEFAULT_RECONNECT_MS = 250;
/** Longest wait before a reconnect when `ClientOptions.reconnectMaxMs` is unset. */
const DEFAULT_RECONNECT_MAX_MS = 30000;

/** The failure of a 2xx answer to a stream request that is not an event stream. */
function notAStream(op: OperationDescriptor, meta: ResponseMeta, afterEffect: string): Diagnostic {
  return diagnostic(op.id, "UNEXPECTED_RESPONSE", {
    http_status: meta.status,
    request_id: meta.requestId,
    failed_parameter: "response",
    received_value: envelopeValue(meta.headers["content-type"] ?? null, false),
    expected: "a text/event-stream body",
    remediation: `The success response is not an event stream (Content-Type ${meta.headers["content-type"] ?? "missing"}).${afterEffect}`,
    retryable: "never",
    trace: { attempts: meta.attempts },
  });
}

function fail(error: Diagnostic): Failure {
  return { ok: false, error };
}

/** `value[key]` when it is a non-empty string, else the fallback; safe
 * on hostile objects (throwing getters, proxies). */
function safeName(value: unknown, key: string, fallback: string): string {
  try {
    const name = isRecord(value) ? value[key] : undefined;
    return typeof name === "string" && name !== "" ? name : fallback;
  } catch {
    return fallback;
  }
}

/** Stands in for a macro where an operation is expected (its id, for
 * diagnostics and telemetry, and its safety). */
function macroSubject(macro: MacroDescriptor): OperationDescriptor {
  let safety: unknown = "mutating";
  try {
    safety = isRecord(macro) ? macro.safety : safety;
  } catch {
    // Unreadable: treated as mutating.
  }
  return { id: safeName(macro, "name", "<unknown macro>"), agent: { safety } } as unknown as OperationDescriptor;
}

/** The `reason` of a `queue` telemetry phase: why admission ended. */
function queueReason(refused: Diagnostic | null): TelemetryQueueReason {
  if (refused === null) return "admitted";
  switch (refused.code) {
    case "QUEUE_FULL": return "full";
    case "QUEUE_TIMEOUT": return "timeout";
    case "RATE_LIMIT_PAUSED": return "paused";
    case "SCHEDULER_CLOSED": return "closed";
    case "DEADLINE_EXCEEDED": return "deadline";
    default: return "cancelled";
  }
}

/** The origin of an absolute URL, or null. */
function originOf(url: string): string | null {
  try {
    const origin = new URL(url).origin;
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}

function safeId(op: unknown): string {
  return safeName(op, "id", "<unknown operation>");
}

/** A finite number in [min, max], or the fallback. */
function bounded(value: unknown, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

function isSchema(value: unknown): value is SchemaLike {
  return isRecord(value) && typeof value.safeParse === "function";
}

/** Structural problems that would make the descriptor unusable, or null. */
function descriptorProblem(op: unknown): string | null {
  if (!isRecord(op)) return "the operation descriptor is not an object";
  if (typeof op.id !== "string" || op.id === "") return "`id` must be a non-empty string";
  if (typeof op.method !== "string" || !isMethod(op.method)) return "`method` must be an HTTP method";
  if (typeof op.path !== "string") return "`path` must be a string";
  if (!Array.isArray(op.params)) return "`params` must be an array";
  for (const p of op.params) {
    if (!isRecord(p) || typeof p.name !== "string" || typeof p.wire !== "string" || !["path", "query", "header", "cookie"].includes(p.in as string)) {
      return "every parameter needs string `name` and `wire` and a valid `in`";
    }
  }
  if (op.body !== null && op.body !== undefined) {
    const body = op.body;
    if (!isRecord(body) || !isRecord(body.shape)) return "`body.shape` must be an object";
    const shape = body.shape;
    if (shape.kind === "merged" ? !Array.isArray(shape.fields) : !(shape.kind === "arg" && typeof shape.arg === "string")) {
      return "`body.shape` must be {kind: merged, fields} or {kind: arg, arg}";
    }
  }
  if (!Array.isArray(op.responses)) return "`responses` must be an array";
  if (!Array.isArray(op.security)) return "`security` must be an array of arrays";
  if (op.rpc !== null && op.rpc !== undefined) {
    const rpc = op.rpc;
    if (!isRecord(rpc) || typeof rpc.field !== "string" || typeof rpc.paramsField !== "string") return "`rpc` needs `field` and `paramsField`";
  }
  if (op.stream !== null && op.stream !== undefined) {
    const stream = op.stream;
    if (!isRecord(stream)) return "`stream` must be an object";
    if (stream.done !== undefined && typeof stream.done !== "string") return "`stream.done` must be a string";
    if (stream.flag !== undefined && typeof stream.flag !== "string") return "`stream.flag` must be a string";
    if (stream.text !== undefined && typeof stream.text !== "boolean") return "`stream.text` must be a boolean";
    if (stream.event !== undefined && !isSchema(stream.event)) return "`stream.event` must be a schema";
  }
  if (!isRecord(op.status) || (op.status.kind !== "implemented" && op.status.kind !== "gated")) return "`status.kind` must be implemented or gated";
  const agent = op.agent;
  if (!isRecord(agent)) return "`agent` must be an object";
  if (typeof agent.safety !== "string" || !SAFETIES.has(agent.safety)) return "`agent.safety` must be a safety tier";
  if (!isRecord(agent.idempotency) || typeof agent.idempotency.policy !== "string" || !POLICIES.has(agent.idempotency.policy)) {
    return "`agent.idempotency.policy` must be an idempotency policy";
  }
  if (!isRecord(agent.preview)) return "`agent.preview` must be an object";
  return null;
}

/** Arg keys that are parameters supplied by the caller (not auth, key or origin). */
function argParams(op: OperationDescriptor): ParamDescriptor[] {
  return op.params.filter((p) => p.role !== "idempotency_key" && p.role !== "origin" && p.role !== "auth" && p.role !== "constant");
}

/** JSON path of an argument issue: `body.x` for body fields, else `args.x`. */
function argumentPath(op: OperationDescriptor, path: ReadonlyArray<string | number>): string {
  const format = (segments: ReadonlyArray<string | number>): string =>
    segments.map((s) => (typeof s === "number" || /^\d+$/.test(String(s)) ? `[${s}]` : `.${String(s)}`)).join("");
  const [head, ...rest] = path;
  const body = op.body;
  if (body && head !== undefined) {
    if (body.shape.kind === "merged" && body.shape.fields.includes(String(head))) return `body${format(path)}`;
    if (body.shape.kind === "arg" && body.shape.arg === String(head)) return `body${format(rest)}`;
  }
  return path.length === 0 ? "args" : `args${format(path)}`;
}

/** The operation's sensitive argument paths (`AgentMeta.sensitiveRequestFields`). */
function sensitiveRequestPaths(op: OperationDescriptor): string[] {
  const listed: unknown = isRecord(op.agent) ? op.agent.sensitiveRequestFields : undefined;
  return Array.isArray(listed) ? listed.filter((p): p is string => typeof p === "string" && p !== "") : [];
}

/** An args path without array indices, dotted (`users.0.pin` → `users.pin`). */
function dottedArgPath(path: ReadonlyArray<string | number>): string {
  return path.filter((s) => typeof s === "string" && !/^\d+$/.test(s)).join(".");
}

function sensitiveArg(op: OperationDescriptor, path: ReadonlyArray<string | number>): boolean {
  const head = path[0];
  if (op.params.some((p) => p.sensitive === true && p.name === head)) return true;
  const dotted = dottedArgPath(path);
  if (dotted !== "" && sensitiveRequestPaths(op).some((f) => dotted === f || dotted.startsWith(`${f}.`))) return true;
  return path.some((segment) => typeof segment === "string" && looksSensitive(segment));
}

/** `value` (the argument at `path`) with the sensitive fields below it redacted. */
function redactBelow(op: OperationDescriptor, path: ReadonlyArray<string | number>, value: unknown): unknown {
  const dotted = dottedArgPath(path);
  const prefix = dotted === "" ? "" : `${dotted}.`;
  const below = sensitiveRequestPaths(op)
    .filter((f) => f.startsWith(prefix))
    .map((f) => f.slice(prefix.length));
  return below.length > 0 ? redactPaths(value, below) : value;
}

/** Sensitive argument paths relative to the request body as sent (the
 * rpc envelope's params member for rpc operations); `""` is the whole body. */
function sensitiveBodyPaths(op: OperationDescriptor): string[] {
  const body = op.body;
  const paths = sensitiveRequestPaths(op);
  let relative: string[];
  if (body?.shape.kind === "merged") {
    const fields = new Set(body.shape.fields);
    relative = paths.filter((p) => fields.has(splitPath(p)[0] ?? ""));
  } else if (body?.shape.kind === "arg") {
    const arg = body.shape.arg;
    relative = paths.filter((p) => p === arg || p.startsWith(`${arg}.`)).map((p) => (p === arg ? "" : p.slice(arg.length + 1)));
  } else {
    relative = op.rpc ? paths : [];
  }
  return op.rpc ? relative.map((p) => (p === "" ? op.rpc!.paramsField : `${op.rpc!.paramsField}.${p}`)) : relative;
}

/** Every string or number found at a dotted path, through arrays. */
function valuesAt(value: unknown, segments: string[], out: string[], depth = 0): void {
  if (depth > 64) return;
  if (Array.isArray(value)) {
    for (const item of value) valuesAt(item, segments, out, depth + 1);
    return;
  }
  if (segments.length === 0) {
    if (typeof value === "string" || typeof value === "number") out.push(String(value));
    else if (isRecord(value)) for (const v of Object.values(value)) valuesAt(v, [], out, depth + 1);
    return;
  }
  if (!isRecord(value)) return;
  const [head, ...rest] = segments as [string, ...string[]];
  valuesAt(value[head], rest, out, depth + 1);
}

/** `args` plus each parameter's value under its wire name, so references
 * written against the API (agent.yml `{device_id}`, `$args.endpoint_id`)
 * find arguments whose generated name differs (`deviceId`). */
function withWireNames(op: OperationDescriptor, args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = Object.assign(Object.create(null), args);
  for (const p of Array.isArray(op.params) ? op.params : []) {
    if (!isRecord(p) || typeof p.name !== "string" || typeof p.wire !== "string") continue;
    if (args[p.name] !== undefined && !Object.prototype.hasOwnProperty.call(out, p.wire)) out[p.wire] = args[p.name];
  }
  return out;
}

/** A path whose first segment is a parameter's wire name, rewritten to
 * the parameter's generated name. */
function argPath(op: OperationDescriptor, path: string[]): string[] {
  const [head, ...rest] = path;
  const param = op.params.find((p) => p.wire === head && p.name !== head);
  return param ? [param.name, ...rest] : path;
}

function interpolate(template: string, args: Record<string, unknown>, op: OperationDescriptor): string {
  return template.replace(/\{([^{}]+)\}/g, (_m, field: string) => {
    const path = argPath(op, field.trim().split("."));
    const value = getPath(args, path);
    if (value === undefined || value === null) return "<unset>";
    if (sensitiveArg(op, path)) return REDACTED;
    const shown = envelopeValue(value, false);
    return typeof shown === "string" ? shown : JSON.stringify(shown);
  });
}

/** What middleware may see of an encoded body: the body itself, unless
 * the preview rendering redacted something in it (sensitive arguments,
 * credential-like keys); then that rendering, serialized like the body. */
function observableBody(encoding: string, encoded: { body: BodyInit | null; display: unknown; raw: unknown }): BodyInit | null {
  if (encoded.body === null) return null;
  let changed: boolean;
  try {
    changed = canonicalJson(encoded.display) !== canonicalJson(encoded.raw);
  } catch {
    changed = true;
  }
  if (!changed) return encoded.body;
  if (encoding === "form" && isRecord(encoded.display)) {
    return new URLSearchParams(Object.entries(encoded.display).flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map((item): [string, string] => [k, typeof item === "string" ? item : JSON.stringify(item)]))).toString();
  }
  return typeof encoded.display === "string" ? encoded.display : JSON.stringify(encoded.display);
}

/** A preview's display URL with the placeholders of `args` shown as
 * written (`/v1/webhooks/<from step created: endpoint_id>/enable`) instead
 * of percent-encoded. Only renderings change; nothing with placeholders
 * is ever sent. */
function unescapePlaceholders(url: string, args: unknown): string {
  let out = url;
  for (const text of new Set(placeholdersIn(args))) {
    // Parameters are encoded with encodeURIComponent (serialize.ts).
    out = out.split(encodeURIComponent(text)).join(text);
  }
  return out;
}

/** ` with name "value", ...` for remediation text naming a call's
 * arguments; "" when there are none. */
function withArguments(args: unknown): string {
  if (!isRecord(args)) return "";
  const shown = Object.entries(args).map(([k, v]) => `${k} ${shortJson(v)}`);
  return shown.length > 0 ? ` with ${shown.join(", ")}` : "";
}

/** ` (name "value", ...)`: the scalar, non-sensitive arguments a call was
 * made with (at most four, by wire name), to recognize what it created. */
function sentArguments(op: OperationDescriptor, args: Record<string, unknown>): string {
  const shown: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (shown.length === 4) break;
    if (!(typeof value === "string" || typeof value === "number" || typeof value === "boolean")) continue;
    if (sensitiveArg(op, [key])) continue;
    const wire = op.params.find((p) => p.name === key)?.wire ?? key;
    shown.push(`${wire} ${shortJson(value)}`);
  }
  return shown.length > 0 ? ` (${shown.join(", ")})` : "";
}

/** JSON for remediation text, cut to 80 characters. */
function shortJson(value: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

/** The args of a stream call: the stream's request flag set to `true`, in
 * the body field of a merged body or inside an object body argument. */
function withStreamFlag(op: OperationDescriptor, spec: StreamDescriptor, args: Record<string, unknown>): Record<string, unknown> {
  const flag = spec.flag;
  const body = op.body;
  if (flag === undefined || !isRecord(args) || !body) return args;
  if (body.shape.kind === "merged") return body.shape.fields.includes(flag) ? { ...args, [flag]: true } : args;
  const inner = args[body.shape.arg];
  return isRecord(inner) ? { ...args, [body.shape.arg]: { ...inner, [flag]: true } } : args;
}

function trimTrailingSlash(base: string): string {
  return base.replace(/\/+$/, "");
}

function addAll<T>(set: Set<T>, values: Iterable<T>): Set<T> {
  for (const value of values) set.add(value);
  return set;
}

/**
 * The runtime core used by generated clients. One instance per client:
 * it owns the idempotency store, the confirmation-token key, the OAuth2
 * token cache and the registry of operations resolvable by id.
 */
export class ClientCore implements ClientCoreApi, ClientCoreExtensions {
  /**
   * The API descriptor supplied to this core.
   */
  readonly api: ApiDescriptor;
  /**
   * Client-wide configuration used by this core.
   */
  readonly options: ClientOptions;
  readonly #registry = new Map<string, OperationDescriptor>();
  readonly #store: IdempotencyStore;
  readonly #confirmationKey: Uint8Array;
  readonly #tokenCache = new Map<string, { token: string; expiresAt: number }>();
  readonly #tokenInflight = new Map<string, Promise<string>>();
  readonly #oauth: OAuthSession;
  /** Confirmation tokens already used to send, with the replay protection
   * of their first use, until they expire. */
  readonly #usedTokens = new Map<string, { bind: string | null; expiry: number }>();

  readonly #redirectsDisabled: boolean;
  readonly #scheduler: RequestScheduler | null = null;
  readonly #telemetry: Telemetry | null = null;
  readonly #redirectPolicyInvalid: boolean;

  /**
   * Create a core with per-instance confirmation and OAuth state.
   *
   * @param api Generated API descriptor.
   * @param options Transport and policy overrides; no request is sent here.
   * @throws {TypeError} If confirmationKey is not a Uint8Array of at least 32 bytes.
   */
  constructor(api: ApiDescriptor, options: ClientOptions = {}) {
    this.api = isRecord(api) ? api : ({} as ApiDescriptor);
    this.options = isRecord(options) ? options : {};
    let disabled = true;
    let invalid = true;
    try {
      const policies = [this.api.redirects, this.options.redirects];
      invalid = policies.some(value => value !== undefined && value !== "same_origin_read" && value !== "none");
      disabled = invalid || policies.includes("none");
    } catch {
      // Hostile/unreadable settings are rejected by preflight without dispatch.
    }
    this.#redirectsDisabled = disabled;
    this.#redirectPolicyInvalid = invalid;
    let store: IdempotencyStore | undefined;
    let key: Uint8Array | undefined;
    try {
      const configured = this.options.confirmationKey;
      if (configured !== undefined) {
        if (!(configured instanceof Uint8Array)) {
          throw new TypeError();
        }
        key = new Uint8Array(configured);
        if (key.byteLength < 32) throw new TypeError();
      }
    } catch {
      throw new TypeError("confirmationKey must be a Uint8Array containing at least 32 bytes; omit it to generate a random key");
    }
    const scheduler = this.options.scheduler;
    if (scheduler instanceof RequestScheduler) this.#scheduler = scheduler;
    else if (scheduler !== undefined && scheduler !== null) {
      try {
        this.#scheduler = new RequestScheduler(scheduler);
      } catch (error) {
        throw new TypeError(`scheduler: ${describeError(error)}`);
      }
    }
    if (this.options.tenant !== undefined && typeof this.options.tenant !== "string") throw new TypeError("tenant must be a string");
    try {
      this.#telemetry = Telemetry.of(this.options.telemetry);
    } catch {
      // Unreadable options: telemetry stays off.
    }
    try {
      const candidate = this.options.idempotencyStore;
      if (isRecord(candidate) && typeof candidate.get === "function" && typeof candidate.put === "function") store = candidate;
      if (Array.isArray(this.options.operations)) this.register(...this.options.operations);
    } catch {
      // Unreadable options: keep the defaults; calls report the problem.
    }
    this.#oauth = new OAuthSession({
      api: this.api,
      options: this.options,
      fetch: () => this.#fetch(),
      now: () => this.#now(),
      timeoutMs: () => bounded(this.options.timeoutMs, DEFAULT_TIMEOUT_MS, 1),
    });
    this.#store = store ?? new MemoryIdempotencyStore();
    this.#confirmationKey = key ?? crypto.getRandomValues(new Uint8Array(32));
  }

  /** Make operations resolvable by id for verification hooks, endpoint
   * previews and macro steps. Invalid entries are ignored. */
  register(...ops: OperationDescriptor[]): void {
    for (const op of ops) {
      if (isRecord(op) && typeof op.id === "string" && op.id !== "" && !this.#registry.has(op.id)) this.#registry.set(op.id, op);
    }
  }

  /** A registered operation by id. */
  operation(id: string): OperationDescriptor | undefined {
    return this.#registry.get(id);
  }

  /** Validate, authenticate, apply idempotency and confirmation rules,
   * send with retries and classify the response. Never throws. */
  async call<T>(op: OperationDescriptor, args: Record<string, unknown>, opts?: CallOptions): Promise<Result<T>> {
    return this.#traced(op, "call", opts, (resolved) => this.#call<T>(op, args, resolved, null), "building or sending the request");
  }

  /** Run one public entry point as a telemetry operation (when telemetry
   * is on); `run` gets the resolved call options carrying the span. */
  async #traced<R extends Result<unknown>>(op: OperationDescriptor, entry: TelemetryEntry, opts: CallOptions | undefined, run: (resolved: CallOptions) => Promise<R>, during: string): Promise<R> {
    const span = this.#startSpan(op, entry);
    let result: R;
    try {
      const resolved = this.#callOptions(opts);
      result = await run(span === null ? resolved : ({ ...resolved, [TELEMETRY_SPAN]: span } as StepOptions));
    } catch (error) {
      result = fail(this.#internal(op, error, during)) as R;
    }
    if (span !== null) this.#endSpan(span, result, opts, entry === "call");
    return result;
  }

  /** Only a `call` reports its final HTTP status and body size. */
  #endSpan(span: TelemetrySpan, result: Result<unknown>, opts: CallOptions | undefined, call: boolean): void {
    try {
      const status = !call ? null : result.ok ? result.meta.status : result.error.http_status;
      span.end(result.ok ? null : result.error, !result.ok && (opts as CallOptions | undefined)?.signal?.aborted === true, status,
        call ? answerBytes.get(result.ok ? result.meta : result.error) ?? null : null);
    } catch {
      // Telemetry never changes the call.
    }
  }

  /** Run the operation's preview mode: local rendering (no network), a
   * dry-run header, or a preview endpoint. Mutating operations get a
   * confirmation token bound to these exact arguments for five minutes. */
  async preview(op: OperationDescriptor, args: Record<string, unknown>, opts?: CallOptions): Promise<Result<PreviewResult>> {
    return this.#traced(op, "preview", opts, (resolved) => this.#preview(op, args, resolved), "rendering the preview");
  }

  /** Iterate pages (cursor, offset, page number or `Link` header); stops
   * after the last page or after yielding the first error. */
  async *pages<T>(op: OperationDescriptor, args: Record<string, unknown>, opts?: CallOptions): AsyncIterable<Result<Page<T>>> {
    yield* this.#tracedPages(op, "pages", opts, (resolved) => this.#pages<T>(op, args, resolved), "paginating");
  }

  /** Run a page iteration as one telemetry operation (when telemetry is
   * on); one the caller stops before its end is reported as cancelled. */
  async *#tracedPages<R extends Result<unknown>>(op: OperationDescriptor, entry: TelemetryEntry, opts: CallOptions | undefined, run: (resolved: CallOptions) => AsyncIterable<R>, during: string): AsyncGenerator<R> {
    const span = this.#startSpan(op, entry);
    // The iteration's last item, and whether it ended (not stopped early by the caller).
    let last: Result<unknown> | null = null;
    let finished = false;
    try {
      const resolved = this.#callOptions(opts);
      for await (const page of run(span === null ? resolved : ({ ...resolved, [TELEMETRY_SPAN]: span } as StepOptions))) {
        last = page;
        yield page;
      }
      finished = true;
    } catch (error) {
      const failed = fail(this.#internal(op, error, during)) as R;
      last = failed;
      finished = true;
      yield failed;
    } finally {
      if (span !== null) {
        if (finished && last !== null) this.#endSpan(span, last, opts, false);
        else if (finished) span.end(null, false, null);
        else span.end({}, true, null);
      }
    }
  }

  /**
   * Iterate the pages of a read-only operation like {@link pages}, each
   * with a sealed checkpoint token to persist once the page is committed
   * to the sink; pass a saved token as `checkpoint.resume` after a restart
   * to continue with the page after it. Never throws. A token that is
   * malformed, altered, sealed under another key, older than `maxAgeMs`,
   * stopped, or issued for other arguments, origin, tenant, scope or
   * contract is refused (`VALIDATION_FAILED`) before any request. Page
   * budgets, cycle detection, deadlines and cancellation apply per run.
   */
  async *exportPages<T>(op: OperationDescriptor, args: Record<string, unknown>, checkpoint: CheckpointOptions, opts?: CallOptions): AsyncIterable<Result<CheckpointPage<T>>> {
    yield* this.#tracedPages(op, "export_pages", opts, (resolved) => this.#exportPages<T>(op, args, checkpoint, resolved), "exporting pages");
  }

  /** The secret-free status of a checkpoint token (operation, style,
   * state, pages, issue time) for logs and support, or null when it is not
   * a well-formed token. Its seal is not checked; the cursor is omitted. */
  static describeCheckpoint(token: string): CheckpointStatus | null {
    return checkpointStatus(token);
  }

  /** Iterate the events of the operation's event stream: one item per
   * server-sent event, decoded from JSON, then the end of the stream or a
   * final failure item. Never throws. */
  stream<T>(op: OperationDescriptor, args: Record<string, unknown>, opts?: CallOptions): EventStream<T> {
    const callOptions = this.#callOptions(opts);
    const controller = new AbortController();
    const caller = callOptions.signal;
    const forward = (): void => controller.abort();
    if (caller?.aborted === true) controller.abort();
    else caller?.addEventListener("abort", forward, { once: true });
    const items = async function* (core: ClientCore): AsyncGenerator<StreamItem<T>> {
      const span = core.#startSpan(op, "stream");
      // The stream's last item, and whether it ended (not cancelled or left early).
      let last: StreamItem<T> | null = null;
      let finished = false;
      try {
        for await (const item of core.#stream<T>(op, args, { ...callOptions, signal: controller.signal, [TELEMETRY_SPAN]: span ?? undefined } as StepOptions)) {
          last = item;
          yield item;
        }
        finished = true;
      } catch (error) {
        const failed = fail(core.#internal(op, error, "streaming"));
        last = failed;
        finished = true;
        yield failed;
      } finally {
        caller?.removeEventListener("abort", forward);
        if (span !== null) {
          if (finished && last !== null && !last.ok) span.end(last.error, controller.signal.aborted, null);
          else if (finished && !controller.signal.aborted) span.end(null, false, null);
          else span.end({}, true, null);
        }
      }
    };
    return new EventStream<T>(items(this), () => controller.abort(), safeId(op), !(isRecord(op) && isRecord(op.agent) && op.agent.safety === "read_only"));
  }

  /** Send the operation and hand its 2xx body over unread, as a
   * {@link Download} to read chunk by chunk or write to a sink: the body is
   * never held in memory whole. Everything before the answer (validation,
   * auth, idempotency, confirmation, retries, the scheduler, `deadlineMs`)
   * follows the rules of `call`; an error status is read and classified as
   * for `call`. The body's reads are bounded by `ClientOptions.idleTimeoutMs`
   * (default `timeoutMs`), by `deadlineMs` and by `maxBytes`; the
   * connection and its scheduler capacity are held until the download
   * ends or is closed. Never throws. */
  async download(op: OperationDescriptor, args: Record<string, unknown>, opts?: DownloadOptions): Promise<Result<Download>> {
    // The operation ends when the answer is handed over; reading the body is not part of it.
    return this.#traced(op, "download", opts, (resolved) => this.#download(op, args, resolved as DownloadOptions), "downloading");
  }

  /** Call a read operation until `until` holds on its body or the budget
   * runs out (`timedOut: true` with the last result). */
  async poll<T>(
    op: OperationDescriptor,
    args: Record<string, unknown>,
    until: Predicate,
    intervalMs: number,
    budgetMs: number,
    opts?: CallOptions,
  ): Promise<Result<T> & { timedOut?: boolean }> {
    return this.#traced(op, "poll", opts, (resolved) => this.#poll<T>(op, args, until, intervalMs, budgetMs, resolved), "polling");
  }

  /** Run a compiled macro: steps in order, each step's success body bound
   * to its `as` name; returns the evaluated output, or the first failing
   * step's envelope (its remediation names the steps already completed). */
  async runMacro<T>(macro: MacroDescriptor, input: Record<string, unknown>, opts?: CallOptions): Promise<Result<T>> {
    return this.#traced(macroSubject(macro), "macro", opts, (resolved) => this.#runMacro<T>(macro, input, resolved), "running the macro");
  }

  /** Preview a macro: no request is sent. Validates and renders the first
   * step, lists the effects of every step, and returns a confirmation token
   * bound to the macro and this exact input unless the macro is read-only. */
  async previewMacro(macro: MacroDescriptor, input: Record<string, unknown>, opts?: CallOptions): Promise<Result<PreviewResult>> {
    return this.#traced(macroSubject(macro), "macro_preview", opts, (resolved) => this.#previewMacro(macro, input, resolved), "previewing the macro");
  }

  // ------------------------------------------------------------ internals

  #callOptions(opts: unknown): CallOptions {
    const base = isRecord(opts) ? (opts as CallOptions) : {};
    const ms = bounded(base.deadlineMs, bounded(this.options.deadlineMs, 0, 0), 0);
    if (ms <= 0) return base;
    const inherited = (base as StepOptions)[CALL_DEADLINE];
    const deadline = performance.now() + ms;
    return { ...base, [CALL_DEADLINE]: inherited === undefined ? deadline : Math.min(inherited, deadline) } as StepOptions;
  }

  /** The earliest absolute deadline bounding this work: the call's total
   * deadline or a polling budget. */
  #deadline(opts: CallOptions): number | undefined {
    const call = (opts as StepOptions)[CALL_DEADLINE];
    const poll = (opts as StepOptions)[POLL_DEADLINE];
    return call === undefined ? poll : poll === undefined ? call : Math.min(call, poll);
  }

  #deadlineExpired(op: OperationDescriptor, during: string): Failure {
    return fail(diagnostic(op.id, "TRANSPORT_FAILED", {
      code: "DEADLINE_EXCEEDED",
      retryable: "never",
      remediation: `The operation deadline (deadlineMs) expired ${during}, so the request was not sent. Call again with a larger deadlineMs.`,
    }));
  }

  #callerCancelled(op: OperationDescriptor): Failure {
    return fail(diagnostic(op.id, "TRANSPORT_FAILED", {
      retryable: "never", remediation: "The caller cancelled the call before it was sent.",
    }));
  }

  /** Wait for `work` only until the call's deadline or the caller's signal
   * aborts. The work is not cancelled: a shared token refresh or store write
   * keeps running for its other waiters, bounded by its own timeout. */
  async #untilDeadline<R>(work: Promise<R>, opts: CallOptions): Promise<R | typeof DEADLINE_EXPIRED | typeof CALLER_CANCELLED> {
    const deadline = (opts as StepOptions)[CALL_DEADLINE];
    const signal = opts.signal;
    if (deadline === undefined && signal == null) return work;
    const remaining = deadline === undefined ? Infinity : deadline - performance.now();
    if (signal?.aborted || remaining <= 0) {
      work.catch(() => undefined);
      return signal?.aborted ? CALLER_CANCELLED : DEADLINE_EXPIRED;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const stopped = new Promise<typeof DEADLINE_EXPIRED | typeof CALLER_CANCELLED>((resolve) => {
      // A deadline beyond what a timer can hold is checked at the next
      // boundary instead; a longer delay would fire at once.
      if (remaining <= MAX_TIMER_MS) timer = setTimeout(() => resolve(DEADLINE_EXPIRED), remaining);
      onAbort = () => resolve(CALLER_CANCELLED);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([work, stopped]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }

  #internal(op: unknown, error: unknown, during: string): Diagnostic {
    return diagnostic(safeId(op), "UNEXPECTED_RESPONSE", {
      remediation: `The SDK failed while ${during} (${describeError(error)}). This is a bug in the generated SDK or the runtime; report it. If the call may have been sent, check its effect before repeating it.`,
      retryable: "never",
    });
  }

  #now(): number {
    const now = this.options.now;
    if (typeof now === "function") {
      const value = now();
      if (typeof value === "number" && Number.isFinite(value)) return value;
    }
    return Date.now();
  }

  #fetch(): typeof fetch {
    return typeof this.options.fetch === "function" ? this.options.fetch : globalThis.fetch.bind(globalThis);
  }

  /** The retry policy of one operation: the runtime defaults, then the
   * API's defaults for the operation's tier, then `ClientOptions.retries`;
   * each layer overrides the fields it sets. */
  #retryOptions(op: OperationDescriptor): RetryOptions {
    const tiers: Partial<NonNullable<ApiDescriptor["retries"]>> = isRecord(this.api.retries) ? this.api.retries : {};
    const tier: unknown = isMutation(op) ? tiers.mutating : tiers.readOnly;
    const layers: Array<Record<string, unknown>> = [isRecord(tier) ? tier : {}, isRecord(this.options.retries) ? this.options.retries : {}];
    const pick = <T>(key: keyof RetryOptions, valid: (v: unknown) => v is T, fallback: T): T => {
      let value = fallback;
      for (const layer of layers) {
        const candidate = layer[key];
        if (valid(candidate)) value = candidate;
      }
      return value;
    };
    const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
    const jitter = (v: unknown): v is RetryOptions["jitter"] => v === "none" || v === "equal" || v === "full";
    const flag = (v: unknown): v is boolean => typeof v === "boolean";
    return {
      max: Math.floor(bounded(pick("max", finite, DEFAULT_RETRIES.max), DEFAULT_RETRIES.max, 0, 100)),
      baseMs: bounded(pick("baseMs", finite, DEFAULT_RETRIES.baseMs), DEFAULT_RETRIES.baseMs, 0),
      maxMs: bounded(pick("maxMs", finite, DEFAULT_RETRIES.maxMs), DEFAULT_RETRIES.maxMs, 0),
      jitter: pick("jitter", jitter, DEFAULT_RETRIES.jitter),
      honorRetryAfter: pick("honorRetryAfter", flag, DEFAULT_RETRIES.honorRetryAfter),
    };
  }

  #responseLimit(opts: CallOptions): number {
    return opts.maxResponseBytes ?? this.options.maxResponseBytes ?? 4 * 1024 * 1024;
  }

  #timeout(opts: CallOptions): number {
    return bounded(opts.timeoutMs, bounded(this.options.timeoutMs, DEFAULT_TIMEOUT_MS, 1), 1);
  }

  /** Timers cannot interrupt synchronous preflight or a chain of microtasks.
   * Check the same absolute deadline at each boundary before effects. */
  #beforeDispatch(op: OperationDescriptor, opts: CallOptions): Failure | null {
    if (opts.signal?.aborted) return this.#callerCancelled(op);
    const deadline = (opts as StepOptions)[CALL_DEADLINE];
    if (deadline !== undefined && performance.now() >= deadline) return this.#deadlineExpired(op, "before the request could be sent");
    const pollDeadline = (opts as StepOptions)[POLL_DEADLINE];
    if (pollDeadline !== undefined && performance.now() >= pollDeadline) return fail(diagnostic(op.id, "TRANSPORT_FAILED", {
      retryable: "never", remediation: "The polling budget expired before the request was sent.",
    }));
    return null;
  }

  #emit(d: Diagnostic): void {
    try {
      this.options.onDiagnostic?.(d);
    } catch {
      // A failing observer never changes the call.
    }
  }

  /** Patterns a schema could not check accepted their values; report each,
   * once per path and pattern in this call, without the value. */
  #reportUnchecked(
    op: OperationDescriptor,
    notes: unknown,
    category: "VALIDATION_FAILED" | "UNEXPECTED_RESPONSE",
    where: (path: Array<string | number>) => string,
    secrets: ReadonlySet<string>,
  ): void {
    if (!Array.isArray(notes)) return;
    const seen = new Set<string>();
    for (const note of notes) {
      if (seen.size >= 16) break;
      if (!isRecord(note) || !Array.isArray(note.path) || typeof note.pattern !== "string") continue;
      const path = note.path.filter((s): s is string | number => typeof s === "string" || typeof s === "number");
      const key = `${JSON.stringify(path)}\n${note.pattern}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const param = where(path);
      const reason = typeof note.reason === "string" ? note.reason : "it could not be checked";
      this.#emit(
        scrubDiagnostic(
          diagnostic(op.id, category, {
            code: "PATTERN_UNCHECKED",
            failed_parameter: param,
            expected: `a value matching the pattern /${note.pattern}/`,
            remediation: `The pattern /${note.pattern}/ at ${param} was not checked because ${reason}; the value was accepted without it. The server still validates it.`,
            retryable: "never",
          }),
          secrets,
        ),
      );
    }
  }

  #middleware(): Middleware[] {
    return Array.isArray(this.options.middleware) ? this.options.middleware.filter(isRecord) : [];
  }

  /** Start the telemetry of one operation; null when telemetry is off. */
  #startSpan(op: OperationDescriptor, entry: TelemetryEntry): TelemetrySpan | null {
    if (this.#telemetry === null) return null;
    try {
      return this.#telemetry.start(safeName(this.api, "name", ""), safeId(op), entry, isRecord(op) && isRecord(op.agent) && isMutation(op));
    } catch {
      return null;
    }
  }

  async #call<T>(op: OperationDescriptor, args: Record<string, unknown>, opts: CallOptions, urlOverride: string | null, pageUrls?: Set<string>): Promise<Result<T>> {
    const prepared = await this.#prepare(op, args, opts, "call", urlOverride);
    if (!prepared.ok) return prepared;
    if (pageUrls) {
      if (pageUrls.has(prepared.value.url)) return fail(diagnostic(op.id, "UNEXPECTED_RESPONSE", { remediation: "Pagination detected a repeated effective page request URL after authentication. Fix the server's next-page Link before continuing; no repeated request was sent." }));
      pageUrls.add(prepared.value.url);
    }
    let result = await this.#send<T>(prepared.value, opts);
    if (!result.ok && result.error.http_status === 401 && !(result.error.category === "UNEXPECTED_RESPONSE" && result.error.code === "RESPONSE_TOO_LARGE") && prepared.value.oauth !== null) {
      // An authorization-code token the server no longer accepts: refresh
      // it and send once more. Never a second time.
      result = await this.#retryRejected(prepared.value, result, opts);
    }
    if (result.ok && opts.verify === true && op.agent.verify) {
      return { ...result, verification: await this.#verify(op, prepared.value.args, result.value, { ...opts, [TELEMETRY_SPAN]: undefined } as StepOptions) };
    }
    return result;
  }

  /** The answer to a request whose stored OAuth2 token was rejected (401):
   * the refreshed token is put on the same request, which is sent once more;
   * `rejected` stands when nothing could be refreshed. */
  async #retryRejected<T>(prepared: Prepared, rejected: Failure, opts: CallOptions, stream: boolean | "bytes" = false, idleMs?: number): Promise<Result<T>> {
    const interrupted = this.#beforeDispatch(prepared.op, opts);
    if (interrupted) return prepared.unknown ?? interrupted;
    if (prepared.upload !== null && !prepared.upload.sendable) return oneShotSpent(rejected);
    const scheme = prepared.oauth;
    const current = prepared.headers.get("Authorization");
    if (scheme === null || current === undefined || !current.startsWith("Bearer ")) return rejected;
    const token = await this.#untilDeadline(this.#oauth.refreshAfterRejection(scheme, current.slice("Bearer ".length)), opts);
    if (token === CALLER_CANCELLED) return prepared.unknown ?? this.#callerCancelled(prepared.op);
    // A refresh the call stopped waiting for says nothing about an earlier lost attempt.
    if (token === DEADLINE_EXPIRED) return prepared.unknown ?? rejected;
    if (token === null) return rejected;
    prepared.headers.set("Authorization", `Bearer ${token}`, true);
    prepared.secrets.add(token);
    return this.#send<T>({ ...prepared, oauth: null }, opts, stream, idleMs);
  }

  /** The OAuth2 authorization-code helpers of the scheme `scheme`: PKCE, the
   * authorization URL, the code exchange and refresh. */
  oauth(scheme: string): OAuthFlow {
    return new OAuthFlow(this.#oauth, scheme);
  }

  // ------------------------------------------------------------ preflight

  #validation(op: OperationDescriptor, path: ReadonlyArray<string | number>, value: unknown, expected: string, remediation: string): Failure {
    return fail(
      diagnostic(op.id, "VALIDATION_FAILED", {
        failed_parameter: argumentPath(op, path),
        received_value: envelopeValue(redactBelow(op, path, value), sensitiveArg(op, path)),
        expected,
        remediation,
      }),
    );
  }

  /** Pre-flight validation of the args. With `placeholders`, an issue at
   * (or below) a value that is a dry evaluation's placeholder is not a
   * failure: the value is only known once the earlier step has run. */
  #validateArgs(op: OperationDescriptor, args: Record<string, unknown>, placeholders: boolean, params = argParams(op)): Failure | null {
    for (const p of params) {
      if (p.required && (args[p.name] === undefined || args[p.name] === null)) {
        return this.#validation(
          op,
          [p.name],
          args[p.name],
          `a value for the required ${p.in} parameter ${p.wire}`,
          `Pass ${p.name}; ${op.id} cannot be called without it.`,
        );
      }
    }
    const body = op.body;
    if (body && body.required && body.shape.kind === "arg" && args[body.shape.arg] === undefined) {
      return this.#validation(op, [body.shape.arg], undefined, "a request body", `Pass the request body as ${body.shape.arg}.`);
    }
    const request = op.request;
    if (isSchema(request)) {
      const parsed = request.safeParse(args);
      this.#reportUnchecked(op, parsed.notes, "VALIDATION_FAILED", (path) => argumentPath(op, path), new Set());
      if (!parsed.success) {
        const issues = isRecord(parsed.error) && Array.isArray(parsed.error.issues) ? parsed.error.issues : [];
        const pathOf = (issue: unknown): Array<string | number> =>
          isRecord(issue) && Array.isArray(issue.path) ? issue.path.filter((s): s is string | number => typeof s === "string" || typeof s === "number") : [];
        const pending = (path: Array<string | number>): boolean =>
          placeholders && path.some((_, i) => containsPlaceholder(getPath(args, path.slice(0, i + 1).map(String))));
        const issue = placeholders ? issues.find((candidate) => !pending(pathOf(candidate))) : issues[0];
        if (placeholders && issue === undefined) return null;
        const path = pathOf(issue);
        const message = isRecord(issue) && typeof issue.message === "string" ? issue.message : "a valid value";
        return this.#validation(op, path, getPath(args, path.map(String)), message, `Fix ${argumentPath(op, path)} (${message}) and call again.`);
      }
      return null;
    }
    // Without a schema, unknown keys are rejected so a misspelt argument is
    // never silently dropped (rpc methods without a body take free-form args).
    if (op.rpc && !body) return null;
    const allowed = new Set(params.map((p) => p.name));
    if (body?.shape.kind === "merged") for (const f of body.shape.fields) allowed.add(f);
    if (body?.shape.kind === "arg") allowed.add(body.shape.arg);
    for (const key of Object.keys(args)) {
      if (!allowed.has(key) && args[key] !== undefined) {
        const names = [...allowed].sort();
        const list = names.length > 0 ? names.slice(0, 20).join(", ") : "no arguments";
        return this.#validation(op, [key], args[key], `one of: ${list}`, `Remove ${key}; ${op.id} does not accept it.`);
      }
    }
    return null;
  }

  #checkKey(op: OperationDescriptor, opts: CallOptions, purpose: Purpose): Failure | null {
    const policy = op.agent.idempotency;
    const key = opts.idempotencyKey;
    const note = policy.note ? ` ${policy.note}` : "";
    if (key === undefined) {
      if (purpose === "call" && policy.policy === "caller_owned" && policy.persistRequired) {
        return fail(
          diagnostic(op.id, "VALIDATION_FAILED", {
            failed_parameter: "idempotencyKey",
            expected: keyFormatDescription(policy.format),
            remediation: `Generate a random ${/uuid/i.test(policy.format ?? "") ? "UUIDv4" : "unique key"}, persist it with the intent of this ${op.id} call, and pass it as idempotencyKey. Reuse the exact same key on every retry; a new key can apply the effect twice.${note}`,
          }),
        );
      }
      return null;
    }
    if (policy.policy === "none" && !op.params.some((p) => p.role === "idempotency_key")) return null;
    if (policy.policy === "content_identity" || policy.policy === "content_hash") return null;
    const expected = typeof key === "string" ? checkKeyFormat(key, policy.policy === "caller_owned" ? policy.format : null) : keyFormatDescription(policy.format);
    if (expected !== null) {
      return fail(
        diagnostic(op.id, "VALIDATION_FAILED", {
          failed_parameter: "idempotencyKey",
          received_value: envelopeValue(key, false),
          expected,
          remediation: `Pass idempotencyKey as ${expected}. Generate it once, persist it with the intent of this call, and reuse it on every retry.${note}`,
        }),
      );
    }
    return null;
  }

  async #checkConfirmation(op: OperationDescriptor, args: Record<string, unknown>, opts: CallOptions): Promise<Failure | null> {
    if ((opts as StepOptions)[MACRO_CONFIRMED] === true) return null;
    return this.#confirmed(op.id, op.id, op.agent.safety, args, opts.confirm, "preview(...)", opts.allowConfirmTrue !== false);
  }

  /** The confirmation rule for one tier: `destructive`
   * accepts `true` (unless `allowTrue` is false) or a token, `irreversible`
   * only a token issued for `subject` (an operation id, or `macro:<name>`)
   * and these exact args. */
  async #confirmed(id: string, subject: string, safety: string, args: unknown, confirm: unknown, previewCall: string, allowTrue: boolean): Promise<Failure | null> {
    if (safety !== "destructive" && safety !== "irreversible") return null;
    const how = `call ${previewCall} with the same arguments and pass its confirmation_token as confirm`;
    const required = (remediation: string): Failure =>
      fail(diagnostic(id, "CONFIRMATION_REQUIRED", { failed_parameter: "confirm", expected: "a confirmation_token from preview()", remediation }));
    if (confirm === true) {
      if (safety === "destructive" && allowTrue) return null;
      return required(`${id} is ${safety}, so confirm: true is not accepted: ${how}.`);
    }
    if (typeof confirm !== "string" || confirm === "") {
      return required(`${id} is ${safety}: ${how}${safety === "destructive" && allowTrue ? " (or pass confirm: true)" : ""}.`);
    }
    const check = await checkToken(this.#confirmationKey, confirm, subject, args, this.#now());
    if (check === "valid") return null;
    if (check === "expired") return required(`The confirmation token expired (tokens last ${CONFIRMATION_TTL_MS / 60000} minutes): ${how}.`);
    return required(`The confirmation token was not issued by this client for ${id} with exactly these arguments: ${how}.`);
  }

  /** Spend a valid confirmation token on the call about to be sent. A
   * token authorizes one intent: its first use binds it to that call's
   * replay protection (`bind`: the idempotency key sent, or the identity
   * of an identity body), and a later use is accepted only as a retry of
   * the same intent under the same protection. A call without protection
   * (no key) can use a token once. */
  #claimToken(id: string, token: string, bind: string | null, previewCall: string): Failure | null {
    const now = this.#now();
    for (const [used, entry] of this.#usedTokens) if (entry.expiry <= now) this.#usedTokens.delete(used);
    // Verification accepts one spelling; canonical identity is also the cache key.
    const parts = token.split(".");
    token = `tgc1.${Number(parts[1])}.${parts[2]}`;
    const previous = this.#usedTokens.get(token);
    if (previous) {
      if (previous.bind !== null && previous.bind === bind) return null;
      const why =
        previous.bind === null
          ? "This call has no idempotency key, so a repeat can apply the effect twice"
          : `It was used with ${bind === null ? "an idempotency key" : "another idempotency key"}; only a retry with that same key may reuse it`;
      return fail(
        diagnostic(id, "CONFIRMATION_REQUIRED", {
          failed_parameter: "confirm",
          expected: "a confirmation_token from preview()",
          remediation: `This confirmation token was already used for one ${id} call. ${why}. Check whether that call took effect; to send again, call ${previewCall} and confirm with its new token.`,
        }),
      );
    }
    const expiry = Number(/^tgc1\.(\d{1,16})\./.exec(token)?.[1] ?? now + CONFIRMATION_TTL_MS);
    this.#usedTokens.set(token, { bind, expiry });
    return null;
  }

  // ------------------------------------------------------------- building

  async #prepare(
    op: OperationDescriptor,
    rawArgs: Record<string, unknown>,
    opts: CallOptions,
    purpose: Purpose,
    urlOverride: string | null,
  ): Promise<Step<Prepared>> {
    if (this.#redirectPolicyInvalid) {
      return fail(diagnostic(safeId(op), "VALIDATION_FAILED", {
        failed_parameter: "redirects",
        remediation: "redirects must be same_origin_read or none; nothing was sent.",
      }));
    }
    const maximumResponseBytes = this.#responseLimit(opts);
    if (maximumResponseBytes !== undefined && (!Number.isSafeInteger(maximumResponseBytes) || maximumResponseBytes < 1)) {
      return fail(diagnostic(safeId(op), "VALIDATION_FAILED", {
        failed_parameter: "maxResponseBytes",
        remediation: "maxResponseBytes must be a positive safe integer; nothing was sent.",
      }));
    }
    const problem = descriptorProblem(op);
    if (problem) {
      return fail(
        diagnostic(safeId(op), "VALIDATION_FAILED", {
          failed_parameter: "operation",
          expected: "a valid operation descriptor",
          remediation: `The operation descriptor is invalid: ${problem}. Regenerate the SDK or fix the descriptor; nothing was sent.`,
        }),
      );
    }
    const scopeFailure = this.#importScope(op, urlOverride ?? this.options.baseUrl ?? this.api.servers?.[0]);
    if (scopeFailure) return scopeFailure;
    this.register(op);
    if (!isRecord(rawArgs)) {
      return fail(
        diagnostic(op.id, "VALIDATION_FAILED", {
          failed_parameter: "args",
          received_value: envelopeValue(rawArgs, false),
          expected: "an object of named arguments",
          remediation: `Pass the arguments of ${op.id} as one object, e.g. {${argParams(op)
            .slice(0, 3)
            .map((p) => `${p.name}: ...`)
            .join(", ")}}.`,
        }),
      );
    }
    // The snapshot walks every own value, so it is also the cycle check.
    let args: Record<string, unknown>;
    try {
      args = argumentSnapshot(rawArgs) as Record<string, unknown>;
    } catch {
      return this.#validation(op, [], "<cyclic value>", "a JSON-like value without cycles", "Pass arguments without circular references.");
    }
    const interrupted = this.#beforeDispatch(op, opts);
    if (interrupted) return interrupted;
    const params = argParams(op);
    const invalid = this.#validateArgs(op, args, purpose === "macro_preview", params) ?? this.#checkKey(op, opts, purpose);
    if (invalid) return invalid;
    if (purpose === "call") {
      const unconfirmed = await this.#checkConfirmation(op, args, opts);
      if (unconfirmed) return unconfirmed;
    }

    const method = op.method;
    const beforeAuth = this.#beforeDispatch(op, opts);
    if (beforeAuth) return beforeAuth;
    const authTarget = urlOverride ?? (typeof this.options.baseUrl === "string" ? this.options.baseUrl : this.api.servers?.find(s => typeof s === "string"));
    const span = (opts as StepOptions)[TELEMETRY_SPAN];
    const authStart = performance.now();
    const clientTokens = new Map<string, string>();
    const tokens: TokenSource = async (scheme, config) => {
      const token = await this.#tokenSource(scheme, config);
      if (config.flow !== "authorizationCode") clientTokens.set(scheme.name, token);
      return token;
    };
    const auth = await this.#untilDeadline(resolveAuth(this.api, op, isRecord(this.options.auth) ? this.options.auth : {}, method, tokens,
      insecureHttp(authTarget, this.options.allowInsecureHttp) ? INSECURE_HTTP_AUTH : null), opts);
    if (auth === DEADLINE_EXPIRED) {
      const expired = this.#deadlineExpired(op, "while authenticating");
      span?.phase("auth", authStart, expired.error, false);
      return expired;
    }
    if (auth === CALLER_CANCELLED) {
      const cancelled = this.#callerCancelled(op);
      span?.phase("auth", authStart, cancelled.error, true);
      return cancelled;
    }
    if (!auth.ok) {
      const failed = fail(diagnostic(op.id, "AUTH_FAILED", { remediation: auth.remediation }));
      span?.phase("auth", authStart, failed.error, false);
      return failed;
    }
    span?.phase("auth", authStart, null, false);
    const secrets = new Set(auth.secrets.filter((s) => s !== ""));
    for (const p of op.params) {
      const value = args[p.name];
      if (p.sensitive === true && (typeof value === "string" || typeof value === "number")) secrets.add(String(value));
    }
    for (const path of sensitiveRequestPaths(op)) {
      const found: string[] = [];
      valuesAt(args, splitPath(path), found);
      for (const value of found) secrets.add(value);
    }

    const url = this.#buildUrl(op, args, auth.plan, urlOverride, params);
    if (!url.ok) return url;

    const headers = new HeaderBag();
    this.#buildHeaders(op, args, opts, auth.plan, headers, params);
    if (insecureHttp(url.value.url, this.options.allowInsecureHttp)
      && (auth.plan.headers.length > 0 || auth.plan.cookies.length > 0 || auth.plan.query.length > 0
        || [...headers.entries()].some(h => h.secret || credentialHeader(this.api, h.name)))) {
      return fail(diagnostic(op.id, "AUTH_FAILED", { remediation: INSECURE_HTTP_AUTH }));
    }
    const earlyHeaderFailure = this.#checkHeaders(op, headers, auth.plan);
    if (earlyHeaderFailure) return earlyHeaderFailure;

    let encoded;
    try {
      const value = isSafeMethod(method) && method !== "OPTIONS" && method !== "QUERY" ? undefined : bodyValue(op, args, new Set(params.map((p) => p.name)));
      encoded = await encodeBody(op.body ?? null, value, (display) => {
        const bodyPaths = sensitiveBodyPaths(op);
        return redactSensitiveKeys(bodyPaths.includes("") ? REDACTED : redactPaths(display, bodyPaths.filter((p) => p !== "")));
      }, op.agent.idempotency.policy === "content_hash");
    } catch (error) {
      if (error instanceof SerializationError) {
        return this.#validation(op, error.parameter === "body" && op.body?.shape.kind === "arg" ? [op.body.shape.arg] : [], error.value, error.expected, `Pass ${error.parameter} as ${error.expected}.`);
      }
      throw error;
    }
    if (encoded.contentType) headers.set("Content-Type", encoded.contentType);
    const observedBody = observableBody(op.body?.encoding ?? "json", encoded);
    const upload = encoded.upload ?? null;
    if (upload !== null) {
      const policy = op.agent.idempotency.policy;
      const keyed = policy === "auto" || policy === "content_hash" || policy === "content_identity";
      const confirmed = op.agent.safety === "destructive" || op.agent.safety === "irreversible";
      if (upload.sha256 === null && (keyed || confirmed)) {
        const arg = op.body?.shape.kind === "arg" ? [op.body.shape.arg] : [];
        return this.#validation(op, arg, upload, "an UploadSource with a declared sha256",
          `Declare the SHA-256 of the upload (UploadSource sha256) so the ${keyed ? "idempotency key" : "confirmation"} of ${op.id} binds to its bytes. Nothing was sent.`);
      }
      if (upload.length !== null) headers.set("Content-Length", String(upload.length));
    }

    const header = keyHeader(op);
    const beforeKey = this.#beforeDispatch(op, opts);
    if (beforeKey) return beforeKey;
    const key = upload !== null && op.agent.idempotency.policy === "content_hash"
      ? { ok: true as const, value: upload.sha256 }
      : await this.#idempotencyKey(op, args, opts, purpose, encoded.hashMaterial);
    if (!key.ok) return key;
    if (key.value !== null) {
      headers.set(header, key.value, true);
      secrets.add(key.value);
    } else if (purpose !== "call" && (op.agent.idempotency.policy === "auto" || op.agent.idempotency.policy === "caller_owned")) {
      headers.set(header, "<set at call time>");
    }
    for (const h of auth.plan.headers) headers.set(h.name, h.value, h.secret);
    if (purpose === "server_preview" && op.agent.preview.mode === "header") headers.set(op.agent.preview.header, op.agent.preview.value);

    const headerFailure = this.#checkHeaders(op, headers, auth.plan);
    if (headerFailure) return headerFailure;
    const beforeClaim = this.#beforeDispatch(op, opts);
    if (beforeClaim) return beforeClaim;
    const claimMacro = (opts as StepOptions)[MACRO_CLAIM];
    if (purpose === "call" && typeof claimMacro === "function") {
      const spent = claimMacro();
      if (spent) return spent;
    } else if (purpose === "call" && typeof opts.confirm === "string" && (opts as StepOptions)[MACRO_CONFIRMED] !== true) {
      if (op.agent.safety === "destructive" || op.agent.safety === "irreversible") {
        const policy = op.agent.idempotency.policy;
        const bind = key.value ?? (policy === "content_identity" ? "content-identity" : null);
        const spent = this.#claimToken(op.id, opts.confirm, bind, "preview(...)");
        if (spent) return spent;
      }
    }
    return {
      ok: true,
      value: {
        op,
        args,
        method,
        url: url.value.url,
        displayUrl: url.value.display,
        headers,
        body: encoded.body,
        observedBody,
        displayBody: encoded.display,
        key: key.value,
        keyHeader: header,
        authQuery: auth.plan.query.map((q) => ({ name: q.name, value: q.value })),
        hiddenQuery: [...auth.plan.query.map((q) => q.name), ...op.params.filter((x) => x.in === "query" && x.sensitive === true).map((x) => x.wire)],
        secrets: addAll(secrets, headers.secrets()),
        oauth: auth.oauth,
        clientTokens,
        upload,
      },
    };
  }

  #importScope(op: OperationDescriptor, targetUrl: string | undefined): Failure | null {
    const policy = op.agent.importPolicy;
    if (policy?.reviewed === true) {
      let allowed = false;
      try {
        const target = new URL(targetUrl ?? "");
        allowed = !target.username && !target.password && ["http:", "https:"].includes(target.protocol)
          && policy.allowedOrigins.some((origin) => new URL(origin).origin === target.origin);
      } catch { /* malformed or missing policy scope fails closed */ }
      if (!allowed) return fail(diagnostic(op.id, "VALIDATION_FAILED", {
        failed_parameter: "baseUrl", retryable: "never",
        remediation: "The target origin is outside this operation's saved review policy. Select a reviewed server or review a separate policy for this environment. Nothing was sent.",
      }));
    }
    return null;
  }

  #buildUrl(op: OperationDescriptor, args: Record<string, unknown>, plan: AuthPlan, urlOverride: string | null, params = argParams(op)): Step<{ url: string; display: string }> {
    let base: unknown = this.options.baseUrl;
    if (typeof base !== "string") base = Array.isArray(this.api.servers) ? this.api.servers.find((s) => typeof s === "string") : undefined;
    if (typeof base !== "string" || base === "") {
      return fail(diagnostic(op.id, "TRANSPORT_FAILED", { retryable: "never", remediation: "No base URL is configured: set ClientOptions.baseUrl. Nothing was sent." }));
    }
    const enc = encodeURIComponent;
    // The path parameter of a placeholder: by wire name, else by argument name.
    const pathParam = (wire: string): ParamDescriptor | undefined => {
      let byName: ParamDescriptor | undefined;
      for (const x of params) {
        if (x.in !== "path") continue;
        if (x.wire === wire) return x;
        if (byName === undefined && x.name === wire) byName = x;
      }
      return byName;
    };
    let url: string;
    let display: string;
    if (urlOverride !== null) {
      url = urlOverride;
      display = urlOverride;
    } else {
      let missing: ParamDescriptor | null = null;
      let unknownPlaceholder: string | null = null;
      const path = op.path.replace(/\{([^{}]+)\}/g, (match, wire: string) => {
        const p = pathParam(wire);
        if (!p) {
          unknownPlaceholder = wire;
          return match;
        }
        const value = args[p.name];
        if (value === undefined || value === null) {
          missing = p;
          return match;
        }
        return serializePathParam(p, value);
      });
      if (unknownPlaceholder !== null) {
        return fail(diagnostic(op.id, "VALIDATION_FAILED", { failed_parameter: "operation", expected: "a valid operation descriptor", remediation: `The path template has a placeholder {${String(unknownPlaceholder)}} with no path parameter; regenerate the SDK.` }));
      }
      if (missing !== null) {
        const p: ParamDescriptor = missing;
        return this.#validation(op, [p.name], undefined, `a value for path parameter ${p.wire}`, `Pass ${p.name}.`);
      }
      // A path segment that is empty or a dot segment (`.`, `..`, also
      // percent-encoded) would be removed or resolved by URL parsing, so
      // the request would reach another resource (DELETE /items/.. is
      // DELETE /): refuse it before anything is built or confirmed.
      const templateSegments = op.path.split("/");
      const builtSegments = path.split("/");
      if (templateSegments.length === builtSegments.length) {
        for (const [i, segment] of builtSegments.entries()) {
          const template = templateSegments[i] ?? "";
          if (!template.includes("{") || !(segment === "" || /^(?:\.|%2e){1,2}$/i.test(segment))) continue;
          const wire = /\{([^{}]+)\}/.exec(template)?.[1];
          const p = params.find((x) => x.in === "path" && (x.wire === wire || x.name === wire));
          return this.#validation(
            op,
            p ? [p.name] : [],
            p ? args[p.name] : segment,
            "a non-empty path segment other than . and ..",
            `Pass ${p ? p.name : "the path parameter"} as the identifier of one resource; "${segment}" would change the request path.`,
          );
        }
      }
      const parts: string[] = [];
      const shown: string[] = [];
      for (const p of params) {
        if (p.in !== "query") continue;
        const serialized = serializeQueryParam(p, args[p.name]);
        parts.push(...serialized);
        shown.push(...(p.sensitive ? serialized.map((s) => `${s.split("=")[0]}=${REDACTED}`) : serialized));
      }
      for (const q of plan.query) {
        parts.push(`${enc(q.name)}=${enc(q.value)}`);
        shown.push(`${enc(q.name)}=${REDACTED}`);
      }
      const root = trimTrailingSlash(base);
      const join = (list: string[]): string => (list.length > 0 ? `${path.includes("?") ? "&" : "?"}${list.join("&")}` : "");
      url = `${root}${path}${join(parts)}`;
      display = `${root}${path}${join(shown)}`;
      plan = { ...plan, query: [] };
    }
    if (urlOverride !== null && plan.query.length > 0) {
      const target = new URL(url);
      for (const q of plan.query) if (!target.searchParams.has(q.name)) target.searchParams.set(q.name, q.value);
      url = target.toString();
      const shownTarget = new URL(display);
      for (const q of plan.query) shownTarget.searchParams.set(q.name, REDACTED);
      display = shownTarget.toString();
    }
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new TypeError("unsupported protocol");
      if (parsed.username || parsed.password) throw new TypeError("credentials in the URL");
    } catch {
      return fail(
        diagnostic(op.id, "TRANSPORT_FAILED", {
          retryable: "never",
          remediation: "The base URL is not a valid absolute http(s) URL without credentials: fix ClientOptions.baseUrl. Nothing was sent.",
        }),
      );
    }
    const scopeFailure = this.#importScope(op, url);
    if (scopeFailure) return scopeFailure;
    return { ok: true, value: { url, display } };
  }

  /** Refuse header names and values that an HTTP header cannot carry (line
   * breaks, NUL, other control characters), redacting secret values. Runs
   * before the body is encoded and again once every header is set. */
  #checkHeaders(op: OperationDescriptor, headers: HeaderBag, authPlan: AuthPlan) {
    for (const entry of headers.entries()) {
      // The second pass only looks at headers set since the first.
      if (entry.checked) continue;
      const { name, value } = entry;
      if (!validHeaderName(name) || !validHeaderValue(value)) {
        const fromAuth = authPlan.headers.some((h) => h.name.toLowerCase() === name.toLowerCase());
        if (fromAuth) {
          return fail(diagnostic(op.id, "AUTH_FAILED", { remediation: `The credential for header ${name} contains characters not allowed in an HTTP header; check ClientOptions.auth.` }));
        }
        const param = op.params.find((p) => p.wire.toLowerCase() === name.toLowerCase());
        return this.#validation(
          op,
          param ? [param.name] : [],
          headers.isSecret(name) ? REDACTED : value,
          "a header value of visible ASCII characters (no line breaks)",
          `Header ${name} cannot carry this value; remove line breaks and non-Latin-1 characters.`,
        );
      }
      entry.checked = true;
    }
    return null;
  }

  #buildHeaders(
    op: OperationDescriptor,
    args: Record<string, unknown>,
    opts: CallOptions,
    plan: AuthPlan,
    headers: HeaderBag,
    params = argParams(op),
  ): void {
    // The success media types, each once, in declaration order.
    let accept: string | undefined;
    let seen: Set<string> | undefined;
    for (const r of op.responses) {
      if (!isRecord(r) || r.kind !== "success" || typeof r.mediaType !== "string") continue;
      if (accept === undefined) {
        accept = r.mediaType;
        continue;
      }
      seen ??= new Set([accept]);
      if (seen.has(r.mediaType)) continue;
      seen.add(r.mediaType);
      accept = `${accept}, ${r.mediaType}`;
    }
    if (accept !== undefined) headers.set("Accept", accept);
    const apiName = typeof this.api.name === "string" ? this.api.name : "api";
    const apiVersion = typeof this.api.version === "string" ? this.api.version : "0";
    headers.set("X-Tungsten-Runtime", `tungsten-ts/${RUNTIME_VERSION} ${apiName}-sdk/${apiVersion}`);
    headers.set("X-Tungsten-Operation", op.id);
    if ((globalThis as { document?: unknown }).document === undefined) {
      const tungsten = typeof this.api.tungstenVersion === "string" ? this.api.tungstenVersion : RUNTIME_VERSION;
      headers.set("User-Agent", `${apiName}-sdk/${apiVersion} tungsten/${tungsten} (typescript)`);
    }
    for (const p of op.params) {
      if (p.role === "constant" && p.in === "header" && typeof p.constant === "string") {
        headers.set(p.wire, p.constant, p.sensitive === true);
      }
    }
    for (const extra of [this.options.headers, opts.headers]) {
      if (!isRecord(extra)) continue;
      for (const [name, value] of Object.entries(extra)) {
        if (typeof value === "string") headers.set(name, value, looksSensitive(name));
      }
    }
    const cookies: string[] = [];
    const existingCookie = headers.get("Cookie");
    if (existingCookie !== undefined) cookies.push(existingCookie);
    for (const p of params) {
      const value = args[p.name];
      if (value === undefined || value === null) continue;
      if (p.in === "header") headers.set(p.wire, serializeHeaderParam(p, value), p.sensitive === true);
      else if (p.in === "cookie") cookies.push(serializeCookieParam(p, value));
    }
    for (const c of plan.cookies) cookies.push(`${c.name}=${c.value}`);
    // Cookies are session material: the whole header is always redacted.
    if (cookies.length > 0) headers.set("Cookie", cookies.join("; "), true);
  }

  async #idempotencyKey(
    op: OperationDescriptor,
    args: Record<string, unknown>,
    opts: CallOptions,
    purpose: Purpose,
    hashMaterial: string | Uint8Array | null,
  ): Promise<Step<string | null>> {
    const policy = op.agent.idempotency.policy;
    const supplied = typeof opts.idempotencyKey === "string" ? opts.idempotencyKey : null;
    switch (policy) {
      case "content_identity":
        return { ok: true, value: null };
      case "content_hash":
        return { ok: true, value: hashMaterial === null ? null : await sha256Hex(hashMaterial) };
      case "caller_owned":
        return { ok: true, value: supplied };
      case "none":
        return { ok: true, value: op.params.some((p) => p.role === "idempotency_key") ? supplied : null };
      case "auto": {
        if (supplied !== null) return { ok: true, value: supplied };
        if (purpose !== "call") return { ok: true, value: null };
        const logicalId = await argsDigest(args);
        try {
          const key = await this.#untilDeadline(reserveKey(this.#store, op.id, logicalId, crypto.randomUUID()), opts);
          if (key === DEADLINE_EXPIRED) return this.#deadlineExpired(op, "while reserving an idempotency key");
          if (key === CALLER_CANCELLED) return this.#callerCancelled(op);
          if (typeof key !== "string" || key === "") throw new Error("store returned an invalid key");
          return { ok: true, value: key };
        } catch (error) {
          return fail(
            diagnostic(op.id, "TRANSPORT_FAILED", {
              retryable: "never",
              remediation: `The idempotency store failed (${describeError(error)}), so the call was not sent rather than risk a second key for the same intent. Fix or replace ClientOptions.idempotencyStore.`,
            }),
          );
        }
      }
    }
  }

  readonly #tokenSource: TokenSource = async (scheme, config) => {
    if (config.flow === "authorizationCode") return this.#oauth.token(scheme.name);
    const cached = this.#tokenCache.get(scheme.name);
    if (cached && cached.expiresAt > Date.now() + 30_000) return cached.token;
    const inflight = this.#tokenInflight.get(scheme.name);
    if (inflight) return inflight;
    const request = this.#fetchToken(scheme.name, scheme.tokenUrl ?? "", scheme.scopes, config);
    this.#tokenInflight.set(scheme.name, request);
    try {
      return await request;
    } finally {
      this.#tokenInflight.delete(scheme.name);
    }
  };

  async #fetchToken(name: string, tokenUrl: string, scopes: unknown, config: Record<string, string>): Promise<string> {
    if (insecureHttp(tokenUrl, this.options.allowInsecureHttp)) throw new TokenError(INSECURE_HTTP_AUTH);
    const form = new URLSearchParams({ grant_type: "client_credentials" });
    if (Array.isArray(scopes) && scopes.length > 0) form.set("scope", scopes.filter((s) => typeof s === "string").join(" "));
    const basic = btoa(`${encodeURIComponent(config.clientId ?? "")}:${encodeURIComponent(config.clientSecret ?? "")}`);
    const outcome = await attempt(this.#fetch(), {
      url: tokenUrl,
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", Authorization: `Basic ${basic}` },
      body: form.toString(),
      redirect: "manual",
      timeoutMs: bounded(this.options.timeoutMs, DEFAULT_TIMEOUT_MS, 1),
      signal: undefined,
      maxResponseBytes: MAX_CLIENT_TOKEN_RESPONSE_BYTES,
    });
    if (outcome.kind === "response" && outcome.bodyFailure === "oversized") {
      throw new TokenError(`The OAuth2 token endpoint for ${name} returned a response larger than ${MAX_CLIENT_TOKEN_RESPONSE_BYTES} bytes.`);
    }
    if (outcome.kind !== "response" || outcome.body === null) {
      throw new TokenError(`The OAuth2 token endpoint for ${name} could not be reached; check network access and the token URL.`);
    }
    if (outcome.status < 200 || outcome.status > 299) {
      throw new TokenError(`The OAuth2 token endpoint for ${name} answered HTTP ${outcome.status}; check clientId, clientSecret and scopes.`);
    }
    const decoded = decodeBody(outcome.body, outcome.headers, "application/json");
    const token = getPath(decoded.value, "access_token");
    if (typeof token !== "string" || token === "") throw new TokenError(`The OAuth2 token endpoint for ${name} returned no access_token.`);
    const expiresIn = getPath(decoded.value, "expires_in");
    const lifetime = typeof expiresIn === "number" && Number.isFinite(expiresIn) ? expiresIn * 1000 : 3_600_000;
    this.#tokenCache.set(name, { token, expiresAt: Date.now() + lifetime });
    return token;
  }

  /** Forget the cached client-credentials tokens a 401 answered, unless a
   * newer token has replaced them; the next call fetches a new one. */
  #dropRejectedTokens(prepared: Prepared): void {
    for (const [scheme, token] of prepared.clientTokens) {
      if (this.#tokenCache.get(scheme)?.token === token) this.#tokenCache.delete(scheme);
    }
  }

  // -------------------------------------------------------------- sending

  async #send<T>(prepared: Prepared, opts: CallOptions, stream: boolean | "bytes" = false, idleMs?: number): Promise<Result<T>> {
    const { op } = prepared;
    const mutation = isMutation(op);
    const protectedReplay = hasReplayProtection(op, prepared.key);
    const check = mutation && !protectedReplay ? this.#outcomeCheck(op, prepared.args) : null;
    const timeoutMs = this.#timeout(opts);
    const span = (opts as StepOptions)[TELEMETRY_SPAN];
    let attempts = 0;
    // The failure an interrupted retry returns: the last unknown outcome of
    // this mutation, else the last failure.
    let previousMutationFailure: Failure | undefined = prepared.unknown;
    for (;;) {
      const beforeAttempt = this.#beforeDispatch(op, opts);
      if (beforeAttempt) return previousMutationFailure ?? beforeAttempt;
      attempts += 1;
      const ctx: RequestContext = {
        operation: op,
        attempt: attempts,
        method: prepared.method,
        url: prepared.displayUrl,
        headers: prepared.headers.toRecord(true),
        body: prepared.observedBody,
      };
      const headers = await this.#beforeRequest(ctx, prepared);
      if (insecureHttp(prepared.url, this.options.allowInsecureHttp)
        && Object.entries(headers).some(([name, value]) => credentialHeader(this.api, name,
          prepared.key !== null && name.toLowerCase() === prepared.keyHeader.toLowerCase() && value === prepared.key))) {
        return previousMutationFailure ?? fail(diagnostic(op.id, "AUTH_FAILED", { remediation: INSECURE_HTTP_AUTH }));
      }
      const interrupted = this.#beforeDispatch(op, opts);
      if (interrupted) return previousMutationFailure ?? interrupted;
      const queueStart = performance.now();
      const permit = await this.#admit(op, prepared.url, opts, stream);
      if (permit !== null && span !== undefined) {
        const refused = "ok" in permit ? permit.error : null;
        span.phase("queue", queueStart, refused, opts.signal?.aborted === true, { attempt: span.attempt + 1, reason: queueReason(refused) });
      }
      if (permit !== null && "ok" in permit) return previousMutationFailure ?? permit;
      const attemptNumber = span?.nextAttempt() ?? 0;
      const attemptStart = span?.attemptStart(attemptNumber) ?? 0;
      if (permit !== null && attempts === 1) this.#scheduler?.recordCall(this.#scopeKey(prepared.url));
      let result: Result<T>;
      const upload = prepared.upload;
      let sending: UploadAttempt | null = upload === null ? null : upload.attempt();
      let current = { url: prepared.url, method: prepared.method, body: sending?.stream ?? prepared.body };
      let handedOff = false;
      let bytes: number | undefined;
      // Set when a redirect is not followed because the one-shot upload cannot be sent again.
      let unreplayed = false;
      // Set when the server cannot have received this attempt's request.
      let unsent = false;
      try {
        // Redirects are never followed by fetch: it would forward custom
        // credential headers (API keys, CSRF headers) to another origin. A
        // read follows same-origin redirects here; a mutation follows none.
        let outcome = await attempt(this.#fetch(), {
          url: prepared.url,
          method: prepared.method,
          headers,
          body: current.body,
          redirect: "manual",
          timeoutMs,
          signal: opts.signal,
          stream,
          idleMs,
          maxResponseBytes: this.#responseLimit(opts),
          deadlineMs: this.#deadline(opts),
        });
        for (let hops = 0; !this.#redirectsDisabled && !mutation && hops < MAX_REDIRECTS && outcome.kind === "response" && outcome.bodyFailure !== "oversized" && REDIRECT_STATUSES.has(outcome.status); hops += 1) {
          const next = this.#redirectTarget(prepared, current.url, outcome.headers.location);
          if (next === null) break;
          const rewrite = outcome.status !== 307 && outcome.status !== 308 && current.method !== "GET" && current.method !== "HEAD";
          // A streamed body is read again for the redirect, never replayed from a spent one-shot source.
          if (upload !== null && !rewrite && !upload.sendable) {
            unreplayed = true;
            break;
          }
          sending = upload !== null && !rewrite ? upload.attempt() : null;
          current = { url: next.url, method: rewrite ? "GET" : current.method, body: rewrite ? null : sending?.stream ?? current.body };
          ctx.url = next.display;
          ctx.method = current.method;
          const hopHeaders = { ...headers };
          if (rewrite) for (const name of Object.keys(hopHeaders)) if (["content-type", "content-length"].includes(name.toLowerCase())) delete hopHeaders[name];
          const beforeRedirect = this.#beforeDispatch(op, opts);
          if (beforeRedirect) return beforeRedirect;
          outcome = await attempt(this.#fetch(), {
            url: current.url,
            method: current.method,
            headers: hopHeaders,
            body: current.body,
            redirect: "manual",
            timeoutMs,
            signal: opts.signal,
            stream,
            idleMs,
            maxResponseBytes: this.#responseLimit(opts),
            deadlineMs: this.#deadline(opts),
          });
        }
        const callCtx: CallContext = { api: this.api, op, key: prepared.key, keyHeader: prepared.keyHeader, attempts, check };
        const incomplete = sending === null ? null : uploadFailure(op, callCtx, sending, mutation);
        unsent = incomplete !== null ? incomplete.error.category !== "OUTCOME_UNKNOWN" : outcome.kind === "not_sent" || (outcome.kind === "aborted" && !outcome.sent);
        if (outcome.kind === "response" && outcome.status === 401) this.#dropRejectedTokens(prepared);
        if (outcome.kind === "response") bytes = outcome.stream === undefined ? outcome.received : undefined;
        result = incomplete ?? await this.#classify<T>(callCtx, prepared, outcome, ctx, timeoutMs, unreplayed);
        if (permit !== null) {
          if (!result.ok && result.error.category === "RATE_LIMITED") permit.settle(result.error.retry_after_ms);
          else if (outcome.kind === "response") permit.settle(undefined);
          // An open event stream or download keeps its capacity until it is closed.
          if (result.ok && result.value instanceof StreamBody) {
            result.value.whenClosed(() => permit.release());
            handedOff = true;
          }
        }
      } finally {
        if (!handedOff) permit?.release();
      }
      span?.attemptEnd(attemptNumber, attemptStart, result.ok ? null : result.error, !result.ok && opts.signal?.aborted === true, result.ok ? result.meta.status : result.error.http_status);
      if (result.ok) {
        delete prepared.unknown;
        pageRequestUrls.set(result.meta, current.url);
        if (bytes !== undefined) answerBytes.set(result.meta, bytes);
        return result;
      }
      const error = scrubDiagnostic(result.error, prepared.secrets);
      if (bytes !== undefined) answerBytes.set(error, bytes);
      const done = (): Failure => (result.partial === undefined ? fail(error) : { ok: false, error, partial: result.partial });
      // An interruption before a retry cannot undo an earlier mutation's
      // possible effect. Later definite failures do not resolve that uncertainty.
      if (mutation && (previousMutationFailure?.error.category !== "OUTCOME_UNKNOWN" || error.category === "OUTCOME_UNKNOWN")) {
        previousMutationFailure = done();
        if (error.category === "OUTCOME_UNKNOWN") prepared.unknown = previousMutationFailure;
      }
      // An answer to this attempt is reported as it is. An attempt that was
      // never sent says nothing about an earlier one that may have taken effect.
      const last = (): Failure => (unsent ? prepared.unknown : undefined) ?? done();
      // The policy is only needed once an attempt failed; most calls never get here.
      const retries = this.#retryOptions(op);
      if (attempts > retries.max || !RETRY_CATEGORIES.has(error.category)) return last();
      if (error.retryable === "never" || error.retryable === "after_remediation") return last();
      if (mutation && !protectedReplay) return last();
      if (previousMutationFailure && this.#beforeDispatch(op, opts)) return previousMutationFailure;
      if (opts.signal?.aborted === true) return last();
      if (prepared.upload !== null && !prepared.upload.sendable) return oneShotSpent(last());
      let delay: number;
      if (retries.honorRetryAfter && error.retry_after_ms !== null) {
        if (error.retry_after_ms > retries.maxMs) return last();
        delay = error.retry_after_ms;
      } else {
        const ceiling = Math.min(retries.maxMs, retries.baseMs * 2 ** (attempts - 1));
        const random = typeof this.options.random === "function" ? bounded(this.options.random(), 0.5, 0, 1) : Math.random();
        delay = retries.jitter === "none" ? ceiling : retries.jitter === "equal" ? ceiling / 2 + (random * ceiling) / 2 : random * ceiling;
      }
      // Callers sharing a quota share one retry budget. An answer that asked
      // for the attempt it refuses does not settle what became of an earlier one.
      if (this.#scheduler !== null && !this.#scheduler.allowRetry(this.#scopeKey(prepared.url))) return prepared.unknown ?? done();
      for (const m of this.#middleware()) {
        try {
          await m.onRetry?.(ctx, error);
        } catch {
          // Observers never change the call.
        }
      }
      // A retry that could not start before the deadline is not waited for.
      const deadline = (opts as StepOptions)[CALL_DEADLINE];
      if (deadline !== undefined && performance.now() + delay >= deadline) {
        span?.phase("retry_backoff", performance.now(), { code: "DEADLINE_EXCEEDED" }, false, { attempt: attemptNumber });
        return previousMutationFailure ?? done();
      }
      const backoffStart = performance.now();
      const slept = await sleep(delay, opts.signal);
      span?.phase("retry_backoff", backoffStart, slept ? null : {}, !slept, { attempt: attemptNumber });
      if (!slept) return previousMutationFailure ?? done();
    }
  }

  /** Wait for scheduler capacity for one attempt. Null without a
   * scheduler; a failure (nothing sent) when no capacity was given. */
  async #admit(op: OperationDescriptor, url: string, opts: CallOptions, stream: boolean | "bytes"): Promise<Permit | Failure | null> {
    const scheduler = this.#scheduler;
    if (scheduler === null) return null;
    const random = typeof this.options.random === "function" ? () => bounded(this.options.random?.(), 0.5, 0, 1) : Math.random;
    const key = this.#scopeKey(url);
    // A download holds an ordinary request's capacity until it is closed.
    const admitted = await scheduler.acquire(key, stream === true ? "stream" : "call", opts.signal, this.#deadline(opts), random);
    if ("release" in admitted) {
      // Cancelled or expired while it waited: the request is never sent.
      const late = this.#beforeDispatch(op, opts);
      if (late) {
        admitted.release();
        return late;
      }
      return admitted;
    }
    // A wait ended by the caller's signal or deadline reports that.
    return this.#beforeDispatch(op, opts) ?? this.#rejected(op, admitted, stream === true);
  }

  #scopeKey(url: string): string {
    return this.#scheduler?.scopeKey(url, this.options.tenant) ?? "";
  }

  #rejected(op: OperationDescriptor, rejection: Rejection, stream: boolean): Failure {
    const what = stream ? "event streams" : "requests";
    const limit = stream ? "maxStreams" : "maxActive";
    switch (rejection.reason) {
      case "full":
        return fail(diagnostic(op.id, "RATE_LIMITED", {
          code: "QUEUE_FULL",
          remediation: `The client's queue of ${what} waiting for capacity is full (SchedulerOptions.maxQueued); nothing was sent. Retry after calls in flight finish, or raise maxQueued or ${limit}.`,
        }));
      case "timeout":
        return fail(diagnostic(op.id, "RATE_LIMITED", {
          code: "QUEUE_TIMEOUT",
          remediation: `No capacity for ${what} became free within the queue wait (SchedulerOptions.maxQueueMs) or the call's deadline; nothing was sent. Retry later, or raise maxQueueMs or ${limit}.`,
        }));
      case "paused":
        return fail(diagnostic(op.id, "RATE_LIMITED", {
          code: "RATE_LIMIT_PAUSED",
          retry_after_ms: rejection.retryAfterMs,
          remediation: `An earlier call sharing this quota was rate limited, and the pause outlasts this call's queue wait or deadline; nothing was sent. Wait retry_after_ms before calling again.`,
        }));
      case "closed":
        return fail(diagnostic(op.id, "TRANSPORT_FAILED", {
          code: "SCHEDULER_CLOSED",
          retryable: "never",
          remediation: "The request scheduler was closed (shutdown); nothing was sent. Use a client with an open scheduler.",
        }));
      default:
        return fail(diagnostic(op.id, "TRANSPORT_FAILED", {
          retryable: "never",
          remediation: "The caller cancelled the call while it waited for capacity; nothing was sent.",
        }));
    }
  }

  /** How to find out whether `op` (a mutation without replay protection)
   * took effect after its answer was lost: its verification hook when it
   * can be called without the lost response, else a registered read of the
   * same resource. Null when neither exists. */
  #outcomeCheck(op: OperationDescriptor, args: Record<string, unknown>): OutcomeCheck | null {
    const sent = sentArguments(op, args);
    const hook = op.agent.verify;
    if (hook && typeof hook.operation === "string" && verifyCallable(hook)) {
      const scope = { args: withWireNames(op, args) };
      const call = `${hook.operation}${withArguments(evaluateExpr(hook.args ?? {}, scope))}`;
      // `expect` is what a successful call leaves behind; references to the
      // call's arguments are known, references to its response are not.
      const lost: string[] = [];
      const resolve = (node: unknown, depth = 0): unknown => {
        if (depth > 32) return null;
        if (typeof node === "string" && node.startsWith("$response")) {
          lost.push(node.slice("$response".length).replace(/^\./, "") || "body");
          return `<${node.slice(1)}>`;
        }
        if (typeof node === "string" && node.startsWith("$")) return resolveRef(node, scope) ?? `<${node.slice(1)}>`;
        if (Array.isArray(node)) return node.map((item) => resolve(item, depth + 1));
        if (isRecord(node)) return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, resolve(v, depth + 1)]));
        return node;
      };
      const expect = isRecord(hook.expect) ? (resolve(hook.expect) as Record<string, unknown>) : {};
      const fields = Object.keys(expect);
      let shows: string;
      if (fields.length === 0) shows = `whether it shows ${changeOf(op)}`;
      else if (lost.length > 0) {
        shows = `whether ${fields.join(" and ")} holds what ${op.id} creates, matching the arguments you sent${sent} (its ${[...new Set(lost)].join(", ")} was in the lost response)`;
      } else shows = `whether ${describePredicate(expect)}`;
      return { call, shows };
    }
    const read = this.#resourceRead(op, args);
    return read ? { call: `${read.id}${withArguments(read.args)}`, shows: `whether it shows ${changeOf(op)}` } : null;
  }

  /** A registered read of the resource `op` changes: a `GET` whose path is
   * the longest prefix of `op`'s path (`/v1/items/{id}/cancel` →
   * `/v1/items/{id}`, then `/v1/items`), never the API root, whose required
   * parameters are all path parameters `op` was called with. Candidates on
   * one path are taken in id order. rpc methods have no resource paths. */
  #resourceRead(op: OperationDescriptor, args: Record<string, unknown>): { id: string; args: Record<string, unknown> } | null {
    if (op.rpc) return null;
    const known = new Map<string, unknown>();
    for (const p of op.params) if (p.in === "path" && args[p.name] !== undefined && args[p.name] !== null) known.set(p.wire, args[p.name]);
    const segments = op.path.split("/");
    const root = (s: string): boolean => s === "" || s === "api" || /^v\d+(?:\.\d+)*$/i.test(s);
    const reads = [...this.#registry.values()]
      .filter((r) => r !== op && r.method === "GET" && r.agent?.safety === "read_only" && !r.rpc && Array.isArray(r.params))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (let end = segments.length; end > 0; end -= 1) {
      const prefix = segments.slice(0, end);
      if (prefix.every(root)) break;
      const path = prefix.join("/");
      for (const read of reads) {
        if (read.path !== path) continue;
        const required = argParams(read).filter((p) => p.required);
        if (!required.every((p) => p.in === "path" && known.has(p.wire))) continue;
        const readArgs: Record<string, unknown> = Object.create(null);
        for (const p of argParams(read)) if (p.in === "path" && known.has(p.wire)) readArgs[p.wire] = known.get(p.wire);
        return { id: read.id, args: readArgs };
      }
    }
    return null;
  }

  /** The URL a read's redirect points to, when it stays on the request's
   * origin (scheme, host and port), with the auth query re-applied; null
   * for any other origin, which is reported instead of followed. */
  #redirectTarget(prepared: Prepared, from: string, location: string | undefined): { url: string; display: string } | null {
    if (typeof location !== "string" || location === "") return null;
    let target: URL;
    let origin: string;
    try {
      origin = new URL(from).origin;
      target = new URL(location, from);
    } catch {
      return null;
    }
    if (target.origin !== origin || target.username !== "" || target.password !== "") return null;
    for (const q of prepared.authQuery) if (!target.searchParams.has(q.name)) target.searchParams.set(q.name, q.value);
    const shown = new URL(target.toString());
    for (const name of prepared.hiddenQuery) if (shown.searchParams.has(name)) shown.searchParams.set(name, REDACTED);
    return { url: target.toString(), display: shown.toString() };
  }

  /** Run `onRequest` with redacted headers; headers a middleware adds or
   * changes (other than redacted ones) are applied to the real request. */
  async #beforeRequest(ctx: RequestContext, prepared: Prepared): Promise<Record<string, string>> {
    const real = prepared.headers.toRecord(false);
    const middleware = this.#middleware();
    // Nothing observes the context, so nothing can have changed its headers.
    if (middleware.length === 0) return real;
    const shown = { ...ctx.headers };
    for (const m of middleware) {
      try {
        await m.onRequest?.(ctx);
      } catch {
        // Observers never change the call.
      }
    }
    if (!isRecord(ctx.headers)) return real;
    let lower: Map<string, string> | undefined;
    for (const [name, value] of Object.entries(ctx.headers)) {
      if (typeof value !== "string" || value === REDACTED || shown[name] === value) continue;
      if (!validHeaderName(name) || !validHeaderValue(value)) continue;
      // Observers usually leave headers unchanged; index only when applying an edit.
      lower ??= new Map(Object.keys(real).map((k) => [k.toLowerCase(), k]));
      const existing = lower.get(name.toLowerCase());
      if (existing !== undefined && prepared.headers.isSecret(existing)) continue;
      if (existing !== undefined) delete real[existing];
      real[name] = value;
    }
    return real;
  }

  async #afterResponse(ctx: RequestContext, prepared: Prepared, response: Response, status: number, body: Uint8Array | null, headers: Record<string, string>): Promise<void> {
    const middleware = this.#middleware().filter((m) => typeof m.onResponse === "function");
    if (middleware.length === 0) return;
    let copy: Response;
    try {
      let payload: BodyInit | null = null;
      if (body !== null && body.byteLength > 0 && ![101, 204, 205, 304].includes(status)) {
        const decoded = decodeBody(body, headers, null);
        const fields = Array.isArray(prepared.op.agent.sensitiveResponseFields) ? prepared.op.agent.sensitiveResponseFields : [];
        if (decoded.json) payload = scrubText(JSON.stringify(redactPaths(decoded.value, fields)), prepared.secrets);
        else if (decoded.jsonl && Array.isArray(decoded.value)) payload = scrubText(`${decoded.value.map((line) => JSON.stringify(redactPaths(line, fields))).join("\n")}\n`, prepared.secrets);
        else if (typeof decoded.value === "string") payload = scrubText(decoded.value, prepared.secrets);
        else payload = body.slice() as Uint8Array<ArrayBuffer>;
      }
      copy = new Response(payload, { status: status >= 200 && status <= 599 ? status : 200, statusText: response.statusText, headers });
    } catch {
      return;
    }
    for (const m of middleware) {
      try {
        await m.onResponse?.(ctx, copy.clone());
      } catch {
        // Observers never change the call.
      }
    }
  }

  async #classify<T>(callCtx: CallContext, prepared: Prepared, outcome: AttemptOutcome, ctx: RequestContext, timeoutMs: number, unreplayed = false): Promise<Result<T>> {
    const { op } = prepared;
    const mutation = isMutation(op);
    const attempts = callCtx.attempts;
    switch (outcome.kind) {
      case "not_sent":
        return fail(
          diagnostic(op.id, "TRANSPORT_FAILED", {
            remediation: `The request could not be delivered (${outcome.detail}), so the server did not receive it. Check baseUrl and network access, then call again.`,
            trace: { attempts },
          }),
        );
      case "lost":
        return fail(
          mutation
            ? outcomeUnknown(callCtx, `The connection failed before a response arrived (${outcome.detail}).`)
            : diagnostic(op.id, "TRANSPORT_FAILED", {
                remediation: `The connection failed before a response arrived (${outcome.detail}). This read has no side effects; call again.`,
                trace: { attempts },
              }),
        );
      case "timeout":
        if (outcome.deadline === true) {
          return fail(
            mutation
              ? outcomeUnknown(callCtx, "The operation deadline expired before a response arrived.")
              : diagnostic(op.id, "UPSTREAM_UNAVAILABLE", {
                  code: "DEADLINE_EXCEEDED",
                  retryable: "never",
                  remediation: "The operation deadline expired before a response arrived. This read has no side effects; call again with a larger deadlineMs.",
                  trace: { attempts },
                }),
          );
        }
        return fail(
          mutation
            ? outcomeUnknown(callCtx, `No response arrived within ${timeoutMs} ms.`)
            : diagnostic(op.id, "UPSTREAM_UNAVAILABLE", {
                remediation: `No response arrived within ${timeoutMs} ms. This read has no side effects; call again later or with a larger timeoutMs.`,
                trace: { attempts },
              }),
        );
      case "aborted":
        return fail(
          mutation && outcome.sent
            ? outcomeUnknown(callCtx, "The caller's AbortSignal cancelled the call after it was sent.")
            : diagnostic(op.id, "TRANSPORT_FAILED", {
                retryable: "never",
                remediation: `The caller's AbortSignal cancelled the call${outcome.sent ? "" : " before it was sent"}.`,
                trace: { attempts },
              }),
        );
      case "response":
        break;
    }
    const { status, headers } = outcome;
    await this.#afterResponse(ctx, prepared, outcome.response, status, outcome.body, headers);
    const requestId = requestIdOf(headers);
    const retryAfter = parseRetryAfter(headers["retry-after"], this.#now());
    const declared = matchResponse(op.responses, status);
    // A status the descriptor declares (exactly or by class) is classified as declared. With
    // redirects disabled, a 3xx it does not declare is a refused redirect, never a success.
    const refusedRedirect = this.#redirectsDisabled && status >= 300 && status <= 399 && (declared === undefined || declared.status === "default");
    const success = !refusedRedirect && ((status >= 200 && status <= 299) || (declared?.kind === "success" && status >= 100 && status <= 399));
    const hint = op.agent.verify ? `Call ${op.agent.verify.operation} to read the current state.` : null;

    if (success && outcome.stream !== undefined) {
      return { ok: true, value: outcome.stream as T, meta: { status, headers, requestId, attempts } };
    }
    if (outcome.bodyFailure === "oversized") {
      return fail(diagnostic(op.id, "UNEXPECTED_RESPONSE", {
        code: "RESPONSE_TOO_LARGE", http_status: status, request_id: requestId,
        retryable: "never", next_action: hint, trace: { attempts },
        remediation: `Response exceeded maxResponseBytes and was abandoned. ${mutation ? "The call may have taken effect; inspect API state before retrying." : "The read is incomplete."}`,
      }));
    }
    if (success && outcome.body === null) {
      if (!mutation) {
        return fail(
          diagnostic(op.id, outcome.bodyFailure === "aborted" ? "TRANSPORT_FAILED" : "UPSTREAM_UNAVAILABLE", {
            http_status: status,
            request_id: requestId,
            retryable: outcome.bodyFailure === "aborted" ? "never" : "after_delay",
            remediation: `The response body was cut off (${outcome.bodyFailure ?? "broken"}). This read has no side effects; call again.`,
            trace: { attempts },
          }),
        );
      }
      return fail(
        diagnostic(op.id, "UNEXPECTED_RESPONSE", {
          http_status: status,
          request_id: requestId,
          retryable: "never",
          remediation: `The server accepted ${op.id} (HTTP ${status}) but the response body was cut off (${outcome.bodyFailure ?? "broken"}). The call took effect; do not repeat it.`,
          next_action: hint,
          trace: { attempts },
        }),
      );
    }
    const bytes = outcome.body ?? new Uint8Array(0);
    if (!success) {
      const isRedirect = status === 0 || (status >= 300 && status <= 399) || outcome.response.type === "opaqueredirect";
      if (isRedirect) {
        const to = headers.location ? ` to ${headers.location.slice(0, 200)}` : "";
        return fail(
          diagnostic(op.id, "UNEXPECTED_RESPONSE", {
            http_status: status || null,
            request_id: requestId,
            remediation: mutation
              ? `The server answered with a redirect${to}. Redirects are never followed on mutations; check baseUrl (scheme, host, trailing slash). Whether the call took effect is unknown only if the server applied it before redirecting.`
              : this.#redirectsDisabled
                ? `The server answered with a redirect${to}. Redirects are disabled; check redirects and baseUrl.`
                : unreplayed
                  ? `The server answered with a redirect${to} that would need the upload body sent again. The body is one-shot and was already read, so it cannot be re-sent and the redirect was not followed; pass UploadSource.recreatable(...) so it can be read again, or call the redirect target directly.`
                  : `The server answered with a redirect${to} that leaves the API's origin (or too many redirects). It is not followed, so credentials never leave the API's host; check baseUrl.`,
            next_action: mutation ? hint : null,
            trace: { attempts },
          }),
        );
      }
      const decoded = decodeBody(bytes, headers, declared?.mediaType ?? null);
      return fail(classifyError(callCtx, status, headers, decoded, retryAfter));
    }

    const decoded = decodeBody(bytes, headers, declared?.mediaType ?? null);
    const mode = this.options.validateResponses === "off" || this.options.validateResponses === "strict" ? this.options.validateResponses : "warn";
    const sensitive = Array.isArray(op.agent.sensitiveResponseFields) ? op.agent.sensitiveResponseFields : [];
    const afterEffect = mutation ? " The call took effect; do not repeat it." : "";
    let problem: Diagnostic | null = null;
    if (decoded.invalidJson) {
      problem = diagnostic(op.id, "UNEXPECTED_RESPONSE", {
        http_status: status,
        request_id: requestId,
        failed_parameter: "response",
        expected: decoded.jsonl ? "a JSON Lines body" : "a JSON body",
        remediation: decoded.jsonl
          ? `The success response announced JSON Lines but line ${decoded.badLine ?? 1} did not parse.${afterEffect}`
          : `The success response announced JSON but did not parse.${afterEffect}`,
        trace: { attempts },
      });
    } else if (mode !== "off" && isSchema(op.response) && !decoded.empty) {
      let parsed: ReturnType<SchemaLike["safeParse"]>;
      try {
        parsed = op.response.safeParse(decoded.value);
      } catch (error) {
        parsed = { success: false, error: { issues: [{ path: [], message: `the response schema failed (${describeError(error)})` }] } };
      }
      this.#reportUnchecked(op, parsed.notes, "UNEXPECTED_RESPONSE", (path) => `response${path.map((s) => (typeof s === "number" || /^\d+$/.test(s) ? `[${s}]` : `.${s}`)).join("")}`, prepared.secrets);
      if (!parsed.success) {
        const issues = isRecord(parsed.error) && Array.isArray(parsed.error.issues) ? parsed.error.issues : [];
        const issue = issues[0];
        const path = issue && Array.isArray(issue.path) ? issue.path.map(String) : [];
        const message = issue && typeof issue.message === "string" ? issue.message : "a valid response";
        const pathText = path.map((s) => (/^\d+$/.test(s) ? `[${s}]` : `.${s}`)).join("");
        const kept = mutation && mode === "strict" ? " The decoded body is in the result's partial; store any value shown only once from it before anything else." : "";
        problem = diagnostic(op.id, "UNEXPECTED_RESPONSE", {
          http_status: status,
          request_id: requestId,
          failed_parameter: `response${pathText}`,
          received_value: envelopeValue(getPath(redactPaths(decoded.value, sensitive), path), path.some(looksSensitive)),
          expected: message,
          remediation: `The success response does not match the API description at response${pathText} (${message}).${afterEffect}${kept}`,
          trace: { attempts },
        });
      }
    }
    if (problem) {
      const scrubbed = scrubDiagnostic(problem, prepared.secrets);
      // The effect of a mutation happened: its body is never dropped, since
      // it can hold the only copy of a value (a one-time signing secret).
      if (mode === "strict") return mutation && !decoded.invalidJson ? { ok: false, error: scrubbed, partial: decoded.value } : fail(scrubbed);
      this.#emit(scrubbed);
    }
    const meta: ResponseMeta = { status, headers, requestId, attempts };
    return { ok: true, value: decoded.value as T, meta };
  }

  // -------------------------------------------------------------- preview

  async #preview(op: OperationDescriptor, args: Record<string, unknown>, opts: CallOptions): Promise<Result<PreviewResult>> {
    args = argumentSnapshot(args) as Record<string, unknown>;
    const prepared = await this.#prepare(op, args, opts, "preview", null);
    if (!prepared.ok) return prepared;
    const p = prepared.value;
    const effects: string[] = [];
    const confirmation = op.agent.confirmation;
    if (confirmation && typeof confirmation.message === "string" && confirmation.message !== "") effects.push(interpolate(confirmation.message, args, op));
    if (typeof op.agent.remediationNote === "string" && op.agent.remediationNote !== "") effects.push(op.agent.remediationNote);
    if (confirmation && Array.isArray(confirmation.summaryFields) && confirmation.summaryFields.length > 0) {
      const fields = confirmation.summaryFields.filter((f) => typeof f === "string").map((f) => `${f}={${f}}`);
      effects.push(interpolate(`Arguments: ${fields.join(", ")}.`, args, op));
    }
    if (typeof op.summary === "string" && op.summary !== "") effects.push(op.summary);
    const readOnly = op.agent.safety === "read_only";
    const token = readOnly ? null : await issueToken(this.#confirmationKey, op.id, args, this.#now());
    const request: RenderedRequest = { method: p.method, url: p.displayUrl, headers: p.headers.toRecord(true), body: p.displayBody };
    const result: PreviewResult = {
      operation: op.id,
      safety: op.agent.safety,
      request,
      effects,
      confirmation_token: token,
      expires_in_ms: token === null ? null : CONFIRMATION_TTL_MS,
    };
    const meta: ResponseMeta = { status: 0, headers: {}, requestId: null, attempts: 0 };
    const mode = op.agent.preview;
    if (mode.mode === "header") {
      const dry = await this.#prepare(op, args, opts, "server_preview", null);
      if (!dry.ok) return dry;
      const answer = await this.#send<unknown>(dry.value, opts);
      if (!answer.ok) return answer;
      return { ok: true, value: { ...result, server_preview: redactPaths(answer.value, op.agent.sensitiveResponseFields ?? []) }, meta: answer.meta };
    }
    if (mode.mode === "endpoint") {
      const target = this.#registry.get(mode.operation);
      if (!target) {
        return fail(
          diagnostic(op.id, "VALIDATION_FAILED", {
            failed_parameter: "operation",
            expected: `the preview operation ${mode.operation} registered with the client`,
            remediation: `Register ${mode.operation} (ClientCore.register or ClientOptions.operations) so preview() can call it; nothing was sent.`,
          }),
        );
      }
      const { confirm: _confirm, verify: _verify, ...rest } = opts;
      const answer = await this.#call<unknown>(target, args, rest, null);
      if (!answer.ok) return answer;
      return { ok: true, value: { ...result, server_preview: answer.value }, meta: answer.meta };
    }
    return { ok: true, value: result, meta };
  }

  // ----------------------------------------------------- pages and polling

  #argName(op: OperationDescriptor, key: string): string {
    const params = Array.isArray(op.params) ? op.params : [];
    return (params.find((p) => p.name === key) ?? params.find((p) => p.wire === key))?.name ?? key;
  }

  async *#pages<T>(op: OperationDescriptor, args: Record<string, unknown>, opts: CallOptions, ctl?: PageControl): AsyncGenerator<Result<Page<T>>> {
    const pagination = isRecord(op) && isRecord(op.pagination) ? op.pagination : null;
    let current: Record<string, unknown> = isRecord(args) ? { ...args } : args;
    let override: string | null = null;
    const seen = new Set<string>();
    if (ctl?.start !== undefined && pagination && isRecord(current)) {
      if (pagination.style === "link_header") {
        override = String(ctl.start);
        seen.add(override);
      } else {
        const param = pagination.style === "cursor" ? pagination.requestParam : pagination.style === "offset" ? pagination.offsetParam : pagination.pageParam;
        current = { ...current, [this.#argName(op, param)]: ctl.start };
      }
    }
    const requestUrls = pagination?.style === "link_header" ? new Set<string>() : undefined;
    const maxPages = typeof opts.maxPages === "number" && Number.isSafeInteger(opts.maxPages) && opts.maxPages > 0 ? opts.maxPages : undefined;
    let count = 0;
    if (pagination?.style === "cursor") {
      const initial = current[this.#argName(op, pagination.requestParam)];
      if (initial !== undefined && initial !== null && initial !== "") seen.add(canonicalJson(initial));
    }
    for (;;) {
      const result = await this.#call<unknown>(op, current, opts, override, requestUrls);
      if (!result.ok) {
        yield result;
        return;
      }
      const effectiveUrl = pageRequestUrls.get(result.meta);
      if (requestUrls && effectiveUrl) requestUrls.add(effectiveUrl);
      const body = result.value;
      const itemsField = pagination ? pagination.itemsField : "";
      const found = itemsField ? getPath(body, itemsField) : body;
      const items = (Array.isArray(found) ? found : []) as T[];
      let next: unknown = null;
      if (pagination) {
        switch (pagination.style) {
          case "cursor": {
            let cursor: unknown = pagination.responseField ? getPath(body, pagination.responseField) : undefined;
            if ((cursor === undefined || cursor === null || cursor === "") && pagination.cursorItemField && items.length > 0) {
              cursor = getPath(items[items.length - 1], pagination.cursorItemField);
            }
            const more = pagination.hasMoreField ? getPath(body, pagination.hasMoreField) : undefined;
            next = more === false || cursor === undefined || cursor === null || cursor === "" ? null : cursor;
            if (next !== null) {
              current = { ...current, [this.#argName(op, pagination.requestParam)]: next };
            }
            break;
          }
          case "offset": {
            const offsetKey = this.#argName(op, pagination.offsetParam);
            const limit = current[this.#argName(op, pagination.limitParam)];
            const offset = bounded(current[offsetKey], 0, 0);
            const short = typeof limit === "number" && items.length < limit;
            next = items.length === 0 || short ? null : offset + items.length;
            if (next !== null) current = { ...current, [offsetKey]: next };
            break;
          }
          case "page": {
            const pageKey = this.#argName(op, pagination.pageParam);
            const size = current[this.#argName(op, pagination.sizeParam)];
            const page = bounded(current[pageKey], 1, 0);
            const short = typeof size === "number" && items.length < size;
            next = items.length === 0 || short ? null : page + 1;
            if (next !== null) current = { ...current, [pageKey]: next };
            break;
          }
          case "link_header": {
            const link = nextLink(result.meta.headers.link);
            if (link !== null) {
              const base = pageRequestUrls.get(result.meta) ?? override ?? "";
              seen.add(new URL(base).toString());
              let resolved: URL;
              try {
                resolved = new URL(link, base);
              } catch {
                resolved = new URL("invalid:");
              }
              const origin = (() => {
                try {
                  return new URL(base).origin;
                } catch {
                  return null;
                }
              })();
              if (resolved.origin !== origin || origin === null) {
                if (ctl) ctl.last = { next: null, stop: "origin" };
                yield { ok: true, value: { items, body, next: null }, meta: result.meta };
                yield fail(
                  diagnostic(op.id, "UNEXPECTED_RESPONSE", {
                    http_status: result.meta.status,
                    request_id: result.meta.requestId,
                    remediation: "The next-page Link header points to another origin; it is not followed so credentials never leave the API's host. Stop paginating here.",
                    trace: { attempts: result.meta.attempts },
                  }),
                );
                return;
              }
              resolved.hash = "";
              next = resolved.toString();
              override = next as string;
            }
            break;
          }
        }
      }
      count += 1;
      let stop: string | null = null;
      let stopKind: PageStop = null;
      if (next !== null) {
        const key = pagination?.style === "link_header" ? String(next) : canonicalJson(next);
        if (seen.has(key)) {
          stop = "Pagination detected a repeated cursor or page URL. Fix the server's next-page value before continuing.";
          stopKind = "cycle";
        } else if (maxPages !== undefined && count >= maxPages) {
          stop = "Pagination reached maxPages before another request. Increase maxPages to continue.";
          stopKind = "max";
        } else seen.add(key);
      }
      if (ctl) ctl.last = { next, stop: stopKind };
      yield { ok: true, value: { items, body, next: stop ? null : next }, meta: result.meta };
      if (stop) {
        yield fail(diagnostic(op.id, "UNEXPECTED_RESPONSE", { http_status: result.meta.status, request_id: result.meta.requestId, remediation: stop, trace: { attempts: result.meta.attempts } }));
        return;
      }
      if (next === null) return;
    }
  }

  async *#exportPages<T>(op: OperationDescriptor, args: Record<string, unknown>, cp: CheckpointOptions, opts: CallOptions): AsyncGenerator<Result<CheckpointPage<T>>> {
    const id = safeId(op);
    const refuse = (expected: string, remediation: string, parameter = "checkpoint"): Result<never> =>
      fail(diagnostic(id, "VALIDATION_FAILED", { failed_parameter: parameter, expected, retryable: "never", remediation }));
    const pagination = isRecord(op) && isRecord(op.pagination) ? op.pagination : null;
    if (!pagination || !["cursor", "offset", "page", "link_header"].includes(pagination.style)) {
      yield refuse("an operation with a pagination contract", "This operation declares no pagination contract, so it cannot be resumed from a checkpoint; call it directly. Nothing was sent.", "operation");
      return;
    }
    if (!(isRecord(op.agent) && op.agent.safety === "read_only")) {
      yield refuse("a read-only operation", "Checkpointed exports run read-only operations only; nothing was sent.", "operation");
      return;
    }
    const key = isRecord(cp) && cp.key instanceof Uint8Array ? cp.key : null;
    if (key === null || key.byteLength < 32) {
      yield refuse("a key of at least 32 bytes", "Pass checkpoint.key, a secret of at least 32 bytes kept stable across restarts. Nothing was sent.", "checkpoint.key");
      return;
    }
    const scope = cp.scope ?? "";
    if (typeof scope !== "string") {
      yield refuse("a string", "checkpoint.scope names the account or principal the export reads for. Nothing was sent.", "checkpoint.scope");
      return;
    }
    if (!isRecord(args)) {
      yield refuse("an object of named arguments", "Pass the operation's arguments as an object. Nothing was sent.", "args");
      return;
    }
    const style = pagination.style;
    const param = style === "cursor" ? pagination.requestParam : style === "offset" ? pagination.offsetParam : style === "page" ? pagination.pageParam : "";
    const rest: Record<string, unknown> = { ...args };
    if (param !== "") delete rest[this.#argName(op, param)];
    let base: unknown = this.options.baseUrl;
    if (typeof base !== "string") base = Array.isArray(this.api.servers) ? this.api.servers.find((s) => typeof s === "string") : undefined;
    const binding = await checkpointBinding(key, {
      api: typeof this.api.name === "string" ? this.api.name : "",
      operation: op.id,
      method: op.method,
      path: op.path,
      style,
      position: param,
      base: typeof base === "string" ? base : "",
      tenant: this.options.tenant ?? "",
      scope,
      args: rest,
    });
    let pages = 0;
    let start: unknown = undefined;
    if (cp.resume !== undefined) {
      const restart = "Restart the export from the first page only if that is intended: omit checkpoint.resume. Nothing was sent.";
      const saved = await openCheckpoint(key, cp.resume);
      if (saved === null) {
        yield refuse("a checkpoint token sealed under checkpoint.key", `The checkpoint is malformed, altered or sealed under another key. ${restart}`);
        return;
      }
      if (saved.operation !== op.id || saved.style !== style) {
        yield refuse(`a checkpoint of ${op.id} (${style})`, `The checkpoint belongs to ${saved.operation} (${saved.style}), not this operation and pagination contract. ${restart}`);
        return;
      }
      if (!timingSafeEqual(saved.binding, binding)) {
        yield refuse("a checkpoint of this traversal", `The checkpoint was issued for other arguments (filters, order, page size), base URL, tenant, scope or API. Resume with the original ones, or: ${restart}`);
        return;
      }
      const maxAge = cp.maxAgeMs;
      if (maxAge !== undefined && (typeof maxAge !== "number" || !(maxAge >= 0))) {
        yield refuse("a non-negative number of milliseconds", "checkpoint.maxAgeMs must be a non-negative number. Nothing was sent.", "checkpoint.maxAgeMs");
        return;
      }
      if (maxAge !== undefined && this.#now() - saved.issued > maxAge) {
        yield refuse(`a checkpoint issued within ${maxAge} ms`, `The checkpoint is older than checkpoint.maxAgeMs, so the provider's cursor may have expired. ${restart}`);
        return;
      }
      if (saved.state === "complete") return;
      if (saved.state === "stopped") {
        yield refuse("a resumable checkpoint", `The export stopped on a server fault (a repeated cursor or a cross-origin next-page link) that resuming would repeat. ${restart}`);
        return;
      }
      const next = saved.next;
      const valid =
        style === "link_header"
          ? typeof next === "string" && typeof base === "string" && originOf(next) !== null && originOf(next) === originOf(base)
          : style === "cursor"
            ? next !== null && next !== undefined && next !== ""
            : Number.isSafeInteger(next) && (next as number) >= 0;
      if (!valid) {
        yield refuse("a resumable checkpoint", `The checkpoint's saved position cannot be resumed against this base URL. ${restart}`);
        return;
      }
      pages = saved.pages;
      start = next;
    }
    const ctl: PageControl = { start };
    let resuming = start !== undefined;
    for await (const item of this.#pages<T>(op, args, opts, ctl)) {
      if (!item.ok) {
        if (resuming && [400, 404, 410, 422].includes(item.error.http_status ?? 0)) {
          item.error = {
            ...item.error,
            remediation: `${item.error.remediation} This request resumed from a saved checkpoint: if the provider's cursor or page position expired, restart the export from the first page (omit checkpoint.resume) and let the sink deduplicate.`,
          };
        }
        yield item;
        return;
      }
      resuming = false;
      const last = ctl.last ?? { next: null, stop: null };
      pages = Math.min(pages + 1, Number.MAX_SAFE_INTEGER);
      const state = last.stop === "cycle" || last.stop === "origin" ? "stopped" : last.next === null ? "complete" : "partial";
      const token = await sealCheckpoint(key, { v: 1, operation: op.id, style, binding, state, next: state === "partial" ? last.next : null, pages, issued: Math.max(0, Math.trunc(this.#now())) });
      yield { ...item, value: { ...item.value, checkpoint: token, complete: state === "complete" } };
    }
  }

  /** The headers of a stream call: the call's headers, with any casing of
   * `Accept` (the call's, else the client's) merged into one `Accept` that
   * lists `text/event-stream` (see {@link mergeAccept}). */
  #streamHeaders(callHeaders: unknown): Record<string, string> {
    const out: Record<string, string> = {};
    let accept: string | undefined;
    for (const [headers, own] of [[this.options.headers, false], [callHeaders, true]] as const) {
      if (!isRecord(headers)) continue;
      for (const [name, value] of Object.entries(headers)) {
        if (typeof value !== "string") continue;
        if (name.toLowerCase() === "accept") accept = value;
        else if (own) out[name] = value;
      }
    }
    out.Accept = mergeAccept(accept ?? "");
    return out;
  }

  async *#stream<T>(op: OperationDescriptor, rawArgs: Record<string, unknown>, opts: CallOptions): AsyncGenerator<StreamItem<T>> {
    const spec: StreamDescriptor | null = isRecord(op) && isRecord(op.stream) ? op.stream : null;
    if (spec === null) {
      yield fail(
        diagnostic(safeId(op), "VALIDATION_FAILED", {
          failed_parameter: "operation",
          expected: "an operation with an event stream",
          remediation: `${safeId(op)} has no event stream (its success response is not text/event-stream); use call() instead. Nothing was sent.`,
        }),
      );
      return;
    }
    const streamOpts: CallOptions = { ...opts, headers: this.#streamHeaders(opts.headers) };
    const prepared = await this.#prepare(op, withStreamFlag(op, spec, rawArgs), streamOpts, "call", null);
    if (!prepared.ok) {
      yield fail(prepared.error);
      return;
    }
    const prep = prepared.value;
    const idleSetting = bounded(this.options.idleTimeoutMs, 0, 0);
    const idleMs = idleSetting > 0 ? idleSetting : undefined;
    const sent = await this.#send<unknown>(prep, streamOpts, true, idleMs);
    if (!sent.ok) {
      yield fail(sent.error);
      return;
    }
    let { meta } = sent;
    const mutation = isMutation(op);
    const afterEffect = mutation ? " The call took effect; do not repeat it." : "";
    if (!(sent.value instanceof StreamBody)) {
      yield fail(notAStream(op, meta, afterEffect));
      return;
    }
    let body = sent.value;
    const timeoutMs = this.#timeout(streamOpts);
    const mode = this.options.validateResponses === "off" || this.options.validateResponses === "strict" ? this.options.validateResponses : "warn";
    const sensitive = Array.isArray(op.agent.sensitiveResponseFields) ? op.agent.sensitiveResponseFields : [];
    const maxEventBytes = Math.floor(bounded(this.options.maxEventBytes, DEFAULT_MAX_EVENT_BYTES, 1));
    const maxReconnects = Math.floor(bounded(this.options.maxReconnects, DEFAULT_MAX_RECONNECTS, 0, 1000));
    const reconnectCapMs = bounded(this.options.reconnectMaxMs, DEFAULT_RECONNECT_MAX_MS, 0);
    // Only a call that is safe to repeat is reconnected: a read, or a
    // mutation whose repeat is a replay (the reconnect reuses the request,
    // idempotency key included).
    const repeatable = maxReconnects > 0 && (!mutation || hasReplayProtection(op, prep.key));
    let parser = new SseParser(maxEventBytes);
    let decoder = new TextDecoder("utf-8");
    let count = 0;
    let reconnects = 0;
    let lastId: string | null = null;
    let lastRetry: number | null = null;
    // Ids delivered so far, to skip the replay of a server that ignores Last-Event-ID.
    const delivered = new Set<string>();
    let replaying = false;
    const interrupted = (kind: "timeout" | "aborted" | "lost" | "idle"): Failure => {
      const callCtx: CallContext = {
        api: this.api,
        op,
        key: prep.key,
        keyHeader: prep.keyHeader,
        attempts: meta.attempts,
        check: mutation && !hasReplayProtection(op, prep.key) ? this.#outcomeCheck(op, prep.args) : null,
      };
      const after = `after ${count} ${count === 1 ? "event" : "events"}`;
      const trace = { attempts: meta.attempts };
      const common = { http_status: meta.status, request_id: meta.requestId, trace };
      const retried = reconnects > 0 ? ` (${reconnects} ${reconnects === 1 ? "reconnect" : "reconnects"} made)` : "";
      let error: Diagnostic;
      if (kind === "timeout" || kind === "idle") {
        const code = kind === "idle" ? "STREAM_IDLE" : null;
        const silence = kind === "idle" ? `No bytes arrived within ${idleMs} ms ${after}${retried}` : `No event arrived within ${timeoutMs} ms ${after}`;
        error = mutation
          ? outcomeUnknown(callCtx, `${silence}; the stream was abandoned.`, { ...common, code })
          : diagnostic(op.id, "UPSTREAM_UNAVAILABLE", {
              ...common,
              code,
              remediation: `${silence}; the stream was abandoned. This read has no side effects; call again later or with a larger ${kind === "idle" ? "idleTimeoutMs" : "timeoutMs"}.`,
            });
      } else if (kind === "aborted") {
        error =
          mutation
            ? outcomeUnknown(callCtx, `The caller's AbortSignal cancelled the stream ${after}.`, common)
            : diagnostic(op.id, "TRANSPORT_FAILED", { ...common, retryable: "never", remediation: `The caller's AbortSignal cancelled the stream ${after}.` });
      } else {
        error = mutation
          ? outcomeUnknown(callCtx, `The event stream was cut off ${after}${retried}: the connection failed before it ended.`, common)
          : diagnostic(op.id, "TRANSPORT_FAILED", {
              ...common,
              remediation: `The event stream was cut off ${after}${retried}: the connection failed before it ended. This read has no side effects; call again.`,
            });
      }
      return fail(scrubDiagnostic(error, prep.secrets));
    };
    const accept = (event: { event: string; data: string; id: string | null; retry: number | null }): StreamItem<T> | "done" | "skip" => {
      if (spec.done !== undefined && event.data === spec.done) return "done";
      const eventId = event.id ?? lastId;
      if (replaying) {
        if (event.id !== null && delivered.has(event.id)) return "skip";
        replaying = false;
      }
      const index = count;
      const failure = (fields: Partial<Diagnostic>): StreamItem<T> =>
        fail(
          scrubDiagnostic(
            diagnostic(op.id, "UNEXPECTED_RESPONSE", { http_status: meta.status, request_id: meta.requestId, retryable: "never", trace: { attempts: meta.attempts }, ...fields }),
            prep.secrets,
          ),
        );
      let value: unknown = event.data;
      if (spec.text !== true) {
        try {
          value = JSON.parse(event.data);
        } catch {
          return failure({
            failed_parameter: `events[${index}]`,
            received_value: envelopeValue(event.data, false),
            expected: "JSON in the data of every event",
            remediation: `Event ${index} of the stream (event "${event.event}") does not carry JSON in its data.${afterEffect} Events before it were delivered.`,
          });
        }
      }
      if (mode !== "off" && isSchema(spec.event)) {
        let parsed: ReturnType<SchemaLike["safeParse"]>;
        try {
          parsed = spec.event.safeParse(value);
        } catch (error) {
          parsed = { success: false, error: { issues: [{ path: [], message: `the event schema failed (${describeError(error)})` }] } };
        }
        this.#reportUnchecked(op, parsed.notes, "UNEXPECTED_RESPONSE", (path) => `events[${index}]${path.map((s) => (typeof s === "number" || /^\d+$/.test(s) ? `[${s}]` : `.${s}`)).join("")}`, prep.secrets);
        if (!parsed.success) {
          const issues = isRecord(parsed.error) && Array.isArray(parsed.error.issues) ? parsed.error.issues : [];
          const issue = issues[0];
          const path = issue && Array.isArray(issue.path) ? issue.path.map(String) : [];
          const message = issue && typeof issue.message === "string" ? issue.message : "a valid event";
          const pathText = path.map((s) => (/^\d+$/.test(s) ? `[${s}]` : `.${s}`)).join("");
          const problem = failure({
            failed_parameter: `events[${index}]${pathText}`,
            received_value: envelopeValue(getPath(redactPaths(value, sensitive), path), path.some(looksSensitive)),
            expected: message,
            remediation: `Event ${index} of the stream (event "${event.event}") does not match the API description at events[${index}]${pathText} (${message}).${afterEffect}`,
          });
          if (mode === "strict") return problem;
          if (!problem.ok) this.#emit(problem.error);
        }
      }
      count += 1;
      if (event.id !== null) delivered.add(event.id);
      lastId = eventId;
      lastRetry = event.retry ?? lastRetry;
      return { ok: true, value: value as T, event: event.event, id: eventId, retry: lastRetry, meta: { ...meta, reconnects } };
    };
    const oversize = (): StreamItem<T> =>
      fail(
        scrubDiagnostic(
          diagnostic(op.id, "UNEXPECTED_RESPONSE", {
            http_status: meta.status,
            request_id: meta.requestId,
            retryable: "never",
            trace: { attempts: meta.attempts },
            failed_parameter: `events[${count}]`,
            expected: `an event of at most ${maxEventBytes} bytes`,
            remediation: `Event ${count} of the stream is larger than the limit of ${maxEventBytes} bytes (ClientOptions.maxEventBytes); the stream was abandoned.${afterEffect} Events before it were delivered. Raise maxEventBytes if the server sends events this large on purpose.`,
          }),
          prep.secrets,
        ),
      );
    try {
      for (;;) {
        // Read one connection; `drop` says why it ended without finishing the stream.
        let drop: "lost" | "idle" | "early_end" | null = null;
        for (; drop === null; ) {
          const read = await body.read();
          if (read.kind === "aborted") {
            yield interrupted("aborted");
            return;
          }
          if (read.kind === "timeout" && idleMs === undefined) {
            yield interrupted("timeout");
            return;
          }
          const events: SseEvent[] = [];
          if (read.kind === "chunk") events.push(...parser.push(decoder.decode(read.bytes, { stream: true })));
          else if (read.kind === "end") events.push(...parser.push(decoder.decode()), ...parser.end());
          for (const event of events) {
            const item = accept(event);
            if (item === "done") return;
            if (item === "skip") continue;
            yield item;
            if (!item.ok) return;
          }
          if (parser.exceeded) {
            yield oversize();
            return;
          }
          if (read.kind === "end") {
            // A stream that names its terminal event has not finished without it.
            if (spec.done === undefined) return;
            drop = "early_end";
          } else if (read.kind === "lost") drop = "lost";
          else if (read.kind === "timeout") drop = "idle";
        }
        const resumeId = lastId;
        const resumable = repeatable && reconnects < maxReconnects && (count === 0 || (resumeId !== null && validHeaderValue(resumeId)));
        if (!resumable) {
          // Without reconnects a clean end stays a clean end; the failures
          // are reported.
          if (drop === "early_end" && reconnects === 0) return;
          yield interrupted(drop === "idle" ? "idle" : "lost");
          return;
        }
        body.close();
        reconnects += 1;
        const server = lastRetry ?? DEFAULT_RECONNECT_MS;
        const ceiling = Math.min(reconnectCapMs, server);
        const random = typeof this.options.random === "function" ? bounded(this.options.random(), 0.5, 0, 1) : Math.random();
        if (!(await sleep(ceiling - random * 0.25 * ceiling, opts.signal))) {
          yield interrupted("aborted");
          return;
        }
        if (resumeId !== null) prep.headers.set("Last-Event-ID", resumeId);
        // A reconnect that is never sent says nothing about the mutation: the server accepted it.
        const cut = interrupted(drop === "idle" ? "idle" : "lost");
        if (mutation) prep.unknown = cut;
        const again = await this.#send<unknown>(prep, streamOpts, true, idleMs);
        if (!again.ok) {
          yield again === cut && opts.signal?.aborted === true ? interrupted("aborted") : fail(again.error);
          return;
        }
        meta = again.meta;
        if (!(again.value instanceof StreamBody)) {
          yield fail(notAStream(op, meta, afterEffect));
          return;
        }
        body = again.value;
        parser = new SseParser(maxEventBytes);
        decoder = new TextDecoder("utf-8");
        replaying = true;
      }
    } finally {
      body.close();
    }
  }

  async #download(op: OperationDescriptor, args: Record<string, unknown>, opts: DownloadOptions): Promise<Result<Download>> {
    const maxBytes = opts.maxBytes === undefined || opts.maxBytes === null ? undefined : opts.maxBytes;
    if (maxBytes !== undefined && !(Number.isSafeInteger(maxBytes) && maxBytes >= 0)) {
      return fail(diagnostic(safeId(op), "VALIDATION_FAILED", {
        failed_parameter: "maxBytes",
        received_value: envelopeValue(maxBytes, false),
        expected: "a non-negative safe integer",
        remediation: "Pass maxBytes as a whole number of bytes, or leave it out for no limit. Nothing was sent.",
      }));
    }
    const prepared = await this.#prepare(op, args, opts, "call", null);
    if (!prepared.ok) return prepared;
    const prep = prepared.value;
    const idleSetting = bounded(this.options.idleTimeoutMs, 0, 0);
    const idleMs = idleSetting > 0 ? idleSetting : undefined;
    let sent = await this.#send<unknown>(prep, opts, "bytes", idleMs);
    if (!sent.ok && sent.error.http_status === 401 && prep.oauth !== null) {
      sent = await this.#retryRejected<unknown>(prep, sent, opts, "bytes", idleMs);
    }
    if (!sent.ok) return sent;
    const { meta } = sent;
    const mutation = isMutation(op);
    const timeoutMs = this.#timeout(opts);
    const hint = op.agent.verify ? `Call ${op.agent.verify.operation} to read the current state.` : null;
    const failure = (why: DownloadFailure, bytes: number, detail?: string): Diagnostic => {
      const after = `after ${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
      const code = why === "idle" ? "STREAM_IDLE" : why === "deadline" ? "DEADLINE_EXCEEDED" : why === "oversized" ? "RESPONSE_TOO_LARGE" : why === "sink" ? "SINK_FAILED" : why === "exists" ? "DESTINATION_EXISTS" : null;
      const cause =
        why === "idle" ? `No bytes arrived within ${idleMs ?? timeoutMs} ms ${after}; the download was abandoned.`
        : why === "deadline" ? `The operation deadline (deadlineMs) expired ${after}; the download was abandoned.`
        : why === "aborted" ? `The download was cancelled ${after}.`
        : why === "lost" ? `The connection failed ${after}, before the body ended.`
        : why === "truncated" ? `The body ended ${after}, short of its Content-Length of ${declaredLength(meta.headers["content-length"]) ?? 0}.`
        : why === "oversized" ? `The body is larger than the limit of ${maxBytes ?? 0} bytes (maxBytes); the download was abandoned ${after}.`
        : why === "exists" ? `The destination file exists and overwrite is off; nothing was written and the download was abandoned ${after}.`
        : `The sink failed (${detail ?? "error"}) ${after}; the download was abandoned.`;
      const common = { http_status: meta.status, request_id: meta.requestId, code, trace: { attempts: meta.attempts } };
      if (mutation) {
        return scrubDiagnostic(diagnostic(op.id, "UNEXPECTED_RESPONSE", {
          ...common,
          retryable: "never",
          next_action: hint,
          remediation: `The server accepted ${op.id} (HTTP ${meta.status}). ${cause} The call took effect; do not repeat it.`,
        }), prep.secrets);
      }
      const local = why === "aborted" || why === "sink" || why === "oversized" || why === "deadline" || why === "exists";
      const category = why === "idle" || why === "deadline" ? "UPSTREAM_UNAVAILABLE" : why === "oversized" ? "UNEXPECTED_RESPONSE" : why === "exists" ? "VALIDATION_FAILED" : "TRANSPORT_FAILED";
      const again =
        why === "idle" ? `call again later or with a larger ${idleMs === undefined ? "timeoutMs" : "idleTimeoutMs"}`
        : why === "deadline" ? "call again with a larger deadlineMs"
        : why === "oversized" ? "raise maxBytes if a body this large is expected"
        : why === "exists" ? "pass overwrite: true to replace the file, or choose another path, and call again"
        : "call again";
      return scrubDiagnostic(diagnostic(op.id, category, {
        ...common,
        ...(local ? { retryable: "never" as const } : {}),
        remediation: `${cause} This read has no side effects; ${again}.`,
      }), prep.secrets);
    };
    const body = sent.value instanceof StreamBody ? sent.value : null;
    const download = new Download(body, meta, maxBytes, typeof opts.onProgress === "function" ? opts.onProgress : undefined, failure);
    if (maxBytes !== undefined && download.contentLength !== null && download.contentLength > maxBytes) {
      download.close();
      return fail(failure("oversized", 0));
    }
    return { ok: true, value: download, meta };
  }

  async #poll<T>(
    op: OperationDescriptor,
    args: Record<string, unknown>,
    until: Predicate,
    intervalMs: number,
    budgetMs: number,
    opts: CallOptions,
  ): Promise<Result<T> & { timedOut?: boolean }> {
    const interval = bounded(intervalMs, DEFAULT_POLL_INTERVAL_MS, 0);
    const budget = bounded(budgetMs, 0, 0);
    const started = performance.now();
    const controller = new AbortController();
    let interrupt: (() => void) | undefined;
    const abort = () => { controller.abort(); interrupt?.(); };
    opts.signal?.addEventListener("abort", abort, { once: true });
    if (opts.signal?.aborted) abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<Result<T>>((resolve) => {
      interrupt = () => resolve(fail(diagnostic(op.id, isMutation(op) ? "OUTCOME_UNKNOWN" : "TRANSPORT_FAILED", {
        retryable: "never", remediation: "The caller cancelled the poll.",
      })));
      if (opts.signal?.aborted) interrupt();
      // A budget beyond what a timer can hold is checked after each read.
      if (budget > 0 && budget <= MAX_TIMER_MS) timer = setTimeout(() => {
        controller.abort();
        resolve(fail(diagnostic(op.id, isMutation(op) ? "OUTCOME_UNKNOWN" : "TRANSPORT_FAILED", {
          retryable: "never", remediation: "The polling budget expired during the call.",
        })));
      }, budget);
    });
    let last: Result<T> | undefined;
    // An observation of a polled mutation that succeeded was applied, whatever ends the poll.
    const stopped = (failure: Failure): Failure => (isMutation(op) && last?.ok === true ? { ...failure, applied: [op.id] } : failure);
    try {
      for (;;) {
        const once: StepOptions = { ...opts, signal: controller.signal, verify: false,
          [POLL_DEADLINE]: budget > 0 ? started + budget : undefined };
        const call = this.#call<T>(op, args, once, null);
        const result = await Promise.race([call, expired]);
        if (!result.ok) {
          if (budget > 0 && performance.now() - started >= budget && last?.ok && !isMutation(op)) return { ...last, timedOut: true };
          return stopped(result);
        }
        last = result;
        const elapsed = performance.now() - started;
        if (budget > 0 && elapsed >= budget) return { ...result, timedOut: true };
        if (evaluatePredicate(until, result.value)) return { ...result, timedOut: false };
        if (budget === 0 || elapsed + interval > budget) return { ...result, timedOut: true };
        if (!(await sleep(interval, controller.signal))) {
          if (opts.signal?.aborted) return stopped(fail(diagnostic(op.id, "TRANSPORT_FAILED", {
            retryable: "never", remediation: "The caller cancelled the poll between observations.",
          })));
          return { ...result, timedOut: true };
        }
        if (budget > 0 && performance.now() - started >= budget) return { ...result, timedOut: true };
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", abort);
    }
  }

  async #verify(op: OperationDescriptor, args: Record<string, unknown>, value: unknown, opts: CallOptions): Promise<Verification> {
    const hook = op.agent.verify;
    const unchecked: Verification = { checked: false, passed: false, observed: null };
    if (!hook || typeof hook.operation !== "string") return unchecked;
    const target = this.#registry.get(hook.operation);
    if (!target) return unchecked;
    // The hook is written against the API: argument keys and `$args`
    // references use wire names, and predicates may reference the call.
    const scope = { response: value, args: withWireNames(op, args) };
    const evaluated = evaluateExpr(hook.args ?? {}, scope);
    if (!isRecord(evaluated)) return unchecked;
    const mapped: Record<string, unknown> = Object.create(null);
    for (const [key, arg] of Object.entries(evaluated)) mapped[this.#argName(target, key)] = arg;
    // A reference that does not resolve never matches (it is not dropped,
    // which would make the predicate hold vacuously).
    const refs = (node: unknown, depth = 0): unknown => {
      if (depth > 64) return UNRESOLVED;
      if (typeof node === "string" && node.startsWith("$")) return resolveRef(node, scope) ?? UNRESOLVED;
      if (Array.isArray(node)) return node.map((item) => refs(item, depth + 1));
      if (isRecord(node)) return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, refs(v, depth + 1)]));
      return node;
    };
    const resolve = (predicate: unknown): Record<string, unknown> | null =>
      isRecord(predicate) && Object.keys(predicate).length > 0 ? (refs(predicate) as Record<string, unknown>) : null;
    const terminal = resolve(hook.terminal);
    const expect = resolve(hook.expect) ?? {};
    const interval = bounded(hook.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS, 0);
    const budget = bounded(hook.pollBudgetMs, terminal ? DEFAULT_VERIFY_BUDGET_MS : 0, 0);
    const { confirm: _confirm, idempotencyKey: _key, ...rest } = opts;
    const result = await this.#poll<unknown>(target, mapped, terminal ?? expect, interval, budget, { ...rest, verify: false });
    if (!result.ok) return { ...unchecked, error: result.error };
    const observed = redactPaths(result.value, Array.isArray(target.agent?.sensitiveResponseFields) ? target.agent.sensitiveResponseFields : []);
    const verification: Verification = { checked: true, passed: evaluatePredicate(expect, result.value), observed };
    if (budget > 0) verification.timedOut = result.timedOut === true;
    return verification;
  }

  // --------------------------------------------------------------- macros

  /** The macro's input with the `add` defaults applied, or a failure. */
  #macroInput(macro: MacroDescriptor, input: unknown, name: string): Step<Record<string, unknown>> {
    if (!isRecord(input)) {
      return fail(diagnostic(name, "VALIDATION_FAILED", { failed_parameter: "input", expected: "an object", remediation: `Pass the input of ${name} as one object.` }));
    }
    const effective: Record<string, unknown> = Object.assign(Object.create(null), argumentSnapshot(input));
    const add = isRecord(macro.input) && isRecord(macro.input.add) ? macro.input.add : {};
    for (const [key, schema] of Object.entries(add)) {
      if (effective[key] === undefined && isRecord(schema) && schema.default !== undefined) effective[key] = schema.default;
    }
    return { ok: true, value: argumentSnapshot(effective) as Record<string, unknown> };
  }

  /** The macro's steps resolved against the registry, and its effective
   * tier: the strictest of the declared one and every step's. */
  #macroPlan(macro: MacroDescriptor, name: string): Step<{ steps: Array<{ step: MacroStep; op: OperationDescriptor }>; safety: string }> {
    const invalid = (remediation: string): Failure =>
      fail(diagnostic(name, "VALIDATION_FAILED", { failed_parameter: "macro", expected: "a valid macro descriptor", remediation }));
    if (!isRecord(macro) || !Array.isArray(macro.steps)) return invalid("The macro descriptor has no steps; regenerate the SDK.");
    const steps: Array<{ step: MacroStep; op: OperationDescriptor }> = [];
    let safety = typeof macro.safety === "string" && SAFETIES.has(macro.safety) ? macro.safety : "irreversible";
    for (const [index, step] of (macro.steps.filter(isRecord) as MacroStep[]).entries()) {
      const op = typeof step.operation === "string" ? this.#registry.get(step.operation) : undefined;
      if (!op) return invalid(`Step ${index + 1} of ${name} names ${String(step.operation)}, which is not registered with the client.`);
      const tier = op.agent?.safety;
      if (typeof tier === "string" && (SAFETY_RANK[tier] ?? 3) > (SAFETY_RANK[safety] ?? 3)) safety = tier;
      steps.push({ step, op });
    }
    return { ok: true, value: { steps, safety } };
  }

  /** Step arguments evaluated against `scope` (a dry evaluation when
   * `pending` names results not produced yet); for the step whose args the
   * input extends, the fields the macro adds are removed. */
  #stepArgs(macro: MacroDescriptor, step: MacroStep, op: OperationDescriptor, scope: Scope, pending?: ReadonlySet<string>): unknown {
    let args = pending ? evaluateDry(step.args ?? {}, scope, pending) : evaluateExpr(step.args ?? {}, scope);
    if (args === undefined || args === null) args = {};
    const extendsOp = isRecord(macro.input) && typeof macro.input.extends === "string" ? macro.input.extends : null;
    const added = isRecord(macro.input) && isRecord(macro.input.add) ? Object.keys(macro.input.add) : [];
    if (isRecord(args) && op.id === extendsOp && added.length > 0) {
      const trimmed = { ...args };
      for (const key of added) delete trimmed[key];
      args = trimmed;
    }
    return args;
  }

  async #previewMacro(macro: MacroDescriptor, input: Record<string, unknown>, opts: CallOptions): Promise<Result<PreviewResult>> {
    const name = safeName(macro, "name", "<unknown macro>");
    const plan = this.#macroPlan(macro, name);
    if (!plan.ok) return plan;
    const effective = this.#macroInput(macro, input, name);
    if (!effective.ok) return effective;
    const { steps, safety } = plan.value;
    if (steps.length === 0) {
      return fail(diagnostic(name, "VALIDATION_FAILED", { failed_parameter: "macro", expected: "a valid macro descriptor", remediation: `${name} has no steps; regenerate the SDK.` }));
    }
    const { confirm: _confirm, verify: _verify, ...rest } = opts;
    // A dry evaluation: the input is known, earlier steps' results are
    // placeholders (`<from step NAME: path>`).
    const scope: Record<string, unknown> = Object.assign(Object.create(null), { input: effective.value });
    const pending = new Set<string>();
    const previews: MacroStepPreview[] = [];
    const effects: string[] = [];
    if (typeof macro.summary === "string" && macro.summary !== "") effects.push(macro.summary);
    let keyUsed = false;
    for (const [index, { step, op }] of steps.entries()) {
      const kind = step.kind === "poll" || step.kind === "paginate" ? step.kind : "call";
      const where = `step ${index + 1} of ${name}: ${op.id}`;
      const args = this.#stepArgs(macro, step, op, scope, pending);
      const stepOpts: CallOptions = { ...rest, verify: false };
      const usesKey = op.agent?.idempotency?.policy === "caller_owned" || op.agent?.idempotency?.policy === "auto";
      if (!usesKey || keyUsed) delete stepOpts.idempotencyKey;
      else if (opts.idempotencyKey !== undefined) keyUsed = true;
      let request: RenderedRequest | null = null;
      if (isRecord(args)) {
        const encoding = op.body?.encoding;
        // Bytes and multipart bodies cannot be encoded from a value not known yet.
        const unrenderable = (encoding === "bytes" || encoding === "multipart") && containsPlaceholder(args);
        if (!unrenderable) {
          const prepared = await this.#prepare(op, args, stepOpts, "macro_preview", null);
          if (!prepared.ok) return fail({ ...prepared.error, operation: name, remediation: `${prepared.error.remediation} (${where})` });
          const p = prepared.value;
          request = { method: p.method, url: unescapePlaceholders(p.displayUrl, args), headers: p.headers.toRecord(true), body: p.displayBody };
        }
      } else if (!containsPlaceholder(args)) {
        return fail(diagnostic(name, "VALIDATION_FAILED", { failed_parameter: "input", expected: "an object", remediation: `Step ${index + 1} of ${name} does not evaluate to an argument object.` }));
      }
      const own: string[] = [];
      const confirmation = op.agent.confirmation;
      if (confirmation && typeof confirmation.message === "string" && confirmation.message !== "") {
        own.push(interpolate(confirmation.message, isRecord(args) ? args : {}, op));
      }
      if (kind === "poll") {
        const until = describePredicate(step.until);
        const budget = bounded(evaluateExpr(step.budget_ms, scope), DEFAULT_MACRO_BUDGET_MS, 0);
        const interval = bounded(step.interval_ms, DEFAULT_POLL_INTERVAL_MS, 0);
        own.push(`Repeats ${op.id} every ${interval} ms${until ? ` until ${until}` : ""}, for at most ${budget} ms.`);
      } else if (kind === "paginate") {
        own.push(`Reads up to ${Math.floor(bounded(step.max_pages, MACRO_PAGE_LIMIT, 1, 10_000))} pages of ${op.id}.`);
      }
      if (typeof op.agent.remediationNote === "string" && op.agent.remediationNote !== "") own.push(op.agent.remediationNote);
      const as = typeof step.as === "string" && step.as !== "" ? step.as : null;
      previews.push({ step: index + 1, kind, operation: op.id, as, safety: op.agent.safety, request, effects: own });
      effects.push(`Step ${index + 1}: ${kind} ${op.id} (${op.agent.safety}).`, ...own);
      if (as !== null) pending.add(as);
    }
    if (macro.shownOnce === true) effects.push("The result contains values the API shows only once; store them immediately.");
    // Step 1 has no earlier results, so it is always rendered.
    const first = previews[0]?.request;
    if (!first) return fail(diagnostic(name, "VALIDATION_FAILED", { failed_parameter: "input", expected: "an object", remediation: `Step 1 of ${name} cannot be rendered.` }));
    const token = safety === "read_only" ? null : await issueToken(this.#confirmationKey, `macro:${name}`, effective.value, this.#now());
    const value: PreviewResult = {
      operation: name,
      safety: safety as PreviewResult["safety"],
      request: first,
      effects,
      confirmation_token: token,
      expires_in_ms: token === null ? null : CONFIRMATION_TTL_MS,
      steps: previews,
    };
    return { ok: true, value, meta: { status: 0, headers: {}, requestId: null, attempts: 0 } };
  }

  /** Whether running this step again (by rerunning its macro with the
   * same input and options) answers the first result instead of applying
   * the effect twice: an identity or content-hash body, a caller's key, or
   * an automatic key (the store maps identical arguments to one key). */
  #rerunProtected(op: OperationDescriptor, opts: CallOptions): boolean {
    const policy = op.agent?.idempotency?.policy;
    if (policy === "content_identity" || policy === "content_hash" || policy === "auto") return true;
    return typeof opts.idempotencyKey === "string" && (policy === "caller_owned" || op.params.some((p) => p.role === "idempotency_key"));
  }

  /** The replay protection a macro's confirmation token is bound to: the
   * run's idempotency key when a step sends it and every mutating step is
   * protected against a rerun; otherwise none, so the token is used once
   * (a key no step sends protects nothing). */
  #macroBind(ops: OperationDescriptor[], opts: CallOptions): string | null {
    if (typeof opts.idempotencyKey !== "string") return null;
    let sent = false;
    for (const op of ops) {
      const usesKey = op.agent?.idempotency?.policy === "caller_owned" || op.agent?.idempotency?.policy === "auto";
      const stepOpts: CallOptions = { ...opts };
      if (!usesKey || sent) delete stepOpts.idempotencyKey;
      else sent = true;
      if (isMutation(op) && !this.#rerunProtected(op, stepOpts)) return null;
    }
    return sent ? opts.idempotencyKey : null;
  }

  async #runMacro<T>(macro: MacroDescriptor, input: Record<string, unknown>, opts: CallOptions): Promise<Result<T>> {
    const name = safeName(macro, "name", "<unknown macro>");
    const plan = this.#macroPlan(macro, name);
    if (!plan.ok) return plan;
    const effective = this.#macroInput(macro, input, name);
    if (!effective.ok) return effective;
    const { steps, safety } = plan.value;
    const unconfirmed = await this.#confirmed(name, `macro:${name}`, safety, effective.value, opts.confirm, `the macro's preview(...)`, opts.allowConfirmTrue !== false);
    if (unconfirmed) return unconfirmed;
    // The token is spent by the first step that sends (as an operation's
    // token is): a step failing pre-flight, before anything was sent,
    // leaves it valid for the corrected run.
    const token = typeof opts.confirm === "string" ? opts.confirm : null;
    const bind = this.#macroBind(
      steps.map(({ op }) => op),
      opts,
    );
    let claimed = false;
    const claim = (): Failure | null => {
      if (claimed || token === null) return null;
      claimed = true;
      return this.#claimToken(name, token, bind, "the macro's preview(...)");
    };
    const scope: Record<string, unknown> = Object.assign(Object.create(null), { input: effective.value });
    const completed: string[] = [];
    /** Results of completed steps by `as` name: returned as `partial` when a later step fails. */
    const produced: Record<string, unknown> = {};
    /** Completed mutating steps that a rerun of the macro would apply again. */
    const unprotected: string[] = [];
    /** Completed mutating steps, whether or not a rerun would apply them again. */
    const applied: string[] = [];
    const stopped = (failure: Failure): Failure => (applied.length > 0 ? { ...failure, applied: [...applied] } : failure);
    let keyUsed = false;
    let meta: ResponseMeta = { status: 0, headers: {}, requestId: null, attempts: 0 };
    for (const [index, { step, op }] of steps.entries()) {
      const args = this.#stepArgs(macro, step, op, scope as Scope);
      if (!isRecord(args)) {
        return stopped(fail(
          diagnostic(name, "VALIDATION_FAILED", {
            failed_parameter: "input",
            expected: "an object",
            remediation: `Step ${index + 1} of ${name} does not evaluate to an argument object.`,
          }),
        ));
      }
      const usesKey = op.agent?.idempotency?.policy === "caller_owned" || op.agent?.idempotency?.policy === "auto";
      const { confirm: _confirm, ...rest } = opts;
      const stepOpts: StepOptions = { ...rest, verify: false, [MACRO_CONFIRMED]: true, [MACRO_CLAIM]: claim };
      if (!usesKey || keyUsed) delete stepOpts.idempotencyKey;
      else if (opts.idempotencyKey !== undefined) keyUsed = true;
      let value: unknown;
      let failure: Diagnostic | null = null;
      let failedPartial: unknown;
      if (step.kind === "poll") {
        const budget = evaluateExpr(step.budget_ms, scope as Scope);
        const result = await this.#poll<unknown>(
          op,
          args,
          isRecord(step.until) ? step.until : {},
          bounded(step.interval_ms, DEFAULT_POLL_INTERVAL_MS, 0),
          bounded(budget, DEFAULT_MACRO_BUDGET_MS, 0),
          stepOpts,
        );
        if (result.ok) {
          value = result.timedOut === true ? null : result.value;
          meta = result.meta;
        } else {
          failure = result.error;
          if (result.applied !== undefined) applied.push(...result.applied);
        }
      } else if (step.kind === "paginate") {
        const items: unknown[] = [];
        const limit = Math.floor(bounded(step.max_pages, MACRO_PAGE_LIMIT, 1, 10_000));
        let pages = 0;
        for await (const page of this.#pages<unknown>(op, args, stepOpts)) {
          if (!page.ok) {
            failure = page.error;
            if (pages > 0 && isMutation(op)) applied.push(op.id);
            break;
          }
          items.push(...page.value.items);
          meta = page.meta;
          pages += 1;
          if (pages >= limit) break;
        }
        value = items;
      } else {
        const result = await this.#call<unknown>(op, args, stepOpts, null);
        if (result.ok) {
          value = result.value;
          meta = result.meta;
        } else {
          failure = result.error;
          failedPartial = result.partial;
        }
      }
      if (failure) {
        if (failedPartial !== undefined && typeof step.as === "string" && step.as !== "") produced[step.as] = failedPartial;
        const done = completed.length > 0 ? `completed before it: ${completed.join(", ")}` : "no step completed before it";
        let remediation = `${failure.remediation} Macro ${name} stopped at step ${index + 1} of ${steps.length} (${op.id}); ${done}.`;
        let retryable = failure.retryable;
        let nextAction = failure.next_action;
        const kept = Object.keys(produced);
        if (kept.length > 0) {
          remediation += ` The result's partial holds the completed steps' results (${kept.join(", ")})${macro.shownOnce === true ? ", including values the API shows only once: store them now" : ""}.`;
        }
        if (unprotected.length > 0) {
          // Rerunning the macro would apply these steps again (a second
          // endpoint, a lost one-time secret): finish from here instead.
          remediation += ` Do not run ${name} again: ${unprotected.join(", ")} already took effect and has no replay protection.`;
          if (retryable === "after_delay" || retryable === "same_key_only") retryable = "after_remediation";
          const finish = `Finish ${name} without rerunning it: call ${op.id} yourself with the values from the result's partial.`;
          nextAction = nextAction === null ? finish : `${nextAction} ${finish}`;
        }
        // The envelope names what was called (the macro); the remediation
        // names the step that failed.
        const error: Diagnostic = { ...failure, operation: name, remediation, retryable, next_action: nextAction };
        return stopped(kept.length > 0 ? { ok: false, error, partial: { ...produced } } : fail(error));
      }
      completed.push(op.id);
      if (typeof step.as === "string" && step.as !== "") {
        scope[step.as] = value;
        produced[step.as] = value;
      }
      if (isMutation(op)) {
        applied.push(op.id);
        if (!this.#rerunProtected(op, stepOpts)) unprotected.push(op.id);
      }
    }
    return { ok: true, value: evaluateExpr(macro.output, scope as Scope) as T, meta };
  }
}
