use std::path::Path;

use super::refs::{git_error, require_commit};
use crate::error::{AppError, AppResult};
use crate::git::{apply_ssh_batch_mode, git, NETWORK_TIMEOUT};

pub(super) fn remotes(repo: &Path) -> AppResult<Vec<String>> {
    Ok(git(repo)
        .arg("remote")
        .run()?
        .lines()
        .map(str::to_owned)
        .collect())
}

fn tag_ref(repo: &Path, name: &str) -> AppResult<String> {
    let reference = format!("refs/tags/{name}");
    if name.starts_with('-')
        || !git(repo)
            .args(["check-ref-format", &reference])
            .output()?
            .success()
    {
        return Err(AppError::invalid("标签名称无效"));
    }
    Ok(reference)
}

pub(super) fn create(repo: &Path, hash: &str, name: &str, message: &str) -> AppResult<()> {
    let reference = tag_ref(repo, name)?;
    let commit = require_commit(repo, hash)?;
    let mut cmd = git(repo).arg("tag").env("GIT_EDITOR", "true");
    if !message.trim().is_empty() {
        cmd = cmd.args(["-a", "-m", message]);
    }
    let out = cmd.args(["--", name, &commit]).output()?;
    if out.success() {
        return Ok(());
    }
    if git(repo)
        .args(["show-ref", "--verify", "--quiet", &reference])
        .output()?
        .success()
    {
        return Err(AppError::invalid(format!("本地已存在标签 {name}")));
    }
    Err(git_error("创建标签失败，请检查 Git 身份和签名配置", &out))
}

pub(super) fn push(repo: &Path, name: &str, remote: &str) -> AppResult<()> {
    let reference = tag_ref(repo, name)?;
    if !remotes(repo)?.iter().any(|item| item == remote) {
        return Err(AppError::invalid("请选择已配置的远程仓库"));
    }
    // 显式 refspec 和 --no-follow-tags 保证即使用户配置了 push.followTags，也只推送选中的标签。
    let cmd = git(repo)
        .args(["push", "--porcelain", "--no-follow-tags", "--", remote])
        .arg(format!("{reference}:{reference}"))
        .timeout(NETWORK_TIMEOUT);
    let out = apply_ssh_batch_mode(cmd, repo).output()?;
    if out.success() {
        return Ok(());
    }
    if out
        .stdout_text()
        .lines()
        .any(|line| line.starts_with("!\t") && line.contains("(already exists)"))
    {
        return Err(AppError::invalid(format!(
            "{remote} 已有不同的同名标签 {name}"
        )));
    }
    Err(git_error(
        &format!("推送标签到 {remote} 失败，请检查远程权限和连接"),
        &out,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::testutil::TempRepo;

    #[test]
    fn tags_the_selected_commit_and_never_moves_an_existing_tag() {
        let repo = TempRepo::new();
        let first = repo.commit_all("first");
        let second = repo.commit_all("second");
        create(repo.path(), &first, "v1.0", "第一版").unwrap();
        create(repo.path(), &second, "checkpoints/ready", "").unwrap();
        assert_eq!(
            repo.git(&["cat-file", "-t", "refs/tags/v1.0"]).trim(),
            "tag"
        );
        assert!(repo
            .git(&["cat-file", "-p", "refs/tags/v1.0"])
            .contains("第一版"));
        assert_eq!(
            repo.git(&["cat-file", "-t", "refs/tags/checkpoints/ready"])
                .trim(),
            "commit"
        );
        for name in ["-f", "bad..name", "some:branch", ""] {
            assert!(create(repo.path(), &first, name, "").is_err());
        }
        assert!(create(repo.path(), &second, "v1.0", "").is_err());
        assert_eq!(repo.git(&["rev-parse", "v1.0^{commit}"]).trim(), first);
        assert_eq!(repo.git(&["rev-parse", "HEAD"]).trim(), second);
    }

    #[test]
    fn only_pushes_the_selected_tag_and_rejects_remote_conflicts() {
        let repo = TempRepo::new();
        let remote = tempfile::tempdir().unwrap();
        let path = repo.path();
        let remote_path = remote.path().to_str().unwrap();
        git(remote.path()).args(["init", "--bare"]).run().unwrap();
        let first = repo.commit_all("first");
        let second = repo.commit_all("second");
        assert!(remotes(path).unwrap().is_empty());
        repo.git(&["remote", "add", "releases", remote_path]);
        assert_eq!(remotes(path).unwrap(), ["releases"]);
        repo.git(&["config", "push.followTags", "true"]);
        repo.git(&["branch", "v1.0", &first]);
        create(path, &first, "unpublished", "another tag").unwrap();
        create(path, &second, "v1.0", "release").unwrap();
        assert!(push(path, "v1.0", remote_path).is_err());
        push(path, "v1.0", "releases").unwrap();
        push(path, "v1.0", "releases").unwrap();
        assert_eq!(
            git(remote.path())
                .args(["for-each-ref", "--format=%(refname)"])
                .run()
                .unwrap()
                .trim(),
            "refs/tags/v1.0"
        );
        repo.git(&["tag", "-d", "v1.0"]);
        create(path, &first, "v1.0", "").unwrap();
        assert!(push(path, "v1.0", "releases").is_err());
        assert_eq!(repo.git(&["rev-parse", "refs/tags/v1.0"]).trim(), first);
        assert_eq!(
            git(remote.path())
                .args(["rev-parse", "refs/tags/v1.0^{commit}"])
                .run()
                .unwrap()
                .trim(),
            second
        );
    }
}
