// A YouTube video page read from the data its server sends, without a browser.
import { describe, expect, it } from "vitest";
import { isYoutubeVideo, youtubeVideo } from "../../src/web/convert/youtube.js";

const player = {
  playabilityStatus: { status: "OK" },
  videoDetails: {
    videoId: "abc", title: 'A } "quoted" title', lengthSeconds: "3731", viewCount: "62752", author: "Someone",
    shortDescription: "First line\nsecond line\n\n\n\n0:00 Start", keywords: ["a", "b"],
  },
  microformat: {
    playerMicroformatRenderer: {
      publishDate: "2020-07-08T01:42:21-07:00", likeCount: "2199", category: "Sports", ownerProfileUrl: "http://www.youtube.com/@some",
      thumbnail: { thumbnails: [{ url: "https://i.ytimg.com/a.jpg" }] },
    },
  },
  captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ languageCode: "ko" }, { languageCode: "en", kind: "asr" }] } },
};
const pageOf = (p: unknown): string => `<html><body><script>var ytInitialPlayerResponse = ${JSON.stringify(p)};var meta = {"x":1};</script></body></html>`;

describe("a YouTube video page", () => {
  it("knows a video's address", () => {
    for (const u of ["https://www.youtube.com/watch?v=abc", "https://m.youtube.com/watch?v=abc&t=3", "https://www.youtube.com/shorts/a-b_c", "https://www.youtube.com/live/abc"]) expect(isYoutubeVideo(u), u).toBe(true);
    for (const u of ["https://www.youtube.com/@some", "https://www.youtube.com/watch", "https://www.youtube.com/results?search_query=x", "https://youtube.com.evil.test/watch?v=a", "nope"]) expect(isYoutubeVideo(u), u).toBe(false);
  });
  it("gives the facts and the whole description with its line breaks", () => {
    const v = youtubeVideo(pageOf(player))!;
    expect(v.title).toBe('A } "quoted" title');
    expect(v.image).toBe("https://i.ytimg.com/a.jpg");
    for (const line of [
      "- Channel: [Someone](https://www.youtube.com/@some)", "- Published: 2020-07-08T01:42:21-07:00", "- Length: 1:02:11", "- Views: 62,752",
      "- Likes: 2,199", "- Captions: ko, en (automatic)", "- Tags: a, b",
    ]) expect(v.markdown).toContain(line);
    expect(v.markdown).toContain("First line  \nsecond line\n\n0:00 Start");
    expect(v.markdown).not.toContain("Playback");
  });
  it("says why a video does not play, and is nothing for a page without one", () => {
    expect(youtubeVideo(pageOf({ ...player, playabilityStatus: { status: "LOGIN_REQUIRED", reason: "Sign in to confirm your age" } }))!.markdown).toContain("- Playback: Sign in to confirm your age");
    expect(youtubeVideo("<html>consent</html>")).toBeUndefined();
    expect(youtubeVideo(pageOf({ playabilityStatus: { status: "ERROR" } }))).toBeUndefined();
    expect(youtubeVideo('ytInitialPlayerResponse = {"a":')).toBeUndefined();
  });
});
