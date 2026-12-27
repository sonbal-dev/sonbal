// The frame of the admin pages (design 2026-12-27-new-web): the menu around a page,
// its styles and the few parts the pages are built of. The data and every address that changes something are the same.
import { BRAND } from "../../brand.js";
import { esc, ICON_LINKS, ICON_V, TIME_SCRIPT, type Lang } from "../pages.js";

/** The words of a page in the reader's language: `const w = words(lang); w("한국어", "English")`. */
export const words = (lang: Lang) => (ko: string, en: string): string => (lang === "ko" ? ko : en);

const svg = (d: string): string => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
export const ICON = {
  rooms: svg('<path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5H5l1.6-2.6A7.5 7.5 0 1 1 20 11.5Z"/>'),
  inbox: svg('<path d="M4 13.5 6.4 6a2 2 0 0 1 1.9-1.4h7.4A2 2 0 0 1 17.6 6l2.4 7.5V17a2.4 2.4 0 0 1-2.4 2.4H6.4A2.4 2.4 0 0 1 4 17z"/><path d="M4 13.5h4.2l1.3 2.4h5l1.3-2.4H20"/>'),
  services: svg('<rect x="4" y="4" width="6.6" height="6.6" rx="1.8"/><rect x="13.4" y="4" width="6.6" height="6.6" rx="1.8"/><rect x="4" y="13.4" width="6.6" height="6.6" rx="1.8"/><path d="M16.7 13.6v6.2M13.6 16.7h6.2"/>'),
  settings: svg('<path d="M4 7.5h8.5M17.5 7.5H20M4 16.5h2.5M11.5 16.5H20"/><circle cx="15" cy="7.5" r="2.5"/><circle cx="9" cy="16.5" r="2.5"/>'),
  link: svg('<path d="M10 14a4 4 0 0 0 5.7 0l3-3A4 4 0 0 0 13 5.3l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1-1"/>'),
  hand: svg('<path d="M8 12V6.2a1.6 1.6 0 0 1 3.2 0V11M11.2 10.5V4.8a1.6 1.6 0 0 1 3.2 0V11M14.4 11V6.4a1.6 1.6 0 0 1 3.2 0V14a6.4 6.4 0 0 1-6.4 6.4c-2.9 0-4.3-1.3-5.6-3.6L3.7 13.4a1.6 1.6 0 0 1 2.7-1.7L8 13.8"/>'),
  filter: svg('<path d="M4 5.5h16l-6.2 7.4v5.6l-3.6-1.8v-3.8z"/>'),
  browser: svg('<rect x="3.5" y="4.5" width="17" height="15" rx="2.4"/><path d="M3.5 9h17M6.8 6.8h.01"/>'),
  trade: svg('<path d="M7 4v14M7 18l-3-3M7 18l3-3M17 20V6M17 6l-3 3M17 6l3 3"/>'),
  lock: svg('<rect x="5" y="11" width="14" height="9" rx="2.2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>'),
  box: svg('<path d="M4.5 9v8.5a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V9M3.5 5h17v4h-17zM10 12.8h4"/>'),
  next: svg('<path d="m9.5 6 6 6-6 6"/>'), back: svg('<path d="m14.5 6-6 6 6 6"/>'), down: svg('<path d="m6.5 9.5 5.5 5.5 5.5-5.5"/>'), plus: svg('<path d="M12 5.5v13M5.5 12h13"/>'), x: svg('<path d="m6.5 6.5 11 11M17.5 6.5l-11 11"/>'),
  find: svg('<circle cx="11" cy="11" r="6.2"/><path d="m15.8 15.8 4 4"/>'), key: svg('<circle cx="8.2" cy="15.2" r="3.7"/><path d="m11 12.4 8-8M16 7.4l2.6 2.6"/>'), info: svg('<rect x="4" y="4.5" width="16" height="15" rx="2.6"/><path d="M14.5 4.5v15"/>'),
  reply: svg('<path d="m9 7-5 5 5 5M4 12h10a6 6 0 0 1 6 6v1"/>'), check: svg('<path d="m5 12.5 4.5 4.5L19 7.5"/>'), more: svg('<g fill="currentColor" stroke="none"><circle cx="5.5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="18.5" cy="12" r="1.6"/></g>'),
  task: svg('<rect x="4.2" y="4.2" width="15.6" height="15.6" rx="3.4"/><path d="m8.6 12.2 2.4 2.4 4.4-5"/>'), copy: svg('<rect x="9" y="9" width="11" height="11" rx="2.2"/><path d="M15 9V6.2A2.2 2.2 0 0 0 12.8 4H6.2A2.2 2.2 0 0 0 4 6.2v6.6A2.2 2.2 0 0 0 6.2 15H9"/>'),
  pen: svg('<path d="M4 20h4L19 9l-4-4L4 16zM13 7l4 4"/>'), bin: svg('<path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l.9 12.5h9.2L17.5 7"/>'), clip: svg('<path d="m20 11-8.5 8.5a5 5 0 0 1-7-7L13 4a3.5 3.5 0 0 1 5 5l-8.5 8.5a2 2 0 0 1-3-3L14 7"/>'),
  pin: svg('<path d="M9 4h6l-.8 6.2 2.8 2.6v1.7H7v-1.7l2.8-2.6zM12 14.5V20"/>'), send: svg('<path d="M12 19V5.5M6 11.5l6-6 6 6"/>'), at: svg('<circle cx="12" cy="12" r="3.6"/><path d="M15.6 8.6V13a2.4 2.4 0 0 0 4.8 0v-1a8.4 8.4 0 1 0-3.4 6.8"/>'), eye: svg('<path d="M2.8 12S6 5.8 12 5.8 21.2 12 21.2 12 18 18.2 12 18.2 2.8 12 2.8 12Z"/><circle cx="12" cy="12" r="2.8"/>'),
} as const;

