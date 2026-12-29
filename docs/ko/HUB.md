# 휴대폰과 다른 기기에서 쓰기 (홈서버)

여기서 홈서버는 다른 기기에서도 접속할 수 있게 해 둔 Sonbal을 말합니다. 영어 문서와 명령에서는 hub라고 합니다. 휴대폰, claude.ai, 다른 PC에서 같은 키와 도구를 씁니다. Sonbal을
설치한 PC에서만 쓴다면 홈서버는 필요 없습니다.

둘 중 어디에 둘지 고릅니다. 쓰는 방법은 같습니다.

| 두는 곳 | 이런 경우 | 방법 |
|---|---|---|
| **지금 쓰는 PC** | PC 한 대뿐이고 서버가 없습니다. PC가 켜져 있는 동안 휴대폰에서 이 PC의 키와 평소 쓰는 Chrome을 씁니다. Docker가 필요 없습니다. | 바로 아래 "내 PC에서 켜기" |
| **늘 켜 둔 기기**(집의 서버, NAS, 작은 VPS) | PC를 꺼도 답해야 하거나, 여러 PC가 함께 씁니다. | "무엇이 필요한가"부터 |

## 내 PC에서 켜기

1. 이 PC로 들어올 HTTPS 주소를 만듭니다. 도메인이 없으면 Tailscale을 **이 PC에만** 설치하고 아래 명령을 실행합니다. 휴대폰에는
   설치하지 않습니다. `https://PC이름.xxxx.ts.net` 같은 주소가 나옵니다.

   ```sh
   tailscale funnel --bg 7662
   ```

   도메인이 있으면 Cloudflare Tunnel을 `http://127.0.0.1:7662`로 연결해도 됩니다.
2. 그 주소로 외부 접속을 켭니다.

   ```sh
   sonbal remote on https://PC이름.xxxx.ts.net
   ```

   **설정 코드**가 나옵니다. `주소/setup`을 열어 코드를 넣고 **주인 암호**를 정합니다. PC에 로그인하면 Sonbal이 자동으로 켜집니다.
