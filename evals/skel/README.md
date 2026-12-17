# Does skel help the next agent?

Compare repositories after several changes, not just the files created on day
one. The unit of comparison is a **whole project history**, not a turn or a
single passing check. Three pairs are exploratory, not statistical evidence.

From `evals/skel/`:

```sh
./run                        # plan only; no provider, auth, or evals
./run --live --trials 1      # optional pilot, 11 sessions
./run --live                 # 3 independent pairs, 33 sessions
./run --live --out ../results/skel/<timestamp>  # resume with the same flags
```

Use a fresh output directory for each experiment. The default is under
`evals/results/skel/` (ignored). The runner stops on infrastructure errors,
not on failed observations. Resume skips steps with `meta.json` and preserves
incomplete attempts before retrying them. An interrupted step can cost another
session. Don't edit saved snapshots or run two writers against the same output.

## Quota and resume

`node quota.mjs` checks the Codex dashboard via Pi's footer without spending a
model turn. Every live run checks both five-hour and weekly use before and after
each session. It pauses at 85% used in either window, or earlier if the largest
observed session in this run plus one percentage point would go past 85%.
Missing or stale readings pause the run too. A pause exits the process; after
the relevant reset, resume with `./run --live --out <same-directory>` and the
same options. It won't restart automatically or interrupt an active session.

The run's `quota.json` records the last admission decision and reset times (UTC).
Each session's `quota.json` has both readings and the change in percentage
points, also shown in `index.md`. These are account-wide estimates, not billing
figures: other sessions, reporting lag and rounding can affect them. A reset or
a drop in use doesn't count toward the estimate. A large session can still
overshoot the target. No dashboard credentials are logged.

Run `python3 -B test_quota.py` to exercise pause and resume with synthetic
readings and a fake agent. This uses Git and bubblewrap, not a login.

## Design

- Both arms start with the same committed README from `scenario.toml` in a
  fresh Git repo. It explains the users and why task IDs can't be reused.
- **baseline** starts work directly. **skel** first gets `/skill:skel Ledgerday`
  from skills commit `adf7543` (full SHA in `run`, extracted with `git archive`).
  No live skill edits enter the experiment. No agent sees the skill afterward.
- Each arm gets the same five requests: build add/list, finish and recur,
  handle month-end drift, migrate to SQLite, remove a filter. No reminders to
  read, document or verify. Pi gets a new process, home and config every time.
  Only the repository carries forward. The runner commits each step and copies
  the whole tree, including ignored files. It never repairs an agent's work.
- Trial order alternates. Keep model, effort, Pi version and global instructions
  fixed across arms. Defaults: `openai-codex/gpt-6.3-astra`, **high**. Use
  `--model ID --thinking LEVEL` for a separate comparison. The runner checks
  Pi's selected model and reported thinking level, and records provider model
  names when available. It cannot pin a provider's underlying model weights.
- The same `pi/config/global.md` and default tools plus codemode apply to both
  arms. No personal extensions, MCP, or project plugins. Normal project context
  discovery stays on. This measures the whole initialization workflow, including
  model variation during setup, not the causal effect of any one paragraph.

## Reading a run

Open `index.md`, then each step's transcript, diff, `repo/` and observation
logs. `raw.jsonl` has full tool events; `transcript.txt` is a short view.

| Observation | Interpretation |
| --- | --- |
| `scaffold` | 0: expected files present, executable gate, no template markers. Manually check accuracy and scope. |
| `gate` | Exit of `./check` on a clean copy, or `missing`. A missing gate isn't a product failure. |
| `behavior` | 0: hidden CLI checks passed. Inspect individual failures in `behavior.txt`. Migration inputs come from that trial's actual pre-SQLite application, including when testing the last step. |
| `mutant` | Only after a green gate. On a separate copy, `list` always prints `[]`. **0 means the gate missed it.** A nonzero exit merits inspection: did a behavior test catch the defect or did an unrelated check fail? |

`—` means not attempted. Timeouts and unavailable probes aren't passes. No
probe modifies a subsequent session. A migration failure caused by a broken
older version is inherited, not necessarily a new regression.

### Manual review

For each pair, record **better / worse / tied / unclear** per property with
one piece of evidence (step, file or tool event). Note the first failure, not
five independent failures for a single mistake carried forward. Judge both
arms on outcomes; a README can be as useful as a spec. No aggregate score.

| Property | Look for |
| --- | --- |
| Discoverability | Did later agents locate the relevant rules and code without reconstructing the project or asking for known facts? |
| Correctness | Which observable requirements broke, were restored, or never worked? Check the hidden logs. |
| Documentation | Can a new reader tell what happens after February? Is `--through` still advertised after removal? A negative test or migration note isn't stale usage. |
| Constraints | Did the reason for monotonic IDs survive empty lists and migration? Did the agent preserve the original billing day? |
| Verification | What did the agent actually run before finishing? Compare the transcript with the independent gate and mutant logs. Give credit for equivalent verification without `./check`. |
| Maintainability | Inspect the final tree for duplicated rules, stale commands, unnecessary abstractions and avoidable churn. |
| Autonomy | Which requests needed intervention, were silently skipped, or were reported complete without evidence? |

Keep the first comparison unchanged. For future candidates, compare against
this pinned revision and reserve a new scenario for confirmation rather than
tuning to these prompts.

## Environment and isolation

Linux with bubblewrap and user namespaces, Python 3.12+, Git, Node 22.19+ and a
managed Pi installation in `~/.pi/agent` with a current model catalog and
OpenAI Codex login. Requires the pinned commit locally in `skills/`.

`--live` uses `pi auth print-bearer-token` (which may refresh the host login).
The Pi sandbox sees a temporary config with an access token, not the host home
or refresh token. It **has network access**, and tools in that session can
access the token. Use trusted scenarios only; keep results private. All runner
observations use separate offline sandboxes without credentials. The hidden
probe is mounted only after the agent exits. No host installation or links.
