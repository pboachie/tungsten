// SPDX-License-Identifier: Apache-2.0
//! Login sessions of `authorizationCode` schemes: where their tokens live,
//! which account a command uses, and the index of what is stored.
//!
//! A session is keyed by its partition: scheme, account, token endpoint
//! (the issuer), client id, the origin of the base URL and the requested
//! scopes. A change of any of them selects a different session, so one
//! identity's tokens are never sent for another account, client or
//! deployment.
//!
//! Identity and provenance (the partition, the store, creation time,
//! expiry and whether a refresh token exists) are kept in a non-secret
//! index, `sessions.json` next to the default config file. Token values are
//! kept only by the selected store:
//!
//! - `keychain` (the default): the macOS login keychain through
//!   `/usr/bin/security`, or the Secret Service (GNOME Keyring, KWallet)
//!   through `secret-tool` on Linux and the BSDs, or the Windows Credential
//!   Locker through Windows PowerShell. Other platforms have no keychain
//!   adapter; the store is reported as unavailable.
//! - `file`: one file per session, created with mode 0600, under
//!   `sessions/` next to the index. Only used when chosen explicitly
//!   (`--store file`, `<PREFIX>_SESSION_STORE=file` or the profile key
//!   `session_store = "file"`); an unavailable or locked keychain never falls
//!   back to it.
//! - `ephemeral`: nothing is read or written; commands use only the
//!   credentials of the environment and profile.

use std::collections::BTreeMap;
use std::fmt;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use tungsten_runtime::internals::sha256_hex;
use tungsten_runtime::{AuthSchemeDescriptor, StoredToken, TokenStore, generate_pkce};

use crate::config::{self, Settings, Source};
use crate::spec::CliSpec;

/// The account used when none is named.
pub(crate) const DEFAULT_ACCOUNT: &str = "default";

/// Where session tokens are kept.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StoreKind {
    Keychain,
    File,
    Ephemeral,
}

impl StoreKind {
    pub(crate) fn parse(text: &str, from: &str) -> Result<StoreKind, String> {
        match text {
            "keychain" => Ok(StoreKind::Keychain),
            "file" => Ok(StoreKind::File),
            "ephemeral" => Ok(StoreKind::Ephemeral),
            _ => Err(format!(
                "{from}: the session store must be `keychain`, `file` or `ephemeral`"
            )),
        }
    }

    pub(crate) fn name(self) -> &'static str {
        match self {
            StoreKind::Keychain => "keychain",
            StoreKind::File => "file",
            StoreKind::Ephemeral => "ephemeral",
        }
    }
}

/// What identifies one stored session. Nothing in it is secret.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Partition {
    pub scheme: String,
    pub account: String,
    /// The token endpoint of the scheme's `authorizationCode` flow.
    pub issuer: String,
    pub client_id: String,
    /// `scheme://host[:port]` of the base URL.
    pub origin: String,
    /// Requested scopes, sorted.
    pub scopes: Vec<String>,
}

impl Partition {
    /// The storage key: a digest of every member.
    pub(crate) fn id(&self) -> String {
        let doc = json!([
            self.scheme,
            self.account,
            self.issuer,
            self.client_id,
            self.origin,
            self.scopes
        ]);
        let hex = sha256_hex(doc.to_string().as_bytes());
        hex[..32].to_string()
    }

    /// Same session apart from the requested scopes.
    fn same_principal(&self, other: &Partition) -> bool {
        self.scheme == other.scheme
            && self.account == other.account
            && self.issuer == other.issuer
            && self.client_id == other.client_id
            && self.origin == other.origin
    }
}

