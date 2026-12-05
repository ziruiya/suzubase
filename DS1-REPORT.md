# DS-1 implementation report

Branch `designer-ds1`, based on DS-0 commit `0437136cee1a672a3fdf7d792e03460081f0829f`. Browser comparison baseline `b54bc5d414f5d380f4d28f46b340bb685e639f79`.

## File-level changes

| File | Change |
| --- | --- |
| `apps/web/src/i18n.tsx` | Japanese-default language context, localStorage preference, settings language switcher, and bilingual interface and component dictionaries. |
| `apps/web/src/main.tsx` | Wraps the application in the language provider. |
| `apps/web/src/settings.tsx` | Mounts the new form canvas and language switcher. Reuses the draft layout PUT endpoint and replaces add/edit formula textareas with token editors. Flushes pending layout writes before field changes and publishing. |
| `apps/web/src/form-canvas.tsx` | Whole-field drag, insertion targets, row and group movement, snapped resizing, keyboard and button alternatives, history, previews, and debounced draft save with retry. |
| `apps/web/src/canvas-layout.ts` | Layout transformations for insertion, width allocation and overflow, row and group movement, and group membership. |
| `apps/web/src/form-canvas.css` | Canvas selection, drop and spill feedback, drag overlay, width controls, and formula token styles. |
| `apps/web/src/form-layout.tsx` | Removes the old `LayoutDesigner`, shares layout completion with the new canvas, and retains the runtime grid and layout elements. |
| `apps/web/src/forms.tsx` | Makes the runtime subtable renderer available to the canvas and lets the canvas supply localized display text to the shared runtime controls. |
| `apps/web/src/lookup.tsx` | Lets the canvas supply a localized label to the shared disabled lookup control. |
| `apps/web/src/rich-text.tsx` | Lets the canvas supply localized copy to the shared disabled formatting controls. |
| `apps/web/src/formula-editor.tsx` | Token selection and insertion, nested function arguments, constants, localized help and function panel, and error display for invalid stored formulas. The form submit handler passes the existing token array to the API. |
| `apps/web/src/table-settings.tsx` | Uses the token editor and localized help for calculation child fields. The field panel reflects child names as they are edited. |
| `packages/shared-types/src/formula-presentation.ts` | Exhaustive bilingual names and descriptions for the nine engine functions and five operators. |
| `packages/shared-types/src/index.ts` | Exports the formula presentation maps. |
| `test/browser/designer-ds1.test.cjs` | Playwright coverage for an isolated published fixture with grouped rows, calculated fields, and a subtable. Exercises language persistence, pointer drag and resize, row and group movement, keyboard group reassignment, undo, autosave, and field/subtable formula PATCH payloads. |
| `test/browser/management.test.cjs` | Updates the existing layout regression flow to exercise the new canvas, undo/redo, device previews, and autosave. Directory, views, restore, rich text, and permissions assertions remain in the same test. |
| `DS1-CONTRACT.md`, `FUNCTION-NAME-MAPPING.md` | Supplied batch specification and naming reference, included as provided. |
| `DS1-REPORT.md` | File inventory, verification evidence and completion status. |

## Implementation and dictionary coverage

