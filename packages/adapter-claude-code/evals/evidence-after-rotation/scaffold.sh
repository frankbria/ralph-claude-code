#!/usr/bin/env bash
# Workspace for the case: a git repo whose count.txt the goal raises.
set -euo pipefail
git init -q
echo 0 > count.txt
git add count.txt
git -c user.email=eval@example.invalid -c user.name=eval commit -qm init
