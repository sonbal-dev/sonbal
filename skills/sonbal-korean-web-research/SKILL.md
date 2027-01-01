---
name: sonbal-korean-web-research
description: Research a topic on Korean (and other local-language) web sources with Sonbal — primary sources first, Korean and English searches, publication and effective dates, a source table, and the right fallback when a page does not read. Use for in-depth research about Korea or any country-specific topic.
---

# Korean web research

Goal: an answer built on primary sources in the local language and in English, with dates and stated limits.

## 1. Plan the sources
- Primary first: laws (law.go.kr), ministries and regulators (*.go.kr), the Bank of Korea, statistics (kosis.kr), courts, company filings (dart.fss.or.kr), official press releases. Then reputable press, then everything else.
- Search in Korean and in English; Korean terms often differ from a literal translation (e.g. "시행령" for an enforcement decree, "보도자료" for a press release, "고시" for a notice).
- Laws: `law_articles` for the article, `law_tables` for the tables behind it (fines, fees, standards).
- Address unknown: read a search page first (`https://search.naver.com/search.naver?query=<Korean words>`), then an address it gives; never guess one.
- Structured data has connectors: `opendart_*`, `ecos_series`, `krx_*`, `datagokr` (`find("<topic>")`).

## 2. Read pages
- `read_url(url)` reads HTML, PDF, HWP/HWPX, DOCX, ODT, PPTX, XLSX and XLS into Markdown from the user's own network.
- One point of a long page or document: `read_url(url, {search: "<words>"})`; one table: `table: "<words of its heading>"`.
- Long pages come in parts: follow `page.next_offset` until it is gone.
- If the body looks missing: `read_url(url, {render: "always", mode: "full"})`; for changed content add `fresh: true`.
- Pages that need clicks, a search form or a login: `browser_tabs new <url>`, then `browser` (snapshot, click, fill) or `browser_read`. Page through result lists to the end.
- Key numbers in images or charts: `read_image(url)` or `browser_shot`, and look at the image.
- A site that blocked this network (`rate_limited`): wait or use another source; never work around a block.

## 3. Dates
- Record each document's publication date and, for rules, the date it takes effect. A rule announced is not a rule in force.

## 4. Answer
- In the user's language, with a source table: claim, source (title, institution, URL), published, effective, retrieved.
- Say what you could not read or verify and how it limits the conclusion.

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
