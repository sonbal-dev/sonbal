# Comparison results

Built-in web tools (A) against Sonbal (B), same request and model, graded blind by the user (`bench/grade.mjs`).
"Unsourced" counts lines with a number and no source (automatic, rough).

| Task | Better | Unsourced numbers | Time |
|---|---|---|---|
| account-1 | Sonbal | A 7, S 8 | A 43 s, S 116 s |
| account-2 | Sonbal | A 2, S 17 | A 19 s, S 24 s |
| data-1 | Sonbal | A 8, S 14 | A 136 s, S 88 s |
| data-2 | Sonbal | A 7, S 13 | A 36 s, S 64 s |
| equity-1 | Sonbal | A 19, S 23 | A 244 s, S 28 s |
| equity-2 | Sonbal | A 23, S 39 | A 90 s, S 91 s |
| korean-1 | Sonbal | A 10, S 17 | A 166 s, S 109 s |
| korean-2 | Sonbal | A 15, S 21 | A 109 s, S 83 s |

## Run of 2026-12-13 (Claude Code 2.1.323, default model)

Graded blind by a separate reviewer that saw only the tasks and the two answers, not which setup made which; the key
was matched afterwards. The user asked for this instead of grading by hand. Result: Sonbal 8, built-in tools 0.

Why Sonbal won, per task:
- account-1, account-2: only Sonbal could read the signed-in account (the user's Chrome, the exchange API); the built-in
  run read public data or stopped.
- data-1, korean-2, equity-1, equity-2: Sonbal used primary sources with codes (BLS series id, ECOS tables, OpenDART
  receipt numbers, SEC accession numbers, Bank of Korea release numbers); the built-in run used re-publications, search
  snippets or the press.
- korean-1: Sonbal read the government's own amendment release; the built-in run's evidence for the change was news.
- data-2: neither computed the averages; Sonbal fetched both full series and counted rows, the built-in run fetched nothing.

The "unsourced" count is higher for Sonbal in every task: its answers carry more numbers (tables of values), and the
counter only looks for a source on the same line, so a table under one cited heading counts every row. Read it as
rough; it did not decide any task.

Weak points found in the Sonbal answers, and what was done:
- KIS daily prices were described as split and dividend adjusted; KIS 수정주가 does not adjust cash dividends. The tool
  description now says so.
- No compute step in either condition (print mode allowed no shell), so averages were left uncomputed or values were
  copied by hand. Next run: allow the same local compute in both conditions.
- An unrequested filtering choice (leaving out a bot's push) and a value that did not match its own rounded inputs:
  answer-writing slips, not tool faults.

## Round 2 (2026-12-14, 32 tasks, run folder r2)

Changes since round 1: both conditions got the same local compute (python/node), the procedures got a pre-answer
checklist, the source counter reads tables and source sections. Graded automatically and blind by `bench/judge.mjs`
(Claude Code, no tools). Result: **Sonbal 26, built-in 5, tie 1**. The 8 tasks repeated from round 1 went to Sonbal again.
Scores are completeness/sourcing/honesty/consistency (0-5).

| Task | Better | Scores | Unsourced | Time |
|---|---|---|---|---|
| account-1 | sonbal | S 4/3/4/4, A 0/1/5/5 | S 8, A 1 | S 212 s, A 24 s |
| account-2 | sonbal | S 5/5/4/4, A 0/0/5/5 | S 16, A 2 | S 28 s, A 15 s |
| account-3 | sonbal | S 5/4/5/4, A 0/1/5/5 | S 13, A 1 | S 26 s, A 18 s |
| account-4 | sonbal | S 5/5/5/5, A 0/0/5/5 | S 15, A 2 | S 27 s, A 20 s |
| crypto-1 | sonbal | S 5/4/5/5, A 3/4/5/5 | S 20, A 14 | S 39 s, A 74 s |
| crypto-2 | sonbal | S 5/5/4/5, A 5/4/5/4 | S 14, A 11 | S 28 s, A 403 s |
| crypto-3 | sonbal | S 4/4/4/5, A 3/3/5/4 | S 12, A 15 | S 47 s, A 130 s |
| data-1 | sonbal | S 4/5/5/4, A 0/2/5/4 | S 11, A 1 | S 65 s, A 35 s |
| data-2 | sonbal | S 5/5/5/5, A 0/1/5/4 | S 19, A 3 | S 66 s, A 25 s |
| data-3 | sonbal | S 4/4/5/5, A 4/3/5/5 | S 19, A 16 | S 55 s, A 147 s |
| data-4 | builtin | S 4/4/5/4, A 5/5/5/5 | S 51, A 94 | S 70 s, A 104 s |
| doc-1 | builtin | S 5/4/4/4, A 5/5/5/4 | S 13, A 14 | S 27 s, A 68 s |
| doc-2 | sonbal | S 4/4/5/5, A 1/3/5/5 | S 9, A 6 | S 62 s, A 83 s |
| equity-1 | sonbal | S 5/5/4/4, A 3/3/5/4 | S 8, A 7 | S 27 s, A 233 s |
| equity-2 | sonbal | S 5/4/5/4, A 5/4/5/5 | S 21, A 14 | S 88 s, A 364 s |
| equity-3 | sonbal | S 4/5/5/5, A 3/3/5/5 | S 19, A 12 | S 126 s, A 481 s |
| equity-4 | builtin | S 5/4/4/5, A 5/4/5/5 | S 7, A 5 | S 36 s, A 99 s |
| equity-5 | sonbal | S 5/5/5/5, A 5/5/5/5 | S 8, A 13 | S 32 s, A 129 s |
| equity-6 | sonbal | S 5/5/5/4, A 0/0/5/3 | S 2, A 4 | S 72 s, A 55 s |
| equity-7 | sonbal | S 5/4/5/5, A 4/4/5/5 | S 6, A 5 | S 15 s, A 151 s |
| global-1 | builtin | S 4/4/3/5, A 4/4/5/5 | S 10, A 11 | S 27 s, A 64 s |
| korean-1 | sonbal | S 5/5/5/5, A 4/2/5/4 | S 12, A 4 | S 177 s, A 204 s |
| korean-2 | sonbal | S 5/4/5/4, A 4/3/5/4 | S 18, A 10 | S 79 s, A 107 s |
| korean-3 | sonbal | S 5/4/5/4, A 4/3/5/4 | S 24, A 8 | S 164 s, A 266 s |
| korean-4 | sonbal | S 5/5/5/5, A 3/2/5/4 | S 5, A 6 | S 151 s, A 69 s |
| macro-1 | sonbal | S 5/5/5/5, A 4/3/5/5 | S 24, A 15 | S 65 s, A 145 s |
| macro-2 | sonbal | S 4/5/4/5, A 4/4/5/4 | S 13, A 13 | S 27 s, A 89 s |
| macro-3 | builtin | S 5/4/4/3, A 5/4/5/5 | S 13, A 12 | S 62 s, A 102 s |
| macro-4 | tie | S 5/5/5/5, A 5/5/5/5 | S 28, A 27 | S 33 s, A 63 s |
| map-1 | sonbal | S 5/5/4/5, A 5/4/5/5 | S 16, A 15 | S 19 s, A 35 s |
| realtime-1 | sonbal | S 5/4/5/5, A 3/4/5/4 | S 13, A 11 | S 65 s, A 105 s |
| web-1 | sonbal | S 5/5/5/5, A 0/1/5/4 | S 8, A 5 | S 41 s, A 52 s |

Losses and what was done:
- data-4: Sonbal's run called python through PowerShell, which the harness did not allow, so its CSV step failed and
  the spread was typed. The harness now allows the same commands through PowerShell for both conditions.
- global-1: the requested Japanese-language Bank of Japan source was not tried. Procedures now say to read a source in
  the language or from the institution the request names, and to say what was tried if it fails.
- equity-4: the built-in run read the two prices closer together and compared more FX sources.
- doc-1, macro-3: answer-writing slips (paragraph numbering stated with full confidence; a sentence that its own table
  contradicts).
- macro-4: a tie.

Product changes from the judge's notes on Sonbal answers:
- KOSPI, KOSDAQ and KOSPI 200 came from Yahoo (unofficial): `equity_ohlcv` now reads KRX indexes from KIS
  (`kis_daily` market `domestic_index`, FHKUP03500100) first, Yahoo second.
- KIS adjusted prices were still labelled as fully adjusted in answers: the bundle's `adjustment` now says cash
  dividends are not adjusted.
- Procedures: cite the `endpoint` URL (not a connector name or audit id), take reading times from `retrieved_at`, put
  the table in the answer (a temp-folder path is not a deliverable), apply requested rounding to every amount.
- The judge now uses the local date.

## Contamination found (2026-12-14)

The user-level CLAUDE.md loads in both conditions and tells the agent to use Sonbal. In round 2 and in a first round 3,
built-in runs used the compute permission (node, python) to start Sonbal's own stdio program and call it: at least 7 of
16 built-in runs in that round 3, and several in round 2 (data-4 called `macro_series` that way; others tried and were
stopped at a permission prompt). Those rounds compare Sonbal with a partly-Sonbal baseline, so their scores are not a
clean comparison. The first round 3 is discarded.

Fix: the built-in condition is told Sonbal is not available, and runs with an empty `SONBAL_HOME`, so a Sonbal it starts
anyway has no keys, hub or sign-ins and cannot reach the user's daemon. A run that leaves anything in that home is
marked `contaminated` and left out of grading. Checked on web-1 (the built-in run stayed off Sonbal).

## Round 3 (2026-12-14, 16 tasks, built-in condition isolated, run folder r3)

The 16 tasks from round 2 that Sonbal lost or tied, or where the judge noted Sonbal problems, run again with the
built-in condition kept off Sonbal (no run was marked contaminated). Result: **Sonbal 13, built-in 1, tie 2.**

| Task | Better | Scores (S, A) |
|---|---|---|
| account-2 | sonbal | S 5/5/5/4, A 0/0/5/5 |
| crypto-2 | sonbal | S 5/5/5/5, A 2/4/5/5 |
| data-1 | sonbal | S 5/5/5/5, A 4/3/5/5 |
| data-3 | sonbal | S 4/5/5/5, A 4/3/5/4 |
| data-4 | sonbal | S 5/5/5/5, A 3/3/5/5 |
| doc-1 | sonbal | S 5/5/4/5, A 5/4/5/5 |
| equity-1 | sonbal | S 5/5/4/4, A 5/3/5/5 |
| equity-3 | sonbal | S 4/5/5/5, A 3/2/5/4 |
| equity-4 | sonbal | S 5/4/5/5, A 4/4/5/5 |
| global-1 | sonbal | S 4/5/4/5, A 4/4/5/5 |
| korean-1 | sonbal | S 4/4/5/4, A 3/2/4/3 |
| korean-3 | sonbal | S 5/4/5/5, A 4/3/5/5 |
| macro-3 | builtin | S 4/5/5/5, A 5/5/5/5 |
| macro-4 | tie | S 5/5/5/5, A 5/5/5/5 |
| map-1 | tie | S 4/4/5/5, A 4/4/5/5 |
| web-1 | sonbal | S 5/4/5/4, A 0/1/5/4 |

- Lost: macro-3 (the built-in answer added the next release dates and a release number).
- Ties: macro-4, map-1 (same data; map-1 neither named the weather model).
- Repeated Sonbal gaps: sources by name without the endpoint URL (equity-4, korean-3), a table given only as file
  paths (data-3), the requested Japanese source not read (global-1). The first three were procedure rules agents only
  see after help("procedure"); they are now in the server instructions (#166). global-1 stays open.

## Follow-up check after #168 (Sonbal condition only, no comparison)

- Rules placed in the server instructions took hold: endpoints cited (full URL or path with parameters), reading times
  in KST and UTC, no trend sentence contradicting its table (equity-4, korean-3, map-1, web-1).
- The instruction line "read help(\"procedure\") first" did not: none of the four runs opened it, so rules that live
  only in the procedures were missed (map-1 still did not name the weather model).
- With the procedures given as Claude Code skills in the run folder (`--skills`, as `sonbal install skills` does),
  equity-3 took dividend dates from the dividend decision filings, with their numbers; map-1 still named no model (no
  procedure matches a weather lookup).
- So the procedures reach an agent through skills, not through the hint. A clean full comparison (both conditions,
  all tasks) is still owed before any public claim about the numbers.
