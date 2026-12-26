// The admin pages: HTML built as strings, plus a small inline script that posts the key form with fetch.
// Every interpolated value goes through esc(). Stored values are never passed in here, only "registered" flags.
import { plainName, SERVICE_WORDS } from "./service-words.js";
import { createHash } from "node:crypto";
import { FAVICON_SVG } from "./icons.js";
import { BRAND } from "../brand.js";
import { hasScreen } from "../core/screen.js";
import type { Notice } from "../core/notices.js";
import { sealScript } from "../server/transport-key.js";

export type Lang = "en" | "ko";

export const langOf = (acceptLanguage: string | undefined): Lang => (/^\s*ko/i.test(acceptLanguage ?? "") ? "ko" : "en");

const T = {
  en: {
    keyExpires: "keys expire {date} ({n} days left)", keyExpired: "keys expired {date}",
    keys: "Keys", notices: "Notices", none: "Nothing yet.", available: "No key needed", needsKey: "Key not complete", registered: "Key registered",
    optionalNoKey: "No key (optional)", filterAll: "All", findKey: "Find by name or use, such as exchange rate", findNone: "Nothing matches.", filterRegistered: "Key registered", filterOptional: "Works without a key",
    filterMissing: "More to choose", filterHalf: "Key not complete", filterLabel: "Show", pageEntrySaved: "Saved: on", pageEntryOffSaved: "Saved: off", pageEntryAuto: "Saved as soon as you change it.",
    profilesTitle: "Profiles (accounts)", profilesHint: "Another account: type a new profile name and save only what differs (an account number, say). Fields left empty use the default profile's values when both use the same server.",
    profilesOpen: "Open", profilesAdd: "Add a profile", profilesNone: "Only the default profile so far.",
    noKey: "Not in use", enter: "Enter keys", notRegistered: "Not registered", regd: "Registered", profile: "Profile (account)",
    profileHint: "Letters, digits, \"_\" and \"-\". Use the default for your main account.", save: "Save", saving: "Saving...",
    saved: "Saved. You can close this page and tell your assistant to retry.", failed: "Could not save", back: "Back to the list",
    retry: `If the session expired or ${BRAND.product} restarted, run \`${BRAND.cli} open\` to open this page again, then save again.`,
    unreachable: `${BRAND.product} did not answer (it may have stopped).`,
    leaveBlank: "Leave a field empty to keep what is stored.", noCreds: "This connector needs no keys.",
    plugins: "Page reading plugins", pluginConfirm: "Confirm", pluginOn: "on", pluginWaits: "waits for your confirmation", pluginKeys: "Keys",
    pluginHint: "Programs of others that help read web pages. Confirm only one you installed yourself and trust.",
    pluginFailed: "Could not confirm",
    mcpServer: "MCP server", mcpWaits: "waits for your confirmation", mcpConfirm: "Confirm", mcpTools: "tools",
    siteSignIns: "Site sign-ins", noSites: "No site sign-in is stored.", siteName: "Site name", siteAdd: "Add", siteTitle: "Site sign-in",
    pageEntry: "Allow the browser to type this key into a page the user opened (browser fill/type, browser_run sonbal.fill).",
    originsKeysOnly: `This page was opened from a link an assistant was given, so it cannot change where this sign-in may be typed. To change the origins, run \`${BRAND.cli} open\`.`,
    pageEntryHint: "Off by default. Only you can turn it on, here.",
    signIn: "Sign-in", signInConnected: "Signed in", signInNone: "Not signed in", signInStart: "Sign in", signInAgain: "Sign in again",
    signInCallback: "Register this address as the redirect (callback) URL in the provider's app settings:",
    signInDone: "Signed in. Sonbal keeps and renews the sign-in; you can close this page.", signInFailed: "The sign-in did not complete.",
    unauthorized: "Not signed in", open: `Open the link ${BRAND.product} gave you, or run`, notFound: "Not found", unknown: "Unknown connector",
    never: "Stored values are never shown again.",
    show: "Show", hide: "Hide", chars: "{n} characters entered", trimmed: "Spaces and line breaks at either end are removed when saving.",
    invalidProfile: "Invalid profile name: use letters, digits, \"_\" and \"-\".", noSuchFields: "None of the requested fields exist (requested / available)", connector: "Connector",
    approvals: "Approvals", tradeSettings: "Trade settings",
    waiting: "Waiting for a decision", noneWaiting: "Nothing is waiting for a decision. An order, a cancellation or a transfer that needs your yes waits here, and so does a sign-in you chose to be asked about.", howAsked: "Choose when you are asked", history: "Recent approvals",
    approveNote: "Approving sends the request once, exactly as shown. Rejecting sends nothing.",
    signInAsk: "Sign in to {site} with your saved login?", signInOnce: "Allow once", signInAllowed: "Allowed", signInAlways: "Always allow this site", signInHint: "The assistant never sees the password. Then ask it to go on.",
    approve: "Approve", reject: "Reject", sending: "Working...", expiresIn: "expires in", created: "Created", summary: "Request",
    status: "Status", decidedBy: "Decided", result: "Result", amount: "Amount", estimated: "estimated",
    s_pending: "Waiting", s_approved: "Approved, sending", s_rejected: "Rejected", s_expired: "Expired", s_executed: "Sent", s_failed: "Failed",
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
    chatApprovalHint: "\"In every chat\" asks in the chat the trade came from, a remote app's too, or on the approvals page when that app cannot ask. With \"Only on this computer\" a remote app's trade is not asked in its chat: it waits on the approvals page until you decide.",
    dailyMax: "Automatic approvals per day", expiry: "A waiting approval expires after (seconds, 60 to 3600)",
    savedSettings: "Saved. New trades use these settings.", duplicate: "lists a currency twice",
    unreadable: "The stored trade settings are unreadable, so trades fail until they are saved again. The form shows the defaults.",
    locked: "The vault is locked, so settings cannot be read or saved.", notDone: "Not done",
    keysOnly: `This page was opened from a link an assistant was given, so it can enter keys only. To approve trades or change trade settings, run \`${BRAND.cli} open\`.`,
    fresh: "{n} new approval(s) waiting — show", gone: "No longer waiting", audit: "audit",
    notSignedIn: `Not signed in. Run \`${BRAND.cli} open\` to open this page, or open the link ${BRAND.product} gave you.`,
    alsoSent: "Also sent", dup: "Possible duplicate",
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
    standaloneFail: "hub unreachable ({cause}); hub.fallback is fail, so tool calls fail until it is back",
    nodesIntro: "PCs running this hub's settings: they send their Claude sessions here and answer jobs for it (opening a page, saving a file).",
    noNodes: "No PC is attached.", nodeName: "PC", nodeVersion: "Version", nodePaired: "Attached", nodeSignal: "Last signal",
    nodeNever: "never", nodeOn: "connected", nodeOff: "not connected",
    makeCode: "Create pairing code", codeShown: "Pairing code", codeExpires: "Valid for {n} minutes, single use. It is shown only now.",
    codeHow: `On the PC, run \`${BRAND.cli} attach <this hub's address>\` and enter it.`,
    nodeConfirm: "Disconnect this PC? It attaches again only with a new pairing code.",
    nodeHint: "A disconnected PC attaches again only with a new pairing code.",
    remote: "Connections", connectNew: "Connect another app",
    remoteIntro: "The apps and PCs that use this hub. Whatever you disconnect here is refused from its next request on.",
    publicUrl: "Public address (server.public_url)",
    noPublicUrl: "Set server.public_url first: until it is set, remote apps cannot connect or sign in, and /mcp answers 404.",
    howPublicUrl: "Add the address your tunnel serves (an origin: https, host, no path) to config.yaml on the hub, then restart the hub:",
    paste: "Address to paste", copy: "Copy", copied: "Copied.", copyFailed: "This browser could not copy it here; the address is selected, copy it yourself.",
    pasteHint: "How to connect depends on the app. An app that can sign in sends you here to approve it, and needs no token.",
    apps: "Connected apps", noApps: "No app is connected.", scope: "Scope", connectedAt: "Connected", lastUsed: "Last used",
    disconnect: "Disconnect", disconnectAll: "Disconnect all", disconnected: "Disconnected",
    personalToken: "Personal token", expiresAt: "Expires",
    personalTitle: "Issue a personal token",
    howHere: "Apps on a PC with Sonbal installed (Codex, Claude Code, the Claude app): the installer connects them.", howWeb: "claude.ai and the Claude app on a phone: add a custom connector with the address above, then sign in.", howCode: "Claude Code on another computer: run this, then sign in with /mcp.", howCodex: "Codex on another computer: run this; the sign-in opens.", howToken: "An app that cannot sign in: issue a personal token below.",
    howEach: "One token works in several apps. One token per app is better: you can end just that one, and the log says which app did what.",
    personalIntro: "For an app that cannot sign in with OAuth (no connector setting, only HTTP requests): it calls the address above with this token as a bearer token. It can use every tool, like a connected app, unless you choose below what it may or may not use. Disconnect it here to end it.",
    personalName: "App name", personalDays: "Valid for (days, 1-3650)", personalIssue: "Issue",
    personalOnce: "The token (shown only now; copy it before leaving this page)",
    personalUse: "Give the app the address and this header on every request:",
    tokenIssued: "Issued; valid until {expires}.",
    edit: "Edit", editName: "New name (leave as is to keep it)", editDays: "Valid for how many more days from today (1-3650; empty keeps the expiry)",
    limitTitle: "What it may use", limitAll: "Everything", limitAllow: "Only what I list", limitDeny: "Everything except what I list",
    personalAllow: "Allowed, one a line", allowHint: "It only reads, and only these. A line is a tool name or get <connector> <path prefix>.",
    personalDeny: "Blocked, one a line", denyHint: "It holds however the call is made: through another tool, or with send. To close the web as well, block browser* and read_url too. Tools that change Sonbal's own settings are blocked along with it.",
    denyAdd: "Add", denyTrades: "Orders and transfers", denyWrites: "Anything that changes something", denyBrowser: "Browser", denyWeb: "Web reading", denyConnector: "A whole connector", denyPath: "One API path",
    personalRate: "Calls a minute (empty: no limit)",
    scopeSome: "scope: {n} rules", scopeRate: "{n} calls a minute", scopeAll: "no scope: every tool", scopeRules: "Rules", denySome: "everything except {n} blocked", scopeRateOnly: "every tool",
    editSave: "Save", editCancel: "Cancel",
    confirmAll: "Disconnect every app? Each one must sign in and be approved again to reconnect.",
    disconnectHint: "A disconnected app reconnects only by signing in and being approved again.",
    lifetimes: "Token lifetimes", accessLife: "Access token: {n} s", refreshLife: "Refresh token: {n} days, renewed and replaced on each use",
    redirects: "Extra redirect URIs (server.oauth.extra_redirects)",
    redirectsBuiltIn: "Always allowed: the claude.ai callback and the loopback callback of Claude Code and Codex (http://localhost/callback or http://127.0.0.1/callback, any port).",
    redirectUnusable: "ignored: must be https, or http on localhost/127.0.0.1/[::1], with no user name or fragment",
    secretEntry: "Key entry (server.secret_entry)",
    se_any: "Keys can be entered on the public address (encrypted in the browser before they cross the tunnel) and on LAN hosts.",
    se_lan_only: "Keys can be entered only on a LAN host (server.lan_hosts), never through the public address.",
    lanHosts: "LAN hosts (server.lan_hosts)",
    storeDown: "Sign-in for apps is unavailable: {why}. It works again once the vault opens and the hub restarts.",
    restartToApply: "config.yaml has changed {keys} since the hub started; restart the hub to apply it.",
    readOnly: "Change these in config.yaml on the hub; an assistant's config tool cannot change server.* settings.",
    signOut: "Sign out", signOutFailed: "Sign-out failed, try again",
    locks: "Locks", locksTitle: "Locks",
    grantUse: "Key {id}: used by the connector {c}, sent to {o}", grantRaw: "Key {id}: its value read by the code of the connector {c}",
    grantsTitle: "Key uses waiting", grantsHint: "A key waits here before it goes to another connector or a new address for the first time. Once allowed, the call can be made again.",
    grantAllow: "Allow", grantDeny: "Dismiss",
    backup: "Backup", backupTitle: "Key backup",
    backupIntro: "A backup file holds every key, encrypted with a passphrase you choose. After a disk failure or on another computer, the file and its passphrase are all you need to have your keys back. Keep the file and the passphrase apart.",
    backupMake: "Make a backup", backupPass: "Passphrase (at least 12 characters)", backupPass2: "The same passphrase again", backupGo: "Download the backup",
    backupRestore: "Restore a backup", backupFile: "Backup file", backupReplace: "Replace keys that are already stored", backupRestoreGo: "Restore",
    backupDiffer: "The two passphrases differ.", backupShort: "The passphrase must be at least 12 characters.", backupMade: "Downloaded a backup of {n} keys.",
    backupDone: "Restored: {a} added, {r} replaced, {k} kept.", backupNoFile: "Choose a backup file first.",
    backupOnHub: "This PC keeps its keys on the hub: make and restore backups on the hub's admin page.",
    locksIntro: "What you lock stays at its stricter setting. Neither the AI nor a chat can undo it; only this page can.",
    lockSetting: "Setting", lockFile: "Value in config.yaml", lockStrict: "Strict value", lockToggle: "Locked",
    lockNotEnforced: "not enforced yet",
    lockWritesNote: "Locking \"No sending, creating or deleting\" does not stop a connector that itself declares a sending request to be a read.",
    lockBlockAdminOff: "The AI can open this page in the browser and undo a lock. To stop that, choose Block for \"Drive Sonbal's settings pages\" under", lockAllow: "Allowed",
    lockSaved: "Saved.", lockKeysOnly: `This page was opened from a link an assistant was given, so it cannot change locks. Run \`${BRAND.cli} open\` to change them.`,
    ext: "Browser extension", extTitle: "Browser extension", bc: "Browser control",
    extIntro: `The ${BRAND.product} extension lets reads use your own Chrome or Edge, with your sign-ins. Each browser profile it is loaded in is one pairing.`,
    extPending: "Waiting to be accepted", extPendingHint: "An extension that connected while another is paired waits here. Accept only one you just loaded yourself.",
    extAsked: "asked", accept: "Accept", extPaired: "Paired", extNone: "No extension is paired yet.",
    extOn: "connected", extSeen: "last seen", extDefault: "default", extPin: "Make default", extUnpin: "Stop using as default",
    extProfile: "Browser profile", extProfileHint: "The profile folder its browser is started in when a read finds it away (\"Default\", \"Profile 1\").",
    extProfileUnknown: "unknown", extRemove: "Remove", extRemoveConfirm: `Remove this pairing? The extension pairs again only when you accept it (here or with ${BRAND.cli} browser status --accept) or after ${BRAND.cli} browser extension install.`,
    extInstall: "Install or update", extInstallCmd: "Run this on this computer: it copies the files, opens the extensions page and lets a new extension pair without asking for 10 minutes.",
    extOr: "Or by hand:", extPerms: "The browser lists what the extension may do:", extFolder: "Folder", extBuild: "build", extPort: "Port it connects to",
    extKeysOnly: `This page was opened from a link an assistant was given, so it cannot change pairings. Run \`${BRAND.cli} open\` to change them.`,
    extOutcome: "Last wait",
  },
  ko: {
    keyExpires: "키 만료 {date} ({n}일 남음)", keyExpired: "키 만료됨 {date}",
    keys: "키", notices: "알림", none: "아직 없습니다.", available: "키 필요 없음", needsKey: "키를 덜 넣음", registered: "키 등록됨",
    optionalNoKey: "키 없이 사용 (선택 키)", filterAll: "전체", findKey: "이름이나 쓰임으로 찾기 (예: 환율, 공시)", findNone: "맞는 것이 없습니다.", filterRegistered: "키 등록됨", filterOptional: "키 없이 사용", filterMissing: "더 쓸 수 있는 것", filterHalf: "키를 덜 넣음",
    filterLabel: "보기", pageEntrySaved: "저장됨: 켜짐", pageEntryOffSaved: "저장됨: 꺼짐", pageEntryAuto: "바꾸면 바로 저장됩니다.",
    profilesTitle: "프로필(계정·계좌)", profilesHint: "다른 계좌·계정은 새 프로필 이름을 적고 다른 값(예: 계좌번호)만 저장하면 됩니다. 비워 둔 칸은 같은 서버를 쓰는 한 default 프로필의 값을 씁니다.",
    profilesOpen: "열기", profilesAdd: "프로필 추가", profilesNone: "아직 default 프로필만 있습니다.",
    noKey: "쓰지 않음", enter: "키 입력", notRegistered: "등록 안 됨", regd: "등록됨", profile: "프로필(계정)",
    profileHint: "영문, 숫자, \"_\", \"-\"만 쓸 수 있습니다. 주 계정은 default로 둡니다.", save: "저장", saving: "저장하는 중...",
    saved: "저장했습니다. 이 창을 닫고 어시스턴트에게 다시 시도하라고 말하세요.", failed: "저장하지 못했습니다", back: "목록으로",
    retry: `세션이 만료됐거나 ${BRAND.product}이 다시 시작됐다면 \`${BRAND.cli} open\`을 실행해 이 페이지를 다시 연 뒤 다시 저장하세요.`,
    unreachable: `${BRAND.product}이 응답하지 않았습니다(멈췄을 수 있습니다).`,
    leaveBlank: "비워 둔 칸은 저장된 값을 그대로 둡니다.", noCreds: "이 커넥터는 키가 필요 없습니다.",
    plugins: "페이지 읽기 플러그인", pluginConfirm: "확인", pluginOn: "켜짐", pluginWaits: "확인을 기다림", pluginKeys: "키",
    pluginHint: "웹 페이지를 읽을 때 돕는 다른 사람의 프로그램입니다. 직접 설치했고 믿는 것만 확인하세요.",
    pluginFailed: "확인하지 못함",
    mcpServer: "MCP 서버", mcpWaits: "확인을 기다림", mcpConfirm: "확인", mcpTools: "도구",
    siteSignIns: "사이트 로그인", noSites: "저장된 사이트 로그인이 없습니다.", siteName: "사이트 이름", siteAdd: "추가", siteTitle: "사이트 로그인",
    pageEntry: "사용자가 연 페이지에 브라우저가 이 키를 입력하도록 허용합니다(browser fill/type, browser_run sonbal.fill).",
    originsKeysOnly: `이 페이지는 어시스턴트에게 준 링크로 열려 이 로그인을 입력할 출처를 바꿀 수 없습니다. 출처를 바꾸려면 \`${BRAND.cli} open\`을 실행하세요.`,
    pageEntryHint: "기본은 꺼짐입니다. 여기서 사용자만 켤 수 있습니다.",
    signIn: "로그인 연결", signInConnected: "연결됨", signInNone: "연결 안 됨", signInStart: "로그인 연결", signInAgain: "다시 연결",
    signInCallback: "제공처 앱 설정에 이 주소를 Callback(리디렉션) URL로 등록하세요:",
    signInDone: "로그인이 연결됐습니다. Sonbal이 연결을 보관하고 갱신합니다. 이 페이지는 닫아도 됩니다.", signInFailed: "로그인 연결이 끝나지 않았습니다.",
    show: "보기", hide: "숨기기", chars: "{n}자 입력됨", trimmed: "앞뒤 공백과 줄바꿈은 저장할 때 지웁니다.",
    unauthorized: "로그인되지 않았습니다", open: `${BRAND.product}이 준 링크를 열거나 다음을 실행하세요:`, notFound: "찾을 수 없습니다", unknown: "알 수 없는 커넥터",
    never: "저장된 값은 다시 보여 주지 않습니다.",
    invalidProfile: "프로필 이름이 올바르지 않습니다. 영문, 숫자, \"_\", \"-\"만 쓸 수 있습니다.", noSuchFields: "요청한 필드가 하나도 없습니다 (요청 / 사용 가능)", connector: "커넥터",
    approvals: "승인", tradeSettings: "거래 설정",
    waiting: "결정을 기다리는 일", noneWaiting: "결정을 기다리는 일이 없습니다. AI가 보내려는 주문·취소·이체 가운데 승인이 필요한 것과, 매번 묻기로 한 로그인이 여기에 나옵니다.", howAsked: "언제 물을지 정하기", history: "최근 승인 기록",
    approveNote: "승인하면 보이는 그대로 한 번 보냅니다. 거절하면 아무것도 보내지 않습니다.",
    signInAsk: "{site}에 저장된 로그인으로 로그인할까요?", signInOnce: "이번만 허용", signInAllowed: "허용함", signInAlways: "이 사이트는 항상 허용", signInHint: "비밀번호는 AI에게 보이지 않습니다. 고른 뒤 AI에게 계속하라고 말해 주세요.",
    approve: "승인", reject: "거절", sending: "처리하는 중...", expiresIn: "만료까지", created: "요청 시각", summary: "내용",
    status: "상태", decidedBy: "결정", result: "결과", amount: "금액", estimated: "추정",
    s_pending: "대기", s_approved: "승인됨, 보내는 중", s_rejected: "거절됨", s_expired: "만료됨", s_executed: "보냄", s_failed: "실패",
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
    chatApprovalHint: "'모든 채팅에서'는 거래를 요청한 채팅에서 묻고(원격 앱 포함), 물을 수 없는 앱이면 승인 화면에서 기다립니다. '이 컴퓨터의 채팅에서만'을 고르면 원격 앱의 거래는 채팅에서 묻지 않고, 내가 결정할 때까지 승인 화면에서 기다립니다.",
    dailyMax: "하루 자동 승인 횟수", expiry: "대기 중인 승인의 만료 시간(초, 60~3600)",
    savedSettings: "저장했습니다. 새 거래부터 이 설정을 씁니다.", duplicate: "같은 통화가 두 번 있습니다",
    unreadable: "저장된 거래 설정을 읽을 수 없어 다시 저장할 때까지 거래가 실패합니다. 아래는 기본값입니다.",
    locked: "금고가 잠겨 있어 설정을 읽거나 저장할 수 없습니다.", notDone: "처리하지 못했습니다",
    keysOnly: `어시스턴트에게 전달된 링크로 연 화면이라 키 입력만 할 수 있습니다. 거래를 승인하거나 거래 설정을 바꾸려면 \`${BRAND.cli} open\`을 실행하세요.`,
    fresh: "새 승인 요청 {n}건 — 보기", gone: "더 이상 대기 중이 아님", audit: "감사 기록",
    notSignedIn: `로그인되어 있지 않습니다. \`${BRAND.cli} open\`을 실행해 이 화면을 열거나, ${BRAND.product}가 준 링크를 여세요.`,
    alsoSent: "함께 보내는 값", dup: "중복일 수 있음",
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
    standaloneFail: "홈서버에 닿지 않습니다({cause}). hub.fallback이 fail이라 홈서버가 돌아올 때까지 도구 호출은 실패합니다.",
    nodesIntro: "이 홈서버의 설정으로 동작하는 PC입니다. Claude 세션을 이리로 보내고, 홈서버가 맡기는 일(페이지 열기, 파일 저장)에 답합니다.",
    noNodes: "연결된 PC가 없습니다.", nodeName: "PC", nodeVersion: "버전", nodePaired: "연결 시각", nodeSignal: "마지막 신호",
    nodeNever: "없음", nodeOn: "연결됨", nodeOff: "연결 안 됨",
    makeCode: "페어링 코드 만들기", codeShown: "페어링 코드", codeExpires: "{n}분 동안 유효하고 한 번만 쓸 수 있습니다. 지금 한 번만 보여 줍니다.",
    codeHow: `PC에서 \`${BRAND.cli} attach <이 홈서버 주소>\`를 실행하고 입력하세요.`,
    nodeConfirm: "이 PC의 연결을 끊을까요? 새 페어링 코드가 있어야만 다시 연결됩니다.",
    nodeHint: "끊은 PC는 새 페어링 코드가 있어야만 다시 연결됩니다.",
    remote: "연결", connectNew: "앱 새로 연결하기",
    remoteIntro: "이 홈서버를 쓰는 앱과 PC입니다. 여기서 끊으면 그 앱이나 PC의 다음 요청부터 거부됩니다.",
    publicUrl: "공개 주소(server.public_url)",
    noPublicUrl: "먼저 server.public_url을 설정하세요. 그 전에는 원격 앱이 연결하거나 로그인할 수 없고 /mcp는 404로 답합니다.",
    howPublicUrl: "터널이 내주는 주소(https, 호스트만, 경로 없이)를 홈서버의 config.yaml에 적은 뒤 홈서버를 다시 시작하세요:",
    paste: "붙여 넣을 주소", copy: "복사", copied: "복사했습니다.", copyFailed: "이 브라우저에서는 여기서 복사할 수 없습니다. 주소를 선택해 두었으니 직접 복사하세요.",
    pasteHint: "앱마다 연결 방법이 다릅니다. 로그인할 수 있는 앱은 이 화면으로 보내 승인을 받으므로 토큰이 필요 없습니다.",
    apps: "연결된 앱", noApps: "연결된 앱이 없습니다.", scope: "범위", connectedAt: "연결 시각", lastUsed: "마지막 사용",
    disconnect: "끊기", disconnectAll: "모두 끊기", disconnected: "끊었습니다",
    personalToken: "고정 토큰", expiresAt: "만료",
    personalTitle: "고정 토큰 발급",
    howHere: "Sonbal을 설치한 PC의 앱(Codex, Claude Code, Claude 앱): 설치할 때 이미 연결됩니다.", howWeb: "claude.ai와 휴대폰의 Claude 앱: 사용자 지정 커넥터에 위 주소를 넣고 로그인합니다.", howCode: "다른 컴퓨터의 Claude Code: 아래 명령을 실행하고 /mcp에서 로그인합니다.", howCodex: "다른 컴퓨터의 Codex: 아래 명령을 실행하면 로그인 화면이 열립니다.", howToken: "로그인할 수 없는 앱: 아래에서 고정 토큰을 발급합니다.",
    howEach: "토큰 하나를 여러 앱에 써도 되지만, 앱마다 따로 만드는 편이 좋습니다. 하나만 끊을 수 있고, 어느 앱이 한 일인지 기록에서 구분됩니다.",
    personalIntro: "로그인할 수 없는 앱(커넥터 설정 없이 HTTP 요청만 보내는 앱)용입니다. 앱이 위 주소를 이 토큰과 함께 부릅니다. 그냥 발급하면 연결된 앱처럼 모든 도구를 쓸 수 있고, 아래에서 허용할 것이나 막을 것을 정할 수 있습니다. 여기서 끊으면 바로 무효가 됩니다.",
    personalName: "앱 이름", personalDays: "유효 기간(일, 1~3650)", personalIssue: "발급",
    personalOnce: "토큰(지금 한 번만 보입니다. 이 페이지를 떠나기 전에 복사하세요)",
    personalUse: "앱이 모든 요청에 이 주소와 아래 헤더를 쓰게 하세요:",
    tokenIssued: "발급했습니다. {expires}까지 쓸 수 있습니다.",
    edit: "편집", editName: "새 이름(그대로 두면 유지)", editDays: "오늘부터 며칠 더 쓸지(1~3650, 비우면 만료일 유지)",
    limitTitle: "쓸 수 있는 것", limitAll: "전부", limitAllow: "적은 것만 허용", limitDeny: "적은 것만 막기",
    personalAllow: "허용할 것(한 줄에 하나)", allowHint: "읽기만 하고, 여기 적은 것만 씁니다. 한 줄에 도구 이름이나 get <커넥터> <경로 앞부분>을 적습니다.",
    personalDeny: "막을 것(한 줄에 하나)", denyHint: "다른 도구나 send로 돌아가도 막힙니다. 웹으로 보는 것까지 막으려면 browser*와 read_url도 넣으세요. Sonbal 설정을 바꾸는 도구도 함께 막힙니다.",
    denyAdd: "넣기", denyTrades: "주문·이체", denyWrites: "바꾸는 일 전부", denyBrowser: "브라우저", denyWeb: "웹 읽기", denyConnector: "커넥터 하나", denyPath: "API 경로 하나",
    personalRate: "분당 호출 수(비우면 한도 없음)",
    scopeSome: "허용 범위: 규칙 {n}개", scopeRate: "분당 {n}회", scopeAll: "제한 없음: 모든 도구", scopeRules: "규칙", denySome: "막은 것 {n}개, 나머지는 전부", scopeRateOnly: "모든 도구",
    editSave: "저장", editCancel: "취소",
    confirmAll: "모든 앱의 연결을 끊을까요? 다시 연결하려면 앱마다 로그인과 승인을 다시 거쳐야 합니다.",
    disconnectHint: "끊은 앱은 다시 로그인하고 승인을 받아야만 다시 연결됩니다.",
    lifetimes: "토큰 수명", accessLife: "접근 토큰: {n}초", refreshLife: "갱신 토큰: {n}일, 쓸 때마다 새로 바뀌고 기간이 늘어남",
    redirects: "추가 되돌아오는 주소(server.oauth.extra_redirects)",
    redirectsBuiltIn: "항상 허용: claude.ai 콜백과 Claude Code, Codex의 루프백 콜백(http://localhost/callback 또는 http://127.0.0.1/callback, 포트 무관).",
    redirectUnusable: "무시됨: https이거나 localhost/127.0.0.1/[::1]의 http여야 하고, 사용자 이름이나 # 조각이 없어야 합니다",
    secretEntry: "키 입력(server.secret_entry)",
    se_any: "공개 주소(터널을 지나기 전에 브라우저에서 암호화)와 내부망 주소 모두에서 키를 입력할 수 있습니다.",
    se_lan_only: "키는 내부망 주소(server.lan_hosts)에서만 입력할 수 있고, 공개 주소로는 입력할 수 없습니다.",
    lanHosts: "내부망 주소(server.lan_hosts)",
    storeDown: "앱 로그인을 쓸 수 없습니다: {why}. 금고가 열리고 홈서버를 다시 시작하면 다시 됩니다.",
    restartToApply: "홈서버가 시작된 뒤 config.yaml의 {keys} 값이 바뀌었습니다. 적용하려면 홈서버를 다시 시작하세요.",
    readOnly: "이 값들은 홈서버의 config.yaml에서 바꿉니다. 어시스턴트의 config 도구로는 server.* 설정을 바꿀 수 없습니다.",
    signOut: "로그아웃", signOutFailed: "로그아웃하지 못했습니다. 다시 누르세요",
    locks: "잠금", locksTitle: "잠금",
    grantUse: "{id} 키: {c} 커넥터가 사용, 보내는 주소 {o}", grantRaw: "{id} 키: {c} 커넥터의 코드가 키 값을 직접 읽음",
    grantsTitle: "허가를 기다리는 키 사용", grantsHint: "키를 처음으로 다른 커넥터나 새 주소에 쓰려는 요청입니다. 허가하면 그 호출을 다시 할 수 있습니다.",
    grantAllow: "허가", grantDeny: "지우기",
    backup: "백업", backupTitle: "키 백업",
    backupIntro: "백업 파일에는 모든 키가 직접 정한 암호로 암호화되어 들어갑니다. 디스크가 고장 나거나 다른 컴퓨터로 옮길 때 이 파일과 암호만 있으면 키를 되살릴 수 있습니다. 파일과 암호는 따로 보관하세요.",
    backupMake: "백업 만들기", backupPass: "암호(12자 이상)", backupPass2: "같은 암호 한 번 더", backupGo: "백업 내려받기",
    backupRestore: "백업 되살리기", backupFile: "백업 파일", backupReplace: "이미 저장된 키도 백업 값으로 바꾸기", backupRestoreGo: "되살리기",
    backupDiffer: "두 암호가 다릅니다.", backupShort: "암호는 12자 이상이어야 합니다.", backupMade: "키 {n}개를 담은 백업을 내려받았습니다.",
    backupDone: "되살렸습니다: 추가 {a}, 바꿈 {r}, 그대로 {k}.", backupNoFile: "백업 파일을 먼저 고르세요.",
    backupOnHub: "이 PC는 키를 홈서버에 둡니다. 백업과 되살리기는 홈서버 관리 화면에서 하세요.",
    locksIntro: "잠그면 더 엄격한 설정으로 고정됩니다. AI나 대화로는 풀 수 없고 이 화면에서만 풀 수 있습니다.",
    lockSetting: "설정", lockFile: "config.yaml의 값", lockStrict: "엄격한 값", lockToggle: "잠금",
    lockNotEnforced: "아직 적용되지 않음",
    lockWritesNote: "'보내기·만들기·지우기 막기'를 잠가도, 커넥터가 스스로 조회라고 적어 둔 요청은 막지 못합니다.",
    lockBlockAdminOff: "AI가 브라우저로 이 화면을 열어 잠금을 풀 수도 있습니다. 막으려면 \"Sonbal 설정 페이지 조작\"을 \"막기\"로 바꾸세요:", lockAllow: "허용 화면 열기",
    lockSaved: "저장했습니다.", lockKeysOnly: `이 페이지는 어시스턴트에게 준 링크로 열려 잠금을 바꿀 수 없습니다. \`${BRAND.cli} open\`을 실행해 여세요.`,
    ext: "브라우저 확장", extTitle: "브라우저 확장", bc: "브라우저 제어",
    extIntro: `${BRAND.product} 확장을 설치하면 내 Chrome이나 Edge로, 내 로그인 상태 그대로 페이지를 읽습니다. 확장을 설치한 브라우저 프로필 하나가 페어링 하나입니다.`,
    extPending: "수락을 기다리는 확장", extPendingHint: "이미 페어링된 확장이 있을 때 새로 연결한 확장은 여기서 기다립니다. 내가 방금 설치한 것만 수락하세요.",
    extAsked: "요청", accept: "수락", extPaired: "페어링됨", extNone: "아직 페어링된 확장이 없습니다.",
    extOn: "연결됨", extSeen: "마지막 연결", extDefault: "기본", extPin: "기본으로 쓰기", extUnpin: "기본 해제",
    extProfile: "브라우저 프로필", extProfileHint: "확장이 연결되어 있지 않을 때 브라우저를 시작할 프로필 폴더(\"Default\", \"Profile 1\").",
    extProfileUnknown: "모름", extRemove: "삭제", extRemoveConfirm: `이 페어링을 삭제할까요? 확장은 내가 수락하거나(여기서, 또는 ${BRAND.cli} browser status --accept) ${BRAND.cli} browser extension install을 다시 실행한 뒤에만 다시 페어링됩니다.`,
    extInstall: "설치·업데이트", extInstallCmd: "이 컴퓨터에서 실행하세요. 파일을 복사하고 확장 프로그램 페이지를 열며, 10분 동안 새 확장을 묻지 않고 페어링합니다.",
    extOr: "직접 하려면:", extPerms: "브라우저는 확장이 할 수 있는 일을 다음과 같이 보여 줍니다:", extFolder: "폴더", extBuild: "빌드", extPort: "확장이 연결하는 관리 포트",
    extKeysOnly: `이 페이지는 어시스턴트에게 준 링크로 열려 페어링을 바꿀 수 없습니다. \`${BRAND.cli} open\`을 실행해 여세요.`,
    extOutcome: "마지막 대기",
  },
} as const;

