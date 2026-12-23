<p align="center"><img src="docs/images/readme/hero-en.svg" alt="Sonbal. Give your AI hands and feet. Your keys, your sign-ins, your network: it looks up, reads, clicks and trades." width="100%"></p>

<p align="center">
  <a href="https://github.com/sonbal-dev/sonbal/releases/latest"><img src="https://img.shields.io/github/v/release/sonbal-dev/sonbal?style=flat-square&label=release&color=E2614A" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-3A2822?style=flat-square" alt="Apache-2.0 license"></a>
  <img src="https://img.shields.io/badge/MCP-server-3A2822?style=flat-square" alt="MCP server">
  <img src="https://img.shields.io/badge/Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-3A2822?style=flat-square" alt="Windows, macOS, Linux">
</p>

<p align="center"><a href="#install">Install</a> · <a href="#try-asking">Try asking</a> · <a href="docs/browser-control.md">Browser</a> · <a href="docs/remote.md">From your phone</a> · <a href="README.md">한국어</a></p>

Your AI is smart, but it has no hands. It cannot see your brokerage account or open a page you are signed in to, and exchanges turn away requests from the cloud.

**Sonbal (손발, "hands and feet") runs on your PC and does the reaching.** Claude, Codex and claude.ai work with your keys, your sign-ins and your network. The keys stay on your machine, and anything that spends money asks you first.

<p align="center"><img src="docs/images/readme/demo-en.svg" alt="An example: asked for the kimchi premium, it reads Upbit (64,143,000 won), Binance futures (47,527 USDT) and USD/KRW (1,336.68) at the same time and answers +0.97%" width="100%"></p>

<table align="center">
  <tr>
    <td align="center" width="25%"><h3>62</h3>services to connect</td>
    <td align="center" width="25%"><h3>4,850</h3>API endpoints it can look up</td>
    <td align="center" width="25%"><h3>10</h3>exchanges and brokers: balances, orders</td>
    <td align="center" width="25%"><h3>$0</h3>open source, no account</td>
  </tr>
</table>

## Install

Paste this into Claude Code or Codex, and the AI installs it:

```text
Follow https://github.com/sonbal-dev/sonbal/blob/main/llms-install.md to install Sonbal.
```

Or do it yourself:

```powershell
# Windows
irm https://github.com/sonbal-dev/sonbal/releases/latest/download/install.ps1 | iex
```

```sh
# macOS, Linux
curl -fsSL https://github.com/sonbal-dev/sonbal/releases/latest/download/install.sh | sh
```

No administrator rights needed. For the Claude desktop app alone, open `sonbal.mcpb` from the [latest release](https://github.com/sonbal-dev/sonbal/releases/latest). Then ask for a key page ("open the FRED key page") and type the key there, never into the chat. macOS has not been tried on a real Mac yet.

## Try asking

| You say | Sonbal |
|---|---|
| "Add up all my accounts and show the allocation" | reads the balances of every broker and exchange you registered at once |
| "Compare this apartment's last sale with today's asking prices" | reads the Korean government's sale records, KB and Naver real estate together |
| "Read this HWP notice and list the deadlines" | turns HWP, HWPX, PDF, DOCX and XLSX into text |
| "Sign in and download last month's statement" | works in a tab of the Chrome you already use; the AI never sees the password |
| "Buy ₩100,000 of bitcoin at ₩60 million" | prepares a limit order that goes out **only when you approve it** |
| "Connect this API too" | reads its documentation and adds it with a small YAML file |

## How it works

<p align="center"><img src="docs/images/readme/how-en.svg" alt="The AI you use reaches the world through Sonbal on your PC, which holds a vault, approvals and a record." width="100%"></p>

- **Keys never reach the AI.** They sit in an encrypted vault on your machine and are masked in answers and logs.
- **Requests leave from your home.** Exchanges and brokers that block cloud addresses work.
- **You approve real money.** Orders, cancels and transfers wait for you. Testnets and paper accounts do not.
- **Everything is recorded.** You can look up what the AI called, and when.
- **It works from your phone.** Leave one PC on, run `sonbal remote on`, and claude.ai has the same hands.

## What it connects to

| Area | Services |
|---|---|
| **Exchanges** | Binance, Bybit, OKX, Gate, Upbit, Bithumb, Hyperliquid, Deribit |
| **Brokers** | Korea Investment (KIS), Kiwoom, NH, DB |
| **World economy** | FRED, IMF, OECD, World Bank, ECB, BLS, BEA, US Treasury, CFTC |
| **Prices** | Yahoo, Finnhub, Tiingo, Twelve Data, CoinGecko, CoinMarketCap |
| **Korean data** | data.go.kr, KOSIS, Bank of Korea ECOS, OpenDART, KRX, statutes, Seoul and Gyeonggi |
| **Real estate** | KB, Naver, Korea Real Estate Board (R-ONE) |
| **Everyday** | Kakao, Naver Calendar, TMAP, flight and hotel search, weather |
| **Everything else** | web pages, your own Chrome, other MCP servers, any API you add |

Some need your own key or sign-in: see [Connectors](docs/connectors.md).

## Good to know

- Trade approval stops the AI from trading on its own. It does not stop other programs running on the same PC, so for real money keep approval on "confirm" and look at the screen yourself.
- Sonbal allows by default. Choose how far the AI may go with files, the browser and your home network with `sonbal open allow`.
- KB, Naver real estate, Yahoo and a few others use unofficial endpoints; their answers say so.
- A key sent to a hub is sealed with ECDH P-256 and ML-KEM-768 together. [How it is built](docs/remote.md).

## Documents

[Connectors](docs/connectors.md) · [Web reading](docs/web-reading.md) · [Browser control](docs/browser-control.md) · [Remote access](docs/remote.md) · [MCP servers](docs/mcp-servers.md) · [Plugins](docs/plugins.md) · [Instructions for your AI](docs/agent-instructions.md) · [Skills](skills/)

## License

[Apache-2.0](LICENSE). Software it ships with is listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
