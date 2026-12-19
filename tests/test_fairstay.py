from datetime import date, datetime, timedelta

from fairstay import modell, serpapi
from fairstay.modell import Angebot, Unterkunft
from fairstay.speicher import Speicher

JETZT = datetime(2026, 12, 19, 8, 0)
ANREISE = date(2026, 12, 23)


def _villa(i, **kw):
    werte = dict(id=f"v{i}", name=f"Villa {i}", gegend="pererenan", art="villa", schlafzimmer=2, pool="eigener",
                 strand_minuten=16, bewertung=9.2, anzahl_bewertungen=80, fruehstueck=i % 2 == 0)
    werte.update(kw)
    return Unterkunft(**werte)


def _angebot(uid, preis, **kw):
    return Angebot(uid, ANREISE, 3, {"Agoda": preis}, JETZT, **kw)


def _beispiel():
    """The worked example of the concept: 16 comparables with a median of 150 EUR."""
    preise = [130, 135, 138, 140, 142, 145, 148, 149, 151, 152, 155, 158, 160, 162, 165, 170]
    andere = [(_villa(i), _angebot(f"v{i}", p)) for i, p in enumerate(preise)]
    villa = _villa(99, strand_minuten=8, fruehstueck=False)
    return villa, andere


def test_segment_folgt_der_ausstattung():
    assert _villa(1).segment == "villa"
    assert _villa(1, luxus=True).segment == "luxus"
    assert _villa(1, pool="gemeinsam").segment == "komfort"
    assert _villa(1, art="pension").segment == "einfach"
    assert _villa(1, art="hotel", pool="keiner").segment == "komfort"


def test_rechenbeispiel_aus_dem_konzept():
    villa, andere = _beispiel()
    fair = modell.fairer_preis(villa, modell.vergleichsgruppe(villa, andere))
    assert len(fair.vergleiche) == 16 and fair.basis == 150
    assert dict(fair.korrekturen) == {"näher am Strand als die Vergleiche": 0.05, "kein Frühstück": -0.03}
    assert round(fair.wert) == 153
    b = modell.bewerten(villa, _angebot("v99", 105), fair, normal=145)
    assert round(b.marktabschlag * 100) == 31 and round(b.eigenabschlag * 100) == 28
    assert b.stufe == "top" and b.stufe_name == "Top-Deal"


def test_ohne_eigenen_preisrueckgang_kein_top_deal():
    villa, andere = _beispiel()
    fair = modell.fairer_preis(villa, modell.vergleichsgruppe(villa, andere))
    # always this cheap: very good price, but no new discount
    assert modell.bewerten(villa, _angebot("v99", 105), fair, normal=110).stufe == "sehr_gut"
    # usually overpriced, now only at market level: no deal
    assert modell.bewerten(villa, _angebot("v99", 150), fair, normal=200).stufe == "fair"
    assert modell.bewerten(villa, _angebot("v99", 180), fair, normal=200).stufe == "teuer"
    assert modell.bewerten(villa, _angebot("v99", 140), fair, normal=None).stufe == "gut"


def test_qualitaet_und_euro_schwelle():
    villa, andere = _beispiel()
    schwach = _villa(98, strand_minuten=8, fruehstueck=False, anzahl_bewertungen=4)
    fair = modell.fairer_preis(schwach, modell.vergleichsgruppe(schwach, andere))
    # too few reviews for a top deal, unless the scout has checked it
    assert modell.bewerten(schwach, _angebot("v98", 105), fair, normal=145).stufe == "sehr_gut"
    schwach.geprueft = True
    assert modell.bewerten(schwach, _angebot("v98", 105), fair, normal=145).stufe == "top"
    # simple rooms: 25 % below a fair price of 16 EUR is only 4 EUR a night
    zimmer = [(Unterkunft(f"z{i}", "Zimmer", "ubud", "pension", bewertung=8.8, anzahl_bewertungen=50),
               _angebot(f"z{i}", 16)) for i in range(10)]
    ziel = Unterkunft("z99", "Zimmer", "ubud", "pension", bewertung=8.8, anzahl_bewertungen=50)
    fair = modell.fairer_preis(ziel, modell.vergleichsgruppe(ziel, zimmer))
    assert modell.bewerten(ziel, _angebot("z99", 12), fair, normal=16).stufe == "gut"


