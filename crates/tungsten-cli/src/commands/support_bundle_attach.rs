// SPDX-License-Identifier: AGPL-3.0-only
//! Opt-in, user-supplied support-bundle attachments (`--attach-log`,
//! `--attach-config`), recorded only in bundle schema version 2.
//!
//! Each file is read as one bounded, regular, nonsymlink file; only its last
//! `MAX_ATTACHMENT_BYTES` are kept, starting at a line boundary so that a
//! secret is never cut into an unrecognizable fragment. The text is then
//! redacted: environment values, credential-like assignments, whole cookie
//! and authorization headers, authorization schemes, private-key blocks, URLs, user names in home paths and long
//! token-like strings. The path is never recorded. Redaction reduces risk; it
//! is not a guarantee that arbitrary project text is safe to share, and the
//! bundle labels every attachment as user supplied.

use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use schemars::JsonSchema;
use serde::Serialize;

/// At most this many attachments in one bundle.
pub(crate) const MAX_ATTACHMENTS: usize = 4;
/// Kept tail of each attached file, before redaction.
pub(crate) const MAX_ATTACHMENT_BYTES: usize = 8 * 1024;
/// Largest attachment text a version 2 reader accepts after redaction.
pub(crate) const MAX_ATTACHMENT_TEXT_BYTES: usize = 12 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AttachmentKind {
    Log,
    Configuration,
}

