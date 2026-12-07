import type { Metadata } from "next";
import type { ReactNode } from "react";
import { AppHeader } from "../components/app-header";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "RepoCompass — Understand any codebase", template: "%s | RepoCompass" },
  description: "Explore public GitHub repositories with evidence-grounded indexing and clear repository context.",
};

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="en">
      <body><AppHeader />{children}</body>
    </html>
  );
}
