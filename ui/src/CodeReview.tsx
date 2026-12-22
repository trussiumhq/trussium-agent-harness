import { useEffect, useLayoutEffect, useRef, useState } from "react";
import "./CodeReview.css";

export type ReviewSource = { kind: "projects" | "sandboxes"; id: string; label: string; branch?: string };
type ReviewFile = {
  path: string; previous_path?: string; status: string; scope?: string;
  additions?: number; deletions?: number; patch?: string; limited?: boolean;
};
type Changes = { branch: string; base?: string; repository?: string; files: ReviewFile[]; limited?: boolean; notice?: string };
type Pull = { number: number; title: string; head: string; base: string; draft: boolean; author?: string };
type PullList = { repository: string; pulls: Pull[]; more: boolean };
type Patch = { patch: string; limited?: boolean };

async function reviewRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: "no-store", ...init });
  const data = await response.json();
  if (!response.ok) throw new Error(typeof data.detail === "string" ? data.detail : "Could not load the review.");
  return data as T;
}

function useReviewData<T>(url: string, refresh: number) {
  const [result, setResult] = useState<{ url: string; refresh: number; data?: T; error?: string }>();
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    reviewRequest<T>(url, { signal: controller.signal }).then(
      (data) => { if (!controller.signal.aborted) setResult({ url, refresh, data }); },
      (error: Error) => { if (!controller.signal.aborted) setResult({ url, refresh, error: error.message }); },
    );
    return () => controller.abort();
  }, [url, refresh]);
  const current = result?.url === url && result.refresh === refresh ? result : undefined;
  return { data: current?.data, error: current?.error, loading: Boolean(url && !current) };
}

const fileKey = (file: ReviewFile) => JSON.stringify([file.scope, file.path]);
const statusNames: Record<string, string> = {
  A: "Added", D: "Deleted", M: "Modified", R: "Renamed", C: "Copied", T: "Type changed", U: "Conflict",
  "?": "Untracked", added: "Added", removed: "Deleted", modified: "Modified", renamed: "Renamed", copied: "Copied",
};
const groupNames: Record<string, string> = { staged: "Staged", working: "Unstaged", untracked: "Untracked" };

function DiffLines({ patch, limited }: Patch) {
  const [wrap, setWrap] = useState(false);
  const [hunk, setHunk] = useState(0);
  const hunkRefs = useRef<HTMLDivElement[]>([]);
  const lines = patch.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const firstHunk = lines.findIndex(line => line.startsWith("@@ "));
  const displayLines = firstHunk === -1 ? lines : lines.slice(firstHunk);
  let oldLine = 0;
  let newLine = 0;
  let hunkCount = 0;
  let started = false;
  let additions = 0;
  let deletions = 0;
  const rows = displayLines.map((line, index) => {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (match) {
      oldLine = Number(match[1]);
      newLine = Number(match[2]);
      const slot = hunkCount++;
      started = true;
      return <div className="review-hunk" key={index} ref={el => { if (el) hunkRefs.current[slot] = el; }}>{line}</div>;
    }
    if (!started || line.startsWith("\\")) return <div key={index} className="review-meta-line">{line}</div>;
    const added = line.startsWith("+");
    const removed = line.startsWith("-");
    if (!added && !removed && !line.startsWith(" ")) return <div key={index} className="review-meta-line">{line}</div>;
    if (added) additions++;
    if (removed) deletions++;
    return <div key={index} className={`review-line ${added ? "review-added" : removed ? "review-removed" : ""}`}>
      <span>{added ? "" : oldLine++}</span><span>{removed ? "" : newLine++}</span>
      <span aria-hidden="true">{line[0]}</span><code>{line.slice(1)}</code>
    </div>;
  });
  const goToHunk = (index: number) => {
    setHunk(index);
    hunkRefs.current[index]?.scrollIntoView({ block: "start" });
  };
  return <>
    {limited && <p className="review-note">This patch exceeds the preview limit.</p>}
    <div className="review-diff-tools">
      {hunkCount > 0 && <div className="review-pages" aria-label="Hunk navigation">
        <button type="button" aria-label="Previous hunk" disabled={hunk === 0} onClick={() => goToHunk(hunk - 1)}>↑</button>
        <span>{hunk + 1} / {hunkCount} hunks</span>
        <button type="button" aria-label="Next hunk" disabled={hunk >= hunkCount - 1} onClick={() => goToHunk(hunk + 1)}>↓</button>
      </div>}
      <span className="review-diff-counts" aria-label={`${additions} additions, ${deletions} deletions`}><span>+{additions}</span> <span>−{deletions}</span></span>
      <button type="button" aria-pressed={wrap} onClick={() => setWrap(!wrap)}>Wrap lines</button>
    </div>
    <div tabIndex={0} aria-label="File diff" className={`review-diff ${wrap ? "review-wrap" : ""}`}>{rows}</div>
  </>;
}

