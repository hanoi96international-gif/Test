# Übergabe an die nächste Session (Stand 14.12.2026)

Diese Datei beschreibt den Zwischenstand, damit eine neue Session ohne Vorwissen weitermachen kann.
Nach Abschluss der Arbeit kann sie gelöscht werden.

## 1. Stand

**Fertig und beim Nutzer:** APK 1.0.4 (versionCode 5), Signatur-SHA-256
`62b408a0a99283f3b789d3168d938ee03c32f14e42bf47bf69edee690211f556`.
- Download: https://github.com/hanoi96international-gif/Trading-bot-/raw/main/release/aero-bot.apk
- Stand der Tests bei 1.0.4: alle grün (57 Unit-Tests, E2E-Szenarien A–I, App-Test 12/12, Lint 0 Fehler).
- `Trading-bot-` `main` = Stand 1.0.4. Daran nichts ändern, bis 1.1.0 fertig ist (der Download-Link zeigt darauf).

**In Arbeit:** Umbau für mehrere Chains und ein eingebauter Browser für aero.xyz.
- Liegt im Branch `claude/zealous-newton-a3p57r` (Repo `Test`) und im Branch `wip-mehrere-chains` (Repo `Trading-bot-`).
- **Der Build bricht derzeit ab:** `src/app/engine.ts`, `src/app/ui.ts` und `test/settings.test.ts` nutzen noch das alte
  Einstellungsformat. Das ist der nächste Schritt (Abschnitt 5).

## 2. Auftrag des Nutzers (wörtlich, nach dem ersten Test von 1.0.4)

> Das einloggen mit der wallet mit den seed phrases hat geklappt. Aber die App ist lange nicht mehr fertig.
> Die App muss einen internen Browser haben womit man sich bei aero.xyz anmelden kann und auch Positionen eröffnen kann.
> Nach dem man die angelegt hat muss diese in der App angezeigt werden mit den Optionen wie man rebalancen möchte und
> dann soll alles automatisiert laufen. Base ist nicht die einzige blockchain. Robinhood, ethereum etc sind auch Pools
> auf aero.xyz

Screenshot dazu: Die App läuft auf einem Xiaomi-Handy. Die Wallet ist per Seed-Phrase eingerichtet und mit Base
verbunden, hat aber nur sehr wenig ETH für Gas. Die Akku-Optimierung ist noch an, eine Position gibt es noch nicht.

Frühere Wünsche gelten weiter: Bei jedem Rebalance die Range vom Start behalten (±X %), außer der Nutzer stellt sie
von Hand um. Auto-Compound spätestens alle 24 h. Gewinn/Verlust für 1 Tag, 1 Woche, 1 Monat, 1 Jahr und gesamt.
APR wie auf aero.xyz, live. Alles läuft im Hintergrund. Alles in `Trading-bot-` sichern.

## 3. Geprüfte Fakten

Chains (Quelle: github.com/ethereum-lists/chains, `_data/chains/eip155-<id>.json`):

| Chain | ID | Öffentliche RPC | Explorer | Gas |
|---|---|---|---|---|
| Base | 8453 | https://mainnet.base.org | https://basescan.org | ETH |
| Ethereum | 1 | https://ethereum-rpc.publicnode.com | https://etherscan.io | ETH |
| OP Mainnet | 10 | https://mainnet.optimism.io | https://optimistic.etherscan.io | ETH |
| Arbitrum | 42161 | https://arb1.arbitrum.io/rpc | https://arbiscan.io | ETH |
| Ink | 57073 | https://rpc-gel.inkonchain.com | https://explorer.inkonchain.com | ETH |
| Robinhood Chain | 4663 | https://rpc.mainnet.chain.robinhood.com | https://robinhoodchain.blockscout.com | ETH |
| Arc | 5042 | https://rpc.mainnet.arc.io | https://explorer.arc.io | USDC (18 Dezimalstellen nativ) |

- Aero entstand am 21.10.2026 aus Aerodrome und Velodrome. Die dApp läuft auf **app.aero.xyz**, die Startseite auf aero.xyz.
- Die Aero-CL-Verträge haben auf allen 7 Chains dieselben Adressen
  (`e2e/metadex-slipstream-public/deployment-addresses/cl-*.json`): Position-Manager `0x4857DB576eE0e45F10525eC59527BfD10beeC60b`,
  Router `0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418`, Quoter `0x1dDfeC5058180C207F55BB77D95AcDd0d8227868`.
- Der Gauge hat keinen `rewardToken()`-Getter. Auf Robinhood Chain und Arc lernt der Bot den Reward-Token deshalb weiter
  erst beim ersten Entstaken.
