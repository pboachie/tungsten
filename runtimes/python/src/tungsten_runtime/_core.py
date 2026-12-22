# SPDX-License-Identifier: Apache-2.0
"""The behaviour behind every generated SDK method (planning/06 "Transport
pipeline"), written once for ``ClientCore`` and ``AsyncClientCore``::

    call -> preflight -> auth -> idempotency -> send -> classify -> verify? -> result
                                                 ^             |
                                                 +-- retries <-+

Every method is a flow (``_effects``): pure logic that yields an effect
whenever it needs I/O. The semantics are those of ``ClientCore`` in
``runtimes/ts/src/client.ts``; nothing here raises for API or transport
errors, which become diagnostic envelopes.
"""

from __future__ import annotations

import codecs
import hmac
import math
import random
import re
import threading
import time
import uuid
from collections.abc import Callable, Collection, Mapping, Sequence
from dataclasses import dataclass, replace
from dataclasses import field as dataclass_field
from typing import Any, Final, Literal, TypeVar, cast
from urllib.parse import urljoin, urlsplit

import httpx

from ._auth import (
    INSECURE_HTTP_AUTH,
    AuthMissing,
    AuthPlan,
    OAuth2Client,
    TokenError,
    credential_header,
    insecure_http,
    is_safe_method,
    resolve_auth,
)
from ._checkpoint import checkpoint_binding, open_checkpoint, seal_checkpoint
from ._classify import (
    CallContext,
    OutcomeCheck,
    change_of,
    classify_error,
    decode_body,
    has_replay_protection,
    is_mutation,
    match_response,
    outcome_unknown,
    policy_of,
    request_id_of,
    safety_of,
    verify_callable,
)
from ._confirm import CONFIRMATION_TTL_MS, check_token, issue_token, token_expiry
from ._download import DownloadFailure, DownloadStart, TransferProgress, body_length
from ._effects import (
    CANCELLED_SEND,
    Answered,
    AttemptOutcome,
    AttemptRequest,
    Bounded,
    Chunk,
    CloseStream,
    Emit,
    Flow,
    Lost,
    NotSent,
    Observe,
    PollExpired,
    ReadChunk,
    Send,
    Sleep,
    StreamEnded,
    StreamFailed,
    Streaming,
    TimedOut,
    Track,
    acquire,
    close_stream,
    emit,
    observe,
    read_chunk,
    send,
    shared,
    sleep,
    store_reserve,
)
from ._envelope import diagnostic, scrub_diagnostic, scrub_text, with_fields
from ._expr import (
    Scope,
    contains_placeholder,
    describe_predicate,
    evaluate_dry,
    evaluate_expr,
    evaluate_predicate,
    placeholders_in,
    resolve_ref,
)
from ._helpers import (
    SAFETIES,
    SAFETY_RANK,
    arg_name,
    arg_params,
    argument_path,
    body_arg,
    descriptor_problem,
    has_credentials,
    int_like,
    interpolate,
    json_ready,
    merged_fields,
    next_link,
    observable_body,
    origin_of,
    parse_retry_after,
    query_names,
    redact_below,
    safe_id,
    safe_name,
    sensitive_arg,
    sensitive_body_paths,
    sensitive_request_paths,
    sent_arguments,
    unescape_placeholders,
    values_at,
    with_arguments,
    with_search_params,
    with_stream_flag,
    with_wire_names,
)
from ._idempotency import check_key_format, has_key_param, key_format_description, key_header
from ._json import canonical_json, display_json, js_number, parse_json
from ._oauth import OAuthSession
from ._serialize import (
    HeaderBag,
    SerializationError,
    body_value,
    enc,
    encode_body,
    form_text,
    scalar,
    serialize_cookie_param,
    serialize_header_param,
    serialize_path_param,
    serialize_query_param,
    valid_header_name,
    valid_header_value,
)
from ._sse import DEFAULT_MAX_EVENT_BYTES, SseEvent, SseParser
from ._upload import UploadAttempt, UploadSource
from ._util import (
    NOTHING,
    REDACTED,
    b64,
    bounded,
    describe_error,
    entries_of,
    envelope_value,
    field,
    get_path,
    has_cycle,
    is_array,
    is_number,
    is_record,
    items_of,
    looks_sensitive,
    merge_accept,
    normalize_files,
    random_bytes,
    redact_paths,
    redact_sensitive_keys,
    sha256_hex,
    split_path,
    str_field,
    unsupported_path,
    utf8,
    without_unset,
)
from .idempotency import MemoryIdempotencyStore
from .scheduler import Permit, Rejection, RequestScheduler, SchedulerOptions
from .schema import PatternNote, collect_pattern_notes
from .sentinels import UNSET
from .telemetry import Telemetry, TelemetryEntry, TelemetryQueueReason, TelemetrySpan, now_ms
from .types import (
    CheckpointPage,
    ClientOptions,
    Diagnostic,
    Err,
    HttpMethod,
    Invalid,
    MacroDescriptor,
    MacroStepPreview,
    Ok,
    OperationDescriptor,
    Page,
    ParamDescriptor,
    PreviewResult,
    RenderedRequest,
    RequestContext,
    ResponseMeta,
    RetryOptions,
    Safety,
    StreamEvent,
    StreamMeta,
    Valid,
    Verification,
)

#: Version of ``tungsten-runtime``, sent in ``X-Tungsten-Runtime``; kept
#: equal to ``pyproject.toml`` ``version``.
RUNTIME_VERSION: Final = "0.2.0"

Purpose = Literal["call", "preview", "server_preview", "macro_preview"]

_RETRY_CATEGORIES = frozenset({"RATE_LIMITED", "UPSTREAM_UNAVAILABLE", "TRANSPORT_FAILED", "OUTCOME_UNKNOWN"})
_DEFAULT_RETRIES: Final = {
    "max": 3,
    "base_ms": 200,
    "max_ms": 5000,
    "jitter": "full",
    "honor_retry_after": True,
}
_DEFAULT_TIMEOUT_MS: Final = 30_000
#: Largest answer of a client-credentials token request, in decoded bytes.
_MAX_CLIENT_TOKEN_BYTES: Final = 1_048_576
_DEFAULT_POLL_INTERVAL_MS: Final = 1000
_DEFAULT_VERIFY_BUDGET_MS: Final = 30_000
_DEFAULT_MACRO_BUDGET_MS: Final = 30_000
_MACRO_PAGE_LIMIT: Final = 100
#: Same-origin redirects followed for one read attempt.
_MAX_REDIRECTS: Final = 5
#: Reconnects of a dropped stream when ``ClientOptions.max_reconnects`` is unset.
_DEFAULT_MAX_RECONNECTS: Final = 3
#: The wait before a reconnect when the server sent no ``retry``, in milliseconds.
_DEFAULT_RECONNECT_MS: Final = 250
#: Longest wait before a reconnect when ``ClientOptions.reconnect_max_ms`` is unset.
_DEFAULT_RECONNECT_MAX_MS: Final = 30_000
_REDIRECT_STATUSES = frozenset({301, 302, 303, 307, 308})
_EMPTY_META = ResponseMeta(status=0, headers={}, request_id=None, attempts=0)
_DOT_SEGMENT = re.compile(r"(?:\.|%2e){1,2}", re.IGNORECASE)
_PATH_FIELD = re.compile(r"\{([^{}]+)\}")
_DIGITS = re.compile(r"[0-9]+")
_ROOT_SEGMENT = re.compile(r"v[0-9]+(?:\.[0-9]+)*", re.IGNORECASE)

#: Stands in for a verification reference that did not resolve; equal to nothing.
_UNRESOLVED: Final = object()


def _not_a_stream(op: OperationDescriptor, meta: ResponseMeta, after_effect: str) -> Err:
    """The failure of a 2xx answer to a stream request that is not an event stream."""
    content_type = meta.headers.get("content-type")
    return _fail(
        diagnostic(
            op["id"],
            "UNEXPECTED_RESPONSE",
            http_status=meta.status,
            request_id=meta.request_id,
            failed_parameter="response",
            received_value=envelope_value(content_type, False),
            expected="a text/event-stream body",
            remediation=(
                "The success response is not an event stream (Content-Type "
                f"{content_type if content_type is not None else 'missing'}).{after_effect}"
            ),
            retryable="never",
            attempts=meta.attempts,
        )
    )


@dataclass(frozen=True, slots=True)
class _Retries:
    max: int
    base_ms: float
    max_ms: float
    jitter: str
    honor_retry_after: bool


@dataclass(frozen=True, slots=True)
class StepControl:
    """A macro step's run: confirmed at macro level, with the hook that
    spends the macro's token once a step passed pre-flight and is about to
    be sent (a step failing pre-flight leaves the token unspent)."""

    claim: Callable[[], Err | None]


@dataclass(frozen=True, slots=True)
class Answer:
    """A call's result and the decoded wire body it came from (``UNSET`` for
    none): predicates, references, pages and macros read the wire body, the
    caller gets the validated value."""

    result: Ok[Any] | Err
    raw: object = UNSET
    request_url: str | None = dataclass_field(default=None, repr=False)
    #: Decoded body bytes read of the buffered response ``result`` describes.
    received: int | None = None


@dataclass(frozen=True, slots=True)
class PageAnswer:
    result: Ok[Page[Any]] | Err
    items: list[object]


@dataclass(slots=True)
class _PageControl:
    """Hooks of a checkpointed traversal: the saved position to start from,
    and the real next-page value and stop reason (``cycle``, ``max``,
    ``origin``) of the last page."""

    start: object = UNSET
    last_next: object = None
    last_stop: str | None = None


@dataclass(slots=True)
class Prepared:
    """A request ready to send, with its redacted rendering."""

    op: OperationDescriptor
    args: dict[str, object]
    method: HttpMethod
    url: str
    display_url: str
    headers: HeaderBag
    body: bytes | None
    #: The body middleware sees: ``body``, or its redacted rendering when
    #: redaction changed a JSON or form body.
    observed_body: bytes | None
    display_body: object
    key: str | None
    key_header: str
    #: Auth query parameters, re-applied on a followed redirect.
    auth_query: list[tuple[str, str]]
    #: Wire names of query parameters whose values are shown redacted.
    hidden_query: list[str]
    secrets: frozenset[str]
    #: The authorization-code scheme whose stored token this request carries.
    oauth: str | None = None
    #: A streamed body (``body`` is then None): each attempt reads it anew.
    upload: UploadSource | None = None
    #: The last OUTCOME_UNKNOWN of this mutation, over every send of it: it
    #: stands when what ends the call says nothing about that attempt.
    unknown: Answer | None = None


def _fail(error: Diagnostic, partial: object = None) -> Err:
    return Err(error=error, partial=partial)


def _upload_failure(
    op: OperationDescriptor, call_ctx: CallContext, sent: UploadAttempt, mutation: bool
) -> Err | None:
    """The failure of an attempt whose upload source ended it."""
    why = sent.failure
    if why is None:
        return None
    arg = body_arg(op)
    parameter = argument_path(op, [arg]) if arg is not None else "body"
    count = sent.sent
    if why.kind == "source":
        cause = (
            f"The upload source failed ({why.detail}) after {count} "
            f"{'byte was' if count == 1 else 'bytes were'} sent; the request was abandoned with an incomplete body."
        )
        if mutation:
            return _fail(outcome_unknown(call_ctx, cause, code="UPLOAD_SOURCE_FAILED"))
        return _fail(
            diagnostic(
                op["id"],
                "TRANSPORT_FAILED",
                code="UPLOAD_SOURCE_FAILED",
                failed_parameter=parameter,
                retryable="never",
                attempts=call_ctx.attempts,
                remediation=f"{cause} This read has no side effects; fix the source and call again.",
            )
        )
    declared = (
        f"{why.read} bytes, not the declared length"
        if why.kind == "length"
        else "bytes whose SHA-256 differs from the declared sha256"
    )
    return _fail(
        diagnostic(
            op["id"],
            "VALIDATION_FAILED",
            code="UPLOAD_MISMATCH",
            failed_parameter=parameter,
            retryable="never",
            attempts=call_ctx.attempts,
            expected=(
                "exactly the declared length of the upload"
                if why.kind == "length"
                else "bytes matching the declared sha256 of the upload"
            ),
            remediation=(
                f"The upload source produced {declared}; the request was abandoned before its last bytes "
                "were sent, so the server did not receive a complete body. Fix the source or its declaration "
                "and call again."
            ),
        )
    )


def _one_shot_spent(answer: Answer) -> Answer:
    """The note on a failure that is not retried because its one-shot upload was read."""
    result = answer.result
    if not isinstance(result, Err):
        return answer
    note = (
        " The upload body is one-shot and was already read, so it was not sent again; "
        "pass UploadSource.recreatable(...) to allow retries."
    )
    error = with_fields(result.error, remediation=f"{result.error['remediation']}{note}")
    return replace(answer, result=_fail(error, result.partial))


def _run_noting(validate: Callable[[object], object], value: object, notes: list[PatternNote]) -> object:
    """``validate(value)``, collecting the patterns it could not check."""
    with collect_pattern_notes(notes):
        return validate(value)


def _hook(middleware: object, name: str) -> object:
    try:
        return getattr(middleware, name, None)
    except Exception:
        return None


def _monotonic_ms() -> float:
    return time.monotonic() * 1000


T = TypeVar("T")


def _opt(opts: Mapping[str, object], key: str) -> object:
    return opts.get(key, UNSET)


#: The call-options entry holding the absolute monotonic deadline (ms) of one
#: logical call, fixed when a public entry point resolves ``deadline_ms``.
#: Nested work (pages, polls, verification, macro steps) inherits it.
_CALL_DEADLINE: Final = "\x00tungsten.call_deadline"
#: The call-options entry holding the telemetry span of the operation a
#: public entry point started; only work belonging to that operation reads it.
_TELEMETRY_SPAN: Final = "\x00tungsten.telemetry_span"


#: The call-options entry holding the ``_Changes`` of the public call.
_CHANGES: Final = "\x00tungsten.changes"
#: The API's own message in a remediation (``classify_error``).
_SERVER_MESSAGE: Final = re.compile(r' Server message: "(?:[^"\\]|\\.)*"')


@dataclass(slots=True)
class _Changes:
    """What one public call has changed so far, for the report of its
    cancellation: the mutations the server accepted, and the last one whose
    outcome is unknown."""

    subject: str
    applied: list[str] = dataclass_field(default_factory=list[str])
    unknown: Diagnostic | None = None
    #: The answer ``unknown`` was reported in.
    lost: Answer | None = None

    def report(self) -> Diagnostic | None:
        """The envelope of these changes, without response values; None
        without any."""
        names = ", ".join(dict.fromkeys(self.applied))
        if self.unknown is not None:
            text = _SERVER_MESSAGE.sub("", self.unknown["remediation"])
            return with_fields(
                self.unknown,
                operation=self.subject,
                received_value=None,
                remediation=f"{text} Already applied: {names}." if names else text,
            )
        if not names:
            return None
        return diagnostic(
            self.subject,
            "UNEXPECTED_RESPONSE",
            retryable="never",
            remediation=f"The server accepted {names}. Do not repeat it; check the current state first.",
        )


def _changes_of(opts: Mapping[str, object]) -> _Changes | None:
    changes = opts.get(_CHANGES)
    return changes if isinstance(changes, _Changes) else None


def _span_of(opts: Mapping[str, object]) -> TelemetrySpan | None:
    span = opts.get(_TELEMETRY_SPAN)
    return span if isinstance(span, TelemetrySpan) else None


#: Ends a telemetry span as cancelled (see ``_end_span``).
_CANCELLED: Final = object()


def _watch_items(flow: Flow[T], last: list[object]) -> Flow[T]:
    """Run ``flow``, keeping the last item it emits in ``last``."""
    sent: object = None
    thrown: BaseException | None = None
    try:
        while True:
            try:
                effect = flow.throw(thrown) if thrown is not None else flow.send(sent)
            except StopIteration as finished:
                return cast(T, finished.value)
            if isinstance(effect, Emit):
                last[:] = [effect.item]
            try:
                sent = yield effect
                thrown = None
            except GeneratorExit:
                raise
            except BaseException as error:
                sent, thrown = None, error
    finally:
        flow.close()


def _end_span(span: TelemetrySpan, result: object, call: bool, received: int | None) -> None:
    """End ``span`` with a public result (none: the iteration ended without
    an item). Only a ``call`` reports its final HTTP status and body size
    (``received``)."""
    if result is _CANCELLED:
        span.end({}, True, None)
    elif isinstance(result, Ok):
        span.end(
            None,
            False,
            cast(Ok[object], result).meta.status if call else None,
            received if call else None,
        )
    elif isinstance(result, Err):
        status = result.error["http_status"] if call else None
        span.end(result.error, False, status, None if status is None else received)
    else:
        span.end(None, False, None)


def _macro_subject(macro: object) -> dict[str, object]:
    """Stands in for a macro where an operation is expected (its id, for
    telemetry, and its safety)."""
    safety = field(macro, "safety")
    return {
        "id": str_field(macro, "name") or "<unknown macro>",
        "agent": {"safety": safety if isinstance(safety, str) else "mutating"},
    }


def _queue_reason(refused: Mapping[str, object] | None) -> TelemetryQueueReason:
    """The ``reason`` of a ``queue`` telemetry phase: why admission ended."""
    if refused is None:
        return "admitted"
    code = refused.get("code")
    if code == "QUEUE_FULL":
        return "full"
    if code == "QUEUE_TIMEOUT":
        return "timeout"
    if code == "RATE_LIMIT_PAUSED":
        return "paused"
    if code == "SCHEDULER_CLOSED":
        return "closed"
    if code == "DEADLINE_EXCEEDED":
        return "deadline"
    return "cancelled"


def _deadline_of(opts: Mapping[str, object]) -> float | None:
    value = opts.get(_CALL_DEADLINE)
    return float(value) if is_number(value) else None


def _deadline_failure(op_id: str, during: str) -> Err:
    return _fail(
        diagnostic(
            op_id,
            "TRANSPORT_FAILED",
            code="DEADLINE_EXCEEDED",
            retryable="never",
            remediation=(
                f"The operation deadline (deadline_ms) expired {during}, so the request was not sent. "
                "Call again with a larger deadline_ms."
            ),
        )
    )


def _within_deadline(flow: Flow[T], deadline: float | None, expired: Callable[[bool], T]) -> Flow[T]:
    """Run ``flow`` with every effect that may block on caller code (token
    sources, stores, hooks) bounded by the call's deadline; attempts honour it
    natively and retry waits check it themselves. A bounded effect is not
    cancelled when the deadline passes, only no longer waited for: a shared
    token refresh keeps running for its other waiters. ``expired(sent)``
    answers the call when the deadline interrupted it."""
    if deadline is None:
        return (yield from flow)
    sent: object = None
    thrown: Exception | None = None
    dispatched = False
    try:
        while True:
            try:
                effect = flow.throw(thrown) if thrown is not None else flow.send(sent)
            except StopIteration as finished:
                return cast(T, finished.value)
            if isinstance(effect, Send):
                dispatched = True
            elif isinstance(effect, Bounded):
                dispatched = dispatched or isinstance(effect.effect, Send)
                effect = Bounded(effect.effect, min(effect.deadline_ms, deadline))
            elif not isinstance(effect, Sleep | Emit | ReadChunk | CloseStream | Observe):
                effect = Bounded(effect, deadline)
            try:
                sent = yield effect
                thrown = None
            except PollExpired:
                raise
            except Exception as error:
                sent, thrown = None, error
    except PollExpired:
        return expired(dispatched)
    finally:
        flow.close()


