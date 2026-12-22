// SPDX-License-Identifier: AGPL-3.0-only
//! Safety of paths taken from untrusted documents: a project bundle's
//! inventory and a refresh journal. Both name files tungsten then writes, so
//! both refuse the same components and the same linked directories.

use std::collections::{BTreeMap, BTreeSet};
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

/// `.git`, `.hg` or `.svn` as any common file system would resolve it, also
/// with trailing dots and spaces, an NTFS stream suffix, or the short name of
/// `.git`.
fn is_vcs(part: &str) -> bool {
    let name = folded(part.split(':').next().unwrap_or(part));
    matches!(
        name.trim_end_matches(['.', ' ']),
        ".git" | ".hg" | ".svn" | "git~1"
    )
}

/// `text` as a file system that ignores case compares it: Unicode case
/// folding, which also maps `\u{17F}` to `s` and the ligature `\u{FB01}` to
/// `fi`, without the characters HFS+ and ext4 leave out of comparisons.
fn folded(text: &str) -> String {
    text.chars()
        .filter(|c| {
            !matches!(
                c,
                '\u{AD}'
                    | '\u{34F}'
                    | '\u{61C}'
                    | '\u{115F}'..='\u{1160}'
                    | '\u{17B4}'..='\u{17B5}'
                    | '\u{180B}'..='\u{180F}'
                    | '\u{200B}'..='\u{200F}'
                    | '\u{202A}'..='\u{202E}'
                    | '\u{2060}'..='\u{206F}'
                    | '\u{3164}'
                    | '\u{FE00}'..='\u{FE0F}'
                    | '\u{FEFF}'
                    | '\u{FFA0}'
                    | '\u{FFF0}'..='\u{FFF8}'
                    | '\u{1BCA0}'..='\u{1BCA3}'
                    | '\u{1D173}'..='\u{1D17A}'
                    | '\u{E0000}'..='\u{E0FFF}'
            )
        })
        .flat_map(char::to_uppercase)
        .flat_map(char::to_lowercase)
        .collect()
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

/// Whether `path` holds the state of an interrupted `refresh-import`, which
/// a later `--resume` would act on.
pub(crate) fn is_refresh_state(path: &str) -> bool {
    let path = folded(path);
    let parts: Vec<&str> = path.split('/').collect();
    parts
        .windows(2)
        .any(|pair| pair == [".tungsten", "refresh-import"])
}

/// Require that writing the files `paths` below `root` leaves no directory
/// that Git could open as a repository of its own, reading its `config` or
/// running its `hooks` without any `.git` component being present.
///
/// Git needs `HEAD`, `objects` and `refs` (or `commondir`), but directories
/// can appear later, for example as generated output. So `HEAD` is refused
/// beside any single other part of a repository, whether both are in `paths`
/// or one is already in `root`; with no `root`, only `paths` count.
pub(crate) fn no_git_directory<'a>(
    root: Option<&Path>,
    paths: impl IntoIterator<Item = &'a str>,
) -> Result<(), String> {
    /// By folded directory: whether it holds `HEAD` and another part.
    #[derive(Default)]
    struct Parts {
        head: bool,
        other: bool,
    }
    impl Parts {
        fn add(&mut self, name: &str, is_dir: bool) -> bool {
            match folded(name).as_str() {
                "head" if !is_dir => self.head = true,
                "config" | "config.worktree" | "commondir" | "hooks" | "objects" | "refs"
                | "packed-refs" => self.other = true,
                _ => return false,
            }
            true
        }
    }
    let mut found: BTreeMap<String, Parts> = BTreeMap::new();
    let mut listed: BTreeSet<&str> = BTreeSet::new();
    for path in paths {
        let mut start = 0;
        for part in path.split('/') {
            let end = start + part.len();
            let dir = path[..start].trim_end_matches('/');
            start = end + 1;
            let mut contributed = Parts::default();
            if !contributed.add(part, end < path.len()) {
                continue;
            }
            let parts = found.entry(folded(dir)).or_default();
            parts.head |= contributed.head;
            parts.other |= contributed.other;
            if let Some(root) = root
                && listed.insert(dir)
            {
                let present = root.join(dir);
                let entries = match std::fs::read_dir(&present) {
                    Ok(entries) => entries,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(error) => {
                        return Err(format!("cannot read {}: {error}", present.display()));
                    }
                };
                for entry in entries {
                    let entry =
                        entry.map_err(|e| format!("cannot read {}: {e}", present.display()))?;
                    let is_dir = entry.file_type().is_ok_and(|kind| kind.is_dir());
                    parts.add(&entry.file_name().to_string_lossy(), is_dir);
                }
            }
        }
    }
    match found.iter().find(|(_, parts)| parts.head && parts.other) {
        Some((dir, _)) => {
            let dir = if dir.is_empty() { "." } else { dir };
            Err(format!(
                "directory {dir:?} would be laid out as a Git repository"
            ))
        }
        None => Ok(()),
    }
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
