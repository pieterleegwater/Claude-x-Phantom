# Live autotraden met je Phantom Perps-saldo — stappenplan (Mac)

## Hoe het werkt (en waarom zo)
- **Phantom Perps draait op Hyperliquid.** Je perps-saldo staat op Hyperliquid, gekoppeld aan het **Ethereum-adres van je Phantom-account**.
- Phantom biedt **geen eigen order-API** voor je bestaande Phantom Perps-account. De Phantom MCP-server maakt bij inloggen een **nieuwe, aparte agent-wallet** aan, zonder toegang tot je bestaande account. Hij logt in via de browser en bewaart zijn sessie lokaal. Hij is dus niet geschikt om onbeheerd op een server je eigen saldo te verhandelen.
- De officieel ondersteunde route voor een externe bot is de **Hyperliquid API-wallet** (agent). Die keur je één keer goed met je Phantom-wallet op app.hyperliquid.xyz.
  - Hij kan handelen, maar **niet opnemen of overboeken**.
  - Hij is **intrekbaar** en heeft een vervaldatum.
  - Je Phantom seed phrase en private key verlaten Phantom nooit.
- De bot handelt dus op **hetzelfde saldo** dat je in Phantom Perps ziet. Posities die de bot opent zie je ook in Phantom en op app.hyperliquid.xyz.
- Orders via de API-wallet lopen niet via Phantom, dus de Phantom-fee van 0,05% vervalt. Alleen de Hyperliquid-fee van 0,045% (taker) blijft.

## Stap 1 — Project op je Mac
```bash
# Node.js 22 (eenmalig): https://nodejs.org  of  brew install node@22
git clone https://github.com/pieterleegwater/Claude-x-Phantom.git   # of: cd Claude-x-Phantom && git pull
cd Claude-x-Phantom
git checkout claude/edgepilot-ai-trading-g5k0d9
git pull
npm ci
npm test          # alles moet slagen
npm run lint      # TypeScript-controle
```

## Stap 2 — Je Phantom Ethereum-adres
Phantom → je account → **Receive / Ontvangen** → **Ethereum** → kopieer het adres (`0x…`, 42 tekens). Dit is `HL_ACCOUNT_ADDRESS`. Het is publiek en geen geheim.

## Stap 3 — Intrekbare API-wallet aanmaken (minimale rechten)
1. Ga naar **https://app.hyperliquid.xyz** → **Connect** → kies **Phantom** (Ethereum). Controleer dat het getoonde saldo je Phantom Perps-saldo is.
2. Menu **More → API**. Naam: `edgepilot`. Klik **Generate**.
3. **Kopieer de private key** die getoond wordt. Dit is de key van de *API-wallet*, niet van Phantom. Hij wordt maar één keer getoond.
4. Klik **Authorize API Wallet**, kies een geldigheid (bijv. 30 dagen) en onderteken in Phantom.
5. Intrekken kan altijd via dezelfde pagina (**Remove**).

Deel deze key nooit, ook niet met mij, en zet hem niet in screenshots.

## Stap 4 — Controle op mainnet die alleen leest (geen orders)
```bash
cp .env.live.example .env.live
chmod 600 .env.live
open -e .env.live          # vul HL_ACCOUNT_ADDRESS en HL_AGENT_PRIVATE_KEY in, sla op
git check-ignore -v .env.live   # moet ".gitignore" tonen
npm run live:check
```
Het script blokkeert elk verzoek naar het order-endpoint (`/exchange`) en ondertekent niets. Het controleert:
- dat het account bestaat en dat de API-wallet goedgekeurd is (met vervaldatum);
- de accountmodus;
- saldo, vrije margin, spot-USDC;
- prijzen, posities, open orders en orderstatus;
- fills en de rate limit;
- of STOP ALL alles zou kunnen sluiten (zonder iets te versturen);
- een preview van de positiegrootte.

Het schrijft `live-check-report.md`. **Stuur mij dat rapport.** Er staan geen geheimen in.

Mogelijke blokkades die het rapport meldt:
- **USDC staat in spot in plaats van perps:** zet het in Phantom (Perps → Transfer) of op app.hyperliquid.xyz naar Perps.
- **Accountmodus is niet "default":** dan blijft live handelen geblokkeerd tot die modus gevalideerd is.
- **Open posities of orders:** sluit ze voor de eerste live-run.

## Stap 5 — Testnet-validatie (echte testnet-orders)
Volg `docs/TESTNET-VALIDATIE.md` (`npm run testnet:check`, daarna `npm run validate:testnet`). Gebruik daarvoor een aparte testnet-API-wallet, niet de mainnet-key uit stap 3.

