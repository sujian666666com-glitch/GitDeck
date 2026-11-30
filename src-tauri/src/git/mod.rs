//! 共享的 git 基础设施：CLI 调用封装与差异数据结构。
//! 各业务模块（projects / graph / changes）都通过 `runner::git` 执行 git，不要直接用 `Command::new("git")`。

use std::path::Path;

pub mod diff;
pub mod runner;

#[cfg(test)]
pub mod testutil;

pub use diff::FileDiff;
pub use runner::{git, GitOutput, NETWORK_TIMEOUT};

pub(crate) fn apply_ssh_batch_mode(mut cmd: runner::Git, repo_path: &Path) -> runner::Git {
    if std::env::var_os("GIT_SSH_COMMAND").is_none() && std::env::var_os("GIT_SSH").is_none() {
        let has_config = git(repo_path)
            .args(["config", "--get", "core.sshCommand"])
            .output()
            .map(|o| o.success() && !o.stdout.is_empty())
            .unwrap_or(false);
        if !has_config {
            cmd = cmd.env("GIT_SSH_COMMAND", "ssh -o BatchMode=yes");
        }
    }
    cmd
}
