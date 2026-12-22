// SPDX-License-Identifier: Apache-2.0
//! `auth login`, `auth switch` and `auth logout`, and the stored sessions a
//! command uses.
//!
//! `auth login` runs the runtime's managed authorization-code flow (S256
//! PKCE, a single-use attempt bound to this process) with a loopback
//! redirect: it listens on `127.0.0.1` (or the loopback address of the
//! configured `<PREFIX>_<SCHEME>_REDIRECT_URI`), prints the authorization
//! URL, opens the browser unless `--no-browser` is given, and waits for the
//! one callback until the attempt expires (10 minutes) or `--deadline`
//! passes. It never runs in CI (`CI` set) or without a terminal, and no
//! other command starts a login: a command without a stored session uses
//! only the credentials of the environment and profile.

use std::collections::BTreeMap;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use clap::ArgMatches;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinSet;
use tungsten_runtime::{
    AuthConfig, AuthorizationUrlParams, Category, ClientOptions, ConfigError, Credential,
    Diagnostic, Dispatch, ExchangeCodeParams, IssuerDefense, Retryable, Status, Trace,
    generate_pkce,
};

use crate::config::{self, Settings};
use crate::ctx::{Ctx, Fail};
use crate::exit;
use crate::render::{json_doc, printable, printable_line};
use crate::session::{
    self, CodeScheme, DEFAULT_ACCOUNT, Entry, Index, LOCK_WAIT, LockFile, Partition, SessionStore,
    StoreKind,
};

/// The bytes of a callback request head the listener reads.
const MAX_REQUEST_BYTES: usize = 16_384;

/// How long one connection to the callback listener may take to send it.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);

/// Connections the callback listener serves at once.
const MAX_CONNECTIONS: usize = 64;

/// An `AUTH_FAILED` envelope for a session failure outside the SDK (exit 7).
pub(crate) fn auth_fail(ctx: &mut Ctx<'_>, operation: &str, remediation: &str) -> u8 {
    let d = Diagnostic {
        status: Status::Error,
        category: Category::AuthFailed,
        operation: operation.to_string(),
        http_status: None,
        code: None,
        failed_parameter: None,
        received_value: Value::Null,
        expected: None,
        remediation: remediation.to_string(),
        retryable: Retryable::Never,
        retry_after_ms: None,
        next_action: None,
        request_id: None,
        trace: Trace { attempts: 0 },
    };
    let line = format!("{}: {}", ctx.err_style.red("error"), printable(remediation));
    ctx.err(&line);
    if ctx.json {
        let doc = serde_json::to_value(&d).unwrap_or(Value::Null);
        let out = json_doc(&doc, ctx.pretty);
        ctx.out(&out);
    }
    exit::AUTH_MISSING
}

fn text<'a>(m: &'a ArgMatches, name: &str) -> Option<&'a str> {
    m.try_get_one::<String>(name)
        .ok()
        .flatten()
        .map(String::as_str)
}

fn flag(m: &ArgMatches, name: &str) -> bool {
    m.try_get_one::<bool>(name)
        .ok()
        .flatten()
        .copied()
        .unwrap_or(false)
}

/// The base URL origin a session is bound to.
fn base_origin(settings: &Settings, servers: &[String]) -> Option<String> {
    settings
        .base_url
        .as_ref()
        .map(|(u, _)| u.as_str())
        .or(servers.first().map(String::as_str))
        .map(session::origin)
}

fn client_parts<'c>(auth: &'c AuthConfig, scheme: &str) -> Option<&'c BTreeMap<String, String>> {
    match auth.get(scheme) {
        Some(Credential::Parts(p)) => Some(p),
        _ => None,
    }
}

fn client_id(auth: &AuthConfig, scheme: &str) -> Option<String> {
    client_parts(auth, scheme)?
        .get("clientId")
        .filter(|v| !v.is_empty())
        .cloned()
}

/// The `authorizationCode` schemes a session command acts on: the one named
/// by `--scheme`, or every one.
fn chosen<'s>(
    schemes: &'s [CodeScheme],
    named: Option<&str>,
) -> Result<Vec<&'s CodeScheme>, String> {
    if schemes.is_empty() {
        return Err(
            "this API declares no OAuth2 authorizationCode scheme, so there is nothing to log in to; use the credentials `auth status` lists".to_string(),
        );
    }
    match named {
        Some(n) => schemes
            .iter()
            .find(|s| s.name == n)
            .map(|s| vec![s])
            .ok_or_else(|| {
                let names: Vec<&str> = schemes.iter().map(|s| s.name.as_str()).collect();
                format!("--scheme {n}: choose one of {}", names.join(", "))
            }),
        None => Ok(schemes.iter().collect()),
    }
}

