"""Daily run: fetch → match authors → embed → pre-filter → classify → write."""
from __future__ import annotations

import json
import logging
import random
import shutil
from datetime import date, datetime, timezone
from pathlib import Path

import numpy as np

from . import inspire, jobs, prefilter, stats
from .authors import AuthorMatcher, backfill, update_matches
from .citations import update_citations
from .classify import build_training_set, classify
from .config import Config, Topic
from .embed import EmbeddingCache, make_embedder, paper_text
from .fetch import ArxivClient, fetch_metadata, fetch_today, filter_by_categories, load_offline, parse_api
from .store import DEFAULTS, Store

log = logging.getLogger(__name__)

BACKGROUND_SAMPLE = 150   # random non-shortlisted papers kept per day as training negatives
BACKGROUND_DAYS = 14


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def ensure_seeds(cfg: Config, store: Store, client: ArxivClient | None, offline: Path | None) -> dict[str, dict]:
    seeds = store.read("seeds.json") if store.path("seeds.json").exists() else {}
    wanted = {sid for t in cfg.topics for sid in t.seed_ids}
    missing = sorted(wanted - set(seeds))
    if missing and offline is not None:
        for f in sorted((offline / "seeds").glob("*.xml")):
            for p in parse_api(f.read_text()):
                if p["id"] in wanted:
                    seeds[p["id"]] = p
    elif missing and client is not None:
        try:
            for p in fetch_metadata(client, missing):
                seeds[p["id"]] = p
        except Exception as e:
            log.warning("could not fetch seed papers %s: %s", missing, e)
    still = sorted(wanted - set(seeds))
    if still:
        log.warning("seed papers not found (check the IDs): %s", still)
    return seeds


def topic_refs(cfg: Config, seeds: dict, saved, cache: EmbeddingCache, embedder) -> list[prefilter.TopicRefs]:
    refs = []
    for t in cfg.topics:
        items = [(f"topic:{t.name}:{t.description}", f"{t.name}. {t.description}".strip())]
        ids = [f"topic:{t.name}"]
        for sid in t.seed_ids:
            if sid in seeds:
                items.append((sid, paper_text(seeds[sid])))
                ids.append(sid)
        for paper, folder_topic, folder in saved:
            linked = (t.aggregate or folder_topic == t.name
                      or (not folder_topic and t.name in paper.get("topics", []))
                      or (t.folder is not None and folder == t.folder))
            if linked and paper["id"] not in ids:
                items.append((paper["id"], paper_text(paper)))
                ids.append(paper["id"])
        refs.append(prefilter.TopicRefs(t.name, ids, cache.embed(embedder, items)))
    return refs


def recent_background(store: Store, days: int = BACKGROUND_DAYS, exclude: str | None = None) -> list[dict]:
    """Never-shortlisted papers from recent days (training negatives), excluding the day being scored."""
    out = []
    files = [f for f in store.day_files() if f.stem != exclude]
    for f in files[-days:]:
        out.extend(json.loads(f.read_text()).get("background", []))
    return out


def selected_count(entries: list[dict], threshold: float) -> int:
    """Papers that reached a topic's threshold or have a followed author. Mirrors isSelected in site/app.js;
    day files written before `topics` existed fall back to the combined score."""
    def sel(p: dict) -> bool:
        if p.get("followed_authors"):
            return True
        if "topics" in p:
            return bool(p["topics"])
        return (p.get("combined") if p.get("combined") is not None else p.get("score") or 0) >= threshold
    return sum(sel(p) for p in entries)


def _backfill_selected(store: Store, days: list[dict], threshold: float) -> bool:
    """Fill `selected` on index entries written before it existed, from their day files."""
    changed = False
    for d in days:
        if "selected" in d:
            continue
        doc = store.read_day(d["date"])
        if doc is not None:
            d["selected"] = selected_count(doc.get("papers", []), threshold)
            changed = True
    return changed


