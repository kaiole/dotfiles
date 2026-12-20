"""Pi JSON sessions using the managed release, not personal extensions or sessions."""

import json
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

from lib.agents import stream, transcript

HOME = Path.home() / ".pi/agent"
DEFAULT_MODEL = "openai-codex/gpt-6.3-astra"


def version():
    return (HOME / "install/current-version").read_text().strip()


def credential(provider, cwd, timeout):
    oauth = provider == "openai-codex"
    cmd = ["pi", "auth", "print-bearer-token" if oauth else "print-api-key", "--provider", provider]
    lifetime = timeout + 300
    if oauth:
        cmd += ["--min-expiry", f"{lifetime}s"]
    token = subprocess.check_output(cmd, cwd=cwd, text=True, timeout=60).strip()
    if not token:
        raise RuntimeError(f"missing Pi login for {provider}")
    if oauth:
        return token, {"type": "oauth", "access": token, "refresh": "",
                       "expires": int((time.time() + lifetime) * 1000)}
    return token, {"type": "api_key", "key": token}


def run(session, repo, out, cfg, skill):
    provider = cfg["model"].split("/", 1)[0]
    release = HOME / "install/releases" / cfg["version"]
    mounts = ["--ro-bind", release, "/pi"]
    cmd = ["/pi/node_modules/.bin/pi", "--mode", "json", "--no-session", "--agent-dir", "/agent",
           "--offline", "--no-approve", "--no-mcp", "--no-skills", "--tools", "+codemode",
           "--model", cfg["model"], "--thinking", cfg["effort"]]
    prompt = session.prompt
    if skill:
        dest = f"/skills/{skill.name}"
        mounts += ["--ro-bind", skill, dest]
        cmd += ["--skill", dest]
        prompt = f"/skill:{skill.name} {prompt}"
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp)
        token, auth = credential(provider, tmp, cfg["timeout"])
        (path / "auth.json").write_text(json.dumps({provider: auth}))
        if session.instructions:
            (path / "AGENTS.md").write_text(session.instructions)
        shutil.copyfile(HOME / "models-store.json", path / "models-store.json")
        mounts += ["--bind", tmp, "/agent"]
        events = stream(repo, out, cmd + [prompt], mounts, token, cfg["timeout"])
    return validate(session, out, cfg, prompt, events)


def validate(session, out, cfg, prompt, events):
    messages = [e["message"] for e in events if e["type"] == "message_end"]
    answers = [m for m in messages if m["role"] == "assistant"]
    transcript(out, prompt, (b for m in answers for b in m["content"]))
    served = {f"{m['provider']}/{m['model']}" for m in answers}
    levels = {m["thinkingLevel"] for m in answers if m.get("thinkingLevel")}
    settled = [e for e in events if e["type"] == "agent_settled"]
    system = next((m["sections"] for m in messages if m["role"] == "system"), None)
    if (served != {cfg["model"]} or not settled or settled[-1]["aborted"] or system is None
            or levels - {cfg["effort"]} or answers[-1]["stopReason"] != "stop"):
        raise RuntimeError(f"incomplete or mismatched Pi session: {served}, {levels}; see {out}")
    context = system.get("project_context", "")
    loaded = 'path="/agent/AGENTS.md"' in context
    if loaded != bool(session.instructions) or session.instructions.strip() not in context:
        raise RuntimeError(f"wrong Pi global instructions; see {out}")
    if session.skill and not any(f'<skill name="{session.skill[0]}"' in str(m["content"])
                                 for m in messages if m["role"] == "user"):
        raise RuntimeError(f"skill not expanded; see {out}")
    return {"turns": len(answers), "reported_thinking": sorted(levels), "loaded_global": loaded,
            "response_models": sorted({m["responseModel"] for m in answers if m.get("responseModel")})}