/// Attach the stored sessions of the effective accounts to a command's
/// client options: each bound scheme authenticates with its session's
/// tokens through a [`SessionStore`]. Problems are warnings; the command
/// then runs with the other credentials it has.
pub(crate) fn attach(
    ctx: &mut Ctx<'_>,
    settings: &Settings,
    account_flag: Option<&str>,
    api: &tungsten_runtime::ApiDescriptor,
    options: &mut ClientOptions,
) -> Result<Option<Arc<SessionStore>>, Fail> {
    let schemes = session::code_schemes(&api.auth);
    if schemes.is_empty() {
        return Ok(None);
    }
    let ss = session::session_settings(ctx.spec, &ctx.env, settings, account_flag, None)
        .map_err(Fail::Usage)?;
    if ss.store.0 == StoreKind::Ephemeral {
        return Ok(None);
    }
    let Some(dir) = session::state_dir(ctx.spec, &ctx.env) else {
        return Ok(None);
    };
    let index = match Index::load(&dir) {
        Ok(i) => i,
        Err(e) => {
            ctx.err_text(&format!("warning: stored sessions are not used: {e}"));
            return Ok(None);
        }
    };
    if index.entries.is_empty() {
        return Ok(None);
    }
    let Some(origin) = base_origin(settings, &api.servers) else {
        return Ok(None);
    };
    let store = Arc::new(SessionStore::new(Some(dir.clone())));
    let mut any = false;
    let named = ss.account.as_ref().map(|(a, _)| a.as_str());
    for scheme in &schemes {
        let Some(client) = client_id(&options.auth, &scheme.name) else {
            continue;
        };
        let account =
            session::effective_account(named, &index, &settings.profile, scheme, &client, &origin);
        let wanted = Partition {
            scheme: scheme.name.clone(),
            account: account.clone(),
            issuer: scheme.token_url.clone(),
            client_id: client,
            origin: origin.clone(),
            scopes: Vec::new(),
        };
        let Some(entry) = index.find(&wanted) else {
            continue;
        };
        let bin = ctx.spec.bin.clone();
        let relogin = format!("`{bin} auth login --account {account}`");
        let vault = match session::vault(entry.store, ctx.spec, Some(&dir)) {
            Ok(Some(v)) => v,
            Ok(None) => continue,
            Err(e) => {
                ctx.err_text(&format!(
                    "warning: the session of account `{account}` ({}) is not used: {e}",
                    scheme.name
                ));
                continue;
            }
        };
        match store.bind(entry.partition.clone(), entry.store, vault, true) {
            Ok(true) => {
                any = true;
                if let Some(Credential::Parts(parts)) = options.auth.get_mut(&scheme.name) {
                    parts.insert("flow".into(), "authorizationCode".into());
                }
            }
            Ok(false) => ctx.err_text(&format!(
                "warning: the {} store holds no tokens for account `{account}` ({}): it may be locked or the session was removed; run {relogin}",
                entry.store.name(),
                scheme.name
            )),
            Err(e) => ctx.err_text(&format!(
                "warning: the session of account `{account}` ({}) cannot be read: {e}; run {relogin}",
                scheme.name
            )),
        }
    }
    if !any {
        return Ok(None);
    }
    options.token_store = Some(Arc::clone(&store) as Arc<dyn tungsten_runtime::TokenStore>);
    Ok(Some(store))
}

/// Tokens expiring within this many milliseconds are refreshed before the
/// call, as the runtime counts them expired (its `EXPIRY_SKEW_MS`).
const REFRESH_SKEW_MS: u64 = 30_000;

/// Refresh the due sessions of `store` before a command's call, one process
/// at a time per session: under the session's refresh lock the token is
/// read again, and refreshed only if no other process already did. This
/// keeps concurrent commands from presenting the same refresh token twice,
/// which providers that rotate refresh tokens treat as reuse. When the lock
/// is not obtained in time the call proceeds and the runtime refreshes as
/// usual; a failed refresh is reported by the call itself.
pub(crate) async fn refresh_due<D: Dispatch>(client: &D, store: &SessionStore) {
    let Some(dir) = store.index_dir().map(std::path::Path::to_path_buf) else {
        return;
    };
    for (scheme, id) in store.due(session::now_ms(), REFRESH_SKEW_MS) {
        let Some(_claim) = LockFile::refresh(&dir, &id, Duration::from_secs(10)).await else {
            continue;
        };
        if store.reload(&scheme).is_err() {
            continue;
        }
        if store
            .due(session::now_ms(), REFRESH_SKEW_MS)
            .iter()
            .any(|(s, _)| *s == scheme)
        {
            let _ = client.core().oauth(&scheme).refresh().await;
        }
    }
}

/// Why login refuses to run here, if it does.
fn noninteractive(ctx: &Ctx<'_>) -> Option<String> {
    let bin = &ctx.spec.bin;
    if ctx
        .env
        .get("CI")
        .is_some_and(|v| !v.is_empty() && v != "0" && v != "false")
    {
        return Some(format!(
            "`{bin} auth login` is interactive and does not run in CI (CI is set); give the job its credentials through the variables `{bin} auth status` lists"
        ));
    }
    if !ctx.stdin_tty && !ctx.stderr_tty {
        return Some(format!(
            "`{bin} auth login` needs a terminal; without one, supply credentials through the variables `{bin} auth status` lists"
        ));
    }
    None
}