def update_index(store: Store, writer: Store, cfg: Config, day: str, count: int, fetched: int,
                 selected: int) -> None:
    idx = store.read("index.json")
    days = [d for d in idx.get("days", []) if d["date"] != day]
    days.append({"date": day, "count": count, "fetched": fetched, "selected": selected})
    days.sort(key=lambda d: d["date"], reverse=True)
    _backfill_selected(store, days, cfg.score_threshold)
    writer.write("index.json", {
        "days": days,
        "topics": cfg.topic_names,
        "threshold": cfg.score_threshold,
        "generated": _now(),
    })


def backfill_index(store: Store, cfg: Config) -> None:
    """Add `selected` to old index entries (refresh mode), without touching anything else."""
    idx = store.read("index.json")
    if _backfill_selected(store, idx.get("days", []), idx.get("threshold", cfg.score_threshold)):
        store.write("index.json", idx)


def effective_config(cfg: Config, store: Store) -> Config:
    """config.yaml with the dashboard's topic list (data/settings.json) applied, plus one topic per Library
    folder marked as a classifier category. A folder named like an existing topic adds its papers to it."""
    topics = list(store.topics(cfg.topics))
    for name in store.category_folders():
        k = next((i for i, t in enumerate(topics) if t.name == name), None)
        if k is None:
            topics.append(Topic(name=name, folder=name))
        else:
            topics[k] = topics[k].model_copy(update={"folder": name})
    return cfg.model_copy(update={"topics": topics})


def combined_score(scores: dict[str, float]) -> float:
    """Chance that a paper matches at least one topic (noisy-OR of the topic scores).

    Equals the best score with one topic; a paper that fits several topics ranks above one that fits only one.
    """
    miss = 1.0
    for s in scores.values():
        miss *= 1.0 - min(max(s, 0.0), 1.0)
    return round(1.0 - miss, 3)


