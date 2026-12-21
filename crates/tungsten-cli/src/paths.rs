// SPDX-License-Identifier: AGPL-3.0-only
//! Safety of paths taken from untrusted documents: a project bundle's
//! inventory and a refresh journal. Both name files tungsten then writes, so
//! both refuse the same components and the same linked directories.

use std::collections::BTreeMap;
use std::path::Path;

/// Why `path` (separated by `/` or `\`) must not be read or written, as a
/// phrase that follows the path: a component names version-control metadata,
/// is reserved on Windows, ends in a dot or space (which Windows drops) or
/// holds a control character. `.` and `..` are left to the caller.
pub(crate) fn refused_component(path: &str) -> Option<String> {
    path.split(['/', '\\'])
        .filter(|part| !matches!(*part, "" | "." | ".."))
        .find_map(|part| {
            if part.chars().any(char::is_control) {
                Some("contains a control character".to_string())
            } else if is_vcs(part) {
                Some(format!("lies in version-control metadata ({part})"))
            } else if part.ends_with(['.', ' ']) {
                Some(format!(
                    "has a component ending in a dot or space ({part:?})"
                ))
            } else if is_device(part) {
                Some(format!("uses a name reserved on Windows ({part})"))
            } else {
                None
            }
        })
}

/// `.git`, `.hg` or `.svn` as any common file system would resolve it:
/// ignoring case, trailing dots and spaces, an NTFS stream suffix, the
/// characters HFS+ drops, and the short name of `.git`.
fn is_vcs(part: &str) -> bool {
    let name: String = part
        .split(':')
        .next()
        .unwrap_or(part)
        .chars()
        .filter(|c| {
            !matches!(c, '\u{200C}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{206A}'..='\u{206F}' | '\u{FEFF}')
        })
        .collect();
    matches!(
        name.trim_end_matches(['.', ' '])
            .to_ascii_lowercase()
            .as_str(),
        ".git" | ".hg" | ".svn" | "git~1"
    )
}

/// A DOS device name, with or without an extension.
fn is_device(part: &str) -> bool {
    let stem = part
        .split(['.', ':'])
        .next()
        .unwrap_or(part)
        .trim_end_matches(' ')
        .to_ascii_lowercase();
    match stem.as_str() {
        "con" | "prn" | "aux" | "nul" | "conin$" | "conout$" => true,
        _ => stem
            .strip_prefix("com")
            .or_else(|| stem.strip_prefix("lpt"))
            .is_some_and(|port| {
                let mut chars = port.chars();
                matches!(
                    chars.next(),
                    Some('1'..='9' | '\u{B9}' | '\u{B2}' | '\u{B3}')
                ) && chars.next().is_none()
            }),
    }
}

/// The first directory (`.` for the root) that Git would open as a repository
/// of its own if it held exactly `paths`: `HEAD` beside `commondir`, or beside
/// `objects` and `refs`. Git reads such a directory's `config` without any
/// `.git` component being present.
pub(crate) fn git_directory<'a>(paths: impl IntoIterator<Item = &'a str>) -> Option<String> {
    const NAMES: [&str; 4] = ["head", "commondir", "objects", "refs"];
    let mut found: BTreeMap<String, [bool; 4]> = BTreeMap::new();
    for path in paths {
        let lower = path.to_lowercase();
        let mut start = 0;
        for part in lower.split('/') {
            if let Some(index) = NAMES.iter().position(|name| *name == part) {
                let dir = lower[..start].trim_end_matches('/');
                found.entry(dir.to_string()).or_default()[index] = true;
            }
            start += part.len() + 1;
        }
    }
    found
        .into_iter()
        .find(|(_, [head, common, objects, refs])| *head && (*common || (*objects && *refs)))
        .map(|(dir, _)| if dir.is_empty() { ".".into() } else { dir })
}

/// Require every existing directory between `root` and `root/relative` to be
/// a real directory, so that nothing below is redirected elsewhere. The root
/// itself, which the user named, and the final component are not checked.
pub(crate) fn real_ancestors(root: &Path, relative: &Path) -> Result<(), String> {
    let mut current = root.to_path_buf();
    for component in relative.parent().into_iter().flat_map(Path::components) {
        current.push(component);
        match std::fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_dir() => {}
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(format!(
                    "lies under a symbolic link ({})",
                    current.display()
                ));
            }
            Ok(_) => return Err(format!("{} is not a directory", current.display())),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(())
}
