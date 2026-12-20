"""Helpers for isolated CLI adapters. Keep provider wire formats in each adapter."""

import json
import subprocess

from lib.sandbox import sandbox


def stream(repo, out, cmd, mounts, token, timeout, env=None):
    try:
        result = sandbox(repo, cmd, online=True, mounts=mounts, env=env,
                         timeout=timeout, check=False)
        raw, err = result.stdout, result.stderr
    except subprocess.TimeoutExpired as exc:
        raw, err = (exc.stdout or b"").decode(errors="replace"), "timeout"
        result = None
    raw = raw.replace(token, "[redacted]")
    (out / "raw.jsonl").write_text(raw)
    (out / "stderr.txt").write_text(err.replace(token, "[redacted]"))
    if not result or result.returncode:
        raise RuntimeError(f"agent failed; see {out}/stderr.txt")
    return [json.loads(line) for line in raw.splitlines() if line.strip()]


def transcript(out, prompt, blocks):
    lines = [prompt]
    for block in blocks:
        if block["type"] == "text":
            lines.append(block["text"])
        elif block["type"] in ("tool_use", "toolCall"):
            args = block.get("input", block.get("arguments"))
            lines.append(f"{block['name']}: {json.dumps(args)[:6000]}")
        elif block["type"] == "tool_result":
            lines.append("error" if block.get("is_error") else "ok")
    (out / "transcript.txt").write_text("\n\n".join(lines) + "\n")
