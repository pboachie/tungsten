// SPDX-License-Identifier: Apache-2.0
//! Sending with tier-aware retries, classification of the answer into a
//! result or an envelope, and OAuth2 client-credentials tokens.

use crate::telemetry::{Pending, PendingKind};
use crate::{TelemetryOutcome, TelemetryPhase, TelemetryQueueReason};
use std::collections::BTreeMap;
use std::sync::atomic::Ordering;
use std::time::Duration;

use serde_json::{Map, Value};
use url::Url;

use crate::auth::{BoxFuture, OAuthClient, TokenSource};
use crate::classify::{
    CallContext, OutcomeCheck, UnknownFields, change_of, classify_error, decode_body, is_json_body,
    is_mutation, match_response, outcome_unknown, request_id_of, verify_callable,
};
use crate::client::{CachedToken, ClientCore};
use crate::dispatch::BodySink;
use crate::envelope::{Diag, scrub_diagnostic};
use crate::expr::{describe_predicate, evaluate_expr, resolve_ref};
use crate::helpers::{sent_arguments, with_arguments, with_wire_names};
use crate::idempotency::has_replay_protection;
use crate::prepare::{Lost, Prepared, Step, fail, with_auth_query};
use crate::scheduler::{Kind, Rejection};
use crate::serialize::Payload;
use crate::serialize::encode_component;
use crate::stream::{Sent, StreamStart};
use crate::transport::{AttemptOutcome, AttemptRequest, BodyFailure, attempt, parse_retry_after};
use crate::types::{
    CallOptions, Category, Diagnostic, Error, HttpMethod, Jitter, OperationDescriptor,
    ParamLocation, RequestContext, Response, ResponseContext, ResponseKind, ResponseMeta,
    Retryable, Safety, StatusMatch, ValidateResponses,
};
use crate::util::{envelope_value, get_path, get_path_str, looks_sensitive, redact_paths};

/// Largest client-credentials token response read, in decoded bytes.
const MAX_CLIENT_TOKEN_RESPONSE_BYTES: u64 = 1_048_576;

/// Same-origin redirects followed for one read attempt.
const MAX_REDIRECTS: usize = 5;

fn is_redirect(status: u16) -> bool {
    matches!(status, 301 | 302 | 303 | 307 | 308)
}

fn retryable_category(category: Category) -> bool {
    matches!(
        category,
        Category::RateLimited
            | Category::UpstreamUnavailable
            | Category::TransportFailed
            | Category::OutcomeUnknown
    )
}

const EMPTY_PAYLOAD: &Payload = &Payload::Empty;

/// Which 2xx answers [`ClientCore::send_with`] returns unread.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Handover {
    /// None: every body is read.
    Buffered,
    /// A `text/event-stream` body (an event stream).
    Events,
    /// Any body (a download), which holds an ordinary request's capacity.
    Bytes,
}

impl Prepared<'_> {
    /// The failure to return instead of one that says nothing about an
    /// earlier attempt, which may have taken effect. The call's telemetry
    /// then describes the answer to that attempt.
    fn lost_outcome(&self) -> Option<Error> {
        let lost = crate::idempotency::lock(&self.lost);
        let lost = lost.as_ref()?;
        if let Some(span) = crate::telemetry::current() {
            span.read(lost.read);
        }
        Some(lost.error.clone())
    }
}

impl ClientCore {
    /// Before a request is sent again whose earlier send was dropped by the
    /// caller: when that send may have reached the server, a mutation without
    /// replay protection is not repeated (the error), and one with it keeps
    /// the unknown outcome in case the repeat is never sent.
    pub(crate) fn resume_dropped(&self, prepared: &Prepared<'_>) -> Step<()> {
        let attempts = prepared.unsettled.load(Ordering::Relaxed);
        if attempts == 0 || !is_mutation(prepared.op) {
            return Ok(());
        }
        let protected = has_replay_protection(prepared.op, prepared.key.as_deref());
        let mut lost = crate::idempotency::lock(&prepared.lost);
        let error = match lost.as_ref() {
            Some(lost) => lost.error.clone(),
            None => {
                let key = prepared
                    .key
                    .as_deref()
                    .map(|key| (key, prepared.key_header.as_str()));
                let mut error = self.dropped_outcome(prepared.op, &prepared.args, key, attempts);
                *error.diagnostic = scrub_diagnostic(*error.diagnostic, &prepared.secrets);
                *lost = Some(Lost {
                    error: error.clone(),
                    read: None,
                });
                error
            }
        };
        if protected { Ok(()) } else { Err(error) }
    }

    /// The outcome of a mutation whose `attempts`th attempt was dropped while
    /// it was in flight; `key` is its idempotency key and that key's header.
    pub(crate) fn dropped_outcome(
        &self,
        op: &OperationDescriptor,
        args: &Map<String, Value>,
        key: Option<(&str, &str)>,
        attempts: u32,
    ) -> Error {
        let check = if has_replay_protection(op, key.map(|(key, _)| key)) {
            None
        } else {
            self.outcome_check(op, args)
        };
        let ctx = CallContext {
            api: &self.inner.api,
            op,
            key: key.map(|(key, _)| key),
            key_header: key.map_or("", |(_, header)| header),
            attempts,
            check: check.as_ref(),
            unreplayed: false,
        };
        fail(outcome_unknown(
            &ctx,
            "An earlier wait for the answer was dropped after the request was possibly sent.",
            UnknownFields::default(),
        ))
    }

    pub(crate) fn check_send_deadline(
        &self,
        prepared: &Prepared<'_>,
        attempts: u32,
        check: Option<&OutcomeCheck>,
    ) -> Step<()> {
        if let Err(expired) = crate::verify::check_poll_deadline(&prepared.op.id) {
            if let Some(lost) = prepared.lost_outcome() {
                return Err(lost);
            }
            if is_mutation(prepared.op) && prepared.may_have_sent.load(Ordering::Relaxed) {
                let ctx = CallContext {
                    api: &self.inner.api,
                    op: prepared.op,
                    key: prepared.key.as_deref(),
                    key_header: &prepared.key_header,
                    attempts,
                    check,
                    unreplayed: false,
                };
                return Err(fail(scrub_diagnostic(
                    outcome_unknown(
                        &ctx,
                        if crate::verify::call_deadline_expired() {
                            "The operation deadline expired after a request was possibly sent."
                        } else {
                            "The polling budget expired after a request was possibly sent."
                        },
                        UnknownFields::default(),
                    ),
                    &prepared.secrets,
                )));
            }
            return Err(expired);
        }
        Ok(())
    }

