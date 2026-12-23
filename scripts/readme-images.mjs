// Draws the README pictures (docs/images/readme/*.svg): node scripts/readme-images.mjs
// Text becomes outlines, so the pictures need no font where they are shown. It needs two packages that are not
// dependencies of the project: npm i --no-save opentype.js pretendard   (Pretendard: SIL Open Font License 1.1).
// FONT_MODULES names another folder that has them. The titles are in Jua, whose round ends match the helper: put
// Jua-Regular.ttf (Google Fonts, SIL Open Font License 1.1) in that folder, or beside package.json.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { CORAL, DEEP, MIST, POP, SKY, SUN, helper, mark } from "../assets/brand/mark.mjs";

const need = createRequire(process.env.FONT_MODULES ? join(process.env.FONT_MODULES, "x.js") : import.meta.url);
const opentype = need("opentype.js");
const fonts = join(dirname(need.resolve("pretendard/package.json")), "dist/public/static");
const cache = {};
const TITLE = join(process.env.FONT_MODULES ?? join(import.meta.dirname, ".."), "Jua-Regular.ttf");
const font = (w) => (cache[w] ??= (() => { const b = readFileSync(w === "Title" ? TITLE : join(fonts, `Pretendard-${w}.otf`)); return opentype.parse(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); })());
const GAP = { Title: -0.02, ExtraBold: -0.035, SemiBold: -0.015, Medium: -0.01 };
/** The words of a line with where each starts: Jua's own space is too wide for a title. */
const words = (s, size, w) => { let x = 0; const out = (w === "Title" ? s.split(" ") : [s]).map((t) => { const at = x; x += font(w).getAdvanceWidth(t, size, { letterSpacing: GAP[w] }) + size * 0.2; return { t, at }; }); return { out, total: x - size * 0.2 }; };
const width = (s, size, w) => words(s, size, w).total;
/** One line of text as a path; `end`: x is its right edge. */
const text = (s, x, y, size, w, fill, { end = false, cls } = {}) => {
  const l = words(s, size, w), x0 = end ? x - l.total : x;
  return `<path${cls ? ` class="${cls}"` : ""} fill="${fill}" d="${l.out.map(({ t, at }) => font(w).getPath(t, x0 + at, y, size, { letterSpacing: GAP[w] }).toPathData(1)).join("")}"/>`;
};

const INK = "#1D2426", DIM = "#3C4A4C", LINE = "#6FCFC4", CARD = "#FFFFFF", HOT = "#F2401D";
const T = {
  ko: {
    h: ["AI에게", "손발을 달아 주세요"], s: ["내 키, 내 로그인, 내 네트워크로", "조회하고, 읽고, 조작하고, 주문까지."],
    q: "지금 김치 프리미엄 얼마야?", cap: "Sonbal이 세 곳을 동시에 조회", rows: [["업비트", "KRW-BTC", "64,143,000원"], ["바이낸스 선물", "BTCUSDT", "47,527 USDT"], ["Yahoo", "USD/KRW", "1,336.68원"]],
    a: "업비트가 해외보다 61만 원 비쌉니다.", note: "2026-12-23 10:22 KST에 실제로 조회한 값",
    ai: "내가 쓰는 AI", ais: ["Claude", "Codex", "claude.ai", "휴대폰"], me: "내 PC에서 도는 Sonbal", mine: [["금고", "키는 암호화, AI는 못 봄"], ["승인", "돈이 나가면 나에게 물음"], ["기록", "모든 호출이 남음"]],
    out: "세상", outs: ["거래소와 증권사", "경제와 공공데이터", "웹 페이지와 문서", "로그인된 내 Chrome"],
  },
  en: {
    h: ["Give your AI", "hands and feet"], s: ["Your keys, your sign-ins, your network:", "it looks up, reads, clicks and trades."],
    q: "What is the kimchi premium right now?", cap: "Sonbal asks three places at once", rows: [["Upbit", "KRW-BTC", "₩64,143,000"], ["Binance futures", "BTCUSDT", "47,527 USDT"], ["Yahoo", "USD/KRW", "₩1,336.68"]],
    a: "Upbit is ₩610,000 above the world price.", note: "Values as fetched, 2026-12-23 10:22 KST",
    ai: "The AI you use", ais: ["Claude", "Codex", "claude.ai", "Your phone"], me: "Sonbal on your PC", mine: [["Vault", "Keys the AI never sees"], ["Approval", "Asks before money moves"], ["Record", "Keeps every call"]],
    out: "The world", outs: ["Exchanges and brokers", "Economic data", "Web pages and files", "Your signed-in Chrome"],
  },
};
const svg = (w, h, bg, css, body) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"><style>${css}@media(prefers-reduced-motion:reduce){*{animation:none!important}}</style><defs><clipPath id="c"><rect width="${w}" height="${h}" rx="28"/></clipPath></defs>`
  + `<g clip-path="url(#c)"><rect width="${w}" height="${h}" fill="${bg}"/>${body}</g></svg>\n`;

