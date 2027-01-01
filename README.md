<p align="center"><img src="docs/images/readme/hero-ko.svg" alt="Sonbal 손발. AI에게 손발을 달아 주세요. 내 키, 내 로그인, 내 네트워크로 조회하고, 읽고, 조작하고, 주문까지." width="100%"></p>

<p align="center">
  <a href="https://github.com/sonbal-dev/sonbal/releases/latest"><img src="https://img.shields.io/github/v/release/sonbal-dev/sonbal?style=flat-square&label=release&color=E2614A" alt="최신 릴리스"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-3A2822?style=flat-square" alt="라이선스 Apache-2.0"></a>
  <img src="https://img.shields.io/badge/MCP-server-3A2822?style=flat-square" alt="MCP 서버">
  <img src="https://img.shields.io/badge/Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-3A2822?style=flat-square" alt="Windows, macOS, Linux">
</p>

<p align="center"><a href="#설치">설치</a> · <a href="#이런-걸-시켜-보세요">써 보기</a> · <a href="docs/ko/WEB-BROWSER.md">웹과 브라우저</a> · <a href="docs/ko/HUB.md">밖에서 쓰기</a> · <a href="docs/ko/ANDROID.md">안드로이드 조작</a> · <a href="README.en.md">English</a></p>

AI는 똑똑하지만 손발이 없습니다. 내 증권 계좌를 못 보고, 로그인한 페이지를 못 열고, 거래소는 클라우드에서 온 요청을 막습니다.

**Sonbal은 내 PC에서 돌면서 AI의 손발이 됩니다.** Claude, Codex, claude.ai가 내 키와 내 로그인, 내 네트워크로 일하게 해 줍니다. 키는 내 기기에 남고, 돈이 나가는 일은 나에게 먼저 묻습니다.

<p align="center"><img src="docs/images/readme/demo-ko.svg" alt="지금 김치 프리미엄 얼마야? 업비트 64,143,000원, 바이낸스 선물 47,527 USDT, 환율 1,336.68원을 동시에 조회해 +0.97%라고 답하는 예시" width="100%"></p>

<table align="center">
  <tr>
    <td align="center" width="130"><b>76곳</b><br>서비스</td>
    <td align="center" width="130"><b>39곳</b><br>키 없이</td>
    <td align="center" width="130"><b>10곳</b><br>주문</td>
    <td align="center" width="130"><b>0원</b><br>이용료</td>
  </tr>
</table>

## 설치

**1. AI에게 맡기세요.** Claude Code, Claude 앱의 Code 탭, Codex에 붙여 넣으면 AI가 [설치 순서](llms-install.md)를 읽고 설치합니다. 관리자 권한은 필요 없습니다.

```text
github.com/sonbal-dev/sonbal 설치해 줘
```

