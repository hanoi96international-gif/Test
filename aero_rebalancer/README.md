# 🔄 Aero-Rebalancer

Ein Bot für deine Liquiditätspositionen auf **[aero.xyz](https://aero.xyz)**. Läuft der Preis aus deiner
Range („out of range“), verdient die Position nichts mehr. Der Bot merkt das und stellt die Position
automatisch neu um den aktuellen Preis auf, **mit derselben ±-Spanne wie beim Start** (z. B. ±10 % oder
±0,5 %), außer du stellst von Hand eine andere ein. War sie gestaked, staked er sie wieder. Außerdem zahlt
er die Erträge spätestens alle 24 Stunden wieder ein (**Auto-Compound**).

Es gibt den Bot in zwei Varianten. Beide haben denselben Kern und handeln gleich:

| | **Android-App** | **Bot auf einem Rechner** |
|---|---|---|
| Läuft auf | Android-Handy (ab Android 8) im Hintergrund, über WLAN oder mobile Daten | Server, Raspberry Pi oder PC mit Node.js |
| Bedienung | App zum Antippen | Datei `.env`, Log und Telegram |
| Positionen | beliebig viele | eine je Bot |
| APR live, Gewinn/Verlust | ja | nein |
| Schlüssel | privater Schlüssel oder Seed-Phrase, verschlüsselt im Android-Keystore | privater Schlüssel in der Datei `.env` |

## Was der Bot genau macht

Er prüft regelmäßig den Preis (Standard: alle 30 Sekunden auf dem Rechner, alle 60 Sekunden in der App).
Ist die Position länger als die Wartezeit (Standard: 5 Minuten) außerhalb der Range:

1. **Aus dem Gauge holen**, falls gestaked. Die bis dahin verdienten AERO-Rewards gehen an dein Wallet.
2. **Liquidität abziehen** und die angefallenen Handelsgebühren einsammeln.
3. **AERO tauschen:** Die eben ausgezahlten AERO-Rewards tauscht er in die Pool-Tokens, damit sie in die
   neue Position fließen. Findet er keinen Pool zum Tauschen, bleiben sie im Wallet, und er sagt Bescheid.
4. **Tauschen**, sodass das Verhältnis der beiden Tokens zur neuen Range passt. Getauscht wird im selben Pool.
5. **Neue Position anlegen** um den aktuellen Preis: mit derselben ±-Spanne wie die Position, mit der du
   angefangen hast (z. B. −10 % / +10 %), oder mit der Spanne, die du von Hand eingestellt hast.
6. **Neue Position staken**, wenn die alte gestaked war (einstellbar).

**Auto-Compound** (spätestens alle 24 Stunden, einstellbar): Bei einer ungestakten Position sammelt der Bot
die Handelsgebühren ein und zahlt sie in dieselbe Position ein. Bei einer gestakten entstaked er sie,
tauscht die AERO-Rewards in die Pool-Tokens, zahlt sie ein und staked sie wieder. Von selbst compoundet er
nur, wenn die Erträge mindestens doppelt so viel wert sind wie das Gas dafür.

Dabei gilt:

- Der Bot nimmt **nur die Tokens aus der Position**, die beim Entstaken ausgezahlten AERO und kleine Reste
  vom letzten Mal. Anderes Guthaben im Wallet fasst er nicht an. Er sendet nie etwas an fremde Adressen.
- Jede Transaktion wird vor dem Senden vermerkt. Stürzt der Bot ab, wird die App beendet oder fällt der
  Strom aus, macht er beim nächsten Start **an derselben Stelle weiter**, ohne etwas doppelt auszuführen.
- Hängt eine Transaktion länger als 15 Minuten, bricht er sie mit einer Ersatz-Transaktion ab.
- Wurde die Position zwischendurch von Hand aufgelöst, bricht er ab und rührt nichts an. Dasselbe gilt,
  wenn sie mitten in einem Rebalance oder Compound das Wallet verlässt (an eine andere Adresse geschickt,
  auf aero.xyz gestaked oder geschlossen): Er zahlt nie in eine Position ein, die nicht mehr deinem Wallet
  gehört. Nur wenn die alte Position schon geleert war und erst danach geschlossen wurde, legt er die neue
  trotzdem fertig an.
- Schutz vor Preissprüngen (Slippage), Tageslimit für Rebalances und Gaspreis-Grenze sind eingebaut.
- Auf Wunsch meldet er jeden wichtigen Schritt per Telegram, die App zusätzlich als Benachrichtigung.

Der Bot funktioniert auf allen Chains, auf denen Aero läuft (Base, OP Mainnet, Arbitrum, Ethereum, Ink,
Robinhood Chain, Arc): Die Aero-Verträge haben überall dieselben Adressen. Für Base, OP Mainnet, Arbitrum,
Ethereum und Ink kennt er zusätzlich den Reward-Token und die Dollar-Stablecoins. Auf Robinhood Chain und Arc
lernt er den Reward-Token erst beim ersten Entstaken (bis dahin fehlt die AERO-APR), und das Gas zählt dort
weder im Gewinn/Verlust noch bei der „Lohnt-sich“-Prüfung des Compounds mit (auf Arc wird Gas in USDC
bezahlt). Compoundet wird dort nach Plan.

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
5. Den Schlüssel **nur** in die App oder in die Datei `.env` auf dem Rechner des Bots eintragen.
   Nie in einen Chat, eine E-Mail oder ein Online-Dokument kopieren.

In der App geht statt des Schlüssels auch die **Seed-Phrase** (geheime Wiederherstellungsphrase). Die App
leitet daraus die Konten genauso ab wie MetaMask (Konto 1, Konto 2, …), du wählst das Bot-Konto, und sie
speichert nur dessen privaten Schlüssel. Bedenke aber: Die Seed-Phrase öffnet **alle** Konten deiner
Wallet. Sicherer ist es, nur den privaten Schlüssel des Bot-Kontos einzugeben.

## Android-App

### Installieren

1. Die Datei `aero-bot.apk` aufs Handy bringen und antippen. Sie liegt im Repository unter
   `release/aero-bot.apk`: auf GitHub im Handy-Browser öffnen → „Download raw file“ (⋯-Menü oder
   Download-Symbol). Oder per USB-Kabel, Google Drive o. ä. aufs Handy kopieren.
2. Android fragt, ob die App, mit der du sie öffnest (Dateimanager oder Browser), Apps installieren darf:
   **„Aus dieser Quelle zulassen“** einschalten, zurück, „Installieren“.
3. Google Play Protect warnt eventuell, weil die App nicht aus dem Play Store kommt:
   „Weitere Details“ → **„Trotzdem installieren“**.

Für ein Update die neue APK einfach darüber installieren; Einstellungen und Schlüssel bleiben erhalten. Das
klappt nur, wenn die neue APK mit demselben Schlüssel signiert ist wie die alte (siehe „Selbst bauen“).

### Einrichten

1. **Netzwerk** wählen, auf dem deine Position liegt (Base, OP Mainnet, Arbitrum, Ethereum, Ink oder eine
   eigene RPC-URL). Ein eigener Zugang von Alchemy, QuickNode o. ä. ist zuverlässiger als die öffentlichen.
   Eigene Adressen müssen mit `https://` beginnen. `http://` nimmt die App nur für eine eigene Node im
   Heimnetz an (z. B. `http://192.168.1.20:8545`), weil sonst jemand im selben WLAN dem Bot falsche Preise
   unterschieben könnte.
2. **Privaten Schlüssel** des Bot-Kontos einfügen. Oder unter „Seed-Phrase“ die Wörter eingeben,
   „Konten anzeigen“ tippen und das Konto wählen. Die Adressen stehen dabei, vergleiche sie mit MetaMask.
3. „Speichern und weiter“.

### Positionen und Modus

Die Nummer einer Position steht auf aero.xyz bei der Position (z. B. `#12345`). Eintragen und
„Hinzufügen“. Ungestakte Positionen findet auch „Ungestakte Positionen der Wallet suchen“. Du kannst
beliebig viele Positionen hinzufügen. Jede hat einen eigenen **Modus**:

- **Aus:** Der Bot lässt sie in Ruhe.
- **Nur beobachten** (so startet jede Position): Der Bot prüft und schreibt ins Protokoll, was er tun würde,
  sendet aber nichts.
- **Automatisch:** Der Bot rebalanced und compoundet selbst. Lass ihn vorher eine Weile beobachten.

„Jetzt neu aufstellen“ rebalanced sofort, auch wenn die Position gerade im Bereich ist.

„Position entfernen“ nimmt sie nur aus der App, auf der Chain bleibt sie, wie sie ist. Ist bei ihr gerade
ein Rebalance oder Compound nicht fertig, warnt die App: Wer dann „Trotzdem entfernen“ wählt, findet die schon
abgezogenen Tokens im Wallet, der Bot kümmert sich nicht mehr darum. Besser erst fertig laufen lassen.

Dasselbe gilt, wenn du mitten in einem Rebalance oder Compound eine Position von „Automatisch“ auf „Aus“
oder „Nur beobachten“ stellst oder den Bot ganz ausschaltest: Die App fragt nach, denn der Vorgang bleibt
dann stehen, und die schon abgezogenen Tokens liegen im Wallet, bis der Bot wieder automatisch läuft.

### Im Hintergrund laufen lassen

Oben in der App **„Bot im Hintergrund“** einschalten. Dann läuft ein Hintergrunddienst mit einer festen
Benachrichtigung, und Android weckt den Bot im eingestellten Intervall: bei geschlossener App, bei
gesperrtem Bildschirm und nach einem Neustart des Handys. Die Benachrichtigung zeigt nach jeder Prüfung den
Stand, z. B. „2 Positionen · alle im Bereich · APR 383 % · geprüft 14:05“.

Unter dem Schalter stehen die Berechtigungen, die der Bot dafür braucht, jeweils mit einem Knopf, der direkt
zur passenden Einstellung führt:

| Berechtigung | Wozu |
|---|---|
| Benachrichtigungen | Meldungen zu Rebalance, Compound und Fehlern, und die Anzeige des laufenden Dienstes |
| Akku-Optimierung aus | sonst beendet Android den Bot im Standby |
| Genaue Weckzeiten | Prüfung pünktlich im Intervall |
| Handy wach halten (optional) | reagiert auch im Tiefschlaf sofort, braucht aber deutlich mehr Akku |

Bei Xiaomi, Samsung, Huawei, Oppo & Co. zusätzlich in den App-Einstellungen unter Akku „Keine
Einschränkungen“ wählen und „Autostart“ erlauben, falls es das gibt. Die App braucht Internet über WLAN
oder mobile Daten. Ist die Verbindung weg, versucht sie es bei der nächsten Prüfung wieder. Ein
angefangener Rebalance geht danach an derselben Stelle weiter.

### Range und APR

In jeder Position zeigt **„APR live“** die APR wie auf aero.xyz: **AERO-Rewards** (gibt es nur gestaked) und
**Gebühren** (gibt es nur ungestaked). Was die Position gerade verdient, ist hervorgehoben, dazu etwa der
Betrag pro Tag. Die Werte werden alle 30 Sekunden neu gelesen, solange die App offen ist, und sofort mit ↻.

„Range & APR“ öffnet die Range-Einstellung:

- Vorschläge **±0,5 %, ±1,5 %, ±3,5 %** und deine Start-Range, jeweils mit AERO- und Gebühren-APR. Die
  Tabelle aktualisiert sich alle 20 Sekunden.
- **Eigene Werte** für unten und oben, z. B. −10 % / +10 % oder −2 % / +5 % (Schnellwahl ±0,5 / 1,5 / 3,5 / 10 %).
  Die APR dazu erscheint als Zeile „Eingabe“.
- **Wie beim Start** (Standard): Jeder Rebalance nimmt dieselbe ±-Spanne wie die Position beim Hinzufügen.
  **Manuell:** Ab dem nächsten Rebalance gilt die gewählte Spanne.
- **Erträge:** staken (AERO-Rewards), nicht staken (Handelsgebühren) oder automatisch so wie bisher.

Die APR ist eine Schätzung: Sie rechnet mit den Emissionen und Gebühren der letzten 24 Stunden und mit der
Liquidität und den Kursen von jetzt. Sie gilt nur, solange der Preis in der Range bleibt. Je enger die
Range, desto höher die APR, aber desto öfter wird rebalanced, und jeder Rebalance kostet (siehe unten).

### Auto-Compound

In den „Einstellungen“ der Position: **spätestens alle 24 h** (oder alle 1 bis 12 h, oder aus). Von selbst
compoundet der Bot nur, wenn es sich lohnt (Erträge mindestens doppelt so viel wert wie das Gas). Gibt es für
die Tokens keinen Dollarkurs, compoundet er nach Plan. „Jetzt compounden“ macht es sofort, auch bei kleinen
Beträgen. Verlässt der Preis während des Compounds die Range, zahlt der Bot ohne Tausch ein, was passt; der
Rest bleibt im Wallet und fließt in den nächsten Rebalance.
Bei gestakten Positionen wartet er das Ende der Mindest-Stakezeit ab, sonst würden die Rewards verfallen.
In den Einstellungen der Position stehen auch die Wartezeit vor dem Rebalance und die Slippage.

### Gewinn und Verlust

Für jede Position und für alle zusammen: **1 Tag, 1 Woche, 1 Monat, 1 Jahr und gesamt**, in Dollar und
Prozent. Gerechnet wird die Wertänderung einschließlich Kursänderung, Gebühren und Rewards, abzüglich Gas.
Ein Sternchen heißt: Die Position ist jünger als der Zeitraum, gezählt wird seit Beginn der Aufzeichnung.
„Verlauf“ listet die letzten Rebalances und Compounds, das „Protokoll“ jeden Schritt.

### Sicherheit

- Der private Schlüssel liegt **verschlüsselt** auf dem Handy: AES-256 mit einem Schlüssel im
  Android-Keystore, der das Gerät nicht verlassen kann. Er ist von Backups ausgenommen und lässt sich in der
  App weder anzeigen noch exportieren. Die Seed-Phrase wird nie gespeichert.
- Während der Eingabe sperrt die App Screenshots und Bildschirmaufnahmen.
- Die App verbindet sich nur mit der RPC-Adresse deines Netzwerks und, wenn eingerichtet, mit Telegram.
  Die Oberfläche selbst hat keinen Internetzugang.
- **Einstellungen → „Wallet entfernen“** löscht Schlüssel, Positionsdaten und Protokoll vom Handy. Die
  Positionen auf der Chain bleiben, wie sie sind.
- Ist der Schlüssel beim Start einmal nicht lesbar (das Android-Keystore ist z. B. direkt nach einem Update
  noch nicht bereit), bleibt der Bot eingeschaltet und versucht es alle 5 Minuten erneut. Klappt es dauerhaft
  nicht, die Wallet neu eintragen. Ein angefangener Rebalance geht danach weiter.
- Ein offener Rebalance gehört zu genau einer Wallet und einem Netzwerk. Trägst du mittendrin eine andere
  Wallet oder ein anderes Netzwerk ein, hält der Bot die Position mit einem Hinweis an, statt fremde Schritte
  weiterzuführen.
- Wer dein entsperrtes Handy hat, kann den Bot bedienen, aber weder den Schlüssel auslesen noch Geld an
  andere Adressen schicken. Nimm trotzdem ein eigenes Konto nur für den Bot.

### Grenzen

- **Nur Android** (ab Android 8). Auf dem iPhone lässt Apple keine App dauerhaft im Hintergrund laufen und
  selbst Transaktionen senden. Für iPhone-Nutzer ist der Bot auf einem Rechner die Lösung.
- Im Tiefschlaf (Doze) entscheidet Android, wann Apps aufwachen. Mit „Akku-Optimierung aus“ und „Genaue
  Weckzeiten“ klappt es meist im Intervall, im ungünstigsten Fall alle 10 bis 15 Minuten. Mit „Handy wach
  halten“ sofort.
- Ist das Handy aus oder ohne Netz, passiert nichts. Wer es völlig ausfallsicher braucht, nimmt den Bot auf
  einem Server.

### Selbst bauen

Voraussetzungen: Node.js 20.12 oder neuer, JDK 17 und das Android-SDK (Plattform 35, Build-Tools 35).

```bash
cd aero_rebalancer
npm ci
cd android
echo "sdk.dir=/pfad/zum/android-sdk" > local.properties
./gradlew assembleRelease
```

Die APK liegt dann in `android/app/build/outputs/apk/release/`. Die Oberfläche (`npm run build:web`) wird
dabei mitgebaut. Zum Signieren eine Datei `android/keystore.properties` anlegen. Sie gehört nicht ins
Repository:

```properties
storeFile=/pfad/zu/aero-bot-release.jks
storePassword=…
keyAlias=aerobot
keyPassword=…
```

Updates lassen sich nur mit **demselben** Keystore installieren. Geht er verloren, muss die App deinstalliert
und neu eingerichtet werden.

## Bot auf einem Rechner (Kommandozeile)

### Was du brauchst

- Einen Rechner, der **rund um die Uhr läuft**: einen kleinen Server (VPS, ab ca. 5 € im Monat),
  einen Raspberry Pi oder einen PC ohne Energiesparmodus. GitHub Actions eignet sich nicht,
  geplante Läufe starten dort oft Stunden zu spät.
- **Node.js 20.12 oder neuer** (am besten die aktuelle LTS-Version von [nodejs.org](https://nodejs.org)).
- Eine Position auf **aero.xyz**. Alte Positionen von Aerodrome oder Velodrome laufen über die alten
  Verträge und müssen zuerst auf aero.xyz migriert werden. Für die findet der Bot sonst nichts.
  (Das gilt auch für die App.)

### Einrichten in 6 Schritten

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

### Dauerhaft laufen lassen

Auf einem Linux-Server geht das am einfachsten mit **pm2**, das den Bot nach Abstürzen und Neustarts
des Servers automatisch wieder startet:

```bash
npm install -g pm2
pm2 start npm --name aero-bot -- start
pm2 save
pm2 startup          # zeigt einen Befehl an, den du einmal ausführst
pm2 logs aero-bot    # Log ansehen
```

Ist die RPC beim Start noch nicht erreichbar (etwa direkt nach einem Neustart des Servers), versucht der
Bot es im Prüfintervall weiter, statt sich zu beenden. Nur bei einer falschen Einstellung hört er auf (mit
Exit-Code 1).

Auf einem Windows-PC: Fenster mit `npm start` offen lassen und den Energiesparmodus abschalten.

Es darf **immer nur ein Bot pro Position** laufen, auch nicht Rechner und App gleichzeitig. Auf demselben
Rechner verhindert der Bot einen zweiten Start selbst.

Beenden mit **Strg+C**: Der Bot schließt den laufenden Schritt sauber ab. Mitten im Rebalance
unterbrochen? Einfach wieder starten, er macht weiter. Lösche `zustand.json` nicht, solange ein
Rebalance offen ist.

### Alle Einstellungen

| Einstellung | Standard | Bedeutung |
|---|---|---|
| `RPC_URL` | – | Zugang zur Chain, z. B. `https://mainnet.base.org` |
| `PRIVATE_KEY` | – | Privater Schlüssel des Bot-Kontos |
| `TESTMODUS` | `ja` | `ja` = nur beobachten und Pläne zeigen, `nein` = wirklich handeln |
| `POSITION_ID` | leer | Nummer der Position; leer = automatisch suchen |
| `POOL_ADRESSE` | leer | grenzt die automatische Suche auf einen Pool ein (findet dann auch gestakte Positionen) |
| `RANGE_BREITE_PROZENT` | leer | Range beim Rebalance: ±x % um den Preis; leer = dieselbe ±-Spanne wie beim Start |
| `AUTO_COMPOUND_STUNDEN` | `24` | spätestens so oft Erträge wieder einzahlen (`0` = aus) |
| `WARTEZEIT_MINUTEN` | `5` | so lange muss die Position aus dem Bereich sein, bevor der Bot handelt |
| `SLIPPAGE_PROZENT` | `0,5` | erlaubte Preisabweichung beim Tauschen und Ein-/Auszahlen |
| `PRUEF_INTERVALL_SEKUNDEN` | `30` | wie oft der Preis geprüft wird |
| `MAX_REBALANCES_PRO_TAG` | `6` | höchstens so viele Rebalances in 24 Stunden (`0` = kein Limit) |
| `MAX_GASPREIS_GWEI` | `1` | bei höherer Base-Fee wartet der Bot (`0` = egal); auf Ethereum höher setzen |
| `STAKEN` | `auto` | `auto` = wie die alte Position, `ja` = immer staken, `nein` = nie |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | leer | Telegram-Nachrichten |
| `ZUSTAND_DATEI` | `zustand.json` | hier merkt sich der Bot, woran er gerade arbeitet |
| `SWAP_PRIORITY_FEE_GWEI` | `0` | Priority-Fee für Swaps; `0` bedeutet 1 wei (siehe unten) |
| `AERO_TOKEN_ADRESSE` | je Chain | Token, in dem die Gauges auszahlen; nur in Sonderfällen nötig |

## Nachrichten per Telegram (optional)

1. In Telegram `@BotFather` anschreiben, `/newbot` senden, Namen vergeben. Du bekommst einen **Token**.
2. Deinem neuen Bot irgendeine Nachricht schicken.
3. Im Browser `https://api.telegram.org/bot<TOKEN>/getUpdates` öffnen (`<TOKEN>` ersetzen).
   Dort steht `"chat":{"id":123456789,...`. Das ist deine **Chat-ID**.
4. App: Einstellungen → Token und Chat-ID eintragen → „Speichern und Telegram testen“.
   Rechner: beides in die `.env` eintragen (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`) und neu starten.

Du bekommst dann Meldungen, wenn die Position aus dem Bereich läuft, wenn ein Rebalance oder Compound
startet und fertig ist, und wenn etwas schiefgeht.

## Was du wissen solltest

- **Rebalancen kostet Geld.** Bei jedem Rebalance fallen Gas, die Swap-Gebühr des Pools und etwas
  Preiswirkung an. Und wer nach einer Kursbewegung umschichtet, macht den „impermanent loss“ endgültig.
  Je enger der Bereich, desto öfter wird rebalanciert. Ein etwas breiterer Bereich ist oft günstiger.
- **Gestaked oder nicht:** Gestakte Positionen bekommen AERO-Rewards statt Handelsgebühren. Der Bot tauscht
  die AERO beim Rebalance und beim Compound in die Pool-Tokens und legt sie wieder an. AERO, das vorher
  schon im Wallet lag, fasst er nicht an.
- **Mindest-Stakezeit:** Wer kurz nach dem Staken wieder entstaked, verliert die bis dahin verdienten AERO.
  Der Bot wartet das Ende dieser Frist ab, wenn sich das Warten lohnt.
- **MEV-Steuer:** Aero kann auf Swaps mit hoher Priority-Fee eine Zusatzgebühr erheben. Der Bot sendet
  Swaps deshalb mit 1 wei Priority-Fee. Wird so ein Swap nicht aufgenommen, nimmt er beim nächsten Mal
  die übliche Fee.
- **Kleine Reste** (meist weit unter 1 % der Position) bleiben im Wallet und fließen in den nächsten Rebalance.
- **Keine Garantie.** Smart Contracts, Börsen und dieser Bot können Fehler haben. Nutze nur Geld, dessen
  Verlust du verkraften kannst, und lass ihn zuerst nur beobachten.

## Wenn etwas nicht klappt

| Meldung | Was tun |
|---|---|
| „Keine Position gefunden“ | Nummer der Position angeben. Gestakte Positionen findet die automatische Suche nicht (am Rechner nur mit `POOL_ADRESSE`). |
| „Mehrere Positionen gefunden“ | Die gewünschte Nummer als `POSITION_ID` eintragen. |
| „Position … gibt es im Aero-Position-Manager nicht“ | Alte Aerodrome-/Velodrome-Position: zuerst auf aero.xyz migrieren. Oder das Netzwerk bzw. die `RPC_URL` gehört zur falschen Chain. |
| „gehört nicht zur Wallet“ | Der Schlüssel gehört zu einem anderen Konto als die Position. |
| „Gas gerade zu teuer“ | Der Bot wartet. Ist das dauerhaft so, die Gas-Grenze erhöhen (`MAX_GASPREIS_GWEI` bzw. App-Einstellungen). |
| „Tageslimit erreicht“ | Der Preis schwankt stark. Abwarten oder eine breitere Range wählen. |
| „Rebalance angehalten“ | Nach 5 Fehlern in Folge stoppt der Bot (fehlgeschlagene Transaktionen, Ablehnungen der Chain). Häufigste Ursache: kein ETH mehr für Gas. Ursache beheben und neu starten bzw. in der App „Fortsetzen“, er macht an derselben Stelle weiter. |
| „… kommt seit 15 Versuchen nicht weiter, das Netzwerk antwortet nicht“ | Kein Internet, oder die RPC ist überlastet. Ausfälle des Netzwerks halten den Bot nie an, er versucht es von selbst weiter. Passiert das oft, eine eigene RPC-URL (Alchemy, QuickNode o. ä.) eintragen. |
| „Der Bot läuft schon“ | Es läuft bereits ein Bot mit derselben Zustandsdatei. |
| App prüft im Standby nicht | Berechtigungen oben in der App prüfen; bei Xiaomi, Samsung & Co. den Hersteller-Hinweis befolgen. |
| Update lässt sich nicht installieren | Die neue APK ist mit einem anderen Schlüssel signiert. Alte App deinstallieren (löscht Schlüssel und Einstellungen) und neu einrichten. |
| „Rebalance offen, der zu Wallet … gehört“ | Ein angefangener Rebalance stammt von einer anderen Wallet oder einem anderen Netzwerk. Zurückwechseln und fertig laufen lassen, oder die Position entfernen und neu hinzufügen. |

Am Rechner eine andere Position übernehmen: `POSITION_ID` ändern und neu starten. Das geht nur, wenn
gerade kein Rebalance offen ist.

## Für Entwickler

```bash
npm test            # Unit-Tests (Range-, Swap-, APR- und Gewinn/Verlust-Rechnung, Einstellungen, ABI-Abgleich)
npm run check       # TypeScript-Typprüfung
npm run build:web   # Oberfläche der App bauen (dist/web, wird ins Android-Projekt kopiert)
```

Aufbau der App: Oberfläche und Bot-Kern (dieselben TypeScript-Dateien wie beim Rechner-Bot, `src/app/`
plus `src/rebalancer.ts`) laufen in einer WebView ohne eigenen Netzzugang (Content-Security-Policy
`connect-src 'none'`). Netzwerk, Speicher, Schlüssel-Tresor, Weckalarme und Hintergrunddienst kommen aus
dem Java-Teil in `android/app/src/main/java/de/aerobot/rebalancer/`.

`test/aero-abi-snapshot.json` enthält die Funktionssignaturen aus den kompilierten Aero-Verträgen;
`test/abi.test.ts` prüft, dass der Bot genau diese aufruft. Neu erzeugen (nach `e2e/vorbereiten.sh`):
`npx tsx e2e/abi-snapshot.ts`.

**Test gegen die echten Aero-Verträge** (lokal, ohne echtes Geld): `e2e/vorbereiten.sh` lädt die
Aero-CL-Verträge ([dromos-labs/metadex-slipstream-public](https://github.com/dromos-labs/metadex-slipstream-public),
Stand des Starts) und kompiliert sie mit [Foundry](https://getfoundry.sh). `npm run e2e` startet dann eine
lokale Chain mit Pool, Gauge, Gauge-Tape, Position-Manager, Router und Quoter und spielt durch:

- gestakte Position läuft nach oben aus dem Bereich: Entstaken, Abziehen, Tauschen, Neuanlegen, Staken
  über das echte Startkommando, inklusive Warten auf die Mindest-Stakezeit;
- ungestakte Position läuft nach unten aus dem Bereich, der Bot „stürzt“ zweimal mitten im Rebalance ab
  (vor dem Senden und direkt nach dem Swap) und macht danach korrekt weiter;
- eine signierte Transaktion geht verloren, der Bot erkennt das, prüft nach einer Minute noch einmal
  (eine nachhinkende Node könnte sie sonst fälschlich als verloren melden) und sendet den Schritt dann neu;
- `npm run status` zeigt den Plan, ohne etwas zu senden;
- Auto-Compound einer ungestakten Position: Gebühren einsammeln, tauschen, in dieselbe Position einzahlen;
- die Position wird mitten im Rebalance von Hand aufgelöst, der Bot bricht ab, ohne etwas anzufassen;
- die Position wird mitten im Compound an eine andere Wallet geschickt bzw. auf der Website geschlossen: der
  Bot bricht ab und zahlt nichts in die fremde Position ein, die eingesammelten Gebühren bleiben als Rest;
- die alte Position wird nach dem Abziehen geschlossen, während der Bot „abgestürzt“ ist: nach dem Neustart
  legt er die neue Position trotzdem fertig an.

Geprüft wird jeweils auch, dass fremdes Guthaben im Wallet unangetastet bleibt und die Reste stimmen.

**Test der App** (`npm run test:app`, braucht zusätzlich Playwright mit Chromium): Die gebaute Oberfläche
läuft in Chromium, der Java-Teil wird durch einen Platzhalter ersetzt, die Chain ist dieselbe lokale wie oben.
Durchgespielt werden Einrichtung mit falschem Schlüssel und mit Seed-Phrase (Konto 3), Position hinzufügen
mit APR live, Range-Dialog mit APR je Range und eigener Eingabe, Modus „Automatisch“, ein automatischer
Rebalance mit Staken, ein Compound mit AERO-Tausch, Neustart der App und „Wallet entfernen“.
Screenshots landen im Ordner aus `SCREENSHOTS`.

Factory-Registry, Voter und Voting-Rewards stammen aus anderen Aero-Repositories und sind im Test durch
einfache Platzhalter (`e2e/Mocks.sol`) ersetzt, ebenso das Pool-Tape, dessen Quelltext nicht öffentlich ist.

Verwendete Verträge (auf allen Aero-Chains gleich, laut `deployment-addresses/cl-*.json` im Aero-Repository):

| Vertrag | Adresse |
|---|---|
| Position-Manager (NFT „AERO-CL“) | `0x4857DB576eE0e45F10525eC59527BfD10beeC60b` |
| Swap-Router | `0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418` |
| Metaquoter | `0x1dDfeC5058180C207F55BB77D95AcDd0d8227868` |
