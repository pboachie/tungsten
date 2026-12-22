# SPDX-License-Identifier: Apache-2.0
"""``ClientCore`` (sync, ``httpx.Client``) and ``AsyncClientCore`` (async,
``httpx.AsyncClient``): the behaviour of planning/06 with the semantics of
the TypeScript runtime's ``ClientCore``.

Both run the same flows (``_core.Engine``); only the I/O differs. No method
raises for API or transport errors: failures are ``Err`` results carrying
the diagnostic envelope. A bug (in the runtime, or a descriptor or validator
that raises) is reported as an ``UNEXPECTED_RESPONSE`` envelope too.
``AsyncClientCore`` runs on asyncio.

PHASE-4 CONTRACT: the signatures are shared with the Python emitter.
"""

from __future__ import annotations

import sys
import threading
from collections.abc import AsyncIterator, Iterator, Mapping
from types import TracebackType
from typing import Any, cast

if sys.version_info >= (3, 11):
    from typing import Self
else:
    from typing_extensions import Self

from ._core import Engine
from ._download import AsyncDownload, Download, DownloadStart
from ._drivers import AsyncDriver, SyncDriver, SyncStream, async_http, sync_http
from ._helpers import safe_id, safe_name
from ._oauth import AsyncOAuthFlow, OAuthFlow
from ._streams import AsyncEventStream, EventStream
from ._util import field
from .types import (
    ApiDescriptor,
    CallOptions,
    CheckpointOptions,
    CheckpointPage,
    ClientOptions,
    Diagnostic,
    DownloadOptions,
    Err,
    MacroDescriptor,
    Ok,
    OperationDescriptor,
    Page,
    Predicate,
    PreviewResult,
    Result,
    StreamEvent,
)


def _macro_name(macro: object) -> str:
    return safe_name(macro, "name", "<unknown macro>")


