"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { cx } from "@/components/ui/cx";
import { readStoredNavMode, type NavMode } from "@/lib/nav-mode";
import { AccountMenu } from "./account-menu";
import { ContrastToggle } from "./contrast-toggle";
import { BottomTabBar } from "./bottom-tab-bar";
import { NavDrawer } from "./nav-drawer";
import { isNavActive, NAV_LINKS } from "./nav-links";

/**
 * Global chrome: slim header + unconstrained main. Pages wrap themselves in
 * <PageContainer>; the conversation screen uses the full viewport.
 *
 * Responsive nav (docs/ui/mobile.md §Primary nav): the desktop top-nav shows
 * at ≥md; below md one of two mobile chromes takes over per the persisted nav-mode — the
 * bottom tab bar (default) or a hamburger drawer. The mode is a two-value union,
 * so exactly one chrome is ever chosen. The bottom bar is suppressed on the
 * immersive conversation screen (its fixed footer would collide with the composer); the
 * hamburger lives in the header, so it stays available everywhere.
 */
export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const headerRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const header = headerRef.current;
    if (!header) return;
    const measure = () => document.documentElement.style.setProperty("--app-header-height", `${header.getBoundingClientRect().height}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    return () => { observer.disconnect(); document.documentElement.style.removeProperty("--app-header-height"); };
  }, [pathname]);
  const [navMode, setNavMode] = useState<NavMode>("tabs");

  // Sync the stored mode after mount (deferred past a microtask, per the
  // no-sync-setState-in-effects rule — mirrors ContrastToggle).
  useEffect(() => {
    const stored = readStoredNavMode();
    if (stored !== "tabs") void Promise.resolve().then(() => setNavMode(stored));
  }, []);

  // Immersive surfaces own the bottom edge (their composer would collide with the
  // fixed tab bar): the full-screen conversation page — but not the /chat hub,
  // which is a normal list page.
  const immersive = /^\/chat\/[^/]+/.test(pathname);
  const showBottomBar = navMode === "tabs" && !immersive;

  // The conversation page renders its own header (back link, portrait, menu) — on
  // phones the global header just stacks another ~52px of chrome on top of it.
  // Desktop keeps the wordmark/account menu at every width,
  // since there's room and the account menu has no other home. Anchored ($) to the
  // conversation route alone: nested pages like /chat/:id/inspector render a normal
  // PageContainer and must keep the global chrome.
  const isChatConversation = /^\/chat\/[^/]+$/.test(pathname);

  // Public pages render without workspace navigation or account requests.
  if (pathname === "/sign-in" || pathname === "/terms") return <>{children}</>;

  return (
    <>
      {/* h-13 (3.25rem) on the header itself, border included (border-box): the
          conversation screen sizes itself with calc(100dvh - 3.25rem) and a 1px
          mismatch puts a scrollbar on the document. Do not let this height drift. */}
      <header
        ref={headerRef}
        className={cx(
          "sticky top-0 z-40 h-13 border-b border-ink-600 bg-ink-900/90 backdrop-blur",
          isChatConversation && "hidden md:block",
        )}
      >
        <div className="mx-auto flex h-full max-w-7xl items-center gap-4 px-4 sm:gap-6 sm:px-6">
          {navMode === "drawer" ? <NavDrawer navMode={navMode} onNavModeChange={setNavMode} /> : null}
          <Link href="/" className="prose-display text-lg tracking-wide text-paper-50 italic">
            Vesper
          </Link>
          <nav className="hidden items-center gap-1 text-sm md:flex">
            {NAV_LINKS.map((link) => {
              const active = isNavActive(pathname, link);
              return (
                <Link
                  key={link.href}
                  href={link.href}
                  aria-current={active ? "page" : undefined}
                  className={cx(
                    "rounded-md px-2.5 py-1.5 transition-colors",
                    active ? "bg-ink-800 text-paper-50" : "text-paper-400 hover:text-paper-100",
                  )}
                >
                  {link.label}
                </Link>
              );
            })}
          </nav>
          <div className="ml-auto flex items-center gap-3">
            <ContrastToggle />
            <AccountMenu />
          </div>
        </div>
      </header>
      <main
        className={cx(
          "flex min-h-0 flex-1 flex-col",
          showBottomBar && "pb-[calc(3.5rem+env(safe-area-inset-bottom))] md:pb-0",
        )}
      >
        {children}
      </main>
      {showBottomBar ? <BottomTabBar navMode={navMode} onNavModeChange={setNavMode} /> : null}
    </>
  );
}

/** Standard reading-width wrapper for everything except the conversation screen. */
export function PageContainer({ children, wide = false }: { children: ReactNode; wide?: boolean }) {
  return (
    <div className={cx("mx-auto w-full px-4 py-8 sm:px-6", wide ? "max-w-7xl" : "max-w-5xl")}>{children}</div>
  );
}