/** The figure at x, y. */
const figure = (x, y, size) => `<g transform="translate(${x} ${y}) scale(${size / 64})">${mark()}</g>`;

/** What it carries: the things Sonbal works with, stacked. Three storeys, each a group that sways a little later than the one below. */
function stack() {
  const r = (x, y, w, h, rx, fill, more = "") => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${fill}"${more}/>`;
  const candle = (x, top, bottom, open, close, up) => `<path stroke="${DEEP}" stroke-width="4" stroke-linecap="round" d="M${x} ${top}V${bottom}"/>${r(x - 8, open, 16, close - open, 4, up ? POP : DEEP)}`;
  const browser = r(836, 214, 348, 178, 22, DEEP) + [858, 876, 894].map((x, k) => `<circle cx="${x}" cy="233" r="5.500" fill="${[POP, SUN, SKY][k]}"/>`).join("") + r(918, 226, 246, 14, 7, "#12555E")
    + r(848, 252, 324, 128, 12, "#FFFDF9") + r(866, 270, 112, 92, 10, SKY) + `<path fill="#009F95" d="M866 344L898 306L922 332L940 316L978 352A10 10 0 0 1 968 362H876A10 10 0 0 1 866 352Z"/><circle cx="952" cy="292" r="9" fill="${SUN}"/>`
    + r(998, 274, 150, 12, 6, DEEP) + r(998, 298, 118, 10, 5, "#D5D3DA") + r(998, 332, 96, 30, 15, POP)
    + `<path fill="${DEEP}" stroke="#FFFDF9" stroke-width="5" stroke-linejoin="round" paint-order="stroke" d="M1072 338L1072 376L1081 367.500L1088 382L1095.500 378.500L1088.500 364.500L1101 364Z"/>`;
  const chart = r(850, 96, 176, 114, 18, SUN) + candle(882, 134, 190, 146, 178, false) + candle(912, 126, 182, 134, 166, true) + candle(942, 138, 188, 150, 176, false) + candle(972, 116, 172, 124, 158, true) + candle(1000, 108, 152, 114, 140, true);
  const paper = `<g transform="rotate(5 1098 210)"><path fill="#FFFDF9" stroke="${DEEP}" stroke-width="5" stroke-linejoin="round" d="M1062 78H1120L1148 106V204A8 8 0 0 1 1140 212H1062A8 8 0 0 1 1054 204V86A8 8 0 0 1 1062 78Z"/><path fill="${SKY}" stroke="${DEEP}" stroke-width="5" stroke-linejoin="round" d="M1120 78V106H1148Z"/><path stroke="${DEEP}" stroke-width="6" stroke-linecap="round" d="M1072 124H1118M1072 144H1130M1072 164H1108"/><circle cx="1124" cy="186" r="11" fill="${POP}"/></g>`;
  const house = `<path fill="${POP}" stroke="${POP}" stroke-width="10" stroke-linejoin="round" d="M862 50L904 14L946 50Z"/>` + r(872, 46, 64, 46, 5, DEEP) + r(884, 58, 16, 16, 4, SUN) + r(908, 60, 17, 32, 4, MIST);
  const coins = [0, 1, 2].map((k) => r(964 + [0, 5, -3][k], 76 - k * 18, 60, 16, 8, k === 1 ? POP : DEEP)).join("");
  const key = `<g transform="translate(1106 47) rotate(-20)"><circle r="21" fill="none" stroke="${DEEP}" stroke-width="13"/><path fill="none" stroke="${DEEP}" stroke-width="13" stroke-linecap="round" stroke-linejoin="round" d="M24 0H84M66 2V18M84 2V14"/></g>`;
  return `<g class="s s1">${browser}<g class="s s2">${chart}${paper}<g class="s s3">${house}${coins}${key}</g></g></g>`;
}