/// A loopback redirect: host as written, port (0 for any) and path.
fn loopback(redirect: &str) -> Result<(String, u16, String), String> {
    let bad = || {
        format!(
            "redirect URI `{redirect}`: login needs a loopback http redirect such as http://127.0.0.1:8765/callback (RFC 8252)"
        )
    };
    let rest = redirect.strip_prefix("http://").ok_or_else(bad)?;
    if rest.contains(['?', '#', '@']) {
        return Err(bad());
    }
    let (authority, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    let (host, port) = if let Some(v6) = authority.strip_prefix('[') {
        let (h, after) = v6.split_once(']').ok_or_else(bad)?;
        (format!("[{h}]"), after.strip_prefix(':'))
    } else {
        match authority.split_once(':') {
            Some((h, p)) => (h.to_string(), Some(p)),
            None => (authority.to_string(), None),
        }
    };
    if !matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]") {
        return Err(bad());
    }
    let port = match port {
        Some(p) => p.parse::<u16>().map_err(|_| bad())?,
        None => 0,
    };
    Ok((host, port, path.to_string()))
}

fn open_browser(url: &str) -> bool {
    let (program, args): (&str, Vec<&str>) = if cfg!(target_os = "macos") {
        ("open", vec![url])
    } else if cfg!(windows) {
        ("rundll32", vec!["url.dll,FileProtocolHandler", url])
    } else {
        ("xdg-open", vec![url])
    };
    Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .is_ok()
}

/// The decoded value of query parameter `name` of a URL or request target.
fn query_param(target: &str, name: &str) -> Option<String> {
    let (_, query) = target.split_once('?')?;
    let value = query
        .split('&')
        .find_map(|pair| pair.strip_prefix(name)?.strip_prefix('='))?;
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let escaped = (bytes[i] == b'%')
            .then(|| std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok())
            .flatten()
            .and_then(|hex| u8::from_str_radix(hex, 16).ok());
        match escaped {
            Some(byte) => {
                out.push(byte);
                i += 3;
            }
            None => {
                out.push(if bytes[i] == b'+' { b' ' } else { bytes[i] });
                i += 1;
            }
        }
    }
    Some(String::from_utf8_lossy(&out).into_owned())
}

/// What one connection to the callback listener brought.
enum Arrived {
    /// The callback of this login, still to be answered.
    Callback(String, TcpStream),
    /// An error response that names no login.
    Refusal(String),
    /// Anything else; it was answered.
    Other,
}

/// The request target of a complete `GET` head.
async fn request_target(stream: &mut TcpStream) -> Option<String> {
    let mut head = Vec::new();
    let mut buf = [0u8; 2048];
    while !head.windows(4).any(|w| w == b"\r\n\r\n") {
        let n = stream.read(&mut buf).await.ok().filter(|n| *n > 0)?;
        head.extend_from_slice(&buf[..n]);
        if head.len() > MAX_REQUEST_BYTES {
            return None;
        }
    }
    let line = String::from_utf8_lossy(&head);
    let target = line.lines().next()?.strip_prefix("GET ")?;
    Some(target.split(' ').next()?.to_string())
}

async fn serve_callback(mut stream: TcpStream, path: &str, state: &str) -> Arrived {
    let target = request_target(&mut stream).await;
    let Some(target) = target.filter(|t| t.split('?').next() == Some(path)) else {
        let _ = respond(&mut stream, 404, "Not found.").await;
        return Arrived::Other;
    };
    let given = query_param(&target, "state");
    if given.as_deref() == Some(state) {
        return Arrived::Callback(target, stream);
    }
    let _ = respond(
        &mut stream,
        400,
        "This is not the sign-in the terminal waits for. Open the URL it shows.",
    )
    .await;
    match query_param(&target, "error") {
        Some(error) if given.is_none() => Arrived::Refusal(error),
        _ => Arrived::Other,
    }
}

/// Wait for the request on `path` that carries this login's `state`. Other
/// requests are answered without ending the wait (404, or 400 for a callback
/// of another sign-in), each connection on its own, so none delays the
/// callback. `exchange_code` still checks the state itself. An error response
/// without a state may be the provider's or anyone's: it is reported, and
/// the wait goes on.
async fn accept_callback(
    ctx: &mut Ctx<'_>,
    listener: &TcpListener,
    path: &str,
    state: &str,
) -> (String, TcpStream) {
    let mut connections = JoinSet::new();
    let mut reported = false;
    loop {
        tokio::select! {
            accepted = listener.accept(), if connections.len() < MAX_CONNECTIONS => {
                let Ok((stream, _)) = accepted else {
                    // Out of descriptors, for example: let some close.
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                };
                let (path, state) = (path.to_string(), state.to_string());
                connections.spawn(async move {
                    tokio::time::timeout(REQUEST_TIMEOUT, serve_callback(stream, &path, &state))
                        .await
                        .unwrap_or(Arrived::Other)
                });
            }
            Some(served) = connections.join_next() => match served {
                Ok(Arrived::Callback(target, stream)) => return (target, stream),
                Ok(Arrived::Refusal(error)) if !reported => {
                    reported = true;
                    let error: String = error.chars().take(100).collect();
                    ctx.err_text(&format!(
                        "note: the browser returned the error `{}` without naming this sign-in; still waiting. Press Ctrl-C if you refused it.",
                        printable_line(&error)
                    ));
                }
                _ => {}
            },
        }
    }
}

