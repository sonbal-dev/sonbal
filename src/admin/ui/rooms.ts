// The rooms (design 2026-12-27-new-web): the conversation has the page; the list of rooms and what belongs to
// one (its note, tasks, files and AIs) stand beside it where there is room and slide in over it where there is not.
// Posts are written by AIs and hold what they read elsewhere: the script puts them in as text nodes, never as HTML.
import { BRAND } from "../../brand.js";
import { esc, ICON_V } from "../pages.js";
import { frame, ICON, inScript, words, type Frame } from "./frame.js";

const text = (w: (ko: string, en: string) => string) => ({
  rooms: w("대화", "Chat"), newRoom: w("새 방", "New room"), find: w("글과 파일 찾기", "Find posts and files"), noHits: w("찾은 글이 없습니다", "No post has these words"), noRooms: w("아직 방이 없습니다", "No rooms yet"), ais: w("AI 설정", "AI settings"),
  noRoomsHint: w("쓰시는 AI에게 \"다른 AI한테 물어봐 줘\"라고 하거나 방을 만드세요.", "Tell one of your AIs to ask another one, or make a room."), start: w("대화할 AI를 켜세요", "Switch on the AIs that may talk"), startHint: w("켠 AI끼리 대화하고, 파일을 나누고, 일을 맡깁니다.", "They then talk to each other, share files and hand over work."),
  noAis: w("연결된 AI가 없습니다.", "No AI is connected yet."), connect: w("AI 연결하기", "Connect an AI"), off: w("대화방이 꺼져 있습니다", "The rooms are switched off"), turnOn: w("켜기", "Switch on"),
  about: w("방 정보", "About this room"), note: w("안내문", "Note"), noteAdd: w("안내문 쓰기", "Write a note"), noteHint: w("목적, 규칙, 정해진 것을 적으면 AI가 방을 읽을 때마다 함께 받습니다.", "Its purpose, rules and what was decided. Every AI gets it when it reads the room."), noteWas: w("바꾸기 전 글 가져오기", "Bring back the words before"),
  tasks: w("할 일", "Tasks"), ended: w("끝난 일 {n}개", "Ended ({n})"), files: w("파일", "Files"), moreFiles: w("모두 보기", "Show all"), members: w("참여한 AI", "AIs here"), change: w("바꾸기", "Change"), rename: w("이름 바꾸기", "Rename"), pause: w("AI끼리 깨우기 멈추기", "Stop the AIs waking each other"), goOn: w("계속하기", "Go on"), paused: w("AI끼리 서로 깨우지 않습니다.", "The AIs do not wake each other now."),
  delRoom: w("방 삭제", "Delete room"), delRoomAsk: w("이 방의 글과 파일을 모두 삭제할까요?", "Delete all posts and files of this room?"), delPostAsk: w("이 글을 삭제할까요?", "Delete this post?"), forever: w("되돌릴 수 없습니다.", "This cannot be undone."),
  say: w("메시지", "Message"), sayAt: w("메시지 (AI를 고르지 않으면 조용히 남습니다)", "Message (choose no AI and it stays quiet)"), sayQuiet: w("조용히 남길 메시지", "A quiet message"), send: w("보내기", "Send"), attach: w("파일 첨부", "Attach files"), asTask: w("할 일로 맡기기", "Give it as a task"), call: w("AI 부르기", "Call an AI"), everyone: w("모두", "Everyone"), only: w("부른 AI에게만 보이기", "Only they see it"),
  you: w("나", "You"), gone: w("나간 AI", "an AI that left"), system: BRAND.product, relayed: w("내 말을 전함", "passing on your words"), edited: w("수정됨", "edited"), editedByMe: w("내가 수정함", "edited by you"), onlySee: w("{who}만 볼 수 있음", "Only {who} can see this"), sealed: w("모두 답할 때까지 다른 AI에게 가려져 있음", "Hidden from the other AIs until all have answered"),
  reply: w("답글", "Reply"), replyTo: w("{who}에게 답글", "Replying to {who}"), ok: w("확인했다고 표시", "Mark as seen"), toTask: w("할 일로 맡기기", "Make it a task"), copyText: w("글 복사", "Copy text"), edit: w("수정", "Edit"), editing: w("글 수정", "Editing your post"), del: w("삭제", "Delete"), actions: w("이 글로 할 일", "What to do with this post"), read: w("읽음 {who}", "Read by {who}"), unread: w("아직 안 읽음 {who}", "Not read yet by {who}"), about1: w("{who}({time}쯤 확인)", "{who} (looks at about {time})"), onOpen: w("{who}(직접 열 때 봄)", "{who} (when you open it)"), sleeps: w("{who}(깨어나지 않음)", "{who} (does not wake)"),
  state: { open: w("대기", "Waiting"), doing: w("하는 중", "In progress"), done: w("끝", "Done"), stuck: w("막힘", "Stuck"), cancelled: w("취소됨", "Cancelled") }, stage: { answers: w("각자 답하는 중", "Answering one by one"), rebuttal: w("반론하는 중", "Raising objections"), conclusion: w("결론 쓰는 중", "Writing the conclusion") },
  waitFor: w("{who} 기다리는 중", "Waiting for {who}"), notTaken: w("{who}: 읽었지만 맡지 않음", "{who}: read it, has not taken it"), sayThere: w("앱이 확인을 기다릴 수 있습니다. {who} 앱을 열어 보세요.", "The app may be waiting for your word. Open {who}."), result: w("결과 보기", "See the result"), conclusion: w("결론 보기", "See the conclusion"), cancelTask: w("취소", "Cancel"), cancelled: w("취소했습니다.", "Cancelled."), older: w("이전 글 보기", "Older posts"), all: w("모두 보기", "Show all"), noPosts: w("첫 메시지를 보내 보세요", "Send the first message"), failed: w("하지 못했습니다: ", "It did not work: "),
  name: w("이름", "Name"), create: w("만들기", "Create"), save: w("저장", "Save"), cancel: w("그만두기", "Cancel"), close: w("닫기", "Close"), back: w("뒤로", "Back"),
  now: w("새 글을 바로 봄", "Sees new posts at once"), every: w("약 {time}마다 확인함", "Looks about every {time}"), min: w("{n}분", "{n} min"), hour: w("{n}시간", "{n} h"), late: w("부른 글을 {time}째 읽지 않음", "Has not read a post to it for {time}"), setting: w("설정하는 중", "Being set up"), need: w("직접 열 때만 새 글을 봄", "Sees new posts only when you open it"), offNow: w("꺼짐", "Off"), mute: w("허용한 도구에 대화방이 없음", "What it may use leaves out the rooms"), others: w("그 밖의 연결 {n}개", "Other connections ({n})"),
  need1: w("스스로 새 글을 확인하게 하기", "Have it look for new posts by itself"), needHint: w("{who}에게 이 말을 한 번 보내세요.", "Send this once to {who}, in its own app."), copy: w("복사", "Copy"), copied: w("복사함", "Copied"), lastHere: w("마지막 접속 {when}", "Last here {when}"), never: w("아직 온 적 없음", "Not here yet"), hide: w("목록에서 빼기", "Take off the list"),
  byAi: w("Sonbal 대화방에 새 글이 오면 바로 알 수 있게 설정해 줘. 그게 안 되면 가장 짧은 간격으로 스스로 확인하게 해 줘. 답을 바라는 글에는 나에게 묻지 말고 방에 답하고, 맡긴 일은 해 줘. 방법은 Sonbal의 room 도구를 watch: true로 부르면 나와.", "Set yourself up to notice new posts in the Sonbal rooms at once, or else to look by yourself as often as you can. When a post asks you for an answer, give it in the room without asking me first, and do the work you are given there. Sonbal's room tool says how when called with watch: true."),
  latest: w("최근 글로", "To the latest post"),
  pic: w("그림 바꾸기", "Change the picture"), picBack: w("앱 아이콘으로", "Use the app's icon"), noPic: w("이 파일은 그림으로 열 수 없습니다.", "This file does not open as a picture."),
  byLine: w("채팅창에 한 줄 넣어 깨우기", "Wake it by a line in its chat"), byLineHint: w("새 글이 오면 Sonbal이 이 AI의 채팅창에 '대화방에 새 글이 있으니 확인해 줘'라고 대신 보냅니다. PC가 켜져 있어야 합니다. 자동 입력을 막는 앱도 있으니 그 앱의 약관을 확인하세요.", "When a post comes, Sonbal sends one line in this AI's chat for you, asking it to look. The PC must be on. Some apps do not allow typing by a program: check the app's terms."),
  where: w("쓰는 곳", "Where you use it"), inWeb: w("웹 채팅", "A chat on the web"), inApp: w("PC 프로그램", "A program on the PC"), chatUrl: w("채팅 주소", "Address of the chat"), chatUrlHint: w("그 대화를 연 채로 주소창의 주소를 복사하세요.", "Open that chat and copy the address from the browser."), appWin: w("프로그램", "Program"), appHint: w("프로그램에서 AI와의 대화를 연 채로 고르세요. 다른 대화가 열려 있을 때는 보내지 않습니다.", "Have the chat with the AI open in it. Nothing is sent while another chat is open."), noWin: w("열린 프로그램을 찾지 못했습니다.", "No open program was found."), look: w("찾는 중", "Looking"), startIt: w("꺼져 있으면 켜기", "Open it when it is closed"), onPc: w("PC", "PC"),
  tryOn: w("시험하고 켜기", "Try and switch on"), again: w("다시 시험하기", "Try again"), stopIt: w("그만 쓰기", "Stop using it"), sending: w("보내는 중. 길면 1분쯤 걸립니다.", "Sending. It may take a minute."), sentWait: w("보냈습니다. AI가 방을 읽는지 보고 있습니다.", "Sent. Watching whether the AI reads the room."), sentRead: w("{n}초 만에 방을 읽었습니다.", "It read the room after {n} s."), sentNot: w("보냈지만 1분 동안 방을 읽지 않았습니다. 채팅창에서 AI의 답을 확인하세요.", "Sent, but it did not read the room within a minute. See what it answered in its chat."), unsafe: w("이 프로그램은 어느 대화가 열려 있는지 알려 주지 않습니다. 다른 대화가 열려 있으면 그곳에 보내질 수 있습니다.", "This program does not tell which chat is open. With another chat open, the line may go there."),
  lineTo: w("{where}에 한 줄을 넣어 깨웁니다.", "Woken by a line in {where}."), lineOff: w("세 번 이어서 실패해 쉬고 있습니다.", "It failed three times in a row and rests."), lineLast: w("지난번에 보내지 못했습니다: ", "Not sent the last time: "),
  why: { draft: w("입력칸에 쓰던 글이 있음", "there is unsent text in the box"), in_use: w("그 창을 쓰는 중이었음", "you were using that window"), other_chat: w("다른 대화나 로그인 화면이 열려 있음", "another chat or a sign-in page is open"), no_box: w("입력칸을 찾지 못함", "no text box was found"), not_running: w("프로그램이 꺼져 있음", "the program is closed"), not_started: w("프로그램을 켜지 못함", "the program could not be opened"), not_as_written: w("글이 그대로 들어가지 않음", "the text did not go in as written"), not_sent: w("보내기가 되지 않음", "the app did not send it"), no_browser: w("PC의 브라우저를 쓸 수 없음", "the PC's browser cannot be used"), locked: w("PC 화면이 잠겨 있음", "the PC's screen is locked"), offline: w("PC가 연결되어 있지 않음", "the PC is not connected"), failed: w("알 수 없는 오류", "an unknown error") },
  byUrl: w("앱이 준 호출 주소로 깨우기", "Wake it by an address the app gave you"), byUrlHint: w("앱이 준 주소나 curl 명령을 그대로 붙여 넣으세요.", "Paste the address, or its whole curl command."), token: w("토큰 (따로 받았을 때만)", "Token (only if it came apart)"), address: w("주소", "Address"), tryIt: w("깨워 보기", "Try it"), woke: w("깨웠습니다.", "It was woken."), notWoke: w("깨우지 못했습니다: ", "It could not be woken: "), remove: w("지우기", "Remove"), using: w("{host}(으)로 깨웁니다.", "Woken through {host}."),
});