/// `scheme://host[:port]` of `url`, lower-cased; the URL itself when it does
/// not parse.
pub(crate) fn origin(url: &str) -> String {
    let lower = url.trim().to_ascii_lowercase();
    let Some((scheme, rest)) = lower.split_once("://") else {
        return lower;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let authority = authority.rsplit('@').next().unwrap_or("");
    let default_port = match scheme {
        "https" => Some(":443"),
        "http" => Some(":80"),
        _ => None,
    };
    let host = match default_port {
        Some(p) if authority.ends_with(p) => &authority[..authority.len() - p.len()],
        _ => authority,
    };
    format!("{scheme}://{host}")
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// One entry of the index.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Entry {
    pub partition: Partition,
    pub store: StoreKind,
    pub created_at: u64,
    pub expires_at: Option<u64>,
    pub refreshable: bool,
    /// Granted scopes as the token endpoint reported them.
    pub granted_scope: Option<String>,
}

impl Entry {
    /// Whether both name the same item of the same store.
    fn same_item(&self, other: &Entry) -> bool {
        self.partition == other.partition && self.store == other.store
    }

    fn to_json(&self) -> Value {
        let p = &self.partition;
        json!({
            "id": p.id(),
            "scheme": p.scheme,
            "account": p.account,
            "issuer": p.issuer,
            "client_id": p.client_id,
            "origin": p.origin,
            "scopes": p.scopes,
            "store": self.store.name(),
            "created_at": self.created_at,
            "expires_at": self.expires_at,
            "refreshable": self.refreshable,
            "granted_scope": self.granted_scope,
        })
    }

    fn from_json(v: &Value) -> Option<Entry> {
        let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
        Some(Entry {
            partition: Partition {
                scheme: s("scheme")?,
                account: s("account")?,
                issuer: s("issuer")?,
                client_id: s("client_id")?,
                origin: s("origin")?,
                scopes: v
                    .get("scopes")?
                    .as_array()?
                    .iter()
                    .filter_map(|x| x.as_str().map(str::to_string))
                    .collect(),
            },
            store: StoreKind::parse(v.get("store")?.as_str()?, "index").ok()?,
            created_at: v.get("created_at").and_then(Value::as_u64).unwrap_or(0),
            expires_at: v.get("expires_at").and_then(Value::as_u64),
            refreshable: v
                .get("refreshable")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            granted_scope: s("granted_scope"),
        })
    }

    /// The non-secret status of the entry.
    pub(crate) fn status_json(&self, selected: bool, now: u64) -> Value {
        let mut v = self.to_json();
        if let Value::Object(map) = &mut v {
            map.insert("selected".into(), json!(selected));
            map.insert(
                "expired".into(),
                json!(self.expires_at.is_some_and(|e| e <= now)),
            );
        }
        v
    }
}

/// The non-secret index of stored sessions and the account each profile
/// selected per scheme.
#[derive(Debug, Default, Clone, PartialEq)]
pub(crate) struct Index {
    pub entries: Vec<Entry>,
    /// `<profile>\n<scheme>` to account.
    pub active: BTreeMap<String, String>,
}

fn active_key(profile: &str, scheme: &str) -> String {
    format!("{profile}\n{scheme}")
}

impl Index {
    pub(crate) fn load(dir: &Path) -> Result<Index, String> {
        let path = dir.join("sessions.json");
        let text = match std::fs::read_to_string(&path) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Index::default()),
            Err(e) => return Err(format!("session index {}: {e}", path.display())),
        };
        let doc: Value = serde_json::from_str(&text)
            .map_err(|e| format!("session index {}: {e}", path.display()))?;
        let entries = doc
            .get("sessions")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Entry::from_json).collect())
            .unwrap_or_default();
        let mut active = BTreeMap::new();
        if let Some(list) = doc.get("active").and_then(Value::as_array) {
            for a in list {
                let s = |k: &str| a.get(k).and_then(Value::as_str);
                if let (Some(p), Some(sc), Some(acc)) = (s("profile"), s("scheme"), s("account")) {
                    active.insert(active_key(p, sc), acc.to_string());
                }
            }
        }
        Ok(Index { entries, active })
    }

    /// Apply one command's change to the current index: the index is read,
    /// changed and written under an exclusive lock, so a change another
    /// process made meanwhile is kept. Nothing that waits for a person may
    /// happen in `change`. An error from `change` writes nothing.
    pub(crate) fn update<T>(
        dir: &Path,
        wait: Duration,
        change: impl FnOnce(&mut Index) -> Result<T, String>,
    ) -> Result<T, String> {
        let lock = LockFile::index(dir, wait)?;
        let before = Index::load(dir)?;
        let mut index = before.clone();
        let out = change(&mut index)?;
        if index != before {
            if !lock.owned() {
                return Err(format!(
                    "the lock {} was taken over by another command; try again",
                    lock.path.display()
                ));
            }
            index.save(dir)?;
        }
        Ok(out)
    }

    fn save(&self, dir: &Path) -> Result<(), String> {
        let active: Vec<Value> = self
            .active
            .iter()
            .filter_map(|(k, acc)| {
                let (p, sc) = k.split_once('\n')?;
                Some(json!({ "profile": p, "scheme": sc, "account": acc }))
            })
            .collect();
        let doc = json!({
            "version": 1,
            "sessions": self.entries.iter().map(Entry::to_json).collect::<Vec<_>>(),
            "active": active,
        });
        let text = serde_json::to_string_pretty(&doc).unwrap_or_default();
        write_private(&dir.join("sessions.json"), text.as_bytes())
            .map_err(|e| format!("session index in {}: {e}", dir.display()))
    }

    pub(crate) fn active_account(&self, profile: &str, scheme: &str) -> Option<&str> {
        self.active
            .get(&active_key(profile, scheme))
            .map(String::as_str)
    }

    pub(crate) fn set_active(&mut self, profile: &str, scheme: &str, account: &str) {
        self.active
            .insert(active_key(profile, scheme), account.to_string());
    }

    pub(crate) fn clear_active(&mut self, scheme: &str, account: &str) {
        self.active
            .retain(|k, a| !(k.ends_with(&format!("\n{scheme}")) && a == account));
    }

    /// The stored session of `partition`: the exact one, or one of the same
    /// principal whose requested scopes include every scope asked for.
    pub(crate) fn find(&self, partition: &Partition) -> Option<&Entry> {
        self.entries
            .iter()
            .find(|e| e.partition == *partition)
            .or_else(|| {
                self.entries.iter().find(|e| {
                    e.partition.same_principal(partition)
                        && partition
                            .scopes
                            .iter()
                            .all(|s| e.partition.scopes.contains(s))
                })
            })
    }

    /// Record `entry` in place of its previous login. Entries of the same
    /// session in another store stay, after it, and are returned: their
    /// tokens are still there.
    pub(crate) fn upsert(&mut self, entry: Entry) -> Vec<Entry> {
        self.entries.retain(|e| !e.same_item(&entry));
        let others: Vec<Entry> = self
            .entries
            .iter()
            .filter(|e| e.partition == entry.partition)
            .cloned()
            .collect();
        let at = self
            .entries
            .iter()
            .position(|e| e.partition == entry.partition)
            .unwrap_or(self.entries.len());
        self.entries.insert(at, entry);
        others
    }

    /// Whether tokens stored where `entry`'s are have an entry.
    pub(crate) fn names(&self, entry: &Entry) -> bool {
        self.entries.iter().any(|e| e.same_item(entry))
    }

    /// Drop `entry`, unless a later login replaced it.
    pub(crate) fn forget(&mut self, entry: &Entry) {
        self.entries
            .retain(|e| !(e.same_item(entry) && e.created_at == entry.created_at));
        let p = &entry.partition;
        if !self.entries.iter().any(|e| e.partition == *p) {
            self.clear_active(&p.scheme, &p.account);
        }
    }
}

