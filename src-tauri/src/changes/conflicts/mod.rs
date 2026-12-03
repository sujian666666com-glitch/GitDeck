mod markers;
mod questions;
#[cfg(test)]
mod tests;

use super::lock::with_repo_lock;
use super::status::detect_operation;
use super::types::RepoOperation;
use crate::error::{AppError, AppResult};
use crate::git::git;
use markers::Hunk;
pub use questions::{ask, Advice, AdviceRequest};
use serde::{Deserialize, Serialize};
use std::collections::hash_map::DefaultHasher;
use std::fs;
use std::hash::{Hash, Hasher};
use std::io::{ErrorKind, Write};
use std::path::Path;

const TEXT_LIMIT: usize = 512 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Side {
    label: String,
    exists: bool,
    text: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictFile {
    stamp: String,
    left: Side,
    right: Side,
    working: Option<String>,
    hunks: Vec<Hunk>,
    external_only: bool,
    #[serde(skip)]
    width: usize,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Resolution {
    Hunk { index: usize, content: String },
    Text { content: String },
    Left,
    Right,
}

fn text(bytes: Vec<u8>) -> Option<String> {
    if bytes.len() > TEXT_LIMIT || bytes.contains(&0) {
        return None;
    }
    String::from_utf8(bytes).ok()
}

fn side(repo: &Path, entry: Option<(&str, &str)>, label: String) -> AppResult<Side> {
    let content = match entry {
        Some(("100644" | "100755", oid)) => text(
            git(repo)
                .args(["cat-file", "blob", oid])
                .stdout_limit(TEXT_LIMIT + 1)
                .run_bytes()?,
        ),
        _ => None,
    };
    Ok(Side {
        label,
        exists: entry.is_some(),
        text: content,
    })
}

fn describe(repo: &Path, revision: &str) -> Option<String> {
    let out = git(repo)
        .args(["log", "-1", "--no-patch", "--format=%h %s", revision, "--"])
        .output()
        .ok()?;
    out.success()
        .then(|| out.stdout_text().trim().chars().take(96).collect())
}

pub fn read(repo: &Path, path: &str) -> AppResult<ConflictFile> {
    let index = git(repo)
        .args(["--literal-pathspecs", "ls-files", "-u", "-z", "--", path])
        .run()?;
    let entries = unmerged_entries(&index, path)?;
    let mut stamp = DefaultHasher::new();
    index.hash(&mut stamp);
    let (working, external_only) = working_copy(repo, path, &entries, &mut stamp)?;
    let width = marker_width(repo, path)?;
    let hunks = working
        .as_deref()
        .map(|s| markers::hunks(s, width))
        .unwrap_or_default();
    let (left_label, right_label) = side_labels(repo, &entries);
    Ok(ConflictFile {
        stamp: format!("{:016x}", stamp.finish()),
        working,
        hunks,
        width,
        external_only,
        left: side(repo, entries[2], left_label)?,
        right: side(repo, entries[3], right_label)?,
    })
}

type IndexEntries<'a> = [Option<(&'a str, &'a str)>; 4];

fn unmerged_entries<'a>(index: &'a str, path: &str) -> AppResult<IndexEntries<'a>> {
    let mut entries = [None; 4];
    for record in index.split_terminator('\0') {
        let Some((info, name)) = record.split_once('\t') else {
            continue;
        };
        if name != path {
            continue;
        }
        let mut fields = info.split(' ');
        if let (Some(mode), Some(oid), Some(stage)) = (fields.next(), fields.next(), fields.next())
        {
            if let Some(slot) = ["0", "1", "2", "3"].iter().position(|&s| s == stage) {
                entries[slot] = Some((mode, oid));
            }
        }
    }
    if entries.iter().all(Option::is_none) {
        return Err(AppError::invalid("该文件已不在冲突列表，请刷新"));
    }
    Ok(entries)
}

fn working_copy(
    repo: &Path,
    path: &str,
    entries: &IndexEntries,
    stamp: &mut DefaultHasher,
) -> AppResult<(Option<String>, bool)> {
    let file = repo.join(path);
    for parent in Path::new(path)
        .ancestors()
        .skip(1)
        .filter(|p| !p.as_os_str().is_empty())
    {
        if repo.join(parent).is_symlink() {
            return Err(AppError::invalid(
                "该路径的父目录已变成符号链接，请在外部处理",
            ));
        }
    }
    let mut external_only = entries
        .iter()
        .flatten()
        .any(|(mode, _)| !matches!(*mode, "100644" | "100755" | "120000"));
    let special_index = entries.iter().flatten().any(|(mode, _)| *mode == "120000");
    let working = match fs::symlink_metadata(&file) {
        Ok(meta) if meta.file_type().is_symlink() => {
            fs::read_link(&file)?.hash(stamp);
            None
        }
        Ok(meta) if meta.is_file() => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                meta.permissions().mode().hash(stamp);
            }
            if meta.len() <= TEXT_LIMIT as u64 {
                let bytes = fs::read(&file)?;
                bytes.hash(stamp);
                if special_index {
                    None
                } else {
                    text(bytes)
                }
            } else {
                git(repo)
                    .args(["hash-object", "--no-filters", "--", path])
                    .run()?
                    .hash(stamp);
                None
            }
        }
        Ok(_) => {
            external_only = true;
            None
        }
        Err(e) if e.kind() == ErrorKind::NotFound => None,
        Err(e) => return Err(e.into()),
    };
    Ok((working, external_only))
}