    pub(crate) async fn send(
        &self,
        prepared: &Prepared<'_>,
        opts: &CallOptions,
    ) -> Step<Response<Option<Value>>> {
        self.send_tracked(prepared, opts, &mut String::new(), None)
            .await
    }

    /// Send; a typed call passes the `sink` that takes a JSON success body
    /// straight from its bytes, and the response's value is then `None`.
    pub(crate) async fn send_tracked(
        &self,
        prepared: &Prepared<'_>,
        opts: &CallOptions,
        request_url: &mut String,
        sink: Option<&mut (dyn BodySink + '_)>,
    ) -> Step<Response<Option<Value>>> {
        match self.send_with(prepared, opts, Handover::Buffered, sink).await? {
            Sent::Response(response, url) => {
                *request_url = url;
                Ok(response)
            }
            Sent::Stream(_) => Err(fail(
                Diag::new(prepared.op.id.clone(), Category::UnexpectedResponse)
                    .remediation(
                        "The SDK received an event stream it did not ask for. This is a bug in the runtime; report it. If the call may have been sent, check its effect before repeating it.",
                    )
                    .retryable(Retryable::Never)
                    .build(),
            )),
        }
    }

    /// Send with retries. With [`Handover::Events`], a 2xx
    /// `text/event-stream` answer is returned unread as [`Sent::Stream`];
    /// with [`Handover::Bytes`], any 2xx answer with a body (a download).
    /// Every other answer is classified as usual.
    pub(crate) async fn send_with(
        &self,
        prepared: &Prepared<'_>,
        opts: &CallOptions,
        handover: Handover,
        mut sink: Option<&mut (dyn BodySink + '_)>,
    ) -> Step<Sent> {
        let stream = handover == Handover::Events;
        let download = handover == Handover::Bytes;
        let op = prepared.op;
        let retries = self.retry_options(op);
        let mutation = is_mutation(op);
        let protected = has_replay_protection(op, prepared.key.as_deref());
        let check = if mutation && !protected {
            self.outcome_check(op, &prepared.args)
        } else {
            None
        };
        let timeout = self.timeout(opts);
        let real_headers: Vec<(String, String)> = prepared
            .headers
            .pairs()
            .map(|(n, v)| (n.to_owned(), v.to_owned()))
            .collect();
        let span = crate::telemetry::current();
        let mut attempts: u32 = 0;
        loop {
            self.check_send_deadline(prepared, attempts, check.as_ref())?;
            attempts += 1;
            let mut ctx = RequestContext {
                operation: op.id.clone(),
                attempt: attempts,
                method: prepared.method,
                url: prepared.display_url.clone(),
                headers: prepared.headers.to_map(true),
                body: match &prepared.payload {
                    Payload::Empty => None,
                    _ => Some(prepared.display_body.clone()),
                },
            };
            for m in &self.inner.middleware {
                m.on_request(&ctx);
            }
            self.check_send_deadline(prepared, attempts, check.as_ref())?;
            let queued = span.as_ref().map(|span| span.attempt() + 1);
            let queue = Pending::new(
                span.as_ref().filter(|_| self.inner.scheduler.is_some()),
                PendingKind::Phase(TelemetryPhase::Queue, queued),
            );
            let mut permit = match self.admit(prepared, stream).await {
                Ok(permit) => {
                    let start = queue.done();
                    if permit.is_some()
                        && let Some(span) = &span
                    {
                        span.phase(
                            TelemetryPhase::Queue,
                            start,
                            None,
                            false,
                            queued,
                            Some(TelemetryQueueReason::Admitted),
                        );
                    }
                    if permit.is_some()
                        && attempts == 1
                        && let Some(scheduler) = &self.inner.scheduler
                    {
                        scheduler.record_call(&self.scope_key(prepared));
                    }
                    permit
                }
                Err(rejected) => {
                    // A wait ended by the call's deadline reports that.
                    let rejected = self
                        .check_send_deadline(prepared, attempts, check.as_ref())
                        .err()
                        .unwrap_or(rejected);
                    let start = queue.done();
                    if let Some(span) = &span {
                        span.phase(
                            TelemetryPhase::Queue,
                            start,
                            Some(&rejected.diagnostic),
                            false,
                            queued,
                            Some(crate::telemetry::queue_reason(Some(&rejected.diagnostic))),
                        );
                    }
                    return Err(prepared.lost_outcome().unwrap_or(rejected));
                }
            };
            self.check_send_deadline(prepared, attempts, check.as_ref())?;
            let attempt_number = span.as_ref().map(|span| span.next_attempt());
            if let (Some(span), Some(n)) = (&span, attempt_number) {
                span.attempt_start(n);
            }
            let sending = Pending::new(
                span.as_ref(),
                PendingKind::Attempt(attempt_number.unwrap_or(0)),
            );
            // Redirects are never followed by the HTTP client: it would
            // forward custom credential headers (API keys, CSRF headers) to
            // another origin. A read follows same-origin redirects here; a
            // mutation follows none.
            let mut url = prepared.url.clone();
            let mut method = prepared.method;
            let mut body: &Payload = &prepared.payload;
            let upload = match &prepared.payload {
                Payload::Upload(source) => Some(source.clone()),
                _ => None,
            };
            let mut uploading = upload.as_ref().map(crate::upload::UploadSource::attempt);
            let mut headers = real_headers.clone();
            // Settled below by an answer; a send dropped before that is not.
            let unsettled = prepared.unsettled.swap(attempts, Ordering::Relaxed);
            let mut outcome = attempt(
                &self.inner.http,
                &AttemptRequest {
                    url: &url,
                    method,
                    headers: &headers,
                    body,
                    timeout,
                    stream,
                    download,
                    upload: uploading.as_ref(),
                    idle: self.inner.idle_timeout.filter(|_| stream || download),
                    max_response_bytes: opts.max_response_bytes.or(self.inner.max_response_bytes),
                },
            )
            .await;
            if !matches!(outcome, AttemptOutcome::NotSent(_)) {
                prepared.may_have_sent.store(true, Ordering::Relaxed);
            }
            let mut hops = 0;
            // Set when a redirect is not followed because the one-shot upload
            // cannot be sent again.
            let mut unreplayed = false;
            while !self.inner.redirects_disabled && !mutation && hops < MAX_REDIRECTS {
                let AttemptOutcome::Response {
                    status,
                    headers: answer,
                    body_failure,
                    ..
                } = &outcome
                else {
                    break;
                };
                if *body_failure == Some(BodyFailure::Oversized) || !is_redirect(*status) {
                    break;
                }
                let status = *status;
                let Some((next, shown)) = self.redirect_target(
                    prepared,
                    &url,
                    answer.get("location").map(String::as_str),
                ) else {
                    break;
                };
                let rewrite = !matches!(status, 307 | 308)
                    && !matches!(method, HttpMethod::Get | HttpMethod::Head);
                // A streamed body is read again for the redirect, never
                // replayed from a spent one-shot source.
                if !rewrite && upload.as_ref().is_some_and(|source| !source.sendable()) {
                    unreplayed = true;
                    break;
                }
                uploading = upload
                    .as_ref()
                    .filter(|_| !rewrite)
                    .map(crate::upload::UploadSource::attempt);
                url = next;
                if rewrite {
                    method = HttpMethod::Get;
                    body = EMPTY_PAYLOAD;
                    headers.retain(|(n, _)| {
                        !n.eq_ignore_ascii_case("content-type")
                            && !n.eq_ignore_ascii_case("content-length")
                    });
                }
                ctx.url = shown;
                ctx.method = method;
                self.check_send_deadline(prepared, attempts, check.as_ref())?;
                outcome = attempt(
                    &self.inner.http,
                    &AttemptRequest {
                        url: &url,
                        method,
                        headers: &headers,
                        body,
                        timeout,
                        stream,
                        download,
                        upload: uploading.as_ref(),
                        idle: self.inner.idle_timeout.filter(|_| stream || download),
                        max_response_bytes: opts
                            .max_response_bytes
                            .or(self.inner.max_response_bytes),
                    },
                )
                .await;
                if !matches!(outcome, AttemptOutcome::NotSent(_)) {
                    prepared.may_have_sent.store(true, Ordering::Relaxed);
                }
                hops += 1;
            }
            let call_ctx = CallContext {
                api: &self.inner.api,
                op,
                key: prepared.key.as_deref(),
                key_header: &prepared.key_header,
                attempts,
                check: check.as_ref(),
                unreplayed,
            };
            let responded = matches!(
                outcome,
                AttemptOutcome::Response { .. } | AttemptOutcome::Streaming { .. }
            );
            let read = match &outcome {
                AttemptOutcome::Response { read, .. } => Some(*read),
                _ => None,
            };
            if let Some(span) = &span {
                span.read(read);
            }
            let rejected = uploading
                .as_ref()
                .and_then(|sent| crate::upload::attempt_failure(&call_ctx, sent, mutation));
            // The server cannot have processed a request it never got, or
            // whose body was abandoned before its last byte.
            let unprocessed = rejected.is_some() || matches!(outcome, AttemptOutcome::NotSent(_));
            let classified = match rejected {
                Some(error) => Err(error),
                None => self.classify_response(
                    &call_ctx,
                    prepared,
                    outcome,
                    &ctx,
                    timeout,
                    sink.as_deref_mut(),
                ),
            };
            let error = match classified {
                Ok(mut sent) => {
                    let start = sending.done();
                    if let (Some(span), Some(n)) = (&span, attempt_number) {
                        let status = match &sent {
                            Sent::Response(response, _) => response.meta.status,
                            Sent::Stream(start) => start.meta.status,
                        };
                        span.attempt_end(n, start, None, false, Some(status));
                    }
                    if let Some(mut permit) = permit.take() {
                        permit.settle(None);
                        // An open event stream or download keeps its capacity until it is dropped.
                        if let Sent::Stream(ref mut start) = sent {
                            start.body.hold(permit);
                        }
                    }
                    if let Sent::Response(_, ref mut effective) = sent {
                        *effective = url;
                    }
                    return Ok(sent);
                }
                Err(error) => {
                    let start = sending.done();
                    if let (Some(span), Some(n)) = (&span, attempt_number) {
                        span.attempt_end(
                            n,
                            start,
                            Some(&error.diagnostic),
                            false,
                            error.diagnostic.http_status,
                        );
                    }
                    error
                }
            };
            if let Some(mut permit) = permit.take() {
                if error.diagnostic.category == Category::RateLimited {
                    permit.settle(Some(error.diagnostic.retry_after_ms));
                } else if responded {
                    permit.settle(None);
                }
            }
            let Error {
                diagnostic,
                partial,
            } = error;
            let diagnostic = scrub_diagnostic(*diagnostic, &prepared.secrets);
            if unprocessed || diagnostic.category != Category::OutcomeUnknown {
                prepared.unsettled.store(unsettled, Ordering::Relaxed);
            }
            if diagnostic.http_status == Some(401) {
                self.forget_client_token(prepared).await;
            }
            if mutation && diagnostic.category == Category::OutcomeUnknown {
                let mut lost = crate::idempotency::lock(&prepared.lost);
                if !unprocessed || lost.is_none() {
                    *lost = Some(Lost {
                        error: Error {
                            diagnostic: Box::new(diagnostic.clone()),
                            partial: partial.clone(),
                        },
                        read,
                    });
                }
            }
            // An attempt the server did not process leaves the outcome of an
            // earlier one unknown; an answer is reported as it is.
            let done = |d: Diagnostic, p: Option<Box<Value>>| {
                let earlier = if unprocessed {
                    prepared.lost_outcome()
                } else {
                    None
                };
                earlier.unwrap_or_else(|| Error {
                    diagnostic: Box::new(d),
                    partial: p,
                })
            };
            if attempts > retries.max || !retryable_category(diagnostic.category) {
                return Err(done(diagnostic, partial));
            }
            if matches!(
                diagnostic.retryable,
                Retryable::Never | Retryable::AfterRemediation
            ) || (mutation && !protected)
            {
                return Err(done(diagnostic, partial));
            }
            if upload.as_ref().is_some_and(|source| !source.sendable()) {
                return Err(crate::upload::one_shot_spent(done(diagnostic, partial)));
            }
            let delay_ms = match diagnostic.retry_after_ms {
                Some(after) if retries.honor_retry_after => {
                    if after as f64 > retries.max_ms {
                        return Err(done(diagnostic, partial));
                    }
                    after as f64
                }
                _ => {
                    let exponent = i32::try_from(attempts - 1).unwrap_or(i32::MAX);
                    let ceiling = retries.max_ms.min(retries.base_ms * 2f64.powi(exponent));
                    let random = self.random();
                    match retries.jitter {
                        Jitter::None => ceiling,
                        Jitter::Equal => ceiling / 2.0 + random * ceiling / 2.0,
                        Jitter::Full => random * ceiling,
                    }
                }
            };
            // Callers sharing a quota share one retry budget. An answer that
            // asked for the attempt it refuses does not settle what became of
            // an earlier one.
            if let Some(scheduler) = &self.inner.scheduler
                && !scheduler.allow_retry(&self.scope_key(prepared))
            {
                return Err(prepared
                    .lost_outcome()
                    .unwrap_or_else(|| done(diagnostic, partial)));
            }
            for m in &self.inner.middleware {
                m.on_retry(&ctx, &diagnostic);
            }
            self.check_send_deadline(prepared, attempts, check.as_ref())?;
            let delay = crate::util::duration_from_ms(delay_ms);
            // A retry that could not start before the deadline is not waited for.
            if crate::verify::call_deadline()
                .is_some_and(|deadline| std::time::Instant::now() + delay >= deadline)
            {
                if let Some(span) = &span {
                    span.phase_outcome(
                        TelemetryPhase::RetryBackoff,
                        std::time::Instant::now(),
                        TelemetryOutcome::DeadlineExceeded,
                        attempt_number,
                        None,
                    );
                }
                // This answer asked for another attempt, so it does not
                // settle what became of an earlier one.
                return Err(prepared
                    .lost_outcome()
                    .unwrap_or_else(|| done(diagnostic, partial)));
            }
            let backoff = Pending::new(
                span.as_ref(),
                PendingKind::Phase(TelemetryPhase::RetryBackoff, attempt_number),
            );
            tokio::time::sleep(delay).await;
            let start = backoff.done();
            if let Some(span) = &span {
                span.phase(
                    TelemetryPhase::RetryBackoff,
                    start,
                    None,
                    false,
                    attempt_number,
                    None,
                );
            }
        }
    }

    fn scope_key(&self, prepared: &Prepared<'_>) -> String {
        self.inner
            .scheduler
            .as_ref()
            .map(|s| s.scope_key(&prepared.url, self.inner.tenant.as_deref()))
            .unwrap_or_default()
    }

    /// Wait for scheduler capacity for one attempt: `None` without a
    /// scheduler; an error (nothing is sent) when no capacity was given.
    async fn admit(
        &self,
        prepared: &Prepared<'_>,
        stream: bool,
    ) -> Step<Option<crate::scheduler::Permit>> {
        let Some(scheduler) = &self.inner.scheduler else {
            return Ok(None);
        };
        let key = self.scope_key(prepared);
        let core = self.clone();
        let random = std::sync::Arc::new(move || core.random());
        let kind = if stream { Kind::Stream } else { Kind::Call };
        match scheduler
            .acquire(&key, kind, crate::verify::effective_deadline(), random)
            .await
        {
            Ok(permit) => Ok(Some(permit)),
            Err(rejection) => Err(fail(rejected(&prepared.op.id, rejection, stream))),
        }
    }

    /// The URL a read's redirect points to, when it stays on the request's
    /// origin (scheme, host and port), with the auth query re-applied; `None`
    /// for any other origin, which is reported instead of followed.
    fn redirect_target(
        &self,
        prepared: &Prepared<'_>,
        from: &str,
        location: Option<&str>,
    ) -> Option<(String, String)> {
        let location = location.filter(|l| !l.is_empty())?;
        let base = Url::parse(from).ok()?;
        let target = base.join(location).ok()?;
        if target.origin() != base.origin()
            || !target.username().is_empty()
            || target.password().is_some()
        {
            return None;
        }
        Some(with_auth_query(
            target,
            &prepared.auth_query,
            &prepared.hidden_query,
        ))
    }

    fn classify_response(
        &self,
        call_ctx: &CallContext<'_>,
        prepared: &Prepared<'_>,
        outcome: AttemptOutcome,
        ctx: &RequestContext,
        timeout: Duration,
        sink: Option<&mut (dyn BodySink + '_)>,
    ) -> Step<Sent> {
        let op = prepared.op;
        let mutation = is_mutation(op);
        let attempts = call_ctx.attempts;
        let (status, headers, body, body_failure) = match outcome {
            AttemptOutcome::NotSent(detail) => {
                return Err(fail(
                    Diag::new(op.id.clone(), Category::TransportFailed)
                        .remediation(format!(
                            "The request could not be delivered ({detail}), so the server did not receive it. Check base_url and network access, then call again."
                        ))
                        .attempts(attempts)
                        .build(),
                ));
            }
            AttemptOutcome::Lost(detail) => {
                let cause = format!("The connection failed before a response arrived ({detail}).");
                return Err(fail(if mutation {
                    outcome_unknown(call_ctx, &cause, UnknownFields::default())
                } else {
                    Diag::new(op.id.clone(), Category::TransportFailed)
                        .remediation(format!(
                            "{cause} This read has no side effects; call again."
                        ))
                        .attempts(attempts)
                        .build()
                }));
            }
            AttemptOutcome::Timeout
                if crate::verify::call_deadline().is_some_and(|deadline| {
                    std::time::Instant::now() + std::time::Duration::from_millis(1) >= deadline
                }) =>
            {
                let cause = "The operation deadline expired before a response arrived.";
                return Err(fail(if mutation {
                    outcome_unknown(call_ctx, cause, UnknownFields::default())
                } else {
                    Diag::new(op.id.clone(), Category::UpstreamUnavailable)
                        .code(Some("DEADLINE_EXCEEDED".to_owned()))
                        .retryable(Retryable::Never)
                        .remediation(format!(
                            "{cause} This read has no side effects; call again with a larger `deadline`."
                        ))
                        .attempts(attempts)
                        .build()
                }));
            }
            AttemptOutcome::Timeout => {
                let ms = timeout.as_millis();
                return Err(fail(if mutation {
                    outcome_unknown(
                        call_ctx,
                        &format!("No response arrived within {ms} ms."),
                        UnknownFields::default(),
                    )
                } else {
                    Diag::new(op.id.clone(), Category::UpstreamUnavailable)
                        .remediation(format!(
                            "No response arrived within {ms} ms. This read has no side effects; call again later or with a larger `timeout`."
                        ))
                        .attempts(attempts)
                        .build()
                }));
            }
            AttemptOutcome::Response {
                status,
                headers,
                body,
                body_failure,
                ..
            } => (status, headers, body, body_failure),
            AttemptOutcome::Streaming {
                status,
                headers,
                body,
            } => {
                for m in &self.inner.middleware {
                    m.on_response(
                        ctx,
                        &ResponseContext {
                            status,
                            headers: headers.clone(),
                        },
                    );
                }
                let request_id = request_id_of(&headers);
                return Ok(Sent::Stream(StreamStart {
                    meta: ResponseMeta {
                        status,
                        headers,
                        request_id,
                        attempts,
                    },
                    body: *body,
                }));
            }
        };
        for m in &self.inner.middleware {
            m.on_response(
                ctx,
                &ResponseContext {
                    status,
                    headers: headers.clone(),
                },
            );
        }
        let request_id = request_id_of(&headers);
        let retry_after =
            parse_retry_after(headers.get("retry-after").map(String::as_str), self.now());
        let declared = match_response(&op.responses, status);
        let success = (200..=299).contains(&status)
            || (declared.is_some_and(|d| d.kind == ResponseKind::Success)
                && (100..=399).contains(&status));
        // A status the descriptor declares (exactly or by class) is classified as declared. With
        // redirects disabled, a 3xx it does not declare is a refused redirect, never a success.
        let refused_redirect = self.inner.redirects_disabled
            && (300..=399).contains(&status)
            && declared.is_none_or(|d| d.status == StatusMatch::Default);
        let success = success && !refused_redirect;
        let hint = op
            .agent
            .verify
            .as_ref()
            .map(|v| format!("Call {} to read the current state.", v.operation));

        if body_failure == Some(BodyFailure::Oversized) {
            let after = if mutation {
                "The call may have taken effect; inspect API state before retrying."
            } else {
                "The read is incomplete."
            };
            return Err(fail(
                Diag::new(op.id.clone(), Category::UnexpectedResponse)
                    .code(Some("RESPONSE_TOO_LARGE".to_owned()))
                    .http_status(Some(status))
                    .request_id(request_id)
                    .retryable(Retryable::Never)
                    .next_action(hint)
                    .remediation(format!(
                        "Response exceeded maxResponseBytes and was abandoned. {after}"
                    ))
                    .attempts(attempts)
                    .build(),
            ));
        }
        if success && body.is_none() {
            let failure = match body_failure {
                Some(BodyFailure::Timeout) => "timeout",
                _ => "broken",
            };
            if !mutation {
                return Err(fail(
                    Diag::new(op.id.clone(), Category::UpstreamUnavailable)
                        .http_status(Some(status))
                        .request_id(request_id)
                        .retryable(Retryable::AfterDelay)
                        .remediation(format!(
                            "The response body was cut off ({failure}). This read has no side effects; call again."
                        ))
                        .attempts(attempts)
                        .build(),
                ));
            }
            return Err(fail(
                Diag::new(op.id.clone(), Category::UnexpectedResponse)
                    .http_status(Some(status))
                    .request_id(request_id)
                    .retryable(Retryable::Never)
                    .remediation(format!(
                        "The server accepted {} (HTTP {status}) but the response body was cut off ({failure}). The call took effect; do not repeat it.",
                        op.id
                    ))
                    .next_action(hint)
                    .attempts(attempts)
                    .build(),
            ));
        }
        let bytes = body.unwrap_or_default();
        if !success {
            if (300..=399).contains(&status) {
                let to = headers
                    .get("location")
                    .map(|l| format!(" to {}", crate::util::take_units(l, 200)))
                    .unwrap_or_default();
                let remediation = if mutation {
                    format!(
                        "The server answered with a redirect{to}. Redirects are never followed on mutations; check base_url (scheme, host, trailing slash). Whether the call took effect is unknown only if the server applied it before redirecting."
                    )
                } else if self.inner.redirects_disabled {
                    format!(
                        "The server answered with a redirect{to}. Redirects are disabled; check redirects and base_url."
                    )
                } else if call_ctx.unreplayed {
                    format!(
                        "The server answered with a redirect{to} that would need the upload body sent again. The body is one-shot and was already read, so it cannot be re-sent and the redirect was not followed; pass UploadSource::recreatable(...) so it can be read again, or call the redirect target directly."
                    )
                } else {
                    format!(
                        "The server answered with a redirect{to} that leaves the API's origin (or too many redirects). It is not followed, so credentials never leave the API's host; check base_url."
                    )
                };
                return Err(fail(
                    Diag::new(op.id.clone(), Category::UnexpectedResponse)
                        .http_status(Some(status))
                        .request_id(request_id)
                        .remediation(remediation)
                        .next_action(if mutation { hint } else { None })
                        .attempts(attempts)
                        .build(),
                ));
            }
            let decoded = decode_body(
                &bytes,
                &headers,
                declared.and_then(|d| d.media_type.as_deref()),
            );
            return Err(fail(classify_error(
                call_ctx,
                status,
                &headers,
                &decoded,
                retry_after,
            )));
        }

        let mode = self.inner.validate_responses;
        let declared_media = declared.and_then(|d| d.media_type.as_deref());
        // A typed call takes a JSON body straight from its bytes, judged by
        // the response validator unless validation is off. A body it does
        // not take (not JSON, does not decode, does not pass) goes the JSON
        // way below, which reports it exactly as a dynamic call would.
        if let Some(sink) = sink
            && is_json_body(&bytes, &headers, declared_media)
            && sink.take(&bytes, mode != ValidateResponses::Off)
        {
            let notes = sink.take_notes();
            self.report_unchecked(&op.id, Category::UnexpectedResponse, &notes, |path| {
                format!("response{}", crate::unchecked::path_text(path))
            });
            return Ok(Sent::Response(
                Response {
                    value: None,
                    meta: ResponseMeta {
                        status,
                        headers,
                        request_id,
                        attempts,
                    },
                    verification: None,
                },
                String::new(),
            ));
        }
        let decoded = decode_body(&bytes, &headers, declared_media);
        let sensitive = &op.agent.sensitive_response_fields;
        let after_effect = if mutation {
            " The call took effect; do not repeat it."
        } else {
            ""
        };
        let mut problem: Option<Diagnostic> = None;
        if decoded.invalid_json {
            problem = Some(
                Diag::new(op.id.clone(), Category::UnexpectedResponse)
                    .http_status(Some(status))
                    .request_id(request_id.clone())
                    .failed_parameter("response")
                    .expected(if decoded.jsonl {
                        "a JSON Lines body"
                    } else {
                        "a JSON body"
                    })
                    .remediation(if decoded.jsonl {
                        format!(
                            "The success response announced JSON Lines but line {} did not parse.{after_effect}",
                            decoded.bad_line
                        )
                    } else {
                        format!("The success response announced JSON but did not parse.{after_effect}")
                    })
                    .attempts(attempts)
                    .build(),
            );
        } else if mode != ValidateResponses::Off
            && let (Some(validator), Some(value)) = (&op.response, decoded.value.as_ref())
            && let (judged, notes) = crate::validate::judge_noted(validator.as_ref(), value)
            && {
                self.report_unchecked(&op.id, Category::UnexpectedResponse, &notes, |path| {
                    format!("response{}", crate::unchecked::path_text(path))
                });
                true
            }
            && let crate::types::Validation::Invalid(issues) = judged
        {
            let issue = issues.first();
            let path: Vec<String> = issue
                .map(|i| {
                    i.path
                        .iter()
                        .map(|s| match s {
                            crate::types::PathSegment::Key(k) => k.clone(),
                            crate::types::PathSegment::Index(n) => n.to_string(),
                        })
                        .collect()
                })
                .unwrap_or_default();
            let message = issue.map_or("a valid response", |i| i.message.as_str());
            let path_text: String = path
                .iter()
                .map(|s| {
                    if !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) {
                        format!("[{s}]")
                    } else {
                        format!(".{s}")
                    }
                })
                .collect();
            let kept = if mutation && mode == ValidateResponses::Strict {
                " The decoded body is in the result's partial; store any value shown only once from it before anything else."
            } else {
                ""
            };
            let redacted = redact_paths(value, sensitive);
            let received = get_path(Some(&redacted), &path)
                .cloned()
                .unwrap_or(Value::Null);
            problem = Some(
                    Diag::new(op.id.clone(), Category::UnexpectedResponse)
                        .http_status(Some(status))
                        .request_id(request_id.clone())
                        .failed_parameter(format!("response{path_text}"))
                        .received_value(envelope_value(
                            &received,
                            path.iter().any(|s| looks_sensitive(s)),
                        ))
                        .expected(message)
                        .remediation(format!(
                            "The success response does not match the API description at response{path_text} ({message}).{after_effect}{kept}"
                        ))
                        .attempts(attempts)
                        .build(),
                );
        }
        if let Some(problem) = problem {
            let scrubbed = scrub_diagnostic(problem, &prepared.secrets);
            // The effect of a mutation happened: its body is never dropped,
            // since it can hold the only copy of a value (a one-time signing
            // secret).
            if mode == ValidateResponses::Strict {
                return Err(if mutation && !decoded.invalid_json {
                    Error {
                        diagnostic: Box::new(scrubbed),
                        partial: decoded.value.map(Box::new),
                    }
                } else {
                    fail(scrubbed)
                });
            }
            self.emit(&scrubbed);
        }
        Ok(Sent::Response(
            Response {
                value: decoded.value,
                meta: ResponseMeta {
                    status,
                    headers,
                    request_id,
                    attempts,
                },
                verification: None,
            },
            String::new(),
        ))
    }

    /// How to find out whether `op` (a mutation without replay protection)
    /// took effect after its answer was lost: its verification hook when it
    /// can be called without the lost response, else a registered read of the
    /// same resource. `None` when neither exists.
    pub(crate) fn outcome_check(
        &self,
        op: &OperationDescriptor,
        args: &Map<String, Value>,
    ) -> Option<OutcomeCheck> {
        let sent = sent_arguments(op, args);
        if let Some(hook) = &op.agent.verify
            && !hook.operation.is_empty()
            && verify_callable(hook)
        {
            let mut scope = Map::new();
            scope.insert("args".to_owned(), Value::Object(with_wire_names(op, args)));
            let hook_args = if hook.args.is_null() {
                Value::Object(Map::new())
            } else {
                hook.args.clone()
            };
            let evaluated = evaluate_expr(&hook_args, &scope, 0).unwrap_or(Value::Null);
            let call = format!("{}{}", hook.operation, with_arguments(&evaluated));
            // `expect` is what a successful call leaves behind; references to
            // the call's arguments are known, references to its response are
            // not.
            let mut lost: Vec<String> = Vec::new();
            let expect = match &hook.expect {
                Value::Object(_) => resolve_lost(&hook.expect, &scope, &mut lost, 0),
                _ => Value::Object(Map::new()),
            };
            let fields: Vec<&str> = expect
                .as_object()
                .map(|m| m.keys().map(String::as_str).collect())
                .unwrap_or_default();
            let shows = if fields.is_empty() {
                format!("whether it shows {}", change_of(op))
            } else if !lost.is_empty() {
                let mut unique: Vec<&str> = Vec::new();
                for item in &lost {
                    if !unique.contains(&item.as_str()) {
                        unique.push(item);
                    }
                }
                format!(
                    "whether {} holds what {} creates, matching the arguments you sent{sent} (its {} was in the lost response)",
                    fields.join(" and "),
                    op.id,
                    unique.join(", ")
                )
            } else {
                format!("whether {}", describe_predicate(&expect))
            };
            return Some(OutcomeCheck { call, shows });
        }
        let read = self.resource_read(op, args)?;
        Some(OutcomeCheck {
            call: format!("{}{}", read.0, with_arguments(&Value::Object(read.1))),
            shows: format!("whether it shows {}", change_of(op)),
        })
    }

    /// A registered read of the resource `op` changes: a `GET` whose path is
    /// the longest prefix of `op`'s path (`/v1/items/{id}/cancel` to
    /// `/v1/items/{id}`, then `/v1/items`), never the API root, whose
    /// required parameters are all path parameters `op` was called with.
    /// Candidates on one path are taken in id order. rpc methods have no
    /// resource paths.
    fn resource_read(
        &self,
        op: &OperationDescriptor,
        args: &Map<String, Value>,
    ) -> Option<(String, Map<String, Value>)> {
        if op.rpc.is_some() {
            return None;
        }
        let mut known: BTreeMap<&str, &Value> = BTreeMap::new();
        for p in &op.params {
            if p.location == ParamLocation::Path
                && let Some(value) = args.get(&p.name).filter(|v| !v.is_null())
            {
                known.insert(&p.wire, value);
            }
        }
        let segments: Vec<&str> = op.path.split('/').collect();
        let is_root = |s: &str| {
            s.is_empty()
                || s == "api"
                || (s.len() > 1
                    && s[..1].eq_ignore_ascii_case("v")
                    && s[1..]
                        .split('.')
                        .all(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())))
        };
        let reads: Vec<std::sync::Arc<OperationDescriptor>> =
            crate::idempotency::lock(&self.inner.registry)
                .values()
                .filter(|r| {
                    r.id != op.id
                        && r.method == HttpMethod::Get
                        && r.agent.safety == Safety::ReadOnly
                        && r.rpc.is_none()
                })
                .cloned()
                .collect();
        for end in (1..=segments.len()).rev() {
            let prefix = &segments[..end];
            if prefix.iter().all(|s| is_root(s)) {
                break;
            }
            let path = prefix.join("/");
            for read in &reads {
                if read.path != path {
                    continue;
                }
                let params = crate::helpers::arg_params(read);
                let required_ok = params.iter().filter(|p| p.required).all(|p| {
                    p.location == ParamLocation::Path && known.contains_key(p.wire.as_str())
                });
                if !required_ok {
                    continue;
                }
                let mut read_args = Map::new();
                for p in params {
                    if p.location == ParamLocation::Path
                        && let Some(value) = known.get(p.wire.as_str())
                    {
                        read_args.insert(p.wire.clone(), (*value).clone());
                    }
                }
                return Some((read.id.clone(), read_args));
            }
        }
        None
    }

    /// Fetch (and cache) an OAuth2 client-credentials token. The fetch is
    /// its own task: a caller whose deadline passes, or whose future is
    /// dropped, stops waiting without cancelling a fetch others share.
    async fn oauth_token(&self, client: OAuthClient<'_>) -> std::result::Result<String, String> {
        if crate::auth::insecure_http(client.token_url, self.inner.allow_insecure_http) {
            return Err(crate::auth::INSECURE_HTTP_AUTH.to_owned());
        }
        let core = self.clone();
        let name = client.name.to_owned();
        let token_url = client.token_url.to_owned();
        let scopes = client.scopes.to_vec();
        let client_id = client.client_id.to_owned();
        let client_secret = client.client_secret.to_owned();
        let fetch = async move {
            core.fetch_client_token(OAuthClient {
                name: &name,
                token_url: &token_url,
                scopes: &scopes,
                client_id: &client_id,
                client_secret: &client_secret,
            })
            .await
        };
        match crate::verify::detached(fetch).await {
            Ok(result) => result,
            Err(crate::verify::Abandoned::Expired) => Err(format!(
                "The operation deadline expired while fetching the OAuth2 token for {}.",
                client.name
            )),
            Err(crate::verify::Abandoned::Stopped) => Err(format!(
                "The OAuth2 token fetch for {} stopped before it finished; call again.",
                client.name
            )),
        }
    }

    /// Drop the cached client-credentials token `prepared` was sent with, so
    /// that the next call fetches a new one. A newer token stays cached.
    async fn forget_client_token(&self, prepared: &Prepared<'_>) {
        if let Some(sent) = prepared
            .headers
            .get("Authorization")
            .and_then(|v| v.strip_prefix("Bearer "))
        {
            let mut cache = self.inner.oauth_tokens.lock().await;
            cache.retain(|_, cached| cached.token != sent);
        }
    }

    async fn fetch_client_token(
        &self,
        client: OAuthClient<'_>,
    ) -> std::result::Result<String, String> {
        // Short map locks; only refreshes of this scheme wait for each other.
        let gate = {
            let mut gates = self.inner.oauth_refreshes.lock().await;
            gates.entry(client.name.to_owned()).or_default().clone()
        };
        // Fetches run as detached tasks, so a caller dropping out never holds this gate.
        let _refresh = gate.lock().await;
        let cache = self.inner.oauth_tokens.lock().await;
        let real_now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX));
        if let Some(cached) = cache.get(client.name)
            && cached.expires_at > real_now + 30_000
        {
            return Ok(cached.token.clone());
        }
        drop(cache);
        let name = client.name;
        let mut form = vec!["grant_type=client_credentials".to_owned()];
        if !client.scopes.is_empty() {
            form.push(format!(
                "scope={}",
                crate::serialize::encode_form_component(&client.scopes.join(" "))
            ));
        }
        let basic = crate::serialize::base64_text(&format!(
            "{}:{}",
            encode_component(client.client_id),
            encode_component(client.client_secret)
        ));
        let headers = vec![
            (
                "Content-Type".to_owned(),
                "application/x-www-form-urlencoded".to_owned(),
            ),
            ("Accept".to_owned(), "application/json".to_owned()),
            ("Authorization".to_owned(), format!("Basic {basic}")),
        ];
        let body = Payload::Bytes(form.join("&").into_bytes());
        let outcome = attempt(
            &self.inner.http,
            &AttemptRequest {
                url: client.token_url,
                method: HttpMethod::Post,
                headers: &headers,
                body: &body,
                timeout: self.inner.timeout.max(Duration::from_millis(1)),
                stream: false,
                download: false,
                upload: None,
                idle: None,
                max_response_bytes: Some(MAX_CLIENT_TOKEN_RESPONSE_BYTES),
            },
        )
        .await;
        if let AttemptOutcome::Response {
            body_failure: Some(BodyFailure::Oversized),
            ..
        } = outcome
        {
            return Err(format!(
                "The OAuth2 token endpoint for {name} returned a response larger than {MAX_CLIENT_TOKEN_RESPONSE_BYTES} bytes."
            ));
        }
        let AttemptOutcome::Response {
            status,
            headers,
            body: Some(bytes),
            ..
        } = outcome
        else {
            return Err(format!(
                "The OAuth2 token endpoint for {name} could not be reached; check network access and the token URL."
            ));
        };
        if !(200..=299).contains(&status) {
            return Err(format!(
                "The OAuth2 token endpoint for {name} answered HTTP {status}; check client_id, client_secret and scopes."
            ));
        }
        let decoded = decode_body(&bytes, &headers, Some("application/json"));
        let token = match get_path_str(decoded.value.as_ref(), "access_token") {
            Some(Value::String(token)) if !token.is_empty() => token.clone(),
            _ => {
                return Err(format!(
                    "The OAuth2 token endpoint for {name} returned no access_token."
                ));
            }
        };
        let lifetime = get_path_str(decoded.value.as_ref(), "expires_in")
            .and_then(Value::as_f64)
            .filter(|n| n.is_finite())
            .map_or(3_600_000, |n| (n * 1000.0).max(0.0) as u64);
        self.inner.oauth_tokens.lock().await.insert(
            name.to_owned(),
            CachedToken {
                token: token.clone(),
                expires_at: real_now.saturating_add(lifetime),
            },
        );
        Ok(token)
    }
}

