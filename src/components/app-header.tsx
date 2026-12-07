"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

export function AppHeader() {
  const pathname = usePathname();
  return (
    <header className="app-header">
      <div className="header-inner">
        <Link className="brand" href="/" aria-label="RepoCompass overview">
          <span className="brand-mark" aria-hidden="true">R</span>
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
