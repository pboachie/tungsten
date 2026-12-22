// SPDX-License-Identifier: AGPL-3.0-only
//! Structured indentation writer.

/// Comment syntax for doc comments and headers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommentStyle {
    /// `/** ... */` (TypeScript, JavaScript).
    JsDoc,
    /// `///` (Rust items).
    RustDoc,
    /// `//` (Rust, TypeScript line comments).
    DoubleSlash,
    /// `#` (Python, YAML, TOML).
    Hash,
    /// Triple-quoted docstring (Python), written at the current indentation.
    PyDocstring,
}

/// Untrusted text made safe for a comment in any target language: every
/// character a language ends a line at (LF, CR, VT, FF, U+0085, U+2028,
/// U+2029) becomes `\n`, and the other control characters, bidirectional
/// controls and byte order marks, which compilers reject or which make
/// source display misleadingly, are dropped (tabs stay). Closing delimiters
/// are the caller's to escape.
pub fn comment_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\r' if chars.peek() == Some(&'\n') => {}
            c if is_line_terminator(c) => out.push('\n'),
            '\t' => out.push(c),
            c if c.is_control() || is_bidi_control(c) || c == '\u{feff}' => {}
            c => out.push(c),
        }
    }
    out
}

/// Untrusted text for the middle of one comment line or a one-line manifest
/// value: [`comment_text`] with every run of whitespace as one space.
pub fn one_line(text: &str) -> String {
    comment_text(text)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// Text made safe inside `<!-- ... -->`: no two hyphens in a row, so it can
/// neither close the comment nor make it ill-formed. The caller keeps a
/// space or a line break before `-->`.
pub fn xml_comment(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if c == '-' && out.ends_with('-') {
            out.push(' ');
        }
        out.push(c);
    }
    out
}

/// A double-quoted string literal in JSON syntax, which TypeScript, Python
/// and TOML read the same way. Control characters, U+2028, U+2029 and
/// bidirectional controls are escapes, so the source displays as it is.
pub fn json_string(text: &str) -> String {
    let json = serde_json::Value::from(text).to_string();
    let mut out = String::with_capacity(json.len());
    for c in json.chars() {
        if c.is_control() || is_line_terminator(c) || is_bidi_control(c) {
            out.push_str(&format!("\\u{:04x}", c as u32));
        } else {
            out.push(c);
        }
    }
    out
}

/// A property key of a JavaScript object literal in quotes. `__proto__` is a
/// computed key: a plain one would set the prototype instead of defining a
/// property.
pub fn js_key(name: &str) -> String {
    if name == "__proto__" {
        format!("[{}]", json_string(name))
    } else {
        json_string(name)
    }
}

/// A JSON value as a JavaScript expression, laid out like pretty-printed
/// JSON with two-space indent ([`json_string`], [`js_key`]).
pub fn js_value(value: &serde_json::Value) -> String {
    fn write(value: &serde_json::Value, depth: usize, out: &mut String) {
        use serde_json::Value;
        let (open, close, len) = match value {
            Value::Object(map) => ('{', '}', map.len()),
            Value::Array(items) => ('[', ']', items.len()),
            Value::String(text) => return out.push_str(&json_string(text)),
            other => return out.push_str(&other.to_string()),
        };
        out.push(open);
        let mut item = |i: usize, key: Option<&str>, value: &Value| {
            out.push_str(if i == 0 { "\n" } else { ",\n" });
            out.push_str(&"  ".repeat(depth + 1));
            if let Some(key) = key {
                out.push_str(&js_key(key));
                out.push_str(": ");
            }
            write(value, depth + 1, out);
        };
        match value {
            Value::Object(map) => map
                .iter()
                .enumerate()
                .for_each(|(i, (k, v))| item(i, Some(k), v)),
            Value::Array(items) => items.iter().enumerate().for_each(|(i, v)| item(i, None, v)),
            _ => {}
        }
        if len > 0 {
            out.push('\n');
            out.push_str(&"  ".repeat(depth));
        }
        out.push(close);
    }
    let mut out = String::new();
    write(value, 0, &mut out);
    out
}

