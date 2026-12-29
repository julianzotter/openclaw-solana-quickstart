# ADR-001 — Q-ALG-1: Signal-Algorithmus für `trading/monitor.js`

| Feld | Wert |
|---|---|
| Status | **ESCALATED** — A1 Rangsieger, Validierungs-Gate **nicht bestanden** ⇒ keine Live-Freigabe |
| Version / Head | 1.3.0 / `95dedd01` (ESCALATE-Event, Entscheidung = ∅, R5a); 1.2.0 / `b045e1e9` (VALIDATE-Event); 1.1.0 / `94b27292` (`Q-ALG-1.ledger.json`, `verify() = true`; Bewertungs-JSONs nachträglich versioniert, vorher durch `.gitignore *.json` ausgeschlossen) |
| Router (R2) | QNT (3 Tag-Treffer) · OPS (2) · RSK (2, adversarial) |
| Replay | `python3 -I docs/decisions/run_q_alg_1.py` |

## Matrix-Zeile
| Q | K | Opt | B1 QNT | B2 OPS | B3 RSK | Ent | St |
|---|---|---|---|---|---|---|---|
| Q-ALG-1 | signal,risk,robust,impl | A0–A3 | A1:2.0:.55 | A1:2.0:.60 | A1:1.5:.55 | ∅ (A1 Rang 1) | ESCALATED |

## Aggregation (R5: Veto → Median je Kriterium → Σ Gewicht)
| Option | signal (0,3) | risk (0,3) | robust (0,2) | impl (0,2) | Σ | max. Streuung |
|---|---|---|---|---|---|---|
| A0 Status quo | 0 | 1 | 1 | 3 | 1,10 | 1 |
| **A1 Trend/TSMOM + ATR-Trail** | **2** | **2** | **2** | **2** | **2,00** | 1 |
| A2 Mean-Reversion | 0 | 1 | 1 | 2 | 0,90 | 1 |
| A3 ML-Klassifikator | 1 | 1 | 0 | 1 | 0,80 | 1 |

- Veto: keines (alle hard_ok = true). Marge A1 − A0 = 0,90 ≥ δ = 0,25. Streuung ≤ 1 ⇒ kein CONFLICT, keine Delphi-Runde.

## Entscheidung
**A1** — langsames Trend-Following (Donchian-/EMA-Breakout auf 6 h–1 d-Kerzen), volatilitätsskalierte Größe (Cap 50 USD), ATR-Trailing-Stop + fester Hard-Stop.

### Auflagen (aus allen 3 Bewertungen, unabhängig von der Option)
1. Exit-Bug: fixe 6 Decimals (`monitor.js:315`) → Decimals on-chain lesen.
2. `MAX_DAILY_LOSS` wird nie gelesen (`.env.example:30`) → implementieren.
3. `entryPrice` = DexScreener-Preis statt Fill (`monitor.js:225`) → Fill-Preis aus Swap.
4. Universum: liquide/verifizierte Tokens statt Trending-Liste; Token-Sicherheitsfilter (Mint-/Freeze-Authority, LP-Lock).
5. Preis-Ringpuffer persistieren (Warm-up) oder OHLCV-API (GeckoTerminal).

### Validierungs-Gate (vor Live-Betrieb)
- Evidenz für A1 stammt von CEX-Majors/Perps, **nicht** von Solana-DEX-Altcoins; keine Option hat positiven Erwartungswert nach 0,5–2 % Kosten nachgewiesen.
- Pflicht: Walk-forward-Backtest + ≥ 2 Wochen `DRY_RUN=true`; Abbruch, wenn Netto-Erwartungswert ≤ 0.

## Quellen (verifiziert via alphaXiv/Websuche)
- arXiv:2603.24625 Rug Pulls auf Solana · arXiv:2504.07132 SolRPDS · arXiv:2606.08232 Memecoin-Bot Solana
- arXiv:2606.00060 ML-BTC-Trading unter Kosten · arXiv:2608.21888 Mean-Reversion Krypto
- arXiv:2602.11708 Trend-Following + ATR-Trail (Preprint, optimistisch) · arXiv:2607.01550 Ende des kurzfristigen Trend-Following (Futures)
- arXiv:2510.14435 Krypto-Momentum (Querschnitt) · arXiv:2504.18055 Solana-Transaktionsfehler · arXiv:2209.05559 / DOI:10.21314/JCF.2016.322 Backtest-Overfitting
- DOI:10.1093/rfs/hhaa113 Liu & Tsyvinski 2021 · DOI:10.1016/j.finmar.2013.07.001 Kaminski & Lo 2014
- arXiv:2610.10149 nur **teilweise** gestützt (Honeypot-Schemes, BSC/ETH) — in RSK-Bewertung korrigiert (PATCH).

## Validierung (2026-12-07, Event `VALIDATE` v1.2.0)
Daten: GeckoTerminal-OHLCV 4 h (USD), 7 Tokens, Pools nur gegen SOL/USDC; 1324–1998 abgeschlossene Bars (2026-01/05 – 2026-12-07).
Parameter a priori (Donchian 20, EMA 50, ATR 14 × 3, Hard-Stop 10 %), keine Optimierung. Reproduktion: `cd trading && npm run backtest -- --costs 0,0.1,0.25,0.5,1,2`.
Zusammenfassung: [`Q-ALG-1.validation.json`](Q-ALG-1.validation.json).

