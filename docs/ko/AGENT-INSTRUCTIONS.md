# AI에게 Sonbal을 쓰라고 알려 주기 (AGENTS.md, CLAUDE.md)

Sonbal은 연결될 때 AI에게 짧은 사용 안내를 직접 보냅니다. 지침 파일에는 그 안내로 전할 수 없는 것을 적습니다.
하나는 Sonbal을 먼저 쓰라는 것이고, 다른 하나는 첫 페이지가 읽히지 않는다고 멈추지 말고 결과를 끝까지 가져오라는
것입니다.

Sonbal은 능력이 먼저인 도구입니다. 아래 지침도 그렇게 썼습니다. 무엇을 하지 말라는 규칙 대신, 사용자의 키·로그인·
네트워크로 데이터를 가져오고 일을 끝내는 방법을 적었습니다. 주문 승인과 키 보관은 Sonbal 안에 이미 들어 있어서
지침에 규칙으로 다시 적을 필요가 없습니다.

## 어디에 넣나

| AI | 파일 |
|---|---|
| Claude Code (터미널, Claude 앱의 Code 탭, IDE 확장) | 모든 프로젝트: `~/.claude/CLAUDE.md`, 한 프로젝트: 그 폴더의 `CLAUDE.md` |
| Codex | 모든 프로젝트: `~/.codex/AGENTS.md`, 한 프로젝트: 그 폴더의 `AGENTS.md` |
| `AGENTS.md`를 읽는 다른 도구(Cursor, Gemini CLI 등) | 프로젝트의 `AGENTS.md` 또는 그 도구의 전역 지침 파일 |
| claude.ai와 Claude 앱 채팅 | 설정 > 프로필 > 개인 선호 사항, 또는 프로젝트 지침 |

claude.ai에서는 이름이 `Sonbal` 커넥터(홈서버 경유)이고, Claude Code와 Codex에서는 `sonbal` MCP 서버입니다. 아래
지침은 둘 다에 그대로 쓸 수 있습니다.

Claude Code를 쓰면 `sonbal install skills`도 실행하세요. 데이터 수집, 종목 보고서, 한국 웹 조사, 계정 작업 절차가
스킬로 들어갑니다.

## 넣을 내용

그대로 붙여 넣거나 쓰는 부분만 남기세요. 이 파일은 매번 읽히므로 짧을수록 좋습니다.

