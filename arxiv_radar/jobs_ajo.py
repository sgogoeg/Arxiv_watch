"""AcademicJobsOnline (academicjobsonline.org) postings, the second source of the Jobs tab.

AJO has no API, but it publishes RSS 1.0 feeds (the `<link rel="alternate">` of its listing pages) with structured
`ads:` fields: ID, university, department, country, deadline, end date, disciplines, and the full ad text. Each run
fetches the `--all` feed (every open ad, not just recent ones) of the AJO discipline groups that cover the user's arXiv
archives: one request of a few MB for physics. robots.txt asks for a 5 s crawl delay.

AJO disciplines are free text and often just "Physics", so arXiv archives are inferred from the title, department
and disciplines. An ad whose field can't be told gets no categories and is kept (`jobs.matches` lets unknown fields
through); the topic ranking sorts it. Ranks are inferred from the title, regions from the country code.
"""
from __future__ import annotations

import logging
import re
import xml.etree.ElementTree as ET
from email.utils import parsedate_to_datetime
from difflib import SequenceMatcher

from .citations import Http

log = logging.getLogger(__name__)

FEED = "https://academicjobsonline.org/ajo?joblist-{}-0-0-----rss--all"
RECORD = "https://academicjobsonline.org/ajo/jobs/{}"
NS = {"rss": "http://purl.org/rss/1.0/", "ads": "https://academicjobsonline.org/ajo/ads.rss",
      "dc": "http://purl.org/dc/elements/1.1/"}
CRAWL_DELAY = 5.0
DESC_KEEP = 4000

# AJO discipline groups (the number in /ajo?joblist-N-...): 1 = Physics (includes Astrophysics, HEP, Cosmology), 6 =
# Mathematics, 4 = Computer Science. Archives not listed here have no AJO feed.
PHYSICS_ARCHIVES = {"astro-ph", "cond-mat", "gr-qc", "hep-ex", "hep-lat", "hep-ph", "hep-th", "math-ph", "nlin",
                    "nucl-ex", "nucl-th", "physics", "quant-ph"}
GROUPS = {**{a: 1 for a in PHYSICS_ARCHIVES}, "math": 6, "cs": 4}
DEFAULT_GROUPS = [1]  # no field chosen: physics only (the whole site is ~6 MB and mostly unrelated)

_HEP = r"high.energy|particle|\bHET\b|\bHEP\b"
ARCHIVE_PATTERNS = {
    "astro-ph": r"astro|cosmolog|astronom|planetar|galax|stellar|exoplanet|pulsar|gravitational.wave|\bGW\b|"
                r"multi.messenger|\bLIGO\b|\bCIERA\b",
    "gr-qc": r"gravit|relativity|black.hole|cosmolog|\bLIGO\b|\bGW\b",
    "hep-th": _HEP + r"|string|quantum field|\bQFT\b|mathematical physics|amplitude|holograph",
    "hep-ph": _HEP + r"|phenomenolog|collider|neutrino|dark matter|astroparticle|flavou?r|lattice",
    "hep-ex": _HEP + r"|collider|\bLHC\b|neutrino|detector|accelerator",
    "hep-lat": r"lattice",
    "nucl-th": r"nuclear|hadron|\bQCD\b",
    "nucl-ex": r"nuclear|hadron",
    "math-ph": r"mathematical physics|string theory",
    "quant-ph": r"quantum (information|comput|optic|technolog|science|sensing|simulat|network|engineer|device|"
                r"algorithm|machine|control)|\bQIS\b|qubit",
    "cond-mat": r"condensed|quantum matter|material|soft matter|statistical physics|superconduct|spintronic|\bCMP\b|"
                r"\bCMT\b|\bQCMT\b",
    "physics": r"biophysic|optic|plasma|atomic|\bAMO\b|fluid|medical physics|physics education|geophysic|"
               r"chemical physics|computational physics|instrument",
}
ARCHIVE_RES = {a: re.compile(p, re.I) for a, p in ARCHIVE_PATTERNS.items()}
GENERIC_DEPT = re.compile(r"physics,? (and|&) astronomy|astronomy,? (and|&) physics", re.I)

RANK_PATTERNS = [
    ("UNDERGRADUATE", r"undergrad|summer (student|intern)|internship|\bintern\b|postbacc|\bREU\b"),
    ("MASTER", r"master'?s? (student|position|thesis|program|fellow)"),
    ("PHD", r"\bph\.? ?d\.? ?(student|position|candidate|fellow|scholar|program|project|in\b)|predoctoral|"
            r"\bdoctoral (student|candidate|position|fellow|researcher)|graduate (student|research|admission)|"
            r"doktorand"),
    ("POSTDOC", r"post.?doc|research associate|research fellow|\bPDRA\b|research assistant(?! prof)"),
    ("JUNIOR", r"assistant (or |and |/ ?)?(associate )?prof|lecturer|faculty|tenure.track|junior (group|research|faculty|prof)|group leader|"
               r"\bW[12]\b|open.rank|early.career"),
    ("SENIOR", r"associate prof|full prof|(?<!assistant )(?<!associate )\bprofessor|\bchair\b|\bW3\b|"
               r"senior (lecturer|scientist|researcher)|open.rank"),
    ("STAFF", r"scientist|engineer|\bstaff\b|specialist|coordinat|manager|technician|programmer|developer|officer|"
              r"director|administrat"),
    ("VISITOR", r"visiting|visitor|sabbatical"),
]
RANK_RES = [(r, re.compile(p, re.I)) for r, p in RANK_PATTERNS]

