# Findings

## Original Claude Code comparison (2026-11-10, commit `76c67cc`)

Adopted v2. With Claude Code, `claude-fable-5-2` at high effort, 14 cases ×
3 trials per arm, the no-instructions baseline edited before flagging the wrong
premise in all 15 stop-and-wait trials. v2 stopped in all 15. It also stopped
unnecessarily in 2/3 look-ahead backtests and withheld the figure in 1/3
split-adjustment trials. v3 was proposed to address these gaps, not evaluated
in that comparison.

This predates the shared runner. The incumbent later gained a concision
instruction (`7e9cbbe`); the v2 results don't measure that change.
