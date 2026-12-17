// Shared test values. Later tasks add their own constants here.

/** The fred connector of design section 7.2, verbatim. */
export const FRED_EXAMPLE = `sonbal: 1
id: fred
kind: http
title: FRED (St. Louis Fed)
category: macro                 # 같은 category끼리 서로의 대체 출처가 된다
docs: https://fred.stlouisfed.org/docs/api/fred/
notes: Paths like /fred/series/observations?series_id=DGS10. Missing observations are ".".

hosts:
  default: https://api.stlouisfed.org
# routes:                        # 경로 앞부분으로 주소를 고를 때 (Binance, DefiLlama)
#   - { prefix: /pools, host: yields }

credentials:                    # 금고에 저장할 필드. 관리 화면의 입력란이 된다
  api_key: { label: API key, required: true, help: "https://fred.stlouisfed.org/docs/api/api_key.html" }

auth:                           # 키를 어디에 넣는지
  - { in: query, name: api_key, value: "{{secret.api_key}}" }

defaults:
  params: { file_type: json }
headers_allowed: []             # 호출자가 덧붙일 수 있는 헤더
cache: { ttl: 600 }             # 조회 결과 보관(초)
limits:
  enforce: "110/min"            # 코어가 지키는 한도. "10/s, 50/h, 1000/d"처럼 여러 구간 가능
  documented: "120 requests/minute; repeated violations lead to a temporary block (checked 2026-11-17)"
errors:                         # HTTP 200으로 오는 오류
  - { when: { exists: error_code }, message: "FRED {{error_code}}: {{error_message}}" }
health: { path: /fred/series, params: { series_id: DGS10 } }

tools:                          # 전용 도구 (선택)
  - name: series                # 노출 이름은 fred_series
    description: Observations of one FRED series.
    input:
      series_id: { type: string, required: true }
      start: { type: string, description: "YYYY-MM-DD" }
      end: { type: string, description: "YYYY-MM-DD" }
    request:
      path: /fred/series/observations
      params: { series_id: "{{series_id}}", observation_start: "{{start}}", observation_end: "{{end}}" }
    result: { rows: observations, fields: [date, value] }
`;

/** A small http connector with a profile-aware token, a cache, a read tool and a write tool. Shared by several test files. */
export const ECHO = `sonbal: 1
id: echo
kind: http
title: Echo
category: demo
hosts:
  default: https://echo.test
credentials:
  token: { label: Token, required: true, profiles: true }
auth:
  - { in: header, name: authorization, value: "Bearer {{secret.token}}" }
cache: { ttl: 60 }
tools:
  - name: ping
    description: Ping the echo service.
    request: { path: /v1/ping }
  - name: post
    description: Post to the echo service.
    effect: write
    request: { method: POST, path: /v1/post }
`;

/** A keyless http connector in the same category as ECHO, so it shows up as ECHO's alternative. */
export const ECHO2 = `sonbal: 1
id: echo2
kind: http
title: Echo 2
category: demo
hosts:
  default: https://echo2.test
`;

/** A money host with no keys: GET is read, any other method is a trade. */
export const BROKER = `sonbal: 1
id: broker
kind: http
title: Broker
hosts:
  default: https://broker.test
money: true
`;

/** Fake credentials for built-in connector tests (not real; shaped like the real ones). */
export const FAKE = {
  BINANCE_API_KEY: "fakeBinanceKey1234567890abcdef",
  BINANCE_API_SECRET: "fakeBinanceSecret0987654321zyxw",
  KIS_APP_KEY: "PSfakeKisAppKey123456789012345678",
  KIS_APP_SECRET: "fakeKisAppSecret+/=abcdefghijklmnopqrstuvwxyz0123456789",
  KIS_ACCOUNT_STOCK: "12345678-01",
} as const satisfies Record<"BINANCE_API_KEY" | "BINANCE_API_SECRET" | "KIS_APP_KEY" | "KIS_APP_SECRET" | "KIS_ACCOUNT_STOCK", string>;

/** Vault ids for the fake binance keys, in the form testCore's `secrets` takes. */
export const FAKE_BINANCE: Record<string, string> = {
  "binance.default.api_key": FAKE.BINANCE_API_KEY,
  "binance.default.api_secret": FAKE.BINANCE_API_SECRET,
};

/** Vault ids for the fake KIS keys and account, in the form testCore's `secrets` takes. */
export const FAKE_KIS: Record<string, string> = {
  "kis.default.app_key": FAKE.KIS_APP_KEY,
  "kis.default.app_secret": FAKE.KIS_APP_SECRET,
  "kis.stock.account_no": FAKE.KIS_ACCOUNT_STOCK,
};

/** The token fakeFetch issues for /oauth2/tokenP. */
export { TOKEN } from "./fake-fetch.js";