## Lokaal live draaien (één commando)
Maak `.env.local` in de projectmap (staat in `.gitignore`):
```bash
cat > .env.local <<'EOF'
LIVE_TRADING_ENABLED=true
HL_ACCOUNT_ADDRESS=0x...jouw Phantom Ethereum-adres...
HL_AGENT_PRIVATE_KEY=0x...key van je Hyperliquid API-wallet...
ENGINE_ADMIN_TOKEN=kies-24-of-meer-willekeurige-tekens
EOF
chmod 600 .env.local
npm run live
```
Wat er gebeurt:
1. Controles die alleen lezen bij Hyperliquid (geen orders): het account bestaat, de API-wallet is goedgekeurd en niet verlopen, de accountmodus en het saldo zijn betrouwbaar, er is minstens $10,50 vrije margin, en er staan geen open posities of orders. Faalt er één, dan start live **niet** en zie je waarom.
2. Je typt `I ACCEPT LIVE TRADING RISK`. Daarna staat live aan, met automatisch handelen AAN.
3. Het dashboard start op http://localhost:3000/autopilot (log in met je `ENGINE_ADMIN_TOKEN`). De engine draait elke minuut en toont een statusregel in de terminal.
4. **Ctrl+C** stopt de engine. Open posities houden hun stop-loss op Hyperliquid. **STOP ALL** in het dashboard sluit alles.

Je Mac moet aan blijven en mag niet slapen terwijl de bot draait. Zet slapen uit, of start met `caffeinate -i npm run live`.
Alleen paper: `npm run live -- --paper`. Testnet: zet `HL_TESTNET=true` met testnet-sleutels.

## Stap 6 — Live via Netlify, bediend vanaf je telefoon (24/7, Mac mag uit)
1. Netlify → je site → **Site configuration → Environment variables → Add a variable** (scope: alle, of minimaal Functions + Runtime):
   - `ENGINE_ADMIN_TOKEN` = 24+ willekeurige tekens (bijv. `openssl rand -hex 24` op je Mac). Bewaar hem in je wachtwoordmanager.
   - `HL_ACCOUNT_ADDRESS` = je Phantom Ethereum-adres
   - `HL_AGENT_PRIVATE_KEY` = de key van je Hyperliquid API-wallet. Vink **Contains secret values** aan.
   - `LIVE_TRADING_ENABLED` = `true`
2. **Deploys → Trigger deploy → Deploy site.** Nieuwe variabelen werken pas na een nieuwe deploy.
3. Open op je telefoon **https://<jouw-site>.netlify.app/autopilot** → Settings → vul je `ENGINE_ADMIN_TOKEN` in → Save. Tip: zet de pagina op je beginscherm (Safari → Deel → Zet op beginscherm).
4. Op de kaart **"Go live with your Phantom Perps balance"** → **Run checks**. Alle regels moeten ✅ zijn. De controles lezen alleen en plaatsen geen orders.
5. Typ `I ACCEPT LIVE TRADING RISK` → **Go live**. Live en automatisch handelen staan aan. De engine draait op Netlify elke minuut, ook als je telefoon en Mac uit staan.
6. **STOP ALL** staat bovenaan het dashboard. Zie je "NOT yet confirmed", dan staat er wat nog openstaat; de engine probeert het elke minuut opnieuw.

Let op:
- **Scheduled functions** draaien alleen op de productie-deploy (de standaardbranch van je repo), niet op previews.
- **Draai niet tegelijk `npm run live` op je Mac en Netlify live.** Dat zijn twee aparte engines met elk hun eigen administratie.
- Controleer of de functie draait in Netlify → **Logs → Functions → engine-tick**. Daar zie je elke minuut een regel `[engine] ran=true …`.

## Beveiliging die altijd actief is in live
- **Validatiemodus:** maximaal 1x hefboom, 1 open positie, 0,5% risico per trade en 1% verlies per dag.
- Positiegrootte op basis van het echte saldo. Ongerealiseerde winst telt niet mee. Is er te weinig margin, dan wordt de positie kleiner of wordt de trade overgeslagen; een order wordt nooit geforceerd.
- Geen nieuwe trades als saldo- of positiedata niet betrouwbaar is: onbekende accountmodus, reconciliatieverschillen, een positie zonder stop, of een order die nog niet bevestigd is.
- **STOP ALL:** zet automatisch handelen uit, annuleert alle orders en sluit alle posities. Succes wordt pas gemeld als Hyperliquid 0 posities en 0 orders toont. De noodstop blijft actief, en is niet op te heffen, tot dat bevestigd is.
