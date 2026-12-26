import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SidebarProvider } from "@/components/ui/sidebar";
import { APP_LINKS, AppLinks } from "./app-links";

function renderLinks() {
  return renderToStaticMarkup(
    <TooltipProvider>
      <SidebarProvider>
        <AppLinks />
      </SidebarProvider>
    </TooltipProvider>,
  );
}

test("sidebar exposes the GitHub repository and personal blog as safe external links", () => {
  const markup = renderLinks();
  expect(APP_LINKS).toEqual([
    { key: "github", label: "GitHub repository", href: "https://github.com/ryanzen9/Davora" },
    { key: "blog", label: "Personal blog", href: "https://www.ryanzeng.xyz" },
  ]);
  for (const link of APP_LINKS) {
    expect(markup).toContain(`href="${link.href}"`);
    expect(markup).toContain(`aria-label="${link.label} (opens in a new tab)"`);
    expect(markup).toContain(`>${link.label}</span>`);
  }
  const anchors = markup.match(/<a\b[^>]*>/g) ?? [];
  expect(anchors).toHaveLength(APP_LINKS.length);
  for (const anchor of anchors) {
    expect(anchor).toContain('target="_blank"');
    expect(anchor).toContain('rel="noopener noreferrer"');
  }
});
