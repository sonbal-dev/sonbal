import { expect, it } from "vitest";
import { grade } from "../../connectors/openmeteo/index.js";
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
