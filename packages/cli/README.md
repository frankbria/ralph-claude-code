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
- `nodeIO(root)` (`src/node-io.ts`): the `IO` contract over `node:fs`, read
  only. Its version is a hash of the content; it reads a regular file of
  at most 4 MiB and refuses anything else, symlinks included, before opening
  it (opening a device can act on it); the open does not follow a symlink, and
  the handle must be the file it checked. `write` always throws: Node has no compare-and-swap on a file, so
  the first command that writes `.ralph/` needs temp-file + rename under a
  lock (#442).
