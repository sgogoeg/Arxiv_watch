/* arXiv Radar dashboard. Static, no build step.
 *
 * The page stays behind a lock screen until a GitHub token with write access to the repository is verified (unlock).
 * Read-only data comes from the deployed site (data/*.json).
 * User edits are recorded as "ops" in localStorage, applied on top of the data for display,
 * and committed to the repo in a single commit on Sync (GitHub Git Data API).
 */
"use strict";

const EDIT_FILES = ["feedback.json", "library.json", "authors.json", "my_papers.json", "settings.json", "jobs_feedback.json"];
const DEFAULTS = {
  "feedback.json": { deleted: {}, cared: {}, checked: {} },
  "library.json": { folders: {}, papers: {} },
  "authors.json": { authors: [] },
  "my_papers.json": { papers: [] },
  "settings.json": {},
  "jobs_feedback.json": { starred: {}, dismissed: {}, duplicates: {}, distinct: {} },
};
const OP_FILE = {
  delete: "feedback.json", undelete: "feedback.json", care: "feedback.json", uncare: "feedback.json",
  day_check: "feedback.json", day_uncheck: "feedback.json",
  save: "library.json", unsave: "library.json", folder_create: "library.json",
  folder_rename: "library.json", folder_delete: "library.json", folder_topic: "library.json", folder_classify: "library.json",
  author_add: "authors.json", author_remove: "authors.json",
  mypaper_add: "my_papers.json", mypaper_remove: "my_papers.json",
  categories_set: "settings.json", topics_set: "settings.json", jobs_settings_set: "settings.json",
  job_star: "jobs_feedback.json", job_unstar: "jobs_feedback.json", job_dismiss: "jobs_feedback.json", job_undismiss: "jobs_feedback.json",
  job_status: "jobs_feedback.json", job_duplicate: "jobs_feedback.json", job_separate: "jobs_feedback.json",
};

const S = {
  cfg: {}, index: { days: [], topics: [] }, dayCache: {}, day: null,
  base: {}, view: {}, matches: { authors: {} }, citations: { papers: {} },
  jobs: { jobs: [] }, jobFilters: { rank: "PHD", region: "", source: "", sort: "deadline", q: "", showDismissed: false },
  pending: [], filters: { topic: "all", cat: "", min: null, q: "", showDeleted: false, followedOnly: false },
  sector: "all", calMonth: null, folder: null, openAuthor: null, openCite: null, statsDay: null, statsTab: "general",
};

