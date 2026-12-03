use super::lock::with_repo_lock;
use super::status::detect_operation;
use super::types::RepoOperation;
use crate::error::{AppError, AppResult};
use crate::git::git;
use std::path::Path;

pub fn operation_continue(repo_path: &str) -> AppResult<()> {
    run_operation(repo_path, "--continue")
}

pub fn operation_abort(repo_path: &str) -> AppResult<()> {
    run_operation(repo_path, "--abort")
}

fn run_operation(repo_path: &str, action: &str) -> AppResult<()> {
    with_repo_lock(repo_path, || {
        let repo = Path::new(repo_path);
        let command = match detect_operation(repo) {
            Some(RepoOperation::Merge) => "merge",
            Some(RepoOperation::Rebase) => "rebase",
            Some(RepoOperation::CherryPick) => "cherry-pick",
            Some(RepoOperation::Revert) => "revert",
            Some(RepoOperation::Am) => "am",
            None => return Err(AppError::invalid("当前没有进行中的操作")),
        };
        git(repo)
            .args([command, action])
            .env("GIT_EDITOR", "true")
            .run()?;
        Ok(())
    })
}