function hero(t) {
  // The pile sways, each storey a little later than the one below; the helper keeps under it and blinks. Without motion it stands.
  const css = `.s{transform-box:view-box;animation:s 2.6s ease-in-out infinite alternate}.s1{transform-origin:1010px 392px}.s2{transform-origin:1010px 214px;animation-delay:-2.35s}.s3{transform-origin:1000px 94px;animation-delay:-2.1s}.m{animation:m 2.6s ease-in-out infinite alternate}.e{transform-box:fill-box;transform-origin:center;animation:e 5.200s 1.500s infinite}`
    + `@keyframes s{from{transform:rotate(-1.300deg)}to{transform:rotate(1.300deg)}}@keyframes m{from{transform:translateX(-1.200px)}to{transform:translateX(1.200px)}}@keyframes e{0%,95%,100%{transform:none}97.500%{transform:scaleY(.08)}}`;
  return svg(1280, 600, MIST, css,
    `<ellipse cx="1010" cy="553" rx="124" ry="11" fill="${DEEP}" opacity=".14"/>`
    + stack()
    + `<g transform="translate(870.600 279) scale(4.356)"><g class="m">${helper("e")}</g></g>`
    + figure(66, 58, 52)
    + text("Sonbal", 130, 98, 42, "Title", INK)
    + t.h.map((l, i) => text(l, 64, 312 + i * 112, 106, "Title", INK)).join("")
    + t.s.map((l, i) => text(l, 70, 496 + i * 43, 30, "Medium", DIM)).join(""));
}

function demo(t) {
  // One loop of 10 s: the question, three calls at once, the answer; then it rests. Without motion the last picture stands.
  const at = (name, from, to, move) => `@keyframes ${name}{0%,${from}%{opacity:0;transform:${move}}${to}%,95%{opacity:1;transform:none}100%{opacity:0}}`;
  const css = `.q,.v,.z{animation:10s cubic-bezier(.2,.8,.3,1) infinite}.q{animation-name:q}.z{animation-name:z}`
    + at("q", 1, 5, "translateY(14px)") + at("z", 38, 43, "translateY(16px)")
    + [0, 1, 2].map((i) => `.v${i}{animation-name:v${i}}.p${i}{animation:p${i} 10s linear infinite}${at(`v${i}`, [26, 31, 22][i], [29, 34, 25][i], "none")}@keyframes p${i}{0%,8%{transform:none;opacity:0}10%{opacity:1}${[26, 31, 22][i]}%{transform:translateX(200px);opacity:1}${[27, 32, 23][i]}%,100%{transform:translateX(212px);opacity:0}}`).join("");
  const qw = width(t.q, 28, "SemiBold") + 60, y0 = 224, step = 82;
  const rows = t.rows.map(([n, s, v], i) => {
    const y = y0 + i * step;
    return `<g><rect x="60" y="${y}" width="560" height="66" rx="16" fill="${CARD}"/>${text(n, 84, y + 42, 25, "SemiBold", INK)}${text(s, 84 + width(n, 25, "SemiBold") + 12, y + 41, 18, "Medium", DIM)}</g>`
      + `<g class="p${i}" opacity="0">${figure(352, y + 11, 44)}</g>${text(v, 598, y + 42, 25, "SemiBold", INK, { end: true, cls: `v v${i}` })}`;
  }).join("");
  return svg(1280, 540, MIST, css,
    `<g class="q"><path fill="${DEEP}" d="M86 40H${34 + qw}a26 26 0 0 1 26 26v16a26 26 0 0 1-26 26H66a6 6 0 0 1-6-6V66a26 26 0 0 1 26-26Z"/>${text(t.q, 90, 84, 28, "SemiBold", "#fff")}</g>`
    + `${text(t.cap, 60, 196, 21, "Medium", DIM)}<g class="hop">${figure(508, 125, 102)}</g>${rows}`
    + `<g class="z">${text("+0.97%", 680, 306, 148, "ExtraBold", HOT)}${text(t.a, 690, 366, 28, "SemiBold", INK)}${text("64,143,000 ÷ (47,527 × 1,336.68) − 1", 690, 406, 20, "Medium", DIM)}</g>`
    + text(t.note, 60, 500, 18, "Medium", DIM));
}

