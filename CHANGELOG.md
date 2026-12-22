# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project will adhere to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
from its first stable release. Until 1.0, minor versions may contain breaking
changes.

## [Unreleased]

## [0.2.0] - 2026-12-22

Most of the features below were already in the 0.1.6 packages, whose notes
described only their security fixes. 0.2.0 is the first release to document and
support them. Items marked experimental may change before they are promoted.

### Upgrade notes

- **Regenerate** SDKs, CLIs and MCP servers, above all those built from API
  descriptions you do not control: see the first Security entry.
- **`mcp-python` output of 0.1.4 to 0.1.6 can install an unrelated PyPI
  package.** See the second Security entry.
- Idempotency keys that TypeScript derives from a multipart body with a named or
  typed file (`content_hash`) differ from 0.1.x. Do not retry such a request
  across the upgrade expecting the same key.
- In TypeScript, Python and Rust the webhook replay key of an event without an
  `id` changed. While old and new receivers share a replay store, one duplicate
  of such an event can pass.
- Ruby and Dart: the automatic idempotency keys and confirmation tokens of calls
  that pass file data as a `{"$tungsten_binary": ...}` object, and the keys of
  JSON bodies that hold a `Binary`, now equal those of the other runtimes.
- Matching compiler and runtime versions are required: generated packages now
  default to the 0.2.0 runtimes.

### Known limitations

- The idempotency stores have no size limit and never expire a key. A memory
  store grows until the process ends, and a file store until its file is
  removed. Removing it while the outcome of a call is unknown means a retry gets
  a new key and can apply the effect twice.
- With the `auto` policy, a call with the same arguments as an earlier one reuses
  its key, so an API may treat a deliberate repeat, such as a second identical
  order, as a duplicate. Pass a new idempotency key for each deliberate repeat.
- Stored keys are separated by operation, not by account or server. Use a
  separate store for each.

### Security

Generated code and the compiler:

- Text of an API description can no longer become code in generated output.
  Titles, descriptions, operation ids, paths, property names, security scheme
  names, discriminators and `$ref` file names are escaped wherever they are
  written, in every target. Control and bidirectional characters in string
  literals are written as escapes.
- The experimental Python MCP runtime is now named `tungsten-runtime-mcp`. The
  `tungsten-mcp` name on PyPI belongs to an unrelated project whose versions
  satisfied the requirement written by 0.1.4 to 0.1.6, so servers generated
  without `runtime_path`, or installed with pip, could install it. `mcp-python`
  now requires `runtime_path` or an explicit `runtime`, because this runtime is
  not published yet.
- `bundle import` and `bundle export` refuse version-control metadata, any part
  of a Git repository layout beside a `HEAD` file (also one completed by several
  imports), the state of an interrupted `refresh-import`, names reserved on
  Windows and names ending in a dot or space. Such files could make a later
  `git` command in the destination run code.
- `refresh-import --resume` and `--rollback` check the whole journal first and
  write only the files a refresh of the current manifest writes, never through a
  symbolic link. A journal shipped with a checkout could overwrite other files,
  also outside the project.
- `refresh-import` asks for renewed review of an approved operation when a
  component behind a local `$ref` changed. Only the reference itself was
  compared.
- `init --har-paths` no longer writes the captured URL paths to
  `import-report.json`. A captured path can hold an identifier, an e-mail address
  or a token, and 0.1.5 and 0.1.6 saved it in this file, which is meant to be
  committed. The report now holds a digest. Refresh an older report with
  `refresh-import --apply`, or delete `settings.har_paths` from it, and replace
  any secret that was committed. The digest of a short or predictable path can be
  guessed.
- Human output of the compiler and of generated Rust CLIs shows control
  characters from specifications, bundles and API responses as visible escapes
  instead of sending them to the terminal.
- Support-bundle attachments redact whole `Cookie` and `Authorization` headers
  whatever their scheme, YAML values below their key, `--password` arguments
  (also in a JSON argument list or after several spaces),
  quoted values with escaped quotes, and unquoted passwords that contain spaces.
- Deeply nested YAML anchors, long `allOf` chains and large inherited
  descriptions no longer use gigabytes of memory; past a limit the compiler
  reports `TG0105`.
- `tungsten mock`: the `/__tungsten/` control endpoints answer 403 when `Host` or
  `Origin` is not local, so another web page cannot read recorded calls or
  change the mock.
- GitHub Action: nothing printed from the checked-out tree can run a workflow
  command, and project names cannot write the step's outputs or summary.

Runtimes:

- Go: a supplied `ClientOptions.HTTPClient` is always copied and never follows
  redirects. Before, any supplied client that did not disable redirects itself,
  including a plain `&http.Client{Timeout: ...}`, sent credential headers such as
  an API key to the host a redirect named, and could report a redirected
  mutation as successful. C# documents that a supplied `HttpClient` must have
  `AllowAutoRedirect = false`; the runtime cannot check it.
- Python: a response with stacked content codings, or one that was not asked
  for, is refused unread. About 1 KB could expand to over 1 GB in spite of
  `max_response_bytes`. Requests ask for `gzip` and `deflate` only, never `br`
  or `zstd`.
- Python: the request line that `httpx` logs at INFO no longer shows
  query-string API keys.
- Previews of form and multipart bodies show every value of a repeated field and
  redact sensitive fields inside nested values, in every runtime. A confirmation
  could hide a value that was sent, or show a nested secret.
- A client-credentials token response is limited to 1 MiB in every runtime.
- TypeScript, Python and Rust: a webhook without an event id is claimed by its
  timestamp and body. A delivery signed with two rotated secrets could be
  replayed once.
- TypeScript, Python and Rust: a suggested download name cannot select a Windows
  drive or alternate data stream.
- Rust CLIs write session, index and checkpoint files through an exclusively
  created temporary file, so a planted file or link is never followed.
- MCP server: cancelling a tool call or closing its session cancels the API
  requests in flight and stops a `run_script` script.

Already in the 0.1.6 packages:

- Require 32-byte caller-supplied confirmation keys.
- Patch locked MCP runtime HTTP and schema parser advisories, and review the
  `block-buffer` advisory and the `ctrlc` dependency set.
- Managed OAuth authorization attempts and fenced token lifecycles in the Rust,
  browser, Go, Java, Kotlin, C#, F#, Ruby and Dart runtimes, with bounded
  refresh endpoints and redacted diagnostics.

### Added

- OpenAPI 3.2 input support with explicit, queryable feature capabilities:
  the `query` method, `additionalOperations` as custom HTTP methods,
  `querystring` and cookie parameter styles, reusable media types and
  `itemSchema` for JSON Lines and event streams (including plain-text
  streams), discriminator `defaultMapping`, `$self` where it leaves reference
  resolution unchanged, security requirements that name a scheme by URI, and
  the OAuth device authorization flow. Constructs that are not compiled are
  refused or warned about with the TG0140-TG0156 diagnostics.
- A shared capability catalog and authoritative support matrix. `tungsten
  capabilities` lists and validates target and input capabilities, and doctor,
  init, the JSON schema, the language server and support bundles read from the
  same catalog; the README support matrix is generated from it. Every built-in
  target declares typed option schemas.
- A total end-to-end operation deadline across authentication, retries and
  verification in the TypeScript, Python, Rust, Java, Kotlin, F#, C#, Dart,
  Ruby and Go runtimes, a `--deadline` flag on generated Rust CLIs, and a
  per-tool-call deadline on the MCP adapter and WebMCP. Expiry reports
  `DEADLINE_EXCEEDED`, or `OUTCOME_UNKNOWN` once a request may have been
  dispatched.
- Bounded request concurrency, queue admission, shared rate-limit handling, a
  shared retry budget and an optional cap across scheduler scopes in the
  TypeScript, Python and Rust runtimes, with `QUEUE_FULL` and `QUEUE_TIMEOUT`
  outcomes and a bulk-sync example.
- Optional cross-runtime telemetry observers with bounded, redacted events in
  the TypeScript, Python and Rust runtimes, plus optional OpenTelemetry
  adapters and a telemetry gallery recipe. Telemetry is off by default and
  transmits nothing on its own.
- Explicit streamed downloads and streamed upload sources with documented
  replay rules in the TypeScript, Python and Rust runtimes and SDK targets,
  saving streamed downloads to caller-chosen files with atomic replace and
  partial-file cleanup. Range and resumable transfers are not supported.
- Durable checkpoints for resumable read-only page exports, with typed and
  blocking checkpointed exports in the Rust runtime and `--checkpoint-file`
  on generated Rust CLIs.
- Typed incoming-webhook payloads and receiving helpers compiled from OpenAPI
  webhooks, with framework-free signature verification in the TypeScript,
  Python and Rust runtimes and a webhook receiver recipe. Webhook payload
  nesting depth is bounded in every runtime. No framework adapter is included.