const CSS = `
main:has(#rooms){overflow:hidden;display:flex;flex-direction:column}
#rooms{flex:1;min-height:0;display:grid;grid-template-columns:minmax(0,1fr)}
#list,#side{flex-direction:column;gap:1rem;height:auto;max-height:none;margin:.5rem;padding:1rem .75rem;border-radius:24px;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin}#list:popover-open,#side:popover-open{display:flex}
#list{inset:0 auto 0 0;width:min(21rem,86vw)}#side{inset:0 0 0 auto;width:min(24rem,calc(100vw - 1rem));gap:2rem;padding:1.25rem 1.25rem 2rem}[popover]::backdrop{background:none}#list::backdrop,#side::backdrop{background:light-dark(#0000002e,#0006)}
#list header,#side>header{display:flex;align-items:center;justify-content:space-between;gap:.5rem}#list .h1{font-size:1.75rem;line-height:1.25;font-weight:700;padding-left:.5rem}
.find{position:relative}.find svg{position:absolute;left:.75rem;top:0;bottom:0;margin:auto;width:1.2rem;height:1.2rem;color:var(--dim)}.find input{padding-left:2.5rem!important}
#names{display:grid;grid-template-columns:minmax(0,1fr);gap:.125rem;align-content:start;flex:1}#names button{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:0 .75rem;padding:.5rem .75rem;text-align:left;font-weight:400;background:none;border-radius:16px}#names button:hover{background:var(--fill)}#names button[aria-current]{background:var(--fill2)}#names b{font-weight:650}#names :is(b,span){overflow:hidden;text-overflow:ellipsis;white-space:nowrap}#names :is(span,time){color:var(--dim);font-size:.875rem}#names i{justify-self:end;min-width:1.35rem;padding:0 .25rem;border-radius:99px;background:var(--blue);color:var(--bg);font-style:normal;font-size:.75rem;font-weight:700;line-height:1.35rem;text-align:center}#names p{padding:.5rem .75rem;color:var(--dim)}
#conv{display:flex;flex-direction:column;min-width:0;min-height:0;position:relative}
#over{position:absolute;z-index:1;inset:0 var(--bar,0px) auto 0;display:grid;grid-template-columns:minmax(0,1fr);gap:.5rem;padding:.5rem var(--gut) 0;pointer-events:none}#over>*{width:100%;max-width:52rem;margin-inline:auto}#over>*,#head>*{pointer-events:auto}#head{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem;pointer-events:none}#over :is(#pick,#jobs,#about,#pin){background:var(--glass);backdrop-filter:blur(12px) saturate(1.8);box-shadow:var(--edge),var(--low)}#over :is(#pick,#jobs,#about,#pin):hover{background:var(--thick)}#pick{flex:1 1 7rem;min-width:0;max-width:max-content;min-height:var(--ctl);padding:.25rem 1rem;gap:.5rem;font-size:1rem;font-weight:700;margin-right:auto}#pick span{overflow:hidden;text-overflow:ellipsis}#pick svg{width:1.2rem;height:1.2rem;color:var(--dim)}#pick i{flex:none;width:.6rem;height:.6rem;border-radius:50%;background:var(--blue)}
#jobs{flex:none}#about{flex:none;padding:.25rem .5rem;gap:0}#about .face{width:1.85rem;height:1.85rem;font-size:.75rem;box-shadow:0 0 0 2px var(--bg)}#about .face+.face{margin-left:-.5rem}#about small{margin-left:.25rem;font-size:.875rem;color:var(--dim)}
#stop{display:flex;align-items:center;justify-content:space-between;gap:1rem;padding:.5rem .5rem .5rem 1rem;border-radius:24px;box-shadow:var(--low)}#stop button{min-height:var(--ctl-s);background:none;color:inherit;text-decoration:underline;text-underline-offset:3px}
#pin{display:flex;justify-content:flex-start;gap:.5rem;min-width:0;min-height:var(--ctl);padding:.25rem 1rem;font-weight:400;text-align:left}#pin span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}#pin svg{width:1.1rem;height:1.1rem;color:var(--dim)}
#flow{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:0 var(--gut);scrollbar-width:thin;scrollbar-color:var(--fill2) transparent;scroll-padding-block:var(--over,5rem) var(--say,5rem);mask:linear-gradient(#0000 calc(var(--over,5rem) - 2.2rem),#0005 calc(var(--over,5rem) - .7rem),#000 calc(var(--over,5rem) + .5rem),#000 calc(100% - 1.6rem),#0000) no-repeat 0 0/calc(100% - 12px) 100%,linear-gradient(#000,#000) no-repeat 100% 0/12px 100%}#posts{max-width:52rem;min-height:100%;margin:0 auto;padding:calc(var(--over,5rem) + .5rem) 0 calc(var(--say,5rem) + .5rem);display:flex;flex-direction:column;justify-content:flex-end}#posts:has(.empty){justify-content:center}
.day{margin:1.5rem 0 .75rem;color:var(--dim);font-size:.875rem;font-weight:600;text-align:center}.sys{padding:.5rem 1rem;color:var(--dim);font-size:.875rem;text-align:center}
.p{position:relative;display:grid;grid-template-columns:2.5rem minmax(0,1fr);gap:0 .75rem;padding:.25rem 0;margin-top:1.25rem;scroll-margin:5rem;border-radius:12px}.p.same{margin-top:.125rem}.p>.b{grid-column:2;min-width:0;display:grid;justify-items:start;gap:.5rem;grid-template-columns:minmax(0,1fr)}
.p .h{display:flex;flex-wrap:wrap;align-items:baseline;gap:0 .5rem}.p .h b{font-weight:650}.p .h :is(time,span){color:var(--dim);font-size:.875rem}
.p.me{display:flex;flex-direction:column;align-items:flex-end;gap:.25rem;margin-top:1.25rem}.p.me.same{margin-top:0}.p.me .t,.p.me .q2{max-width:min(85%,38rem);padding:.5rem 1rem;background:var(--mine);border-radius:16px 16px 4px 16px}.p.me .q2{padding:.25rem 1rem;border-radius:12px}
.p .t{line-height:1.6;white-space:pre-wrap;max-width:100%}.p .t pre{margin:.5rem 0;white-space:pre}.p.me .t pre{background:color-mix(in srgb,var(--mine),var(--ink) 7%)}.p .t code{padding:.125rem .25rem;background:var(--fill);border-radius:4px}.p.me .t code{background:color-mix(in srgb,var(--mine),var(--ink) 7%)}.p .t.long{max-height:24rem;overflow:hidden;mask-image:linear-gradient(#000 80%,transparent)}.p .at{color:var(--blue);font-weight:650}
.p .q2:hover{color:var(--ink)}.p .q2{display:block;min-height:0;max-width:100%;padding:.25rem .75rem;overflow:hidden;text-overflow:ellipsis;font-weight:400;font-size:.875rem;color:var(--dim);background:var(--fill);border-radius:12px;text-align:left}
.p .lk{display:flex;align-items:center;gap:.25rem;color:var(--dim);font-size:.875rem}.lk svg{width:1rem;height:1rem}
.file{min-height:var(--ctl);display:inline-flex;align-items:center;gap:.5rem;max-width:100%;padding:.5rem 1rem .5rem .75rem;color:var(--ink);background:var(--fill);border-radius:16px;font-weight:600}.file:hover{background:var(--fill2);text-decoration:none}.file svg{color:var(--dim)}.file span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.file small{color:var(--dim);font-size:.875rem;font-weight:400;flex:none}.fs{display:flex;flex-wrap:wrap;gap:.5rem;max-width:100%}
.job{display:flex;flex-wrap:wrap;align-items:center;gap:.25rem .75rem;width:fit-content;max-width:100%;padding:.5rem .5rem .5rem 1rem;background:var(--pane);border-radius:16px;font-size:.875rem;color:var(--dim)}.job b{font-weight:650;color:var(--ink)}.job b.done{color:var(--ok)}.job b.stuck{color:var(--red)}.job button{min-height:var(--ctl-s);padding:.125rem .75rem;font-size:.875rem;background:none;color:var(--blue)}.job button:hover{background:var(--fill)}.job:not(:has(button)){padding-right:1rem}
.ch{display:flex;flex-wrap:wrap;gap:.5rem;margin-top:.125rem}.ch button{background:none;box-shadow:inset 0 0 0 1.5px var(--ink)}.ch button:hover{background:var(--fill)}.ch button:disabled{box-shadow:inset 0 0 0 1px var(--line)}.ch button.on{opacity:1;color:var(--bg);background:var(--ink)}
.by{display:flex;flex-wrap:wrap;gap:0 .75rem;color:var(--dim);font-size:.875rem}.by b{display:inline-flex;align-items:center;gap:.25rem;font-weight:600;color:var(--ok)}.p.me .by{justify-content:flex-end}.by svg{width:1rem;height:1rem}
.p.hit{background:var(--fill);box-shadow:0 0 0 .5rem var(--fill)}
.tools{position:absolute;top:-.4rem;right:0;display:flex;padding:.125rem;background:var(--thick);backdrop-filter:blur(12px) saturate(1.8);border-radius:99px;box-shadow:var(--edge),var(--low);opacity:0;pointer-events:none}.p.me .tools{top:-1.6rem}.tools button{width:2.25rem;min-height:var(--ctl-s);padding:0;background:none;color:var(--dim);border-radius:99px}.tools button:hover{color:var(--ink);background:var(--fill)}.tools svg{width:1.2rem;height:1.2rem}.p:is(.open,:focus-within) .tools{opacity:1;pointer-events:auto}@media(hover:hover){.p:hover .tools{opacity:1;pointer-events:auto}}@media(hover:none){.tools button{width:3rem}.p.open{background:var(--pane);box-shadow:0 0 0 .5rem var(--pane)}.p.me.open{background:none;box-shadow:none}.tools{top:-2.2rem}.p.me .tools{top:-2.5rem}}
#acts,#call{margin:0;padding:.5rem;border-radius:24px;min-width:13rem}#acts{position:fixed;inset:auto}#acts button{display:flex;justify-content:flex-start;gap:.75rem;width:100%;min-height:2.75rem;padding:.5rem .75rem;font-weight:500;background:none;border-radius:16px}#acts button:is(:hover,:focus-visible){background:light-dark(#0000000f,#ffffff1c)}#acts svg{color:var(--dim)}#acts .no svg{color:inherit}
#say{position:absolute;inset:auto var(--bar,0px) 0 0;padding:0 var(--gut) .75rem;pointer-events:none}#say>*{pointer-events:auto}#say>.b2{max-width:52rem;margin:0 auto;padding:.25rem;border-radius:24px}
#say>.b2{background:var(--glass);backdrop-filter:blur(12px) saturate(1.8);box-shadow:var(--edge),var(--lift)}#say>.b2:focus-within{box-shadow:var(--edge),0 0 0 1px light-dark(#00000030,#ffffff30),0 14px 40px -6px light-dark(#0f172a4d,#000d)}
#down{position:absolute;left:calc(50% - var(--bar,0px)/2 - var(--ctl)/2);bottom:calc(var(--say,8rem) + .5rem);width:var(--ctl);min-height:var(--ctl);border-radius:50%;color:var(--ink)}#down i{position:absolute;top:.05rem;right:.05rem;width:.7rem;height:.7rem;border-radius:50%;background:var(--blue)}#down:hover{background:color-mix(in srgb,var(--g) 85%,#0000)}
#say .ln{display:flex;align-items:flex-end;gap:.125rem}#say textarea{flex:1;min-width:0;min-height:var(--ctl);max-height:13rem;padding:calc((var(--ctl) - 1.5rem)/2) .5rem;resize:none;background:none;outline:0}#say .ico{flex:none;border-radius:50%;width:var(--ctl);color:var(--dim)}#say .ico:hover{background:light-dark(#0000000f,#ffffff1c)}#say #send{color:var(--bg);background:var(--ink)}#say #send:disabled{color:var(--dim);background:light-dark(#00000012,#ffffff17);opacity:1}
#toks{display:flex;flex-wrap:wrap;gap:.5rem;padding:.25rem .5rem .25rem}#toks button{min-height:2rem;padding:.125rem .5rem .125rem .75rem;gap:.25rem;font-size:.875rem;background:light-dark(#ffffffb8,#ffffff14);border-radius:99px;max-width:100%}#toks button span{overflow:hidden;text-overflow:ellipsis}#toks svg{width:1rem;height:1rem;color:var(--dim)}
#who{display:flex;gap:.5rem;padding:.125rem 1.5rem .25rem .5rem;overflow-x:auto;scrollbar-width:none;mask:linear-gradient(90deg,#000 calc(100% - 1.4rem),#0000)}#who button{flex:none;max-width:12rem;min-height:var(--ctl-s);padding:.125rem .75rem;gap:.25rem;font-size:.875rem;color:light-dark(#4b4b54,#c3c3cc);background:light-dark(#ffffffb8,#ffffff14);border-radius:99px;box-shadow:inset 0 0 0 1px light-dark(#0000000d,#ffffff12)}#who button span{overflow:hidden;text-overflow:ellipsis}#who button:hover{color:var(--ink)}#who button[aria-pressed=true]{color:var(--bg);background:var(--ink)}#who svg{width:1rem;height:1rem}#who hr{flex:none;width:1px;height:1.3rem;margin:auto .25rem;border:0;background:light-dark(#0000001f,#ffffff26)}
#call{inset:auto;position-anchor:--say;position-area:block-start;justify-self:start;margin-block-end:.5rem;width:min(21rem,calc(100vw - 1.5rem));max-height:60dvh;overflow-y:auto}#say>.b2{anchor-name:--say}
@media(max-width:719px),(pointer:coarse){#who button{border:4px solid #0000;background-clip:padding-box!important}#who{padding-block:0}}@supports not (position-area:block-start){#call{position:fixed;inset:auto auto 9rem 1rem}}
.pic{display:flex;align-items:center;gap:.75rem}.pic .face{width:3.2rem;height:3.2rem;font-size:1.25rem}
#call label{display:flex;align-items:center;gap:.75rem;min-height:3rem;padding:.25rem .75rem;border-radius:16px;cursor:pointer}#call label:hover,#call label.cur{background:light-dark(#0000000f,#ffffff1c)}#call label>div{flex:1;min-width:0;line-height:1.35}#call b{display:block;font-weight:600}#call small{color:var(--dim);font-size:.875rem}#call .face{width:2.1rem;height:2.1rem}
#err:not(:empty){max-width:52rem;margin:0 auto .5rem;padding:.5rem 1rem;color:var(--red);background:var(--redbg);border-radius:24px;box-shadow:var(--low)}
.line{display:grid;grid-template-columns:minmax(0,1fr);gap:1.25rem;padding-bottom:.5rem}.line .f{grid-template-columns:minmax(0,1fr)}.line .chk{display:flex;align-items:center;gap:.5rem}#about2{display:grid;grid-template-columns:minmax(0,1fr);gap:2rem}#side h2{font-size:1rem}#side section{gap:.5rem}#side section>header button{min-height:var(--ctl-s);padding:.125rem .5rem;font-size:.875rem;margin:-.25rem -.5rem -.25rem 0;color:var(--blue);background:none}#side section>header button:hover{background:var(--fill)}#side .t{white-space:pre-wrap;max-height:16rem;overflow-y:auto}#side .it{display:block;width:100%;padding:.5rem .75rem;margin:0 -.75rem;width:calc(100% + 1.5rem);text-align:left;white-space:normal;font-weight:400;background:none;border-radius:16px}#side .it:hover{background:var(--fill)}#side .it b{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;font-weight:600}#side .it span{color:var(--dim);font-size:.875rem}#side .it .stuck{color:var(--red)}#side .file{width:100%}#side .file span{flex:1}#side .ai{display:flex;align-items:center;gap:.75rem;padding:.25rem 0}#side .ai small{display:block;color:var(--dim);font-size:.875rem;line-height:1.35}#side .ai div{line-height:1.35}#side details>summary{padding:.25rem 0;color:var(--dim)}#side .end{display:grid;justify-items:start;gap:.125rem;margin-left:-.5rem}#side .end button{min-height:var(--ctl);padding:.125rem .5rem;background:none}#side .end button:hover{background:var(--fill)}
.ai-row{display:flex;align-items:center;gap:.75rem;min-height:4rem;padding:.5rem 0;border-top:1px solid var(--line)}.ai-row:first-child{border:0}.ai-row>button{flex:1;min-width:0;justify-content:flex-start;gap:.75rem;padding:.25rem .5rem;margin-left:-.5rem;text-align:left;background:none;white-space:normal;font-weight:400}.ai-row>button:hover{background:var(--fill)}.ai-row b{display:block;font-weight:650;line-height:1.35}.ai-row small{color:var(--dim);font-size:.875rem}.ai-row small.need{color:var(--warn)}.pickai{display:flex;align-items:center;gap:.75rem;min-height:3rem;cursor:pointer}.pickai b{flex:1;font-weight:600}
#first{display:grid;place-content:center;justify-items:center;padding:2rem 1.25rem;overflow-y:auto}#first>div{width:min(30rem,100%)}#first .empty{padding:0 0 1.5rem}
@media(min-width:1180px){#rooms{grid-template-columns:18.5rem minmax(0,1fr)}#rooms.side{grid-template-columns:18.5rem minmax(0,1fr) 21.5rem}#rooms:not(.side) #side{display:none}#list,#rooms.side #side{display:flex;position:static;width:auto;box-shadow:none;backdrop-filter:none;background:var(--pane)}#over #pick{pointer-events:none}#pick :is(svg,i){display:none}#list [data-shut],#side>header{display:none}}
@media(max-width:20em){#pin{display:none}}
@media(max-width:719px){body:has(#text:focus) .rail{display:none}#say{padding-bottom:calc(var(--rail) + .25rem)}body:has(#text:focus) #say{padding-bottom:.5rem}#first{padding-bottom:calc(var(--rail) + 1rem)}#about .face{width:1.7rem;height:1.7rem}.p.me .t{max-width:88%}}
`;

