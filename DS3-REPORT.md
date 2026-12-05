# DS-3 delivery report

DS-3 replaces the portal’s application creation form with a Japanese and Chinese picker. It creates a tenant-level app and opens its form canvas directly. The separate file import remains available from the portal. Existing application settings handle space moves.

| Flow | Clicks after opening the picker | Result |
| --- | --- | --- |
| Blank | 1 | Empty canvas with first-field guide |
| Template | 2 | Select a card, then create and open its populated canvas |
| Template with sample data | 3 | Select a card, opt in, then create and open its populated canvas |

The initial **New app** click adds one click to each figure. Publication and record entry use the ordinary designer and record screens. The canvas top bar supports renaming before publication.

## Template definitions

[designer-templates.ts](apps/api/src/designer-templates.ts) contains the eight definitions. Each definition supplies the card copy and the schema and sample data consumed by [designer-entry.ts](apps/api/src/designer-entry.ts). The client loads the catalog from that same source. The transaction uses the ordinary application, draft field, layout, publication, and record services. Field codes use the designer’s existing allocator and stay stable across language switches and label edits.

| Template | Top-level fields | Layout rows | Sample records | Implementation details |
| --- | ---: | ---: | ---: | --- |
| 顧客管理 / 客户管理 | 10 | 6 | 3 | The trading group holds two full-width rows in the specified order. |
| 案件・商談管理 / 案件商谈管理 | 12 | 7 | 3 | The detail group holds two full-width rows. Gross profit multiplies amount by rate and divides by 100. |
| 請求・入金管理 / 请求与收款管理 | 8 | 5 | 2 | The full-width table contains four columns. The samples contain two and three rows respectively. The subtotal multiplies quantity by unit price. The total sums the subtotal column. |
| 日報 / 日报 | 6 | 5 | 2 | Contract field order and widths. |
| タスク管理 / 任务管理 | 7 | 4 | 3 | Contract field order and widths. |
| 在庫管理 / 库存管理 | 8 | 5 | 3 | Contract field order and widths. |
| 問い合わせ管理 / 咨询管理 | 8 | 5 | 2 | Contract field order and widths. |
| 備品貸出管理 / 物品借出管理 | 7 | 4 | 2 | The return checkbox uses the single specified option. |

Counts include group definitions and exclude child columns. The templates use the DS-2 yen preset and the Japanese option labels specified by the contract. Fictional records leave optional user selectors and attachments empty, so the samples require no tenant users or files. The seeded records use standard record IDs, counters, validation, and deletion.

## Codebase differences and exclusions

- The base had bilingual component and interface dictionaries, with a single stored field name. DS-3 adds optional Japanese and Chinese labels to the existing field attributes and uses them for the canvas, record forms and lists, group headings, and child columns. Existing fields fall back to their stored names. The canvas top bar now exposes the existing application rename operation.
- The base supported child-row formulas and query-time child aggregates. It lacked a saved parent calculation over a child column. DS-3 extends the existing `SUM` evaluator and designer to accept a numeric column as its sole argument. The record pipeline passes normalized child rows to this calculation. The owning table field controls access to the result. Child field attributes support the invoice unit price’s yen display.
- Sample data defaults off. Opting in publishes the initial template schema during creation, so the records can be written immediately through the normal published-schema record path. With samples off, the template opens as a draft and follows the explicit Publish → Add record flow. Both paths open the canvas.
- Cross-application and cross-template lookup and related-record links remain outside template v1. Each template creates one self-contained application.
- The existing browser suites retain their original assertions and locators. The migration tree and DS-0 fixtures match `a0d6f5a`.

## Verification

The isolated Compose project `suzubase-ds3` used port `15383`, a private subnet, an ephemeral database, and fixture credentials. It ran the repository’s integration services with the current compiled API and web bundles mounted into the cached integration image. Builds ran one at a time. The baseline project used port `15384` and a separate database. All 418 archived source, test, and workspace files from `a0d6f5a` matched the baseline integration image by SHA-256.

| Check | Result |
| --- | --- |
| Web typecheck | Passed with `npm --prefix apps/web run typecheck`. |
| Web production build | Passed with `npm --prefix apps/web run build`. Vite emitted two annotation warnings from Zod. |
| API compilation | Passed with `npm --prefix apps/api run build`. |
| DS-3 browser | 1/1 passed in 44 seconds. The test verified both languages, all eight schemas and visible widths, opt-in counts, one seeded record deletion, the blank path and rename, and the absence of the legacy creation form. Sample-free customer and invoice apps published through the canvas and accepted new records. The invoice recorded line subtotals of 3,600 and 600, with a total of 4,200. |
| DS-1, DS-2 and management browser | 4/4 passed on the unchanged rerun. |
| DS-0 | All 8 compatibility samples and all 9 checksums passed. |

The initial regression run passed 3/4. The second DS-2 case reached line 388 in `designer-ds2.test.cjs` and timed out after 10 seconds waiting for the field creation response after a palette drag. The baseline passed both DS-2 cases. The unchanged DS-3 rerun passed both DS-2 cases along with DS-1 and management. The baseline comparison and the rerun both completed the drag. The cause of the first timeout remains undetermined.

## Database verification (appended by the coordinator at close-out)

The main builder (Codex) exhausted its quota after the code was pushed; the database passes below are from its archived logs (.ds3/db.log, .ds3/db-direct.log), and this section was appended by the line coordinator. The three failures were each A/B-reproduced on the unmodified base `a0d6f5a` (logs: search-base.log, extra-base.log) and are pre-existing load-sensitive failures, not DS-3 regressions.

| Check | Result |
| --- | --- |
| DB suite, integration pass | 456 passed / 2 failed: R5-14 P1-02 (final gate) and R6B-18 F4 lease loss mid-run. Both fail identically on base `a0d6f5a`. |
| DB suite, direct pass | 270 passed / 1 failed: "API startup rejects a missing or blank SESSION_SECRET" (p3-c-session-secret). Fails identically on base `a0d6f5a`. |
| Baseline browser A/B | Both DS-2 cases pass on base `a0d6f5a` (base-ds2.log), matching the clean DS-3-tree rerun (4/4). |
