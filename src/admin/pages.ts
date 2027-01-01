// The admin pages: HTML built as strings, plus a small inline script that posts the key form with fetch.
// Every interpolated value goes through esc(). Stored values are never passed in here, only "registered" flags.
import { createHash } from "node:crypto";
import { FAVICON_SVG } from "./icons.js";
import { BRAND } from "../brand.js";
import { EXPIRED_NOTE, RESTART_PENDING_NOTE, RESTART_SENDING_NOTE, UNRECORDED_NOTE } from "../core/approvals.js";

export type Lang = "en" | "ko";

export const langOf = (acceptLanguage: string | undefined): Lang => (/^\s*ko/i.test(acceptLanguage ?? "") ? "ko" : "en");

const T = {
  en: {
    keys: "Keys", notices: "Notices", none: "Nothing yet.", available: "No key needed", needsKey: "Key not complete", registered: "Key registered", findNone: "Nothing matches.", pageEntrySaved: "Saved: on", pageEntryOffSaved: "Saved: off", profilesHint: "Another account: type a new profile name and save only what differs (an account number, say). Fields left empty use the default profile's values when both use the same server.",
    noKey: "Not in use", enter: "Enter keys", profile: "Profile (account)",
    profileHint: "Letters, digits, \"_\" and \"-\". Use the default for your main account.", save: "Save", saving: "Saving...",
    saved: "Saved. You can close this page and tell your assistant to retry.", failed: "Could not save", back: "Back to the list",
    retry: `If the session expired or ${BRAND.product} restarted, run \`${BRAND.cli} open\` to open this page again, then save again.`,
    unreachable: `${BRAND.product} did not answer (it may have stopped).`,
    plugins: "Page reading plugins", pluginWaits: "waits for your confirmation",
    pluginHint: "Programs of others that help read web pages. Confirm only one you installed yourself and trust.",
    pluginFailed: "Could not confirm",
    siteSignIns: "Site sign-ins", siteName: "Site name", siteAdd: "Add",
    pageEntry: "Allow the browser to type this key into a page the user opened (browser fill/type, browser_run sonbal.fill).",
    originsKeysOnly: `This page was opened from a link an assistant was given, so it cannot change where this sign-in may be typed. To change the origins, run \`${BRAND.cli} open\`.`,
    pageEntryHint: "Off by default. Only you can turn it on, here.",
    signIn: "Sign-in", signInConnected: "Signed in", signInNone: "Not signed in", signInStart: "Sign in", signInAgain: "Sign in again",
    signInCallback: "Register this address as the redirect (callback) URL in the provider's app settings:",
    signInDone: "Signed in. Sonbal keeps and renews the sign-in; you can close this page.", signInFailed: "The sign-in did not complete.",
    unauthorized: "Not signed in", open: `Open the link ${BRAND.product} gave you, or run`, unknown: "Unknown connector",
    never: "Stored values are never shown again.",
    show: "Show", hide: "Hide", chars: "{n} characters entered",
    invalidProfile: "Invalid profile name: use letters, digits, \"_\" and \"-\".", noSuchFields: "None of the requested fields exist (requested / available)", connector: "Connector",
    approvals: "Approvals", tradeSettings: "Trade approvals",
    waiting: "Waiting for a decision", howAsked: "Choose when you are asked", history: "Recent approvals",
    signInAsk: "Sign in to {site} with your saved login?", signInOnce: "Allow once", signInAllowed: "Allowed", signInAlways: "Always allow this site", signInHint: "The assistant never sees the password. Then ask it to go on.",
    approve: "Approve", reject: "Reject", sending: "Working...", created: "Created", summary: "Request",
    status: "Status", result: "Result", amount: "Amount", estimated: "estimated",
    s_pending: "Waiting", s_approved: "Approved, sending", s_rejected: "Rejected", s_expired: "Expired", s_executed: "Sent", s_failed: "Failed",
    n_expired: "Not decided in time; nothing was sent", n_restarted: "Sonbal restarted; nothing was sent", n_unknown: "Sonbal restarted while sending; the outcome is unknown", n_unrecorded: "The approval could not be recorded; nothing was sent",
    pressAsk: "Press \"{name}\" on {site} (filter rule \"{rule}\")",
    by_chat: "in the chat", by_admin: "in the admin page", by_auto: "automatically",
    k_order: "order", k_cancel: "cancel", k_transfer: "transfer", k_other: "other",
    mode: "How trades are approved",
    m_confirm: "Ask me every time", m_confirm_d: "Every order, cancel and transfer waits for your approval in the chat or here.",
    m_auto: "Approve automatically within limits",
    m_auto_d: "Orders within the order limit of their currency and transfers within the transfer limit are approved at once, up to the daily count; cancels are always approved. Anything else asks you.",
    m_deny: "Block all trades", m_deny_d: "Every trade is refused before anything is sent.",
    orderLimits: "Order limits", transferLimits: "Transfer and withdrawal limits",
    limitsHint: "Per currency, never converted. A request in a currency without a limit, or whose amount is not known, is not approved automatically.",
    transferHint: "Transfers and withdrawals are approved automatically only in currencies listed here.",
    currency: "Currency", maxPerRequest: "Most per request", addRow: "Add a currency", remove: "Remove",
    chatApproval: "Where trade questions are asked in a chat",
    chat_any: "In every chat", chat_local: "Only on this computer",
    chatApprovalHint: "\"In every chat\" asks in the chat the trade came from, a remote app's too, or on the To do page when that app cannot ask. With \"Only on this computer\" a remote app's trade is not asked in its chat: it waits on the To do page until you decide.",
    dailyMax: "Automatic approvals per day", expiry: "A waiting approval expires after (seconds, 60 to 3600)",
    savedSettings: "Saved. New trades use these settings.", duplicate: "lists a currency twice",
    unreadable: "The stored trade settings are unreadable, so trades fail until they are saved again. The form shows the defaults.",
    locked: "The vault is locked, so settings cannot be read or saved.", notDone: "Not done",
    keysOnly: `This page was opened from a link an assistant was given, so it can enter keys only. To approve trades or change trade settings, run \`${BRAND.cli} open\`.`,
    fresh: "{n} new approval(s) waiting — show", gone: "No longer waiting", audit: "audit",
    notSignedIn: `Not signed in. Run \`${BRAND.cli} open\` to open this page, or open the link ${BRAND.product} gave you.`,
    dupHint: "Another waiting trade looks the same. It may be the same request asked twice; approve only the one you mean.",
    stoppingNow: `${BRAND.product} is stopping, so no decision was taken and nothing was sent. Waiting trades end when it stops; ask for the trade again after it restarts.`,
    lanOnly: "Key entry through the tunnel address is turned off (server.secret_entry: lan_only). Open the admin page on a LAN address (one listed in server.lan_hosts) to enter keys; nothing was stored.",
    plainRefused: "This address accepts only keys encrypted in the browser, and this page sent one unencrypted (it may be an old copy of the page). Reload the page and save again; nothing was stored.",
    sealedBad: "The encrypted value of {f} could not be opened: {why}. Reload the page and save again; nothing was stored.",
    keysLocked: "The vault is locked, so keys cannot be entered.",
    noCrypto: "This browser cannot encrypt the key on this address (encryption needs HTTPS or localhost), and keys are never sent here unencrypted. Open the admin page through its HTTPS address, or a LAN address, and save there. Nothing was sent.",
    sealFailed: "Could not encrypt the key in this browser, so nothing was sent",
    nodes: "Attached PCs",
    standaloneLocal: "hub unreachable ({cause}); this PC is answering on its own",
    standaloneFail: "hub unreachable ({cause}); hub.fallback is fail, so tool calls fail until it is back", nodeVersion: "Version", nodePaired: "Attached", nodeSignal: "Last signal",
    nodeNever: "never", nodeOn: "connected", nodeOff: "not connected", codeExpires: "Valid for {n} minutes, single use. It is shown only now.",
    nodeHint: "A disconnected PC attaches again only with a new pairing code.",
    remote: "Connections",
    publicUrl: "Public address (server.public_url)",
    noPublicUrl: "Set server.public_url first: until it is set, remote apps cannot connect or sign in, and /mcp answers 404.",
    howPublicUrl: "Add the address your tunnel serves (an origin: https, host, no path) to config.yaml on the hub, then restart the hub:",
    paste: "Address to paste", copy: "Copy", copied: "Copied.", copyFailed: "This browser could not copy it here; the address is selected, copy it yourself.",
    pasteHint: "How to connect depends on the app. An app that can sign in sends you here to approve it, and needs no token.",
    apps: "Connected apps", scope: "Scope", connectedAt: "Connected", lastUsed: "Last used",
    disconnect: "Disconnect", disconnectAll: "Disconnect all", disconnected: "Disconnected",
    personalToken: "Personal token", expiresAt: "Expires",
    personalName: "App name",
    personalUse: "Give the app the address and this header on every request:",
    tokenIssued: "Issued; valid until {expires}.",
    edit: "Edit",
    limitTitle: "What it may use", limitAll: "Everything", limitAllow: "Only what I list", limitDeny: "Everything except what I list",
    personalAllow: "Allowed, one a line", allowHint: "It only reads, and only these. A line is a tool name or get <connector> <path prefix>.",
    personalDeny: "Blocked, one a line", denyHint: "It holds however the call is made: through another tool, or with send. To close the web as well, block browser* and read_url too. Tools that change Sonbal's own settings are blocked along with it.",
    denyAdd: "Add", denyTrades: "Orders and transfers", denyWrites: "Anything that changes something", denyBrowser: "Browser", denyWeb: "Web reading", denyConnector: "A whole connector", denyPath: "One API path",
    personalRate: "Calls a minute (empty: no limit)",
    disconnectHint: "A disconnected app reconnects only by signing in and being approved again.",
    lifetimes: "Token lifetimes", accessLife: "Access token: {n} s", refreshLife: "Refresh token: {n} days, renewed and replaced on each use",
    redirects: "Extra redirect URIs (server.oauth.extra_redirects)",
    redirectsBuiltIn: "Always allowed: the claude.ai callback, and programs on the computer you sign in on (http on localhost, 127.0.0.1 or [::1], any port and path).",
    redirectUnusable: "ignored: must be https, or http on localhost/127.0.0.1/[::1], with no user name or fragment",
    se_any: "Keys can be entered on the public address (encrypted in the browser before they cross the tunnel) and on LAN hosts.",
    se_lan_only: "Keys can be entered only on a LAN host (server.lan_hosts), never through the public address.",
    lanHosts: "LAN hosts (server.lan_hosts)",
    storeDown: "Sign-in for apps is unavailable: {why}. It works again once the vault opens and the hub restarts.",
    restartToApply: "config.yaml has changed {keys} since the hub started; restart the hub to apply it.",
    readOnly: "Change the others in config.yaml on the hub; an assistant's config tool cannot change server.* settings.",
    signOut: "Sign out", signOutFailed: "Sign-out failed, try again",
    locks: "Locks", locksTitle: "Locks", grantsHint: "A key waits here before it goes to another connector or a new address for the first time. Once allowed, the call can be made again.",
    grantAllow: "Allow",
    backup: "Backup", backupPass: "Passphrase (at least 12 characters)", backupGo: "Download the backup", backupFile: "Backup file", backupReplace: "Replace keys that are already stored", backupRestoreGo: "Restore",
    backupDiffer: "The two passphrases differ.", backupShort: "The passphrase must be at least 12 characters.", backupMade: "Downloaded a backup of {n} keys.",
    backupDone: "Restored: {a} added, {r} replaced, {k} kept.", backupNoFile: "Choose a backup file first.",
    backupOnHub: "This PC keeps its keys on the hub: make and restore backups on the hub's admin page.",
    lockWritesNote: "Locking \"No sending, creating or deleting\" does not stop a connector that itself declares a sending request to be a read.",
    lockBlockAdminOff: "The AI can open this page in the browser and undo a lock. To stop that, choose Block for \"Drive Sonbal's settings pages\" under", lockAllow: "Allowed",
    lockSaved: "Saved.", lockKeysOnly: `This page was opened from a link an assistant was given, so it cannot change locks. Run \`${BRAND.cli} open\` to change them.`,
    ext: "Browser extension", bc: "Browser control", accept: "Accept",
    extOn: "connected", extSeen: "last seen", extDefault: "default", extPin: "Make default", extUnpin: "Stop using as default", extRemoveConfirm: `Remove this pairing? The extension pairs again only when you accept it (here or with ${BRAND.cli} browser status --accept) or after ${BRAND.cli} browser extension install.`, extFolder: "Folder", extBuild: "build",
  },
  ko: {
    keys: "키", notices: "알림", none: "아직 없습니다.", available: "키 필요 없음", needsKey: "키를 덜 넣음", registered: "키 등록됨", findNone: "맞는 것이 없습니다.", pageEntrySaved: "저장됨: 켜짐", pageEntryOffSaved: "저장됨: 꺼짐", profilesHint: "다른 계좌·계정은 새 프로필 이름을 적고 다른 값(예: 계좌번호)만 저장하면 됩니다. 비워 둔 칸은 같은 서버를 쓰는 한 default 프로필의 값을 씁니다.",
    noKey: "쓰지 않음", enter: "키 입력", profile: "프로필(계정)",
    profileHint: "영문, 숫자, \"_\", \"-\"만 쓸 수 있습니다. 주 계정은 default로 둡니다.", save: "저장", saving: "저장하는 중...",
    saved: "저장했습니다. 이 창을 닫고 어시스턴트에게 다시 시도하라고 말하세요.", failed: "저장하지 못했습니다", back: "목록으로",
    retry: `세션이 만료됐거나 ${BRAND.product}이 다시 시작됐다면 \`${BRAND.cli} open\`을 실행해 이 페이지를 다시 연 뒤 다시 저장하세요.`,
    unreachable: `${BRAND.product}이 응답하지 않았습니다(멈췄을 수 있습니다).`,
    plugins: "페이지 읽기 플러그인", pluginWaits: "확인을 기다림",
    pluginHint: "웹 페이지를 읽을 때 돕는 다른 사람의 프로그램입니다. 직접 설치했고 믿는 것만 확인하세요.",
    pluginFailed: "확인하지 못함",
    siteSignIns: "사이트 로그인", siteName: "사이트 이름", siteAdd: "추가",
    pageEntry: "사용자가 연 페이지에 브라우저가 이 키를 입력하도록 허용합니다(browser fill/type, browser_run sonbal.fill).",
    originsKeysOnly: `이 페이지는 어시스턴트에게 준 링크로 열려 이 로그인을 입력할 출처를 바꿀 수 없습니다. 출처를 바꾸려면 \`${BRAND.cli} open\`을 실행하세요.`,
    pageEntryHint: "기본은 꺼짐입니다. 여기서 사용자만 켤 수 있습니다.",
    signIn: "로그인 연결", signInConnected: "연결됨", signInNone: "연결 안 됨", signInStart: "로그인 연결", signInAgain: "다시 연결",
    signInCallback: "제공처 앱 설정에 이 주소를 Callback(리디렉션) URL로 등록하세요:",
    signInDone: "로그인이 연결됐습니다. Sonbal이 연결을 보관하고 갱신합니다. 이 페이지는 닫아도 됩니다.", signInFailed: "로그인 연결이 끝나지 않았습니다.",
    show: "보기", hide: "숨기기", chars: "{n}자 입력됨",
    unauthorized: "로그인되지 않았습니다", open: `${BRAND.product}이 준 링크를 열거나 다음을 실행하세요:`, unknown: "알 수 없는 커넥터",
    never: "저장된 값은 다시 보여 주지 않습니다.",
    invalidProfile: "프로필 이름이 올바르지 않습니다. 영문, 숫자, \"_\", \"-\"만 쓸 수 있습니다.", noSuchFields: "요청한 필드가 하나도 없습니다 (요청 / 사용 가능)", connector: "커넥터",
    approvals: "승인", tradeSettings: "거래 승인",
    waiting: "결정을 기다리는 일", howAsked: "언제 물을지 정하기", history: "최근 승인 기록",
    signInAsk: "{site}에 저장된 로그인으로 로그인할까요?", signInOnce: "이번만 허용", signInAllowed: "허용함", signInAlways: "이 사이트는 항상 허용", signInHint: "비밀번호는 AI에게 보이지 않습니다. 고른 뒤 AI에게 계속하라고 말해 주세요.",
    approve: "승인", reject: "거절", sending: "처리하는 중...", created: "요청 시각", summary: "내용",
    status: "상태", result: "결과", amount: "금액", estimated: "추정",
    s_pending: "대기", s_approved: "승인됨, 보내는 중", s_rejected: "거절됨", s_expired: "만료됨", s_executed: "보냄", s_failed: "실패",
    pressAsk: "{site}에서 \"{name}\" 누르기 (필터 규칙 \"{rule}\")",
    n_expired: "시간 안에 정하지 않아 보내지 않았습니다", n_restarted: "Sonbal이 다시 시작되어 보내지 않았습니다", n_unknown: "보내는 중에 Sonbal이 다시 시작되어 결과를 모릅니다", n_unrecorded: "승인을 기록하지 못해 보내지 않았습니다",
    by_chat: "대화에서", by_admin: "관리 화면에서", by_auto: "자동으로",
    k_order: "주문", k_cancel: "취소", k_transfer: "이체", k_other: "기타",
    mode: "거래 승인 방식",
    m_confirm: "매번 묻기", m_confirm_d: "모든 주문·취소·이체가 대화나 이 화면에서 승인을 기다립니다.",
    m_auto: "한도 안에서 자동 승인",
    m_auto_d: "그 통화의 주문 한도 안인 주문과 이체 한도 안인 이체는 하루 횟수까지 바로 승인합니다. 취소는 항상 승인합니다. 그 밖에는 묻습니다.",
    m_deny: "모든 거래 막기", m_deny_d: "모든 거래를 보내기 전에 거부합니다.",
    orderLimits: "주문 한도", transferLimits: "이체·출금 한도",
    limitsHint: "통화별이며 환산하지 않습니다. 한도가 없는 통화나 금액을 알 수 없는 요청은 자동 승인하지 않습니다.",
    transferHint: "이체와 출금은 여기 적은 통화만 자동 승인합니다.",
    currency: "통화", maxPerRequest: "한 건 최대 금액", addRow: "통화 추가", remove: "삭제",
    chatApproval: "거래 질문을 채팅에서 묻는 범위",
    chat_any: "모든 채팅에서", chat_local: "이 컴퓨터의 채팅에서만",
    chatApprovalHint: "'모든 채팅에서'는 거래를 요청한 채팅에서 묻고(원격 앱 포함), 물을 수 없는 앱이면 확인 화면에서 기다립니다. '이 컴퓨터의 채팅에서만'을 고르면 원격 앱의 거래는 채팅에서 묻지 않고, 내가 결정할 때까지 확인 화면에서 기다립니다.",
    dailyMax: "하루 자동 승인 횟수", expiry: "대기 중인 승인의 만료 시간(초, 60~3600)",
    savedSettings: "저장했습니다. 새 거래부터 이 설정을 씁니다.", duplicate: "같은 통화가 두 번 있습니다",
    unreadable: "저장된 거래 승인 설정을 읽을 수 없어 다시 저장할 때까지 거래가 실패합니다. 아래는 기본값입니다.",
    locked: "금고가 잠겨 있어 설정을 읽거나 저장할 수 없습니다.", notDone: "처리하지 못했습니다",
    keysOnly: `어시스턴트에게 전달된 링크로 연 화면이라 키 입력만 할 수 있습니다. 거래를 승인하거나 거래 승인 방식을 바꾸려면 \`${BRAND.cli} open\`을 실행하세요.`,
    fresh: "새 승인 요청 {n}건 — 보기", gone: "더 이상 대기 중이 아님", audit: "감사 기록",
    notSignedIn: `로그인되어 있지 않습니다. \`${BRAND.cli} open\`을 실행해 이 화면을 열거나, ${BRAND.product}가 준 링크를 여세요.`,
    dupHint: "같아 보이는 다른 거래가 기다리고 있습니다. 같은 요청이 두 번 왔을 수 있으니 의도한 것 하나만 승인하세요.",
    stoppingNow: `${BRAND.product}이 멈추는 중이라 결정하지 않았고 아무것도 보내지 않았습니다. 기다리던 거래는 멈출 때 끝납니다. 다시 시작한 뒤 거래를 다시 요청하세요.`,
    lanOnly: "터널 주소로는 키를 입력할 수 없게 설정되어 있습니다(server.secret_entry: lan_only). 키는 내부망 주소(server.lan_hosts에 적은 주소)로 관리 화면을 열어 입력하세요. 아무것도 저장하지 않았습니다.",
    plainRefused: "이 주소는 브라우저에서 암호화한 키만 받는데, 이 페이지가 암호화하지 않고 보냈습니다(오래된 페이지일 수 있습니다). 페이지를 새로 고친 뒤 다시 저장하세요. 아무것도 저장하지 않았습니다.",
    sealedBad: "{f}의 암호화된 값을 풀지 못했습니다: {why}. 페이지를 새로 고친 뒤 다시 저장하세요. 아무것도 저장하지 않았습니다.",
    keysLocked: "금고가 잠겨 있어 키를 입력할 수 없습니다.",
    noCrypto: "이 주소에서는 브라우저가 키를 암호화할 수 없습니다(암호화는 HTTPS나 localhost에서만 됩니다). 이 주소로는 키를 암호화하지 않고 보내지 않습니다. HTTPS 주소나 내부망 주소로 관리 화면을 열어 저장하세요. 아무것도 보내지 않았습니다.",
    sealFailed: "이 브라우저에서 키를 암호화하지 못해 아무것도 보내지 않았습니다",
    nodes: "연결된 PC",
    standaloneLocal: "홈서버에 닿지 않습니다({cause}). 이 PC가 혼자 답하고 있습니다.",
    standaloneFail: "홈서버에 닿지 않습니다({cause}). hub.fallback이 fail이라 홈서버가 돌아올 때까지 도구 호출은 실패합니다.", nodeVersion: "버전", nodePaired: "연결 시각", nodeSignal: "마지막 신호",
    nodeNever: "없음", nodeOn: "연결됨", nodeOff: "연결 안 됨", codeExpires: "{n}분 동안 유효하고 한 번만 쓸 수 있습니다. 지금 한 번만 보여 줍니다.",
    nodeHint: "끊은 PC는 새 페어링 코드가 있어야만 다시 연결됩니다.",
    remote: "연결",
    publicUrl: "공개 주소(server.public_url)",
    noPublicUrl: "먼저 server.public_url을 설정하세요. 그 전에는 원격 앱이 연결하거나 로그인할 수 없고 /mcp는 404로 답합니다.",
    howPublicUrl: "터널이 내주는 주소(https, 호스트만, 경로 없이)를 홈서버의 config.yaml에 적은 뒤 홈서버를 다시 시작하세요:",
    paste: "붙여 넣을 주소", copy: "복사", copied: "복사했습니다.", copyFailed: "이 브라우저에서는 여기서 복사할 수 없습니다. 주소를 선택해 두었으니 직접 복사하세요.",
    pasteHint: "앱마다 연결 방법이 다릅니다. 로그인할 수 있는 앱은 이 화면으로 보내 승인을 받으므로 토큰이 필요 없습니다.",
    apps: "연결된 앱", scope: "범위", connectedAt: "연결 시각", lastUsed: "마지막 사용",
    disconnect: "끊기", disconnectAll: "모두 끊기", disconnected: "끊었습니다",
    personalToken: "고정 토큰", expiresAt: "만료",
    personalName: "앱 이름",
    personalUse: "앱이 모든 요청에 이 주소와 아래 헤더를 쓰게 하세요:",
    tokenIssued: "발급했습니다. {expires}까지 쓸 수 있습니다.",
    edit: "편집",
    limitTitle: "쓸 수 있는 것", limitAll: "전부", limitAllow: "적은 것만 허용", limitDeny: "적은 것만 막기",
    personalAllow: "허용할 것(한 줄에 하나)", allowHint: "읽기만 하고, 여기 적은 것만 씁니다. 한 줄에 도구 이름이나 get <커넥터> <경로 앞부분>을 적습니다.",
    personalDeny: "막을 것(한 줄에 하나)", denyHint: "다른 도구나 send로 돌아가도 막힙니다. 웹으로 보는 것까지 막으려면 browser*와 read_url도 넣으세요. Sonbal 설정을 바꾸는 도구도 함께 막힙니다.",
    denyAdd: "넣기", denyTrades: "주문·이체", denyWrites: "바꾸는 일 전부", denyBrowser: "브라우저", denyWeb: "웹 읽기", denyConnector: "커넥터 하나", denyPath: "API 경로 하나",
    personalRate: "분당 호출 수(비우면 한도 없음)",
    disconnectHint: "끊은 앱은 다시 로그인하고 승인을 받아야만 다시 연결됩니다.",
    lifetimes: "토큰 수명", accessLife: "접근 토큰: {n}초", refreshLife: "갱신 토큰: {n}일, 쓸 때마다 새로 바뀌고 기간이 늘어남",
    redirects: "추가 되돌아오는 주소(server.oauth.extra_redirects)",
    redirectsBuiltIn: "항상 허용: claude.ai의 주소와, 로그인하는 컴퓨터에 있는 프로그램의 주소(http, localhost·127.0.0.1·[::1], 포트와 경로는 무관).",
    redirectUnusable: "무시됨: https이거나 localhost/127.0.0.1/[::1]의 http여야 하고, 사용자 이름이나 # 조각이 없어야 합니다",
    se_any: "공개 주소(터널을 지나기 전에 브라우저에서 암호화)와 내부망 주소 모두에서 키를 입력할 수 있습니다.",
    se_lan_only: "키는 내부망 주소(server.lan_hosts)에서만 입력할 수 있고, 공개 주소로는 입력할 수 없습니다.",
    lanHosts: "내부망 주소(server.lan_hosts)",
    storeDown: "앱 로그인을 쓸 수 없습니다: {why}. 금고가 열리고 홈서버를 다시 시작하면 다시 됩니다.",
    restartToApply: "홈서버가 시작된 뒤 config.yaml의 {keys} 값이 바뀌었습니다. 적용하려면 홈서버를 다시 시작하세요.",
    readOnly: "나머지 값은 홈서버의 config.yaml에서 바꿉니다. 어시스턴트의 config 도구로는 server.* 설정을 바꿀 수 없습니다.",
    signOut: "로그아웃", signOutFailed: "로그아웃하지 못했습니다. 다시 누르세요",
    locks: "잠금", locksTitle: "잠금", grantsHint: "키를 처음으로 다른 커넥터나 새 주소에 쓰려는 요청입니다. 허가하면 그 호출을 다시 할 수 있습니다.",
    grantAllow: "허가",
    backup: "백업", backupPass: "암호(12자 이상)", backupGo: "백업 내려받기", backupFile: "백업 파일", backupReplace: "이미 저장된 키도 백업 값으로 바꾸기", backupRestoreGo: "되살리기",
    backupDiffer: "두 암호가 다릅니다.", backupShort: "암호는 12자 이상이어야 합니다.", backupMade: "키 {n}개를 담은 백업을 내려받았습니다.",
    backupDone: "되살렸습니다: 추가 {a}, 바꿈 {r}, 그대로 {k}.", backupNoFile: "백업 파일을 먼저 고르세요.",
    backupOnHub: "이 PC는 키를 홈서버에 둡니다. 백업과 되살리기는 홈서버 관리 화면에서 하세요.",
    lockWritesNote: "'보내기·만들기·지우기 막기'를 잠가도, 커넥터가 스스로 조회라고 적어 둔 요청은 막지 못합니다.",
    lockBlockAdminOff: "AI가 브라우저로 이 화면을 열어 잠금을 풀 수도 있습니다. 막으려면 \"Sonbal 설정 페이지 조작\"을 \"막기\"로 바꾸세요:", lockAllow: "AI에게 허용할 일 열기",
    lockSaved: "저장했습니다.", lockKeysOnly: `이 페이지는 어시스턴트에게 준 링크로 열려 잠금을 바꿀 수 없습니다. \`${BRAND.cli} open\`을 실행해 여세요.`,
    ext: "브라우저 확장", bc: "브라우저 제어", accept: "수락",
    extOn: "연결됨", extSeen: "마지막 연결", extDefault: "기본", extPin: "기본으로 쓰기", extUnpin: "기본 해제", extRemoveConfirm: `이 페어링을 삭제할까요? 확장은 내가 수락하거나(여기서, 또는 ${BRAND.cli} browser status --accept) ${BRAND.cli} browser extension install을 다시 실행한 뒤에만 다시 페어링됩니다.`, extFolder: "폴더", extBuild: "빌드",
  },
} as const;