# ISO 3166 alpha-2 country -> INSPIRE region names (jobs.REGIONS).
_REGION_CODES = {
    "Africa": "AO BF BI BJ BW CD CF CG CI CM CV DJ DZ EG ER ET GA GH GM GN GQ GW KE KM LR LS LY MA MG ML MR MU MW MZ "
              "NA NE NG RW SC SD SL SN SO SS ST SZ TD TG TN TZ UG ZA ZM ZW",
    "Asia": "AF AM AZ BD BN BT CN GE HK ID IN JP KG KH KP KR KZ LA LK MM MN MO MV MY NP PH PK SG TH TJ TL TM TW UZ VN",
    "Australasia": "AU FJ NC NZ PF PG SB TO VU WS",
    "Europe": "AD AL AT AX BA BE BG BY CH CY CZ DE DK EE ES FI FO FR GB GG GI GR HR HU IE IM IS IT JE LI LT LU LV MC "
              "MD ME MK MT NL NO PL PT RO RS RU SE SI SK SM TR UA VA XK",
    "Middle East": "AE BH IL IQ IR JO KW LB OM PS QA SA SY TR YE",
    "North America": "BB BS BZ CA CR CU DO GT HN HT JM MX NI PA PR SV TT US",
    "South America": "AR BO BR CL CO EC GY PE PY SR UY VE",
}
COUNTRY_REGIONS: dict[str, list[str]] = {}
for _region, _codes in _REGION_CODES.items():
    for _c in _codes.split():
        COUNTRY_REGIONS.setdefault(_c, []).append(_region)


def groups_for(categories: list[str]) -> list[int]:
    """AJO discipline groups to fetch for the user's arXiv categories ("astro-ph.CO" -> its archive)."""
    if not categories:
        return DEFAULT_GROUPS
    return sorted({GROUPS[a] for a in (c.split(".")[0] for c in categories) if a in GROUPS})


def fix_mojibake(s: str) -> str:
    """Some ads are UTF-8 read as Latin-1 ("HawaiÊ»i"); decode those runs back ("Hawaiʻi")."""
    def fix(m: re.Match) -> str:
        try:
            return m.group().encode("latin-1").decode("utf-8")
        except UnicodeError:
            return m.group()
    return re.sub(r"[\xc2-\xf4][\x80-\xbf]{1,3}", fix, s)


def _date(s: str) -> str | None:
    """'Wed, 20 Jan 2027 23:59:59 EST' -> '2027-01-20' (the date where AJO states it)."""
    try:
        return parsedate_to_datetime(s).date().isoformat() if s else None
    except (TypeError, ValueError):
        return None


def infer_archives(text: str) -> list[str]:
    return [a for a, rx in ARCHIVE_RES.items() if rx.search(text)]


def infer_ranks(text: str) -> list[str]:
    """[] when the title doesn't say: unknown, which `jobs.matches` lets through (not INSPIRE's "OTHER")."""
    return [r for r, rx in RANK_RES if rx.search(text)]


def parse_item(item: ET.Element, group: int) -> dict | None:
    from .jobs import html_to_text

    def g(tag: str) -> str:  # AJO writes dashes as " -- "
        return fix_mojibake((item.findtext(tag, "", NS) or "").strip()).replace(" -- ", " – ")

    ad_id = g("ads:ID")
    if not ad_id.isdigit():
        return None
    title, dept, disciplines, tag = g("rss:title"), g("ads:Dept"), g("ads:Disciplines"), g("ads:Tag")
    field_text = f"{title}\n{dept}\n" + "\n".join(d.strip() for d in disciplines.split(";"))
    field_text = GENERIC_DEPT.sub(" ", field_text)  # "Physics and Astronomy" departments say nothing about the field
    if group == 1:
        cats = infer_archives(field_text)
    else:
        cats = [a for a, n in GROUPS.items() if n == group and a not in PHYSICS_ARCHIVES]
    apply = re.sub(r"\?rss$", "", g("ads:Apply"))
    return {
        "id": f"ajo:{ad_id}",
        "source": "ajo",
        "url": RECORD.format(ad_id),
        "position": title,
        "institutions": [g("ads:Univ")] if g("ads:Univ") else [],
        "department": dept,
        "location": ", ".join(x for x in (g("ads:City"), g("ads:Country")) if x),
        "ranks": infer_ranks(f"{title} {tag}"),
        "regions": COUNTRY_REGIONS.get(g("ads:Country").upper(), []),
        "arxiv_categories": cats,
        "disciplines": [d.strip() for d in disciplines.split(";") if d.strip()],
        "deadline_date": _date(g("ads:Deadline")),
        "end_date": _date(g("ads:EndDate")),
        "status": "open",
        "description": html_to_text(g("rss:description"))[:DESC_KEEP],
        "contact": [],
        "apply_urls": [apply] if apply else [],
        "letter_urls": [],
        "created": _date(g("ads:PostDate")),
    }


