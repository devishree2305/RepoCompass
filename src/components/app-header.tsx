"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

export function AppHeader() {
  const pathname = usePathname();
  return (
    <header className="app-header">
      <div className="header-inner">
        <Link className="brand" href="/" aria-label="RepoCompass overview">
          <span className="brand-mark" aria-hidden="true"><CompassMark /></span>
          <span>RepoCompass</span>
        </Link>
        <nav className="primary-nav" aria-label="Main navigation">
          <Link href="/" aria-current={pathname === "/" ? "page" : undefined}>Overview</Link>
          <Link href="/repositories" aria-current={pathname.startsWith("/repositories") ? "page" : undefined}>Repositories</Link>
        </nav>
        <a className="github-link" href="https://github.com/devishree2305/RepoCompass" target="_blank" rel="noreferrer">
          GitHub <span aria-hidden="true">↗</span>
        </a>
      </div>
    </header>
  );
}

export function CompassMark() {
  return <svg viewBox="0 0 24 24" fill="none" focusable="false" aria-hidden="true">
    <circle cx="12" cy="12" r="8.5" />
    <path d="m15.8 8.2-2.4 5.2-5.2 2.4 2.4-5.2 5.2-2.4Z" />
    <path d="M12 1.8v2M12 20.2v2M1.8 12h2M20.2 12h2" />
  </svg>;
}
