import logging
import smtplib

import pytest

from arxiv_radar import reminders
from arxiv_radar.reminders import Mail, due, remind
from arxiv_radar.store import Store

MAIL = Mail("smtp.example.org", 465, "me@example.org", "secret", "you@example.org")


def job(i, deadline, **kw):
    return {"id": i, "position": f"Position {i}", "institutions": ["Uni"], "url": f"https://x/{i}",
            "deadline_date": deadline, **kw}


def fb(*js, **kw):
    return {"starred": {j["id"]: j for j in js}, "dismissed": {}, "duplicates": {}, "distinct": {}, **kw}


@pytest.fixture
def smtp(monkeypatch):
    class Fake:
        sent, fail = [], None

        def __init__(self, host, port, timeout=None): ...
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def login(self, u, p): ...

        def send_message(self, m):
            if Fake.fail:
                raise Fake.fail
            Fake.sent.append(m)
    Fake.sent = []
    monkeypatch.setattr(smtplib, "SMTP_SSL", Fake)
    return Fake


@pytest.mark.parametrize("today,mark", [("2026-12-31", None), ("2027-01-01", 14), ("2027-01-08", 7), ("2027-01-10", 7),
                                        ("2027-01-12", 3), ("2027-01-14", 1), ("2027-01-15", 1), ("2027-01-16", None)])
def test_marks(today, mark):
    got = due(fb(job("1", "2027-01-15")), {}, {}, today)
    assert [d["mark"] for d in got] == ([mark] if mark else [])


def test_missing_or_bad_deadline_and_submitted_are_skipped():
    f = fb(job("1", None), job("2", "soon"), job("3", "2027-01-15", status="applied"),
           job("4", "2027-01-15", status="to_apply"), job("5", "2027-01-15"))
    assert [d["ids"] for d in due(f, {}, {}, "2027-01-14")] == [["4"], ["5"]]


def test_live_deadline_wins_and_a_changed_one_reminds_again():
    f, sent = fb(job("1", "2027-01-15")), {"1": {"deadline": "2027-01-15", "mark": 1}}
    assert not due(f, {}, sent, "2027-01-14")
    got = due(f, {"jobs": [job("1", "2027-01-17")]}, sent, "2027-01-14")
    assert got[0]["days"] == 3


def test_copies_are_listed_once():
    a, b, c = job("1", "2027-01-15"), job("ajo:2", "2027-01-15"), job("ajo:3", "2027-01-15")
    live = {"jobs": [{**a, "also": [{"id": "ajo:3"}]}, {**b, "duplicate_of": "1"}]}
    assert [d["ids"] for d in due(fb(b, a, c), live, {}, "2027-01-14")] == [["1", "ajo:2", "ajo:3"]]
    assert len(due(fb(b, a, distinct={"ajo:2": "x"}), live, {}, "2027-01-14")) == 2
    assert not due(fb({**b, "status": "applied"}, a), live, {}, "2027-01-14")
    loop = fb(a, b, duplicates={"1": "ajo:2", "ajo:2": "1"})
    assert due(loop, live, {}, "2027-01-14")


def test_sends_once_catches_up_and_prunes(cfg, smtp, caplog, capsys):
    caplog.set_level(logging.DEBUG)
    store = Store(cfg.data_dir)
    store.write("jobs_feedback.json", fb(job("1", "2027-01-15")))
    store.write("reminders.json", {"sent": {"gone": {"deadline": "2026-01-01", "mark": 1}}})
    assert remind(cfg, store, MAIL, "2027-01-06") == 1  # the 14-day run was missed
    assert remind(cfg, store, MAIL, "2027-01-06") == 0
    assert remind(cfg, store, MAIL, "2027-01-08") == 1
    assert store.read("reminders.json") == {"sent": {"1": {"deadline": "2027-01-15", "mark": 7}}}
    assert len(smtp.sent) == 2 and smtp.sent[0]["To"] == "you@example.org"
    assert "Position 1" in smtp.sent[0].get_content() and "in 9 days" in smtp.sent[0]["Subject"]
    out = caplog.text + "".join(capsys.readouterr())
    assert "example.org" not in out and "Position" not in out


def test_failed_send_leaves_state_and_hides_address(cfg, smtp):
    store = Store(cfg.data_dir)
    store.write("jobs_feedback.json", fb(job("1", "2027-01-15")))
    smtp.fail = smtplib.SMTPRecipientsRefused({"you@example.org": (550, b"no")})
    with pytest.raises(SystemExit) as e:
        remind(cfg, store, MAIL, "2027-01-14")
    assert "example.org" not in str(e.value) and not store.path("reminders.json").exists()


def test_dry_run_test_mail_and_missing_secrets(cfg, smtp, capsys):
    store = Store(cfg.data_dir)
    store.write("jobs_feedback.json", fb(job("1", "2027-01-15")))
    assert remind(cfg, store, None, "2027-01-14", dry_run=True) == 1
    assert "Position 1" in capsys.readouterr().out
    assert remind(cfg, store, None, "2027-01-14") == 0
    remind(cfg, store, MAIL, "2027-01-14", test=True)
    assert len(smtp.sent) == 1 and not store.path("reminders.json").exists()


def test_mail_from_env():
    assert Mail.from_env({"SMTP_USER": "", "SMTP_PASSWORD": ""}) is None
    m = Mail.from_env({"SMTP_USER": "a@b.c", "SMTP_PASSWORD": "ab cd", "SMTP_HOST": "", "SMTP_PORT": "", "REMINDER_TO": ""})
    assert (m.host, m.port, m.password, m.to) == ("smtp.gmail.com", 465, "abcd", "a@b.c")


def test_dashboard_url():
    assert reminders.dashboard_url("Me/Test") == "https://me.github.io/Test/#jobs"
    assert reminders.dashboard_url("me/me.github.io") == "https://me.github.io/#jobs"
