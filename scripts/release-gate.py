"""Resolve a release tag to a commit already present on the release branch."""
import json
import os
import re
import subprocess
from pathlib import Path


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def resolve():
    if os.environ["GITHUB_REF"] != "refs/heads/main":
        raise SystemExit("发布工作流必须在 main 上运行")
    tag = os.environ["RELEASE_TAG"]
    expected = os.environ["EXPECTED_SHA"]
    if not tag and not expected:
        return "verify", git("rev-parse", "HEAD"), json.loads(Path("package.json").read_text())["version"]

    number = r"(0|[1-9][0-9]*)"
    match = re.fullmatch(rf"v?{number}\.{number}(?:\.{number})?", tag)
    if not match or not re.fullmatch(r"[0-9a-f]{40}", expected):
        raise SystemExit("需要稳定版本标签及其推送时的提交 SHA")
    commit = git("rev-parse", "--verify", f"refs/tags/{tag}^{{commit}}")
    if commit != git("rev-parse", "--verify", f"{expected}^{{commit}}"):
        raise SystemExit("标签已移动")
    subprocess.run(["git", "merge-base", "--is-ancestor", commit, "origin/main"], check=True)
    return "publish", commit, ".".join(part or "0" for part in match.groups())


if __name__ == "__main__":
    mode, commit, version = resolve()
    print(f"mode={mode}\ncommit={commit}\nversion={version}")
