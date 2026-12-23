import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
// Draws the README pictures (docs/images/readme) with the installed Chrome: node scripts/readme-images.mjs
const OUT = new URL("../docs/images/readme/", import.meta.url);
const RED="#F23B1D", INK="#111214", PAPER="#FFFFFF";
// The mark: a hand and a foot from capsules and circles.
const hand=(x,y,s,c)=>`<g transform="translate(${x} ${y}) scale(${s})" fill="${c}">
<rect x="34" y="34" width="26" height="96" rx="13" transform="rotate(-9 47 100)"/><rect x="66" y="10" width="26" height="116" rx="13" transform="rotate(-2 79 100)"/><rect x="98" y="12" width="26" height="114" rx="13" transform="rotate(5 111 100)"/><rect x="128" y="36" width="24" height="92" rx="12" transform="rotate(13 140 100)"/>
<rect x="33" y="72" width="28" height="112" rx="14" transform="rotate(-40 47 170)"/><path d="M36 122 Q36 104 54 104 H130 Q150 104 149 124 L146 168 Q142 214 94 214 Q58 214 45 178 Z"/></g>`;
const foot=(x,y,s,c)=>`<g transform="translate(${x} ${y}) scale(${s})" fill="${c}">
<ellipse cx="38" cy="26" rx="21" ry="26"/><circle cx="76" cy="18" r="14.5"/><circle cx="105" cy="27" r="12.5"/><circle cx="128" cy="43" r="11"/><circle cx="145" cy="63" r="9.5"/>
<path d="M20 86 Q24 58 62 54 Q112 52 128 90 Q136 116 116 138 Q104 152 106 172 Q108 214 70 214 Q36 214 36 176 Q38 150 26 126 Q18 108 20 86 Z"/></g>`;
const css=`*{margin:0;box-sizing:border-box}body{font-family:"Noto Sans KR";-webkit-font-smoothing:antialiased;letter-spacing:-.02em;word-break:keep-all}`;
const T={
ko:{h:["AI에게","손발을 달아 주세요."],s:"내 키, 내 로그인, 내 네트워크로<br>조회하고, 읽고, 조작하고, 주문까지.",name:"Sonbal",sub:"손발",
 q:"지금 김치 프리미엄 얼마야?",cap:"동시에 조회",rows:[["업비트","KRW-BTC","64,143,000원"],["바이낸스 선물","BTCUSDT","47,527 USDT"],["Yahoo","USD/KRW","1,336.68원"]],
 big:"+0.97%",a:"업비트가 해외보다 61만 원 비쌉니다.",f:"64,143,000 ÷ (47,527 × 1,336.68) − 1",note:"2026-12-23 10:22 KST에 실제로 조회한 값",
 w1:"내가 쓰는 AI",w1i:["Claude","Codex","claude.ai · 휴대폰"],w2:"내 PC에서 도는 Sonbal",w2i:[["금고","키는 암호화. AI는 못 봄"],["승인","돈이 나가면 나에게 물음"],["기록","모든 호출이 남음"]],w3:"세상",w3i:["거래소 · 증권사","경제 · 공공데이터","웹 페이지 · PDF · 한글 문서","내 Chrome의 로그인된 탭"]},
en:{h:["Give your AI","hands and feet."],s:"Your keys, your sign-ins, your network:<br>it looks up, reads, clicks and trades.",name:"Sonbal",sub:"손발",
 q:"What is the kimchi premium right now?",cap:"Asked at once",rows:[["Upbit","KRW-BTC","₩64,143,000"],["Binance futures","BTCUSDT","47,527 USDT"],["Yahoo","USD/KRW","₩1,336.68"]],
 big:"+0.97%",a:"Upbit is about ₩610,000 above the world price.",f:"64,143,000 ÷ (47,527 × 1,336.68) − 1",note:"Values as fetched, 2026-12-23 10:22 KST",
 w1:"The AI you use",w1i:["Claude","Codex","claude.ai · phone"],w2:"Sonbal on your PC",w2i:[["Vault","Keys encrypted, unseen by the AI"],["Approval","Asks you before money moves"],["Record","Every call is kept"]],w3:"The world",w3i:["Exchanges · brokers","Economic · public data","Web pages · PDF · HWP","Signed-in tabs in your Chrome"]}};