async fn respond(stream: &mut TcpStream, status: u16, message: &str) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        _ => "Not Found",
    };
    let body = format!("<!doctype html><meta charset=utf-8><title>Sign-in</title><p>{message}</p>");
    let reply = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(reply.as_bytes()).await?;
    stream.shutdown().await
}

/// What `auth login` needs before the browser opens.
struct Prepared {
    scheme: CodeScheme,
    partition: Partition,
    store: StoreKind,
    vault: Arc<dyn session::Vault>,
    dir: std::path::PathBuf,
    auth: AuthConfig,
}

fn prepare(
    ctx: &mut Ctx<'_>,
    settings: &Settings,
    m: &ArgMatches,
    api: &tungsten_runtime::ApiDescriptor,
) -> Result<Prepared, String> {
    let spec = ctx.spec;
    let ss = session::session_settings(
        spec,
        &ctx.env,
        settings,
        text(m, "account"),
        text(m, "store"),
    )?;
    if ss.store.0 == StoreKind::Ephemeral {
        return Err("the ephemeral session store keeps no login; choose `--store keychain` or, explicitly, `--store file`".to_string());
    }
    let schemes = session::code_schemes(&api.auth);
    let picked = chosen(&schemes, text(m, "scheme"))?;
    let scheme = match picked.as_slice() {
        [one] => (*one).clone(),
        _ => {
            let names: Vec<&str> = picked.iter().map(|s| s.name.as_str()).collect();
            return Err(format!(
                "this API has several authorizationCode schemes; choose one with --scheme ({})",
                names.join(", ")
            ));
        }
    };
    let (auth, found, warnings) = config::credentials(
        &spec.env_prefix,
        &spec.credential_env,
        &api.auth,
        &ctx.env,
        settings,
    );
    for w in warnings {
        ctx.err_text(&w);
    }
    let client = client_id(&auth, &scheme.name).ok_or_else(|| {
        let slot = found
            .iter()
            .find(|f| f.slot.scheme == scheme.name && f.slot.part.as_deref() == Some("clientId"));
        match slot {
            Some(f) => format!(
                "login needs the OAuth client id of {}: set {} or the profile key {}",
                scheme.name, f.slot.env, f.slot.profile_key
            ),
            None => format!("login needs the OAuth client id of {}", scheme.name),
        }
    })?;
    let origin = base_origin(settings, &api.servers).ok_or_else(|| {
        "login needs a base URL: pass --base-url or set it in the profile".to_string()
    })?;
    let mut scopes: Vec<String> = match m.get_many::<String>("scope") {
        Some(v) => v.cloned().collect(),
        None => scheme.scopes.clone(),
    };
    scopes.sort();
    scopes.dedup();
    let dir = session::state_dir(spec, &ctx.env).ok_or_else(|| {
        "login needs a home directory for its session index (HOME, XDG_CONFIG_HOME, APPDATA or USERPROFILE)".to_string()
    })?;
    let index = Index::load(&dir)?;
    let account = session::effective_account(
        ss.account.as_ref().map(|(a, _)| a.as_str()),
        &index,
        &settings.profile,
        &scheme,
        &client,
        &origin,
    );
    let vault = session::vault(ss.store.0, spec, Some(&dir))?
        .ok_or_else(|| "the ephemeral session store keeps no login".to_string())?;
    session::probe(vault.as_ref()).map_err(|e| {
        let advice = if ss.store.0 == StoreKind::Keychain {
            "; unlock the keychain (on Linux, run a Secret Service such as GNOME Keyring and install secret-tool) and retry, or choose the owner-only file store explicitly with `--store file` (or session_store = \"file\" in the profile)"
        } else {
            ""
        };
        format!("the {} session store cannot keep a login: {e}{advice}", ss.store.0.name())
    })?;
    Ok(Prepared {
        partition: Partition {
            scheme: scheme.name.clone(),
            account,
            issuer: scheme.token_url.clone(),
            client_id: client,
            origin,
            scopes,
        },
        scheme,
        store: ss.store.0,
        vault,
        dir,
        auth,
    })
}

