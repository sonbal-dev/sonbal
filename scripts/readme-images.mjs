// Draws the README pictures (docs/images/readme/*.svg): node scripts/readme-images.mjs
// Text becomes outlines, so the pictures need no font where they are shown. It needs two packages that are not
// dependencies of the project: npm i --no-save opentype.js pretendard   (Pretendard: SIL Open Font License 1.1).
// FONT_MODULES names another folder that has them. The titles are in Jua, whose round ends match the helper: put
// Jua-Regular.ttf (Google Fonts, SIL Open Font License 1.1) in that folder, or beside package.json.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { studio } from "../assets/brand/character/draw/studio.mjs";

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

const INK = "#33241F", DIM = "#6B5344", LINE = "#D9A95B", CARD = "#FFFDF7", HOT = "#D9432F", MIST = "#FFE9B8", DEEP = "#3A2822", SUN = "#FFC23D", CORAL = "#E2614A";
// The drawings, three tracings of each (see film below).
const { page, close } = await studio();
const A = await page.evaluate(() => {
  const three = (f, q = 0.86) => [7, 21, 40].map((seed) => f(seed).toDataURL("image/webp", q));
  return {
    hero: three((seed) => figure(900, { ...MAIN, seed, W: 1240, H: 1188, k: 6.6, ox: 224, oy: 330, scene: windowScene })),
    face: three((seed) => logoPicture(240, { w: 2.3, seed })),
    ...Object.fromEntries(Object.keys(HELPERS).map((n) => [n, three((seed) => (n.startsWith("run") ? helperPicture(n, 2.2, seed, 2.2) : helperPicture(n, 3.4, seed, 1.9)))])),
  };
});
await close();
const T = {
  ko: {
    h: ["AI에게", "손발을 달아 주세요"], s: ["내 키, 내 로그인, 내 네트워크로", "조회하고, 읽고, 조작하고, 주문까지."],
    q: "지금 김치 프리미엄 얼마야?", cap: "Sonbal이 세 곳을 동시에 조회", rows: [["업비트", "KRW-BTC", "64,143,000원"], ["바이낸스 선물", "BTCUSDT", "47,527 USDT"], ["Yahoo", "USD/KRW", "1,336.68원"]],
    a: "업비트가 해외보다 61만 원 비쌉니다.", note: "2026-12-23 10:22 KST에 실제로 조회한 값",
    ai: "내가 쓰는 AI", ais: ["Claude", "Codex", "claude.ai", "휴대폰"], me: "내 PC에서 도는 Sonbal", mine: [["금고", "키는 암호화, AI는 못 봄"], ["승인", "돈이 나가면 나에게 물음"], ["필터", "빼 달라는 내용은 거름"], ["기록", "모든 호출이 남음"]],
    out: "세상", outs: ["거래소와 증권사", "경제와 공공데이터", "웹과 내 Chrome", "내 안드로이드 휴대폰"],
  },
  en: {
    h: ["Give your AI", "hands and feet"], s: ["Your keys, your sign-ins, your network:", "it looks up, reads, clicks and trades."],
    q: "What is the kimchi premium right now?", cap: "Sonbal asks three places at once", rows: [["Upbit", "KRW-BTC", "₩64,143,000"], ["Binance futures", "BTCUSDT", "47,527 USDT"], ["Yahoo", "USD/KRW", "₩1,336.68"]],
    a: "Upbit is ₩610,000 above the world price.", note: "Values as fetched, 2026-12-23 10:22 KST",
    ai: "The AI you use", ais: ["Claude", "Codex", "claude.ai", "Your phone"], me: "Sonbal on your PC", mine: [["Vault", "Keys the AI never sees"], ["Approval", "Asks before money moves"], ["Filter", "Drops what you choose"], ["Record", "Keeps every call"]],
    out: "The world", outs: ["Exchanges and brokers", "Economic data", "Web and your Chrome", "Your Android phone"],
  },
};
const svg = (w, h, bg, css, body) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"><style>${css}@media(prefers-reduced-motion:reduce){*{animation:none!important}}</style><defs><clipPath id="c"><rect width="${w}" height="${h}" rx="28"/></clipPath></defs>`
  + `<g clip-path="url(#c)"><rect width="${w}" height="${h}" fill="${bg}"/>${body}</g></svg>\n`;

/** A drawing in three slightly different tracings, shown in turn: the line lives, as in a hand-drawn film. */
const film = (name, x, y, w, h, extra = "") => `<g${extra}>${A[name].map((u, i) => `<image class="b b${i}" x="${x}" y="${y}" width="${w}" height="${h}" href="${u}"/>`).join("")}</g>`;
const BOIL = `.b{animation:b .66s steps(1) infinite}.b1{animation-delay:-.44s}.b2{animation-delay:-.22s}@keyframes b{0%{opacity:1}33.4%,100%{opacity:0}}@media(prefers-reduced-motion:reduce){.b1,.b2{display:none}}`;
function hero(t) {
  return svg(1280, 600, MIST, BOIL, film("hero", 680, 22, 585, 560) + film("face", 60, 46, 76, 76)
    + text("Sonbal", 152, 98, 42, "Title", INK)
    + t.h.map((l, i) => text(l, 64, 304 + i * 104, Math.min(94, 94 * 590 / width(t.h.reduce((a, b) => (width(a, 94, "Title") > width(b, 94, "Title") ? a : b)), 94, "Title")), "Title", INK)).join("")
    + t.s.map((l, i) => text(l, 70, 482 + i * 42, 28, "Medium", DIM)).join(""));
}

