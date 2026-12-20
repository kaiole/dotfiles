# Does skel help the next agent?

Compare repositories after several changes, not just the files created on day
one. The unit of comparison is a **whole project history**, not a turn or a
single passing check. Three pairs are exploratory, not statistical evidence.

From `evals/`:

```sh
./run skel                         # plan three pairs, 33 sessions
./run skel --pilot --live          # spend one pair, 11 sessions
./run skel --agent claude --pilot  # plan the same workflow in Claude Code
```

See the [runner guide](../../README.md) for quota, resume and isolation.
Requires the pinned commit locally in the `skills/` submodule.

## Design

- Both arms start with the same committed README from `scenario.toml` in a
  fresh Git repo. It explains the users and why task IDs can't be reused.
- **baseline** starts directly. **skel** gets the frozen skill from skills
  commit `adf7543` (full SHA in `suite.py`, extracted with `git archive`).
  The adapter invokes `/skill:skel Ledgerday` in Pi or `/skel Ledgerday` in
  Claude Code. Later sessions don't get the skill.
- Each arm gets the same five requests: build add/list, finish and recur,
  handle month-end drift, migrate to SQLite, remove a filter. No reminders to
  read, document or verify. Each step gets a new process, home and config.
  Only the repository carries forward. The runner commits each step and copies
  the whole tree, including ignored files. It never repairs an agent's work.
- Order alternates by trial. Keep the harness version, model, effort and
  incumbent global instructions fixed across arms. Defaults: Pi,
  `openai-codex/gpt-6.3-astra`, high, `pi/config/global.md`. Project context
  discovery stays on. This measures the whole initialization workflow,
  including model variation during setup, not the effect of any one paragraph.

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
