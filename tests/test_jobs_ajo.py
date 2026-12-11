import json
from pathlib import Path

import httpx

from arxiv_radar import jobs, jobs_ajo, pipeline
from arxiv_radar.citations import Http
from arxiv_radar.store import Store

FIX = Path(__file__).parent / "fixtures"
FEED = (FIX / "ajo_feed.xml").read_bytes()  # 12 real items from AJO's physics feed (group 1), 2026-12-11
INSPIRE = json.loads((FIX / "inspire_jobs.json").read_text())


def _http(ajo=lambda req: httpx.Response(200, content=FEED), inspire=None, seen=None) -> Http:
    def handler(req: httpx.Request) -> httpx.Response:
        if seen is not None:
            seen.append(str(req.url))
        if req.url.host == "academicjobsonline.org":
            return ajo(req)
        if inspire is not None:
            return inspire(req)
        page = int(req.url.params.get("page", 1))
        return httpx.Response(200, json=INSPIRE if page == 1 else {"hits": {"hits": []}})
    return Http(httpx.Client(transport=httpx.MockTransport(handler)), min_interval=0)


def _by_id() -> dict:
    return {j["id"]: j for j in jobs_ajo.parse_feed(FEED, 1)}


def test_parse_item_fields():
    j = _by_id()["ajo:33657"]
    assert j["source"] == "ajo" and j["url"] == "https://academicjobsonline.org/ajo/jobs/33657"
    assert j["position"] == "Postdoctoral Associate"
    assert j["institutions"] == ["University of Hawaii at Manoa – Henning group"]
    assert j["deadline_date"] == "2027-01-20" and j["end_date"] == "2027-06-10" and j["created"] == "2026-12-10"
    assert j["regions"] == ["North America"] and j["ranks"] == ["POSTDOC"]
    assert j["apply_urls"] == ["https://academicjobsonline.org/ajo/jobs/33657/apply"]  # "?rss" dropped
    assert "hep-th" in j["arxiv_categories"] and "astro-ph" not in j["arxiv_categories"]  # not from "Physics and Astronomy"
    assert "Hawaiʻi at Mānoa" in j["description"]  # double-encoded UTF-8 repaired


def test_parse_feed_fields_ranks_and_regions():
    by = _by_id()
    assert len(by) == 12
    assert by["ajo:33650"]["arxiv_categories"] == ["cond-mat"] and by["ajo:33650"]["regions"] == ["Middle East"]
    assert {"astro-ph", "gr-qc"} <= set(by["ajo:33639"]["arxiv_categories"]) and by["ajo:33639"]["ranks"] == ["PHD"]
    assert by["ajo:31056"]["arxiv_categories"] == []  # only "Physics": field unknown
    assert by["ajo:30879"]["ranks"] == ["JUNIOR"] and by["ajo:30879"]["regions"] == ["Asia"]
    assert by["ajo:29470"]["apply_urls"] == [] and by["ajo:31056"]["deadline_date"] is None


def test_infer_ranks():
    assert jobs_ajo.infer_ranks("Postdoctoral Research Associate") == ["POSTDOC"]
    assert jobs_ajo.infer_ranks("PhD student - Multi-messenger Cosmology") == ["PHD"]
    assert set(jobs_ajo.infer_ranks("Assistant or Associate Professor")) == {"JUNIOR", "SENIOR"}
    assert jobs_ajo.infer_ranks("Professor of Physics") == ["SENIOR"]
    assert jobs_ajo.infer_ranks("Assistant Professor of Physics") == ["JUNIOR"]
    assert jobs_ajo.infer_ranks("Theoretical Particle Physics") == []  # unknown, not "Other"


def test_groups_for_categories():
    assert jobs_ajo.groups_for(["hep-th", "astro-ph.CO", "gr-qc"]) == [1]
    assert jobs_ajo.groups_for(["math.AG", "hep-th"]) == [1, 6]
    assert jobs_ajo.groups_for([]) == [1]
    assert jobs_ajo.groups_for(["q-bio.NC"]) == []


def test_fetch_drops_ended_ads_and_bad_xml():
    seen = []
    out = jobs_ajo.fetch_open(["hep-th"], _http(seen=seen), today="2027-01-01")
    assert seen == [jobs_ajo.FEED.format(1)]
    assert "ajo:31056" not in {j["id"] for j in out}  # listing ended 2026-12-31
    assert jobs_ajo.fetch_open(["hep-th"], _http(ajo=lambda r: httpx.Response(200, content=b"<html>")), "x") is None
    assert jobs_ajo.fetch_open(["hep-th"], _http(ajo=lambda r: httpx.Response(403)), "x") is None


def test_referenced_ids():
    j = {"apply_urls": ["https://academicjobsonline.org/ajo/jobs/33657"],
         "description": "Apply at https://academicjobsonline.org/ajo/KAIST/Physics/33651 by January."}
    assert jobs_ajo.referenced_ids([{**j, "id": "9"}]) == {"ajo:33657": "9", "ajo:33651": "9"}


def _job(position, inst, deadline=None):
    return {"id": position, "position": position, "institutions": [inst], "deadline_date": deadline}


