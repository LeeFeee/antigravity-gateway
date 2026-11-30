"""Resolve the calling Hermes or dsh session's configured gateway connection."""
import json
import os
import re
import shutil
import sqlite3
import subprocess
from pathlib import Path


class ConnectionError(ValueError):
    """User-facing diagnostic without configuration values or credentials."""


def _output(argv, data=None):
    return subprocess.run(argv, input=data, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, check=True, timeout=12).stdout


def _yaml(data):
    try:
        import yaml
    except ImportError:
        # dsh ships the yaml package. Other Unix installs often provide Psych.
        anchor = os.environ.get("DSH_INSTALL_DIR")
        node = os.environ.get("DSH_NODE_EXECUTABLE") or shutil.which("node")
        if anchor and node:
            js = ("const fs=require('fs');const y=require(require.resolve('yaml',"
                  "{paths:[process.argv[1]]}));process.stdout.write(JSON.stringify("
                  "y.parse(fs.readFileSync(0,'utf8'))))")
            try:
                return json.loads(_output([node, "-e", js, anchor], data))
            except subprocess.SubprocessError:
                pass
        ruby = shutil.which("ruby")
        if ruby:
            return json.loads(_output([ruby, "-rjson", "-rpsych", "-e",
                                       "print JSON.generate(Psych.safe_load(STDIN.read, aliases: true))"], data))
        raise ConnectionError("读取客户端配置需要 YAML 解析器。")
    try:
        return yaml.safe_load(data)
    except yaml.YAMLError:
        raise ConnectionError("客户端 YAML 配置无法解析。") from None


def _safe_source(func):
    def read():
        try:
            return func()
        except ConnectionError:
            raise
        except sqlite3.Error:
            raise ValueError("无法只读打开 Hermes 会话数据库或读取路由。") from None
        except Exception:
            # Native parsers and subprocess errors can include lines containing credentials.
            raise ValueError(f"无法确定 {func.__name__.split('_')[0]} 当前会话的网关地址和对应凭据。") from None
    return read


def _hermes_env_value(home, ref):
    if not isinstance(ref, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z_0-9]*", ref):
        raise ConnectionError("Hermes 连接的凭据引用格式无法解析。")
    value = os.environ.get(ref)
    if value:
        return value
    path = home / ".env"
    if not path.is_file():
        return None
    # Read only the requested reference from the selected profile. A child tool
    # can receive a filtered environment even though Hermes resolved this reference.
    try:
        from dotenv import dotenv_values
    except ImportError:
        node = shutil.which("node")
        if not node:
            raise ConnectionError("读取 Hermes profile 的 .env 需要 python-dotenv 或支持 util.parseEnv 的 Node。")
        script = ("const fs=require('node:fs');const env=require('node:util').parseEnv("
                  "fs.readFileSync(0,'utf8'));process.stdout.write(env[process.argv[1]]??'')")
        return _output([node, "-e", script, ref], path.read_bytes()).decode()
    return dotenv_values(path).get(ref)


def _clean_url(url):
    return str(url or "").rstrip("/")


@_safe_source
def hermes_connection():
    home = Path(os.environ.get("HERMES_HOME") or Path.home() / ".hermes")
    sid = os.environ["HERMES_SESSION_ID"]
    with sqlite3.connect((home / "state.db").resolve().as_uri() + "?mode=ro", uri=True, timeout=1) as db:
        row = db.execute("SELECT model_config, billing_provider, billing_base_url FROM sessions WHERE id=?", (sid,)).fetchone()
    if not row:
        raise ConnectionError("当前 Hermes 会话没有已登记的连接记录。")
    runtime = json.loads(row[0] or "{}")
    route = runtime.get("gateway_runtime") or runtime
    # The first model call records the billing route before tools run. Hermes writes
    # gateway_runtime later in the turn. Keep each provider and URL as an atomic pair.
    if route.get("provider") or route.get("base_url"):
        provider, url = route.get("provider"), route.get("base_url")
    else:
        provider, url = row[1], row[2]
    provider = str(provider or "").removeprefix("custom:")
    url = _clean_url(url)
    config = _yaml((home / "config.yaml").read_bytes())
    providers = dict(config.get("providers") or {})
    for entry in config.get("custom_providers") or []:
        if isinstance(entry, dict) and entry.get("name"):
            providers[entry.get("provider_key") or entry["name"]] = entry
    if provider == "custom" and isinstance(config.get("model"), dict) and config["model"].get("base_url"):
        providers.setdefault("custom", config["model"])
    choices = []
    for name, entry in providers.items():
        if not isinstance(entry, dict) or entry.get("enabled") is False:
            continue
        if provider not in (name, "custom"):
            continue
        addr = _clean_url(entry.get("base_url") or entry.get("api"))
        if addr and (url == addr or (not url and provider == name)):
            choices.append((addr, entry))
    if len(choices) != 1:
        raise ConnectionError("Hermes 当前会话的 provider 和地址无法唯一对应到已配置连接。")
    address, entry = choices[0]
    key = entry.get("api_key")
    if isinstance(key, str) and key.startswith("${"):
        match = re.fullmatch(r"\$\{(?:env:)?([A-Za-z_][A-Za-z_0-9]*)\}", key)
        if not match:
            raise ConnectionError("Hermes 凭据引用需要其专用来源解析，不能直接作为密钥发送。")
        key = _hermes_env_value(home, match.group(1))
    if not key:
        ref = entry.get("key_env") or entry.get("api_key_env")
        key = _hermes_env_value(home, ref) if ref else None
    if not isinstance(key, str) or not key.strip():
        raise ConnectionError("Hermes 当前连接未提供可用凭据。")
    return address, key, "Hermes"


