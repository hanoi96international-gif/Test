# 🧩 Rätselfabrik

Eine automatische Fabrik für **druckfertige Rätselhefte**. Jeden Montag erzeugt GitHub Actions
ein neues Heft mit 12 Sudokus, 12 deutschen Wortsuchrätseln und 12 Labyrinthen, jeweils mit
Lösungen. Dazu kommen Vorschaubilder und ein fertiger Verkaufstext.
Du musst die Dateien nur noch hochladen und verkaufen.

## Was du jede Woche bekommst (unter *Releases*)

| Datei | Wofür |
|---|---|
| `raetselfabrik-JJJJ-KWnn-a4.pdf` | Digitaler Download für Etsy, Gumroad, Ko-fi oder eBay |
| `raetselfabrik-JJJJ-KWnn-letter.pdf` | Innenteil für ein gedrucktes Taschenbuch bei Amazon KDP |
| `*-cover.png`, `*-vorschau-*.png` | Produktbilder |
| `*-verkaufstext.md` | Titel, Beschreibung, Preisvorschlag und Tags zum Kopieren |

Das Thema wechselt automatisch (Tiere, Obst & Gemüse, Natur, Berufe, Küche, Reisen, Sport,
Musik). Gleiche Kalenderwoche ergibt immer das gleiche Heft.

## Einmalig einrichten (ca. 30 Minuten)

1. Diesen Branch in `main` mergen, denn geplante Workflows laufen nur auf dem Standard-Branch.
2. Unter *Actions → Wöchentliches Rätselheft → Run workflow* das erste Heft sofort erzeugen.
3. Einen Verkaufskanal anlegen:
   - **Etsy** (ca. 0,20 $ pro Listing plus Gebühren) oder **Gumroad / Ko-fi** (kostenlos, Provision pro Verkauf):
     PDF als digitalen Download hochladen.
   - **Amazon KDP** (kostenlos): Letter-PDF als Taschenbuch-Innenteil hochladen, Cover im KDP-Cover-Creator bauen.
4. Danach jeden Montag: Release öffnen, Dateien hochladen, Text einfügen. Das dauert etwa 10 Minuten.

## Lokal ausprobieren

```bash
pip install -r requirements.txt
python -m raetselfabrik                         # aktuelle Woche, A4
python -m raetselfabrik --woche 2026-W50 --format letter --anzahl 20
python -m pytest -q tests
```

## Ehrlicher Hinweis

Einnahmen sind nicht garantiert. Der Markt für Rätselhefte ist groß, aber umkämpft.
Was erfahrungsgemäß hilft: viele Listings (jede Woche ein neues), gut sichtbare Vorschaubilder,
Bündel („3 Hefte zum Preis von 2“) und Nischen wie „Großdruck für Senioren“ oder Saisonthemen.
Die Rätsel werden selbst generiert, es gibt also keine Urheberrechtsprobleme.

---

# 🎯 Bounty-Radar

Viele Open-Source-Projekte und Firmen **bezahlen für behobene Fehler**: über Algora, IssueHunt,
Opire oder eigene „Bounty“-Labels, oft 50–5.000 $ pro Issue. Der Radar durchsucht GitHub
**jede Nacht automatisch** nach solchen offenen Aufgaben. Er bewertet sie nach
*Betrag ÷ Konkurrenz* und schreibt die besten 25 in ein Issue „🎯 Bounty-Radar“ in diesem Repo.
GitHub schickt dir dazu eine Benachrichtigung aufs Handy.

**Einrichten:**
1. Branch in `main` mergen, dann *Actions → Bounty-Radar → Run workflow*.
2. Optional unter *Settings → Secrets and variables → Actions → Variables* setzen:
   - `BOUNTY_SPRACHEN`, z. B. `python,typescript,rust` (leer = alle Sprachen)
   - `BOUNTY_MIN_BETRAG`, z. B. `100`

**Und dann?** Such dir eine Aufgabe aus dem Bericht aus und öffne eine Claude-Code-Sitzung mit
dem Projekt. Wir analysieren den Fehler zusammen, bauen den Fix und reichen ihn ein.
Ausgezahlt wird, wenn das Projekt den Pull Request annimmt.

Lokal: `python -m bounty_radar --sprachen python --min-betrag 100` (ohne Token langsamer wegen Rate-Limit).

**Ehrlich:** Beliebte Bounties sind schnell vergeben, und manche Projekte nehmen nur Fixes von
Leuten an, die ihren Code gut kennen. Der Radar spart dir die Suche, die eigentliche Arbeit ist der Fix.

---

# 🏝️ FairStay Bali (Prototyp)

Bewertet Preise von Unterkünften auf Bali, von der einfachen Pension bis zur Luxusvilla:
**Ist der Preis gut?** Verglichen wird mit ähnlichen Unterkünften (gleiches Segment, gleiche Gegend,
ähnliche Größe, Pool, Strandnähe, Bewertung, Service) und mit dem üblichen Preis derselben Unterkunft.
Ein **Top-Deal** muss beides schaffen: deutlich unter dem fairen Preis und deutlich unter dem eigenen Normalpreis.

| Stufe | Regel (Startwerte) |
|---|---|
| Top-Deal | unter dem fairen Preis um die Schwelle des Segments **und** mindestens 15 % unter dem eigenen üblichen Preis, gute Bewertung |
| Sehr guter Preis | unter dem fairen Preis um die Schwelle des Segments |
| Guter Preis | 5 % unter dem fairen Preis bis zur Schwelle |
| Fairer Preis | bis 5 % darunter oder darüber |
| Teuer | mehr als 5 % über dem fairen Preis |

Schwellen: Einfach 25 % (mind. 5 €/Nacht), Komfort 20 % (10 €), Villa 20 % (20 €), Luxus 15 % (60 €).
Der faire Preis ist der Median von 8 bis 20 ähnlichen Unterkünften für dieselben Nächte, korrigiert um
Unterschiede (Schlafzimmer, Strandnähe, Frühstück, Personal, Blick, Bewertung), siehe `fairstay/modell.py`.

**Ausprobieren (erfundene Beispieldaten):**

```bash
python -m fairstay demo          # schreibt dist/fairstay/index.html
python -m pytest -q tests
```

**Mit echten Preisen** (braucht ein Konto bei [SerpApi](https://serpapi.com), Daten aus Google Hotels):

```bash
export SERPAPI_KEY=...                     # nie ins Repo schreiben
python -m fairstay sammeln --probe         # eine Suche, zeigt den Aufbau der Antwort
python -m fairstay sammeln                 # 3 Gegenden × 8 Anreisetage × 4 Segmente = 96 Suchen
python -m fairstay seite                   # bewertet und baut dist/fairstay/index.html
```

**Ehrlich:** Das ist ein Prototyp. Das Antwortformat von SerpApi ist nach der Dokumentation umgesetzt und
noch nicht an einer echten Antwort geprüft. In echten Daten fehlt noch die Entfernung zum Strand
(kommt später aus OpenStreetMap), und das Kennzeichen „Luxus“ ist vorläufig und muss von Hand bestätigt werden.
Die Bewertung wird erst nach einigen Wochen gesammelter Preise gut, weil der eigene Normalpreis eine Preisgeschichte braucht.