- Wie aero.xyz Wallets verbindet, ist **nicht** recherchiert. Deshalb ist geplant, beides anzubieten: EIP-6963 und
  `window.ethereum` (mit `isMetaMask: true` für Kompatibilität).

## 4. Schon umgesetzt (im WIP-Commit)

- `src/chains.ts` (neu): Liste der 7 Chains mit RPC, Explorer und Gas-Token. Je Chain auch `lowGasWei` (Warngrenze) und
  `maxGasGwei` (Standard für die Gas-Grenze: Ethereum 5, Arc 0 = keine Grenze, sonst 1). Dazu `chainInfo`, `chainName`,
  `txLink` und `gasSymbol`.
- `src/chain.ts`: nutzt `chains.ts`. `CHAIN_NAMES` und `EXPLORERS` sind entfernt; `engine.ts` importiert `CHAIN_NAMES` noch
  und muss umgestellt werden.
- `src/app/settings.ts`: Einstellungen Version 2.
  - `AppSettings`: `chains` (je Chain eigene `rpcUrl` und `maxGasGwei`), `browserChainId` und `legacy`. `legacy` ist nur
    gesetzt, wenn in 1.0 eine eigene RPC-URL eingetragen war; die Engine fragt dann einmal die Chain-ID ab und ruft
    `resolveLegacy(settings, chainId)` auf. `rpcUrl` und `maxGasGwei` gibt es global nicht mehr, `NETWORKS` ist entfernt.
  - `SlotSettings`: `chainId` und `neu` (die App hat die Position selbst gefunden, der Nutzer hat noch nichts eingestellt).
  - `newSlot(positionId, chainId)` vergibt die ID `pos-<chainId>-<nr>`. Positionen aus 1.0 behalten `pos-<nr>`.
  - Migration von Version 1: `fromVersion1`.
  - Neue Hilfsfunktionen: `supportedChains`, `isSupportedChain`, `rpcUrlOf`, `maxGasOf` und `applyChainPatch`.
    `applySlotPatch` kennt jetzt `neu: false`.
  - `ContractSettings.testChains` (Chain-ID → RPC) ist nur für Tests mit lokalen Chains gedacht. Ist es gesetzt, gelten
    nur diese Chains.

## 5. Nächste Schritte (in dieser Reihenfolge)

### 5.1 `src/app/engine.ts`: eine Verbindung je Chain

- `Conn` je Chain: `id`, `key`, `url`, `provider` (`PostRpcProvider`), `reconnect`, `balance`, `error`, `reported` und
  `lowBalanceWarned`. Gespeichert in `Map<chainId, Conn>`.
- `connect(conn)` darf nur innerhalb von `exclusive` laufen, weil es die Provider der Bots ersetzt.
  - Es fragt die Chain-ID der URL ab (`fetchChainId`). Passt sie nicht: klare Fehlermeldung.
  - Danach `slot.bot = undefined` für die Slots dieser Chain.
- `cycle()`:
  - zuerst `legacy` auflösen;
  - dann je Chain (Chains der Positionen plus `browserChainId` für die Guthaben-Anzeige): verbinden, Guthaben lesen,
    Warnung bei wenig Gas (`lowGasWei`, `gasSymbol`), Slots prüfen;
  - ein Fehler auf einer Chain darf die anderen nicht aufhalten.
- `createBot(slot)` nimmt den Provider und die Chain-ID der Chain des Slots.
- `status()` bekommt neu `chains[]` (Name, Guthaben, Gas-Token, verbunden, Fehler) und je Slot `chainId` und `chainName`.
  Die alten Felder `chainId`, `chainName` und `ethBalance` auf oberster Ebene fallen weg.
- `addPosition(nr, chainId?)` ohne Chain prüft alle Chains parallel:
  - `positions(id)`: Bei Revert „ID“ gibt es die Position auf dieser Chain nicht.
  - Danach `ownerOf`. Gehört sie dem Nutzer nicht direkt, über `factory.getPool` → `pool.gauge` → `stakedContains`
    prüfen, ob sie für ihn gestaked ist.
  - Genau eine Chain passt: dort hinzufügen. Mehrere: den Nutzer die Chain wählen lassen. Keine: Meldung, ob sie
    fremd ist oder nirgends existiert.
  - Dubletten nur auf derselben Chain prüfen.
- `findPositions()` sucht auf allen Chains parallel und gibt `{ found: [{id, chainId, chainName, pair, inRange}], problems }`
  zurück.
