"""Resolve the gateway connection belonging to the client executing this skill."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
from urllib.parse import urlsplit


def _endpoint(value):
    if not isinstance(value, str) or not value.strip():
        raise ValueError("The active provider has no gateway base URL.")
    value = value.strip()
    try:
        parsed = urlsplit(value)
        port = parsed.port
    except ValueError:
        raise ValueError("Invalid gateway URL or port.") from None
    if (parsed.scheme not in {"http", "https"} or not parsed.hostname or
            parsed.username is not None or parsed.password is not None or
            "?" in value or "#" in value or "\\" in value or
            any(ord(c) <= 32 or ord(c) == 127 for c in value)):
        raise ValueError("Provide an HTTP(S) gateway URL without credentials, query or fragment.")
    path = parsed.path.rstrip("/")
    if path.endswith("/v1"):
        path = path[:-3].rstrip("/")
    if port is None:
        port = 443 if parsed.scheme == "https" else 80
    return parsed.scheme, parsed.hostname, port, path


def _pi_value(value, credential_env=None):
    if not isinstance(value, str):
        return None
    if value.startswith("!"):
        # Pi explicitly supports !command in its local credential configuration.
        result = subprocess.run(value[1:], shell=True, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                timeout=10, check=True, text=True)
        return result.stdout.strip()
    def expand(match):
        ref = match.group(1)
        if ref in ("!", "$"):
            return ref
        name = ref.strip("{}")
        resolved = (credential_env or {}).get(name) or os.environ.get(name)
        if not resolved:
            raise ValueError("The environment reference in the Pi provider is unavailable.")
        return resolved
    return re.sub(r"\$(\$|!|\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)", expand, value)


def _pi():
    provider = os.environ.get("PI_PROVIDER")
    if not provider:
        raise ValueError("Pi did not expose its active provider to this tool.")
    directory = Path(os.environ.get("PI_CODING_AGENT_DIR") or Path.home() / ".pi/agent").expanduser()
    config = json.loads((directory / "models.json").read_text())["providers"][provider]
    selected_model = next((m for m in config.get("models", [])
                           if m.get("id") == os.environ.get("PI_MODEL")), {})
    url = selected_model.get("baseUrl") or config.get("baseUrl")
    auth_file = directory / "auth.json"
    stored = json.loads(auth_file.read_text()).get(provider) if auth_file.is_file() else None
    if stored:
        if stored.get("type") != "api_key":
            raise ValueError("The active Pi provider uses OAuth. Supply a paired gateway URL and key.")
        key = _pi_value(stored.get("key"), stored.get("env"))
    else:
        key = _pi_value(config.get("apiKey"))
    return url, key, "Pi"


def _claude():
    return (os.environ.get("ANTHROPIC_BASE_URL"),
            os.environ.get("ANTHROPIC_AUTH_TOKEN") or os.environ.get("ANTHROPIC_API_KEY"), "Claude Code")


def _process_arguments(pid):
    """Read argument boundaries from the Codex process without interpreting shell syntax."""
    if sys.platform == "darwin":
        import ctypes
        libc = ctypes.CDLL(None, use_errno=True)
        mib = (ctypes.c_int * 3)(1, 49, pid)  # CTL_KERN, KERN_PROCARGS2
        size = ctypes.c_size_t()
        if libc.sysctl(mib, 3, None, ctypes.byref(size), None, 0) != 0 or size.value > 8 * 1024 * 1024:
            return []
        buf = ctypes.create_string_buffer(size.value)
        if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) != 0:
            return []
        raw = buf.raw[:size.value]
        argc = int.from_bytes(raw[:4], sys.byteorder)
        # KERN_PROCARGS2 starts with argc, executable path and null padding.
        end = raw.find(b"\0", 4)
        if end < 4 or not 0 < argc < 32000:
            return []
        parts = raw[end:].lstrip(b"\0").split(b"\0", argc)[:argc]
    else:
        parts = Path(f"/proc/{pid}/cmdline").read_bytes().rstrip(b"\0").split(b"\0")
    return [os.fsdecode(arg) for arg in parts]


def _codex_arguments():
    pid = os.getppid()
    if os.name == "nt":
        # Windows command-line quoting is decoded by the OS rather than POSIX shlex.
        import ctypes
        from ctypes import wintypes
        query = (f"$p={pid}; for($i=0;$i -lt 20 -and $p -gt 1;$i++){{"
                 "$r=Get-CimInstance Win32_Process -Filter ('ProcessId='+$p);"
                 "if(!$r){break}; if($r.Name -eq 'codex.exe'){"
                 "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);"
                 "[Console]::Write($r.CommandLine); break}; $p=$r.ParentProcessId}")
        line = subprocess.check_output(["powershell.exe", "-NoProfile", "-Command", query],
                                       stderr=subprocess.DEVNULL, timeout=6).decode("utf-8")
        if line:
            parse = ctypes.windll.shell32.CommandLineToArgvW
            parse.argtypes = (wintypes.LPCWSTR, ctypes.POINTER(ctypes.c_int))
            parse.restype = ctypes.POINTER(wintypes.LPWSTR)
            count = ctypes.c_int()
            argv = parse(line, ctypes.byref(count))
            if argv:
                try:
                    return argv[:count.value]
                finally:
                    ctypes.windll.kernel32.LocalFree(ctypes.cast(argv, ctypes.c_void_p))
    else:
        for _ in range(20):
            if pid <= 1:
                break
            row = subprocess.check_output(["ps", "-p", str(pid), "-o", "ppid=,comm="],
                                          text=True, stderr=subprocess.DEVNULL, timeout=3).strip().split(None, 1)
            if len(row) != 2:
                break
            if Path(row[1]).name == "codex":
                args = _process_arguments(pid)
                if args:
                    return args
                break
            pid = int(row[0])
    raise ValueError("Cannot identify the invoking Codex CLI profile. Supply the gateway URL and key together.")


def _merge(base, patch):
    for key, val in patch.items():
        if isinstance(val, dict) and isinstance(base.get(key), dict):
            _merge(base[key], val)
        else:
            base[key] = val


def _codex_flags(argv):
    profile, overrides = None, []
    args = iter(argv[1:])
    for token in args:
        if token == "--":
            break
        if token in ("-p", "--profile"):
            profile = next(args, "")
        elif token.startswith("--profile="):
            profile = token.partition("=")[2]
        elif token.startswith("-p") and not token.startswith("--"):
            profile = token[2:].lstrip("=")
        elif token in ("-c", "--config"):
            overrides.append(next(args, ""))
        elif token.startswith("--config="):
            overrides.append(token.partition("=")[2])
        elif token.startswith("-c") and not token.startswith("--"):
            overrides.append(token[2:].lstrip("="))
    return profile, overrides


def _codex():
    try:
        import tomllib
    except ImportError:
        try:
            import tomli as tomllib
        except ImportError:
            raise ValueError("Reading Codex configuration needs Python 3.11+ or tomli.") from None
    directory = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex").expanduser()
    profile, overrides = _codex_flags(_codex_arguments())
    base = directory / "config.toml"
    config = tomllib.loads(base.read_text()) if base.is_file() else {}
    if profile:
        if not re.fullmatch(r"[\w.-]+", profile) or profile in {".", ".."}:
            raise ValueError("The Codex profile name could not be resolved.")
        file = directory / f"{profile}.config.toml"
        if file.is_file():
            _merge(config, tomllib.loads(file.read_text()))
        else:
            _merge(config, config["profiles"][profile])
    for override in overrides:
        field, equals, raw = override.partition("=")
        if equals and (field == "model_provider" or field.startswith("model_providers.")):
            try:
                patch = tomllib.loads(override)
            except ValueError:
                patch = tomllib.loads(field + "=" + json.dumps(raw))
            _merge(config, patch)
    provider = config.get("model_provider")
    if not provider:
        raise ValueError("Codex is not running with a configured gateway provider.")
    session = os.environ.get("CODEX_THREAD_ID") or os.environ.get("CODEX_SESSION_ID")
    state = directory / "state_5.sqlite"
    if session and state.is_file():
        with sqlite3.connect(state.resolve().as_uri() + "?mode=ro", uri=True, timeout=2) as conn:
            row = conn.execute("SELECT model_provider FROM threads WHERE id=?", (session,)).fetchone()
        if row and row[0] and row[0] != provider:
            raise ValueError("The active Codex session and the selected profile refer to different providers.")
    active = config.get("model_providers", {}).get(provider, {})
    if active.get("requires_openai_auth"):
        raise ValueError("Codex uses ChatGPT account authentication. Supply a paired gateway URL and key.")
    key = active.get("experimental_bearer_token")
    if not key and active.get("env_key"):
        key = os.environ.get(active["env_key"])
    return active.get("base_url"), key, "Codex CLI"


def _runtime_client():
    env = os.environ
    # More than one marker may exist when one agent launches another. Identify the
    # closest actual client when process information is available in such a shell.
    markers = {
        "pi": env.get("PI_PROVIDER") and (env.get("PI_SESSION_ID") or env.get("PI_MODEL")),
        "claude": env.get("CLAUDECODE") or env.get("CLAUDE_CODE_ENTRYPOINT"),
        "codex": env.get("CODEX_THREAD_ID") or env.get("CODEX_SESSION_ID"),
        "hermes": env.get("HERMES_SESSION_ID"), "dsh": env.get("DSH_SESSION_ID"),
    }
    matches = [name for name, present in markers.items() if present]
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1 and os.name != "nt":
        pid = os.getppid()
        for _ in range(20):
            if pid <= 1:
                break
            try:
                row = subprocess.check_output(["ps", "-p", str(pid), "-o", "ppid=,command="],
                                              text=True, stderr=subprocess.DEVNULL, timeout=3).strip().split(None, 1)
            except (OSError, subprocess.SubprocessError):
                # The dsh workspace sandbox legitimately denies process inspection.
                break
            if len(row) != 2:
                break
            name = row[1].partition(" ")[0].rsplit("/", 1)[-1]
            for client in matches:
                if (name in (client, client + ".exe") or
                        (client == "pi" and ("pi-coding-agent/" in row[1] or name == "pi")) or
                        (client == "dsh" and re.search(r"(?:/|\s)dsh(?:/|\s|$)", row[1])) or
                        (client == "hermes" and re.search(r"(?:/|\s)hermes(?:_cli|/cli\.py|\s|$)", row[1]))):
                    return client
            pid = int(row[0])
    # A shell can retain its launcher's Codex IDs. When process inspection is
    # unavailable, accept only one other client with its own execution context.
    nested = set(matches) - {"codex"}
    if len(nested) == 1:
        current = nested.pop()
        if current == "dsh" and env.get("DSH_SHELL") == "1" and (env.get("DSH_PROFILE") or env.get("DSH_PROFILE_DIR")):
            return current
        if current == "pi" and env.get("PI_MODEL") and env.get("PI_SESSION_ID"):
            return current
        if current == "hermes" and env.get("HERMES_HOME"):
            # The Hermes adapter verifies this exact session against its current routing state.
            return current
        if current == "claude" and env.get("CLAUDECODE") and env.get("ANTHROPIC_BASE_URL"):
            return current
    raise ValueError("Cannot identify the active gateway client. Use --client or supply the gateway URL and key together.")


def _from_client(client):
    if client == "pi":
        return _pi()
    if client == "claude":
        return _claude()
    if client == "codex":
        return _codex()
    if client in ("hermes", "dsh"):
        from session_connections import ConnectionError as SessionConnectionError, hermes_connection, dsh_connection
        try:
            return hermes_connection() if client == "hermes" else dsh_connection()
        except SessionConnectionError as error:
            # These diagnostics are authored by the adapters and contain no provider values.
            raise ValueError(str(error)) from None
    raise ValueError("Unknown gateway client.")


def resolve_connection(args):
    cli_url, cli_key = args.base_url, args.api_key
    env_url = os.environ.get("ANTIGRAVITY_GATEWAY_BASE_URL")
    env_key = os.environ.get("ANTIGRAVITY_GATEWAY_API_KEY")
    url = cli_url or env_url
    checked = _endpoint(url) if url else None
    # An environment key with its own configured URL cannot follow a CLI override
    # to a different installation, including a second tenant on the same host.
    key = cli_key
    if key is None and env_key and ((env_url and checked == _endpoint(env_url)) or (cli_url and not env_url)):
        key = env_key
    if key is not None and (not isinstance(key, str) or any(ord(c) < 32 or ord(c) == 127 for c in key)):
        raise ValueError("Invalid gateway key.")
    if url and key is not None:
        return url, key, "gateway override"
    try:
        client = args.client or _runtime_client()
        active_url, active_key, source = _from_client(client)
        active_endpoint = _endpoint(active_url)
    except (json.JSONDecodeError, KeyError, TypeError, AttributeError, OSError, sqlite3.Error, subprocess.SubprocessError):
        raise ValueError("Cannot resolve the active client's gateway configuration. Supply the gateway URL and key together.") from None
    # TOML and YAML parser errors can include the offending line with a credential.
    except ValueError as error:
        if error.__class__ is not ValueError:
            raise ValueError("Could not parse the active client's gateway configuration.") from None
        raise
    if checked and checked != active_endpoint:
        raise ValueError("The requested gateway differs from the active client. Provide the matching gateway key.")
    if key is None:
        key = active_key
    if not isinstance(key, str) or not key or any(ord(c) < 32 or ord(c) == 127 for c in key):
        raise ValueError("No usable gateway key is available for the active provider.")
    return url or active_url, key, source