/// A random name part.
fn random_suffix() -> Option<String> {
    generate_pkce().map(|p| sha256_hex(p.verifier.as_bytes())[..16].to_string())
}

/// Write `bytes` to `path` readable by the owner only, through a temporary
/// file renamed into place.
pub(crate) fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        create_private_dir(dir)?;
    }
    // A name nobody can predict, created exclusively: never a file or link
    // that is already there.
    let suffix = random_suffix().ok_or_else(|| std::io::Error::other("no source of randomness"))?;
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".{suffix}.tmp"));
    let tmp = path.with_file_name(name);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&tmp)?;
    let result = (|| {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        }
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

fn create_private_dir(dir: &Path) -> std::io::Result<()> {
    if dir.is_dir() {
        return Ok(());
    }
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)
}

/// The directory of the index and the file store: the directory of the
/// default config file, whatever `--config` names, so sessions belong to
/// the user rather than to a project file.
pub(crate) fn state_dir(spec: &CliSpec, env: &BTreeMap<String, String>) -> Option<PathBuf> {
    config::default_config_path(spec, env).and_then(|p| p.parent().map(Path::to_path_buf))
}

/// Keeps the secret of a session.
pub(crate) trait Vault: Send + Sync + fmt::Debug {
    fn read(&self, id: &str) -> Result<Option<String>, String>;
    fn write(&self, id: &str, secret: &str) -> Result<(), String>;
    fn remove(&self, id: &str) -> Result<(), String>;
}

/// The vault of `kind`; `None` for the ephemeral store.
pub(crate) fn vault(
    kind: StoreKind,
    spec: &CliSpec,
    dir: Option<&Path>,
) -> Result<Option<Arc<dyn Vault>>, String> {
    match kind {
        StoreKind::Ephemeral => Ok(None),
        StoreKind::Keychain => Ok(Some(Arc::new(Keychain::new(spec)?))),
        StoreKind::File => {
            let dir = dir.ok_or_else(|| {
                "the file session store needs a home directory (HOME, XDG_CONFIG_HOME, APPDATA or USERPROFILE)".to_string()
            })?;
            Ok(Some(Arc::new(FileVault {
                dir: dir.join("sessions"),
            })))
        }
    }
}

/// Remove the session files of the file store that `index` does not name (a
/// login interrupted before it was recorded, or temporary files of a crash);
/// other files are left alone. Returns how many were removed and the
/// failures. Call it with the index locked.
pub(crate) fn sweep(dir: &Path, index: &Index) -> (usize, Vec<String>) {
    let mut removed = 0;
    let mut failed = Vec::new();
    let sessions = dir.join("sessions");
    let entries = match std::fs::read_dir(&sessions) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return (0, failed),
        Err(e) => return (0, vec![format!("{}: {e}", sessions.display())]),
    };
    let named: Vec<String> = index
        .entries
        .iter()
        .filter(|e| e.store == StoreKind::File)
        .map(|e| format!("{}.json", e.partition.id()))
        .collect();
    for entry in entries {
        let path = match entry {
            Ok(entry) => entry.path(),
            Err(e) => {
                failed.push(format!("{}: {e}", sessions.display()));
                continue;
            }
        };
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let session = name.split_once('.').is_some_and(|(id, rest)| {
            id.len() == 32
                && id.bytes().all(|b| b.is_ascii_hexdigit())
                && (rest.starts_with("json") || rest.starts_with("tmp"))
        });
        if !session || named.contains(&name) {
            continue;
        }
        match std::fs::remove_file(&path) {
            Ok(()) => removed += 1,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => failed.push(format!("session file {}: {e}", path.display())),
        }
    }
    (removed, failed)
}

#[derive(Debug)]
struct FileVault {
    dir: PathBuf,
}

impl Vault for FileVault {
    fn read(&self, id: &str) -> Result<Option<String>, String> {
        let path = self.dir.join(format!("{id}.json"));
        match std::fs::read_to_string(&path) {
            Ok(t) => Ok(Some(t)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("session file {}: {e}", path.display())),
        }
    }

