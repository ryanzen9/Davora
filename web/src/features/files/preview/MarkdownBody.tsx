import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

/**
 * Allow only explicit safe link schemes. Relative links and obfuscated
 * javascript:/data:/vbscript: targets render as plain text instead of links.
 */
export function safeMarkdownUrl(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed) return null;
  let compact = "";
  for (const char of trimmed) {
    const code = char.charCodeAt(0);
    if (code > 0x20 && code !== 0x7f) compact += char;
  }
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(compact);
  if (scheme) {
    const protocol = scheme[1]!.toLowerCase();
    return protocol === "http" || protocol === "https" || protocol === "mailto" ? trimmed : null;
  }
  return trimmed.startsWith("#") ? trimmed : null;
}

const components: Components = {
  a: ({ href, children }) => {
    const safe = href ? safeMarkdownUrl(href) : null;
    if (!safe) return <span className="text-white/70">{children}</span>;
    return (
      <a href={safe} target="_blank" rel="noopener noreferrer nofollow">
        {children}
      </a>
    );
  },
  img: ({ alt }) => (
    <span className="inline-flex rounded-md border border-white/15 bg-white/5 px-2 py-0.5 text-xs text-white/60">
      Image not loaded{alt ? `: ${alt}` : ""}
    </span>
  ),
};

export function MarkdownBody({ source }: { source: string }) {
  return (
    <div className="markdown-body">
      <Markdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        urlTransform={(url) => safeMarkdownUrl(url) ?? ""}
        components={components}
      >
        {source}
      </Markdown>
    </div>
  );
}
