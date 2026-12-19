"""Command line: python -m fairstay demo | sammeln | seite."""

from __future__ import annotations

import argparse
import json
import os
import sys
from collections import Counter
from datetime import datetime, timedelta
from pathlib import Path

from . import demo, seite, serpapi
from .modell import STUFEN, bewerte_markt
from .speicher import Speicher


def _bewerten_und_bauen(speicher: Speicher, ausgabe: Path, demo_daten: bool) -> None:
    stand = speicher.letzter_lauf()
    if stand is None:
        sys.exit("Keine Preise gespeichert. Erst 'sammeln' oder 'demo' ausführen.")
    lauf_start = stand.replace(second=0, microsecond=0) - timedelta(hours=6)
    angebote = speicher.angebote(lauf_start)
    ergebnisse = bewerte_markt(speicher.unterkuenfte(), angebote, speicher.historie(lauf_start))
    zaehlung = Counter(e.bewertung.stufe for e in ergebnisse)
    print(f"{len(ergebnisse)} Angebote bewertet: " +
          ", ".join(f"{STUFEN[s]} {zaehlung[s]}" for s in STUFEN if zaehlung[s]))
    ausgabe.mkdir(parents=True, exist_ok=True)
    datei = ausgabe / "index.html"
    datei.write_text(seite.bauen(ergebnisse, speicher.tagesverlauf(lauf_start), stand, demo_daten), encoding="utf-8")
    print(f"Seite geschrieben: {datei}")


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(prog="fairstay", description="Preisbewertung für Unterkünfte auf Bali")
    unter = p.add_subparsers(dest="befehl", required=True)

    d = unter.add_parser("demo", help="Erfundene Beispieldaten erzeugen und die Seite bauen")
    d.add_argument("--db", default="dist/fairstay-demo.sqlite")
    d.add_argument("--ausgabe", default="dist/fairstay")
    d.add_argument("--seed", type=int, default=7)

    s = unter.add_parser("sammeln", help="Preise über SerpApi holen (braucht SERPAPI_KEY)")
    s.add_argument("--db", default="fairstay.sqlite")
    s.add_argument("--gegenden", default=",".join(serpapi.GEGENDEN))
    s.add_argument("--probe", action="store_true", help="nur eine Suche, Aufbau der Antwort anzeigen")

    b = unter.add_parser("seite", help="Gespeicherte Preise bewerten und die Seite bauen")
    b.add_argument("--db", default="fairstay.sqlite")
    b.add_argument("--ausgabe", default="dist/fairstay")

    args = p.parse_args(argv)

    if args.befehl == "demo":
        pfad = Path(args.db)
        pfad.parent.mkdir(parents=True, exist_ok=True)
        pfad.unlink(missing_ok=True)
        speicher = Speicher(str(pfad))
        demo.erzeugen(speicher, datetime.now().replace(second=0, microsecond=0), args.seed)
        _bewerten_und_bauen(speicher, Path(args.ausgabe), demo_daten=True)
        speicher.close()
        return

    if args.befehl == "seite":
        speicher = Speicher(args.db)
        _bewerten_und_bauen(speicher, Path(args.ausgabe), demo_daten=False)
        speicher.close()
        return

    schluessel = os.environ.get("SERPAPI_KEY", "")
    if not schluessel:
        sys.exit("SERPAPI_KEY fehlt (Schlüssel von serpapi.com als Umgebungsvariable setzen).")
    gegenden = [g for g in args.gegenden.split(",") if g]
    if args.probe:
        heute = datetime.now().date() + timedelta(days=3)
        antwort = serpapi.http_abruf(serpapi.such_parameter(gegenden[0], heute, serpapi.NAECHTE, "villa", schluessel))
        props = antwort.get("properties") or []
        print(f"{len(props)} Unterkünfte, Schlüssel der Antwort: {sorted(antwort)}")
        if props:
            print(json.dumps(props[0], ensure_ascii=False, indent=2)[:4000])
        return
    speicher = Speicher(args.db)
    anzahl = serpapi.sammeln(schluessel, speicher, gegenden=gegenden)
    print(f"{anzahl} Angebote gespeichert in {args.db}")
    speicher.close()


if __name__ == "__main__":
    main()