/// The payload of a `user.attachment[N]` entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, JsonSchema)]
#[schemars(deny_unknown_fields)]
pub struct AttachmentPayload {
    /// What the user said the file is.
    pub kind: AttachmentKind,
    /// Size of the file when read; its path is never recorded.
    pub source_bytes: u64,
    /// True when only the end of the file is kept.
    pub truncated: bool,
    /// Number of replacements made by automatic redaction.
    pub redactions: usize,
    /// The redacted text. User supplied: review it before sharing.
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AttachError {
    /// Not a readable regular, nonsymlink file.
    Unreadable,
}

/// Entry id of the attachment at `index`.
pub(crate) fn entry_id(index: usize) -> String {
    format!("user.attachment[{index}]")
}

pub(crate) fn read(
    path: &Path,
    kind: AttachmentKind,
    secrets: &Secrets,
) -> Result<AttachmentPayload, AttachError> {
    let metadata = std::fs::symlink_metadata(path).map_err(|_| AttachError::Unreadable)?;
    if !metadata.is_file() {
        return Err(AttachError::Unreadable);
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // Never follow a swapped-in symlink or block on a swapped-in FIFO.
        options
            .custom_flags((nix::fcntl::OFlag::O_NOFOLLOW | nix::fcntl::OFlag::O_NONBLOCK).bits());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let mut file = options.open(path).map_err(|_| AttachError::Unreadable)?;
    let metadata = file.metadata().map_err(|_| AttachError::Unreadable)?;
    if !metadata.is_file() {
        return Err(AttachError::Unreadable);
    }
    let source_bytes = metadata.len();
    let start = source_bytes.saturating_sub(MAX_ATTACHMENT_BYTES as u64);
    file.seek(SeekFrom::Start(start))
        .map_err(|_| AttachError::Unreadable)?;
    let mut bytes = Vec::new();
    file.take(MAX_ATTACHMENT_BYTES as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| AttachError::Unreadable)?;
    let mut truncated = start > 0;
    if truncated {
        // Drop the partial first line.
        let cut = bytes
            .iter()
            .position(|&b| b == b'\n')
            .map_or(bytes.len(), |n| n + 1);
        bytes.drain(..cut);
    }
    let text = String::from_utf8_lossy(&bytes);
    let (mut text, redactions) = redact(&text, secrets);
    // Markers can be longer than what they replace; keep whole lines from the
    // end within the reader's bound.
    while text.len() > MAX_ATTACHMENT_TEXT_BYTES {
        truncated = true;
        let cut = text.find('\n').map_or(text.len(), |n| n + 1);
        text.drain(..cut);
    }
    Ok(AttachmentPayload {
        kind,
        source_bytes,
        truncated,
        redactions,
        text,
    })
}

/// Values that must never appear in an attachment: the process environment
/// values long enough to be recognizable.
#[derive(Debug, Default)]
pub(crate) struct Secrets {
    values: Vec<String>,
}

impl Secrets {
    pub(crate) fn from_environment() -> Self {
        let mut values: Vec<String> = std::env::vars_os()
            .filter_map(|(_, value)| value.into_string().ok())
            .filter(|value| value.trim().len() >= 6)
            .collect();
        // Longest first, so a value containing another is replaced whole.
        values.sort_by_key(|value| std::cmp::Reverse(value.len()));
        values.dedup();
        Self { values }
    }
}

const SECRET_KEYS: [&str; 17] = [
    "password",
    "passwd",
    "passphrase",
    "secret",
    "token",
    "apikey",
    "api_key",
    "api-key",
    "access_key",
    "access-key",
    "private_key",
    "private-key",
    "credential",
    "authorization",
    "cookie",
    "session",
    "signature",
];
/// Keys whose unquoted `key: value` may hold spaces and separators.
const PHRASE_KEYS: [&str; 4] = ["password", "passwd", "passphrase", "secret"];
/// Headers whose unquoted value is replaced whole.
const HEADERS: [&str; 6] = [
    "cookie",
    "cookies",
    "set-cookie",
    "set-cookies",
    "authorization",
    "proxy-authorization",
];
const SCHEMES: [&str; 3] = ["bearer ", "basic ", "token "];
/// Credential names that count only as command-line flags (`--bearer x`).
const FLAG_KEYS: [&str; 2] = ["bearer", "basic"];
const REDACTED: &str = "[redacted]";

/// Redacts `text` line by line and returns it with the replacement count.
pub(crate) fn redact(text: &str, secrets: &Secrets) -> (String, usize) {
    let mut count = 0;
    let mut out = String::with_capacity(text.len());
    let mut in_key = false;
    // The indentation of a credential key whose value is on the next lines.
    let mut block: Option<Block> = None;
    for line in text.split_inclusive('\n') {
        let line = line.trim_end_matches(['\n', '\r']);
        let lower = line.to_ascii_lowercase();
        if lower.contains("-----begin") && lower.contains("private key") {
            in_key = true;
            count += 1;
            out.push_str("[redacted private key]\n");
            continue;
        }
        if in_key {
            if lower.contains("-----end") {
                in_key = false;
            }
            continue;
        }
        if let Some(open) = &block {
            let indent = line.len() - line.trim_start().len();
            if line.trim().is_empty() || indent > open.indent && (open.literal || !is_entry(line)) {
                if !line.trim().is_empty() {
                    count += 1;
                    out.push_str(&line[..indent]);
                    out.push_str(REDACTED);
                }
                out.push('\n');
                continue;
            }
        }
        block = opens_block(&lower);
        let mut line: String = line
            .chars()
            .map(|c| if c.is_control() && c != '\t' { '?' } else { c })
            .collect();
        for value in &secrets.values {
            if line.contains(value.as_str()) {
                count += line.matches(value.as_str()).count();
                line = line.replace(value.as_str(), "[redacted env]");
            }
        }
        line = redact_urls(&line, &mut count);
        line = redact_assignments(&line, &mut count);
        line = redact_home_users(&line, &mut count);
        line = redact_tokens(&line, &mut count);
        out.push_str(&line);
        out.push('\n');
    }
    if !text.ends_with('\n') && out.ends_with('\n') {
        out.pop();
    }
    (out, count)
}

/// A credential key whose value follows on more indented lines.
struct Block {
    indent: usize,
    /// `|` or `>`: every line is text, also one that looks like `key: value`.
    literal: bool,
}

/// Whether `lower` is `password:` or `password: |` (YAML), without a value.
fn opens_block(lower: &str) -> Option<Block> {
    let (key, value) = lower.trim_end().split_once(':')?;
    let name = key.trim_start().trim_start_matches("- ");
    if !SECRET_KEYS.iter().any(|secret| name.contains(secret)) {
        return None;
    }
    let value = value.split(" #").next().unwrap_or_default();
    // A tag or an anchor (`!!str`, `&name`) precedes the value.
    let value = value
        .split_whitespace()
        .find(|word| !word.starts_with(['!', '&']))
        .unwrap_or_default();
    let literal = value.starts_with(['|', '>'])
        && value[1..]
            .chars()
            .all(|c| c.is_ascii_digit() || c == '+' || c == '-');
    (literal || value.is_empty()).then(|| Block {
        indent: lower.len() - lower.trim_start().len(),
        literal,
    })
}

/// Whether a line nested under a key is itself `key: value` or `- item`, so
/// that redacting assignments covers it.
fn is_entry(line: &str) -> bool {
    let line = line.trim();
    // A quoted value may hold `: `; a quoted key is followed by a colon.
    if let Some(quote) = quote_at(line.as_bytes(), 0) {
        let start = quote.escapes + 1;
        let end = closing_quote(line.as_bytes(), start, quote).unwrap_or(line.len());
        return line[end..].contains(':');
    }
    line.ends_with(':') || line.contains(": ") || line.starts_with('#')
}

/// Replaces `scheme://...` up to whitespace or a quote.
fn redact_urls(line: &str, count: &mut usize) -> String {
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(at) = rest.find("://") {
        let scheme_start = rest[..at]
            .rfind(|c: char| !(c.is_ascii_alphanumeric() || "+.-".contains(c)))
            .map_or(0, |n| n + 1);
        if scheme_start == at {
            out.push_str(&rest[..at + 3]);
            rest = &rest[at + 3..];
            continue;
        }
        let end = rest[at + 3..]
            .find(|c: char| c.is_whitespace() || "\"'<>`".contains(c))
            .map_or(rest.len(), |n| at + 3 + n);
        out.push_str(&rest[..at + 3]);
        out.push_str(REDACTED);
        *count += 1;
        rest = &rest[end..];
    }
    out.push_str(rest);
    out
}

/// Replaces the value of `key = value`, `key: value` and `"key": "value"`
/// where the key names a credential, and the credential after an
/// authorization scheme such as `Bearer`. An unquoted `Cookie:` or
/// `Authorization:` header is replaced to its end, whatever its scheme.
fn redact_assignments(line: &str, count: &mut usize) -> String {
    let lower = line.to_ascii_lowercase();
    let bytes = line.as_bytes();
    let mut spans: Vec<(usize, usize)> = vec![];
    for key in SECRET_KEYS.into_iter().chain(FLAG_KEYS) {
        for (at, _) in lower.match_indices(key) {
            let mut i = at + key.len();
            // Allow longer key names such as `client_secret_value` or
            // `x-api-key`, and a closing quote.
            while i < bytes.len()
                && (bytes[i].is_ascii_alphanumeric() || b"_-.".contains(&bytes[i]))
            {
                i += 1;
            }
            let name = &lower[at..i];
            let name_end = i;
            while i < bytes.len() && b"\"' \t\\".contains(&bytes[i]) {
                i += 1;
            }
            let whole = whole_name(&lower, at, name_end);
            // `--password value` on a command line.
            let flag = whole.starts_with('-');
            if FLAG_KEYS.contains(&key) && !flag {
                continue;
            }
            if let Some(start) = next_word(bytes, name_end).filter(|_| flag) {
                let rest = &bytes[start..];
                // Another flag follows a flag without a value.
                if !rest.starts_with(b"--") && !b":=".contains(&rest[0]) {
                    spans.push(value_span(bytes, start));
                    continue;
                }
            }
            // `["Cookie", "a=1"]`: a header as a pair of strings.
            let pair = i < bytes.len()
                && bytes[i] == b','
                && i > name_end
                && (HEADERS.contains(&whole) || whole.contains('-'));
            if i >= bytes.len() || !b":=".contains(&bytes[i]) && !pair {
                continue;
            }
            let quoted_key = bytes[name_end..i].iter().any(|b| b"\"'".contains(b));
            let colon = bytes[i] == b':';
            i += 1;
            if i < bytes.len() && bytes[i] == b'>' {
                i += 1;
            }
            while i < bytes.len() && b" \t".contains(&bytes[i]) {
                i += 1;
            }
            // `session_cookie=` or `X-Cookie:` holds the same kind of value as
            // a header, but often within a structured line.
            let like_header = name.ends_with("cookie")
                || name.ends_with("cookies")
                || name.ends_with("authorization");
            let header = like_header
                && (colon && HEADERS.contains(&whole) || lower[i..].starts_with("digest "));
            let phrase = like_header || colon && PHRASE_KEYS.contains(&key);
            spans.push(if quote_at(bytes, i).is_some() || !phrase {
                value_span(bytes, i)
            } else {
                // `-H "Cookie: a=1; b=2"`: the value ends with the string
                // that holds the key.
                let end = open_quote(&bytes[..at])
                    .filter(|_| !quoted_key)
                    .and_then(|quote| {
                        if header {
                            header_quote(bytes, i, quote)
                        } else {
                            closing_quote(bytes, i, quote)
                        }
                    })
                    .unwrap_or(bytes.len());
                (
                    i,
                    if header {
                        end
                    } else {
                        phrase_end(bytes, i, end, like_header)
                    },
                )
            });
        }
    }
    for scheme in SCHEMES {
        for (at, _) in lower.match_indices(scheme) {
            // `--token` is a flag, handled above.
            if whole_name(&lower, at, at + scheme.len() - 1).starts_with('-') {
                continue;
            }
            if let Some(start) = next_word(bytes, at + scheme.len() - 1) {
                spans.push(value_span(bytes, start));
            }
        }
    }
    replace_spans(line, spans, REDACTED, count)
}

/// Where the word after the blanks at `end` starts, past the closing quote of
/// a quoted name.
fn next_word(bytes: &[u8], end: usize) -> Option<usize> {
    let blank = end + usize::from(matches!(bytes.get(end), Some(b'"' | b'\'')));
    let blanks = bytes[blank.min(bytes.len())..]
        .iter()
        .take_while(|b| b" \t".contains(b))
        .count();
    (blanks > 0 && blank + blanks < bytes.len()).then_some(blank + blanks)
}

/// A quoted value without its quotes, or an unquoted one up to a separator.
fn value_span(bytes: &[u8], start: usize) -> (usize, usize) {
    match quote_at(bytes, start) {
        Some(quote) => {
            let start = start + quote.escapes + 1;
            let end = closing_quote(bytes, start, quote).unwrap_or(bytes.len());
            (start, end)
        }
        None => {
            let end = bytes[start..]
                .iter()
                .position(|b| b.is_ascii_whitespace() || b",;&\"'".contains(b))
                .map_or(bytes.len(), |n| start + n);
            (start, end)
        }
    }
}

/// The key that ends at `end`, with what precedes the match at `at`.
fn whole_name(lower: &str, at: usize, end: usize) -> &str {
    let start = lower[..at]
        .rfind(|c: char| !(c.is_ascii_alphanumeric() || "_-".contains(c)))
        .map_or(0, |n| {
            n + lower[n..].chars().next().map_or(1, char::len_utf8)
        });
    &lower[start..end]
}

/// The end of an unquoted passphrase within `..end`: before `, ` or a
/// following `word=`, so the rest of a structured log line survives. In
/// cookie `pairs`, a `word=` after `;` belongs to the value.
fn phrase_end(bytes: &[u8], start: usize, end: usize, pairs: bool) -> usize {
    (start..end)
        .find(|&i| {
            let rest = &bytes[i + 1..end];
            match bytes[i] {
                b',' => rest.first().is_none_or(u8::is_ascii_whitespace),
                b' ' | b'\t' if pairs && bytes[start..i].last() == Some(&b';') => false,
                b' ' | b'\t' => {
                    let word = rest
                        .iter()
                        .take_while(|b| b.is_ascii_alphanumeric() || b"_-.".contains(b))
                        .count();
                    // `abc==` is a padded value, not a word and its value.
                    word > 0
                        && rest.get(word) == Some(&b'=')
                        && rest
                            .get(word + 1)
                            .is_some_and(|b| *b != b'=' && !b.is_ascii_whitespace())
                }
                _ => false,
            }
        })
        .unwrap_or(end)
}

/// A quote character preceded by `escapes` backslashes: more than none inside
/// a string that is itself quoted, such as JSON within a JSON log line.
#[derive(Debug, Clone, Copy)]
struct Quote {
    mark: u8,
    escapes: usize,
}

fn quote_at(bytes: &[u8], start: usize) -> Option<Quote> {
    let escapes = bytes[start..].iter().take_while(|&&b| b == b'\\').count();
    match bytes.get(start + escapes) {
        Some(&mark @ (b'"' | b'\'')) => Some(Quote { mark, escapes }),
        _ => None,
    }
}

impl Quote {
    /// Whether the same mark after `escapes` backslashes ends the string,
    /// rather than being an escaped quote within it.
    fn closed_by(self, escapes: usize) -> bool {
        escapes >= self.escapes && (escapes - self.escapes).is_multiple_of(2 * (self.escapes + 1))
    }
}

/// Where the string opened by `quote` before `start` ends, excluding the
/// closing quote and its escapes. A doubled `''` is part of the value.
fn closing_quote(bytes: &[u8], start: usize, quote: Quote) -> Option<usize> {
    let mut i = start;
    while i < bytes.len() {
        let escapes = bytes[i..].iter().take_while(|&&b| b == b'\\').count();
        i += escapes;
        if bytes.get(i) == Some(&quote.mark) && quote.closed_by(escapes) {
            if quote.mark == b'\'' && quote.escapes == 0 && bytes.get(i + 1) == Some(&b'\'') {
                i += 2;
                continue;
            }
            return Some(i - quote.escapes);
        }
        i += 1;
    }
    None
}

/// [`closing_quote`] for a header value, whose own quotes may be unescaped, as
/// in `"Authorization: Digest username="bob", response="...""`. A quote that
/// more text follows directly opens an inner string, which the next one ends.
fn header_quote(bytes: &[u8], start: usize, quote: Quote) -> Option<usize> {
    let mut i = start;
    loop {
        let end = closing_quote(bytes, i, quote)?;
        let after = end + quote.escapes + 1;
        if bytes
            .get(after)
            .is_none_or(|b| b.is_ascii_whitespace() || b",}])".contains(b))
        {
            return Some(end);
        }
        i = closing_quote(bytes, after, quote)? + quote.escapes + 1;
    }
}

/// The string still open at the end of `bytes`. An apostrophe within a word
/// opens none.
fn open_quote(bytes: &[u8]) -> Option<Quote> {
    let mut open: Option<Quote> = None;
    let mut i = 0;
    while i < bytes.len() {
        let start = i;
        let escapes = bytes[i..].iter().take_while(|&&b| b == b'\\').count();
        i += escapes;
        if let Some(&mark @ (b'"' | b'\'')) = bytes.get(i) {
            open = match open {
                Some(quote) if quote.mark == mark && quote.closed_by(escapes) => None,
                Some(quote) => Some(quote),
                None if mark == b'\'' && start > 0 && bytes[start - 1].is_ascii_alphanumeric() => {
                    None
                }
                None => Some(Quote { mark, escapes }),
            };
        }
        i += 1;
    }
    open
}

/// Replaces the user name after `/home/`, `/Users/` and `\Users\`.
fn redact_home_users(line: &str, count: &mut usize) -> String {
    let bytes = line.as_bytes();
    let mut spans = vec![];
    for prefix in ["/home/", "/Users/", "\\Users\\", "/users/", "\\users\\"] {
        for (at, _) in line.match_indices(prefix) {
            let start = at + prefix.len();
            let end = bytes[start..]
                .iter()
                .position(|b| b"/\\\"' \t:".contains(b))
                .map_or(bytes.len(), |n| start + n);
            spans.push((start, end));
        }
    }
    replace_spans(line, spans, "[user]", count)
}

/// Replaces runs of 32 or more token characters that mix letters and digits:
/// keys, digests and session identifiers.
fn redact_tokens(line: &str, count: &mut usize) -> String {
    let bytes = line.as_bytes();
    let token = |b: u8| b.is_ascii_alphanumeric() || b"+/=_-.".contains(&b);
    let mut spans = vec![];
    let mut i = 0;
    while i < bytes.len() {
        if !token(bytes[i]) {
            i += 1;
            continue;
        }
        let start = i;
        while i < bytes.len() && token(bytes[i]) {
            i += 1;
        }
        let run = &bytes[start..i];
        if run.len() >= 32
            && run.iter().any(u8::is_ascii_digit)
            && run.iter().any(u8::is_ascii_alphabetic)
            // Paths are handled separately and are mostly not secrets.
            && run.iter().filter(|&&b| b == b'/').count() < 3
        {
            spans.push((start, i));
        }
    }
    replace_spans(line, spans, REDACTED, count)
}

/// Replaces nonempty byte spans (on char boundaries) with `marker`;
/// overlapping spans are merged and earlier markers are left alone.
fn replace_spans(
    line: &str,
    mut spans: Vec<(usize, usize)>,
    marker: &str,
    count: &mut usize,
) -> String {
    spans.retain(|&(start, end)| {
        end > start
            && line.is_char_boundary(start)
            && line.is_char_boundary(end)
            && !is_marker(&line[start..end])
            && &line[start..end] != "[user]"
    });
    if spans.is_empty() {
        return line.to_string();
    }
    spans.sort_unstable();
    let mut out = String::with_capacity(line.len());
    let mut cursor = 0;
    for (start, end) in spans {
        if end <= cursor {
            continue;
        }
        let start = start.max(cursor);
        out.push_str(&line[cursor..start]);
        out.push_str(marker);
        *count += 1;
        cursor = end;
    }
    out.push_str(&line[cursor..]);
    out
}

/// An earlier marker, possibly cut at its space; not a value that merely
/// starts with one, such as the rest of a cookie after a replaced variable.
fn is_marker(text: &str) -> bool {
    text.starts_with("[redacted") && text.find(']').is_none_or(|end| end + 1 == text.len())
}
