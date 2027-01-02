import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";

const read = (file) => readFile(join("dist", file), "utf8");
const robots = await read("robots.txt");
const sitemap = await read("sitemap.xml");
const urls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(
  (match) => match[1],
);
const origin = "https://ki225.github.io";
assert.ok(robots.includes(`Sitemap: ${origin}/sitemap.xml`));
assert.equal(new Set(urls).size, urls.length, "Duplicate sitemap URLs");

for (const url of urls) {
  const { pathname } = new URL(url);
  assert.equal(url, origin + pathname);
  const html = await read(join(decodeURIComponent(pathname), "index.html"));
  const head = html.split("</head>")[0];
  assert.match(head, /<title>[^<]+<\/title>/, url);
  assert.match(head, /<meta name="description" content="[^"]+"/, url);
  assert.equal(head.match(/rel="canonical"/g)?.length, 1, url);
  assert.ok(head.includes(`rel="canonical" href="${url}"`), url);
  assert.ok(head.includes(`property="og:url" content="${url}"`), url);
  assert.match(html, /<div id="root"><[a-z]/, url);
  for (const [, path] of html.matchAll(/<a [^>]*href="(\/blog\/[^"?#]+)"/g)) {
    assert.ok(
      urls.includes(origin + path),
      `Broken link from ${url} to ${path}`,
    );
  }

  if (pathname.startsWith("/blog/") && pathname !== "/blog/") {
    assert.match(html, /class="article-body">[\s\S]+?<\/article>/, url);
    const data = html.match(
      /<script type="application\/ld\+json">(.+?)<\/script>/,
    );
    assert.ok(data, url);
    const article = JSON.parse(data[1]);
    assert.equal(article.mainEntityOfPage, url);
    assert.ok(article.headline, url);
    assert.match(article.datePublished, /^\d{4}-\d{2}-\d{2}$/, url);
  }
}

// Check the input directory independently so a missing glob match fails the build.
const files = await readdir("src/posts", { recursive: true });
const listing = await read("blog/index.html");
for (const file of files.filter((name) => name.endsWith(".md"))) {
  const path = `/blog/${encodeURIComponent(basename(file, ".md"))}/`;
  assert.ok(urls.includes(origin + path), `Missing sitemap entry for ${file}`);
  assert.ok(
    listing.includes(`href="${path}"`),
    `Missing article link for ${file}`,
  );
}
console.log(
  `Verified static HTML and metadata for ${urls.length} sitemap URLs.`,
);
