# REVIEW-001: MoE Peer-Review (2026-12-29)

Drei unabhängige Reviewer, getrennte Kontexte, nur Lesezugriff: **STAT** (Backtest-Validität), **SEC** (Code-Sicherheit/Risiko), **PROC** (Entscheidungsprozess/Ledger). 24 Findings, unten nach Triage. Status: ✅ behoben · 🔶 offen, klein · 🔷 offen, braucht Entscheidung.

## Behoben
| ID | Schwere | Befund | Fix (Commit) |
|---|---|---|---|
| SEC-F1 | hoch | Ohne `DRY_RUN` wurde live gehandelt (fail-open) | Live nur bei explizitem `DRY_RUN=false` (59e6c52) |
| SEC-F2 | hoch | Price Impact ungeprüft; **zusätzlich verifiziert:** Jupiter `priceImpactPct` ist ein Bruchteil, Log war 100× zu klein | Umrechnung + `MAX_PRICE_IMPACT` (Einstiege) (862c544) |
| SEC-F6 | mittel | RPC-URL mit API-Key im Start-Log | maskiert (89ce872) |
| SEC-F7 | mittel | Wallet-Schlüssel mit Default-Rechten | 0600; lesbare Datei wird abgelehnt (89ce872) |
| PROC-F1/F2 | hoch | VALIDATE nicht spezifiziert; Ledger endete ohne Statuswechsel, ADR-Zeile zeigte DECIDED | Regel R5a; Gate wird neu berechnet; ESCALATE-Event, Entscheidung = ∅ (Head `95dedd01`) |
| SEC-F3 | hoch | Exit-Retries unbegrenzt; fehlender Kurs ⇒ Stop-Prüfung entfällt; Confirm-Timeout kann gelandeten Swap verdecken | Retry-Cap + Alarm + Entry-Stopp; Saldo-Abgleich vor erneutem Verkauf; Jupiter-Ersatzkurs; Signatur bei unbestätigtem Swap (bacfabe) |
| SEC-F5 | mittel | `positions.json` nicht atomar; Parse-Fehler ⇒ Start mit 0 Positionen | tmp + fsync + rename; Parse-Fehler ⇒ Start verweigert (bacfabe) |

## Offen, klein (nächste Schritte)
| ID | Schwere | Befund | Vorschlag |
|---|---|---|---|
| SEC-F4 | mittel | `.env.example` nennt nicht umgesetzte Limits (`EMERGENCY_STOP_LOSS` u. a.) | umsetzen oder entfernen |
| STAT-F3 | hoch | MDD-Vergleich A1 vs. B&H mit unterschiedlicher Methodik | MDD für alle bar-weise mark-to-market |
| STAT-F6 | mittel | A0-Proxy prüft Stop nicht auf dem Einstiegsbar (Asymmetrie) | angleichen |
| STAT-F8 | niedrig | Tests decken Trail/Gap/Entry-Bar-Stop nicht ab; Cache ohne Daten-Hash | Tests + Cache-Key |
| PROC-F4 | mittel | G₀ nicht gehasht; Digests auf 16 Zeichen gekürzt | volle SHA-256, Hash(AGENTS.md) im GOAL-Event |
| PROC-F5 | mittel | Konfidenz erfasst, aber nie verwendet | Regel ergänzen oder Feld streichen |

## Offen, braucht Entscheidung
| ID | Schwere | Befund | Optionen |
|---|---|---|---|
| STAT-F1 | hoch | Backtest verzinst 100 % Equity pro Trade, live: 1 %-Risiko, Deckel 50 USD, max. 3 Positionen | Portfolio-Backtest mit Live-Sizing; Gate auf Erwartungswert je Trade (R-Multiple) |
| STAT-F2/F7 | hoch | Gate nachträglich gesetzt, ohne Konfidenzintervall; 7 Monate, ein Marktregime | Q-ALG-2 mit vorab fixiertem Gate (Block-Bootstrap-KI > 0), längere Historie, Benchmark |
| PROC-F6 | hoch | Ein Autor setzt Optionen, Gewichte und Tags; alle Bewerter = gleiches Modell; keine Null-Option | A4 „nicht handeln“ aufnehmen; Brief durch Dritte prüfen lassen |
| PROC-F3 | hoch | Ledger ohne Zeitstempel und externen Anker | `ts` im Event; Head per signiertem Git-Tag verankern |
| SEC-F8 | mittel | `config/AGENTS.md` verspricht 10–20 %/Monat; Root-README führt zum Live-Handel | Renditeziele streichen, Paper-first |
| STAT-F4/F5 | mittel | Stop-/Entry-Fills im Backtest optimistischer als Live (Polling, Timing) | Slippage-Aufschlag; Live-Einstieg nur kurz nach Bar-Schluss |
