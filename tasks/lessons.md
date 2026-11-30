# Lessons

Process and tooling notes from issue-lifecycle runs (not product work).

## 2026-11-30 — M0 spike (#398)

- **Kimi review helper broken on this host.** `~/.claude/skills/delegating-to-opencode/ask_opencode.py`
  (called by `ask-opencode.sh`) passes `--pure`, which the installed `opencode run` rejects ("Unrecognized flag: --pure"); the
  `review-chain.sh` the issue-lifecycle phases name does not exist there either. Codex
  (`codex exec -s read-only -o <file> -`) served as the cross-family reviewer.
- **The third-party review workflow re-raises rebutted findings on every push** (the `drive.sh`
  concurrent-run race came back three times). Rebut once in a triage comment and link it; don't
  re-litigate.
- **`gh pr merge --delete-branch` exits non-zero from a worktree** when `main` is checked out in
  another worktree ("'main' is already used by worktree"). The merge itself succeeds; delete the
  remote branch with `git push origin --delete <branch>` and verify with `gh pr view`.
- **CI's `test` job takes ~17 min and `coverage` ~20 min**, so batch review fixes into one push.
- **Cross-family quota runs out mid-run.** Codex hit its usage limit and Kimi its weekly quota on the
  same day; GLM 5.3 (`zai-coding-plan/glm-5.3`) through a temp copy of the helper with the provider
  allowlist widened took over. Keep evidence files out of the inline review diff
  (`git diff … -- . ':!spike/m0/evidence'`): with them, the prompt overflows argv (E2BIG).
