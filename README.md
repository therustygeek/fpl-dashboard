# FPL Command Centre

Personal FPL analytics dashboard. Zero dependencies, Node 18+.

    node server.js        # then open http://localhost:3000   (PORT=4000 node server.js to change)

Enter your manager ID (or paste your team URL). Everything is fetched server-side from the official FPL API and cached
(bootstrap 5m, fixtures 10m, entry/picks 2m, history/transfers 5m, live 1m). On failure the last cached copy is served and
flagged as stale; HTTP 429 triggers a 30s back-off.

Tabs: Overview, Squad, Captain, Transfers, Fixtures, Prices, History, Data & fallback (snapshot download/upload, manual squad entry).

## What is real vs estimated
- Real (API): squad, captain, bank, value, ranks, history, chips used, prices, ownership, FPL `ep_next`, form, FDR, fixtures.
- Estimated (labelled): free transfers (simulated from history), chips available (assumes 2 sets: GW1-19 / GW20-38),
  sell prices for players from your initial squad.
- Not available: price-change predictions; xG-type stats if the API omits them (shown as "n/a").
- Transfer/captain "model score" weights are at the top of `public/app.js` (`W`). It is a ranking aid, not a forecast.
- The captain shown is from your last saved GW picks; pending transfers are applied to the squad.
