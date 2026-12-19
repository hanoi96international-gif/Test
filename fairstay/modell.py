"""Fair price (stage 1: comparable group) and deal rating.

The rules follow the concept document: an offer is a top deal only if it is clearly below the fair price
of similar accommodations AND clearly below the usual price of the same accommodation.
"""

from __future__ import annotations

import math
import statistics
from dataclasses import dataclass, field
from datetime import date, datetime

SEGMENTE = ("einfach", "komfort", "villa", "luxus")
SEGMENT_NAMEN = {"einfach": "Einfach", "komfort": "Komfort", "villa": "Villa", "luxus": "Luxus"}


@dataclass(frozen=True)
class Schwelle:
    marktabschlag: float  # minimum share below the fair price
    euro_pro_nacht: float  # and at least this many euros per night below it
    bewertung: float  # minimum guest rating (0-10) for a top deal


# Start values from the concept; recalibrate after 8 weeks so that about 5 % of offers per segment are top deals.
SCHWELLEN = {
    "einfach": Schwelle(0.25, 5, 8.0),
    "komfort": Schwelle(0.20, 10, 8.3),
    "villa": Schwelle(0.20, 20, 8.5),
    "luxus": Schwelle(0.15, 60, 9.0),
}
EIGENABSCHLAG_TOP = 0.15  # top deal also needs this share below the own usual price
FAIR_BAND = 0.05  # within +-5 % of the fair price counts as fair
MIN_VERGLEICHE = 8
MAX_VERGLEICHE = 20
MIN_BEWERTUNGEN = 10  # ratings count from this many reviews on (or after a scout visit)
MIN_HISTORIE = 5  # observations needed for an own usual price
HISTORIE_TAGE = 56
KORREKTUR_GRENZE = 0.25  # corrections move the group median by at most 25 %

STUFEN = {
    "top": "Top-Deal",
    "sehr_gut": "Sehr guter Preis",
    "gut": "Guter Preis",
    "fair": "Fairer Preis",
    "teuer": "Teuer",
    "keine": "Keine Bewertung",
}

# Areas that may serve as comparables for each other.
NACHBARN = {
    "canggu": {"pererenan", "seminyak"},
    "pererenan": {"canggu"},
    "seminyak": {"canggu"},
    "uluwatu": {"bingin"},
    "bingin": {"uluwatu"},
    "ubud": set(),
}
GEGEND_NAMEN = {
    "canggu": "Canggu",
    "pererenan": "Pererenan",
    "seminyak": "Seminyak",
    "uluwatu": "Uluwatu",
    "bingin": "Bingin",
    "ubud": "Ubud",
}


@dataclass
class Unterkunft:
    id: str
    name: str
    gegend: str
    art: str  # "pension" (homestay, guesthouse), "hotel" or "villa"
    schlafzimmer: int = 1
    pool: str = "keiner"  # "eigener", "gemeinsam" or "keiner"
    strand_minuten: float | None = None  # walking minutes to the beach
    bewertung: float | None = None  # guest rating 0-10
    anzahl_bewertungen: int = 0
    fruehstueck: bool = False
    personal: bool = False  # staff, chef or butler
    blick: bool = False  # sea, rice field or jungle view
    luxus: bool = False  # design or resort level
    geprueft: bool = False  # licence confirmed and visited by the scout
    lat: float | None = None
    lon: float | None = None
    quelle: str = ""  # token or id at the data source

    @property
    def segment(self) -> str:
        return segment_von(self)


def segment_von(u: Unterkunft) -> str:
    """The segment follows the equipment, never the price."""
    if u.luxus:
        return "luxus"
    if u.art == "villa" and u.pool == "eigener":
        return "villa"
    if u.art == "pension":
        return "einfach"
    return "komfort"


@dataclass
class Angebot:
    unterkunft_id: str
    anreise: date
    naechte: int
    preise: dict[str, float]  # platform -> final price per night incl. taxes and service, EUR
    abgefragt: datetime
    stornierbar: bool | None = None
    links: dict[str, str] = field(default_factory=dict)  # platform -> booking link

    @property
    def bester(self) -> tuple[str, float]:
        plattform = min(self.preise, key=self.preise.get)
        return plattform, self.preise[plattform]


