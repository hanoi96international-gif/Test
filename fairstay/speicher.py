"""Price history in SQLite: every collected offer is kept, the history is the actual asset."""

from __future__ import annotations

import json
import sqlite3
import statistics
from dataclasses import asdict
from datetime import date, datetime, timedelta

from .modell import HISTORIE_TAGE, Angebot, Unterkunft

SCHEMA = """
CREATE TABLE IF NOT EXISTS unterkunft (id TEXT PRIMARY KEY, daten TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS angebot (
    unterkunft_id TEXT NOT NULL,
    abgefragt TEXT NOT NULL,
    anreise TEXT NOT NULL,
    naechte INTEGER NOT NULL,
    preise TEXT NOT NULL,
    links TEXT NOT NULL DEFAULT '{}',
    stornierbar INTEGER,
    PRIMARY KEY (unterkunft_id, abgefragt, anreise, naechte)
);
CREATE INDEX IF NOT EXISTS angebot_zeit ON angebot (abgefragt);
"""


class Speicher:
    def __init__(self, pfad: str):
        self.db = sqlite3.connect(pfad)
        self.db.executescript(SCHEMA)

    def close(self) -> None:
        self.db.close()

    def unterkunft(self, u: Unterkunft) -> None:
        """Insert or update; flags set once (scout check, luxury level) are never lost by a later update."""
        alt = self.db.execute("SELECT daten FROM unterkunft WHERE id = ?", (u.id,)).fetchone()
        daten = asdict(u)
        if alt:
            frueher = json.loads(alt[0])
            for merkmal in ("geprueft", "luxus"):
                daten[merkmal] = daten[merkmal] or bool(frueher.get(merkmal))
        self.db.execute("INSERT OR REPLACE INTO unterkunft VALUES (?, ?)", (u.id, json.dumps(daten)))

    def angebot(self, a: Angebot) -> None:
        self.db.execute(
            "INSERT OR REPLACE INTO angebot VALUES (?, ?, ?, ?, ?, ?, ?)",
            (a.unterkunft_id, a.abgefragt.isoformat(timespec="minutes"), a.anreise.isoformat(), a.naechte,
             json.dumps(a.preise), json.dumps(a.links), None if a.stornierbar is None else int(a.stornierbar)))

    def commit(self) -> None:
        self.db.commit()

    def unterkuenfte(self) -> dict[str, Unterkunft]:
        return {i: Unterkunft(**json.loads(d)) for i, d in self.db.execute("SELECT id, daten FROM unterkunft")}

    def letzter_lauf(self) -> datetime | None:
        row = self.db.execute("SELECT MAX(abgefragt) FROM angebot").fetchone()
        return datetime.fromisoformat(row[0]) if row and row[0] else None

    def angebote(self, abgefragt_ab: datetime) -> list[Angebot]:
        rows = self.db.execute(
            "SELECT unterkunft_id, abgefragt, anreise, naechte, preise, links, stornierbar FROM angebot "
            "WHERE abgefragt >= ?", (abgefragt_ab.isoformat(timespec="minutes"),))
        return [Angebot(uid, date.fromisoformat(an), n, json.loads(p), datetime.fromisoformat(ab),
                        None if s is None else bool(s), json.loads(l))
                for uid, ab, an, n, p, l, s in rows]

    def historie(self, bis: datetime, tage: int = HISTORIE_TAGE) -> dict[tuple[str, int], list[float]]:
        """Best nightly price of every observation in the window before `bis` (exclusive)."""
        von = (bis - timedelta(days=tage)).isoformat(timespec="minutes")
        rows = self.db.execute(
            "SELECT unterkunft_id, naechte, preise FROM angebot WHERE abgefragt >= ? AND abgefragt < ? "
            "ORDER BY abgefragt, anreise", (von, bis.isoformat(timespec="minutes")))
        verlauf: dict[tuple[str, int], list[float]] = {}
        for uid, n, preise in rows:
            werte = json.loads(preise).values()
            if werte:
                verlauf.setdefault((uid, n), []).append(min(werte))
        return verlauf

    def tagesverlauf(self, bis: datetime, tage: int = HISTORIE_TAGE) -> dict[tuple[str, int], list[tuple[str, float]]]:
        """Median best nightly price per collection day, for the small price chart."""
        von = (bis - timedelta(days=tage)).isoformat(timespec="minutes")
        rows = self.db.execute(
            "SELECT unterkunft_id, naechte, substr(abgefragt, 1, 10), preise FROM angebot "
            "WHERE abgefragt >= ? AND abgefragt < ? ORDER BY abgefragt", (von, bis.isoformat(timespec="minutes")))
        tage_werte: dict[tuple[str, int], dict[str, list[float]]] = {}
        for uid, n, tag, preise in rows:
            werte = json.loads(preise).values()
            if werte:
                tage_werte.setdefault((uid, n), {}).setdefault(tag, []).append(min(werte))
        return {k: [(tag, statistics.median(w)) for tag, w in v.items()] for k, v in tage_werte.items()}
