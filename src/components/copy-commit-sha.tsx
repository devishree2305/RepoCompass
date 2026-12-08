"use client";

import { useState } from "react";
import { copySourceText } from "../lib/client/file-explorer";

export function CopyCommitSha({ sha, label = "commit SHA", display = sha }: {
  sha: string;
  label?: string;
  display?: string;
}) {
  const [message, setMessage] = useState("");

  async function copy() {
    if (typeof navigator === "undefined" || !navigator.clipboard) {
      setMessage("Clipboard unavailable");
      return;
    }
    const copied = await copySourceText(sha, navigator.clipboard);
    setMessage(copied ? "Copied" : "Copy failed");
  }

  return <span className="commit-copy-wrap">
    <code title={sha}>{display}</code>
    <button className="copy-sha-button" type="button" onClick={() => void copy()} aria-label={`Copy ${label} ${sha}`} title={`Copy ${label}`}>
      <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false"><rect x="5.25" y="5.25" width="8" height="9" rx="1.3" /><path d="M10.75 5V3.5A1.5 1.5 0 0 0 9.25 2h-5A1.5 1.5 0 0 0 2.75 3.5v7A1.5 1.5 0 0 0 4.25 12h1" /></svg>
    </button>
    <span className="copy-sha-feedback" role="status" aria-live="polite">{message}</span>
  </span>;
}