- Login, account switching and logout in generated Rust CLIs, storing
  sessions in the macOS keychain, the Secret Service, the Windows Credential
  Locker or an explicit owner-only file, with single-process session refresh.
  Device authorization and remote token revocation are not supported.
- Saved mock scenarios with call-count and effect assertions and an
  integration scenario runner (`tungsten scenario`), supported on Linux,
  macOS and Windows and in the GitHub Action.
- `tungsten refresh-import` for reviewed in-place refresh of converted API
  imports, including Git-acquired sources, recorded importer settings,
  resumable interrupted applies and language-server explanations for TG0122.
- Multi-project workspaces: bounded workspace discovery, `--project`
  selection for check, generate and lock, shared project identity between
  compilations and the language server, and routing of language-server
  documents to their owning projects.
- Reusable configuration profiles with provenance, included-profile depth
  limits and effective-configuration inspection (`tungsten config`), profile
  and transport references in manifests, a locked manifest setting, language
  server completion, hover and watching for profile files, and init presets
  for an app, a multi-target library and an agent.
- Offline generation locks that record profile files and generated output
  identities, locked generation with bundled remote input pins, and portable
  project bundles (`tungsten bundle export` and `import`) that can carry
  prepared consumer dependency caches.
- `tungsten upgrade rehearse` and `apply` for reviewable compiler and runtime
  upgrades, with staged workspaces and an explicit clean-consumer check.
  `tungsten update check` classifies newer releases as compatible or
  requiring migration, and an opt-in cached update notice
  (`tungsten update notice`) is suppressed in CI, offline, `--json`,
  non-terminal and protocol modes.
- Inspectable support bundles (schema v2) with preview, entry removal, opt-in
  labelled user-supplied attachments, bounded collection time, upgrade
  rehearsal summaries and `tungsten support-bundle inspect`, exportable on
  Linux, macOS and Windows.
- A reusable GitHub Action for validation and generation with multi-project
  selection, affected-project selection, saved scenario runs and a trust model
  for external inputs.
- Language-server quick fixes for diagnostic suggestions and overlay
  diagnostics, cooperative cancellation of overtaken analysis, reuse of the
  last check while its inputs are unchanged, and links from diagnostics to
  their effective configuration source.
- Experimental `mcp-python` target and Python MCP runtime (stdio, Streamable
  HTTP, progressive disclosure and streamed results), and experimental
  Python-backed browser WebMCP dispatch, each with a gallery recipe.
- Kotlin coroutine and Flow support (opt-in), F# runtime packaging on NuGet as
  `Tungsten.Runtime.FSharp`, and gated Dart (pub.dev) and JSR publishing routes
  from 0.2.0.
- Imported-operation policy enforced in the C#, F#, Dart, Java, Kotlin, Ruby
  and Go targets, in addition to the existing targets.
- An Android JNI embedding recipe for Rust SDKs, a restricted agent
  customization example, and gallery recipes for file transfer, bulk sync,
  webhooks, mock scenarios and the release video.
- The Java, Kotlin, C#, F#, Ruby, Dart and Go SDKs send the fixed-value part
  headers of an OpenAPI `encoding` entry on every multipart part of the
  property, as TypeScript, Python and Rust already did.
- TypeScript, Python and Rust: the `operation.end` telemetry event has
  `response_bytes`, the decoded body bytes read. In Rust this is a new public
  field of `TelemetryEvent`; code that builds that struct must set it.
- TypeScript: a failed macro result has `applied`, the ids of the mutating
  operations that took effect before the failure.

### Changed

- Python SDKs and the Python runtime support Python 3.10 and newer, with
  opt-in `python_version` generation for 3.10 and 3.11, per-version
  classifiers in generated `pyproject.toml`, and CI on the declared floors and
  newest lines. Node packages are checked against their own Node.js floors
  (22, 24 and 26 are qualified; Node 20 is advisory only).
- String `minLength`, `maxLength` and `pattern` validation counts Unicode code
  points and reports `PATTERN_UNCHECKED` for patterns that cannot be checked,
  in the TypeScript, Python, Rust, Go, Java, Ruby, Dart, C# and F# runtimes.
- Unmergeable `allOf`, mixed enums and by-status bodies get real types in the
  Dart, C# and F# targets, and multipart per-part `contentType` and
  fixed-value part headers from OpenAPI `encoding` are honoured in the SDK
  targets.
- Generation plans are reused across targets and output is staged with
  bounded manifests.
- Go: `Client.Invoke` and its siblings refuse an explicit null for a member that
  is not nullable, and a missing required member, with `VALIDATION_FAILED`.
- Every target defaults to the runtime version released with the compiler. C#,
  F#, Java, Kotlin, Dart, Ruby, MCP and WebMCP output defaulted to 0.1.4
  runtimes, which lack capabilities the generated code uses.
- `refresh-import --apply` refuses a converted input that lies under a symbolic
  link inside the project; name it by its real path.
- `lock --update` without `--outputs` warns when it drops recorded output
  identities.
- `upgrade rehearse --target` that leaves configured targets out reports a
  `partial_selection` note, and applying it leaves `tungsten.lock.json` alone.
- Ruby: matching a schema `pattern` is limited to one second and 65,536
  characters; past that the value is accepted and reported as
  `PATTERN_UNCHECKED`, as in Java.
- Rust CLIs: `auth logout --all` also removes session files the index does not
  name.
- The container image is published whenever the attested GitHub Release exists,
  not only when every registry upload succeeded.

### Fixed

Calls that change something, in every runtime:

- A mutation with a lost attempt is reported as `OUTCOME_UNKNOWN` when the call
  then ends without an answer about it: the last retry was never sent, its
  upload was abandoned, its wait would pass the deadline, or its event stream
  could not reconnect, also when that happens during the token refresh after a
  401. The call could say the server did not receive a request that it may have
  processed. An HTTP answer to the last attempt, such as a 429, is still
  reported as it is.
- TypeScript, Python and Rust: when the shared retry budget refuses a retry of
  such a mutation, the call also returns `OUTCOME_UNKNOWN`, not the later
  `RATE_LIMITED`.
- Rust: `EventStream::next()` and `Pages::next()` no longer send a mutation
  without replay protection a second time when an earlier `next()` was dropped,
  for example by a timeout, while its request was in flight. The next call
  returns `OUTCOME_UNKNOWN`. Pages that follow a `Link` header can be read on
  after a dropped `next()`.
- MCP servers (TypeScript and Python) report a cancelled call that took effect,
  or may have, to the client's `onDiagnostic`. It was dropped.

Authentication:

- HTTP 408, 425 and 429 from the token endpoint keep the stored tokens.
- A call that races another caller's completing refresh, also after a 401, uses
  the refreshed token instead of failing with `AUTH_FAILED`. A logout or a new
  login still refuses it.
- A 401 drops the cached client-credentials token it was sent with.
- Rust CLIs: `auth logout` no longer reports success when the keychain refuses,
  overlapping `auth` commands no longer overwrite each other's change, and a
  stray callback no longer ends a sign-in.

Transfers and streams:

- TypeScript and Python: a compressed download is no longer refused by its
  encoded `Content-Length`. Its content length and progress total are null.
- Dart and C#: `FileIdempotencyStore` no longer fails with "file exists" when
  another process releases the store at that moment.
- TypeScript: `saveDownload` no longer saves a truncated file as complete after
  a short write. Python and Rust remove the `.part` file of a cancelled download.
- Dart: a slow reader holds an event stream back instead of queueing it without
  a limit.
- Rust: an event stream whose `next` was dropped while it reconnected continues.
- Rust: calls no longer need tens of kilobytes of stack each, which could
  overflow a 2 MiB thread in debug builds.

Compiler and tools:

- `bundle export` of a project locked with `lock --outputs` can be imported, and
  `refresh-import --apply` and `upgrade apply` renew those identities.
- An interrupted `refresh-import --apply` can be recovered when a converted input
  lies outside the project directory.
- `workspace --affected` selects a project when its generated output or lock
  changed.
- GitHub Action: the step fails when git cannot compute the affected files. It
  passed with zero projects checked.
- `tungsten mock` sends OpenAPI 3.2 plain-text event streams as text.
- OpenAPI 3.2 `additionalOperations` under `webhooks` are reported with a
  `TG0142` warning instead of being left out silently.
- Go: a property whose name a struct tag cannot hold is reported as GO007
  instead of silently using the Go field's name, and `Client.Invoke`,
  `PreviewOperation`, `Paginate` and `StreamEvents` still send it.
- F#: an SDK compiles when an operation returns or takes a type that is also a
  variant of a union, has the name of an enum value, or has no members.
- TypeScript: an SDK with an optional OpenAPI 3.2 discriminator that has a
  `defaultMapping` type-checks.
