// A YouTube list (search, channel, playlist) from the data its page carries (convert/youtube-list.ts).
import { describe, expect, it } from "vitest";
import { isYoutubeList, youtubeList } from "../../src/web/convert/youtube-list.js";

const page = (data: unknown): string => `<html><body><script>var ytInitialData = ${JSON.stringify(data)};</script><script>other({"a":1})</script></body></html>`;
const SEARCH = "https://www.youtube.com/results?search_query=korean+news", CHANNEL = "https://www.youtube.com/@some/videos";
const video = (id: string, title: string) => ({ videoRenderer: {
  videoId: id, title: { runs: [{ text: title }] }, longBylineText: { runs: [{ text: "Some News" }] }, viewCountText: { simpleText: "1,234 views" }, publishedTimeText: { simpleText: "1 day ago" },
  lengthText: { simpleText: "47:58" }, detailedMetadataSnippets: [{ snippetText: { runs: [{ text: "What " }, { text: "happened", bold: true }, { text: " today" }] } }], menu: { menuRenderer: { title: { simpleText: "Save" } } },
} });
const lockup = (id: string, title: string, type = "VIDEO") => ({ lockupViewModel: {
  contentId: id, contentType: `LOCKUP_CONTENT_TYPE_${type}`,
  contentImage: { thumbnailViewModel: { overlays: [{ thumbnailBottomOverlayViewModel: { badges: [{ thumbnailBadgeViewModel: { text: type === "VIDEO" ? "13:06" : "12 videos" } }] } }] } },
  metadata: { lockupMetadataViewModel: { title: { content: title }, metadata: { contentMetadataViewModel: { metadataRows: [{ metadataParts: [{ text: { content: "60K" }, leadingIcon: { name: "PLAY_ARROW_OUTLINED" } }, { text: { content: "2 days ago" } }] }] } } } },
} });

describe("a YouTube list from the page's own data", () => {
  it("knows the pages that list videos", () => {
    for (const u of [SEARCH, CHANNEL, "https://www.youtube.com/@some", "https://m.youtube.com/channel/UC_x-1/streams", "https://www.youtube.com/playlist?list=PL1", "https://www.youtube.com/c/some/shorts/"]) expect(isYoutubeList(u), u).toBe(true);
    for (const u of ["https://www.youtube.com/", "https://www.youtube.com/results", "https://www.youtube.com/watch?v=abc", "https://www.youtube.com/@some/community", "https://www.youtube.com/feed/history", "https://youtube.com.evil.test/@some"]) expect(isYoutubeList(u), u).toBe(false);
  });

  it("a search: each result with its channel, views, age, length and snippet, groups under their heading, no advertisement", () => {
    const r = youtubeList(page({ contents: { list: [
      { adSlotRenderer: { content: video("ad", "Buy this") } }, video("a1", "First [live]"),
      { channelRenderer: { title: { simpleText: "Some News" }, navigationEndpoint: { commandMetadata: { webCommandMetadata: { url: "/@some" } } }, videoCountText: { simpleText: "76K subscribers" } } },
      { shelfRenderer: { title: { simpleText: "Top news" }, content: { items: [{ gridVideoRenderer: { videoId: "g1", title: { simpleText: "In the group" }, viewCountText: { simpleText: "9 views" } } }] } } },
      video("a2", "Second"), video("a1", "First again"),
    ] } }), SEARCH)!;
    expect(r.count).toBe(4);
    expect(r.markdown).toBe([
      "# YouTube search: korean news", "",
      "1. [First \\[live\\]](https://www.youtube.com/watch?v=a1) · Some News · 1,234 views · 1 day ago · 47:58  ", "  What happened today",
      "2. [Some News](https://www.youtube.com/@some) · channel · 76K subscribers", "", "## Top news", "",
      "3. [In the group](https://www.youtube.com/watch?v=g1) · 9 views", "", "## More results", "",
      "4. [Second](https://www.youtube.com/watch?v=a2) · Some News · 1,234 views · 1 day ago · 47:58  ", "  What happened today", "",
    ].join("\n"));
  });

  it("a channel: its counts and description, videos, playlists and Shorts", () => {
    const r = youtubeList(page({
      metadata: { channelMetadataRenderer: { title: "Some", description: `About it. ${"More of it. ".repeat(80)}The last word.` } },
      header: { pageHeaderRenderer: { content: { pageHeaderViewModel: { metadata: { contentMetadataViewModel: { metadataRows: [{ metadataParts: [{ text: { content: "@some" } }, { text: { content: "28.1M5.9K", attachmentRuns: [{ startIndex: 5, length: 0 }] } }] }] } } } } } },
      contents: [lockup("v1", "A video"), lockup("PL9", "A list", "PLAYLIST"), { shortsLockupViewModel: { onTap: { innertubeCommand: { commandMetadata: { webCommandMetadata: { url: "/shorts/s1" } } } }, overlayMetadata: { primaryText: { content: "A short" }, secondaryText: { content: "7.8K views" } } } }],
    }), CHANNEL)!;
    expect(r.title).toBe("Some");
    expect(r.markdown).toContain("@some · 28.1M subscribers · 5.9K videos\n\nAbout it.");
    expect(r.markdown).toContain("The last word.");
    expect(r.markdown).toContain("1. [A video](https://www.youtube.com/watch?v=v1) · 60K views · 2 days ago · 13:06");
    expect(r.markdown).toContain("2. [A list](https://www.youtube.com/playlist?list=PL9) · playlist · ");
    expect(r.markdown).toContain("3. [A short](https://www.youtube.com/shorts/s1) · Shorts · 7.8K views");
  });

  it("a page without the data, or with no entry in it, is left to the browser", () => {
    expect(youtubeList("<html>consent</html>", SEARCH)).toBeUndefined();
    expect(youtubeList(page({ contents: {} }), SEARCH)).toBeUndefined();
    expect(youtubeList('ytInitialData = {"a":', SEARCH)).toBeUndefined();
  });
});
