"""Build the static page: one HTML file with the rated offers, filterable by segment and area."""

from __future__ import annotations

import html
import json
from datetime import datetime

from .modell import GEGEND_NAMEN, SEGMENT_NAMEN, Ergebnis, gruende

RANG = {"top": 0, "sehr_gut": 1, "gut": 2, "fair": 3, "teuer": 4, "keine": 5}
WOCHENTAGE = ("Mo", "Di", "Mi", "Do", "Fr", "Sa", "So")


def _euro(wert: float) -> str:
    return f"{wert:,.0f} €".replace(",", ".")


def _abstand(abschlag: float | None, wovon: str) -> str:
    """'31 % unter dem fairen Preis' or '8 % über ...'; empty without a value."""
    if abschlag is None:
        return ""
    richtung = "unter" if abschlag >= 0 else "über"
    return f"{abs(abschlag) * 100:.0f} % {richtung} {wovon}"


def _beste_je_unterkunft(ergebnisse: list[Ergebnis]) -> list[Ergebnis]:
    """Per accommodation the offer with the best rating, then the biggest saving."""
    def rang(e: Ergebnis) -> tuple:
        markt = e.bewertung.marktabschlag
        return RANG[e.bewertung.stufe], -(markt if markt is not None else -9), e.angebot.anreise

    beste: dict[str, Ergebnis] = {}
    for e in ergebnisse:
        alt = beste.get(e.unterkunft.id)
        if alt is None or rang(e) < rang(alt):
            beste[e.unterkunft.id] = e
    return list(beste.values())


def _karte(e: Ergebnis, verlauf: list[tuple[str, float]]) -> dict:
    u, a, b = e.unterkunft, e.angebot, e.bewertung
    vergleich = ""
    if b.fair:
        andere = "ähnlichen Unterkünften" if u.segment in ("einfach", "komfort") else "ähnlichen Villen"
        vergleich = f"verglichen mit {len(b.fair.vergleiche)} {andere}"
    return {
        "id": u.id,
        "name": u.name,
        "segment": u.segment,
        "gegend": u.gegend,
        "gegend_name": GEGEND_NAMEN.get(u.gegend, u.gegend.title()),
        "schlafzimmer": u.schlafzimmer,
        "stufe": b.stufe,
        "stufe_name": b.stufe_name,
        "rang": RANG[b.stufe],
        "preis": round(b.preis),
        "preis_text": _euro(b.preis),
        "plattform": b.plattform,
        "fair_text": _euro(b.fair.wert) if b.fair else "",
        "markt": round(b.marktabschlag, 3) if b.marktabschlag is not None else None,
        "markt_text": _abstand(b.marktabschlag, "dem fairen Preis"),
        "eigen_text": (_abstand(b.eigenabschlag, f"dem üblichen Preis ({_euro(b.normalpreis)})")
                       if b.normalpreis else ""),
        "vergleich": vergleich,
        "korrekturen": [f"{text} ({'+' if w > 0 else '−'}{abs(w) * 100:.0f} %)" for text, w in
                        (b.fair.korrekturen if b.fair else [])],
        "hinweis": b.hinweis,
        "gruende": gruende(u),
        "geprueft": u.geprueft,
        "anreise": f"{WOCHENTAGE[a.anreise.weekday()]}, {a.anreise.day}.{a.anreise.month}.",
        "naechte": a.naechte,
        "plattformen": [{"name": p, "preis": _euro(v), "link": a.links.get(p, "#")}
                        for p, v in sorted(a.preise.items(), key=lambda kv: kv[1])],
        "verlauf": [round(v) for _, v in verlauf][-28:],
        "normal": round(b.normalpreis) if b.normalpreis else None,
    }


def bauen(ergebnisse: list[Ergebnis], tagesverlauf: dict, stand: datetime, demo: bool) -> str:
    karten = [_karte(e, tagesverlauf.get((e.unterkunft.id, e.angebot.naechte), []))
              for e in _beste_je_unterkunft(ergebnisse)]
    karten.sort(key=lambda k: (k["rang"], -(k["markt"] if k["markt"] is not None else -9)))
    daten = {
        "karten": karten,
        "segmente": SEGMENT_NAMEN,
        "gegenden": sorted({(k["gegend"], k["gegend_name"]) for k in karten}),
    }
    json_text = json.dumps(daten, ensure_ascii=False).replace("</", "<\\/")
    hinweis = ("Prototyp mit erfundenen Beispieldaten: keine echte Unterkunft, keine echten Preise."
               if demo else f"Preise Stand {stand:%d.%m.%Y %H:%M} Uhr, sie können sich ändern.")
    return SEITE.replace("{{HINWEIS}}", html.escape(hinweis)).replace("{{DATEN}}", json_text)


