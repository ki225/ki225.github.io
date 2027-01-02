export const siteOrigin = "https://ki225.github.io";

export const postPath = (slug: string) => `/blog/${encodeURIComponent(slug)}/`;
export const categoryPath = (name: string) =>
  `/category/${encodeURIComponent(name.toLowerCase())}/`;