- `updateChain(chainId, patch)` nutzt `applyChainPatch`; ist die RPC neu, wird `conn.reconnect = true` gesetzt.
- Ebenso `setBrowserChain(chainId)`.

### 5.2 `src/app/ui.ts`

- **Einrichtung:** Netzwerk-Auswahl entfernen.
  - **Wichtig:** Den Satz „Die App kann weder Geld an fremde Adressen senden …“ ersetzen. Mit dem Browser stimmt er
    nicht mehr. Neu sinngemäß: „Der Bot selbst sendet nur an die Aero-Verträge. Im Browser unterschreibt die App nur,
    was du einzeln bestätigst.“
- **Kopfzeile:** Guthaben je Chain, z. B. „Base 0,0002 ETH · Arc 3,1 USDC“.
- **Positionskarte:** Chain-Name anzeigen; Gas mit `gasSymbol` statt „ETH“.
- **Karte „Position hinzufügen“:** Auswahl „Chain: automatisch / Base / …“. Die Suche läuft über alle Chains, der
  Treffer zeigt die Chain.
- **Großer Knopf „aero.xyz öffnen“:** `platform.openBrowser('https://app.aero.xyz')`.
- **Einstellungen:** je Chain RPC-URL und höchste Base-Fee. Die globalen Felder bleiben.
- **Neue Positionen (`neu: true`):** Beim Öffnen der App automatisch einen Einrichtungsdialog zeigen. Er erweitert den
  bestehenden `rangeDialog` um Compound und Modus. Speichern sendet
  `{range, stake, compoundHours, mode, neu: false}`.

### 5.3 `src/app/dapp.ts` (neu): Wallet für die Seite (EIP-1193)

- **Konten:**
  - `eth_requestAccounts` und `eth_accounts` liefern die Adresse (klein geschrieben).
  - `eth_chainId` und `net_version` liefern die aktuelle Browser-Chain.
- **Chain wechseln:** `wallet_switchEthereumChain` nur zu unterstützten Chains; sonst Fehler 4902. Danach das Ereignis
  `chainChanged` senden und `browserChainId` speichern. `wallet_addEthereumChain` mit einer bekannten Chain gilt als
  Wechsel.
- **Senden:** `eth_sendTransaction` nur nach Bestätigung.
  - Der Dialog zeigt Chain, Ziel (bekannte Verträge mit Namen, Token-Symbol), Funktion, Wert und maximale Gebühr.
    Funktionen dekodieren über ERC20, Position-Manager, Router und Gauge; z. B. „Freigabe: unbegrenzt USDC für …“.
  - Senden innerhalb von `exclusive`, damit die Nonce nicht mit dem Bot kollidiert.
  - EIP-1559: Gas und Fees der Seite übernehmen, sonst schätzen. Die Antwort ist der Hash; danach die Quittung
    beobachten (5.6).
- **Signieren:** `personal_sign` und `eth_signTypedData_v4` nur nach Bestätigung, mit lesbarem Inhalt. Stimmt die
  `chainId` der Domain nicht, ablehnen. `eth_sign` immer ablehnen.
- **Lesende Methoden:** Weiterleiten als rohe JSON-RPC-Anfrage an die RPC der Chain (Allowlist: `eth_call`,
  `eth_estimateGas`, `eth_getBalance`, `eth_blockNumber`, `eth_getTransactionReceipt`, `eth_getTransactionByHash`,
  `eth_getLogs`, `eth_gasPrice`, `eth_maxPriorityFeePerGas`, `eth_feeHistory`, `eth_getCode`,
  `eth_getTransactionCount`, `eth_getBlockByNumber` usw.). Die Fehlerobjekte samt `data` unverändert durchreichen.
- **Sonstiges:** `wallet_getPermissions` und `wallet_requestPermissions` beantworten; `wallet_sendCalls`,
  `wallet_getCapabilities` und `eth_subscribe` mit 4200 ablehnen.
- **Verbindung:** `main.ts` setzt `window.aeroApp.onDapp(id, origin, json)` und `onDappConfirm(id, ok)`. `device.ts`
  bekommt die Bridge-Methoden `dappAnswer(id, json)`, `dappConfirm(id, title, text, action)`, `dappEvent(name, json)`
  und `openBrowser(url)`.

### 5.4 `web/provider.js` (neu, reines ES2017, wird in die Seite gespritzt)

- EIP-1193-Provider mit `request`, `on` und `removeListener`, dazu die alten `send`, `sendAsync` und `enable`.
- `isMetaMask: true`, `isAeroBot: true`.
- EIP-6963: `eip6963:announceProvider` mit uuid, Name „Aero-Bot Wallet“, Icon als Data-URI und rdns
  `de.aerobot.wallet`; auf `eip6963:requestProvider` antworten.
