#!/usr/bin/env python3
"""Protocol smoke test for native/pass_host.py without Firefox or a real GPG key.

Creates a stub `pass` on PATH, creates fake *.gpg files, spawns the native host,
and exchanges native-messaging frames with it.
"""
import json
import os
import struct
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HOST = ROOT / "src" / "native" / "pass_host.py"

STUB_PASS = r'''#!/bin/sh
echo "$@" >> "$PASS_STUB_LOG"
case "$1" in
  version) echo "============================================"; echo "= pass: the standard unix password manager ="; echo "=                  v1.7.4                  =";;
  show)
    echo "s3cr3t"
    echo "username: alice"
    echo "url: https://example.com"
    ;;
  otp) echo "123456";;
  insert|rm|mv|cp|init) cat >/dev/null 2>&1 || true; echo OK;;
  find) echo "Search Results:"; echo "├── foo/bar"; echo "└── baz";;
  grep) echo "foo/bar:s3cr3t";;
  git) echo "Git $2";;
  *) echo "stub pass: $*" ;;
esac
exit 0
'''

FINGERPRINT = "1234567890ABCDEF1234567890ABCDEF12345678"
STUB_GPG = f'''#!/bin/sh
case "$*" in
  *--list-secret-keys*)
    [ -f "$PASSWORD_STORE_DIR/no-secret" ] && exit 0
    printf '%s\\n' 'sec:u:255:22:1234567890ABCDEF:1::::::scESC:::+::'
    ;;
  *--list-keys*)
    [ -f "$PASSWORD_STORE_DIR/no-public" ] && exit 0
    printf '%s\\n' 'pub:u:255:22:1234567890ABCDEF:1::::::scESC:::::'
    ;;
  *) exit 1;;
esac
printf '%s\\n' 'fpr:::::::::{FINGERPRINT}:'
printf '%s\\n' 'uid:u::::::::Test User <test@example.com>:'
case "$*" in
  *--list-secret-keys*) printf '%s\\n' 'ssb:u:255:18:0123456789ABCDEF:1::::::e:::+::';;
  *--list-keys*) printf '%s\\n' 'sub:u:255:18:0123456789ABCDEF:1::::::e:::::';;
esac
'''


def send(proc, message):
    payload = json.dumps(message).encode("utf-8")
    proc.stdin.write(struct.pack("<I", len(payload)) + payload)
    proc.stdin.flush()
    header = proc.stdout.read(4)
    if len(header) < 4:
        raise RuntimeError("host closed the connection")
    length = struct.unpack("<I", header)[0]
    return json.loads(proc.stdout.read(length).decode("utf-8"))