SEITE = """<!DOCTYPE html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>FairStay Bali</title>
<style>
:root { --bg: #f6f4ef; --card: #fff; --ink: #1d2327; --quiet: #5f6b72; --line: #e3ded3; --accent: #0e6e5c;
  --top: #0b6b3a; --sehr: #2f8f57; --gut: #d6eedf; --fair: #eceae4; --teuer: #fbe1d0; --teuer-ink: #9a3b07; }
* { box-sizing: border-box; }
body { margin: 0; font: 15px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--ink); }
header { padding: 20px 16px 8px; max-width: 980px; margin: 0 auto; }
h1 { margin: 0; font-size: 24px; letter-spacing: -0.01em; }
h1 span { color: var(--accent); }
.unter { margin: 4px 0 0; color: var(--quiet); }
.banner { margin: 12px 0 0; padding: 8px 12px; border-radius: 10px; background: #fff6d6; color: #6b5200; font-size: 13px; }
main { max-width: 980px; margin: 0 auto; padding: 0 16px 40px; }
.tabs { display: flex; gap: 6px; padding: 12px 0 4px; }
.tabs .tab { flex: 1 1 0; }
.tab { flex: 0 0 auto; border: 1px solid var(--line); background: var(--card); color: var(--ink); border-radius: 999px;
  padding: 7px 14px; font: inherit; cursor: pointer; }
.tab[aria-pressed="true"] { background: var(--ink); color: #fff; border-color: var(--ink); }
.tab small { opacity: 0.75; margin-left: 4px; }
.filter { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 8px 0 12px; color: var(--quiet); font-size: 14px; }
.filter select, .filter label { font: inherit; }
.filter select { border: 1px solid var(--line); border-radius: 8px; padding: 6px 8px; background: var(--card); color: var(--ink); }
.liste { display: grid; gap: 12px; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); }
.karte { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 14px; display: flex; flex-direction: column; gap: 8px; }
.kopf { display: flex; justify-content: space-between; gap: 8px; align-items: start; }
.name { font-weight: 650; }
.meta { color: var(--quiet); font-size: 13px; }
.stufe { flex: 0 0 auto; font-size: 12px; font-weight: 650; border-radius: 999px; padding: 3px 9px; white-space: nowrap; }
.stufe.top { background: var(--top); color: #fff; } .stufe.sehr_gut { background: var(--sehr); color: #fff; }
.stufe.gut { background: var(--gut); color: #134e2c; } .stufe.fair, .stufe.keine { background: var(--fair); color: var(--quiet); }
.stufe.teuer { background: var(--teuer); color: var(--teuer-ink); }
.preise { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
.preis { font-size: 24px; font-weight: 700; }
.preis small { font-size: 13px; font-weight: 400; color: var(--quiet); }
.fair { color: var(--quiet); font-size: 13px; }
.abschlag { font-size: 13px; }
.abschlag b { color: var(--top); } .abschlag b.neutral { color: var(--quiet); } .abschlag b.mehr { color: var(--teuer-ink); }
.chips { display: flex; flex-wrap: wrap; gap: 6px; }
.chip { font-size: 12px; background: var(--fair); border-radius: 6px; padding: 2px 7px; }
.chip.geprueft { background: #dcefff; color: #0b4a7a; }
.plattformen { display: flex; flex-wrap: wrap; gap: 6px; font-size: 13px; }
.plattformen a { color: var(--ink); text-decoration: none; border: 1px solid var(--line); border-radius: 8px; padding: 4px 8px; }
.plattformen a:first-child { border-color: var(--accent); color: var(--accent); font-weight: 600; }
details { font-size: 13px; color: var(--quiet); }
summary { cursor: pointer; }
details ul { margin: 6px 0 0; padding-left: 18px; }
svg.verlauf { width: 100%; height: 44px; display: block; }
.legende { font-size: 11px; color: var(--quiet); margin-top: 2px; }
.zusammenfassung { margin: 0 0 10px; font-size: 14px; color: var(--quiet); }
.leer { color: var(--quiet); padding: 24px 0; }
footer { max-width: 980px; margin: 0 auto; padding: 0 16px 32px; color: var(--quiet); font-size: 12px; }
</style>
</head>
<body>
<header>
  <h1>Fair<span>Stay</span> Bali</h1>
  <p class="unter">Ist der Preis gut? Verglichen mit ähnlichen Unterkünften und mit dem eigenen üblichen Preis.</p>
  <p class="banner">{{HINWEIS}}</p>
</header>
<main>
  <div class="tabs" role="group" aria-label="Segment"></div>
  <div class="filter">
    <select id="gegend" aria-label="Gegend"><option value="">Alle Gegenden</option></select>
    <select id="sortierung" aria-label="Sortierung">
      <option value="bewertung">Beste Bewertung zuerst</option>
      <option value="preis">Niedrigster Preis zuerst</option>
    </select>
    <label><input type="checkbox" id="nurdeals"> nur Top-Deals und sehr gute Preise</label>
  </div>
  <p class="zusammenfassung"></p>
  <div class="liste" aria-live="polite"></div>
</main>
<footer>Preise pro Nacht für 3 Nächte und 2 Personen, mit Steuern und Service. Links zu Buchungsseiten sind Werbelinks:
FairStay erhält eine Provision, der Preis für dich bleibt gleich. Bezahlte Platzierungen ändern die Preisbewertung nie.</footer>
<script id="daten" type="application/json">{{DATEN}}</script>
<script>
const daten = JSON.parse(document.getElementById('daten').textContent);
const zustand = { segment: 'villa', gegend: '', sortierung: 'bewertung', nurDeals: false };
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

function tabs() {
  const box = document.querySelector('.tabs');
  box.replaceChildren();
  for (const [id, name] of Object.entries(daten.segmente)) {
    const b = el('button', 'tab', name);
    b.setAttribute('aria-pressed', String(zustand.segment === id));
    b.addEventListener('click', () => { zustand.segment = id; tabs(); liste(); });
    box.append(b);
  }
}

const SVG = 'http://www.w3.org/2000/svg';
function linie(svg, attrs) {
  const l = document.createElementNS(SVG, attrs.points ? 'polyline' : 'line');
  for (const [k, v] of Object.entries(attrs)) l.setAttribute(k, v);
  l.setAttribute('vector-effect', 'non-scaling-stroke');
  svg.append(l);
}

// History of the last weeks, the usual price dashed, today's price as the last point.
function verlauf(werte, normal, heute, deal) {
  const box = el('div');
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('class', 'verlauf'); svg.setAttribute('viewBox', '0 0 280 44'); svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', `Preisverlauf der letzten 8 Wochen, heute ${heute} Euro`);
  box.append(svg);
  if (werte.length < 2) return box;
  const reihe = werte.concat([heute]);
  const alle = normal ? reihe.concat([normal]) : reihe;
  const lo = Math.min(...alle) * 0.95, hi = Math.max(...alle) * 1.05;
  const x = i => 4 + i / (reihe.length - 1) * 268, y = v => 37 - (v - lo) / (hi - lo) * 30;
  if (normal) linie(svg, { x1: 0, x2: 280, y1: y(normal), y2: y(normal), stroke: '#c9c3b6', 'stroke-dasharray': '4 4' });
  linie(svg, { points: werte.map((v, i) => `${x(i)},${y(v)}`).join(' '), fill: 'none', stroke: '#9aa5ab', 'stroke-width': 1.5 });
  const farbe = deal ? '#0b6b3a' : '#1d2327', n = reihe.length - 1;
  linie(svg, { x1: x(n - 1), y1: y(werte[n - 1]), x2: x(n), y2: y(heute), stroke: farbe, 'stroke-width': 1.5 });
  linie(svg, { x1: x(n), y1: y(heute), x2: x(n), y2: y(heute), stroke: farbe, 'stroke-width': 7, 'stroke-linecap': 'round' });
  box.append(el('div', 'legende', 'Letzte 8 Wochen · gestrichelt: üblicher Preis · Punkt: heute'));
  return box;
}

function zusammenfassung() {
  const karten = daten.karten.filter(k => k.segment === zustand.segment && (!zustand.gegend || k.gegend === zustand.gegend));
  const top = karten.filter(k => k.stufe === 'top').length, sehr = karten.filter(k => k.stufe === 'sehr_gut').length;
  document.querySelector('.zusammenfassung').textContent =
    `${karten.length} Unterkünfte · ${top} Top-Deals · ${sehr} sehr gute Preise`;
}

function karte(k) {
  const c = el('article', 'karte');
  const kopf = el('div', 'kopf');
  const titel = el('div');
  titel.append(el('div', 'name', k.name));
  const art = k.segment === 'einfach' || k.segment === 'komfort' ? '' : ` · ${k.schlafzimmer} Schlafzimmer`;
  titel.append(el('div', 'meta', `${k.gegend_name}${art} · Anreise ${k.anreise}`));
  kopf.append(titel, el('span', `stufe ${k.stufe}`, k.stufe_name));
  c.append(kopf);

  const preise = el('div', 'preise');
  const preis = el('span', 'preis', k.preis_text); preis.append(el('small', null, ' / Nacht'));
  preise.append(preis);
  if (k.fair_text) preise.append(el('span', 'fair', `fairer Preis ${k.fair_text}`));
  c.append(preise);

  if (k.markt_text) {
    const a = el('div', 'abschlag');
    a.append(el('b', k.markt < -0.05 ? 'mehr' : k.markt < 0.05 ? 'neutral' : null, k.markt_text));
    if (k.eigen_text) a.append(document.createTextNode(` · ${k.eigen_text}`));
    c.append(a);
  } else if (k.hinweis) {
    c.append(el('div', 'fair', `Keine Bewertung: ${k.hinweis}`));
  }

  const chips = el('div', 'chips');
  if (k.geprueft) chips.append(el('span', 'chip geprueft', 'Geprüft'));
  for (const g of k.gruende) chips.append(el('span', 'chip', g));
  c.append(chips);

  c.append(verlauf(k.verlauf, k.normal, k.preis, k.stufe === 'top' || k.stufe === 'sehr_gut'));

  const pf = el('div', 'plattformen');
  for (const p of k.plattformen) {
    const a = el('a', null, `${p.name} ${p.preis}`);
    a.href = p.link; a.rel = 'sponsored noopener'; a.target = '_blank';
    pf.append(a);
  }
  c.append(pf);

  if (k.vergleich) {
    const d = el('details');
    d.append(el('summary', null, `Warum? ${k.vergleich}`));
    const ul = el('ul');
    if (!k.korrekturen.length) ul.append(el('li', null, 'keine Korrektur nötig'));
    for (const t of k.korrekturen) ul.append(el('li', null, t));
    d.append(ul);
    c.append(d);
  }
  return c;
}

function liste() {
  let karten = daten.karten.filter(k => k.segment === zustand.segment);
  if (zustand.gegend) karten = karten.filter(k => k.gegend === zustand.gegend);
  if (zustand.nurDeals) karten = karten.filter(k => k.stufe === 'top' || k.stufe === 'sehr_gut');
  if (zustand.sortierung === 'preis') karten = karten.slice().sort((a, b) => a.preis - b.preis);
  zusammenfassung();
  const box = document.querySelector('.liste');
  box.replaceChildren(...karten.slice(0, 60).map(karte));
  if (!karten.length) box.append(el('p', 'leer', 'Gerade nichts in dieser Auswahl.'));
}

const gegend = document.getElementById('gegend');
for (const [id, name] of daten.gegenden) { const o = el('option', null, name); o.value = id; gegend.append(o); }
gegend.addEventListener('change', () => { zustand.gegend = gegend.value; liste(); });
document.getElementById('sortierung').addEventListener('change', e => { zustand.sortierung = e.target.value; liste(); });
document.getElementById('nurdeals').addEventListener('change', e => { zustand.nurDeals = e.target.checked; liste(); });
tabs();
liste();
</script>
</body>
</html>
"""
