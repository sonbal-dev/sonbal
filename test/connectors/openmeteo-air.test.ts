import { expect, it } from "vitest";
import { grade } from "../../connectors/openmeteo/index.js";

it("Korea's grades of fine dust, at their edges", () => {
  const pm10 = [30, 80, 150], pm25 = [15, 35, 75];
  expect([30, 30.4, 31, 43.1, 80, 81, 150, 151].map((v) => grade(v, pm10)!.split(" (")[0])).toEqual(["좋음", "좋음", "보통", "보통", "보통", "나쁨", "나쁨", "매우 나쁨"]);
  expect([15, 16, 37.7, 76].map((v) => grade(v, pm25)!.split(" (")[0])).toEqual(["좋음", "보통", "나쁨", "매우 나쁨"]);
  expect(grade(null, pm10)).toBeUndefined();
});