/// `auth login`.
pub(crate) async fn login<D, F>(
    ctx: &mut Ctx<'_>,
    m: &ArgMatches,
    settings: Settings,
    base: ClientOptions,
    make: &F,
) -> Result<u8, Fail>
where
    D: Dispatch,
    F: Fn(ClientOptions) -> Result<D, ConfigError>,
{
    const OP: &str = "auth login";
    if let Some(why) = noninteractive(ctx) {
        return Ok(auth_fail(ctx, OP, &why));
    }
    let probe = make(base.clone()).map_err(|e| Fail::Usage(e.message))?;
    let api = probe.core().api().clone();
    let prepared = match prepare(ctx, &settings, m, &api) {
        Ok(p) => p,
        Err(e) => return Ok(auth_fail(ctx, OP, &e)),
    };
    let Prepared {
        scheme,
        partition,
        store,
        vault,
        dir,
        mut auth,
    } = prepared;
    let configured =
        session::scheme_setting(ctx.spec, &ctx.env, &settings, &scheme.name, "REDIRECT_URI");
    let (host, port, path) =
        match loopback(configured.as_deref().unwrap_or("http://127.0.0.1/callback")) {
            Ok(r) => r,
            Err(e) => return Ok(auth_fail(ctx, OP, &e)),
        };
    let bind_host = if host == "[::1]" {
        "::1"
    } else {
        host.as_str()
    };
    let listener = match TcpListener::bind((bind_host, port)).await {
        Ok(l) => l,
        Err(e) => {
            return Ok(auth_fail(
                ctx,
                OP,
                &format!("cannot listen on {host}:{port} for the sign-in callback: {e}"),
            ));
        }
    };
    let bound = listener.local_addr().map(|a| a.port()).unwrap_or(port);
    let redirect = format!("http://{host}:{bound}{path}");
    if let Some(Credential::Parts(parts)) = auth.get_mut(&scheme.name) {
        parts.insert("flow".into(), "authorizationCode".into());
        parts.insert("redirectUri".into(), redirect.clone());
    }
    // Without the index: this session is recorded below.
    let sessions = Arc::new(SessionStore::new(None));
    sessions
        .bind(partition.clone(), store, Arc::clone(&vault), false)
        .map_err(Fail::Internal)?;
    let mut options = base;
    options.auth = auth;
    options.token_store = Some(sessions);
    let deadline = options.deadline;
    let client = make(options).map_err(|e| Fail::Usage(e.message))?;
    let flow = client.core().oauth(&scheme.name);
    let Some(binding) = generate_pkce().map(|p| p.verifier) else {
        return Ok(auth_fail(ctx, OP, "the system has no source of randomness"));
    };
    let issuer = session::scheme_setting(ctx.spec, &ctx.env, &settings, &scheme.name, "ISSUER");
    let params = AuthorizationUrlParams {
        session_binding: binding.clone(),
        issuer_defense: Some(match issuer {
            Some(issuer) => IssuerDefense::IssuerResponse { issuer },
            None => IssuerDefense::DistinctRedirect {
                qualification: "loopback redirect owned by this login process".into(),
            },
        }),
        s256_supported: true,
        redirect_uri: Some(redirect.clone()),
        scopes: (!partition.scopes.is_empty()).then(|| partition.scopes.clone()),
        account_context: Some(partition.account.clone()),
        ..AuthorizationUrlParams::default()
    };
    let attempt = match flow.authorization_url(&params) {
        Ok(a) => a,
        Err(e) => return Ok(auth_fail(ctx, OP, &e.diagnostic.remediation)),
    };
    let mut wait = Duration::from_millis(attempt.expires_in_ms);
    if let Some(d) = deadline {
        wait = wait.min(d);
    }
    let bin = ctx.spec.bin.clone();
    ctx.err_text(&format!(
        "Sign in as account `{}` ({}) in the browser:\n\n  {}\n\nWaiting up to {} s for the browser to return to {redirect}; press Ctrl-C to cancel.",
        partition.account,
        scheme.name,
        attempt.url,
        wait.as_secs()
    ));
    if !flag(m, "no-browser") && !open_browser(&attempt.url) {
        ctx.err("The browser could not be opened; open the URL above yourself.");
    }
    let state = query_param(&attempt.url, "state").unwrap_or_default();
    let callback = accept_callback(ctx, &listener, &path, &state);
    let (target, mut stream) = match tokio::time::timeout(wait, callback).await {
        Ok(got) => got,
        Err(_) => {
            let _ = flow.cancel_authorization(&attempt.attempt_handle, &binding);
            return Ok(auth_fail(
                ctx,
                OP,
                &format!(
                    "sign-in did not complete within {} s and was canceled; run `{bin} auth login` again",
                    wait.as_secs()
                ),
            ));
        }
    };
    drop(listener);
    let callback_url = format!("http://{host}:{bound}{target}");
    let exchanged = flow
        .exchange_code(&ExchangeCodeParams {
            attempt_handle: attempt.attempt_handle.clone(),
            callback_url,
            session_binding: binding,
        })
        .await;
    let info = match exchanged {
        Ok(info) => {
            let _ = respond(
                &mut stream,
                200,
                "Signed in. You can close this window and return to the terminal.",
            )
            .await;
            info
        }
        Err(e) => {
            let _ = respond(
                &mut stream,
                400,
                "Sign-in did not complete. Return to the terminal for details.",
            )
            .await;
            return Ok(auth_fail(ctx, OP, &e.diagnostic.remediation));
        }
    };
    let entry = Entry {
        partition: partition.clone(),
        store,
        created_at: session::now_ms(),
        expires_at: info.expires_at,
        refreshable: info.refreshable,
        granted_scope: info.scope.clone(),
    };
    let recorded = Index::update(&dir, LOCK_WAIT, |index| {
        // A logout in another process may have removed the tokens since.
        if vault.read(&partition.id())?.is_none() {
            return Err("its tokens were removed meanwhile, by a logout for example".to_string());
        }
        index.set_active(&settings.profile, &scheme.name, &partition.account);
        Ok(index.upsert(entry))
    });
    match recorded {
        Err(e) => {
            let tokens = match vault.remove(&partition.id()) {
                Ok(()) => format!("so its tokens were discarded: {e}"),
                Err(left) => format!(
                    "{e}; its tokens could not be removed from the {} store either ({left}): remove item {} there, or revoke them at the provider",
                    store.name(),
                    partition.id()
                ),
            };
            return Ok(auth_fail(
                ctx,
                OP,
                &format!("signed in, but the session could not be recorded, {tokens}"),
            ));
        }
        // The same session signed in to another store before: its tokens there
        // are replaced, and stay recorded when they cannot be removed.
        Ok(others) if !others.is_empty() => {
            let kept = match forget(ctx, &dir, others) {
                Ok(done) => done.into_iter().find_map(|(e, r)| r.err().map(|r| (e, r))),
                Err(e) => {
                    ctx.err_text(&format!("warning: {e}"));
                    None
                }
            };
            if let Some((old, e)) = kept {
                ctx.err_text(&format!(
                    "warning: the earlier session of account `{}` is still in the {} store: {e}; remove it with `{bin} auth logout`",
                    old.partition.account,
                    old.store.name()
                ));
            }
        }
        Ok(_) => {}
    }
    if ctx.json {
        let doc = json!({
            "scheme": scheme.name,
            "account": partition.account,
            "origin": partition.origin,
            "store": store.name(),
            "expires_at": info.expires_at,
            "refreshable": info.refreshable,
            "granted_scope": info.scope,
        });
        let out = json_doc(&doc, ctx.pretty);
        ctx.out(&out);
    } else {
        ctx.out_text(&format!(
            "Signed in as account `{}` ({}) for {}; tokens are kept in the {} store.",
            partition.account,
            scheme.name,
            partition.origin,
            store.name()
        ));
    }
    Ok(exit::OK)
}