- Nachrichten laufen über das von Android eingefügte Objekt `aeroWalletBridge` (`postMessage` und `onmessage`).
  Antworten tragen `{id, result | error}`, Ereignisse `{event, data}`.
- Beim Start den Zustand abfragen: Chain und Konto.

### 5.5 Android

- `app/build.gradle`: Abhängigkeit `androidx.webkit:webkit`, aktuelle Version von maven.google.com. versionCode 6,
  versionName 1.1.0.
- Neue Activity `BrowserActivity`:
  - Oberfläche: Leiste mit Schließen, Host, Chain und Neu-laden; Fortschrittsbalken; WebView mit JavaScript,
    DOM-Storage und Safe Browsing.
  - Provider: `WebViewCompat.addDocumentStartJavaScript(webView, providerJs, rules)` und
    `WebViewCompat.addWebMessageListener(webView, "aeroWalletBridge", rules, listener)` mit
    rules = `https://aero.xyz` und `https://*.aero.xyz`. Nur Nachrichten aus dem Hauptframe annehmen. Vorher die
    Features `DOCUMENT_START_SCRIPT` und `WEB_MESSAGE_LISTENER` prüfen; fehlen sie, um ein WebView-Update bitten.
  - Navigation: Nur aero.xyz und Subdomains bleiben im Browser, alles andere öffnet extern.
  - Zurück-Taste: erst `goBack`, sonst schließen.
- `EngineHost`:
  - hält die Engine-WebView am Leben, solange der Browser offen ist (`destroyIfIdle` beachten);
  - leitet Anfragen über `evaluate("window.aeroApp.onDapp(...)")` weiter;
  - puffert sie, bis die Seite geladen ist;
  - schickt Antworten an `JavaScriptReplyProxy.postMessage` (auf dem UI-Thread).
- `NativeBridge`:
  - `dappAnswer`, `dappEvent` und `openBrowser`;
  - `dappConfirm` zeigt einen nativen `AlertDialog` über dem Browser mit Bestätigen und Ablehnen. Abbrechen gilt als
    Ablehnen. Ist kein Browser offen, gleich ablehnen.
- Manifest: `BrowserActivity` eintragen (nicht exported).

### 5.6 Neue Positionen automatisch übernehmen

- Nach jeder gesendeten Browser-Transaktion die Quittung abfragen: alle 3 s, bis zu 15 min.
- Dann die NFT-Transfer-Logs des Position-Managers auswerten. Darin der Nutzer als `from` oder `to`; Mint heißt
  `from` = 0.
- Jede gefundene Token-ID prüfen wie in 5.1 (Liquidität > 0, gehört dem Nutzer, auch gestaked). Ist sie noch nicht
  verwaltet, mit `neu: true` und Modus „Nur beobachten“ hinzufügen.
- Danach eine Benachrichtigung schicken und dem Browser einen Hinweis zeigen: „Neue Position #… erkannt – jetzt
  einrichten?“ mit „Später“ und „Einrichten“. „Einrichten“ schließt den Browser, die App öffnet den Einrichtungsdialog.

### 5.7 Tests und Abschluss

- Unit-Tests anpassen bzw. neu:
  - `settings.test.ts`: Migration von v1, `applyChainPatch`, `neu`;
  - Chains;
  - dApp-Anfragen mit einem nachgebauten Provider.
- App-Test (`e2e/app-test.ts`):
  - zweite anvil-Chain mit `--chain-id 4663` auf eigenem Port; dieselben Deploys ergeben dieselben Adressen;
  - `vertraege.testChains` setzen;
  - eine nachgebaute aero.xyz-Seite in einem zweiten Playwright-Tab mit `web/provider.js` und einer Bridge, die über
    `exposeFunction` zur App-Seite weiterleitet;
  - dort Mint senden, Bestätigung prüfen, Übernahme und Einrichtungsdialog prüfen.
- README auf Deutsch ergänzen (Browser, Chains, Sicherheitshinweise).
- APK 1.1.0 bauen, Signatur prüfen, `release/` aktualisieren, sichern, Bericht an den Nutzer.

## 6. Werkzeuge (in einer neuen Session neu einrichten, der Scratchpad ist dann leer)

- **Node-Pakete:** `npm ci` in `aero_rebalancer`.
- **Prüfungen und Tests:**
  - `npx tsc --noEmit`
  - `npm test`
  - `npm run build:web`, danach `npm run test:app`
  - `npm run e2e`