- TypeScript, MCP and WebMCP: a property, security scheme or webhook named
  `__proto__` is no longer lost in generated code.
- Rust: an SDK compiles when a top-level resource is named like a keyword
  (`/type`, `/match`, `/mod`) or starts with a digit (as in the Twilio API), or a
  child resource or an operation is named
  `client` or `new`.
- Ruby: an SDK loads when a property name is a single digit or holds no ASCII
  letter or digit.
- C#: an SDK compiles when an operation is named `getType`, `toString` or
  `equals`. Dart: also when a top-level resource is named `descriptors`.
- Rust and Python: control characters and quotes in a description no longer
  produce code that does not compile.
- TypeScript: `content_hash` covers each file's content, name and type. Different
  files could share one key.
- TypeScript: timeouts above 2^31-1 ms no longer fire at once.
- Java and Kotlin: `$` in a schema `pattern` no longer matches before a final
  line terminator.
- Python: a response refused for its content coding names that coding. The
  message said it was larger than the size limit.
- Python MCP server over HTTP closes the API client of each request without a
  session.
- A release no longer finishes green while its Go runtime module tag is missing.
  Go SDKs generated by 0.1.6 could not build for that reason.

Other:

- Decode discriminator `defaultMapping` in the Java, Kotlin, Ruby, C#, F#,
  Dart and Go SDKs.
- Fix offset and page pagination on Python 3.10 and 3.11 and the isolated
  Python bootstrap on Windows.
- Resend the opened request when a Rust event stream reconnects, validate
  custom HTTP method tokens in the Rust runtime before sending, and report
  `DEADLINE_EXCEEDED` when the deadline ends a TypeScript queue wait.
- Stop Java and C# keyed retries once the call deadline has passed, bound the
  Java OAuth refresh owner by its call deadline, and let callers stop waiting
  on a shared OAuth token refresh at their deadline or cancellation.
- Bound no-argument stream `collect()` in TypeScript and Python, and keep the
  Python runtime clean under pyright strict mode.

## [0.1.6] - 2026-10-28

### Fixed

- Correct the release packaging defects that blocked the v0.1.5 tag: the
  Kotlin and Kotlin-coroutines Maven manifests still declared the stale
  `v0.1.3` SCM tag (the release archive validator requires `v` + the
  workspace version), and the Rust CLI kit inherited `tokio` from the
  runtime workspace with a feature override the crates.io packager rejects
  (the `net` and `io-util` features now come from the workspace entry
  itself).
- The v0.1.5 tag is left in place, immutable and unpublished: its release
  run failed after the coordinator branch gate and its content cannot pass
  the registry validators. Everything 0.1.5 was meant to ship rides in
  this release unchanged.

### Changed

- Coordinated 0.1.6 version bump across the compiler, every runtime
  manifest and identity header, generated-package runtime defaults and the
  Go module default, carrying the complete qualified 0.1.5 content.

## [0.1.5] - 2026-10-28

### Security

- Fix the npm adapter runtime peer dependencies: the MCP and WebMCP adapters
  now require `@elysra/tungsten-runtime` `^0.1.5`, matching the release
  version so the npm publisher's strict identity check passes (0.1.4 shipped
  the adapters with the previous `^0.1.3` range and could not be published to
  npm from its immutable tag).
- Raise the `tungsten init` Python `pydantic` floor to `>=2.10.1,<3`,
  matching the reviewed main-line floor.
- Refresh the distribution container base image digest (Alpine 3.24,
  `be265606`), matching the reviewed main-line bump.

### Changed

- Coordinated 0.1.5 version bump across the compiler, every runtime
  manifest and identity header, generated-package runtime defaults and the
  Go module default, carried from the qualified 0.1.4 release line.



## [0.1.4] - 2026-10-26

Security-only patch release on top of 0.1.3. It contains no feature or
behaviour changes beyond the items below.

### Security

- Refresh the locked TLS verification and CA bundles: `rustls-webpki` 0.103.16
  and `webpki-roots` 1.0.10 reject distrusted emSign certificate paths
  (RUSTSEC-2026-0382 and RUSTSEC-2026-0381). Update `tokio` to 1.53.3
  (RUSTSEC-2026-0386) and, in the Rust runtime, `ctutils` to 0.4.4
  (RUSTSEC-2026-0385).
- Refresh the locked MCP runtime HTTP-body, query-string, URI and address
  parsers and schema validator (`body-parser` 2.4.0, `qs` 6.16.1, `fast-uri`
  3.1.9, `ip-address` 10.7.4 and `zod` 4.6.7) to address request-body denial
  of service, URI normalization confusion and oversized-collection validation
  advisories.
- Require certifi 2026.10.19 or newer in the Python runtime, without changing
  its Python compatibility floor, and lock the packaging toolchain to the same
  certifi release.
- Bootstrap new Python environments created by `tungsten init` setup from the
  hash-verified pip 26.2.2 wheel before any network package operation, and
  reject uv versions older than 0.13.4. These packaging mitigations do not
  claim the still-unreleased CPython intermediate-certificate denylist fix.
- Build and publish the release with the October Node.js security releases
  (22.23.4 and 24.22.1), the PyPI publishing action 1.14.3 (bundled
  certificate-trust fix), and patched Temurin 21.0.13, .NET SDK 10.0.402,
  Ruby 3.3.13 and Python 3.12.15 toolchains. Runtime compatibility floors are
  unchanged.

### Changed