impl TokenSource for ClientCore {
    fn stored_token<'a>(
        &'a self,
        scheme: &'a str,
    ) -> BoxFuture<'a, std::result::Result<String, String>> {
        Box::pin(self.stored_token(scheme))
    }

    fn token<'a>(
        &'a self,
        client: OAuthClient<'a>,
    ) -> BoxFuture<'a, std::result::Result<String, String>> {
        Box::pin(self.oauth_token(client))
    }
}

/// `node` with references resolved against the call's arguments; references
/// to the lost response are shown as `<response...>` and recorded in `lost`.
fn resolve_lost(
    node: &Value,
    scope: &Map<String, Value>,
    lost: &mut Vec<String>,
    depth: usize,
) -> Value {
    if depth > 32 {
        return Value::Null;
    }
    match node {
        Value::String(text) if text.starts_with("$response") => {
            let rest = &text["$response".len()..];
            let rest = rest.strip_prefix('.').unwrap_or(rest);
            lost.push(if rest.is_empty() {
                "body".to_owned()
            } else {
                rest.to_owned()
            });
            Value::String(format!("<{}>", &text[1..]))
        }
        Value::String(text) if text.starts_with('$') => {
            resolve_ref(text, scope).unwrap_or_else(|| Value::String(format!("<{}>", &text[1..])))
        }
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|i| resolve_lost(i, scope, lost, depth + 1))
                .collect(),
        ),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), resolve_lost(v, scope, lost, depth + 1)))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// The envelope of a request the scheduler did not admit; nothing was sent.
