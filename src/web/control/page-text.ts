// The text a page shows, for a check that runs in the page: document.body.innerText does not hold what stands inside an
// open shadow root (a web component's search box, a dialog), though a person reads it like the rest.

/** An expression for the shown texts: the body's, then one per visible top element of each open shadow root. */
export const PAGE_TEXTS = `(()=>{const out=[document.body?document.body.innerText:""];`
  + `const add=(e)=>{if(!(e instanceof HTMLElement))return;if(getComputedStyle(e).display==="contents"){for(const c of e.children)add(c)}else if(e.checkVisibility()&&e.innerText.trim()!=="")out.push(e.innerText)};`
  + `const walk=(r)=>{for(const e of r.querySelectorAll("*")){const s=e.shadowRoot;if(!s)continue;for(const c of s.children)add(c);walk(s)}};`
  + `walk(document);return out})()`;

/** An expression for whether the page shows `text`. The components are looked into only when the body does not have it. */
export const showsText = (text: string): string =>
  `((t)=>(document.body?document.body.innerText:"").includes(t)||${PAGE_TEXTS}.some((x)=>x.includes(t)))(${JSON.stringify(text)})`;