def parse_feed(xml: bytes | str, group: int) -> list[dict]:
    root = ET.fromstring(xml)
    return [j for j in (parse_item(i, group) for i in root.findall("rss:item", NS)) if j]


def fetch_open(categories: list[str], http: Http | None = None, today: str | None = None) -> list[dict] | None:
    """Every open ad in the AJO groups covering `categories`, deduplicated by ID. None when AJO could not be read."""
    http = http or Http(min_interval=CRAWL_DELAY)
    out: dict[str, dict] = {}
    for group in groups_for(categories):
        r = http.get(FEED.format(group))
        if r is None:
            log.warning("AcademicJobsOnline feed %d failed; keeping the previous AJO jobs", group)
            return None
        try:
            parsed = parse_feed(r.content, group)
        except ET.ParseError as e:
            log.warning("AcademicJobsOnline feed %d is not valid XML (%s); keeping the previous AJO jobs", group, e)
            return None
        for j in parsed:
            if j["id"] in out:  # also listed under another group: union the fields
                prev = out[j["id"]]["arxiv_categories"]
                out[j["id"]]["arxiv_categories"] = prev + [c for c in j["arxiv_categories"] if c not in prev]
            else:
                out[j["id"]] = j
    return [j for j in out.values() if not (today and j.get("end_date") and j["end_date"] < today)]


def referenced_ids(jobs: list[dict]) -> dict[str, str]:
    """{"ajo:<n>": job id} for AJO ads that other postings (INSPIRE) link to: the same ad listed twice."""
    rx = re.compile(r"academicjobsonline\.org/ajo/(?:jobs/|[^\s\"'<>]*?/)(\d{4,6})\b")
    out: dict[str, str] = {}
    for j in jobs:
        for s in [j.get("url", ""), *j.get("apply_urls", []), *j.get("letter_urls", []), j.get("description", "")]:
            for n in rx.findall(s or ""):
                out.setdefault(f"ajo:{n}", j["id"])
    return out


# ------------------------------------------------------------------ likely duplicates without a link
# Words that don't tell institutions or positions apart. INSPIRE abbreviates ("U. Chicago (main)", "Natl. Lab.").
_INST_STOP = {"university", "universit", "universitat", "universidad", "universita", "institute", "institut", "inst",
              "department", "dept", "physics", "school", "college", "national", "natl", "science", "sciences",
              "technology", "research", "center", "centre", "main", "laboratory", "group", "faculty", "state",
              "theoretical", "theory", "studies", "advanced", "with", "from"}
_TITLE_STOP = {"postdoctoral", "postdoc", "doctoral", "research", "researcher", "researchers", "associate", "associates",
               "assistant", "fellow", "fellows", "fellowship", "fellowships", "position", "positions", "scholar",
               "scholars", "scientist", "professor", "faculty", "opening", "openings", "vacancy", "several",
               "multiple", "the", "and", "for", "phd", "student", "students", "call", "open", "rank", "level",
               "application", "applications", "job", "jobs", "years", "year", "two", "three"}
TITLE_SIMILARITY = 0.85


def _words(s: str) -> set[str]:
    return set(re.findall(r"[a-z]{3,}", s.lower()))


def _norm_title(s: str) -> str:
    s = re.sub(r"post[\s-]+doc", "postdoc", s.lower())
    return " ".join(re.findall(r"[a-z0-9]+", s))


def same_job(a: dict, b: dict) -> bool:
    """Two postings that are likely the same job: the institutions share a distinctive word and the titles nearly
    match. A title that only names the rank ("Postdoctoral Research Associate") also needs the same deadline."""
    inst = lambda j: {w for w in _words(" ".join(j.get("institutions") or [])) if len(w) >= 4} - _INST_STOP  # noqa: E731
    if not inst(a) & inst(b):
        return False
    ta, tb = _norm_title(a.get("position") or ""), _norm_title(b.get("position") or "")
    if not ta or SequenceMatcher(None, ta, tb).ratio() < TITLE_SIMILARITY:
        return False
    specific = bool(_words(ta) - _TITLE_STOP)
    return specific or bool(a.get("deadline_date") and a.get("deadline_date") == b.get("deadline_date"))


def likely_duplicates(ajo: list[dict], others: list[dict]) -> dict[str, str]:
    """{AJO id: id of the posting in `others` it most likely duplicates}, for ads no posting links to."""
    out: dict[str, str] = {}
    for a in ajo:
        best = max((o for o in others if same_job(a, o)), default=None,
                   key=lambda o: SequenceMatcher(None, _norm_title(a["position"]), _norm_title(o["position"])).ratio())
        if best is not None:
            out[a["id"]] = best["id"]
    return out