<sub>AI agents: follow [llms-install.md](https://github.com/sonbal-dev/sonbal/blob/main/llms-install.md) step by step. Do not clone or build this repository.</sub>

**2. AI를 새로 열고 물어보세요.** Claude 앱은 껐다 켜고, Claude Code와 Codex는 새 대화를 엽니다. 이 질문은 키 없이 바로 됩니다.

```text
Sonbal로 지금 김치 프리미엄 계산해 줘
```

**3. 필요한 키만 넣으세요.** "키움 키 등록 페이지 열어 줘"라고 하면 입력 화면이 열립니다. 키는 그 화면에 직접 넣고, 대화창에는 붙여 넣지 마세요.

<details>
<summary><b>명령으로 직접 설치하기, 채팅만 쓰는 경우, 업데이트와 제거</b></summary>

<br>

```powershell
# Windows
irm https://github.com/sonbal-dev/sonbal/releases/latest/download/install.ps1 | iex
```

```sh
# macOS, Linux
curl -fsSL https://github.com/sonbal-dev/sonbal/releases/latest/download/install.sh | sh
```

- **Claude 앱의 채팅만 쓴다면** [최신 릴리스](https://github.com/sonbal-dev/sonbal/releases/latest)에서 `sonbal.mcpb`를 받아 두 번 누릅니다.
- **업데이트**는 설치 명령을 다시 실행하면 됩니다. **제거**는 `sonbal uninstall`입니다.
- Windows 11과 Linux에서 확인했습니다. macOS는 GitHub의 Mac에서 설치, 실행, 시세 조회와 자동 시험만 확인했고, 사용자 Chrome 조작과 붙여넣기는 아직 확인하지 못했습니다.

자세한 내용은 [설치 안내](docs/ko/INSTALL.md)에 있습니다.

</details>

## 이런 걸 시켜 보세요

**키 없이 바로**

| 이렇게 말하면 | Sonbal이 하는 일 |
|---|---|
| "비트코인 펀딩비 거래소별로 비교해 줘" | 바이낸스, 바이비트, OKX, 하이퍼리퀴드를 한 번에 조회합니다 |
| "코스피, S&P 500, 금, 비트코인의 월별 상관관계 보여 줘" | 날짜를 맞춰 한 표로 만들고 상관계수까지 계산합니다 |
| "배추랑 삼겹살 작년보다 올랐어?" | 농수축산물 소매가격을 어제, 지난주, 작년과 견줍니다 |
| "이 공고문 한글 파일 읽고 마감일 정리해 줘" | HWP, HWPX, PDF, DOCX, ODT, PPTX, XLSX, XLS를 글로 바꿔 읽습니다 |
| "이 페이지 표만 뽑아 줘" | 화면이 다 그려져야 나오는 페이지도 브라우저로 열어 읽습니다 |
| "헬리오시티 84㎡ 시세랑 최근 실거래가 알려 줘" | KB부동산과 네이버 부동산을 함께 봅니다 |
| "망원동 빌라 올해 얼마에 팔렸어?" | 동네 빌라 매매를 지번, 크기, 평당가와 함께 모아 줍니다 |

**내 키나 로그인으로**

| 이렇게 말하면 | Sonbal이 하는 일 |
|---|---|
| "내 계좌 전부 합쳐서 자산 비중 보여 줘" | 등록한 증권사와 거래소의 잔고를 한 번에 조회합니다 |
| "PER 5 이하이면서 시가총액 1조 넘는 종목 찾아 줘" | 큰 종목부터 시세를 모두 확인해 조건에 맞는 것만 줍니다 |
| "스쿨존에서 시속 45km로 걸리면 얼마야?" | 오늘 시행 중인 법 조문과 범칙금 표를 찾아 읽습니다 |
| "다음 달 도쿄 항공권이랑 호텔 찾아 줘" | 로그인한 항공권·호텔 검색 서비스 여러 곳을 함께 봅니다 |
| "휴대폰 알림에 택배 온 거 있어?" | 안드로이드 휴대폰의 알림과 화면을 읽고 앱을 씁니다 |
| "피클한테 식당 예약 맡기고 결과 알려 줘" | 내가 쓰는 AI들이 [대화방](docs/ko/ROOMS.md)에서 일과 파일을 주고받습니다 |
| "드라마 스포일러는 빼고 읽어 줘" | 원하지 않는 내용을 지운 글만 AI에게 줍니다 |
| "로그인해서 지난달 이용 내역 내려받아 줘" | 브라우저에 저장된 아이디와 비밀번호로 묻지 않고 로그인하고 내려받습니다. AI는 비밀번호를 보지 못합니다 |
| "비트코인 6천만 원에 10만 원어치 사 줘" | 지정가 주문을 만들고, **내가 승인해야** 나갑니다 |

목록에 없는 서비스는 "이 API도 연결해 줘"라고 하세요. AI가 문서를 읽고 새 연결을 만듭니다.

## 어떻게 움직이나

<p align="center"><img src="docs/images/readme/how-ko.svg" alt="내가 쓰는 AI가 내 PC에서 도는 Sonbal을 거쳐 세상에 닿는 구조. Sonbal 안에는 금고, 승인, 필터, 기록이 있다." width="100%"></p>

- **키는 AI에게 가지 않습니다.** 내 기기의 암호화된 금고에 있고, 답과 로그에서 가려집니다.
- **요청은 우리 집에서 나갑니다.** 클라우드 IP를 막는 거래소와 증권사도 됩니다.
- **실제 돈은 내가 승인합니다.** 주문, 취소, 이체는 승인을 기다립니다. 테스트넷과 모의투자는 바로 나갑니다.
- **보고 싶지 않은 내용은 뺄 수 있습니다.** 평소 말로 적어 두면 웹 페이지와 화면 캡처, 휴대폰 화면에서 빠집니다. [쓰는 법](docs/ko/WEB-BROWSER.md#보고-싶지-않은-내용-빼기필터)
- **전부 기록에 남습니다.** AI가 언제 무엇을 불렀는지 나중에 찾아볼 수 있습니다.
- **휴대폰에서도 됩니다.** PC 한 대를 켜 두고 [외부 접속](docs/ko/HUB.md)을 설정하면 claude.ai와 휴대폰에서 같은 손발을 씁니다.
- **AI끼리 일을 나눕니다.** Claude, Muse, 피클처럼 회사가 다른 AI들이 한 방에서 말하고 일과 파일을 주고받습니다. [대화방](docs/ko/ROOMS.md)
- **앱마다 할 수 있는 일을 정합니다.** 어떤 앱은 시세만 읽게 하고, 어떤 앱은 주문만 못 하게 할 수 있습니다. [앱 연결하기](docs/ko/HUB.md#4-앱-연결하기)
- **안드로이드 휴대폰도 조작합니다.** 휴대폰에 앱 하나를 설치하면 AI가 휴대폰의 화면을 읽고 앱을 씁니다. [연결 방법](docs/ko/ANDROID.md)

## 연결되는 곳

| 분야 | 연결 |
|---|---|
| **증권사** | 한국투자증권, 키움, NH투자증권, DB증권 |
| **거래소** | 업비트, 빗썸, 바이낸스, Bybit, OKX, Gate, Hyperliquid, Deribit |
| **한국 데이터** | 공공데이터포털, KOSIS, 한국은행 ECOS, OpenDART, 예탁결제원, 국가법령정보, 서울·경기 데이터 |
| **부동산** | KB부동산, 네이버 부동산, 아실, 호갱노노, 리치고, 밸류맵, 디스코, 청약홈, 한국부동산원 R-ONE |
| **세계 경제** | FRED, IMF, OECD, 세계은행, ECB, BLS, BEA, 미국 재무부, CFTC |
| **시세** | Yahoo, Finnhub, Tiingo, Twelve Data, CoinGecko, CoinMarketCap |
| **생활** | 카카오, 네이버 캘린더, TMAP, 항공권·호텔 검색, 고속버스, 국내 공항 운항, 날씨와 미세먼지, 주유소, 문 연 약국과 병원, 장바구니 물가 |
| **AI 모델** | Claude API, OpenRouter |
| **내 기기** | 평소 쓰는 Chrome과 Edge, 안드로이드 휴대폰 |
| **그 밖에** | 웹 페이지와 문서, 다른 MCP 서버, 직접 추가하는 API |

전부 쓸 필요는 없습니다. 쓰고 싶은 것만 골라 키를 넣으세요. 서비스마다 필요한 키는 [커넥터 문서](docs/connectors.md)에 있습니다.

## 알아 둘 것

- 거래 승인은 AI가 혼자 거래하는 것을 막습니다. 같은 PC에서 도는 다른 프로그램까지 막지는 못하니, 실제 돈은 승인 방식을 "매번 확인"으로 두고 화면을 직접 보세요.
- 기본은 허용입니다. AI가 파일, 브라우저, 집 안 네트워크를 어디까지 쓸지는 `sonbal open allow`에서 고릅니다.
- 필터는 규칙을 만들기 전에는 아무 일도 하지 않습니다. 규칙을 만들면 그 규칙이 적용되는 페이지의 글이 판단을 위해 OpenRouter와 모델 회사로 나갑니다.
- KB부동산, 네이버 부동산, 아실, 호갱노노, 리치고, 밸류맵, 디스코, Yahoo 등은 비공식 주소를 씁니다. 답에 그렇게 표시됩니다.

## 도움말과 문서

잘 안 되면 AI에게 "sonbal doctor 돌려 줘"라고 하세요. 항목마다 고치는 법이 나옵니다. 그래도 안 되면 [문제 알리기](https://github.com/sonbal-dev/sonbal/issues/new?template=bug.yml)에 남겨 주세요.

**한국어** · [설치](docs/ko/INSTALL.md) · [웹과 브라우저](docs/ko/WEB-BROWSER.md) · [휴대폰과 다른 기기](docs/ko/HUB.md) · [안드로이드 휴대폰 조작](docs/ko/ANDROID.md) · [AI들의 대화방](docs/ko/ROOMS.md) · [AI 지침 파일에 넣을 내용](docs/ko/AGENT-INSTRUCTIONS.md) · [처음 써 보기](docs/ko/TRY.md)

**English** · [Connectors](docs/connectors.md) · [Web reading](docs/web-reading.md) · [Browser control](docs/browser-control.md) · [Remote access and security](docs/remote.md) · [MCP servers](docs/mcp-servers.md) · [Rooms](docs/rooms.md) · [Plugins](docs/plugins.md) · [Settings](docs/settings.md)

## 라이선스

[Apache-2.0](LICENSE). 함께 쓰는 소프트웨어는 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)에 있습니다.
