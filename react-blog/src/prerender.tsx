/// <reference types="node" />
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { renderToString } from "react-dom/server";
import { StaticRouter } from "react-router-dom";
import App from "./App";
import { getAllCategories, loadAllPosts } from "./utils/blogParser";
import { categoryPath, postPath } from "./utils/paths";

const template = await readFile("dist/index.html", "utf8");
const posts = loadAllPosts();
const paths = [
  "/",
  "/blog/",
  "/categories/",
  ...getAllCategories(posts).map(({ name }) => categoryPath(name)),
  ...posts.map(({ slug }) => postPath(slug)),
];

if (new Set(paths).size !== paths.length) throw new Error("Duplicate page URL");

for (const path of paths) {
  const directory = join("dist", decodeURIComponent(path));
  await mkdir(directory, { recursive: true });
  // React 19 places document metadata and image preloads before the root.
  const markup = renderToString(
    <div id="root">
      <StaticRouter location={path}>
        <App />
      </StaticRouter>
    </div>,
  );
  const start = markup.indexOf('<div id="root">');
  if (start < 0) throw new Error(`Missing root for ${path}`);
  const html = template
    .replace("</head>", () => markup.slice(0, start) + "</head>")
    .replace('<div id="root"></div>', () => markup.slice(start));
  await writeFile(join(directory, "index.html"), html);
}
console.log(`Rendered ${paths.length} pages including ${posts.length} posts.`);
