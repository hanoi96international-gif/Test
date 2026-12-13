# 🔄 Aero-Rebalancer

Ein Bot für deine Liquiditätsposition auf **[aero.xyz](https://aero.xyz)**. Läuft der Preis aus deinem
Bereich („out of range“), verdient die Position nichts mehr. Der Bot merkt das und stellt die Position
automatisch neu um den aktuellen Preis herum auf. Danach staked er sie wieder, wenn sie vorher gestaked war.

## Was der Bot genau macht

Er prüft alle 30 Sekunden den Preis. Ist die Position länger als `WARTEZEIT_MINUTEN` aus dem Bereich:

1. **Aus dem Gauge holen**, falls gestaked. Die bis dahin verdienten AERO-Rewards gehen an dein Wallet.
2. **Liquidität abziehen** und die angefallenen Handelsgebühren einsammeln.
3. **Tauschen**, sodass das Verhältnis der beiden Tokens zum neuen Bereich passt. Getauscht wird im selben Pool.
4. **Neue Position anlegen**, mittig um den aktuellen Preis. Die Breite bleibt gleich wie vorher,
   oder du stellst sie mit `RANGE_BREITE_PROZENT` fest ein.
5. **Neue Position staken**, wenn die alte gestaked war (einstellbar mit `STAKEN`).

Dabei gilt:

- Der Bot nimmt **nur die Tokens aus der Position** (plus kleine Reste vom letzten Rebalance).
  Anderes Guthaben im Wallet und die AERO-Rewards fasst er nicht an.
- Jede Transaktion wird vor dem Senden in `zustand.json` vermerkt. Stürzt der Bot ab oder fällt der
  Strom aus, macht er beim nächsten Start **an derselben Stelle weiter**, ohne etwas doppelt auszuführen.
- Hängt eine Transaktion länger als 15 Minuten, bricht er sie mit einer Ersatz-Transaktion ab.
- Wurde die Position zwischendurch von Hand aufgelöst, bricht er ab und rührt nichts an.
- Schutz vor Preissprüngen (Slippage), Tageslimit für Rebalances und Gaspreis-Grenze sind eingebaut.
- Auf Wunsch schickt er dir jede wichtige Meldung per Telegram aufs Handy.

Der Bot funktioniert auf allen Chains, auf denen Aero läuft (Base, OP Mainnet, Arbitrum, Ethereum, Ink,
Robinhood Chain, Arc). Welche Chain es ist, ergibt sich aus der `RPC_URL`.

## Wichtig: MetaMask und der private Schlüssel

Ein Bot kann nicht in MetaMask klicken. Er braucht den **privaten Schlüssel** des Kontos, um selbst
Transaktionen zu unterschreiben. Wer diesen Schlüssel hat, hat volle Kontrolle über das Konto. Deshalb:

1. **Leg in MetaMask ein eigenes Konto nur für den Bot an** (Kontoauswahl → „Konto hinzufügen“), z. B. „Aero-Bot“.
   Nimm nicht dein Hauptkonto.
2. Bring die Position in dieses Konto. Am einfachsten: auf aero.xyz mit dem neuen Konto eine neue Position
   anlegen. (Eine bestehende Position müsstest du erst entstaken und kannst sie dann als NFT ins neue Konto
   senden.)
3. Schick etwas ETH für Gas auf das Bot-Konto. Auf Base reichen 0,002 ETH für sehr viele Rebalances;
   auf Ethereum kostet jeder Rebalance ein Vielfaches.
4. Privaten Schlüssel exportieren: in MetaMask das Bot-Konto wählen → Kontomenü (⋮) → **Kontodetails** →
   **Privaten Schlüssel anzeigen** → Passwort eingeben → kopieren. (Je nach MetaMask-Version heißen die
   Menüpunkte leicht anders.)
5. Den Schlüssel **nur** in die Datei `.env` auf dem Rechner eintragen, auf dem der Bot läuft.
   Nie in einen Chat, eine E-Mail oder ein Online-Dokument kopieren.

## Was du brauchst

- Einen Rechner, der **rund um die Uhr läuft**: einen kleinen Server (VPS, ab ca. 5 € im Monat),
  einen Raspberry Pi oder einen PC ohne Energiesparmodus. GitHub Actions eignet sich nicht,
  geplante Läufe starten dort oft Stunden zu spät.
- **Node.js 20.12 oder neuer** (am besten die aktuelle LTS-Version von [nodejs.org](https://nodejs.org)).
- Eine Position auf **aero.xyz**. Alte Positionen von Aerodrome oder Velodrome laufen über die alten
  Verträge und müssen zuerst auf aero.xyz migriert werden. Für die findet der Bot sonst nichts.

## Einrichten in 6 Schritten

```bash
# 1. Repository herunterladen (oder als ZIP von GitHub) und in den Bot-Ordner wechseln
git clone https://github.com/hanoi96international-gif/Test.git
cd Test/aero_rebalancer

# 2. Abhängigkeiten installieren
npm install

# 3. Einstellungen anlegen (Windows: copy .env.example .env)
cp .env.example .env
chmod 600 .env        # nur du darfst die Datei lesen (Linux/macOS)
```

4. `.env` mit einem Texteditor öffnen und mindestens `RPC_URL`, `PRIVATE_KEY` und am besten
   `POSITION_ID` eintragen. Die Positionsnummer siehst du auf aero.xyz bei deiner Position (z. B. `#12345`).
   `TESTMODUS=ja` erst einmal so lassen.
5. Einmal prüfen, ob alles stimmt:

   ```bash
   npm run status
   ```

   Der Bot zeigt Position, Preis und Bereich. Ist die Position gerade aus dem Bereich, listet er auf,
   was er tun würde. Er sendet dabei nichts.
6. Bot im Testmodus ein paar Stunden oder Tage beobachten lassen (`npm start`). Wenn seine Pläne
   vernünftig aussehen: in der `.env` `TESTMODUS=nein` setzen und neu starten. Ab jetzt handelt er selbst.

**Tipp:** Fang mit einem kleinen Betrag an und schau dir die ersten echten Rebalances genau an
(jede Transaktion steht mit Link zum Block-Explorer im Log).

## Dauerhaft laufen lassen

Auf einem Linux-Server geht das am einfachsten mit **pm2**, das den Bot nach Abstürzen und Neustarts
des Servers automatisch wieder startet:

```bash
npm install -g pm2
pm2 start npm --name aero-bot -- start
pm2 save
pm2 startup          # zeigt einen Befehl an, den du einmal ausführst
pm2 logs aero-bot    # Log ansehen
```

Auf einem Windows-PC: Fenster mit `npm start` offen lassen und den Energiesparmodus abschalten.

Es darf **immer nur ein Bot pro Position** laufen. Auf demselben Rechner verhindert der Bot einen
zweiten Start selbst; auf zwei verschiedenen Rechnern gleichzeitig darfst du ihn nicht starten.

Beenden mit **Strg+C**: Der Bot schließt den laufenden Schritt sauber ab. Mitten im Rebalance
unterbrochen? Einfach wieder starten, er macht weiter. Lösche `zustand.json` nicht, solange ein
Rebalance offen ist.

## Nachrichten per Telegram (optional)

1. In Telegram `@BotFather` anschreiben, `/newbot` senden, Namen vergeben. Du bekommst einen **Token**.
2. Deinem neuen Bot irgendeine Nachricht schicken.
3. Im Browser `https://api.telegram.org/bot<TOKEN>/getUpdates` öffnen (`<TOKEN>` ersetzen).
   Dort steht `"chat":{"id":123456789,...`. Das ist deine **Chat-ID**.
4. Beides in die `.env` eintragen (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`) und den Bot neu starten.

Du bekommst dann Meldungen, wenn die Position aus dem Bereich läuft, wenn ein Rebalance startet und
fertig ist, und wenn etwas schiefgeht.

## Alle Einstellungen

| Einstellung | Standard | Bedeutung |
|---|---|---|
| `RPC_URL` | – | Zugang zur Chain, z. B. `https://mainnet.base.org` |
| `PRIVATE_KEY` | – | Privater Schlüssel des Bot-Kontos |
| `TESTMODUS` | `ja` | `ja` = nur beobachten und Pläne zeigen, `nein` = wirklich handeln |
| `POSITION_ID` | leer | Nummer der Position; leer = automatisch suchen |
| `POOL_ADRESSE` | leer | grenzt die automatische Suche auf einen Pool ein (findet dann auch gestakte Positionen) |
| `RANGE_BREITE_PROZENT` | leer | neuer Bereich ±x % um den Preis; leer = Breite der alten Position |
| `WARTEZEIT_MINUTEN` | `5` | so lange muss die Position aus dem Bereich sein, bevor der Bot handelt |
| `SLIPPAGE_PROZENT` | `0,5` | erlaubte Preisabweichung beim Tauschen und Ein-/Auszahlen |
| `PRUEF_INTERVALL_SEKUNDEN` | `30` | wie oft der Preis geprüft wird |
| `MAX_REBALANCES_PRO_TAG` | `6` | höchstens so viele Rebalances in 24 Stunden (`0` = kein Limit) |
| `MAX_GASPREIS_GWEI` | `1` | bei höherer Base-Fee wartet der Bot (`0` = egal); auf Ethereum höher setzen |
| `STAKEN` | `auto` | `auto` = wie die alte Position, `ja` = immer staken, `nein` = nie |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | leer | Telegram-Nachrichten |
| `ZUSTAND_DATEI` | `zustand.json` | hier merkt sich der Bot, woran er gerade arbeitet |
| `SWAP_PRIORITY_FEE_GWEI` | `0` | Priority-Fee für Swaps; `0` bedeutet 1 wei (siehe unten) |

## Was du wissen solltest

- **Rebalancen kostet Geld.** Bei jedem Rebalance fallen Gas, die Swap-Gebühr des Pools und etwas
  Preiswirkung an. Und wer nach einer Kursbewegung umschichtet, macht den „impermanent loss“ endgültig.
  Je enger der Bereich, desto öfter wird rebalanciert. Ein etwas breiterer Bereich ist oft günstiger.
- **Gestaked oder nicht:** Gestakte Positionen bekommen AERO-Rewards statt Handelsgebühren. Die AERO
  landen beim Entstaken in deinem Wallet und werden **nicht** automatisch reinvestiert.
- **Mindest-Stakezeit:** Wer kurz nach dem Staken wieder entstaked, verliert die bis dahin verdienten AERO.
  Der Bot wartet das Ende dieser Frist ab, wenn sich das Warten lohnt.
- **MEV-Steuer:** Aero kann auf Swaps mit hoher Priority-Fee eine Zusatzgebühr erheben. Der Bot sendet
  Swaps deshalb mit 1 wei Priority-Fee. Wird so ein Swap nicht aufgenommen, nimmt er beim nächsten Mal
  die übliche Fee.
- **Kleine Reste** (meist weit unter 1 % der Position) bleiben im Wallet und fließen in den nächsten Rebalance.
- **Keine Garantie.** Smart Contracts, Börsen und dieser Bot können Fehler haben. Nutze nur Geld, dessen
  Verlust du verkraften kannst, und lass ihn zuerst im Testmodus laufen.

## Wenn etwas nicht klappt

| Meldung | Was tun |
|---|---|
| „Keine Position gefunden“ | `POSITION_ID` eintragen. Gestakte Positionen findet die automatische Suche nur mit `POOL_ADRESSE`. |
| „Mehrere Positionen gefunden“ | Die gewünschte Nummer als `POSITION_ID` eintragen. |
| „Position … gibt es im Aero-Position-Manager nicht“ | Alte Aerodrome-/Velodrome-Position: zuerst auf aero.xyz migrieren. Oder `RPC_URL` gehört zur falschen Chain. |
| „gehört nicht zur Wallet“ | Der `PRIVATE_KEY` gehört zu einem anderen Konto als die Position. |
| „Gas gerade zu teuer“ | Der Bot wartet. Ist das dauerhaft so, `MAX_GASPREIS_GWEI` erhöhen. |
| „Tageslimit erreicht“ | Der Preis schwankt stark. Abwarten oder `RANGE_BREITE_PROZENT` größer wählen. |
| „Rebalance angehalten“ | Nach 5 Fehlern in Folge stoppt der Bot. Häufigste Ursachen: kein ETH mehr für Gas, RPC überlastet. Ursache beheben und neu starten, er macht an derselben Stelle weiter. |
| „Der Bot läuft schon“ | Es läuft bereits ein Bot mit derselben Zustandsdatei. |

Eine andere Position übernehmen: `POSITION_ID` ändern und neu starten. Das geht nur, wenn gerade kein
Rebalance offen ist.

## Für Entwickler

```bash
npm test         # Unit-Tests (Bereichs- und Swap-Berechnung, Einstellungen, Belege, ABI-Abgleich)
npm run check    # TypeScript-Typprüfung
```

`test/aero-abi-snapshot.json` enthält die Funktionssignaturen aus den kompilierten Aero-Verträgen;
`test/abi.test.ts` prüft, dass der Bot genau diese aufruft. Neu erzeugen (nach `e2e/vorbereiten.sh`):
`npx tsx e2e/abi-snapshot.ts`.

**Test gegen die echten Aero-Verträge** (lokal, ohne echtes Geld): `e2e/vorbereiten.sh` lädt die
Aero-CL-Verträge ([dromos-labs/metadex-slipstream-public](https://github.com/dromos-labs/metadex-slipstream-public),
Stand des Starts) und kompiliert sie mit [Foundry](https://getfoundry.sh). `npm run e2e` startet dann eine
lokale Chain mit Pool, Gauge, Position-Manager, Router und Quoter und spielt durch:

- gestakte Position läuft nach oben aus dem Bereich: Entstaken, Abziehen, Tauschen, Neuanlegen, Staken
  über das echte Startkommando, inklusive Warten auf die Mindest-Stakezeit;
- ungestakte Position läuft nach unten aus dem Bereich, der Bot „stürzt“ zweimal mitten im Rebalance ab
  (vor dem Senden und direkt nach dem Swap) und macht danach korrekt weiter;
- eine signierte Transaktion geht verloren, der Bot erkennt das und sendet den Schritt neu;
- `npm run status` zeigt den Plan, ohne etwas zu senden;
- die Position wird mitten im Rebalance von Hand aufgelöst, der Bot bricht ab, ohne etwas anzufassen.

Geprüft wird jeweils auch, dass fremdes Guthaben im Wallet unangetastet bleibt und die Reste stimmen.
Factory-Registry, Voter und Voting-Rewards stammen aus anderen Aero-Repositories und sind im Test durch
einfache Platzhalter (`e2e/Mocks.sol`) ersetzt.

Verwendete Verträge (auf allen Aero-Chains gleich, laut `deployment-addresses/cl-*.json` im Aero-Repository):

| Vertrag | Adresse |
|---|---|
| Position-Manager (NFT „AERO-CL“) | `0x4857DB576eE0e45F10525eC59527BfD10beeC60b` |
| Swap-Router | `0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418` |
| Metaquoter | `0x1dDfeC5058180C207F55BB77D95AcDd0d8227868` |