/// The stored sessions of this run's profile, each with whether a command
/// would use it.
pub(crate) fn listed(
    ctx: &Ctx<'_>,
    settings: &Settings,
    account_flag: Option<&str>,
    api: &tungsten_runtime::ApiDescriptor,
    auth: &AuthConfig,
) -> Result<(Vec<(Entry, bool)>, session::SessionSettings), String> {
    let ss = session::session_settings(ctx.spec, &ctx.env, settings, account_flag, None)?;
    let Some(dir) = session::state_dir(ctx.spec, &ctx.env) else {
        return Ok((Vec::new(), ss));
    };
    let index = Index::load(&dir)?;
    let origin = base_origin(settings, &api.servers);
    let named = ss.account.as_ref().map(|(a, _)| a.as_str());
    let mut selected: Vec<Entry> = Vec::new();
    if ss.store.0 != StoreKind::Ephemeral
        && let Some(origin) = &origin
    {
        for scheme in session::code_schemes(&api.auth) {
            let Some(client) = client_id(auth, &scheme.name) else {
                continue;
            };
            let account = session::effective_account(
                named,
                &index,
                &settings.profile,
                &scheme,
                &client,
                origin,
            );
            let wanted = Partition {
                scheme: scheme.name.clone(),
                account,
                issuer: scheme.token_url.clone(),
                client_id: client,
                origin: origin.clone(),
                scopes: Vec::new(),
            };
            if let Some(e) = index.find(&wanted) {
                selected.push(e.clone());
            }
        }
    }
    let rows = index
        .entries
        .iter()
        .map(|e| (e.clone(), selected.contains(e)))
        .collect();
    Ok((rows, ss))
}

/// `auth status`: the session part of the JSON document.
pub(crate) fn status_json(rows: &[(Entry, bool)], ss: &session::SessionSettings) -> Value {
    let now = session::now_ms();
    json!({
        "account": ss.account.as_ref().map(|(a, s)| json!({ "value": a, "source": s.name() })),
        "session_store": { "value": ss.store.0.name(), "source": ss.store.1.name() },
        "sessions": rows.iter().map(|(e, sel)| e.status_json(*sel, now)).collect::<Vec<_>>(),
    })
}

/// `auth status`: the session lines of the human output.
pub(crate) fn status_lines(rows: &[(Entry, bool)], ss: &session::SessionSettings) -> Vec<String> {
    let now = session::now_ms();
    let mut lines = vec![format!(
        "session store {} ({})",
        ss.store.0.name(),
        ss.store.1.name()
    )];
    if let Some((a, s)) = &ss.account {
        lines.push(format!("account    {a} ({})", s.name()));
    }
    for (e, selected) in rows {
        let p = &e.partition;
        let expiry = match e.expires_at {
            Some(t) if t <= now => "expired".to_string(),
            Some(t) => format!("expires in {} min", (t - now) / 60_000),
            None => "no expiry given".to_string(),
        };
        let refresh = if e.refreshable { ", refreshable" } else { "" };
        let mark = if *selected { " (selected)" } else { "" };
        lines.push(format!(
            "session    {} account {}{mark}: {} store, {}, {expiry}{refresh}",
            p.scheme,
            p.account,
            e.store.name(),
            p.origin
        ));
    }
    lines
}