function demo(t) {
  // One loop of 10 s: the question, three calls at once, the answer; then it rests. Without motion the last picture stands.
  const at = (name, from, to, move) => `@keyframes ${name}{0%,${from}%{opacity:0;transform:${move}}${to}%,95%{opacity:1;transform:none}100%{opacity:0}}`;
  const css = `${BOIL}.q,.v,.z{animation:10s cubic-bezier(.2,.8,.3,1) infinite}.q{animation-name:q}.z{animation-name:z}`
    + at("q", 1, 5, "translateY(14px)") + at("z", 38, 43, "translateY(16px)")
    + [0, 1, 2].map((i) => `.v${i}{animation-name:v${i}}.p${i}{animation:p${i} 10s linear infinite}${at(`v${i}`, [26, 31, 22][i], [29, 34, 25][i], "none")}@keyframes p${i}{0%,8%{transform:none;opacity:0}10%{opacity:1}${[26, 31, 22][i]}%{transform:translateX(118px);opacity:1}${[27, 32, 23][i]}%,100%{transform:translateX(212px);opacity:0}}`).join("")
    // It opens on the answer: a visitor sees the finished picture first, then the loop from the question.
    + ".q,.v,.z,.p0,.p1,.p2{animation-delay:-4.5s}";
  const qw = width(t.q, 28, "SemiBold") + 60, y0 = 224, step = 82;
  const rows = t.rows.map(([n, s, v], i) => {
    const y = y0 + i * step;
    return `<g><rect x="60" y="${y}" width="560" height="66" rx="16" fill="${CARD}"/>${text(n, 84, y + 42, 25, "SemiBold", INK)}${text(s, 84 + width(n, 25, "SemiBold") + 12, y + 41, 18, "Medium", DIM)}</g>`
      + `<g class="p${i}" opacity="0">${film("run" + i, ...[[404, y - 12, 83, 78], [396, y - 11, 103, 77], [396, y - 15, 97, 85]][i])}</g>${text(v, 598, y + 42, 25, "SemiBold", INK, { end: true, cls: `v v${i}` })}`;
  }).join("");
  return svg(1280, 540, MIST, css,
    `<g class="q"><path fill="${DEEP}" d="M86 40H${34 + qw}a26 26 0 0 1 26 26v16a26 26 0 0 1-26 26H66a6 6 0 0 1-6-6V66a26 26 0 0 1 26-26Z"/>${text(t.q, 90, 84, 28, "SemiBold", "#fff")}</g>`
    + `${text(t.cap, 60, 196, 21, "Medium", DIM)}${film("seek", 508, 113, 112, 114)}${rows}`
    + `<g class="z">${text("+0.97%", 680, 306, 148, "ExtraBold", HOT)}${text(t.a, 690, 366, 28, "SemiBold", INK)}${text("64,143,000 ÷ (47,527 × 1,336.68) − 1", 690, 406, 20, "Medium", DIM)}</g>`
    + text(t.note, 60, 500, 18, "Medium", DIM));
}

function how(t) {
  const css = `${BOIL}.f{stroke-dasharray:3 189;animation:f 3.2s linear infinite}@keyframes f{from{stroke-dashoffset:192}to{stroke-dashoffset:0}}`;
  const top = 108, h = 66, step = 82, mid = top + (3 * step + h) / 2, end = top + 3 * step + h;
  const list = (items, x, w) => items.map((s, i) => `<rect x="${x}" y="${top + i * step}" width="${w}" height="${h}" rx="16" fill="${CARD}"/>${text(s, x + 24, top + i * step + 42, 23, "SemiBold", INK)}`).join("");
  // Each line runs from its card into the middle card (or out of it), with a drop of light moving along.
  const wires = (x0, x1, out) => [0, 1, 2, 3].map((i) => {
    const y = top + i * step + h / 2, m = mid + (i - 1.5) * 26, c = (x0 + x1) / 2, d = out ? `M${x0} ${m}C${c} ${m} ${c} ${y} ${x1} ${y}` : `M${x0} ${y}C${c} ${y} ${c} ${m} ${x1} ${m}`;
    return `<path d="${d}" stroke="${LINE}" stroke-width="2.5"/><path class="f" pathLength="96" style="animation-delay:-${[0, 1.7, 0.8, 2.5][i]}s" d="${d}" stroke="${CORAL}" stroke-width="7"/>`;
  }).join("");
  const x = 416, w = 448, label = Math.max(...t.mine.map(([a]) => width(a, 23, "Title")));
  const mine = t.mine.map(([a, b], i) => { const y = top + 82 + i * 56; return `<path d="M${x + 32} ${y}H${x + w - 32}" stroke="#fff" stroke-opacity=".16" stroke-width="1.5"/>${text(a, x + 32, y + 36, 23, "Title", SUN)}${text(b, x + 32 + label + 24, y + 36, 21, "Medium", "#fff")}`; }).join("");
  return svg(1280, 472, MIST, css,
    text(t.ai, 60, 78, 23, "SemiBold", DIM) + text(t.out, 940, 78, 23, "SemiBold", DIM)
    + `<g fill="none" stroke-linecap="round">${wires(296, x, false)}${wires(x + w, 940, true)}</g>`
    + list(t.ais, 60, 236) + list(t.outs, 940, 280)
    + `<rect x="${x}" y="${top}" width="${w}" height="${end - top}" rx="24" fill="${DEEP}"/>`
    + film("keep", x + w - 156, top - 101, 112, 107)
    + text(t.me, x + 32, top + 51, 27, "Title", "#fff") + mine);
}

const OUT = new URL("../docs/images/readme/", import.meta.url);
mkdirSync(OUT, { recursive: true });
for (const l of ["ko", "en"]) for (const [n, f] of Object.entries({ hero, demo, how })) writeFileSync(new URL(`${n}-${l}.svg`, OUT), f(T[l]));
