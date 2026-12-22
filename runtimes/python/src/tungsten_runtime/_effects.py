# SPDX-License-Identifier: Apache-2.0
"""The I/O a flow asks its driver to perform.

Every behaviour of the runtime (validation, auth, idempotency, retries,
classification, previews, verification, pagination, macros) is written once,
as generator functions ("flows") that ``yield`` an effect whenever they need
I/O and receive its result. ``_drivers`` runs flows on ``httpx.Client``
(``ClientCore``) or ``httpx.AsyncClient`` (``AsyncClientCore``), so the two
cores differ only in how they perform these effects.
"""

from __future__ import annotations

from collections.abc import Callable, Generator, Mapping
from dataclasses import dataclass
from typing import Literal, TypeVar, cast

from .types import HttpMethod

T = TypeVar("T")


@dataclass(frozen=True, slots=True)
class AttemptRequest:
    """One HTTP attempt: sent once, never following redirects."""

    url: str
    method: HttpMethod
    headers: Mapping[str, str]
    #: The bytes, or the attempt of a streamed upload (``_upload.UploadAttempt``).
    body: bytes | object | None
    timeout_ms: float
    #: True: hand a ``text/event-stream`` answer with a 2xx status back
    #: unread, as a ``Streaming`` outcome. ``"bytes"``: hand back any 2xx
    #: answer that has a body (a download), its reads still bounded by
    #: ``deadline_ms``. Any other answer is read as usual.
    stream: bool | Literal["bytes"] = False
    #: With ``stream``: the silence, in milliseconds, after which a read of
    #: the body times out. Default ``timeout_ms``.
    idle_ms: float | None = None
    deadline_ms: float | None = None
    max_response_bytes: int | None = None
    #: The URL with its secrets redacted, for the HTTP client's request log.
    display_url: str | None = None


@dataclass(frozen=True, slots=True)
class Answered:
    """A response arrived; ``body`` is None when reading it failed."""

    status: int
    headers: Mapping[str, str]
    body: bytes | None
    #: Why the body could not be read: the deadline or a broken connection.
    body_failure: Literal["timeout", "broken", "oversized"] | None
    #: Decoded body bytes read, whether or not the body was complete.
    received: int = 0
    #: With ``oversized``: the content coding the body was refused for, unread,
    #: as text for a message (``content coding 'gzip, gzip'``).
    refused_coding: str | None = None


@dataclass(frozen=True, slots=True)
class Streaming:
    """A 2xx ``text/event-stream`` answer (or download) whose body has not been read.
    ``stream`` is the driver's handle: read it with ``read_chunk`` (the
    driver closes it when the iteration ends)."""

    status: int
    headers: Mapping[str, str]
    stream: object


@dataclass(frozen=True, slots=True)
class NotSent:
    """The request cannot have reached the server (DNS, refused, TLS, connect timeout)."""

    detail: str


@dataclass(frozen=True, slots=True)
class Lost:
    """Sent or possibly sent, then the connection failed without a response."""

    detail: str


#: The outcome of every send of a flow finished without I/O after its task
#: was cancelled; compared by identity.
CANCELLED_SEND = Lost("cancelled")


@dataclass(frozen=True, slots=True)
class TimedOut:
    """No response within the attempt's deadline, after the request was (possibly) sent."""

    #: The operation's total deadline, not the per-attempt timeout, ran out.
    deadline: bool = False


AttemptOutcome = Answered | Streaming | NotSent | Lost | TimedOut


@dataclass(frozen=True, slots=True)
class Send:
    request: AttemptRequest


@dataclass(frozen=True, slots=True)
class Sleep:
    ms: float


@dataclass(frozen=True, slots=True)
class StoreGet:
    store: object
    scope: str
    logical_id: str


@dataclass(frozen=True, slots=True)
class StorePut:
    store: object
    scope: str
    logical_id: str
    key: str


@dataclass(frozen=True, slots=True)
class Observe:
    """Call an observer (middleware hook, ``on_diagnostic``). Its failures and
    its return value are ignored; an awaitable result is awaited by the async
    driver."""

    fn: Callable[..., object]
    args: tuple[object, ...]


@dataclass(frozen=True, slots=True)
class Invoke:
    """Call ``fn(*args)`` and hand its result back (an awaitable result is
    awaited by the async driver, refused by the sync one). Unlike ``Observe``
    its failures reach the flow."""

    fn: Callable[..., object]
    args: tuple[object, ...]


