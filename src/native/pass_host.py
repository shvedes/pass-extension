#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Native messaging host for the "Pass" Firefox extension.

Speaks the Chrome/Firefox native messaging protocol over stdio (4-byte
little-endian length prefix + UTF-8 JSON) and translates requests into `pass`
CLI invocations.  All commands are executed with an argument list (never a
shell), so entry names cannot be used for command injection.

Only the browser process that is whitelisted in the host manifest can connect;
the manifest is installed by install.sh.
"""

import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
from pathlib import Path

HOST_NAME = "org.passwordstore.passfirefox"
CONFIG_FILE = os.environ.get(
    "PASS_FF_CONFIG", os.path.expanduser("~/.config/pass-firefox/store.json")
)
LOG_FILE = Path(os.environ.get("PASS_FF_LOG_FILE") or Path(CONFIG_FILE).with_name("host.log"))
DEBUG = bool(os.environ.get("PASS_FF_DEBUG"))

# Timeouts per action.  `show` may prompt for a GPG passphrase, so be generous.
DEFAULT_TIMEOUT = 30
TIMEOUTS = {
    "show": 180,
    "otp": 180,
    "insert": 180,
    "append": 180,
    "init": 180,
    "grep": 120,
    "git": 180,
}


def log(message):
    if not DEBUG:
        return
    try:
        LOG_FILE.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
        with os.fdopen(os.open(LOG_FILE, flags, 0o600), "a", encoding="utf-8") as handle:
            handle.write("[pass-host] " + str(message) + "\n")
    except Exception:
        pass


def read_message():
    """Read one native-messaging message from stdin; None means EOF."""
    header = sys.stdin.buffer.read(4)
    if not header:
        return None
    if len(header) < 4:
        raise ValueError("Truncated message header")
    length = struct.unpack("<I", header)[0]
    if length > 50 * 1024 * 1024:
        raise ValueError("Message too large")
    chunks = []
    remaining = length
    while remaining > 0:
        chunk = sys.stdin.buffer.read(remaining)
        if not chunk:
            raise ValueError("Unexpected end of message stream")
        chunks.append(chunk)
        remaining -= len(chunk)
    return json.loads(b"".join(chunks).decode("utf-8"))


def write_message(obj):
    payload = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    if len(payload) > 1024 * 1024:
        payload = json.dumps({"id": obj["id"], "ok": False,
                              "error": "The vault response is too large for the browser bridge."}).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(payload)))
    sys.stdout.buffer.write(payload)
    sys.stdout.buffer.flush()


def configured_store():
    """Store directory chosen in the UI, persisted across browser restarts."""
    try:
        with open(CONFIG_FILE, encoding="utf-8") as handle:
            value = json.load(handle).get("storeDir")
        if isinstance(value, str) and value:
            return os.path.abspath(os.path.expanduser(value))
    except (OSError, ValueError, AttributeError):
        pass
    return None


def save_store_dir(path):
    path = os.path.abspath(os.path.expanduser(path))
    if not os.path.isdir(path):
        raise RuntimeError("Not a directory: %s" % path)
    config = Path(CONFIG_FILE)
    config.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=config.parent, encoding="utf-8", delete=False) as handle:
        temporary = Path(handle.name)
        try:
            json.dump({"storeDir": path}, handle, indent=2)
            handle.close()
            temporary.replace(config)
        finally:
            temporary.unlink(missing_ok=True)
    return path


def store_dir():
    """Find the store pass actually uses, even when Firefox lacks our shell env."""
    configured = configured_store() or os.environ.get("PASSWORD_STORE_DIR")
    if configured:
        return os.path.abspath(os.path.expanduser(configured))

    xdg = os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share")
    candidates = [
        os.path.expanduser("~/.password-store"),
        os.path.join(xdg, "password-store"),
        os.path.expanduser("~/.local/share/password-store"),
    ]
    seen = set()
    for candidate in candidates:
        path = os.path.abspath(candidate)
        if path in seen:
            continue
        seen.add(path)
        if os.path.isdir(path):
            return path
    return os.path.abspath(candidates[0])


def run(args, input_text=None, timeout=DEFAULT_TIMEOUT, check=True, extra_env=None):
    """Run a command with an argument vector; never use a shell."""
    log("run: %s" % args[0])
    env = os.environ.copy()
    # Make every child use the store we are showing in the UI, even when the
    # browser process did not inherit PASSWORD_STORE_DIR from the user's shell.
    env["PASSWORD_STORE_DIR"] = store_dir()
    # Helps gpg-agent/pinentry when launched from a browser without a TTY.
    env.setdefault("GPG_TTY", "/dev/tty")
    if extra_env:
        env.update(extra_env)
    try:
        if input_text is None:
            # Never let a child read the native-messaging stdin stream.
            proc = subprocess.run(
                args,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=timeout,
                env=env,
            )
        else:
            proc = subprocess.run(
                args,
                input=input_text.encode("utf-8"),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=timeout,
                env=env,
            )
    except FileNotFoundError:
        raise RuntimeError("Command not found: %s" % args[0])
    except subprocess.TimeoutExpired:
        raise RuntimeError("Command timed out after %ss: %s" % (timeout, args[0]))

    stdout = proc.stdout.decode("utf-8", "replace")
    stderr = proc.stderr.decode("utf-8", "replace")
    log("  exit=%s" % proc.returncode)
    if check and proc.returncode != 0:
        detail = stderr.strip() or stdout.strip() or "no details"
        raise RuntimeError("%s failed (exit %s): %s" % (args[0], proc.returncode, detail))
    return {
        "code": proc.returncode,
        "stdout": stdout,
        "stderr": stderr,
    }


def run_pass(args, input_text=None, timeout=DEFAULT_TIMEOUT, extra_env=None):
    if shutil.which("pass") is None:
        raise RuntimeError(
            "`pass` is not installed or not on PATH for the browser process. "
            "Install it (e.g. `sudo apt install pass`) and restart the browser."
        )
    return run(["pass"] + list(args), input_text=input_text, timeout=timeout,
               extra_env=extra_env)


def split_secret(text):
    """pass format: first line = password, remaining lines = extra metadata."""
    normalized = text.replace("\r\n", "\n").rstrip("\n")
    lines = normalized.split("\n")
    password = lines[0] if lines else ""
    extra = "\n".join(lines[1:]) if len(lines) > 1 else ""
    return {"password": password, "extra": extra, "raw": normalized}


def safe_name(name):
    if not isinstance(name, str) or not name.strip():
        raise ValueError("An entry name is required")
    if "\x00" in name:
        raise ValueError("Invalid entry name")
    name = name.strip()
    path = Path(name)
    if path.anchor or not path.parts or ".." in path.parts:
        raise ValueError("An entry path inside the vault is required")
    return name


def string_list(value, label):
    if value is None:
        return []
    if isinstance(value, str):
        return [value]
    if isinstance(value, list) and all(isinstance(v, str) for v in value):
        return value
    raise ValueError("%s must be a string or an array of strings" % label)


# ---------------------------------------------------------------------------
# Action handlers
# ---------------------------------------------------------------------------

def vault_is_git(root):
    if not Path(root).is_dir() or not shutil.which("git"):
        return False
    try:
        result = run(["git", "-C", str(root), "rev-parse", "--show-toplevel"],
                     timeout=5, check=False)
        return result["code"] == 0 and Path(result["stdout"].rstrip("\n")).resolve() == Path(root).resolve()
    except (OSError, RuntimeError):
        return False


def gpg_listing(*args):
    return run(["gpg", "--batch", "--with-colons", "--fixed-list-mode", *args],
               timeout=5, check=False)


def encryption_keys(output, secret=False):
    """Read primary fingerprints with a usable encryption key or subkey."""
    keys = []
    key = None
    usable = False
    for line in output.splitlines():
        fields = line.split(":")
        kind = fields[0]
        if kind in ("pub", "sec"):
            key = {"fingerprint": "", "label": ""}
            usable = False
        if key is None:
            continue
        if kind in ("pub", "sec", "sub", "ssb"):
            if kind in ("pub", "sec") and (
                fields[1] in ("e", "r", "d", "i") or "D" in fields[11]
            ):
                key = None
                continue
            if (fields[1] not in ("e", "r", "d", "i") and "e" in fields[11]
                    and (not secret or fields[14] != "#")):
                usable = True
        elif kind == "fpr" and not key["fingerprint"]:
            key["fingerprint"] = fields[9]
        elif kind == "uid" and not key["label"] and fields[1] not in ("e", "r", "i"):
            key["label"] = fields[9].replace(r"\x3a", ":")
        if usable and key["fingerprint"] and (not keys or keys[-1] is not key):
            keys.append(key)
    return keys


def vault_setup(root, pass_path, gpg_path):
    if not pass_path:
        return {"state": "missing-pass"}
    if not gpg_path:
        return {"state": "missing-gpg"}
    try:
        keyfile = root / ".gpg-id"
        override = os.environ.get("PASSWORD_STORE_KEY", "").split()
        recipients = override or [
            recipient for line in (keyfile.read_text(encoding="utf-8").splitlines()
                                   if keyfile.is_file() else [])
            if (recipient := line.split("#", 1)[0].strip())
        ]
        if recipients:
            missing = []
            has_private_key = False
            for recipient in recipients:
                public = gpg_listing("--list-keys", "--", recipient)
                if not encryption_keys(public["stdout"]):
                    missing.append(recipient)
                if not has_private_key:
                    secret = gpg_listing("--list-secret-keys", "--", recipient)
                    has_private_key = bool(encryption_keys(secret["stdout"], secret=True))
            if missing:
                return {"state": "missing-public", "recipients": missing}
            return {"state": "ready" if has_private_key else "missing-private"}
        if os.path.lexists(keyfile) or any(p.is_file() for p in root.rglob("*.gpg")):
            return {"state": "missing-recipients"}
        listing = gpg_listing("--list-secret-keys")
        if listing["code"] != 0:
            return {"state": "check-failed"}
        keys = encryption_keys(listing["stdout"], secret=True)
        return {"state": "new-vault", "keys": keys} if keys else {"state": "missing-keypair"}
    except (OSError, RuntimeError, UnicodeError):
        return {"state": "check-failed"}


def action_info(_msg):
    root = Path(store_dir())
    pass_path = shutil.which("pass")
    gpg_path = shutil.which("gpg")
    version = ""
    if pass_path:
        result = run(["pass", "version"], timeout=10, check=False)
        match = re.search(r"v?\d+\.\d+(?:\.\d+)?", result["stdout"] + result["stderr"])
        version = match.group(0) if match else ""

    extensions = {"otp": False}
    if pass_path:
        try:
            probe = run(["pass", "otp", "help"], timeout=5, check=False,
                        extra_env={"PASSWORD_STORE_DIR": str(root)})
            combined = (probe["stdout"] + probe["stderr"]).lower()
            extensions["otp"] = (
                "usage" in combined
                and "otp" in combined
                and not any(message in combined for message in (
                    "not a command", "not a pass command", "not a valid command"
                ))
            )
        except (OSError, RuntimeError):
            pass

    return {
        "storeDir": str(root),
        "homeDir": os.path.expanduser("~"),
        "storeExists": root.is_dir(),
        "isGitRepo": vault_is_git(root),
        "passPath": pass_path,
        "passVersion": version,
        "gpgPath": gpg_path,
        "setup": vault_setup(root, pass_path, gpg_path),
        "extensions": extensions,
        "hostName": HOST_NAME,
    }


def action_list(_msg):
    root = Path(store_dir())
    folders = []
    entries = []
    for current, directories, files in os.walk(root):
        directory = Path(current)
        directories[:] = [
            name for name in directories
            if not name.startswith(".") and not (directory / name).is_symlink()
        ]
        folders.extend((directory / name).relative_to(root).as_posix() for name in directories)
        for file in files:
            if file.startswith(".") or not file.endswith(".gpg"):
                continue
            path = directory / file
            name = path.relative_to(root).as_posix().removesuffix(".gpg")
            try:
                stat = path.stat()
                mtime = int(stat.st_mtime)
                size = int(stat.st_size)
            except OSError:
                mtime = 0
                size = 0
            entries.append({"path": name, "mtime": mtime, "size": size})
    entries.sort(key=lambda item: item["path"].lower())
    folders.sort(key=str.lower)
    return {"storeDir": str(root), "homeDir": os.path.expanduser("~"),
            "entries": entries, "folders": folders}


def action_show(msg):
    name = safe_name(msg.get("name"))
    root = store_dir()
    if msg.get("storeDir") not in (None, root):
        raise RuntimeError("The password store changed. Refresh the vault and try again.")
    result = run_pass(["show", "--", name], timeout=TIMEOUTS["show"],
                      extra_env={"PASSWORD_STORE_DIR": root})
    return split_secret(result["stdout"])


def action_otp(msg):
    name = safe_name(msg.get("name"))
    if name.startswith("-"):
        name = "./" + name
    result = run_pass(["otp", name], timeout=TIMEOUTS["otp"])
    return {"otp": result["stdout"].strip()}


def entry_collision(root, name):
    path = Path(name)
    if path.anchor or ".." in path.parts:
        raise ValueError("An entry path inside the vault is required")
    return os.path.lexists(os.path.join(root, name.rstrip("/") + ".gpg"))


def action_create_folder(msg):
    name = safe_name(msg.get("name"))
    if name.startswith(".") or "/" in name or "\\" in name or Path(name).anchor:
        raise ValueError("Enter a visible folder name without any slashes")
    root = Path(store_dir())
    if msg.get("storeDir") not in (None, str(root)):
        raise RuntimeError("The password store changed. Reopen Create Folder and try again.")
    parent = Path(msg.get("parent") or "")
    if parent.anchor or any(part.startswith(".") for part in parent.parts):
        raise ValueError("Choose a parent folder inside the vault")
    base = root.resolve()
    directory = (base / parent).resolve()
    if not directory.is_relative_to(base) or not directory.is_dir():
        raise RuntimeError("The parent folder is no longer available")
    path = (directory / name).relative_to(base).as_posix()
    if entry_collision(base, path):
        raise RuntimeError("An entry already uses that name")
    try:
        (directory / name).mkdir(mode=0o700)
    except FileExistsError:
        raise RuntimeError("A folder or file already uses that name") from None
    return {"path": path}


def action_entry_exists(msg):
    root = store_dir()
    if msg.get("storeDir") not in (None, root):
        return {"exists": False}
    return {"exists": entry_collision(root, safe_name(msg.get("name")))}


def action_insert(msg):
    name = safe_name(msg.get("name"))
    value = msg.get("value")
    if not isinstance(value, str):
        raise ValueError("Value must be a string")
    root = store_dir()
    if msg.get("storeDir") not in (None, root):
        raise RuntimeError("The password store changed. Reopen New file and try again.")
    force = msg.get("force", True)
    # pass can skip its overwrite prompt for piped input.
    if not force and entry_collision(root, name):
        return {"exists": True, "storeDir": root}
    args = ["insert", "--multiline"]
    if force:
        args.append("--force")
    args.extend(["--", name])
    run_pass(args, input_text=value + "\n", timeout=TIMEOUTS["insert"],
             extra_env={"PASSWORD_STORE_DIR": root})
    return {"saved": name}


def action_append(msg):
    name = safe_name(msg.get("name"))
    value = msg.get("value")
    if not isinstance(value, str):
        raise ValueError("Value must be a string")
    # pass has no append flag: read the current entry then write it back.
    current = run_pass(["show", "--", name], timeout=TIMEOUTS["show"])["stdout"]
    combined = current.rstrip("\n") + "\n" + value.strip("\n") + "\n"
    run_pass(["insert", "--multiline", "--force", "--", name],
             input_text=combined, timeout=TIMEOUTS["append"])
    return {"saved": name}


def action_remove(msg):
    name = safe_name(msg.get("name"))
    args = ["rm"]
    if msg.get("recursive"):
        args.append("--recursive")
    if msg.get("force", True):
        args.append("--force")
    run_pass(args + ["--", name], timeout=TIMEOUTS.get("remove", DEFAULT_TIMEOUT))
    return {"removed": name}


def action_rename(msg):
    src = safe_name(msg.get("src"))
    dest = safe_name(msg.get("dest"))
    root = store_dir()
    args = ["mv"]
    if msg.get("force", True):
        args.append("--force")
    # With piped input, pass can overwrite even without --force.
    elif entry_collision(root, dest) or (Path(root) / dest).is_dir():
        raise RuntimeError("An entry or folder already uses that name")
    run_pass(args + ["--", src, dest], timeout=DEFAULT_TIMEOUT,
             extra_env={"PASSWORD_STORE_DIR": root})
    return {"moved": src, "to": dest}


def action_copy_entry(msg):
    src = safe_name(msg.get("src"))
    dest = safe_name(msg.get("dest"))
    args = ["cp"]
    if msg.get("force", True):
        args.append("--force")
    run_pass(args + ["--", src, dest], timeout=DEFAULT_TIMEOUT)
    return {"copied": src, "to": dest}


def action_find(msg):
    query = msg.get("query")
    if not isinstance(query, str) or not query:
        raise ValueError("A search query is required")
    result = run_pass(["find", query], timeout=DEFAULT_TIMEOUT)
    lines = []
    for raw in result["stdout"].splitlines():
        line = re.sub(r"\x1b\[[0-9;]*m", "", raw).strip()
        if not line or line == "Search Results:" or line.startswith("Search Terms:"):
            continue
        # pass prints a tree using box-drawing characters; keep just the path.
        line = re.sub(r"^[│├└─\s]+", "", line).strip()
        if line:
            lines.append(line)
    return {"query": query, "matches": lines}


def action_grep(msg):
    query = msg.get("query")
    if not isinstance(query, str) or not query:
        raise ValueError("A search query is required")
    options = string_list(msg.get("options"), "options")
    if any(option != "-i" for option in options):
        raise ValueError("Unsupported grep option")
    result = run_pass(["grep", "--color=never", *options, "--", query], timeout=TIMEOUTS["grep"])
    output = re.sub(r"\x1b\[[0-9;]*m", "", result["stdout"])
    return {"query": query, "output": output}


def action_git(msg):
    args = string_list(msg.get("args"), "args")
    if args not in (["pull"], ["push"], ["status"]):
        raise ValueError("Choose Git Pull, Push, or Status")
    root = store_dir()
    if not vault_is_git(root):
        if msg.get("optional"):
            return {"skipped": True}
        raise RuntimeError("This vault is not a Git repository")
    result = run_pass(["git", *args], timeout=TIMEOUTS["git"],
                      extra_env={"PASSWORD_STORE_DIR": root})
    return {"output": result["stdout"] + result["stderr"]}


def action_git_remote(_msg):
    root = store_dir()
    available = bool(shutil.which("git"))
    url = ""
    if available and vault_is_git(root):
        result = run(["git", "-C", root, "config", "--local", "--null", "--get-all", "remote.origin.url"],
                     check=False)
        if result["code"] == 0:
            url = result["stdout"].split("\x00", 1)[0]
    return {"available": available, "url": url}


def action_set_git_remote(msg):
    root = store_dir()
    if msg.get("storeDir") != root:
        raise RuntimeError("The password store changed. Reopen Settings and try again.")
    new_store = msg.get("newStoreDir")
    if new_store is not None:
        if not isinstance(new_store, str) or not new_store.strip():
            raise ValueError("A directory path is required")
        root = os.path.abspath(os.path.expanduser(new_store))
    if not shutil.which("git"):
        raise RuntimeError("Git is not installed or isn’t on the browser’s PATH.")
    url = msg.get("url")
    if (not isinstance(url, str) or not url.strip()
            or any(ord(char) < 32 or ord(char) == 127 for char in url)
            or re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*::", url.strip())):
        raise ValueError("Enter an SSH, HTTPS, or local Git remote URL.")
    url = url.strip()
    if not vault_is_git(root):
        if not Path(root).is_dir() or not (
                (Path(root) / ".gpg-id").is_file() or os.environ.get("PASSWORD_STORE_KEY", "").strip()):
            raise RuntimeError("Set up the password vault before initializing Git.")
        run_pass(["git", "init"], timeout=TIMEOUTS["git"],
                 extra_env={"PASSWORD_STORE_DIR": root})
        if not vault_is_git(root):
            raise RuntimeError("Could not initialize the vault’s Git repository.")

    git = ["git", "-C", root]
    remotes = run([*git, "remote"])["stdout"].splitlines()
    if "origin" in remotes:
        run([*git, "remote", "set-url", "--", "origin", url])
    else:
        tracking = run([*git, "config", "--get", "push.autoSetupRemote"], check=False)
        if tracking["code"] == 1:
            run([*git, "config", "--local", "push.autoSetupRemote", "true"])
        run([*git, "remote", "add", "--", "origin", url])
    if new_store is not None:
        save_store_dir(root)
    return {}


def action_init(msg):
    root = store_dir()
    if msg.get("storeDir") != root:
        raise RuntimeError("The password store changed. Refresh the vault and try again.")
    setup = vault_setup(Path(root), shutil.which("pass"), shutil.which("gpg"))
    if setup["state"] != "new-vault":
        raise RuntimeError("Only a new, unconfigured vault can be set up here. Refresh the vault to see its current status.")
    key = msg.get("fingerprint")
    if key not in {item["fingerprint"] for item in setup["keys"]}:
        raise ValueError("Choose an available GPG encryption key")
    result = run_pass(["init", "--", key], timeout=TIMEOUTS["init"],
                      extra_env={"PASSWORD_STORE_DIR": root})
    return {"output": result["stdout"] + result["stderr"]}


def action_choose_store(msg):
    """Open an OS folder picker for either browser."""
    commands = []
    if sys.platform == "darwin":
        commands.append([
            "osascript", "-e",
            'try\nreturn POSIX path of (choose folder with prompt "Choose password store")\n'
            'on error number -128\nreturn ""\nend try'
        ])
    elif sys.platform.startswith("win"):
        commands.append(["powershell", "-NoProfile", "-Command",
                         'Add-Type -AssemblyName System.Windows.Forms; '
                         '$d=New-Object System.Windows.Forms.FolderBrowserDialog; '
                         'if($d.ShowDialog() -eq "OK"){Write-Output $d.SelectedPath}'])
    else:
        start_dir = store_dir()
        if not os.path.isdir(start_dir):
            start_dir = os.path.expanduser("~")
        if shutil.which("zenity"):
            commands.append(["zenity", "--file-selection", "--directory",
                             "--title=Choose password store", "--filename=" + os.path.join(start_dir, "")])
        if shutil.which("kdialog"):
            commands.append(["kdialog", "--getexistingdirectory", start_dir])
        if shutil.which("yad"):
            commands.append(["yad", "--file", "--directory",
                             "--title=Choose password store", "--filename=" + os.path.join(start_dir, "")])

    # Browser-launched processes often lack DISPLAY even on a graphical session.
    picker_env = {}
    if sys.platform.startswith("linux") and not os.environ.get("DISPLAY") and not os.environ.get("WAYLAND_DISPLAY"):
        for number in range(0, 4):
            if os.path.exists("/tmp/.X11-unix/X%d" % number):
                picker_env["DISPLAY"] = ":%d" % number
                break
        picker_env.setdefault("DISPLAY", ":0")
    if sys.platform.startswith("linux") and not os.environ.get("XAUTHORITY"):
        auth = os.path.join(os.path.expanduser("~"), ".Xauthority")
        if os.path.exists(auth):
            picker_env["XAUTHORITY"] = auth
    if sys.platform.startswith("linux") and not os.environ.get("DBUS_SESSION_BUS_ADDRESS"):
        bus = "/run/user/%d/bus" % os.getuid()
        if os.path.exists(bus):
            picker_env["DBUS_SESSION_BUS_ADDRESS"] = "unix:path=" + bus

    for command in commands:
        try:
            result = run(command, timeout=150, check=False, extra_env=picker_env)
        except (RuntimeError, OSError):
            continue
        if result["code"] == 0:
            path = result["stdout"].removesuffix("\n").removesuffix("\r")
            if not path:
                return {"cancelled": True}
            return {"storeDir": path if msg.get("pickOnly") else save_store_dir(path)}
        if command[0] in ("zenity", "kdialog", "yad"):
            stderr = result["stderr"]
            # Dialog toolkits can print warnings even when Cancel was clicked.
            # Display and argument errors can share the same exit status.
            launch_failed = re.search(
                r"(?:cannot|can't|failed to) open display|could not connect to display|"
                r"platform plugin|failed to initialize|(?:unknown|unrecognized) option|"
                r"option.*not available", stderr, re.IGNORECASE
            )
            if result["code"] == 1 and not launch_failed:
                return {"cancelled": True}
            if result["code"] == 255 and not stderr.strip():
                return {"cancelled": True}
            if command[0] == "yad" and result["code"] == 252:
                return {"cancelled": True}
    hint = " Install zenity, kdialog, or yad." if not commands else ""
    raise RuntimeError("Could not open the folder picker." + hint + " Enter the store path in Settings.")


def action_set_store(msg):
    path = msg.get("path")
    if not isinstance(path, str) or not path.strip():
        raise ValueError("A directory path is required")
    return {"storeDir": save_store_dir(path)}


def action_gpg_status(_msg):
    """Report whether the GPG key for this store can sign without a prompt."""
    root = Path(store_dir())
    key_id = ""
    keyfile = root / ".gpg-id"
    if keyfile.is_file():
        try:
            key_id = next(iter(keyfile.read_text(encoding="utf-8").splitlines()), "").strip()
        except (OSError, UnicodeError):
            pass
    if not key_id or shutil.which("gpg") is None:
        return {"unlocked": None, "keyId": key_id, "state": "unknown"}

    env = os.environ.copy()
    env["GPG_TTY"] = ""
    for variable in ("DISPLAY", "WAYLAND_DISPLAY"):
        env.pop(variable, None)
    try:
        proc = subprocess.run(
            ["gpg", "--batch", "--pinentry-mode", "error", "--yes", "--quiet", "--local-user", key_id,
             "--output", os.devnull, "--sign", os.devnull],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=4,
            env=env,
        )
        unlocked = proc.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        unlocked = False
    return {
        "unlocked": unlocked,
        "keyId": key_id,
        "state": "unlocked" if unlocked else "locked",
    }


HANDLERS = {
    "info": action_info,
    "chooseStore": action_choose_store,
    "setStore": action_set_store,
    "gpgStatus": action_gpg_status,
    "list": action_list,
    "createFolder": action_create_folder,
    "show": action_show,
    "otp": action_otp,
    "entryExists": action_entry_exists,
    "insert": action_insert,
    "append": action_append,
    "remove": action_remove,
    "rename": action_rename,
    "copyEntry": action_copy_entry,
    "find": action_find,
    "grep": action_grep,
    "init": action_init,
    "git": action_git,
    "gitRemote": action_git_remote,
    "setGitRemote": action_set_git_remote,
}


def handle(message):
    action = message.get("action")
    handler = HANDLERS.get(action)
    if handler is None:
        raise ValueError("Unknown action: %s" % action)
    return handler(message)


def main():
    log("native host started (pid %s)" % os.getpid())
    while True:
        try:
            message = read_message()
        except ValueError:
            log("bad message")
            break
        if message is None:
            break
        msg_id = message.get("id") if isinstance(message, dict) else None
        try:
            if not isinstance(message, dict):
                raise ValueError("Native requests must be objects")
            data = handle(message)
            response = {"id": msg_id, "ok": True, "data": data}
        except Exception as exc:  # noqa: BLE001 - report all errors to the UI
            log("error: %s" % type(exc).__name__)
            response = {"id": msg_id, "ok": False, "error": str(exc)}
        write_message(response)


if __name__ == "__main__":
    main()
