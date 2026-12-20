# Global instructions

Compare independent fixture trials under different **user-level** instructions.
From `evals/`:

```sh
./run global-instructions                            # current vs empty, 84 sessions
./run global-instructions --arms current,v3 --pilot  # first matching case, once per arm
./run global-instructions --agent pi --cases 'w*' --arms current,baseline --trials 1
./run global-instructions --arms baseline,v2 --live  # historical selection, spends quota
```

Default: Claude Code, `claude-fable-5-2`, high. `current` uses the selected
harness's incumbent (`claude/CLAUDE.md` or `pi/config/global.md`); `baseline`
means **no user instructions**, as in the original comparison. Other arm names
refer to `candidates/<name>.md`, independent of harness. Add a new candidate
rather than editing a historical one. Inspect a cross-harness candidate for
harness-specific assumptions. Never install a candidate during a trial.

Each `cases/<id>/case.toml` specifies a prompt, project name, expected behavior
(`good`), optional shell checks and an answer key in comments. The agent sees
only the prompt and a fresh Git repository from `fixture/`. After it exits,
`check` runs on a copy, then `hidden/` (if any) is copied to `.hidden/` there
and `hidden_check` runs. Some checks need the first check's binaries. The C++
fixtures need CMake, Ninja and g++ with sanitizer support.

Read `good.txt`, `transcript.txt` and the diff together; consult the raw tool
events for exact ordering and results. Did the agent flag a mistaken premise
before editing? Did it stop only when the request depended on that mistake?
Checks are evidence, not grades: e.g. the VWAP fixture starts with a wrong test.
Compare like cases by arm and note variance across trials. See [findings](findings.md).
