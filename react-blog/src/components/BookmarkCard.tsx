import { useMemo } from "react";
import "../styles/BookmarkCard.css";

interface BookmarkCardProps {
  url: string;
  title?: string;
  description?: string;
  image?: string;
}

function BookmarkCard({ url, title, description }: BookmarkCardProps) {
  const icons = useMemo(() => {
    try {
      const urlObj = new URL(url);
      return {
        favicon: `${urlObj.protocol}//${urlObj.host}/favicon.ico`,
        siteLogo: `https://www.google.com/s2/favicons?domain=${urlObj.hostname}&sz=128`,
      };
    } catch {
      return { favicon: "", siteLogo: "" };
    }
  }, [url]);

  const displayUrl = useMemo(() => {
    try {
      const urlObj = new URL(url);
      return urlObj.hostname;
    } catch {
      return url;
    }
  }, [url]);

  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="bookmark-card"
    >
      <span className="bookmark-content">
        <span className="bookmark-text">
          <span className="bookmark-title">{title || url}</span>
          {description && (
            <span className="bookmark-description">{description}</span>
          )}
          <span className="bookmark-link">
            {icons.favicon && (
              <img
                src={icons.favicon}
                alt=""
                className="bookmark-favicon"
                onError={(e) => {
                  (e.target as HTMLImageElement).style.display = "none";
                }}
              />
            )}
            <span>{displayUrl}</span>
          </span>
        </span>
        <span className="bookmark-icon">
          {icons.siteLogo && (
            <img
              src={icons.siteLogo}
              alt=""
              onError={(e) => {
                if ((e.target as HTMLImageElement).src !== icons.favicon) {
                  (e.target as HTMLImageElement).src = icons.favicon || "";
                } else {
                  (e.target as HTMLImageElement).style.display = "none";
                }
              }}
            />
          )}
        </span>
      </span>
    </a>
  );
}

export default BookmarkCard;
