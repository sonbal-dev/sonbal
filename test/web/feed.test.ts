// RSS and Atom feeds are read as a list of entries, not as their XML.
import { describe, expect, it } from "vitest";
import { ENTRY_CHARS, feedMarkdown } from "../../src/web/convert/feed.js";

describe("feeds", () => {
  it("RSS: title, link, date, author and the text without its markup, also when that is escaped twice", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:dc="x">
      <channel><title>Press | Bank</title><link>https://bank.test/</link><description>Press | Bank</description>
      <item><title>Report [2026]</title><link><![CDATA[https://bank.test/view.do?id=1&menu=2]]></link>
        <description><![CDATA[&lt;p&gt;&lt;br&gt;&lt;/p&gt;&lt;p style=&quot;color: red&quot;&gt;The bank &amp;amp; its report.&lt;/p&gt;&lt;p&gt;Second line&lt;/p&gt;]]></description>
        <pubDate>Mon, 21 Dec 2026 21:00:00 GMT</pubDate><dc:creator>Research</dc:creator></item>
      <item><title>&lt;b&gt;Two&lt;/b&gt; &amp;#39;quoted&amp;#39;</title><guid>https://bank.test/2</guid><description>Two 'quoted'</description><enclosure url="https://bank.test/a.mp3" type="audio/mpeg"/></item>
      </channel></rss>`;
    const f = feedMarkdown(xml)!;
    expect(f).toMatchObject({ title: "Press | Bank", entries: 2, cut: 0 });
    expect(f.markdown).toBe([
      "# Press | Bank", "## [Report \\[2026\\]](https://bank.test/view.do?id=1&menu=2)", "Mon, 21 Dec 2026 21:00:00 GMT · Research", "The bank & its report.\nSecond line",
      "## [Two 'quoted'](https://bank.test/2)", "file: https://bank.test/a.mp3",
    ].join("\n\n"));
  });

  it("Atom: the entry's own link, its author and summary", () => {
    const xml = `<feed xmlns="http://www.w3.org/2005/Atom"><title>Blog</title><link rel="self" href="https://b.test/atom"/>
      <entry><title type="html">First</title><link rel="enclosure" href="https://b.test/f.zip"/><link href="https://b.test/1" rel="alternate"/><updated>2026-12-23T00:00:00Z</updated>
      <author><name>Ann</name><uri>https://b.test/ann</uri></author><summary>Short.</summary><content type="html">&lt;p&gt;The whole text, longer.&lt;/p&gt;</content></entry></feed>`;
    expect(feedMarkdown(xml)!.markdown).toBe("# Blog\n\n## [First](https://b.test/1)\n\n2026-12-23T00:00:00Z · Ann\n\nThe whole text, longer.");
  });

  it("a long text is cut and says by how much", () => {
    const f = feedMarkdown(`<rss><channel><item><title>T</title><description>${"a".repeat(ENTRY_CHARS + 7)}</description></item></channel></rss>`)!;
    expect(f.cut).toBe(1);
    expect(f.markdown).toContain("… (7 more characters)");
  });

  it("other XML, a feed with no entry and broken XML are left as they are", () => {
    for (const xml of ["<gesmes:Envelope><Cube rate='1'/></gesmes:Envelope>", "<rss><channel><title>x</title></channel></rss>", "plain text about <rss>", "<rss><channel><item><title>never closed", ""]) expect(feedMarkdown(xml)).toBeUndefined();
  });

  it("stays quick on a large feed", () => {
    const item = `<item><title>T</title><description>&lt;p style=&quot;a&quot;&gt;${"text &lt;b&gt;x&lt;/b&gt; ".repeat(200)}</description></item>`;
    const t = performance.now();
    expect(feedMarkdown(`<rss><channel>${item.repeat(500)}</channel></rss>`)!.entries).toBe(500);
    expect(performance.now() - t).toBeLessThan(3000);
  });
});