function how(t) {
  const css = `.f{stroke-dasharray:3 189;animation:f 3.2s linear infinite}@keyframes f{from{stroke-dashoffset:192}to{stroke-dashoffset:0}}`;
  const top = 108, h = 66, step = 82, mid = top + (3 * step + h) / 2, end = top + 3 * step + h;
  const list = (items, x, w) => items.map((s, i) => `<rect x="${x}" y="${top + i * step}" width="${w}" height="${h}" rx="16" fill="${CARD}"/>${text(s, x + 24, top + i * step + 42, 23, "SemiBold", INK)}`).join("");
  // Each line runs from its card into the middle card (or out of it), with a drop of light moving along.
  const wires = (x0, x1, out) => [0, 1, 2, 3].map((i) => {
    const y = top + i * step + h / 2, m = mid + (i - 1.5) * 26, c = (x0 + x1) / 2, d = out ? `M${x0} ${m}C${c} ${m} ${c} ${y} ${x1} ${y}` : `M${x0} ${y}C${c} ${y} ${c} ${m} ${x1} ${m}`;
    return `<path d="${d}" stroke="${LINE}" stroke-width="2.5"/><path class="f" pathLength="96" style="animation-delay:-${[0, 1.7, 0.8, 2.5][i]}s" d="${d}" stroke="${CORAL}" stroke-width="7"/>`;
  }).join("");
  const x = 416, w = 448, label = Math.max(...t.mine.map(([a]) => width(a, 23, "Title")));
  const mine = t.mine.map(([a, b], i) => { const y = top + 92 + i * 68; return `<path d="M${x + 32} ${y}H${x + w - 32}" stroke="#fff" stroke-opacity=".16" stroke-width="1.5"/>${text(a, x + 32, y + 43, 23, "Title", SUN)}${text(b, x + 32 + label + 24, y + 43, 21, "Medium", "#fff")}`; }).join("");
  return svg(1280, 472, MIST, css,
    text(t.ai, 60, 78, 23, "SemiBold", DIM) + text(t.out, 940, 78, 23, "SemiBold", DIM)
    + `<g fill="none" stroke-linecap="round">${wires(296, x, false)}${wires(x + w, 940, true)}</g>`
    + list(t.ais, 60, 236) + list(t.outs, 940, 280)
    + `<rect x="${x}" y="${top}" width="${w}" height="${end - top}" rx="24" fill="${DEEP}"/>`
    + figure(x + w - 128, top - 84, 90)
    + text(t.me, x + 32, top + 56, 27, "Title", "#fff") + mine);
}

const OUT = new URL("../docs/images/readme/", import.meta.url);
mkdirSync(OUT, { recursive: true });
for (const l of ["ko", "en"]) for (const [n, f] of Object.entries({ hero, demo, how })) writeFileSync(new URL(`${n}-${l}.svg`, OUT), f(T[l]));
