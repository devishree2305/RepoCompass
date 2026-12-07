import Link from "next/link";
import { RepositoryBrowser } from "../components/repository-browser";
import { RepositorySubmissionForm } from "../components/repository-submission-form";

export default function HomePage() {
  return <main className="workspace page-overview">
    <section className="hero-panel" aria-labelledby="page-title">
      <div className="hero-copy">
        <p className="eyebrow"><span className="eyebrow-rule" /> Repository intelligence</p>
        <h1 id="page-title">Get your bearings<br /><span>in any codebase.</span></h1>
        <p className="hero-description">Turn an unfamiliar repository into a place you can navigate with confidence. Start with a public GitHub project.</p>
        <div className="hero-links"><Link href="/repositories" className="text-link">Browse repositories <span aria-hidden="true">→</span></Link><span className="hero-separator" aria-hidden="true">·</span><a className="text-link" href="https://github.com/devishree2305/RepoCompass" target="_blank" rel="noreferrer">Open source <span aria-hidden="true">↗</span></a></div>
      </div>
      <div className="hero-index" aria-label="Repository exploration workflow">
        <div className="index-label"><span className="pulse-dot" /> READY TO EXPLORE</div>
        <div className="index-path"><span className="path-index">01</span><span className="path-line" /><span>Repository</span></div>
        <div className="index-path path-muted"><span className="path-index">02</span><span className="path-line" /><span>Snapshot</span></div>
        <div className="index-path path-muted"><span className="path-index">03</span><span className="path-line" /><span>Code context</span></div>
        <p>One clear starting point for your next codebase.</p>
      </div>
    </section>

    <section className="intake-section" id="repository-intake" aria-labelledby="intake-title">
      <div className="intake-heading"><div><p className="eyebrow">Start here</p><h2 id="intake-title">Add a repository</h2></div><span className="step-chip">01 <span>/</span> 01</span></div>
      <p className="section-description">Paste a public GitHub URL to create a new indexed snapshot.</p>
      <RepositorySubmissionForm />
    </section>

    <RepositoryBrowser compact />
  </main>;
}
