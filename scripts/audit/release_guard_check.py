"""Check both retired release entries in a temporary project with no real release tools."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile


def find_shell():
    if os.name == "nt":
        git = shutil.which("git")
        if git:
            shell = Path(git).resolve().parent.parent / "usr/bin/bash.exe"
            if shell.is_file():
                return str(shell)
        return None
    return shutil.which("bash") or shutil.which("sh")


project = Path(sys.argv[1] if len(sys.argv) > 1 else ".").resolve()
if len(sys.argv) > 2 and sys.argv[2] != "fixed":
    sys.exit("This test runs only the retired entries in the current project.")
node = Path(shutil.which("node") or sys.exit("Node.js is required")).resolve()
npm = Path(shutil.which("npm.cmd" if os.name == "nt" else "npm") or sys.exit("npm is required")).resolve()
npm_cli = next((path for path in (
    npm, npm.parent / "node_modules/npm/bin/npm-cli.js", node.parent / "node_modules/npm/bin/npm-cli.js",
    node.parent.parent / "lib/node_modules/npm/bin/npm-cli.js",
) if path.name == "npm-cli.js" and path.is_file()), None)
if not npm_cli:
    sys.exit("Could not locate the installed npm-cli.js")

with tempfile.TemporaryDirectory(prefix="yuanqin-release-guard-") as where:
    tmp = Path(where)
    tools = tmp / "bin"
    tools.mkdir()
    fixture = tmp / "project"
    (fixture / "scripts").mkdir(parents=True)
    script = fixture / "scripts/release.sh"
    shutil.copy2(project / "scripts/release.sh", script)
    release = json.loads((project / "package.json").read_text(encoding="utf-8"))["scripts"]["release"]
    (fixture / "package.json").write_text(json.dumps({"scripts": {"release": release}}), encoding="utf-8")
    # Supply node for the npm alias. All four tools once used to publish are inert.
    try:
        os.link(node, tools / node.name)
    except OSError:
        shutil.copy2(node, tools / node.name)
    calls = tmp / "calls"
    for tool in ("git", "gh", "sed", "cargo"):
        stub = tools / tool
        stub.write_text('#!/bin/sh\nprintf "%s\\n" "${0##*/}" >> "$FIXTURE_CALLS"\nexit 9\n', encoding="utf-8", newline="\n")
        stub.chmod(0o755)
        if os.name == "nt":
            stub.with_suffix(".cmd").write_text(f'@echo {tool}>>"%FIXTURE_CALLS%"\n@exit /b 9\n', encoding="ascii")
    bash_env = tmp / "bash-env"
    bash_env.write_text('export PATH="$PWD/../bin"\n', encoding="utf-8", newline="\n")
    env = {key: os.environ[key] for key in ("SystemRoot", "ComSpec", "WINDIR", "PATHEXT", "TMP", "TEMP", "LANG") if key in os.environ}
    env.update(PATH=str(tools), HOME=where, USERPROFILE=where, APPDATA=where, LOCALAPPDATA=where,
               FIXTURE_CALLS=calls.as_posix(), BASH_ENV=bash_env.as_posix(), npm_config_cache=str(tmp / "npm-cache"),
               npm_config_update_notifier="false", npm_config_offline="true")
    commands = [("npm", [str(node), str(npm_cli), "run", "release", "--", "0.9.9"])]
    shell = find_shell()
    if shell:
        commands.insert(0, ("shell", [shell, "scripts/release.sh", "0.9.9"]))
    else:
        lines = [line.strip() for line in script.read_text(encoding="utf-8").splitlines()
                 if line.strip() and not line.lstrip().startswith("#")]
        assert len(lines) == 2 and lines[1] == "exit 2"
        assert re.fullmatch(r"printf '%s\\n' '[^']*docs/开发\.md[^']*' >&2", lines[0])
        print("Direct shell entry checked statically. No local POSIX shell was found.")
    notices = set()
    for name, argv in commands:
        calls.write_text("", encoding="utf-8")
        result = subprocess.run(argv, cwd=fixture, env=env, capture_output=True, encoding="utf-8", errors="replace", timeout=25)
        notice = result.stderr.strip()
        recorded = calls.read_text(encoding="utf-8").splitlines()
        print(json.dumps({"entry": name, "exit": result.returncode, "calls": recorded, "stderr": notice}, ensure_ascii=False))
        assert result.returncode == 2 and "docs/开发.md" in notice, (result.returncode, result.stdout, notice)
        assert not recorded, recorded
        notices.add(notice)
    assert len(notices) == 1, notices
