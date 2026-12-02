# cli

Reads Ralph's state outside a Claude Code session, through
[`ralph-core`](../ralph-core) with a Node `IO`. Private, not published.

```bash
node packages/cli/src/main.ts status [repo]   # Node >= 22.18 (runs the .ts directly)
```

## Contract

- `status [repo]`: one line per goal in `<repo>/.ralph/goal.json`
  (`<key>  <state>  rotations <n>  <condition>`), or `ralph: no goals
  recorded`. Exit 0; an unknown command exits 2 with usage.
- `nodeIO(root)` (`src/node-io.ts`): the `IO` contract over `node:fs`. Its
  version is a hash of the content; its `ifVersion` check is not atomic
  against other writers (the CLI only reads today).
