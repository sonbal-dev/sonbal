# Sonbal (손발)

Sonbal은 AI가 **사용자 자신의** API 키, 로그인, 네트워크로 데이터를 끝까지 가져오고 일을 끝까지 하게 해 주는 도구입니다.
사용자의 PC나 홈서버에서 MCP 서버로 실행되며 Claude Desktop, Claude Code, Codex, claude.ai에서 씁니다.

[English](README.en.md)

- **내 키로 API 조회.** 기본 커넥터 약 50개: 거래소·증권사(바이낸스, 업비트, 빗썸, OKX, Bybit, Gate, 한국투자증권, 키움,
  DB증권, NH투자증권), 시세·거시 지표(FRED, ECB, BLS, BEA, IMF, OECD, 세계은행, Yahoo, Tiingo 등), 국내 공공데이터(KOSIS,
  한국은행 ECOS, OpenDART, 공공데이터포털, 서울 열린데이터광장, KB부동산, 한국부동산원 R-ONE, 국가법령정보 등). 키는 이 기기의
  암호화된 금고에만 있고 AI는 키 값을 보지 못하며, 답에서도 가려집니다.
- **내 네트워크.** 요청이 내 기기에서 나가므로 클라우드 IP를 막는 거래소·증권사 API도 됩니다.
- **웹 페이지와 문서.** `read_url`이 HTML, PDF, HWP/HWPX, DOCX, XLSX를 Markdown으로 읽습니다. JavaScript·봇 확인·로그인이
  필요한 페이지는 Sonbal 확장을 통해 평소 쓰는 브라우저에서 렌더합니다.
- **브라우저 조작.** 평소 쓰는 Chrome·Edge의 탭을 조작하고, 저장된 로그인으로 비밀번호를 보이지 않고 로그인하며, 결제
  iframe을 포함한 양식을 채웁니다. 안에서 쓰는 agent-browser와 playwright-core는 처음 쓸 때 Sonbal이 정해진 버전을 스스로
  내려받으므로 따로 설치하지 않습니다.
- **승인을 거치는 거래.** 실제 돈이 오가는 주문·취소·이체는 대화나 관리 화면에서 사용자가 승인해야 나갑니다. 테스트넷과
  모의투자는 승인 없이 나갑니다.
- **실시간.** 위 거래소·증권사의 실시간 시세와 내 체결을 WebSocket으로 받습니다.
- **직접 추가.** 작은 YAML 파일(`connector_add`)이나 코드 플러그인으로 API를 더하고, 다른 MCP 서버를 Sonbal 뒤에 붙입니다.
  모든 호출은 조회할 수 있는 감사 기록에 남습니다.

## 설치

명령을 실행할 수 있는 AI(Claude Code, Claude 앱의 Code 탭, Codex)에게 이렇게 말합니다.

> https://github.com/sonbal-dev/sonbal/blob/main/llms-install.md 를 따라 Sonbal을 설치하고 단계마다 결과를 알려 줘.

자세한 설치 안내, 채팅만 쓰는 경우(`sonbal.mcpb`), 키 등록, 확인·업데이트·제거는 [INSTALL.md](docs/ko/INSTALL.md)에 있습니다.
키는 대화에 붙여 넣지 말고, AI에게 "FRED 키 등록 페이지 열어 줘"처럼 말해 열리는 페이지에 직접 입력합니다.

처음 써 보는 분을 위한 시험 안내와 결과 양식: [TRY.md](docs/ko/TRY.md).

## 문서

한국어 안내서:

- [웹 읽기와 브라우저 사용법](docs/ko/WEB-BROWSER.md): 확장 설치, 로그인, 허용 설정, 필터
- [휴대폰과 다른 기기에서 쓰기](docs/ko/HUB.md): PC 한 대로, 또는 홈서버에 두고 휴대폰, claude.ai, 여러 PC에서 쓰기
- [AI 지침 파일(CLAUDE.md, AGENTS.md)에 넣을 내용](docs/ko/AGENT-INSTRUCTIONS.md)

자세한 설명서(영어):

- [커넥터 목록과 키·로그인·주문·실시간](docs/connectors.md)
- [웹 읽기와 브라우저 확장](docs/web-reading.md)
- [브라우저 조작 도구](docs/browser-control.md)
- [홈서버 허브, claude.ai·휴대폰에서 쓰기, PC 붙이기](docs/remote.md)
- [다른 MCP 서버 연결](docs/mcp-servers.md)(로그인이 필요한 서버 포함), [코드 플러그인](docs/plugins.md)

## 보안과 한계

- 키는 내 기기(또는 내 허브)를 벗어나지 않고, 답과 로그에서 가려지며, 모든 호출이 감사 기록에 남습니다. 허브로 보내는
  키(관리 화면이나 붙은 PC에서)는 ECDH P-256과 ML-KEM-768을 함께 쓰는 하이브리드 방식으로 봉인되어, 나중에 둘 중 하나가
  깨져도 보호됩니다([docs/remote.md](docs/remote.md)).
- 쓰기·거래·관리 작업의 기록은 호출이 끝나기 전에 디스크에 확정되고, 읽기 기록은 1초 안에 확정됩니다(`audit.fsync: always`로
  두면 모든 기록을 기다립니다). 작업 폴더에서 30일 동안 손대지 않은 파일은 지워집니다(`files.workspace_keep_days`, 0이면 보관).
- 기본은 허용이고 제한은 사용자가 고릅니다. 파일 열기와 저장, 네트워크 폴더(NAS), 브라우저, 내부망 주소, 쓰기 등을 관리 화면의
  "허용" 탭(`sonbal open allow`)에서 고르고, 일부는 "잠금" 탭에서 잠글 수 있습니다.
- 거래 승인은 AI가 스스로 거래하는 것을 막습니다. 같은 사용자 권한으로 도는 다른 프로그램이 승인 버튼을 누르는 것까지는
  막지 못합니다. 실제 돈에는 승인 방식을 "매번 확인"으로 두고 승인 화면을 직접 보세요.
- KB부동산, Yahoo 등 일부는 비공식 주소를 씁니다. 답에 그렇게 표시됩니다.

## 라이선스

Apache-2.0. [LICENSE](LICENSE), [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)를 보세요.
