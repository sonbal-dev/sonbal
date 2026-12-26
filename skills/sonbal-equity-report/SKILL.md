---
name: sonbal-equity-report
description: Write an analysis report on one stock, ETF, index or coin with Sonbal — prices, financials, filings and news, every number with its source and date. Use when asked to analyze, research or report on a security or asset.
---

# Equity report

Goal: a report where every number can be traced to a source and a date, and gaps are stated, not filled.

## 1. Pin down the asset
- Resolve the exact listing: ticker, exchange, currency, share class. Korean stocks use the 6-digit code (`005930`); ask if the name is ambiguous.
- `find("<market> quote")` shows which connectors can answer and whether their keys are registered (`usable`).

## 2. Prices
- Daily bars: `equity_ohlcv({symbol, start, end})` picks a source and says which one (`connector`, `tried`, `adjusted`). Korean listings: `kis_daily`, current price `kis_quote`.
- Note whether prices are adjusted for splits and dividends, the currency, and the last bar's date (`as_of.latest_bar`).
- Yahoo answers carry `unofficial: true`: say so when you use them.

## 3. Financials and filings
- Korean companies: `opendart_company`, `opendart_key_accounts` (pick report and year), `opendart_quarters` (results quarter by quarter), `opendart_filings` for recent disclosures. More functions: `describe("opendart", search: "<words>")`.
- Finding stocks by PER, PBR or market value: `kis_screen` (Korea), `yahoo_ranking` (US).
- US companies: `yahoo_financials` (quarters or years, no key), `finnhub_profile`, then `describe("finnhub", search: "financials")` or `describe("massive", ...)` for statements; SEC filings with `read_url` on the filing page.
- State the period (fiscal year, quarter) and whether figures are consolidated.
- Dividends: the record date and the payment date are in each dividend decision filing (현금ㆍ현물배당결정, found with `opendart_filings`); read the filing with `read_url` and give both dates for every dividend listed.

## 4. News and qualitative sources
- Read primary pages with `read_url` (company IR, exchange notices, regulator pages); check the publication date in the page.
- For Korean companies also search Korean sources (e.g. "<회사명> 공시", "<회사명> 실적 발표").

## 5. Cross-check
- Check at least one key number (last close, revenue) against a second source. If they differ, show both and say why (adjusted vs raw, time zone, restatement).

## 6. Write the report
- A sources table: value, source (connector or URL), endpoint or page, as-of date, retrieved time.
- Mark each number as observed, computed (say how) or estimate.
- A limits section: missing data, failed calls (with `cause`), unofficial sources, stale dates.

Never replace a failed call with a number from memory; report the failure and use the answer's `alternatives`.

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