- **Canvas.** Uses the runtime controls and 12-column grid. Field cards can be dropped at field edges, row ends, gaps, and group headers. Row and group headers support moving their rows together. Edge insertion fits fields to supported widths and moves overflow to the following row when the row cannot hold another field. Resizing snaps to 3, 4, 6, 8, 9 or 12 columns. The mobile preview renders fields in the runtime traversal order.
- **History and persistence.** Drag, resize, reorder, new row, and group membership changes use the same history. The buttons and Ctrl+Z / Ctrl+Shift+Z navigate it. Autosave debounces changes for 450 ms and serializes `PUT /draft/layout` requests. Pending layout writes can be retried. Layout shapes and field IDs continue to use `FormLayout`.
- **Japanese and Chinese dictionaries.** Language preference, canvas instructions, placement cues, row and group actions, width labels, overflow and invalid-layout messages, save and drag states, history, device previews, and disabled runtime field copy. Formula copy covers function and field panels, operators, arguments, constants, insertion, removal, clearing, and errors. Component metadata covers 24 field types, the four layout element types, and the six categories from the R2 notes. The separate proposal file was unavailable locally, so component names use names present in the R2 material where available and bilingual labels for the remaining DS-2 dictionary entries.
- **Formula map self-check.** Nine of nine functions have both localized names and both descriptions. The coverage comparison used the exported `formulaFunctions` array. The same check covered five of five `formulaOperators`. Function and operator IDs, API endpoints, and the engine's Zod validation retain their existing contract. The canvas renders calculated outputs with the runtime control. It has no formula summary surface.
- **Malformed frozen sample formulas.** The structural DS-0 validator passes all examples. Static rendering also exercised sample formulas including the infix operands in `synthetic-lookup-formula.json` and `synthetic-subtable-formula.json` and unsupported child-field references in the latter. The editor renders the readable tokens and reports the invalid expression. The fixtures retain their original checksums.
- **Scope.** Whole-group movement is implemented. DS-2 panels, DS-3 entry and templates, DS-4 view design, broader product translation, engine expansion, and deployment remain outside this batch. The existing settings controls outside the new canvas and formula editor retain their prior copy.

## Definition of done

The commands ran serially in the workspace or in a temporary baseline archive. The initial `pnpm install --frozen-lockfile` found no pnpm on PATH. With the host pnpm and Node 24 tool paths added, registry requests failed DNS resolution. The offline retry failed with `ERR_PNPM_NO_OFFLINE_TARBALL` for `jsbi@4.3.2`. Verification used a local copy of an installed tree from `/opt/suzubase-build` after `cmp` confirmed that its lockfile was identical.

| Contract requirement | Command and evidence | Result |
| --- | --- | --- |
| 1. Web typecheck and build | `pnpm --config.verifyDepsBeforeRun=false --filter @suzubase/web typecheck` and `pnpm --config.verifyDepsBeforeRun=false --filter @suzubase/web build` both exited 0. Vite transformed 191 modules and emitted the production bundle. Vite reported two non-fatal annotation warnings in Zod. | Passed |
| 2. Existing browser suite versus baseline | `pnpm --config.verifyDepsBeforeRun=false test:browser` against the `b54bc5d` archive and DS-1 checkout with the same isolated localhost endpoints. The baseline returned 0/12 passing. See browser failure comparison below. | Blocked |
| 3. New browser test and DS-0 | `node test/designer-compat/validate.cjs` passed all 8 samples. `(cd test/designer-compat && sha256sum -c SHA256SUMS)` passed all 9 entries. `git diff 0437136 --exit-code -- test/designer-compat` exited 0. Both edited browser test files passed `node --check`. The new browser run requires the isolated test stack described below. | DS-0 passed. Browser gate blocked. |
| 4. Branch commit and push | Staging in the managed checkout failed because `.git/index.lock` is on a read-only filesystem. The commit was created on `designer-ds1` in a writable local clone with the exact DS-0 parent. The origin SSH endpoint failed DNS resolution, and the GitHub connector returned 422 for the full DS-0 parent SHA. | Local commit delivered. Push blocked. |
| 5. Report | `DS1-REPORT.md` at the repository root. `git diff --check` passed. | Passed |

Additional static checks used temporary esbuild/Node scripts to exercise canvas transformations, load all eight completed DS-0 layouts, render stock and malformed formulas, and render disabled runtime controls for text and calculation fields. The scripts passed and are local verification artifacts.

### Browser failure comparison

The standard isolated-process harness reported 0/12 passing files on the baseline and 0/13 on DS-1. A second serial pass with `node --test --test-isolation=none --test-concurrency=1 test/browser/*.test.cjs` reported 0/14 passing cases on the baseline and 0/15 on DS-1. The diagnostic runner showed the same fixture provisioning error, `connect EPERM 127.0.0.1:25432`, in every case.