/// `auth switch <ACCOUNT>`: select a stored account for this profile.
pub(crate) async fn switch<D, F>(
    ctx: &mut Ctx<'_>,
    m: &ArgMatches,
    settings: Settings,
    base: ClientOptions,
    make: &F,
) -> Result<u8, Fail>
where
    D: Dispatch,
    F: Fn(ClientOptions) -> Result<D, ConfigError>,
{
    const OP: &str = "auth switch";
    let account = text(m, "account-name")
        .unwrap_or(DEFAULT_ACCOUNT)
        .to_string();
    session::check_account(&account).map_err(Fail::Usage)?;
    let probe = make(base).map_err(|e| Fail::Usage(e.message))?;
    let api = probe.core().api().clone();
    let schemes = session::code_schemes(&api.auth);
    let picked = chosen(&schemes, text(m, "scheme")).map_err(Fail::Usage)?;
    let Some(dir) = session::state_dir(ctx.spec, &ctx.env) else {
        return Ok(auth_fail(
            ctx,
            OP,
            "there is no home directory, so no session is stored",
        ));
    };
    let origin = base_origin(&settings, &api.servers);
    let switched = Index::update(&dir, LOCK_WAIT, |index| {
        let mut switched = Vec::new();
        for scheme in picked {
            let has = index.entries.iter().any(|e| {
                e.partition.scheme == scheme.name
                    && e.partition.account == account
                    && Some(&e.partition.origin) == origin.as_ref()
            });
            if has {
                index.set_active(&settings.profile, &scheme.name, &account);
                switched.push(scheme.name.clone());
            }
        }
        Ok(switched)
    })
    .map_err(Fail::Usage)?;
    if switched.is_empty() {
        let bin = ctx.spec.bin.clone();
        return Ok(auth_fail(
            ctx,
            OP,
            &format!(
                "no session of account `{account}` is stored for {}; run `{bin} auth login --account {account}` first",
                origin.as_deref().unwrap_or("this base URL")
            ),
        ));
    }
    if ctx.json {
        let doc = json!({ "profile": settings.profile, "account": account, "schemes": switched });
        let out = json_doc(&doc, ctx.pretty);
        ctx.out(&out);
    } else {
        ctx.out_text(&format!(
            "Profile `{}` now uses account `{account}` for {}.",
            settings.profile,
            switched.join(", ")
        ));
    }
    Ok(exit::OK)
}

/// An entry and whether its tokens were removed.
type Forgotten = (Entry, Result<(), String>);

/// Remove the tokens of `targets` from their stores, then their index
/// entries. An entry whose tokens could not be removed stays recorded, so a
/// later logout still finds them.
fn forget(
    ctx: &Ctx<'_>,
    dir: &std::path::Path,
    targets: Vec<Entry>,
) -> Result<Vec<Forgotten>, String> {
    let vault = |e: &Entry| session::vault(e.store, ctx.spec, Some(dir));
    // Not under the index lock: a keychain may ask the user first.
    let mut done: Vec<Forgotten> = targets
        .into_iter()
        .map(|e| {
            let removed = vault(&e).and_then(|v| v.map_or(Ok(()), |v| v.remove(&e.partition.id())));
            (e, removed)
        })
        .collect();
    Index::update(dir, LOCK_WAIT, |index| {
        for (entry, _) in done.iter().filter(|(_, r)| r.is_ok()) {
            index.forget(entry);
        }
        Ok(())
    })?;
    // A refresh in another process may have written tokens between the two
    // steps above. One that writes later finds no entry and takes its tokens
    // back itself.
    Index::update(dir, LOCK_WAIT, |index| {
        for (entry, result) in done.iter_mut().filter(|(_, r)| r.is_ok()) {
            if index.names(entry) {
                continue;
            }
            let id = entry.partition.id();
            let again = vault(entry).and_then(|v| match v {
                Some(v) if v.read(&id)?.is_some() => v.remove(&id),
                _ => Ok(()),
            });
            if again.is_err() {
                index.upsert(entry.clone());
                *result = again;
            }
        }
        Ok(())
    })?;
    Ok(done)
}

