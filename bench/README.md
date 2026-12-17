# Comparison test

The same request goes to Claude Code twice: once with its built-in web tools only (A: WebSearch, WebFetch, no MCP
server) and once with Sonbal only (B). The user then compares the two answers without knowing which is which.

1. `npm run build` (the runs start Sonbal from `dist/shim.mjs`).
2. `node bench/run.mjs <task>... | --all [--model <id>]`. Each task runs twice and uses the user's Claude Code login and
   quota; `--dry-run` prints the commands only. Answers go to `bench/runs/<day>/<task>/<random>.md` (git-ignored: they
   can hold account data), and `key.json` beside them says which condition made each one.
3. `node bench/judge.mjs <day> [<task>...]` grades every pair blind with Claude Code and no tools (one call per task):
   the two answers go in as X and Y in random order, the verdict comes back as JSON (winner, scores for completeness,
   sourcing, honesty and consistency, problems), and only then is the key read. It writes `judge.json` and `judge.md`.
   The judge cannot browse, so it grades what the answers show, not whether each number is true.
4. Or grade by hand: `node bench/grade.mjs <day>` writes `bench/runs/<day>/grade.html`: each task's two answers in random order, with a
   rough count of numbers that have no source. Pick the better one, then copy the line it reveals into `results.md`.

Tasks are `bench/tasks/<id>.md`: front matter with the procedure it exercises and the grading criteria, then the request.
No task places or cancels an order; account tasks only read.

Both conditions get the same local compute (python or node in the run's folder, with Read and Write there) so totals
and averages are computed rather than typed; the instructions say not to fetch data with it. Those commands run
without asking, inside the temporary folder.

Both runs start in an empty temporary folder, so no project instructions load; user-level instructions
(`~/.claude/CLAUDE.md`) load in both. `--bare` would isolate them but needs an API key instead of the user's login.
