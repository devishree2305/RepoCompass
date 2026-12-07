"use client";

import { useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createSubmissionGate, submitRepository, validateSubmissionAndReleaseOnError } from "../lib/client/repositories";

export function RepositorySubmissionForm() {
  const router = useRouter();
  const [repositoryUrl, setRepositoryUrl] = useState("");
  const [ref, setRef] = useState("");
  const [error, setError] = useState("");
  const [invalidField, setInvalidField] = useState<"url" | "ref" | null>(null);
  const [activeRepositoryId, setActiveRepositoryId] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const locked = useRef(createSubmissionGate());

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!locked.current.tryAcquire()) return;
    const validationError = validateSubmissionAndReleaseOnError(locked.current, repositoryUrl, ref);
    if (validationError) {
      setError(validationError);
      setInvalidField(validationError.includes("branch, tag, or commit ref") ? "ref" : "url");
      setActiveRepositoryId(undefined);
      return;
    }
    setSubmitting(true);
    setError("");
    setInvalidField(null);
    setActiveRepositoryId(undefined);
    const result = await submitRepository({ repositoryUrl, ...(ref ? { ref } : {}) });
    if (result.ok) {
      router.push(`/repositories/${encodeURIComponent(result.value.repositoryId)}`);
      return;
    }
    setError(result.message);
    setInvalidField(null);
    setActiveRepositoryId(result.activeRepositoryId);
    locked.current.release();
    setSubmitting(false);
  }

  return (
    <form className="submission-form" onSubmit={handleSubmit} noValidate aria-busy={submitting}>
      <div className="field-group">
        <label htmlFor="repository-url">Public GitHub repository URL</label>
        <input id="repository-url" name="repositoryUrl" type="url" inputMode="url" autoComplete="url"
          placeholder="https://github.com/owner/repository" value={repositoryUrl}
          onChange={(event) => { setRepositoryUrl(event.target.value); setError(""); setInvalidField(null); setActiveRepositoryId(undefined); }}
          aria-invalid={invalidField === "url"} aria-describedby={invalidField === "url" ? "submission-error" : "repository-url-help"} required />
        <p id="repository-url-help" className="field-help">Public repositories only. RepoCompass indexes a bounded snapshot.</p>
      </div>
      <div className="field-group ref-field">
        <label htmlFor="repository-ref">Branch, tag, or commit <span className="optional-label">Optional</span></label>
        <input id="repository-ref" name="ref" type="text" autoComplete="off" maxLength={255}
          placeholder="Uses the default branch" value={ref}
          onChange={(event) => { setRef(event.target.value); setError(""); setInvalidField(null); setActiveRepositoryId(undefined); }}
          aria-invalid={invalidField === "ref"} aria-describedby={invalidField === "ref" ? "submission-error" : "repository-ref-help"} />
        <p id="repository-ref-help" className="field-help">Pin the request to a specific Git ref when needed.</p>
      </div>
      <button className="button button-primary submit-button" type="submit" disabled={submitting}>
        {submitting ? <><span className="spinner" aria-hidden="true" /> Submitting…</> : <>Index repository <span aria-hidden="true">→</span></>}
      </button>
      {error && <p className="form-error" id="submission-error" role="alert">
        {error}{activeRepositoryId && <> <Link href={`/repositories/${encodeURIComponent(activeRepositoryId)}`}>View active repository</Link></>}
      </p>}
    </form>
  );
}
