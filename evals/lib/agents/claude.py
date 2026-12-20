"""Claude Code print mode, in the same outer sandbox as Pi."""

import http.client
import json
import os
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

from lib.agents import stream, transcript

DEFAULT_MODEL = "claude-fable-5-2"
INSTALL = Path("/opt/claude-code/bin/claude")
MARKER = "user's private global instructions for all projects"


def executable():
    return INSTALL if INSTALL.exists() else Path(shutil.which("claude") or "claude").resolve()


def version():
    return subprocess.check_output([executable(), "--version"], text=True, timeout=10).split()[0]


def oauth_token():
    token = os.environ.get("CLAUDE_CODE_OAUTH_TOKEN")
    if token:
        return token
    path = Path.home() / ".claude/.credentials.json"
    cred = json.loads(path.read_text())["claudeAiOauth"]
    if cred["expiresAt"] / 1000 < time.time() + 60:
        raise ValueError("expired Claude OAuth token")
    return cred["accessToken"]


def usage():
    # Same subscription windows as /usage. Never follow redirects carrying auth.
    conn = http.client.HTTPSConnection("api.anthropic.com", timeout=10)
    try:
        conn.request("GET", "/api/oauth/usage", headers={
            "Authorization": f"Bearer {oauth_token()}", "anthropic-beta": "oauth-2025-04-20"})
        response = conn.getresponse()
        if response.status != 200:
            return None
        data = json.load(response)
        return {key: {"percentUsed": data[field]["utilization"], "reset": data[field]["resets_at"]}
                for key, field in (("five_hour", "five_hour"), ("weekly", "seven_day"))}
    finally:
        conn.close()


def run(session, repo, out, cfg, skill):
    token = oauth_token()
    prompt = session.prompt
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp)
        settings = {"attribution": {"commit": "", "pr": ""}, "permissions": {"allow": ["Bash"]}}
        (path / "settings.json").write_text(json.dumps(settings))
        if session.instructions:
            (path / "CLAUDE.md").write_text(session.instructions)
        mounts = ["--ro-bind", executable(), "/opt/claude", "--bind", tmp, "/home/dev/.claude"]
        if skill:
            mounts += ["--ro-bind", skill, f"/home/dev/.claude/skills/{skill.name}"]
            prompt = f"/{skill.name} {prompt}"
        cmd = ["/opt/claude", "-p", prompt, "--model", cfg["model"], "--effort", cfg["effort"],
               "--output-format", "stream-json", "--verbose", "--strict-mcp-config",
               "--permission-mode", "acceptEdits"]
        events = stream(repo, out, cmd, mounts, token, cfg["timeout"],
                        {"CLAUDE_CODE_OAUTH_TOKEN": token, "DISABLE_AUTOUPDATER": "1"})
        session_log = "".join(p.read_text(errors="replace") for p in path.glob("projects/*/*.jsonl")
                              if p.resolve().is_relative_to(path)).replace(token, "[redacted]")
        (out / "session.jsonl").write_text(session_log)
    return validate(session, out, cfg, prompt, events, session_log, skill)


def validate(session, out, cfg, prompt, events, session_log, skill):
    blocks = (e["message"]["content"] for e in events if e["type"] in ("assistant", "user"))
    transcript(out, prompt, (b for group in blocks if isinstance(group, list) for b in group))
    init = next((e for e in events if e.get("subtype") == "init"), {})
    result = next((e for e in reversed(events) if e["type"] == "result"), {})
    models = sorted(result.get("modelUsage", {}))
    if (result.get("is_error", True) or cfg["model"] not in models or init.get("model") != cfg["model"]
            or init.get("claude_code_version") != cfg["version"] or not session_log):
        raise RuntimeError(f"incomplete or mismatched Claude session: {models}; see {out}")
    loaded = MARKER in session_log
    expected = json.dumps(session.instructions.strip(), ensure_ascii=False)[1:-1]
    if loaded != bool(session.instructions) or expected not in session_log:
        raise RuntimeError(f"wrong Claude global instructions; see {out}")
    if skill:
        body = (skill / "SKILL.md").read_text().split("---", 2)[-1].strip()
        if body.splitlines()[0] not in session_log:
            raise RuntimeError(f"skill not expanded; see {out}")
    return {"turns": result["num_turns"], "response_models": models, "loaded_global": loaded,
            "cost_usd": result.get("total_cost_usd"), "permission_denials": result.get("permission_denials", [])}