class ClientCore:
    """Synchronous runtime core used by generated clients. One instance per
    client: it owns the HTTP connection pool, the idempotency store, the
    confirmation-token key, the OAuth2 token cache and the registry of
    operations resolvable by id. Close it (or use it as a context manager)
    to release the pool."""

    def __init__(self, api: ApiDescriptor, options: ClientOptions | None = None) -> None:
        self.api = api
        self.options = options if options is not None else ClientOptions()
        self._engine = Engine(api, self.options)
        self._driver = SyncDriver(sync_http(getattr(self.options, "transport", None)))

    def register(self, *operations: OperationDescriptor) -> None:
        """Make operations resolvable by id (verification hooks, endpoint
        previews, macro steps). Operations passed to ``call`` are added too."""
        self._engine.register(*operations)

    def operation(self, operation_id: str) -> OperationDescriptor | None:
        """A registered operation by id."""
        return self._engine.operation(operation_id)

    def macro(self, name: str) -> MacroDescriptor | None:
        """A macro of ``ClientOptions.macros`` by name."""
        return self._engine.macro(name)

    def oauth(self, scheme: str) -> OAuthFlow:
        """The OAuth2 authorization-code helpers of the scheme ``scheme``:
        PKCE, the authorization URL, the code exchange and refresh."""
        return OAuthFlow(self._engine.oauth, self._driver.run, scheme)

    def call(
        self, op: OperationDescriptor, args: Mapping[str, Any], opts: CallOptions | None = None
    ) -> Result[Any]:
        """Validate, authenticate, apply idempotency and confirmation rules,
        send with retries and classify the response."""
        try:
            return self._driver.run(self._engine.call(op, args, opts))
        except Exception as error:
            return self._engine.internal(safe_id(op), error, "building or sending the request")

    def preview(
        self, op: OperationDescriptor, args: Mapping[str, Any], opts: CallOptions | None = None
    ) -> Result[PreviewResult]:
        """Run the operation's preview mode: local rendering (no network), a
        dry-run header, or a preview endpoint. Mutating operations get a
        confirmation token bound to these exact arguments for five minutes."""
        try:
            return self._driver.run(self._engine.preview(op, args, opts))
        except Exception as error:
            return self._engine.internal(safe_id(op), error, "rendering the preview")

    def pages(
        self, op: OperationDescriptor, args: Mapping[str, Any], opts: CallOptions | None = None
    ) -> Iterator[Result[Page[Any]]]:
        """Iterate pages (cursor, offset, page number or ``Link`` header);
        stops after the last page or after yielding the first error."""
        try:
            for page in self._driver.iterate(self._engine.pages(op, args, opts)):
                yield cast(Ok[Page[Any]] | Err, page)
        except Exception as error:
            yield self._engine.internal(safe_id(op), error, "paginating")

    def export_pages(
        self,
        op: OperationDescriptor,
        args: Mapping[str, Any],
        checkpoint: CheckpointOptions,
        opts: CallOptions | None = None,
    ) -> Iterator[Result[CheckpointPage[Any]]]:
        """Iterate the pages of a read-only operation like ``pages``, each with
        a sealed checkpoint token to persist once the page is committed to the
        sink; pass a saved token as ``checkpoint["resume"]`` after a restart to
        continue with the page after it. Never raises. A token that is
        malformed, altered, sealed under another key, older than
        ``max_age_ms``, stopped, or issued for other arguments, origin, tenant,
        scope or contract is refused (``VALIDATION_FAILED``) before any
        request. Page budgets, cycle detection, deadlines and cancellation
        apply per run."""
        try:
            for page in self._driver.iterate(self._engine.export_pages(op, args, checkpoint, opts)):
                yield cast(Ok[CheckpointPage[Any]] | Err, page)
        except Exception as error:
            yield self._engine.internal(safe_id(op), error, "exporting pages")

    def stream(
        self, op: OperationDescriptor, args: Mapping[str, Any], opts: CallOptions | None = None
    ) -> EventStream[Any]:
        """Iterate the events of the operation's event stream: one
        ``StreamEvent`` per server-sent event (``data`` decoded from JSON and
        validated), then the end of the stream or one final ``Err``. An error
        before the stream starts (validation, auth, an error status; retried
        by the rules of ``call``) is the only item. A started stream that
        drops is reconnected with ``Last-Event-ID``
        (``ClientOptions.max_reconnects``) when the operation is safe to
        repeat; otherwise, or when the reconnects are used up, a connection
        lost or an idle timeout ends it with a final ``Err``
        (``TRANSPORT_FAILED`` or ``UPSTREAM_UNAVAILABLE`` for a read,
        ``OUTCOME_UNKNOWN`` for a mutation; ``code`` ``STREAM_IDLE`` for
        ``ClientOptions.idle_timeout_ms``), as does an event that is not JSON
        or (with ``validate_responses="strict"``) does not match the event
        type. Leaving the loop closes the connection. The result has the
        helpers ``on``, ``collect``, ``reduce``, ``first`` and ``cancel``."""
        open_streams: list[SyncStream] = []
        stop = threading.Event()

        def close() -> None:
            # Shut the sockets down: the thread reading one wakes and closes it.
            for stream in list(open_streams):
                stream.interrupt()

        def items() -> Iterator[StreamEvent[Any] | Err]:
            try:
                for item in self._driver.iterate(
                    self._engine.stream(op, args, opts, stop.is_set), open_streams
                ):
                    yield cast(StreamEvent[Any] | Err, item)
            except Exception as error:
                yield self._engine.internal(safe_id(op), error, "streaming")

        return EventStream(
            items(), close, stop, safe_id(op), field(field(op, "agent"), "safety") != "read_only"
        )

    def download(
        self, op: OperationDescriptor, args: Mapping[str, Any], opts: DownloadOptions | None = None
    ) -> Result[Download]:
        """Send the operation and hand its 2xx body over unread, as a
        ``Download`` to read chunk by chunk or write to a sink: the body is
        never held in memory whole. Everything before the answer
        (validation, auth, idempotency, confirmation, retries, the scheduler,
        ``deadline_ms``) follows the rules of ``call``; an error status is read
        and classified as for ``call``. The body's reads are bounded by
        ``ClientOptions.idle_timeout_ms`` (default ``timeout_ms``), by
        ``deadline_ms`` and by ``max_bytes``; the connection and its scheduler
        capacity are held until the download ends or is closed."""
        try:
            result = self._driver.run(self._engine.download(op, args, opts))
        except Exception as error:
            return self._engine.internal(safe_id(op), error, "downloading")
        if isinstance(result, Ok):
            return Ok(value=Download(cast(DownloadStart, result.value)), meta=result.meta)
        return result

    def poll(
        self,
        op: OperationDescriptor,
        args: Mapping[str, Any],
        until: Predicate,
        interval_ms: int,
        budget_ms: int,
        opts: CallOptions | None = None,
    ) -> Result[Any]:
        """Call a read operation until ``until`` holds on its body or the
        budget runs out (``Ok.timed_out`` is True with the last answer)."""
        try:
            return self._driver.run(self._engine.poll(op, args, until, interval_ms, budget_ms, opts))
        except Exception as error:
            return self._engine.internal(safe_id(op), error, "polling")

    def run_macro(
        self, macro: MacroDescriptor, input: Mapping[str, Any], opts: CallOptions | None = None
    ) -> Result[Any]:
        """Run a compiled macro: steps in order, each step's result bound to
        its ``as`` name; returns the evaluated output, or the first failing
        step's envelope (naming the macro) with the completed steps' results
        as ``partial``. A ``destructive`` or ``irreversible`` macro needs
        ``confirm`` (a token from ``preview_macro``, or True when
        destructive)."""
        try:
            return self._driver.run(self._engine.run_macro(macro, input, opts))
        except Exception as error:
            return self._engine.internal(_macro_name(macro), error, "running the macro")

    def preview_macro(
        self, macro: MacroDescriptor, input: Mapping[str, Any], opts: CallOptions | None = None
    ) -> Result[PreviewResult]:
        """Preview a macro without sending anything: every step's request
        rendered from a dry evaluation, every step's effects and, unless the
        macro is read-only, a confirmation token bound to the macro and this
        exact input."""
        try:
            return self._driver.run(self._engine.preview_macro(macro, input, opts))
        except Exception as error:
            return self._engine.internal(_macro_name(macro), error, "previewing the macro")

    def close(self) -> None:
        """Release the HTTP connection pool."""
        self._driver.http.close()

    def __enter__(self) -> Self:
        return self

    def __exit__(
        self, kind: type[BaseException] | None, error: BaseException | None, traceback: TracebackType | None
    ) -> None:
        self.close()


