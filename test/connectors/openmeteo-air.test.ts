import { expect, it } from "vitest";
import { grade, stationAir } from "../../connectors/openmeteo/index.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

it("Korea's grades of fine dust, at their edges", () => {
  const pm10 = [30, 80, 150], pm25 = [15, 35, 75];
  expect([30, 30.4, 31, 43.1, 80, 81, 150, 151].map((v) => grade(v, pm10)!.split(" (")[0])).toEqual(["좋음", "좋음", "보통", "보통", "보통", "나쁨", "나쁨", "매우 나쁨"]);
  expect([15, 16, 37.7, 76].map((v) => grade(v, pm25)!.split(" (")[0])).toEqual(["좋음", "보통", "나쁨", "매우 나쁨"]);
  expect(grade(null, pm10)).toBeUndefined();
});

it("tomorrow's air is a whole day with its average, grade and worst hour; the next 24 hours stay as they were", async () => {
  const time = ["2026-12-26", "2026-12-27"].flatMap((d) => Array.from({ length: 24 }, (_, h) => `${d}T${String(h).padStart(2, "0")}:00`)), pm10 = time.map((t) => (t === "2026-12-27T21:00" ? 180 : t < "2026-12-27" ? 10 : 40)), pm2_5 = pm10.map((v) => v / 2);
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: () => ({ status: 200, json: { timezone: "Asia/Seoul", current: { time: "2026-12-26T03:15", pm10: 9, pm2_5: 5 }, hourly: { time, pm10, pm2_5 } } }) });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const env: any = await core.registry.get("openmeteo")!.module.tools!.air!.handler({ latitude: 37.57, longitude: 126.98 }, core.pipeline.context("openmeteo", undefined, GET));
  expect(env.data.next_24_hours).toHaveLength(24);
  expect(env.data.next_24_hours[0].time).toBe("2026-12-26T03:00");
  expect(env.data.days).toMatchObject([{ date: "2026-12-26", weekday: "토 (Sat)", hours: 21, pm10_avg: 10, pm10_grade: "좋음 (good)" }, { date: "2026-12-27", hours: 24, pm10_avg: 45.8, pm10_grade: "보통 (moderate)", pm10_max: 180, pm10_max_at: "21:00", pm2_5_max: 90 }]);
});

const li = (key: string, v: string): string => `<li><span class="lbl">미세먼지<small>(${key})</small></span> <strong class="air-level val"><span class="air-lvv-wrap air-lvv-1"><span class="air-lvv">${v}</span><small class="unit">㎍/m³</small></span></strong></li>`;
const PAGE = `<ul>${li("PM2.5", "9")}${li("PM10", "27")}</ul><p class="right">옥천동측정소(도시대기) 01.01.(금) 06:00 기준</p>`;

it("in Korea the nearest station's measurement comes first, found through the lists of the weather office", async () => {
  const zone = (code: string, lat: number, lon: number) => ({ code, name: code, lat: String(lat), lon: String(lon) });
  const zones: Record<string, unknown[]> = {
    // The point is nearer to the middle of the neighbouring province than to that of its own.
    WIDE: [zone("5100000000", 37.88, 127.73), zone("4700000000", 37.2, 128.9), zone("1100000000", 37.57, 126.98), zone("5000000000", 33.49, 126.5)],
    "5100000000": [zone("5115000000", 37.75, 128.88), zone("5117000000", 37.52, 129.11)], "4700000000": [zone("4792000000", 36.89, 128.73)], "1100000000": [zone("1114000000", 37.56, 126.99)],
    "5115000000": [zone("5115061500", 37.744, 128.906), zone("5115055000", 37.752, 128.876)], "5117000000": [zone("5117051000", 37.52, 129.11)],
  };
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: (req) => {
    const q = req.url.searchParams;
    if (req.url.pathname === "/w/rest/zone/dong.do") return { status: 200, json: zones[q.get("cityCode") ?? q.get("wideCode") ?? "WIDE"] ?? [] };
    if (req.url.pathname.startsWith("/w/wnuri-fct2021/")) return { status: 200, text: PAGE, headers: { "content-type": "text/html;charset=UTF-8" } };
    return { status: 200, json: { timezone: "Asia/Seoul", current: { time: "2027-01-01T07:15", pm10: 60, pm2_5: 50 }, hourly: { time: ["2027-01-01T07:00"], pm10: [60], pm2_5: [50] } } };
  } });
  const air = async (at: Record<string, number>): Promise<any> => core.registry.get("openmeteo")!.module.tools!.air!.handler(at, core.pipeline.context("openmeteo", undefined, GET)); // eslint-disable-line @typescript-eslint/no-explicit-any
  const env = await air({ latitude: 37.752, longitude: 128.875 });
  expect(env.data.station).toEqual({ station: "옥천동측정소", kind: "도시대기", measured_at: "2027-01-01T06:00", pm10: 27, pm10_grade: "좋음 (good)", pm2_5: 9, pm2_5_grade: "좋음 (good)" });
  expect(core.requests.find((r) => r.url.pathname.includes("current-weather"))!.url.searchParams.get("code")).toBe("5115055000");
  expect((await air({ latitude: 37.752, longitude: 128.875 })).data.station.hours_old).toBeUndefined();
  expect(env.data.model_now.pm2_5_grade).toBe("나쁨 (bad)");
  expect(env.note).toContain("dustForecast");
  const abroad = await air({ latitude: 35.68, longitude: 139.69 });
  expect(Object.keys(abroad.data)[0]).toBe("now");
  expect(abroad.note).not.toContain("dustForecast");
});

it("a reading of December seen in January is last year's; a page without values gives nothing", () => {
  expect(stationAir(PAGE.replace("01.01.(금)", "12.31.(목)"), "2027-01-01T00:20")!.measured_at).toBe("2026-12-31T06:00");
  expect(stationAir(PAGE.replaceAll(/>(?:9|27)</g, ">-<"), "2027-01-01T00:20")).toBeUndefined();
});