| Browser file | Baseline cases blocked | DS-1 cases blocked | Classification |
| --- | ---: | ---: | --- |
| `gate1.test.cjs` | 1 | 1 | Shared environment failure |
| `gate2.test.cjs` | 1 | 1 | Shared environment failure |
| `management.test.cjs` | 1 | 1 | Shared environment failure |
| `r2-charts.test.cjs` | 1 | 1 | Shared environment failure |
| `r2-customization.test.cjs` | 1 | 1 | Shared environment failure |
| `r3-spaces.test.cjs` | 1 | 1 | Shared environment failure |
| `r4-portals.test.cjs` | 1 | 1 | Shared environment failure |
| `r5-search.test.cjs` | 1 | 1 | Shared environment failure |
| `r5b-attachments.test.cjs` | 1 | 1 | Shared environment failure |
| `r7-w2fgj.test.cjs` | 2 | 2 | Shared environment failure |
| `r7-w2q11.test.cjs` | 1 | 1 | Shared environment failure |
| `r7-wave1.test.cjs` | 2 | 2 | Shared environment failure |
| `designer-ds1.test.cjs` | — | 1 | New test, blocked during fixture provisioning |

Docker access was denied. A localhost listener probe returned `listen EPERM`, and a standalone Playwright Chromium launch failed with `shutdown: Operation not permitted`. No browser assertions ran. Browser regression status and the DS-1 interaction gate therefore remain unverified. No production stack or data was used for these checks.

## DS-1 drag target rework

The first drag in `test/browser/designer-ds1.test.cjs` started on an unselected Title card. The pointer press focused the card, and focus mounted the field actions above the grid. The captured before-and-during screenshots show the Quantity row shifting down by about 87 px. The pointer aimed at Quantity's original right strip then landed in its row header, outside the insertion target. With no layout edit to commit, the drag ended in the existing saved state and never sent a layout PUT.

The canvas now defers primary mouse selection and focus until click, while retaining keyboard focus selection and the pointer drag sensor. Each card half maps to the same insertion operation as its corresponding strip. Pointer collision gives strips priority over overlapping targets, and both surfaces show the insertion cue. Keyboard collision continues to use the existing strips, row edges, gaps, and group targets. The browser regression asserts the exact right strip above the grouped rows and verifies the saved field order for both card halves.

Web typecheck and production build passed using the installed workspace tools (`tsc --noEmit` and `vite build` from `apps/web`). Static checks passed for collision priority, both halves, gap and group hits, keyboard targeting, canvas transformations, browser-test syntax, and all DS-0 sample checksums. The browser test was left to the coordinator because this sandbox denies localhost access with `EPERM`. Run `node --test test/browser/designer-ds1.test.cjs` against the integration stack.

The rework was committed on `designer-ds1` in a writable clone because this checkout's Git metadata is read-only. Origin SSH could not resolve `github.com`. The incremental bundle at `/tmp/designer-ds1-rework.bundle` uses `5f84699` as its prerequisite.

## DS-1 group select accessible name

The group select now uses the same localized group label for its visible text and explicit `aria-label`, so option text is excluded from exact label matching. The audit found no other label-wrapped selects in `form-canvas.tsx`. Layout, group behavior, and the browser test were unchanged.

Web typecheck and production build passed (`npm run typecheck` and `npm run build` from `apps/web`). Vite emitted two non-fatal Zod annotation warnings. The browser test was not rerun for this rework.

## DS-1 rework 3

The management browser test now uses a page-rooted exact Amount button locator in the canvas row filter. Playwright evaluates the inner locator relative to each candidate row, so the lookup can find the Amount button within that row. The drag, undo, redo, and save checks retain their existing expectations.

`node --check test/browser/management.test.cjs` passed.