def _dsh_provider(home, sid):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,160}", sid):
        raise ValueError()
    projection = home / "storages" / "session_projcache" / "sessions" / (sid + ".json")
    journals = list((home / "sessions").glob("*/" + sid + "/session.v4.jsonl.zstd"))
    if len(journals) > 1:
        raise ValueError()
    if projection.is_file() and (not journals or projection.stat().st_mtime_ns >= journals[0].stat().st_mtime_ns):
        row = json.loads(projection.read_bytes())["record"]["rows"].get("modelSelection") or {}
        selection = (row.get("val") or {}).get("lastUsed")
        if selection:
            return selection["provider"]
    if not journals:
        raise ConnectionError("dsh 当前会话尚未写入模型路由。")
    try:
        from compression import zstd
    except ImportError:
        try:
            import zstandard as zstd
        except ImportError:
            zstd = None
    if zstd:
        with zstd.open(journals[0], "rb") as stream:
            return _last_header_provider(stream)
    # Older Python distributions can read dsh's multi-frame journal with system zstd.
    with subprocess.Popen(["zstd", "-qdc", str(journals[0])], stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as process:
        selected = _last_header_provider(process.stdout)
        if process.wait() != 0:
            raise ValueError()
        return selected


def _last_header_provider(stream):
    provider = None
    for line in stream:
        if b'"request/header"' in line:
            event = json.loads(line)
            if event.get("type") == "request/header":
                provider = event["data"]["header"]["config"]["provider"]
    if not provider:
        raise ConnectionError("dsh 会话没有已发出请求的模型路由。")
    return provider


@_safe_source
def dsh_connection():
    home = Path(os.environ.get("DSH_HOME") or Path.home() / ".dsh")
    provider = _dsh_provider(home, os.environ["DSH_SESSION_ID"])
    profile = os.environ.get("DSH_PROFILE") or Path(os.environ["DSH_PROFILE_DIR"]).name
    if not profile:
        raise ConnectionError("dsh 工具没有提供当前 profile。")
    config = _yaml(_output(["dsh", "--profile", profile, "--dump-config"]))
    routes = set()
    store = home / ".credentials.yaml"
    for plugin in config:
        if plugin.get("disabled"):
            continue
        settings = plugin.get("config")
        if not isinstance(settings, dict):
            continue
        if plugin.get("name") == "@deepseek-ai/dsh-credentials-local" and settings.get("path"):
            path = Path(settings["path"])
            if not path.is_absolute():
                raise ConnectionError("dsh 凭据文件的相对路径依赖启动目录，无法确认。")
            store = path
        entry = (settings.get("providers") or {}).get(provider) if isinstance(settings.get("providers"), dict) else None
        if isinstance(entry, dict):
            if entry.get("baseURL") and entry.get("apiKeyEnv"):
                routes.add((_clean_url(entry["baseURL"]), entry["apiKeyEnv"]))
    if len(routes) != 1:
        raise ConnectionError("dsh 会话所选 provider 的地址和凭据引用缺失，或存在冲突。")
    url, ref = routes.pop()
    refs = (_yaml(store.read_bytes()) or {}).get("refs", {}) if store.is_file() else {}
    # dsh materializes its launch-time dotenv layers into the inherited environment.
    # Never treat a tool's current directory as the launch directory.
    key = refs.get(ref) or os.environ.get(ref)
    if not isinstance(key, str) or not key.strip():
        raise ConnectionError("dsh 当前连接的凭据引用无法解析。")
    return url, key, "dsh"
