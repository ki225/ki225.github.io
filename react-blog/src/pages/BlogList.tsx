import PageMeta from "../components/PageMeta";
import { postPath } from "../utils/paths";
import { useState, useSyncExternalStore } from "react";
import { Link, useSearchParams, useNavigate } from "react-router-dom";
import Sidebar from "../components/Sidebar";
import {
  loadAllPosts,
  getAllTags,
  filterPostsByCategory,
  searchPosts,
  formatDate,
} from "../utils/blogParser";

// Static HTML contains the full list, even when a bookmarked URL has filters.
const subscribe = () => () => {};
function BlogList() {
  const [params] = useSearchParams();
  const query = useSyncExternalStore(
    subscribe,
    () => params.toString(),
    () => "",
  );
  return <ArticleList key={query} searchParams={new URLSearchParams(query)} />;
}

function ArticleList({ searchParams }: { searchParams: URLSearchParams }) {
  const navigate = useNavigate();
  const posts = loadAllPosts();
  const tags = getAllTags(posts);
  const search = searchParams.get("search") ?? "";
  const category = searchParams.get("category");
  const tag = searchParams.get("tag");
  const [searchQuery, setSearchQuery] = useState(search);
  const [displayedPosts, setDisplayedPosts] = useState(() => {
    if (search) return searchPosts(posts, search);
    if (category) return filterPostsByCategory(posts, category);
    if (tag)
      return posts.filter((post) =>
        post.tags.some((t) => t.toLowerCase() === tag.toLowerCase()),
      );
    return posts;
  });

  const categoryImages: { [key: string]: string } = {
    AWS: "https://images.unsplash.com/photo-1451187580459-43490279c0fa?w=800",
    Cloud: "https://images.unsplash.com/photo-1544197150-b99a580bb7a8?w=800",
    Networking:
      "https://images.unsplash.com/photo-1558494949-ef010cbdcc31?w=800",
    Security:
      "https://images.unsplash.com/photo-1563986768609-322da13575f3?w=800",
    Development:
      "https://images.unsplash.com/photo-1518770660439-4636190af475?w=800",
    DevOps:
      "https://images.unsplash.com/photo-1605745341112-85968b19335b?w=800",
    AI: "https://images.unsplash.com/photo-1677442136019-21780ecad995?w=800",
    Blockchain:
      "https://images.unsplash.com/photo-1639762681485-074b7f938ba0?w=800",
    Linux: "https://images.unsplash.com/photo-1629654297299-c8506221ca97?w=800",
    Career:
      "https://images.unsplash.com/photo-1454165804606-c3d57bc86b40?w=800",
  };

  return (
    <div className="blog-layout">
      <PageMeta
        path="/blog/"
        title="Writing"
        description="Articles by Kiki Huang on AWS, Kubernetes, 5G, Linux and software development."
      />
      <Sidebar tags={tags} />

      <main className="blog-main">
        <div className="blog-header">
          <div>
            <h1>Writing</h1>
          </div>
          <div className="blog-actions">
            <div className="search-container">
              <input
                type="text"
                aria-label="Search articles"
                placeholder="Search articles..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && searchQuery.trim()) {
                    navigate(
                      `/blog/?search=${encodeURIComponent(searchQuery.trim())}`,
                    );
                  } else if (e.key === "Escape") {
                    setSearchQuery("");
                    navigate("/blog/");
                  }
                }}
                className="search-input"
              />
              <button
                className="search-btn"
                onClick={() => {
                  if (searchQuery.trim()) {
                    navigate(
                      `/blog/?search=${encodeURIComponent(searchQuery.trim())}`,
                    );
                  }
                }}
              >
                Search
              </button>
              {searchQuery && (
                <button
                  className="clear-search-btn"
                  onClick={() => {
                    setSearchQuery("");
                    navigate("/blog/");
                  }}
                >
                  Clear
                </button>
              )}
            </div>
          </div>
        </div>

        <section className="articles-section">
          <div className="section-header">
            <h2>
              Articles{" "}
              <span className="article-count">{displayedPosts.length}</span>
            </h2>
            <div className="article-controls">
              <select
                className="sort-select"
                aria-label="Sort articles"
                onChange={(e) => {
                  const sorted = [...displayedPosts];
                  if (e.target.value === "date") {
                    sorted.sort(
                      (a, b) =>
                        new Date(b.date).getTime() - new Date(a.date).getTime(),
                    );
                  } else if (e.target.value === "title") {
                    sorted.sort((a, b) => a.title.localeCompare(b.title));
                  }
                  setDisplayedPosts(sorted);
                }}
              >
                <option value="date">Sort by Date</option>
                <option value="title">Sort by Title</option>
              </select>
            </div>
          </div>

          <div className="articles-grid">
            {displayedPosts.map((post, index) => (
              <Link
                key={post.id}
                to={postPath(post.slug)}
                className="article-card"
              >
                <div className="article-image">
                  <img
                    loading={index < 4 ? "eager" : "lazy"}
                    fetchPriority={index === 0 ? "high" : "auto"}
                    src={
                      post.thumbnail ||
                      categoryImages[post.category] ||
                      "https://images.unsplash.com/photo-1499750310107-5fef28a66643?w=800"
                    }
                    alt={post.title}
                  />
                </div>
                <div className="article-content">
                  <div className="article-meta">
                    <span>⏱ {post.readTime}</span>
                    <span>{formatDate(post.date)}</span>
                  </div>
                  <h3>{post.title}</h3>
                  <p>{post.excerpt}</p>
                  <div className="article-tags">
                    {post.tags.slice(0, 3).map((tag, index) => (
                      <span key={index} className="tag">
                        {tag}
                      </span>
                    ))}
                  </div>
                </div>
              </Link>
            ))}
          </div>

          {displayedPosts.length === 0 && (
            <div className="no-results">
              <p>
                {searchParams.get("search")
                  ? `No articles found for "${searchParams.get("search")}"`
                  : searchParams.get("tag")
                    ? `No articles found with tag "${searchParams.get("tag")}"`
                    : "No articles found in this category."}
              </p>
              {(searchParams.get("search") ||
                searchParams.get("tag") ||
                searchParams.get("category")) && (
                <button
                  className="clear-filter-btn"
                  onClick={() => navigate("/blog/")}
                >
                  Clear filters
                </button>
              )}
            </div>
          )}
        </section>
      </main>
    </div>
  );
}

export default BlogList;