export const STYLE = `
:root{color-scheme:light dark;--ctl:2.5rem;--ctl-s:2rem;--gut:.75rem;--bg:light-dark(#fff,#121214);--pane:light-dark(#f5f5f6,#19191c);--raise:light-dark(#fff,#212125);--fill:light-dark(#efeff1,#29292e);--fill2:light-dark(#e3e3e7,#37373e);--ink:light-dark(#17171a,#ededf0);--dim:light-dark(#585861,#b0b0ba);--line:light-dark(#e5e5e9,#2c2c32);
--blue:light-dark(#2456cf,#98b7ff);--mine:light-dark(#e4edfd,#22335a);--red:light-dark(#b52f1f,#ff9889);--redbg:light-dark(#fdeae7,#3b1f1b);--ok:light-dark(#17703c,#70d59b);--warn:light-dark(#7d4e00,#edc766);--warnbg:light-dark(#fdf0cf,#342a12)}
/* Glass, for what lies over the page (never for the page itself): what is behind shows through, blurred and brighter, with light on the upper edge. */
:root{--g:light-dark(#fff,#26262b);--glass:linear-gradient(color-mix(in srgb,var(--g) 70%,#0000),color-mix(in srgb,var(--g) 52%,#0000));--thick:color-mix(in srgb,var(--g) 84%,#0000);--edge:inset 0 1px 0 light-dark(#fff,#ffffff40),inset 0 0 0 1px light-dark(#ffffffa6,#ffffff17),inset 0 -8px 16px -10px light-dark(#0000001f,#ffffff1c),0 0 0 .5px light-dark(#00000024,#000a);--lift:0 10px 34px -6px light-dark(#0f172a38,#000b),0 2px 6px light-dark(#0f172a14,#0006);--low:0 3px 12px -3px light-dark(#0f172a26,#000a)}
*{box-sizing:border-box}
.glass{background:var(--glass);backdrop-filter:blur(12px) saturate(1.8);box-shadow:var(--edge),var(--lift)}
@media(prefers-reduced-transparency:reduce){:root{--glass:var(--g);--thick:var(--g)}}
html{height:100%}
body{margin:0;height:100dvh;display:grid;grid-template-columns:5.75rem minmax(0,1fr);background:var(--bg);color:var(--ink);font:1rem/1.5 "Pretendard Variable",Pretendard,system-ui,-apple-system,"Segoe UI","Apple SD Gothic Neo","Malgun Gothic",sans-serif;word-break:keep-all;overflow-wrap:anywhere;-webkit-text-size-adjust:100%}
h1,h2,h3,p,ul,ol,dl,dd,figure,fieldset{margin:0;padding:0;border:0}h1{font-size:1.75rem;line-height:1.25;font-weight:700}h2{font-size:1.25rem;line-height:1.35;font-weight:700}h3{font-size:1rem;font-weight:650}
a{color:var(--blue);text-decoration:none}a:hover{text-decoration:underline}code,.mono{font-family:ui-monospace,"Cascadia Mono","SF Mono",Consolas,Menlo,"D2Coding",monospace;font-size:.88em}pre{margin:0;padding:.75rem 1rem;overflow-x:auto;white-space:pre;background:var(--fill);border-radius:12px;font-size:.875rem}code{overflow-wrap:anywhere}
[hidden]{display:none!important}svg{width:1.35rem;height:1.35rem;flex:none}
.mut,.hint{color:var(--dim)}.hint{display:block;font-size:.875rem;line-height:1.5}.ok{color:var(--ok)}.bad{color:var(--red)}.warn{padding:.75rem 1rem;color:var(--warn);background:var(--warnbg);border-radius:16px}.warn a{color:inherit;text-decoration:underline}
:focus-visible{outline:2px solid var(--blue);outline-offset:2px}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.rail{display:flex;flex-direction:column;align-items:stretch;gap:.25rem;margin:.5rem 0 .5rem .5rem;padding:.75rem .5rem;background:var(--pane);border-radius:24px;view-transition-name:rail}
.rail .mark{align-self:center;margin-bottom:1rem;line-height:0;border-radius:12px}.rail .mark img{width:2.75rem;height:2.75rem;border-radius:12px}
.rail a:not(.mark){position:relative;display:grid;justify-items:center;gap:.125rem;padding:.5rem 0 .5rem;border-radius:16px;color:var(--dim);font-size:.75rem;font-weight:600;line-height:1.3}.rail a:hover{color:var(--ink);text-decoration:none}.rail a[aria-current]{color:var(--ink);background:var(--fill2)}.rail svg{width:1.55rem;height:1.55rem}
.rail b{position:absolute;top:.25rem;left:calc(50% + .3rem);min-width:1.25rem;padding:0 .25rem;border-radius:99px;background:var(--red);color:var(--bg);font-size:.75rem;line-height:1.25rem;text-align:center}
main{min-width:0;min-height:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:var(--fill2) transparent}body:not(.bare) main>.warn{margin:1rem}
.page{width:100%;max-width:50rem;margin:0 auto;padding:2.5rem 2rem 5rem;display:grid;grid-template-columns:minmax(0,1fr);gap:2.5rem;align-content:start}.page.wide{max-width:76rem}.page.slim{max-width:39rem}
.top{display:flex;flex-wrap:wrap;align-items:center;gap:.75rem 1rem}.top h1{flex:1 1 auto}.top p{flex:1 0 100%;color:var(--dim)}section{display:grid;grid-template-columns:minmax(0,1fr);gap:1rem}section>header{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.5rem 1rem}
.up{display:none;align-items:center;gap:.125rem;min-height:var(--ctl);margin:-.75rem 0 -2.5rem -.5rem;color:var(--dim);font-weight:600;justify-self:start}.up svg{width:1.25rem;height:1.25rem}
button,.btn{display:inline-flex;align-items:center;justify-content:center;gap:.5rem;min-height:var(--ctl);padding:.25rem 1rem;font:inherit;font-weight:600;line-height:1.3;color:var(--ink);background:var(--fill);border:0;border-radius:99px;cursor:pointer;white-space:nowrap}button:hover,.btn:hover{background:var(--fill2);text-decoration:none}button:disabled{opacity:.5;cursor:default}
button.main,.btn.main{color:var(--bg);background:var(--ink)}button.main:hover,.btn.main:hover{background:color-mix(in srgb,var(--ink) 86%,var(--bg))}button.no{color:var(--red)}button.no:hover{background:var(--redbg)}button.bare{padding-inline:.5rem;background:none}button.bare:hover{background:var(--fill)}button.ico{width:var(--ctl);padding:0;background:none;color:var(--dim)}button.ico:hover{background:var(--fill);color:var(--ink)}
input:not([type=checkbox],[type=radio],[type=file]),textarea,select{width:100%;min-height:var(--ctl);padding:.5rem .75rem;font:inherit;color:var(--ink);background:var(--fill);border:0;border-radius:12px}textarea{display:block;resize:vertical;field-sizing:content;line-height:1.5}:is(input,textarea,select)[aria-invalid=true]{box-shadow:inset 0 0 0 2px var(--red)}input::placeholder,textarea::placeholder{color:var(--dim);opacity:1}select{width:auto;max-width:100%;border-radius:99px!important;appearance:none;padding-right:2rem;background:linear-gradient(45deg,#0000 50%,var(--dim) 50%) right 1.15rem center/.36rem .36rem no-repeat,linear-gradient(135deg,var(--dim) 50%,#0000 50%) right .8rem center/.36rem .36rem no-repeat,var(--fill);cursor:pointer}option{background:var(--raise)}:is(input,textarea,select):disabled{opacity:.55;cursor:default}
input[type=file]{font:inherit;color:var(--dim);max-width:100%}input[type=file]::file-selector-button{min-height:var(--ctl);margin-right:.75rem;padding:.25rem 1rem;font:inherit;font-weight:600;color:var(--ink);background:var(--fill);border:0;border-radius:99px;cursor:pointer}
input[type=checkbox],input[type=radio]{width:1.2rem;height:1.2rem;margin:0;flex:none;accent-color:var(--ink)}
.sw{appearance:none;position:relative;width:2.9rem!important;height:1.75rem!important;border-radius:99px;background:light-dark(#85858f,#5d5d68);cursor:pointer;transition:background .15s}.sw::before{content:"";position:absolute;top:.2rem;left:.2rem;width:1.35rem;height:1.35rem;border-radius:50%;background:light-dark(#fff,#c9c9d0);box-shadow:0 1px 2px #0003;transition:translate .15s}.sw::after{content:"";position:absolute;inset:-.5rem}.sw:checked{background:var(--blue)}.sw:checked::before{translate:1.15rem 0;background:light-dark(#fff,#121214)}.sw:disabled{opacity:.5;cursor:default}
label.f{display:grid;gap:.25rem;font-weight:600}label.f>:not(input,textarea,select,.in){font-weight:600}label.f :is(.hint,input,textarea,select){font-weight:400}.fields{display:grid;gap:1.25rem;max-width:34rem}.in{display:flex;gap:.5rem}.in>input{flex:1;min-width:0}
.rows{display:grid;grid-template-columns:minmax(0,1fr)}.row{position:relative;display:flex;align-items:center;gap:1rem;min-height:4rem;margin:0 -.75rem;padding:.75rem;color:inherit;border-radius:16px}.row:not(:first-child)::before{content:"";position:absolute;inset:0 .75rem auto;height:1px;background:var(--line)}.row>div:first-of-type:not(.end){flex:1;min-width:0}.row b,.row strong{display:block;font-weight:600;line-height:1.4}.row .end{display:flex;align-items:center;gap:.5rem;flex:none;color:var(--dim)}
a.row,button.row{width:calc(100% + 1.5rem);text-align:left;font-weight:400;background:none;border-radius:16px;white-space:normal;justify-content:flex-start}a.row:hover,button.row:hover{text-decoration:none;background-color:var(--pane)}a.row>svg:last-child,button.row>svg:last-child{width:1.15rem;height:1.15rem;color:var(--dim)}label.row{cursor:pointer}
.row.stack{flex-wrap:wrap}.row.stack>div:first-of-type{flex:1 1 18rem}
.face{flex:none;display:grid;place-items:center;width:2.5rem;height:2.5rem;border-radius:50%;font-size:1rem;font-weight:700;line-height:1;color:#fff;background:#5b6475}.face.c1{background:#2f63d3}.face.c2{background:#7a4fcf}.face.c3{background:#0f7c74}.face.c4{background:#b85514}.face.c5{background:#b93671}.face.c6{background:#4d7a1f}.face.sq{--c:#5b6475;border-radius:12px;color:light-dark(color-mix(in srgb,var(--c),#000 25%),color-mix(in srgb,var(--c),#fff 60%));background:color-mix(in srgb,var(--c) 17%,var(--bg))}.sq.c1{--c:#2f63d3}.sq.c2{--c:#7a4fcf}.sq.c3{--c:#0f7c74}.sq.c4{--c:#b85514}.sq.c5{--c:#b93671}.sq.c6{--c:#4d7a1f}
img.face{object-fit:cover;background:#fff;border:1px solid var(--line)}
.on{display:inline-flex;align-items:center;gap:.5rem;color:var(--ok)}.on::before{content:"";width:.5rem;height:.5rem;border-radius:50%;background:currentColor}
.seg{display:inline-flex;justify-self:start;max-width:100%;overflow-x:auto;scrollbar-width:none;background:var(--fill);border-radius:99px}.seg>*{position:relative;display:inline-flex;align-items:center;gap:.5rem;min-height:var(--ctl);padding:0 .75rem;font-weight:600;color:var(--dim);background:none padding-box;border:4px solid #0000;border-radius:99px;white-space:nowrap;cursor:pointer}.seg>:hover{color:var(--ink)}.seg input{position:absolute;inset:0;width:100%;height:100%;opacity:0;cursor:pointer}.seg>:is(:has(:checked),[aria-selected=true]){color:var(--ink);background-color:light-dark(#fff,#45454e)}.seg>:has(:focus-visible){outline:2px solid var(--blue)}
.opts{display:grid;gap:.5rem}.opt{display:flex;gap:.75rem;align-items:flex-start;padding:1rem 1rem;background:var(--pane);border-radius:16px;cursor:pointer}.opt input{margin-top:.125rem}.opt:has(:checked){background:var(--fill);box-shadow:inset 0 0 0 2px var(--ink)}.opt b{display:block;font-weight:650}
/* What stands on a pane is a shade darker, so that it still shows. */
.panel,.ask,.two>.menu,#list,#side{--fill:light-dark(#e8e8ec,#303036);--fill2:light-dark(#dcdce1,#3c3c44)}
.panel{display:grid;gap:1rem;padding:1.25rem 1.25rem;background:var(--pane);border-radius:24px}
details>summary{display:flex;align-items:center;justify-content:space-between;gap:.75rem;padding:.75rem 0;font-weight:600;cursor:pointer;list-style:none}details>summary::-webkit-details-marker{display:none}details>summary::after{content:"";flex:none;width:.5rem;height:.5rem;margin-right:.25rem;border:solid var(--dim);border-width:0 2px 2px 0;rotate:45deg;translate:0 -.15rem;transition:rotate .15s}details[open]>summary::after{rotate:225deg;translate:0 .1rem}details>.in2{display:grid;gap:.75rem;padding:.25rem 0 1rem}.folds>details{border-top:1px solid var(--line)}.folds>details:last-child{border-bottom:1px solid var(--line)}
ul.dots,ol.dots{display:grid;gap:.5rem;padding-left:1.25rem}table{border-collapse:collapse;width:100%}th{font-weight:600;color:var(--dim);font-size:.875rem}td,th{text-align:left;padding:.5rem .5rem .5rem 0;vertical-align:top}
.st{min-height:1.5em}.st:empty{display:none}.acts{display:flex;flex-wrap:wrap;gap:.5rem}
dialog{width:min(32rem,calc(100vw - 2rem));max-height:min(46rem,88dvh);padding:0;color:var(--ink);background:var(--raise);border:0;border-radius:24px;box-shadow:var(--edge),0 20px 60px #0005;overflow:auto;overscroll-behavior:contain}dialog::backdrop{background:#0006;backdrop-filter:blur(3px)}dialog>.box{display:grid;gap:1.25rem;padding:1.25rem 1.5rem 1.5rem}dialog .head{display:flex;align-items:center;justify-content:space-between;gap:1rem;margin:-.25rem -.5rem -.25rem 0}dialog .foot{display:flex;flex-wrap:wrap;justify-content:space-between;gap:.5rem;margin-top:.25rem}dialog .foot>:only-child{margin-left:auto}
[popover]{border:0;color:var(--ink);background:var(--thick);backdrop-filter:blur(20px) saturate(1.8);box-shadow:var(--edge),var(--lift)}
.empty{display:grid;justify-items:center;align-content:center;gap:.5rem;padding:3rem 1rem;text-align:center;color:var(--dim)}.empty img{width:5.5rem;height:5.5rem;margin-bottom:.5rem;border-radius:24px}.empty b{color:var(--ink);font-size:1.25rem}.empty .btn,.empty button{margin-top:.75rem}
.two{display:grid;grid-template-columns:19rem minmax(0,1fr);min-height:100%}.two>.menu{position:sticky;top:.5rem;height:calc(100dvh - 1rem);overflow-y:auto;scrollbar-width:none;margin:.5rem 0 0 .5rem;padding:1.5rem .75rem;background:var(--pane);border-radius:24px}.menu .h1{font-size:1.75rem;line-height:1.25;font-weight:700;margin:0 0 1rem .5rem}.menu a,.menu button{display:flex;align-items:center;justify-content:flex-start;gap:.75rem;width:100%;min-height:3.5rem;padding:.5rem .75rem;color:var(--ink);background:none;border-radius:16px;font-weight:600;text-align:left}.menu :is(a,button):hover{background:var(--fill);text-decoration:none}.menu a[aria-current]{background:var(--fill2)}.menu svg{color:var(--dim)}.menu .hint{font-weight:400}.menu hr{height:1px;margin:.75rem .5rem;border:0;background:var(--line)}.menu .plain{min-height:2.75rem;color:var(--dim)}
@media(max-width:1040px){.two{display:block}.two>.menu{padding:2.5rem 1.25rem 3rem;position:static;height:auto;background:none;max-width:44rem;margin:0 auto}.menu a:hover{background:var(--pane)}.menu a>svg:last-child{margin-left:auto}body:not(.index) .two>.menu,body.index .two>.page{display:none}.up{display:inline-flex}.menu a[aria-current]{background:none}}
@media(min-width:1041px){.menu a>svg:last-child{display:none}}
@media(min-width:720px){:root{--gut:1.5rem}}
@media(max-width:719px){.seg{flex-wrap:wrap;border-radius:24px}}
@media(max-width:719px),(pointer:coarse){:root{--ctl:2.75rem;--ctl-s:2.75rem}}
@media(max-width:719px){:root{--rail:calc(4.7rem + env(safe-area-inset-bottom,0px))}body{grid-template:minmax(0,1fr)/minmax(0,1fr)}.rail{position:fixed;z-index:5;inset:auto var(--gut) calc(.5rem + env(safe-area-inset-bottom,0px));flex-direction:row;gap:0;margin:0;padding:.25rem .5rem;border-radius:99px;background:var(--thick);backdrop-filter:blur(20px) saturate(1.8);box-shadow:var(--edge),var(--lift)}body:not(.bare) main:not(:has(#rooms)){mask:linear-gradient(#000 calc(100% - var(--rail) + .6rem),#0000)}.page{padding:1.5rem 1rem calc(var(--rail) + 2rem);gap:2rem}.two>.menu{padding:1.5rem .5rem calc(var(--rail) + 1rem)}.rail .mark{display:none}.rail a:not(.mark){flex:1;padding:.25rem 0 .25rem}.rail a[aria-current]{background:none}.rail a[aria-current] svg{padding:0 1rem;width:3.4rem;background:light-dark(#00000014,#ffffff24);border-radius:99px;height:1.75rem}.rail svg{height:1.75rem}.rail b{top:.1rem}
dialog{width:100vw;max-width:100vw;max-height:90dvh;margin:auto 0 0;border-radius:24px 24px 0 0}dialog>.box{padding:1.25rem 1.25rem calc(1.5rem + env(safe-area-inset-bottom,0px))}}
body.bare{display:block;height:auto;min-height:100dvh}body.bare main{max-width:27rem;margin:0 auto;padding:clamp(2.5rem,12vh,5rem) 1.25rem 3rem;overflow:visible;display:grid;gap:1.5rem}body.bare .logo{width:4.5rem;height:4.5rem;border-radius:24px}body.bare form{display:grid;gap:1rem}body.bare button.main{min-height:3rem}
@media(prefers-reduced-motion:no-preference){@view-transition{navigation:auto}::view-transition-group(*),::view-transition-old(*),::view-transition-new(*){animation-duration:.14s}}
@media(prefers-reduced-motion:reduce){*{transition:none!important}}
`;

