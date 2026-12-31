# Personal agent experiments

From `evals/`, `./run` **plans offline**. No login, live usage query or model
call until `--live`. See [global instructions](suites/global-instructions/README.md)
and [skel](suites/skel/README.md) for what to compare and how to review it.

```sh
./run global-instructions --arms current,v3 --cases 'w*'
./run global-instructions --agent pi --model openai-codex/gpt-6.3-astra --pilot
./run skel --agent claude --model claude-fable-5-2 --pilot
./run skel --pilot --live                      # spend one pair, 11 sessions
./run skel --live --auto-resume                # full run, 3 pairs
./run skel --live --auto-resume --out results/skel/RUN_ID  # replace RUN_ID to resume
```

`--pilot` selects the smallest complete comparison; `--trials N` repeats the
full selection (default 3). Use a new directory for a different experiment.
The runner uses one process per session, sequentially, so each quota decision
sees the previous session. `--effort high` and `--timeout 1200` seconds are the
defaults. Run `./run <suite> --help` for options.

## Quota

`--reserve-5h 15 --reserve-weekly 15` targets 15% unused in each applicable
window. Only the built-in Codex reader accepts weekly-only usage: the dashboard
must report `plan_type` exactly `pro` or `prolite`, a seven-day primary window
and an explicit `null` secondary. A missing or stale window doesn't qualify.
Otherwise both five-hour and weekly readings are required, including for
Claude and custom readers.

Plans extrapolate measured percentage-point deltas from runs under
`results/<suite>/` and the selected `--out` with matching agent, model and effort.
Live preflight warns if the remaining sessions look unlikely to fit. Before each
session, each applicable window must have room for the largest observed session
plus one point beyond the reserve. All are checked again after it. Account-wide
usage, rounding and reporting delays make these estimates, not hard caps. A
session can overshoot. Resets and decreases don't count as measured consumption.

A pause exits **3** with a resume command hint. The first valid reading pins the
windows for this invocation. Missing, stale or changed windows pause admission;
a bad post-session reading lets the session checkpoint but blocks the next one.
`--auto-resume` can wait for a five-hour reset and check again on dual-window
plans only. It never waits out the weekly limit. After a pause or interruption, rerun
with matching experiment options and `--out` pointing to the printed directory.
`run.json` pins the plan, harness version and input fingerprints. Completed
`meta.json` checkpoints are skipped. Incomplete attempts are moved aside on
retry and can cost another session. Don't modify snapshots or run other evals
on the same account concurrently. Old standalone results are readable, not resumable.
The original skel run's measured usage still informs matching Pi estimates.

## Environment

Live runs and integration tests require Linux, bubblewrap with user namespaces,
Python 3.12+, Git and the suite's dependencies. Tests need no provider login.

- **Pi** uses the managed install in `~/.pi/agent`, its model catalog and default
  tools plus codemode. Use `--model provider/id`; a bare ID selects OpenAI Codex.
  Codex uses `pi auth print-bearer-token` (may refresh your login), and Node
  22.19+ to read the same account's usage dashboard. `PI_OFFLINE=1` disables
  the Codex reader, including login refresh. Other providers use Pi's
  `print-api-key` and require a quota reader for that account.
- **Claude Code** uses the native CLI, an exact model ID and
  `CLAUDE_CODE_OAUTH_TOKEN` or a current `~/.claude/.credentials.json` login.
  The subscription usage endpoint needs access to both windows. If your login
  cannot read them, supply a reader. The runner does not renew Claude tokens.
- `--quota-command /path/to/reader` runs a trusted host executable without
  arguments instead of the built-in reader. It must print fresh JSON with keys
  `five_hour` and `weekly`, each like `{"percentUsed":23,"reset":"2030-01-01T05:00:00Z"}`.
  Never print credentials. No unmetered fallback.

The agent gets a disposable home and config, the trial tree, **network access**
and its own provider credential, not your home or refresh token. Tools in that
session can access the credential: use trusted scenarios only. Checks run offline
without credentials. Keep `results/` private. Start at `index.md`; each session
has a short transcript, raw events, diff, tree under `repo/`, checks, usage and
metadata. A nonzero observation isn't a runner error; invalid sessions stop the run.

## Adding an experiment

Copy the smaller `suites/global-instructions/suite.py` as a starting point.
`configure(parser)` adds options; `plan(args)` yields `lib.experiment.Session`s
with unique relative keys in execution order. `seed(session, repo)` populates a
fresh tree. Set `previous` to a prior key to copy its entire tree instead.
`observe(session, repo, out)` returns named observations with corresponding
`<name>.txt` logs. Don't let probes alter the tree passed forward. `lib/agents/`
owns invocation and validation; `lib/sandbox.py` runs commands; `lib/quota.py`
admits sessions. Keep interpretation in the suite. Test offline:

```sh
python3 -B -m unittest discover -s tests
```