    fn write(&self, id: &str, secret: &str) -> Result<(), String> {
        let path = self.dir.join(format!("{id}.json"));
        write_private(&path, secret.as_bytes())
            .map_err(|e| format!("session file {}: {e}", path.display()))
    }

    fn remove(&self, id: &str) -> Result<(), String> {
        let path = self.dir.join(format!("{id}.json"));
        match std::fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("session file {}: {e}", path.display())),
        }
    }
}

/// The platform keychain, driven through its command-line tool. Secrets go
/// through standard input, never the command line.
#[derive(Debug)]
struct Keychain {
    service: String,
    tool: KeychainTool,
}

#[derive(Debug, Clone, Copy)]
enum KeychainTool {
    /// macOS `security`.
    Security,
    /// libsecret `secret-tool`.
    SecretTool,
    /// The Windows Credential Locker (`PasswordVault`) through Windows
    /// PowerShell.
    CredentialLocker,
}

const UNAVAILABLE: &str = "no keychain is available";
const REFUSED: &str = "the keychain refused the session: it is locked, access was denied or no keychain service is running";

/// How a keychain tool ended: its exit status and standard output.
struct Ran {
    code: Option<i32>,
    out: Vec<u8>,
}

impl Ran {
    fn ok(&self) -> bool {
        self.code == Some(0)
    }
}

/// What a delete tool said.
enum Deleted {
    /// The item is gone, or there was none.
    Gone,
    /// It failed, for a missing item and for a refusal alike.
    Unclear,
    /// The keychain refused.
    Refused,
}

impl Keychain {
    fn new(spec: &CliSpec) -> Result<Keychain, String> {
        let tool = if cfg!(target_os = "macos") {
            KeychainTool::Security
        } else if cfg!(any(
            target_os = "linux",
            target_os = "freebsd",
            target_os = "openbsd",
            target_os = "netbsd",
            target_os = "dragonfly"
        )) {
            KeychainTool::SecretTool
        } else if cfg!(windows) {
            KeychainTool::CredentialLocker
        } else {
            return Err(format!(
                "{UNAVAILABLE}: this platform has no supported keychain adapter"
            ));
        };
        Ok(Keychain {
            service: format!("{}-cli-session", spec.config_dir),
            tool,
        })
    }

    fn program(&self) -> &'static str {
        match self.tool {
            KeychainTool::Security => "/usr/bin/security",
            KeychainTool::SecretTool => "secret-tool",
            KeychainTool::CredentialLocker => "powershell.exe",
        }
    }

    /// Run a Windows PowerShell script against the Credential Locker. The
    /// script is fixed text naming the service and item; a secret is read
    /// from standard input.
    fn locker(&self, body: &str, input: Option<&[u8]>) -> Result<Ran, String> {
        let script = format!(
            "$ErrorActionPreference='Stop';\
             [void][Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime];\
             $v=New-Object Windows.Security.Credentials.PasswordVault;{body}"
        );
        self.run(
            &[
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                &script,
            ],
            input,
        )
    }

    fn run(&self, args: &[&str], input: Option<&[u8]>) -> Result<Ran, String> {
        let mut child = Command::new(self.program())
            .args(args)
            .stdin(if input.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("{UNAVAILABLE}: cannot run {}: {e}", self.program()))?;
        if let (Some(bytes), Some(mut stdin)) = (input, child.stdin.take()) {
            stdin
                .write_all(bytes)
                .map_err(|e| format!("{UNAVAILABLE}: {}: {e}", self.program()))?;
        }
        let out = child
            .wait_with_output()
            .map_err(|e| format!("{UNAVAILABLE}: {}: {e}", self.program()))?;
        Ok(Ran {
            code: out.status.code(),
            out: out.stdout,
        })
    }

    /// Run the delete tool.
    fn delete(&self, id: &str) -> Result<Deleted, String> {
        /// `errSecItemNotFound` as `security` exits with it.
        const SECURITY_NOT_FOUND: i32 = 44;
        /// The locker script's exit status for a missing item.
        const LOCKER_NOT_FOUND: i32 = 3;
        let (ran, not_found, otherwise) = match self.tool {
            KeychainTool::Security => (
                self.run(
                    &["delete-generic-password", "-s", &self.service, "-a", id],
                    None,
                )?,
                Some(SECURITY_NOT_FOUND),
                Deleted::Refused,
            ),
            KeychainTool::SecretTool => (
                self.run(&["clear", "service", &self.service, "account", id], None)?,
                None,
                Deleted::Unclear,
            ),
            // 0x80070490 is ERROR_NOT_FOUND.
            KeychainTool::CredentialLocker => (
                self.locker(
                    &format!(
                        "try{{$c=$v.Retrieve('{}','{}')}}catch{{\
                         $e=$_.Exception;while($e){{if(('{{0:X8}}' -f $e.HResult) -eq '80070490'){{exit 3}};$e=$e.InnerException}};\
                         exit 4}};$v.Remove($c)",
                        ps_quote(&self.service),
                        ps_quote(id)
                    ),
                    None,
                )?,
                Some(LOCKER_NOT_FOUND),
                Deleted::Unclear,
            ),
        };
        Ok(
            if ran.ok() || (ran.code.is_some() && ran.code == not_found) {
                Deleted::Gone
            } else {
                otherwise
            },
        )
    }

    /// Whether the keychain is open to this process: a throwaway item can be
    /// written and read back.
    fn verify_access(&self) -> Result<(), String> {
        let id = probe_id();
        self.write(&id, "probe")?;
        let _ = self.delete(&id);
        Ok(())
    }
}