def test_same_job_by_institution_and_title():
    a = _job("PhD position in Cosmology", "University of Geneva")
    assert jobs_ajo.same_job(a, _job("PhD position in cosmology", "U. Geneva (main)", "2027-01-01"))
    assert jobs_ajo.same_job(_job("Postdoc in Strong-field QED", "University of Rochester"),
                             _job("Postdoc position in strong-field QED", "U. Rochester"))
    assert not jobs_ajo.same_job(a, _job("PhD position in Cosmology", "U. Zurich (main)"))  # other place
    assert not jobs_ajo.same_job(a, _job("PhD position in String Theory", "U. Geneva (main)"))  # other job
    # A title that only names the rank needs the same deadline too.
    generic = _job("Postdoctoral Research Associate", "Technion - Israel Institute of Technology", "2027-01-31")
    assert jobs_ajo.same_job(generic, _job("Postdoctoral Research Associate", "Technion", "2027-01-31"))
    assert not jobs_ajo.same_job(generic, _job("Postdoctoral Research Associate", "Technion", "2027-02-15"))


def test_matches_lets_unknown_fields_through():
    s = {"categories": ["hep-th"], "regions": ["Europe"], "ranks": ["POSTDOC"], "sources": jobs.SOURCES}
    unknown = {"arxiv_categories": [], "regions": [], "ranks": [], "deadline_date": None}
    assert jobs.matches(unknown, s, "2026-12-11")
    assert not jobs.matches({**unknown, "arxiv_categories": ["cond-mat"]}, s, "2026-12-11")


def test_update_jobs_merges_sources_and_drops_duplicates(cfg):
    store = Store(cfg.data_dir)
    store.write("settings.json", {"jobs": {"categories": ["hep-th"], "regions": [], "ranks": []}})
    cfg = pipeline.effective_config(cfg, store)
    hit = json.loads(json.dumps(INSPIRE["hits"]["hits"][0]))
    hit["metadata"]["urls"] = [{"value": "https://academicjobsonline.org/ajo/jobs/33651"}]
    hit["metadata"]["arxiv_categories"] = ["hep-th"]
    page = {"hits": {"hits": [hit]}}
    doc = jobs.update_jobs(cfg, store, store, _http(inspire=lambda r: httpx.Response(200, json=page)),
                           today="2026-12-11", score=False)
    ids = {j["id"] for j in doc["jobs"]}
    assert hit["metadata"]["control_number"] and str(hit["metadata"]["control_number"]) in ids
    assert "ajo:33651" not in ids  # listed on INSPIRE too
    assert {"ajo:33657", "ajo:31056"} <= ids  # hep-th, and unknown field
    assert "ajo:33650" not in ids and "ajo:28229" not in ids  # cond-mat; deadline passed
    assert doc["open_by_source"] == {"inspire": 1, "ajo": 12}
    assert doc["settings"]["sources"] == ["inspire", "ajo"]
    kept = next(j for j in doc["jobs"] if j["source"] == "inspire")
    assert kept["also"] == [{"id": "ajo:33651", "source": "ajo", "url": "https://academicjobsonline.org/ajo/jobs/33651"}]


def test_update_jobs_marks_likely_copies_without_dropping_them(cfg):
    store = Store(cfg.data_dir)
    store.write("settings.json", {"jobs": {}})
    hit = json.loads(json.dumps(INSPIRE["hits"]["hits"][0]))
    md = hit["metadata"]
    md.update(position="PhD student – multi-messenger cosmology", institutions=[{"value": "U. Zurich (main)"}],
              urls=[], description="", deadline_date="2027-01-11")
    page = {"hits": {"hits": [hit]}}
    doc = jobs.update_jobs(cfg, store, store, _http(inspire=lambda r: httpx.Response(200, json=page)),
                           today="2026-12-11", score=False)
    copy = next(j for j in doc["jobs"] if j["id"] == "ajo:33639")
    assert copy["duplicate_of"] == str(md["control_number"])  # kept, so the dashboard can undo it
    assert not any("duplicate_of" in j for j in doc["jobs"] if j["id"] != "ajo:33639")


def test_update_jobs_one_source_only(cfg):
    store = Store(cfg.data_dir)
    store.write("settings.json", {"jobs": {"sources": ["inspire"]}})
    seen = []
    doc = jobs.update_jobs(cfg, store, store, _http(seen=seen), today="2026-12-11", score=False)
    assert all(j["source"] == "inspire" for j in doc["jobs"])
    assert not any("academicjobsonline" in u for u in seen)


def test_update_jobs_keeps_previous_postings_of_a_failed_source(cfg):
    store = Store(cfg.data_dir)
    store.write("settings.json", {"jobs": {}})
    old_ajo = {**_by_id()["ajo:33657"], "first_seen": "2026-12-01"}
    store.write("jobs.json", {"jobs": [{"id": "1", "source": "inspire"}, old_ajo],
                              "first_seen": {"ajo:33657": "2026-12-01"}})
    doc = jobs.update_jobs(cfg, store, store, _http(ajo=lambda r: httpx.Response(403)), today="2026-12-11",
                           score=False)
    ajo = [j for j in doc["jobs"] if j["source"] == "ajo"]
    assert [j["id"] for j in ajo] == ["ajo:33657"] and ajo[0]["first_seen"] == "2026-12-01"
    assert "1" not in {j["id"] for j in doc["jobs"]}  # INSPIRE succeeded, so its fresh list replaces the old one
