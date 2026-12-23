"""Deadline reminders by email for the applications tracked on the Jobs tab (`python -m arxiv_radar remind`).

Tracked jobs are jobs_feedback.json `starred`. Those still "to apply" are mailed in one digest when their deadline is
14, 7, 3 and 1 days away. data/reminders.json remembers what was sent, so a skipped run catches up and a rerun does
not repeat. The repository and its Actions logs are public: addresses, job titles and SMTP replies are never logged.
"""
from __future__ import annotations

import logging
import os
import smtplib
from dataclasses import dataclass
from datetime import date, datetime, timezone
from email.message import EmailMessage

log = logging.getLogger(__name__)

MARKS = [1, 3, 7, 14]  # days before the deadline
TO_APPLY = "to_apply"  # also what a missing status means


@dataclass
class Mail:
    host: str
    port: int
    user: str
    password: str
    to: str

    @classmethod
    def from_env(cls, env=os.environ) -> Mail | None:
        """None when the secrets are not set (Actions passes unset secrets as empty strings)."""
        user, password = (env.get("SMTP_USER") or "").strip(), (env.get("SMTP_PASSWORD") or "").strip()
        if not user or not password:
            return None
        host = (env.get("SMTP_HOST") or "").strip() or "smtp.gmail.com"
        if host == "smtp.gmail.com":
            password = "".join(password.split())  # Google shows app passwords in groups of four
        return cls(host, int((env.get("SMTP_PORT") or "").strip() or 465), user, password,
                   (env.get("REMINDER_TO") or "").strip() or user)


def _days_left(deadline: str | None, today: str) -> int | None:
    try:
        return (date.fromisoformat(deadline or "") - date.fromisoformat(today)).days
    except ValueError:
        return None


def _groups(feedback: dict, live: dict[str, dict]) -> list[list[str]]:
    """Tracked ids, with copies of one posting together (the posting the dashboard keeps comes first)."""
    dup, distinct = feedback.get("duplicates", {}), feedback.get("distinct", {})
    linked = {a["id"]: j["id"] for j in live.values() for a in j.get("also") or []}

    def kept(i: str) -> str:
        seen = {i}
        while True:
            t = dup.get(i) or (None if i in distinct else live.get(i, {}).get("duplicate_of")) or linked.get(i)
            if not t or t not in live or t in seen:
                return i
            seen.add(t)
            i = t

    out: dict[str, list[str]] = {}
    for i in feedback.get("starred", {}):
        out.setdefault(kept(i), []).append(i)
    return [sorted(ids, key=lambda i: i != k) for k, ids in out.items()]


def due(feedback: dict, jobs_doc: dict, sent: dict, today: str) -> list[dict]:
    """Applications to remind about now, soonest first: {"ids", "job", "days", "mark"}."""
    tracked = feedback.get("starred", {})
    live = {j["id"]: j for j in jobs_doc.get("jobs", [])}
    out = []
    for ids in _groups(feedback, live):
        if any((tracked[i].get("status") or TO_APPLY) != TO_APPLY for i in ids):
            continue
        job = {**tracked[ids[0]], **live.get(ids[0], {})}  # the live posting may have a new deadline
        days = _days_left(job.get("deadline_date"), today)
        mark = next((m for m in MARKS if days is not None and 0 <= days <= m), None)
        if mark is None:
            continue
        if any(r and r["deadline"] == job["deadline_date"] and r["mark"] <= mark for r in map(sent.get, ids)):
            continue
        out.append({"ids": ids, "job": job, "days": days, "mark": mark})
    return sorted(out, key=lambda d: d["days"])


def _when(days: int) -> str:
    return {0: "today", 1: "tomorrow"}.get(days, f"in {days} days")


def dashboard_url(repo: str | None) -> str | None:
    if not repo or "/" not in repo:
        return None
    owner, name = repo.split("/", 1)
    root = f"https://{owner.lower()}.github.io/"
    return root + ("" if name.lower() == f"{owner.lower()}.github.io" else f"{name}/") + "#jobs"


def digest(items: list[dict], url: str | None) -> tuple[str, str]:
    """(subject, plain-text body)."""
    n = len(items)
    subject = f"Application deadline {_when(items[0]['days'])}" if n == 1 else \
        f"{n} application deadlines, the first {_when(items[0]['days'])}"
    parts = []
    for d in items:
        j = d["job"]
        lines = [j.get("position") or "Untitled position", "; ".join(j.get("institutions") or []),
                 f"Deadline {_when(d['days'])}: {j['deadline_date']}", f"Posting: {j['url']}" if j.get("url") else ""]
        lines += [f"Apply: {u}" for u in (j.get("apply_urls") or [])[:1]]
        lines += [f"Reference letters: {u}" for u in (j.get("letter_urls") or [])[:1]]
        parts.append("\n".join(" ".join(x.split()) for x in lines if x))
    foot = "Check each deadline on the posting itself. Reminders stop once an application is marked Applied and synced."
    return subject, "\n\n".join([*parts, "--\n" + foot + (f"\n{url}" if url else "")]) + "\n"


def send(mail: Mail, subject: str, body: str) -> None:
    msg = EmailMessage()
    msg["Subject"], msg["From"], msg["To"] = f"[arXiv Radar] {subject}", mail.user, mail.to
    msg.set_content(body)
    try:
        with (smtplib.SMTP_SSL if mail.port == 465 else smtplib.SMTP)(mail.host, mail.port, timeout=30) as s:
            if mail.port != 465:
                s.starttls()
            s.login(mail.user, mail.password)
            s.send_message(msg)
    except (smtplib.SMTPException, OSError) as e:
        # Servers echo addresses in their replies, so only the kind of error and its code are shown.
        code = getattr(e, "smtp_code", None)
        hint = " Check SMTP_USER and SMTP_PASSWORD." if isinstance(e, smtplib.SMTPAuthenticationError) else ""
        raise SystemExit(f"email not sent: {type(e).__name__}{f' {code}' if code else ''}.{hint}") from None


def remind(cfg, store, mail: Mail | None, today: str | None = None, dry_run: bool = False, test: bool = False) -> int:
    """Send what is due and record it. Returns the number of applications in the digest."""
    today = today or datetime.now(timezone.utc).date().isoformat()
    if not mail and not dry_run:
        print("::notice::Deadline reminders are off: add the SMTP_USER and SMTP_PASSWORD repository secrets.")
        return 0
    url = dashboard_url(cfg.repo)
    if test:
        subject, body = "Test reminder", f"Deadline reminders are set up.\n{url or ''}\n"
        if dry_run:
            print(f"{subject}\n\n{body}")
        else:
            send(mail, subject, body)
            log.info("test email sent")
        return 0
    feedback = store.read("jobs_feedback.json")
    before = store.read("reminders.json").get("sent", {})
    items = due(feedback, store.read("jobs.json"), before, today)
    if items:
        subject, body = digest(items, url)
        if dry_run:
            print(f"{subject}\n\n{body}")
        else:
            send(mail, subject, body)
    log.info("reminders: %d of %d tracked applications due", len(items), len(feedback.get("starred", {})))
    if dry_run:
        return len(items)
    sent = {k: v for k, v in before.items() if k in feedback.get("starred", {})}
    for d in items:
        for i in d["ids"]:
            sent[i] = {"deadline": d["job"]["deadline_date"], "mark": d["mark"]}
    if sent != before:
        store.write("reminders.json", {"sent": sent})
    return len(items)