def run(cfg: Config, *, day: str | None = None, offline: str | None = None, out_dir: str | None = None,
        skip_citations: bool = False, seed: int = 0) -> dict:
    store = Store(cfg.data_dir)
    cfg = effective_config(cfg, store)
    writer = Store(out_dir) if out_dir else store
    offline_dir = Path(offline) if offline else None
    client = None if offline_dir else ArxivClient()
    categories = store.categories(cfg.categories)

    # 1. fetch your categories' feeds
    if offline_dir:
        all_papers, announced = load_offline(offline_dir)
    else:
        all_papers, announced = fetch_today(categories, client)
    papers = filter_by_categories(all_papers, categories)
    day = day or announced.isoformat()
    log.info("%s: %d papers in your categories (%d fetched in total)", day, len(papers), len(all_papers))

    deleted = store.deleted_papers()
    saved = store.positive_papers()  # saved in a folder or marked "I care"
    saved_where: dict[str, list[str]] = {}
    for paper, _, folder in saved:
        if folder:
            saved_where.setdefault(paper["id"], []).append(folder)
    papers = [p for p in papers if p["id"] not in deleted]

    followed = store.followed_author_names(cfg.authors)
    if not papers:
        log.warning("no new papers for %s (weekend/holiday or empty categories); nothing to rank", day)
        _finish_side_tasks(cfg, store, writer, client, followed, [], day, skip_citations or bool(offline_dir))
        return {"date": day, "papers": []}

    # 2. followed authors
    matcher = AuthorMatcher(followed)
    for p in papers:
        p["followed_authors"] = matcher.match(p)

    # 3. embeddings + pre-filter
    seeds = ensure_seeds(cfg, store, client, offline_dir)
    if seeds and (not offline_dir or store is writer):
        writer.write("seeds.json", seeds)
    embedder = make_embedder(cfg.embedding)
    cache = EmbeddingCache(Path(cfg.cache_dir) / "embeddings.npz", getattr(embedder, "name", "hashing"))
    refs = topic_refs(cfg, seeds, saved, cache, embedder)
    vecs = embedder.encode([paper_text(p) for p in papers])
    pre = prefilter.score(papers, vecs, cfg.topics, refs, cfg.keyword_boost, cfg.negative_keyword_penalty)
    always = {i for i, p in enumerate(papers) if p["followed_authors"]}
    idx = prefilter.shortlist(pre, cfg.prefilter_top_n, always)
    fallback = prefilter.percentile_scores(pre.sims)

    # 4. classifier
    rng = random.Random(seed)
    examples = build_training_set(cfg.topics, seeds, saved, deleted, recent_background(store, exclude=day),
                                  cfg.classifier.random_negatives, rng)
    texts = [paper_text(papers[i]) for i in idx]
    scores, sources = classify(cfg, cfg.topics, examples, texts, fallback[idx], Path(cfg.cache_dir) / "model")
    adjust = (pre.sims - pre.raw)[idx]
    scores = np.clip(scores + adjust, 0.0, 1.0)

    # 5. assemble
    names = cfg.topic_names
    ref_titles = {sid: s.get("title") for sid, s in seeds.items()}
    ref_titles.update({p["id"]: p.get("title") for p, _, _ in saved})
    entries = []
    for row, i in enumerate(idx):
        p = dict(papers[i])
        s = {t: round(float(scores[row, j]), 3) for j, t in enumerate(names)}
        best = max(s, key=s.get)
        closest = pre.closest[i].get(best)
        p.update({
            "date": day,
            "scores": s,
            "score": s[best],
            "combined": combined_score(s),
            "best_topic": best,
            "topics": [t for t in names if s[t] >= cfg.score_threshold],
            "why": {
                "keywords": pre.keywords[i],
                "closest": None if not closest or closest.startswith("topic:") else
                {"id": closest, "title": ref_titles.get(closest)},
                "similarity": round(float(pre.raw[i, names.index(best)]), 3),
            },
        })
        if p["id"] in saved_where:
            p["saved_in"] = saved_where[p["id"]]
        entries.append(p)
    entries.sort(key=lambda p: (p["combined"], bool(p["followed_authors"])), reverse=True)

    # 6. INSPIRE links, analytics
    if cfg.inspire.enabled and client:
        inspire.add_links(entries)
    best_sim = pre.raw.max(axis=1).tolist() if len(papers) else []
    day_stats = stats.compute(papers, best_sim, entries, names, cfg.score_threshold)

    # 7. write
    short = set(idx)
    rest = [i for i in range(len(papers)) if i not in short]
    rng.shuffle(rest)
    background = [{k: papers[i].get(k) for k in ("id", "title", "abstract")} for i in rest[:BACKGROUND_SAMPLE]]
    day_doc = {
        "date": day,
        "generated": _now(),
        "categories": categories,
        "topics": names,
        "score_source": dict(zip(names, sources)),
        "counts": {"fetched": len(papers), "shortlisted": len(entries)},
        "stats": day_stats,
        "papers": entries,
        "background": background,
    }
    writer.write_day(day, day_doc)
    update_index(store, writer, cfg, day, len(entries), len(papers), selected_count(entries, cfg.score_threshold))

    _finish_side_tasks(cfg, store, writer, client, followed, [p for p in papers if p["followed_authors"]],
                       day, skip_citations or bool(offline_dir))
    cache.save()
    log.info("wrote %s with %d papers (sources: %s)", day, len(entries), dict(zip(names, sources)))
    return day_doc


def _finish_side_tasks(cfg: Config, store: Store, writer: Store, client, followed: list[str],
                       author_papers: list[dict], day: str, skip_citations: bool) -> None:
    matches = store.read("author_matches.json")
    update_matches(matches, author_papers, day)
    if client:
        backfill(client, followed, matches, date.fromisoformat(day), cfg.author_backfill_days)
    writer.write("author_matches.json", matches)
    if cfg.inspire.enabled and client:
        inspire.recheck_recent(store, writer, cfg.inspire.recheck_days, skip=day)
    if cfg.citations.enabled and not skip_citations:
        refresh_citations(cfg, store, writer, day)
    if client:
        jobs.update_jobs(cfg, store, writer)


def refresh_citations(cfg: Config, store: Store, writer: Store, day: str | None = None) -> dict:
    day = day or datetime.now(timezone.utc).date().isoformat()
    cites = update_citations(store.read("my_papers.json"), store.read("citations.json"), day,
                             cfg.citations.max_citing_works)
    writer.write("citations.json", cites)
    return cites


