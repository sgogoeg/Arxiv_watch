import json
from pathlib import Path

import httpx

from arxiv_radar import jobs, pipeline
from arxiv_radar.citations import Http
from arxiv_radar.store import Store

FIX = Path(__file__).parent / "fixtures" / "inspire_jobs.json"


def _http(pages: list[dict], seen: list | None = None) -> Http:
    def handler(req: httpx.Request) -> httpx.Response:
        if req.url.host == "academicjobsonline.org":  # AJO is covered in test_jobs_ajo.py
            return httpx.Response(404)
        if seen is not None:
            seen.append(dict(req.url.params))
        k = int(req.url.params.get("page", 1)) - 1
        return httpx.Response(200, json=pages[k] if k < len(pages) else {"hits": {"hits": []}})
    return Http(httpx.Client(transport=httpx.MockTransport(handler)), min_interval=0)


def _fixture() -> dict:
    return json.loads(FIX.read_text())


def test_parse_job():
    j = jobs.parse_job(_fixture()["hits"]["hits"][0])
    assert j["id"] == "3237226" and j["url"] == "https://inspirehep.net/jobs/3237226"
    assert j["ranks"] == ["PHD"] and j["regions"] == ["Europe"]
    assert j["institutions"] and j["deadline_date"] == "2027-01-15"
    assert "<" not in j["description"] and j["description"]


def test_html_to_text():
    assert jobs.html_to_text("<div>A&amp;B</div><ul><li>x</li></ul>") == "A&B\n• x"


def test_field_match_coarse_and_fine():
    assert jobs.field_match(["astro-ph"], ["astro-ph.CO"])
    assert jobs.field_match(["astro-ph.CO"], ["astro-ph"])
    assert jobs.field_match(["hep-th"], ["hep-th"])
    assert not jobs.field_match(["hep-ex"], ["hep-th"])
    assert jobs.field_match(["hep-ex"], [])


def test_matches_filters_and_expiry():
    s = {"categories": ["hep-th"], "regions": ["Europe"], "ranks": []}
    job = {"arxiv_categories": ["hep-th"], "regions": ["Europe"], "ranks": ["PHD"], "deadline_date": "2027-01-01"}
    assert jobs.matches(job, s, "2026-12-07")
    assert not jobs.matches(job, s, "2027-01-02")
    assert not jobs.matches({**job, "regions": ["Asia"]}, s, "2026-12-07")
    assert not jobs.matches(job, {**s, "ranks": ["POSTDOC"]}, "2026-12-07")


def test_fetch_pages_until_short_page():
    full = {"hits": {"hits": [_fixture()["hits"]["hits"][0]] * jobs.PAGE_SIZE}}
    seen = []
    out = jobs.fetch_open(_http([full, _fixture()], seen))
    assert len(out) == jobs.PAGE_SIZE + len(_fixture()["hits"]["hits"])
    assert [p["page"] for p in seen] == ["1", "2"] and seen[0]["q"] == "status:open"


def test_update_jobs_skipped_without_settings(cfg):
    store = Store(cfg.data_dir)
    assert jobs.update_jobs(cfg, store, store, _http([_fixture()])) is None
    assert not store.path("jobs.json").exists()


def test_update_jobs_filters_scores_and_keeps_first_seen(cfg):
    store = Store(cfg.data_dir)
    store.write("settings.json", {"jobs": {"categories": ["hep-th"], "regions": ["Europe"], "ranks": []}})
    cfg = pipeline.effective_config(cfg, store)
    doc = jobs.update_jobs(cfg, store, store, _http([_fixture()]), today="2026-12-07")
    ids = {j["id"] for j in doc["jobs"]}
    assert ids == {"3236641", "3235759", "3235267"}  # hep-th in Europe, deadline not passed
    assert all(set(j["scores"]) == set(cfg.topic_names) and 0 <= j["score"] <= 1 for j in doc["jobs"])
    assert all(j["first_seen"] == "2026-12-07" for j in doc["jobs"])

    doc2 = jobs.update_jobs(cfg, store, store, _http([_fixture()]), today="2026-12-12", score=False)
    assert {j["id"] for j in doc2["jobs"]} == ids - {"3235759"}  # its deadline (2026-12-11) has passed
    assert all(j["first_seen"] == "2026-12-07" and "scores" in j for j in doc2["jobs"])


def test_update_jobs_keeps_previous_file_on_failure(cfg):
    store = Store(cfg.data_dir)
    store.write("settings.json", {"jobs": {}})
    store.write("jobs.json", {"jobs": [{"id": "1"}], "first_seen": {}})
    bad = Http(httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(403))), min_interval=0)
    assert jobs.update_jobs(cfg, store, store, bad) is None
    assert store.read("jobs.json")["jobs"] == [{"id": "1"}]
