"""INSPIRE-HEP job postings ("Jobs" tab).

Each run fetches every open posting from INSPIRE's jobs API (a few hundred, so a handful of requests)
and keeps those matching settings.json `jobs`: field categories and regions. Ranks are kept and filtered in
the dashboard. Jobs are scored against the topics with the same embeddings and prefilter similarity as
papers. The SetFit classifier is not used: it was trained on abstracts, not job ads.
"""
from __future__ import annotations

import hashlib
import html
import logging
import re
from datetime import date, datetime, timezone
from pathlib import Path

from . import prefilter
from .citations import Http

log = logging.getLogger(__name__)

API = "https://inspirehep.net/api/jobs"
RECORD = "https://inspirehep.net/jobs/{}"
PAGE_SIZE = 100
MAX_PAGES = 20
DESC_CHARS = 2000   # embedded
DESC_KEEP = 4000    # stored in jobs.json (the full ad is on INSPIRE)
REGIONS = ["Africa", "Asia", "Australasia", "Europe", "Middle East", "North America", "South America"]
RANKS = ["PHD", "MASTER", "UNDERGRADUATE", "POSTDOC", "JUNIOR", "SENIOR", "STAFF", "VISITOR", "OTHER"]


def settings(store) -> dict | None:
    """settings.json `jobs`, or None when the Jobs feed is not set up."""
    s = store.read("settings.json").get("jobs")
    if not isinstance(s, dict):
        return None
    clean = lambda xs: [x.strip() for x in xs or [] if isinstance(x, str) and x.strip()]  # noqa: E731
    return {"categories": clean(s.get("categories")), "regions": clean(s.get("regions")),
            "ranks": clean(s.get("ranks"))}


def html_to_text(s: str | None) -> str:
    s = re.sub(r"<(br|/div|/p|/li|/h\d)\s*/?>", "\n", s or "", flags=re.I)
    s = re.sub(r"<li[^>]*>", "• ", s, flags=re.I)
    s = html.unescape(re.sub(r"<[^>]+>", "", s))
    return re.sub(r"\n\s*\n+", "\n\n", re.sub(r"[ \t\xa0]+", " ", s)).strip()


def parse_job(hit: dict) -> dict | None:
    md = hit.get("metadata", {})
    recid = md.get("control_number") or hit.get("id")
    if not recid:
        return None
    urls = [u.get("value") for u in md.get("urls", []) if u.get("value")]
    letters = [u.get("value") for u in ((md.get("reference_letters") or {}).get("urls") or []) if u.get("value")]
    return {
        "id": str(recid),
        "url": RECORD.format(recid),
        "position": (md.get("position") or "").strip(),
        "institutions": [i["value"] for i in md.get("institutions", []) if i.get("value")],
        "ranks": md.get("ranks", []),
        "regions": md.get("regions", []),
        "arxiv_categories": md.get("arxiv_categories", []),
        "deadline_date": md.get("deadline_date"),
        "status": md.get("status"),
        "description": html_to_text(md.get("description"))[:DESC_KEEP],
        "contact": [c["name"] for c in md.get("contact_details", []) if c.get("name")],
        "apply_urls": urls,
        "letter_urls": letters,
        "created": (md.get("acquisition_source") or {}).get("datetime", "")[:10] or None,
    }


def fetch_open(http: Http | None = None) -> list[dict] | None:
    """Every open posting, newest first. None when INSPIRE could not be reached."""
    http = http or Http(min_interval=0.4)  # INSPIRE allows 15 requests per 5 s
    out: list[dict] = []
    for page in range(1, MAX_PAGES + 1):
        res = http.get_json(API, {"q": "status:open", "sort": "mostrecent", "size": PAGE_SIZE, "page": page})
        if res is None:
            log.warning("INSPIRE jobs request failed (page %d); keeping the previous jobs.json", page)
            return None
        hits = res.get("hits", {}).get("hits", [])
        out.extend(j for j in map(parse_job, hits) if j)
        if len(hits) < PAGE_SIZE:
            break
    return out


