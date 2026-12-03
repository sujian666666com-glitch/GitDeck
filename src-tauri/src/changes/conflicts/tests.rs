use super::*;
use crate::changes::{
    commit::create_commit, operation::operation_continue, status::get_repo_status,
};
use crate::git::testutil::TempRepo;

const FILE: &str = "docs/说明 [a].md";
fn document(a: &str, b: &str) -> String {
    format!(
        "Heading\n=======\n{a}\ncommon 1\ncommon 2\ncommon 3\ncommon 4\ncommon 5\n{b}\nfooter\n"
    )
}

fn diverge(repo: &TempRepo) {
    repo.write(FILE, &document("base1", "base2"));
    repo.commit_all("base");
    repo.git(&["switch", "-c", "feature"]);
    repo.write(FILE, &document("incoming1", "incoming2"));
    repo.commit_all("feature");
    repo.git(&["switch", "main"]);
    repo.write(FILE, &document("local1", "local2"));
    repo.commit_all("main");
}

fn conflicted(repo: &TempRepo, args: &[&str]) {
    let out = git(repo.path()).args(args).output().unwrap();
    assert!(!out.success(), "expected conflict");
    assert!(!repo.git(&["ls-files", "-u"]).is_empty());
}

#[test]
fn merge_preserves_clean_lines_and_stages_only_after_last_block() {
    let repo = TempRepo::new();
    repo.git(&["config", "merge.conflictStyle", "diff3"]);
    diverge(&repo);
    conflicted(&repo, &["merge", "--no-edit", "feature"]);
    let r = repo.path();
    let original = read(r, FILE).unwrap();
    assert_eq!(original.hunks.len(), 2);
    assert_eq!(original.hunks[0].base.as_deref(), Some("base1\n"));
    assert_eq!(original.hunks[0].left, "local1\n");
    assert!(original.right.label.contains("feature"));
    repo.write("untouched", "local scratch");
    assert!(create_commit(r.to_str().unwrap(), "wrong", false).is_err());
    let first = Resolution::Hunk {
        index: 0,
        content: "combined1".into(),
    };
    assert!(!apply(r, FILE, &original.stamp, first).unwrap());
    assert!(!repo.git(&["ls-files", "-u"]).is_empty());
    let pending = read(r, FILE).unwrap();
    assert_eq!(pending.hunks.len(), 1);
    assert!(apply(r, FILE, &original.stamp, Resolution::Left).is_err());
    let second = Resolution::Hunk {
        index: 0,
        content: pending.hunks[0].right.clone(),
    };
    assert!(apply(r, FILE, &pending.stamp, second).unwrap());
    assert!(repo.git(&["ls-files", "-u"]).is_empty());
    assert_eq!(
        repo.git(&["show", &format!(":{FILE}")]),
        document("combined1", "incoming2")
    );
    assert_eq!(repo.git(&["ls-files", "--", "untouched"]), "");
    assert_eq!(detect_operation(r), Some(RepoOperation::Merge));
    operation_continue(r.to_str().unwrap()).unwrap();
    assert_eq!(
        repo.git(&["log", "-1", "--format=%P"])
            .split_whitespace()
            .count(),
        2
    );
}

#[test]
fn rebase_and_cherry_pick_keep_index_roles_and_continue_on_request() {
    for (cmd, op) in [
        ("rebase", RepoOperation::Rebase),
        ("cherry-pick", RepoOperation::CherryPick),
    ] {
        let repo = TempRepo::new();
        diverge(&repo);
        conflicted(&repo, &[cmd, "feature"]);
        let r = repo.path();
        let detail = read(r, FILE).unwrap();
        let left = if cmd == "rebase" {
            "incoming1\n"
        } else {
            "local1\n"
        };
        assert_eq!(detail.hunks[0].left, left);
        assert!(apply(
            r,
            FILE,
            &detail.stamp,
            Resolution::Text {
                content: document("new1", "new2")
            }
        )
        .unwrap());
        assert_eq!(detect_operation(r), Some(op));
        operation_continue(r.to_str().unwrap()).unwrap();
        assert_eq!(
            repo.git(&["show", &format!("HEAD:{FILE}")]),
            document("new1", "new2")
        );
    }
}

#[test]
fn delete_modify_and_binary_conflicts_use_the_actual_git_stages() {
    let repo = TempRepo::new();
    let r = repo.path();
    repo.write("a", "base");
    repo.write("b", "\0base");
    repo.commit_all("base");
    repo.git(&["switch", "-c", "feature"]);
    repo.git(&["rm", "a"]);
    repo.write("b", "\0other");
    repo.commit_all("incoming");
    repo.git(&["switch", "main"]);
    repo.write("a", "changed");
    repo.write("b", "\0local");
    repo.commit_all("main");
    conflicted(&repo, &["merge", "--no-edit", "feature"]);
    let deleted = read(r, "a").unwrap();
    assert!(!deleted.right.exists);
    assert!(apply(r, "a", &deleted.stamp, Resolution::Right).unwrap());
    assert!(!r.join("a").exists());
    let binary = read(r, "b").unwrap();
    assert!(binary.working.is_none());
    assert!(apply(r, "b", &binary.stamp, Resolution::Right).unwrap());
    assert_eq!(fs::read(r.join("b")).unwrap(), b"\0other");
}