- **Foundry** (`anvil`, `forge`) von github.com/foundry-rs/foundry/releases.
- **solc 0.7.6** von github.com/ethereum/solidity/releases (`solc-static-linux`).
- **Aero-Verträge:** `SOLC=<pfad> bash e2e/vorbereiten.sh` holt und kompiliert sie.
- **Umgebungsvariablen für E2E und App-Test:**
  - `ANVIL=<pfad zu anvil>`
  - nur für `test:app`: `SCREENSHOTS=<ordner> NODE_PATH=/opt/node-tools/node_modules`. Playwright und Chromium sind
    vorinstalliert, nicht neu installieren.
- **Android-SDK:**
  - Command-Line-Tools: `commandlinetools-linux-17093898_latest.zip` von dl.google.com.
  - Dann `sdkmanager --sdk_root=<sdk> "platforms;android-35" "build-tools;35.0.0"`.
- **Gradle** liegt unter `/opt/gradle`.
  - Build:
    `cd android && ANDROID_HOME=<sdk> /opt/gradle/bin/gradle --no-daemon -q -I <maven-mirror.gradle> clean assembleRelease lintRelease`.
    Erwartet: 0 Fehler und 5 bekannte Warnungen (ApplySharedPref, GradleDependency, OldTargetApi, StaticFieldLeak,
    WakelockTimeout). Der 403 von repo.gradle.org ist harmlos.
  - Inhalt von `maven-mirror.gradle` (nur für die Sandbox, weil repo.maven.apache.org dort mit 429 antwortet):
    ```groovy
    settingsEvaluated { settings ->
        [settings.pluginManagement.repositories, settings.dependencyResolutionManagement.repositories].each { repos ->
            repos.removeIf { it instanceof MavenArtifactRepository && (it.url.toString().contains('repo.maven.apache.org') || it.url.toString().contains('repo1.maven.org')) }
            repos.maven { url 'https://maven-central.storage-download.googleapis.com/maven2' }
        }
    }
    ```
- **APK prüfen:** `aapt2 dump badging` und `apksigner verify --print-certs` (beide in build-tools 35.0.0). Der Signer
  muss `CN=Aero-Bot` mit dem SHA-256 aus Abschnitt 1 sein.
- **Sichern:**
  - Commit auf `claude/zealous-newton-a3p57r`, `git push -u origin claude/zealous-newton-a3p57r`.
  - Spiegel: `git subtree split --prefix=aero_rebalancer -b trading-bot-export`, dann
    `git push trading-bot trading-bot-export:main`. Remote `trading-bot` =
    https://github.com/hanoi96international-gif/Trading-bot-.git.
  - **Nur wenn alles grün ist auf `main`**, sonst auf einen eigenen Branch.

## 7. Signierschlüssel (wichtig)

- Der Release-Schlüssel (`aero-bot-release.jks`, Alias `aerobot`) und `android/keystore.properties` sind **nicht** im Git.
  Das ist Absicht: Beide Repos sind öffentlich.
- Der Nutzer hat beide Dateien am Ende dieser Session bekommen und soll sie in der neuen Session hochladen. Dann:
  1. die `.jks` in den Scratchpad legen;
  2. `android/keystore.properties` daraus anlegen, `storeFile` auf den neuen Pfad setzen.
- Ohne denselben Schlüssel lässt sich 1.1.0 nicht als Update über 1.0.4 installieren. Der Nutzer müsste die App
  deinstallieren und die Wallet neu eintragen.
- Vor der Auslieferung immer prüfen, dass der SHA-256 aus Abschnitt 1 passt.

## 8. Regeln aus dem Verlauf

- **Sprache:**
  - Mit dem Nutzer Deutsch; Oberfläche, README und Log-Texte auch.
  - Code-Kommentare Englisch.
- **Commits:**
  - Keine Modellnamen.
  - Commits enden mit den Zeilen `Co-Authored-By: …` und `Claude-Session: …`, wie im System-Hinweis der Session
    angegeben.
- **Repos:**
  - Kein Pull Request ohne Auftrag.
  - Keine Geheimnisse ins Repo (.env, Schlüssel, Keystore). Beide Repos sind öffentlich.
  - Keine persönlichen Daten des Nutzers ins Repo.
- **Veröffentlichen:** Die Wallet-App nimmt Schlüssel entgegen, deshalb **nicht** als Artifact veröffentlichen.
- **Prüfen und berichten:** Der Nutzer erwartet gründliche Prüfung („Finde jeden Fehler“) und einen ehrlichen Bericht:
  was getestet ist, was nicht.