def field_match(job_cats: list[str], wanted: list[str]) -> bool:
    """INSPIRE uses coarse fields ("astro-ph", "physics"), arXiv lists fine ones ("astro-ph.CO"): match on
    either being the archive of the other."""
    if not wanted:
        return True
    for c in job_cats:
        for w in wanted:
            if c == w or w.split(".")[0] == c or c.split(".")[0] == w:
                return True
    return False


def matches(job: dict, s: dict, today: str) -> bool:
    if job.get("deadline_date") and job["deadline_date"] < today:
        return False
    if s["regions"] and not set(job["regions"]) & set(s["regions"]):
        return False
    if s["ranks"] and not set(job["ranks"]) & set(s["ranks"]):
        return False
    return field_match(job["arxiv_categories"], s["categories"])


def job_text(j: dict) -> str:
    return f"{j['position']} [SEP] {j['description'][:DESC_CHARS]}"


def rank_jobs(jobs: list[dict], cfg, store) -> bool:
    """Set scores/score/best_topic/why in place. False when no embedder is installed (refresh mode)."""
    from .embed import EmbeddingCache, make_embedder
    from .pipeline import topic_refs

    if not jobs or not cfg.topics:
        return True
    try:
        embedder = make_embedder(cfg.embedding)
    except ImportError:
        log.info("no embedding model installed; new jobs are scored on the next daily run")
        return False
    seeds = store.read("seeds.json") if store.path("seeds.json").exists() else {}
    cache = EmbeddingCache(Path(cfg.cache_dir) / "embeddings.npz", getattr(embedder, "name", "hashing"))
    refs = topic_refs(cfg, seeds, store.positive_papers(), cache, embedder)
    vecs = cache.embed(embedder, [(f"job:{j['id']}:{hashlib.md5(job_text(j).encode()).hexdigest()[:10]}", job_text(j)) for j in jobs])
    as_papers = [{"title": j["position"], "abstract": j["description"]} for j in jobs]
    pre = prefilter.score(as_papers, vecs, cfg.topics, refs, cfg.keyword_boost, cfg.negative_keyword_penalty)
    pct = prefilter.percentile_scores(pre.sims)  # relative: rank among today's open jobs
    names = cfg.topic_names
    for i, j in enumerate(jobs):
        s = {t: round(float(pct[i, k]), 3) for k, t in enumerate(names)}
        best = max(s, key=s.get)
        j.update({"scores": s, "score": s[best], "best_topic": best,
                  "why": {"keywords": pre.keywords[i], "similarity": round(float(pre.raw[i, names.index(best)]), 3)}})
    cache.save()
    return True


def update_jobs(cfg, store, writer, http: Http | None = None, today: str | None = None,
                score: bool = True) -> dict | None:
    """Fetch, filter, score and write jobs.json. Returns the written doc, or None when skipped."""
    s = settings(store)
    if s is None:
        return None
    today = today or datetime.now(timezone.utc).date().isoformat()
    fetched = fetch_open(http)
    if fetched is None:
        return None
    prev = store.read("jobs.json")
    first_seen = dict(prev.get("first_seen", {}))
    old = {j["id"]: j for j in prev.get("jobs", [])}
    jobs = [j for j in fetched if matches(j, s, today)]
    for j in jobs:
        j["first_seen"] = first_seen.setdefault(j["id"], today)
    if not (score and rank_jobs(jobs, cfg, store)):
        for j in jobs:
            for k in ("scores", "score", "best_topic", "why"):
                if k in old.get(j["id"], {}):
                    j[k] = old[j["id"]][k]
    # Forget first_seen dates of postings gone for 60 days, so the file stays small.
    keep = {j["id"] for j in fetched}
    cutoff = date.fromisoformat(today).toordinal() - 60
    first_seen = {k: v for k, v in first_seen.items() if k in keep or date.fromisoformat(v).toordinal() >= cutoff}
    doc = {"jobs": jobs, "first_seen": first_seen, "settings": s, "topics": cfg.topic_names,
           "open_total": len(fetched), "generated": datetime.now(timezone.utc).isoformat(timespec="seconds")}
    writer.write("jobs.json", doc)
    log.info("jobs: %d of %d open postings match your settings", len(jobs), len(fetched))
    return doc
