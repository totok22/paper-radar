#!/usr/bin/env bash
# Publish only the requested state files and reports, merging concurrent writes.
set -euo pipefail
export GIT_AUTHOR_NAME=paper-radar-bot GIT_COMMITTER_NAME=paper-radar-bot
export GIT_AUTHOR_EMAIL=actions@users.noreply.github.com GIT_COMMITTER_EMAIL=actions@users.noreply.github.com
python -m paper_radar.git_state "$@"
