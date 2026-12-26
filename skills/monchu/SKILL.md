---
name: monchu
description: Edit Monchu's own code, skills, and instructions, and reload or ask the user to restart it.
---

# Changing Monchu

- Work in a separate jj workspace when changing Monchu source. Never edit a sibling lane or mutate history without authorization.
- Run `mise run check` and `mise run build` in that workspace before shipping. Do not claim workspace edits are live: Monchu runs its own install, not the tool's cwd.
- Find what runs: the `monchu` command is either an installed release or a checkout linked with `npm link` (`npm ls -g monchu` shows a link as `-> <checkout>`; a source run is a checkout too).
  - Release: changes go live only through a new release (pushed to the branch that builds it). The user quits, runs `monchu update`, and starts again; never run `npm install -g` or `monchu update` while Monchu runs.
  - Linked or source checkout: that checkout is the running checkout. Apply approved changes there; never run `npm ci` or `mise run install` in it while Monchu runs (dependency changes need a quit first).
- Once approved source changes are in the running checkout, build it (`mise run build`) and request a restart. Read skills on demand; preserve the user's edits.
- Home files are read on every request; their edits need no reload.
- `reload_extensions` covers the home: config, plugins, skills and MCP servers. Monchu's own code and its dependencies change only with a restart.
- To restart, call `request_restart` with a concise reason and ask the user to use `/restart`. The tool only records a request. Never execute a restart yourself or treat your own request as approval.
- Reload failures leave installed definitions and settings unchanged. Report the error and stop rather than claiming the new code is running.