- Generated SDKs, MCP servers and WebMCP packages now default to the patched
  0.1.4 runtimes (`^0.1.4`, `>=0.1.4,<0.2.0`, `~> 0.1.4` or exactly `0.1.4`,
  following each target's existing style), so new output picks up the
  security fixes above. An explicit `runtime` setting is unchanged.

## [0.1.3] - 2026-10-17

### Added

- Automate Maven Central, NuGet and RubyGems publication alongside npm, PyPI
  and crates.io after an approved release tag. Verify package identity, source
  and checksums before credentials, and compare public downloads with the tested
  archives. Add a package-only rehearsal and an embedded NuGet package icon.
  Rust publication also requires accepted first-publication ownership and both
  trusted publishers; source preparation does not complete registry acceptance.

- Enable registry packaging of the Apache-2.0 Rust runtime and CLI-kit with a
  versioned runtime dependency. Add opt-in crates.io trusted publishing to the
  existing release workflow; account ownership, first publication and publisher
  configuration remain maintainer release steps.

- Generated Go SDKs require the published `v0.1.3` runtime module through its
  `runtimes/go/v0.1.3` nested-module tag, replacing the interim pseudo-version.
  Runtime version overrides and local source replacements remain supported.
- Complete the architecture overview with explicit alternative input routes, separate
  optional configuration and all current SDK, CLI, MCP, WebMCP and docs outputs; link
  the reviewed response-contract recipe from the quickstart and gallery. Kotlin
  and F# installation guidance now links the inherited durable idempotency stores.
- Imported-input setup validates built-in target policy support before saving
  converted documents or project manifests; unsupported selections return TG0705
  with supported alternatives instead of leaving an unusable project behind.
- A bounded Rust/Axum source-declaration API in `tungsten_contract::source_axum`,
  with literal route/type evidence, file/line coverage and explicit unresolved
  constructs. It parses supplied source text without loading modules or running
  applications, macros or build scripts, and preserves separately reviewed overrides.
  Routing/handler binding shadows and conditional router contexts remain
  unresolved coverage rather than claimed operations.
- Ruby runtime gems declare their `base64` dependency so packaged SDKs load
  inside Bundler on Ruby 3.4+, with source and offline installation guidance.
- Durable Java, C# and Ruby idempotency stores share the version-1 owner lease
  format with TypeScript, Python, Go and Rust. Automatic keys use atomic
  reservations while existing get/put-only custom stores remain compatible.
- Python and Rust `max_response_bytes`, Go and C# `MaxResponseBytes`, Java
  `maxResponseBytes` and Ruby `max_response_bytes` now bound ordinary response
  bodies on opt-in, matching TypeScript. Client defaults and per-call overrides
  validate positive safe integers; header and counting reads close overflowed
  bodies and report `UNEXPECTED_RESPONSE` / `RESPONSE_TOO_LARGE` without retry,
  redirect following or OAuth replay. Mutation remediation preserves unknown
  outcomes. Python and TypeScript `collect` helpers accept optional byte/time
  budgets, retain admitted partials and preserve unbounded no-argument calls.

- Public installation examples distinguish published 0.1.2 runtimes from the
  0.1.3 source candidate, with Python compatibility prerequisites and HTTP/Git
  acquisition, cache verification and offline reuse explained in CLI help.
- Dedicated TG0808 diagnostics explain when an external emitter lacks imported-operation
  policy enforcement; protocol-1 emitters remain compatible with ordinary projects.
- Git input references (`git+https://...@ref#path`) with bounded shallow
  acquisition, deterministic document discovery, commit/content pins and verified
  offline reuse through the existing input and importer flows.
- A runnable example gallery for first SDKs, supported input routes, destructive
  confirmation, local mock development, generated-file drift and API surface
  review. The catalog runner checks recipe documentation and builds generated
  packages against matching runtime source in public CI.
- Prepare compiler/runtime source manifests and identity headers for 0.1.3 in
  lockstep. CI and release preparation check every runtime before building;
  generated SDK defaults require the 0.1.3 runtime capabilities, while explicit
  runtime overrides remain unchanged. Go uses a separately published nested-module tag.
- Runtime package installation and limits guidance, packaged README/LICENSE
  files, and consistent npm metadata checks.
- Opt-in `check --audit-contracts` response quality diagnostics for missing JSON
  schemas, unconstrained values and free-form objects, with scoped review notes
  and `--require-contracts` enforcement (or existing `--strict` enforcement).
  A runnable response-contract example
  enriches an untouched specification with reviewed run/job union schemas through
  standard OpenAPI overlays; generated response types and default checks are unchanged.
- CI builds the compiler and example emitter at their declared Rust minimum,
  checks the runtime at its own minimum, and rejects locked dependencies or
  README compiler prerequisites that exceed or disagree with those floors.
- The container accepts patched zlib updates above its minimum required Alpine
  version and verifies the installed version; Dependabot checks the root image.
- Installers detect whether `gh attestation` is available, explain checksum-only
  installation when it is absent, and show verification errors while refusing
  failed attestations. Both scripts honor required/disabled attestation settings
  and replace stale unpublished-release hints with the release listing.
- A runnable typed Python SSE recipe under `examples/typed-sse`, with an
  explicit FastAPI response declaration, a reviewed OpenAPI overlay, API-key
  authentication, sync/async consumers and explicit terminal-event cleanup.
- HTTP(S) input acquisition for `init --from`, compiler paths and manifest inputs,
  with bounded downloads, SHA256 source pins in `.tungsten-inputs`, explicit
  `--refresh-inputs`, verified `--offline` reuse and redacted `--input-header`
  authentication. Remote entries retain existing reference and import safety rules.
- Opt-in Python 3.10/3.11 SDK generation with `python_version`, matching
  package metadata and a Python 3.10-compatible runtime for both model modes.
- Link the importer guide from the quickstart, including per-format limits and imported-operation review.
- Imported specs (Postman, cURL, `.http`, HAR and endpoint manifests): a
  target that cannot enforce imported-operation policy (Java, C#, Kotlin, Ruby,
  Dart and the other SDK targets) now fails alone; without `--strict` the
  supported targets are still written, and the summary no longer blames
  `--strict`. `tungsten init` and the guided wizard warn up front, before
  anything is generated, when a chosen target will be refused for an imported
  input. The external emitter protocol gains an optional `import_policy` flag in
  the `--describe` response (and `specs/external-emitter.schema.json`), checked
  before dispatch, so an emitter such as `tungsten-emit-go` can opt in; an
  absent flag means no support, and existing protocol 1 emitters are unchanged.
- `--no-external` (global; also `TUNGSTEN_NO_EXTERNAL=1`) skips every
  `external` target instead of starting its command, with an informational
  TG0807 notice, so CI can run `check --ci`, `report`, `diff` and `generate`
  over a manifest it does not trust. Without it nothing changes. SECURITY.md,
  the README, the `targets` description in the `tungsten.yml` schema and the
  `check --ci` help now say that `external` commands run on every command that
  emits in memory (`generate --dry-run` and `--check`, `check --ci`, `diff`,
  `report`); the source comment that said otherwise is corrected.
- `report --all-targets` runs the emitter of every known target, as `report`
  used to.
- Postman import omits unsupported requests and folders per item instead of
  failing the whole collection: non-raw or non-JSON bodies, non-JSON saved
  responses, unsupported auth helpers, pre-request scripts and unresolved or
  dynamic variables. Each omission is listed under `omitted` (code, JSON
  pointer, reason) in `import-report.json`, and `init --from` prints the
  omitted count. A collection with no importable request fails with PM008;
  PM001 budgets and PM002 schema errors still fail the import.
- A Dart SDK target, `dart`: a pub package with final model classes that
  decode and encode themselves, sealed unions, `Future` methods returning
  `Result<T>`, `Stream` pages and `EventStream<T>` streams, typed macros and
  a `Dispatch` entry point, over the new `dart:io` runtime `tungsten_runtime`
  (`runtimes/dart`, Dart 3.6 or later, `package:crypto` as its only
  dependency). Options `package`, `version`, `runtime` and `runtime_path`;
  diagnostics TG1070 to TG1079. The Dart runtime passes the L4 contract
  suite in parity with TypeScript, with no skips.
- Generated Rust CLIs: `--max-pages <N>` (with `--all`) stops paging after N
  pages and notes on standard error that more pages are available. There is no
  default limit.
- Build provenance attestations for the container image, the Homebrew formula, the winget manifests and `DISTRIBUTION_SHA256SUMS`, with install notes on verifying them.
- MCP Streamable HTTP: optional `bearerToken` and `authorize(req)` options (and
  `--token-env <NAME>` on generated servers) to require authentication; a
  startup warning when binding a non-loopback host with no authentication and
  no `allowedHosts`.
- A Kotlin target (`kotlin`, short form `kt`, `tungsten-emit-kotlin`): a
  Kotlin/JVM SDK over the Java runtime and the new Kotlin layer
  `runtimes/kotlin` (`io.github.pboachie.tungsten:tungsten-runtime-kotlin`,
  JVM target 17, kotlin-stdlib and the Java runtime only). Data classes with
  named, defaulted parameters (`Patch<T>` where null is a value, `T?`
  otherwise), enum classes with wire values, sealed interfaces for unions,
  blocking typed functions returning the runtime's `Result`, previews, pages
  as a `Sequence` of page results, event streams, macros and `Dispatch`; a
  Gradle (Kotlin DSL) project per SDK that builds with `kotlinc -Werror`.
  The Kotlin layer reports `(kotlin)` in `User-Agent` and `tungsten-kt/0.1.0`
  in `X-Tungsten-Runtime` and adds `Result` extensions (`getOrThrow`, `fold`,
  `onError`). Options `group`, `artifact`, `package`, `version`, `runtime`,
  `runtime_path` and `java_runtime_path`; diagnostics TG1030 to TG1035.
  First version: blocking API only (no coroutines or `Flow`), JVM only, and
  the Java target's gaps.
- `ClientOptions.identity()` and `withIdentity(...)` in the Java runtime
  (additive), so a layer on top of it reports its own runtime identity.
- F# SDK target `fsharp` (short form `fs`), a built-in emitter over the .NET
  runtime. It generates records, discriminated unions for enums and unions
  with strict and lenient generated JSON codecs, `Task<Result<'T, Diagnostic>>`
  methods for operations, previews, pages and streams, typed macros and a
  client, with an explicit compile order. Options: `package_id`, `namespace`,
  `version`, `runtime`, `runtime_path` and `csharp_runtime_path`.
  Diagnostics TG1080 to TG1085, each with `tungsten explain` text.
- `runtimes/fsharp` (`Tungsten.Runtime.FSharp`, net10.0): the F# layer over
  `runtimes/csharp` with the F# identity, `Patch<'T>` as a union, Result and
  option interop, Task and async-sequence helpers and the JSON helpers of
  generated records. The public CI job `fsharp runtime build` builds it.
- `Tungsten.Runtime`: `ClientCore` accepts a `RuntimeIdentity`, so a layer
  over the runtime can name its own language in `User-Agent` and
  `X-Tungsten-Runtime`. The C# identity is unchanged.

Known gaps of the F# target: Task API only; net10.0 only; no Fantomas
formatting; Fable and JavaScript targets untested; plus the C# limits
(in-memory idempotency store, .NET regex dialect, by-status and intersection
values as `JsonNode`, OpenID Connect as a bearer token, no CLI or MCP).

- The release dependency audit supports reviewed, scoped and expiring advisory
  exceptions: entries in the `advisory_exceptions` list of
  `.github/dependency-policy.json` name an advisory id, the one locked package
  it applies to, the reason it was accepted and an `expires` date. The audit
  prints every exception in the release job log, suppresses only the matching
  advisory, and fails once an entry is past its expiry, so an exception is a
  time-limited review decision instead of a standing ignore. CONTRIBUTING and
  SECURITY.md now record that release tags are immutable — a failed release is
  fixed forward with a new version, never by moving a tag — and that a
  `workflow_dispatch` dry run (`dry_run: true`) of the release workflow, which
  runs the same audit, is required on the release commit before the tag is
  pushed.

### Changed

- Runtime performance. Successful responses are decoded once instead of
  several times: the Go runtime parses the body in one pass and unmarshals the
  original bytes into the typed result, and generated Rust SDKs call the new
  `Client::call_typed`, which deserializes the body bytes straight into the
  result type and builds the generic JSON value only when it is needed. The
  Python sync client runs on httpx's own transport with socket-level attempt
  deadlines instead of a background event-loop thread, and declares `sniffio`.
  The TypeScript runtime does less work preparing each request. Error
  envelopes, validation modes and timeout semantics are unchanged.
- Avoid unnecessary request argument copies in the Rust runtime and defer
  TypeScript middleware header lookup allocation until a header changes.

- Document released 0.1.2 compiler/runtime pins for npm, Python, Maven, NuGet
  and RubyGems consumers, plus matching-source Rust SDK/CLI and Go installation,
  independently from the unpublished 0.1.3 candidate.

- README, the architecture diagram and the `init` help present every
  supported input alternative instead of positioning tungsten as OpenAPI
  only: OpenAPI 3.0/3.1, Swagger 2.0, Postman Collection v2.1, saved cURL,
  `.http`/`.rest` files, HAR 1.2 and endpoint manifests, plus the manual
  method-and-endpoint path, shown as OR alternatives with each route's
  conversion path, limits and required review. The README gains a Supported
  inputs matrix; `assets/architecture.svg` and its accessible description
  show alternative inputs normalizing to OpenAPI before the frontend; the
  `init --from` help and the `tungsten-cli` crate description name the
  accepted inputs. `check`, `generate` and the other project commands still
  take an initialized project or a single OpenAPI document. (#173)
- `tungsten report` runs only the emitters of the configured targets. The
  other known targets stay in `coverage.targets` with the new status
  `not_configured` (and, for an `external` target skipped by `--no-external`,
  `skipped`) and their emitter is not run, so `report` on a large spec takes
  about as long as `generate --dry-run` (the Stripe showcase spec took 3 min
  18 s against 1.3 s for `check`). The token budgets of `docs` and `mcp` are
  empty unless that target is configured or `--all-targets` is given.
- `tungsten check` prints a warning or info code at most three times in the
  human output, then one line with the number left out, and its summary lists
  the count per code (`--all-warnings` prints everything; `--json` has always
  listed every diagnostic and gains an additive `by_code` array). TG0301 for
  an untagged union of exactly two candidates where one is a plain string,
  array or map is now info instead of a warning, so `--strict` no longer
  fails on those; other untagged unions still warn. (#111)
- Breaking (diagnostic code): `tungsten generate` now reports the refusal of a
  target that cannot apply an enforced imported-operation policy (for example
  `java` on a Postman-imported project) as the new error TG0705; it was
  reported as TG0702. TG0702 again means only "target has no emitter in this
  version; skipped". Tooling that matched TG0702 for this refusal must match
  TG0705; `tungsten explain TG0705` names the supported targets and the
  `tungsten init --resume --add-targets` path.
- The release workflow's PyPI publication job is enabled through trusted
  publishing (repository variable `PYPI_PUBLISH`, `pypi` environment, no
  stored token) and now refuses to upload a `tungsten-runtime` sdist or wheel
  whose version does not equal the release tag, mirroring the npm publication
  preflight.
- The published `ghcr.io/pboachie/tungsten` container image carries
  `org.opencontainers.image` title and description labels, so the GitHub
  package page shows the package description instead of "No description
  provided".
- Generated Rust CLIs: `--all` writes its array page by page instead of
  collecting every item first. The output is byte-for-byte the same on
  success; a failure after the first page leaves the array unterminated and is
  reported on standard error. `Dispatch` gains the provided method
  `pages_each`, which generated clients implement lazily.
- MCP `run_script`: the WASM engine now runs its isolate in a worker thread
  that is terminated at the deadline, so a long computation no longer occupies
  the server's event loop. Results, errors and limits are unchanged.
- MCP `run_script`: new `sandbox.maxConcurrent` option (`perSession`, default
  4; `global`, default 16). Calls over a limit are refused with a
  `VALIDATION_FAILED` "busy" envelope.
- MCP HTTP: a warning is logged when `sandbox.engine: "auto"` falls back to the
  WASM engine because deno was not found.
- Distribution verifies the build provenance attestation of every release asset it consumes before rebuilding the container image, Homebrew formula and winget manifests.
- Dependency audit: source-less `Cargo.lock` entries must be workspace members, and `[patch]`/`[replace]` tables in Cargo manifests are rejected.

### Fixed

- Python local setup installs the supplied runtime's declared dependencies using
  wheels and identifies the failing setup phase without changing its deadlines.

- Keep the Rust runtime's HMAC and SHA-256 dependencies on compatible digest
  APIs after dependency updates, preserving its declared minimum Rust version.
- Restore Python environment proxy and `NO_PROXY` routing while retaining
  socket-level attempt deadlines on direct and proxied connections.
- Isolate Git input commands from project configuration and inherited Git
  environment overrides; terminate the complete process tree on budget failure.
- Restrict input authentication headers to explicitly selected URLs or an
  explicitly scoped origin, so manifests cannot redirect credentials.
- Add Dart `maxResponseBytes` limits with bounded buffering and no automatic
  replay after an oversized response, including failed and redirected requests.
- Hash-lock release bundle validation dependencies and restrict installer
  attestation verification to the release workflow.
- Preserve Go response decoding semantics for duplicate JSON members, large
  integers and dynamic values modified before typed decoding.
- Close Python transport sockets when TLS setup fails or its deadline expires.
- The Axum source-declaration importer accepts long `Router::new().route(..)`
  builder chains; routers with 19 or more chained routes no longer fail the
  lexical expression budget. Chains are walked iteratively, and only chains over
  4096 links fail, with a dedicated diagnostic.
- Interrupting a remote HTTP(S) or Git input fetch no longer wedges the
  `.tungsten-inputs` cache. Pins, content and Git tree files are written to unique
  scratch names and renamed into place; the next online run holds a per-source
  `acquire.lock`, discards abandoned `*.pending` entries and restores truncated
  content-addressed files. Cache write, cleanup and lock-contention errors now
  name the affected path and how to recover.
- Remote inputs: `--input-header`/`TUNGSTEN_INPUT_HEADERS` values sent to a
  plain `http://` URL on a non-loopback host now print a warning (once per
  origin, never echoing header names or values); use `https://` for
  authenticated inputs. Redirects stay refused, so headers never cross origins.
- Git inputs read every selected file through one `git cat-file --batch`
  process and wait on Git without polling, so large subpaths acquire much
  faster. Timeouts stop Git through the standard library instead of an
  external `kill`/`taskkill` binary, and Git now shares tungsten's process
  group so an interrupt also ends an in-flight fetch.
- Release bundles include the Homebrew formula, winget archive and distribution
  checksums before publication, supporting GitHub immutable releases. Container
  distribution verifies the sealed assets and no longer uploads release assets.
- Python 3.11 SDKs import `Self` and `NotRequired` from the standard library,
  matching their generated lint target; Python 3.10 keeps the required backports.

- Dart pagination detects repeated cursors and page URLs, including the caller's
  starting cursor and cycles across earlier pages. Fetched pages are delivered
  before an `UNEXPECTED_RESPONSE` diagnostic, repeated requests are refused, and
  relative next-page links resolve against the effective URL after redirects.
- Release packaging: the aarch64 `gnu` Linux archive needed glibc 2.39 (it was
  built on `ubuntu-24.04-arm`) while the x86_64 archive needed 2.34, so the
  same `TUNGSTEN_LIBC=gnu` choice failed on Debian 12, Ubuntu 22.04, RHEL 9
  and Amazon Linux 2023 only on arm64. Both `gnu` targets now build on the
  Ubuntu 22.04 runners and share one documented floor, glibc 2.34. The release
  pipeline extracts the highest `GLIBC_` symbol version from every `gnu`
  binary and fails the job when it exceeds that floor, the release notes state
  the floor and that the `musl` archives are static, and `install.sh` checks
  `ldd` before installing a `gnu` archive and points older systems at the
  static musl default. The README install section documents all of this.
- Release workflow: the Woodpecker npm gate can no longer time out a real
  release run. The wait starts only after the npm artifacts it gates exist
  (the `Woodpecker npm release validation` job depends on `npm-artifacts`
  instead of racing the build jobs), its deadline is 45 minutes instead of 15
  (the v0.1.2 tag needed a manual re-run about 20 minutes after its first
  attempt died at 15; the value and its history are documented in
  `wait-woodpecker-release.mjs`, and the job timeout is 50 minutes),
  transient GitHub status or pipeline lookup failures are retried instead of
  failing the gate, and a timeout reports that only npm publication is blocked
  — the GitHub Release and attestations are unaffected — and to re-run the
  failed jobs. A `workflow_dispatch` dry run now exercises the same wait
  against the last released tag, so the gate is tested before a release
  relies on it, and the Woodpecker-side artifact validation step's own
  timeout is aligned with the GitHub-side 20-minute budget.
- MCP `run_script` on native Windows: the Deno child now receives `SystemRoot`,
  `SYSTEMDRIVE`, `TEMP`, `TMP`, `USERPROFILE`, `PATH` and `PATHEXT` (and nothing
  else from the parent), and Deno is located by file existence plus a `PATHEXT`
  extension instead of a POSIX `X_OK` check. Linux and macOS are unchanged.
- MCP: `--bearer-token-env <NAME>` is accepted as an alias of `--token-env`; the
  HTTP embeddings provider warns when `apiKeyEnv` is used with a plain `http://`
  non-loopback URL and reads at most 1 MiB of response (larger is an embedder
  failure, search falls back to BM25).
- Java runtime: a `StackOverflowError` raised by `java.util.regex` on a long
  subject (for example `^(a|a)+$` against 10,000 characters) is treated like a
  match timeout, so the pattern is reported as not checked and the error no
  longer escapes `accepts()`.
- Go emitter: the generated `go.mod` requires a runtime version that resolves
  for clean consumers. The default `runtime_version` is now the pseudo-version
  `v0.0.0-20261014151145-1a0ee4def654` of the v0.1.2 release commit, because
  the nested module has no `runtimes/go/v*` tag and `v0.1.0` did not resolve.
- Java, C# and Ruby runtimes: the server-sent events parser scans and counts
  each fragment once and joins a line only when it ends, so a long line
  delivered in small pieces costs linear instead of quadratic time (the
  TypeScript, Python, Rust and Go runtimes got this in 0.1.2).
- Java, C# and Ruby runtimes: pagination rejects cursor and page URL cycles
  as the other four runtimes do. A cursor or `Link` URL seen before (including
  the cursor the caller started with and an immediate repeat) delivers the
  pages fetched so far, then ends with `UNEXPECTED_RESPONSE`; before, a repeated
  cursor ended the traversal as a success and a longer loop ran on. A repeated
  request URL is refused before it is sent. Relative `Link` references now
  resolve against the URL that answered, after same-origin redirects, not the
  base URL. Callers whose server returned a repeated cursor now get this error
  instead of a silently truncated result.
- `doctor` now lists `java`, `mvn`, `dotnet`, `ruby`, `bundle` and `go`, and
  `doctor --strict` fails when a configured `java`, `csharp`, `ruby` or
  external `go` target lacks its toolchain (Java 17, .NET 10, Ruby 3.3,
  Go 1.22) or, for an external `go` target without a command, when
  `tungsten-emit-go` is not on PATH.
- A Path Item `$ref` with fields written beside it no longer drops them:
  sibling operations, `parameters`, `summary`, `description` and `servers`
  are merged over the referenced item for OpenAPI 3.0 and 3.1 alike, so a
  spec that lost an operation silently now compiles it (additive to the
  generated API). A field defined on both sides is the new warning TG0510
  (the sibling wins; `tungsten explain TG0510`), which fails a run only under
  `--strict`.
- `tungsten explain` now knows every code the importers and the Go emitter
  emit: PM001-PM007 (Postman), HR001-HR003 and HR006 (HAR), TC001-TC007
  (request-contract checks), GO001-GO006 (Go emitter) and TG1201 (saved cURL
  and `.http` input). `tungsten explain PM005` works outside a project, and
  `tungsten init` importer errors name the `tungsten explain <code>` command.
- Python and Java runtimes bound schema `pattern` matching: strings over 64 KiB
  skip the pattern check, and Java abandons a match after 1 s, treating it as
  not checked.
- C# emitter: documentation comments treat every C# line terminator (lone CR,
  U+0085, U+2028, U+2029) as a line break, so descriptions stay inside the
  comment.
- Go, C#, Java, Python, Ruby and Rust runtimes: validate the media type of a
  binary multipart part and refuse malformed values with `VALIDATION_FAILED`
  before any bytes are written.
- TypeScript runtime: header values are validated before the request body is
  built, and multipart part media types are checked as `type/subtype[;params]`.

## [0.1.2] - 2026-10-14

**Migrating to 0.1.2:** regenerate every generated SDK and its runtime
together; an SDK generated by 0.1.2 expects the 0.1.2 runtime of the same
language. Three generated sources changed shape, so hand-written code that
constructs them must be updated:

- Java: `ApiDescriptor` gained the `redirects` record component and lost its
  eleven-argument constructor; construct it with the canonical constructor.
- Ruby: `ClientOptions` gained the `redirects` member (first), which shifts
  positional construction and `deconstruct`; pass options by keyword.
- Rust: `CallOptions` gained the public `max_pages` field and `ApiDescriptor`
  the `redirects` field; build `CallOptions` with `..CallOptions::default()`
  and add `redirects` to handwritten `ApiDescriptor` literals.

### Breaking

- MCP `run_script`: the Deno sandbox no longer gets `--allow-net`. Scripts
  reach the API only through the session's client RPC. `denoArguments` and
  `sandboxCommand` ignore `host`, now optional, and `run_script` no longer
  needs or validates a `baseUrl`.
- MCP servers bound upstream response bodies to 4 MiB by default (new
  `maxResponseBytes` server option). Larger responses fail with
  `RESPONSE_TOO_LARGE` before they are materialized.
- WebMCP `maxResultBytes` now always bounds the upstream HTTP body before
  parsing, not only with `binaryResults` or `streamCollection`. An oversized
  response reports `RESPONSE_TOO_LARGE` instead of `RESULT_TOO_LARGE`.
- MCP sessions refuse a tool, sending nothing (`UNEXPECTED_RESPONSE`), when the
  manifest safety tier differs from the SDK operation's tier or from a macro's
  strictest declared or step tier. Regenerate the manifest and SDK together.
  Manifest annotations can make hints more cautious than the tier, never less.
- MCP HTTP servers answer 503 `Server closing` once `close()` starts, wait for
  sessions still initializing, and count those sessions against `maxSessions`.
- The Java transport buffers at most 64 response chunks per body and applies
  backpressure to the socket reader. Closing a body discards buffered chunks.
- CI and release preparation fail when a committed lockfile gains a package
  name missing from `.github/dependency-policy.json` or when OSV reports an
  advisory. Release npm installs run with `--ignore-scripts`, and Python
  packages build with hash-locked tools and `--no-isolation`.

- Postman import never copies variable values into contract paths. A
  `{{name}}` path segment is accepted only as a whole segment naming a variable
  declared in the request URL's `variable` list, and becomes the `{name}` path
  parameter; any other path variable is refused (PM005, use `:name`). Base URL
  variables must hold an origin only; a value with a path prefix is refused
  (PM005). Dynamic variables such as `{{$guid}}` are refused in every path
  segment (PM004), including after an unresolved base URL variable.
- `tungsten init` from a HAR capture requires a reviewed path for every
  imported path before saving: a `--route` template (literal paths too, for
  example `--route /health`) or a `--har-paths` JSON mapping of captured paths
  to templates, which the interactive setup also asks for; a
  captured path without one, a `--route` that matches no imported entry, or two
  equally specific matching templates are refused. `HarOptions` gains a
  `route_templates` field.
- `tungsten init` reports JSON setup input it cannot parse (invalid syntax or
  nesting deeper than 128 levels) instead of passing it on as OpenAPI.
- `install.sh --init` and `install.ps1 -Init` print the PATH note before setup
  and no longer report setup as an install failure (exit 1): a cancelled or
  refused setup exits 4 and a failed setup exits 5, with the binary installed.
- `tungsten init --resume --add-targets` keeps every backup: the first is
  `tungsten.yml.init-backup`, later ones `tungsten.yml.init-backup.N`; the JSON
  result names the one written. A flow-style `targets:` mapping is rewritten in
  block style, with a warning when comments inside it were dropped.
- Rust emitter API: `tungsten_emit_rs::Dep::Path` is now
  `Dep::Path { path, version }`; generated `runtime_path` and `cli.kit_path`
  dependencies carry the `runtime` or `cli.kit` requirement (default `0.1`).
- The `ghcr.io/pboachie/tungsten:latest` container tag moves only when the
  distributed tag is itself the newest published stable release (not a draft,
  not flagged prerelease).
- A 3xx status an operation declares (exactly or by class) is its success in all
  seven runtimes, also with `redirects: none`, so a mutation answered with a
  declared `303 See Other` succeeds. Redirects are still never followed on
  mutations, and with `redirects: none` a 3xx the operation does not declare (no
  match, or only `default`) fails as `UNEXPECTED_RESPONSE` without being
  followed. Java, Ruby and C# report that refusal with the redirect remediation the
  other runtimes use.
- Java: `ApiDescriptor` has the `redirects` record component; the eleven-argument
  constructor is removed, so construct it with the canonical constructor.
- Ruby: `ClientOptions` has the `redirects` member (first), which shifts positional
  construction and `deconstruct`; pass options by keyword.
- Rust: `CallOptions` has the public `max_pages` field (pages of one traversal;
  None or zero: unbounded), and `ApiDescriptor` the `redirects` field. Build
  `CallOptions` with `..CallOptions::default()` so later fields do not break
  handwritten literals.

### Fixed

- Wait for the MCP sandbox child to close before removing its temporary files,
  including failed starts and terminated scripts on Windows.
- Bound Postman variable expansion and parsed examples by one import-wide byte
  and node budget (PM001), so a large variable referenced many times cannot
  amplify memory use.
- Compare structured and raw Postman URL paths after the same normalization.
- Record imported schema provenance in time linear in the merged schema and
  samples.
- Filter HAR entries by origin and prefix before validating their URLs, and
  count non-HTTP(S) entries such as WebSocket or extension requests as filtered.
- Accept JSON `Content-Type` parameters such as `charset` in saved cURL and HTTP
  requests.
- Detect deeply nested JSON setup inputs with a JSON parser instead of
  misreading Postman or Swagger files as OpenAPI.

- Make generated Rust CLIs and SDKs packageable: the SDK dependency and local
  `runtime_path`/`cli.kit_path` dependencies carry a version requirement, and the
  generated workspace shares the Rust 1.88 minimum.
- `init --resume --add-targets` edits only the `targets` section of tungsten.yml
  (comments and the schema header stay), links new MCP/WebMCP outputs to the
  TypeScript SDK's local runtime, and can run repeatedly (numbered backups, no
  leftover pending file). Going back in the guided setup no longer keeps the
  abandoned project's answers.

- Warn when conditional JSON Schema constraints are ignored; strict check and
  generation reject them before writing output. Conditional validation is not
  implemented in generated clients.
- Enforce Python native HTTP attempt deadlines across response headers and body,
  joining cancellation and response cleanup; custom transports remain cooperative.
- Normalize embedded Rust support templates so LF and CRLF checkouts generate
  identical support files.

- Preserve explicit confirmation restrictions on imported operations even when
  an earlier scoped review classified the operation as read-only.
- Reject noncanonical confirmation tokens and prototype-derived MCP arguments.
  Confirmation previews bind immutable Blob/File contents and metadata.
- Reserve automatic idempotency keys atomically across clients sharing a store;
  bound Python/Rust asynchronous file-store work and stop dispatch after cancellation.
- Parse fragmented event streams with linear scanning, consistent trailing-CR
  limits and safe oversized retry hints across TypeScript, Python, Rust and Go.
- Apply positive polling deadlines across authentication, transport, retries and
  sleeps; isolate OAuth refresh by scheme with cancellable waiters in Go and Rust.
- Resolve pagination links against the final response URL, preserve nested page
  item types, reject cursor and URL cycles before repeated dispatch, and support
  explicit page limits across the four runtimes.
- Propagate Rust emitter graph facts with worklists and coalesce concurrent MCP
  query embeddings. Complete the README's generated Python SDK installation steps.
- Release a Python sync client's native transport thread, event loop and connection
  pool when the client is garbage collected without `close()`, run polling waits
  on the caller's thread so expiring polls no longer hold worker permits, and never
  block the transport's loop thread on itself when a stream is finalized there.
- File idempotency stores (TypeScript, Python, Go, Rust) record the owner of their
  `<path>.lock` lease (host, pid, token) and wait up to 2 s for another writer before
  refusing with the owner's process and host. Only its owner removes a lease, so a
  lease left by a process that died is removed by hand (the refusal says so); a
  writer re-checks ownership before committing, so it never overwrites a key once its
  lease is gone. Reservations are serialized per store file within a process, and a
  reserved key is kept when removing the lease fails.

- Bound aggregate Swagger reference and media-schema expansion during conversion.
- Require an explicit reviewed HAR path mapping before saving imported contracts.
- Pin the container's zlib package to its patched Alpine release.

### Security

- Reserve MCP session capacity during asynchronous initialization, validate
  manifest safety against executable descriptors, and keep Deno scripts on
  the client RPC channel without direct network permission.
- Bound upstream MCP response bodies to 4 MiB by default (configurable through
  `maxResponseBytes`), and apply WebMCP result byte limits before HTTP body
  materialization. Oversized responses return the SDK's `RESPONSE_TOO_LARGE`
  diagnostic; inconsistent MCP manifest/SDK safety tiers fail before dispatch.
- Require canonical decimal expiry in C#, Java and Ruby confirmation tokens.
- Bound Java transport queues with backpressure and cancellation cleanup.
- Check locked dependency names, sources, hashes and current advisories in CI
  and release preparation; disable npm install hooks in release builds.
- Hash-lock Python release tooling and disable build isolation during package
  creation to prevent unpinned build-tool resolution.
- Keep Postman path parameters explicit and restrict URL variables to origins.

### Added

- Add `defaults.redirects: none` and client redirect options across all seven SDK
  runtimes. Either setting disables every 3xx redirect without retries; the default
  remains same-origin reads only. Regenerate Rust SDKs; handwritten `ApiDescriptor`
  literals must add `redirects: RedirectPolicy::SameOriginRead` (or
  `redirects: RedirectPolicy::None`).

- Guided `init`: a bare `tungsten init` on a terminal starts it (`--interactive`
  asks for it; `--no-interactive`, `--json` or any other `init` option keeps the
  scripted path), with multi-output selection, consent before
  writes, explicit non-interactive generation, additive output edits with backups,
  no-schema inference and scoped TypeScript/Python/Rust client and MCP mock checks.
- Guided Rust local setup allows its first `cargo build` up to 20 minutes
  (previously 10) so slow machines and cold caches finish the one-time build
  instead of being cut off with the project files preserved for a retry.
- The MCP runtime's `tools/list` keeps marking keyed operations
  (`caller_owned`, `auto`, `content_hash` idempotency policies) with
  `idempotentHint` after its caution clamp, matching the generated manifest:
  retrying them with the same key is a no-op. A manifest can still set the
  hint to `false` for a specific tool.
- Guided advanced server/validation controls, restrictive per-operation settings,
  credential-free CLI environment profiles and synthetic JSON request examples.
- Bounded offline Swagger 2 conversion through the OpenAPI loader, preserving
  local definitions, parameter serialization, media types and authentication.
- Imported operations retain review provenance and require argument-bound
  confirmation until explicitly reviewed per operation and exact server origin.
  Scoped reviews require a runtime with import-policy support. Regenerate Rust
  SDKs when upgrading; handwritten `AgentMeta` literals must add
  `import_policy: None` or an explicit policy.
- Import supported Postman Collection v2.1 requests through the offline contract
  engine, preserving explicit authentication and reporting unsupported behavior.
- Parse a bounded saved cURL and HTTP-file subset as offline contract evidence,
  with explicit route templates and no shell execution or implicit file reads.
- Import bounded HAR captures offline with explicit origin selection, reviewed
  path templates, configurable structural redaction, and omission reports.

- Add a bounded offline HTTP evidence engine with deterministic OpenAPI inference,
  provenance, and persistent reviewed overrides.
- Versioned endpoint manifests can combine declared JSON Schema models with
  explicit HTTP routing and auth references using bounded offline model reads.

- TypeScript SDK targets can declare npm dependencies for preserved custom
  extensions; package archives include custom source and license notices.
- The `ascii_token_128` caller-owned idempotency format accepts 1–128 ASCII
  letters, digits, dots, underscores or hyphens in all four SDK runtimes.
- Rust runtime HMAC-SHA256 computation and constant-time verification
  primitives for custom SDK extensions.

- Project setup with `init --targets` and a project-aware `doctor --strict`;
  browser targets automatically include their sibling TypeScript SDK.
- Browser registration lifecycle controller for route and framework cleanup,
  cancellation of stale dynamic imports, and scoped loading.
- Opt-in bounded streaming and binary WebMCP results; response byte limits
  and stream reader cancellation in the TypeScript runtime.
- `diff --migration` upgrade actions, deprecation reporting and recorded
  runtime requirements. API surface snapshots use format 3 and read format 2.
- A transport-neutral, versioned tool catalogue with JSON Schema, scoped
  groups and external emitter conformance helpers (`schema tool-catalog`).
- Runtime tarball installation checks and gated npm trusted publishing for
  the TypeScript, MCP and WebMCP packages.

- Built-in `webmcp` target: a browser ESM package with a shared tool manifest
  and an explicit registration helper backed by the generated TypeScript SDK
  and the new Apache-2.0 `@elysra/tungsten-webmcp` runtime. Registration defaults to
  read-only operations, supports scoped opt-in writes and macros, confirmation
  previews, cancellation and disposal. The runtime adapts the experimental
  `document.modelContext` API and the legacy `navigator.modelContext` shape;
  generated-package browser smoke passed in Chromium 154.0.8037.57 with
  `WebMCPTesting` enabled. Full cross-browser conformance remains a follow-up.

- A Java target (`java`, `tungsten-emit-java`) and the Java runtime
  `runtimes/java` (`io.github.pboachie.tungsten:tungsten-runtime`, Java 17,
  standard library only): records for models, sealed interfaces for unions,
  typed resource methods returning `Result`, pages, event streams, previews,
  macros and `Dispatch`; a Maven project per SDK. Diagnostics TG1010 to
  TG1015.
- A C# SDK target, `csharp` (short form `cs`): a net10.0 project with records,
  enums and unions that decode and encode themselves (no reflection, trimming
  and AOT safe), async methods returning `Result<T>`, `IAsyncEnumerable` pages
  and `EventStream<T>` streams, typed macros and an `IDispatch` entry point,
  over the new dependency-free .NET runtime `Tungsten.Runtime`
  (`runtimes/csharp`). Options `package_id`, `namespace`, `version`,
  `runtime` and `runtime_path`; diagnostics TG1020 to TG1025.
- The language-neutral foundation of the coming Java, C#, Kotlin, Swift, PHP,
  Ruby and Dart SDKs in `tungsten-emit` (`sdk`): one SDK plan per API (types,
  operations, resource tree, macros), naming profiles for the seven languages
  in `tungsten-ir`, and the SDK descriptor document their runtimes read
  (`tungsten schema sdk-descriptors`). The repository guard knows the seven
  runtime directories. No target is added yet and existing output is
  unchanged.
- Resumable event streams in the TypeScript, Python and Rust runtimes and the
  MCP server: a dropped stream reconnects with `Last-Event-ID`, honouring the
  server's `retry` under a cap (`maxReconnects`, default 3), without repeating
  delivered events; an idle timeout ends or reconnects a silent stream
  (`STREAM_IDLE`); `on`, `collect`, `reduce`, `first` and `cancel` helpers.
  `tungsten mock` continues a stream after `Last-Event-ID` and can drop or
  stall one for testing.
- Optional embedding index for the MCP server's `search_tools`, off by
  default and with no model shipped. `targets.mcp.search.embeddings` names a
  provider (a command speaking a small JSON protocol, or a plain `http://`
  `/embeddings` endpoint); `tungsten generate` writes `index.embeddings.bin`
  and `index.embeddings.json` next to `manifest.json`, caching vectors by
  content hash. `@elysra/tungsten-mcp` ranks hybrid (BM25 and cosine, reciprocal
  rank fusion) when `search.embeddings` is set, and falls back to BM25 with
  the reason in the result when the query embedder fails. Diagnostics
  TG0570 to TG0574.

### Changed

- Rust runtime: `StreamEvent` has a new public field `reconnects`; code that
  builds or destructures `StreamEvent` with a struct literal must add it (or
  use `..`).

- Go SDKs through the external emitter interface: `emitters/go` builds
  `tungsten-emit-go` (enable it with `go: { out: ..., external: true,
  module: ..., package: ... }`), which generates a Go package with models,
  resources, a typed client, operation descriptors, pagination and stream
  helpers, macros and a README. The SDKs use the new Go runtime
  `github.com/pboachie/tungsten/runtimes/go` (standard library only, Go
  1.22 or later), with the same error envelope, retries, idempotency,
  previews, confirmation tokens, auth handling and resumable event streams
  as the other runtimes.

## [0.1.1] - 2026-10-11

Release engineering only: npm package READMEs for the published TypeScript
packages and resolvable Woodpecker workflow status URLs. No compiler, runtime
or generated-output changes, and nothing to migrate.

## [0.1.0] - 2026-10-11

First release. The compiler, the three SDK runtimes (`@elysra/tungsten-runtime`,
`tungsten-runtime` on PyPI and `tungsten-runtime` on crates.io), the MCP
runtime (`@elysra/tungsten-mcp`) and the installers ship together at 0.1.0.

### Added

- Compiler: OpenAPI 3.0 and 3.1 frontend, `tungsten.yml` and `agent.yml`
  manifests, a versioned intermediate representation (`tungsten ir dump`,
  `tungsten schema`) and diagnostics with stable codes (`tungsten check`,
  `tungsten explain`).
- Commands: `init`, `check`, `generate` (with `--check` for stale output),
  `diff`, `report` (text, JSON and a self-contained HTML report), `doctor`,
  `ir dump`, `schema`, `explain` and `mock`.
- TypeScript SDK emitter and the `@elysra/tungsten-runtime` client runtime
  (Apache-2.0): `Result` values, Zod validation, the diagnostic error
  envelope, safety tiers, previews with confirmation tokens, idempotency keys,
  unknown-outcome reporting and retries.
- Python SDK emitter (sync and async clients, strict Pydantic v2 models or
  plain dataclasses) and the `tungsten-runtime` Python package (Apache-2.0).
- Rust SDK emitter (async client, a blocking client and typed macro outputs)
  and the `tungsten-runtime` crate (Apache-2.0).
- Generated command-line interface for the Rust SDK, built on
  `tungsten-cli-kit`, with a stable output contract, exit codes,
  confirmation for destructive operations (`--yes`, `--i-understand`),
  configuration and pagination.
- MCP server emitter and the `@elysra/tungsten-mcp` runtime: discrete or
  token-budgeted progressive tool surfaces, an automatic mode chosen from the
  tool count, stdio and Streamable HTTP transports, a sandboxed script tool
  and confirmation of destructive operations.
- Streaming: server-sent events and JSON Lines responses in all three SDK
  runtimes (`stream()` and `<method>_stream` methods) and in the MCP server,
  which returns the collected events.
- Pagination: opaque string cursors and `after_id` / `has_more` styles are
  inferred from the OpenAPI description.
- Documentation emitter: `llms.txt`, `llms-full.txt`, `tools.json` and a
  README for each generated SDK.
- `tungsten mock`: a mock server generated from the OpenAPI description, for
  trying a generated SDK, CLI or MCP server without a live API.
- Behaviour that is identical across the TypeScript, Python and Rust
  runtimes, checked by a shared contract suite.
- Release pipeline: prebuilt archives for Linux (x86_64, aarch64), macOS
  (x86_64, aarch64) and Windows (x86_64) with a checksum file, a CycloneDX
  SBOM and build provenance attestations, plus `install.sh` and `install.ps1`
  installers that verify checksums.
- OAuth2 authorization-code helpers in the TypeScript, Python and Rust
  runtimes: PKCE (S256), the authorization URL, the code exchange, refresh with
  a single flight and a pluggable token store. A call sends the stored token,
  refreshes it before it expires and once after a 401. Generated clients expose
  the helpers only when the specification declares an `authorizationCode` flow.
- Repository guard and community files (contributing guide, security policy,
  code of conduct, issue forms and pull request template).
- `tungsten lsp`: a Language Server Protocol server over stdio for
  `tungsten.yml`, `agent.yml` and overlay files. It reports the same
  diagnostics as `tungsten check` on the YAML lines they belong to, completes
  keys, values and operation ids, documents fields and operations on hover,
  jumps from an operation id to its place in the OpenAPI document and
  outlines the manifests. See the README for editor setup.
- External emitters: a target of `tungsten.yml` with `external: true` (or a
  command) is generated by a separate `tungsten-emit-<name>` executable that
  speaks a small JSON protocol (the IR on standard input, files and
  diagnostics on standard output). The compiler writes the files, so
  `generate --check`, the output manifest and the API surface diff work
  unchanged. New: `tungsten emitters`, `tungsten schema external-emitter`,
  diagnostics TG0801 to TG0806 and the example `examples/external-emitter-markdown`.

### Changed

- `tungsten init` writes a default `targets` block.
- Documents that omit `info.version`, use query-style path keys, or leave out
  an API title now compile, with a warning where the result is inferred.
- Types no operation reaches are pruned from the generated models.
- Required constant headers and API-key environment variables are carried
  into the generated clients.
- Error codes are found through tagged unions, and unknown-outcome messages
  describe what the caller should verify.
- The compiler warns when a `gates` entry in `agent.yml` matches no
  operation.

[Unreleased]: https://github.com/pboachie/tungsten/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/pboachie/tungsten/compare/v0.1.6...v0.2.0
[0.1.6]: https://github.com/pboachie/tungsten/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/pboachie/tungsten/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/pboachie/tungsten/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/pboachie/tungsten/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/pboachie/tungsten/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/pboachie/tungsten/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/pboachie/tungsten/releases/tag/v0.1.0
