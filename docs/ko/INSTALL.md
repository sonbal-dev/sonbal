# Sonbal 설치 안내

Sonbal은 AI에게 맡겨 설치하는 것을 기본으로 합니다. 관리자 권한은 필요 없습니다.

## 1. AI에게 맡기기 (권장)

Claude Code, Claude 앱의 Code 탭, Codex처럼 **명령을 실행할 수 있는 AI**에게 이렇게 말합니다.

> https://github.com/sonbal-dev/sonbal/blob/main/llms-install.md 를 따라 Sonbal을 설치하고 단계마다 결과를 알려 줘.

AI가 설치 명령을 실행하기 전에 허용 여부를 물으면, 내용을 확인하고 허용합니다. 설치 명령은 다음 일을 합니다.

- Node 22 이상이 없으면 nodejs.org에서 받아 `~/.sonbal/node`에 둡니다(공식 체크섬으로 확인).
- Sonbal을 `~/.sonbal/app`에 설치하고, `sonbal` 명령을 쓸 수 있게 합니다.
- 설치된 Claude Desktop, Claude Code, Codex에 Sonbal을 등록합니다.
- Sonbal을 시작하고 점검한 뒤, 키가 필요 없는 첫 조회(업비트 시세)를 합니다.

끝나면 Claude Desktop은 껐다 켜고, Claude Code·Codex는 새 세션을 엽니다.

## 2. 채팅만 쓰는 경우 (Claude 앱)

claude.ai나 Claude 앱의 일반 채팅은 PC에서 명령을 실행할 수 없습니다. 이때는 `sonbal.mcpb` 파일을 받아 더블클릭하고
설치를 누릅니다(Claude 앱에 Node가 들어 있습니다). 브라우저 확장과 다른 프로그램 등록은 나중에 1번 방법으로 합니다.

설치한 뒤 AI 지침 파일에 몇 줄을 넣으면 AI가 Sonbal을 먼저, 끝까지 씁니다: [AGENT-INSTRUCTIONS.md](AGENT-INSTRUCTIONS.md).

## 3. 키 등록

API 키는 대화에 붙여 넣지 않습니다. AI에게 "fred 키 등록 페이지 열어 줘"처럼 말하면 키 입력 페이지가 열리고,
거기에 직접 입력합니다. 관리 화면(`sonbal open`)에서도 넣을 수 있습니다.

## 4. 확인, 업데이트, 제거

- 확인: `sonbal status`, 문제가 있으면 `sonbal doctor`(항목마다 고치는 법이 나옵니다).
- 쓰면서 생긴 문제: `sonbal issues`는 지난 7일의 실패를 누가 고쳐야 하는지(Sonbal, 사용법, 설정, 제공처)로 나누고, 느린 호출과 AI가 남긴 피드백을 보여 줍니다. 처리한 것은 `sonbal issues resolve <id> --status fixed --note "..."`로 표시하면 접힙니다.
- 업데이트: 설치 명령을 다시 실행합니다. 새 버전이 나오면 AI가 하루 한 번 알려 주고, 관리 화면의 **확인**에도 업데이트할 때까지 나옵니다. 홈서버를 쓰면 홈서버의 **확인** 화면에 나옵니다.
- 제거: `sonbal uninstall`. 키·설정·감사 기록(`~/.sonbal`)은 남습니다. 모두 지우려면 `sonbal uninstall --purge --yes`(되돌릴 수 없음).

## 확인된 환경

- Windows 11: 설치 스크립트로 설치부터 첫 조회까지 실측(Node 내려받기 포함 약 30초).
- Linux(Debian 12 컨테이너): 실측. 최소 설치 이미지에는 `libatomic1`이 필요합니다.
- macOS: GitHub의 Mac에서 설치와 실행을 확인했습니다(2026-12-29). 사용자 Chrome 조작과 붙여넣기는 아직 확인하지 않았습니다.
