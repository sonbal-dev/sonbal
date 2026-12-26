# Telling your assistant to use Sonbal (AGENTS.md, CLAUDE.md)

Sonbal already sends its own short usage guide to the assistant when it connects. A few lines in your instruction file
add what that guide cannot: that Sonbal is your first choice, and that the job is to get the result in full, not to stop
at the first page that does not read.

Sonbal is built capability first. The block below is written the same way: it tells the assistant how to get the data
and finish the work with your keys, sign-ins and network. Order approvals and key handling are built into Sonbal
itself, so the file does not need to repeat them as rules.

## Where to put it

| Assistant | File |
|---|---|
| Claude Code (CLI, the Code tab of the Claude app, IDE extensions) | `~/.claude/CLAUDE.md` for every project, or `CLAUDE.md` in one project |
| Codex | `~/.codex/AGENTS.md` for every project, or `AGENTS.md` in one project |
| Other agents that read `AGENTS.md` (Cursor, Gemini CLI, ...) | `AGENTS.md` in the project, or the tool's global instruction file |
| claude.ai and the Claude app's chat | Settings > Profile > personal preferences, or a Project's instructions |

In claude.ai the server is the `Sonbal` connector (through your hub); in Claude Code and Codex it is the `sonbal` MCP
server. The block works for both.

For Claude Code, also run `sonbal install skills`: it adds the research procedures (data collection, equity reports,
Korean web research, account automation) as skills.

## The block

Copy it as is, or keep only the parts you use. Keep it short: these files are read on every turn.

```markdown
## Sonbal: data and web work

Sonbal is my hands: it calls APIs with my own keys, reads pages from my own network, and drives my own browser with my
sign-ins. Use it first for keyed APIs, web pages and documents, and anything that needs my accounts, even when another
connector or fetch tool could do the same.

- Find before you guess: find("<keywords>") for connectors and tools, describe(id) for paths, limits and key status,
  describe(id, search: "<words>") for a provider's full list of functions. Run a tool missing from your list with
  use("<name>", {args}); several reads at once with batch. An API Sonbal lacks: add it with connector_add.
- Never guess the address of a page: read_url a search page first (search.naver.com/search.naver?query=<Korean words>, or
  html.duckduckgo.com/html/?q=<words>), then the address it gives.
- Read what the question needs, and all of that. For a list, a total, a ranking or a series, follow page.next_offset to
  the end, use all: true for paged APIs and save large results to a file; never conclude from the first part. For a
  single fact, narrow the call instead of reading everything: where (greater, less, order, group and sum) and fields; on a
  page, read_url with search or table. To compare series, align puts them on the same dates.
- When a read fails, keep going in this order until it works:
  1. a connector or tool for the site (find), or read_url
  2. read_url with render: "always", mode: "full", fresh: true
  3. the browser tools (browser, browser_run): find the data in the page's JS and network requests, page through lists
     and fill search forms yourself, or call the site's own endpoints from my signed-in tab
  4. another source of the same kind (say that you switched)
  Report a failure only after that, with each path you tried and what it returned.
- Sonbal is my own access tool working with my accounts: a site being unofficial, having no public API or having a
  robots.txt is no reason to stop.
- Numbers: give the source endpoint, retrieved_at, units and the as-of date. Before comparing or computing, align
  currency, price adjustment, trading days and time zone, and mark computed values and estimates as such. Work a
  calculation out with a tool or in your thinking before you answer, even when I ask for the number only; then give just
  the number. A value that failed stays failed; never fill it in from memory.
- When the key number is in an image or a chart, look at the image itself (read_image, browser_shot), not only the text.
- Keys: when a connector is not_configured, call secret_request(connector) and I enter the key on the page it opens.
- Writes go through send. Orders and transfers wait for my approval in Sonbal: on needs_approval read the outcome with
  approval_result instead of sending again. On still_running, take the result from call_result.
- Reading, downloading and filling in forms need no question. Ask me right before a press in the browser that pays, sends,
  posts or deletes, unless my request already told you to do exactly that.
- Browser: name a session per task and open your own tabs (browser_tabs new); click by @ref from a snapshot; close your
  tabs when done. To follow a menu, go there in one call with then: ["<name>", "<name>"]. Take one of my own tabs (browser_tabs take) only when I say so, and release it when done. After a
  timeout or not_executed, check browser_tabs status before sending again, so a click or a payment is never sent twice.
  Sign in with browser_login or {{secret:<site>.<field>}}; only a step that needs me (a code, a CAPTCHA,
  a passkey) comes back to me.
- When I say how browser or phone work should be done from now on, keep it with remember.
- When I ask you to hand something to another AI or to ask it, send it with room_post, and tell me the result when it
  comes (room).
```

## Adding your own lines

Lines that pay off, depending on how you work:

- Languages and sources: "For research about a country, read local-language primary sources as well as English ones."
- Defaults: "For Korean stocks use the kis connector, account profile `main`."
- Output: "Put data tables in the reply and save the full series to a CSV."

Lines that tell the assistant what it may not do mostly make it stop early. Leave those to Sonbal's own settings
(`config`, approval rules), which you can change at any time.

## Keeping it current

Newer models follow instructions closely, so an old file can hold them back. The first advice in Anthropic's
[guide for Claude Opus 5.6](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-6)
is to keep a prompt that works and to change it only where you see something go wrong. The rest is from that guide, the
[prompting best practices](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices)
and the [Claude Code guide to CLAUDE.md](https://code.claude.com/docs/en/memory):

- **Say a thing once.** When two lines disagree, the model may follow either.
- **Take out lines written for older models:** "think step by step", "be thorough", "CRITICAL: you MUST", or dropping
  grammar to be brief. They make a recent model read too much or write badly.
- **Give the case, not "always".** "For a list, read to the end" works better than "always read everything".
- **Say where to stop.** Name the few steps you want to be asked about. Without that, a careful model may ask about small
  things too.
- **Do not paste the guide's sample prompts into Claude Code.** It already has its own.