fn rejected(operation: &str, rejection: Rejection, stream: bool) -> Diagnostic {
    let what = if stream { "event streams" } else { "requests" };
    let limit = if stream { "max_streams" } else { "max_active" };
    let diag = |category| Diag::new(operation.to_owned(), category);
    match rejection {
        Rejection::Full => diag(Category::RateLimited)
            .code(Some("QUEUE_FULL".to_owned()))
            .remediation(format!("The client's queue of {what} waiting for capacity is full (SchedulerOptions::max_queued); nothing was sent. Retry after calls in flight finish, or raise max_queued or {limit}."))
            .build(),
        Rejection::Timeout => diag(Category::RateLimited)
            .code(Some("QUEUE_TIMEOUT".to_owned()))
            .remediation(format!("No capacity for {what} became free within the queue wait (SchedulerOptions::max_queue) or the call's deadline; nothing was sent. Retry later, or raise max_queue or {limit}."))
            .build(),
        Rejection::Paused(ms) => diag(Category::RateLimited)
            .code(Some("RATE_LIMIT_PAUSED".to_owned()))
            .retry_after_ms(Some(ms))
            .remediation("An earlier call sharing this quota was rate limited, and the pause outlasts this call's queue wait or deadline; nothing was sent. Wait retry_after_ms before calling again.")
            .build(),
        Rejection::Closed => diag(Category::TransportFailed)
            .code(Some("SCHEDULER_CLOSED".to_owned()))
            .retryable(Retryable::Never)
            .remediation("The request scheduler was closed (shutdown); nothing was sent. Use a client with an open scheduler.")
            .build(),
    }
}