fn marker_width(repo: &Path, path: &str) -> AppResult<usize> {
    let attr = git(repo)
        .args(["check-attr", "-z", "conflict-marker-size", "--", path])
        .run()?;
    let width = attr
        .split('\0')
        .nth(2)
        .and_then(|n| n.parse::<usize>().ok())
        .filter(|&n| n > 0)
        .unwrap_or(7);
    Ok(width)
}

fn side_labels(repo: &Path, entries: &IndexEntries) -> (String, String) {
    let op = detect_operation(repo);

    let (label, revision) = match op {
        Some(RepoOperation::Merge) => ("合入提交", Some("MERGE_HEAD")),
        Some(RepoOperation::Rebase) => ("正在重放", Some("REBASE_HEAD")),
        Some(RepoOperation::CherryPick) => ("正在拣选", Some("CHERRY_PICK_HEAD")),
        Some(RepoOperation::Am) => ("补丁版本", None),
        Some(RepoOperation::Revert) => ("还原的父版本", None),
        None => ("传入版本", None),
    };
    let right_id = revision.and_then(|r| describe(repo, r)).unwrap_or_else(|| {
        entries[3]
            .map(|(_, oid)| oid[..7].to_string())
            .unwrap_or_else(|| "删除".into())
    });
    let left_label = if op == Some(RepoOperation::Rebase) {
        "变基后的基线"
    } else if op.is_none() {
        "工作区一侧"
    } else {
        "当前提交"
    };
    let left_id = if op.is_none() {
        entries[2]
            .map(|(_, oid)| oid[..7].to_string())
            .unwrap_or_else(|| "删除".into())
    } else {
        describe(repo, "HEAD").unwrap_or_else(|| "HEAD".into())
    };
    (
        format!("{left_label} · {left_id}"),
        format!("{label} · {right_id}"),
    )
}

pub fn apply(repo: &Path, path: &str, stamp: &str, resolution: Resolution) -> AppResult<bool> {
    with_repo_lock(repo, || {
        let file = read(repo, path)?;
        if file.stamp != stamp {
            return Err(AppError::invalid("冲突文件已变化，请重新读取后处理"));
        }
        if file.external_only {
            return Err(AppError::invalid("请在外部处理该冲突"));
        }
        let cmd = || git(repo).arg("--literal-pathspecs");
        match resolution {
            Resolution::Left | Resolution::Right => {
                let (flag, side) = if matches!(resolution, Resolution::Left) {
                    ("--ours", &file.left)
                } else {
                    ("--theirs", &file.right)
                };
                if !side.exists {
                    cmd().args(["rm", "-f", "--", path]).run()?;
                    return Ok(true);
                }
                cmd().args(["checkout", flag, "--", path]).run()?;
            }
            Resolution::Text { content } => {
                write_result(repo, path, &file, None, &content)?;
            }
            Resolution::Hunk { index, content } => {
                let hunk = file
                    .hunks
                    .get(index)
                    .ok_or_else(|| AppError::invalid("冲突块已变化"))?;
                if !write_result(repo, path, &file, Some(hunk), &content)? {
                    return Ok(false);
                }
            }
        }
        cmd().args(["add", "-A", "--", path]).run()?;
        Ok(true)
    })
}

fn write_result(
    repo: &Path,
    path: &str,
    file: &ConflictFile,
    hunk: Option<&Hunk>,
    content: &str,
) -> AppResult<bool> {
    let original = file
        .working
        .as_deref()
        .ok_or_else(|| AppError::invalid("当前文件不支持文本编辑"))?;
    if content.contains('\0') || markers::contains_markers(content, file.width) {
        return Err(AppError::invalid("请提供不含冲突标记的文本"));
    }
    let result = if let Some(hunk) = hunk {
        let mut replacement = markers::line_endings(content, &original[hunk.start..hunk.end]);
        if !replacement.is_empty() && hunk.end < original.len() && !replacement.ends_with('\n') {
            replacement.push_str(if original[..hunk.end].ends_with("\r\n") {
                "\r\n"
            } else {
                "\n"
            });
        }
        let mut result = original.to_owned();
        result.replace_range(hunk.start..hunk.end, &replacement);
        result
    } else {
        markers::line_endings(content, original)
    };
    let output = repo.join(path);
    let mut temp = tempfile::NamedTempFile::new_in(output.parent().unwrap())?;
    temp.write_all(result.as_bytes())?;
    temp.as_file()
        .set_permissions(fs::metadata(&output)?.permissions())?;
    temp.persist(&output).map_err(|e| e.error)?;
    Ok(!markers::contains_markers(&result, file.width))
}