function Pages({ page, more, setPage }: { page: number; more: boolean; setPage: (page: number) => void }) {
  if (page === 1 && !more) return null;
  return <div className="review-pages">
    <button type="button" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</button>
    <span>Page {page}</span>
    <button type="button" disabled={!more} onClick={() => setPage(page + 1)}>Next</button>
  </div>;
}

export function CodeReview({ source, api, close }: { source: ReviewSource; api: string; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const viewer = useRef<HTMLElement>(null);
  const [mode, setMode] = useState<"changes" | "published" | "pulls">("changes");
  const [wide, setWide] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [filter, setFilter] = useState("");
  const [pull, setPull] = useState<Pull>();
  const [pullPage, setPullPage] = useState(1);
  const [filePage, setFilePage] = useState(1);
  const [visible, setVisible] = useState(100);
  const [selection, setSelection] = useState("");
  const [handoff, setHandoff] = useState(false);
  const [title, setTitle] = useState("");
  const [sending, setSending] = useState(false);
  const [created, setCreated] = useState<number>();
  const [submitError, setSubmitError] = useState("");

  useLayoutEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);

  const id = encodeURIComponent(source.id);
  const local = source.kind === "projects";
  const reviewUrl = `${api}/api/review/${source.kind}/${id}/pulls`;
  const changesUrl = local ? `${api}/api/projects/${id}/review` : `${api}/api/sandboxes/${id}/review`;
  const publishedUrl = `${api}/api/sandboxes/${id}/diff`;
  const comparisonUrl = mode === "changes" ? changesUrl : mode === "published" ? publishedUrl : "";
  const changes = useReviewData<Changes>(comparisonUrl, refresh);
  const pulls = useReviewData<PullList>(mode === "pulls" && !pull ? `${reviewUrl}?page=${pullPage}` : "", refresh);
  const prFiles = useReviewData<{ files: ReviewFile[]; more: boolean }>(
    mode === "pulls" && pull ? `${reviewUrl}/${pull.number}/files?page=${filePage}` : "", refresh,
  );
  const fileData = mode === "pulls" ? prFiles : changes;
  const files = fileData.data?.files ?? [];
  const filtered = files.filter(file =>
    `${file.path} ${file.previous_path ?? ""}`.toLowerCase().includes(filter.trim().toLowerCase()));
  const file = filtered.find(file => fileKey(file) === selection) ?? filtered[0];
  const params = file?.scope ? new URLSearchParams({ scope: file.scope, path: file.path }) : null;
  const patchUrl = local ? `${changesUrl}/file` : changesUrl;
  const workspacePatch = useReviewData<Patch>(params ? `${patchUrl}?${params}` : "", refresh);
  const patch = params ? workspacePatch.data : file;
  const repository = changes.data?.repository || pulls.data?.repository;
  const [pullRepository, setPullRepository] = useState("");
  const currentRepository = pull ? pullRepository : repository;
  const githubUrl = currentRepository ? `https://github.com/${currentRepository}` : "";
  const resetFiles = () => { setFilter(""); setSelection(""); setVisible(100); };
  const openPull = (item: Pull) => {
    setPull(item);
    setPullRepository(repository ?? "");
    setFilePage(1);
    resetFiles();
  };
  const createPull = async (event: React.FormEvent) => {
    event.preventDefault();
    if (sending || !title.trim()) return;
    setSending(true);
    setSubmitError("");
    try {
      const result = await reviewRequest<{ number: number }>(`${api}/api/sandboxes/${id}/pr`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: title.trim() }),
      });
      setCreated(result.number);
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : "Could not create the pull request.");
    } finally {
      setSending(false);
    }
  };

  return <dialog ref={dialog} className={`code-review ${wide ? "code-review--wide" : ""}`}
    aria-labelledby="code-review-heading" onCancel={event => { event.preventDefault(); close(); }}
    onClick={event => { if (event.target === event.currentTarget) {
      const bounds = event.currentTarget.getBoundingClientRect();
      if (event.clientX < bounds.left) close();
    } }}>
    <header className="review-header">
      <div className="review-icon" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><path d="m9 6-6 6 6 6m6-12 6 6-6 6m-2-15-2 18"/></svg></div>
      <div className="review-heading"><h2 id="code-review-heading">Code review</h2><p>{source.label}{(changes.data?.branch ?? source.branch) && ` · ${changes.data?.branch ?? source.branch}`}</p></div>
      <button className="review-expand" type="button" aria-pressed={wide} onClick={() => setWide(!wide)}>{wide ? "Narrow" : "Expand"}</button>
      <button type="button" autoFocus aria-label="Close code review" onClick={close}>✕</button>
    </header>
    <nav className="review-nav" aria-label="Review views">
      <button type="button" aria-pressed={mode === "changes"} onClick={() => { setMode("changes"); setPull(undefined); resetFiles(); }}>{local ? "Local changes" : "Uncommitted changes"}</button>
      {!local && <button type="button" aria-pressed={mode === "published"} onClick={() => { setMode("published"); setPull(undefined); resetFiles(); }}>Published branch</button>}
      <button type="button" aria-pressed={mode === "pulls"} onClick={() => { setMode("pulls"); resetFiles(); }}>Open pull requests</button>
      <button className="review-refresh" type="button" onClick={() => setRefresh(value => value + 1)}>Refresh</button>
    </nav>
    {mode === "published" && <div className="review-note">
      {changes.data?.base && <strong>{changes.data.base} ← {changes.data.branch} · </strong>}
      Only changes pushed to GitHub appear here.
    </div>}
    {pull && <div className="review-pr-bar">
      <button type="button" onClick={() => { setPull(undefined); resetFiles(); }}>← All PRs</button>
      <div><strong>#{pull.number} {pull.title}</strong><small>{pull.base} ← {pull.head}</small></div>
      {githubUrl && <a href={`${githubUrl}/pull/${pull.number}/files`} target="_blank" rel="noreferrer">GitHub ↗</a>}
    </div>}
    {mode === "pulls" && !pull ? <section className="review-pulls" aria-label="Open pull requests">
      {pulls.loading && <p role="status">Loading pull requests…</p>}
      {pulls.error && <p role="alert">{pulls.error}</p>}
      {pulls.data?.pulls.length === 0 && <p>No open pull requests.</p>}
      {pulls.data?.pulls.map(item => <button key={item.number} type="button" onClick={() => openPull(item)}>
        <strong>#{item.number} {item.title}</strong>
        <small>{[item.draft ? "Draft" : "Open", item.author, `${item.base} ← ${item.head}`].filter(Boolean).join(" · ")}</small>
      </button>)}
      <Pages page={pullPage} more={Boolean(pulls.data?.more)} setPage={setPullPage}/>
    </section> : <>
      {fileData.error ? <p className="review-message" role="alert">{fileData.error}</p>
        : fileData.loading ? <p className="review-message" role="status">Loading changes…</p>
        : files.length === 0 ? <p className="review-message">{changes.data?.notice ?? (mode === "changes" ? (local ? "No local changes in this project." : "No uncommitted changes in this sandbox.") : "No file changes in this comparison.")}</p>
        : <div className="review-workspace">
          <div className="review-files">
            <div className="review-file-summary"><strong>{files.length} {files.length === 1 ? "file" : "files"}</strong>{mode === "pulls" && <span>on this page</span>}</div>
            <input type="search" placeholder="Filter changed files" aria-label="Filter changed files" value={filter} onChange={event => { setFilter(event.target.value); setVisible(100); }}/>
            {changes.data?.limited && <p className="review-note">Showing the first available changes.</p>}
            <ul aria-label="Changed files">
              {filtered.slice(0, visible).map(item => {
                const parts = item.path.split("/");
                const name = parts.pop();
                return <li key={fileKey(item)}><button type="button" aria-current={file === item ? "true" : undefined} title={item.path}
                  onClick={() => { setSelection(fileKey(item)); viewer.current?.scrollTo(0, 0); }}>
                  <span className="review-file-symbol" aria-hidden="true">{item.status === "?" ? "?" : item.status?.[0]?.toUpperCase() || "•"}</span>
                  <span className="review-file-name"><strong>{name}</strong><small>{[parts.join("/"), item.scope && groupNames[item.scope]].filter(Boolean).join(" · ")}</small></span>
                  <span className="review-file-counts">
                    {!item.additions && !item.deletions && item.scope !== "untracked" && <small>{statusNames[item.status] ?? item.status}</small>}
                    {!!item.additions && <span>+{item.additions}</span>}
                    {!!item.deletions && <span data-deletion>−{item.deletions}</span>}
                  </span>
                </button></li>;
              })}
            </ul>
            {!filtered.length && <p className="review-note">No matching files.</p>}
            {filtered.length > visible && <button type="button" onClick={() => setVisible(n => n + 100)}>Show more files</button>}
            {pull && <Pages page={filePage} more={Boolean(prFiles.data?.more)} setPage={n => { setFilePage(n); resetFiles(); }}/>}
          </div>
          <section ref={viewer} className="review-viewer" aria-label="Selected file">
            {file && <>
              <header className="review-file-header"><small>{statusNames[file.status] ?? file.status}{file.scope && file.scope !== "untracked" && ` · ${groupNames[file.scope]}`}</small>
                <strong>{file.path}</strong>{file.previous_path && <small>Renamed from {file.previous_path}</small>}</header>
              {params && workspacePatch.loading && <p className="review-message" role="status">Loading file diff…</p>}
              {params && workspacePatch.error && <p className="review-message" role="alert">{workspacePatch.error}</p>}
              {patch && (patch.patch ? <DiffLines key={`${fileKey(file)}:${refresh}:${filePage}`} patch={patch.patch} limited={patch.limited}/>
                : <p className="review-message">No text patch is available for this file.</p>)}
            </>}
          </section>
        </div>}
    </>}
    {mode === "published" && changes.data?.base && changes.data.branch !== changes.data.base && <footer className="review-footer">
      {created ? <a href={`${githubUrl}/pull/${created}`} target="_blank" rel="noreferrer">PR #{created} opened on GitHub ↗</a>
        : handoff ? <form onSubmit={createPull}>
          <label htmlFor="review-pr-title">Pull request title</label>
          <div><input id="review-pr-title" required value={title} onChange={event => setTitle(event.target.value)}/>
          <button type="submit" disabled={sending || !title.trim()}>{sending ? "Opening…" : "Open PR"}</button></div>
          {submitError && <p role="alert">{submitError}</p>}
        </form> : <button type="button" onClick={() => setHandoff(true)}>Create pull request</button>}
    </footer>}
  </dialog>;
}