def test_vergleichsgruppe_grenzen():
    villa, andere = _beispiel()
    fremd = [(_villa(50 + i, gegend="ubud"), _angebot(f"v{50 + i}", 90)) for i in range(5)]
    gross = [(_villa(60 + i, schlafzimmer=4), _angebot(f"v{60 + i}", 300)) for i in range(5)]
    gruppe = modell.vergleichsgruppe(villa, andere + fremd + gross)
    assert {v.gegend for v, _ in gruppe} == {"pererenan"} and {v.schlafzimmer for v, _ in gruppe} == {2}
    assert modell.fairer_preis(villa, gruppe[:7]) is None  # fewer than 8 comparables
    b = modell.bewerten(villa, _angebot("v99", 105), None, normal=145)
    assert b.stufe == "keine" and b.hinweis == "zu wenige Vergleiche"
    # refundable and non-refundable offers are compared separately
    nicht_erstattbar = [(v, _angebot(v.id, a.bester[1], stornierbar=False)) for v, a in andere]
    assert modell.vergleichsgruppe(villa, nicht_erstattbar, stornierbar=True) == []


def test_bewerte_markt_und_speicher(tmp_path):
    villa, andere = _beispiel()
    speicher = Speicher(str(tmp_path / "test.sqlite"))
    for u, a in andere + [(villa, _angebot("v99", 105))]:
        speicher.unterkunft(u)
        speicher.angebot(a)
    for tag in range(1, 8):  # the villa usually costs 145
        speicher.angebot(Angebot("v99", ANREISE, 3, {"Agoda": 145.0}, JETZT - timedelta(days=tag)))
    speicher.commit()
    ergebnisse = modell.bewerte_markt(speicher.unterkuenfte(), speicher.angebote(JETZT), speicher.historie(JETZT))
    stufe = {e.unterkunft.id: e.bewertung.stufe for e in ergebnisse}
    assert stufe["v99"] == "top" and len(ergebnisse) == 17
    assert speicher.letzter_lauf() == JETZT
    # a scout check survives a later automatic update
    villa.geprueft = True
    speicher.unterkunft(villa)
    speicher.unterkunft(_villa(99, strand_minuten=8, fruehstueck=False))
    assert speicher.unterkuenfte()["v99"].geprueft


def test_serpapi_antwort_lesen():
    # assumed format from SerpApi's documentation; replace with a real response once a key exists
    prop = {
        "type": "vacation rental", "name": "Villa Beispiel", "gps_coordinates": {"latitude": -8.65, "longitude": 115.13},
        "essential_info": ["Entire villa", "Sleeps 6", "3 bedrooms", "3 bathrooms"],
        "amenities": ["Pool", "Free Wi-Fi", "Kitchen"], "overall_rating": 4.7, "reviews": 120,
        "total_rate": {"extracted_lowest": 450}, "property_token": "abc",
        "prices": [{"source": "Agoda", "link": "https://example.com/a", "rate_per_night": {"extracted_lowest": 150}},
                   {"source": "Booking.com", "rate_per_night": {"extracted_lowest": 158}}],
    }
    u = serpapi.unterkunft_aus(prop, "canggu", "villa")
    assert (u.art, u.pool, u.schlafzimmer, u.bewertung, u.segment) == ("villa", "eigener", 3, 9.4, "villa")
    preise, links = serpapi.preise_aus(prop, 3)
    assert preise == {"Agoda": 150.0, "Booking.com": 158.0} and links == {"Agoda": "https://example.com/a"}
    del prop["prices"]
    assert serpapi.preise_aus(prop, 3)[0] == {"Google": 150.0}
    p = serpapi.such_parameter("ubud", ANREISE, 3, "luxus", "geheim")
    assert p["check_out_date"] == "2026-12-26" and p["vacation_rentals"] == "true" and p["min_price"] == 250


def test_sammeln_ueberspringt_fehler(tmp_path):
    speicher = Speicher(str(tmp_path / "s.sqlite"))
    aufrufe = []

    def abruf(params):
        aufrufe.append(params)
        if len(aufrufe) == 1:
            raise TimeoutError()
        return {"properties": [{"name": "Homestay Beispiel", "overall_rating": 4.5, "reviews": 30,
                                "rate_per_night": {"extracted_lowest": 20}}]}

    meldungen = []
    anzahl = serpapi.sammeln("k", speicher, JETZT, ["ubud"], abruf, meldungen.append)
    assert len(aufrufe) == len(serpapi.ANREISE_TAGE) * len(serpapi.SUCHEN) and anzahl == len(aufrufe) - 1
    assert meldungen == [f"ubud {JETZT.date()} einfach: TimeoutError"]
    assert all("geheim" not in m for m in meldungen)


def test_demo_seite_baut(tmp_path):
    from fairstay.__main__ import main
    main(["demo", "--db", str(tmp_path / "d.sqlite"), "--ausgabe", str(tmp_path / "seite")])
    html = (tmp_path / "seite" / "index.html").read_text(encoding="utf-8")
    assert "erfundenen Beispieldaten" in html and "Top-Deal" in html and "</script>" in html