def _mark_deadline(outcome: AttemptOutcome, deadline: float | None) -> AttemptOutcome:
    """A timeout at the operation deadline is reported as the deadline's."""
    if isinstance(outcome, TimedOut) and deadline is not None and _monotonic_ms() >= deadline - 1:
        return TimedOut(deadline=True)
    return outcome


class Engine:
    """One per client: it owns the idempotency store, the confirmation-token
    key, the OAuth2 token cache and the registry of operations resolvable by
    id. Its public methods are flows."""

    def __init__(self, api: object, options: object) -> None:
        self.api: object = api if is_record(api) else {}
        self.options: ClientOptions = options if isinstance(options, ClientOptions) else ClientOptions()
        api_policy = field(self.api, "redirects")
        if api_policy is UNSET:
            api_policy = "same_origin_read"
        if api_policy not in ("same_origin_read", "none"):
            raise ValueError("API redirects must be same_origin_read or none")
        policies = (api_policy, self.options.redirects)
        if any(value not in (None, "same_origin_read", "none") for value in policies):
            raise ValueError("redirects must be same_origin_read or none")
        self._redirects_disabled = "none" in policies
        self.registry: dict[str, OperationDescriptor] = {}
        self.macros: dict[str, MacroDescriptor] = {}
        self._token_cache: dict[str, tuple[str, float]] = {}
        self.oauth = OAuthSession(
            self.api,
            self.options,
            getattr(self.options, "token_store", None),
            self.now,
            lambda: bounded(self.options.timeout_ms, _DEFAULT_TIMEOUT_MS, 1),
        )
        #: Confirmation tokens already used to send, with the replay
        #: protection of their first use, until they expire.
        self._used_tokens: dict[str, tuple[str | None, float]] = {}
        #: Guards the spend of a token: a sync client shared by threads must
        #: not let two calls both see a token unused.
        self._tokens_lock = threading.Lock()
        store: object = self.options.idempotency_store
        get, put = _hook(store, "get"), _hook(store, "put")
        self.store: object = store if callable(get) and callable(put) else MemoryIdempotencyStore()
        key = cast(object, self.options.confirmation_key)
        copied_key = memoryview(key).tobytes() if isinstance(key, bytes | bytearray) else None
        if key is not None and (copied_key is None or len(copied_key) < 32):
            raise ValueError(
                "confirmation_key must contain at least 32 bytes; omit it to generate a random key"
            )
        self.confirmation_key: bytes = copied_key if copied_key is not None else random_bytes(32)
        configured: object = self.options.scheduler
        self.scheduler: RequestScheduler | None = None
        if isinstance(configured, RequestScheduler):
            self.scheduler = configured
        elif isinstance(configured, SchedulerOptions):
            self.scheduler = RequestScheduler(configured)
        elif configured is not None:
            raise TypeError("scheduler must be a RequestScheduler or SchedulerOptions")
        self._telemetry = Telemetry.of(getattr(self.options, "telemetry", None))
        if not isinstance(cast(object, self.options.tenant), str | None):
            raise TypeError("tenant must be a string")
        operations: object = self.options.operations
        if is_array(operations):
            self.register(*cast(Sequence[OperationDescriptor], operations))
        macros: object = self.options.macros
        for macro in items_of(macros):
            name = str_field(macro, "name")
            if name and name not in self.macros:
                self.macros[name] = cast(MacroDescriptor, macro)

    # ---------------------------------------------------------- registry

    def register(self, *ops: OperationDescriptor) -> None:
        """Make operations resolvable by id; invalid entries are ignored."""
        for op in ops:
            op_id = str_field(op, "id")
            if op_id and op_id not in self.registry:
                self.registry[op_id] = op

    def operation(self, operation_id: str) -> OperationDescriptor | None:
        return self.registry.get(operation_id)

    def macro(self, name: str) -> MacroDescriptor | None:
        return self.macros.get(name)

    # ------------------------------------------------------------ public

    def call(self, op: OperationDescriptor, args: object, opts: object) -> Flow[Ok[Any] | Err]:
        answer = yield from self._traced(
            op,
            "call",
            opts,
            lambda resolved: _within_deadline(
                self._call(op, args, resolved, None, None),
                _deadline_of(resolved),
                lambda sent: self._interrupted(op, sent, resolved),
            ),
            lambda answer: answer.result,
        )
        return answer.result

    def _traced(
        self,
        op: object,
        entry: TelemetryEntry,
        opts: object,
        run: Callable[[dict[str, object]], Flow[T]],
        result_of: Callable[[T], object],
    ) -> Flow[T]:
        """Run one public entry point as a telemetry operation (when telemetry
        is on); ``run`` gets the resolved call options carrying the span."""
        resolved = self._call_options(opts)
        changes = _Changes(str_field(op, "id") or "<unknown operation>")
        resolved[_CHANGES] = changes
        yield Track(changes.report)
        span = self._start_span(op, entry)
        if span is not None:
            resolved[_TELEMETRY_SPAN] = span
        try:
            value = yield from run(resolved)
        except BaseException:
            if span is not None:
                span.end({}, True, None)
            raise
        if span is not None:
            received = value.received if isinstance(value, Answer) else None
            _end_span(span, result_of(value), entry == "call", received)
        return value

    def _start_span(self, op: object, entry: TelemetryEntry) -> TelemetrySpan | None:
        """Start the telemetry of one operation; None when telemetry is off."""
        if self._telemetry is None:
            return None
        try:
            mutation = (
                is_record(op) and is_record(op.get("agent")) and is_mutation(cast(OperationDescriptor, op))
            )
            return self._telemetry.start(
                str_field(self.api, "name") or "",
                str_field(op, "id") or "<unknown operation>",
                entry,
                mutation,
            )
        except Exception:
            return None

    def preview(self, op: OperationDescriptor, args: object, opts: object) -> Flow[Ok[PreviewResult] | Err]:
        result = yield from self._traced(
            op,
            "preview",
            opts,
            lambda resolved: _within_deadline(
                self._preview(op, args, resolved),
                _deadline_of(resolved),
                lambda sent: self._deadline_expired(op, sent),
            ),
            lambda result: result,
        )
        return result

    def pages(self, op: OperationDescriptor, args: object, opts: object) -> Flow[None]:
        # The iteration's last item.
        last: list[object] = []

        def deliver(page: PageAnswer) -> Flow[bool]:
            last[:] = [page.result]
            yield from emit(page.result)
            return True

        def run(resolved: dict[str, object]) -> Flow[None]:
            expired: list[Err] = []
            yield from _within_deadline(
                self._pages(op, args, resolved, None, deliver),
                _deadline_of(resolved),
                lambda sent: expired.append(self._deadline_expired(op, sent)),
            )
            if expired:
                last[:] = [expired[0]]
                yield from emit(expired[0])

        yield from self._traced(op, "pages", opts, run, lambda _: last[0] if last else None)

    def export_pages(
        self, op: OperationDescriptor, args: object, checkpoint: object, opts: object
    ) -> Flow[None]:
        # The export's last item.
        last: list[object] = []

        def run(resolved: dict[str, object]) -> Flow[None]:
            expired: list[Err] = []
            yield from _watch_items(
                _within_deadline(
                    self._export_pages(op, args, checkpoint, resolved),
                    _deadline_of(resolved),
                    lambda sent: expired.append(self._deadline_expired(op, sent)),
                ),
                last,
            )
            if expired:
                last[:] = [expired[0]]
                yield from emit(expired[0])

        yield from self._traced(op, "export_pages", opts, run, lambda _: last[0] if last else None)

    def stream(
        self, op: OperationDescriptor, args: object, opts: object, cancelled: Callable[[], bool] | None = None
    ) -> Flow[None]:
        # The stream's last item.
        last: list[object] = []

        def stopped() -> bool:
            return cancelled is not None and cancelled() is True

        def result_of(_: None) -> object:
            # A stream the caller cancelled ends as cancelled, whatever it read.
            return _CANCELLED if stopped() else (last[0] if last else None)

        yield from self._traced(
            op,
            "stream",
            opts,
            lambda resolved: _watch_items(self._stream(op, args, resolved, cancelled), last),
            result_of,
        )

    def download(self, op: OperationDescriptor, args: object, opts: object) -> Flow[Ok[Any] | Err]:
        """Send ``op`` and hand its 2xx body over unread: ``Ok.value`` is a
        ``DownloadStart`` the client wraps in a ``Download``. The telemetry
        operation ends when the answer is handed over; reading the body is not
        part of it."""
        answer = yield from self._traced(
            op,
            "download",
            opts,
            lambda resolved: _within_deadline(
                self._download(op, args, resolved),
                _deadline_of(resolved),
                lambda sent: self._interrupted(op, sent, resolved),
            ),
            lambda answer: answer.result,
        )
        return answer.result

    def poll(
        self,
        op: OperationDescriptor,
        args: object,
        until: object,
        interval_ms: object,
        budget_ms: object,
        opts: object,
    ) -> Flow[Ok[Any] | Err]:
        answer = yield from self._traced(
            op,
            "poll",
            opts,
            lambda resolved: _within_deadline(
                self._poll(op, args, until, interval_ms, budget_ms, resolved, None),
                _deadline_of(resolved),
                lambda sent: self._interrupted(op, sent, resolved),
            ),
            lambda answer: answer.result,
        )
        return answer.result

    def run_macro(self, macro: MacroDescriptor, input: object, opts: object) -> Flow[Ok[Any] | Err]:
        result = yield from self._traced(
            _macro_subject(macro),
            "macro",
            opts,
            lambda resolved: _within_deadline(
                self._run_macro(macro, input, resolved),
                _deadline_of(resolved),
                lambda sent: self._deadline_expired(macro, sent),
            ),
            lambda result: result,
        )
        return result

    def preview_macro(
        self, macro: MacroDescriptor, input: object, opts: object
    ) -> Flow[Ok[PreviewResult] | Err]:
        result = yield from self._traced(
            _macro_subject(macro),
            "macro_preview",
            opts,
            lambda resolved: _within_deadline(
                self._preview_macro(macro, input, resolved),
                _deadline_of(resolved),
                lambda sent: self._deadline_expired(macro, sent),
            ),
            lambda result: result,
        )
        return result

    def _interrupted(self, op: OperationDescriptor, sent: bool, opts: Mapping[str, object]) -> Answer:
        """The answer of a call its deadline interrupted, for example during
        the token refresh after a 401: the earlier attempt whose outcome is
        unknown, if there is one."""
        changes = _changes_of(opts)
        lost = changes.lost if changes is not None else None
        return lost or Answer(self._deadline_expired(op, sent))

    def _deadline_expired(self, subject: object, sent: bool) -> Err:
        """The answer of a call its deadline interrupted outside an attempt.
        A mutation sent before is not known to have failed."""
        subject_id = str_field(subject, "id") or str_field(subject, "name") or "<unknown>"
        if (
            sent
            and is_record(subject)
            and is_record(subject.get("agent"))
            and is_mutation(cast(OperationDescriptor, subject))
        ):
            return _fail(
                diagnostic(
                    subject_id,
                    "OUTCOME_UNKNOWN",
                    code="DEADLINE_EXCEEDED",
                    retryable="never",
                    remediation=(
                        "The operation deadline (deadline_ms) expired after the request was sent; it may have "
                        "taken effect. Check its effect before repeating it with the same idempotency key."
                    ),
                )
            )
        return _deadline_failure(subject_id, "before the call completed")

    def internal(self, subject: str, error: BaseException, during: str) -> Err:
        return _fail(
            diagnostic(
                subject,
                "UNEXPECTED_RESPONSE",
                remediation=(
                    f"The SDK failed while {during} ({describe_error(error)}). This is a bug in the generated SDK "
                    "or the runtime; report it. If the call may have been sent, check its effect before repeating it."
                ),
                retryable="never",
            )
        )

    # ---------------------------------------------------------- options

    def _call_options(self, opts: object) -> dict[str, object]:
        resolved = {
            k: v for k, v in entries_of(opts).items() if k not in (_CALL_DEADLINE, _TELEMETRY_SPAN, _CHANGES)
        }
        ms = bounded(_opt(resolved, "deadline_ms"), bounded(self.options.deadline_ms, 0, 0), 0)
        if ms > 0:
            resolved[_CALL_DEADLINE] = _monotonic_ms() + ms
        return resolved

    def now(self) -> float:
        clock = self.options.now
        if callable(clock):
            value = clock()
            if is_number(value) and math.isfinite(value):
                return float(value)
        return time.time() * 1000

    def _retry_options(self, op: OperationDescriptor) -> _Retries:
        """The runtime defaults, then the API's defaults for the operation's
        tier, then ``ClientOptions.retries``; each layer overrides the fields
        it sets."""
        tier = field(field(self.api, "retries"), "mutating" if is_mutation(op) else "read_only")
        configured: object = self.options.retries
        client: Mapping[str, object]
        if isinstance(configured, RetryOptions):
            client = {
                "max": configured.max,
                "base_ms": configured.base_ms,
                "max_ms": configured.max_ms,
                "jitter": configured.jitter,
                "honor_retry_after": configured.honor_retry_after,
            }
        else:
            client = configured if is_record(configured) else {}
        layers: list[Mapping[str, object]] = [tier if is_record(tier) else {}, client]

        def pick(key: str, valid: Callable[[object], bool]) -> object:
            value = _DEFAULT_RETRIES[key]
            for layer in layers:
                candidate = layer.get(key, UNSET)
                if valid(candidate):
                    value = candidate
            return value

        def finite(v: object) -> bool:
            return is_number(v) and math.isfinite(v)

        return _Retries(
            max=math.floor(bounded(pick("max", finite), 3, 0, 100)),
            base_ms=bounded(pick("base_ms", finite), 200, 0),
            max_ms=bounded(pick("max_ms", finite), 5000, 0),
            jitter=str(pick("jitter", lambda v: v in ("none", "equal", "full"))),
            honor_retry_after=pick("honor_retry_after", lambda v: isinstance(v, bool)) is True,
        )

    def _timeout(self, opts: Mapping[str, object]) -> float:
        return bounded(_opt(opts, "timeout_ms"), bounded(self.options.timeout_ms, _DEFAULT_TIMEOUT_MS, 1), 1)

    def _max_response_bytes(self, opts: Mapping[str, object]) -> int:
        value = opts.get("max_response_bytes")
        if value is None:
            value = self.options.max_response_bytes
        return 4 * 1024 * 1024 if value is None else cast(int, value)

    def _middleware(self) -> list[object]:
        middleware: object = self.options.middleware
        return [m for m in middleware if m is not None] if is_array(middleware) else []

    def _emit(self, d: Diagnostic) -> Flow[None]:
        yield from observe(self.options.on_diagnostic, d)

    def _report_unchecked(
        self,
        op_id: str,
        notes: Sequence[PatternNote],
        where: Callable[[Sequence[str | int]], str],
        category: Literal["VALIDATION_FAILED", "UNEXPECTED_RESPONSE"],
        secrets: Collection[str] = (),
    ) -> Flow[None]:
        """A schema pattern the runtime could not check accepted its value;
        each is reported once per call and path (never with the value) as a
        ``PATTERN_UNCHECKED`` diagnostic."""
        seen: set[tuple[tuple[str | int, ...], str]] = set()
        for note in notes:
            if len(seen) >= 16:
                break
            key = (note.path, note.pattern)
            if key in seen:
                continue
            seen.add(key)
            param = where(note.path)
            d = diagnostic(
                op_id,
                category,
                code="PATTERN_UNCHECKED",
                failed_parameter=param,
                expected=f"a value matching the pattern /{note.pattern}/",
                remediation=(
                    f"The pattern /{note.pattern}/ at {param} was not checked because {note.reason}; "
                    "the value was accepted without it. The server still validates it."
                ),
                retryable="never",
            )
            yield from self._emit(scrub_diagnostic(d, list(secrets)) if secrets else d)

    # -------------------------------------------------------------- call

    def _call(
        self,
        op: OperationDescriptor,
        args: object,
        opts: Mapping[str, object],
        url_override: str | None,
        step: StepControl | None,
        page_urls: set[str] | None = None,
    ) -> Flow[Answer]:
        prepared = yield from self._prepare(op, args, opts, "call", url_override, step)
        if isinstance(prepared, Err):
            return Answer(prepared)
        if page_urls is not None:
            if prepared.url in page_urls:
                return Answer(
                    _fail(
                        diagnostic(
                            op["id"],
                            "UNEXPECTED_RESPONSE",
                            remediation="Pagination detected a repeated effective page request URL after authentication. Fix the server's next-page Link before continuing; no repeated request was sent.",
                        )
                    )
                )
            page_urls.add(prepared.url)
        answer = yield from self._send(prepared, opts)
        if (
            prepared.oauth is not None
            and isinstance(answer.result, Err)
            and answer.result.error["http_status"] == 401
            and not (
                answer.result.error["category"] == "UNEXPECTED_RESPONSE"
                and answer.result.error["code"] == "RESPONSE_TOO_LARGE"
            )
        ):
            # An authorization-code token the server no longer accepts: refresh
            # it and send once more. Never a second time.
            answer = yield from self._retry_rejected(prepared, answer, opts)
        if (
            isinstance(answer.result, Ok)
            and _opt(opts, "verify") is True
            and is_record(field(op["agent"], "verify"))
        ):
            verification = yield from self._verify(
                op, prepared.args, answer.raw, {k: v for k, v in opts.items() if k != _TELEMETRY_SPAN}
            )
            return replace(answer, result=replace(answer.result, verification=verification))
        return answer

    def _download(self, op: OperationDescriptor, args: object, opts: Mapping[str, object]) -> Flow[Answer]:
        limit = opts.get("max_bytes")
        if limit is not None and (
            isinstance(limit, bool) or not isinstance(limit, int) or not 0 <= limit <= 9007199254740991
        ):
            return Answer(
                _fail(
                    diagnostic(
                        safe_id(op),
                        "VALIDATION_FAILED",
                        failed_parameter="max_bytes",
                        received_value=envelope_value(limit, False),
                        expected="a non-negative safe integer",
                        remediation=(
                            "Pass max_bytes as a whole number of bytes, or leave it out for no limit. "
                            "Nothing was sent."
                        ),
                    )
                )
            )
        max_bytes = limit
        prepared = yield from self._prepare(op, args, opts, "call", None, None)
        if isinstance(prepared, Err):
            return Answer(prepared)
        idle_setting = bounded(cast(object, self.options.idle_timeout_ms), 0, 0)
        idle_ms = idle_setting if idle_setting > 0 else None
        answer = yield from self._send(prepared, opts, "bytes", idle_ms)
        if (
            prepared.oauth is not None
            and isinstance(answer.result, Err)
            and answer.result.error["http_status"] == 401
        ):
            answer = yield from self._retry_rejected(prepared, answer, opts, "bytes", idle_ms)
        result = answer.result
        if isinstance(result, Err):
            return answer
        meta = result.meta
        mutation = is_mutation(op)
        timeout_ms = self._timeout(opts)
        verify_target = str_field(field(op["agent"], "verify"), "operation")
        hint = f"Call {verify_target} to read the current state." if verify_target is not None else None
        secrets = prepared.secrets

        def failure(why: DownloadFailure, received: int, detail: str | None) -> Diagnostic:
            after = f"after {received} {'byte' if received == 1 else 'bytes'}"
            code = {
                "idle": "STREAM_IDLE",
                "deadline": "DEADLINE_EXCEEDED",
                "oversized": "RESPONSE_TOO_LARGE",
                "sink": "SINK_FAILED",
                "exists": "DESTINATION_EXISTS",
            }.get(why)
            if why == "idle":
                cause = f"No bytes arrived within {js_number(idle_ms if idle_ms is not None else timeout_ms)} ms {after}; the download was abandoned."
            elif why == "deadline":
                cause = f"The operation deadline (deadline_ms) expired {after}; the download was abandoned."
            elif why == "aborted":
                cause = f"The download was cancelled {after}."
            elif why == "lost":
                cause = f"The connection failed {after}, before the body ended."
            elif why == "truncated":
                declared = body_length(meta.headers) or 0
                cause = f"The body ended {after}, short of its Content-Length of {declared}."
            elif why == "oversized":
                cause = f"The body is larger than the limit of {max_bytes or 0} bytes (max_bytes); the download was abandoned {after}."
            elif why == "exists":
                cause = f"The destination file exists and overwrite is off; nothing was written and the download was abandoned {after}."
            else:
                cause = f"The sink failed ({detail or 'error'}) {after}; the download was abandoned."
            if mutation:
                error = diagnostic(
                    op["id"],
                    "UNEXPECTED_RESPONSE",
                    http_status=meta.status,
                    code=code,
                    request_id=meta.request_id,
                    retryable="never",
                    next_action=hint,
                    remediation=f"The server accepted {op['id']} (HTTP {meta.status}). {cause} The call took effect; do not repeat it.",
                    attempts=meta.attempts,
                )
                return scrub_diagnostic(error, secrets)
            local = why in ("aborted", "sink", "oversized", "deadline", "exists")
            category: Literal[
                "UPSTREAM_UNAVAILABLE", "UNEXPECTED_RESPONSE", "TRANSPORT_FAILED", "VALIDATION_FAILED"
            ] = (
                "UPSTREAM_UNAVAILABLE"
                if why in ("idle", "deadline")
                else "UNEXPECTED_RESPONSE"
                if why == "oversized"
                else "VALIDATION_FAILED"
                if why == "exists"
                else "TRANSPORT_FAILED"
            )
            if why == "idle":
                again = f"call again later or with a larger {'timeout_ms' if idle_ms is None else 'idle_timeout_ms'}"
            elif why == "deadline":
                again = "call again with a larger deadline_ms"
            elif why == "oversized":
                again = "raise max_bytes if a body this large is expected"
            elif why == "exists":
                again = "pass overwrite=True to replace the file, or choose another path, and call again"
            else:
                again = "call again"
            error = diagnostic(
                op["id"],
                category,
                http_status=meta.status,
                code=code,
                request_id=meta.request_id,
                retryable="never" if local else None,
                remediation=f"{cause} This read has no side effects; {again}.",
                attempts=meta.attempts,
            )
            return scrub_diagnostic(error, secrets)

        observer = opts.get("on_progress")
        stream = result.value.stream if isinstance(result.value, Streaming) else None
        start = DownloadStart(
            stream,
            meta,
            max_bytes,
            cast(Callable[[TransferProgress], object], observer) if callable(observer) else None,
            failure,
        )
        length = body_length(meta.headers)
        if max_bytes is not None and length is not None and length > max_bytes:
            if stream is not None:
                yield from close_stream(stream)
            return Answer(_fail(failure("oversized", 0, None)))
        return Answer(Ok(value=start, meta=meta))

    def _retry_rejected(
        self,
        prepared: Prepared,
        rejected: Answer,
        opts: Mapping[str, object],
        stream: bool | Literal["bytes"] = False,
        idle_ms: float | None = None,
    ) -> Flow[Answer]:
        """The answer to a request whose stored OAuth2 token was rejected (401):
        the refreshed token goes on the same request, which is sent once more;
        ``rejected`` stands when nothing could be refreshed."""
        if prepared.upload is not None and not prepared.upload.sendable:
            return _one_shot_spent(rejected)
        current = prepared.headers.get("Authorization")
        if prepared.oauth is None or current is None or not current.startswith("Bearer "):
            return rejected
        token = yield from self.oauth.refresh_after_rejection(prepared.oauth, current[len("Bearer ") :])
        if token is None:
            return rejected
        prepared.headers.set("Authorization", f"Bearer {token}", True)
        retried = yield from self._send(
            replace(prepared, secrets=prepared.secrets | {token}, oauth=None), opts, stream, idle_ms
        )
        return retried

    # --------------------------------------------------------- preflight

    def _validation(
        self,
        op: OperationDescriptor,
        path: Sequence[str | int],
        value: object,
        expected: str,
        remediation: str,
    ) -> Err:
        return _fail(
            diagnostic(
                op["id"],
                "VALIDATION_FAILED",
                failed_parameter=argument_path(op, path),
                received_value=envelope_value(redact_below(op, path, value), sensitive_arg(op, path)),
                expected=expected,
                remediation=remediation,
            )
        )

    def _validate_args(
        self, op: OperationDescriptor, args: dict[str, object], placeholders: bool, notes: list[PatternNote]
    ) -> Err | dict[str, object]:
        """Pre-flight validation of the args; the validated args on success.
        With ``placeholders``, an issue at (or below) a value that is a dry
        evaluation's placeholder is not a failure."""
        params = arg_params(op)
        op_id = op["id"]
        for p in params:
            if p.get("required") is True and args.get(p["name"]) is None:
                return self._validation(
                    op,
                    [p["name"]],
                    args.get(p["name"], UNSET),
                    f"a value for the required {p['location']} parameter {p['wire']}",
                    f"Pass {p['name']}; {op_id} cannot be called without it.",
                )
        body = op["body"]
        arg = body_arg(op)
        if (
            body is not None
            and body.get("required") is True
            and arg is not None
            and args.get(arg, UNSET) is UNSET
        ):
            return self._validation(op, [arg], UNSET, "a request body", f"Pass the request body as {arg}.")
        validate = _hook(op.get("request"), "validate")
        if callable(validate):
            outcome = _run_noting(validate, args, notes)
            if isinstance(outcome, Valid):
                data: object = cast(Valid[object], outcome).data
                return dict(data) if is_record(data) else args
            if not isinstance(outcome, Invalid):
                raise TypeError("the request validator returned neither Valid nor Invalid")
            issues = items_of(cast(object, outcome.issues))

            def path_of(issue: object) -> list[str | int]:
                path = field(issue, "path")
                if not is_array(path):
                    return []
                return [s for s in path if isinstance(s, str | int) and not isinstance(s, bool)]

            def pending(path: list[str | int]) -> bool:
                return placeholders and any(
                    contains_placeholder(get_path(args, [str(s) for s in path[: i + 1]]))
                    for i in range(len(path))
                )

            issue: object = None
            if placeholders:
                issue = next((i for i in issues if not pending(path_of(i))), None)
                if issue is None:
                    return args
            elif len(issues) > 0:
                issue = issues[0]
            path = path_of(issue)
            message = str_field(issue, "message") or "a valid value"
            return self._validation(
                op,
                path,
                get_path(args, [str(s) for s in path]),
                message,
                f"Fix {argument_path(op, path)} ({message}) and call again.",
            )
        # Without a validator, unknown keys are rejected so a misspelt
        # argument is never silently dropped (rpc methods without a body
        # take free-form args).
        if op["rpc"] is not None and body is None:
            return args
        allowed = {p["name"] for p in params} | {a for a, _ in merged_fields(op)}
        if arg is not None:
            allowed.add(arg)
        for key, value in args.items():
            if key not in allowed and value is not UNSET:
                names = sorted(allowed)
                listed = ", ".join(names[:20]) if len(names) > 0 else "no arguments"
                return self._validation(
                    op, [key], value, f"one of: {listed}", f"Remove {key}; {op_id} does not accept it."
                )
        return args

    def _check_key(self, op: OperationDescriptor, opts: Mapping[str, object], purpose: Purpose) -> Err | None:
        policy = op["agent"]["idempotency"]
        kind = policy.get("policy")
        fmt = str_field(policy, "format")
        key = _opt(opts, "idempotency_key")
        note_text = str_field(policy, "note")
        note = f" {note_text}" if note_text else ""
        op_id = op["id"]
        if key is UNSET or key is None:
            if purpose == "call" and kind == "caller_owned" and policy.get("persist_required") is True:
                fresh = "UUIDv4" if re.search("uuid", fmt or "", re.IGNORECASE) else "unique key"
                return _fail(
                    diagnostic(
                        op_id,
                        "VALIDATION_FAILED",
                        failed_parameter="idempotency_key",
                        expected=key_format_description(fmt),
                        remediation=(
                            f"Generate a random {fresh}, persist it with the intent of this {op_id} call, and pass "
                            "it as idempotency_key. Reuse the exact same key on every retry; a new key can apply "
                            f"the effect twice.{note}"
                        ),
                    )
                )
            return None
        if kind == "none" and not has_key_param(op):
            return None
        if kind in ("content_identity", "content_hash"):
            return None
        expected = (
            check_key_format(key, fmt if kind == "caller_owned" else None)
            if isinstance(key, str)
            else key_format_description(fmt)
        )
        if expected is not None:
            return _fail(
                diagnostic(
                    op_id,
                    "VALIDATION_FAILED",
                    failed_parameter="idempotency_key",
                    received_value=envelope_value(key, False),
                    expected=expected,
                    remediation=(
                        f"Pass idempotency_key as {expected}. Generate it once, persist it with the intent of this "
                        f"call, and reuse it on every retry.{note}"
                    ),
                )
            )
        return None

    def _confirmed(
        self,
        subject_id: str,
        subject: str,
        safety: object,
        args: object,
        confirm: object,
        preview_call: str,
        allow_true: bool,
    ) -> Err | None:
        """The confirmation rule of planning/04 for one tier: ``destructive``
        accepts True (unless ``allow_true`` is False) or a token,
        ``irreversible`` only a token issued for ``subject`` (an operation id,
        or ``macro:<name>``) and these exact args."""
        if safety not in ("destructive", "irreversible"):
            return None
        how = f"call {preview_call} with the same arguments and pass its confirmation_token as confirm"

        def required(remediation: str) -> Err:
            return _fail(
                diagnostic(
                    subject_id,
                    "CONFIRMATION_REQUIRED",
                    failed_parameter="confirm",
                    expected="a confirmation_token from preview()",
                    remediation=remediation,
                )
            )

        if confirm is True:
            if safety == "destructive" and allow_true:
                return None
            return required(f"{subject_id} is {safety}, so confirm=True is not accepted: {how}.")
        if not isinstance(confirm, str) or confirm == "":
            offer = " (or pass confirm=True)" if safety == "destructive" and allow_true else ""
            return required(f"{subject_id} is {safety}: {how}{offer}.")
        check = check_token(self.confirmation_key, confirm, subject, args, self.now())
        if check == "valid":
            return None
        if check == "expired":
            return required(
                f"The confirmation token expired (tokens last {CONFIRMATION_TTL_MS // 60000} minutes): {how}."
            )
        return required(
            f"The confirmation token was not issued by this client for {subject_id} with exactly these arguments: {how}."
        )

    def _claim_token(self, subject_id: str, token: str, bind: str | None, preview_call: str) -> Err | None:
        """Spend a valid confirmation token on the call about to be sent: its
        first use binds it to that call's replay protection, and a later use
        is accepted only as a retry under the same protection. A call without
        protection can use a token once."""
        parts = token.split(".")
        token = f"tgc1.{int(parts[1])}.{parts[2]}"
        now = self.now()
        with self._tokens_lock:
            for used, (_, expiry) in list(self._used_tokens.items()):
                if expiry <= now:
                    self._used_tokens.pop(used, None)
            previous = self._used_tokens.get(token)
            if previous is None:
                expiry = token_expiry(token)
                self._used_tokens[token] = (
                    bind,
                    float(expiry) if expiry is not None else now + CONFIRMATION_TTL_MS,
                )
                return None
        previous_bind = previous[0]
        if previous_bind is not None and previous_bind == bind:
            return None
        if previous_bind is None:
            why = "This call has no idempotency key, so a repeat can apply the effect twice"
        else:
            other = "an idempotency key" if bind is None else "another idempotency key"
            why = f"It was used with {other}; only a retry with that same key may reuse it"
        return _fail(
            diagnostic(
                subject_id,
                "CONFIRMATION_REQUIRED",
                failed_parameter="confirm",
                expected="a confirmation_token from preview()",
                remediation=(
                    f"This confirmation token was already used for one {subject_id} call. {why}. Check whether "
                    f"that call took effect; to send again, call {preview_call} and confirm with its new token."
                ),
            )
        )

    # ---------------------------------------------------------- building

    def _prepare(
        self,
        op: OperationDescriptor,
        raw_args: object,
        opts: Mapping[str, object],
        purpose: Purpose,
        url_override: str | None,
        step: StepControl | None,
    ) -> Flow[Prepared | Err]:
        maximum = self._max_response_bytes(opts)
        if type(maximum) is not int or maximum < 1 or maximum > 9_007_199_254_740_991:
            return _fail(
                diagnostic(
                    safe_id(op),
                    "VALIDATION_FAILED",
                    failed_parameter="max_response_bytes",
                    remediation="max_response_bytes must be a positive safe integer; nothing was sent.",
                )
            )
        problem = descriptor_problem(op)
        if problem is not None:
            return _fail(
                diagnostic(
                    safe_id(op),
                    "VALIDATION_FAILED",
                    failed_parameter="operation",
                    expected="a valid operation descriptor",
                    remediation=(
                        f"The operation descriptor is invalid: {problem}. Regenerate the SDK or fix the descriptor; "
                        "nothing was sent."
                    ),
                )
            )
        scope_failure = self._import_scope(op, url_override if url_override is not None else self._base_url())
        if scope_failure is not None:
            return scope_failure
        self.register(op)
        op_id = op["id"]
        if not is_record(raw_args):
            example = ", ".join(f'"{p["name"]}": ...' for p in arg_params(op)[:3])
            return _fail(
                diagnostic(
                    op_id,
                    "VALIDATION_FAILED",
                    failed_parameter="args",
                    received_value=envelope_value(raw_args, False),
                    expected="a mapping of named arguments",
                    remediation=f"Pass the arguments of {op_id} as one mapping, e.g. {{{example}}}.",
                )
            )
        if has_cycle(raw_args):
            return self._validation(
                op,
                [],
                "<cyclic value>",
                "a JSON-like value without cycles",
                "Pass arguments without circular references.",
            )
        notes: list[PatternNote] = []
        checked = self._validate_args(
            op, cast(dict[str, object], without_unset(raw_args)), purpose == "macro_preview", notes
        )
        yield from self._report_unchecked(
            safe_id(op), notes, lambda path: argument_path(op, list(path)), "VALIDATION_FAILED"
        )
        if isinstance(checked, Err):
            return checked
        args = cast(dict[str, object], normalize_files(checked))
        unsupported = unsupported_path(args)
        if unsupported is not None:
            return self._validation(
                op,
                unsupported,
                get_path(args, [str(s) for s in unsupported]),
                "JSON-like data (str, int, float, bool, None, a list or a mapping) or binary data",
                f"Pass {argument_path(op, unsupported)} as JSON-like data; it cannot be sent.",
            )
        invalid_key = self._check_key(op, opts, purpose)
        if invalid_key is not None:
            return invalid_key
        agent = op["agent"]
        safety = agent["safety"]
        if purpose == "call" and step is None:
            unconfirmed = self._confirmed(
                op_id,
                op_id,
                safety,
                args,
                _opt(opts, "confirm"),
                "preview(...)",
                _opt(opts, "allow_confirm_true") is not False,
            )
            if unconfirmed is not None:
                return unconfirmed

        method = op["method"]
        configured_auth: object = self.options.auth
        span = _span_of(opts)
        auth_start = now_ms()
        try:
            auth = yield from resolve_auth(
                field(self.api, "auth"),
                op_id,
                op["security"],
                entries_of(configured_auth),
                method,
                self._token_source,
                INSECURE_HTTP_AUTH
                if insecure_http(
                    url_override if url_override is not None else self._base_url(),
                    self.options.allow_insecure_http,
                )
                else None,
            )
        except BaseException:
            if span is not None:
                # Interrupted: by the call's deadline, else by cancellation.
                deadline = _deadline_of(opts)
                expired = deadline is not None and _monotonic_ms() >= deadline
                span.phase("auth", auth_start, {"code": "DEADLINE_EXCEEDED"} if expired else {}, not expired)
            raise
        if isinstance(auth, AuthMissing):
            failed = _fail(diagnostic(op_id, "AUTH_FAILED", remediation=auth.remediation))
            if span is not None:
                span.phase("auth", auth_start, failed.error, False)
            return failed
        if span is not None:
            span.phase("auth", auth_start, None, False)
        secrets = {s for s in auth.secrets if s != ""}
        for p in op["params"]:
            value = args.get(p["name"])
            if (
                p.get("sensitive") is True
                and isinstance(value, str | int | float)
                and not isinstance(value, bool)
            ):
                secrets.add(scalar(value))
        for path in sensitive_request_paths(op):
            found: list[str] = []
            values_at(args, split_path(path), found)
            secrets.update(found)

        url = self._build_url(op, args, auth.plan, url_override)
        if isinstance(url, Err):
            return url

        headers = HeaderBag()
        self._build_headers(op, args, opts, auth.plan, headers)
        if insecure_http(url[0], self.options.allow_insecure_http) and (
            auth.plan.headers
            or auth.plan.cookies
            or auth.plan.query
            or any(
                headers.is_secret(name) or credential_header(field(self.api, "auth"), name)
                for name in headers.to_record(False)
            )
        ):
            return _fail(diagnostic(op_id, "AUTH_FAILED", remediation=INSECURE_HTTP_AUTH))

        body = op["body"]
        try:
            value = (
                UNSET
                if is_safe_method(method) and method not in ("OPTIONS", "QUERY")
                else body_value(op, args, {p["name"] for p in arg_params(op)})
            )
            body_paths = sensitive_body_paths(op)

            def redact(display: object) -> object:
                if "" in body_paths:
                    return redact_sensitive_keys(REDACTED)
                return redact_sensitive_keys(redact_paths(display, [p for p in body_paths if p != ""]))

            encoded = encode_body(body, value, redact)
        except SerializationError as error:
            arg = body_arg(op)
            at: list[str | int] = [arg] if error.parameter == "body" and arg is not None else []
            return self._validation(
                op, at, error.value, error.expected, f"Pass {error.parameter} as {error.expected}."
            )
        if encoded.content_type:
            headers.set("Content-Type", encoded.content_type)
        observed_body = observable_body(body["encoding"] if body is not None else "json", encoded)
        upload = encoded.upload
        if upload is not None:
            upload_policy = policy_of(op)
            keyed = upload_policy in ("auto", "content_hash", "content_identity")
            confirmed = safety in ("destructive", "irreversible")
            if upload.sha256 is None and (keyed or confirmed):
                arg = body_arg(op)
                return self._validation(
                    op,
                    [arg] if arg is not None else [],
                    upload,
                    "an UploadSource with a declared sha256",
                    f"Declare the SHA-256 of the upload (UploadSource sha256) so the "
                    f"{'idempotency key' if keyed else 'confirmation'} of {op_id} binds to its bytes. "
                    "Nothing was sent.",
                )
            if upload.length is not None:
                headers.set("Content-Length", str(upload.length))

        header = key_header(op)
        if upload is not None and policy_of(op) == "content_hash":
            key: str | Err | None = upload.sha256
        else:
            key = yield from self._idempotency_key(op, args, opts, purpose, encoded.hash_material)
        if isinstance(key, Err):
            return key
        policy = policy_of(op)
        if key is not None:
            headers.set(header, key, True)
            secrets.add(key)
        elif purpose != "call" and policy in ("auto", "caller_owned"):
            headers.set(header, "<set at call time>")
        for h in auth.plan.headers:
            headers.set(h.name, h.value, h.secret)
        preview_mode = agent["preview"]
        if purpose == "server_preview" and preview_mode.get("mode") == "header":
            dry_header = str_field(preview_mode, "header")
            dry_value = str_field(preview_mode, "value")
            if dry_header is not None and dry_value is not None:
                headers.set(dry_header, dry_value)

        for name, header_value in headers.to_record(False).items():
            if not valid_header_name(name) or not valid_header_value(header_value):
                if any(h.name.lower() == name.lower() for h in auth.plan.headers):
                    return _fail(
                        diagnostic(
                            op_id,
                            "AUTH_FAILED",
                            remediation=(
                                f"The credential for header {name} contains characters not allowed in an HTTP header; "
                                "check ClientOptions.auth."
                            ),
                        )
                    )
                param = next((p for p in op["params"] if p["wire"].lower() == name.lower()), None)
                return self._validation(
                    op,
                    [param["name"]] if param is not None else [],
                    REDACTED if headers.is_secret(name) else header_value,
                    "a header value of visible ASCII characters (no line breaks)",
                    f"Header {name} cannot carry this value; remove line breaks and non-Latin-1 characters.",
                )
        confirm = _opt(opts, "confirm")
        if purpose == "call" and step is not None:
            spent = step.claim()
            if spent is not None:
                return spent
        elif purpose == "call" and isinstance(confirm, str) and safety in ("destructive", "irreversible"):
            bind = key if key is not None else "content-identity" if policy == "content_identity" else None
            spent = self._claim_token(op_id, confirm, bind, "preview(...)")
            if spent is not None:
                return spent
        hidden = [name for name, _ in auth.plan.query] + [
            p["wire"] for p in op["params"] if p["location"] == "query" and p.get("sensitive") is True
        ]
        return Prepared(
            op=op,
            args=args,
            method=method,
            url=url[0],
            display_url=url[1],
            headers=headers,
            body=encoded.body,
            observed_body=observed_body,
            display_body=encoded.display,
            key=key,
            key_header=header,
            auth_query=list(auth.plan.query),
            hidden_query=hidden,
            secrets=frozenset(secrets | set(headers.secrets())),
            oauth=auth.oauth,
            upload=upload,
        )

    def _base_url(self) -> str | None:
        configured: object = self.options.base_url
        if isinstance(configured, str):
            return configured
        servers = field(self.api, "servers")
        listed = [s for s in servers if isinstance(s, str)] if is_array(servers) else []
        return listed[0] if len(listed) > 0 else None

    def _import_scope(self, op: OperationDescriptor, target: str | None) -> Err | None:
        policy = op["agent"].get("import_policy")
        if isinstance(policy, dict) and policy.get("reviewed") is True:
            origins = field(policy, "allowed_origins")
            actual = origin_of(target) if isinstance(target, str) else None
            allowed = (
                actual is not None
                and isinstance(target, str)
                and not has_credentials(target)
                and is_array(origins)
                and any(isinstance(origin, str) and origin_of(origin) == actual for origin in origins)
            )
            if not allowed:
                return _fail(
                    diagnostic(
                        op["id"],
                        "VALIDATION_FAILED",
                        failed_parameter="base_url",
                        retryable="never",
                        remediation="The target origin is outside this operation's saved review policy. Select a reviewed server or review a separate policy for this environment. Nothing was sent.",
                    )
                )
        return None

    def _build_url(
        self, op: OperationDescriptor, args: Mapping[str, object], plan: AuthPlan, url_override: str | None
    ) -> tuple[str, str] | Err:
        op_id = op["id"]
        base = self._base_url()
        if not base:
            return _fail(
                diagnostic(
                    op_id,
                    "TRANSPORT_FAILED",
                    retryable="never",
                    remediation="No base URL is configured: set ClientOptions.base_url. Nothing was sent.",
                )
            )
        params = arg_params(op)
        if url_override is not None:
            url = url_override
            display = url_override
            if len(plan.query) > 0:
                url = with_search_params(url, plan.query, True)
                display = with_search_params(display, [(name, REDACTED) for name, _ in plan.query], False)
        else:
            unknown: list[str] = []
            missing: list[str] = []

            def path_param(wire: str) -> ParamDescriptor | None:
                for p in params:
                    if p["location"] == "path" and p["wire"] == wire:
                        return p
                for p in params:
                    if p["location"] == "path" and p["name"] == wire:
                        return p
                return None

            def substitute(match: re.Match[str]) -> str:
                p = path_param(match.group(1))
                if p is None:
                    unknown.append(match.group(1))
                    return match.group(0)
                value = args.get(p["name"])
                if value is None:
                    missing.append(p["name"])
                    return match.group(0)
                return serialize_path_param(p, value)

            template = op["path"]
            path = _PATH_FIELD.sub(substitute, template)
            if len(unknown) > 0:
                return _fail(
                    diagnostic(
                        op_id,
                        "VALIDATION_FAILED",
                        failed_parameter="operation",
                        expected="a valid operation descriptor",
                        remediation=(
                            f"The path template has a placeholder {{{unknown[0]}}} with no path parameter; "
                            "regenerate the SDK."
                        ),
                    )
                )
            if len(missing) > 0:
                p = path_param(missing[0])
                wire = p["wire"] if p is not None else missing[0]
                return self._validation(
                    op, [missing[0]], UNSET, f"a value for path parameter {wire}", f"Pass {missing[0]}."
                )
            # A path segment that is empty or a dot segment (also
            # percent-encoded) would be removed or resolved by URL parsing,
            # so the request would reach another resource: refuse it before
            # anything is built or confirmed.
            template_segments = template.split("/")
            built_segments = path.split("/")
            if len(template_segments) == len(built_segments):
                for index, segment in enumerate(built_segments):
                    segment_template = template_segments[index]
                    if "{" not in segment_template or not (segment == "" or _DOT_SEGMENT.fullmatch(segment)):
                        continue
                    found = _PATH_FIELD.search(segment_template)
                    p = path_param(found.group(1)) if found is not None else None
                    name = p["name"] if p is not None else None
                    return self._validation(
                        op,
                        [name] if name is not None else [],
                        args.get(name, UNSET) if name is not None else segment,
                        "a non-empty path segment other than . and ..",
                        f"Pass {name if name is not None else 'the path parameter'} as the identifier of one resource; "
                        f'"{segment}" would change the request path.',
                    )
            parts: list[str] = []
            shown: list[str] = []
            for p in params:
                if p["location"] != "query":
                    continue
                serialized = serialize_query_param(p, args.get(p["name"], UNSET))
                parts.extend(serialized)
                shown.extend(
                    [f"{s.split('=')[0]}={REDACTED}" for s in serialized]
                    if p.get("sensitive") is True
                    else serialized
                )
            for name, value in plan.query:
                parts.append(f"{enc(name)}={enc(value)}")
                shown.append(f"{enc(name)}={REDACTED}")
            root = base.rstrip("/")

            def join(listed: list[str]) -> str:
                return f"{'&' if '?' in path else '?'}{'&'.join(listed)}" if len(listed) > 0 else ""

            url = f"{root}{path}{join(parts)}"
            display = f"{root}{path}{join(shown)}"
        if not _valid_url(url):
            return _fail(
                diagnostic(
                    op_id,
                    "TRANSPORT_FAILED",
                    retryable="never",
                    remediation=(
                        "The base URL is not a valid absolute http(s) URL without credentials: fix "
                        "ClientOptions.base_url. Nothing was sent."
                    ),
                )
            )
        scope_failure = self._import_scope(op, url)
        if scope_failure is not None:
            return scope_failure
        return url, display

    def _build_headers(
        self,
        op: OperationDescriptor,
        args: Mapping[str, object],
        opts: Mapping[str, object],
        plan: AuthPlan,
        headers: HeaderBag,
    ) -> None:
        accept = list(
            dict.fromkeys(
                str(r.get("media_type"))
                for r in op["responses"]
                if is_record(r) and r.get("kind") == "success" and isinstance(r.get("media_type"), str)
            )
        )
        if len(accept) > 0:
            headers.set("Accept", ", ".join(accept))
        api_name = str_field(self.api, "name") or "api"
        api_version = str_field(self.api, "version") or "0"
        headers.set("X-Tungsten-Runtime", f"tungsten-py/{RUNTIME_VERSION} {api_name}-sdk/{api_version}")
        headers.set("X-Tungsten-Operation", op["id"])
        tungsten = str_field(self.api, "tungsten_version") or RUNTIME_VERSION
        headers.set("User-Agent", f"{api_name}-sdk/{api_version} tungsten/{tungsten} (python)")
        for p in op["params"]:
            constant = p.get("constant")
            if p.get("role") == "constant" and p["location"] == "header" and isinstance(constant, str):
                headers.set(p["wire"], constant, p.get("sensitive") is True)
        for extra in (cast(object, self.options.headers), _opt(opts, "headers")):
            if not is_record(extra):
                continue
            for name, value in extra.items():
                if isinstance(value, str):
                    headers.set(name, value, looks_sensitive(name))
        cookies: list[str] = []
        existing = headers.get("Cookie")
        if existing is not None:
            cookies.append(existing)
        for p in arg_params(op):
            value = args.get(p["name"])
            if value is None:
                continue
            if p["location"] == "header":
                headers.set(p["wire"], serialize_header_param(p, value), p.get("sensitive") is True)
            elif p["location"] == "cookie":
                cookies.append(serialize_cookie_param(p, value))
        cookies.extend(f"{name}={value}" for name, value in plan.cookies)
        # Cookies are session material: the whole header is always redacted.
        if len(cookies) > 0:
            headers.set("Cookie", "; ".join(cookies), True)

    def _idempotency_key(
        self,
        op: OperationDescriptor,
        args: Mapping[str, object],
        opts: Mapping[str, object],
        purpose: Purpose,
        hash_material: str | bytes | None,
    ) -> Flow[str | Err | None]:
        policy = policy_of(op)
        given = _opt(opts, "idempotency_key")
        supplied = given if isinstance(given, str) else None
        if policy == "content_identity":
            return None
        if policy == "content_hash":
            return None if hash_material is None else sha256_hex(hash_material)
        if policy == "caller_owned":
            return supplied
        if policy == "none":
            return supplied if has_key_param(op) else None
        if supplied is not None:
            return supplied
        if purpose != "call":
            return None
        logical_id = sha256_hex(canonical_json(args))
        try:
            key = yield from store_reserve(self.store, op["id"], logical_id, str(uuid.uuid4()))
            if not isinstance(key, str) or not key:
                raise ValueError("store returned an invalid key")
            return key
        except Exception as error:
            return _fail(
                diagnostic(
                    op["id"],
                    "TRANSPORT_FAILED",
                    retryable="never",
                    remediation=(
                        f"The idempotency store failed ({describe_error(error)}), so the call was not sent rather "
                        "than risk a second key for the same intent. Fix or replace ClientOptions.idempotency_store."
                    ),
                )
            )

    def _token_source(self, client: OAuth2Client) -> Flow[str]:
        if client.authorization_code:
            token = yield from self.oauth.token(client.scheme)
            return token
        cached = self._token_cache.get(client.scheme)
        if cached is not None and cached[1] > time.time() * 1000 + 30_000:
            return cached[0]
        token = yield from shared(f"oauth2:{client.scheme}", lambda: self._fetch_token(client))
        return token

    def _fetch_token(self, client: OAuth2Client) -> Flow[str]:
        if insecure_http(client.token_url, self.options.allow_insecure_http):
            raise TokenError(INSECURE_HTTP_AUTH)
        name = client.scheme
        form = [("grant_type", "client_credentials")]
        if len(client.scopes) > 0:
            form.append(("scope", " ".join(client.scopes)))
        basic = b64(utf8(f"{enc(client.client_id)}:{enc(client.client_secret)}"))
        outcome = yield from send(
            AttemptRequest(
                url=client.token_url,
                method="POST",
                headers={
                    "Content-Type": "application/x-www-form-urlencoded",
                    "Accept": "application/json",
                    "Authorization": f"Basic {basic}",
                },
                body=form_text(form).encode("ascii"),
                timeout_ms=bounded(self.options.timeout_ms, _DEFAULT_TIMEOUT_MS, 1),
                max_response_bytes=_MAX_CLIENT_TOKEN_BYTES,
            )
        )
        if isinstance(outcome, Answered) and outcome.refused_coding is not None:
            raise TokenError(
                f"The OAuth2 token endpoint for {name} answered with {outcome.refused_coding}, which this runtime "
                "does not decode; check the token URL and any proxy in front of it."
            )
        if isinstance(outcome, Answered) and outcome.body_failure == "oversized":
            raise TokenError(
                f"The OAuth2 token endpoint for {name} returned a response larger than {_MAX_CLIENT_TOKEN_BYTES} bytes."
            )
        if not isinstance(outcome, Answered) or outcome.body is None:
            raise TokenError(
                f"The OAuth2 token endpoint for {name} could not be reached; check network access and the token URL."
            )
        if not 200 <= outcome.status <= 299:
            raise TokenError(
                f"The OAuth2 token endpoint for {name} answered HTTP {outcome.status}; check client_id, "
                "client_secret and scopes."
            )
        decoded = decode_body(outcome.body, outcome.headers, "application/json")
        token = get_path(decoded.value, "access_token")
        if not isinstance(token, str) or token == "":
            raise TokenError(f"The OAuth2 token endpoint for {name} returned no access_token.")
        expires_in = get_path(decoded.value, "expires_in")
        lifetime = (
            float(expires_in) * 1000 if is_number(expires_in) and math.isfinite(expires_in) else 3_600_000
        )
        self._token_cache[name] = (token, time.time() * 1000 + lifetime)
        return token

    def _forget_token(self, authorization: str | None) -> None:
        """Drop the cached client-credentials token a request the API answered
        with 401 carried, so the next call fetches a new one; a token cached
        meanwhile stays."""
        for name, entry in list(self._token_cache.items()):
            if authorization == f"Bearer {entry[0]}" and self._token_cache.get(name) is entry:
                self._token_cache.pop(name, None)

    # ----------------------------------------------------------- sending

    def _send(
        self,
        prepared: Prepared,
        opts: Mapping[str, object],
        stream: bool | Literal["bytes"] = False,
        idle_ms: float | None = None,
    ) -> Flow[Answer]:
        op = prepared.op
        retries = self._retry_options(op)
        mutation = is_mutation(op)
        protected = has_replay_protection(op, prepared.key)
        timeout_ms = self._timeout(opts)
        deadline = _deadline_of(opts)
        span = _span_of(opts)
        changes = _changes_of(opts)
        attempts = 0
        previous_mutation_failure: Answer | None = None
        while True:
            if deadline is not None and _monotonic_ms() >= deadline:
                return (
                    prepared.unknown
                    or previous_mutation_failure
                    or Answer(_deadline_failure(op["id"], "before the request could be sent"))
                )
            attempts += 1
            ctx = RequestContext(
                operation=op,
                attempt=attempts,
                method=prepared.method,
                url=prepared.display_url,
                headers=prepared.headers.to_record(True),
                body=prepared.observed_body,
            )
            headers = yield from self._before_request(ctx, prepared)
            if insecure_http(prepared.url, self.options.allow_insecure_http) and any(
                credential_header(
                    field(self.api, "auth"),
                    name,
                    preserved_idempotency=prepared.key is not None
                    and name.lower() == prepared.key_header.lower()
                    and value == prepared.key,
                )
                for name, value in headers.items()
            ):
                return (
                    prepared.unknown
                    or previous_mutation_failure
                    or Answer(_fail(diagnostic(op["id"], "AUTH_FAILED", remediation=INSECURE_HTTP_AUTH)))
                )
            queue_start = now_ms()
            try:
                admitted = yield from self._admit(op, prepared.url, stream, deadline)
            except BaseException:
                if span is not None and self.scheduler is not None:
                    span.phase("queue", queue_start, {}, True, attempt=span.attempt + 1, reason="cancelled")
                raise
            if isinstance(admitted, Rejection):
                if deadline is not None and _monotonic_ms() >= deadline:
                    expired = _deadline_failure(op["id"], "while the request waited for capacity")
                    if span is not None:
                        span.phase(
                            "queue",
                            queue_start,
                            expired.error,
                            False,
                            attempt=span.attempt + 1,
                            reason="deadline",
                        )
                    return prepared.unknown or previous_mutation_failure or Answer(expired)
                refused = self._rejected(op, admitted, stream is True)
                if span is not None:
                    span.phase(
                        "queue",
                        queue_start,
                        refused,
                        refused.get("code") is None,
                        attempt=span.attempt + 1,
                        reason=_queue_reason(refused),
                    )
                return prepared.unknown or previous_mutation_failure or Answer(_fail(refused))
            if admitted is not None and span is not None:
                span.phase("queue", queue_start, None, False, attempt=span.attempt + 1, reason="admitted")
            attempt_number = span.next_attempt() if span is not None else 0
            attempt_start = span.attempt_start(attempt_number) if span is not None else 0.0
            if admitted is not None and attempts == 1 and self.scheduler is not None:
                self.scheduler.record_call(self._scope_key(prepared.url))
            handed_off = False
            upload = prepared.upload
            sending = upload.attempt() if upload is not None else None
            try:
                # Redirects are never followed by the HTTP client: it would forward
                # credential headers to another origin. A read follows same-origin
                # redirects here; a mutation follows none.
                outcome = yield from send(
                    AttemptRequest(
                        prepared.url,
                        prepared.method,
                        headers,
                        sending if sending is not None else prepared.body,
                        timeout_ms,
                        stream,
                        idle_ms,
                        deadline,
                        self._max_response_bytes(opts),
                        prepared.display_url,
                    )
                )
                outcome = _mark_deadline(outcome, deadline)
                if span is not None and outcome is CANCELLED_SEND:
                    # The task was cancelled: the rest of the flow runs without I/O.
                    span.cancel()
                current_url, current_method = prepared.url, prepared.method
                current_body: bytes | UploadAttempt | None = sending if sending is not None else prepared.body
                hops = 0
                # Set when a redirect is not followed because the one-shot upload cannot be sent again.
                unreplayed = False
                while (
                    not self._redirects_disabled
                    and not mutation
                    and hops < _MAX_REDIRECTS
                    and isinstance(outcome, Answered)
                    and outcome.body_failure != "oversized"
                    and outcome.status in _REDIRECT_STATUSES
                ):
                    target = self._redirect_target(prepared, current_url, outcome.headers.get("location"))
                    if target is None:
                        break
                    rewrite = outcome.status not in (307, 308) and current_method not in ("GET", "HEAD")
                    # A streamed body is read again for the redirect, never replayed from a spent one-shot source.
                    if upload is not None and not rewrite and not upload.sendable:
                        unreplayed = True
                        break
                    sending = upload.attempt() if upload is not None and not rewrite else None
                    current_url = target[0]
                    current_method = "GET" if rewrite else current_method
                    current_body = None if rewrite else sending if sending is not None else current_body
                    ctx.url = target[1]
                    ctx.method = current_method
                    hop_headers = {
                        k: v
                        for k, v in headers.items()
                        if not (rewrite and k.lower() in ("content-type", "content-length"))
                    }
                    outcome = yield from send(
                        AttemptRequest(
                            current_url,
                            current_method,
                            hop_headers,
                            current_body,
                            timeout_ms,
                            stream,
                            idle_ms,
                            deadline,
                            self._max_response_bytes(opts),
                            target[1],
                        )
                    )
                    outcome = _mark_deadline(outcome, deadline)
                    hops += 1
                # The read that shows whether an unprotected mutation took effect
                # is only needed to explain an unknown outcome or a failure, so
                # it is looked up (over the whole registry) only then.
                check = (
                    self._outcome_check(op, prepared.args)
                    if mutation
                    and not protected
                    and not (
                        isinstance(outcome, Answered)
                        and outcome.body is not None
                        and 200 <= outcome.status <= 299
                    )
                    else None
                )
                call_ctx = CallContext(self.api, op, prepared.key, prepared.key_header, attempts, check)
                rejected = _upload_failure(op, call_ctx, sending, mutation) if sending is not None else None
                if rejected is not None:
                    answer = Answer(rejected)
                else:
                    answer = yield from self._classify(
                        call_ctx, prepared, outcome, ctx, timeout_ms, unreplayed
                    )
                if admitted is not None:
                    failure = answer.result.error if isinstance(answer.result, Err) else None
                    if failure is not None and failure["category"] == "RATE_LIMITED":
                        admitted.settle(failure["retry_after_ms"], limited=True)
                    elif isinstance(outcome, Answered | Streaming):
                        admitted.settle(None, limited=False)
                    # An open event stream or download keeps its capacity until it is closed.
                    value = answer.result.value if isinstance(answer.result, Ok) else None
                    if isinstance(value, Streaming) and hasattr(value.stream, "on_close"):
                        value.stream.on_close = admitted.release  # type: ignore[attr-defined]
                        handed_off = True
            finally:
                if admitted is not None and not handed_off:
                    admitted.release()
            if isinstance(outcome, Answered) and outcome.status == 401:
                self._forget_token(prepared.headers.get("Authorization"))
            result = answer.result
            received = outcome.received if isinstance(outcome, Answered) and rejected is None else None
            if span is not None:
                if isinstance(result, Ok):
                    span.attempt_end(attempt_number, attempt_start, None, False, result.meta.status)
                else:
                    span.attempt_end(
                        attempt_number, attempt_start, result.error, False, result.error["http_status"]
                    )
            if isinstance(result, Ok):
                prepared.unknown = None
                if mutation and changes is not None:
                    changes.unknown = changes.lost = None
                    # Who reads a stream or download knows that it was accepted.
                    if not isinstance(result.value, Streaming):
                        changes.applied.append(op["id"])
                return replace(answer, request_url=current_url, received=received)
            error = scrub_diagnostic(result.error, prepared.secrets)
            final = Answer(_fail(error, result.partial), answer.raw, received=received)
            # The server cannot have processed this attempt: it was not sent, or
            # its upload was abandoned before the last byte.
            unprocessed = rejected is not None or isinstance(outcome, NotSent)
            if (
                mutation
                and error["category"] == "OUTCOME_UNKNOWN"
                and (prepared.unknown is None or not unprocessed)
            ):
                prepared.unknown = final
                if changes is not None:
                    changes.unknown, changes.lost = error, final
            # An answer that ends the call by itself is returned as it is.
            done = prepared.unknown if prepared.unknown is not None and unprocessed else final
            if attempts > retries.max or error["category"] not in _RETRY_CATEGORIES:
                return done
            if error["retryable"] in ("never", "after_remediation"):
                return done
            if mutation and not protected:
                return done
            if prepared.upload is not None and not prepared.upload.sendable:
                return _one_shot_spent(done)
            retry_after = error["retry_after_ms"]
            if retries.honor_retry_after and retry_after is not None:
                if retry_after > retries.max_ms:
                    return done
                delay = float(retry_after)
            else:
                ceiling = min(retries.max_ms, retries.base_ms * 2 ** (attempts - 1))
                source = self.options.random
                rnd = bounded(source(), 0.5, 0, 1) if callable(source) else random.random()
                if retries.jitter == "none":
                    delay = ceiling
                elif retries.jitter == "equal":
                    delay = ceiling / 2 + rnd * ceiling / 2
                else:
                    delay = rnd * ceiling
            # Callers sharing a quota share one retry budget. An answer that asked for the
            # attempt it refuses does not settle what became of an earlier one.
            if self.scheduler is not None and not self.scheduler.allow_retry(self._scope_key(prepared.url)):
                return prepared.unknown or done
            for m in self._middleware():
                yield from observe(_hook(m, "on_retry"), ctx, error)
            if mutation:
                previous_mutation_failure = done
            # A retry that could not start before the deadline is not waited for.
            if deadline is not None and _monotonic_ms() + delay >= deadline:
                if span is not None:
                    span.phase(
                        "retry_backoff",
                        now_ms(),
                        {"code": "DEADLINE_EXCEEDED"},
                        False,
                        attempt=attempt_number,
                    )
                return prepared.unknown or done
            backoff_start = now_ms()
            try:
                yield from sleep(delay)
            except BaseException:
                if span is not None:
                    span.phase("retry_backoff", backoff_start, {}, True, attempt=attempt_number)
                raise
            if span is not None:
                span.phase("retry_backoff", backoff_start, None, False, attempt=attempt_number)

    def _admit(
        self, op: OperationDescriptor, url: str, stream: bool | Literal["bytes"], deadline: float | None
    ) -> Flow[Permit | Rejection | None]:
        """Wait for scheduler capacity for one attempt: None without a
        scheduler, a ``Rejection`` (nothing is sent) when none was given."""
        scheduler = self.scheduler
        if scheduler is None:
            return None
        source = self.options.random
        rnd: Callable[[], float] = (
            (lambda: bounded(source(), 0.5, 0, 1)) if callable(source) else random.random
        )
        key = self._scope_key(url)
        # A download holds an ordinary request's capacity until it is closed.
        admitted = yield from acquire(scheduler, key, "stream" if stream is True else "call", rnd, deadline)
        return cast(Permit | Rejection, admitted)

    def _scope_key(self, url: str) -> str:
        return "" if self.scheduler is None else self.scheduler.scope_key(url, self.options.tenant)

    @staticmethod
    def _rejected(op: OperationDescriptor, rejection: Rejection, stream: bool) -> Diagnostic:
        what = "event streams" if stream else "requests"
        limit = "max_streams" if stream else "max_active"
        if rejection.reason == "full":
            return diagnostic(
                op["id"],
                "RATE_LIMITED",
                code="QUEUE_FULL",
                remediation=f"The client's queue of {what} waiting for capacity is full (SchedulerOptions.max_queued); nothing was sent. Retry after calls in flight finish, or raise max_queued or {limit}.",
            )
        if rejection.reason == "timeout":
            return diagnostic(
                op["id"],
                "RATE_LIMITED",
                code="QUEUE_TIMEOUT",
                remediation=f"No capacity for {what} became free within the queue wait (SchedulerOptions.max_queue_ms) or the call's deadline; nothing was sent. Retry later, or raise max_queue_ms or {limit}.",
            )
        if rejection.reason == "paused":
            return diagnostic(
                op["id"],
                "RATE_LIMITED",
                code="RATE_LIMIT_PAUSED",
                retry_after_ms=rejection.retry_after_ms,
                remediation="An earlier call sharing this quota was rate limited, and the pause outlasts this call's queue wait or deadline; nothing was sent. Wait retry_after_ms before calling again.",
            )
        if rejection.reason == "closed":
            return diagnostic(
                op["id"],
                "TRANSPORT_FAILED",
                code="SCHEDULER_CLOSED",
                retryable="never",
                remediation="The request scheduler was closed (shutdown); nothing was sent. Use a client with an open scheduler.",
            )
        return diagnostic(
            op["id"],
            "TRANSPORT_FAILED",
            retryable="never",
            remediation="The caller cancelled the call while it waited for capacity; nothing was sent.",
        )

    def _outcome_check(self, op: OperationDescriptor, args: Mapping[str, object]) -> OutcomeCheck | None:
        """How to find out whether ``op`` (a mutation without replay
        protection) took effect after its answer was lost: its verification
        hook when it can be called without the lost response, else a
        registered read of the same resource."""
        sent = sent_arguments(op, args)
        hook = field(op["agent"], "verify")
        target = str_field(hook, "operation")
        if target is not None and verify_callable(hook):
            scope: Scope = {"args": with_wire_names(op, args)}
            hook_args = field(hook, "args")
            evaluated = evaluate_expr({} if hook_args is UNSET or hook_args is None else hook_args, scope)
            call = f"{target}{with_arguments(evaluated)}"
            # `expect` is what a successful call leaves behind; references to
            # the call's arguments are known, references to its response not.
            lost: list[str] = []

            def resolve(node: object, depth: int = 0) -> object:
                if depth > 32:
                    return None
                if isinstance(node, str) and node.startswith("$response"):
                    rest = node[len("$response") :]
                    lost.append((rest[1:] if rest.startswith(".") else rest) or "body")
                    return f"<{node[1:]}>"
                if isinstance(node, str) and node.startswith("$"):
                    value = resolve_ref(node, scope)
                    return f"<{node[1:]}>" if value is UNSET or value is None else value
                if is_array(node):
                    return [resolve(item, depth + 1) for item in node]
                if is_record(node):
                    return {k: resolve(v, depth + 1) for k, v in node.items()}
                return node

            expect_value = field(hook, "expect")
            expect: object = resolve(expect_value) if is_record(expect_value) else NOTHING
            fields = list(entries_of(expect))
            if len(fields) == 0:
                shows = f"whether it shows {change_of(op)}"
            elif len(lost) > 0:
                shows = (
                    f"whether {' and '.join(fields)} holds what {op['id']} creates, matching the arguments you sent"
                    f"{sent} (its {', '.join(dict.fromkeys(lost))} was in the lost response)"
                )
            else:
                shows = f"whether {describe_predicate(expect)}"
            return OutcomeCheck(call, shows)
        read = self._resource_read(op, args)
        if read is None:
            return None
        return OutcomeCheck(f"{read[0]}{with_arguments(read[1])}", f"whether it shows {change_of(op)}")

    def _resource_read(
        self, op: OperationDescriptor, args: Mapping[str, object]
    ) -> tuple[str, dict[str, object]] | None:
        """A registered read of the resource ``op`` changes: a GET whose path is
        the longest prefix of ``op``'s path, never the API root, whose
        required parameters are all path parameters ``op`` was called with.
        Candidates on one path are taken in id order."""
        if op["rpc"] is not None:
            return None
        known: dict[str, object] = {}
        for p in op["params"]:
            if p["location"] == "path" and args.get(p["name"]) is not None:
                known[p["wire"]] = args[p["name"]]
        segments = op["path"].split("/")

        def root(segment: str) -> bool:
            return segment in ("", "api") or _ROOT_SEGMENT.fullmatch(segment) is not None

        reads = sorted(
            (
                r
                for r in self.registry.values()
                if r is not op
                and descriptor_problem(r) is None
                and r["method"] == "GET"
                and safety_of(r) == "read_only"
                and r["rpc"] is None
            ),
            key=lambda r: r["id"],
        )
        for end in range(len(segments), 0, -1):
            prefix = segments[:end]
            if all(root(s) for s in prefix):
                break
            path = "/".join(prefix)
            for read in reads:
                if read["path"] != path:
                    continue
                params = arg_params(read)
                if not all(
                    p["location"] == "path" and p["wire"] in known
                    for p in params
                    if p.get("required") is True
                ):
                    continue
                read_args = {
                    p["wire"]: known[p["wire"]]
                    for p in params
                    if p["location"] == "path" and p["wire"] in known
                }
                return read["id"], read_args
        return None

    def _redirect_target(
        self, prepared: Prepared, current: str, location: str | None
    ) -> tuple[str, str] | None:
        """The URL a read's redirect points to, when it stays on the request's
        origin, with the auth query re-applied; None for any other origin."""
        if not location:
            return None
        origin = origin_of(current)
        try:
            target = urljoin(current, location)
        except ValueError:
            return None
        if origin is None or origin_of(target) != origin or has_credentials(target):
            return None
        if len(prepared.auth_query) > 0:
            target = with_search_params(target, prepared.auth_query, True)
        shown = target
        hidden = [(name, REDACTED) for name in prepared.hidden_query if name in query_names(target)]
        if len(hidden) > 0:
            shown = with_search_params(target, hidden, False)
        return target, shown

    def _before_request(self, ctx: RequestContext, prepared: Prepared) -> Flow[dict[str, str]]:
        """Run ``on_request`` with redacted headers; headers a middleware adds
        or changes (other than redacted ones) are applied to the request."""
        real = prepared.headers.to_record(False)
        shown = dict(ctx.headers)
        for m in self._middleware():
            yield from observe(_hook(m, "on_request"), ctx)
        seen: object = ctx.headers
        if not is_record(seen):
            return real
        lower = {k.lower(): k for k in real}
        for name, value in list(seen.items()):
            if not isinstance(value, str) or value == REDACTED or shown.get(name) == value:
                continue
            if not valid_header_name(name) or not valid_header_value(value):
                continue
            existing = lower.get(name.lower())
            if existing is not None and prepared.headers.is_secret(existing):
                continue
            if existing is not None:
                del real[existing]
            real[name] = value
        return real

    def _after_response(
        self, ctx: RequestContext, prepared: Prepared, status: int, headers: Mapping[str, str]
    ) -> Flow[None]:
        hooks = [h for h in (_hook(m, "on_response") for m in self._middleware()) if callable(h)]
        if len(hooks) == 0:
            return
        shown = {k: scrub_text(v, prepared.secrets) for k, v in headers.items()}
        for hook in hooks:
            yield from observe(hook, ctx, status, dict(shown))

    def _classify(
        self,
        call_ctx: CallContext,
        prepared: Prepared,
        outcome: Answered | Streaming | NotSent | Lost | TimedOut,
        ctx: RequestContext,
        timeout_ms: float,
        unreplayed: bool = False,
    ) -> Flow[Answer]:
        op = prepared.op
        op_id = op["id"]
        mutation = is_mutation(op)
        attempts = call_ctx.attempts
        waited = js_number(timeout_ms)
        if isinstance(outcome, NotSent):
            return Answer(
                _fail(
                    diagnostic(
                        op_id,
                        "TRANSPORT_FAILED",
                        remediation=(
                            f"The request could not be delivered ({outcome.detail}), so the server did not receive "
                            "it. Check base_url and network access, then call again."
                        ),
                        attempts=attempts,
                    )
                )
            )
        if isinstance(outcome, Lost):
            cause = f"The connection failed before a response arrived ({outcome.detail})."
            return Answer(
                _fail(
                    outcome_unknown(call_ctx, cause)
                    if mutation
                    else diagnostic(
                        op_id,
                        "TRANSPORT_FAILED",
                        remediation=f"{cause} This read has no side effects; call again.",
                        attempts=attempts,
                    )
                )
            )
        if isinstance(outcome, TimedOut) and outcome.deadline:
            cause = "The operation deadline expired before a response arrived."
            return Answer(
                _fail(
                    outcome_unknown(call_ctx, cause)
                    if mutation
                    else diagnostic(
                        op_id,
                        "UPSTREAM_UNAVAILABLE",
                        code="DEADLINE_EXCEEDED",
                        retryable="never",
                        remediation=f"{cause} This read has no side effects; call again with a larger deadline_ms.",
                        attempts=attempts,
                    )
                )
            )
        if isinstance(outcome, TimedOut):
            cause = f"No response arrived within {waited} ms."
            return Answer(
                _fail(
                    outcome_unknown(call_ctx, cause)
                    if mutation
                    else diagnostic(
                        op_id,
                        "UPSTREAM_UNAVAILABLE",
                        remediation=(
                            f"{cause} This read has no side effects; call again later or with a larger timeout_ms."
                        ),
                        attempts=attempts,
                    )
                )
            )
        status, headers = outcome.status, outcome.headers
        yield from self._after_response(ctx, prepared, status, headers)
        request_id = request_id_of(headers)
        retry_after = parse_retry_after(headers.get("retry-after"), self.now())
        declared = match_response(op["responses"], status)
        declared_media = str_field(declared, "media_type")
        success = 200 <= status <= 299 or (
            declared is not None and declared.get("kind") == "success" and 100 <= status <= 399
        )
        # A status the descriptor declares (exactly or by class) is classified as declared. With
        # redirects disabled, a 3xx it does not declare is a refused redirect, never a success.
        refused_redirect = (
            self._redirects_disabled
            and 300 <= status <= 399
            and (declared is None or declared.get("status") == "default")
        )
        success = success and not refused_redirect
        verify_target = str_field(field(op["agent"], "verify"), "operation")
        hint = f"Call {verify_target} to read the current state." if verify_target is not None else None

        if isinstance(outcome, Streaming):
            meta = ResponseMeta(
                status=status, headers=dict(headers), request_id=request_id, attempts=attempts
            )
            return Answer(Ok(value=outcome, meta=meta))
        if outcome.body_failure == "oversized":
            after = (
                "The call may have taken effect; inspect API state before retrying."
                if mutation
                else "The read is incomplete."
            )
            cause = (
                f"The response uses {outcome.refused_coding}, which this runtime does not decode; its body was not read."
                if outcome.refused_coding is not None
                else "Response exceeded maxResponseBytes and was abandoned."
            )
            return Answer(
                _fail(
                    diagnostic(
                        op_id,
                        "UNEXPECTED_RESPONSE",
                        code="RESPONSE_TOO_LARGE",
                        http_status=status,
                        request_id=request_id,
                        retryable="never",
                        next_action=hint,
                        remediation=f"{cause} {after}",
                        attempts=attempts,
                    )
                )
            )
        if success and outcome.body is None:
            failure = outcome.body_failure or "broken"
            if not mutation:
                return Answer(
                    _fail(
                        diagnostic(
                            op_id,
                            "UPSTREAM_UNAVAILABLE",
                            http_status=status,
                            request_id=request_id,
                            retryable="after_delay",
                            remediation=f"The response body was cut off ({failure}). This read has no side effects; call again.",
                            attempts=attempts,
                        )
                    )
                )
            return Answer(
                _fail(
                    diagnostic(
                        op_id,
                        "UNEXPECTED_RESPONSE",
                        http_status=status,
                        request_id=request_id,
                        retryable="never",
                        remediation=(
                            f"The server accepted {op_id} (HTTP {status}) but the response body was cut off "
                            f"({failure}). The call took effect; do not repeat it."
                        ),
                        next_action=hint,
                        attempts=attempts,
                    )
                )
            )
        data = outcome.body or b""
        if not success:
            if status == 0 or 300 <= status <= 399:
                location = headers.get("location")
                to = f" to {location[:200]}" if location else ""
                remediation = (
                    f"The server answered with a redirect{to}. Redirects are never followed on mutations; check "
                    "base_url (scheme, host, trailing slash). Whether the call took effect is unknown only if the "
                    "server applied it before redirecting."
                    if mutation
                    else f"The server answered with a redirect{to}. Redirects are disabled; check redirects and base_url."
                    if self._redirects_disabled
                    else f"The server answered with a redirect{to} that would need the upload body sent again. The "
                    "body is one-shot and was already read, so it cannot be re-sent and the redirect was not "
                    "followed; pass UploadSource.recreatable(...) so it can be read again, or call the redirect "
                    "target directly."
                    if unreplayed
                    else f"The server answered with a redirect{to} that leaves the API's origin (or too many "
                    "redirects). It is not followed, so credentials never leave the API's host; check base_url."
                )
                return Answer(
                    _fail(
                        diagnostic(
                            op_id,
                            "UNEXPECTED_RESPONSE",
                            http_status=status or None,
                            request_id=request_id,
                            remediation=remediation,
                            next_action=hint if mutation else None,
                            attempts=attempts,
                        )
                    )
                )
            decoded = decode_body(data, headers, declared_media)
            return Answer(_fail(classify_error(call_ctx, status, headers, decoded, retry_after)))

        decoded = decode_body(data, headers, declared_media)
        configured_mode: object = self.options.validate_responses
        mode = configured_mode if configured_mode in ("off", "strict") else "warn"
        listed = field(op["agent"], "sensitive_response_fields")
        sensitive = [f for f in listed if isinstance(f, str)] if is_array(listed) else []
        after_effect = " The call took effect; do not repeat it." if mutation else ""
        problem: Diagnostic | None = None
        value: object = decoded.value
        validate = _hook(op.get("response"), "validate")
        if decoded.invalid_json:
            problem = diagnostic(
                op_id,
                "UNEXPECTED_RESPONSE",
                http_status=status,
                request_id=request_id,
                failed_parameter="response",
                expected="a JSON Lines body" if decoded.jsonl else "a JSON body",
                remediation=(
                    f"The success response announced JSON Lines but line {decoded.bad_line} did not parse.{after_effect}"
                    if decoded.jsonl
                    else f"The success response announced JSON but did not parse.{after_effect}"
                ),
                attempts=attempts,
            )
        elif mode != "off" and callable(validate) and not decoded.empty:
            notes: list[PatternNote] = []
            try:
                checked = _run_noting(validate, decoded.value, notes)
            except Exception as error:
                checked = Invalid(
                    issues=[{"path": [], "message": f"the response schema failed ({describe_error(error)})"}]
                )
            yield from self._report_unchecked(
                op_id,
                notes,
                lambda path: "response" + "".join(f"[{s}]" if isinstance(s, int) else f".{s}" for s in path),
                "UNEXPECTED_RESPONSE",
                prepared.secrets,
            )
            if isinstance(checked, Valid):
                value = cast(Valid[object], checked).data
            else:
                issues = items_of(cast(object, checked.issues)) if isinstance(checked, Invalid) else ()
                issue = issues[0] if len(issues) > 0 else None
                path = [str(s) for s in items_of(field(issue, "path"))]
                message = str_field(issue, "message") or "a valid response"
                path_text = "".join(f"[{s}]" if _DIGITS.fullmatch(s) else f".{s}" for s in path)
                kept = (
                    " The decoded body is in the result's partial; store any value shown only once from it before "
                    "anything else."
                    if mutation and mode == "strict"
                    else ""
                )
                problem = diagnostic(
                    op_id,
                    "UNEXPECTED_RESPONSE",
                    http_status=status,
                    request_id=request_id,
                    failed_parameter=f"response{path_text}",
                    received_value=envelope_value(
                        get_path(redact_paths(decoded.value, sensitive), path),
                        any(looks_sensitive(s) for s in path),
                    ),
                    expected=message,
                    remediation=(
                        f"The success response does not match the API description at response{path_text} "
                        f"({message}).{after_effect}{kept}"
                    ),
                    attempts=attempts,
                )
        if problem is not None:
            scrubbed = scrub_diagnostic(problem, prepared.secrets)
            # The effect of a mutation happened: its body is never dropped,
            # since it can hold the only copy of a value (a one-time secret).
            if mode == "strict":
                partial = decoded.value if mutation and not decoded.invalid_json else None
                return Answer(_fail(scrubbed, partial), decoded.value)
            yield from self._emit(scrubbed)
        meta = ResponseMeta(status=status, headers=dict(headers), request_id=request_id, attempts=attempts)
        return Answer(
            Ok(value=None if value is UNSET else value, meta=meta, sensitive_fields=tuple(sensitive)),
            decoded.value,
        )

    # ----------------------------------------------------------- preview

    def _preview(
        self, op: OperationDescriptor, args: object, opts: Mapping[str, object]
    ) -> Flow[Ok[PreviewResult] | Err]:
        # A server preview changes nothing.
        opts = {k: v for k, v in opts.items() if k != _CHANGES}
        prepared = yield from self._prepare(op, args, opts, "preview", None, None)
        if isinstance(prepared, Err):
            return prepared
        p = prepared
        agent = op["agent"]
        effects: list[str] = []
        confirmation = field(agent, "confirmation")
        message = str_field(confirmation, "message")
        if message:
            effects.append(interpolate(message, p.args, op))
        note = str_field(agent, "remediation_note")
        if note:
            effects.append(note)
        summary_fields = field(confirmation, "summary_fields")
        listed = [f for f in summary_fields if isinstance(f, str)] if is_array(summary_fields) else []
        if len(listed) > 0:
            effects.append(
                interpolate(f"Arguments: {', '.join(f'{f}={{{f}}}' for f in listed)}.", p.args, op)
            )
        summary = str_field(op, "summary")
        if summary:
            effects.append(summary)
        safety = agent["safety"]
        token = (
            None
            if safety == "read_only"
            else issue_token(self.confirmation_key, op["id"], p.args, self.now())
        )
        request: RenderedRequest = {
            "method": p.method,
            "url": p.display_url,
            "headers": p.headers.to_record(True),
            "body": p.display_body,
        }
        result: PreviewResult = {
            "operation": op["id"],
            "safety": safety,
            "request": request,
            "effects": effects,
            "confirmation_token": token,
            "expires_in_ms": None if token is None else CONFIRMATION_TTL_MS,
        }
        mode = agent["preview"]
        if mode.get("mode") == "header":
            dry = yield from self._prepare(op, args, opts, "server_preview", None, None)
            if isinstance(dry, Err):
                return dry
            answer = yield from self._send(dry, opts)
            if isinstance(answer.result, Err):
                return answer.result
            listed_fields = field(agent, "sensitive_response_fields")
            sensitive = [f for f in listed_fields if isinstance(f, str)] if is_array(listed_fields) else []
            result["server_preview"] = (
                redact_paths(json_ready(answer.raw), sensitive) if answer.raw is not UNSET else None
            )
            return Ok(value=result, meta=answer.result.meta)
        if mode.get("mode") == "endpoint":
            target_id = str_field(mode, "operation") or ""
            target = self.registry.get(target_id)
            if target is None:
                return _fail(
                    diagnostic(
                        op["id"],
                        "VALIDATION_FAILED",
                        failed_parameter="operation",
                        expected=f"the preview operation {target_id} registered with the client",
                        remediation=(
                            f"Register {target_id} (ClientCore.register or ClientOptions.operations) so preview() "
                            "can call it; nothing was sent."
                        ),
                    )
                )
            rest = {k: v for k, v in opts.items() if k not in ("confirm", "verify")}
            answer = yield from self._call(target, args, rest, None, None)
            if isinstance(answer.result, Err):
                return answer.result
            result["server_preview"] = None if answer.raw is UNSET else json_ready(answer.raw)
            return Ok(value=result, meta=answer.result.meta)
        return Ok(value=result, meta=_EMPTY_META)

    # ------------------------------------------------- pages and polling

    def _export_pages(
        self, op: OperationDescriptor, args: object, cp: object, opts: Mapping[str, object]
    ) -> Flow[None]:
        subject = safe_id(op)

        def refuse(expected: str, remediation: str, parameter: str = "checkpoint") -> Flow[None]:
            yield from emit(
                _fail(
                    diagnostic(
                        subject,
                        "VALIDATION_FAILED",
                        failed_parameter=parameter,
                        expected=expected,
                        retryable="never",
                        remediation=remediation,
                    )
                )
            )

        pagination = field(op, "pagination")
        style = field(pagination, "style")
        if style not in ("cursor", "offset", "page", "link_header"):
            yield from refuse(
                "an operation with a pagination contract",
                "This operation declares no pagination contract, so it cannot be resumed from a checkpoint; "
                "call it directly. Nothing was sent.",
                "operation",
            )
            return
        if safety_of(op) != "read_only":
            yield from refuse(
                "a read-only operation",
                "Checkpointed exports run read-only operations only; nothing was sent.",
                "operation",
            )
            return
        key = field(cp, "key")
        if not isinstance(key, bytes | bytearray) or len(key) < 32:
            yield from refuse(
                "a key of at least 32 bytes",
                "Pass checkpoint key, a secret of at least 32 bytes kept stable across restarts. Nothing was sent.",
                "checkpoint.key",
            )
            return
        key = bytes(key)
        scope = field(cp, "scope")
        scope = "" if scope is UNSET or scope is None else scope
        if not isinstance(scope, str):
            yield from refuse(
                "a string",
                "checkpoint scope names the account or principal the export reads for. Nothing was sent.",
                "checkpoint.scope",
            )
            return
        if not is_record(args):
            yield from refuse(
                "an object of named arguments",
                "Pass the operation's arguments as an object. Nothing was sent.",
                "args",
            )
            return
        param = {"cursor": "request_param", "offset": "offset_param", "page": "page_param"}.get(str(style))
        position = (str_field(pagination, param) or "") if param is not None else ""
        rest = dict(args)
        if position != "":
            rest.pop(arg_name(op, position), None)
        base = self._base_url()
        tenant = self.options.tenant
        binding = checkpoint_binding(
            key,
            {
                "api": str_field(self.api, "name") or "",
                "operation": op["id"],
                "method": op["method"],
                "path": op["path"],
                "style": style,
                "position": position,
                "base": base or "",
                "tenant": tenant if isinstance(tenant, str) else "",
                "scope": scope,
                "args": rest,
            },
        )
        pages = 0
        start: object = UNSET
        resume = field(cp, "resume")
        if resume is not UNSET and resume is not None:
            restart = (
                "Restart the export from the first page only if that is intended: omit checkpoint resume. "
                "Nothing was sent."
            )
            saved = open_checkpoint(key, resume) if isinstance(resume, str) else None
            if saved is None:
                yield from refuse(
                    "a checkpoint token sealed under checkpoint key",
                    f"The checkpoint is malformed, altered or sealed under another key. {restart}",
                )
                return
            if saved["operation"] != op["id"] or saved["style"] != style:
                yield from refuse(
                    f"a checkpoint of {op['id']} ({style})",
                    f"The checkpoint belongs to {saved['operation']} ({saved['style']}), not this operation and "
                    f"pagination contract. {restart}",
                )
                return
            if not hmac.compare_digest(saved["binding"], binding):
                yield from refuse(
                    "a checkpoint of this traversal",
                    "The checkpoint was issued for other arguments (filters, order, page size), base URL, tenant, "
                    f"scope or API. Resume with the original ones, or: {restart}",
                )
                return
            max_age = field(cp, "max_age_ms")
            if max_age is not UNSET and max_age is not None:
                if not is_number(max_age) or not max_age >= 0:
                    yield from refuse(
                        "a non-negative number of milliseconds",
                        "checkpoint max_age_ms must be a non-negative number. Nothing was sent.",
                        "checkpoint.max_age_ms",
                    )
                    return
                if self.now() - saved["issued"] > max_age:
                    yield from refuse(
                        f"a checkpoint issued within {js_number(max_age)} ms",
                        "The checkpoint is older than checkpoint max_age_ms, so the provider's cursor may have "
                        f"expired. {restart}",
                    )
                    return
            if saved["state"] == "complete":
                return
            if saved["state"] == "stopped":
                yield from refuse(
                    "a resumable checkpoint",
                    "The export stopped on a server fault (a repeated cursor or a cross-origin next-page link) that "
                    f"resuming would repeat. {restart}",
                )
                return
            saved_next = saved["next"]
            if style == "link_header":
                valid = (
                    isinstance(saved_next, str)
                    and base is not None
                    and origin_of(saved_next) is not None
                    and origin_of(saved_next) == origin_of(base)
                )
            elif style == "cursor":
                valid = saved_next is not None and saved_next != ""
            else:
                valid = type(saved_next) is int and 0 <= saved_next <= 2**53 - 1
            if not valid:
                yield from refuse(
                    "a resumable checkpoint",
                    f"The checkpoint's saved position cannot be resumed against this base URL. {restart}",
                )
                return
            pages = saved["pages"]
            start = saved_next
        ctl = _PageControl(start=start)
        resuming = [start is not UNSET]
        counted = [pages]

        def deliver(page: PageAnswer) -> Flow[bool]:
            result = page.result
            if isinstance(result, Err):
                error = result.error
                if resuming[0] and error.get("http_status") in (400, 404, 410, 422):
                    error = with_fields(
                        error,
                        remediation=(
                            f"{error.get('remediation')} This request resumed from a saved checkpoint: if the "
                            "provider's cursor or page position expired, restart the export from the first page "
                            "(omit checkpoint resume) and let the sink deduplicate."
                        ),
                    )
                    result = _fail(error, result.partial)
                yield from emit(result)
                return True
            resuming[0] = False
            counted[0] = min(counted[0] + 1, 2**53 - 1)
            if ctl.last_stop in ("cycle", "origin"):
                state = "stopped"
            elif ctl.last_next is None:
                state = "complete"
            else:
                state = "partial"
            token = seal_checkpoint(
                key,
                {
                    "v": 1,
                    "operation": op["id"],
                    "style": style,
                    "binding": binding,
                    "state": state,
                    "next": ctl.last_next if state == "partial" else None,
                    "pages": counted[0],
                    "issued": max(0, int(self.now())),
                },
            )
            value = result.value
            yield from emit(
                replace(
                    result,
                    value=CheckpointPage(
                        items=value.items,
                        body=value.body,
                        next=value.next,
                        checkpoint=token,
                        complete=state == "complete",
                    ),
                )
            )
            return True

        yield from self._pages(op, args, opts, None, deliver, ctl)

    def _pages(
        self,
        op: OperationDescriptor,
        args: object,
        opts: Mapping[str, object],
        step: StepControl | None,
        sink: Callable[[PageAnswer], Flow[bool]],
        ctl: _PageControl | None = None,
    ) -> Flow[None]:
        pagination = field(op, "pagination")
        current: dict[str, object] | None = dict(args) if is_record(args) else None
        override: str | None = None
        seen: set[str] = set()
        if ctl is not None and ctl.start is not UNSET and current is not None:
            start_style = field(pagination, "style")
            if start_style == "link_header":
                override = str(ctl.start)
                seen.add(override)
            else:
                param = {"cursor": "request_param", "offset": "offset_param", "page": "page_param"}[
                    str(start_style)
                ]
                current = {**current, arg_name(op, str_field(pagination, param) or ""): ctl.start}
        request_urls: set[str] | None = set() if field(pagination, "style") == "link_header" else None
        count = 0
        max_pages = opts.get("max_pages")
        budget = (
            max_pages
            if isinstance(max_pages, int) and not isinstance(max_pages, bool) and max_pages > 0
            else None
        )
        if field(pagination, "style") == "cursor" and current is not None:
            initial = current.get(arg_name(op, str_field(pagination, "request_param") or ""))
            if initial is not None and initial != "":
                seen.add(canonical_json(initial))
        while True:
            answer = yield from self._call(
                op, current if current is not None else args, opts, override, step, request_urls
            )
            result = answer.result
            if isinstance(result, Err):
                yield from sink(PageAnswer(result, []))
                return
            if request_urls is not None and answer.request_url is not None:
                request_urls.add(answer.request_url)
            body = answer.raw
            items_field = str_field(pagination, "items_field") or ""
            found = get_path(body, items_field) if items_field else body
            items = list(items_of(found))
            next_value: object = None
            style = field(pagination, "style")
            if style == "cursor" and current is not None:
                response_field = str_field(pagination, "response_field") or ""
                cursor = get_path(body, response_field) if response_field else UNSET
                item_field = str_field(pagination, "cursor_item_field")
                if (cursor is UNSET or cursor is None or cursor == "") and item_field and items:
                    cursor = get_path(items[-1], item_field)
                more_field = str_field(pagination, "has_more_field")
                more = get_path(body, more_field) if more_field else UNSET
                if more is False or cursor is UNSET or cursor is None or cursor == "":
                    next_value = None
                else:
                    next_value = cursor
                    current = {**current, arg_name(op, str_field(pagination, "request_param") or ""): cursor}
            elif style == "offset" and current is not None:
                offset_key = arg_name(op, str_field(pagination, "offset_param") or "")
                limit = current.get(arg_name(op, str_field(pagination, "limit_param") or ""))
                offset = bounded(current.get(offset_key), 0, 0)
                short = is_number(limit) and len(items) < limit
                next_value = None if len(items) == 0 or short else int_like(offset + len(items))
                if next_value is not None:
                    current = {**current, offset_key: next_value}
            elif style == "page" and current is not None:
                page_key = arg_name(op, str_field(pagination, "page_param") or "")
                size = current.get(arg_name(op, str_field(pagination, "size_param") or ""))
                page = bounded(current.get(page_key), 1, 0)
                short = is_number(size) and len(items) < size
                next_value = None if len(items) == 0 or short else int_like(page + 1)
                if next_value is not None:
                    current = {**current, page_key: next_value}
            elif style == "link_header":
                link = next_link(result.meta.headers.get("link"))
                if link is not None:
                    base = answer.request_url or override or ""
                    seen.add(base)
                    origin = origin_of(base)
                    try:
                        resolved = urljoin(base, link).split("#", 1)[0]
                    except ValueError:
                        resolved = ""
                    if origin is None or origin_of(resolved) != origin:
                        if ctl is not None:
                            ctl.last_next, ctl.last_stop = None, "origin"
                        yield from sink(
                            PageAnswer(
                                Ok(
                                    value=Page(
                                        items=(yield from self._page_items(op, items)),
                                        body=result.value,
                                        next=None,
                                    ),
                                    meta=result.meta,
                                ),
                                items,
                            )
                        )
                        yield from sink(
                            PageAnswer(
                                _fail(
                                    diagnostic(
                                        op["id"],
                                        "UNEXPECTED_RESPONSE",
                                        http_status=result.meta.status,
                                        request_id=result.meta.request_id,
                                        remediation=(
                                            "The next-page Link header points to another origin; it is not followed "
                                            "so credentials never leave the API's host. Stop paginating here."
                                        ),
                                        attempts=result.meta.attempts,
                                    )
                                ),
                                [],
                            )
                        )
                        return
                    next_value = resolved
                    override = resolved
            count += 1
            stop = None
            stop_kind: str | None = None
            if next_value is not None:
                key = str(next_value) if style == "link_header" else canonical_json(next_value)
                if key in seen:
                    stop = "Pagination detected a repeated cursor or page URL. Fix the server's next-page value before continuing."
                    stop_kind = "cycle"
                elif budget is not None and count >= budget:
                    stop = (
                        "Pagination reached max_pages before another request. Increase max_pages to continue."
                    )
                    stop_kind = "max"
                else:
                    seen.add(key)
            if ctl is not None:
                ctl.last_next, ctl.last_stop = next_value, stop_kind
            page_result = Ok(
                value=Page(
                    items=(yield from self._page_items(op, items)),
                    body=result.value,
                    next=None if stop else next_value,
                ),
                meta=result.meta,
            )
            more = yield from sink(PageAnswer(page_result, items))
            if not more:
                return
            if stop:
                yield from sink(
                    PageAnswer(
                        _fail(
                            diagnostic(
                                op["id"],
                                "UNEXPECTED_RESPONSE",
                                http_status=result.meta.status,
                                request_id=result.meta.request_id,
                                remediation=stop,
                                attempts=result.meta.attempts,
                            )
                        ),
                        [],
                    )
                )
                return
            if next_value is None:
                return

    def _page_items(self, op: OperationDescriptor, items: list[object]) -> Flow[list[object]]:
        """A page's items as the caller receives them (``Page.items``): each
        item the operation's ``page_item`` validator accepts is its
        ``Valid.data`` (a model instance) when ``validate_responses`` is
        ``warn`` or ``strict``; any other item, and every item with validation
        off, is the decoded item. Macros and predicates read the decoded items
        (``PageAnswer.items``) whatever the mode."""
        validate = _hook(op.get("page_item"), "validate")
        if self.options.validate_responses == "off" or not callable(validate):
            return items
        out: list[object] = []
        notes: list[PatternNote] = []
        for item in items:
            try:
                checked = _run_noting(validate, item, notes)
            except Exception:
                checked = None
            out.append(cast(Valid[object], checked).data if isinstance(checked, Valid) else item)
        yield from self._report_unchecked(
            op["id"],
            notes,
            lambda path: "items" + "".join(f"[{s}]" if isinstance(s, int) else f".{s}" for s in path),
            "UNEXPECTED_RESPONSE",
        )
        return out

    def _stream_headers(self, call_headers: object) -> dict[str, str]:
        """The headers of a stream call: the call's headers, with any casing
        of ``Accept`` (the call's, else the client's) merged into one
        ``Accept`` that lists ``text/event-stream`` (see ``merge_accept``)."""
        out: dict[str, str] = {}
        accept = ""
        for headers, own in ((cast(object, self.options.headers), False), (call_headers, True)):
            if not is_record(headers):
                continue
            for name, value in headers.items():
                if not isinstance(value, str):
                    continue
                if name.lower() == "accept":
                    accept = value
                elif own:
                    out[name] = value
        out["Accept"] = merge_accept(accept)
        return out

    def _stream(
        self,
        op: OperationDescriptor,
        raw_args: object,
        opts: Mapping[str, object],
        cancelled: Callable[[], bool] | None = None,
    ) -> Flow[None]:
        """Emit the events of an event stream, then nothing or one final
        failure; an error before the stream starts is the only item. A
        stream that drops is reconnected with ``Last-Event-ID`` when the call
        is safe to repeat (``ClientOptions.max_reconnects``); once
        ``cancelled()`` says so, the stream just ends."""
        spec = field(op, "stream")
        if not is_record(spec):
            yield from emit(
                _fail(
                    diagnostic(
                        safe_id(op),
                        "VALIDATION_FAILED",
                        failed_parameter="operation",
                        expected="an operation with an event stream",
                        remediation=(
                            f"{safe_id(op)} has no event stream (its success response is not text/event-stream); "
                            "use call() instead. Nothing was sent."
                        ),
                    )
                )
            )
            return
        stream_opts = {**opts, "headers": self._stream_headers(_opt(opts, "headers"))}
        prepared = yield from self._prepare(
            op, with_stream_flag(op, spec, raw_args), stream_opts, "call", None, None
        )
        if isinstance(prepared, Err):
            yield from emit(_fail(prepared.error))
            return
        idle_setting = bounded(cast(object, self.options.idle_timeout_ms), 0, 0)
        idle_ms = idle_setting if idle_setting > 0 else None
        answer = yield from self._send(prepared, stream_opts, True, idle_ms)
        result = answer.result
        if isinstance(result, Err):
            yield from emit(_fail(result.error))
            return
        meta = result.meta
        mutation = is_mutation(op)
        after_effect = " The call took effect; do not repeat it." if mutation else ""
        opened = result.value
        if not isinstance(opened, Streaming):
            yield from emit(_not_a_stream(op, meta, after_effect))
            return
        timeout_ms = self._timeout(stream_opts)
        configured_mode: object = self.options.validate_responses
        mode = configured_mode if configured_mode in ("off", "strict") else "warn"
        listed = field(op["agent"], "sensitive_response_fields")
        sensitive = [f for f in listed if isinstance(f, str)] if is_array(listed) else []
        validate = _hook(field(spec, "event"), "validate")
        done = str_field(spec, "done")
        text_data = field(spec, "text") is True
        max_event_bytes = int(bounded(cast(object, self.options.max_event_bytes), DEFAULT_MAX_EVENT_BYTES, 1))
        max_reconnects = int(
            bounded(cast(object, self.options.max_reconnects), _DEFAULT_MAX_RECONNECTS, 0, 1000)
        )
        reconnect_cap_ms = bounded(cast(object, self.options.reconnect_max_ms), _DEFAULT_RECONNECT_MAX_MS, 0)
        # Only a call that is safe to repeat is reconnected: a read, or a
        # mutation whose repeat is a replay (the reconnect reuses the request,
        # idempotency key included).
        repeatable = max_reconnects > 0 and (not mutation or has_replay_protection(op, prepared.key))
        parser = SseParser(max_event_bytes)
        decoder = codecs.getincrementaldecoder("utf-8")("replace")
        count = 0
        reconnects = 0
        last_id: str | None = None
        last_retry: int | None = None
        # Ids delivered so far, to skip the replay of a server that ignores Last-Event-ID.
        delivered: set[str] = set()
        replaying = False
        secrets = prepared.secrets
        call_ctx = CallContext(
            self.api,
            op,
            prepared.key,
            prepared.key_header,
            meta.attempts,
            self._outcome_check(op, prepared.args)
            if mutation and not has_replay_protection(op, prepared.key)
            else None,
        )

        def interrupted(kind: str) -> Err:
            after = f"after {count} {'event' if count == 1 else 'events'}"
            retried = (
                f" ({reconnects} {'reconnect' if reconnects == 1 else 'reconnects'} made)"
                if reconnects > 0
                else ""
            )
            if kind in ("timeout", "idle"):
                code = "STREAM_IDLE" if kind == "idle" else None
                silence = (
                    f"No bytes arrived within {js_number(idle_ms if idle_ms is not None else 0)} ms {after}{retried}"
                    if kind == "idle"
                    else f"No event arrived within {js_number(timeout_ms)} ms {after}"
                )
                cause = f"{silence}; the stream was abandoned."
                error = (
                    outcome_unknown(
                        call_ctx, cause, http_status=meta.status, code=code, request_id=meta.request_id
                    )
                    if mutation
                    else diagnostic(
                        op["id"],
                        "UPSTREAM_UNAVAILABLE",
                        http_status=meta.status,
                        code=code,
                        request_id=meta.request_id,
                        remediation=(
                            f"{cause} This read has no side effects; call again later or with a larger "
                            f"{'idle_timeout_ms' if kind == 'idle' else 'timeout_ms'}."
                        ),
                        attempts=meta.attempts,
                    )
                )
            else:
                cause = (
                    f"The event stream was cut off {after}{retried}: the connection failed before it ended."
                )
                error = (
                    outcome_unknown(call_ctx, cause, http_status=meta.status, request_id=meta.request_id)
                    if mutation
                    else diagnostic(
                        op["id"],
                        "TRANSPORT_FAILED",
                        http_status=meta.status,
                        request_id=meta.request_id,
                        remediation=f"{cause} This read has no side effects; call again.",
                        attempts=meta.attempts,
                    )
                )
            return _fail(scrub_diagnostic(error, secrets))

        def accept(event: SseEvent) -> Flow[StreamEvent[Any] | Err | str | None]:
            """The item for an event; None when it is the done sentinel,
            ``"skip"`` when it replays an event already delivered."""
            nonlocal count, last_id, last_retry, replaying
            if done is not None and event.data == done:
                return None
            event_id = event.id if event.id is not None else last_id
            if replaying:
                if event.id is not None and event.id in delivered:
                    return "skip"
                replaying = False
            index = count

            def failure(**fields: Any) -> Err:
                return _fail(
                    scrub_diagnostic(
                        diagnostic(
                            op["id"],
                            "UNEXPECTED_RESPONSE",
                            http_status=meta.status,
                            request_id=meta.request_id,
                            retryable="never",
                            attempts=meta.attempts,
                            **fields,
                        ),
                        secrets,
                    )
                )

            value: object = event.data
            if not text_data:
                try:
                    value = parse_json(event.data)
                except (ValueError, RecursionError):
                    return failure(
                        failed_parameter=f"events[{index}]",
                        received_value=envelope_value(event.data, False),
                        expected="JSON in the data of every event",
                        remediation=(
                            f'Event {index} of the stream (event "{event.event}") does not carry JSON in its '
                            f"data.{after_effect} Events before it were delivered."
                        ),
                    )
            if mode != "off" and callable(validate):
                notes: list[PatternNote] = []
                try:
                    checked = _run_noting(validate, value, notes)
                except Exception as error:
                    checked = Invalid(
                        issues=[{"path": [], "message": f"the event schema failed ({describe_error(error)})"}]
                    )
                yield from self._report_unchecked(
                    op["id"],
                    notes,
                    lambda path: (
                        f"events[{index}]"
                        + "".join(f"[{s}]" if isinstance(s, int) else f".{s}" for s in path)
                    ),
                    "UNEXPECTED_RESPONSE",
                    secrets,
                )
                if isinstance(checked, Valid):
                    value = cast(Valid[object], checked).data
                else:
                    issues = items_of(cast(object, checked.issues)) if isinstance(checked, Invalid) else ()
                    issue = issues[0] if len(issues) > 0 else None
                    path = [str(s) for s in items_of(field(issue, "path"))]
                    message = str_field(issue, "message") or "a valid event"
                    path_text = "".join(f"[{s}]" if _DIGITS.fullmatch(s) else f".{s}" for s in path)
                    problem = failure(
                        failed_parameter=f"events[{index}]{path_text}",
                        received_value=envelope_value(
                            get_path(redact_paths(value, sensitive), path),
                            any(looks_sensitive(s) for s in path),
                        ),
                        expected=message,
                        remediation=(
                            f'Event {index} of the stream (event "{event.event}") does not match the API '
                            f"description at events[{index}]{path_text} ({message}).{after_effect}"
                        ),
                    )
                    if mode == "strict":
                        return problem
                    yield from self._emit(problem.error)
            count += 1
            if event.id is not None:
                delivered.add(event.id)
            last_id = event_id
            if event.retry is not None:
                last_retry = event.retry
            return StreamEvent(
                value=value,
                event=event.event,
                id=event_id,
                retry=last_retry,
                meta=StreamMeta(meta.status, meta.headers, meta.request_id, meta.attempts, reconnects),
            )

        def oversize() -> Err:
            return _fail(
                scrub_diagnostic(
                    diagnostic(
                        op["id"],
                        "UNEXPECTED_RESPONSE",
                        http_status=meta.status,
                        request_id=meta.request_id,
                        retryable="never",
                        attempts=meta.attempts,
                        failed_parameter=f"events[{count}]",
                        expected=f"an event of at most {max_event_bytes} bytes",
                        remediation=(
                            f"Event {count} of the stream is larger than the limit of {max_event_bytes} bytes "
                            f"(ClientOptions.max_event_bytes); the stream was abandoned.{after_effect} "
                            "Events before it were delivered. Raise max_event_bytes if the server sends "
                            "events this large on purpose."
                        ),
                    ),
                    secrets,
                )
            )

        while True:
            # Read one connection; ``drop`` says why it ended without finishing the stream.
            drop: str | None = None
            while drop is None:
                read = yield from read_chunk(opened.stream)
                if isinstance(read, StreamFailed) and read.kind == "timeout" and idle_ms is None:
                    yield from emit(interrupted("timeout"))
                    return
                events: list[SseEvent] = []
                if isinstance(read, Chunk):
                    events.extend(parser.push(decoder.decode(read.data)))
                elif isinstance(read, StreamEnded):
                    events.extend([*parser.push(decoder.decode(b"", final=True)), *parser.end()])
                for event in events:
                    item = yield from accept(event)
                    if item is None:
                        return
                    if item == "skip":
                        continue
                    yield from emit(item)
                    if isinstance(item, Err):
                        return
                if parser.exceeded:
                    yield from emit(oversize())
                    return
                if isinstance(read, StreamEnded):
                    # A stream that names its terminal event has not finished without it.
                    if done is None:
                        return
                    drop = "early_end"
                elif isinstance(read, StreamFailed):
                    drop = "idle" if read.kind == "timeout" else "lost"
            if cancelled is not None and cancelled():
                return
            resume_id = last_id
            resumable = (
                repeatable
                and reconnects < max_reconnects
                and (count == 0 or (resume_id is not None and valid_header_value(resume_id)))
            )
            if not resumable:
                # Without reconnects a clean end stays a clean end; the failures are reported.
                if drop == "early_end" and reconnects == 0:
                    return
                yield from emit(interrupted("idle" if drop == "idle" else "lost"))
                return
            yield from close_stream(opened.stream)
            reconnects += 1
            server_ms = last_retry if last_retry is not None else _DEFAULT_RECONNECT_MS
            ceiling = min(reconnect_cap_ms, float(server_ms))
            source = self.options.random
            rnd = bounded(source(), 0.5, 0, 1) if callable(source) else random.random()
            yield from sleep(ceiling - rnd * 0.25 * ceiling)
            if cancelled is not None and cancelled():
                return
            if resume_id is not None:
                prepared.headers.set("Last-Event-ID", resume_id)
            if mutation:
                # A reconnect that is never sent says nothing about the
                # mutation, which the server accepted.
                prepared.unknown = Answer(interrupted("idle" if drop == "idle" else "lost"))
            again = yield from self._send(prepared, stream_opts, True, idle_ms)
            again_result = again.result
            if isinstance(again_result, Err):
                yield from emit(_fail(again_result.error))
                return
            meta = again_result.meta
            opened = again_result.value
            if not isinstance(opened, Streaming):
                yield from emit(_not_a_stream(op, meta, after_effect))
                return
            parser = SseParser(max_event_bytes)
            decoder = codecs.getincrementaldecoder("utf-8")("replace")
            replaying = True

    def _poll(
        self,
        op: OperationDescriptor,
        args: object,
        until: object,
        interval_ms: object,
        budget_ms: object,
        opts: Mapping[str, object],
        step: StepControl | None,
    ) -> Flow[Answer]:
        interval = bounded(interval_ms, _DEFAULT_POLL_INTERVAL_MS, 0)
        budget = bounded(budget_ms, 0, 0)
        started = _monotonic_ms()
        once = {**opts, "verify": False}
        deadline = started + budget
        last: Answer | None = None
        while True:
            flow = self._call(op, args, once, None, step)
            if budget <= 0:
                answer = yield from flow
            else:
                sent: object = None
                thrown: Exception | None = None
                try:
                    while True:
                        try:
                            effect = flow.throw(thrown) if thrown is not None else flow.send(sent)
                        except StopIteration as finished:
                            answer = cast(Answer, finished.value)
                            break
                        try:
                            sent = yield Bounded(effect, deadline)
                            thrown = None
                        except PollExpired:
                            raise
                        except Exception as error:
                            sent, thrown = None, error
                except PollExpired:
                    flow.close()
                    if last is not None and not is_mutation(op):
                        return Answer(replace(last.result, timed_out=True), last.raw)
                    return Answer(
                        _fail(
                            diagnostic(
                                op["id"],
                                "OUTCOME_UNKNOWN" if is_mutation(op) else "TRANSPORT_FAILED",
                                retryable="never",
                                remediation="The polling budget expired during the call.",
                            )
                        ),
                        UNSET,
                    )
                finally:
                    flow.close()
            result = answer.result
            if isinstance(result, Err):
                if budget > 0 and _monotonic_ms() >= deadline and last is not None and not is_mutation(op):
                    return Answer(replace(last.result, timed_out=True), last.raw)
                if budget > 0 and _monotonic_ms() >= deadline and not is_mutation(op):
                    return Answer(
                        _fail(
                            diagnostic(
                                op["id"],
                                "TRANSPORT_FAILED",
                                retryable="never",
                                remediation="The polling budget expired before any observation completed.",
                            )
                        ),
                        UNSET,
                    )
                return answer
            elapsed = _monotonic_ms() - started
            if budget > 0 and elapsed >= budget:
                return Answer(replace(result, timed_out=True), answer.raw)
            if evaluate_predicate(until, answer.raw):
                return Answer(replace(result, timed_out=False), answer.raw)
            if budget == 0 or elapsed + interval > budget:
                return Answer(replace(result, timed_out=True), answer.raw)
            last = answer
            yield from sleep(interval)
            if budget > 0 and _monotonic_ms() >= deadline:
                return Answer(replace(result, timed_out=True), answer.raw)

    def _verify(
        self, op: OperationDescriptor, args: Mapping[str, object], value: object, opts: Mapping[str, object]
    ) -> Flow[Verification]:
        hook = field(op["agent"], "verify")
        unchecked = Verification(checked=False, passed=False, observed=None)
        target_id = str_field(hook, "operation")
        target = self.registry.get(target_id) if target_id is not None else None
        if target is None:
            return unchecked
        # The hook is written against the API: argument keys and `$args`
        # references use wire names, and predicates may reference the call.
        scope: Scope = {"response": value, "args": with_wire_names(op, args)}
        hook_args = field(hook, "args")
        evaluated = evaluate_expr({} if hook_args is UNSET or hook_args is None else hook_args, scope)
        if not is_record(evaluated):
            return unchecked
        mapped = {arg_name(target, k): v for k, v in evaluated.items()}

        # A reference that does not resolve never matches (it is not dropped,
        # which would make the predicate hold vacuously).
        def refs(node: object, depth: int = 0) -> object:
            if depth > 64:
                return _UNRESOLVED
            if isinstance(node, str) and node.startswith("$"):
                found = resolve_ref(node, scope)
                return _UNRESOLVED if found is UNSET or found is None else found
            if is_array(node):
                return [refs(item, depth + 1) for item in node]
            if is_record(node):
                return {k: refs(v, depth + 1) for k, v in node.items()}
            return node

        def resolve(predicate: object) -> object:
            return refs(predicate) if is_record(predicate) and len(predicate) > 0 else None

        terminal = resolve(field(hook, "terminal"))
        expect = resolve(field(hook, "expect")) or NOTHING
        interval = bounded(field(hook, "poll_interval_ms"), _DEFAULT_POLL_INTERVAL_MS, 0)
        budget = bounded(
            field(hook, "poll_budget_ms"), _DEFAULT_VERIFY_BUDGET_MS if terminal is not None else 0, 0
        )
        rest = {k: v for k, v in opts.items() if k not in ("confirm", "idempotency_key")}
        rest["verify"] = False
        answer = yield from self._poll(
            target, mapped, terminal if terminal is not None else expect, interval, budget, rest, None
        )
        if isinstance(answer.result, Err):
            return Verification(checked=False, passed=False, observed=None, error=answer.result.error)
        listed = field(target.get("agent"), "sensitive_response_fields")
        sensitive = [f for f in listed if isinstance(f, str)] if is_array(listed) else []
        observed = None if answer.raw is UNSET else redact_paths(json_ready(answer.raw), sensitive)
        return Verification(
            checked=True,
            passed=evaluate_predicate(expect, answer.raw),
            observed=observed,
            timed_out=answer.result.timed_out is True if budget > 0 else False,
        )

    # ------------------------------------------------------------ macros

    def _macro_input(self, macro: object, input: object, name: str) -> dict[str, object] | Err:
        """The macro's input with the ``add`` defaults applied."""
        if not is_record(input):
            return _fail(
                diagnostic(
                    name,
                    "VALIDATION_FAILED",
                    failed_parameter="input",
                    expected="a mapping",
                    remediation=f"Pass the input of {name} as one mapping.",
                )
            )
        effective = dict(input)
        add = field(field(macro, "input"), "add")
        for key, schema in entries_of(add).items():
            if effective.get(key, UNSET) is UNSET and is_record(schema) and "default" in schema:
                effective[key] = schema["default"]
        return effective

    def _macro_plan(
        self, macro: object, name: str
    ) -> tuple[list[tuple[Mapping[str, object], OperationDescriptor]], Safety] | Err:
        """The macro's steps resolved against the registry, and its effective
        tier: the strictest of the declared one and every step's."""

        def invalid(remediation: str) -> Err:
            return _fail(
                diagnostic(
                    name,
                    "VALIDATION_FAILED",
                    failed_parameter="macro",
                    expected="a valid macro descriptor",
                    remediation=remediation,
                )
            )

        listed = field(macro, "steps")
        if not is_array(listed):
            return invalid("The macro descriptor has no steps; regenerate the SDK.")
        declared = field(macro, "safety")
        safety = str(declared) if declared in SAFETIES else "irreversible"
        steps: list[tuple[Mapping[str, object], OperationDescriptor]] = []
        for index, step in enumerate(s for s in listed if is_record(s)):
            op_id = step.get("operation")
            op = self.registry.get(op_id) if isinstance(op_id, str) else None
            if op is None:
                shown = op_id if isinstance(op_id, str) else display_json(None if op_id is UNSET else op_id)
                return invalid(
                    f"Step {index + 1} of {name} names {shown}, which is not registered with the client."
                )
            tier = safety_of(op)
            if isinstance(tier, str) and SAFETY_RANK.get(tier, 3) > SAFETY_RANK.get(safety, 3):
                safety = tier
            steps.append((step, op))
        return steps, cast(Safety, safety)

    def _step_args(
        self,
        macro: object,
        step: Mapping[str, object],
        op: OperationDescriptor,
        scope: Scope,
        pending: set[str] | None = None,
    ) -> object:
        """Step arguments evaluated against ``scope`` (a dry evaluation when
        ``pending`` names results not produced yet); for the step whose args
        the input extends, the fields the macro adds are removed."""
        expr = step.get("args")
        source: object = NOTHING if expr is UNSET or expr is None else expr
        args = evaluate_dry(source, scope, pending) if pending is not None else evaluate_expr(source, scope)
        if args is UNSET or args is None:
            args = NOTHING
        extends = str_field(field(macro, "input"), "extends")
        added = list(entries_of(field(field(macro, "input"), "add")))
        if is_record(args) and op["id"] == extends and len(added) > 0:
            args = {k: v for k, v in args.items() if k not in added}
        return args

    def _preview_macro(
        self, macro: MacroDescriptor, input: object, opts: Mapping[str, object]
    ) -> Flow[Ok[PreviewResult] | Err]:
        name = safe_name(macro, "name", "<unknown macro>")
        plan = self._macro_plan(macro, name)
        if isinstance(plan, Err):
            return plan
        effective = self._macro_input(macro, input, name)
        if isinstance(effective, Err):
            return effective
        steps, safety = plan
        if len(steps) == 0:
            return _fail(
                diagnostic(
                    name,
                    "VALIDATION_FAILED",
                    failed_parameter="macro",
                    expected="a valid macro descriptor",
                    remediation=f"{name} has no steps; regenerate the SDK.",
                )
            )
        rest = {k: v for k, v in opts.items() if k not in ("confirm", "verify")}
        # A dry evaluation: the input is known, earlier steps' results are
        # placeholders (`<from step NAME: path>`).
        scope: dict[str, object] = {"input": effective}
        pending: set[str] = set()
        previews: list[MacroStepPreview] = []
        effects: list[str] = []
        summary = str_field(macro, "summary")
        if summary:
            effects.append(summary)
        key_used = False
        for index, (step, op) in enumerate(steps):
            kind = step.get("kind")
            step_kind: Literal["call", "poll", "paginate"] = (
                "poll" if kind == "poll" else "paginate" if kind == "paginate" else "call"
            )
            where = f"step {index + 1} of {name}: {op['id']}"
            args = self._step_args(macro, step, op, scope, pending)
            step_opts = {**rest, "verify": False}
            uses_key = policy_of(op) in ("caller_owned", "auto")
            if not uses_key or key_used:
                step_opts.pop("idempotency_key", None)
            elif "idempotency_key" in opts:
                key_used = True
            request: RenderedRequest | None = None
            if is_record(args):
                body = op["body"]
                encoding = body["encoding"] if body is not None else None
                # Bytes and multipart bodies cannot be encoded from a value not known yet.
                unrenderable = encoding in ("bytes", "multipart") and contains_placeholder(args)
                if not unrenderable:
                    prepared = yield from self._prepare(op, args, step_opts, "macro_preview", None, None)
                    if isinstance(prepared, Err):
                        error = prepared.error
                        return _fail(
                            with_fields(
                                error, operation=name, remediation=f"{error['remediation']} ({where})"
                            )
                        )
                    request = {
                        "method": prepared.method,
                        "url": unescape_placeholders(prepared.display_url, placeholders_in(args)),
                        "headers": prepared.headers.to_record(True),
                        "body": prepared.display_body,
                    }
            elif not contains_placeholder(args):
                return _fail(
                    diagnostic(
                        name,
                        "VALIDATION_FAILED",
                        failed_parameter="input",
                        expected="a mapping",
                        remediation=f"Step {index + 1} of {name} does not evaluate to an argument object.",
                    )
                )
            own: list[str] = []
            message = str_field(field(op["agent"], "confirmation"), "message")
            if message:
                own.append(interpolate(message, args if is_record(args) else {}, op))
            if step_kind == "poll":
                until = describe_predicate(step.get("until"))
                budget = bounded(evaluate_expr(step.get("budget_ms"), scope), _DEFAULT_MACRO_BUDGET_MS, 0)
                interval = bounded(step.get("interval_ms"), _DEFAULT_POLL_INTERVAL_MS, 0)
                own.append(
                    f"Repeats {op['id']} every {js_number(interval)} ms{f' until {until}' if until else ''}, "
                    f"for at most {js_number(budget)} ms."
                )
            elif step_kind == "paginate":
                pages = math.floor(bounded(step.get("max_pages"), _MACRO_PAGE_LIMIT, 1, 10_000))
                own.append(f"Reads up to {pages} pages of {op['id']}.")
            note = str_field(op["agent"], "remediation_note")
            if note:
                own.append(note)
            as_name = str_field(step, "as_") or None
            step_safety = op["agent"]["safety"]
            previews.append(
                {
                    "step": index + 1,
                    "kind": step_kind,
                    "operation": op["id"],
                    "as_": as_name,
                    "safety": step_safety,
                    "request": request,
                    "effects": own,
                }
            )
            effects.append(f"Step {index + 1}: {step_kind} {op['id']} ({step_safety}).")
            effects.extend(own)
            if as_name is not None:
                pending.add(as_name)
        if field(macro, "shown_once") is True:
            effects.append("The result contains values the API shows only once; store them immediately.")
        # Step 1 has no earlier results, so it is always rendered.
        first = previews[0]["request"]
        if first is None:
            return _fail(
                diagnostic(
                    name,
                    "VALIDATION_FAILED",
                    failed_parameter="input",
                    expected="a mapping",
                    remediation=f"Step 1 of {name} cannot be rendered.",
                )
            )
        token = (
            None
            if safety == "read_only"
            else issue_token(self.confirmation_key, f"macro:{name}", effective, self.now())
        )
        value: PreviewResult = {
            "operation": name,
            "safety": safety,
            "request": first,
            "effects": effects,
            "confirmation_token": token,
            "expires_in_ms": None if token is None else CONFIRMATION_TTL_MS,
            "steps": previews,
        }
        return Ok(value=value, meta=_EMPTY_META)

    def _rerun_protected(self, op: OperationDescriptor, opts: Mapping[str, object]) -> bool:
        """Whether running this step again (by rerunning its macro with the
        same input and options) answers the first result instead of applying
        the effect twice."""
        policy = policy_of(op)
        if policy in ("content_identity", "content_hash", "auto"):
            return True
        return isinstance(_opt(opts, "idempotency_key"), str) and (
            policy == "caller_owned" or has_key_param(op)
        )

    def _macro_bind(self, ops: list[OperationDescriptor], opts: Mapping[str, object]) -> str | None:
        """The replay protection a macro's confirmation token is bound to:
        the run's idempotency key when a step sends it and every mutating
        step is protected against a rerun; otherwise none, so the token is
        used once (a key no step sends protects nothing)."""
        run_key = _opt(opts, "idempotency_key")
        if not isinstance(run_key, str):
            return None
        sent = False
        for op in ops:
            uses_key = policy_of(op) in ("caller_owned", "auto")
            step_opts = dict(opts)
            if not uses_key or sent:
                step_opts.pop("idempotency_key", None)
            else:
                sent = True
            if is_mutation(op) and not self._rerun_protected(op, step_opts):
                return None
        return run_key if sent else None

    def _run_macro(
        self, macro: MacroDescriptor, input: object, opts: Mapping[str, object]
    ) -> Flow[Ok[Any] | Err]:
        name = safe_name(macro, "name", "<unknown macro>")
        plan = self._macro_plan(macro, name)
        if isinstance(plan, Err):
            return plan
        effective = self._macro_input(macro, input, name)
        if isinstance(effective, Err):
            return effective
        steps, safety = plan
        unconfirmed = self._confirmed(
            name,
            f"macro:{name}",
            safety,
            effective,
            _opt(opts, "confirm"),
            "the macro's preview(...)",
            _opt(opts, "allow_confirm_true") is not False,
        )
        if unconfirmed is not None:
            return unconfirmed
        # The token is spent by the first step that sends (as an operation's
        # token is): a step failing pre-flight leaves it valid for the
        # corrected run.
        confirm = _opt(opts, "confirm")
        token = confirm if isinstance(confirm, str) else None
        bind = self._macro_bind([op for _, op in steps], opts)
        claimed = [False]

        def claim() -> Err | None:
            if claimed[0] or token is None:
                return None
            claimed[0] = True
            return self._claim_token(name, token, bind, "the macro's preview(...)")

        control = StepControl(claim)
        scope: dict[str, object] = {"input": effective}
        completed: list[str] = []
        #: Results of completed steps by `as` name: the partial of a later failure.
        produced: dict[str, object] = {}
        #: Completed mutating steps that a rerun of the macro would apply again.
        unprotected: list[str] = []
        key_used = False
        meta = _EMPTY_META
        for index, (step, op) in enumerate(steps):
            args = self._step_args(macro, step, op, scope)
            if not is_record(args):
                return _fail(
                    diagnostic(
                        name,
                        "VALIDATION_FAILED",
                        failed_parameter="input",
                        expected="a mapping",
                        remediation=f"Step {index + 1} of {name} does not evaluate to an argument object.",
                    )
                )
            uses_key = policy_of(op) in ("caller_owned", "auto")
            step_opts = {k: v for k, v in opts.items() if k != "confirm"}
            step_opts["verify"] = False
            if not uses_key or key_used:
                step_opts.pop("idempotency_key", None)
            elif "idempotency_key" in opts:
                key_used = True
            value: object = UNSET
            failure: Diagnostic | None = None
            failed_partial: object = None
            kind = step.get("kind")
            if kind == "poll":
                until = step.get("until")
                answer = yield from self._poll(
                    op,
                    args,
                    until if is_record(until) else {},
                    bounded(step.get("interval_ms"), _DEFAULT_POLL_INTERVAL_MS, 0),
                    bounded(evaluate_expr(step.get("budget_ms"), scope), _DEFAULT_MACRO_BUDGET_MS, 0),
                    step_opts,
                    control,
                )
                if isinstance(answer.result, Ok):
                    value = None if answer.result.timed_out is True else answer.raw
                    meta = answer.result.meta
                else:
                    failure = answer.result.error
            elif kind == "paginate":
                collector = _Collector(
                    math.floor(bounded(step.get("max_pages"), _MACRO_PAGE_LIMIT, 1, 10_000)), meta
                )
                yield from self._pages(op, args, step_opts, control, collector.collect)
                failure = collector.failure
                meta = collector.meta
                value = collector.items
            else:
                answer = yield from self._call(op, args, step_opts, None, control)
                if isinstance(answer.result, Ok):
                    value = answer.raw
                    meta = answer.result.meta
                else:
                    failure = answer.result.error
                    failed_partial = answer.result.partial
            as_name = str_field(step, "as_") or None
            if failure is not None:
                if failed_partial is not None and as_name is not None:
                    produced[as_name] = failed_partial
                done = (
                    f"completed before it: {', '.join(completed)}"
                    if len(completed) > 0
                    else "no step completed before it"
                )
                remediation = (
                    f"{failure['remediation']} Macro {name} stopped at step {index + 1} of {len(steps)} "
                    f"({op['id']}); {done}."
                )
                retryable = failure["retryable"]
                next_action = failure["next_action"]
                kept = list(produced)
                if len(kept) > 0:
                    once = (
                        ", including values the API shows only once: store them now"
                        if field(macro, "shown_once") is True
                        else ""
                    )
                    remediation += (
                        f" The result's partial holds the completed steps' results ({', '.join(kept)}){once}."
                    )
                if len(unprotected) > 0:
                    # Rerunning the macro would apply these steps again (a
                    # second endpoint, a lost one-time secret): finish from here.
                    remediation += (
                        f" Do not run {name} again: {', '.join(unprotected)} already took effect and has no "
                        "replay protection."
                    )
                    if retryable in ("after_delay", "same_key_only"):
                        retryable = "after_remediation"
                    finish = (
                        f"Finish {name} without rerunning it: call {op['id']} yourself with the values from the "
                        "result's partial."
                    )
                    next_action = finish if next_action is None else f"{next_action} {finish}"
                # The envelope names what was called (the macro); the
                # remediation names the step that failed.
                error = with_fields(
                    failure,
                    operation=name,
                    remediation=remediation,
                    retryable=retryable,
                    next_action=next_action,
                )
                return _fail(error, dict(produced) if len(kept) > 0 else None)
            completed.append(op["id"])
            if as_name is not None:
                scope[as_name] = value
                produced[as_name] = None if value is UNSET else json_ready(value)
            if is_mutation(op) and not self._rerun_protected(op, step_opts):
                unprotected.append(op["id"])
        output = evaluate_expr(field(macro, "output"), scope)
        return Ok(value=None if output is UNSET else json_ready(output), meta=meta)


class _Collector:
    """Gathers the items of a macro's ``paginate`` step, up to its page limit."""

    __slots__ = ("failure", "items", "limit", "meta", "pages")

    def __init__(self, limit: int, meta: ResponseMeta) -> None:
        self.limit = limit
        self.meta = meta
        self.items: list[object] = []
        self.pages = 0
        self.failure: Diagnostic | None = None

    def collect(self, page: PageAnswer) -> Flow[bool]:
        yield from ()
        if isinstance(page.result, Err):
            self.failure = page.result.error
            return False
        self.items.extend(page.items)
        self.meta = page.result.meta
        self.pages += 1
        return self.pages < self.limit


def _valid_url(url: str) -> bool:
    try:
        parts = urlsplit(url)
        if parts.scheme not in ("http", "https") or not parts.hostname:
            return False
        if parts.username or parts.password:
            return False
        _ = parts.port
        httpx.URL(url)
    except (ValueError, httpx.InvalidURL):
        return False
    return True