const SCRIPT = String.raw`
{
const T = JSON.parse(document.getElementById("words").textContent), I = JSON.parse(document.getElementById("icons").textContent), $ = (id) => document.getElementById(id), LANG = document.documentElement.lang;
const el = (tag, props = {}, ...kids) => { const e = document.createElement(tag); for (const [k, v] of Object.entries(props)) if (v !== undefined) { if (k in e) e[k] = v; else e.setAttribute(k, v); } e.append(...kids.flat().filter((x) => x != null && x !== false)); return e; };
const btn = (props, ...kids) => el("button", { type: "button", ...props }, ...kids);
const icon = (n) => { const t = document.createElement("template"); t.innerHTML = I[n]; return t.content.firstChild; };
const fill = (s, v) => s.replace(/\{(\w+)\}/g, (_, k) => v[k] ?? "");
const mq = matchMedia("(min-width:1180px)"), hover = matchMedia("(hover:hover)");
let S = { rooms: [], members: [], rev: "" }, at = null, posts = [], more = false, busy = false, openId = null;
let reply = null, editing = null, draft = "", picked = [], all = false, task = false, only = false, files = [];
const room = () => S.rooms.find((r) => r.id === at), member = (id) => S.members.find((m) => m.id === id);
const nameOf = (w) => w === "owner" ? T.you : w === "sonbal" ? T.system : member(w)?.name ?? T.gone, names = (l) => l.map(nameOf).join(", ");
const say = (m = "") => { $("err").textContent = m; };
const time = (ms) => new Date(ms).toLocaleTimeString(LANG, { hour: "numeric", minute: "2-digit" }), day = (ms) => new Date(ms).toLocaleDateString(LANG, { month: "long", day: "numeric", weekday: "short" }), date = (ms) => new Date(ms).toLocaleDateString(LANG, { month: "numeric", day: "numeric" });
const today = (ms) => day(ms) === day(Date.now()) ? time(ms) : date(ms);
const size = (n) => n < 1024 ? n + " B" : n < 1048576 ? Math.round(n / 1024) + " KB" : (n / 1048576).toFixed(1) + " MB";
const hash = (n) => { let h = 0; for (const c of n) h = (h * 31 + c.codePointAt(0)) % 7; return h; };
// The colour of a name, or the next free one when another AI that takes part has it already.
const colour = (w) => { const taken = new Map(); for (const m of S.members.filter((x) => x.on).sort((a, b) => (a.id < b.id ? -1 : 1))) { let h = hash(m.name); for (let i = 0; i < 7 && [...taken.values()].includes(h); i++) h = (h + 1) % 7; taken.set(m.id, h); } return taken.get(w) ?? hash(nameOf(w)); };
const letter = (w) => el("span", { className: "face c" + colour(w), ariaHidden: "true" }, [...nameOf(w)][0].toUpperCase());
const face = (w) => { const at = member(w)?.face; return at ? el("img", { className: "face", alt: "", src: "/api/rooms/face?id=" + w + "&at=" + at, onerror: (e) => e.target.replaceWith(letter(w)) }) : letter(w); };
const plain = (s) => s.replace(/\*\*|^#+ |\x60/gm, "").replace(/\s+/g, " ").trim();

async function api(path, body) {
  const r = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (r.status === 401) { location.reload(); throw new Error("signed out"); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? "HTTP " + r.status);
  return j;
}
const act = async (body) => { say(); try { const r = await api("/api/rooms", body); await load(); return r; } catch (e) { say(T.failed + e.message); } };

// Text from an AI: only text nodes, with code, bold and web addresses set apart.
function rich(text) {
  const out = el("div", { className: "t" });
  text.split(/^\x60{3}[^\n]*\n([\s\S]*?)^\x60{3}[ \t]*\n?/m).forEach((part, i) => {
    if (i % 2) { out.append(el("pre", {}, part.replace(/\n$/, ""))); return; }
    let last = 0;
    for (const m of part.matchAll(/\x60([^\x60\n]+)\x60|\*\*([^*\n]+)\*\*|(https?:\/\/[^\s<>"')\]]+)|^#{1,4} (.+)$/gm)) {
      out.append(part.slice(last, m.index)); last = m.index + m[0].length;
      if (m[1]) out.append(el("code", {}, m[1])); else if (m[2] ?? m[4]) out.append(el("strong", {}, m[2] ?? m[4]));
      else out.append(el("a", { href: m[3], target: "_blank", rel: "noopener noreferrer" }, m[3]));
    }
    out.append(part.slice(last));
  });
  return out;
}
const fileLink = (f) => el("a", { className: "file", href: "/api/rooms/file?id=" + f.id, download: f.name }, icon("clip"), el("span", {}, f.name), el("small", {}, size(f.size)));

// ---- a post
const live = (t) => t.state === "open" || t.state === "doing" || t.state === "stuck";
// Read more than two minutes ago and still nobody's: its app may have stopped to ask the user, who sees it only there.
const notTaken = (p) => (p.task.state === "open" && !p.task.review && !p.task.holder ? (p.to || []).filter((w) => w !== "owner" && p.read?.[w] !== undefined && Date.now() - Math.max(p.read[w], p.at) > 120000) : []);
function progress(p) {
  const t = p.task, idle = notTaken(p);
  const r = t.review, left = r && t.state === "open" && r.stage !== "conclusion" ? r.asked.filter((w) => !(r.stage === "answers" ? r.answers : r.rebuttals).includes(w)) : [];
  return { word: r && t.state === "open" ? T.stage[r.stage] : T.state[t.state], more: [t.holder && t.state !== "open" ? nameOf(t.holder) : "", left.length ? fill(T.waitFor, { who: names(left) }) : "", idle.length ? fill(T.notTaken, { who: names(idle) }) : "", live(t) && t.progress ? t.progress.text : ""].filter(Boolean) };
}
function jobLine(p) {
  const t = p.task, g = progress(p);
  return el("div", { className: "job" }, el("b", { className: t.state }, g.word), g.more.map((x) => el("span", {}, x)), notTaken(p).length ? el("small", {}, fill(T.sayThere, { who: names(notTaken(p)) })) : null, t.note ? btn({ onclick: () => jump(t.note) }, t.review && t.state === "done" ? T.conclusion : T.result) : null, live(t) ? btn({ onclick: () => act({ do: "cancel", post: p.id, text: T.cancelled }) }, T.cancelTask) : null);
}
function seenBy(p, when) {
  const acks = Object.keys(p.acks ?? {}), read = Object.keys(p.read ?? {}).filter((w) => (p.to ?? [w]).includes(w) && !acks.includes(w));
  const wait = (p.to ?? []).filter((w) => w !== "owner" && w !== p.by && member(w)?.on && !p.acks?.[w] && p.read?.[w] === undefined).map((w) => { const h = member(w).hears; return fill(h.late ? T.sleeps : h.how === "every" ? T.about1 : h.how === "no" ? T.onOpen : "{who}", { who: nameOf(w), time: time(h.next) }); });
  return acks.length + read.length + wait.length || when ? el("div", { className: "by" }, when ? el("time", {}, when) : null, acks.length ? el("b", {}, icon("check"), names(acks)) : null, read.length ? el("span", {}, fill(T.read, { who: read.map((w) => nameOf(w) + (p.read[w] ? " " + time(p.read[w]) : "")).join(", ") })) : null, wait.length ? el("span", {}, fill(T.unread, { who: wait.join(", ") })) : null) : null;
}
function doable(p) {
  const mine = p.by === "owner", q = p.reply && posts.find((x) => x.id === p.reply);
  return { reply: ["reply", T.reply, () => { stopEdit(); reply = p; picked = []; all = task = only = false; compose(true); }], ok: mine || p.acks?.owner || p.choices && !p.chosen ? null : ["check", T.ok, () => act({ do: "ack", post: p.id })],
    task: p.task || p.only || !p.text ? null : ["task", T.toTask, () => { stopEdit(); reply = null; task = true; $("text").value = p.text; compose(true); }], copy: p.text ? ["copy", T.copyText, () => navigator.clipboard.writeText(p.text).catch((e) => say(T.failed + e.message))] : null,
    edit: q?.chosen === p.text ? null : ["pen", T.edit, () => { if (!editing) draft = $("text").value; reply = null; editing = p; $("text").value = p.text; compose(true); }], del: ["bin", T.del, () => ask(T.delPostAsk, T.del, () => act({ do: "delete_post", post: p.id }))] };
}
function tools(p) {
  const d = doable(p), quick = (x) => x && btn({ ariaLabel: x[1], title: x[1], onclick: x[2] }, icon(x[0]));
  return el("div", { className: "tools" }, quick(d.reply), quick(d.ok), btn({ className: "dots", ariaLabel: T.actions, title: T.actions, "aria-haspopup": "menu", "aria-expanded": "false", onpointerdown: () => { wasOpen = menuAt === p.id; },
    onclick: (e) => { const keys = e.detail === 0; if (wasOpen && !keys) { wasOpen = false; return; } openMenu(p, e.currentTarget.getBoundingClientRect(), keys); } }, icon("more")));
}
function post(p, prev) {
  if (p.by === "sonbal") return el("div", { className: "sys", id: "p-" + p.id }, p.text);
  const mine = p.by === "owner", parent = p.reply && posts.find((x) => x.id === p.reply), same = prev && prev.by === p.by && p.at - prev.at < 3e5 && !p.reply && !p.relayed && !p.only;
  const parts = [], t = p.text ? rich(p.text) : null;
  if (parent) parts.push(btn({ className: "q2", onclick: () => jump(parent.id) }, nameOf(parent.by) + ": " + plain(parent.text).slice(0, 120)));
  if (p.only || p.sealed) parts.push(el("div", { className: "lk" }, icon("lock"), p.only ? fill(T.onlySee, { who: names(p.only) }) : T.sealed));
  if (t && p.to?.length && !p.only) t.prepend(el("span", { className: "at" }, (p.all ? ["@" + T.everyone] : p.to.map((w) => "@" + nameOf(w))).join(" ")), " ");
  if (t) { parts.push(t); if (p.text.length > 1800) { t.classList.add("long"); const b = btn({ onclick: () => { t.classList.remove("long"); b.remove(); } }, T.all); parts.push(b); } }
  if (p.files) parts.push(el("div", { className: "fs" }, p.files.map(fileLink)));
  if (p.choices) parts.push(el("div", { className: "ch" }, p.choices.map((c) => btn({ className: c === p.chosen ? "on" : "", disabled: !!p.chosen, onclick: () => act({ do: "post", room: at, text: c, reply: p.id }) }, c))));
  if (p.task) parts.push(jobLine(p));
  const edited = !p.edited ? "" : p.edited.by ? T.editedByMe : T.edited, when = [time(p.at), edited].filter(Boolean).join(", "), by = seenBy(p, same ? edited : mine ? when : "");
  if (by) parts.push(by);
  const a = mine ? el("article", { className: "p me" + (same ? " same" : ""), id: "p-" + p.id }, parts, tools(p))
    : el("article", { className: "p" + (same ? " same" : ""), id: "p-" + p.id }, same ? null : face(p.by), el("div", { className: "b" }, same ? null : el("div", { className: "h" }, el("b", {}, nameOf(p.by)), p.relayed ? el("span", {}, T.relayed) : null, el("time", {}, when)), parts), tools(p));
  a.title = same ? when : "";
  if (p.id === openId) a.classList.add("open");
  // Without a mouse: a tap shows what can be done with the post, a long press opens the whole menu.
  a.addEventListener("click", (e) => { if (hover.matches || e.target.closest("a,button") || getSelection()?.toString()) return; const was = openId === p.id; shut(); if (!was) { openId = p.id; a.classList.add("open"); } });
  a.addEventListener("contextmenu", (e) => { if (hover.matches || e.target.closest("a")) return; e.preventDefault(); openMenu(p, { left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY }, false); });
  return a;
}
const shut = () => { openId = null; document.querySelectorAll(".p.open").forEach((x) => x.classList.remove("open")); };
const menu = $("acts"); let menuAt = null, wasOpen = false;
function openMenu(p, r, keys) {
  const d = doable(p), item = (x, bad) => x && btn({ role: "menuitem", tabIndex: -1, className: bad ? "no" : "", onclick: () => { menu.hidePopover(); x[2](); } }, icon(x[0]), x[1]);
  menu.replaceChildren(...[item(d.reply), item(d.ok), item(d.task), item(d.copy), item(d.edit), item(d.del, true)].filter(Boolean));
  menuAt = p.id; menu.showPopover(); openId = p.id; const a = $("p-" + p.id); a?.classList.add("open"); a?.querySelector(".dots")?.setAttribute("aria-expanded", "true");
  const m = menu.getBoundingClientRect(), under = r.bottom + 6 + m.height <= innerHeight - 8;
  menu.style.left = Math.max(8, Math.min(r.right - m.width, innerWidth - m.width - 8)) + "px"; menu.style.top = Math.max(8, under ? r.bottom + 6 : r.top - m.height - 6) + "px";
  if (keys) menu.firstElementChild.focus();
}
menu.ontoggle = (e) => { if (e.newState !== "closed") return; const b = document.querySelector("#p-" + menuAt + " .dots"); b?.setAttribute("aria-expanded", "false"); if (menu.contains(document.activeElement)) b?.focus(); menuAt = null; shut(); };
menu.onkeydown = (e) => {
  const l = [...menu.children], i = l.indexOf(document.activeElement), to = { ArrowDown: (i + 1) % l.length, ArrowUp: (i - 1 + l.length) % l.length, Home: 0, End: l.length - 1 }[e.key];
  if (to !== undefined) { e.preventDefault(); l[to].focus(); } else if (e.key === "Tab") menu.hidePopover();
};

// ---- the page
const wide = () => mq.matches;
let end = true, newest;   // whether the last post is in view, and which one it was
function draw(stay) {
  const flow = $("flow"), low = end, old = flow.scrollHeight - flow.scrollTop, r = room();
  if (!r) return;
  document.title = r.name + " - " + T.system;
  $("name").textContent = r.name; $("pick").querySelector("i").hidden = !S.rooms.some((x) => x.id !== at && x.unread);
  $("stop").hidden = !r.paused; $("pin").hidden = !r.note?.text; $("pin").lastChild.textContent = plain(r.note?.text ?? ""); $("jobs").hidden = !r.open_tasks; $("jobs").textContent = T.tasks + " " + r.open_tasks;
  $("about").replaceChildren(...r.members.slice(0, 3).map(face), ...(r.members.length > 3 ? [el("small", {}, "+" + (r.members.length - 3))] : r.members.length ? [] : [icon("info")]));
  const out = []; let d = "", prev = null;
  if (more) out.push(el("div", { className: "sys" }, btn({ onclick: older }, T.older)));
  for (const p of posts) { if (day(p.at) !== d) { out.push(el("div", { className: "day" }, d = day(p.at))); prev = null; } out.push(post(p, prev)); prev = p.by === "sonbal" ? null : p; }
  $("posts").replaceChildren(...(posts.length ? out : [el("div", { className: "empty" }, el("b", {}, T.noPosts))]));
  flow.scrollTop = stay ? flow.scrollHeight - old : low ? flow.scrollHeight : flow.scrollTop;
  if (newest !== undefined && posts.at(-1)?.id !== newest && !end) $("down").lastChild.hidden = false;
  newest = posts.at(-1)?.id;
  side();
}
let allFiles = false, endedOpen = false;
function side() {
  const r = room(), box = $("about2"); if (!r) return;
  const sec = (title, more, ...kids) => el("section", {}, el("header", {}, el("h2", {}, title), more), ...kids), link = (label, f) => btn({ onclick: f }, label);
  const tasks = posts.filter((p) => p.task).reverse(), rank = (p) => ["stuck", "doing", "open"].indexOf(p.task.state), now = tasks.filter((p) => live(p.task)).sort((a, b) => rank(a) - rank(b)), ended = tasks.filter((p) => !live(p.task));
  const item = (p) => { const g = progress(p); return btn({ className: "it", onclick: () => jump(p.id) }, el("b", {}, plain(p.text).slice(0, 160)), el("span", { className: p.task.state }, [g.word, ...g.more].join(", "))); };
  const fs = posts.filter((p) => p.files).reverse().flatMap((p) => p.files);
  const note = r.note?.text;
  box.replaceChildren(...[
    note ? sec(T.note, link(T.change, noteBox), rich(note)) : sec(T.note, link(T.noteAdd, noteBox)),
    tasks.length ? sec(T.tasks, null, el("div", {}, now.map(item)), ended.length ? el("details", { open: endedOpen, ontoggle: (e) => { endedOpen = e.target.open; } }, el("summary", {}, fill(T.ended, { n: ended.length })), ended.map(item)) : null) : null,
    fs.length ? sec(T.files, fs.length > 5 && !allFiles ? link(T.moreFiles, () => { allFiles = true; side(); }) : null, (allFiles ? fs : fs.slice(0, 5)).map(fileLink)) : null,
    sec(T.members, link(T.change, membersBox), r.members.map((w) => el("div", { className: "ai" }, face(w), el("div", {}, nameOf(w), member(w) ? el("small", {}, hears(member(w))) : null)))),
    el("div", { className: "end" }, btn({ onclick: renameBox }, T.rename), r.paused ? null : btn({ onclick: () => act({ do: "pause", room: at }) }, T.pause), btn({ className: "no", onclick: () => ask(T.delRoomAsk, T.delRoom, async () => { if (await act({ do: "delete_room", room: at })) go(null); }) }, T.delRoom)),
  ].filter(Boolean));
}
let hits = null, asked = 0;
function list() {
  const items = hits ? hits.length ? hits.map((p) => btn({ onclick: async () => { shutSides(); if (at !== p.room) await go(p.room); jump(p.id); } }, el("b", {}, plain(p.text).slice(0, 90) || p.files.map((f) => f.name).join(", ")), el("time", {}, today(p.at)), el("span", {}, nameOf(p.by) + ", " + (S.rooms.find((r) => r.id === p.room)?.name ?? "")))) : [el("p", {}, T.noHits)]
    : S.rooms.map((r) => btn({ onclick: () => { shutSides(); go(r.id); }, ...(r.id === at ? { "aria-current": "true" } : {}) }, el("b", {}, r.name), el("time", {}, r.last ? today(r.last.at) : ""), el("span", {}, r.last ? nameOf(r.last.by) + ": " + (plain(r.last.text) || T.files) : names(r.members)), r.unread && r.id !== at ? el("i", {}, r.unread) : null));
  $("names").replaceChildren(...items);
  $("new").hidden = !S.members.some((m) => m.on); $("find").hidden = !S.rooms.length;
}
async function look() {
  const q = $("q").value.trim(), mine = ++asked;
  if (!q) { hits = null; list(); return; }
  try { const r = await api("/api/rooms/search?q=" + encodeURIComponent(q)); if (mine === asked) { hits = r.posts; list(); } } catch (e) { say(T.failed + e.message); }
}
function first() {
  const on = S.members.filter((m) => m.on), show = !room(); $("first").hidden = !show; $("conv").hidden = show; $("rooms").classList.toggle("none", show);
  if (!show) return;
  const start = on.length < 2, logo = el("img", { src: $("first").dataset.logo, alt: "", width: 88, height: 88 }), top = (a, b, c) => el("div", { className: "empty" }, logo, el("b", {}, a), b ? el("span", {}, b) : null, c);
  $("first").replaceChildren(el("div", {}, !S.enabled ? top(T.off, "", btn({ className: "main", onclick: () => act({ do: "enable" }) }, T.turnOn)) : !S.members.length ? top(T.noAis, "", el("a", { className: "btn main", href: "/remote" }, T.connect))
    : start ? top(T.start, T.startHint) : top(T.noRooms, T.noRoomsHint, btn({ className: "main", onclick: newRoom }, T.newRoom)), S.enabled && (start || needs().length) ? aiRows() : null, S.enabled ? fixBox() : null));
}
async function jump(id) {
  if (!wide()) shutSides();
  for (let i = 0; i < 40 && more && !posts.some((p) => p.id === id); i++) await older();
  const e = $("p-" + id); if (!e) return;
  e.scrollIntoView({ block: "center" }); e.classList.add("hit"); setTimeout(() => e.classList.remove("hit"), 1600);
}

// ---- writing
function stopEdit() { if (!editing) return; editing = null; $("text").value = draft; draft = ""; }
const reset = () => { reply = null; picked = []; all = task = only = false; files = []; };
function compose(focus) {
  const r = room(); if (!r) return;
  if (!picked.length) only = false;
  const tok = (label, off, ic) => btn({ title: label, onclick: () => { off(); compose(true); } }, ic ? icon(ic) : null, el("span", {}, label), icon("x"));
  const toks = [editing ? tok(T.editing, stopEdit, "pen") : null, reply ? tok(fill(T.replyTo, { who: nameOf(reply.by) }), () => { reply = null; }, "reply") : null, ...files.map((f) => tok(f.name, () => { files = files.filter((x) => x !== f); }, "clip"))].filter(Boolean);
  $("toks").replaceChildren(...toks); $("toks").hidden = !toks.length;
  // One press each: whom the post calls, whether only they see it, whether it is a task.
  const chip = (label, on, f, ic) => btn({ "aria-pressed": String(on), onclick: () => { f(); compose(hover.matches); } }, ic ? icon(ic) : null, el("span", {}, label)), many = r.members.length > 1, chips = [
    many && !reply ? chip(T.everyone, all, () => { all = !all; picked = []; }) : null, ...r.members.map((w) => chip(nameOf(w), picked.includes(w), () => call(w))),
    reply ? null : el("hr"), many && picked.length && !reply ? chip(T.only, only, () => { only = !only; }, "lock") : null, reply ? null : chip(T.asTask, task, () => { task = !task; }, "task")].filter(Boolean);
  const left = $("who").scrollLeft, had = document.activeElement?.closest("#who") ? [...$("who").children].indexOf(document.activeElement) : -1;
  $("who").replaceChildren(...chips); $("who").hidden = !!editing || !r.members.length; $("who").scrollLeft = left; if (had >= 0 && !focus) $("who").children[had]?.focus();
  $("attach").hidden = !!editing; $("text").placeholder = toks.length || all || picked.length || !r.members.length ? T.say : $("say").offsetWidth < 28 * parseFloat(getComputedStyle(document.documentElement).fontSize) ? T.sayQuiet : T.sayAt; ready(); if ($("call").matches(":popover-open")) callList();
  if (focus) $("text").focus();
}
const ready = () => { $("send").disabled = busy || !$("text").value.trim() && !files.length; };
const call = (w) => { all = false; picked = picked.includes(w) ? picked.filter((x) => x !== w) : [...picked, w]; };
// The same choice by an @ in the text: the arrows and Enter choose.
let cur = 0, typed = null;
function callList() {
  const r = room(), q = (typed ?? "").toLowerCase(), opts = [...(r.members.length > 1 && !reply ? ["*"] : []), ...r.members].filter((w) => !q || (w === "*" ? T.everyone : nameOf(w)).toLowerCase().includes(q));
  cur = Math.max(0, Math.min(cur, opts.length - 1));
  const toggle = (w) => { if (w === "*") { all = !all; picked = []; } else call(w); take(); compose(true); };
  $("call").replaceChildren(...opts.map((w, i) => el("label", { className: i === cur ? "cur" : "" }, w === "*" ? el("span", { className: "face", ariaHidden: "true" }, "@") : face(w), el("div", {}, el("b", {}, w === "*" ? T.everyone : nameOf(w)), w !== "*" && member(w) ? el("small", {}, hears(member(w))) : null), el("input", { type: "checkbox", checked: w === "*" ? all : picked.includes(w), onchange: () => toggle(w) }))));
  return { opts, toggle };
}
// The @ and what was typed after it go: the pressed name under the text says it now.
function take() { const t = $("text"), i = t.selectionStart, head = t.value.slice(0, i).replace(/@[^\s@]*$/, ""); t.value = head + t.value.slice(i); t.setSelectionRange(head.length, head.length); typed = null; $("call").hidePopover(); }
function typing() {
  ready(); const t = $("text"), m = /(?:^|\s)@([^\s@]{0,20})$/.exec(t.value.slice(0, t.selectionStart));
  if (!m || editing || !room()?.members.length) { if (typed !== null) $("call").hidePopover(); return; }
  typed = m[1]; cur = 0; if (!callList().opts.length) { $("call").hidePopover(); return; }
  if (!$("call").matches(":popover-open")) $("call").showPopover();
}
async function send() {
  const text = $("text").value.trim();
  if (busy) return;
  if (editing) { if (!text && !editing.files) return; busy = true; const done = text === editing.text || await act({ do: "edit_post", post: editing.id, text }); busy = false; if (done) { stopEdit(); compose(); } return; }
  if (!text && !files.length) return;
  busy = true; ready(); say();
  const x = { room: at, text, ...(reply ? { reply: reply.id } : {}), ...(picked.length ? { to: picked } : {}), ...(all && !reply ? { all: true } : {}), ...(only ? { private: true } : {}), ...(task && !reply ? { task: true } : {}) };
  try {
    if (files.length) {
      const res = await fetch("/api/rooms/files", { method: "POST", headers: { "content-type": "application/octet-stream" }, body: new Blob([JSON.stringify({ x, names: files.map((f) => [f.name, f.size]) }) + "\n", ...files]) }), j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error ?? "HTTP " + res.status);
    } else await api("/api/rooms", { do: "post", ...x });
    $("text").value = ""; reset(); compose(); await load(); $("flow").scrollTop = $("flow").scrollHeight;
  } catch (e) { say(T.failed + e.message); }
  busy = false; ready(); if (hover.matches) $("text").focus();
}
const attach = (l) => { files = [...files, ...l]; compose(true); };

// ---- boxes
const box = $("box");
const show = (title, ...body) => { box.replaceChildren(el("div", { className: "box" }, el("div", { className: "head" }, el("h2", {}, title), btn({ className: "ico", ariaLabel: T.close, onclick: () => box.close() }, icon("x"))), ...body)); if (!box.open) box.showModal(); };
const ask = (q, yes, then) => show(q, el("p", { className: "mut" }, T.forever), el("div", { className: "foot" }, btn({ onclick: () => box.close() }, T.cancel), btn({ className: "no", onclick: () => { box.close(); then(); } }, yes)));
const field = (label, input) => el("label", { className: "f" }, label, input), nameField = (v) => el("input", { value: v, maxLength: 80, required: true, autocomplete: "off" });
const form = (title, kids, yes, body) => { const f = el("form", { onsubmit: async (e) => { e.preventDefault(); const r = await act(body(f)); if (r) { box.close(); if (r.id) go(r.id); } } }, el("div", { className: "box", style: "padding:0;display:grid;gap:1.25rem" }, ...kids, el("div", { className: "foot" }, el("button", { className: "main" }, yes)))); show(title, f); };
const pickAis = (chosen) => el("div", {}, S.members.filter((m) => m.on || chosen.includes(m.id)).map((m) => el("label", { className: "pickai" }, face(m.id), el("b", {}, m.name), el("input", { type: "checkbox", value: m.id, checked: chosen.includes(m.id) }))));
const chosenIn = (f) => [...f.querySelectorAll("input[type=checkbox]:checked")].map((x) => x.value);
const same = () => { const r = room(); return { do: "change", room: r.id, name: r.name, members: r.members }; };
function newRoom() { const n = nameField(""); form(T.newRoom, [field(T.name, n), pickAis(S.members.filter((m) => m.on).length < 4 ? S.members.filter((m) => m.on).map((m) => m.id) : [])], T.create, (f) => ({ do: "make", name: n.value, members: chosenIn(f) })); n.focus(); }
function renameBox() { const n = nameField(room().name); form(T.rename, [field(T.name, n)], T.save, () => ({ ...same(), name: n.value })); n.select(); }
const membersBox = () => form(T.members, [pickAis(room().members)], T.save, (f) => ({ ...same(), members: chosenIn(f) }));
function noteBox() { const r = room(), n = el("textarea", { rows: 6, maxLength: 4000, value: r.note?.text ?? "", ariaLabel: T.note }); form(T.note, [el("p", { className: "mut" }, T.noteHint), n, r.note?.was ? btn({ style: "justify-self:start", onclick: () => { n.value = r.note.was; } }, T.noteWas) : null].filter(Boolean), T.save, () => ({ ...same(), note: n.value })); n.focus(); }

const lost = (m) => m.on && !m.mute && (m.hears.how === "no" || !!m.hears.late), needs = () => S.members.filter(lost), span = (ms) => { const n = Math.max(1, Math.round(ms / 60000)); return n < 55 ? fill(T.min, { n }) : fill(T.hour, { n: Math.round(n / 60) }); };
const hears = (m) => { if (!m.on) return T.offNow; const h = m.hears; return h.late ? fill(T.late, { time: span(h.late) }) : h.how === "at_once" ? T.now : h.how === "every" ? fill(T.every, { time: span(h.ms) }) : h.how === "setting" ? T.setting : T.need; };
const copyBtn = () => { const b = btn({ onclick: async () => { await navigator.clipboard.writeText(T.byAi); b.lastChild.textContent = T.copied; setTimeout(() => { b.lastChild.textContent = T.copy; }, 2000); } }, icon("copy"), el("span", {}, T.copy)); return b; };
const tell = (who) => el("div", { className: "panel" }, el("h3", {}, T.need1), el("p", { className: "hint" }, fill(T.needHint, { who })), el("p", {}, T.byAi), el("div", { className: "acts" }, copyBtn()));
const fixBox = () => needs().length ? tell(needs().map((m) => m.name).join(", ")) : null;
let unfolded = false;
const aiRow = (m) => el("div", { className: "ai-row" }, btn({ onclick: () => aiBox(m.id) }, face(m.id), el("div", {}, el("b", {}, m.name), el("small", { className: lost(m) ? "need" : "" }, m.mute ? T.mute : hears(m)))), m.mute && !m.on ? null : el("input", { ariaLabel: m.name, type: "checkbox", className: "sw", checked: m.on, onchange: (e) => act({ do: "let_in", member: m.id, on: e.target.checked }) }));
function aiRows() {
  const away = S.members.filter((m) => !m.on && (m.mute || m.hidden)), rows = S.members.filter((m) => !away.includes(m));
  return el("div", {}, rows.map(aiRow), away.length ? el("details", { open: unfolded, ontoggle: (e) => { unfolded = e.target.open; } }, el("summary", {}, fill(T.others, { n: away.length })), away.map(aiRow)) : null);
}
const aisBox = () => show(T.ais, S.members.length ? aiRows() : el("p", { className: "mut" }, T.noAis), ...[fixBox()].filter(Boolean));
// A chosen picture as a 128 px square, base64.
async function small(f) { const i = await createImageBitmap(f), c = el("canvas", { width: 128, height: 128 }), s = Math.min(i.width, i.height); c.getContext("2d").drawImage(i, (i.width - s) / 2, (i.height - s) / 2, s, s, 0, 0, 128, 128); return c.toDataURL("image/png").split(",")[1]; }
// Waking by a line in the AI's own chat: what is set, or the form that tries it and switches it on.
function lineBox(m, out) {
  const say = (c, t) => { out.className = "st " + c; out.textContent = t; }, one = S.pcs.length > 1, pcName = (n) => S.pcs.find((p) => p.id === n)?.name;
  const attempt = async (place, node, b) => {
    b.disabled = true; say("", T.sending);
    try {
      const from = Date.now(), r = await api("/api/rooms", { do: "nudge_set", member: m.id, place, node, lang: document.documentElement.lang });
      if (!r.sent) { say("bad", T.failed + (T.why[r.why] ?? r.why) + (r.detail ? " (" + r.detail + ")" : "")); return; }
      const done = (c, t) => aiBox(m.id, [c, t]);
      say("", T.sentWait);
      for (let i = 0; i < 30 && box.open && out.isConnected; i++) { await new Promise((f) => setTimeout(f, 2000)); await load(); const s = member(m.id).seen ?? 0; if (s > from - 5000) { done("ok", fill(T.sentRead, { n: Math.max(1, Math.round((s - from) / 1000)) })); return; } }
      if (out.isConnected) done("bad", T.sentNot);
    } catch (e) { say("bad", T.failed + e.message); } finally { b.disabled = false; }
  };
  if (m.nudge) {
    const p = m.nudge.place, where = (p.kind === "web" ? new URL(p.url).host : p.name) + (pcName(m.nudge.node) && one ? " (" + pcName(m.nudge.node) + ")" : "");
    return el("div", { className: "in2" }, el("p", {}, fill(T.lineTo, { where })), pcName(m.nudge.node) === undefined ? el("p", { className: "bad" }, T.why.offline) : m.nudge.why ? el("p", { className: "bad" }, T.lineLast + T.why[m.nudge.why] + ". " + (m.nudge.off ? T.lineOff : "")) : null, p.kind === "window" && !m.nudge.chat ? el("p", { className: "hint" }, T.unsafe) : null,
      el("div", { className: "acts" }, btn({ onclick: (e) => attempt(p, m.nudge.node, e.currentTarget) }, T.again), btn({ className: "no", onclick: async () => { await act({ do: "nudge_clear", member: m.id }); aiBox(m.id); } }, T.stopIt)));
  }
  const pc = el("select", {}, S.pcs.map((p) => el("option", { value: p.id }, p.name))), kind = el("select", {}, el("option", { value: "web" }, T.inWeb), el("option", { value: "window" }, T.inApp));
  const url = el("input", { type: "url", placeholder: "https://", autocomplete: "off" }), win = el("select", {}), start = el("input", { type: "checkbox", checked: true }), rest = el("div", { className: "line" }), hinted = (label, input, hint) => el("label", { className: "f" }, label, input, el("span", { className: "hint" }, hint));
  const draw = async () => {
    const app = kind.value === "window"; url.required = !app; win.required = app;
    if (!app) { rest.replaceChildren(hinted(T.chatUrl, url, T.chatUrlHint)); return; }
    win.replaceChildren(el("option", { value: "" }, T.look)); win.disabled = true;
    rest.replaceChildren(hinted(T.appWin, win, T.appHint), el("label", { className: "chk" }, start, T.startIt));
    let l = []; try { l = (await api("/api/rooms", { do: "nudge_windows", node: pc.value })).windows; } catch (e) { say("bad", T.failed + e.message); }
    win.replaceChildren(...(l.length ? l.map((x) => el("option", { value: x.id }, x.name)) : [el("option", { value: "" }, T.noWin)])); win.disabled = !l.length;
  };
  const kinds = () => { const w = S.pcs.find((p) => p.id === pc.value)?.windows; kind.lastChild.disabled = !w; if (!w) kind.value = "web"; draw(); };
  kind.onchange = draw; pc.onchange = kinds; kinds();
  return el("form", { className: "line", onsubmit: (e) => { e.preventDefault(); attempt(kind.value === "web" ? { kind: "web", url: url.value } : { kind: "window", id: win.value, name: win.selectedOptions[0].textContent, start: start.checked }, pc.value, e.submitter); } },
    el("p", { className: "hint" }, T.byLineHint), one ? field(T.onPc, pc) : null, field(T.where, kind), rest, el("div", { className: "acts" }, el("button", {}, T.tryOn)));
}
function aiBox(id, said) {
  const m = member(id), out = el("p", { className: said ? "st " + said[0] : "st", role: "status" }, said ? said[1] : ""), addr = el("textarea", { rows: 2, required: true, placeholder: "https://" }), token = el("input", { type: "password", autocomplete: "off" }), n = nameField(m.name);
  const run = async (b, then) => { out.textContent = ""; try { const r = await api("/api/rooms", { ...b, member: id }); await load(); then(r); } catch (e) { out.className = "st bad"; out.textContent = T.failed + e.message; } };
  const wake = m.wake ? el("div", { className: "in2" }, el("p", {}, fill(T.using, { host: m.wake })), el("div", { className: "acts" }, btn({ onclick: () => run({ do: "wake_try" }, (r) => { out.className = r.woken ? "st ok" : "st bad"; out.textContent = r.woken ? T.woke : T.notWoke + r.why; }) }, T.tryIt), btn({ className: "no", onclick: () => run({ do: "wake_clear" }, () => aiBox(id)) }, T.remove)))
    : el("form", { className: "in2", onsubmit: (e) => { e.preventDefault(); run({ do: "wake_set", address: addr.value, token: token.value }, () => aiBox(id)); } }, el("p", { className: "hint" }, T.byUrlHint), field(T.address, addr), field(T.token, token), el("div", { className: "acts" }, el("button", {}, T.save)));
  const pic = el("input", { type: "file", accept: "image/*", hidden: true, onchange: async () => { const f = pic.files[0]; pic.value = ""; if (!f) return; let b; try { b = await small(f); } catch { out.className = "st bad"; out.textContent = T.noPic; return; } run({ do: "face", picture: b }, () => aiBox(id)); } });
  show(m.name, el("div", { className: "pic" }, face(id), btn({ onclick: () => pic.click() }, T.pic), m.own_face ? btn({ onclick: () => run({ do: "face" }, () => aiBox(id)) }, T.picBack) : null, pic), el("p", { className: "mut" }, m.seen ? fill(T.lastHere, { when: day(m.seen) + " " + time(m.seen) }) : T.never), el("form", { className: "f", onsubmit: (e) => { e.preventDefault(); run({ do: "name_ai", name: n.value }, () => aiBox(id)); } }, el("label", { className: "f" }, T.name, el("span", { className: "in" }, n, el("button", {}, T.save)))),
    ...(m.on && !m.mute ? [m.hears.how === "at_once" && !m.hears.late ? null : tell(m.name), el("details", { open: !!m.wake }, el("summary", {}, T.byUrl), wake), m.wake || !m.nudge && (!S.pcs.length || m.hears.how === "at_once" && !m.hears.late) ? null : el("details", { open: !!m.nudge || !!said }, el("summary", {}, T.byLine), lineBox(m, out))] : []).filter(Boolean), out, el("div", { className: "foot" }, btn({ onclick: aisBox }, T.back), m.hidden || m.mute && !m.on ? null : btn({ className: "no", onclick: () => run({ do: "hide_ai" }, aisBox) }, T.hide)));
}

// ---- keeping up
async function older() { const r = await api("/api/rooms/posts?room=" + at + "&before=" + posts[0].id); posts = [...r.posts, ...posts]; more = r.more; draw(true); }
// now: what the page brought along; with it nothing is waited for before the first drawing.
async function load(now) {
  S = now ? now.all : await api("/api/rooms");
  // Without a room in the address, or when it is gone, the one with the latest post opens.
  if (!room()) { at = S.rooms[0]?.id ?? null; posts = []; }
  if (at) { const r = now ? now.posts : await api("/api/rooms/posts?room=" + at), i = posts.findIndex((p) => p.id === r.posts[0]?.id); if (i > 0) posts = [...posts.slice(0, i), ...r.posts]; else { posts = r.posts; more = r.more; } room().unread = 0; }
  list(); first(); draw(); compose();
  if (box.open && box.querySelector("h2").textContent === T.ais) aisBox();
}
async function go(id, push = true, now) {
  stopEdit(); at = id; posts = []; end = true; newest = undefined; $("down").hidden = $("down").lastChild.hidden = true; more = false; allFiles = endedOpen = false; reset(); shut(); say();
  await load(now);
  const u = at ? "?r=" + at : location.pathname; if (push && location.search !== u) history.pushState(null, "", u); else history.replaceState(null, "", u);
  $("flow").scrollTop = $("flow").scrollHeight;
}
const sides = [["list", "pick"], ["side", "about"]];
const shutSides = () => { for (const [s] of sides) if ($(s).matches(":popover-open")) $(s).hidePopover(); };
let keep = true; try { keep = localStorage.getItem("sonbal-side") !== "0"; } catch { /* a browser that keeps nothing */ }
// Beside the conversation where there is room; else the same two slide in over it.
function fit() { shutSides(); for (const [s, b] of sides) if (wide()) { $(s).removeAttribute("popover"); $(b).removeAttribute("popovertarget"); } else { $(s).setAttribute("popover", "auto"); $(b).setAttribute("popovertarget", s); } $("rooms").classList.toggle("side", wide() && keep && innerWidth >= 1400); }
mq.addEventListener("change", fit); fit();
$("about").addEventListener("click", () => { if (wide()) { keep = $("rooms").classList.toggle("side"); try { localStorage.setItem("sonbal-side", keep ? "1" : "0"); } catch { /* the same */ } } });
$("jobs").onclick = () => { if (wide()) $("rooms").classList.add("side"); else $("side").showPopover(); const s = [...$("about2").querySelectorAll("h2")].find((h) => h.textContent === T.tasks); s?.scrollIntoView({ block: "start" }); };
for (const b of document.querySelectorAll("[data-shut]")) b.onclick = shutSides;
let slow = 0; $("q").oninput = () => { clearTimeout(slow); slow = setTimeout(look, 250); };
$("new").onclick = () => { shutSides(); newRoom(); }; $("ais").onclick = () => { shutSides(); aisBox(); }; $("goon").onclick = () => act({ do: "go_on", room: at });
$("attach").onclick = () => $("file").click(); $("pin").onclick = noteBox; $("file").onchange = () => { attach($("file").files); $("file").value = ""; };
$("call").addEventListener("beforetoggle", (e) => { if (e.newState !== "open") typed = null; });
$("say").onsubmit = (e) => { e.preventDefault(); send(); };
// A press on a button here leaves the text field focused: without that the menu comes back under it on a phone, the button moves away and the press misses.
$("down").onmousedown = $("say").onmousedown = (e) => { if (e.target.closest("button")) e.preventDefault(); };
$("text").oninput = typing; $("text").onpaste = (e) => { if (e.clipboardData.files.length) { e.preventDefault(); attach(e.clipboardData.files); } };
$("conv").ondragover = (e) => { if (e.dataTransfer.types.includes("Files")) e.preventDefault(); }; $("conv").ondrop = (e) => { if (e.dataTransfer.files.length) { e.preventDefault(); attach(e.dataTransfer.files); } };
$("text").onkeydown = (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (typed !== null && $("call").matches(":popover-open")) {
    const { opts, toggle } = callList();
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); cur = (cur + (e.key === "ArrowDown" ? 1 : -1) + opts.length) % opts.length; callList(); return; }
    if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); toggle(opts[cur]); return; }
  }
  if (e.key === "Escape" && (reply || editing)) { reply = null; stopEdit(); compose(); }
  if (e.key === "Enter" && !e.shiftKey && hover.matches) { e.preventDefault(); send(); }
};
$("flow").addEventListener("scroll", () => { const f = $("flow"); end = f.scrollHeight - f.scrollTop - f.clientHeight < 90; $("down").hidden = end; if (end) $("down").lastChild.hidden = true; if (menuAt) menu.hidePopover(); }, { passive: true });
// At once: a smooth way down would stop when a post is drawn meanwhile.
$("down").onclick = () => { end = true; $("flow").scrollTop = $("flow").scrollHeight; };
// The field lies over the posts and grows with what is written; a post grows when its AI answers. The last one stays above the field.
const follow = new ResizeObserver(() => { $("conv").style.setProperty("--bar", $("flow").offsetWidth - $("flow").clientWidth + "px"); for (const id of ["say", "over"]) $("conv").style.setProperty("--" + id, $(id).offsetHeight + "px"); if (end) $("flow").scrollTop = $("flow").scrollHeight; }); for (const id of ["flow", "posts", "say", "over"]) follow.observe($(id), { box: "border-box" });
addEventListener("popstate", () => go(new URLSearchParams(location.search).get("r"), false));
// How each AI hears changes with time alone, without a new post.
let looked = Date.now(); const state = (s) => s.members.map((m) => m.id + m.hears.how + !!m.hears.late + (m.hears.next ? time(m.hears.next) : "")).join();
setInterval(async () => { if (document.hidden || busy) return; try { const r = await api("/api/rooms/rev"); if (r.rev !== S.rev) await load(); else if (Date.now() - looked > 60000) { looked = Date.now(); const n = await api("/api/rooms"); if (n.rev === S.rev && state(n) !== state(S)) await load(); } } catch { /* the next time */ } }, 2000);
const now = JSON.parse($("now").textContent);
// What came with the page is drawn at once; then it is read again, which also marks the posts as read.
go(now?.id ?? new URLSearchParams(location.search).get("r"), false, now).then(() => now && load()).catch((e) => say(T.failed + e.message));
}
`;