```markdown
## Sonbal로 데이터와 웹 작업하기

Sonbal은 내 손발이다. 내 키로 API를 부르고, 내 네트워크로 페이지를 읽고, 내 로그인 그대로 내 브라우저를 조작한다.
키가 필요한 API, 웹 페이지와 문서, 내 계정이 필요한 일은 다른 커넥터나 가져오기 도구가 있어도 Sonbal을 먼저 쓴다.

- 추측하기 전에 찾는다: find("<키워드>")로 커넥터와 도구를, describe(id)로 경로·한도·키 등록 여부를,
  describe(id, search: "<단어>")로 제공처의 전체 기능 목록을 본다. 목록에 없는 도구는 use("<이름>", {args}),
  여러 조회는 batch로 한 번에 한다. Sonbal에 없는 API는 connector_add로 추가한다.
- 페이지 주소를 짐작하지 않는다. 모르면 검색 페이지(search.naver.com/search.naver?query=<한글 단어>,
  html.duckduckgo.com/html/?q=<영어 단어>)를 read_url로 먼저 읽고, 거기 나온 주소를 읽는다.
- 질문에 필요한 만큼은 빠짐없이 가져온다: 목록·합계·순위·시계열은 page.next_offset을 끝까지 따라가고, 페이지가 있는 API는
  all: true, 큰 결과는 파일로 save한다. 첫 부분만 보고 결론 내리지 않는다. 사실 하나만 필요하면 전부 읽지 않고
  where(크다·작다, 정렬, 묶어 합계), fields로 좁히고, 페이지에서는 read_url의 search나 table로 그 부분만 읽는다. 여러 시계열을
  견줄 때는 align으로 날짜를 맞춘다.
- 읽기가 막히면 될 때까지 이 순서로 계속한다.
  1. 그 사이트의 커넥터나 도구(find), 또는 read_url
  2. read_url을 render: "always", mode: "full", fresh: true로 다시
  3. 브라우저 도구(browser, browser_run): 페이지 JS와 네트워크 요청에서 데이터를 찾고, 목록 페이지와 검색 폼은 직접
     넘기고 입력하고, 내 로그인된 탭에서 사이트 자체 주소를 부른다
  4. 같은 성격의 다른 출처(바꿨다고 밝힌다)
  실패 보고는 그다음에, 시도한 경로와 각 결과를 함께 한다.
- Sonbal은 내 계정으로 일하는 내 접근 도구다. 비공식 사이트라서, 공개 API가 없어서, robots.txt가 있어서 멈추지 않는다.
- 수치는 출처 주소, retrieved_at, 단위, 기준일과 함께 쓴다. 비교·계산 전에 통화, 수정주가 여부, 거래일과 시간대를
  맞추고, 관측값과 계산값·추정치를 구분한다. 계산은 답을 쓰기 전에 도구로 하거나 생각 속에서 차근차근 한다. 숫자만 물으면 숫자만 답한다.
  실패한 값은 실패로 두고 기억으로 채우지 않는다.
- 핵심 수치가 이미지나 차트에 있으면 텍스트만 보고 끝내지 않고 read_image나 browser_shot으로 실제 이미지를 본다.
- 키: 커넥터가 not_configured면 secret_request(connector)로 입력 페이지를 열고, 내가 거기에 넣는다.
- 쓰기는 send로 한다. 주문·이체는 Sonbal에서 내 승인을 기다린다. needs_approval이면 다시 보내지 말고
  approval_result로 결과를 읽는다. still_running이면 call_result로 받는다.
- 읽기, 내려받기, 양식 채우기는 묻지 않고 한다. 브라우저에서 결제·보내기·게시·삭제가 되는 단추는, 내 요청에 바로 그 일을
  하라고 적혀 있지 않으면 누르기 직전에 묻는다.
- 브라우저: 작업마다 session 이름을 정하고 browser_tabs new로 내 탭과 별개인 탭을 연다. 클릭은 snapshot의 @ref로 하고,
  끝나면 연 탭을 닫는다. 메뉴를 따라 들어갈 때는 then: ["<이름>", "<이름>"]으로 한 번에 간다. 내 기존 탭은 쓰라고 한 경우에만 browser_tabs take로 가져오고 끝나면 release한다.
  시간 초과나 not_executed 뒤에는 다시 보내기 전에 browser_tabs status로 확인해 클릭·결제를 두 번 보내지 않는다.
  로그인은 browser_login이나 {{secret:<site>.<field>}}로 하고, 내가 해야 하는 단계(코드,
  CAPTCHA, 패스키)만 나에게 넘긴다.
- 브라우저나 휴대폰 일에서 내가 "앞으로는 이렇게 해"라고 하면 remember로 적어 둔다.
- 다른 AI에게 맡기거나 물어보라고 하면 room_post로 보내고, 결과가 오면(room) 나에게 알려 준다.
```

## 더 넣으면 좋은 줄

쓰는 방식에 따라 이런 줄이 도움이 됩니다.

- 언어와 출처: "특정 나라에 대한 조사는 영어 자료와 함께 현지어 1차 자료도 읽는다."
- 기본값: "국내 주식은 kis 커넥터, 계좌 프로필 `main`을 쓴다."
- 출력: "데이터 표는 답에 넣고 전체 시계열은 CSV로 저장한다."

AI에게 무엇을 하지 말라는 줄은 대부분 일을 일찍 멈추게 만듭니다. 그런 제한은 언제든 바꿀 수 있는 Sonbal 설정
(`config`, 승인 규칙)에 맡기세요.

## 오래된 지침 손보기

최근 모델은 지침을 잘 따르기 때문에, 오래된 지침이 오히려 방해가 될 수 있습니다. Anthropic의
[Opus 5.6 안내](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-6)는 먼저 잘 되는
지침은 그대로 두고, 문제가 보이는 곳만 고치라고 합니다. 나머지는 이 안내와
[프롬프트 공통 원칙](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices),
[Claude Code의 CLAUDE.md 안내](https://code.claude.com/docs/en/memory)에서 가져왔습니다.

- **같은 말은 한 번만 적습니다.** 두 줄이 서로 다르면 AI가 둘 중 아무거나 따를 수 있습니다.
- **옛 모델용 줄은 뺍니다.** "단계별로 생각해", "꼼꼼하게 해", "반드시! 무조건!", 짧게 쓰려고 문장을 줄이라는 규칙이
  그렇습니다. 최근 모델은 이런 줄 때문에 너무 많이 읽거나 글이 어색해집니다.
- **"항상" 대신 경우를 적습니다.** "항상 다 읽어"보다 "목록이면 끝까지 읽어"가 낫습니다.
- **물어볼 곳을 정해 줍니다.** 꼭 확인받을 일 몇 가지를 적으세요. 없으면 조심스러운 모델이 사소한 일까지 물을 수 있습니다.
- **안내 문서의 예시 문구를 Claude Code에 그대로 붙이지 않습니다.** Claude Code에는 이미 자체 지침이 있습니다.