@dataclass
class FairerPreis:
    wert: float
    basis: float  # median of the comparable group
    vergleiche: list[str]  # ids of the comparables
    korrekturen: list[tuple[str, float]]  # (reason, relative change)


@dataclass
class Bewertung:
    stufe: str
    plattform: str
    preis: float
    fair: FairerPreis | None
    normalpreis: float | None
    marktabschlag: float | None
    eigenabschlag: float | None
    hinweis: str = ""

    @property
    def stufe_name(self) -> str:
        return STUFEN[self.stufe]


def _distanz(u: Unterkunft, v: Unterkunft) -> float | None:
    """How different v is from u; None when v is not a valid comparable."""
    if u.id == v.id or u.segment != v.segment or u.pool != v.pool:
        return None
    if abs(u.schlafzimmer - v.schlafzimmer) > 1:
        return None
    if u.gegend != v.gegend and v.gegend not in NACHBARN.get(u.gegend, set()):
        return None
    d = 2.0 * abs(u.schlafzimmer - v.schlafzimmer)
    d += 0.0 if u.gegend == v.gegend else 1.0
    if u.bewertung is not None and v.bewertung is not None:
        d += abs(u.bewertung - v.bewertung) / 0.5
    if u.strand_minuten and v.strand_minuten:
        d += abs(math.log2(u.strand_minuten / v.strand_minuten))
    return d


def vergleichsgruppe(u: Unterkunft, kandidaten: list[tuple[Unterkunft, Angebot]],
                     stornierbar: bool | None = None) -> list[tuple[Unterkunft, float]]:
    """The most similar accommodations with a price for the same nights, nearest first."""
    treffer = []
    for v, a in kandidaten:
        if stornierbar is not None and a.stornierbar is not None and a.stornierbar != stornierbar:
            continue  # refundable and non-refundable offers are compared separately
        d = _distanz(u, v)
        if d is not None:
            treffer.append((d, v, a.bester[1]))
    treffer.sort(key=lambda t: t[0])
    return [(v, p) for _, v, p in treffer[:MAX_VERGLEICHE]]


def _anteil(werte: list[bool]) -> float:
    return sum(werte) / len(werte) if werte else 0.0


def fairer_preis(u: Unterkunft, gruppe: list[tuple[Unterkunft, float]]) -> FairerPreis | None:
    """Median of the comparable group, corrected for the remaining differences."""
    if len(gruppe) < MIN_VERGLEICHE:
        return None
    basis = statistics.median(p for _, p in gruppe)
    andere = [v for v, _ in gruppe]
    korrekturen: list[tuple[str, float]] = []

    sz = statistics.median(v.schlafzimmer for v in andere)
    if u.schlafzimmer != sz:
        diff = u.schlafzimmer - sz
        wort = "mehr" if diff > 0 else "weniger"
        korrekturen.append((f"{abs(diff):g} Schlafzimmer {wort} als die Vergleiche", 1.25 ** diff - 1))

    minuten = [v.strand_minuten for v in andere if v.strand_minuten]
    if u.strand_minuten and minuten:
        mitte = statistics.median(minuten)
        aenderung = max(-0.10, min(0.10, -0.05 * math.log2(u.strand_minuten / mitte)))
        if abs(aenderung) >= 0.005:
            wort = "näher am Strand" if aenderung > 0 else "weiter vom Strand"
            korrekturen.append((f"{wort} als die Vergleiche", aenderung))

    for merkmal, gewicht, mit, ohne in (("fruehstueck", 0.06, "Frühstück inklusive", "kein Frühstück"),
                                        ("personal", 0.10, "mit Personal", "kein Personal"),
                                        ("blick", 0.06, "besonderer Blick", "kein besonderer Blick")):
        eigen = getattr(u, merkmal)
        aenderung = gewicht * (eigen - _anteil([getattr(v, merkmal) for v in andere]))
        if abs(aenderung) >= 0.01:
            korrekturen.append((mit if eigen else ohne, aenderung))

    noten = [v.bewertung for v in andere if v.bewertung is not None]
    if u.bewertung is not None and noten:
        aenderung = max(-0.06, min(0.06, 0.03 * (u.bewertung - statistics.median(noten))))
        if abs(aenderung) >= 0.005:
            wort = "bessere" if aenderung > 0 else "schlechtere"
            korrekturen.append((f"{wort} Bewertung als die Vergleiche", aenderung))

    faktor = 1.0
    for _, aenderung in korrekturen:
        faktor *= 1 + aenderung
    faktor = max(1 - KORREKTUR_GRENZE, min(1 + KORREKTUR_GRENZE, faktor))
    return FairerPreis(basis * faktor, basis, [v.id for v in andere], korrekturen)