class AsyncClientCore:
    """Asynchronous runtime core with the same semantics as ``ClientCore``.

    Bound a call with ``timeout_ms`` (the result is an envelope). When the
    task running a call is cancelled instead (``asyncio.timeout``,
    ``wait_for``) while a request is in flight, the request may have reached
    the server: the cancellation propagates and the call's envelope
    (``OUTCOME_UNKNOWN`` for a mutation, with how to check it) goes to
    ``ClientOptions.on_diagnostic``. So does what a call cancelled at another
    point (a retry wait, verification, a later macro step) already changed, or
    may have. A confirmation token it carried is spent."""

    def __init__(self, api: ApiDescriptor, options: ClientOptions | None = None) -> None:
        self.api = api
        self.options = options if options is not None else ClientOptions()
        self._engine = Engine(api, self.options)
        self._driver = AsyncDriver(async_http(getattr(self.options, "transport", None)), self._cancelled)

    def _cancelled(self, error: object) -> object:
        """A call was cancelled with a request in flight or after it changed
        something: its envelope goes to ``on_diagnostic``, since the caller
        gets no result."""
        observer = self.options.on_diagnostic
        return observer(cast(Diagnostic, error)) if callable(observer) else None

    def register(self, *operations: OperationDescriptor) -> None:
        """Make operations resolvable by id."""
        self._engine.register(*operations)

    def operation(self, operation_id: str) -> OperationDescriptor | None:
        """A registered operation by id."""
        return self._engine.operation(operation_id)

    def macro(self, name: str) -> MacroDescriptor | None:
        """A macro of ``ClientOptions.macros`` by name."""
        return self._engine.macro(name)

    def oauth(self, scheme: str) -> AsyncOAuthFlow:
        """See ``ClientCore.oauth``."""
        return AsyncOAuthFlow(self._engine.oauth, self._driver.run, scheme)

    async def call(
        self, op: OperationDescriptor, args: Mapping[str, Any], opts: CallOptions | None = None
    ) -> Result[Any]:
        """See ``ClientCore.call``."""
        try:
            return await self._driver.run(self._engine.call(op, args, opts))
        except Exception as error:
            return self._engine.internal(safe_id(op), error, "building or sending the request")

    async def preview(
        self, op: OperationDescriptor, args: Mapping[str, Any], opts: CallOptions | None = None
    ) -> Result[PreviewResult]:
        """See ``ClientCore.preview``."""
        try:
            return await self._driver.run(self._engine.preview(op, args, opts))
        except Exception as error:
            return self._engine.internal(safe_id(op), error, "rendering the preview")

    async def pages(
        self, op: OperationDescriptor, args: Mapping[str, Any], opts: CallOptions | None = None
    ) -> AsyncIterator[Result[Page[Any]]]:
        """See ``ClientCore.pages``."""
        try:
            async for page in self._driver.iterate(self._engine.pages(op, args, opts)):
                yield cast(Ok[Page[Any]] | Err, page)
        except Exception as error:
            yield self._engine.internal(safe_id(op), error, "paginating")

    async def export_pages(
        self,
        op: OperationDescriptor,
        args: Mapping[str, Any],
        checkpoint: CheckpointOptions,
        opts: CallOptions | None = None,
    ) -> AsyncIterator[Result[CheckpointPage[Any]]]:
        """See ``ClientCore.export_pages``."""
        try:
            async for page in self._driver.iterate(self._engine.export_pages(op, args, checkpoint, opts)):
                yield cast(Ok[CheckpointPage[Any]] | Err, page)
        except Exception as error:
            yield self._engine.internal(safe_id(op), error, "exporting pages")

    def stream(
        self, op: OperationDescriptor, args: Mapping[str, Any], opts: CallOptions | None = None
    ) -> AsyncEventStream[Any]:
        """See ``ClientCore.stream``. The result is also an async iterator;
        ``cancel()`` abandons a read in progress in another task."""
        stop = threading.Event()
        opened: list[object] = []

        async def items() -> AsyncIterator[StreamEvent[Any] | Err]:
            try:
                flow = self._engine.stream(op, args, opts, stop.is_set)
                async for item in self._driver.iterate(flow, opened):
                    yield cast(StreamEvent[Any] | Err, item)
            except Exception as error:
                yield self._engine.internal(safe_id(op), error, "streaming")

        return AsyncEventStream(
            items(), stop, safe_id(op), field(field(op, "agent"), "safety") != "read_only", opened
        )

    async def download(
        self, op: OperationDescriptor, args: Mapping[str, Any], opts: DownloadOptions | None = None
    ) -> Result[AsyncDownload]:
        """See ``ClientCore.download``; the result is an ``AsyncDownload``."""
        try:
            result = await self._driver.run(self._engine.download(op, args, opts))
        except Exception as error:
            return self._engine.internal(safe_id(op), error, "downloading")
        if isinstance(result, Ok):
            return Ok(value=AsyncDownload(cast(DownloadStart, result.value)), meta=result.meta)
        return result

    async def poll(
        self,
        op: OperationDescriptor,
        args: Mapping[str, Any],
        until: Predicate,
        interval_ms: int,
        budget_ms: int,
        opts: CallOptions | None = None,
    ) -> Result[Any]:
        """See ``ClientCore.poll``."""
        try:
            return await self._driver.run(self._engine.poll(op, args, until, interval_ms, budget_ms, opts))
        except Exception as error:
            return self._engine.internal(safe_id(op), error, "polling")

    async def run_macro(
        self, macro: MacroDescriptor, input: Mapping[str, Any], opts: CallOptions | None = None
    ) -> Result[Any]:
        """See ``ClientCore.run_macro``."""
        try:
            return await self._driver.run(self._engine.run_macro(macro, input, opts))
        except Exception as error:
            return self._engine.internal(_macro_name(macro), error, "running the macro")

    async def preview_macro(
        self, macro: MacroDescriptor, input: Mapping[str, Any], opts: CallOptions | None = None
    ) -> Result[PreviewResult]:
        """See ``ClientCore.preview_macro``."""
        try:
            return await self._driver.run(self._engine.preview_macro(macro, input, opts))
        except Exception as error:
            return self._engine.internal(_macro_name(macro), error, "previewing the macro")

    async def aclose(self) -> None:
        """Release the HTTP connection pool."""
        await self._driver.http.aclose()

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(
        self, kind: type[BaseException] | None, error: BaseException | None, traceback: TracebackType | None
    ) -> None:
        await self.aclose()