const hero=t=>`<style>${css}body{width:1280px;height:560px;background:${RED};color:#fff;position:relative;overflow:hidden}
.n{position:absolute;left:72px;top:60px;font-weight:700;font-size:30px;display:flex;gap:14px;align-items:baseline}.n i{font-style:normal;font-weight:500;opacity:.85;font-size:26px}
h1{position:absolute;left:68px;top:150px;font-weight:900;font-size:${t===T.ko?84:82}px;line-height:1.16;letter-spacing:-.045em}p{position:absolute;left:72px;top:402px;font-size:30px;line-height:1.5;font-weight:500}</style>
<svg style="position:absolute;inset:0" width="1280" height="560">${hand(806,92,1.5,PAPER)}${foot(1064,182,1.24,PAPER)}</svg>
<div class="n">${t.name}<i>${t.sub}</i></div><h1>${t.h.join("<br>")}</h1><p>${t.s}</p>`;
const demo=t=>`<style>${css}body{width:1280px;background:transparent}.c{background:${INK};color:#fff;border-radius:28px;padding:52px 60px 40px}
.q{margin-left:auto;width:fit-content;background:#2A2C31;border-radius:26px 26px 6px 26px;padding:18px 30px;font-size:30px;font-weight:500}
.g{display:grid;grid-template-columns:1fr 1fr;gap:64px;margin-top:40px;align-items:center}.k{font-size:23px;color:#9DA1A9;margin-bottom:14px}
.r{display:grid;grid-template-columns:1fr auto;padding:17px 0;border-top:2px solid #2A2C31;font-size:28px;align-items:baseline}.r b{font-weight:600}.r small{font-size:21px;color:#9DA1A9;margin-left:12px}.r span{font-variant-numeric:tabular-nums;font-weight:500}
.b{font-weight:900;font-size:132px;letter-spacing:-.05em;line-height:1;color:#FF5A3C}.a{font-size:30px;font-weight:600;margin-top:20px;line-height:1.4}.f{font-size:22px;color:#9DA1A9;margin-top:12px;font-variant-numeric:tabular-nums;letter-spacing:0}
.t{margin-top:34px;font-size:21px;color:#9DA1A9}</style><div class="c"><div class="q">${t.q}</div><div class="g"><div><div class="k">${t.cap}</div>${t.rows.map(r=>`<div class="r"><div><b>${r[0]}</b><small>${r[1]}</small></div><span>${r[2]}</span></div>`).join("")}</div>
<div><div class="b">${t.big}</div><div class="a">${t.a}</div><div class="f">${t.f}</div></div></div><div class="t">${t.note}</div></div>`;
const how=t=>`<style>${css}body{width:1280px;background:transparent}.c{background:${INK};color:#fff;border-radius:28px;padding:48px 48px;display:grid;grid-template-columns:270px 60px 1fr 60px 330px;align-items:center}
h3{font-size:25px;font-weight:700;margin-bottom:18px}.i{font-size:24px;font-weight:500;padding:15px 0;border-top:2px solid #2A2C31;line-height:1.35}
.m{background:${RED};border-radius:22px;padding:32px 32px 26px}.m h3{font-size:29px;font-weight:900;margin-bottom:20px}.m div{padding:13px 0;font-size:23px;border-top:2px solid #ffffff55;display:grid;grid-template-columns:${t===T.ko?74:112}px 1fr;line-height:1.4}.m b{font-weight:900}
svg{justify-self:center}</style><div class="c"><div><h3>${t.w1}</h3>${t.w1i.map(x=>`<div class="i">${x}</div>`).join("")}</div>
<svg width="40" height="28"><path d="M2 14h34M26 4l10 10-10 10" stroke="#fff" stroke-width="4" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
<div class="m"><h3>${t.w2}</h3>${t.w2i.map(x=>`<div><b>${x[0]}</b><span>${x[1]}</span></div>`).join("")}</div>
<svg width="40" height="28"><path d="M2 14h34M26 4l10 10-10 10" stroke="#fff" stroke-width="4" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>
<div><h3>${t.w3}</h3>${t.w3i.map(x=>`<div class="i">${x}</div>`).join("")}</div></div>`;
const b=await chromium.launch({channel:"chrome"});const p=await b.newPage({viewport:{width:1280,height:560},deviceScaleFactor:2});
for(const l of ["ko","en"])for(const [n,f] of [["hero",hero],["demo",demo],["how",how]]){await p.setContent(`<!doctype html><meta charset=utf8><body>${f(T[l])}`);await p.evaluate(()=>document.fonts.ready);
 const h=await p.evaluate(()=>Math.ceil((document.querySelector(".c")??document.body).getBoundingClientRect().height));await p.setViewportSize({width:1280,height:h});await p.screenshot({path:fileURLToPath(new URL(`${n}-${l}.png`, OUT)),omitBackground:true});await p.setViewportSize({width:1280,height:560});}
await b.close();
