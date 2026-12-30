# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

arXiv Radar: a personal daily arXiv feed. A Python pipeline (`arxiv_radar/`) runs on GitHub Actions every weekday,
ranks new papers against the user's topics with a local model, and writes JSON into `data/`. A static, no-build
dashboard (`site/`: `index.html`, `app.js`, `style.css`) is deployed to GitHub Pages together with `data/`.
README.md has the user-facing description of every feature.

## Commands

Python 3.11+ (CI uses 3.11).

```bash
python -m venv .venv && . .venv/bin/activate
pip install -e '.[dev]'                       # enough for the fast tests
pip install torch --index-url https://download.pytorch.org/whl/cpu && pip install -e '.[ml]'   # SetFit/SPECTER2

python -m pytest -q                           # fast suite (slow tests are deselected by default in pyproject)
python -m pytest -q tests/test_fetch.py::test_normalize_id      # one test
HF_HUB_OFFLINE=1 python -m pytest -q -m slow  # SetFit end to end with a tiny BERT built locally (needs the ml extra)
node --check site/app.js                      # the only check for the dashboard script (CI runs it)

# No network, no models: recorded sample day + hashing embedder. --dry-run only redirects writes; the run still reads
# data/ (settings.json categories would filter the sample day to 0 papers), so point data_dir at an empty dir.
(cat tests/fixtures/config.test.yaml; echo "data_dir: /tmp/radar/data"; echo "cache_dir: /tmp/radar/cache") > /tmp/radar.yaml
python -m arxiv_radar --config /tmp/radar.yaml run --offline tests/fixtures/sample_day --dry-run --out /tmp/radar/out

python -m arxiv_radar run | refresh | citations | jobs | remind | retrain | restat YYYY-MM-DD | export-bib FOLDER
python -m arxiv_radar build-site --out _site && python -m http.server -d _site   # dashboard locally
```

There is no linter configured.

## Architecture

### Pipeline (`pipeline.run`)
1. **Fetch.** It reads the RSS feed of each of the user's categories. Metadata comes from the arXiv API in batches of
   100. Every arXiv request goes through one `ArxivClient` with a shared 3 s `RateLimiter`; keep it that way.
2. `fetch.filter_by_categories` narrows the listing to the user's categories and recomputes `announce_type`.
3. Followed authors are matched by normalized name (`authors.name_key` / `same_person`).
4. **Embed and pre-filter.** SPECTER2 embeddings, then `prefilter.score`: similarity to each topic's description,
   seed papers and positive papers, plus keyword nudges. The top N are shortlisted.
5. **Classify.** `classify.classify` runs SetFit one-vs-rest on the topics that have at least
   `min_positives_per_topic` positives. Other topics keep `prefilter.percentile_scores`, a within-day rank (relative,
   not absolute). The per-topic source is written to `score_source`.
6. **Assemble.** Each entry gets `scores`, `score` (best topic), `combined` (noisy-OR across topics; Daily sorts by
   it) and `why`. Then come INSPIRE links and `stats.compute`.
7. **Write.** `days/<date>.json` and `index.json`. Then the side tasks in `_finish_side_tasks`: author matches and
   backfill, INSPIRE recheck of recent days, citations, and `jobs.update_jobs` (INSPIRE job postings, see below).

Training signals, all read through `Store`:
- **Positives:** topic `seed_ids`, papers saved in Library folders, and "I care" papers (`Store.positive_papers`).
- **Folder categories:** a folder with `classify: true` in `library.json` becomes a topic named after it.
  `pipeline.effective_config` appends it as a `Topic` with `folder` set (or tags an existing topic of that name), and
  the folder's papers are its positives in `topic_refs` and `build_training_set`. `build_site`'s `topic_defs` leaves
  them out, so the Settings topic editor never writes them to `settings.json`.
- **Overview topics:** a topic with `aggregate: true` (config.yaml's *General interest*) takes every positive above,
  from any folder or "I care", in both `topic_refs` and `build_training_set`. Its seeds deliberately reach into fields
  outside the folder categories. The Settings topic editor writes the flag only when it is ticked.
- **Negatives:** deleted papers, plus each recent day's `background` sample (never-shortlisted papers). The current
  day's background is excluded.

The model is cached in `.cache/model` and retrained only when `classify.training_hash` changes. The hash covers the
sampled background negatives, so in practice it retrains on most days. On Actions, `.cache` and the Hugging Face cache
are restored from a cache keyed on `config.yaml`'s hash (falling back to any older `radar-` entry).

SetFit trains on the CPU of a 4-CPU / 16 GB runner, so the `classifier` defaults are tuned to fit it:
- `batch_size: 8` and `max_seq_length: 256`. Batch 16 at 512 tokens runs out of memory, and the runner dies without
  uploading a log.
- `training_steps` caps `max_steps` at one pass over SetFit's pairs (SetFit's `max_steps` overrides epochs, so a larger
  value just repeats pairs).