/** `now`: the rooms (`all`), the open one (`id`) and its posts, as /api/rooms and /api/rooms/posts give them. */
export function roomsPage(f: Frame, now?: object): string {
  const t = text(words(f.lang)), b = (id: string, icon: keyof typeof ICON, label: string, more = ""): string => `<button type="button" class="ico" id="${id}" aria-label="${esc(label)}" title="${esc(label)}"${more}>${ICON[icon]}</button>`;
  const shut = `<button type="button" class="ico" data-shut aria-label="${esc(t.close)}">${ICON.x}</button>`;
  const body = `<h1 class="sr">${esc(t.rooms)}</h1><div id="rooms"><aside id="list" popover="auto" aria-label="${esc(t.rooms)}"><header><p class="h1">${esc(t.rooms)}</p><div>${b("new", "plus", t.newRoom, " hidden")}${shut}</div></header>
<label class="find" id="find" hidden>${ICON.find}<span class="sr">${esc(t.find)}</span><input type="search" id="q" placeholder="${esc(t.find)}" autocomplete="off"></label><div id="names"></div><button type="button" id="ais">${esc(t.ais)}</button></aside>
<div id="conv" hidden><div id="over"><header id="head"><button type="button" id="pick" popovertarget="list" aria-label="${esc(t.rooms)}"><span id="name"></span><i hidden></i>${ICON.down}</button><button type="button" id="jobs" hidden></button><button type="button" id="about" popovertarget="side" aria-label="${esc(t.about)}" title="${esc(t.about)}"></button></header>
<div id="stop" class="warn" hidden><span>${esc(t.paused)}</span><button type="button" id="goon">${esc(t.goOn)}</button></div>
<button type="button" id="pin" title="${esc(t.note)}" hidden>${ICON.pin}<span></span></button></div>
<div id="flow"><div id="posts"></div></div>
<button type="button" class="ico glass" id="down" aria-label="${esc(t.latest)}" title="${esc(t.latest)}" hidden>${ICON.down}<i hidden></i></button>
<form id="say"><div id="err" role="alert"></div><div class="b2"><div id="toks" hidden></div><div class="ln">${b("attach", "clip", t.attach)}<textarea id="text" rows="1" aria-label="${esc(t.say)}" placeholder="${esc(t.sayAt)}" enterkeyhint="enter"></textarea><button id="send" class="ico" aria-label="${esc(t.send)}" title="${esc(t.send)}" disabled>${ICON.send}</button></div><div id="who" role="group" aria-label="${esc(t.call)}"></div></div>
<div id="call" popover="auto" role="group" aria-label="${esc(t.call)}"></div><input type="file" id="file" multiple hidden></form></div>
<aside id="side" popover="auto" aria-label="${esc(t.about)}"><header><h2>${esc(t.about)}</h2>${shut}</header><div id="about2"></div></aside>
<div id="first" hidden data-logo="/apple-touch-icon.png${ICON_V}"></div><div id="acts" popover="auto" role="menu" aria-label="${esc(t.actions)}"></div><dialog id="box"></dialog></div>
<script type="application/json" id="words">${inScript(t)}</script><script type="application/json" id="icons">${inScript(ICON)}</script><script type="application/json" id="now">${inScript(now ?? null)}</script>`;
  return frame(f, t.rooms, body, { css: CSS, script: SCRIPT });
}