/// A PowerShell single-quoted string body.
fn ps_quote(text: &str) -> String {
    text.replace('\'', "''")
}

/// Secrets travel hex-encoded so no keychain tool has to quote them.
fn hex(text: &str) -> String {
    text.bytes().map(|b| format!("{b:02x}")).collect()
}

fn unhex(text: &str) -> Option<String> {
    let text = text.trim();
    if !text.len().is_multiple_of(2) {
        return None;
    }
    let bytes: Option<Vec<u8>> = (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(text.get(i..i + 2)?, 16).ok())
        .collect();
    String::from_utf8(bytes?).ok()
}

impl Vault for Keychain {
    fn read(&self, id: &str) -> Result<Option<String>, String> {
        let ran = match self.tool {
            KeychainTool::Security => self.run(
                &["find-generic-password", "-s", &self.service, "-a", id, "-w"],
                None,
            )?,
            KeychainTool::SecretTool => {
                self.run(&["lookup", "service", &self.service, "account", id], None)?
            }
            KeychainTool::CredentialLocker => self.locker(
                &format!(
                    "try{{$c=$v.Retrieve('{}','{}')}}catch{{exit 3}};$c.RetrievePassword();[Console]::Out.Write($c.Password)",
                    ps_quote(&self.service),
                    ps_quote(id)
                ),
                None,
            )?,
        };
        let text = String::from_utf8_lossy(&ran.out);
        if !ran.ok() || text.trim().is_empty() {
            // Both tools fail the same way for a missing item and a locked
            // or denied keychain; a later write tells them apart.
            return Ok(None);
        }
        let decoded = match self.tool {
            // The Credential Locker keeps the text as given: its secret size
            // limit is small, so it is not hex-encoded.
            KeychainTool::CredentialLocker => Some(text.trim().to_string()),
            _ => unhex(&text),
        };
        decoded
            .map(Some)
            .ok_or_else(|| "the keychain item of this session is not readable".to_string())
    }

    fn write(&self, id: &str, secret: &str) -> Result<(), String> {
        let encoded = hex(secret);
        let ok = match self.tool {
            KeychainTool::Security => {
                // `security -i` reads the command from standard input, which
                // keeps the secret out of the process list.
                let line = format!(
                    "add-generic-password -U -s \"{}\" -a \"{id}\" -l \"{}\" -w \"{encoded}\"\n",
                    self.service, self.service
                );
                self.run(&["-i"], Some(line.as_bytes()))?.ok()
            }
            KeychainTool::SecretTool => {
                let label = format!("{} session", self.service);
                self.run(
                    &[
                        "store",
                        "--label",
                        &label,
                        "service",
                        &self.service,
                        "account",
                        id,
                    ],
                    Some(encoded.as_bytes()),
                )?
                .ok()
            }
            KeychainTool::CredentialLocker => {
                let (service, item) = (ps_quote(&self.service), ps_quote(id));
                let body = format!(
                    "$p=[Console]::In.ReadLine();\
                     try{{$v.Remove($v.Retrieve('{service}','{item}'))}}catch{{}};\
                     $v.Add((New-Object Windows.Security.Credentials.PasswordCredential('{service}','{item}',$p)))"
                );
                let line = format!("{secret}\n");
                self.locker(&body, Some(line.as_bytes()))?.ok()
            }
        };
        // Read it back: interactive `security` reports success even when an
        // item was not written, and a locked collection can refuse quietly.
        if ok && self.read(id)?.as_deref() == Some(secret) {
            return Ok(());
        }
        if ok {
            // Do not leave behind an item that cannot be read.
            let _ = self.delete(id);
        }
        Err(REFUSED.to_string())
    }

    fn remove(&self, id: &str) -> Result<(), String> {
        match self.delete(id)? {
            Deleted::Gone => {}
            Deleted::Refused => return Err(REFUSED.to_string()),
            // A missing item and a locked keychain fail alike, and a read
            // could not tell them apart either.
            Deleted::Unclear => self.verify_access()?,
        }
        match self.read(id)? {
            None => Ok(()),
            Some(_) => Err("the keychain did not remove the session".to_string()),
        }
    }
}

fn probe_id() -> String {
    format!("probe-{}", std::process::id())
}

/// Write, read back and remove a throwaway item, so a login fails before
/// the browser opens when the store cannot keep its result.
pub(crate) fn probe(vault: &dyn Vault) -> Result<(), String> {
    let id = probe_id();
    vault.write(&id, "probe")?;
    vault.remove(&id)
}

fn token_json(t: &StoredToken) -> String {
    json!({
        "access_token": t.access_token,
        "refresh_token": t.refresh_token,
        "expires_at": t.expires_at,
        "token_type": t.token_type,
        "scope": t.scope,
    })
    .to_string()
}