/** What a page's frame says around it: where one is, and how many things wait. */
export interface Frame { lang: Lang; nonce: string; at: "rooms" | "inbox" | "services" | "settings"; /** Things that wait for the user. */ waiting: number; /** Posts of the rooms not read yet. */ unread: number; hub: boolean; /** False: opened from a link an assistant was given, which can only enter keys. */ full: boolean }

const HEAD = (lang: Lang, title: string, css: string): string => `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,interactive-widget=resizes-content">`
  + `<meta name="referrer" content="no-referrer"><meta name="color-scheme" content="light dark"><title>${esc(title)} - ${esc(BRAND.product)}</title>${ICON_LINKS}<style>${STYLE}${css}</style></head>`;

/** A page with the menu: `body` goes into <main>, `cls` on the body element. */
export function frame(f: Frame, title: string, body: string, o: { script?: string; css?: string; cls?: string } = {}): string {
  const w = words(f.lang);
  const link = (at: Frame["at"], href: string, label: string, n = 0): string => `<a href="${href}"${at === f.at ? ' aria-current="page"' : ""}>${ICON[at]}<span>${esc(label)}</span>${n > 0 ? `<b>${n > 99 ? "99+" : n}</b>` : ""}</a>`;
  const nav = `<nav class="rail" aria-label="${esc(BRAND.product)}"><a class="mark" href="/rooms" aria-label="${esc(BRAND.product)}"><img src="/apple-touch-icon.png${ICON_V}" alt="" width="44" height="44"></a>`
    + link("rooms", "/rooms", w("대화", "Chat"), f.at === "rooms" ? 0 : f.unread) + link("inbox", "/inbox", w("확인", "To do"), f.waiting) + link("services", "/services", w("서비스", "Services")) + link("settings", "/settings", w("설정", "Settings")) + `</nav>`;
  return `${HEAD(f.lang, title, o.css ?? "")}<body${o.cls ? ` class="${o.cls}"` : ""}>${nav}<main>${body}</main><script nonce="${esc(f.nonce)}">${TIME_SCRIPT}${o.script ?? ""}</script></body></html>`;
}