def refresh(cfg: Config) -> None:
    """Light update after dashboard edits: backfill new followed authors and refresh citations."""
    store = Store(cfg.data_dir)
    cfg = effective_config(cfg, store)
    backfill_index(store, cfg)
    client = ArxivClient()
    matches = store.read("author_matches.json")
    followed = store.followed_author_names(cfg.authors)
    today = datetime.now(timezone.utc).date()
    backfill(client, followed, matches, today, cfg.author_backfill_days)
    store.write("author_matches.json", matches)
    if cfg.inspire.enabled:
        inspire.recheck_recent(store, store, cfg.inspire.recheck_days)
    if cfg.citations.enabled:
        refresh_citations(cfg, store, store)
    jobs.update_jobs(cfg, store, store)


def restat(cfg: Config, day: str) -> dict:
    """Compute analytics for a day processed before stats existed (from its stored papers)."""
    store = Store(cfg.data_dir)
    doc = store.read_day(day)
    if doc is None:
        raise SystemExit(f"no data for {day}")
    entries = doc.get("papers", [])
    background = doc.get("background", [])  # only id/title/abstract were kept for these
    sims = [(p.get("why") or {}).get("similarity") for p in entries] + [None] * len(background)
    doc["stats"] = stats.compute(entries + background, sims, entries, doc.get("topics", cfg.topic_names),
                                 cfg.score_threshold)
    store.write_day(day, doc)
    return doc["stats"]


def retrain(cfg: Config) -> None:
    """Train (or reuse) the classifier without fetching new papers."""
    store = Store(cfg.data_dir)
    cfg = effective_config(cfg, store)
    seeds = ensure_seeds(cfg, store, ArxivClient(), None)
    examples = build_training_set(cfg.topics, seeds, store.positive_papers(), store.deleted_papers(),
                                  recent_background(store), cfg.classifier.random_negatives, random.Random(0))
    dummy = np.zeros((0, len(cfg.topics)), dtype=np.float32)
    _, sources = classify(cfg, cfg.topics, examples, [], dummy, Path(cfg.cache_dir) / "model")
    log.info("classifier status per topic: %s", dict(zip(cfg.topic_names, sources)))


def topic_def(t: Topic) -> dict:
    """A topic as the Settings editor writes it (app.js compares the two as JSON to drop no-op edits): no `folder`,
    and `aggregate` only when it is set."""
    return t.model_dump(exclude={"folder"} if t.aggregate else {"folder", "aggregate"})


def build_site(cfg: Config, site_src: str = "site", out: str = "_site") -> Path:
    out_p = Path(out)
    if out_p.exists():
        shutil.rmtree(out_p)
    shutil.copytree(site_src, out_p)
    data = Path(cfg.data_dir)
    if data.exists():
        shutil.copytree(data, out_p / "data", ignore=shutil.ignore_patterns("*.tmp"))
    # Empty defaults so the dashboard never requests a missing file.
    for name, default in DEFAULTS.items():
        target = out_p / "data" / name
        if not target.exists():
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(json.dumps(default))
    (out_p / "config.json").write_text(json.dumps({
        "repo": cfg.repo,
        "branch": cfg.github_branch,
        "data_dir": cfg.data_dir,
        "categories": cfg.categories,
        "topics": effective_config(cfg, Store(cfg.data_dir)).topic_names,
        # The topic editor works on the user's own topics; folder categories are edited in the Library.
        "topic_defs": [topic_def(t) for t in Store(cfg.data_dir).topics(cfg.topics)],
        "config_topic_defs": [topic_def(t) for t in cfg.topics],
        "threshold": cfg.score_threshold,
        "min_positives": cfg.classifier.min_positives_per_topic,
    }, indent=1))
    (out_p / ".nojekyll").write_text("")
    # Version the script and stylesheet URLs so browsers fetch new copies after each deploy.
    import hashlib

    index = out_p / "index.html"
    html = index.read_text()
    for asset in ("app.js", "style.css"):
        digest = hashlib.sha256((out_p / asset).read_bytes()).hexdigest()[:10]
        html = html.replace(f'"{asset}"', f'"{asset}?v={digest}"')
    index.write_text(html)
    return out_p
