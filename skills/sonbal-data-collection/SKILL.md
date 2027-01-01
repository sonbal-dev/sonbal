---
name: sonbal-data-collection
description: Collect complete time series with Sonbal for backtests or asset allocation — prices, macro series, funding rates — aligned in currency, frequency and adjustment, fetched to the end, with gaps marked. Use when asked to gather or download historical data.
---

# Data collection

Goal: a dataset that is complete for the asked range, consistent across series, and honest about what is missing.

## 1. Choose sources
- `find("<what>")` and `describe(<connector>)` for each candidate: coverage, frequency, limits (`limits`, current usage) and whether keys are registered.
- Prefer official sources (central banks, statistics offices, the exchange itself). Korean indexes (KOSPI, KOSDAQ, KOSPI 200): `equity_ohlcv` reads them from KIS, the official feed; Yahoo is the fallback. Macro: `macro_series` or the connector's own tool (`fred_series`, `ecos_series`, `ecb_series`, `oecd_data`, `imf_data`, `worldbank_indicator`, `dbnomics_series`).
- Before a long run of calls, plan within the provider's limits; on `rate_limited`, wait `retry_in_s` or switch to an `alternatives` source of the same kind and say so.

## 2. Fetch everything
- Paged APIs: `all: true` and check `pages.complete`; follow `pages.hint` when it is false.
- Long answers: follow `page.next_offset` until it is gone, or `save: "<file>.csv"` to write the whole result to a file.
- Only some rows needed: `where` compares, sorts and adds up (`{"date": ">=2026-01-01"}`, `{"order_by": "marcap desc 10"}`, `{"group_by": "month(date) mean close"}`); `page.numbers` gives the sum, mean, lowest and highest of a long list.
- Several independent reads: `batch({calls: [...]})`, up to 20 at a time.
- Several series on the same dates, their correlation or difference: `align({series: [{name, tool, args}], every: "month"})`. Hours of two exchanges: leave `every` out, or `every: "hour"` (UTC). A ratio, a spread or a conversion for every day: `formula: "gold / silver"`. How a correlation moved over time: `correlation_by: "month"`.
- A period before listing comes back as `coverage`, not an error: treat it as no data.

## 3. Align
- Same currency (convert with a stated FX series and date), same frequency (state the rule: last, mean, sum), same adjustment (adjusted closes for returns).
- Same calendar and time zone: exchange-local dates for daily bars; state how holidays are handled.
- Seasonally adjusted or not, real or nominal: keep it consistent and say which.

## 4. Mark gaps and revisions
- List missing dates per series; do not forward-fill silently.
- Macro series get revised: record the retrieval time; note vintages if they matter.

## 5. Deliver
- The table in the answer itself (all rows when they fit, else the first and last rows with the row count), and the full file with `save` (it lands in the user's Sonbal workspace; give that path). A file only in your own temporary folder is not a deliverable.
- A manifest: series, source, endpoint, unit, frequency, adjustment, first and last date, row count, retrieved time.
- Observed versus computed columns clearly named.

## Before you answer
- Follow the request literally: no unrequested filtering, ranking or exclusions. If one would help, give the literal answer first and the variant after it, labeled.
- Compute with a tool (python or node on the fetched data, or `save` and compute), not by hand; keep full precision and round only when displaying. Check that each total and ratio matches its shown inputs.
- Rounding or masking the user asked for applies to every amount, including secondary columns.
- The answer is the result only: no progress notes ("now compiling…") at the top.
- Cite what a reader can open: the `endpoint` URL each Sonbal answer gives (with its parameters), the page URL for `read_url`, or the filing number with its link. A connector name or an audit id alone is not a source.
- The time of a reading is the answer's `retrieved_at` (say the time zone); a timestamp inside the data is the data's own time, and both can be shown.
- When the request asks for a source in a particular language or from a particular institution, read that source (`read_url` reads PDFs and HWP too); if it fails, say what you tried.
- A trend or count you state ("fell on 4 of 5 days") must be checkable from the table you show; recount it there before answering.
- When rounded figures do not add up exactly, say the totals were computed before rounding.
- When an API chooses something for you (a "best match" model, a default method or source), name what it chose; if the answer does not say, request one explicitly or state that it is not given.
- For scheduled statistics give each value's release date and the next scheduled release (from the publisher's release calendar).
