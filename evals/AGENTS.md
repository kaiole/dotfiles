# Personal agent experiments

- Read the [runner guide](README.md) and the relevant `suites/<name>/README.md`. Keep new
  experiments in ordinary Python; share execution machinery, not judgments.
- Start with the decision, expected improvement and possible regression. Compare
  against the incumbent unless the question calls for another control. Pin the
  other inputs. A change of harness and model is a comparison of setups.
- Plan offline. Show the arms, session count and quota estimate. **Get explicit
  approval before `--live`**. Pilot before scaling up; don't bypass quota checks.
- Keep fixtures separate from answer keys. Run generated code and Git operations
  on trial trees only in the sandbox. Never repair a trial or edit its snapshot.
- Treat checks as evidence, not grades. Distinguish agent outcomes from broken
  runs. Review the full unit of comparison; note uncertainty and regressions.
- Keep raw results private and untracked. Record decisions in the suite's
  `findings.md` with the date, pins, evidence and limitations, not raw transcripts.
- Verify runner changes offline: `cd evals && python3 -B -m unittest discover -s tests`.
