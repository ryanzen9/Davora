import { ExternalLink, Globe } from "lucide-react";
import {
  SidebarGroup,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar";

export const APP_LINKS = [
  {
    key: "github",
    label: "GitHub repository",
    href: "https://github.com/ryanzen9/Davora",
  },
  {
    key: "blog",
    label: "Personal blog",
    href: "https://www.ryanzeng.xyz",
  },
] as const;

function GitHubMark() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
      <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.84 1.237 1.84 1.237 1.07 1.834 2.807 1.304 3.492.997.108-.775.418-1.305.762-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
    </svg>
  );
}

function AppLinkIcon({ kind }: { kind: (typeof APP_LINKS)[number]["key"] }) {
  return kind === "github" ? <GitHubMark /> : <Globe />;
}

export function AppLinks({ onNavigate }: { onNavigate?: () => void }) {
  return (
    <SidebarGroup>
      <SidebarGroupLabel>Links</SidebarGroupLabel>
      <SidebarMenu className="gap-2 group-data-[collapsible=icon]:items-center">
        {APP_LINKS.map((link) => (
          <SidebarMenuItem key={link.key}>
            <SidebarMenuButton
              asChild
              tooltip={link.label}
              className="h-10 rounded-lg transition-colors duration-150 data-[active=false]:hover:bg-sidebar-accent/60 group-data-[collapsible=icon]:flex-col group-data-[collapsible=icon]:gap-0 [&>svg:first-child]:size-5!"
            >
              <a
                href={link.href}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`${link.label} (opens in a new tab)`}
                onClick={onNavigate}
              >
                <AppLinkIcon kind={link.key} />
                <span className="group-data-[collapsible=icon]:group-hover/menu-button:block! group-data-[collapsible=icon]:group-focus-visible/menu-button:block! group-data-[collapsible=icon]:w-11 group-data-[collapsible=icon]:text-center group-data-[collapsible=icon]:text-[11px] group-data-[collapsible=icon]:leading-3">
                  {link.label}
                </span>
                <ExternalLink className="ml-auto size-3.5 text-muted-foreground group-data-[collapsible=icon]:hidden" />
              </a>
            </SidebarMenuButton>
          </SidebarMenuItem>
        ))}
      </SidebarMenu>
    </SidebarGroup>
  );
}