export const text = (lang: Lang) => T[lang];

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
/** "1 tabs" is "1 tab": the English counts are written for many. */
export const single = (s: string): string => s.replace(/\b1 (tab|tool|day|rule|call|key)s\b/g, "1 $1");

export const esc = (v: unknown): string => String(v).replace(/[&<>"']/g, (c) => ESC[c]!);

/** A time on the page: sent as the server has it, shown by the page in the reader's own time zone (TIME_SCRIPT). day: the date alone. */
export const timeTag = (iso: string, day = false): string => `<time datetime="${esc(iso)}"${day ? " data-day" : ""}>${esc(day ? when(iso).slice(0, 10) : when(iso))}</time>`;
export const TIME_SCRIPT = `
for (const t of document.getElementsByTagName?.("time") ?? []) {
  const d = new Date(t.dateTime), two = (n) => String(n).padStart(2, "0");
  if (!isNaN(d)) t.textContent = d.getFullYear() + "-" + two(d.getMonth() + 1) + "-" + two(d.getDate()) + ("day" in t.dataset ? "" : " " + two(d.getHours()) + ":" + two(d.getMinutes()));
}
`;
/** An ISO time as a person reads it, to the minute: "2026-12-23 11:57". */
export const when = (iso: string): string => iso.replace(/^(\d{4}-\d\d-\d\d)T(\d\d:\d\d).*$/s, "$1 $2");

/** The tab's icon (served by server.ts, without a sign-in). */
/** Browsers keep a page's icon by its address: a new picture gets a new one. */
export const ICON_V = `?v=${createHash("sha256").update(FAVICON_SVG).digest("hex").slice(0, 8)}`;
export const ICON_LINKS = `<link rel="icon" href="/favicon.ico${ICON_V}" sizes="32x32"><link rel="icon" href="/favicon.svg${ICON_V}" type="image/svg+xml"><link rel="apple-touch-icon" href="/apple-touch-icon.png${ICON_V}">`;

// Posts to /logout as JSON from the hub's own page (the same-Origin rule for writes), then goes to the sign-in page.
// A 401 means the session had already ended (elsewhere, or a new owner password): the sign-in page is next either way.
// Wrapped in a block so its names never clash with the page's own script.
export const SIGN_OUT_SCRIPT = `
{
  const so = document.getElementById("signout");
  if (so) so.addEventListener("click", async () => {
    so.disabled = true;
    try {
      const r = await fetch("/logout", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      if (r.ok || r.status === 401) { location.replace("/login"); return; }
      const j = await r.json().catch(() => ({}));
      so.title = j.error || ("HTTP " + r.status);
    } catch (err) { so.title = ""; /* no answer: shown as failed below */ }
    so.textContent = so.dataset.failed;
    so.disabled = false;
  });
}
`;

/** `mcp`: an external MCP server's state (its process, tool count, last error, whether it waits for confirmation). */
export interface ConnectorRow {
  id: string; title: string; category?: string; usable: boolean; hasKeys: boolean; needsKeys: boolean;
  /** Registered key expiry dates that are near or past (design 8 section 7). */
  expiry?: Array<{ profile: string; date: string; days_left: number; state: "ok" | "soon" | "expired" }>;
  /** `signIn`: does nothing before the user signs in to it, and they have not; `away`: its own server does not answer now. */
  mcp?: { state: string; tools: number; error?: string; waits: boolean; signIn?: boolean; away?: boolean };
}

/** `warning`: a line shown at the top (server mode without server.public_url); `hub`: server mode. */
export interface SiteRow { name: string; fields: string[] }
/** A renderer plugin on the keys page: `waits` when policy.extensions is confirm and the owner has not confirmed it. */
export interface PluginRow { id: string; label: string; waits: boolean; keyId?: string }

export const PLUGINS_SCRIPT = `
for (const b of document.querySelectorAll("button[data-plugin], button[data-mcp], button[data-grant]")) b.addEventListener("click", async () => {
  const out = document.getElementById("pl-out");
  b.disabled = true;
  try {
    const mcp = b.dataset.mcp !== undefined, grant = b.dataset.grant !== undefined;
    const r = grant
      ? await fetch("/api/secret-grants", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: b.dataset.grant, allow: b.dataset.allow === "1" }) })
      : await fetch(mcp ? "/api/mcp/confirm" : "/api/plugins/confirm", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: mcp ? b.dataset.mcp : b.dataset.plugin }) });
    const j = await r.json().catch(() => ({}));
    if (r.ok) { location.reload(); return; }
    out.className = "bad"; out.textContent = out.dataset.failed + ": " + (j.error || ("HTTP " + r.status));
  } catch (err) { out.className = "bad"; out.textContent = out.dataset.failed; }
  b.disabled = false;
});
`;

/** The connector categories as the key list names them, in its order (src/connectors/categories.ts has what each covers). */
export const CATEGORY_NAMES: Readonly<Record<string, Record<Lang, string>>> = {
  equity_kr: { ko: "국내 증권·공시", en: "Korean brokers and filings" }, equity: { ko: "해외 주식", en: "Stocks" }, crypto: { ko: "코인", en: "Crypto" },
  macro: { ko: "경제 지표", en: "Economic data" }, "korea-stats": { ko: "국내 통계", en: "Korean statistics" }, "korea-realestate": { ko: "부동산", en: "Korean real estate" },
  "korea-public": { ko: "공공데이터·법령", en: "Korean public data" }, "korea-portal": { ko: "지도·포털", en: "Korean portals and maps" },
  phone: { ko: "휴대폰", en: "Phone" }, travel: { ko: "항공·숙박", en: "Flights and hotels" }, "travel-info": { ko: "날씨·여행 정보", en: "Weather and travel facts" }, ai: { ko: "AI 모델", en: "AI models" },
};

/** `prefill`: the starting text of a non-secret field. `multiline`: a text area (one value per line). */
export interface FieldRow { name: string; label: string; secret: boolean; help?: string; registered: boolean; prefill?: string; multiline?: boolean; /** Shown, not sent: the session may not change it. */ readOnly?: boolean }

// In server mode the form carries data-seal: "required" (the page came through the tunnel address: values are sealed
// to the hub's transport key, never sent plain) or "optional" (a LAN or local address: sealed when the browser can,
// which on plain HTTP it cannot, since crypto.subtle exists only on HTTPS and localhost). Without data-seal (local
// mode, 127.0.0.1) values go plain as before. sealValue comes from sealScript(), prepended in server mode.
// The server judges the address by the Host header, which a tunnel may rewrite to a local name (and a page navigation
// carries no Origin), so the page also checks its own address: an https page outside localhost came through a tunnel or
// proxy and always seals, and under data-lanonly (server.secret_entry: lan_only) it refuses key entry, as the server does.
export const SCRIPT = `
const form = document.getElementById("f"), out = document.getElementById("out"), btn = form.querySelector('button[type="submit"]');
const remoteHttps = location.protocol === "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(location.hostname.toLowerCase());
const sealMode = form.dataset.seal ? (remoteHttps ? "required" : form.dataset.seal) : "";
const canSeal = typeof sealValue === "function" && !!(globalThis.crypto && globalThis.crypto.subtle);
const fail = (msg) => { out.className = "bad"; out.textContent = msg; };
const refusal = sealMode && remoteHttps && form.dataset.lanonly ? form.dataset.lanonly : sealMode === "required" && !canSeal ? form.dataset.nocrypto : "";
if (refusal) { fail(refusal); btn.disabled = true; for (const i of form.querySelectorAll("input")) i.disabled = true; }
// Show or hide a key while typing or after pasting, and say how many characters the field holds (spaces at either end
// are not counted: the server removes them).
for (const b of form.querySelectorAll("button[data-eye]")) {
  b.addEventListener("click", () => {
    const i = document.getElementById(b.dataset.eye), shown = i.type === "text";
    i.type = shown ? "password" : "text";
    b.textContent = shown ? form.dataset.show : form.dataset.hide;
    b.setAttribute("aria-pressed", String(!shown));
  });
}
const count = (i) => {
  const c = document.querySelector('[data-count="' + i.id + '"]');
  if (c) c.textContent = i.value === "" ? "" : form.dataset.chars.replace("{n}", String(i.value.trim().length));
};
for (const i of form.querySelectorAll("[data-field]")) i.addEventListener("input", () => count(i));
// Seals every value to the hub's public key (fetched for each save, so a new hub key is picked up), each bound to its
// key slot "<connector>\\n<field>". Returns undefined after showing why it could not.
async function sealAll(connector, values) {
  let jwk;
  try {
    const r = await fetch("/api/transport-key");
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.jwk) { fail(form.dataset.failed + ": " + (j.error || ("HTTP " + r.status)) + ". " + form.dataset.retry); return undefined; }
    jwk = j.jwk;
  } catch (err) { fail(form.dataset.failed + ": " + form.dataset.unreachable + " (" + err + "). " + form.dataset.retry); return undefined; }
  try {
    const sealed = {};
    for (const [f, v] of Object.entries(values)) sealed[f] = await sealValue(jwk, v, connector + "\\n" + f);
    return sealed;
  } catch (err) { fail(form.dataset.sealfailed + " (" + err + ")."); return undefined; }
}
// The page entry box saves by itself: a change is sent at once, with no key values.
const peBox = document.getElementById("page_entry"), peOut = document.getElementById("pe_out");
if (peBox) peBox.addEventListener("change", async () => {
  const want = peBox.checked;
  const body = { connector: form.dataset.connector, profile: document.getElementById("profile").value, page_entry: want };
  if (sealMode && canSeal) body.sealed = {}; else body.values = {};
  peBox.disabled = true; peOut.className = "mut"; peOut.textContent = form.dataset.saving;
  try {
    const r = await fetch("/api/secrets", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (r.ok) { peBox.dataset.initial = String(want); peOut.className = "ok"; peOut.textContent = want ? peBox.dataset.on : peBox.dataset.off; }
    else { peBox.checked = !want; peOut.className = "bad"; peOut.textContent = form.dataset.failed + ": " + String(j.error || ("HTTP " + r.status)); }
  } catch (err) { peBox.checked = !want; peOut.className = "bad"; peOut.textContent = form.dataset.failed + ": " + form.dataset.unreachable + " (" + err + ")"; }
  peBox.disabled = false;
});
form.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (refusal) { fail(refusal); return; }
  const values = {};
  for (const i of form.querySelectorAll("[data-field]")) if (i.value !== "") values[i.dataset.field] = i.value;
  const body = { connector: form.dataset.connector, profile: document.getElementById("profile").value };
  const pe = document.getElementById("page_entry");
  btn.disabled = true; out.className = "mut"; out.textContent = form.dataset.saving;
  if (sealMode && canSeal) {
    const sealed = await sealAll(body.connector, values);
    if (!sealed) { btn.disabled = false; return; }
    body.sealed = sealed;
  } else body.values = values;
  try {
    const r = await fetch("/api/secrets", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (r.ok) {
      for (const i of form.querySelectorAll("[data-field]")) { i.value = ""; count(i); }
      for (const b of form.querySelectorAll("button[data-eye]")) if (b.getAttribute("aria-pressed") === "true") b.click();
      out.className = "ok"; out.textContent = form.dataset.saved;
    } else {
      // A refusal that says what to do (the hub did not answer: 502/503) gets no session hint; others may be an expired session.
      const why = String(j.error || ("HTTP " + r.status)).replace(/\.+$/, "");
      fail(form.dataset.failed + ": " + why + "." + (r.status === 502 || r.status === 503 ? "" : " " + form.dataset.retry));
    }
  } catch (err) { fail(form.dataset.failed + ": " + form.dataset.unreachable + " (" + err + "). " + form.dataset.retry); }
  btn.disabled = false;
});
`;

// ---- trade approvals (design 6.7, 6.12) ----------------------------------------------------------------------------

/** One approval as the page and GET /api/approvals show it. Summaries come redacted from the store. */
export interface ApprovalRow {
  id: string; summary: string; kind: string; amount?: { currency: string; value: number; estimated?: boolean };
  details?: Array<{ name: string; value: string }>;   // every other field the request sends (masked where needed)
  possible_duplicate?: true;                          // another waiting approval has the same connector and summary or request
  connector: string; tool: string; session: { client: string; route: string }; status: string;
  created: string; expires: string; left_s?: number;
  decided?: { by: string; decision: string; at: string; note?: string };
  note?: string;
  result?: { ok: boolean; cause?: string; error?: string; audit_id?: string };
}

// Decides with fetch (the CSP allows only same-origin connections) and counts down the time left. Nothing on the page
// moves by itself, so a click never lands on a card that slid under the pointer: a card that is no longer waiting
// (decided here or elsewhere, or expired) keeps its place and height, its buttons disabled and hidden, its status
// shown. New approvals (checked every 5 s while the page is visible) show a fixed banner; the page reloads only when
// the user clicks it.
export const APPROVAL_SCRIPT = `
const q = document.getElementById("q"), D = q.dataset, banner = document.getElementById("new");
const t0 = Date.now();
const fmt = (s) => Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
const cards = () => Array.from(document.querySelectorAll("[data-approval]"));
const decisionButtons = (card) => Array.from(card.querySelectorAll("button[data-decision]"));
function settle(card, text, cls) {
  card.dataset.done = "1";
  for (const x of decisionButtons(card)) { x.disabled = true; x.style.visibility = "hidden"; }
  const st = card.querySelector(".st");
  st.className = "st " + cls; st.textContent = text;
}
function tick() {
  const passed = Math.floor((Date.now() - t0) / 1000);
  for (const card of cards()) {
    const el = card.querySelector("[data-left]");
    if (!el || card.dataset.done) continue;
    const left = Math.max(0, Number(el.dataset.left) - passed);
    el.textContent = fmt(left);
    if (left === 0 && !card.dataset.busy) settle(card, D.s_expired, "mut");
  }
}
tick(); setInterval(tick, 1000);
for (const card of cards()) for (const b of decisionButtons(card)) b.addEventListener("click", async () => {
  if (card.dataset.done || card.dataset.busy) return;
  card.dataset.busy = "1";
  for (const x of decisionButtons(card)) x.disabled = true;
  const st = card.querySelector(".st");
  st.className = "st mut"; st.textContent = D.sending;
  try {
    const r = await fetch("/api/approvals/" + encodeURIComponent(card.dataset.approval), { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ decision: b.dataset.decision, ...(b.dataset.always ? { always: true } : {}) }) });
    const j = await r.json().catch(() => ({}));
    if (r.ok) {
      const res = j.result || {};
      settle(card, (j.status === "executed" && card.dataset.signin ? D.signin : D["s_" + j.status] || j.status) + (res.cause ? " (" + res.cause + ")" : "") + (res.audit_id ? " · " + D.audit + " " + res.audit_id : ""),
        j.status === "failed" ? "bad" : "ok");
    } else if (r.status === 404 || r.status === 409) {
      settle(card, D.notdone + ": " + (j.error || ("HTTP " + r.status)), "bad");
    } else {
      st.className = "st bad"; st.textContent = D.notdone + ": " + (j.error || ("HTTP " + r.status));
    }
  } catch (err) { st.className = "st bad"; st.textContent = D.notdone + ": " + D.unreachable; }
  delete card.dataset.busy;
});
async function poll() {
  if (document.hidden) return;
  try {
    const r = await fetch("/api/approvals");
    if (!r.ok) return;
    const j = await r.json();
    const shown = new Set(cards().map((c) => c.dataset.approval));
    const fresh = j.pending.filter((a) => !shown.has(a.id)).length;
    if (fresh > 0) { banner.textContent = D.fresh.replace("{n}", String(fresh)); banner.hidden = false; }
    const waiting = new Set(j.pending.map((a) => a.id));
    for (const card of cards()) {
      if (card.dataset.done || card.dataset.busy) continue;
      if (!waiting.has(card.dataset.approval)) {
        const rec = j.recent.find((a) => a.id === card.dataset.approval);
        settle(card, rec ? (D["s_" + rec.status] || rec.status) : D.gone, "mut");
      } else for (const x of decisionButtons(card)) x.disabled = false;   // still waiting: a failed try may be retried
    }
  } catch (err) { /* the daemon may be gone; the page stays as it is */ }
}
setInterval(poll, 5000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });
banner.addEventListener("click", () => location.reload());
`;

export function amountText(lang: Lang, a: ApprovalRow["amount"]): string {
  if (!a) return "";
  return `${Number(a.value).toLocaleString("en-US", { maximumFractionDigits: 20 })} ${a.currency}${a.estimated ? ` (${T[lang].estimated})` : ""}`;
}

export const label = (lang: Lang, prefix: "s_" | "by_" | "k_", key: string): string =>
  (T[lang] as unknown as Record<string, string>)[`${prefix}${key}`] ?? key;

export function resultText(lang: Lang, r: ApprovalRow): string {
  const parts: string[] = [];
  if (r.result) {
    if (r.result.cause) parts.push(r.result.cause);
    if (r.result.error) parts.push(r.result.error);
    if (r.result.audit_id) parts.push(`${T[lang].audit} ${r.result.audit_id}`);
  }
  if (r.note) parts.push(({ [EXPIRED_NOTE]: T[lang].n_expired, [RESTART_PENDING_NOTE]: T[lang].n_restarted, [RESTART_SENDING_NOTE]: T[lang].n_unknown, [UNRECORDED_NOTE]: T[lang].n_unrecorded } as Record<string, string>)[r.note] ?? r.note);
  else if (r.decided?.note) parts.push(r.decided.note);
  return parts.join(" · ");
}

// ---- trade approval settings (design 6.6) ---------------------------------------------------------------------------

export interface TradeSettingsView {
  approval: "confirm" | "auto" | "deny"; order_limits: Record<string, number>; transfer_limits: Record<string, number>;
  daily_max: number; expiry_s: number; chat_approval: "any_session" | "local_only";
}

// Collects the form into the stored shape and posts it; the server validates (its message comes back as is). The one
// check made here is a currency listed twice, which a JSON object could not carry to the server.
export const SETTINGS_SCRIPT = `
const form = document.getElementById("ts"), out = document.getElementById("out"), btn = form.querySelector('button[type="submit"]'), D = form.dataset;
function addRow(tbody) {
  const tr = document.createElement("tr");
  const c = document.createElement("input");
  c.dataset.cur = ""; c.autocomplete = "off"; c.spellcheck = false; c.maxLength = 16; c.placeholder = "USDT"; c.setAttribute("aria-label", D.currency);
  const v = document.createElement("input");
  v.dataset.val = ""; v.type = "number"; v.min = "0"; v.step = "any"; v.setAttribute("aria-label", D.max);
  const x = document.createElement("button");
  x.type = "button"; x.className = "sec"; x.textContent = D.remove; x.addEventListener("click", () => tr.remove());
  for (const el of [c, v, x]) { const td = document.createElement("td"); td.append(el); tr.append(td); }
  tbody.append(tr);
  return c;
}
// The amount read back under its field, so a zero too many is seen before it is saved.
function readBack(tr) {
  const v = tr.querySelector("[data-val]"), n = Number(v.value), td = v.parentElement;
  let el = td.querySelector(".hint");
  if (!el) { el = document.createElement("span"); el.className = "hint"; td.append(el); }
  let s = v.value.trim() === "" || !(n >= 1000) ? "" : n.toLocaleString("en-US", { maximumFractionDigits: 8 }) + " " + tr.querySelector("[data-cur]").value.trim().toUpperCase();
  if (s && document.documentElement.lang === "ko" && n >= 10000) {
    const words = [[1e12, "조"], [1e8, "억"], [1e4, "만"]].map(([u, w], i) => { const k = Math.floor((i ? n % (u * 1e4) : n) / u); return k ? k.toLocaleString("en-US") + w : ""; }).filter(Boolean).join(" ");
    s += " (" + words + (n % 1e4 ? " " + (n % 1e4).toLocaleString("en-US") : "") + ")";
  }
  el.textContent = s; el.hidden = s === "";
}
for (const tr of form.querySelectorAll("table.lim tbody tr")) readBack(tr);
form.addEventListener("input", (e) => { const tr = e.target.closest("table.lim tbody tr"); if (tr) readBack(tr); });
for (const b of form.querySelectorAll("[data-add]")) b.addEventListener("click", () => addRow(form.querySelector('[data-limits="' + b.dataset.add + '"] tbody')).focus());
for (const b of form.querySelectorAll("[data-remove]")) b.addEventListener("click", () => b.closest("tr").remove());
function limits(name) {
  const res = {}, seen = new Set(), table = form.querySelector('[data-limits="' + name + '"]');
  for (const tr of table.querySelectorAll("tbody tr")) {
    const cur = tr.querySelector("[data-cur]").value.trim(), val = tr.querySelector("[data-val]").value.trim();
    if (cur === "" && val === "") continue;
    if (seen.has(cur.toUpperCase())) throw new Error(table.dataset.label + ": " + D.duplicate + ": " + cur.toUpperCase());
    seen.add(cur.toUpperCase());
    res[cur] = val === "" ? null : Number(val);
  }
  return res;
}
const num = (id) => { const s = document.getElementById(id).value.trim(); return s === "" ? null : Number(s); };
form.addEventListener("submit", async (e) => {
  e.preventDefault();
  let body;
  try {
    const mode = form.querySelector('input[name="approval"]:checked');
    body = { approval: mode ? mode.value : null, order_limits: limits("order_limits"), transfer_limits: limits("transfer_limits"),
      daily_max: num("daily_max"), expiry_s: num("expiry_s"), chat_approval: document.getElementById("chat_approval").value };
  } catch (err) { out.className = "bad"; out.textContent = D.failed + ": " + err.message; return; }
  btn.disabled = true; out.className = "mut"; out.textContent = D.saving;
  try {
    const r = await fetch("/api/settings/trades", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (r.ok) { out.className = "ok"; out.textContent = D.saved; }
    else { out.className = "bad"; out.textContent = D.failed + ": " + (j.error || ("HTTP " + r.status)); }
  } catch (err) { out.className = "bad"; out.textContent = D.failed + ": " + D.unreachable; }
  btn.disabled = false;
});
`;

export const LOCKS_SCRIPT = `
const D = document.getElementById("lk").dataset, out = document.getElementById("out");
for (const box of document.querySelectorAll("input[data-lock]")) box.addEventListener("change", async () => {
  const want = box.checked;
  box.disabled = true; out.className = "mut"; out.textContent = D.saving;
  try {
    const r = await fetch("/api/locks", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: box.dataset.lock, locked: want }) });
    const j = await r.json().catch(() => ({}));
    if (r.ok) { out.className = "ok"; out.textContent = D.saved; box.closest("[data-key]").dataset.locked = String(want); }
    else { box.checked = !want; out.className = "bad"; out.textContent = D.failed + ": " + (j.error || ("HTTP " + r.status)); }
  } catch (err) { box.checked = !want; out.className = "bad"; out.textContent = D.failed + ": " + D.unreachable; }
  box.disabled = false;
});
`;

export interface LockRow { key: string; file: string; strict: string; locked: boolean }

/** What locking each setting does, in plain words. */
export const LOCK_NAMES: Readonly<Record<string, Record<Lang, readonly [string, string]>>> = {
  "policy.writes": { ko: ["보내기·만들기·지우기 막기", "AI가 조회만 할 수 있습니다."], en: ["No sending, creating or deleting", "The AI can only read."] },
  "policy.extensions": { ko: ["AI가 추가한 연결은 확인한 뒤에만 쓰기", "새 커넥터와 플러그인은 내가 확인해야 켜집니다."], en: ["Use what the AI adds only after a look", "New connectors and plugins start once you confirm them."] },
  "policy.secret_scope": { ko: ["키를 새로운 곳에 쓸 때 묻기", "키를 처음으로 다른 커넥터나 새 주소에 쓰려면 내 허가가 필요합니다."], en: ["Ask before a key goes somewhere new", "Another connector or a new address needs your yes the first time."] },
  "policy.plugin_sandbox": { ko: ["플러그인은 제한된 환경에서만 돌리기", "플러그인이 이 컴퓨터의 다른 파일과 프로그램에 닿지 못하게 합니다."], en: ["Run plugins only in a restricted environment", "They cannot reach this computer's other files and programs."] },
  "policy.secret_set_tool": { ko: ["대화에 붙여 넣은 키를 AI가 저장하지 못하게 하기", "키는 서비스 화면에서만 넣습니다."], en: ["The AI cannot store a key pasted into a chat", "Keys are entered under Services only."] },
  "filters.edit": { ko: ["필터 규칙은 필터 화면에서만 바꾸기", "대화로는 바꿀 수 없습니다."], en: ["Change the filter's rules on its page only", "A chat cannot change them."] },
  "files.save": { ko: ["정한 폴더에만 저장하기", "작업 폴더와 AI에게 허용할 일에 적은 폴더 밖에는 저장하지 못합니다."], en: ["Save only into listed folders", "The work folder and the ones listed under What an AI may do."] },
  "network.private_addresses": { ko: ["집 안 네트워크 주소 막기", "공유기, NAS, 이 PC의 시험 서버를 읽지 못합니다."], en: ["No addresses of the home network", "Routers, a NAS and test servers on this PC cannot be read."] },
  "audit.reads": { ko: ["조회 기록을 자세히 남기기", "AI가 조회한 내용을 줄이지 않고 기록합니다."], en: ["Keep full records of reads", "What the AI read is recorded without shortening."] },
  "audit.writes": { ko: ["쓰기 기록을 자세히 남기기", "AI가 보낸 내용을 줄이지 않고 기록합니다."], en: ["Keep full records of writes", "What the AI sent is recorded without shortening."] },
};

// ---- remote and home server (hub mode, design 6.4) -------------------------------------------------------------------

/** What GET /api/remote returns and the Apps and PCs page shows: settings, connected apps, never a token or a hash. */
export interface RemoteView {
  /** The public base the hub runs with (absent: server.public_url not set) and the address to paste, base + /mcp. */
  public_url?: string; mcp_url?: string;
  secret_entry: "any" | "lan_only"; lan_hosts: string[];
  token_lifetimes: { access_s: number; refresh_days: number };
  /** server.oauth.extra_redirects; `usable` false for an entry the redirect rule ignores. */
  extra_redirects: Array<{ uri: string; usable: boolean }>;
  /** Return addresses refused in the last hour, which the owner may allow; `name` is what the app calls itself. */
  refused_returns: Array<{ uri: string; host: string; name?: string; at: string }>;
  /** The token store; `reason` (a classified one) when it did not open. */
  store: { available: true } | { available: false; reason: string };
  /** `personal` marks a personal token (issued by hand, no OAuth sign-in) and `expires` when it stops working. */
  apps: Array<{ id: string; client: string; client_id: string; scope: string; created: string; last_used: string; /** The icon of the member of the rooms this connection is. */ icon?: { member: string; at: number }; personal?: true; expires?: string; limits?: { allow: string[]; deny?: string[]; per_minute?: number } }>;
  /** Settings changed in config.yaml that the running hub has not picked up. */
  restart_to_apply?: string[];
}

/** The script of limitFields: `limits(form)` is what the form asks for. Also on the page that approves an app (src/server/oauth/pages.ts). */
export const LIMIT_SCRIPT = `
// What a token form asks for: everything (a deny list with nothing in it, so a rate can still hold), or one of the lists.
function limits(f) {
  const mode = f.elements.mode.value, rate = f.elements.per_minute.value.trim();
  const list = mode === "all" ? { deny: "" } : { [mode]: f.elements[mode].value.trim() };
  return { ...list, per_minute: rate === "" ? null : Number(rate) };
}
for (const s of document.querySelectorAll("fieldset.lim")) {
  const f = s.closest("form");
  // A list that is chosen must say something: "only what I list" left empty would read as no limit.
  const show = () => {
    for (const d of s.querySelectorAll("[data-list]")) {
      d.hidden = d.dataset.list !== f.elements.mode.value;
      d.querySelector("textarea").required = !d.hidden;
    }
  };
  s.addEventListener("change", show); show();
  for (const b of s.querySelectorAll("[data-line]")) b.addEventListener("click", () => {
    const a = f.elements.deny, line = b.dataset.line, have = a.value.split("\\n").map((x) => x.trim());
    if (!have.includes(line)) a.value = a.value.trimEnd() + (a.value.trim() === "" ? "" : "\\n") + line;
    a.focus(); a.setSelectionRange(a.value.length, a.value.length);
  });
}
`;

/** What a personal token or a connected app may use: everything, only a list, or everything but a list; the last two show their list. */
export function limitFields(lang: Lang, id: string, l?: RemoteView["apps"][number]["limits"]): string {
  const t = T[lang];
  const mode = l === undefined || l.deny?.length === 0 ? "all" : l.deny !== undefined ? "deny" : "allow";
  const pick = (v: string, label: string): string => `<label><input type="radio" name="mode" value="${v}"${mode === v ? " checked" : ""}>${esc(label)}</label>`;
  const area = (kind: "allow" | "deny", label: string, hint: string, sample: string, lines: string[] | undefined, extra = ""): string =>
    `<div data-list="${kind}"${mode === kind ? "" : " hidden"}><label for="l${kind}_${id}">${esc(label)}</label><p class="mut hint">${esc(hint)}</p>${extra}`
    + `<textarea id="l${kind}_${id}" name="${kind}" rows="5" spellcheck="false" autocapitalize="off" autocorrect="off" placeholder="${esc(sample).replace(/\n/g, "&#10;")}">${esc((lines ?? []).join("\n"))}</textarea></div>`;
  const chip = (line: string, label: string): string => `<button type="button" class="sec chip" data-line="${esc(line)}">${esc(label)}</button>`;
  const chips = `<div class="chips" role="group" aria-label="${esc(t.denyAdd)}">` + chip("trades", t.denyTrades) + chip("writes", t.denyWrites) + chip("browser*", t.denyBrowser)
    + chip("read_url", t.denyWeb) + chip("connector ", t.denyConnector) + chip("get ", t.denyPath) + `</div>`;
  return `<fieldset class="lim" data-was="${mode}"><legend>${esc(t.limitTitle)}</legend><div class="seg">`
    + pick("all", t.limitAll) + pick("allow", t.limitAllow) + pick("deny", t.limitDeny) + `</div>`
    + area("allow", t.personalAllow, t.allowHint, "yahoo_chart\nget binance /fapi/v1/klines", l?.deny === undefined ? l?.allow : undefined)
    + area("deny", t.personalDeny, t.denyHint, "trades\nconnector binance\nget kis /uapi/domestic-stock/v1/trading/", l?.deny, chips) + `</fieldset>`
    + `<label for="lr_${id}">${esc(t.personalRate)}</label><input id="lr_${id}" name="per_minute" type="number" min="1" max="6000" value="${l?.per_minute ?? ""}">`;
}

/** An app's name without the address or the made-up id the store adds to tell two apart ("Claude (https://...)"). */
export function appName(client: string): { name: string; id?: string } {
  const m = /^(.+?) \((https?:\/\/[^)]*|personal|[\w-]{16,})\)$/.exec(client);
  return m ? { name: m[1]!, id: m[2]! } : { name: client };
}

// ---- attached PCs (hub mode, design 6.5) ------------------------------------------------------------------------------

/** What GET /api/nodes returns and the Apps and PCs page shows of the PCs: no token and no hash. */
export interface NodesView {
  /** The node store; `reason` (a classified one) when it did not open. */
  store: { available: true } | { available: false; reason: string };
  nodes: Array<{ id: string; name: string; version: string; paired: string; last_signal?: string; connected: boolean; /** The programs on it that use the hub through it, the one used last first. */ programs: Array<{ name: string; last: string }> }>;
}

// ---- the browser extension (local mode, design 4, 7) ------------------------------------------------------------------

/** What GET /api/extension returns and the Browser extension page shows: never a token or its hash. */
export interface ExtensionPageView {
  dir: string; installed_build?: string; port: number;
  pairings: Array<{ id: string; name: string; browser: string; version: string; profile?: string; connected: boolean; last_seen: string; pinned: boolean }>;
  pending: Array<{ key: string; browser: string; version: string; at: string }>;
  outcome?: string;
  /** The install steps in the page's language (installGuide). */
  guide: { profile: string; steps: string[]; permissions: string[]; fileAccess?: string; update?: string };
}

// Posts each change as JSON to /api/extension (like every admin write) and reloads on success. While the page is open it
// asks for the list every 5 s and reloads when an extension starts or stops waiting, connects or goes away.
export const EXTENSION_SCRIPT = `
const D = document.getElementById("x").dataset;
async function post(body, st) {
  st.className = "st mut"; st.textContent = D.working;
  try {
    const r = await fetch("/api/extension", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (r.ok) { location.reload(); return; }
    st.className = "st bad"; st.textContent = D.failed + ": " + (j.error || ("HTTP " + r.status));
  } catch (err) { st.className = "st bad"; st.textContent = D.failed + ": " + D.unreachable; }
}
for (const b of document.querySelectorAll("#x button[data-act]")) b.addEventListener("click", () => {
  const box = b.closest("[data-row]"), st = box.querySelector(".st");
  if (b.dataset.act === "remove" && !confirm(D.confirmremove)) return;
  const body = { action: b.dataset.act, ...(box.dataset.key ? { key: box.dataset.key } : { id: box.dataset.id }) };
  if (b.dataset.act === "profile") body.profile = box.querySelector("input[name=profile]").value.trim();
  b.disabled = true;
  post(body, st).finally(() => { b.disabled = false; });
});
const sig = (v) => JSON.stringify([v.pending.map((p) => p.key), v.pairings.map((p) => [p.id, p.connected])]);
setInterval(async () => {
  try {
    const r = await fetch("/api/extension");
    if (r.ok && sig(await r.json()) !== D.sig) location.reload();
  } catch (err) { /* the next poll tries again */ }
}, 5000);
`;

/**
 * The one-line banner a PC's admin pages carry while the hub cannot be reached: this PC answers on its own (hub.fallback
 * local), or its tool calls fail (fail).
 */
export function standaloneBanner(lang: Lang, cause: string, fallback: "local" | "fail" = "local"): string {
  const t = text(lang);
  const line = (fallback === "fail" ? t.standaloneFail : t.standaloneLocal).replace("{cause}", cause);
  return `<p class="warn" role="alert">${esc(line)}</p>`;
}

// The backup page: the passphrase is sealed to the hub's transport key on a hub (the tunnel never sees it), plain on a
// PC's own loopback page. The backup comes back as text and is saved by the browser; a restore sends the file's text.
export const BACKUP_SCRIPT = `
{
  const root = document.getElementById("bk");
  const say = (id, msg, bad) => { const el = document.getElementById(id); el.textContent = msg; el.className = bad ? "warn" : "mut"; };
  const passBody = async (pass) => {
    if (root.dataset.seal !== "1") return { passphrase: pass };
    const k = await (await fetch("/api/transport-key")).json();
    return { sealed: await sealValue(k.jwk, pass, "_backup\\npassphrase") };
  };
  const post = async (path, body) => {
    const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || ("HTTP " + r.status));
    return j;
  };
  document.getElementById("mk").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const a = document.getElementById("p1").value, b = document.getElementById("p2").value;
    if (a.length < 12) return say("mks", root.dataset.short, true);
    if (a !== b) return say("mks", root.dataset.differ, true);
    try {
      const j = await post("/api/backup", await passBody(a));
      const url = URL.createObjectURL(new Blob([j.file], { type: "application/json" }));
      const link = document.createElement("a"); link.href = url; link.download = j.name; document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      document.getElementById("p1").value = ""; document.getElementById("p2").value = "";
      say("mks", root.dataset.made.replace("{n}", j.count), false);
    } catch (e) { say("mks", String(e.message || e), true); }
  });
  document.getElementById("rs").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const f = document.getElementById("rf").files[0];
    if (!f) return say("rss", root.dataset.nofile, true);
    try {
      const body = { file_text: await f.text(), replace: document.getElementById("rr").checked, ...(await passBody(document.getElementById("rp").value)) };
      const j = await post("/api/restore", body);
      document.getElementById("rp").value = "";
      say("rss", root.dataset.done.replace("{a}", j.added).replace("{r}", j.replaced).replace("{k}", j.kept), false);
    } catch (e) { say("rss", String(e.message || e), true); }
  });
}
`;