| Kosten RT | A1 Ø Rendite | A1 Ø MDD | A1 +/7 | A0 Ø Rendite | A0 Ø MDD | A0 +/7 | B&H Ø Rendite | B&H Ø MDD | B&H +/7 |
| 0 % | -15.7 % | -29.0 % | 2/7 | 0.7 % | -34.7 % | 4/7 | -21.7 % | -69.6 % | 2/7 |
| 0.1 % | -17.1 % | -29.6 % | 1/7 | -9.3 % | -37.3 % | 2/7 | -21.8 % | -69.6 % | 2/7 |
| 0.25 % | -19.2 % | -30.6 % | 1/7 | -22.3 % | -41.2 % | 0/7 | -21.9 % | -69.6 % | 2/7 |
| 0.5 % | -22.6 % | -32.4 % | 1/7 | -39.7 % | -50.2 % | 0/7 | -22.1 % | -69.6 % | 2/7 |
| 1 % | -28.9 % | -35.7 % | 0/7 | -62.9 % | -66.6 % | 0/7 | -22.5 % | -69.6 % | 2/7 |
| 2 % | -39.9 % | -42.4 % | 0/7 | -84.7 % | -85.1 % | 0/7 | -23.3 % | -69.6 % | 2/7 |

| Token | Pool | Zeitraum | A1 (0,25 %) | n | MDD | A0 (0,25 %) | n | B&H |
| SOL | SOL / USDC | 2026-05-01 – 2026-12-07 | -6.1 % | 13 | -20.3 % | -2.3 % | 43 | -25.9 % |
| JUP | JUP / SOL | 2026-05-01 – 2026-12-07 | -44.8 % | 22 | -44.8 % | -24.7 % | 130 | 16.1 % |
| BONK | Bonk / SOL | 2026-05-01 – 2026-12-07 | -2.1 % | 12 | -17.9 % | -33.1 % | 89 | -68.1 % |
| WIF | $WIF / SOL | 2026-01-08 – 2026-12-07 | -32.2 % | 25 | -34.6 % | -26.3 % | 108 | -68.0 % |
| JTO | JTO / SOL | 2026-05-01 – 2026-12-07 | -46.5 % | 19 | -52.0 % | -26.5 % | 130 | -55.2 % |
| PYTH | PYTH / SOL | 2026-05-01 – 2026-12-07 | -9.6 % | 15 | -29.2 % | -29.4 % | 135 | -10.6 % |
| RAY | RAY / SOL 0.05% | 2026-04-30 – 2026-12-07 | 6.6 % | 18 | -15.7 % | -13.9 % | 101 | 58.3 % |

### Reale Round-Trip-Kosten (Jupiter-Quotes, 2026-12-07, ohne Netzwerk-/Priority-Fee)
| Token | 10 USD | 50 USD |
|---|---|---|
| SOL | 0,003 % | 0,009 % |
| JUP | 0,044 % | 0,048 % |
| BONK | 0,050 % | 0,049 % |
| WIF | 0,111 % | 0,196 % |
| JTO | 0,239 % | 0,645 % |
| PYTH | 0,110 % | 0,145 % |
| RAY | 0,030 % | 0,050 % |

⇒ Kostenannahme 0,5–2 % war für dieses Universum zu pessimistisch; realistisch ≈ 0,1–0,25 %.

### Befund
- Gate (Ø Netto-Rendite > 0 **und** ≥ 4/7 Tokens positiv bei 0,25 %): A1 = −19,2 %, 1/7 ⇒ **nicht bestanden**.
- A1 ist schon **brutto** negativ (−15,7 %, Profit-Faktor Ø 0,89, Trefferquote Ø 36,7 %, Exposure 17 %) ⇒ fehlende Signalqualität im Zeitraum, nicht Kosten.
- Literaturbasierter Score (A1 signal = 2) im Sample **nicht bestätigt**: bei ≤ 0,25 % Kosten A0-Proxy ≈ A1 (−22,3 % vs. −19,2 %); A1-Vorteil nur beim Risiko (Ø MDD −30,6 % vs. −41,2 % A0, −69,6 % B&H).
- Einschränkungen: 1 Marktregime (überwiegend fallend, B&H Ø −22 %), 7 Tokens, ~7 Monate; A0-Proxy auf liquidem Universum (Original-A0 handelte Trending-Tokens — Endpoint liefert derzeit `pairs: null`).

### Konsequenz (R6/R7)
- Q-ALG-1 → **ESCALATED** an Zielverantwortliche: keine Option erfüllt G₀ „Kapitalerhalt“ mit positivem Erwartungswert.
- `trading/monitor.js` nur mit `DRY_RUN=true` betreiben. Optionen: (a) Option A4 „nicht handeln“ in die Matrix aufnehmen (dominiert aktuell), (b) neue Frage Q-ALG-2 (längerer Datenzeitraum, Regimefilter, Tageskerzen), (c) Paper-Trading ≥ 2 Wochen fortsetzen.