def main():
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        store = tmp / "store"
        (store / "work").mkdir(parents=True)
        (store / "foo").mkdir()
        (store / "foo" / "bar.gpg").write_bytes(b"x")
        (store / "baz.gpg").write_bytes(b"x")
        (store / "work" / "mail.gpg").write_bytes(b"x")
        (store / ".hidden.gpg").write_bytes(b"x")

        bindir = tmp / "bin"
        bindir.mkdir()
        stub = bindir / "pass"
        stub.write_text(STUB_PASS)
        stub.chmod(0o755)
        gpg = bindir / "gpg"
        gpg.write_text(STUB_GPG)
        gpg.chmod(0o755)
        git = bindir / "git"
        git.write_text('#!/bin/sh\n[ -d "$2/.git" ] && printf "%s\\n" "$2"\n')
        git.chmod(0o755)
        zenity = bindir / "zenity"
        zenity.write_text(
            '#!/bin/sh\n'
            '[ "$1" = "--file-selection" ] && [ "$2" = "--directory" ] || exit 2\n'
            'if [ -f "$PASS_CHOOSE_DIR/cancel-picker" ]; then\n'
            '  echo "Gtk-WARNING: Unable to acquire the address of the accessibility bus" >&2\n'
            '  exit 1\n'
            'fi\n'
            'printf "%s\\n" "$PASS_CHOOSE_DIR"\n'
        )
        zenity.chmod(0o755)
        log = tmp / "pass.log"

        env = os.environ.copy()
        env["PATH"] = str(bindir) + os.pathsep + env["PATH"]
        env["PASSWORD_STORE_DIR"] = str(store)
        env["PASS_STUB_LOG"] = str(log)
        env["PASS_FF_CONFIG"] = str(tmp / "host-config.json")
        env["PASS_CHOOSE_DIR"] = str(store / "work")
        env["PASS_FF_DEBUG"] = "1"
        env["PASS_FF_LOG_FILE"] = str(tmp / "native.log")
        env.pop("PASSWORD_STORE_KEY", None)

        proc = subprocess.Popen(
            [sys.executable, str(HOST)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
        )

        failures = []

        def check(name, condition, detail=""):
            status = "PASS" if condition else "FAIL"
            print(f"[{status}] {name}" + (f" — {detail}" if detail and not condition else ""))
            if not condition:
                failures.append(name)

        try:
            r = send(proc, {"id": 1, "action": "list"})
            paths = [e["path"] for e in r["data"]["entries"]]
            check("list", r["ok"] and paths == ["baz", "foo/bar", "work/mail"], str(paths))

            r = send(proc, {"id": 38, "action": "createFolder", "name": "archive",
                            "storeDir": str(store)})
            check("create folder at vault root",
                  r["ok"] and r["data"]["path"] == "archive" and (store / "archive").is_dir(), str(r))
            r = send(proc, {"id": 39, "action": "createFolder", "parent": "archive", "name": "empty"})
            check("create a nested folder", r["ok"] and r["data"]["path"] == "archive/empty", str(r))
            r = send(proc, {"id": 40, "action": "list"})
            check("the vault lists empty folders",
                  r["ok"] and r["data"]["folders"] == ["archive", "archive/empty", "foo", "work"], str(r))
            r = send(proc, {"id": 41, "action": "createFolder", "name": "archive"})
            check("create folder rejects an existing folder", not r["ok"], str(r))
            r = send(proc, {"id": 42, "action": "createFolder", "name": "baz"})
            check("create folder rejects an existing entry name", not r["ok"], str(r))
            r = send(proc, {"id": 43, "action": "createFolder", "parent": "..", "name": "outside"})
            check("create folder rejects a parent outside the vault", not r["ok"], str(r))

            r = send(proc, {"id": 2, "action": "show", "name": "foo/bar"})
            check("show", r["ok"] and r["data"]["password"] == "s3cr3t" and
                  r["data"]["extra"] == "username: alice\nurl: https://example.com", str(r))
            r = send(proc, {"id": 44, "action": "show", "name": "foo/bar", "storeDir": str(store / "work")})
            check("show cannot read after switching vaults", not r["ok"], str(r))

            r = send(proc, {"id": 3, "action": "insert", "name": "foo/bar", "value": "pw", "force": False})
            check("insert reports a collision without invoking pass",
                  r["ok"] and r["data"]["exists"] and r["data"]["storeDir"] == str(store)
                  and not any(line.startswith("insert ") for line in log.read_text().splitlines()), str(r))

            r = send(proc, {"id": 23, "action": "entryExists", "name": "foo/bar", "storeDir": str(store)})
            check("live check finds an entry in the selected folder", r["ok"] and r["data"]["exists"], str(r))
            r = send(proc, {"id": 24, "action": "entryExists", "name": "bar", "storeDir": str(store)})
            check("live check matches the full path", r["ok"] and not r["data"]["exists"], str(r))

            r = send(proc, {"id": 4, "action": "insert", "name": "new", "value": "pw\nuser: x", "force": False})
            check("insert", r["ok"] and r["data"]["saved"] == "new", str(r))

            r = send(proc, {"id": 21, "action": "insert", "name": "foo/bar",
                            "value": "pw", "force": True, "storeDir": str(store)})
            check("confirmed overwrite uses --force",
                  r["ok"] and "insert --multiline --force -- foo/bar" in log.read_text(), str(r))

            r = send(proc, {"id": 22, "action": "insert", "name": "foo/bar",
                            "value": "pw", "force": True, "storeDir": str(store / "work")})
            check("overwrite rejects a different vault", not r["ok"], str(r))

            r = send(proc, {"id": 6, "action": "remove", "name": "foo", "recursive": True})
            check("remove", r["ok"], str(r))

            r = send(proc, {"id": 7, "action": "rename", "src": "a", "dest": "b"})
            check("rename", r["ok"], str(r))

            for dest in ("baz", "work"):
                r = send(proc, {"id": 37, "action": "rename", "src": "foo/bar",
                                "dest": dest, "force": False})
                check("rename refuses existing destination " + dest, not r["ok"], str(r))

            r = send(proc, {"id": 8, "action": "find", "query": "foo"})
            check("find", r["ok"] and "foo/bar" in r["data"]["matches"], str(r))

            r = send(proc, {"id": 9, "action": "grep", "query": "s3cr3t", "options": ["-i"]})
            check("grep", r["ok"] and "foo/bar" in r["data"]["output"], str(r))
            r = send(proc, {"id": 45, "action": "grep", "query": "-pattern", "options": ["-i"]})
            check("grep separates the search pattern from options",
                  r["ok"] and "grep --color=never -i -- -pattern" in log.read_text(), str(r))

            r = send(proc, {"id": 11, "action": "command", "args": ["help"]})
            check("raw command is unavailable", not r["ok"], str(r))

            r = send(proc, {"id": 12, "action": "info"})
            check("info", r["ok"] and r["data"]["passVersion"] == "v1.7.4", str(r))
            check("existing entries without recipients get guidance",
                  r["data"]["setup"]["state"] == "missing-recipients", str(r))

            r = send(proc, {"id": 13, "action": "definitely-not-an-action"})
            check("unknown action is reported", not r["ok"] and r["id"] == 13, str(r))

            r = send(proc, {"id": 14, "action": "show", "name": ""})
            check("empty name is rejected", not r["ok"], str(r))
            r = send(proc, {"id": 46, "action": "remove", "name": ".", "recursive": True})
            check("the vault root cannot be removed as an entry", not r["ok"], str(r))

            r = send(proc, {"id": 19, "action": "chooseStore", "pickOnly": True})
            check("chooseStore returns the selected folder",
                  r["ok"] and r["data"]["storeDir"] == str(store / "work"), str(r))
            check("Browse leaves the saved configuration alone",
                  not Path(env["PASS_FF_CONFIG"]).exists())

            (store / "work" / "cancel-picker").touch()
            r = send(proc, {"id": 20, "action": "chooseStore", "pickOnly": True})
            check("chooseStore reports cancellation even with toolkit warnings",
                  r["ok"] and r["data"]["cancelled"], str(r))

            r = send(proc, {"id": 16, "action": "setStore", "path": str(store)})
            check("setStore", r["ok"] and r["data"]["storeDir"] == str(store), str(r))

            r = send(proc, {"id": 17, "action": "gpgStatus"})
            check("gpgStatus without key id", r["ok"] and r["data"]["state"] == "unknown", str(r))

            (store / ".gpg-id").write_text(FINGERPRINT + "\n")
            r = send(proc, {"id": 25, "action": "info"})
            check("configured encryption keypair is ready",
                  r["ok"] and r["data"]["setup"]["state"] == "ready", str(r))
            (store / "no-secret").touch()
            r = send(proc, {"id": 26, "action": "info"})
            check("a public-only recipient needs its private key",
                  r["ok"] and r["data"]["setup"]["state"] == "missing-private", str(r))
            (store / "no-public").touch()
            r = send(proc, {"id": 27, "action": "info"})
            check("a missing public recipient is reported",
                  r["ok"] and r["data"]["setup"]["recipients"] == [FINGERPRINT], str(r))
            r = send(proc, {"id": 28, "action": "init", "storeDir": str(store),
                            "fingerprint": FINGERPRINT})
            check("setup refuses to reinitialize an existing vault", not r["ok"], str(r))

            r = send(proc, {"id": 29, "action": "git", "args": ["pull"], "optional": True})
            check("automatic Git sync skips non-Git vaults", r["ok"] and r["data"]["skipped"], str(r))
            r = send(proc, {"id": 47, "action": "git", "args": ["push"]})
            check("manual Git sync requires a Git vault", not r["ok"], str(r))
            (store / ".git").mkdir()
            r = send(proc, {"id": 36, "action": "info"})
            check("store info enables Git controls", r["ok"] and r["data"]["isGitRepo"], str(r))
            r = send(proc, {"id": 30, "action": "git", "args": ["status"]})
            check("Git Status is available", r["ok"] and r["data"]["output"].strip() == "Git status", str(r))
            r = send(proc, {"id": 31, "action": "git", "args": ["log"]})
            check("arbitrary Git commands are unavailable", not r["ok"], str(r))

            empty = store / "empty"
            empty.mkdir()
            send(proc, {"id": 32, "action": "setStore", "path": str(empty)})
            (empty / "no-secret").touch()
            r = send(proc, {"id": 33, "action": "info"})
            check("a new vault without keys gets setup guidance",
                  r["ok"] and r["data"]["setup"]["state"] == "missing-keypair", str(r))
            (empty / "no-secret").unlink()
            r = send(proc, {"id": 34, "action": "info"})
            check("a new vault offers usable encryption keys",
                  r["ok"] and r["data"]["setup"]["keys"][0]["fingerprint"] == FINGERPRINT, str(r))
            r = send(proc, {"id": 35, "action": "init", "storeDir": str(empty),
                            "fingerprint": FINGERPRINT})
            check("setup initializes a new vault with the chosen key", r["ok"], str(r))

            invocations = log.read_text().splitlines()
            check("argv safety (no shell metacharacters)", all(
                ";" not in line and "&&" not in line for line in invocations
            ), str(invocations))
            diagnostics = Path(env["PASS_FF_LOG_FILE"]).read_text(encoding="utf-8")
            check("debug logs omit vault data and search terms",
                  "s3cr3t" not in diagnostics and "foo/bar" not in diagnostics)
        finally:
            proc.stdin.close()
            proc.wait(timeout=5)

        print()
        if failures:
            print("Failures: " + ", ".join(failures))
            return 1
        print("All native-host protocol tests passed.")
        return 0


if __name__ == "__main__":
    sys.exit(main())