@dataclass(frozen=True, slots=True)
class Shared:
    """Run ``flow()`` once for every concurrent request of the same ``key``
    (single-flight); the result or exception is shared."""

    key: str
    flow: Callable[[], Flow[str]]


@dataclass(frozen=True, slots=True)
class Emit:
    """Hand one item to the caller of an iterating flow (``pages``)."""

    item: object


@dataclass(frozen=True, slots=True)
class ReadChunk:
    """Read the next chunk of the body of a ``Streaming`` outcome."""

    stream: object


@dataclass(frozen=True, slots=True)
class CloseStream:
    """Release the connection of a ``Streaming`` outcome before the iteration
    ends (a reconnect replaces it)."""

    stream: object


@dataclass(frozen=True, slots=True)
class Chunk:
    data: bytes


@dataclass(frozen=True, slots=True)
class StreamEnded:
    """The body ended."""


@dataclass(frozen=True, slots=True)
class StreamFailed:
    """The body could not be read: no bytes within the attempt timeout, the
    deadline of a download ran out, or the connection failed before the
    stream ended."""

    kind: Literal["timeout", "deadline", "lost"]


ReadOutcome = Chunk | StreamEnded | StreamFailed


@dataclass(frozen=True, slots=True)
class StoreReserve:
    store: object
    scope: str
    logical_id: str
    key: str


@dataclass(frozen=True, slots=True)
class Track:
    """Give the driver ``report``, the first effect of a public call: the
    envelope of what the call changed, or may have, so far, or None. It is what
    the caller of a cancelled call is told."""

    report: Callable[[], object]


class PollExpired(Exception):
    """The absolute polling deadline elapsed."""


@dataclass(frozen=True, slots=True)
class Acquire:
    """Wait for capacity of a ``RequestScheduler``; the result is a
    ``Permit`` or a ``Rejection``. Inside ``Bounded`` the deadline also ends
    the wait."""

    scheduler: object
    key: str
    kind: Literal["call", "stream"]
    random: Callable[[], float]
    #: Absolute ``time.monotonic()`` milliseconds that also end the wait.
    deadline_ms: float | None = None


@dataclass(frozen=True, slots=True)
class Bounded:
    effect: object
    deadline_ms: float


Effect = (
    Acquire
    | Bounded
    | Send
    | Sleep
    | StoreGet
    | StorePut
    | StoreReserve
    | Observe
    | Invoke
    | Shared
    | Emit
    | ReadChunk
    | CloseStream
    | Track
)


Flow = Generator[Effect, object, T]


def send(request: AttemptRequest) -> Flow[AttemptOutcome]:
    outcome = yield Send(request)
    return cast(AttemptOutcome, outcome)


def read_chunk(stream: object) -> Flow[ReadOutcome]:
    outcome = yield ReadChunk(stream)
    return cast(ReadOutcome, outcome)


def close_stream(stream: object) -> Flow[None]:
    yield CloseStream(stream)


def acquire(
    scheduler: object,
    key: str,
    kind: Literal["call", "stream"],
    random: Callable[[], float],
    deadline_ms: float | None = None,
) -> Flow[object]:
    return (yield Acquire(scheduler, key, kind, random, deadline_ms))


def sleep(ms: float) -> Flow[None]:
    yield Sleep(ms)


def store_get(store: object, scope: str, logical_id: str) -> Flow[object]:
    found = yield StoreGet(store, scope, logical_id)
    return found


def store_put(store: object, scope: str, logical_id: str, key: str) -> Flow[None]:
    yield StorePut(store, scope, logical_id, key)


def observe(fn: object, *args: object) -> Flow[None]:
    if callable(fn):
        yield Observe(fn, args)


def invoke(fn: Callable[..., object], *args: object) -> Flow[object]:
    result = yield Invoke(fn, args)
    return result


def shared(key: str, flow: Callable[[], Flow[str]]) -> Flow[str]:
    value = yield Shared(key, flow)
    return cast(str, value)


def emit(item: object) -> Flow[None]:
    yield Emit(item)


def store_reserve(store: object, scope: str, logical_id: str, key: str) -> Flow[object]:
    return (yield StoreReserve(store, scope, logical_id, key))
