# Web Interface Guidelines — SuzuBase acceptance checklist (E2 / U-14)

Vendored copy of [vercel-labs/web-interface-guidelines](https://github.com/vercel-labs/web-interface-guidelines)
(MIT, see `LICENSE`), **pinned at commit `434b7f91364665f2f733b310ec54809bf8f37937`**
(2026-12-30). Do NOT auto-update to latest: a checklist that moves
under a review invalidates earlier verdicts. Updating the pin is a
deliberate change: bump the commit here, replace `README.md` /
`command.md`, and note it in the CHANGELOG.

- `README.md` — the guidelines themselves (the review rules).
- `command.md` — the review procedure / output format.

## SuzuBase additions (Duet supplement, part of the checklist)

1. **Japanese copy （日文文案）**: every user-visible string exists in
   Japanese first (the product's primary language) and in Chinese;
   no English or machine-shaped text (error codes, Zod messages, raw
   JSON) reaches the screen; placeholders and button labels use the
   established product wording, not literal translations of code
   identifiers.
2. **Date and time formats （日期格式）**: dates/times render in the
   member's own time zone and 12h/24h preference (the shared
   `formatMemberTimestamp` path); raw ISO strings never appear in the
   UI; relative deadlines state both the remaining days and the
   absolute date.

## How it is used

Visible-surface acceptance for batches A–E (and later batches) walks
each changed screen against `README.md` + the two additions above.
A control or page passes only when every applicable rule passes,
including full keyboard-only operation (E1 guardrail).