/// `auth logout`: remove the selected account's stored sessions (or every
/// stored session with `--all`). Tokens are not revoked at the provider.
pub(crate) async fn logout<D, F>(
    ctx: &mut Ctx<'_>,
    m: &ArgMatches,
    settings: Settings,
    base: ClientOptions,
    make: &F,
) -> Result<u8, Fail>
where
    D: Dispatch,
    F: Fn(ClientOptions) -> Result<D, ConfigError>,
{
    const OP: &str = "auth logout";
    let probe = make(base).map_err(|e| Fail::Usage(e.message))?;
    let api = probe.core().api().clone();
    let ss = session::session_settings(ctx.spec, &ctx.env, &settings, text(m, "account"), None)
        .map_err(Fail::Usage)?;
    let Some(dir) = session::state_dir(ctx.spec, &ctx.env) else {
        return Ok(auth_fail(
            ctx,
            OP,
            "there is no home directory, so no session is stored",
        ));
    };
    let index = Index::load(&dir).map_err(Fail::Usage)?;
    let origin = base_origin(&settings, &api.servers);
    let all = flag(m, "all");
    let targets: Vec<Entry> = if all {
        index.entries.clone()
    } else {
        let schemes = session::code_schemes(&api.auth);
        let picked = chosen(&schemes, text(m, "scheme")).map_err(Fail::Usage)?;
        let named = ss.account.as_ref().map(|(a, _)| a.as_str());
        let mut out = Vec::new();
        for scheme in picked {
            let account = named
                .map(str::to_string)
                .or_else(|| {
                    index
                        .active_account(&settings.profile, &scheme.name)
                        .map(str::to_string)
                })
                .unwrap_or_else(|| {
                    let mut accounts: Vec<&str> = index
                        .entries
                        .iter()
                        .filter(|e| {
                            e.partition.scheme == scheme.name
                                && Some(&e.partition.origin) == origin.as_ref()
                        })
                        .map(|e| e.partition.account.as_str())
                        .collect();
                    // One account can have several entries (another store, other scopes).
                    accounts.sort_unstable();
                    accounts.dedup();
                    match accounts.as_slice() {
                        [only] => (*only).to_string(),
                        _ => DEFAULT_ACCOUNT.to_string(),
                    }
                });
            out.extend(
                index
                    .entries
                    .iter()
                    .filter(|e| {
                        e.partition.scheme == scheme.name
                            && e.partition.account == account
                            && Some(&e.partition.origin) == origin.as_ref()
                    })
                    .cloned(),
            );
        }
        out
    };
    let mut removed = Vec::new();
    let mut failed = Vec::new();
    for (entry, result) in forget(ctx, &dir, targets).map_err(Fail::Usage)? {
        let p = &entry.partition;
        let row = json!({
            "scheme": p.scheme,
            "account": p.account,
            "origin": p.origin,
            "store": entry.store.name(),
        });
        match result {
            Ok(()) => removed.push(row),
            Err(e) => failed.push((row, e)),
        }
    }
    // Tokens without an entry, from a login that was interrupted. Only the
    // file store can be searched for them.
    let (swept, unswept) = if all {
        Index::update(&dir, LOCK_WAIT, |index| Ok(session::sweep(&dir, index)))
            .map_err(Fail::Usage)?
    } else {
        (0, Vec::new())
    };
    let revocation = "not_performed";
    if ctx.json {
        let doc = json!({
            "removed": removed,
            "failed": failed.iter().map(|(r, e)| {
                let mut r = r.clone();
                if let Value::Object(map) = &mut r {
                    map.insert("error".into(), json!(e));
                }
                r
            }).collect::<Vec<_>>(),
            "unrecorded_files": { "removed": swept, "failed": unswept },
            "remote_revocation": revocation,
        });
        let out = json_doc(&doc, ctx.pretty);
        ctx.out(&out);
    } else {
        for r in &removed {
            ctx.out_text(&format!(
                "Logged out account `{}` ({}) for {}; its tokens were removed from the {} store.",
                r["account"].as_str().unwrap_or(""),
                r["scheme"].as_str().unwrap_or(""),
                r["origin"].as_str().unwrap_or(""),
                r["store"].as_str().unwrap_or("")
            ));
        }
        if swept > 0 {
            ctx.out_text(&format!(
                "Removed {swept} stored session files that the index did not name."
            ));
        }
        if removed.is_empty() && failed.is_empty() && swept == 0 && unswept.is_empty() {
            ctx.out("No stored session matched; nothing was removed.");
        }
        if !removed.is_empty() || swept > 0 {
            ctx.err("note: the tokens were not revoked at the provider (the API declares no revocation endpoint); revoke them there if they may have been exposed.");
        }
    }
    if failed.is_empty() && unswept.is_empty() {
        return Ok(exit::OK);
    }
    if ctx.json {
        // The document above already reports the failures.
        return Ok(exit::AUTH_MISSING);
    }
    if !unswept.is_empty() {
        ctx.err_text(&format!(
            "session files that the index does not name could not be removed: {}; delete them",
            unswept.join("; ")
        ));
    }
    if failed.is_empty() {
        return Ok(exit::AUTH_MISSING);
    }
    let detail: Vec<String> = failed
        .iter()
        .map(|(r, e)| {
            format!(
                "account `{}` ({}): {e}",
                r["account"].as_str().unwrap_or(""),
                r["scheme"].as_str().unwrap_or("")
            )
        })
        .collect();
    Ok(auth_fail(
        ctx,
        OP,
        &format!(
            "some sessions could not be removed and are still recorded: {}; unlock the store and run logout again",
            detail.join("; ")
        ),
    ))
}
