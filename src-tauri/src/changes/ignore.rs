use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;

use super::lock::with_repo_lock;
use crate::error::{AppError, AppResult};
use crate::git::git;

pub(super) fn ignore_local(repo_path: &str, path: &str) -> AppResult<()> {
    let repo = Path::new(repo_path);
    with_repo_lock(repo, || {
        if !needs_rule(repo, path)? {
            return Ok(());
        }
        let exclude = git(repo)
            .args(["rev-parse", "--git-path", "info/exclude"])
            .run()?;
        let exclude = repo.join(exclude.trim_end_matches(['\r', '\n']));
        if let Some(parent) = exclude.parent() {
            fs::create_dir_all(parent)?;
        }
        // 首个换行也能保留没有行尾换行符的已有规则。
        let entry = format!("\n{}\n", literal_pattern(path));
        OpenOptions::new()
            .create(true)
            .append(true)
            .open(exclude)?
            .write_all(entry.as_bytes())?;
        Ok(())
    })
}

fn needs_rule(repo: &Path, path: &str) -> AppResult<bool> {
    if path.is_empty() || path.ends_with('/') || path.contains(['\r', '\n', '\0']) {
        return Err(AppError::invalid("请选择单个文件，忽略规则不支持换行符"));
    }
    let others = git(repo)
        .args([
            "--literal-pathspecs",
            "ls-files",
            "--others",
            "-z",
            "--",
            path,
        ])
        .run_bytes()?;
    if !others
        .split(|&b| b == 0)
        .any(|entry| entry == path.as_bytes())
    {
        return Err(AppError::invalid("仅可忽略当前仓库中的未跟踪文件"));
    }
    // 加 ./ 以便冒号开头的文件名也能按原样传给 check-ignore。
    let matched = git(repo)
        .args(["check-ignore", "-v", "-z", "--stdin"])
        .stdin(format!("./{path}\0"))
        .output()?;
    match matched.code {
        Some(1) => Ok(true),
        Some(0) => {
            let mut fields = matched.stdout.split(|&b| b == 0);
            let source = String::from_utf8_lossy(fields.next().unwrap_or_default());
            let source = Path::new(source.as_ref());
            let pattern = fields.nth(1).unwrap_or_default();
            if !pattern.starts_with(b"!") {
                return Ok(false);
            }
            // 工作树中的 .gitignore 优先于 info/exclude。
            if source.is_relative() && source.ends_with(".gitignore") {
                return Err(AppError::invalid(
                    "仓库的 .gitignore 明确要求包含该文件，本地忽略无法覆盖此规则",
                ));
            }
            Ok(true)
        }
        _ => Err(AppError::Git {
            message: "读取忽略规则失败".into(),
            detail: matched.stderr,
        }),
    }
}

fn literal_pattern(path: &str) -> String {
    let mut pattern = String::from("/");
    for ch in path.chars() {
        if matches!(ch, '\\' | '*' | '?' | '[' | ']' | ' ') {
            pattern.push('\\');
        }
        pattern.push(ch);
    }
    pattern
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::changes::{commit::create_commit, status::get_repo_status};
    use crate::git::testutil::TempRepo;

    #[test]
    fn ignores_only_the_selected_file_even_during_smart_commit() {
        let repo = TempRepo::new();
        let root = repo.path().to_str().unwrap();
        let target = "docs/草稿 [ab].md";
        let other = "docs/草稿 a.md";
        repo.write(target, "local draft");
        repo.write(other, "commit this");
        let exclude = repo.path().join(".git/info/exclude");
        fs::write(&exclude, b"# existing rule\n/old.tmp").unwrap();
        ignore_local(root, target).unwrap();
        let rules = fs::read(&exclude).unwrap();
        assert!(rules.starts_with(b"# existing rule\n/old.tmp\n"));
        ignore_local(root, target).unwrap();
        assert_eq!(fs::read(&exclude).unwrap(), rules);
        let status = get_repo_status(root).unwrap();
        assert_eq!(status.unstaged.len(), 1);
        assert_eq!(status.unstaged[0].path, other);
        create_commit(root, "docs: add note", false).unwrap();
        assert_eq!(repo.git(&["ls-files", "-z"]), format!("{other}\0"));
        assert_eq!(
            fs::read_to_string(repo.path().join(target)).unwrap(),
            "local draft"
        );
        assert!(!repo.path().join(".gitignore").exists());
        assert!(ignore_local(root, other).is_err());
        assert!(ignore_local(root, "missing").is_err());
        assert!(ignore_local(root, "bad\nname").is_err());
        assert_eq!(fs::read(&exclude).unwrap(), rules);
    }

    #[test]
    fn reports_a_higher_priority_negation_without_changing_rules() {
        let repo = TempRepo::new();
        repo.write("notes/.gitignore", "!draft.md\n");
        repo.write("notes/draft.md", "draft");
        let exclude = repo.path().join(".git/info/exclude");
        fs::write(&exclude, "# existing\r\n").unwrap();
        let error = ignore_local(repo.path().to_str().unwrap(), "notes/draft.md").unwrap_err();
        assert!(error.to_string().contains(".gitignore"));
        assert_eq!(fs::read(&exclude).unwrap(), b"# existing\r\n");
    }

    #[test]
    fn locates_the_shared_exclude_file_in_a_linked_worktree() {
        let repo = TempRepo::new();
        repo.commit_all("initial");
        let temp = tempfile::tempdir().unwrap();
        let worktree = temp.path().join("linked");
        let linked = worktree.to_str().unwrap();
        repo.git(&["worktree", "add", "--detach", linked, "HEAD"]);
        fs::write(worktree.join("draft.txt"), "keep").unwrap();
        ignore_local(linked, "draft.txt").unwrap();
        assert!(fs::read_to_string(repo.path().join(".git/info/exclude"))
            .unwrap()
            .contains("/draft.txt\n"));
        assert!(get_repo_status(linked).unwrap().unstaged.is_empty());
        assert!(worktree.join("draft.txt").is_file());
    }

    #[cfg(unix)]
    #[test]
    fn treats_globs_backslashes_and_trailing_spaces_literally() {
        let repo = TempRepo::new();
        let root = repo.path().to_str().unwrap();
        for target in [":pattern*?.txt", "#re\\view ", "!keep[x]"] {
            repo.write(target, "keep");
            ignore_local(root, target).unwrap();
        }
        repo.write(":patternXYZ.txt", "visible");
        let files = get_repo_status(root).unwrap().unstaged;
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, ":patternXYZ.txt");
    }
}