fn token_from_json(text: &str) -> Option<StoredToken> {
    let v: Value = serde_json::from_str(text).ok()?;
    let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
    Some(StoredToken {
        access_token: s("access_token").filter(|t| !t.is_empty())?,
        refresh_token: s("refresh_token"),
        expires_at: v.get("expires_at").and_then(Value::as_u64),
        token_type: s("token_type"),
        scope: s("scope"),
    })
}

/// One scheme's session bound into a [`SessionStore`].
#[derive(Debug)]
struct Bound {
    id: String,
    partition: Partition,
    store: StoreKind,
    vault: Arc<dyn Vault>,
    token: Option<StoredToken>,
}

/// The token store of a CLI run: each bound scheme's tokens come from and go
/// to its session's vault. Writes are fenced against the vault's current
/// content, so a refresh that lost a race with another process or with a
/// logout is not committed; one that a logout overtook while it was written
/// is taken back.
#[derive(Debug)]
pub(crate) struct SessionStore {
    bound: Mutex<BTreeMap<String, Bound>>,
    /// Where the index naming the bound sessions lives, to keep its expiry
    /// current after a refresh. `None` while a login has not recorded its
    /// session yet.
    index_dir: Option<PathBuf>,
}

impl SessionStore {
    pub(crate) fn new(index_dir: Option<PathBuf>) -> SessionStore {
        SessionStore {
            bound: Mutex::new(BTreeMap::new()),
            index_dir,
        }
    }

    /// Bind `scheme` to the session of `partition`, reading its token from
    /// `vault` when `load` is set.
    pub(crate) fn bind(
        &self,
        partition: Partition,
        store: StoreKind,
        vault: Arc<dyn Vault>,
        load: bool,
    ) -> Result<bool, String> {
        let id = partition.id();
        let token = if load {
            vault.read(&id)?.as_deref().and_then(token_from_json)
        } else {
            None
        };
        let present = token.is_some();
        self.lock().insert(
            partition.scheme.clone(),
            Bound {
                id,
                partition,
                store,
                vault,
                token,
            },
        );
        Ok(present)
    }

    /// The bound schemes whose token expires within `skew_ms` of `now` and
    /// has a refresh token: scheme and storage key.
    pub(crate) fn due(&self, now: u64, skew_ms: u64) -> Vec<(String, String)> {
        self.lock()
            .iter()
            .filter(|(_, b)| {
                b.token.as_ref().is_some_and(|t| {
                    t.refresh_token.is_some()
                        && t.expires_at
                            .is_some_and(|e| e <= now.saturating_add(skew_ms))
                })
            })
            .map(|(scheme, b)| (scheme.clone(), b.id.clone()))
            .collect()
    }

    /// Read `scheme`'s token from its vault again (another process may have
    /// refreshed it).
    pub(crate) fn reload(&self, scheme: &str) -> Result<(), String> {
        let mut bound = self.lock();
        if let Some(b) = bound.get_mut(scheme) {
            b.token = Self::current(b)?;
        }
        Ok(())
    }