/** A page without the menu: signing in, approving an app, a message. */
export function bare(lang: Lang, title: string, body: string, nonce: string, script = "", css = ""): string {
  return `${HEAD(lang, title, css)}<body class="bare"><main><img class="logo" src="/apple-touch-icon.png${ICON_V}" alt="" width="72" height="72">${body}</main>${script ? `<script nonce="${esc(nonce)}">${script}</script>` : ""}</body></html>`;
}

/** The round first letter of an AI or an app (`sq`: of a service), in a colour that stays the same for a name. */
export const face = (name: string, sq = false): string => `<span class="face c${[...name].reduce((n, c) => (n * 31 + c.codePointAt(0)!) % 7, 0)}${sq ? " sq" : ""}" aria-hidden="true">${esc(([...name.trim()][0] ?? "?").toUpperCase())}</span>`;

/** The icon of an app that takes part in the rooms (rooms/faces.ts). */
export const appIcon = (member: string, at: number): string => `<img class="face" alt="" src="/api/rooms/face?id=${esc(member)}&amp;at=${at}">`;

/** A dialog of the page; a button with data-open="<id>" opens it (DIALOG_SCRIPT). */
export const dialog = (lang: Lang, id: string, title: string, body: string): string => `<dialog id="${esc(id)}" aria-labelledby="${esc(id)}-t"><div class="box"><div class="head"><h2 id="${esc(id)}-t">${esc(title)}</h2><button type="button" class="ico" data-close aria-label="${esc(words(lang)("닫기", "Close"))}">${ICON.x}</button></div>${body}</div></dialog>`;
export const DIALOG_SCRIPT = `
document.addEventListener("click", (e) => {
  const open = e.target.closest?.("[data-open]"), close = e.target.closest?.("[data-close]");
  if (open) document.getElementById(open.dataset.open)?.showModal();
  else if (close) close.closest("dialog").close();
  // A press beside the box closes it, as on a phone.
  else if (e.target.tagName === "DIALOG") { const r = e.target.getBoundingClientRect(); if (e.clientY < r.top || e.clientY > r.bottom || e.clientX < r.left || e.clientX > r.right) e.target.close(); }
});
`;

/** JSON inside a script element: "<" cannot end it. */
export const inScript = (v: unknown): string => JSON.stringify(v).replace(/</g, "\\u003c");
