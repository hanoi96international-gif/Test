"""Collect prices from Google Hotels through SerpApi (https://serpapi.com/google-hotels-api).

Each run makes one search per area, arrival day and segment: 3 x 8 x 4 = 96 searches.
The response format below follows SerpApi's documentation; it has not yet been checked against a
real response (no key yet). Run `python -m fairstay sammeln --probe` once a key exists and adjust
`unterkunft_aus` and `preise_aus` to what comes back.
"""

from __future__ import annotations

import hashlib
import json
import re
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta
from typing import Callable

from .modell import Angebot, Unterkunft

URL = "https://serpapi.com/search.json"
GEGENDEN = {"canggu": "Canggu, Bali", "uluwatu": "Uluwatu, Bali", "ubud": "Ubud, Bali"}
ANREISE_TAGE = (0, 1, 2, 3, 5, 7, 10, 14)
NAECHTE = 3
# Price bands are wider than the segments so that cheap offers of a better segment are found too.
# rating: 8 = 4.0+ on Google's scale of 5.
SUCHEN = {
    "einfach": {"max_price": 60, "rating": 8},
    "komfort": {"min_price": 40, "max_price": 150, "rating": 8},
    "villa": {"vacation_rentals": "true", "min_price": 60, "max_price": 350, "rating": 8},
    "luxus": {"vacation_rentals": "true", "min_price": 250, "rating": 9},
}
PENSION_WOERTER = ("homestay", "guest house", "guesthouse", "losmen", "hostel", "bungalow")

Abruf = Callable[[dict], dict]


def such_parameter(gegend: str, anreise: date, naechte: int, segment: str, schluessel: str) -> dict:
    p = {
        "engine": "google_hotels",
        "q": GEGENDEN[gegend],
        "check_in_date": anreise.isoformat(),
        "check_out_date": (anreise + timedelta(days=naechte)).isoformat(),
        "adults": 2,
        "currency": "EUR",
        "hl": "en",
        "gl": "de",
        "api_key": schluessel,
    }
    p.update(SUCHEN[segment])
    return p


def http_abruf(params: dict) -> dict:
    url = URL + "?" + urllib.parse.urlencode(params)
    with urllib.request.urlopen(url, timeout=60) as antwort:
        return json.load(antwort)


def _id(name: str, lat: float | None, lon: float | None) -> str:
    schluessel = f"{name.strip().lower()}|{round(lat or 0, 3)}|{round(lon or 0, 3)}"
    return hashlib.sha1(schluessel.encode()).hexdigest()[:12]


def unterkunft_aus(prop: dict, gegend: str, segment_suche: str) -> Unterkunft | None:
    name = (prop.get("name") or "").strip()
    if not name:
        return None
    gps = prop.get("gps_coordinates") or {}
    lat, lon = gps.get("latitude"), gps.get("longitude")
    info = " ".join(prop.get("essential_info") or []).lower()
    ausstattung = " ".join(prop.get("amenities") or []).lower()
    typ = (prop.get("type") or "").lower()
    klasse = prop.get("extracted_hotel_class") or 0

    if typ == "vacation rental" or "villa" in info:
        art = "villa"
    elif any(w in name.lower() for w in PENSION_WOERTER) or (klasse and klasse <= 2):
        art = "pension"
    else:
        art = "hotel"
    if "private pool" in ausstattung or (art == "villa" and "pool" in ausstattung):
        pool = "eigener"
    elif "pool" in ausstattung:
        pool = "gemeinsam"
    else:
        pool = "keiner"
    zimmer = re.search(r"(\d+)\s+bedroom", info)
    note = prop.get("overall_rating")
    return Unterkunft(
        id=_id(name, lat, lon),
        name=name,
        gegend=gegend,
        art=art,
        schlafzimmer=int(zimmer.group(1)) if zimmer else 1,
        pool=pool,
        bewertung=round(note * 2, 1) if isinstance(note, (int, float)) else None,
        anzahl_bewertungen=int(prop.get("reviews") or 0),
        fruehstueck="breakfast" in ausstattung,
        personal=any(w in ausstattung for w in ("butler", "chef")),
        # provisional: 5-star hotels and villas from the luxury search; confirm by hand
        luxus=klasse >= 5 or segment_suche == "luxus",
        lat=lat,
        lon=lon,
        quelle=prop.get("property_token") or "",
    )


def preise_aus(prop: dict, naechte: int) -> tuple[dict[str, float], dict[str, str]]:
    """Final price per night per platform; falls back to Google's lowest price."""
    preise: dict[str, float] = {}
    links: dict[str, str] = {}
    for eintrag in prop.get("prices") or []:
        quelle = eintrag.get("source")
        wert = (eintrag.get("rate_per_night") or {}).get("extracted_lowest")
        if quelle and isinstance(wert, (int, float)) and wert > 0:
            preise[quelle] = float(wert)
            if eintrag.get("link"):
                links[quelle] = eintrag["link"]
    if not preise:
        gesamt = (prop.get("total_rate") or {}).get("extracted_lowest")
        nacht = (prop.get("rate_per_night") or {}).get("extracted_lowest")
        if isinstance(gesamt, (int, float)) and gesamt > 0:
            preise["Google"] = float(gesamt) / naechte
        elif isinstance(nacht, (int, float)) and nacht > 0:
            preise["Google"] = float(nacht)
        if prop.get("link") and preise:
            links["Google"] = prop["link"]
    return preise, links


def sammeln(schluessel: str, speicher, jetzt: datetime | None = None, gegenden: list[str] | None = None,
            abruf: Abruf = http_abruf, protokoll: Callable[[str], None] = print) -> int:
    """One collection run; returns the number of stored offers."""
    jetzt = jetzt or datetime.now()
    gezaehlt = 0
    for gegend in gegenden or list(GEGENDEN):
        for tage in ANREISE_TAGE:
            anreise = jetzt.date() + timedelta(days=tage)
            for segment in SUCHEN:
                try:
                    antwort = abruf(such_parameter(gegend, anreise, NAECHTE, segment, schluessel))
                except Exception as fehler:  # one failed search must not stop the run
                    protokoll(f"{gegend} {anreise} {segment}: {type(fehler).__name__}")
                    continue
                for prop in antwort.get("properties") or []:
                    u = unterkunft_aus(prop, gegend, segment)
                    if u is None:
                        continue
                    preise, links = preise_aus(prop, NAECHTE)
                    if not preise:
                        continue
                    speicher.unterkunft(u)
                    speicher.angebot(Angebot(u.id, anreise, NAECHTE, preise, jetzt, links=links))
                    gezaehlt += 1
            speicher.commit()
    return gezaehlt