// ------------------------------------------------------------------ utils
const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clone = (x) => JSON.parse(JSON.stringify(x));
const today = () => new Date().toISOString().slice(0, 10);
const ls = {
  get(k, d) { try { const v = localStorage.getItem("radar:" + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("radar:" + k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
};

async function getJSON(url, fallback) {
  try {
    const r = await fetch(url, { cache: "no-cache" });
    if (!r.ok) return fallback;
    return await r.json();
  } catch { return fallback; }
}

let toastTimer;
function toast(msg, action) {
  const t = $("#toast");
  t.innerHTML = `<span>${esc(msg)}</span>` + (action ? `<button type="button">${esc(action.label)}</button>` : "");
  t.hidden = false;
  if (action) t.querySelector("button").onclick = () => { t.hidden = true; action.run(); };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, action ? 6000 : 3000);
}

function nameKey(name) {
  let s = name.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
  if (s.includes(",")) { const [l, f] = s.split(",", 2); s = `${f} ${l}`; }
  return s.replace(/[.\-']/g, " ").replace(/[^a-z ]/g, "").split(/\s+/).filter(Boolean);
}
const lastName = (n) => { const t = nameKey(n); return t[t.length - 1] || ""; };

// INSPIRE record when the pipeline found one, arXiv otherwise.
const arxivUrl = (p) => p.abs_url || `https://arxiv.org/abs/${p.id}`;
const paperUrl = (p) => p.inspire_url || arxivUrl(p);

// LaTeX in titles and abstracts (KaTeX auto-render, loaded from the CDN).
const TEX_OPTS = {
  delimiters: [
    { left: "$$", right: "$$", display: true }, { left: "\\[", right: "\\]", display: true },
    { left: "$", right: "$", display: false }, { left: "\\(", right: "\\)", display: false },
  ],
  throwOnError: false,
};
function typeset(root) {
  if (!window.renderMathInElement) return;
  root.querySelectorAll(".tex").forEach((el) => {
    try { window.renderMathInElement(el, TEX_OPTS); } catch (e) { /* leave the raw text */ }
  });
}

// Chance a paper matches at least one topic (noisy-OR); the pipeline stores the same value as p.combined.
function combinedScore(p) {
  if (p.combined != null) return p.combined;
  const vals = Object.values(p.scores || {});
  if (!vals.length) return p.score ?? 0;
  return 1 - vals.reduce((m, v) => m * (1 - Math.min(Math.max(v, 0), 1)), 1);
}
const paperCats = (p) => (p.categories && p.categories.length ? p.categories : [p.primary_category].filter(Boolean));
const inCat = (p, cat) => paperCats(p).some((c) => c === cat || c.startsWith(cat + "."));

// ------------------------------------------------------------------ ops
function paperMeta(p) {
  const topics = (p.topics && p.topics.length) ? p.topics : (p.best_topic ? [p.best_topic] : []);
  const keep = ["id", "title", "authors", "abstract", "abs_url", "pdf_url", "primary_category", "categories", "published", "date", "doi", "inspire_url"];
  const m = {};
  keep.forEach((k) => { if (p[k] != null) m[k] = p[k]; });
  m.topics = topics;
  return m;
}

function applyOp(f, op) {
  const lib = f["library.json"], fb = f["feedback.json"];
  const cleanup = () => {
    const used = new Set(Object.values(lib.folders).flatMap((x) => x.papers));
    Object.keys(lib.papers).forEach((id) => { if (!used.has(id)) delete lib.papers[id]; });
  };
  switch (op.type) {
    case "delete":
      fb.deleted[op.id] = { date: op.date, title: op.paper.title, abstract: op.paper.abstract, topics: op.paper.topics || [] };
      delete fb.cared[op.id];
      break;
    case "undelete": delete fb.deleted[op.id]; break;
    case "care":
      fb.cared[op.id] = { date: op.date, title: op.paper.title, abstract: op.paper.abstract, topics: op.paper.topics || [] };
      delete fb.deleted[op.id];
      break;
    case "uncare": delete fb.cared[op.id]; break;
    case "day_check": fb.checked = fb.checked || {}; fb.checked[op.day] = op.date; break;
    case "day_uncheck": if (fb.checked) delete fb.checked[op.day]; break;
    case "folder_create":
      if (!lib.folders[op.name]) lib.folders[op.name] = { topic: op.topic || null, papers: [] };
      break;
    case "save": {
      const fo = lib.folders[op.folder] || (lib.folders[op.folder] = { topic: null, papers: [] });
      if (!fo.papers.includes(op.id)) fo.papers.unshift(op.id);
      lib.papers[op.id] = { ...(lib.papers[op.id] || {}), ...op.paper, saved: lib.papers[op.id]?.saved || op.date };
      break;
    }
    case "unsave": {
      const fo = lib.folders[op.folder];
      if (fo) fo.papers = fo.papers.filter((x) => x !== op.id);
      cleanup();
      break;
    }
    case "folder_rename":
      if (lib.folders[op.from] && !lib.folders[op.to]) {
        const next = {};
        Object.entries(lib.folders).forEach(([k, v]) => { next[k === op.from ? op.to : k] = v; });
        lib.folders = next;
      }
      break;
    case "folder_delete": delete lib.folders[op.name]; cleanup(); break;
    case "folder_topic": if (lib.folders[op.name]) lib.folders[op.name].topic = op.topic || null; break;
    case "folder_classify":
      if (lib.folders[op.name]) { if (op.on) lib.folders[op.name].classify = true; else delete lib.folders[op.name].classify; }
      break;
    case "author_add": {
      const list = f["authors.json"].authors;
      op.names.forEach((n) => { if (!list.some((a) => a.name.toLowerCase() === n.toLowerCase())) list.push({ name: n, openalex_id: null, added: op.date }); });
      break;
    }
    case "author_remove":
      f["authors.json"].authors = f["authors.json"].authors.filter((a) => a.name !== op.name);
      break;
    case "mypaper_add": {
      const list = f["my_papers.json"].papers;
      if (!list.some((p) => p.query === op.query)) list.push({ query: op.query, label: op.label || null, added: op.date });
      break;
    }
    case "topics_set":
      f["settings.json"].topics = op.topics;
      Object.entries(op.renames || {}).forEach(([from, to]) => {  // keep folders linked to a renamed topic
        Object.values(lib.folders).forEach((fo) => { if (fo.topic === from) fo.topic = to; });
      });
      Object.values(lib.folders).forEach((fo) => { if (fo.topic && !op.topics.some((t) => t.name === fo.topic)) fo.topic = null; });
      break;
    case "categories_set":
      f["settings.json"].categories = op.categories;
      break;
    case "jobs_settings_set": f["settings.json"].jobs = op.jobs; break;
    case "job_star": {  // track; an undone "Untrack" brings its status and dates back in op.job
      const st = f["jobs_feedback.json"].starred, was = st[op.id];
      st[op.id] = { status: "to_apply", ...was, ...op.job, starred: was?.starred || op.job.starred || op.date };
      delete f["jobs_feedback.json"].dismissed[op.id];
      break;
    }
    case "job_status": {
      const e = f["jobs_feedback.json"].starred[op.id];
      if (!e) break;
      e.status = op.status;
      if (op.status === "to_apply") delete e.applied;
      else if (op.status !== "withdrawn") e.applied = e.applied || op.date;
      break;
    }
    case "job_unstar": delete f["jobs_feedback.json"].starred[op.id]; break;
    case "job_dismiss": f["jobs_feedback.json"].dismissed[op.id] = op.date; delete f["jobs_feedback.json"].starred[op.id]; break;
    case "job_undismiss": delete f["jobs_feedback.json"].dismissed[op.id]; break;
    case "job_duplicate": f["jobs_feedback.json"].duplicates[op.id] = op.of; delete f["jobs_feedback.json"].distinct[op.id]; break;
    case "job_separate":  // `auto`: the pipeline matched it, so remember that it's a separate job
      delete f["jobs_feedback.json"].duplicates[op.id];
      if (op.auto) f["jobs_feedback.json"].distinct[op.id] = op.date;
      break;
    case "mypaper_remove":
      f["my_papers.json"].papers = f["my_papers.json"].papers.filter((p) => p.query !== op.query);
      break;
  }
  return f;
}

function normalizeFiles(f) {
  EDIT_FILES.forEach((n) => { f[n] = { ...clone(DEFAULTS[n]), ...(f[n] || {}) }; });
  return f;
}

function recompute() {
  S.view = normalizeFiles(clone(S.base));
  S.pending.forEach((op) => applyOp(S.view, op));
  const c = $("#pending-count");
  c.textContent = S.pending.length;
  c.hidden = S.pending.length === 0;
  const u = $("#unchecked-count");
  if (u) { const n = uncheckedDays().length; u.textContent = n; u.hidden = n === 0; }
  const j = $("#jobs-new-count");
  if (j) { const n = newJobs().length; j.textContent = n; j.hidden = n === 0; }
}

// An undo that exactly reverses the last unsynced edit removes that edit instead of queuing a new one.
const CANCELS = { day_uncheck: "day_check", day_check: "day_uncheck", undelete: "delete", uncare: "care", unsave: "save", author_remove: "author_add", mypaper_remove: "mypaper_add",
  job_unstar: "job_star", job_undismiss: "job_dismiss" };
function cancelsLast(op) {
  const last = S.pending[S.pending.length - 1];
  if (!last || CANCELS[op.type] !== last.type) return false;
  if (op.type === "day_check" || op.type === "day_uncheck") return last.day === op.day;
  if (["undelete", "uncare", "job_unstar", "job_undismiss"].includes(op.type)) return last.id === op.id;
  if (op.type === "unsave") return last.id === op.id && last.folder === op.folder;
  if (op.type === "author_remove") return last.names.length === 1 && last.names[0] === op.name;
  return last.query === op.query;
}

const sameSet = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

function push(op) {
  op.date = op.date || today();
  // Repeated category edits collapse into one; an edit back to the synced list cancels it.
  if (op.type === "topics_set") {
    const last = S.pending[S.pending.length - 1];
    if (last && last.type === "topics_set") { op.renames = { ...(last.renames || {}), ...(op.renames || {}) }; S.pending.pop(); }
    const base = (S.base["settings.json"] || {}).topics || S.cfg.topic_defs || [];
    if (JSON.stringify(op.topics) === JSON.stringify(base)) { ls.set("pending", S.pending); recompute(); render(); return; }
  }
  if (op.type === "categories_set") {
    const last = S.pending[S.pending.length - 1];
    if (last && last.type === "categories_set") S.pending.pop();
    const base = (S.base["settings.json"] || {}).categories || S.cfg.categories || [];
    if (sameSet(op.categories, base)) {
      ls.set("pending", S.pending); recompute(); render(); return;
    }
  }
  if (op.type === "jobs_settings_set") {
    const last = S.pending[S.pending.length - 1];
    if (last && last.type === "jobs_settings_set") S.pending.pop();
    if (JSON.stringify(op.jobs) === JSON.stringify((S.base["settings.json"] || {}).jobs ?? null)) { ls.set("pending", S.pending); recompute(); render(); return; }
  }
  if (op.type === "folder_classify") {  // only the last toggle per folder counts; toggling back cancels it
    S.pending = S.pending.filter((o) => !(o.type === "folder_classify" && o.name === op.name));
    const before = normalizeFiles(clone(S.base));
    S.pending.forEach((o) => applyOp(before, o));
    if (!!before["library.json"].folders[op.name]?.classify === !!op.on) { ls.set("pending", S.pending); recompute(); render(); return; }
  }
  if (op.type === "job_status") {  // likewise: only the last status per job counts
    S.pending = S.pending.filter((o) => !(o.type === "job_status" && o.id === op.id));
    const before = normalizeFiles(clone(S.base));
    S.pending.forEach((o) => applyOp(before, o));
    if (jobStatus(before["jobs_feedback.json"].starred[op.id]) === op.status) { ls.set("pending", S.pending); recompute(); render(); return; }
  }
  if (cancelsLast(op)) S.pending.pop();
  else S.pending.push(op);
  ls.set("pending", S.pending);
  recompute();
  render();
}

// ------------------------------------------------------------------ GitHub sync
function gh() {
  const repo = ls.get("repo", S.cfg.repo || ""), branch = ls.get("branch", S.cfg.branch || "main"), token = ls.get("token", "");
  return { repo, branch, token, dir: S.cfg.data_dir || "data" };
}

async function api(path, opts = {}) {
  const { token } = gh();
  const r = await fetch(`https://api.github.com${path}`, {
    ...opts,
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28", ...(opts.headers || {}) },
  });
  if (!r.ok) { const e = new Error(`${r.status} ${(await r.text()).slice(0, 200)}`); e.status = r.status; throw e; }
  return r.status === 204 ? null : r.json();
}

// ------------------------------------------------------------------ access gate
// The page opens only for a token that can push to the dashboard's repository (config.json `repo`).
// This hides the UI only: the deployed data/*.json files stay publicly readable on Pages.
const GATE_MSG = {
  missing: "",
  "bad-repo": "Enter the repository as owner/name.",
  "bad-token": "GitHub rejected this token. It may be expired or mistyped.",
  "no-access": "This token can't write to {repo}. It needs Contents: read and write on that repository.",
  offline: "Couldn't reach GitHub. Check your connection and try again.",
  error: "GitHub didn't answer as expected (rate limit or outage). Try again in a minute.",
};

async function checkAccess(repo, token) {
  if (!token) return "missing";
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo || "")) return "bad-repo";
  let r;
  try {
    r = await fetch(`https://api.github.com/repos/${repo}`, {
      cache: "no-store",
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" },
    });
  } catch { return "offline"; }
  if (r.status === 401) return "bad-token";
  if (r.status === 404 || (r.status === 403 && r.headers.get("x-ratelimit-remaining") !== "0")) return "no-access";
  if (!r.ok) return "error";
  const meta = await r.json().catch(() => ({}));
  return meta.permissions?.push ? "ok" : "no-access";
}

// Resolves once a token with write access is verified; until then only the lock screen shows.
async function unlock() {
  const fixedRepo = S.cfg.repo || "";
  const stored = ls.get("token", "");
  const first = await checkAccess(fixedRepo || ls.get("repo", ""), stored);
  if (first === "ok") return;
  const msg = $("#gate-msg"), btn = $("#gate-btn"), tokenIn = $("#gate-token");
  const show = (res, repo) => { msg.textContent = (GATE_MSG[res] ?? GATE_MSG.error).replace("{repo}", repo); };
  $("#gate-status").hidden = true;
  $("#gate-fields").hidden = false;
  $("#gate-repo").textContent = fixedRepo || "this dashboard's repository";
  $("#gate-repo-row").hidden = !!fixedRepo;
  $("#gate-repo-input").value = ls.get("repo", "");
  tokenIn.value = stored;
  show(first, fixedRepo || ls.get("repo", ""));
  (fixedRepo ? tokenIn : $("#gate-repo-input")).focus();
  return new Promise((resolve) => {
    $("#gate-form").onsubmit = async (e) => {
      e.preventDefault();
      const repo = fixedRepo || $("#gate-repo-input").value.trim(), token = tokenIn.value.trim();
      btn.disabled = true;
      msg.textContent = "";
      const res = await checkAccess(repo, token);
      btn.disabled = false;
      if (res !== "ok") { show(res === "missing" ? "bad-token" : res, repo); return; }
      ls.set("token", token);
      if (!fixedRepo) ls.set("repo", repo);
      $("#gate-form").onsubmit = null;
      tokenIn.value = "";
      resolve();
    };
  });
}

function b64decode(s) {
  const bin = atob(s.replace(/\n/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

async function readRemote(repo, dir, name, ref) {
  try {
    const res = await api(`/repos/${repo}/contents/${dir}/${name}?ref=${encodeURIComponent(ref)}`);
    return JSON.parse(b64decode(res.content));
  } catch (e) {
    if (e.status === 404) return clone(DEFAULTS[name]);
    throw e;
  }
}

async function loadEditableFromRepo() {
  const { repo, branch, token, dir } = gh();
  if (!repo || !token) return false;
  try {
    const files = await Promise.all(EDIT_FILES.map((n) => readRemote(repo, dir, n, branch)));
    EDIT_FILES.forEach((n, i) => { S.base[n] = files[i]; });
    return true;
  } catch (e) {
    console.warn("could not read repo files", e);
    return false;
  }
}

async function sync() {
  const { repo, branch, token, dir } = gh();
  if (!S.pending.length) { toast("Nothing to sync"); return; }
  if (!repo || !token) { openSettings(); toast("Add your repository and token first"); return; }
  const btn = $("#sync-btn");
  btn.disabled = true;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const ref = await api(`/repos/${repo}/git/ref/heads/${branch}`);
      const head = ref.object.sha;
      const commit = await api(`/repos/${repo}/git/commits/${head}`);
      const touched = [...new Set(S.pending.map((o) => OP_FILE[o.type]))];
      const files = {};
      for (const n of EDIT_FILES) files[n] = touched.includes(n) ? await readRemote(repo, dir, n, head) : clone(S.base[n] || DEFAULTS[n]);
      normalizeFiles(files);
      S.pending.forEach((op) => applyOp(files, op));
      const tree = await api(`/repos/${repo}/git/trees`, {
        method: "POST",
        body: JSON.stringify({
          base_tree: commit.tree.sha,
          tree: touched.map((n) => ({ path: `${dir}/${n}`, mode: "100644", type: "blob", content: JSON.stringify(files[n], null, 1) + "\n" })),
        }),
      });
      const summary = summarizeOps(S.pending);
      const newCommit = await api(`/repos/${repo}/git/commits`, {
        method: "POST",
        body: JSON.stringify({ message: `Dashboard edits: ${summary}`, tree: tree.sha, parents: [head] }),
      });
      try {
        await api(`/repos/${repo}/git/refs/heads/${branch}`, { method: "PATCH", body: JSON.stringify({ sha: newCommit.sha, force: false }) });
      } catch (e) {
        if (e.status === 422 && attempt < 2) continue; // branch moved; rebuild on the new head
        throw e;
      }
      S.base = files;
      S.pending = [];
      ls.set("pending", []);
      ls.set("base", { at: Date.now(), files: S.base });
      recompute();
      render();
      toast(`Synced: ${summary}`);
      return;
    }
  } catch (e) {
    console.error(e);
    toast(`Sync failed: ${e.message}`);
  } finally {
    btn.disabled = false;
  }
}

function summarizeOps(ops) {
  const n = {};
  ops.forEach((o) => { n[o.type] = (n[o.type] || 0) + 1; });
  const label = { delete: "deleted", undelete: "restored", care: "marked I care", uncare: "unmarked I care", save: "saved", unsave: "removed from folder", folder_create: "new folder",
    folder_rename: "renamed folder", folder_delete: "deleted folder", folder_topic: "folder topic", folder_classify: "classifier category", author_add: "author add",
    author_remove: "author removed", mypaper_add: "my paper added", mypaper_remove: "my paper removed", categories_set: "categories changed", topics_set: "topics changed", day_check: "day checked", day_uncheck: "day unchecked",
    jobs_settings_set: "jobs settings changed", job_star: "job tracked", job_unstar: "job untracked", job_status: "application status changed", job_dismiss: "job dismissed", job_undismiss: "job restored",
    job_duplicate: "job marked as the same posting", job_separate: "jobs separated" };
  return Object.entries(n).map(([k, v]) => `${v} ${label[k] || k}`).join(", ");
}

// ------------------------------------------------------------------ BibTeX (mirrors arxiv_radar/bibtex.py)
function ascii(s) { return (s || "").normalize("NFKD").replace(/[̀-ͯ]/g, ""); }
function bibYear(p) {
  for (const k of ["published", "date"]) if (p[k]) return String(p[k]).slice(0, 4);
  const m = /^(\d{2})(\d{2})\./.exec(p.id || "");
  return m ? `20${m[1]}` : "";
}
function citeKey(p) {
  const a = (p.authors && p.authors[0]) || "anon";
  const last = ascii(a.split(",")[0].trim().split(/\s+/).pop()).toLowerCase().replace(/[^a-z]/g, "") || "anon";
  const word = ascii(p.title).split(/\s+/).map((w) => w.toLowerCase().replace(/[^a-z]/g, "")).find((w) => w.length > 3) || "paper";
  return `${last}${bibYear(p)}${word}`;
}
function bibEsc(s) { return String(s || "").replace(/\s+/g, " ").trim().replace(/([&%#_$])/g, "\\$1"); }
function toBibtex(p) {
  const f = [["title", `{${bibEsc(p.title)}}`], ["author", (p.authors || []).map(bibEsc).join(" and ")], ["year", bibYear(p)],
    ["eprint", p.id], ["archivePrefix", "arXiv"], ["primaryClass", p.primary_category || ""], ["url", p.abs_url || `https://arxiv.org/abs/${p.id}`]];
  if (p.doi) f.push(["doi", p.doi]);
  return `@misc{${citeKey(p)},\n${f.filter(([, v]) => v).map(([k, v]) => `  ${k} = {${v}}`).join(",\n")}\n}`;
}
function download(name, text, type = "text/plain") {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ------------------------------------------------------------------ paper card
function followedSet() {
  return new Set((S.view["authors.json"]?.authors || []).map((a) => lastName(a.name)));
}

// A paper counts as selected when it reached a topic's threshold or has a followed author.
// Old day files without `topics` fall back to the combined score.
function isSelected(p) {
  if ((p.followed_authors || []).length) return true;
  if (p.topics) return p.topics.length > 0;
  return combinedScore(p) >= (S.index.threshold ?? 0.5);
}

// Score as an instrument reads it: ".92", "1.00".
const scoreText = (v) => (v >= 1 ? "1.00" : v.toFixed(2).replace(/^0/, ""));

// Author list: the first few names plus any followed author, so a long collaboration stays one line.
function authorLine(p) {
  const all = p.authors || [];
  const followed = new Set((p.followed_authors || []).map(lastName));
  const SHOW = 4;
  const parts = [];
  let skipped = 0, gap = false;
  all.forEach((a, i) => {
    const isF = followed.has(lastName(a));
    if (i < SHOW || isF) {
      if (gap) { parts.push("…"); gap = false; }
      parts.push(isF ? `<b>${esc(a)}</b>` : esc(a));
    } else { skipped++; gap = true; }
  });
  return parts.join(", ").replace(/, …,/g, " …") + (skipped ? ` <span class="more">+${skipped} more</span>` : "");
}

// opts: date (shown in the meta line), inFolder (Library), topic (the Daily chip in use, for the gauge)
function card(p, opts = {}) {
  const deleted = !!S.view["feedback.json"].deleted[p.id];
  const cared = !!S.view["feedback.json"].cared[p.id];
  const folders = Object.entries(S.view["library.json"].folders).filter(([, f]) => f.papers.includes(p.id)).map(([k]) => k);
  const topics = Object.keys(p.scores || {});
  const thr = S.index.threshold ?? 0.5;
  // Gauge: the selected topic's score, or the combined score; no gauge for papers without scores (Library).
  const topic = opts.topic && opts.topic !== "all" ? opts.topic : null;
  const v = topic ? (p.scores?.[topic] ?? 0) : topics.length ? combinedScore(p) : null;
  const hit = v != null && (topic ? v >= thr : topics.some((t) => p.scores[t] >= thr));
  const gaugeTitle = topic ? `${topic}: ${v?.toFixed(2)}` : topics.length > 1 ? `Combined: ${v?.toFixed(2)}, the chance it matches at least one topic` : `${topics[0] || "Score"}: ${v?.toFixed(2)}`;
  const gauge = v == null ? "" : `<div class="gauge-cell ${hit ? "hit" : ""}" title="${esc(gaugeTitle)} (threshold ${thr})">
      <span class="gauge ${hit ? "hit" : ""}" style="--v:${Math.min(Math.max(v, 0), 1).toFixed(3)};--t:${thr}" aria-hidden="true"></span>
      <span class="gauge-n"><span class="sr-only">Score </span>${scoreText(v)}</span></div>`;
  const readouts = topics.length > 1 ? `<div class="readouts">${topics.map((t) => {
    const s = p.scores[t] ?? 0;
    return `<span class="${s >= thr ? "hit" : ""}">${esc(t)}<b>${scoreText(s)}</b></span>`;
  }).join("")}</div>` : "";
  const why = [];
  if (p.why) {
    Object.entries(p.why.keywords || {}).forEach(([t, k]) => why.push(`Keywords (${esc(t)}): ${k.map(esc).join(", ")}`));
    if (p.why.closest && p.why.closest.title) why.push(`Similar to <a class="tex" href="https://arxiv.org/abs/${esc(p.why.closest.id)}" target="_blank" rel="noopener">${esc(p.why.closest.title)}</a>`);
  }
  const followedTag = (p.followed_authors || []).length ? `<span class="tag follow">Followed: ${p.followed_authors.map(esc).join(", ")}</span>` : "";
  return `<article class="card ${deleted ? "deleted" : ""} ${gauge ? "" : "no-gauge"}" data-id="${esc(p.id)}" tabindex="-1">
    ${gauge || "<div></div>"}
    <div class="body">
      <h3><a class="tex" href="${esc(paperUrl(p))}" target="_blank" rel="noopener" title="${p.inspire_url ? "Open on INSPIRE" : "Open on arXiv"}">${esc(p.title)}</a></h3>
      <div class="authors">${authorLine(p)}</div>
      <div class="meta">
        <span class="id">${esc(p.id)}</span>
        ${p.primary_category ? `<span class="tag">${esc(p.primary_category)}</span>` : ""}
        ${p.announce_type === "cross" ? `<span class="tag">cross-list</span>` : ""}
        ${followedTag}
        ${cared ? `<span class="tag cared">★ I care</span>` : ""}
        ${folders.map((f) => `<span class="tag saved" title="Saved in ${esc(f)}">▸ ${esc(f)}</span>`).join("")}
        ${opts.date ? `<span>${esc(opts.date)}</span>` : ""}
      </div>
      ${readouts}
      ${why.length ? `<div class="why">${why.join("; ")}</div>` : ""}
      ${p.abstract ? `<details class="abs"><summary>Abstract</summary><p class="tex">${esc(p.abstract)}</p></details>` : ""}
      <div class="actions">
        <button class="act ${cared ? "on" : ""}" data-act="${cared ? "uncare" : "care"}" aria-pressed="${cared}"
          title="Train the classifier on this paper without adding it to a folder"><span class="glyph" aria-hidden="true">${cared ? "★" : "☆"}</span>I care</button>
        <span class="save-menu"><button class="act" data-act="save-open" aria-haspopup="true"><span class="glyph" aria-hidden="true">+</span>Save</button></span>
        ${opts.inFolder ? `<button class="act danger" data-act="unsave" data-folder="${esc(opts.inFolder)}"><span class="glyph" aria-hidden="true">✕</span>Remove from folder</button>`
          : deleted ? `<button class="act" data-act="undelete"><span class="glyph" aria-hidden="true">↺</span>Restore</button>`
          : `<button class="act danger" data-act="delete"><span class="glyph" aria-hidden="true">✕</span>Delete</button>`}
        <span class="act-links">
          <a class="act link" href="${esc(p.pdf_url || `https://arxiv.org/pdf/${p.id}`)}" target="_blank" rel="noopener">PDF</a>
          ${p.inspire_url ? `<a class="act link" href="${esc(arxivUrl(p))}" target="_blank" rel="noopener">arXiv</a>` : ""}
        </span>
      </div>
    </div>
  </article>`;
}

// Papers rendered in the current view, by id, so card actions can find their metadata.
let cardPapers = {};

function bindCards(root) {
  root.querySelectorAll(".card").forEach((el) => {
    const p = cardPapers[el.dataset.id];
    el.querySelectorAll("[data-act]").forEach((b) => {
      b.onclick = (ev) => {
        ev.stopPropagation();
        const act = b.dataset.act;
        if (act !== "save-open") rememberFocus(el, act);
        if (act === "care") { push({ type: "care", id: p.id, paper: paperMeta(p) }); toast("Marked: the classifier will learn from it"); }
        else if (act === "uncare") push({ type: "uncare", id: p.id });
        else if (act === "delete") {
          push({ type: "delete", id: p.id, paper: paperMeta(p) });
          toast("Deleted", { label: "Undo", run: () => push({ type: "undelete", id: p.id }) });
        } else if (act === "undelete") push({ type: "undelete", id: p.id });
        else if (act === "unsave") push({ type: "unsave", id: p.id, folder: b.dataset.folder });
        else if (act === "save-open") openSaveMenu(b.parentElement, p);
      };
    });
  });
}

// The view re-renders after every edit. Put focus back on the same control, or on the next paper when this one
// left the list, so keyboard users keep their place.
const TOGGLED = { care: "uncare", uncare: "care", delete: "undelete", undelete: "delete" };
function rememberFocus(cardEl, act) {
  const next = cardEl.nextElementSibling?.matches(".card") ? cardEl.nextElementSibling : cardEl.previousElementSibling;
  S.focusAfter = { id: cardEl.dataset.id, act, next: next?.dataset.id || null };
}
function restoreFocus(root) {
  const f = S.focusAfter;
  S.focusAfter = null;
  if (!f) return;
  const byId = (id) => [...root.querySelectorAll(".card")].find((c) => c.dataset.id === id);
  const el = byId(f.id);
  const target = el ? (el.querySelector(`[data-act="${TOGGLED[f.act] || f.act}"]`) || el) : (f.next && byId(f.next));
  if (target) target.focus({ preventScroll: true });
}

function openSaveMenu(anchor, p) {
  document.querySelectorAll(".save-pop").forEach((x) => x.remove());
  const lib = S.view["library.json"];
  const pop = document.createElement("div");
  pop.className = "save-pop";
  pop.innerHTML = Object.keys(lib.folders).map((f) => {
    const has = lib.folders[f].papers.includes(p.id);
    return `<button type="button" data-f="${esc(f)}">${has ? "✓ " : ""}${esc(f)}</button>`;
  }).join("") + `<form class="new"><input placeholder="New folder" aria-label="New folder name"><button class="btn small">Add</button></form>`;
  anchor.appendChild(pop);
  pop.querySelectorAll("button[data-f]").forEach((b) => {
    b.onclick = (ev) => {
      ev.stopPropagation();
      const f = b.dataset.f;
      if (lib.folders[f].papers.includes(p.id)) push({ type: "unsave", id: p.id, folder: f });
      else { push({ type: "save", id: p.id, folder: f, paper: paperMeta(p) }); toast(`Saved to ${f}`); }
    };
  });
  const form = pop.querySelector("form");
  form.onclick = (ev) => ev.stopPropagation();
  form.onsubmit = (ev) => {
    ev.preventDefault();
    const name = form.querySelector("input").value.trim();
    if (!name) return;
    push({ type: "folder_create", name });
    push({ type: "save", id: p.id, folder: name, paper: paperMeta(p) });
    toast(`Saved to ${name}`);
  };
  setTimeout(() => form.querySelector("input").focus(), 0);
}
document.addEventListener("click", () => document.querySelectorAll(".save-pop").forEach((x) => x.remove()));

// ------------------------------------------------------------------ views
async function loadDay(date) {
  if (!S.dayCache[date]) S.dayCache[date] = await getJSON(`data/days/${date}.json`, null);
  return S.dayCache[date];
}

// ------------------------------------------------------------------ daily summary (strip + donut)
// Four categorical slots (validated for color-vision deficiency on both themes) plus a grey "Other".
const SLICE_VARS = ["--cat-1", "--cat-2", "--cat-3", "--cat-4"];

function donut(parts, total) {
  const R = 60, r = 36, C = 70;
  let a0 = -Math.PI / 2;
  const pt = (rad, a) => `${(C + rad * Math.cos(a)).toFixed(2)},${(C + rad * Math.sin(a)).toFixed(2)}`;
  const slices = parts.map((p) => {
    const frac = p.n / total;
    if (frac >= 0.9999) {
      return `<g><title>${esc(p.label)}: ${p.n} (100%)</title><circle cx="${C}" cy="${C}" r="${(R + r) / 2}" fill="none" stroke="var(${p.color})" stroke-width="${R - r}"/></g>`;
    }
    const a1 = a0 + frac * 2 * Math.PI, large = frac > 0.5 ? 1 : 0;
    const d = `M${pt(R, a0)} A${R},${R} 0 ${large} 1 ${pt(R, a1)} L${pt(r, a1)} A${r},${r} 0 ${large} 0 ${pt(r, a0)} Z`;
    a0 = a1;
    return `<path d="${d}" fill="var(${p.color})" stroke="var(--surface)" stroke-width="2"><title>${esc(p.label)}: ${p.n} (${pct(p.n, total)})</title></path>`;
  }).join("");
  return `<svg class="donut" viewBox="0 0 140 140" role="img" aria-label="Selected papers by category">${slices}
    <text x="70" y="68" text-anchor="middle" class="donut-n">${total}</text><text x="70" y="86" text-anchor="middle" class="donut-l">selected</text></svg>`;
}

// One line above the list (count, stacked category bar, top categories); opens to the donut and the day's facts.
function summaryStrip(d, deleted) {
  const sel = d.papers.filter((p) => !deleted[p.id] && isSelected(p));
  const fetched = d.counts?.fetched ?? d.papers.length;
  const open = ls.get("strip-open", false);
  const total = sel.length;
  const head = `<span class="strip-n"><b>${total}</b> of ${fetched} selected</span>`;
  if (!total) return `<details class="strip" ${open ? "open" : ""}><summary>${head}<span class="strip-cats">Nothing reached your threshold today.</span></summary></details>`;
  const byCat = {};
  sel.forEach((p) => { const c = p.primary_category || "(unknown)"; byCat[c] = (byCat[c] || 0) + 1; });
  const ranked = Object.entries(byCat).sort((a, b) => b[1] - a[1]);
  const parts = ranked.slice(0, SLICE_VARS.length).map(([label, n], i) => ({ label, n, color: SLICE_VARS[i] }));
  const rest = ranked.slice(parts.length).reduce((a, [, n]) => a + n, 0);
  if (rest) parts.push({ label: ranked.length - parts.length === 1 ? ranked[parts.length][0] : "Other", n: rest, color: "--series-other" });
  const fb = S.view["feedback.json"], lib = S.view["library.json"];
  const ids = new Set(d.papers.map((p) => p.id));
  const savedToday = new Set(Object.values(lib.folders).flatMap((f) => f.papers).filter((id) => ids.has(id))).size;
  const caredToday = Object.keys(fb.cared).filter((id) => ids.has(id)).length;
  const deletedToday = Object.keys(fb.deleted).filter((id) => ids.has(id)).length;
  const topics = d.topics || [];
  const terms = (d.stats?.personal?.top_terms || []).slice(0, 4).map((t) => t[0]);
  const followed = sel.filter((p) => (p.followed_authors || []).length).length;
  const bar = parts.map((p) => `<i style="flex:${p.n};background:var(${p.color})" title="${esc(p.label)}: ${p.n}"></i>`).join("");
  return `<details class="strip" ${open ? "open" : ""}><summary title="${pct(total, fetched)} of the day's papers">${head}
      <span class="stackbar" aria-hidden="true">${bar}</span>
      <span class="strip-cats">${parts.slice(0, 3).map((p) => `${esc(p.label)} ${p.n}`).join(", ")}</span></summary>
    <div class="summary-body">
      ${donut(parts, total)}
      <ul class="legend-list">${parts.map((p) => `<li><i class="sw" style="background:var(${p.color})"></i><span class="name">${esc(p.label)}</span><span class="v">${p.n}</span><span class="muted">${pct(p.n, total)}</span></li>`).join("")}</ul>
      <dl class="facts">
        ${topics.length > 1 ? topics.map((t) => `<dt>${esc(t)}</dt><dd>${sel.filter((p) => (p.topics || []).includes(t)).length}</dd>`).join("") : ""}
        <dt>Followed authors</dt><dd>${followed}</dd>
        <dt>Saved</dt><dd>${savedToday}</dd>
        <dt>I care</dt><dd>${caredToday}</dd>
        <dt>Deleted</dt><dd>${deletedToday}</dd>
        ${terms.length ? `<dt>Frequent terms</dt><dd class="terms">${terms.map(esc).join(", ")}</dd>` : ""}
      </dl>
    </div></details>`;
}

async function renderDaily(v) {
  if (!S.index.days.length) {
    v.innerHTML = `<div class="empty">No days yet. The daily GitHub Action writes the first one after its next run.</div>`;
    return;
  }
  S.day = S.day || S.index.days[0].date;
  const d = await loadDay(S.day);
  if (!d) { v.innerHTML = `<div class="empty">Could not load ${esc(S.day)}.</div>`; return; }
  const f = S.filters;
  const thr = S.index.threshold ?? 0.5;
  if (f.min == null) f.min = 0;
  const deleted = S.view["feedback.json"].deleted;
  const q = f.q.toLowerCase();
  const all = d.papers;
  const counts = { all: all.filter((p) => !deleted[p.id]).length };
  const dayTopics = d.topics || S.index.topics || [];
  const overviewTopics = new Set(currentTopics().filter((t) => t.aggregate).map((t) => t.name));
  if (f.topic !== "all" && !dayTopics.includes(f.topic)) f.topic = "all";
  // category filter: every category on the day's papers (primary and cross-lists), plus whole archives
  const catCount = {};
  all.forEach((p) => { if (!deleted[p.id]) new Set(paperCats(p)).forEach((c) => { catCount[c] = (catCount[c] || 0) + 1; }); });
  const archives = {};
  Object.keys(catCount).forEach((c) => { if (c.includes(".")) { const a = c.split(".")[0]; (archives[a] = archives[a] || []).push(c); } });
  const catOptions = Object.entries(catCount).sort((a, b) => b[1] - a[1]).map(([c, n]) => [c, c, n]);
  Object.entries(archives).filter(([, subs]) => subs.length > 1).forEach(([a]) => {
    catOptions.push([a, `${a}.*`, all.filter((p) => !deleted[p.id] && inCat(p, a)).length]);
  });
  if (f.cat && !catOptions.some(([c]) => c === f.cat)) f.cat = "";
  const inScope = (p) => !f.cat || inCat(p, f.cat);
  counts.all = all.filter((p) => !deleted[p.id] && inScope(p) && isSelected(p)).length;
  dayTopics.forEach((t) => { counts[t] = all.filter((p) => !deleted[p.id] && inScope(p) && (p.scores?.[t] ?? 0) >= thr).length; });
  const list = all.filter((p) => {
    if (!f.showDeleted && deleted[p.id]) return false;
    if (!inScope(p)) return false;
    if (f.followedOnly && !(p.followed_authors || []).length) return false;
    const s = f.topic === "all" ? combinedScore(p) : (p.scores?.[f.topic] ?? 0);
    if (f.topic !== "all" && s < thr && !(p.followed_authors || []).length) return false;
    if (s < f.min && !(p.followed_authors || []).length) return false;
    if (q && !`${p.title} ${p.abstract} ${(p.authors || []).join(" ")}`.toLowerCase().includes(q)) return false;
    return true;
  });
  if (f.topic !== "all") list.sort((a, b) => (b.scores?.[f.topic] ?? 0) - (a.scores?.[f.topic] ?? 0));
  else list.sort((a, b) => combinedScore(b) - combinedScore(a));
  // Combined lists the selected papers; the rest wait, folded, under the threshold line.
  const above = f.topic === "all" ? list.filter(isSelected) : list;
  const below = f.topic === "all" ? list.filter((p) => !isSelected(p)) : [];
  cardPapers = Object.fromEntries(all.map((p) => [p.id, p]));
  const sources = d.score_source || {};
  const untrained = Object.entries(sources).filter(([, s]) => s !== "model").map(([t]) => t);
  const idx = S.index.days.findIndex((x) => x.date === S.day);
  const filtersOpen = ls.get("filters-open", false);
  const active = [f.cat, f.min > 0, f.followedOnly, f.showDeleted].filter(Boolean).length;
  const rows = (ps) => ps.map((p) => card(p, { topic: f.topic })).join("");
  const emptyAbove = below.length ? "No papers reached your threshold. Open the list below to see the closest ones." : "No papers match these filters.";
  v.innerHTML = `
    <div class="toolbar day-bar">
      <button class="btn small" id="prev" ${idx >= S.index.days.length - 1 ? "disabled" : ""} aria-label="Previous day">←</button>
      <select id="day" aria-label="Day">${S.index.days.map((x) => `<option value="${esc(x.date)}" ${x.date === S.day ? "selected" : ""}>${esc(x.date)}${isChecked(x.date) ? " ✓" : ""}</option>`).join("")}</select>
      <button class="btn small" id="next" ${idx <= 0 ? "disabled" : ""} aria-label="Next day">→</button>
      <button class="btn small check-day ${isChecked(S.day) ? "on" : ""}" id="check-day" aria-pressed="${isChecked(S.day)}"
        title="Keep track of which days you've gone through (see Calendar)">${isChecked(S.day) ? "✓ Checked" : "Mark checked"}</button>
      <input type="search" class="grow" id="q" placeholder="Search title, abstract, authors" aria-label="Search papers" value="${esc(f.q)}">
    </div>
    ${summaryStrip(d, deleted)}
    <div class="chip-row">
      <div class="chips" role="group" aria-label="Ranking">
        <button class="chip ${f.topic === "all" ? "on" : ""}" data-topic="all" aria-pressed="${f.topic === "all"}" title="Papers that match any of your topics, ranked by how well they match">Combined<span class="n">${counts.all}</span></button>
        ${dayTopics.map((t) => `<button class="chip ${f.topic === t ? "on" : ""}" data-topic="${esc(t)}" aria-pressed="${f.topic === t}"${overviewTopics.has(t) ? ` title="Overview of all your interests: trained on every paper you saved or marked I care, plus its example papers"` : ""}>${esc(t)}<span class="n">${counts[t]}</span></button>`).join("")}
      </div>
      <button class="btn small filters-btn" id="filters-btn" aria-expanded="${filtersOpen}" aria-controls="filters">Filters${active ? ` <span class="badge">${active}</span>` : ""}</button>
    </div>
    <div class="filters" id="filters" ${filtersOpen ? "" : "hidden"}>
      <div class="toolbar">
        <label class="check">Category
          <select id="cat-filter"><option value="">All categories</option>${catOptions.map(([c, label, n]) => `<option value="${esc(c)}" ${f.cat === c ? "selected" : ""}>${esc(label)} (${n})</option>`).join("")}</select>
        </label>
        <label class="check">Min score <input type="range" id="min" min="0" max="1" step="0.05" value="${f.min}"> <span id="minv" class="num">${Number(f.min).toFixed(2)}</span></label>
        <label class="check"><input type="checkbox" id="followed" ${f.followedOnly ? "checked" : ""}> Followed authors only</label>
        <label class="check"><input type="checkbox" id="showdel" ${f.showDeleted ? "checked" : ""}> Show deleted</label>
      </div>
      <div class="stat">${list.length} shown of ${d.counts?.shortlisted ?? all.length} shortlisted from ${d.counts?.fetched ?? "?"} new papers in ${esc((d.categories || []).join(", "))}${categoriesNote(d)}
        ${untrained.length ? `. <span title="Save or delete a few papers to train these topics">Ranked by similarity for ${untrained.map(esc).join(", ")}</span>` : ""}</div>
    </div>
    <div class="cards">${rows(above) || `<div class="empty">${emptyAbove}</div>`}</div>
    ${below.length ? `<details class="below" ${f.belowOpen ? "open" : ""}><summary>${below.length} paper${below.length === 1 ? "" : "s"} below your threshold (${thr.toFixed(2)})</summary>
      ${f.belowOpen ? `<div class="cards">${rows(below)}</div>` : ""}</details>` : ""}`;
  $("#day").onchange = (e) => { S.day = e.target.value; render(); };
  $("#prev").onclick = () => { S.day = S.index.days[idx + 1].date; render(); };
  $("#next").onclick = () => { S.day = S.index.days[idx - 1].date; render(); };
  $("#check-day").onclick = () => {
    const was = isChecked(S.day);
    push({ type: was ? "day_uncheck" : "day_check", day: S.day });
    if (!was) {
      const next = S.index.days.slice(0, idx).reverse().find((x) => !isChecked(x.date));  // oldest newer unchecked day
      if (next) toast(`${S.day} checked`, { label: `Open ${next.date}`, run: () => { S.day = next.date; render(); scrollTo(0, 0); } });
    }
  };
  $("#q").oninput = debounce((e) => { f.q = e.target.value; render().then(() => { const el = $("#q"); el.focus(); el.setSelectionRange(el.value.length, el.value.length); }); }, 250);
  $("#filters-btn").onclick = () => {
    const open = !ls.get("filters-open", false);
    ls.set("filters-open", open);
    $("#filters").hidden = !open;
    $("#filters-btn").setAttribute("aria-expanded", open);
  };
  $("#min").oninput = (e) => { $("#minv").textContent = Number(e.target.value).toFixed(2); };
  $("#min").onchange = (e) => { f.min = Number(e.target.value); render(); };
  $("#followed").onchange = (e) => { f.followedOnly = e.target.checked; render(); };
  $("#cat-filter").onchange = (e) => { f.cat = e.target.value; render(); };
  $("#showdel").onchange = (e) => { f.showDeleted = e.target.checked; render(); };
  v.querySelectorAll("[data-topic]").forEach((b) => { b.onclick = () => { f.topic = b.dataset.topic; render(); }; });
  const strip = v.querySelector("details.strip");
  if (strip) strip.ontoggle = () => ls.set("strip-open", strip.open);
  const bel = v.querySelector("details.below");
  if (bel) bel.ontoggle = () => { if (bel.open !== !!f.belowOpen) { f.belowOpen = bel.open; render(); } };
  bindCards(v);
}

function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

function renderAuthors(v) {
  const authors = S.view["authors.json"].authors;
  const pendingNames = new Set(S.pending.filter((o) => o.type === "author_add").flatMap((o) => o.names));
  const backfilled = new Set(S.matches.backfilled || []);
  cardPapers = {};
  const items = authors.map((a) => {
    const m = S.matches.authors?.[a.name] || [];
    m.forEach((p) => { cardPapers[p.id] = p; });
    const open = S.openAuthor === a.name;
    return `<li>
      <div class="list-head">
        <button class="btn small" data-open="${esc(a.name)}" aria-expanded="${open}">${open ? "▾" : "▸"}</button>
        <span class="title">${esc(a.name)}</span>
        <span class="muted small">${m.length} paper${m.length === 1 ? "" : "s"}</span>
        ${pendingNames.has(a.name) ? `<span class="pending-note">not synced</span>` : !backfilled.has(a.name) ? `<span class="pending-note">backfill on next run</span>` : ""}
        <button class="btn small danger" data-remove="${esc(a.name)}">Remove</button>
      </div>
      ${open ? `<div class="cards" style="margin-top:10px">${m.map((p) => card(p, { date: p.date })).join("") || `<div class="empty">No papers yet.</div>`}</div>` : ""}
    </li>`;
  }).join("");
  v.innerHTML = `
    <section class="panel">
      <h2>Follow authors</h2>
      <p class="muted small">One name per line, or comma-separated. Matching ignores accents and middle names and accepts initials ("J. Müller" matches "Jörg Muller").
        New papers by these authors are always shown in Daily, and the last ${30} days are backfilled after you sync.</p>
      <form id="add-authors" class="row gap">
        <textarea id="author-names" rows="3" placeholder="Yann LeCun&#10;Fei-Fei Li"></textarea>
        <button class="btn primary">Follow</button>
      </form>
    </section>
    <section class="panel">
      <h2>Followed (${authors.length})</h2>
      ${authors.length ? `<ul class="list">${items}</ul>` : `<div class="empty">You are not following anyone yet.</div>`}
    </section>`;
  $("#add-authors").onsubmit = (e) => {
    e.preventDefault();
    const raw = $("#author-names").value;
    const names = raw.split(/\n/).flatMap((l) => (l.includes(",") && !/^[^,]+,\s*[^,\s]+$/.test(l.trim()) ? l.split(",") : [l]))
      .map((n) => n.trim()).filter(Boolean);
    if (!names.length) return;
    push({ type: "author_add", names });
    toast(`Following ${names.length} author${names.length === 1 ? "" : "s"}`);
  };
  v.querySelectorAll("[data-open]").forEach((b) => { b.onclick = () => { S.openAuthor = S.openAuthor === b.dataset.open ? null : b.dataset.open; render(); }; });
  v.querySelectorAll("[data-remove]").forEach((b) => { b.onclick = () => push({ type: "author_remove", name: b.dataset.remove }); });
  bindCards(v);
}

function sparkline(hist) {
  if (!hist || hist.length < 2) return "";
  const w = 90, h = 24, ys = hist.map((x) => x.count), max = Math.max(...ys), min = Math.min(...ys);
  const pts = ys.map((y, i) => `${(i / (ys.length - 1)) * w},${h - 2 - ((y - min) / ((max - min) || 1)) * (h - 4)}`).join(" ");
  return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-label="citations over time"><polyline points="${pts}"/></svg>`;
}

function renderMyPapers(v) {
  const mine = S.view["my_papers.json"].papers;
  const cites = S.citations.papers || {};
  const lastVisit = ls.get("cites-visit", null);
  const pendingQ = new Set(S.pending.filter((o) => o.type === "mypaper_add").map((o) => o.query));
  let total = 0, totalNew = 0;
  const rows = mine.map((m) => {
    const c = cites[m.query] || {};
    const fresh = lastVisit ? (c.citing || []).filter((x) => x.first_seen && x.first_seen > lastVisit).length : 0;
    total += c.count || 0;
    totalNew += fresh;
    const open = S.openCite === m.query;
    const title = c.resolved?.title || m.query;
    return `<li>
      <div class="list-head">
        <button class="btn small" data-open="${esc(m.query)}" aria-expanded="${open}">${open ? "▾" : "▸"}</button>
        <span class="title">${c.resolved?.url ? `<a href="${esc(c.resolved.url)}" target="_blank" rel="noopener">${esc(title)}</a>` : esc(title)}
          ${m.label ? `<span class="muted small"> · ${esc(m.label)}</span>` : ""}
          ${c.resolved?.year ? `<span class="muted small"> · ${esc(c.resolved.year)}</span>` : ""}</span>
        ${sparkline(c.history)}
        <span class="count" title="citations">${c.count ?? "–"}</span>
        ${fresh ? `<span class="new-badge">+${fresh} new</span>` : ""}
        <button class="btn small danger" data-remove="${esc(m.query)}">Remove</button>
      </div>
      ${pendingQ.has(m.query) ? `<div class="pending-note">Not synced yet. Counts appear after the next run.</div>` : ""}
      ${!c.count && !c.error && !pendingQ.has(m.query) && !c.checked ? `<div class="pending-note">Waiting for the next run.</div>` : ""}
      ${c.error ? `<div class="err">${esc(c.error)}</div>` : ""}
      ${open ? `<ol class="citing">${(c.citing || []).map((x) => `<li>${x.first_seen && lastVisit && x.first_seen > lastVisit ? `<span class="new-badge">new</span> ` : ""}<a href="${esc(x.url)}" target="_blank" rel="noopener">${esc(x.title || x.id)}</a>
          <span class="muted">${esc((x.authors || []).slice(0, 4).join(", "))}${(x.authors || []).length > 4 ? " et al." : ""}${x.year ? ` · ${esc(x.year)}` : ""}</span></li>`).join("") || "<li class='muted'>No citing works found yet.</li>"}</ol>` : ""}
    </li>`;
  }).join("");
  v.innerHTML = `
    <section class="panel">
      <h2>Track citations</h2>
      <p class="muted small">Add an arXiv ID, a DOI, or a title. Counts come from OpenAlex and refresh daily (they can lag a few weeks behind Google Scholar).</p>
      <form id="add-paper" class="row gap">
        <input id="paper-q" class="grow" style="flex:2 1 220px" placeholder="2504.08385 · 10.1145/… · Paper title">
        <input id="paper-label" style="flex:1 1 120px" placeholder="Label (optional)">
        <button class="btn primary">Add</button>
      </form>
    </section>
    <section class="panel">
      <div class="list-head" style="margin-bottom:8px"><h2 style="margin:0;flex:1">My papers (${mine.length})</h2>
        <span class="muted small">total</span> <span class="count">${total}</span> ${totalNew ? `<span class="new-badge">+${totalNew} since last visit</span>` : ""}
        <button class="btn small" id="mark-seen">Mark all seen</button></div>
      <div class="muted small">${S.citations.updated ? `Updated ${esc(S.citations.updated)}` : ""}</div>
      ${mine.length ? `<ul class="list">${rows}</ul>` : `<div class="empty">No papers yet.</div>`}
    </section>`;
  $("#add-paper").onsubmit = (e) => {
    e.preventDefault();
    const q = $("#paper-q").value.trim();
    if (!q) return;
    push({ type: "mypaper_add", query: q, label: $("#paper-label").value.trim() || null });
  };
  $("#mark-seen").onclick = () => { ls.set("cites-visit", today()); render(); };
  if (!lastVisit) ls.set("cites-visit", today());
  v.querySelectorAll("[data-open]").forEach((b) => { b.onclick = () => { S.openCite = S.openCite === b.dataset.open ? null : b.dataset.open; render(); }; });
  v.querySelectorAll("[data-remove]").forEach((b) => { b.onclick = () => push({ type: "mypaper_remove", query: b.dataset.remove }); });
}

function renderLibrary(v) {
  const lib = S.view["library.json"];
  const names = Object.keys(lib.folders);
  if (S.folder && !lib.folders[S.folder]) S.folder = null;
  S.folder = S.folder || names[0] || null;
  const fo = S.folder ? lib.folders[S.folder] : null;
  const papers = fo ? fo.papers.map((id) => lib.papers[id]).filter(Boolean) : [];
  cardPapers = Object.fromEntries(papers.map((p) => [p.id, p]));
  // Folder categories are topics of their own; a folder can't be linked to one.
  const topics = (S.index.topics || []).filter((t) => !lib.folders[t]?.classify || fo?.topic === t);
  v.innerHTML = `<div class="layout-lib">
    <aside class="panel">
      <h2>Folders</h2>
      <div class="folders">${names.map((n) => `<button class="folder ${n === S.folder ? "on" : ""}" data-folder="${esc(n)}"><span>${esc(n)}${lib.folders[n].classify ? ` <span class="cat-badge" title="Classifier category">category</span>` : ""}</span><span class="muted">${lib.folders[n].papers.length}</span></button>`).join("") || `<span class="muted small">No folders yet.</span>`}</div>
      <form id="new-folder" class="row gap" style="margin-top:10px">
        <input id="folder-name" placeholder="New folder" style="flex:1">
        <button class="btn small">Add</button>
      </form>
    </aside>
    <section>
      ${fo ? `<div class="panel">
        <div class="toolbar" style="margin:0">
          <h2 style="margin:0;flex:1 1 160px">${esc(S.folder)}</h2>
          <label class="check" title="Score every day's papers against this folder, as a topic of its own">
            <input type="checkbox" id="folder-classify" ${fo.classify ? "checked" : ""}> Classifier category</label>
          <label class="check">Trains topic
            <select id="folder-topic"><option value="">(the paper's own topics)</option>${topics.map((t) => `<option ${fo.topic === t ? "selected" : ""}>${esc(t)}</option>`).join("")}</select>
          </label>
          <button class="btn small" id="rename">Rename</button>
          <button class="btn small" id="bib">BibTeX</button>
          <button class="btn small" id="json">JSON</button>
          <button class="btn small danger" id="del-folder">Delete folder</button>
        </div>
        <p class="muted small" style="margin:8px 0 0">${fo.classify
          ? `Classifier category: from the next run, Daily scores every paper against “${esc(S.folder)}” and adds it as a filter. Its papers are the examples; with ${S.cfg.min_positives || 3} or more the model is trained on them, before that the score is a similarity rank within the day.`
          : "Papers saved here count as positive examples for the classifier. Mark it as a classifier category to get a Daily score and filter for this folder."}</p>
      </div>
      <div class="cards">${papers.map((p) => card(p, { inFolder: S.folder, date: p.saved ? `saved ${p.saved}` : null })).join("") || `<div class="empty">Save papers here from the Daily or Authors tabs.</div>`}</div>`
      : `<div class="empty">Create a folder, or save a paper from the Daily tab.</div>`}
    </section></div>`;
  v.querySelectorAll("[data-folder]").forEach((b) => { b.onclick = () => { S.folder = b.dataset.folder; render(); }; });
  $("#new-folder").onsubmit = (e) => {
    e.preventDefault();
    const n = $("#folder-name").value.trim();
    if (!n) return;
    push({ type: "folder_create", name: n });
    S.folder = n;
    render();
  };
  if (fo) {
    $("#folder-classify").onchange = (e) => push({ type: "folder_classify", name: S.folder, on: e.target.checked });
    $("#folder-topic").onchange = (e) => push({ type: "folder_topic", name: S.folder, topic: e.target.value || null });
    $("#rename").onclick = () => {
      const to = prompt("Rename folder", S.folder);
      if (to && to.trim() && to.trim() !== S.folder) { push({ type: "folder_rename", from: S.folder, to: to.trim() }); S.folder = to.trim(); render(); }
    };
    $("#del-folder").onclick = () => {
      if (confirm(`Delete folder "${S.folder}"? Its papers are removed from the library unless saved in another folder.`)) push({ type: "folder_delete", name: S.folder });
    };
    $("#bib").onclick = () => download(`${S.folder}.bib`, papers.map(toBibtex).join("\n\n") + "\n", "application/x-bibtex");
    $("#json").onclick = () => download(`${S.folder}.json`, JSON.stringify(papers, null, 1), "application/json");
  }
  bindCards(v);
}

// ------------------------------------------------------------------ interests (the overview topic as a radar scope)
// Sectors are the Library's classifier categories plus "Outside your folders" at 12 o'clock. Distance from the
// centre is the paper's rank by overview score: the dashed ring at half the radius is the threshold, papers that
// reached it spread inside by rank, the rest outside (classifier scores bunch up near 0 and 1, so raw scores would
// pile everything on the centre and the rim). Old days scored before an overview topic existed use the combined score.
const OUTSIDE = "__outside__";  // sector key for papers that fit no folder (kept out of HTML-unsafe characters)
const sectorName = (s) => (s === OUTSIDE ? "Outside your folders" : s);
function idFraction(id) {  // stable position of a paper inside its sector
  let h = 2166136261;
  for (const c of String(id)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
  return ((h >>> 0) % 1000) / 1000;
}

function interestModel(d) {
  const thr = S.index.threshold ?? 0.5;
  const dayTopics = d.topics || [];
  const overview = currentTopics().find((t) => t.aggregate && dayTopics.includes(t.name))?.name
    || dayTopics.find((t) => currentTopics().some((x) => x.aggregate && x.name === t)) || null;
  const lib = S.view["library.json"];
  const folders = Object.keys(lib.folders).filter((n) => lib.folders[n].classify && dayTopics.includes(n) && n !== overview);
  const deleted = S.view["feedback.json"].deleted;
  const score = (p) => (overview ? p.scores?.[overview] ?? 0 : combinedScore(p));
  const papers = d.papers.filter((p) => !deleted[p.id]).map((p) => {
    let best = null, bestS = thr;
    folders.forEach((f) => { const s = p.scores?.[f] ?? 0; if (s >= bestS) { best = f; bestS = s; } });
    return { p, s: score(p), sector: best || OUTSIDE };
  });
  // radius as a fraction of the scope: inside the ring 0.1–0.5 by rank, outside 0.5–0.97
  const place = (xs, lo, hi) => xs.sort((a, b) => b.s - a.s).forEach((x, k) => { x.r = lo + ((hi - lo) * (k + 0.5)) / xs.length; });
  place(papers.filter((x) => x.s >= thr), 0.1, 0.5);
  place(papers.filter((x) => x.s < thr), 0.5, 0.97);
  return { thr, overview, sectors: [OUTSIDE, ...folders], papers };
}

function scopeSvg(m, active, sweep) {
  const C = 200, R = 188, n = m.sectors.length, span = 360 / n;
  const pt = (r, deg) => { const a = (deg * Math.PI) / 180; return [C + r * Math.sin(a), C - r * Math.cos(a)]; };
  const xy = (r, deg) => pt(r, deg).map((v) => v.toFixed(1)).join(",");
  const wedge = (i, r = R) => {
    if (n === 1) return `M${C},${C - r} A${r},${r} 0 1 1 ${C - 0.01},${C - r} Z`;
    return `M${C},${C} L${xy(r, i * span)} A${r},${r} 0 ${span > 180 ? 1 : 0} 1 ${xy(r, (i + 1) * span)} Z`;
  };
  const rings = [0.25, 0.5, 0.75].map((f) => `<circle cx="${C}" cy="${C}" r="${(R * f).toFixed(1)}" class="sc-ring"/>`).join("");
  const spokes = n > 1 ? m.sectors.map((_, i) => `<line x1="${C}" y1="${C}" x2="${pt(R, i * span)[0].toFixed(1)}" y2="${pt(R, i * span)[1].toFixed(1)}" class="sc-spoke"/>`).join("") : "";
  const hits = m.sectors.map((s, i) => `<path d="${wedge(i)}" class="sc-wedge ${active === s ? "on" : ""}" data-sector="${esc(s)}"><title>${esc(sectorName(s))}</title></path>`).join("");
  const thrR = 0.5 * R;
  const blips = m.papers.map(({ p, s, sector, r: rf }) => {
    const i = m.sectors.indexOf(sector);
    const deg = (i + 0.1 + 0.8 * idFraction(p.id)) * span;
    const r = rf * R;
    const [x, y] = pt(r, deg);
    const lit = s >= m.thr;
    const dim = active !== "all" && active !== sector;
    const delay = sweep ? ` style="animation-delay:${((deg / 360) * 1.4).toFixed(2)}s"` : "";
    return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${lit ? 5 : 3.5}" class="blip ${lit ? "lit" : ""} ${dim ? "dim" : ""}" data-id="${esc(p.id)}" data-sector="${esc(sector)}"${delay}><title>${esc(p.title)} (${scoreText(s)})</title></circle>`;
  }).join("");
  const labels = m.sectors.map((s, i) => {
    const [x, y] = pt(R - 18, (i + 0.5) * span);
    const name = sectorName(s);
    const short = name.length > 20 ? name.slice(0, 19) + "…" : name;
    return `<text x="${x.toFixed(1)}" y="${(y + 4).toFixed(1)}" text-anchor="middle" class="sc-label ${active === s ? "on" : ""}" data-sector="${esc(s)}">${esc(short)}</text>`;
  }).join("");
  const [tx, ty] = pt(thrR, 180);
  return `<svg class="scope-svg" viewBox="0 0 400 400" role="img" aria-label="Today's papers placed by folder (direction) and closeness to your interests (distance from the centre)">
    <circle cx="${C}" cy="${C}" r="${R}" class="sc-disc"/>${hits}${rings}${spokes}
    <circle cx="${C}" cy="${C}" r="${thrR.toFixed(1)}" class="sc-thr"/>
    <text x="${tx.toFixed(1)}" y="${(ty + 14).toFixed(1)}" text-anchor="middle" class="sc-thr-label">threshold ${scoreText(m.thr)}</text>
    <circle cx="${C}" cy="${C}" r="2.5" class="sc-centre"/>
    ${blips}${labels}</svg>`;
}

async function renderInterests(v) {
  if (!S.index.days.length) {
    v.innerHTML = `<div class="empty">No days yet. The daily GitHub Action writes the first one after its next run.</div>`;
    return;
  }
  S.day = S.day || S.index.days[0].date;
  const [d, seeds] = await Promise.all([loadDay(S.day), S.seeds ? S.seeds : getJSON("data/seeds.json", {})]);
  S.seeds = seeds;
  if (!d) { v.innerHTML = `<div class="empty">Could not load ${esc(S.day)}.</div>`; return; }
  const m = interestModel(d);
  if (S.sector !== "all" && !m.sectors.includes(S.sector)) S.sector = "all";
  S.sector = S.sector || "all";
  const sweep = S.sweptDay !== S.day;
  S.sweptDay = S.day;
  const inRing = m.papers.filter((x) => x.s >= m.thr).sort((a, b) => b.s - a.s);
  const bySector = Object.fromEntries(m.sectors.map((s) => [s, inRing.filter((x) => x.sector === s)]));
  const outsideN = bySector[OUTSIDE].length;
  const idx = S.index.days.findIndex((x) => x.date === S.day);
  const defs = currentTopics();
  const ti = defs.findIndex((t) => t.aggregate);
  const ov = ti >= 0 ? defs[ti] : null;
  const lib = S.view["library.json"], fb = S.view["feedback.json"];
  const savedN = new Set(Object.values(lib.folders).flatMap((f) => f.papers)).size;
  const caredN = Object.keys(fb.cared).length;
  const notes = [];
  if (!m.overview) notes.push(ov ? `This day was scored before ${esc(ov.name)} existed, so distance shows the combined score.` : "You have no overview topic yet, so distance shows the combined score. Tick “Overview” on a topic in Settings.");
  else if ((d.score_source || {})[m.overview] !== "model") notes.push(`${esc(m.overview)} is still ranked by similarity within the day; it trains once it has ${S.cfg.min_positives || 3} examples.`);
  if (m.sectors.length === 1) notes.push("Mark Library folders as classifier categories to split the scope into sectors.");
  const readout = `<p class="ir-lede"><b>${inRing.length}</b> paper${inRing.length === 1 ? "" : "s"} reached ${m.overview ? esc(m.overview) : "your threshold"} on ${esc(fmtDay(S.day, true))}${m.sectors.length > 1 ? `, and <b>${outsideN}</b> of them fit none of your folders` : ""}.</p>`;
  const rows = [["all", "All sectors", inRing.length], ...m.sectors.map((s) => [s, sectorName(s), bySector[s].length])];
  const sectorList = `<div class="sector-list" role="group" aria-label="Sector">${rows.map(([s, name, n]) =>
    `<button type="button" class="sector-row ${S.sector === s ? "on" : ""}" data-sector="${esc(s)}" aria-pressed="${S.sector === s}"><span class="name">${esc(name)}</span><span class="n">${n}</span></button>`).join("")}</div>`;
  const shown = S.sector === "all" ? m.sectors : [S.sector];
  cardPapers = Object.fromEntries(d.papers.map((p) => [p.id, p]));
  const groups = shown.map((s) => {
    const ps = bySector[s];
    const empty = s === OUTSIDE ? "Nothing outside your folders reached the ring on this day." : `Nothing in ${esc(s)} reached the ring on this day.`;
    return `<h2 class="group-h" id="sector-${esc(s === OUTSIDE ? "outside" : s)}">${esc(sectorName(s))}<span class="n">${ps.length}</span></h2>
      <div class="cards">${ps.map((x) => card(x.p, { topic: m.overview || "all" })).join("") || `<div class="empty">${empty}</div>`}</div>`;
  }).join("");
  const seedIds = ov?.seed_ids || [];
  const anchors = ov ? `<details class="anchors panel" ${ls.get("anchors-open", false) ? "open" : ""}>
      <summary>What ${esc(ov.name)} learns from</summary>
      <p class="muted small">Every paper you've saved (${savedN}) or marked I care (${caredN}), plus ${seedIds.length} example paper${seedIds.length === 1 ? "" : "s"}. Add examples from fields none of your folders cover to widen what it catches.</p>
      <ul class="anchor-list">${seedIds.map((id) => `<li><a class="tex" href="https://arxiv.org/abs/${esc(id)}" target="_blank" rel="noopener">${esc(seeds[id]?.title || id)}</a>${seeds[id] ? ` <span class="muted small">${esc(seeds[id].primary_category || "")}</span>` : ` <span class="muted small">details after the next run</span>`}</li>`).join("")}</ul>
      <button type="button" class="btn small" id="edit-anchors">Edit example papers</button>
    </details>` : "";
  v.innerHTML = `
    <div class="toolbar day-bar">
      <button class="btn small" id="i-prev" ${idx >= S.index.days.length - 1 ? "disabled" : ""} aria-label="Previous day">←</button>
      <select id="i-day" aria-label="Day">${S.index.days.map((x) => `<option value="${esc(x.date)}" ${x.date === S.day ? "selected" : ""}>${esc(x.date)}${isChecked(x.date) ? " ✓" : ""}</option>`).join("")}</select>
      <button class="btn small" id="i-next" ${idx <= 0 ? "disabled" : ""} aria-label="Next day">→</button>
    </div>
    <div class="interests">
      <div class="scope ${sweep ? "sweep" : ""}">${scopeSvg(m, S.sector, sweep)}<span class="beam" aria-hidden="true"></span></div>
      <div class="ir-side">
        ${readout}
        ${sectorList}
        <p class="muted small ir-key">The nearer the centre, the better a paper matches${m.overview ? ` ${esc(m.overview)}` : ""}. Papers inside the dashed ring reached your threshold; tap one to find it below.</p>
        ${notes.map((n) => `<p class="pending-note ir-note">${n}</p>`).join("")}
        ${anchors}
      </div>
    </div>
    ${groups}`;
  const go = (day) => { S.day = day; render(); };
  $("#i-day").onchange = (e) => go(e.target.value);
  $("#i-prev").onclick = () => go(S.index.days[idx + 1].date);
  $("#i-next").onclick = () => go(S.index.days[idx - 1].date);
  const pick = (s) => { S.sector = S.sector === s && s !== "all" ? "all" : s; render(); };
  v.querySelectorAll(".sector-row, .sc-wedge, .sc-label").forEach((el) => { el.addEventListener("click", () => pick(el.dataset.sector)); });
  v.querySelectorAll(".blip").forEach((el) => {
    el.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      const id = el.dataset.id;
      if (S.sector !== "all" && S.sector !== el.dataset.sector) { S.sector = el.dataset.sector; await render(); }
      const target = [...v.querySelectorAll(".card")].find((c) => c.dataset.id === id);
      if (!target) { toast("Below the threshold: open it in Daily under “below your threshold”"); return; }
      target.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "center" });
      target.classList.remove("ping"); void target.offsetWidth; target.classList.add("ping");
      target.focus({ preventScroll: true });
    });
  });
  const anc = v.querySelector("details.anchors");
  if (anc) anc.ontoggle = () => ls.set("anchors-open", anc.open);
  const edit = $("#edit-anchors");
  if (edit) edit.onclick = () => { openSettings(); S.openTopic = ti; renderTopicEditor(); v.ownerDocument.querySelector(`.topic-ed[data-i="${ti}"]`)?.scrollIntoView({ block: "start" }); };
  bindCards(v);
}

// ------------------------------------------------------------------ stats
const fmt = (n) => Number(n).toLocaleString();
const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : "–");

function tiles(items) {
  return `<div class="kpis">${items.map(([label, value, sub]) =>
    `<div class="tile"><div class="tile-label">${esc(label)}</div><div class="tile-value">${esc(value)}</div>${sub ? `<div class="tile-sub">${esc(sub)}</div>` : ""}</div>`).join("")}</div>`;
}

// Horizontal bars: one row per item, value printed at the end (doubles as the table view).
function barList(title, rows, opts = {}) {
  if (!rows || !rows.length) return `<section class="panel chart"><h3>${esc(title)}</h3><p class="muted small">No data.</p></section>`;
  const max = Math.max(...rows.map((r) => (opts.value ? opts.value(r) : r[1]))) || 1;
  return `<section class="panel chart"><h3>${esc(title)}</h3>${opts.note ? `<p class="muted small">${esc(opts.note)}</p>` : ""}
    <div class="bars">${rows.map((r) => {
      const v = opts.value ? opts.value(r) : r[1];
      const label = opts.label ? opts.label(r) : fmt(r[1]);
      return `<div class="bar-row" title="${esc(r[0])}: ${esc(label)}">
        <span class="bar-name ${opts.tex ? "tex" : ""}">${esc(r[0])}</span>
        <span class="bar-track"><i style="width:${Math.max(1, (100 * v) / max)}%"></i></span>
        <span class="bar-val">${esc(label)}</span></div>`;
    }).join("")}</div></section>`;
}

// Vertical histogram; series = [{key, label, cls}] stacked bottom-up. Threshold draws a marker line.
function histogram(title, bins, series, opts = {}) {
  if (!bins || !bins.length) return "";
  const total = (b) => series.reduce((a, s) => a + (b[s.key] || 0), 0);
  const max = Math.max(...bins.map(total)) || 1;
  const legend = series.length > 1 ? `<div class="legend">${series.map((s) => `<span><i class="sw ${s.cls}"></i>${esc(s.label)}</span>`).join("")}</div>` : "";
  const cols = bins.map((b, i) => {
    const tip = `${b.label}: ${series.map((s) => `${s.label} ${b[s.key] || 0}`).join(", ")}`;
    const segs = series.map((s) => (b[s.key] ? `<i class="seg ${s.cls}" style="height:${(100 * b[s.key]) / max}%"></i>` : "")).join("");
    const mark = opts.markAt != null && i === opts.markAt ? `<span class="mark" title="threshold"></span>` : "";
    return `<div class="col" title="${esc(tip)}" tabindex="0">${mark}<div class="stack">${segs}</div></div>`;
  }).join("");
  const ticks = bins.map((b, i) => `<span>${i === 0 || i === bins.length - 1 || i === Math.floor(bins.length / 2) ? esc(b.tick ?? b.label) : ""}</span>`).join("");
  return `<section class="panel chart"><h3>${esc(title)}</h3>${opts.note ? `<p class="muted small">${esc(opts.note)}</p>` : ""}${legend}
    <div class="hist" role="img" aria-label="${esc(title)}">${cols}</div><div class="ticks">${ticks}</div>
    ${opts.xlabel ? `<div class="muted small center">${esc(opts.xlabel)}</div>` : ""}</section>`;
}

async function renderStats(v) {
  if (!S.index.days.length) { v.innerHTML = `<div class="empty">No days yet.</div>`; return; }
  S.statsDay = S.statsDay || S.index.days[0].date;
  const d = await loadDay(S.statsDay);
  const head = `<div class="toolbar">
      <select id="stats-day">${S.index.days.map((x) => `<option ${x.date === S.statsDay ? "selected" : ""}>${esc(x.date)}</option>`).join("")}</select>
      <div class="seg-ctl" role="tablist">
        <button role="tab" aria-selected="${S.statsTab === "general"}" data-st="general">General</button>
        <button role="tab" aria-selected="${S.statsTab === "personal"}" data-st="personal">Personalized</button>
      </div></div>`;
  let body;
  if (!d || !d.stats) {
    body = `<div class="empty">No analytics for this day. Days processed from now on include them.</div>`;
  } else if (S.statsTab === "general") {
    const g = d.stats.general, pers = d.stats.personal;
    body = tiles([
      ["Papers fetched", fmt(g.count), (d.categories || []).join(", ")],
      ["New submissions", fmt(g.new), pct(g.new, g.count)],
      ["Cross-lists", fmt(g.cross), pct(g.cross, g.count)],
      ["Passed your filters", fmt(pers.count), pct(pers.count, g.count)],
    ]) + `<div class="chart-grid">
      ${histogram("Similarity to your topics", (g.similarity_hist || []).map((b) => ({ ...b, label: `${b.lo.toFixed(2)}–${b.hi.toFixed(2)}`, tick: b.lo.toFixed(2) })),
        [{ key: "passed", label: "Passed filters", cls: "s-hit" }, { key: "other", label: "Other papers", cls: "s-other" }],
        { note: "Every fetched paper by its closest match to any topic (cosine similarity).", xlabel: "similarity" })}
      ${barList("Primary category", g.by_category)}
      ${barList("Common title terms", g.top_terms, { tex: true })}
      ${histogram("Authors per paper", g.authors_per_paper.map(([label, n]) => ({ label, n })), [{ key: "n", label: "Papers", cls: "s-hit" }], { xlabel: "authors" })}
      ${barList("Most active authors", g.top_authors, { note: "Authors with more than one paper today." })}
    </div>`;
  } else {
    const p = d.stats.personal, g = d.stats.general;
    const thrBin = Math.min(9, Math.floor((p.threshold ?? 0.5) * 10));
    body = tiles([
      ["Passed your filters", fmt(p.count), `${pct(p.count, g.count)} of ${fmt(g.count)}`],
      ...p.by_topic.map(([t, n]) => [t, fmt(n), "at or above threshold"]),
      ["Followed authors", fmt(p.followed), "papers"],
    ]) + `<div class="chart-grid">
      ${histogram("Score distribution (shortlist)", p.score_hist.map(([lo, n]) => ({ label: `${lo}–${(Number(lo) + 0.1).toFixed(1)}`, tick: lo, n })),
        [{ key: "n", label: "Papers", cls: "s-hit" }], { markAt: thrBin, note: `Best topic score of each shortlisted paper. The marker shows the threshold (${p.threshold}).`, xlabel: "score" })}
      ${barList("Pass rate by category", p.hit_rate_by_category, { value: (r) => r[1] / r[2], label: (r) => `${r[1]}/${r[2]} · ${pct(r[1], r[2])}`, note: "Share of each category's papers that passed (categories with 3+ papers)." })}
      ${barList("Common title terms", p.top_terms, { tex: true })}
      ${barList("Primary category", p.by_category)}
      <section class="panel chart"><h3>Top papers</h3><ol class="top-list">${(p.top || []).map((x) =>
        `<li><a class="tex" href="${esc(paperUrl(x))}" target="_blank" rel="noopener">${esc(x.title)}</a> <span class="muted small">${x.score != null ? Number(x.score).toFixed(2) : ""}</span></li>`).join("")}</ol></section>
    </div>`;
  }
  v.innerHTML = head + body;
  $("#stats-day").onchange = (e) => { S.statsDay = e.target.value; render(); };
  v.querySelectorAll("[data-st]").forEach((b) => { b.onclick = () => { S.statsTab = b.dataset.st; render(); }; });
}

// ------------------------------------------------------------------ calendar (days you've checked)
const isChecked = (day) => !!(S.view["feedback.json"]?.checked || {})[day];
const isoDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

// Announcement days in the last 30 days that you haven't marked as checked, oldest first.
function uncheckedDays() {
  const since = new Date(); since.setDate(since.getDate() - 30);
  const from = isoDay(since);
  return S.index.days.filter((x) => x.date >= from && !isChecked(x.date)).map((x) => x.date).reverse();
}

function renderCalendar(v) {
  const byDay = Object.fromEntries(S.index.days.map((x) => [x.date, x]));
  const latest = S.index.days[0]?.date || today();
  S.calMonth = S.calMonth || latest.slice(0, 7);
  const [y, m] = S.calMonth.split("-").map(Number);
  const first = new Date(y, m - 1, 1);
  const nDays = new Date(y, m, 0).getDate();
  const lead = (first.getDay() + 6) % 7;  // weeks start on Monday
  const monthName = first.toLocaleDateString(undefined, { month: "long", year: "numeric" });
  const shift = (k) => { const d = new Date(y, m - 1 + k, 1); return isoDay(d).slice(0, 7); };
  const earliest = S.index.days[S.index.days.length - 1]?.date.slice(0, 7) || S.calMonth;
  const now = today();
  let cells = "";
  for (let i = 0; i < lead; i++) cells += `<div class="cal-cell blank" aria-hidden="true"></div>`;
  let shown = 0, done = 0;
  for (let dnum = 1; dnum <= nDays; dnum++) {
    const day = `${S.calMonth}-${String(dnum).padStart(2, "0")}`;
    const info = byDay[day];
    const cls = ["cal-cell", day === now ? "today" : ""];
    if (!info) { cells += `<div class="${cls.join(" ")} none"><span class="cal-num">${dnum}</span></div>`; continue; }
    const ok = isChecked(day);
    shown++; if (ok) done++;
    cls.push(ok ? "checked" : "unchecked");
    // `selected` is written by the pipeline (index.json); days indexed before it existed show no number.
    const sel = info.selected;
    const tip = sel != null ? `${sel} selected of ${info.fetched} new` : `${info.fetched} new`;
    cells += `<button class="${cls.join(" ")}" data-day="${day}" title="${day}: ${tip}, ${ok ? "checked" : "not checked yet"}">
      <span class="cal-num">${dnum}</span><span class="cal-mark" aria-hidden="true">${ok ? "✓" : "•"}</span><span class="cal-n">${sel != null ? `${sel}<span class="sr-only"> selected</span>` : ""}</span>
      <span class="sr-only">${ok ? "checked" : "not checked"}</span></button>`;
  }
  const todo = uncheckedDays();
  v.innerHTML = `
    <div class="toolbar cal-head">
      <button class="btn small" id="cal-prev" ${S.calMonth <= earliest ? "disabled" : ""} aria-label="Previous month">←</button>
      <h2 class="cal-title">${esc(monthName)}</h2>
      <button class="btn small" id="cal-next" ${S.calMonth >= latest.slice(0, 7) ? "disabled" : ""} aria-label="Next month">→</button>
      ${todo.length ? `<button class="btn small primary ml-auto" id="cal-todo">Open oldest unchecked (${esc(todo[0])})</button>` : `<span class="muted small ml-auto">All caught up for the last 30 days.</span>`}
    </div>
    <div class="stat">${shown ? `${done} of ${shown} announcement days checked this month` : "No announcement days with data this month"} · ${todo.length} unchecked in the last 30 days</div>
    <div class="cal-grid" role="grid">
      ${["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((w) => `<div class="cal-wd">${w}</div>`).join("")}
      ${cells}
    </div>
    <p class="muted small cal-legend"><span class="cal-key checked">✓</span> checked · <span class="cal-key unchecked">•</span> not checked yet · the number is how many papers reached your threshold or have a followed author.
      Tap a day to open it in Daily, then press <b>Mark checked</b> when you're done.</p>`;
  $("#cal-prev").onclick = () => { S.calMonth = shift(-1); render(); };
  $("#cal-next").onclick = () => { S.calMonth = shift(1); render(); };
  const open = (day) => { S.day = day; location.hash = "#daily"; scrollTo(0, 0); };
  if (todo.length) $("#cal-todo").onclick = () => open(todo[0]);
  v.querySelectorAll("[data-day]").forEach((b) => { b.onclick = () => open(b.dataset.day); });
}


// ------------------------------------------------------------------ jobs (INSPIRE and AcademicJobsOnline postings, data/jobs.json)
const JOB_RANKS = ["PHD", "MASTER", "UNDERGRADUATE", "POSTDOC", "JUNIOR", "SENIOR", "STAFF", "VISITOR", "OTHER"];
const JOB_REGIONS = ["Africa", "Asia", "Australasia", "Europe", "Middle East", "North America", "South America"];
const RANK_LABEL = { PHD: "PhD", MASTER: "Master", UNDERGRADUATE: "Undergrad", POSTDOC: "Postdoc", JUNIOR: "Junior", SENIOR: "Senior", STAFF: "Staff", VISITOR: "Visitor", OTHER: "Other" };
const JOB_SOURCES = ["inspire", "ajo"];
const SOURCE_LABEL = { inspire: "INSPIRE", ajo: "AJO" };
const SOURCE_NAME = { inspire: "INSPIRE-HEP", ajo: "AcademicJobsOnline" };
const jobSource = (j) => j.source || "inspire";  // jobs.json written before AJO has no source
// AJO departments that only repeat "Physics" say nothing on the card; "MIT Kavli Institute" or "Theory" do.
const GENERIC_DEPT = /^(the )?((department|dept\.?|school|division) of )?(physics|astronomy|physics,? (and|&) astronomy|astronomy,? (and|&) physics)( (department|division))?$/i;
const jobSettings = () => S.view["settings.json"]?.jobs || null;
const jobSnapshot = (j) => ({ id: j.id, source: jobSource(j), url: j.url, position: j.position, institutions: j.institutions, department: j.department, ranks: j.ranks, regions: j.regions, deadline_date: j.deadline_date, arxiv_categories: j.arxiv_categories,
  apply_urls: j.apply_urls, letter_urls: j.letter_urls, contact: j.contact, disciplines: j.disciplines });

// Application tracker. Tracked jobs are jobs_feedback.json `starred` (jobs starred before the tracker have no status).
// Status syncs, so it is public like the rest of data/; notes stay in this browser's localStorage.
const JOB_STATUS = { to_apply: "To apply", applied: "Applied", interview: "Interview", offer: "Offer", rejected: "Rejected", withdrawn: "Withdrawn" };
const jobStatus = (e) => (e && JOB_STATUS[e.status] ? e.status : "to_apply");
const jobNote = (id) => ls.get("job-notes", {})[id] || "";
function setJobNote(id, text) {
  const notes = ls.get("job-notes", {});
  if (text.trim()) notes[id] = text; else delete notes[id];
  ls.set("job-notes", notes);
}
// The tracked entry of a card: copies of one posting can each be tracked, and one already submitted wins
// (reminders.py skips the group then, too).
function trackedEntry(ids) {
  const st = S.view["jobs_feedback.json"].starred;
  const es = ids.filter((id) => st[id]).map((id) => ({ ...st[id], id }));
  return es.find((e) => jobStatus(e) !== "to_apply") || es[0] || null;
}

// One row per tracked application. Ads are other people's text, so a cell that a spreadsheet would run as a formula
// gets a leading apostrophe.
function jobsCsv(rows) {
  const cell = (x) => {
    let s = (Array.isArray(x) ? x.filter(Boolean).join("; ") : String(x ?? "")).trim();
    if (/^[=+\-@]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const cols = [["Position", (j) => j.position], ["Institution", (j) => j.institutions], ["Department", (j) => j.department],
    ["Rank", (j) => (j.ranks || []).map((r) => RANK_LABEL[r] || r)], ["Region", (j) => j.regions],
    ["Fields", (j) => (j.disciplines?.length ? j.disciplines : j.arxiv_categories)], ["Deadline", (j) => j.deadline_date],
    ["Status", (j, e) => JOB_STATUS[jobStatus(e)]], ["Tracked on", (j, e) => e.starred], ["Applied on", (j, e) => e.applied],
    ["Source", (j) => SOURCE_NAME[jobSource(j)]], ["Posting", (j) => j.url], ["Apply", (j) => j.apply_urls],
    ["Reference letters", (j) => j.letter_urls], ["Contact", (j) => j.contact], ["Notes", (j, e) => jobNote(e.id)]];
  return "\ufeff" + [cols.map(([n]) => n), ...rows.map(([j, e]) => cols.map(([, get]) => get(j, e)))].map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}

// "New" = first seen by the pipeline after your previous visit to the Jobs tab (per browser; none on a first visit).
const jobsLastVisit = () => S.jobsPrevVisit ?? ls.get("jobs-visit", "");
function newJobs() {
  const fb = S.view["jobs_feedback.json"] || DEFAULTS["jobs_feedback.json"];
  const seen = jobsLastVisit();
  return seen ? jobGroups().shown.filter((j) => !fb.dismissed[j.id] && (j.first_seen || "") > seen) : [];
}

// The same posting listed twice (on both sites, or twice on one) shows as one card; the copies are hidden and named
// on it. Copies come from the pipeline (`also`: AJO ads an INSPIRE posting links to, already left out of jobs.json;
// `duplicate_of`: a likely copy by institution and title) and from your own flags (jobs_feedback.json `duplicates`;
// `distinct` undoes a pipeline match).
function jobGroups() {
  const fb = S.view["jobs_feedback.json"] || DEFAULTS["jobs_feedback.json"];
  const live = S.jobs.jobs || [];
  const byId = Object.fromEntries(live.map((j) => [j.id, j]));
  const target = (j) => { const t = fb.duplicates[j.id] || (!fb.distinct[j.id] && j.duplicate_of); return t && byId[t] && t !== j.id ? byId[t] : null; };
  const keptOf = (j) => {
    const seen = new Set([j.id]);
    let k = j;
    for (let t = target(k); t && !seen.has(t.id); t = target(k)) { k = t; seen.add(k.id); }
    return target(k) ? j : k;  // a loop of flags: show them all
  };
  const shown = [], copies = {};
  live.forEach((j) => { const k = keptOf(j); if (k === j) shown.push(j); else (copies[k.id] ||= []).push(j); });
  const groupIds = (j) => [j.id, ...(copies[j.id] || []).map((c) => c.id), ...(j.also || []).map((a) => a.id)];
  return { shown, copies, byId, groupIds };
}

const INST_STOP = new Set(["university", "universit", "institute", "institut", "inst", "department", "physics", "national", "natl", "research", "science", "sciences", "technology", "center", "centre", "main", "laboratory", "college", "school", "state", "theoretical"]);
const jobWords = (s, stop) => new Set(((s || "").toLowerCase().match(/[a-z]{4,}/g) || []).filter((w) => !stop?.has(w)));

// "Same as…": pick the posting this one repeats. Likely matches (same institution, similar title) come first.
function openDupDialog(j) {
  const { shown } = jobGroups();
  const iw = jobWords((j.institutions || []).join(" "), INST_STOP), tw = jobWords(j.position);
  const overlap = (a, b) => [...a].filter((w) => b.has(w)).length;
  const score = (o) => overlap(iw, jobWords((o.institutions || []).join(" "), INST_STOP)) * 3 + overlap(tw, jobWords(o.position))
    + (o.deadline_date && o.deadline_date === j.deadline_date ? 1 : 0);
  const pool = shown.filter((o) => o.id !== j.id).map((o) => [score(o), o]).sort((a, b) => b[0] - a[0]);
  const dlg = $("#dup-dialog");
  $("#dup-what").textContent = `“${j.position || "Untitled position"}” (${SOURCE_NAME[jobSource(j)]}) will be hidden and named on the posting you pick.`;
  const list = (q) => {
    const rows = q ? pool.filter(([, o]) => `${o.position} ${(o.institutions || []).join(" ")}`.toLowerCase().includes(q.toLowerCase())) : pool.filter(([sc]) => sc >= 3);
    $("#dup-list").innerHTML = rows.slice(0, 8).map(([, o]) => `<button type="button" class="dup-row" data-of="${esc(o.id)}">
        <span class="dup-title">${esc(o.position || "Untitled position")}</span>
        <span class="dup-meta">${esc([(o.institutions || []).join("; "), SOURCE_NAME[jobSource(o)], o.deadline_date ? `apply by ${fmtDay(o.deadline_date, true)}` : ""].filter(Boolean).join(" · "))}</span></button>`).join("")
      || `<p class="muted small dup-empty">${q ? `No open job matches “${esc(q)}”.` : "No posting at the same institution. Search by position or institution."}</p>`;
    $("#dup-list").querySelectorAll("[data-of]").forEach((b) => {
      b.onclick = () => {
        dlg.close();
        push({ type: "job_duplicate", id: j.id, of: b.dataset.of });
        toast("Marked as the same posting", { label: "Undo", run: () => push({ type: "job_separate", id: j.id, auto: false }) });
      };
    });
  };
  $("#dup-q").value = "";
  $("#dup-q").oninput = debounce((e) => list(e.target.value.trim()), 150);
  list("");
  dlg.showModal();
}

function daysLeft(d) {
  if (!d) return null;
  return Math.round((Date.parse(d) - Date.parse(today())) / 86400000);
}

const DIAL_DAYS = 60;   // a full ring = this many days left to apply
const RANK_MAIN = ["PHD", "MASTER", "POSTDOC"];  // chips; rarer ranks live in Filters

// Deadline dial: the ring drains as the deadline nears; amber only in the last week (not once you applied).
function deadlineDial(j, submitted) {
  if (j.closed) return `<div class="dial closed" title="Posting closed on ${SOURCE_NAME[jobSource(j)]}"><span class="dial-n">closed</span></div>`;
  const left = daysLeft(j.deadline_date);
  if (left == null) return `<div class="dial none" title="No deadline given"><span class="gauge" aria-hidden="true"></span><span class="dial-n small">open</span></div>`;
  const urgent = left <= 7 && !submitted;
  const v = Math.min(Math.max(left, 0) / DIAL_DAYS, 1);
  const label = left < 0 ? "passed" : left === 0 ? "today" : left === 1 ? "day" : "days";
  return `<div class="dial ${urgent ? "urgent" : ""}" title="Deadline ${esc(j.deadline_date)}">
    <span class="gauge" style="--v:${v.toFixed(3)}" aria-hidden="true"></span>
    <span class="dial-n"><span class="sr-only">Deadline in </span>${left > 0 ? left : ""}<small>${label}</small></span></div>`;
}

function jobCard(j, opts) {
  const fb = S.view["jobs_feedback.json"];
  const entry = trackedEntry(opts.ids || [j.id]), dismissed = !!fb.dismissed[j.id];
  const src = jobSource(j);
  const copies = opts.copies || [];
  const others = [...copies.map((c) => ({ id: c.id, source: jobSource(c), url: c.url, auto: !!c.duplicate_of && !fb.duplicates[c.id], separable: true })),
    ...(j.also || []).filter((a) => !copies.some((c) => c.id === a.id))];
  const also = others.length ? `<ul class="job-also">${others.map((o) => `<li>Also listed ${o.source === src ? "again " : ""}on <a href="${esc(o.url)}" target="_blank" rel="noopener">${esc(SOURCE_NAME[o.source] || o.source)}</a>${o.auto ? " (matched by title)" : ""}${o.separable
    ? ` <button type="button" class="linklike" data-jsep="${esc(o.id)}" data-auto="${o.auto}">Not the same job</button>` : ""}</li>`).join("")}</ul>` : "";
  const wanted = jobSettings()?.categories || [];
  // AJO's arXiv categories are guessed from the ad (for filtering), so the card shows the ad's own disciplines.
  const cats = src === "ajo" ? (j.disciplines || []).slice(0, 3) : j.arxiv_categories || [];
  const mine = wanted.length && src !== "ajo" ? cats.filter((c) => wanted.some((w) => c === w || w.split(".")[0] === c || c.split(".")[0] === w)) : cats;
  const rest = (src === "ajo" ? (j.disciplines || []).length : cats.length) - mine.length;
  const fields = mine.length || rest ? `<span class="job-fields">${mine.map(esc).join(", ")}${rest ? ` <span class="more">+${rest}</span>` : ""}</span>` : "";
  const dept = j.department && !GENERIC_DEPT.test(j.department.trim()) ? j.department : "";
  const place = [(j.institutions || []).join("; "), dept, (j.regions || []).join(", ")].filter(Boolean).map(esc).join(" · ");
  const match = opts.strong ? `<span class="job-match" title="Among the closest 10% of open jobs to this topic">Strong match: ${esc(j.best_topic)}</span>` : "";
  const apply = (j.apply_urls || [])[0];
  return `<article class="card job ${dismissed ? "deleted" : ""}" data-job="${esc(j.id)}" tabindex="-1">
    ${deadlineDial(j, entry && jobStatus(entry) !== "to_apply")}
    <div class="body">
      <h3>${opts.isNew ? `<span class="tag new">New</span> ` : ""}<a href="${esc(j.url)}" target="_blank" rel="noopener" title="Open on ${SOURCE_NAME[src]}">${esc(j.position || "Untitled position")}</a></h3>
      ${place ? `<div class="authors">${place}</div>` : ""}
      <div class="meta">
        ${(j.ranks || []).map((r) => `<span class="rank">${esc(RANK_LABEL[r] || r)}</span>`).join("")}
        ${fields}
        ${match}
        ${j.deadline_date ? `<span class="muted" title="${esc(j.deadline_date)}">Apply by ${esc(fmtDay(j.deadline_date, true))}</span>`
          : entry && jobStatus(entry) === "to_apply" ? `<span class="muted">No deadline given, so no reminder</span>` : ""}
        ${entry?.applied ? `<span class="muted">Applied ${esc(fmtDay(entry.applied, true))}</span>` : ""}
      </div>
      ${also}
      ${j.description ? `<details class="abs"><summary>Description</summary><p class="job-desc">${esc(j.description)}</p>
        ${(j.contact || []).length ? `<p class="muted small">Contact: ${j.contact.map(esc).join(", ")}</p>` : ""}</details>` : ""}
      <div class="actions">
        <button class="act ${entry ? "on" : ""}" data-jact="${entry ? "unstar" : "star"}" aria-pressed="${!!entry}" title="${entry ? "Stop tracking this application" : "Track this application: status, notes, deadline reminders"}"><span class="glyph" aria-hidden="true">${entry ? "★" : "☆"}</span><span class="act-label">${entry ? "Tracked" : "Track"}</span></button>
        ${entry ? `<select class="job-status" data-jstatus aria-label="Application status">${Object.entries(JOB_STATUS).map(([k, l]) => `<option value="${k}" ${jobStatus(entry) === k ? "selected" : ""}>${l}</option>`).join("")}</select>`
          : dismissed ? `<button class="act" data-jact="undismiss"><span class="glyph" aria-hidden="true">↺</span>Restore</button>`
          : `<button class="act danger" data-jact="dismiss"><span class="glyph" aria-hidden="true">✕</span>Dismiss</button>`}
        ${j.closed ? "" : `<button class="act" data-jact="duplicate" title="Mark this as a second listing of another posting"><span class="glyph" aria-hidden="true">=</span>Same as…</button>`}
        <span class="act-links">
          ${apply ? `<a class="act link primary-link" href="${esc(apply)}" target="_blank" rel="noopener">Apply</a>` : ""}
          <a class="act link src-link" href="${esc(j.url)}" target="_blank" rel="noopener" title="${SOURCE_NAME[src]}">${SOURCE_LABEL[src]}</a>
        </span>
      </div>
      ${entry ? `<details class="abs job-note" ${jobNote(entry.id) ? "open" : ""}><summary>Notes</summary>
        <textarea rows="2" data-jnote="${esc(entry.id)}" aria-label="Notes on this application" placeholder="Documents to send, referees, contacts…">${esc(jobNote(entry.id))}</textarea>
        <p class="muted small">Only in this browser. Included in the CSV export.</p></details>` : ""}
    </div>
  </article>`;
}

// "7 Dec", with the year when it isn't this year (long = for deadlines).
const fmtDay = (d, long) => new Date(d + "T00:00:00Z").toLocaleDateString(undefined,
  { day: "numeric", month: "short", timeZone: "UTC", ...(long && d.slice(0, 4) !== today().slice(0, 4) ? { year: "numeric" } : {}) });

function renderJobs(v) {
  if (S.jobsPrevVisit == null) {  // remember the previous visit for this session, then record this one
    S.jobsPrevVisit = ls.get("jobs-visit", "");
    ls.set("jobs-visit", today());
    recompute();
  }
  const f = S.jobFilters;
  const fb = S.view["jobs_feedback.json"];
  const set = jobSettings();
  const { shown: live, copies, byId, groupIds } = jobGroups();
  const liveIds = new Set([...Object.keys(byId), ...live.flatMap((j) => (j.also || []).map((a) => a.id))]);
  // Tracked postings that were closed stay visible from their snapshot.
  const all = [...live, ...Object.values(fb.starred).filter((j) => !liveIds.has(j.id)).map((j) => ({ ...j, closed: true }))];
  if (!all.length) {
    v.innerHTML = `<div class="empty">${set ? "No open jobs match your filters yet. The list updates on the next daily run, or after you Sync new filters."
      : "Choose the fields and regions to follow, then Sync. Jobs appear after the next run."}
      <p><button class="btn small" id="jobs-setup">${set ? "Edit job filters" : "Set up job filters"}</button></p></div>`;
    $("#jobs-setup").onclick = () => { openSettings(); $("#jobs-set")?.scrollIntoView(); };
    return;
  }
  const seen = jobsLastVisit();
  const isNew = (j) => !j.closed && !!seen && (j.first_seen || "") > seen;
  // Strong match: top 10% of live jobs by score (scores are ranks within the day).
  const scored = live.map((j) => j.score).filter((x) => x != null).sort((a, b) => b - a);
  const cut = scored.length ? scored[Math.max(0, Math.ceil(scored.length * 0.1) - 1)] : Infinity;
  const present = JOB_RANKS.filter((r) => all.some((j) => (j.ranks || []).includes(r)));
  const rare = present.filter((r) => !RANK_MAIN.includes(r));
  if (f.rank && f.rank !== "tracked" && !present.includes(f.rank)) f.rank = "";
  const regions = JOB_REGIONS.filter((r) => all.some((j) => (j.regions || []).includes(r)));
  if (f.region && !regions.includes(f.region)) f.region = "";
  const sources = JOB_SOURCES.filter((x) => all.some((j) => jobSource(j) === x));
  if (f.source && !sources.includes(f.source)) f.source = "";
  const q = f.q.toLowerCase();
  const base = all.filter((j) => {
    if (!f.showDismissed && fb.dismissed[j.id]) return false;
    if (f.region && !(j.regions || []).includes(f.region)) return false;
    if (f.source && jobSource(j) !== f.source) return false;
    if (q && !`${j.position} ${(j.institutions || []).join(" ")} ${j.description || ""}`.toLowerCase().includes(q)) return false;
    return true;
  });
  const inRank = (j, r) => (r === "tracked" ? groupIds(j).some((id) => fb.starred[id]) : !r || (j.ranks || []).includes(r));
  const count = (r) => base.filter((j) => inRank(j, r)).length;
  const list = base.filter((j) => inRank(j, f.rank));
  const dl = (j) => j.deadline_date || "9999";
  const sorters = {
    deadline: (a, b) => dl(a).localeCompare(dl(b)) || (b.score ?? 0) - (a.score ?? 0),
    score: (a, b) => (b.score ?? -1) - (a.score ?? -1) || dl(a).localeCompare(dl(b)),
    newest: (a, b) => (b.first_seen || "").localeCompare(a.first_seen || "") || (b.created || "").localeCompare(a.created || ""),
  };
  list.sort(sorters[f.sort] || sorters.deadline);
  S.jobCards = Object.fromEntries([...Object.values(byId), ...all].map((j) => [j.id, j]));
  const row = (j) => jobCard(j, { isNew: isNew(j), strong: !j.closed && j.score != null && j.score >= cut, copies: copies[j.id], ids: groupIds(j) });
  const tracking = f.rank === "tracked";
  let body;
  if (tracking && list.length) {
    body = Object.entries(JOB_STATUS).map(([k, name]) => {
      const rows = list.filter((j) => jobStatus(trackedEntry(groupIds(j))) === k);
      return rows.length ? `<h2 class="group-h">${name} <span class="n">${rows.length}</span></h2><div class="cards">${rows.map(row).join("")}</div>` : "";
    }).join("");
  } else if (f.sort === "deadline" && list.length) {
    const groups = [["Closing this week", (d) => d != null && d <= 7], ["Closing this month", (d) => d != null && d <= 31], ["Later", (d) => d != null], ["No deadline", () => true]];
    const buckets = groups.map(() => []);
    list.forEach((j) => { const d = j.closed ? null : daysLeft(j.deadline_date); buckets[groups.findIndex(([, t]) => t(d))].push(j); });
    body = groups.map(([name], i) => buckets[i].length ? `<h2 class="group-h">${name} <span class="n">${buckets[i].length}</span></h2><div class="cards">${buckets[i].map(row).join("")}</div>` : "").join("");
  } else {
    body = `<div class="cards">${list.map(row).join("") || `<div class="empty">${tracking && !Object.keys(fb.starred).length ? "Press Track on a job to follow its application here." : "No jobs match these filters."}</div>`}</div>`;
  }
  const nNew = list.filter(isNew).length;
  const what = tracking ? "tracked" : f.rank ? `${RANK_LABEL[f.rank] || f.rank}` : "";
  const filtersOpen = ls.get("jobs-filters-open", false);
  const active = [f.region, f.source, rare.includes(f.rank), f.showDismissed].filter(Boolean).length;
  const chip = (r, label) => `<button class="chip ${f.rank === r ? "on" : ""}" data-rank="${r}" aria-pressed="${f.rank === r}">${label}<span class="n">${count(r)}</span></button>`;
  v.innerHTML = `
    <div class="toolbar">
      <input type="search" class="grow" id="jq" placeholder="Search position, institution, description" aria-label="Search jobs" value="${esc(f.q)}">
      <label class="check">Sort <select id="jsort">
        <option value="deadline" ${f.sort === "deadline" ? "selected" : ""}>Deadline</option>
        <option value="score" ${f.sort === "score" ? "selected" : ""}>Best match</option>
        <option value="newest" ${f.sort === "newest" ? "selected" : ""}>Newest</option></select></label>
    </div>
    <div class="chip-row">
      <div class="chips" role="group" aria-label="Rank">
        ${RANK_MAIN.filter((r) => present.includes(r)).map((r) => chip(r, RANK_LABEL[r])).join("")}
        ${chip("", "All ranks")}
        ${chip("tracked", "★ Tracked")}
      </div>
      <button class="btn small filters-btn" id="jfilters-btn" aria-expanded="${filtersOpen}" aria-controls="jfilters">Filters${active ? ` <span class="badge">${active}</span>` : ""}</button>
    </div>
    <div class="filters" id="jfilters" ${filtersOpen ? "" : "hidden"}><div class="toolbar">
      <label class="check">Region <select id="jregion"><option value="">All regions</option>${regions.map((r) => `<option ${f.region === r ? "selected" : ""}>${esc(r)}</option>`).join("")}</select></label>
      ${sources.length > 1 ? `<label class="check">Source <select id="jsource"><option value="">All sources</option>${sources.map((x) => `<option value="${x}" ${f.source === x ? "selected" : ""}>${esc(SOURCE_NAME[x])}</option>`).join("")}</select></label>` : ""}
      ${rare.length ? `<label class="check">Other ranks <select id="jrare"><option value="">None</option>${rare.map((r) => `<option value="${r}" ${f.rank === r ? "selected" : ""}>${esc(RANK_LABEL[r])} (${count(r)})</option>`).join("")}</select></label>` : ""}
      <label class="check"><input type="checkbox" id="jdis" ${f.showDismissed ? "checked" : ""}> Show dismissed</label>
    </div></div>
    <div class="stat job-stat">${list.length} ${what} job${list.length === 1 ? "" : "s"}${nNew ? ` · <b>${nNew} new</b> since ${esc(fmtDay(seen))}` : ""}
      <button type="button" class="linklike" id="jedit">Edit job filters</button>
      ${tracking && list.length ? `<button type="button" class="btn small" id="jcsv">Export CSV</button>` : ""}</div>
    ${body}`;
  $("#jq").oninput = debounce((e) => { f.q = e.target.value; render().then(() => { const el = $("#jq"); el.focus(); el.setSelectionRange(el.value.length, el.value.length); }); }, 250);
  $("#jsort").onchange = (e) => { f.sort = e.target.value; render(); };
  $("#jregion").onchange = (e) => { f.region = e.target.value; render(); };
  if ($("#jsource")) $("#jsource").onchange = (e) => { f.source = e.target.value; render(); };
  if ($("#jrare")) $("#jrare").onchange = (e) => { f.rank = e.target.value; render(); };
  $("#jdis").onchange = (e) => { f.showDismissed = e.target.checked; render(); };
  $("#jedit").onclick = () => { openSettings(); $("#jobs-set")?.scrollIntoView(); };
  if ($("#jcsv")) $("#jcsv").onclick = () => download(`applications-${today()}.csv`, jobsCsv(list.map((j) => [j, trackedEntry(groupIds(j))])), "text/csv;charset=utf-8");
  $("#jfilters-btn").onclick = () => {
    const open = !ls.get("jobs-filters-open", false);
    ls.set("jobs-filters-open", open);
    $("#jfilters").hidden = !open;
    $("#jfilters-btn").setAttribute("aria-expanded", open);
  };
  v.querySelectorAll("[data-rank]").forEach((b) => { b.onclick = () => { f.rank = b.dataset.rank; render(); }; });
  v.querySelectorAll("[data-jact]").forEach((b) => {
    b.onclick = () => {
      const id = b.closest("[data-job]").dataset.job, j = S.jobCards[id], act = b.dataset.jact;
      if (act === "star") push({ type: "job_star", id, job: jobSnapshot(j) });
      else if (act === "unstar") {
        const was = groupIds(j).filter((x) => fb.starred[x]).map((x) => [x, fb.starred[x]]);
        was.forEach(([x]) => push({ type: "job_unstar", id: x }));
        toast("No longer tracked", { label: "Undo", run: () => was.forEach(([x, e]) => push({ type: "job_star", id: x, job: e })) });
      }
      else if (act === "duplicate") openDupDialog(j);
      else if (act === "dismiss") { push({ type: "job_dismiss", id }); toast("Job dismissed", { label: "Undo", run: () => push({ type: "job_undismiss", id }) }); }
      else push({ type: `job_${act}`, id });
    };
  });
  v.querySelectorAll("[data-jstatus]").forEach((sel) => {
    sel.onchange = () => {
      const j = S.jobCards[sel.closest("[data-job]").dataset.job];
      groupIds(j).filter((x) => fb.starred[x]).forEach((x) => push({ type: "job_status", id: x, status: sel.value }));
    };
  });
  v.querySelectorAll("[data-jnote]").forEach((t) => { t.oninput = () => setJobNote(t.dataset.jnote, t.value); });
  v.querySelectorAll("[data-jsep]").forEach((b) => {
    b.onclick = () => {
      const id = b.dataset.jsep, kept = b.closest("[data-job]").dataset.job;
      push({ type: "job_separate", id, auto: b.dataset.auto === "true" });
      toast("Shown as separate jobs", { label: "Undo", run: () => push({ type: "job_duplicate", id, of: kept }) });
    };
  });
}

// Settings → Jobs: sources, field categories, regions, ranks (each empty = any). `sources` is written only when it
// leaves a source out, so the default settings stay {categories, regions, ranks}.
function jobsDraft() {
  const s = jobSettings();
  const d = { categories: [...(s?.categories || [])], regions: [...(s?.regions || [])], ranks: [...(s?.ranks || [])] };
  const src = JOB_SOURCES.filter((x) => (s?.sources || []).includes(x));
  if (src.length && src.length < JOB_SOURCES.length) d.sources = src;
  return d;
}
function renderJobsEditor() {
  const s = jobSettings();
  const d = jobsDraft();
  $("#job-msg").textContent = "";
  $("#job-src-msg").textContent = "";
  $("#job-cat-chips").innerHTML = d.categories.map((c) => `<span class="chip cat">${esc(c)}<button type="button" data-jcat="${esc(c)}" aria-label="Remove ${esc(c)}">×</button></span>`).join("")
    || `<span class="muted small">${s ? "No fields: every field is followed." : "Not set up yet: add a field or pick a region to start the Jobs feed."}</span>`;
  $("#job-cat-chips").querySelectorAll("[data-jcat]").forEach((b) => {
    b.onclick = () => { push({ type: "jobs_settings_set", jobs: { ...d, categories: d.categories.filter((c) => c !== b.dataset.jcat) } }); renderJobsEditor(); };
  });
  const boxes = (el, values, chosen, key, label = (x) => x) => {
    $(el).innerHTML = values.map((x) => `<label class="check"><input type="checkbox" value="${esc(x)}" ${chosen.includes(x) ? "checked" : ""}> ${esc(label(x))}</label>`).join("");
    $(el).querySelectorAll("input").forEach((inp) => {
      inp.onchange = () => {
        const next = jobsDraft();
        next[key] = values.filter((x) => (x === inp.value ? inp.checked : next[key].includes(x)));
        push({ type: "jobs_settings_set", jobs: next });
        renderJobsEditor();
      };
    });
  };
  const on = d.sources || JOB_SOURCES;
  $("#job-sources").innerHTML = JOB_SOURCES.map((x) => `<label class="check"><input type="checkbox" value="${x}" ${on.includes(x) ? "checked" : ""}> ${esc(SOURCE_NAME[x])}</label>`).join("");
  $("#job-sources").querySelectorAll("input").forEach((inp) => {
    inp.onchange = () => {
      const next = jobsDraft();
      const src = JOB_SOURCES.filter((x) => (x === inp.value ? inp.checked : on.includes(x)));
      if (!src.length) { inp.checked = true; $("#job-src-msg").textContent = "Keep at least one source on."; return; }
      delete next.sources;
      if (src.length < JOB_SOURCES.length) next.sources = src;
      push({ type: "jobs_settings_set", jobs: next });
      renderJobsEditor();
    };
  });
  boxes("#job-regions", JOB_REGIONS, d.regions, "regions");
  boxes("#job-ranks", JOB_RANKS, d.ranks, "ranks", (r) => RANK_LABEL[r] || r);
}
function addJobCategory() {
  const input = $("#job-cat-input");
  const raw = input.value.trim();
  const match = ARXIV_CATS.find((c) => c.toLowerCase() === raw.toLowerCase());
  $("#job-msg").textContent = "";
  if (!raw) return;
  if (!match) { $("#job-msg").textContent = `"${raw}" is not an arXiv category (e.g. hep-th, astro-ph).`; return; }
  const d = jobsDraft();
  if (d.categories.includes(match)) { $("#job-msg").textContent = `${match} is already in the list.`; return; }
  push({ type: "jobs_settings_set", jobs: { ...d, categories: [...d.categories, match] } });
  input.value = "";
  renderJobsEditor();
}

// ------------------------------------------------------------------ routing + settings
const VIEWS = { daily: renderDaily, interests: renderInterests, jobs: renderJobs, calendar: renderCalendar, stats: renderStats, authors: renderAuthors, "my-papers": renderMyPapers, library: renderLibrary };

async function render() {
  const tab = (location.hash || "#daily").slice(1);
  const name = VIEWS[tab] ? tab : "daily";
  document.querySelectorAll("a[data-tab]").forEach((a) => {
    const on = a.dataset.tab === name;
    a.classList.toggle("active", on);
    if (on) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  });
  $("#more-btn").classList.toggle("active", !!$(`.tab-more[data-tab="${name}"]`));
  showMoreMenu(false);
  await VIEWS[name]($("#view"));
  typeset($("#view"));
  restoreFocus($("#view"));
}

// Phones show Daily, Calendar and Library in the bottom bar; the other views sit behind "More".
function showMoreMenu(open) {
  $("#more-menu").hidden = !open;
  $("#more-btn").setAttribute("aria-expanded", open);
}

function applyTheme() {
  const t = ls.get("theme", "");
  if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme;
}

// arXiv taxonomy (archives and subject classes) for validating category edits.
const ARXIV_CATS = (() => {
  const g = (pre, subs) => subs.split(" ").map((x) => `${pre}.${x}`);
  return ["astro-ph", ...g("astro-ph", "CO EP GA HE IM SR"), "cond-mat",
    ...g("cond-mat", "dis-nn mes-hall mtrl-sci other quant-gas soft stat-mech str-el supr-con"),
    "gr-qc", "hep-ex", "hep-lat", "hep-ph", "hep-th", "math-ph", "nlin", ...g("nlin", "AO CD CG PS SI"),
    "nucl-ex", "nucl-th", "physics", ...g("physics", "acc-ph ao-ph app-ph atm-clus atom-ph bio-ph chem-ph class-ph comp-ph data-an ed-ph flu-dyn gen-ph geo-ph hist-ph ins-det med-ph optics plasm-ph pop-ph soc-ph space-ph"),
    "quant-ph", "math", ...g("math", "AC AG AP AT CA CO CT CV DG DS FA GM GN GR GT HO IT KT LO MG MP NA NT OA OC PR QA RA RT SG SP ST"),
    "cs", ...g("cs", "AI AR CC CE CG CL CR CV CY DB DC DL DM DS ET FL GL GR GT HC IR IT LG LO MA MM MS NA NE NI OH OS PF PL RO SC SD SE SI SY"),
    "econ", ...g("econ", "EM GN TH"), "eess", ...g("eess", "AS IV SP SY"),
    "q-bio", ...g("q-bio", "BM CB GN MN NC OT PE QM SC TO"), "q-fin", ...g("q-fin", "CP EC GN MF PM PR RM ST TR"),
    "stat", ...g("stat", "AP CO ME ML OT TH")];
})();

const currentCategories = () => S.view["settings.json"]?.categories || S.cfg.categories || S.index.days.length && S.dayCache[S.index.days[0].date]?.categories || [];

function categoriesNote(d) {
  const notes = [];
  const cur = currentCategories();
  if (cur.length && !sameSet(cur, d.categories || [])) notes.push(`categories ${esc(cur.join(", "))}`);
  const names = currentTopics().map((t) => t.name);
  if (names.length && !sameSet(names, d.topics || [])) notes.push(`topics ${esc(names.join(", "))}`);
  return notes.length ? ` · <span class="pending-note">from the next run: ${notes.join("; ")}</span>` : "";
}

// ------------------------------------------------------------------ topics editor
const currentTopics = () => S.view["settings.json"]?.topics || S.cfg.topic_defs || [];
const splitList = (s) => s.split(/[\n,;]+/).map((x) => x.trim()).filter(Boolean);
function normalizeArxivId(raw) {
  const s = raw.trim().replace(/^https?:\/\/(www\.)?arxiv\.org\/(abs|pdf)\//i, "").replace(/^arxiv:/i, "").replace(/\.pdf$/i, "").replace(/v\d+$/, "");
  return /^\d{4}\.\d{4,5}$/.test(s) || /^[a-z-]+(\.[A-Z]{2})?\/\d{7}$/.test(s) ? s : null;
}

function topicForm(t, i) {
  const isNew = i === -1;
  return `<details class="topic-ed" ${isNew || S.openTopic === i ? "open" : ""} data-i="${i}">
    <summary>${isNew ? "New topic" : `${esc(t.name)} <span class="muted small">· ${t.aggregate ? "overview · " : ""}${t.seed_ids.length} example${t.seed_ids.length === 1 ? "" : "s"}</span>`}</summary>
    <label>Name <input class="t-name" value="${esc(t.name)}" placeholder="e.g. Dark matter models"></label>
    <label>Description <textarea class="t-desc" rows="2" placeholder="One or two sentences on what you want to read">${esc(t.description)}</textarea></label>
    <label class="check t-agg-row" title="Every paper you save in any folder or mark I care trains this topic, next to its example papers"><input type="checkbox" class="t-agg" ${t.aggregate ? "checked" : ""}> Overview of all my interests (every saved and I care paper trains it)</label>
    <label>Example papers (arXiv IDs, one per line) <textarea class="t-seeds" rows="3" placeholder="2305.02357&#10;2403.09816">${esc(t.seed_ids.join("\n"))}</textarea></label>
    <label>Keywords (comma-separated) <input class="t-kw" value="${esc(t.keywords.join(", "))}" placeholder="domain walls, phase transition"></label>
    <label>Exclude keywords <input class="t-nkw" value="${esc(t.negative_keywords.join(", "))}"></label>
    <div class="t-msg err" aria-live="polite"></div>
    <div class="row gap">
      <button type="button" class="btn small primary t-save">${isNew ? "Add topic" : "Save topic"}</button>
      ${isNew ? `<button type="button" class="btn small t-cancel">Cancel</button>` : `<button type="button" class="btn small danger t-del">Delete topic</button>`}
    </div></details>`;
}

function renderTopicEditor() {
  const topics = currentTopics().map((t) => ({ description: "", seed_ids: [], keywords: [], negative_keywords: [], ...t }));
  const blank = { name: "", description: "", seed_ids: [], keywords: [], negative_keywords: [] };
  $("#topic-list").innerHTML = topics.map(topicForm).join("") + (S.topicDraft ? topicForm(blank, -1) : "");
  $("#topic-new").hidden = !!S.topicDraft;
  $("#topic-list").querySelectorAll(".topic-ed").forEach((el) => {
    const i = Number(el.dataset.i);
    el.ontoggle = () => { if (i >= 0 && el.open) S.openTopic = i; };
    const msg = el.querySelector(".t-msg");
    const cancel = el.querySelector(".t-cancel");
    if (cancel) cancel.onclick = () => { S.topicDraft = false; renderTopicEditor(); };
    const del = el.querySelector(".t-del");
    if (del) del.onclick = () => {
      if (topics.length === 1) { msg.textContent = "Keep at least one topic."; return; }
      if (!confirm(`Delete topic "${topics[i].name}"?`)) return;
      S.openTopic = null;
      push({ type: "topics_set", topics: topics.filter((_, k) => k !== i) });
      renderTopicEditor();
    };
    el.querySelector(".t-save").onclick = () => {
      const name = el.querySelector(".t-name").value.trim();
      const rawIds = splitList(el.querySelector(".t-seeds").value.replace(/\s+/g, "\n"));
      const ids = rawIds.map(normalizeArxivId);
      const bad = rawIds.filter((_, k) => !ids[k]);
      if (!name) { msg.textContent = "Give the topic a name."; return; }
      if (topics.some((t, k) => k !== i && t.name.toLowerCase() === name.toLowerCase())) { msg.textContent = `There is already a topic called "${name}".`; return; }
      if (bad.length) { msg.textContent = `Not arXiv IDs: ${bad.join(", ")}`; return; }
      const topic = {
        name, description: el.querySelector(".t-desc").value.trim(), seed_ids: [...new Set(ids)],
        keywords: splitList(el.querySelector(".t-kw").value), negative_keywords: splitList(el.querySelector(".t-nkw").value),
      };
      if (el.querySelector(".t-agg").checked) topic.aggregate = true;
      const next = i === -1 ? [...topics, topic] : topics.map((t, k) => (k === i ? topic : t));
      const renames = i >= 0 && topics[i].name !== name ? { [topics[i].name]: name } : {};
      S.topicDraft = false;
      S.openTopic = i === -1 ? next.length - 1 : i;
      push({ type: "topics_set", topics: next, renames });
      renderTopicEditor();
      const n = topic.seed_ids.length;
      toast(n >= 3 ? `Saved "${name}". Sync to use it from the next run.` : `Saved "${name}". Add ${3 - n} more example paper${3 - n === 1 ? "" : "s"} so it can be trained.`);
    };
  });
}

function renderCatEditor() {
  const cats = currentCategories();
  $("#cat-chips").innerHTML = cats.map((c) => `<span class="chip cat">${esc(c)}<button type="button" data-cat="${esc(c)}" aria-label="Remove ${esc(c)}">×</button></span>`).join("")
    || `<span class="muted small">No categories: the daily run would fall back to config.yaml.</span>`;
  $("#cat-chips").querySelectorAll("[data-cat]").forEach((b) => {
    b.onclick = () => {
      const next = currentCategories().filter((c) => c !== b.dataset.cat);
      if (!next.length) { $("#cat-msg").textContent = "Keep at least one category."; return; }
      push({ type: "categories_set", categories: next });
      renderCatEditor();
    };
  });
}

function addCategory() {
  const input = $("#cat-input");
  const raw = input.value.trim();
  const match = ARXIV_CATS.find((c) => c.toLowerCase() === raw.toLowerCase());
  $("#cat-msg").textContent = "";
  if (!raw) return;
  if (!match) { $("#cat-msg").textContent = `"${raw}" is not an arXiv category (e.g. hep-th, astro-ph.CO, cs.LG).`; return; }
  const cur = currentCategories();
  if (cur.includes(match)) { $("#cat-msg").textContent = `${match} is already in the list.`; return; }
  push({ type: "categories_set", categories: [...cur, match] });
  input.value = "";
  renderCatEditor();
}

function openSettings() {
  const { repo, branch, token } = gh();
  $("#set-repo").value = repo;
  $("#set-branch").value = branch;
  $("#set-token").value = token;
  $("#set-theme").value = ls.get("theme", "");
  $("#cat-msg").textContent = "";
  renderCatEditor();
  S.topicDraft = false;
  renderTopicEditor();
  renderJobsEditor();
  $("#settings").showModal();
}

async function init() {
  applyTheme();
  S.cfg = await getJSON("config.json", {});
  await unlock();
  document.body.classList.remove("locked");
  [S.index, S.matches, S.citations] = await Promise.all([
    getJSON("data/index.json", { days: [], topics: [] }),
    getJSON("data/author_matches.json", { authors: {}, backfilled: [] }),
    getJSON("data/citations.json", { papers: {} }),
  ]);
  S.jobs = await getJSON("data/jobs.json", { jobs: [] });
  const site = await Promise.all(EDIT_FILES.map((n) => getJSON(`data/${n}`, clone(DEFAULTS[n]))));
  EDIT_FILES.forEach((n, i) => { S.base[n] = site[i]; });
  // The deployed snapshot can be older than your last sync; prefer the repo, then the last synced copy.
  if (!(await loadEditableFromRepo())) {
    const synced = ls.get("base", null);
    const deployed = Date.parse(S.index.generated || 0) || 0;
    if (synced && synced.files && synced.at > deployed) Object.assign(S.base, synced.files);
  }
  S.pending = ls.get("pending", []);
  recompute();
  window.addEventListener("hashchange", render);
  $("#sync-btn").onclick = sync;
  $("#settings-btn").onclick = openSettings;
  $("#more-btn").onclick = (e) => { e.stopPropagation(); showMoreMenu($("#more-menu").hidden); };
  document.addEventListener("click", (e) => { if (!e.target.closest("#more-menu")) showMoreMenu(false); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#more-menu").hidden) { showMoreMenu(false); $("#more-btn").focus(); } });
  $("#cat-list").innerHTML = ARXIV_CATS.map((c) => `<option value="${c}">`).join("");
  $("#cat-add").onclick = addCategory;
  $("#job-cat-add").onclick = addJobCategory;
  $("#job-cat-input").onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); addJobCategory(); } };
  $("#topic-new").onclick = () => { S.topicDraft = true; renderTopicEditor(); };
  $("#cat-input").onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); addCategory(); } };
  $("#set-save").onclick = () => {
    const before = gh();
    ls.set("repo", $("#set-repo").value.trim());
    ls.set("branch", $("#set-branch").value.trim() || "main");
    ls.set("token", $("#set-token").value.trim());
    ls.set("theme", $("#set-theme").value);
    applyTheme();
    // A new token (or, without a configured repo, a new repo) has to pass the lock screen again.
    const now = gh();
    if (now.token !== before.token || (!S.cfg.repo && now.repo !== before.repo)) { location.reload(); return; }
    loadEditableFromRepo().then(() => { recompute(); render(); });
  };
  $("#set-lock").onclick = () => {
    if (!confirm("Remove the token from this browser and lock the page? Unsynced edits stay in this browser.")) return;
    ls.set("token", "");
    location.reload();
  };
  $("#set-discard").onclick = () => {
    if (confirm(`Discard ${S.pending.length} unsynced edit(s)?`)) { S.pending = []; ls.set("pending", []); recompute(); render(); $("#settings").close(); }
  };
  await render();
  // KaTeX loads with `defer`; typeset again once it is there.
  window.addEventListener("load", () => typeset($("#view")));
}

init();