    pub(crate) fn index_dir(&self) -> Option<&Path> {
        self.index_dir.as_deref()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, BTreeMap<String, Bound>> {
        self.bound.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Write `token` to `b`'s vault and note it in the index; false when it
    /// is not kept. A logout drops the index entry and then looks at the
    /// vault again, so tokens written after that look have no entry here and
    /// are removed by this side.
    fn commit(&self, b: &mut Bound, token: StoredToken) -> bool {
        if b.vault.write(&b.id, &token_json(&token)).is_err() {
            return false;
        }
        let Some(dir) = &self.index_dir else {
            b.token = Some(token);
            return true;
        };
        let ours = |e: &Entry| e.partition == b.partition && e.store == b.store;
        // An unreadable index names nothing for certain; the tokens stay.
        if Index::load(dir).is_ok_and(|index| !index.entries.iter().any(ours)) {
            let noted = Entry {
                partition: b.partition.clone(),
                store: b.store,
                created_at: now_ms(),
                expires_at: token.expires_at,
                refreshable: token.refresh_token.is_some(),
                granted_scope: token.scope.clone(),
            };
            if b.vault.remove(&b.id).is_err() {
                // They cannot be taken back: name them, so a logout can.
                let _ = Index::update(dir, LOCK_WAIT, |index| {
                    if !index.names(&noted) {
                        index.upsert(noted);
                    }
                    Ok(())
                });
            }
            b.token = None;
            return false;
        }
        // Only the shown expiry depends on this, so a busy index is not
        // waited for long.
        let _ = Index::update(dir, Duration::from_secs(2), |index| {
            if let Some(entry) = index.entries.iter_mut().find(|e| ours(e)) {
                entry.expires_at = token.expires_at;
                entry.refreshable = token.refresh_token.is_some();
                entry.granted_scope = token.scope.clone();
            }
            Ok(())
        });
        b.token = Some(token);
        true
    }

    fn current(b: &Bound) -> Result<Option<StoredToken>, String> {
        Ok(b.vault.read(&b.id)?.as_deref().and_then(token_from_json))
    }
}

impl TokenStore for SessionStore {
    fn get(&self, scheme: &str) -> Option<StoredToken> {
        self.lock().get(scheme).and_then(|b| b.token.clone())
    }

    fn set(&self, scheme: &str, token: StoredToken) {
        let mut bound = self.lock();
        if let Some(b) = bound.get_mut(scheme) {
            self.commit(b, token);
        }
    }

    fn delete(&self, scheme: &str) {
        let mut bound = self.lock();
        let Some(b) = bound.get_mut(scheme) else {
            return;
        };
        b.token = None;
        let _ = b.vault.remove(&b.id);
    }

    fn supports_fencing(&self) -> bool {
        true
    }

    fn set_if_current(
        &self,
        scheme: &str,
        token: StoredToken,
        current: &dyn Fn(Option<&StoredToken>) -> bool,
    ) -> bool {
        let mut bound = self.lock();
        let Some(b) = bound.get_mut(scheme) else {
            return false;
        };
        let Ok(now) = Self::current(b) else {
            return false;
        };
        if !current(now.as_ref()) {
            // Another process refreshed or logged out first: adopt what the
            // vault holds now.
            b.token = now;
            return false;
        }
        self.commit(b, token)
    }

    fn delete_if_current(
        &self,
        scheme: &str,
        current: &dyn Fn(Option<&StoredToken>) -> bool,
    ) -> bool {
        let mut bound = self.lock();
        let Some(b) = bound.get_mut(scheme) else {
            return false;
        };
        let Ok(now) = Self::current(b) else {
            return false;
        };
        if !current(now.as_ref()) {
            b.token = now;
            return false;
        }
        if b.vault.remove(&b.id).is_err() {
            return false;
        }
        b.token = None;
        true
    }
}

/// An `authorizationCode` scheme of the API.
#[derive(Debug, Clone)]
pub(crate) struct CodeScheme {
    pub name: String,
    pub token_url: String,
    pub scopes: Vec<String>,
}

pub(crate) fn code_schemes(auth: &[AuthSchemeDescriptor]) -> Vec<CodeScheme> {
    auth.iter()
        .filter_map(|s| match s {
            AuthSchemeDescriptor::Oauth2 {
                name,
                authorization_code: Some(flow),
                ..
            } => Some(CodeScheme {
                name: name.clone(),
                token_url: flow.token_url.clone(),
                scopes: flow.scopes.clone(),
            }),
            _ => None,
        })
        .collect()
}

/// Session settings of a run: flag, then environment, then profile.
#[derive(Debug, Clone)]
pub(crate) struct SessionSettings {
    /// The account named by `--account`, `<PREFIX>_ACCOUNT` or the profile.
    pub account: Option<(String, Source)>,
    pub store: (StoreKind, Source),
}

pub(crate) fn session_settings(
    spec: &CliSpec,
    env: &BTreeMap<String, String>,
    settings: &Settings,
    account_flag: Option<&str>,
    store_flag: Option<&str>,
) -> Result<SessionSettings, String> {
    let var = |suffix: &str| format!("{}_{suffix}", spec.env_prefix);
    let nonempty = |name: &str| env.get(name).map(String::as_str).filter(|v| !v.is_empty());
    let account = if let Some(a) = account_flag {
        Some((a.to_string(), Source::Flag))
    } else if let Some(a) = nonempty(&var("ACCOUNT")) {
        Some((a.to_string(), Source::Env))
    } else {
        settings
            .profile_value("account")
            .map(|a| (a.to_string(), Source::Profile))
    };
    if let Some((a, _)) = &account {
        check_account(a)?;
    }
    let store = if let Some(s) = store_flag {
        (StoreKind::parse(s, "--store")?, Source::Flag)
    } else if let Some(s) = nonempty(&var("SESSION_STORE")) {
        (StoreKind::parse(s, &var("SESSION_STORE"))?, Source::Env)
    } else if let Some(s) = settings.profile_value("session_store") {
        (
            StoreKind::parse(s, "profile session_store")?,
            Source::Profile,
        )
    } else {
        (StoreKind::Keychain, Source::Default)
    };
    Ok(SessionSettings { account, store })
}

pub(crate) fn check_account(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name.len() > 128
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_.@+".contains(c))
    {
        return Err(format!(
            "account `{name}`: use 1 to 128 letters, digits and `-_.@+`"
        ));
    }
    Ok(())
}

/// The account a command uses for `scheme`: the named one, then the one the
/// profile selected with `auth switch`, then the only stored account of
/// this partition, then `default`.
pub(crate) fn effective_account(
    named: Option<&str>,
    index: &Index,
    profile: &str,
    scheme: &CodeScheme,
    client_id: &str,
    origin: &str,
) -> String {
    if let Some(a) = named {
        return a.to_string();
    }
    if let Some(a) = index.active_account(profile, &scheme.name) {
        return a.to_string();
    }
    let mut accounts: Vec<&str> = index
        .entries
        .iter()
        .filter(|e| {
            e.partition.scheme == scheme.name
                && e.partition.issuer == scheme.token_url
                && e.partition.client_id == client_id
                && e.partition.origin == origin
        })
        .map(|e| e.partition.account.as_str())
        .collect();
    accounts.sort_unstable();
    accounts.dedup();
    match accounts.as_slice() {
        [only] => (*only).to_string(),
        _ => DEFAULT_ACCOUNT.to_string(),
    }
}

/// Profile and environment keys of the session settings of `scheme`
/// (`<PREFIX>_<SCHEME>_REDIRECT_URI`, `<scheme>_issuer`).
pub(crate) fn scheme_setting(
    spec: &CliSpec,
    env: &BTreeMap<String, String>,
    settings: &Settings,
    scheme: &str,
    words: &str,
) -> Option<String> {
    let suffix = format!("{}_{words}", config::upper_words(scheme));
    env.get(&format!("{}_{suffix}", spec.env_prefix))
        .filter(|v| !v.is_empty())
        .cloned()
        .or_else(|| {
            settings
                .profile_value(&suffix.to_ascii_lowercase())
                .map(str::to_string)
        })
}

/// The profile keys this module reads, for `auth status`.
pub(crate) fn known_keys(auth: &[AuthSchemeDescriptor]) -> Vec<String> {
    let mut keys = vec!["account".to_string(), "session_store".to_string()];
    for s in code_schemes(auth) {
        let base = config::upper_words(&s.name).to_ascii_lowercase();
        keys.push(format!("{base}_redirect_uri"));
        keys.push(format!("{base}_issuer"));
    }
    keys
}

/// How long a command waits for the index: longer than an abandoned lock is
/// honored, so a crashed command never makes another one fail.
pub(crate) const LOCK_WAIT: Duration = Duration::from_secs(65);

/// An exclusive lock between processes: a file under `locks/` next to the
/// index, created with `create_new` and holding a random token. Only the
/// holder of that token removes it. A lock older than [`LockFile::STALE`] is
/// taken over (its process died or hung).
#[derive(Debug)]
pub(crate) struct LockFile {
    path: PathBuf,
    token: String,
}

impl LockFile {
    const STALE: Duration = Duration::from_secs(60);

    /// The lock file `name`, whose directory exists on return.
    fn path(dir: &Path, name: &str) -> std::io::Result<PathBuf> {
        let locks = dir.join("locks");
        create_private_dir(&locks)?;
        Ok(locks.join(name))
    }

    /// Create `path` exclusively; `None` when it exists.
    fn create(path: &Path) -> std::io::Result<Option<LockFile>> {
        let token =
            random_suffix().ok_or_else(|| std::io::Error::other("no source of randomness"))?;
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = match options.open(path) {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Ok(None),
            Err(e) => return Err(e),
        };
        if let Err(e) = writeln!(file, "{token}") {
            drop(file);
            let _ = std::fs::remove_file(path);
            return Err(e);
        }
        Ok(Some(LockFile {
            path: path.to_path_buf(),
            token,
        }))
    }

    fn stale(path: &Path) -> bool {
        std::fs::metadata(path)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age > Self::STALE)
    }

    /// Claim `path` once; `None` while another process holds it. An
    /// abandoned lock is removed under a second one, `<path>.takeover`, and
    /// judged again there: a waiter that saw the old lock cannot remove the
    /// one its successor just created.
    fn claim(path: &Path) -> std::io::Result<Option<LockFile>> {
        if let Some(lock) = Self::create(path)? {
            return Ok(Some(lock));
        }
        if !Self::stale(path) {
            return Ok(None);
        }
        let mut guard = path.as_os_str().to_os_string();
        guard.push(".takeover");
        let guard = PathBuf::from(guard);
        let Some(_guard) = Self::create(&guard)? else {
            if Self::stale(&guard) {
                let _ = std::fs::remove_file(&guard);
            }
            return Ok(None);
        };
        if Self::stale(path) {
            let _ = std::fs::remove_file(path);
        }
        Self::create(path)
    }

    /// Lock the index, waiting up to `wait`.
    fn index(dir: &Path, wait: Duration) -> Result<LockFile, String> {
        let failed = |e: std::io::Error| format!("session lock in {}: {e}", dir.display());
        let path = Self::path(dir, "sessions.lock").map_err(failed)?;
        let started = std::time::Instant::now();
        loop {
            if let Some(lock) = Self::claim(&path).map_err(failed)? {
                return Ok(lock);
            }
            if started.elapsed() >= wait {
                return Err(format!(
                    "another command is changing the stored sessions ({}); try again",
                    path.display()
                ));
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// Claim the refresh of session `id`, waiting up to `wait`; `None` when
    /// another process still holds it or the lock directory cannot be used.
    pub(crate) async fn refresh(dir: &Path, id: &str, wait: Duration) -> Option<LockFile> {
        let path = Self::path(dir, &format!("{id}.lock")).ok()?;
        let started = std::time::Instant::now();
        loop {
            if let Some(lock) = Self::claim(&path).ok()? {
                return Some(lock);
            }
            if started.elapsed() >= wait {
                return None;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    /// Whether the lock is still this process's.
    fn owned(&self) -> bool {
        std::fs::read_to_string(&self.path).is_ok_and(|t| t.trim() == self.token)
    }
}

impl Drop for LockFile {
    fn drop(&mut self) {
        if self.owned() {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}