def normalpreis(historie: list[float]) -> float | None:
    """Usual price of the accommodation: median of its observed nightly prices."""
    if len(historie) < MIN_HISTORIE:
        return None
    return statistics.median(historie)


def qualitaet_ok(u: Unterkunft) -> bool:
    if u.geprueft:
        return True
    schwelle = SCHWELLEN[u.segment].bewertung
    return u.bewertung is not None and u.anzahl_bewertungen >= MIN_BEWERTUNGEN and u.bewertung >= schwelle


def bewerten(u: Unterkunft, angebot: Angebot, fair: FairerPreis | None, normal: float | None) -> Bewertung:
    plattform, preis = angebot.bester
    eigen = 1 - preis / normal if normal else None
    if fair is None:
        return Bewertung("keine", plattform, preis, None, normal, None, eigen, "zu wenige Vergleiche")
    markt = 1 - preis / fair.wert
    s = SCHWELLEN[u.segment]
    stark = markt >= s.marktabschlag and fair.wert - preis >= s.euro_pro_nacht
    if stark and qualitaet_ok(u) and eigen is not None and eigen >= EIGENABSCHLAG_TOP:
        stufe = "top"
    elif stark:
        stufe = "sehr_gut"
    elif markt >= FAIR_BAND:
        stufe = "gut"
    elif markt >= -FAIR_BAND:
        stufe = "fair"
    else:
        stufe = "teuer"
    return Bewertung(stufe, plattform, preis, fair, normal, markt, eigen)


def gruende(u: Unterkunft) -> list[str]:
    """Up to three things that make the accommodation worth its price, for the card."""
    liste = []
    if u.pool == "eigener":
        liste.append("eigener Pool")
    if u.strand_minuten and u.strand_minuten <= 10:
        liste.append(f"{u.strand_minuten:.0f} Gehminuten zum Strand")
    if u.personal:
        liste.append("mit Personal")
    if u.blick:
        liste.append("besonderer Blick")
    if u.fruehstueck:
        liste.append("Frühstück inklusive")
    if u.bewertung is not None and u.anzahl_bewertungen >= MIN_BEWERTUNGEN:
        liste.append(f"Bewertung {u.bewertung:.1f}".replace(".", ","))
    return liste[:3]


@dataclass
class Ergebnis:
    unterkunft: Unterkunft
    angebot: Angebot
    bewertung: Bewertung
    historie: list[float]


def bewerte_markt(unterkuenfte: dict[str, Unterkunft], angebote: list[Angebot],
                  historie: dict[tuple[str, int], list[float]]) -> list[Ergebnis]:
    """Rate every offer against the offers for the same nights.

    historie maps (accommodation id, nights) to the nightly prices seen in the last weeks,
    without the offers being rated.
    """
    nach_naechten: dict[tuple[date, int], list[tuple[Unterkunft, Angebot]]] = {}
    for a in angebote:
        u = unterkuenfte.get(a.unterkunft_id)
        if u is not None and a.preise:
            nach_naechten.setdefault((a.anreise, a.naechte), []).append((u, a))
    ergebnisse = []
    for gruppe in nach_naechten.values():
        for u, a in gruppe:
            fair = fairer_preis(u, vergleichsgruppe(u, gruppe, a.stornierbar))
            verlauf = historie.get((u.id, a.naechte), [])
            ergebnisse.append(Ergebnis(u, a, bewerten(u, a, fair, normalpreis(verlauf)), verlauf))
    return ergebnisse
