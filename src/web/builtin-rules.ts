// Built-in site rules, as YAML text. A user rule with the same id replaces one (see rules.ts).
export const BUILTIN_RULES: Record<string, string> = {
  naver_blog: `id: naver_blog
match:
  hosts: [blog.naver.com, m.blog.naver.com]
  paths:
    - "/{blogId}/{logNo}"
    - "/PostView.naver"
rewrite: "https://m.blog.naver.com/{blogId}/{logNo}"
extract:
  main: ".se-main-container"
  title: "meta[property='og:title']@content"
  image_attr: [data-lazy-src, src]
  last: [".se-module-oglink"]
render: never
min_text: 80
browser:
  recipes: 'The post itself sits inside the iframe #mainFrame of blog.naver.com: read the address of #mainFrame (its PostView address) and open that instead of scraping the outer page.'
`,
  naver_news: `id: naver_news
match:
  hosts: [n.news.naver.com, news.naver.com]
  paths:
    - "/mnews/article/{oid}/{aid}"
    - "/mnews/ranking/article/{oid}/{aid}"
    - "/article/{oid}/{aid}"
    - "/main/read.naver"
    - "/main/ranking/read.naver"
extract:
  main: "#dic_area, #newsct_article, #articleBodyContents"
  title: "meta[property='og:title']@content"
  image_attr: [data-src, src]
render: never
min_text: 80
`,
  // The addresses people and models know show Naver's search of everything since 2026, without the blog or cafe posts.
  naver_blog_search: `id: naver_blog_search
match:
  hosts: [search.naver.com]
  paths: ["/search.naver"]
  query: { where: blog }
rewrite: "https://search.naver.com/search.naver?ssc=tab.blog.all&query={query}"
`,
  naver_cafe_search: `id: naver_cafe_search
match:
  hosts: [search.naver.com]
  paths: ["/search.naver"]
  query: { where: article }
rewrite: "https://search.naver.com/search.naver?ssc=tab.cafe.all&query={query}"
`,
  // Tips for the browser tools only (the web reader ignores a rule that holds just `browser`).
  google_sheets: `id: google_sheets
match:
  hosts: [docs.google.com]
  paths: ["/spreadsheets/**"]
browser:
  recipes: 'browser_read gives the open sheet as CSV. In browser_run type into cells with sonbal.keys({text, mode: "text"}): page.keyboard.type loses Hangul there. Another sheet, or as a file: sonbal.fetchFile(".../export?format=csv&gid=<gid>") in browser_run on the signed-in tab (a fetch() in the page fails: the export redirects to another host), not the gviz address (gviz guesses column types and can leave cells empty).'
`,
  naver_finance: `id: naver_finance
match:
  hosts: [finance.naver.com, stock.naver.com]
render: always
wait: { until: networkidle, extra_ms: 2500 }
`,
  // The page as sent holds only its buttons and a search tip (about 1,800 characters): the statute's text comes by script.
  law_go_kr: `id: law_go_kr
match:
  hosts: [www.law.go.kr, law.go.kr]
  paths: ["/법령/**", "/행정규칙/**", "/자치법규/**", "/LSW/lsInfoP.do", "/LSW/admRulInfoP.do", "/LSW/ordinInfoP.do", "/lsInfoP.do", "/admRulInfoP.do", "/ordinInfoP.do"]
extract:
  main: "#bodyContent, #contentBody"
  drop: [".lawico01"]
render: always
`,
  // EDGAR's inline XBRL viewer shows the filing in a script-built page; the filing itself is at the address it names.
  sec_viewer: `id: sec_viewer
match:
  hosts: [www.sec.gov]
  paths: ["/ix"]
rewrite: "https://www.sec.gov{doc}"
`,
  // Its results stand behind a filter of 130 choices, and its files behind a button that asks for the file's number first.
  data_go_kr: `id: data_go_kr
match:
  hosts: [www.data.go.kr]
  paths: ["/data/{pk}/fileData.do", "/data/{pk}/openapi.do", "/data/{pk}/standard.do", "/tcs/dss/selectDataSetList.do"]
extract:
  main: ".contents.data, .data-list-wrap"
  title: "h1.h-tit"
  drop: [".krds-modal", ".modal", ".quick-summary", ".sns-wrap", ".data-sch-wrap", ".list-filter-wrap", ".page-title-etc", ".krds-in-page-navigation-area", ".data-info-buttons", "[onclick*=fn_preview]"]
  links:
    - { onclick: "fn_fileDataDown('{pk}','{detail}','{file}','{sn}'", href: "https://www.data.go.kr/tcs/dss/selectFileDataDownload.do?publicDataPk={pk}&publicDataDetailPk={detail}&fileDetailSn={sn}" }
    - { onclick: "fn_fileDownload('{file}','{sn}'", href: "https://www.data.go.kr/cmm/cmm/fileDownload.do?atchFileId={file}&fileDetailSn={sn}" }
`,
  krx_data: `id: krx_data
match:
  hosts: [data.krx.co.kr]
render: always
wait: { until: networkidle, extra_ms: 2500 }
`,
  // The page as sent has its menus and search form; the list of filings comes by script.
  krx_kind: `id: krx_kind
match:
  hosts: [kind.krx.co.kr]
  paths: ["/disclosure/**", "/corpgeneral/**", "/investwarn/**", "/listinvstg/**"]
render: always
extract:
  links:
    - { onclick: "openDisclsViewer('{acptno}'", href: "https://kind.krx.co.kr/common/disclsviewer.do?method=search&acptno={acptno}" }
browser:
  recipes: 'A filing title opens with openDisclsViewer(<number>): its page is https://kind.krx.co.kr/common/disclsviewer.do?method=search&acptno=<number> (the number is in the onclick of the link).'
`,
  // Shops whose bot protection blocks this network for a while after a non-browser request (field test, ruling R38):
  // read in the browser first, so the direct request never goes out.
  coupang: `id: coupang
match:
  hosts: [www.coupang.com, coupang.com, m.coupang.com]
direct: false
`,
  naver_shopping: `id: naver_shopping
match:
  hosts: [search.shopping.naver.com, shopping.naver.com, msearch.shopping.naver.com, smartstore.naver.com, brand.naver.com]
direct: false
`,
  gmarket_auction: `id: gmarket_auction
match:
  hosts: [www.gmarket.co.kr, gmarket.co.kr, item.gmarket.co.kr, browse.gmarket.co.kr, www.auction.co.kr, auction.co.kr, itempage3.auction.co.kr, browse.auction.co.kr]
direct: false
`,
  ssg: `id: ssg
match:
  hosts: [www.ssg.com, ssg.com, emart.ssg.com, m.ssg.com]
direct: false
`,
  // Apps whose server HTML holds an empty result ("0 movies", "no results") that their scripts fill in, so a direct
  // read looks complete and is wrong (field test 2026-11-24).
  kakao_map: `id: kakao_map
match:
  hosts: [map.kakao.com]
direct: false
render: always
`,
  megabox_movies: `id: megabox_movies
match:
  hosts: [www.megabox.co.kr, megabox.co.kr]
  paths: ["/movie", "/movie/{list}"]
direct: false
render: always
extract:
  main: "#movieList"
  drop: [".summary", ".screen-type2", ".megaOnly"]
`,
  arxiv_pdf: `id: arxiv_pdf
match:
  hosts: [arxiv.org]
  paths: ["/pdf/**"]
format: pdf
`,
};