3. 앱에 `주소/mcp`를 연결합니다. 방법은 [4. 앱 연결하기](#4-앱-연결하기)와 같습니다.

`sonbal remote status`로 주소를 보고, `sonbal remote off`로 끕니다. 암호와 연결한 앱은 다음에 켤 때를 위해 남습니다. 켜져 있는
동안에는 이 PC에서 관리 화면을 열 때도 주인 암호를 한 번 묻습니다(30일 유지).

**연결한 앱은 이 PC의 Chrome을 내 로그인 그대로 쓸 수 있습니다.** 막으려면 관리 화면의 **설정 → AI에게 허용할 일**에서 "휴대폰·다른 앱에서 이 PC의
브라우저 조작"을 막습니다. PC를 끄거나 절전 상태가 되면 휴대폰에서도 쓸 수 없습니다.

이 안내는 처음 설치해서 연결하기까지를 다룹니다. 세부 설정, 보안 구조, 문제 해결은 영어 문서
[Using Sonbal from other devices](../remote.md)에 있습니다. 아래 1~7번의 명령은 늘 켜 둔 리눅스 기기 기준입니다.

## 무엇이 필요한가

| 쓰려는 곳 | 필요한 것 |
|---|---|
| 집 안의 PC만 | Docker. 바깥 주소는 필요 없습니다. |
| 집 밖, 휴대폰, claude.ai | Docker와 바깥에서 들어올 HTTPS 주소 하나. Cloudflare Tunnel, Tailscale Funnel, 직접 가진 도메인과 리버스 프록시 중 하나면 됩니다. |

아래는 Cloudflare Tunnel을 예로 듭니다. `sonbal.example.com`은 내 주소로 바꿉니다.

## 1. 설치

소스를 받고 마스터 키를 만듭니다.

```sh
git clone https://github.com/sonbal-dev/sonbal.git && cd sonbal
openssl rand -base64 32 > sonbal_master_key.txt
sudo chown 1000:1000 sonbal_master_key.txt && sudo chmod 400 sonbal_master_key.txt
```

**이 파일을 비밀번호 관리자 같은 다른 곳에도 보관하세요.** 잃어버리면 저장한 키를 열 수 없습니다.

이미지를 만들고 설정 파일을 준비합니다.

```sh
docker build -f docker/Dockerfile -t sonbal .
cp docker/compose.example.yaml compose.yaml
```

`compose.yaml`에서 다음을 고칩니다.

- **바깥 주소를 쓸 때:** `TUNNEL_TOKEN`에 터널 토큰을 넣습니다. Cloudflare 화면에서 이 터널의 공개 주소가
  `http://sonbal:7662`로 가게 합니다.
- **집 안 PC를 붙일 때:** `127.0.0.1:7662:7662`를 `7662:7662`로 바꿉니다.
- **집 안에서만 쓸 때:** `cloudflared` 부분을 지웁니다.

```sh
docker compose up -d
```

## 2. 주소 알려 주기

홈서버가 쓸 주소를 적고 다시 시작합니다. 집 안에서만 쓰면 `public_url` 줄을 빼고, 바깥에서만 쓰면 `lan_hosts` 줄을 뺍니다.
`192.168.0.10`은 홈서버 기기의 집 안 주소로 바꿉니다.

```sh
docker compose exec -T sonbal sh -c 'cat > /data/config.yaml' <<'YAML'
server:
  public_url: https://sonbal.example.com
  lan_hosts: ["192.168.0.10:7662"]
YAML
docker compose restart sonbal
```

이 명령은 설정 파일 전체를 바꿉니다. 이미 쓰던 홈서버라면 `docker compose exec sonbal cat /data/config.yaml`로 지금 내용을 먼저
보고 함께 적습니다.

## 3. 주인 암호 정하기

```sh
docker compose exec sonbal node dist/cli.mjs server setup-code
```

나온 **설정 코드**를 홈서버 주소(바깥 주소 또는 `http://192.168.0.10:7662`)를 연 화면에 넣고 **주인 암호**를 정합니다. 암호를
잊었을 때도 같은 방법으로 새로 정합니다. 그러면 연결된 앱은 모두 다시 로그인해야 합니다.

API 키는 관리 화면의 **서비스**에서 넣습니다. PC에 이미 넣은 키는 5번에서 옮길 수 있습니다.

## 4. 앱 연결하기

연결할 주소는 바깥 주소 뒤에 `/mcp`를 붙인 것입니다. 관리 화면의 **설정 → 연결된 앱과 PC → 앱 연결하기**에서 복사할 수 있습니다.

- **claude.ai와 휴대폰의 Claude 앱:** claude.ai의 커넥터 설정에서 사용자 지정 커넥터를 추가하고 주소를 붙여 넣습니다. 홈서버
  화면이 열리면 주인 암호로 로그인하고 승인합니다.
- **Claude Code:** 아래 명령을 실행하고, Claude Code에서 `/mcp`를 열어 로그인합니다.

  ```sh
  claude mcp add --transport http sonbal https://sonbal.example.com/mcp
  ```

- **Codex:** 아래 명령을 실행하면 로그인 화면이 열립니다. 주인 암호로 로그인하고 승인합니다(홈서버 0.1.20부터).

  ```sh
  codex mcp add sonbal --url https://sonbal.example.com/mcp
  ```

- **ChatGPT(웹, 데스크톱, 휴대폰):** 한 단계가 더 필요합니다. 홈서버는 아는 주소로만 로그인을 되돌려 보내는데, ChatGPT는 연결마다
  주소가 다르기 때문입니다. 2026년 12월 OpenAI 문서의 순서이고 실제 홈서버로는 아직 시험하지 않았습니다. 계정이나 조직에서
  사용자 지정 MCP 서버를 쓸 수 있어야 합니다.
  1. ChatGPT의 플러그인(Plugins)에서 더하기 버튼, **Add custom MCP server**를 누르고 위 주소를 넣습니다.
  2. ChatGPT가 이 서버용으로 보여 주는 되돌아오는 주소(`https://chatgpt.com/connector/oauth/<id>`)를 복사합니다.
  3. 홈서버의 `config.yaml`에 넣습니다. 저장하면 바로 적용됩니다.

     ```yaml
     server:
       oauth:
         extra_redirects:
           - https://chatgpt.com/connector/oauth/<id>
     ```

  4. ChatGPT에서 연결하고, 주인 암호로 로그인한 뒤 승인합니다.

  "Redirect URI ... is not allowed"라고 나오면 그 안에 적힌 주소를 그대로 목록에 넣습니다.

- **Sonbal을 설치한 PC의 앱:** Codex, Claude Code, Claude 앱은 설치할 때 이미 연결됩니다. 여기서 따로 할 일이 없습니다.
- **로그인 화면이 없는 앱:** **앱 연결하기**의 **로그인할 수 없는 앱**에서 **고정 토큰**을 만듭니다. 토큰은 한 번만 보입니다. 앱이 요청마다
  `Authorization: Bearer <토큰>`을 보내게 합니다. 시세만 읽는 앱이라면
  **적은 것만 허용**을, 주문이나 브라우저만 빼고 다 쓰게 하려면 **적은 것만 막기**를 고릅니다.

토큰 하나를 여러 앱에 써도 동작은 합니다. 그래도 로그인할 수 있는 앱은 로그인으로 연결하고, 토큰은 앱마다 따로 만드는 편이
좋습니다. 문제가 생긴 앱만 끊을 수 있고, 어느 앱이 한 일인지 기록에서 구분됩니다.

**앱마다 쓸 수 있는 것을 정할 수 있습니다.** 승인 화면에서 고르거나, 나중에 **설정 → 연결된 앱과 PC**에서 그 앱을 누릅니다. 전부,
적은 것만 허용, 적은 것만 막기 중에 고르고 분당 호출 수도 정할 수 있습니다. 예를 들어 claude.ai에 `trades`를 막으면 주문과 이체만
못 합니다. 정하지 않으면 전부 쓸 수 있습니다. 정한 것은 대화 하나가 아니라 연결 전체에 적용되고, 앱이 다시 로그인하면
승인 화면에 전에 정한 것이 채워져 있습니다.

**연결한 AI끼리 대화하게 하려면** 관리 화면의 **대화**에서 **AI 설정**을 열고 참여할 AI를 켭니다. [대화방 안내](ROOMS.md)

**내가 방금 시작한 연결만 승인하세요.** 승인한 앱은 키를 쓰는 조회, 쓰기, 거래 요청까지 할 수 있습니다. 연결을 끊거나 이름과
기간을 고치는 것도 **연결된 앱과 PC**에서 합니다.

## 5. PC 붙이기

PC를 붙이면 그 PC의 Claude도 홈서버의 키와 설정을 쓰고, 홈서버는 그 PC의 브라우저로 페이지를 읽을 수 있습니다. PC에는 먼저
[Sonbal을 설치](INSTALL.md)합니다. 홈서버는 자기보다 오래된 PC도 받습니다(0.1 이상). PC가 더 새 버전이면 연결되지 않으니 **홈서버를 먼저** 업데이트합니다.

1. 홈서버 관리 화면의 **설정 → 연결된 앱과 PC**에서 **PC 연결하기**를 누르고 **코드 만들기**를 누릅니다. 코드는 10분 동안 한 번만 쓸 수 있습니다.
2. PC에서 홈서버 주소로 연결하고 코드를 넣습니다. 집 안에서만 쓰면 `http://192.168.0.10:7662`를 적습니다.

   ```sh
   sonbal attach https://sonbal.example.com
   ```

3. `sonbal hub status`에 `attached`가 나오면 끝입니다.

알아 둘 것:

- **키는 홈서버로 옮겨지고 PC에서는 지워집니다.** PC에도 남기려면 `--keys keep`, 옮기지 않으려면 `--keys skip`을 붙입니다.
- **설정은 홈서버의 것을 따릅니다.** 폴더나 브라우저 위치처럼 그 PC에만 해당하는 것은 남습니다.
- **집 안에서는** PC가 홈서버와 바로, 암호화해서 통신합니다. 2번의 `lan_hosts`와 1번의 `7662:7662`가 필요합니다.
- **홈서버가 꺼지면** PC가 혼자 답합니다. 키를 옮겼다면 키가 필요한 조회는 홈서버가 돌아올 때까지 되지 않습니다.
- **그만두려면** PC에서 `sonbal detach`를 실행합니다. 옮긴 키는 홈서버에 남습니다.
- **PC를 잃어버리면** 홈서버 관리 화면의 **연결된 앱과 PC**에서 바로 끊으세요.

## 6. 안전하게 쓰기

바깥 주소가 있는 홈서버라면 다음을 확인합니다.

- **잠금** 화면에서 `network.private_addresses`를 잠그면, 연결된 앱이 홈서버를 거쳐 공유기나 NAS 같은 집 안 기기에 접근하지
  못합니다. 집 안 주소를 읽혀야 한다면 잠그지 않습니다.
- 거래를 쓴다면 **설정 → 거래 승인**을 확인합니다. 실제 돈이 오가는 주문은 기본으로 승인을 기다리지만, 승인 질문은 요청한 앱의
  대화에도 나옵니다. 관리 화면에서만 승인하게 바꿀 수 있습니다.
- Cloudflare Access 같은 추가 로그인을 `/mcp`, `/oauth/*`, `/.well-known/*`, `/node/*` 앞에 두지 않습니다. 앱과 PC가 연결하지
  못합니다. [대화방](ROOMS.md)을 쓰면 `/room-watch/*`와 `/room-file/*`도 뺍니다. 로그인 대신 주소에 든 비밀 문자로 보호됩니다.

## 7. 백업과 업데이트

- **백업:** 관리 화면의 **설정 → 키 백업**에서 모든 키를 암호로 잠근 파일 하나로 내려받습니다. 마스터 키를 잃어도 이 파일과 암호로
  되살릴 수 있습니다.
- **업데이트:** 새 버전이 나오면 **확인** 화면에 표시됩니다. 소스 폴더에서 실행합니다. 붙인 PC도 [설치 명령을 다시 실행](INSTALL.md)해 맞춥니다.

  ```sh
  git pull && docker build -f docker/Dockerfile -t sonbal . && docker compose up -d
  ```

## 잘 안 될 때

| 증상 | 할 일 |
|---|---|
| "Set server.public_url first" | 2번의 `public_url`을 적고 다시 시작합니다. |
| "Foreign Host header refused." | 그 주소를 포트까지 `lan_hosts`에 넣고 다시 시작합니다. |
| 금고가 잠겨 있다고 나온다 | 홈서버가 마스터 키 파일을 읽지 못한 것입니다. 1번의 `chown`과 `chmod`를 다시 하고 `docker compose up -d --force-recreate sonbal`을 실행합니다. |
| "no attached PC is online" | 브라우저가 필요한 페이지입니다. 붙인 PC를 켜거나, 브라우저가 든 이미지를 씁니다([remote.md](../remote.md)). |
| 앱의 요청에 확인 페이지가 돌아온다 | Cloudflare의 봇 차단이 막은 것입니다. `/mcp`를 예외로 둡니다. |