#[test]
fn stash_conflict_detects_external_edits_and_keeps_the_stash() {
    let repo = TempRepo::new();
    let r = repo.path();
    repo.write("a", "base\n");
    repo.commit_all("base");
    repo.write("a", "stash\n");
    repo.git(&["stash", "push"]);
    repo.write("a", "main\n");
    repo.commit_all("main");
    conflicted(&repo, &["stash", "apply"]);
    let old = read(r, "a").unwrap();
    assert!(detect_operation(r).is_none());
    repo.write("a", "external edit\n");
    assert!(apply(r, "a", &old.stamp, Resolution::Right).is_err());
    let new = read(r, "a").unwrap();
    assert!(apply(
        r,
        "a",
        &new.stamp,
        Resolution::Text {
            content: new.working.clone().unwrap()
        }
    )
    .unwrap());
    assert_eq!(repo.git(&["show", ":a"]), "external edit\n");
    assert!(!repo.git(&["stash", "list"]).is_empty());
    assert!(get_repo_status(r.to_str().unwrap())
        .unwrap()
        .conflicted
        .is_empty());
}

#[test]
fn custom_markers_and_crlf_keep_surrounding_text_exact() {
    let input = "a\r\n<<<<<<<<<< A\r\nx\r\n==========\r\ny\r\n>>>>>>>>>> B\r\nz";
    let parsed = markers::hunks(input, 10);
    assert_eq!(parsed.len(), 1);
    assert_eq!(&input[..parsed[0].start], "a\r\n");
    assert_eq!(parsed[0].right, "y\r\n");
    assert_eq!(&input[parsed[0].end..], "z");
    assert_eq!(markers::line_endings("a\nb\n", input), "a\r\nb\r\n");
}

#[test]
fn revert_conflicts_offer_the_parent_of_the_reverted_commit() {
    let repo = TempRepo::new();
    repo.write("a", "first\n");
    repo.commit_all("first");
    repo.write("a", "second\n");
    let reverted = repo.commit_all("second");
    repo.write("a", "third\n");
    repo.commit_all("third");
    conflicted(&repo, &["revert", "--no-edit", &reverted]);
    let file = read(repo.path(), "a").unwrap();
    assert_eq!(detect_operation(repo.path()), Some(RepoOperation::Revert));
    assert_eq!(file.hunks[0].right, "first\n");
    assert!(file.right.label.contains("还原的父版本"));
    assert!(apply(repo.path(), "a", &file.stamp, Resolution::Right).unwrap());
    operation_continue(repo.path().to_str().unwrap()).unwrap();
    assert_eq!(repo.git(&["show", "HEAD:a"]), "first\n");
}

#[test]
fn ai_reads_selected_hunk_and_custom_instruction_without_writing() {
    use crate::changes::types::CommitAiConfig;
    use serde_json::{json, Value};
    use std::io::{BufRead, BufReader, Read};
    use std::net::TcpListener;
    use std::thread;
    use std::time::Duration;

    let repo = TempRepo::new();
    diverge(&repo);
    conflicted(&repo, &["merge", "--no-edit", "feature"]);
    let file = read(repo.path(), FILE).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}/v1", listener.local_addr().unwrap());
    let server = thread::spawn(move || {
        for custom in [false, true] {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut reader = BufReader::new(&socket);
            let mut headers = String::new();
            while !headers.ends_with("\r\n\r\n") {
                assert!(reader.read_line(&mut headers).unwrap() > 0);
            }
            let size: usize = headers
                .to_lowercase()
                .lines()
                .find_map(|l| {
                    l.strip_prefix("content-length: ")
                        .and_then(|n| n.parse().ok())
                })
                .unwrap();
            let mut buf = vec![0; size];
            reader.read_exact(&mut buf).unwrap();
            let request: Value = serde_json::from_slice(&buf).unwrap();
            let context: Value =
                serde_json::from_str(request["messages"][1]["content"].as_str().unwrap()).unwrap();
            assert_eq!(context["文件"], FILE);
            assert_eq!(context["冲突"]["左侧"], "local1\n");
            let options = if custom {
                assert_eq!(context["instruction"], "合并两种设置");
                json!([{"kind":"text","label":"合并","content":"merged\n"}])
            } else {
                json!([{"kind":"left","label":"保留原设置"},{"kind":"right","label":"采用新设置"}])
            };
            let answer = json!({"question":"采用哪种设置？","explanation":"两侧更改了同一项。","options":options});
            let response =
                json!({"choices":[{"message":{"content":answer.to_string()}}]}).to_string();
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}",
                response.len()
            )
            .unwrap();
        }
    });
    for instruction in [None, Some("合并两种设置")] {
        let request = serde_json::from_value(
            json!({"path":FILE,"stamp":file.stamp,"index":0,"instruction":instruction}),
        )
        .unwrap();
        let config = CommitAiConfig {
            base_url: base.clone(),
            api_key: "test".into(),
            model: "fixture".into(),
        };
        let answer = ask(repo.path(), request, config).unwrap();
        let json = serde_json::to_value(answer).unwrap();
        assert_eq!(
            json["options"].as_array().unwrap().len(),
            if instruction.is_some() { 1 } else { 2 }
        );
        assert_eq!(read(repo.path(), FILE).unwrap().stamp, file.stamp);
    }
    server.join().unwrap();
}

#[test]
fn three_way_patch_uses_am_continue() {
    let repo = TempRepo::new();
    diverge(&repo);
    let patch = git(repo.path())
        .args(["format-patch", "--stdout", "-1", "feature"])
        .run_bytes()
        .unwrap();
    let result = git(repo.path())
        .args(["am", "--3way"])
        .stdin(patch)
        .output()
        .unwrap();
    assert!(!result.success());
    assert_eq!(detect_operation(repo.path()), Some(RepoOperation::Am));
    let f = read(repo.path(), FILE).unwrap();
    apply(repo.path(), FILE, &f.stamp, Resolution::Right).unwrap();
    operation_continue(repo.path().to_str().unwrap()).unwrap();
    assert!(detect_operation(repo.path()).is_none());
    assert_eq!(
        repo.git(&["show", &format!("HEAD:{FILE}")]),
        document("incoming1", "incoming2")
    );
}
