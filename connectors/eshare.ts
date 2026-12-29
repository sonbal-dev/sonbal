// 공유누리 takes codes only, and a word in their place is not refused: it answers "정상" with 0 rows.
import type { ConnectorModule } from "../src/connectors/api.js";
import { bad } from "../src/connectors/helpers.js";
import { regionsNamed } from "./datagokr-regions.js";

const KINDS: Record<string, string> = { "문화·숙박": "010000", 회의실: "010100", "강의실·강당": "010200", 체육시설: "010500", 주차장: "010700", 물품: "020000", "연구·실험장비": "030000", "교육·강좌": "040000" };
const kindOf = (said: string): string | undefined => {
  const word = said.replace(/[\s·,/]/g, "");
  return /^\d{6}$/.test(word) ? word : Object.entries(KINDS).find(([k]) => k.split("·").some((p) => p === word) || k.replace("·", "") === word)?.[1];
};

export const eshare: ConnectorModule = {
  around: {
    resources: async (run, args) => {
      const said = (k: string): string => String(args[k] ?? "").trim(), out = { ...args };
      const no = (text: string) => bad(`${text}; nothing was asked.`);
      if (said("kind") !== "") {
        const kind = kindOf(said("kind"));
        if (kind === undefined) return no(`kind "${said("kind")}" is not one of ${Object.keys(KINDS).join(", ")} (or their 6-digit codes)`);
        out.kind = kind;
      }
      const words = [said("sido"), said("sigungu")].filter((x) => x !== "" && !/^\d+$/.test(x));
      if (words.length > 0) {
        const codes = regionsNamed(words.join(" ")).map((r) => r.code), at = (n: number): string[] => [...new Set(codes.map((c) => c.slice(0, n)))];
        if (codes.length === 0 || at(2).length > 1) return no(codes.length === 0 ? `no region is named "${words.join(" ")}"` : `"${words.join(" ")}" is in more than one province: give sido too`);
        out.sido = at(2)[0];
        // 수원시 is four districts of one city: 41111, 41113 ... are all 41110.
        const wanted = said("sigungu") !== "" && !/^\d+$/.test(said("sigungu"));
        if (!wanted) return run(out);
        if (codes.length === 1) out.sigungu = codes[0]!.slice(2);
        else if (at(4).length === 1) out.sigungu = `${at(4)[0]!.slice(2)}0`;
        else return no(`"${words.join(" ")}" is more than one district: ${regionsNamed(words.join(" ")).slice(0, 6).map((r) => r.name).join(", ")}`);
      }
      return run(out);
    },
  },
};