- A `time_budget_seconds` callback stops training early and keeps the partly trained model.

Check memory and step time before raising any of these.

### Data contract between pipeline and dashboard
- **Dashboard-owned** (edited in the browser, committed on Sync): `feedback.json`, `library.json`, `authors.json`,
  `my_papers.json`, `settings.json`, `jobs_feedback.json`.
- **Pipeline-owned:** `days/*`, `index.json`, `author_matches.json`, `citations.json`, `seeds.json`, `jobs.json`, `reminders.json`.
  `seeds.json` caches arXiv metadata for topic `seed_ids` (`ensure_seeds`); a newly added seed has no title on the
  dashboard until the next `run` fetches it.
- **Jobs** (`jobs.py`): every run (and `refresh`) fetches all open postings from INSPIRE's `/api/jobs` (a few
  hundred) and AcademicJobsOnline (`jobs_ajo.py`), and filters them locally by `settings.json` `jobs` (fields, regions,
  ranks, sources; absent = feature off). INSPIRE fields are coarse (`astro-ph`), so `field_match` matches on the
  archive.
  - AJO has no API. `jobs_ajo` reads the RSS 1.0 `--all` feed of the AJO discipline group covering the user's
    archives (group 1 = physics, ~2 MB; robots.txt asks for a 5 s crawl delay). It infers archives and ranks from
    title, department and disciplines with regexes, and regions from the country code. IDs are `ajo:<n>`.
  - `matches` lets a job through when it has no categories, regions or ranks (the source didn't say).
  - Duplicates across sources:
    - An AJO ad that an INSPIRE posting links to (`referenced_ids`) is dropped, and the posting's `also` names it.
    - A likely copy without a link (`likely_duplicates`: a shared institution word, near-identical titles, and the
      same deadline when the title only names the rank) stays in `jobs.json` with `duplicate_of`, so it can be undone.
    - The dashboard (`jobGroups`) hides copies under the kept card. It also applies the user's flags in
      `jobs_feedback.json` (`duplicates` from "Same as…", `distinct` from "Not the same job").
  - If one source fails, its previous postings are kept.
  - Tests use `tests/fixtures/ajo_feed.xml`: 12 real items. Jobs are scored with prefilter similarity
  ranked within the day (`percentile_scores`), not SetFit. `refresh` has no embedder installed, so it keeps known
  jobs' previous scores. A failed fetch keeps the previous `jobs.json`.
- `store.py`'s docstring documents the shapes. `feedback.json` also holds `checked` (days marked done in the Calendar
  tab). The dashboard uses it; the pipeline ignores it.
- Old day files can carry fields that features no longer write, such as `awards` and `tldr`. Readers ignore unknown
  fields; don't migrate old days.
- `settings.json` `categories` and `topics` override `config.yaml`. Go through `Store.categories()` and
  `pipeline.effective_config()`; don't read `cfg.categories` / `cfg.topics` directly in run paths. `cfg.categories`
  is still the base the dashboard editor compares against.

### Dashboard (`site/app.js`)
- **Lock screen** (`unlock` / `checkAccess`): `init` loads `config.json`, then shows only `#gate` (`body.locked`)
  until `GET /repos/<config repo>` with the stored or entered token returns `permissions.push`. It runs on every load;
  a new token in Settings reloads the page to re-check. It hides the UI only: `data/*.json` stays public on Pages.
- Edits are recorded as **ops** in localStorage. The same `applyOp` function renders the view (base data + pending
  ops) and builds the Sync commit: it re-reads the remote files, re-applies the ops, and makes one commit via the
  Git Data API, retrying when the ref moved.
- **Adding a new editable field** means touching:
  - `DEFAULTS` in both `store.py` and `app.js`
  - `OP_FILE`, `applyOp` and the `summarizeOps` labels
  - `push()`, only if repeated edits should collapse or cancel
- `push()` drops a `topics_set` that equals the base by comparing JSON strings, so the topic editor's objects and
  `pipeline.topic_def` (what `build_site` writes as `topic_defs`) must have the same keys in the same order. Optional
  flags such as `aggregate` are present only when set, on both sides.
- Day files keep the topic names that were current when they were written. The dashboard reads topics from
  `d.topics` / `p.scores`, not from `index.json`, so old days still render after a rename.
