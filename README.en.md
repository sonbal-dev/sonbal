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
    <td align="center" width="130"><b>76</b><br>services</td>
    <td align="center" width="130"><b>39</b><br>keyless</td>
    <td align="center" width="130"><b>10</b><br>accounts</td>
    <td align="center" width="130"><b>$0</b><br>price</td>
  </tr>
</table>

## Install

**1. Let your AI do it.** Paste this into Claude Code, the Code tab of the Claude app, or Codex: it reads the [steps](llms-install.md) and follows them. No administrator rights needed.

```text
Install github.com/sonbal-dev/sonbal
```

<sub>AI agents: follow [llms-install.md](https://github.com/sonbal-dev/sonbal/blob/main/llms-install.md) step by step. Do not clone or build this repository.</sub>

**2. Open the AI anew and ask.** Restart the Claude app; in Claude Code or Codex start a new session. This one needs no key:

```text
Sonbal: kimchi premium now?
```

**3. Add only the keys you want.** Say "open the FRED key page" and type the key there, never into the chat.

<details>
<summary><b>Install by command, chat only, update and remove</b></summary>

<br>

```powershell
# Windows
irm https://github.com/sonbal-dev/sonbal/releases/latest/download/install.ps1 | iex
```

```sh
# macOS, Linux
curl -fsSL https://github.com/sonbal-dev/sonbal/releases/latest/download/install.sh | sh
```

- **Only the Claude app's chat?** Open `sonbal.mcpb` from the [latest release](https://github.com/sonbal-dev/sonbal/releases/latest).
- **Update** by running the install command again. **Remove** with `sonbal uninstall`.
- Tried on Windows 11 and Linux. On macOS only the installation, a price lookup and the automatic tests were tried (on GitHub's Macs), not control of your own Chrome or pasting.

</details>

## Try asking

**Without a key**

| You say | Sonbal |
|---|---|
| "Compare Bitcoin funding rates across exchanges" | asks Binance, Bybit, OKX and Hyperliquid at once |
| "How do the S&P 500, gold and Bitcoin move together, month by month?" | puts them on the same dates in one table and works out the correlations |
| "Are apples in Korea dearer than last year?" | compares shop prices of food with yesterday, last week and last year |
| "Read this PDF and list the deadlines" | turns PDF, DOCX, ODT, PPTX, XLSX, XLS, HWP and HWPX into text |
| "Pull the tables from this page" | opens pages that only fill in with scripts in a browser |
| "What is the going price of this Seoul apartment?" | reads KB and Naver real estate together |

**With your keys or sign-ins**

| You say | Sonbal |
|---|---|
| "Add up all my accounts and show the allocation" | reads the balances of every broker and exchange you registered at once |
| "Find flights and hotels for Tokyo next month" | searches the flight and hotel services you signed in to together |
| "Any parcel notifications on my phone?" | reads an Android phone's notifications and screen, and uses its apps |
| "Have Muse book a restaurant and tell me how it went" | your AIs hand each other work and files in shared [rooms](docs/rooms.md) |
| "Read it to me without spoilers" | gives the AI only the text without what you do not want |
| "Sign in and download last month's statement" | signs in with the login your browser saved, without asking, and downloads it; the AI never sees the password |
| "Buy ₩100,000 of bitcoin at ₩60 million" | prepares a limit order that goes out **only when you approve it** |

Not on the list? Say "connect this API too": the AI reads its documentation and adds it.

## How it works

<p align="center"><img src="docs/images/readme/how-en.svg" alt="The AI you use reaches the world through Sonbal on your PC, which holds a vault, approvals, a filter and a record." width="100%"></p>

- **Keys never reach the AI.** They sit in an encrypted vault on your machine and are masked in answers and logs.
- **Requests leave from your home.** Exchanges and brokers that block cloud addresses work.
- **You approve real money.** Orders, cancels and transfers wait for you. Testnets and paper accounts do not.
- **You can leave things out.** Say in your own words what you do not want, and it is gone from web pages, screenshots and phone screens. [The context filter](docs/web-reading.md#the-context-filter)
- **Everything is recorded.** You can look up what the AI called, and when.
- **It works from your phone.** Leave one PC on, set up [remote access](docs/remote.md), and claude.ai has the same hands.
- **Your AIs share the work.** Assistants of different companies, such as Claude, Muse and Pickle, talk in one room and pass work and files on. [Rooms](docs/rooms.md)
- **You choose what each app may do.** Let one only read prices, or keep another from placing orders. [What a connected app may use](docs/remote.md#6-add-the-connector)
- **It drives an Android phone too.** With one app on the phone, the AI reads its screen and uses its apps. [How to connect it](docs/android.md)

## What it connects to

| Area | Services |
|---|---|
| **Exchanges** | Binance, Bybit, OKX, Gate, Upbit, Bithumb, Hyperliquid, Deribit |
| **Brokers** | Korea Investment (KIS), Kiwoom, NH, DB |
| **World economy** | FRED, IMF, OECD, World Bank, ECB, BLS, BEA, US Treasury, CFTC |
| **Prices** | Yahoo, Finnhub, Tiingo, Twelve Data, CoinGecko, CoinMarketCap |
| **Korean data** | data.go.kr, KOSIS, Bank of Korea ECOS, OpenDART, KSD SEIBro, statutes, Seoul and Gyeonggi |
| **Real estate** | KB, Naver, Asil, Hogangnono, Richgo, ValueMap, Disco, Cheongyak Home (new apartment subscriptions), Korea Real Estate Board (R-ONE) |
| **Everyday** | Kakao, Naver Calendar, TMAP, flight and hotel search, express buses, flights at Korean airports, weather and air, petrol stations, pharmacies open now, food prices |
| **AI models** | Claude API, OpenRouter |
| **Your devices** | the Chrome or Edge you already use, an Android phone |
| **Everything else** | web pages and files, other MCP servers, any API you add |

You need not use them all: add a key only for those you want. [Connectors](docs/connectors.md) says what each one needs.

## Good to know

- Trade approval stops the AI from trading on its own. It does not stop other programs running on the same PC, so for real money keep approval on "confirm" and look at the screen yourself.
- Sonbal allows by default. Choose how far the AI may go with files, the browser and your home network with `sonbal open allow`.
- The filter does nothing until you write a rule. Then the text of the pages it applies to goes to OpenRouter and the model's provider to be judged.
- KB, Naver, Asil, Hogangnono, Richgo, ValueMap, Disco, Yahoo and a few others use unofficial endpoints; their answers say so.

## Help and documents

Something off? Ask your AI to run `sonbal doctor`: each line says how to fix it. Still stuck, [open an issue](https://github.com/sonbal-dev/sonbal/issues/new?template=bug.yml).

[Connectors](docs/connectors.md) · [Web reading](docs/web-reading.md) · [Browser control](docs/browser-control.md) · [Remote access and security](docs/remote.md) · [MCP servers](docs/mcp-servers.md) · [Rooms](docs/rooms.md) · [Plugins](docs/plugins.md) · [Settings](docs/settings.md) · [Instructions for your AI](docs/agent-instructions.md) · [Skills](skills/)

## License

[Apache-2.0](LICENSE). Software it ships with is listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