export const text = (lang: Lang) => T[lang];

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
/** "1 tabs" is "1 tab": the English counts are written for many. */
export const single = (s: string): string => s.replace(/\b1 (tab|tool|day|rule|call|key)s\b/g, "1 $1");

export const esc = (v: unknown): string => String(v).replace(/[&<>"']/g, (c) => ESC[c]!);

const STYLE = `
:root{color-scheme:light dark;--bg:#f5f6f8;--side:#fff;--card:#fff;--fg:#1a1b1f;--mut:#666a75;--line:#e3e5ea;--acc:#2455d6;--acc-bg:#e9effd;--ok:#17803d;--ok-bg:#e3f4e8;--bad:#b42318;--bad-bg:#fcebe9;--warn:#8a5a00;--warn-bg:#fff3d1;--chip:#eef0f4;--on:#fff}
@media(prefers-color-scheme:dark){:root{--bg:#0f1013;--side:#15161a;--card:#191a1f;--fg:#ececf1;--mut:#9a9ca8;--line:#292b32;--acc:#8fb0ff;--acc-bg:#1d2740;--ok:#5ad38a;--ok-bg:#15301f;--bad:#ff8a80;--bad-bg:#3a1d1c;--warn:#f3c553;--warn-bg:#33290f;--chip:#25262d;--on:#10131c}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 "Pretendard Variable",Pretendard,system-ui,-apple-system,"Segoe UI","Apple SD Gothic Neo","Malgun Gothic",sans-serif;word-break:keep-all;overflow-wrap:anywhere}
main{max-width:58rem;margin:0 auto;padding:2rem 1.25rem 4rem}
.app{display:grid;grid-template-columns:14rem minmax(0,1fr);align-items:start}.app main{width:100%;padding:2rem 2rem 4rem}
h1{font-size:1.6rem;line-height:1.3;margin:0 0 .5rem;font-weight:750;letter-spacing:-.02em}
h2{font-size:1.1rem;margin:2.4rem 0 .7rem;font-weight:700;letter-spacing:-.01em}h1+h2{margin-top:1.4rem}
h1 .mut{font-size:.95rem;font-weight:500;margin-left:.3rem}
a{color:var(--acc);text-decoration:none}a:hover{text-decoration:underline}
p{margin:.5rem 0}
.mut{color:var(--mut)}.ok{color:var(--ok)}.bad{color:var(--bad)}
code,pre,.mono{font-family:ui-monospace,"Cascadia Mono","SF Mono",Consolas,Menlo,"D2Coding",monospace}code{background:var(--chip);padding:.1rem .35rem;border-radius:5px;font-size:.87em;overflow-wrap:anywhere}
nav{position:sticky;top:0;height:100dvh;overflow-y:auto;display:flex;flex-direction:column;gap:1.1rem;padding:1.25rem .75rem;background:var(--side);border-right:1px solid var(--line);scrollbar-width:thin}
nav a{display:flex;align-items:center;gap:.65rem;padding:.45rem .65rem;border-radius:9px;color:var(--mut);font-weight:500;white-space:nowrap}nav a:hover{background:var(--chip);text-decoration:none;color:var(--fg)}
nav a.mark{padding:.1rem .5rem;color:var(--fg);gap:.6rem}nav a.mark:hover{background:none}nav .mark img{width:2.1rem;height:2.1rem;border-radius:.6rem}nav .mark b{font-size:1.12rem;letter-spacing:-.02em}
nav svg{flex:none;width:1.2rem;height:1.2rem}nav .g{display:grid;gap:.12rem}nav small{padding:0 .65rem .2rem;color:var(--mut);font-size:.76rem;font-weight:600;opacity:.85}
nav a[aria-current]{background:var(--acc-bg);color:var(--acc);font-weight:700}
nav .n{margin-left:auto;min-width:1.35rem;padding:0 .4rem;border-radius:999px;background:var(--bad);color:var(--on);font-size:.78rem;line-height:1.35rem;text-align:center}
nav button.out{margin:auto 0 0;padding:.45rem .65rem;font:inherit;text-align:left;color:var(--mut);background:none;border:0;border-radius:9px;cursor:pointer}nav button.out:hover{background:var(--chip);color:var(--fg);filter:none}
nav a:focus-visible,nav button:focus-visible{outline:2px solid var(--acc);outline-offset:-2px}
@media(max-width:820px){.app{display:block}.app main{padding:1.25rem 1rem 3rem}nav{z-index:3;height:auto;flex-direction:row;align-items:center;gap:.15rem;padding:.5rem .6rem;overflow:auto hidden;border:0;border-bottom:1px solid var(--line);scrollbar-width:none}nav .g{display:contents}nav small,nav svg,nav .mark b{display:none}nav a{padding:.4rem .7rem}nav a.mark{padding:0 .3rem 0 0}nav button.out{margin:0 0 0 auto;white-space:nowrap}}
table{width:100%;border-collapse:separate;border-spacing:0;background:var(--card);border:1px solid var(--line);border-radius:12px;overflow:hidden}
td,th{text-align:left;padding:.65rem .8rem;border-bottom:1px solid var(--line);vertical-align:middle}tr:last-child td{border-bottom:0}
td{overflow-wrap:anywhere}td strong{font-weight:650}
.sub{margin:0 0 1.4rem;color:var(--mut);max-width:44rem}
.tools{display:flex;flex-wrap:wrap;gap:.7rem 1rem;align-items:center;justify-content:space-between;margin:1.1rem 0 .4rem}.tools .seg{margin:0}.tools input.find{margin:0;order:-1;flex:1 1 100%;max-width:none;background:var(--card)}
#keys{border:0;background:none;border-radius:0;overflow:visible}#keys tbody[hidden]{display:none}#keys tr.cat th{padding:1.5rem .2rem .5rem;border:0;font-size:.88rem;color:var(--mut);font-weight:650}#keys tr.cat .n{font-weight:500;margin-left:.3rem;opacity:.8}
#keys tr.k td{background:var(--card);border-bottom:1px solid var(--line);padding:.6rem .5rem}#keys tr.k td:first-child{border-left:1px solid var(--line);padding-left:.9rem}#keys tr.k td:last-child{border-right:1px solid var(--line);padding-right:.9rem}
#keys tr.k.top td{border-top:1px solid var(--line)}#keys tr.k.top td:first-child{border-top-left-radius:12px}#keys tr.k.top td:last-child{border-top-right-radius:12px}#keys tr.k.end td:first-child{border-bottom-left-radius:12px}#keys tr.k.end td:last-child{border-bottom-right-radius:12px}
#keys tr.k:hover td{background:color-mix(in srgb,var(--card),var(--fg) 3%)}#keys td:nth-child(2),#keys td:nth-child(3){white-space:nowrap;width:1%}#keys td:nth-child(3){text-align:right;min-width:5.5rem}
.who{display:flex;align-items:center;gap:.8rem;min-width:0}.who>div{min-width:0}.who strong{display:block;line-height:1.35}@media(max-width:640px){.who .wide{display:none}}.who .id{display:block;color:var(--mut);font-size:.82rem;line-height:1.35}
.av{flex:none;display:grid;place-items:center;width:2.1rem;height:2.1rem;border-radius:.6rem;font-weight:700;font-size:.95rem;--h:220;background:hsl(var(--h) 60% 50%/.16);color:hsl(var(--h) 55% 38%)}.av.h1{--h:265}.av.h2{--h:160}.av.h3{--h:28}.av.h4{--h:340}.av.h5{--h:195}
@media(prefers-color-scheme:dark){.av{color:hsl(var(--h) 75% 76%)}}
.dot{display:inline-flex;align-items:center;gap:.45rem;color:var(--mut);font-size:.88rem}.dot::before{content:"";width:.5rem;height:.5rem;border-radius:50%;background:var(--mut);opacity:.55}.dot.ok{color:var(--mut)}.dot.ok::before{background:var(--ok);opacity:1}.dot.off::before{background:none;border:1.5px solid var(--mut)}#keys tr.cat .hint{font-weight:400;font-size:.84rem;margin-top:.2rem}
fieldset.lim{margin:1.1rem 0 0;padding:.4rem 1rem 1rem}form>fieldset.lim:first-child{margin-top:0}form:has(>fieldset.lim)>.row{margin-top:1rem}.lim .seg{display:flex;flex-wrap:wrap;gap:.4rem;margin:.3rem 0 0}.lim .hint{margin:.1rem 0 .55rem;font-size:.9rem;word-break:keep-all}.lim textarea{display:block;resize:vertical;min-height:7.2rem}
.lim .chips{display:flex;flex-wrap:wrap;gap:.4rem;margin:0 0 .6rem}.lim button.chip{margin:0;padding:.3rem .75rem;border-radius:999px;font-size:.88rem;font-weight:500}.lim button.chip::before{content:"+ ";color:var(--mut)}
.badge{display:inline-block;padding:.12rem .55rem;border-radius:999px;font-size:.82rem;font-weight:600;white-space:nowrap;background:var(--chip);color:var(--mut)}
.badge.ok{background:var(--ok-bg);color:var(--ok)}.badge.bad{background:var(--bad-bg);color:var(--bad)}.badge.half{background:var(--warn-bg);color:var(--warn)}
a.act{display:inline-block;padding:.32rem .75rem;border-radius:8px;font-size:.88rem;font-weight:600;white-space:nowrap;color:var(--mut)}a.act:hover{background:var(--chip);color:var(--fg);text-decoration:none}a.act.now{background:var(--acc);color:var(--on)}a.act.now:hover{filter:brightness(1.08)}button.act{margin:0;padding:.32rem .75rem;font-size:.88rem}
.seg{display:flex;flex-wrap:wrap;gap:.35rem;margin:.2rem 0 .8rem}
.seg label{display:inline-flex;align-items:center;gap:.35rem;margin:0;padding:.32rem .75rem;border:1px solid var(--line);border-radius:999px;background:var(--card);font-weight:500;font-size:.9rem;cursor:pointer}
.seg input{position:absolute;opacity:0;width:1px;height:1px}.seg label:has(input:checked){background:var(--acc-bg);border-color:var(--acc);color:var(--acc);font-weight:700}
.seg label:has(input:focus-visible){outline:2px solid var(--acc);outline-offset:2px}.seg .n{color:var(--mut);font-weight:500;font-size:.82rem}
form,section,.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:1rem 1.1rem;margin:.8rem 0}
section h2{margin-top:0}form form,section form{border:0;padding:0;margin:.6rem 0 0;background:none}
label{display:block;margin:.95rem 0 .3rem;font-weight:600;font-size:.93rem}form>label:first-child,.card>label:first-child{margin-top:0}
input,textarea,select{width:100%;padding:.55rem .7rem;font:inherit;color:inherit;background:var(--bg);border:1px solid var(--line);border-radius:8px}
input:focus,textarea:focus,select:focus{outline:2px solid var(--acc);outline-offset:0;border-color:transparent}
label input,label textarea,label select{font-weight:400}
input[type=checkbox],input[type=radio]{width:auto;accent-color:var(--acc)}
button{margin-top:1rem;padding:.55rem 1.2rem;font:inherit;font-weight:600;color:var(--on);background:var(--acc);border:0;border-radius:8px;cursor:pointer;white-space:nowrap}
button:hover{filter:brightness(1.08)}button:disabled{opacity:.6;cursor:default}
.sec{display:flex;gap:.4rem;align-items:stretch}.sec input{flex:1;min-width:0}
.eye{margin:0;padding:.4rem .8rem;color:var(--acc);background:transparent;border:1px solid var(--line);white-space:nowrap}
.card:target{border-color:var(--acc);box-shadow:0 0 0 2px var(--acc)}
.card p{margin:.25rem 0}.sum{font-weight:600;overflow-wrap:anywhere}.row{display:flex;gap:.6rem;flex-wrap:wrap}.row button{margin-top:.6rem}
::file-selector-button{margin-right:.7rem;padding:.35rem .8rem;font:inherit;font-weight:600;color:var(--fg);background:var(--chip);border:1px solid var(--line);border-radius:7px;cursor:pointer}button.sec{color:var(--fg);background:transparent;border:1px solid var(--line)}button.sec:hover{background:var(--chip);filter:none}button.no{color:var(--bad);background:transparent;border:1px solid color-mix(in srgb,var(--bad),transparent 55%)}button.no:hover{background:var(--bad-bg);filter:none}
.warn{border-left:4px solid var(--bad);background:var(--bad-bg);padding:.6rem .9rem;border-radius:8px}
fieldset{border:1px solid var(--line);border-radius:10px;margin:.6rem 0;padding:.5rem 1rem .9rem}legend{font-weight:650;padding:0 .3rem}
label.opt{display:flex;gap:.6rem;align-items:flex-start;font-weight:400;font-size:.95rem}label.opt input{width:auto;margin-top:.3rem;flex:none}fieldset:has(>label.opt){border:0;padding:0}fieldset>label.opt{margin:.5rem 0 0;padding:.8rem 1rem;border:1px solid var(--line);border-radius:11px;cursor:pointer}fieldset>label.opt:hover{background:var(--chip)}fieldset>label.opt:has(:checked){border-color:var(--acc);background:var(--acc-bg)}
table.lim{border:0;background:none}table.lim td,table.lim th{border:0;padding:.2rem .5rem .2rem 0}table.lim td{vertical-align:top}table.lim th{vertical-align:bottom}table.lim td .hint{margin:.15rem 0 .3rem}table.lim th{color:var(--mut);font-size:.88rem;font-weight:600}table.lim td:first-child{width:9rem}table.lim td:last-child{width:1%}table.lim button{margin-top:0;padding:.4rem .8rem}
h3{font-size:1.02rem;margin:2rem 0 .6rem;font-weight:700}.hint{color:var(--mut);font-size:.88rem;font-weight:400}
.card.list{padding:0 1.25rem}.list>.line{display:flex;align-items:center;justify-content:space-between;gap:.6rem 1.25rem;margin:0;padding:.95rem 0;border:0;border-radius:0;background:none}.list>.line+.line{border-top:1px solid var(--line)}
.list>.line>:first-child{flex:1;min-width:0;overflow-wrap:anywhere}.list .line b{display:block;font-weight:650}.list .line .hint{display:block}.list .line button{margin:0;padding:.4rem .9rem;font-size:.92rem;flex:none}.list .line .acts{flex:none}
.list>.line>input:not(.sw){flex:none;width:9rem;text-align:right}.list>.line>select{flex:none;width:auto;max-width:60%}.list>form.line>input:not(.sw){flex:1;width:auto;text-align:left}.list .key{margin-top:.2rem;font-weight:400;color:var(--mut);font-size:.82rem}
form.plain{padding:0;border:0;background:none}form.plain fieldset{padding:0;border:0;margin:0}form.plain legend{padding:0;font-size:1.1rem;font-weight:700}form.plain{margin-top:1.4rem}form.plain label.opt:not(:has(:checked),:hover){background:var(--card)}#bk input:not([type=checkbox]){max-width:26rem}#bk label input{display:block}
.kv{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:.15rem 1rem;margin:.7rem 0;font-size:.92rem}.kv dt{color:var(--mut)}.kv dd{margin:0;overflow-wrap:anywhere}.amt{font-size:1.25rem;font-weight:700;font-variant-numeric:tabular-nums}
table.log td:first-child{width:1%;white-space:nowrap}table.log .mono{font-size:.82rem}table.log td>div{white-space:nowrap}
.det{margin:.3rem 0;padding-left:1.2rem;font-size:.92rem}.det li{overflow-wrap:anywhere}
.dup{display:inline-block;margin:.2rem 0;padding:.1rem .5rem;border:1px solid var(--bad);border-radius:4px;color:var(--bad);font-weight:600}
pre{overflow-x:auto;white-space:pre-wrap;overflow-wrap:anywhere;background:var(--chip);padding:.6rem .8rem;border-radius:8px}pre code{padding:0;background:none}
table.apps td{padding:.9rem 1rem}table.apps td:last-child{width:1%;white-space:nowrap;vertical-align:top}table.apps button{margin:0;padding:.35rem .8rem;font-size:.9rem}table.apps .av+div{flex:1}table.apps .who{align-items:flex-start}table.apps .ef button{padding:.5rem 1.1rem}.st{min-height:1.5em}table.apps .st:empty{display:none}
.wide{overflow-x:auto}.wide table{min-width:38rem}.acts{display:flex;gap:.4rem;justify-content:flex-end}p.st:empty{margin:0;min-height:0}table.apps .meta{display:flex;flex-wrap:wrap;gap:.05rem .9rem;color:var(--mut);font-size:.88rem;margin-top:.15rem}table.apps details{font-size:.9rem;margin-top:.35rem}table.apps summary{cursor:pointer;color:var(--mut)}
.bar2{display:flex;align-items:center;justify-content:space-between;gap:1rem;flex-wrap:wrap;margin:2.4rem 0 .7rem}.bar2 h2,.bar2 button{margin:0}.bar2 button{padding:.4rem .9rem;font-size:.9rem}
details.more{margin:2.4rem 0 0;background:var(--card);border:1px solid var(--line);border-radius:12px}.folds{background:var(--card);border:1px solid var(--line);border-radius:12px}.folds details.more{margin:0;border:0;background:none}.folds details.more+details.more{border-top:1px solid var(--line);border-radius:0}details.more>summary{padding:.9rem 1.1rem;font-weight:650;cursor:pointer}details.more>div{padding:0 1.1rem 1rem}details.more h2{font-size:.98rem;margin:1.2rem 0 .3rem}
#bc details.more{margin-top:1.4rem}
input.find{margin:.6rem 0;max-width:22rem}
.fresh{position:fixed;left:50%;bottom:1rem;transform:translateX(-50%);box-shadow:0 2px 10px rgba(0,0,0,.3)}
ul{padding-left:1.2rem}li{margin:.2rem 0}
input[type=checkbox].sw{appearance:none;flex:none;position:relative;width:2.5rem;height:1.45rem;margin:0;padding:0;border:0;border-radius:999px;background:var(--mut);cursor:pointer;transition:background .15s}
input.sw::after{content:"";position:absolute;top:.2rem;left:.2rem;width:1.05rem;height:1.05rem;border-radius:50%;background:#fff;transition:transform .15s}
input.sw:checked{background:var(--acc)}input.sw:checked::after{transform:translateX(1.05rem)}input.sw:disabled{opacity:.5;cursor:default}
input.sw:focus-visible{outline:2px solid var(--acc);outline-offset:2px}
@media(prefers-reduced-motion:reduce){input.sw,input.sw::after{transition:none}}
#cf{display:grid;gap:.9rem;grid-template-columns:minmax(0,1fr)}#cf>*,#cf .card,#rules>*{margin:0}#cf .card{padding:1.1rem 1.25rem}
#cf label,#cf button,#cf p{margin:0}#cf .hint{color:var(--mut);font-size:.88rem;font-weight:400}
#cf .head{display:flex;align-items:flex-end;justify-content:space-between;gap:.6rem 1rem;flex-wrap:wrap;margin-top:1.5rem}#cf .head h2{margin:0}#cf .head>div:first-child{min-width:0}#cf .head p{margin-top:.15rem}
#cf .acts{display:flex;flex-wrap:wrap;gap:.5rem}#cf .head select{width:auto;padding:.45rem .7rem}#cf .head .sec{padding:.45rem .9rem}
#cf .card.list{padding:0 1.25rem}#cf .line{display:flex;align-items:center;justify-content:space-between;gap:.6rem 1.25rem;padding:1rem 0;margin:0;border:0}#cf .line+.line{border-top:1px solid var(--line)}
#cf .line>div:not([class]){flex:1;min-width:0}#cf .line b,#cf .line .hint{display:block}#cf .line b{font-weight:650}#cf .line.top{align-items:flex-start}
#cf .f{display:grid;gap:.35rem;align-content:start}#cf .two{display:grid;gap:1rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,20rem),1fr))}
#cf .chips{display:flex;flex-wrap:wrap;gap:.4rem;margin-top:.3rem}#cf .chips label{position:relative;padding:.3rem .8rem;border:1px solid var(--line);border-radius:999px;font-weight:500;font-size:.9rem;color:var(--mut);cursor:pointer;user-select:none}
#cf .chips input{position:absolute;opacity:0;width:1px;height:1px}#cf .chips label:has(:checked){background:var(--acc-bg);border-color:var(--acc);color:var(--acc);font-weight:650}
#cf .chips label:has(:checked)::before{content:"✓ "}#cf .chips label:has(:focus-visible){outline:2px solid var(--acc);outline-offset:2px}#cf .chips label:has(:disabled){opacity:.6;cursor:default}
#cf .free{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:.5rem 1rem}#cf .free>div{display:flex;flex-wrap:wrap;gap:0 .8rem;align-items:baseline}#cf .free .of{font-variant-numeric:tabular-nums}#cf .free .left{align-self:baseline;color:var(--fg)}
#cf .free progress{grid-column:1/-1;grid-row:2;width:100%;height:.55rem;appearance:none;border:0 solid;border-radius:99px;overflow:clip;background:var(--chip)}#cf .free progress[hidden]{display:none}#cf .free p{grid-column:1/-1}
#cf progress::-webkit-progress-bar{background:none}#cf progress::-webkit-progress-value{background:var(--bar,var(--acc));border-radius:99px}#cf progress::-moz-progress-bar{background:var(--bar,var(--acc));border-radius:99px}#cf .free.low{--bar:var(--bad)}#cf .free.low .left{color:var(--bad)}
#cf .tiles{display:grid;gap:.8rem 1rem;grid-template-columns:repeat(4,minmax(0,1fr))}#cf .tiles .cap{grid-column:1/-1}#cf .tiles div b{font-size:1.3rem;font-weight:700;line-height:1.3;font-variant-numeric:tabular-nums}
#cf details.line{display:block}#cf .line summary{cursor:pointer;font-weight:550}#cf .scroll{overflow-x:auto;margin-top:.8rem}
#rules{display:grid;grid-template-columns:minmax(0,1fr);background:var(--card);border:1px solid var(--line);border-radius:14px}#rules:empty{display:none}
#cf #rules .card{display:grid;gap:.3rem;padding:.8rem 1.25rem;background:none;border:0;border-radius:0}#rules .card+.card{border-top:1px solid var(--line)!important}#rules .card:has([name=on]:not(:checked))>:not(.name){opacity:.75}
#rules .sum{padding-left:3.3rem;color:var(--mut);font-size:.88rem;font-weight:400;overflow-wrap:anywhere}#rules .more{display:grid;gap:1rem;margin:.6rem 0 .3rem;padding-top:1.1rem;border-top:1px solid var(--line)}#rules .more[hidden]{display:none}#rules .end{display:flex;justify-content:flex-end}#rules [name=edit]{padding:.35rem .8rem;flex:none}
.nw{white-space:nowrap}#rules .name{display:flex;align-items:center;gap:.8rem}#rules .name input[name=name]{flex:1;min-width:0;font-weight:650;font-size:1rem}#rules .card:not(.open) .name input[name=name]:not(:hover,:focus){background:none;border-color:transparent}#rules .card:not(.open) .name input[name=name]{padding:.3rem .5rem;margin-left:-.5rem}
#rules textarea{resize:vertical;min-height:4.6rem;display:block}
#cf .line.two{display:grid;align-items:start}#cf .far{gap:.6rem 1rem;flex-wrap:wrap;border-radius:0}#cf .far>div:not([class]){flex:1 1 60%}#cf label.far{cursor:pointer;flex-wrap:nowrap}
#cf .ic{flex:none;display:grid;place-items:center;width:2.2rem;height:2.2rem;border-radius:10px;background:var(--chip);color:var(--mut)}#cf .far:has(.sw:checked) .ic{background:var(--acc-bg);color:var(--acc)}
#cf .picks{flex:1 0 100%;display:grid;gap:.6rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,17rem),1fr))}#cf .pick{display:grid;grid-template-columns:auto minmax(0,1fr);gap:.1rem .6rem;align-content:start;padding:.8rem .9rem;border:1px solid var(--line);border-radius:10px;cursor:pointer}#cf .pick .hint{grid-column:2}#cf .pick input{margin:.25rem 0 0;width:auto;accent-color:var(--acc)}#cf .pick:has(:checked){border-color:var(--acc);background:var(--acc-bg)}
#cf .models{display:grid;gap:.6rem}#cf .sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
#cf button.quiet{padding:.45rem .75rem;color:var(--mut);background:none;border:0}#cf button.quiet:hover{color:var(--bad);background:var(--bad-bg);filter:none}
#none{padding:1.6rem 1rem;text-align:center;border:1px dashed var(--line);border-radius:12px}
#cf .lock{flex:none;vertical-align:-.2em}#cf button:has(.lock){display:inline-flex;align-items:center;gap:.45em}#cf button .lock{width:1.1em;height:1.1em}
#cf .locked{display:flex;align-items:center;gap:.8rem 1.1rem;flex-wrap:wrap}#cf .locked>.lock{width:1.6rem;height:1.6rem;color:var(--mut)}#cf .locked>div{flex:1;min-width:min(100%,14rem)}#cf .locked b,#cf .locked .hint{display:block}
#cf .order{display:flex;align-items:center;gap:.7rem}#cf .order i{flex:none;width:1.6rem;height:1.6rem;display:grid;place-items:center;border-radius:50%;background:var(--chip);color:var(--mut);font-style:normal;font-weight:650;font-size:.85rem}#cf .order select{min-width:0}
#cf .money{display:flex;align-items:center;gap:.4rem;flex:none}#cf .money input{width:6rem;text-align:right}#cf .line>select{width:auto;max-width:100%}
#stats th{font-size:.85rem;color:var(--mut);font-weight:600}#stats td{overflow-wrap:normal;white-space:nowrap}#stats td:not(:first-child),#stats th:not(:first-child){text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
#al{display:grid;gap:1rem;grid-template-columns:minmax(0,1fr)}#al .head p{flex:1;min-width:12rem}#al .hint{display:block}#al .line .hint{max-width:34rem}#al .seg{margin:0;flex:none;max-width:100%}#al .line.list{display:grid;gap:.6rem;justify-content:stretch;justify-items:stretch}#al .hint,#al p{word-break:keep-all}#al .line textarea{resize:vertical;display:block;field-sizing:content}#al>.head:first-child{margin-top:0;align-items:center}#al>.head .sub{margin:0}#al .money input{width:5.5rem}
@media(max-width:760px){#al .line.stack{flex-direction:column;align-items:flex-start}#al .seg{flex:initial}}
#cf .recent{padding:0}#cf .recent details{padding:.7rem 1.1rem}#cf .recent details+details{border-top:1px solid var(--line)}#cf .recent summary{cursor:pointer;overflow-wrap:anywhere}
#cf .bar{position:sticky;bottom:1rem;z-index:1;display:flex;align-items:center;gap:.6rem;padding:.7rem .7rem .7rem 1.1rem;background:var(--card);border:1px solid var(--acc);border-radius:12px;box-shadow:0 6px 24px rgba(0,0,0,.18)}#cf .bar[hidden]{display:none}
#cf .bar .st{flex:1;min-width:0;min-height:0;overflow-wrap:anywhere}
@media(max-width:560px){#cf .head .acts{width:100%}#cf .head .acts select{flex:1 1 100%}#cf .head .acts button{flex:1;justify-content:center}#cf .card:not(.recent,.list){padding:1rem}#cf .card.list{padding:0 1rem}#cf #rules .card{padding:.8rem 1rem}#rules .sum{padding-left:0}#cf .ic{display:none}#cf .free{grid-template-columns:minmax(0,1fr)}#cf .free progress{grid-row:auto}#cf .tiles{grid-template-columns:repeat(2,minmax(0,1fr))}#cf .line.stack{flex-direction:column;align-items:stretch}#cf .line.stack select{width:100%}.card.list{padding:0 1rem}.list>.line.stack{flex-direction:column;align-items:stretch}.list>.line.stack>select{width:100%;max-width:none}}
@media(max-width:560px){td,th{padding:.55rem .6rem}#keys,#keys tbody:not([hidden]),#keys tr.cat,#keys tr.cat th{display:block}#keys tr.k:not([hidden]){display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:.25rem .6rem;padding:.75rem .9rem;background:var(--card);border:1px solid var(--line);border-top:0}#keys tr.k.top{border-top:1px solid var(--line);border-radius:12px 12px 0 0}#keys tr.k.end{border-radius:0 0 12px 12px}#keys tr.k.top.end{border-radius:12px}
#keys tr.k td,#keys tr.k td:first-child,#keys tr.k td:last-child{width:auto;min-width:0;padding:0;border:0!important;background:none}#keys tr.k td:nth-child(2){grid-row:2;grid-column:1;padding-left:2.9rem;white-space:normal}#keys tr.k td:nth-child(3){grid-row:1/3;grid-column:2}.dot{font-size:.82rem}.tools input.find{max-width:none;flex-basis:100%}
.tools .seg{flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none;margin:0 -1rem;padding:0 1rem}.tools .seg label{flex:none;position:relative}table.lim td:first-child{width:6.5rem}.wide:has(table.log){overflow:visible}.wide table.log{min-width:0}.wide table.log tr{display:grid;gap:.1rem;padding:.8rem 1rem;border-bottom:1px solid var(--line)}.wide table.log tr:last-child{border:0}.wide table.log td[data-l]::before{content:attr(data-l) ": "}.wide table.log td[data-l]>div{display:inline}.wide table.log td[data-l]>div::before{content:" · "}.wide table.log tr:has(th){display:none}.wide table.log td{padding:0;border:0;width:auto!important}.wide table.log td:empty{display:none}table.apps tr{display:grid}table.apps td:last-child{width:auto;border-top:0;padding-top:0}table.apps td:first-child{border-bottom:0;padding-bottom:.6rem}}
`;

/** A time on the page: sent as the server has it, shown by the page in the reader's own time zone (TIME_SCRIPT). day: the date alone. */
export const timeTag = (iso: string, day = false): string => `<time datetime="${esc(iso)}"${day ? " data-day" : ""}>${esc(day ? when(iso).slice(0, 10) : when(iso))}</time>`;
const TIME_SCRIPT = `
for (const t of document.getElementsByTagName?.("time") ?? []) {
  const d = new Date(t.dateTime), two = (n) => String(n).padStart(2, "0");
  if (!isNaN(d)) t.textContent = d.getFullYear() + "-" + two(d.getMonth() + 1) + "-" + two(d.getDate()) + ("day" in t.dataset ? "" : " " + two(d.getHours()) + ":" + two(d.getMinutes()));
}
`;
/** An ISO time as a person reads it, to the minute: "2026-12-23 11:57". */
export const when = (iso: string): string => iso.replace(/^(\d{4}-\d\d-\d\d)T(\d\d:\d\d).*$/s, "$1 $2");

/** The menu's line icons (24 x 24, drawn with the text's colour). */
const ICONS: Record<string, string> = Object.fromEntries(Object.entries({
  key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 8.5-8.5M16 7l3 3"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"/>',
  check: '<rect x="3" y="3" width="18" height="18" rx="5"/><path d="m8 12 3 3 5-6"/>',
  talk: '<path d="M4 5h11v8H9l-3 3v-3H4z"/><path d="M18 9h2v8h-2v3l-3-3h-4"/>',
  filter: '<path d="M4 5h16l-6 8v6l-4-2v-4z"/>',
  window: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M7 6.5h.01"/>',
  stamp: '<path d="M12 3 5 6v5c0 5 3 8 7 10 4-2 7-5 7-10V6z"/><path d="m9 12 2 2 4-4"/>',
  sliders: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  box: '<path d="M4 8h16v11H4zM3 4h18v4H3zM10 12h4"/>',
}).map(([k, v]) => [k, `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${v}</svg>`]));

/** On a phone the links are one row to push sideways: the page's own comes into view. */
const NAV_SCRIPT = `
{ const a = document.querySelector?.("nav a[aria-current]"); if (a) { const n = a.closest("nav"); n.scrollLeft = a.offsetLeft - n.offsetLeft - (n.clientWidth - a.offsetWidth) / 2; } }
`;

/** The tab's icon (served by server.ts, without a sign-in). */
/** Browsers keep a page's icon by its address: a new picture gets a new one. */
const ICON_V = `?v=${createHash("sha256").update(FAVICON_SVG).digest("hex").slice(0, 8)}`;
const ICON_LINKS = `<link rel="icon" href="/favicon.ico${ICON_V}" sizes="32x32"><link rel="icon" href="/favicon.svg${ICON_V}" type="image/svg+xml"><link rel="apple-touch-icon" href="/apple-touch-icon.png${ICON_V}">`;

export function layout(lang: Lang, title: string, body: string, nonce: string, ownScript = ""): string {
  const script = body.includes(' aria-current="page"') ? NAV_SCRIPT + TIME_SCRIPT + ownScript : ownScript;
  // The menu stands beside the page (above it on a narrow window), so it comes out of the page's own text.
  const menu = /<nav>[\s\S]*?<\/nav>/.exec(body)?.[0] ?? "";
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta name="referrer" content="no-referrer"><title>${esc(BRAND.product)} - ${esc(title)}</title>${ICON_LINKS}<style>${STYLE}</style></head>`
    + `<body${menu ? ' class="app"' : ""}>${menu}<main>${menu ? body.replace(menu, "") : body}</main>${script ? `<script nonce="${esc(nonce)}">${script}</script>` : ""}</body></html>`;
}

export function unauthorizedPage(lang: Lang, nonce: string): string {
  const t = T[lang];
  return layout(lang, t.unauthorized, `<h1>${esc(t.unauthorized)}</h1><p>${esc(t.open)} <code>${esc(`${BRAND.cli} open`)}</code></p>`, nonce);
}

export function messagePage(lang: Lang, title: string, nonce: string, detail?: string): string {
  return layout(lang, title, `<h1>${esc(title)}</h1>${detail ? `<p>${esc(detail)}</p>` : ""}<p><a href="/">${esc(T[lang].back)}</a></p>`, nonce);
}

/**
 * The links between the admin pages; `pending` adds the count of waiting trades to the approvals link, `hub` (server
 * mode) the Connections page and Sign out. A page whose nav has Sign out adds SIGN_OUT_SCRIPT (withSignOut).
 * Local mode has no Sign out: its sessions come from links the daemon opens on this computer, not from a password, and
 * there is no POST /logout there.
 */
export function nav(lang: Lang, current: "/" | "/approvals" | "/settings/trades" | "/locks" | "/backup" | "/remote" | "/browser" | "/filter" | "/allow" | "/rooms", pending?: number, hub = false): string {
  const t = T[lang], ko = lang === "ko";
  type Item = [href: string, label: string, icon: string, count?: number];
  // /browser: the extension page, or on a hub without a screen the browser control page.
  const groups: Array<[string, Item[]]> = [
    [ko ? "기본" : "Basics", [["/", t.keys, "key"], ...(hub ? [["/remote", t.remote, "globe"]] as Item[] : [])]],
    [ko ? "AI가 하는 일" : "What the AI does", [["/allow", ko ? "허용" : "Allowed", "check"], ["/filter", ko ? "필터" : "Filter", "filter"], ["/rooms", ko ? "대화방" : "Rooms", "talk"], ["/browser", hub && !hasScreen() ? t.bc : t.ext, "window"]]],
    [ko ? "거래" : "Trades", [["/approvals", t.approvals, "stamp", pending], ["/settings/trades", t.tradeSettings, "sliders"]]],
    [ko ? "보호" : "Protection", [["/locks", t.locks, "lock"], ["/backup", t.backup, "box"]]],
  ];
  const link = ([href, label, icon, count]: Item): string => `<a href="${href}"${href === current ? ' aria-current="page"' : ""}>${ICONS[icon]!}<span>${esc(label)}</span>${count ? `<b class="n">${count}</b>` : ""}</a>`;
  const out = hub ? `<button type="button" id="signout" class="out" data-failed="${esc(t.signOutFailed)}">${esc(t.signOut)}</button>` : "";
  return `<nav><a class="mark" href="/"><img src="/apple-touch-icon.png${ICON_V}" alt="" width="34" height="34"><b>${esc(BRAND.product)}</b></a>`
    + groups.map(([name, items]) => `<div class="g"><small>${esc(name)}</small>${items.map(link).join("")}</div>`).join("") + `${out}</nav>`;
}

// Posts to /logout as JSON from the hub's own page (the same-Origin rule for writes), then goes to the sign-in page.
// A 401 means the session had already ended (elsewhere, or a new owner password): the sign-in page is next either way.
// Wrapped in a block so its names never clash with the page's own script.
const SIGN_OUT_SCRIPT = `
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
export const withSignOut = (script: string, hub: boolean): string => (hub ? script + SIGN_OUT_SCRIPT : script);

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

const PLUGINS_SCRIPT = `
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

/** `sites`: the stored site sign-ins (names and the fields they hold, never values). */
/** The key list's filter: all, keys registered, working without a key, key missing (FILTER_SCRIPT applies it). */
function filterBar(t: (typeof T)[Lang], counts: Record<string, number>): string {
  const opts: Array<[string, string]> = [["all", t.filterAll], ["registered", t.filterRegistered], ["optional", t.filterOptional], ["none", t.available], ["half", t.filterHalf], ["missing", t.filterMissing]];
  return `<div class="tools"><div class="seg" role="radiogroup" aria-label="${esc(t.filterLabel)}">`
    + opts.filter(([v]) => v === "all" || (counts[v] ?? 0) > 0)
      .map(([v, l], i) => `<label><input type="radio" name="kf" value="${v}"${i === 0 ? " checked" : ""}><span>${esc(l)}</span> <span class="n">${counts[v] ?? 0}</span></label>`).join("") + `</div>`
    + `<input type="search" id="kq" class="find" placeholder="${esc(t.findKey)}" aria-label="${esc(t.findKey)}" autocomplete="off" spellcheck="false"></div><p id="knone" class="mut" hidden>${esc(t.findNone)}</p>`;
}
const FILTER_SCRIPT = `
{
  const q = document.getElementById("kq"), none = document.getElementById("knone");
  const show = () => {
    const v = document.querySelector('input[name="kf"]:checked').value, words = q.value.toLowerCase().split(/\\s+/).filter(Boolean);
    let n = 0;
    for (const tr of document.querySelectorAll("#keys tr.k")) {
      const text = (tr.cells[0].textContent + " " + tr.cells[0].title).toLowerCase();
      tr.hidden = (v !== "all" && tr.dataset.state !== v) || !words.every((w) => text.includes(w));
      if (!tr.hidden) n++;
    }
    // A group with nothing left goes with its heading; the first and last row left carry its round corners.
    for (const g of document.querySelectorAll("#keys tbody")) {
      const left = [...g.querySelectorAll("tr.k")].filter((tr) => !tr.hidden);
      g.hidden = left.length === 0;
      g.querySelector(".n").textContent = left.length;
      for (const tr of g.querySelectorAll("tr.k")) { tr.classList.toggle("top", tr === left[0]); tr.classList.toggle("end", tr === left.at(-1)); }
    }
    none.hidden = n > 0;
  };
  for (const r of document.querySelectorAll('input[name="kf"]')) r.addEventListener("change", show);
  q.addEventListener("input", show);
}
`;

/** The connector categories as the key list names them, in its order (src/connectors/categories.ts has what each covers). */
const CATEGORY_NAMES: Readonly<Record<string, Record<Lang, string>>> = {
  equity_kr: { ko: "국내 증권·공시", en: "Korean brokers and filings" }, equity: { ko: "해외 주식", en: "Stocks" }, crypto: { ko: "코인", en: "Crypto" },
  macro: { ko: "경제 지표", en: "Economic data" }, "korea-stats": { ko: "국내 통계", en: "Korean statistics" }, "korea-realestate": { ko: "부동산", en: "Korean real estate" },
  "korea-public": { ko: "공공데이터·법령", en: "Korean public data" }, "korea-portal": { ko: "지도·포털", en: "Korean portals and maps" },
  phone: { ko: "휴대폰", en: "Phone" }, travel: { ko: "항공·숙박", en: "Flights and hotels" }, "travel-info": { ko: "날씨·여행 정보", en: "Weather and travel facts" }, ai: { ko: "AI 모델", en: "AI models" },
};
/** A tile with the first letter of a name, in one of six colours that stays the same for it. */
const MCP_STATES: Readonly<Record<string, Record<Lang, string>>> = { running: { ko: "켜짐", en: "running" }, stopped: { ko: "꺼짐", en: "off until used" }, starting: { ko: "켜는 중", en: "starting" }, backoff: { ko: "잠시 뒤 다시 켬", en: "starts again soon" }, failed: { ko: "실패", en: "failed" } };
const avatar = (name: string): string => `<span class="av h${[...name].reduce((n, c) => n + c.codePointAt(0)!, 0) % 6}" aria-hidden="true">${esc(([...name.trim()][0] ?? "?").toUpperCase())}</span>`;

export function indexPage(lang: Lang, rows: ConnectorRow[], notices: Notice[], nonce: string, pending = 0, warning?: string, hub = false, sites: SiteRow[] = [], plugins: PluginRow[] = [], grants: Array<{ key: string; id: string; connector: string; origin: string }> = []): string {
  const t = T[lang];
  // Keys about to expire or expired come first, so they are seen.
  const urgent = (r: ConnectorRow): number => (r.expiry ?? []).some((e) => e.state === "expired") ? 0 : (r.expiry ?? []).some((e) => e.state === "soon") ? 1 : 2;
  const kindOf = (r: ConnectorRow): string => r.mcp?.signIn ? "missing" : !r.needsKeys ? "none" : r.usable && r.hasKeys ? "registered" : r.usable ? "optional" : r.hasKeys ? "half" : "missing";
  const counts: Record<string, number> = { all: rows.length };
  for (const r of rows) counts[kindOf(r)] = (counts[kindOf(r)] ?? 0) + 1;
  // What needs the user comes first (a key half entered or running out, a server that waits), then what is in use, by
  // subject. A service without keys is only there to be chosen: it stands last, and nothing asks for its key.
  const groupOf = (r: ConnectorRow): string => (kindOf(r) === "missing" ? "+" : kindOf(r) === "half" || urgent(r) < 2 || r.mcp?.waits === true || (r.mcp?.error && !r.mcp.away) ? "!" : r.category ?? "~");
  const order = ["!", ...Object.keys(CATEGORY_NAMES), "~", "+"];
  const place = (g: string): number => (order.includes(g) ? order.indexOf(g) : order.indexOf("~"));
  // The user's own services keep the name they gave: "(live)" and "(test)" are what tells two apart.
  const shown = (r: ConnectorRow): string => (SERVICE_WORDS[r.id] === undefined ? r.title : plainName(r.title, lang));
  const line = (r: ConnectorRow, at: string): string => {
    const exp = (r.expiry ?? []).filter((e) => e.state !== "ok").map((e) => {
      const who = e.profile === "default" ? "" : `${e.profile}: `;
      const line = e.state === "expired" ? t.keyExpired.replace("{date}", e.date) : single(t.keyExpires.replace("{date}", e.date).replace("{n}", String(e.days_left)));
      return `<br><span class="bad">${esc(who + line).replace(/\d{4}-\d\d-\d\d/, `<span class="nw">$&</span>`)}</span>`;
    }).join("");
    // A connector whose keys are all optional is usable with none stored: that is not "registered".
    const kind = kindOf(r);
    const state = kind === "none" ? `<span class="dot">${esc(t.available)}</span>`
      : kind === "registered" ? `<span class="dot ok">${esc(t.registered)}</span>`
      : kind === "optional" ? `<span class="dot">${esc(t.optionalNoKey)}</span>`
      : kind === "half" ? `<span class="badge half">${esc(t.needsKey)}</span>` : `<span class="dot off">${esc(t.noKey)}</span>`;
    const subject = kind === "missing" ? CATEGORY_NAMES[r.category ?? ""]?.[lang] : undefined;
    const action = r.needsKeys ? `<a class="act${kind === "half" ? " now" : ""}" href="/secrets/${encodeURIComponent(r.id)}">${esc(kind === "registered" ? (lang === "ko" ? "변경" : "Change") : kind === "half" ? t.enter : lang === "ko" ? "키 추가" : "Add key")}</a>` : "";
    const does = SERVICE_WORDS[r.id]?.[lang];
    const m = r.mcp;
    const mcp = m === undefined ? ""
      : m.signIn ? `<br><span class="hint">${esc(lang === "ko" ? `AI에게 "${r.title.replace(/ \(.*$/, "")}에 로그인할게"라고 하면 로그인 창이 열립니다.` : `Tell your assistant "sign me in to ${r.title.replace(/ \(.*$/, "")}": the sign-in page opens.`)}</span>`
      : m.away ? `<br><span class="hint" title="${esc(m.error ?? "")}">${esc(lang === "ko" ? "이 서비스의 서버가 지금 응답하지 않습니다. Sonbal이 알아서 다시 연결합니다." : "This service's server does not answer now. Sonbal connects again by itself.")}</span>`
      : `<br><span class="hint">${esc(t.mcpServer)} · ${esc(MCP_STATES[m.state]?.[lang] ?? m.state)} · ${lang === "ko" ? `도구 ${m.tools}개` : single(`${m.tools} tools`)}</span>${m.error ? ` <span class="hint">·</span> <span class="bad">${esc(m.error)}</span>` : ""}`
        + (m.waits ? ` <span class="hint">· ${esc(t.mcpWaits)}</span>` : "");
    const confirm = m?.waits ? `<button type="button" class="act now" data-mcp="${esc(r.id)}">${esc(t.mcpConfirm)}</button>` : "";
    return `<tr data-state="${kind}" class="k${at}"><td title="${esc(r.title)}"><div class="who">${avatar(shown(r))}<div><strong>${esc(shown(r))}</strong><span class="id">${does === undefined ? `<span class="mono">${esc(r.id)}</span>` : `${esc(does)}<span class="wide"> · <span class="mono">${esc(r.id)}</span></span>`}${subject === undefined ? "" : ` · ${esc(subject)}`}</span>${mcp.replace(/^<br>/, "")}</div></div></td><td>${state}${exp}</td><td>${confirm}${action}</td></tr>`;
  };
  const groups = new Map<string, ConnectorRow[]>();
  for (const r of [...rows].sort((a, b) => place(groupOf(a)) - place(groupOf(b)) || urgent(a) - urgent(b) || shown(a).localeCompare(shown(b), lang))) {
    const g = groupOf(r) === "!" || groupOf(r) === "+" || CATEGORY_NAMES[groupOf(r)] !== undefined ? groupOf(r) : "~";
    groups.set(g, [...(groups.get(g) ?? []), r]);
  }
  const named = (g: string): string => (g === "!" ? (lang === "ko" ? "확인이 필요한 것" : "Needs a look") : g === "+" ? (lang === "ko" ? "더 쓸 수 있는 서비스" : "More services you can add") : CATEGORY_NAMES[g]?.[lang] ?? (lang === "ko" ? "그 밖" : "Others"));
  const trs = [...groups].map(([g, list]) => `<tbody><tr class="cat"><th colspan="3">${esc(named(g))} <span class="n">${list.length}</span>${g === "+" ? `<div class="hint">${esc(lang === "ko" ? "쓰고 싶은 것만 골라 키를 넣거나 로그인하면 됩니다. 안 쓰는 것은 그대로 두세요." : "Add a key or sign in only for those you want to use; leave the rest as they are.")}</div>` : ""}</th></tr>`
    + list.map((r, i) => line(r, `${i === 0 ? " top" : ""}${i === list.length - 1 ? " end" : ""}`)).join("") + `</tbody>`).join("");
  const ns = notices.length === 0 ? `<p class="mut">${esc(t.none)}</p>`
    : `<table class="log">${notices.map((n) => `<tr><td class="mut">${timeTag(n.ts)}</td><td>${esc(n.message)}</td></tr>`).join("")}</table>`;
  const warn = warning === undefined ? "" : `<p class="warn" role="alert">${esc(warning)}</p>`;
  // Site sign-ins stay on the PC whose browser uses them, so a hub without a screen has no such list.
  const item = (main: string, acts: string): string => `<div class="line"><div>${main}</div><div class="acts">${acts}</div></div>`;
  const siteForm = `<form class="line" method="get" action="/secrets/site"><input id="site_name" name="profile" pattern="[A-Za-z0-9_\\-]+" required autocomplete="off" aria-label="${esc(t.siteName)}" placeholder="${esc(t.siteName)}"><button type="submit" class="sec">${esc(t.siteAdd)}</button></form>`;
  const siteSection = hub && !hasScreen() ? "" : `<h2>${esc(t.siteSignIns)}</h2><div class="card list">${sites.length === 0 ? `<div class="line"><p class="mut">${esc(t.noSites)}</p></div>` : ""}`
    + sites.map((x) => item(`<b>${esc(x.name)}</b><span class="hint">${esc(x.fields.join(", "))}</span>`, `<a class="act" href="/secrets/site?profile=${encodeURIComponent(x.name)}">${esc(lang === "ko" ? "변경" : "Change")}</a>`)).join("") + `${siteForm}</div>`;
  const pluginSection = plugins.length === 0 ? "" : `<h2>${esc(t.plugins)}</h2><p class="mut">${esc(t.pluginHint)}</p><div class="card list">${plugins.map((x) => item(`<b>${esc(x.label)}</b><span class="hint"><span class="mono">${esc(x.id)}</span> · ${esc(x.waits ? t.pluginWaits : t.pluginOn)}</span>`,
    `${x.keyId ? `<a class="act" href="/secrets/${encodeURIComponent(x.keyId)}">${esc(t.pluginKeys)}</a>` : ""}${x.waits ? `<button type="button" data-plugin="${esc(x.id)}">${esc(t.pluginConfirm)}</button>` : ""}`)).join("")}</div>`;
  const grantSection = grants.length === 0 ? "" : `<h2>${esc(t.grantsTitle)}</h2><p class="mut">${esc(t.grantsHint)}</p><div class="card list">${grants.map((g) => item(esc((g.origin === "raw" ? t.grantRaw : t.grantUse).replace("{id}", () => g.id).replace("{c}", () => g.connector).replace("{o}", () => g.origin)),
    `<button type="button" class="sec" data-grant="${esc(g.key)}" data-allow="0">${esc(t.grantDeny)}</button><button type="button" data-grant="${esc(g.key)}" data-allow="1">${esc(t.grantAllow)}</button>`)).join("")}</div>`;
  const waiting = plugins.some((x) => x.waits) || rows.some((r) => r.mcp?.waits === true) || grants.length > 0;
  const out = waiting ? `<p id="pl-out" role="status" data-failed="${esc(t.pluginFailed)}"></p>` : "";
  return layout(lang, t.keys, `<h1>${esc(t.keys)}</h1>${warn}${nav(lang, "/", pending, hub)}<p class="sub">${esc(lang === "ko" ? "AI가 쓰는 서비스와 그 키입니다. 저장한 키는 다시 보여 주지 않습니다." : "The services the AI uses and their keys. A stored key is never shown again.")}</p>${filterBar(t, counts)}<table id="keys">${trs}</table>${grantSection}${pluginSection}${out}${siteSection}<h2>${esc(t.notices)}</h2>${ns}`, nonce, withSignOut(FILTER_SCRIPT + (waiting ? PLUGINS_SCRIPT : ""), hub));
}

/** `prefill`: the starting text of a non-secret field. `multiline`: a text area (one value per line). */
export interface FieldRow { name: string; label: string; secret: boolean; help?: string; registered: boolean; prefill?: string; multiline?: boolean; /** Shown, not sent: the session may not change it. */ readOnly?: boolean }

// In server mode the form carries data-seal: "required" (the page came through the tunnel address: values are sealed
// to the hub's transport key, never sent plain) or "optional" (a LAN or local address: sealed when the browser can,
// which on plain HTTP it cannot, since crypto.subtle exists only on HTTPS and localhost). Without data-seal (local
// mode, 127.0.0.1) values go plain as before. sealValue comes from sealScript(), prepended in server mode.
// The server judges the address by the Host header, which a tunnel may rewrite to a local name (and a page navigation
// carries no Origin), so the page also checks its own address: an https page outside localhost came through a tunnel or
// proxy and always seals, and under data-lanonly (server.secret_entry: lan_only) it refuses key entry, as the server does.
const SCRIPT = `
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

/**
 * `seal` (server mode): how the form sends values, see SCRIPT. `blocked`: why keys cannot be entered from this address
 * (server.secret_entry: lan_only on the tunnel address); the page then shows that instead of the form. `lanOnly`: the
 * setting is on, so the page refuses itself when it finds it is an https page outside localhost (see SCRIPT).
 */
export function secretPage(
  lang: Lang,
  o: {
    connector: string; title: string; profile: string; fields: FieldRow[]; seal?: "required" | "optional"; blocked?: string; lanOnly?: boolean; /** Show the "allow page entry" box, set as given (connector keys; not site sign-ins). */ pageEntry?: boolean;
    /** The connector's profiles with what tells them apart (a non-secret field such as an account number). */
    profiles?: Array<{ name: string; detail?: string }>;
    /** oauth2 connectors: the sign-in state, the link that starts it, and the callback address to register. */
    signIn?: { connected: boolean; href: string; callback: string; detail?: string };
  },
  nonce: string,
): string {
  const t = T[lang];
  if (o.blocked !== undefined) {
    return layout(lang, o.title, `<h1>${esc(o.title)} <span class="mut">${esc(o.connector)}</span></h1>`
      + `<p class="warn" role="alert">${esc(o.blocked)}</p><p><a href="/">${esc(t.back)}</a></p>`, nonce);
  }
  const inputs = o.fields.map((f) => `<label for="f_${esc(f.name)}">${esc(f.label)} <span class="mut">(${esc(f.name)})</span> `
    + `<span class="${f.registered ? "ok" : "mut"}">${esc(f.registered ? t.regd : t.notRegistered)}</span></label>`
    + (f.secret
      ? `<div class="sec"><input id="f_${esc(f.name)}" data-field="${esc(f.name)}" type="password" autocomplete="off" spellcheck="false">`
        + `<button type="button" class="eye" data-eye="f_${esc(f.name)}" aria-pressed="false" aria-controls="f_${esc(f.name)}">${esc(t.show)}</button></div>`
      : f.readOnly
        ? `<textarea id="f_${esc(f.name)}" rows="3" readonly aria-readonly="true" spellcheck="false">${esc(f.prefill ?? "")}</textarea>`
      : f.multiline
        ? `<textarea id="f_${esc(f.name)}" data-field="${esc(f.name)}" rows="3" autocomplete="off" spellcheck="false">${esc(f.prefill ?? "")}</textarea>`
        : `<input id="f_${esc(f.name)}" data-field="${esc(f.name)}" type="${f.name === "key_expires" ? `date" min="2000-01-01" max="9999-12-31` : "text"}" autocomplete="off" spellcheck="false"${f.prefill !== undefined ? ` value="${esc(f.prefill)}"` : ""}>`)
    + `<div class="mut" data-count="f_${esc(f.name)}" aria-live="polite"></div>`
    + (f.help ? `<div class="mut">${esc(f.help)}</div>` : "")).join("");
  const pageEntry = o.pageEntry === undefined ? ""
    : `<label class="opt"><input id="page_entry" type="checkbox" data-initial="${o.pageEntry ? "true" : "false"}" data-on="${esc(t.pageEntrySaved)}" data-off="${esc(t.pageEntryOffSaved)}"${o.pageEntry ? " checked" : ""}><span>${esc(t.pageEntry)} <span class="mut">${esc(t.pageEntryHint)} ${esc(t.pageEntryAuto)}</span></span></label><p id="pe_out" class="mut" role="status"></p>`;
  const signIn = o.signIn === undefined ? ""
    : `<section><h2>${esc(t.signIn)}</h2><p><span class="${o.signIn.connected ? "ok" : "mut"}">${esc(o.signIn.connected ? t.signInConnected : t.signInNone)}</span>`
      + (o.signIn.detail ? ` <span class="mut">${esc(o.signIn.detail)}</span>` : "")
      + ` <a href="${esc(o.signIn.href)}">${esc(o.signIn.connected ? t.signInAgain : t.signInStart)}</a></p>`
      + `<p class="mut">${esc(t.signInCallback)} <code>${esc(o.signIn.callback)}</code></p></section>`;
  const base = `/secrets/${encodeURIComponent(o.connector)}`;
  const profiles = o.profiles === undefined || o.fields.length === 0 ? ""
    : `<section><h2>${esc(t.profilesTitle)}</h2>`
      + (`<ul>${o.profiles.map((p) => `<li>${p.name === o.profile ? `<strong>${esc(p.name)}</strong>` : `<a href="${base}?profile=${encodeURIComponent(p.name)}">${esc(p.name)}</a>`}`
          + `${p.detail ? ` <span class="mut">${esc(p.detail)}</span>` : ""}</li>`).join("")}</ul>`
        + (o.profiles.length <= 1 ? `<p class="mut">${esc(t.profilesNone)}</p>` : ""))
      + `<form method="get" action="${base}"><label for="np">${esc(t.profilesAdd)}</label><input id="np" name="profile" pattern="[A-Za-z0-9_\\-]+" required autocomplete="off"> `
      + `<button type="submit">${esc(t.profilesOpen)}</button></form><p class="mut">${esc(t.profilesHint)}</p></section>`;
  const body = `<h1>${esc(o.title)} <span class="mut">${esc(o.connector)}</span></h1>` + signIn
    + (o.fields.length === 0 ? `<p>${esc(t.noCreds)}</p>` : `<form id="f" data-connector="${esc(o.connector)}" data-saving="${esc(t.saving)}" `
      + `data-saved="${esc(t.saved)}" data-failed="${esc(t.failed)}" data-retry="${esc(t.retry)}" data-unreachable="${esc(t.unreachable)}" `
      + `data-show="${esc(t.show)}" data-hide="${esc(t.hide)}" data-chars="${esc(t.chars)}"`
      + (o.seal ? ` data-seal="${o.seal}" data-nocrypto="${esc(t.noCrypto)}" data-sealfailed="${esc(t.sealFailed)}"` : "")
      + (o.seal && o.lanOnly ? ` data-lanonly="${esc(t.lanOnly)}"` : "") + `>`
      + `<label for="profile">${esc(t.profile)}</label><input id="profile" value="${esc(o.profile)}" pattern="[A-Za-z0-9_\\-]+" required autocomplete="off">`
      + `<div class="mut">${esc(t.profileHint)}</div>${inputs}${pageEntry}<p class="mut">${esc(t.leaveBlank)} ${esc(t.trimmed)} ${esc(t.never)}</p>`
      + `<button type="submit">${esc(t.save)}</button><p id="out" role="status"></p></form>`)
    + profiles + `<p><a href="/">${esc(t.back)}</a></p>`;
  return layout(lang, o.title, body, nonce, o.fields.length === 0 ? "" : o.seal ? `${sealScript()}\n${SCRIPT}` : SCRIPT);
}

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

function amountText(lang: Lang, a: ApprovalRow["amount"]): string {
  if (!a) return "";
  return `${Number(a.value).toLocaleString("en-US", { maximumFractionDigits: 20 })} ${a.currency}${a.estimated ? ` (${T[lang].estimated})` : ""}`;
}

const label = (lang: Lang, prefix: "s_" | "by_" | "k_", key: string): string =>
  (T[lang] as unknown as Record<string, string>)[`${prefix}${key}`] ?? key;

function resultText(lang: Lang, r: ApprovalRow): string {
  const parts: string[] = [];
  if (r.result) {
    if (r.result.cause) parts.push(r.result.cause);
    if (r.result.error) parts.push(r.result.error);
    if (r.result.audit_id) parts.push(`${T[lang].audit} ${r.result.audit_id}`);
  }
  if (r.note) parts.push(r.note);
  else if (r.decided?.note) parts.push(r.decided.note);
  return parts.join(" · ");
}

/** `full`: a session that may decide; a keys session sees the queue without decision buttons and is told how to decide. */
export function approvalsPage(lang: Lang, o: { pending: ApprovalRow[]; history: ApprovalRow[] }, nonce: string, full = true, hub = false): string {
  const t = T[lang];
  const buttons = full
    ? `<div class="row"><button type="button" data-decision="approve">${esc(t.approve)}</button>`
      + `<button type="button" class="no" data-decision="reject">${esc(t.reject)}</button></div>`
    : "";
  // A saved login's use on a site (browser.sign_in: ask) is no trade: its own words, and "always" for the site.
  const siteOf = (a: ApprovalRow): string | undefined => (a.tool === "browser_login" ? a.details?.find((d) => d.name === "site")?.value : undefined);
  const asks = (a: ApprovalRow): string => { const site = siteOf(a); return site === undefined ? a.summary : t.signInAsk.replace("{site}", site); };
  const signInButtons = full
    ? `<div class="row"><button type="button" data-decision="approve">${esc(t.signInOnce)}</button><button type="button" class="sec" data-decision="approve" data-always="1">${esc(t.signInAlways)}</button>`
      + `<button type="button" class="no" data-decision="reject">${esc(t.reject)}</button></div>`
    : "";
  const cards = o.pending.map((a) => {
    const amount = amountText(lang, a.amount), signIn = siteOf(a) !== undefined;
    return `<section class="card" id="${esc(a.id)}" data-approval="${esc(a.id)}"${signIn ? ` data-signin="1"` : ""}>`
      + `<p class="sum">${esc(asks(a))}</p>${signIn ? `<p class="hint">${esc(t.signInHint)}</p>` : ""}`
      + (a.possible_duplicate ? `<p><span class="dup">${esc(t.dup)}</span> <span class="mut">${esc(t.dupHint)}</span></p>` : "")
      + (amount ? `<p class="amt">${esc(amount)}</p>` : "")
      + (!signIn && a.details?.length ? `<p class="hint">${esc(t.alsoSent)}</p><dl class="kv">${a.details.map((x) => `<dt class="mono">${esc(x.name)}</dt><dd>${esc(x.value)}</dd>`).join("")}</dl>` : "")
      + `<p class="hint">${signIn ? "" : `${esc(label(lang, "k_", a.kind))} · ${esc(t.connector)} ${esc(a.connector)} · `}${esc(a.session.client || "-")} (${esc(a.session.route)}) · ${esc(t.created)} ${timeTag(a.created)} · <span class="mono">${esc(a.id)}</span></p>`
      + `<p>${esc(t.expiresIn)} <strong data-left="${esc(a.left_s ?? 0)}">${esc(Math.floor((a.left_s ?? 0) / 60))}:${esc(String((a.left_s ?? 0) % 60).padStart(2, "0"))}</strong> <span class="hint">(${timeTag(a.expires)})</span></p>`
      + (signIn ? signInButtons : buttons)
      + `<p class="st" role="status"></p></section>`;
  }).join("");
  const rows = o.history.map((a) => {
    const cls = a.status === "executed" ? " ok" : a.status === "failed" ? " bad" : a.status === "approved" ? " half" : "";
    const by = a.decided ? `${esc(label(lang, "by_", a.decided.by))}<div>${timeTag(a.decided.at)}</div>` : "";
    const result = resultText(lang, a), said = (name: string, v: string): string => (v === "" ? "" : ` data-l="${esc(name)}"`);
    return `<tr><td class="mut" data-l="${esc(t.created)}">${timeTag(a.created)}</td><td>${esc(asks(a))}<div class="hint">${esc(a.connector)} · <span class="mono">${esc(a.id)}</span></div></td>`
      + `<td><span class="badge${cls}">${esc(a.status === "executed" && siteOf(a) !== undefined ? t.signInAllowed : label(lang, "s_", a.status))}</span></td><td class="mut"${said(t.decidedBy, by)}>${by}</td><td class="mut"${said(t.result, result)}>${esc(result)}</td></tr>`;
  }).join("");
  const dict = {
    sending: t.sending, notdone: t.notDone, unreachable: t.unreachable, fresh: t.fresh, gone: t.gone, audit: t.audit,
    s_pending: t.s_pending, s_approved: t.s_approved, s_rejected: t.s_rejected, s_expired: t.s_expired, s_executed: t.s_executed, s_failed: t.s_failed, signin: t.signInAllowed,
  };
  // data-s_executed is dataset["s_executed"]: only "-x" changes case, "_" stays.
  const data = Object.entries(dict).map(([k, v]) => ` data-${k}="${esc(v)}"`).join("");
  const body = `<h1>${esc(t.approvals)}</h1>${nav(lang, "/approvals", o.pending.length, hub)}`
    + (full ? "" : `<p class="warn" role="alert">${esc(t.keysOnly)}</p>`)
    + `<button type="button" id="new" class="fresh" hidden></button>`
    + `<h2>${esc(t.waiting)} (${o.pending.length})</h2><div id="q"${data}>`
    + (o.pending.length ? `${o.pending.some((a) => siteOf(a) === undefined) ? `<p class="mut">${esc(t.approveNote)}</p>` : ""}${cards}` : `<p class="mut">${esc(t.noneWaiting)} <a href="/settings/trades">${esc(t.howAsked)}</a></p>`) + `</div>`
    + `<h2>${esc(t.history)}</h2>`
    + (o.history.length ? `<div class="wide"><table class="log"><tr><th>${esc(t.created)}</th><th>${esc(t.summary)}</th><th>${esc(t.status)}</th><th>${esc(t.decidedBy)}</th><th>${esc(t.result)}</th></tr>${rows}</table></div>`
      : `<p class="mut">${esc(t.none)}</p>`);
  return layout(lang, t.approvals, body, nonce, withSignOut(APPROVAL_SCRIPT, hub));
}

// ---- trade approval settings (design 6.6) ---------------------------------------------------------------------------

export interface TradeSettingsView {
  approval: "confirm" | "auto" | "deny"; order_limits: Record<string, number>; transfer_limits: Record<string, number>;
  daily_max: number; expiry_s: number; chat_approval: "any_session" | "local_only";
}

// Collects the form into the stored shape and posts it; the server validates (its message comes back as is). The one
// check made here is a currency listed twice, which a JSON object could not carry to the server.
const SETTINGS_SCRIPT = `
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

function limitTable(lang: Lang, name: "order_limits" | "transfer_limits", values: Record<string, number>): string {
  const t = T[lang];
  const title = name === "order_limits" ? t.orderLimits : t.transferLimits;
  const entries = Object.entries(values);
  const rows = (entries.length ? entries : [["", undefined] as const]).map(([cur, v]) => `<tr>`
    + `<td><input data-cur value="${esc(cur)}" autocomplete="off" spellcheck="false" maxlength="16" placeholder="USDT" aria-label="${esc(t.currency)}"></td>`
    + `<td><input data-val type="number" min="0" step="any" value="${v === undefined ? "" : esc(String(v))}" aria-label="${esc(t.maxPerRequest)}"></td>`
    + `<td><button type="button" class="sec" data-remove>${esc(t.remove)}</button></td></tr>`).join("");
  return `<table class="lim" data-limits="${name}" data-label="${esc(title)}"><thead><tr><th>${esc(t.currency)}</th><th>${esc(t.maxPerRequest)}</th><th></th></tr></thead>`
    + `<tbody>${rows}</tbody></table><button type="button" class="sec" data-add="${name}">${esc(t.addRow)}</button>`;
}

function chatOption(t: (typeof T)[Lang], v: TradeSettingsView["chat_approval"], cur: TradeSettingsView["chat_approval"]): string {
  return `<option value="${v}"${cur === v ? " selected" : ""}>${esc(v === "any_session" ? t.chat_any : t.chat_local)}</option>`;
}

/** `full`: a session that may save; a keys session sees the settings, cannot save and is told how to. */
export function tradeSettingsPage(
  lang: Lang, s: TradeSettingsView, nonce: string, o: { warning?: string; pending?: number; full?: boolean; hub?: boolean } = {},
): string {
  const t = T[lang];
  const { warning, pending = 0, full = true, hub = false } = o;
  const mode = (v: TradeSettingsView["approval"], title: string, desc: string) =>
    `<label class="opt"><input type="radio" name="approval" value="${v}"${s.approval === v ? " checked" : ""}>`
    + `<span><strong>${esc(title)}</strong><br><span class="mut">${esc(desc)}</span></span></label>`;
  const body = `<h1>${esc(t.tradeSettings)}</h1>${nav(lang, "/settings/trades", pending, hub)}`
    + (warning ? `<p class="warn" role="alert">${esc(warning)}</p>` : "")
    + (full ? "" : `<p class="warn" role="alert">${esc(t.keysOnly)}</p>`)
    + `<form id="ts" class="plain" data-saving="${esc(t.saving)}" data-saved="${esc(t.savedSettings)}" data-failed="${esc(t.failed)}" data-unreachable="${esc(t.unreachable)}"`
    + ` data-duplicate="${esc(t.duplicate)}" data-remove="${esc(t.remove)}" data-currency="${esc(t.currency)}" data-max="${esc(t.maxPerRequest)}">`
    + `<fieldset><legend>${esc(t.mode)}</legend>${mode("confirm", t.m_confirm, t.m_confirm_d)}${mode("auto", t.m_auto, t.m_auto_d)}${mode("deny", t.m_deny, t.m_deny_d)}</fieldset>`
    + `<h2>${esc(t.orderLimits)}</h2><p class="mut">${esc(t.limitsHint)}</p><div class="card">${limitTable(lang, "order_limits", s.order_limits)}</div>`
    + `<h2>${esc(t.transferLimits)}</h2><p class="mut">${esc(t.transferHint)}</p><div class="card">${limitTable(lang, "transfer_limits", s.transfer_limits)}</div>`
    + `<h2>${esc(lang === "ko" ? "그 밖" : "Other")}</h2><div class="card list">`
    + `<label class="line stack"><div>${esc(t.chatApproval)}<span class="hint">${esc(t.chatApprovalHint)}</span></div><select id="chat_approval">${chatOption(t, "any_session", s.chat_approval)}${chatOption(t, "local_only", s.chat_approval)}</select></label>`
    + `<label class="line"><div>${esc(t.dailyMax)}</div><input id="daily_max" type="number" min="0" step="1" value="${esc(String(s.daily_max))}"></label>`
    + `<label class="line"><div>${esc(t.expiry)}</div><input id="expiry_s" type="number" min="60" max="3600" step="1" value="${esc(String(s.expiry_s))}"></label></div>`
    + `<button type="submit"${full ? "" : " disabled"}>${esc(t.save)}</button><p id="out" role="status"></p></form>`;
  return layout(lang, t.tradeSettings, body, nonce, withSignOut(SETTINGS_SCRIPT, hub));
}

const LOCKS_SCRIPT = `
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

/** Lockable keys that nothing reads yet: a lock on them is stored but protects nothing. */
const NOT_ENFORCED = new Set<string>();

export interface LockRow { key: string; file: string; strict: string; locked: boolean }

/** What locking each setting does, in plain words. */
const LOCK_NAMES: Readonly<Record<string, Record<Lang, readonly [string, string]>>> = {
  "policy.writes": { ko: ["보내기·만들기·지우기 막기", "AI가 조회만 할 수 있습니다."], en: ["No sending, creating or deleting", "The AI can only read."] },
  "policy.extensions": { ko: ["AI가 추가한 연결은 확인한 뒤에만 쓰기", "새 커넥터와 플러그인은 내가 확인해야 켜집니다."], en: ["Use what the AI adds only after a look", "New connectors and plugins start once you confirm them."] },
  "policy.secret_scope": { ko: ["키를 새로운 곳에 쓸 때 묻기", "키를 처음으로 다른 커넥터나 새 주소에 쓰려면 내 허가가 필요합니다."], en: ["Ask before a key goes somewhere new", "Another connector or a new address needs your yes the first time."] },
  "policy.plugin_sandbox": { ko: ["플러그인은 제한된 환경에서만 돌리기", "플러그인이 이 컴퓨터의 다른 파일과 프로그램에 닿지 못하게 합니다."], en: ["Run plugins only in a restricted environment", "They cannot reach this computer's other files and programs."] },
  "policy.secret_set_tool": { ko: ["대화에 붙여 넣은 키를 AI가 저장하지 못하게 하기", "키는 키 화면에서만 넣습니다."], en: ["The AI cannot store a key pasted into a chat", "Keys are entered on the Keys page only."] },
  "filters.edit": { ko: ["필터 규칙은 필터 화면에서만 바꾸기", "대화로는 바꿀 수 없습니다."], en: ["Change the filter's rules on its page only", "A chat cannot change them."] },
  "files.save": { ko: ["정한 폴더에만 저장하기", "작업 폴더와 허용 화면에 적은 폴더 밖에는 저장하지 못합니다."], en: ["Save only into listed folders", "The work folder and the ones on the Allowed page."] },
  "network.private_addresses": { ko: ["집 안 네트워크 주소 막기", "공유기, NAS, 이 PC의 시험 서버를 읽지 못합니다."], en: ["No addresses of the home network", "Routers, a NAS and test servers on this PC cannot be read."] },
  "audit.reads": { ko: ["조회 기록을 자세히 남기기", "AI가 조회한 내용을 줄이지 않고 기록합니다."], en: ["Keep full records of reads", "What the AI read is recorded without shortening."] },
  "audit.writes": { ko: ["쓰기 기록을 자세히 남기기", "AI가 보낸 내용을 줄이지 않고 기록합니다."], en: ["Keep full records of writes", "What the AI sent is recorded without shortening."] },
};

/** The values of those settings in words, as the page says them. */
const LOCK_VALUES: Readonly<Record<string, readonly [string, string]>> = {
  allow: ["허용", "allowed"], deny: ["막음", "blocked"], confirm: ["확인한 뒤에만", "only after you confirm"], open: ["묻지 않음", "not asked"],
  on: ["켜짐", "on"], off: ["꺼짐", "off"], chat: ["대화로도 바꿈", "a chat may too"], any: ["대화로도 바꿈", "a chat may too"], owner: ["필터 화면에서만", "its page only"],
  anywhere: ["모든 폴더", "any folder"], listed: ["정한 폴더만", "listed folders only"], summary: ["줄여서", "shortened"], full: ["자세히", "in full"],
};

/** One line per setting: what the lock does, the setting with its value now and locked, strict value, lock toggle. A keys session sees it without working toggles. */
export function locksPage(lang: Lang, rows: LockRow[], nonce: string, o: { pending?: number; full?: boolean; hub?: boolean; vaultLocked?: string; /** browser.block_admin is off: browser control may open this page. */ blockAdmin?: boolean } = {}): string {
  const t = T[lang];
  const { pending = 0, full = true, hub = false, vaultLocked, blockAdmin = true } = o;
  const off = !full || vaultLocked !== undefined;
  const say = (v: string): string => LOCK_VALUES[v]?.[lang === "ko" ? 0 : 1] ?? v;
  const items = rows.map((r) => {
    const name = LOCK_NAMES[r.key]?.[lang] ?? [r.key, ""];
    return `<label class="line" data-key="${esc(r.key)}" data-locked="${r.locked}"><div><b>${esc(name[0])}</b>${name[1] ? `<span class="hint">${esc(name[1])}</span>` : ""}`
      + `<div class="key" title="${esc(r.key)}: ${esc(r.file)} / ${esc(r.strict)}">${esc(lang === "ko" ? `설정 값: ${say(r.file)} · 잠그면: ${say(r.strict)}` : `Set to: ${say(r.file)} · locked: ${say(r.strict)}`)}${NOT_ENFORCED.has(r.key) ? ` (${esc(t.lockNotEnforced)})` : ""}</div></div>`
      + `<input type="checkbox" data-lock="${esc(r.key)}" class="sw" aria-label="${esc(t.lockToggle)}: ${esc(r.key)}"${r.locked ? " checked" : ""}${off ? " disabled" : ""}></label>`;
  }).join("");
  const body = `<h1>${esc(t.locksTitle)}</h1>${nav(lang, "/locks", pending, hub)}<p class="sub">${esc(t.locksIntro)}</p>`
    + (blockAdmin ? "" : `<p class="mut">${esc(t.lockBlockAdminOff)} <a href="/allow">${esc(t.lockAllow)}</a></p>`)
    + (full ? "" : `<p class="warn" role="alert">${esc(t.lockKeysOnly)}</p>`)
    + (vaultLocked === undefined ? "" : `<p class="warn" role="alert">${esc(vaultLocked)}</p>`)
    + `<div id="lk" data-saving="${esc(t.saving)}" data-saved="${esc(t.lockSaved)}" data-failed="${esc(t.failed)}" data-unreachable="${esc(t.unreachable)}">`
    + `<div class="card list">${items}</div><p class="hint">${esc(t.lockWritesNote)}</p>`
    + `<p id="out" role="status"></p></div>`;
  return layout(lang, t.locksTitle, body, nonce, withSignOut(LOCKS_SCRIPT, hub));
}

// ---- remote and home server (hub mode, design 6.4) -------------------------------------------------------------------

/** What GET /api/remote returns and the Connections page shows: settings, connected apps, never a token or a hash. */
export interface RemoteView {
  /** The public base the hub runs with (absent: server.public_url not set) and the address to paste, base + /mcp. */
  public_url?: string; mcp_url?: string;
  secret_entry: "any" | "lan_only"; lan_hosts: string[];
  token_lifetimes: { access_s: number; refresh_days: number };
  /** server.oauth.extra_redirects; `usable` false for an entry the redirect rule ignores. */
  extra_redirects: Array<{ uri: string; usable: boolean }>;
  /** The token store; `reason` (a classified one) when it did not open. */
  store: { available: true } | { available: false; reason: string };
  /** `personal` marks a personal token (issued by hand, no OAuth sign-in) and `expires` when it stops working. */
  apps: Array<{ id: string; client: string; client_id: string; scope: string; created: string; last_used: string; personal?: true; expires?: string; limits?: { allow: string[]; deny?: string[]; per_minute?: number } }>;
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

// Copies the address (the Clipboard API exists on HTTPS and localhost only; elsewhere the address is selected for the
// user to copy) and posts disconnections as JSON, like every admin write. A disconnected row keeps its place.
const REMOTE_SCRIPT = `
const D = document.getElementById("r").dataset, addr = document.getElementById("addr"), copied = document.getElementById("copied");
const copy = document.getElementById("copy");
if (copy) copy.addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(addr.value); copied.className = "ok"; copied.textContent = D.copied; }
  catch (err) { addr.focus(); addr.select(); copied.className = "mut"; copied.textContent = D.copyfailed; }
});
async function revoke(body) {
  try {
    const r = await fetch("/api/remote/revoke", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    return r.ok ? { ok: true } : { ok: false, error: j.error || ("HTTP " + r.status) };
  } catch (err) { return { ok: false, error: D.unreachable }; }
}
for (const b of document.querySelectorAll("button[data-grant]")) b.addEventListener("click", async () => {
  const st = b.closest("tr").querySelector(".st");
  b.disabled = true; st.className = "st mut"; st.textContent = D.working;
  const r = await revoke({ grant: b.dataset.grant });
  if (r.ok) { st.className = "st ok"; st.textContent = D.disconnected; b.style.visibility = "hidden"; }
  else { st.className = "st bad"; st.textContent = D.failed + ": " + r.error; b.disabled = false; }
});
${LIMIT_SCRIPT}
for (const f of document.querySelectorAll("form[data-form], #newtoken")) f.dataset.was = JSON.stringify(limits(f));
for (const b of document.querySelectorAll("button[data-edit]")) b.addEventListener("click", () => {
  const f = document.querySelector('form[data-form="' + b.dataset.edit + '"]');
  if (f) { f.hidden = !f.hidden; if (!f.hidden) f.querySelector("input").focus(); }
});
for (const c of document.querySelectorAll("button[data-cancel]")) c.addEventListener("click", () => {
  const f = document.querySelector('form[data-form="' + c.dataset.cancel + '"]');
  if (f) f.hidden = true;
});
for (const f of document.querySelectorAll("form[data-form]")) f.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const st = f.closest("tr").querySelector(".st"), btn = f.querySelector("button[type=submit]");
  const body = { grant: f.dataset.form };
  // An app that signed in has no name or days to change here.
  if (f.elements.days) {
    const name = f.elements.name.value.trim(), days = f.elements.days.value.trim();
    if (name !== "" && name !== f.elements.name.dataset.was) body.name = name;
    if (days !== "") body.days = Number(days);
  }
  const lim = limits(f);
  if (JSON.stringify(lim) !== f.dataset.was) Object.assign(body, lim);
  if (Object.keys(body).length === 1) { f.hidden = true; return; }
  btn.disabled = true; st.className = "st mut"; st.textContent = D.working;
  try {
    const r = await fetch("/api/remote/token/edit", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (r.ok) location.reload();
    else { st.className = "st bad"; st.textContent = D.failed + ": " + (j.error || ("HTTP " + r.status)); btn.disabled = false; }
  } catch (err) { st.className = "st bad"; st.textContent = D.failed + ": " + D.unreachable; btn.disabled = false; }
});
const nt = document.getElementById("newtoken");
if (nt) nt.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const st = document.getElementById("ntst"), out = document.getElementById("ntout"), btn = nt.querySelector("button[type=submit]");
  const name = document.getElementById("ntname").value.trim(), days = Number(document.getElementById("ntdays").value);
  const body = { name, days, ...limits(nt) };
  btn.disabled = true; st.className = "st mut"; st.textContent = D.working; out.hidden = true;
  try {
    const r = await fetch("/api/remote/token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { st.className = "st bad"; st.textContent = D.failed + ": " + (j.error || ("HTTP " + r.status)); return; }
    document.getElementById("nttoken").value = j.token;
    st.className = "st ok"; st.textContent = D.issued.replace("{expires}", j.expires); out.hidden = false;
  } catch (err) { st.className = "st bad"; st.textContent = D.failed + ": " + D.unreachable; }
  finally { btn.disabled = false; }
});
const ntcopy = document.getElementById("ntcopy");
if (ntcopy) ntcopy.addEventListener("click", async () => {
  const f = document.getElementById("nttoken"), st = document.getElementById("ntcopied");
  try { await navigator.clipboard.writeText(f.value); st.className = "ok"; st.textContent = D.copied; }
  catch (err) { f.focus(); f.select(); st.className = "mut"; st.textContent = D.copyfailed; }
});
const all = document.getElementById("all");
if (all) all.addEventListener("click", async () => {
  if (!confirm(D.confirmall)) return;
  const st = document.getElementById("allst");
  all.disabled = true; st.className = "st mut"; st.textContent = D.working;
  const r = await revoke({ all: true });
  if (r.ok) location.reload();
  else { st.className = "st bad"; st.textContent = D.failed + ": " + r.error; all.disabled = false; }
});
`;

/** What a connection may use, in one line: its rule count and calls a minute, or "no scope". */
function scopeLine(t: (typeof T)[Lang], l: RemoteView["apps"][number]["limits"]): string {
  if (!l) return t.scopeAll;
  return single((l.deny === undefined ? t.scopeSome.replace("{n}", String(l.allow.length)) : l.deny.length > 0 ? t.denySome.replace("{n}", String(l.deny.length)) : t.scopeRateOnly) + (l.per_minute !== undefined ? ` · ${t.scopeRate.replace("{n}", String(l.per_minute))}` : ""));
}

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

/** The edit form of a connection, hidden until its Edit button: what it may use, and a personal token's name and days. */
function editForm(lang: Lang, a: RemoteView["apps"][number]): string {
  const id = esc(a.id), t = T[lang];
  const name = a.client.replace(/ \(personal\)$/, "");
  return `<form class="ef" data-form="${id}" hidden>`
    + (!a.personal ? "" : `<label for="en_${id}">${esc(t.editName)}</label><input id="en_${id}" name="name" maxlength="60" value="${esc(name)}" data-was="${esc(name)}">`
    + `<label for="ed_${id}">${esc(t.editDays)}</label><input id="ed_${id}" name="days" type="number" min="1" max="3650">`)
    + limitFields(lang, id, a.limits)
    + `<div class="row"><button type="submit">${esc(t.editSave)}</button> <button type="button" class="sec" data-cancel="${id}">${esc(t.editCancel)}</button></div></form>`;
}

/** An app's name without the address or the made-up id the store adds to tell two apart ("Claude (https://...)"). */
export function appName(client: string): { name: string; id?: string } {
  const m = /^(.+?) \((https?:\/\/[^)]*|personal|[\w-]{16,})\)$/.exec(client);
  return m ? { name: m[1]!, id: m[2]! } : { name: client };
}

export function remotePage(lang: Lang, v: RemoteView, pcs: NodesView, nonce: string, pending = 0): string {
  const t = T[lang];
  const example = `server:\n  public_url: https://${BRAND.cli}.example.com`;
  const cmd = (c: string): string => `<pre><code>${esc(`${c} ${v.mcp_url}`)}</code></pre>`;
  const address = v.mcp_url === undefined
    ? `<p class="warn" role="alert">${esc(t.noPublicUrl)}</p><p>${esc(t.howPublicUrl)}</p><pre><code>${esc(example)}</code></pre>`
    : `<div class="card"><label for="addr">${esc(t.paste)}</label><div class="sec"><input id="addr" readonly value="${esc(v.mcp_url)}" spellcheck="false">`
      + `<button type="button" class="eye" id="copy">${esc(t.copy)}</button></div><p id="copied" role="status"></p>`
      + `<p class="mut">${esc(t.pasteHint)}</p><ul class="det"><li>${esc(t.howHere)}</li><li>${esc(t.howWeb)}</li><li>${esc(t.howCode)}${cmd(`claude mcp add --transport http ${BRAND.cli}`)}</li>`
      + `<li>${esc(t.howCodex)}${cmd(`codex mcp add ${BRAND.cli} --url`)}</li><li>${esc(t.howToken)}</li></ul></div>`;
  const down = [...new Set([v.store, pcs.store].flatMap((x) => (x.available ? [] : [x.reason])))];
  const store = down.map((why) => `<p class="warn" role="alert">${esc(t.storeDown.replace("{why}", why))}</p>`).join("");
  const restart = v.restart_to_apply?.length
    ? `<p class="warn" role="alert">${esc(t.restartToApply.replace("{keys}", v.restart_to_apply.join(", ")))}</p>` : "";
  const apps = v.apps.length === 0 ? `<p class="mut">${esc(t.noApps)}</p>`
    : `<table class="apps">`
      + v.apps.map((a) => { const n = appName(a.client); return `<tr><td><div class="who">${avatar(n.name)}<div><strong${n.id ? ` title="${esc(n.id)}"` : ""}>${esc(n.name)}</strong><div class="meta">`
        + (n.id && !n.id.startsWith("http") && v.apps.filter((x) => appName(x.client).name === n.name).length > 1 ? `<span class="mono">${esc(n.id.slice(0, 8))}</span>` : "")
        + `<span>${esc(t.lastUsed)} ${timeTag(a.last_used)}</span><span>${esc(t.connectedAt)} ${timeTag(a.created, true)}</span>`
        + (a.personal ? `<span>${esc(t.personalToken)}</span><span>${esc(t.expiresAt)} ${a.expires ? timeTag(a.expires, true) : ""}</span>` : "") + `<span>${esc(scopeLine(t, a.limits))}</span></div>`
        + (a.limits && (a.limits.deny ?? a.limits.allow).length > 0 ? `<details><summary>${esc(t.scopeRules)}</summary><pre><code>${esc((a.limits.deny ?? a.limits.allow).join("\n"))}</code></pre></details>` : "")
        + editForm(lang, a)
        + `<div class="st" role="status"></div></div></div></td>`
        + `<td><div class="acts"><button type="button" class="sec" data-edit="${esc(a.id)}">${esc(t.edit)}</button> `
        + `<button type="button" class="sec" data-grant="${esc(a.id)}">${esc(t.disconnect)}</button></div></td></tr>`; }).join("")
      + `</table><p class="mut">${esc(t.disconnectHint)}</p><p class="st" id="allst" role="status"></p>`;
  const redirects = `<p class="mut">${esc(t.redirectsBuiltIn)}</p>` + (v.extra_redirects.length === 0 ? "" : `<ul class="det">${v.extra_redirects
    .map((r) => `<li><code>${esc(r.uri)}</code>${r.usable ? "" : ` <span class="bad">${esc(t.redirectUnusable)}</span>`}</li>`).join("")}</ul>`);
  const lan = v.lan_hosts.length === 0 ? `<span class="mut">${esc(t.none)}</span>` : v.lan_hosts.map((h) => `<code>${esc(h)}</code>`).join(" ");
  const dict = {
    copied: t.copied, copyfailed: t.copyFailed, working: t.sending, disconnected: t.disconnected, failed: t.notDone,
    unreachable: t.unreachable, confirmall: t.confirmAll, issued: t.tokenIssued, editname: t.editName, editdays: t.editDays, confirm: t.nodeConfirm, expires: t.codeExpires,
  };
  const issue = !v.store.available ? "" : `<h2>${esc(t.personalTitle)}</h2>`
    + `<p class="mut">${esc(t.personalIntro)}</p><p class="mut">${esc(t.howEach)}</p>`
    + `<form id="newtoken"><label for="ntname">${esc(t.personalName)}</label><input id="ntname" maxlength="60" required placeholder="Pickle">`
    + `<label for="ntdays">${esc(t.personalDays)}</label><input id="ntdays" type="number" min="1" max="3650" value="365" required>`
    + limitFields(lang, "new")
    + `<div class="row"><button type="submit">${esc(t.personalIssue)}</button></div></form><p class="st" id="ntst" role="status"></p>`
    + `<div id="ntout" hidden><label for="nttoken">${esc(t.personalOnce)}</label><div class="sec"><input id="nttoken" readonly spellcheck="false">`
    + `<button type="button" class="eye" id="ntcopy">${esc(t.copy)}</button></div><p id="ntcopied" role="status"></p>`
    + `<p class="mut">${esc(t.personalUse)}</p>${v.mcp_url === undefined ? "" : `<pre><code>${esc(`POST ${v.mcp_url}\nAuthorization: Bearer <token>`)}</code></pre>`}</div>`;
  const data = Object.entries(dict).map(([k, x]) => ` data-${k}="${esc(x)}"`).join("");
  const connect = `<h2>${esc(t.connectNew)}</h2>${address}`;
  const body = `<h1>${esc(t.remote)}</h1>${nav(lang, "/remote", pending, true)}<div id="r"${data}>`
    // Without a public address no app can connect at all: that is said first.
    + `<p class="sub">${esc(t.remoteIntro)}</p>${store}${restart}${v.mcp_url === undefined ? connect : ""}`
    + `<div class="bar2"><h2>${esc(t.apps)}</h2>${v.apps.length > 0 ? `<button type="button" class="no" id="all">${esc(t.disconnectAll)}</button>` : ""}</div>${apps}`
    + nodesSection(t, pcs) + (v.mcp_url === undefined ? "" : connect) + issue
    + `<details class="more"><summary>${esc(lang === "ko" ? "자세한 설정 보기" : "More settings")}</summary><div>`
    + (v.public_url === undefined ? "" : `<h2>${esc(t.publicUrl)}</h2><p><code>${esc(v.public_url)}</code></p>`)
    + `<h2>${esc(t.lifetimes)}</h2><p>${esc(t.accessLife.replace("{n}", String(v.token_lifetimes.access_s)))}<br>`
    + `${esc(t.refreshLife.replace("{n}", String(v.token_lifetimes.refresh_days)))}</p>`
    + `<h2>${esc(t.redirects)}</h2>${redirects}`
    + `<h2>${esc(t.secretEntry)}</h2><p><code>${esc(v.secret_entry)}</code>: ${esc(v.secret_entry === "lan_only" ? t.se_lan_only : t.se_any)}</p>`
    + `<p>${esc(t.lanHosts)}: ${lan}</p><p class="mut">${esc(t.readOnly)}</p></div></details></div>`;
  return layout(lang, t.remote, body, nonce, withSignOut(REMOTE_SCRIPT + NODES_SCRIPT, true));
}

// ---- attached PCs (hub mode, design 6.5) ------------------------------------------------------------------------------

/** What GET /api/nodes returns and the Connections page shows of the PCs: no token and no hash. */
export interface NodesView {
  /** The node store; `reason` (a classified one) when it did not open. */
  store: { available: true } | { available: false; reason: string };
  nodes: Array<{ id: string; name: string; version: string; paired: string; last_signal?: string; connected: boolean }>;
}

// Creates a pairing code (shown once, in the page, and not kept) and posts disconnections as JSON, like every admin write.
// Part of the Connections page's script: D is its data (REMOTE_SCRIPT).
const NODES_SCRIPT = `
async function post(path, body) {
  try {
    const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    return r.ok ? { ok: true, data: j } : { ok: false, error: j.error || ("HTTP " + r.status) };
  } catch (err) { return { ok: false, error: D.unreachable }; }
}
const make = document.getElementById("make");
if (make) make.addEventListener("click", async () => {
  const st = document.getElementById("codest"), box = document.getElementById("code");
  make.disabled = true; st.className = "st mut"; st.textContent = D.working;
  const r = await post("/api/nodes/pair-code", {});
  make.disabled = false;
  if (!r.ok) { st.className = "st bad"; st.textContent = D.failed + ": " + r.error; return; }
  st.textContent = "";
  box.hidden = false;
  document.getElementById("codevalue").textContent = r.data.code;
  document.getElementById("codeexp").textContent = D.expires.replace("{n}", String(Math.round(r.data.expires_in_s / 60)));
});
for (const b of document.querySelectorAll("button[data-node]")) b.addEventListener("click", async () => {
  if (!confirm(D.confirm)) return;
  const st = b.closest("tr").querySelector(".st");
  b.disabled = true; st.className = "st mut"; st.textContent = D.working;
  const r = await post("/api/nodes/revoke", { id: b.dataset.node });
  if (r.ok) { st.className = "st ok"; st.textContent = D.disconnected; b.style.visibility = "hidden"; }
  else { st.className = "st bad"; st.textContent = D.failed + ": " + r.error; b.disabled = false; }
});
`;

/** The PCs on the Connections page, with the pairing code to attach another. */
function nodesSection(t: (typeof T)[Lang], v: NodesView): string {
  const list = v.nodes.length === 0 ? `<p class="mut">${esc(t.noNodes)}</p>`
    : `<table class="apps">` + v.nodes.map((n) => `<tr><td><div class="who">${avatar(n.name)}<div><strong>${esc(n.name)}</strong><div class="meta"><span class="dot${n.connected ? " ok" : ""}">${esc(n.connected ? t.nodeOn : t.nodeOff)}</span>`
      + `<span>${esc(t.nodeVersion)} ${esc(n.version)}</span><span>${esc(t.nodeSignal)} ${n.last_signal ? timeTag(n.last_signal) : esc(t.nodeNever)}</span><span>${esc(t.nodePaired)} ${timeTag(n.paired, true)}</span></div>`
      + `<div class="st" role="status"></div></div></div></td><td><div class="acts"><button type="button" class="sec" data-node="${esc(n.id)}">${esc(t.disconnect)}</button></div></td></tr>`).join("")
      + `</table><p class="mut">${esc(t.nodeHint)}</p>`;
  return `<h2 id="pcs">${esc(t.nodes)}</h2><p class="mut">${esc(t.nodesIntro)}</p>${list}`
    + `<div class="row"><button type="button" class="sec" id="make"${v.store.available ? "" : " disabled"}>${esc(t.makeCode)}</button></div><p class="st" id="codest" role="status"></p>`
    + `<div id="code" class="card" hidden><p>${esc(t.codeShown)}: <strong><code id="codevalue"></code></strong></p><p class="mut" id="codeexp"></p><p class="mut">${esc(t.codeHow)}</p></div>`;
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
const EXTENSION_SCRIPT = `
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
for (const b of document.querySelectorAll("button[data-act]")) b.addEventListener("click", () => {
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

/** `control`: the Browser control section (src/admin/browser-control.ts) and its script, shown under the extension. */
export function extensionPage(lang: Lang, v: ExtensionPageView, nonce: string, o: { pending?: number; full?: boolean; hub?: boolean; control?: { html: string; script: string } } = {}): string {
  const t = T[lang];
  const { pending = 0, full = true } = o;
  const off = full ? "" : " disabled";
  const name = (b: string): string => ({ chrome: "Chrome", edge: "Edge", chromium: "Chromium" } as Record<string, string>)[b] ?? b;
  const waiting = v.pending.length === 0 ? "" : `<h2>${esc(t.extPending)}</h2><p class="mut">${esc(t.extPendingHint)}</p>`
    + v.pending.map((p) => `<div class="card" data-row data-key="${esc(p.key)}"><p class="sum">${esc(name(p.browser))} ${esc(p.version)}</p>`
      + `<p class="mut">${esc(t.extAsked)} ${timeTag(p.at)}</p><div class="row"><button type="button" data-act="accept"${off}>${esc(t.accept)}</button>`
      + `<button type="button" class="no" data-act="reject"${off}>${esc(t.reject)}</button></div><p class="st" role="status"></p></div>`).join("");
  const paired = v.pairings.length === 0 ? `<p class="mut">${esc(t.extNone)}</p>`
    : v.pairings.map((p) => `<div class="card" data-row data-id="${esc(p.id)}"><p class="sum">${esc(p.name)}${p.pinned ? ` <span class="ok">(${esc(t.extDefault)})</span>` : ""}`
      + ` <span class="${p.connected ? "ok" : "mut"}">${p.connected ? esc(t.extOn) : `${esc(t.extSeen)} ${timeTag(p.last_seen)}`}</span></p>`
      + `<p class="mut">${esc(name(p.browser))} ${esc(p.version)}</p>`
      + `<label for="pf-${esc(p.id)}">${esc(t.extProfile)}</label><div class="sec"><input id="pf-${esc(p.id)}" name="profile" value="${esc(p.profile ?? "")}" placeholder="${esc(t.extProfileUnknown)}" spellcheck="false"${off}>`
      + `<button type="button" class="eye" data-act="profile"${off}>${esc(t.save)}</button></div><p class="mut">${esc(t.extProfileHint)}</p>`
      + `<div class="row"><button type="button" class="sec" data-act="${p.pinned ? "unpin" : "pin"}"${off}>${esc(p.pinned ? t.extUnpin : t.extPin)}</button>`
      + `<button type="button" class="no" data-act="remove"${off}>${esc(t.extRemove)}</button></div><p class="st" role="status"></p></div>`).join("");
  const fold = (title: string, inner: string): string => `<details class="more"><summary>${esc(title)}</summary><div>${inner}</div></details>`;
  const sig = JSON.stringify([v.pending.map((p) => p.key), v.pairings.map((p) => [p.id, p.connected])]);
  const dict = { working: t.sending, failed: t.notDone, unreachable: t.unreachable, confirmremove: t.extRemoveConfirm, sig };
  const data = Object.entries(dict).map(([k, x]) => ` data-${k}="${esc(x)}"`).join("");
  const body = `<h1>${esc(t.extTitle)}</h1>${nav(lang, "/browser", pending, o.hub === true)}<div id="x"${data}>`
    + `<p class="sub">${esc(t.extIntro)}</p>`
    + (full ? "" : `<p class="warn" role="alert">${esc(t.extKeysOnly)}</p>`)
    + (v.outcome === undefined ? "" : `<p class="warn" role="alert">${esc(t.extOutcome)}: ${esc(v.outcome)}</p>`)
    + waiting
    + `<h2>${esc(t.extPaired)}</h2>${paired}`
    + `<h2>${esc(t.extInstall)}</h2><div class="card"><p>${esc(t.extInstallCmd)}</p><pre><code>${esc(`${BRAND.cli} browser extension install`)}</code></pre></div>`
    + `<div class="folds">` + fold(lang === "ko" ? "직접 설치하기" : "Install it by hand", `<p>${esc(v.guide.profile)}</p><ol>${v.guide.steps.map((x) => `<li>${esc(x)}</li>`).join("")}</ol>`)
    + (v.guide.update !== undefined ? fold(lang === "ko" ? "업데이트한 뒤" : "After an update", `<p>${esc(v.guide.update)}</p>`) : "")
    + fold(lang === "ko" ? "확장이 할 수 있는 일" : "What the extension may do", `<p>${esc(t.extPerms)}</p><ul class="det">${v.guide.permissions.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>${v.guide.fileAccess !== undefined ? `<p class="mut">${esc(v.guide.fileAccess)}</p>` : ""}`)
    + fold(lang === "ko" ? "폴더와 포트" : "Folder and port", `<p class="mut">${esc(t.extFolder)}: <code>${esc(v.dir)}</code>${v.installed_build ? ` (${esc(t.extBuild)} ${esc(v.installed_build)})` : ""} · ${esc(t.extPort)}: ${esc(String(v.port))}</p>`) + `</div>`
    + `</div>` + (o.control?.html ?? "");
  return layout(lang, t.extTitle, body, nonce, withSignOut(EXTENSION_SCRIPT + (o.control?.script ?? ""), o.hub === true));
}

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
const BACKUP_SCRIPT = `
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

export function backupPage(lang: Lang, nonce: string, o: { pending?: number; hub?: boolean; full?: boolean; onHub?: boolean; vaultLocked?: string }): string {
  const t = T[lang];
  const { pending = 0, hub = false, full = true } = o;
  const head = `<h1>${esc(t.backupTitle)}</h1>${nav(lang, "/backup", pending, hub)}<p class="sub">${esc(t.backupIntro)}</p>`;
  const stop = o.onHub ? t.backupOnHub : !full ? t.lockKeysOnly : o.vaultLocked;
  if (stop !== undefined) return layout(lang, t.backupTitle, `${head}<p class="warn" role="alert">${esc(stop)}</p>`, nonce, withSignOut("", hub));
  const body = `${head}<div id="bk" data-seal="${hub ? "1" : "0"}" data-short="${esc(t.backupShort)}" data-differ="${esc(t.backupDiffer)}" data-made="${esc(t.backupMade)}" data-done="${esc(t.backupDone)}" data-nofile="${esc(t.backupNoFile)}">`
    + `<h2>${esc(t.backupMake)}</h2><form id="mk"><label>${esc(t.backupPass)}<input id="p1" type="password" autocomplete="new-password" minlength="12" required></label>`
    + `<label>${esc(t.backupPass2)}<input id="p2" type="password" autocomplete="new-password" minlength="12" required></label><button type="submit">${esc(t.backupGo)}</button><p id="mks" class="st" role="status"></p></form>`
    + `<h2>${esc(t.backupRestore)}</h2><form id="rs"><label>${esc(t.backupFile)}<input id="rf" type="file" accept=".json,application/json"></label>`
    + `<label>${esc(t.backupPass)}<input id="rp" type="password" autocomplete="off" required></label>`
    + `<label class="opt"><input id="rr" type="checkbox"> ${esc(t.backupReplace)}</label><button type="submit">${esc(t.backupRestoreGo)}</button><p id="rss" class="st" role="status"></p></form></div>`;
  return layout(lang, t.backupTitle, body, nonce, withSignOut(`${hub ? `${sealScript()}\n` : ""}${BACKUP_SCRIPT}`, hub));
}