/// Whether some target language ends a source line at this character.
pub(crate) fn is_line_terminator(c: char) -> bool {
    matches!(
        c,
        '\n' | '\r' | '\u{b}' | '\u{c}' | '\u{85}' | '\u{2028}' | '\u{2029}'
    )
}

/// The explicit bidirectional embeddings, overrides and isolates.
pub fn is_bidi_control(c: char) -> bool {
    matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

/// Builds source text line by line with tracked indentation. Lines never
/// carry trailing whitespace; output always ends with exactly one newline.
#[derive(Debug, Clone)]
pub struct Writer {
    indent_unit: String,
    depth: usize,
    out: String,
}

impl Writer {
    /// A writer indenting with `indent_unit` (for example two spaces).
    pub fn new(indent_unit: &str) -> Self {
        Self {
            indent_unit: indent_unit.to_string(),
            depth: 0,
            out: String::new(),
        }
    }

    /// Write one line at the current indentation. Embedded newlines are
    /// split into separate indented lines.
    pub fn line(&mut self, text: impl AsRef<str>) -> &mut Self {
        for l in text.as_ref().split('\n') {
            let l = l.trim_end();
            if l.is_empty() {
                self.out.push('\n');
            } else {
                for _ in 0..self.depth {
                    self.out.push_str(&self.indent_unit);
                }
                self.out.push_str(l);
                self.out.push('\n');
            }
        }
        self
    }

    /// An empty line (never two in a row).
    pub fn blank(&mut self) -> &mut Self {
        if !self.out.is_empty() && !self.out.ends_with("\n\n") {
            self.out.push('\n');
        }
        self
    }

    pub fn indent(&mut self) -> &mut Self {
        self.depth += 1;
        self
    }

    pub fn dedent(&mut self) -> &mut Self {
        self.depth = self.depth.saturating_sub(1);
        self
    }

    /// Write `open`, then run `body` one level deeper, then write `close`.
    pub fn block(
        &mut self,
        open: impl AsRef<str>,
        close: impl AsRef<str>,
        body: impl FnOnce(&mut Self),
    ) -> &mut Self {
        self.line(open);
        self.indent();
        body(self);
        self.dedent();
        self.line(close);
        self
    }

    /// Write a doc comment in `style`. Text is escaped so it cannot close the
    /// comment early ([`comment_text`], and `*/` in JsDoc, `"""` in
    /// docstrings). Empty text writes nothing.
    pub fn doc(&mut self, style: CommentStyle, text: &str) -> &mut Self {
        let text = comment_text(text);
        let text = text.trim();
        if text.is_empty() {
            return self;
        }
        match style {
            CommentStyle::JsDoc => {
                let safe = text.replace("*/", "*\\/");
                self.line("/**");
                for l in safe.lines() {
                    self.line(format!(" * {l}"));
                }
                self.line(" */");
            }
            CommentStyle::RustDoc => {
                for l in text.lines() {
                    self.line(format!("/// {l}"));
                }
            }
            CommentStyle::DoubleSlash => {
                for l in text.lines() {
                    self.line(format!("// {l}"));
                }
            }
            CommentStyle::Hash => {
                for l in text.lines() {
                    self.line(format!("# {l}"));
                }
            }
            CommentStyle::PyDocstring => {
                let safe = text.replace('\\', "\\\\").replace("\"\"\"", "\\\"\\\"\\\"");
                self.line(format!("\"\"\"{safe}"));
                self.line("\"\"\"");
            }
        }
        self
    }

    /// The text written so far, ending with exactly one newline.
    pub fn finish(self) -> String {
        let mut s = self.out.trim_end_matches('\n').to_string();
        s.push('\n');
        s
    }
}
