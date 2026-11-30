#!/usr/bin/python3
"""Receive a GitDeck release on the VPS through the dedicated SSH key."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tarfile
import tempfile

ROOT = Path("/var/lib/gitdeck-releases")
BASE = "https://sujian.online/downloads/gitdeck"
VERSION = r"(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}"


def receive(stream, stage, version):
    prefix = f"GitDeck_{version}"
    dmg, mac, win = f"{prefix}_aarch64.dmg", f"{prefix}_aarch64.app.tar.gz", f"{prefix}_x64-setup.exe"
    names = {dmg, mac, win, mac + ".sig", win + ".sig", "latest.json", "SHA256SUMS"}
    seen = set()
    with tarfile.open(fileobj=stream, mode="r|") as archive:
        for entry in archive:
            if not entry.isfile() or entry.name not in names or entry.name in seen:
                raise ValueError("发布包中包含非预期文件")
            seen.add(entry.name)
            with (stage / entry.name).open("xb") as out:
                shutil.copyfileobj(archive.extractfile(entry), out)
    if seen != names:
        raise ValueError("发布包不完整")
    sums = {}
    for line in (stage / "SHA256SUMS").read_text().splitlines():
        digest, name = line.split("  ", 1)
        sums[name] = digest
    for name in names - {"SHA256SUMS"}:
        if sums.get(name) != hashlib.sha256((stage / name).read_bytes()).hexdigest():
            raise ValueError(f"校验失败：{name}")
    manifest = json.loads((stage / "latest.json").read_text())
    if manifest["version"] != version:
        raise ValueError("清单版本不匹配")
    for platform, update, installer in [("darwin-aarch64", mac, dmg), ("windows-x86_64", win, win)]:
        url = f"{BASE}/{version}/"
        sig = (stage / (update + ".sig")).read_text().strip()
        if not sig or manifest["platforms"][platform] != {"url": url + update, "signature": sig}:
            raise ValueError(f"{platform} 的更新地址或签名不匹配")
        if manifest["installers"][platform] != url + installer:
            raise ValueError(f"{platform} 的安装包地址不匹配")


def promote(root, stage, commit, version):
    dest = root / version
    latest = root / "latest.json"
    with (root / ".publish.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if latest.exists():
            current = json.loads(latest.read_text())["version"]
            if tuple(map(int, current.split("."))) > tuple(map(int, version.split("."))):
                raise ValueError(f"线上版本 {current} 高于 {version}")
        if dest.exists():
            receipt = dest / "commit.txt"
            if not receipt.exists() or receipt.read_text().strip() != commit:
                raise ValueError(f"版本 {version} 已被使用")
        else:
            (stage / "commit.txt").write_text(commit + "\n")
            stage.chmod(0o755)
            stage.rename(dest)
        # 重跑沿用已发布包的签名，版本目录永远先于全局清单可用。
        with tempfile.NamedTemporaryFile(dir=root, prefix=".latest-", delete=False) as temp:
            temp.write((dest / "latest.json").read_bytes())
        os.chmod(temp.name, 0o644)
        os.replace(temp.name, latest)


def main():
    command = os.environ.get("SSH_ORIGINAL_COMMAND", "")
    match = re.fullmatch(rf"(publish|verify) ({VERSION}) ([0-9a-f]{{40}})", command)
    if not match:
        raise ValueError("无效的发布命令")
    mode, version, commit = match.groups()
    os.umask(0o022)
    with tempfile.TemporaryDirectory(dir=ROOT, prefix=".incoming-") as tmp:
        work = Path(tmp)
        stage = work / "package"
        stage.mkdir()
        receive(sys.stdin.buffer, stage, version)
        promote(ROOT if mode == "publish" else work, stage, commit, version)
    print(f"{mode}: GitDeck {version} ({commit[:8]})")


if __name__ == "__main__":
    main()