- Some logic is mirrored between Python and JS: BibTeX (`bibtex.py` / `toBibtex`), combined score
  (`pipeline.combined_score` / `combinedScore`), selected papers (`pipeline.selected_count` / `isSelected`), and arXiv-ID normalization. Change both sides.
- `build_site` copies `site/` and `data/`, writes `config.json` (repo, branch, effective topics), and appends content
  hashes to the `app.js` / `style.css` URLs. Without those hashes, Pages caching hides new deploys.
- KaTeX is loaded from cdnjs and runs on elements with class `tex`.
- Look: one color per meaning, defined as tokens at the top of `style.css` (`--signal` = at/above threshold, I care,
  active tab; `--danger` = delete; `--good` = checked day; `--link` = secondary links). The category colors
  `--cat-1..4` were checked for color-vision deficiency in both themes; keep their order. The font is Archivo,
  self-hosted in `site/fonts/` (latin + latin-ext, OFL).
- `card()` renders one row of the ranked list: a sweep gauge (`.gauge`, `--v` score, `--t` threshold tick) and the
  body. `isSelected` (topic threshold reached or followed author) decides what Daily shows above the
  "below your threshold" group and what the summary strip counts.
- Jobs tab (`renderJobs` / `jobCard`): the left `.dial` reuses `.gauge` to show days left to apply (`--v` = days/60,
  no threshold tick, `--signal` only within 7 days). Job scores are within-day ranks, so the "Strong match" text is
  shown only for the top 10% and no threshold applies. "New" compares `first_seen` with the previous visit, which
  is stored per browser in localStorage (`jobs-visit`). "Same as…" (`openDupDialog`) flags a repeat. Below 640px the source
  link is hidden (the title opens the same page), so the actions stay on one row; check that before adding an action.
- Application tracker: tracked jobs are `jobs_feedback.json` `starred` (the key predates the tracker), a snapshot plus
  `status` (missing = `to_apply`) and `applied`. A group of copies is tracked if any member is, and one submitted
  member makes the group submitted (`trackedEntry` here, `reminders.due` in Python; change both). `data/` is public, so
  notes live only in localStorage (`job-notes`): never put them in an op. `jobsCsv` exports the listed rows.
- Interests tab (`renderInterests` / `interestModel` / `scopeSvg`): the overview topic (`aggregate`) drawn as a radar
  scope. Sectors are the classifier-category folders plus `OUTSIDE` (papers below threshold for every folder) at
  12 o'clock. The radius is a rank, not the raw score: the threshold ring sits at half the radius, with ranked papers
  inside and outside it, because SetFit scores bunch near 0 and 1. Days written before an overview topic existed use
  `combinedScore`. The beam sweep plays once per day per page load (`S.sweptDay`) and is off with reduced motion.
- Below 640px the tab nav becomes a bottom bar; `.tab-more` tabs move into the `#more-menu` sheet.

### Workflows
`.github/workflows/daily.yml` has two modes:
- `run`: scheduled, or `workflow_dispatch`.
- `refresh`: on pushes to `main` that touch `site/**`, `arxiv_radar/**`, `config.yaml`, or the dashboard-owned data
  files. Without fetching papers, it backfills authors, fills `selected` on `index.json` days written before that
  field existed, rechecks INSPIRE, refreshes citations and jobs, and redeploys. It installs only the base package
  (no ML extra), so ML imports on the refresh path must be lazy and survive `ImportError` (see `jobs.rank_jobs`).

`reminders.yml` runs `remind` every day (the daily run skips weekends) in its own concurrency group and commits only
`data/reminders.json`, which records the last mark mailed per job so runs can be skipped or repeated. Actions logs are
public: `reminders.py` must not log addresses, job titles or SMTP replies.

The bot's own data commits use `GITHUB_TOKEN`, so they don't retrigger the workflow. `test.yml` runs pytest and
`node --check`.

## Testing notes
- Use the fixtures in `tests/fixtures/` (recorded RSS/Atom in real arXiv formats) and `httpx.MockTransport` for
  OpenAlex/INSPIRE. Tests must not hit the network.
- `embedding.backend: hashing` skips model downloads; with it, `classify` deliberately falls back to similarity.
- For dashboard changes:
  1. `build-site` into a scratch dir and serve it.
  2. Drive it with Playwright, desktop and a phone viewport. Get past the lock screen by routing
     `https://api.github.com/repos/<repo>` to `{"permissions": {"push": true}}` and aborting other API calls
     (`build-site` takes the repo from `GITHUB_REPOSITORY`).
  3. Check for horizontal overflow and console errors.
  4. If cdnjs is unreachable, serve KaTeX from a local copy.
