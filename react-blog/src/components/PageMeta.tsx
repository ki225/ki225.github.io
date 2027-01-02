import { profile } from "../data/profile";
import type { BlogPost } from "../utils/blogParser";
import { siteOrigin } from "../utils/paths";

interface PageMetaProps {
  title: string;
  description: string;
  path: string;
  post?: BlogPost;
}

// React 19 hoists these elements into the document head on both server and client.
export default function PageMeta({
  title,
  description,
  path,
  post,
}: PageMetaProps) {
  const url = siteOrigin + path;
  const image = new URL(
    post?.thumbnail || "/images/self/chiikawa.jpg",
    siteOrigin,
  ).href;
  const pageTitle = `${title} — ${profile.name}`;
  return (
    <>
      <title>{pageTitle}</title>
      <meta name="description" content={description} />
      <link rel="canonical" href={url} />
      <meta property="og:type" content={post ? "article" : "website"} />
      <meta property="og:site_name" content={profile.name} />
      <meta property="og:title" content={title} />
      <meta property="og:description" content={description} />
      <meta property="og:url" content={url} />
      <meta property="og:image" content={image} />
      {post && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify({
              "@context": "https://schema.org",
              "@type": "BlogPosting",
              headline: title,
              description,
              mainEntityOfPage: url,
              image,
              datePublished: post.date.split("T")[0],
              author: {
                "@type": "Person",
                name: profile.name,
                url: siteOrigin + "/",
              },
            }).replace(/</g, "\\u003c"),
          }}
        />
      )}
    </>
  );
}
