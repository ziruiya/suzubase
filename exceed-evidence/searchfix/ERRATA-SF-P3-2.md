# Errata — SF-P3-2 (hygiene batch, 2026-12-14)

`verify-after-fix.log` in this directory ends with the section:

```
--- API log uuid error lines (total incl. pre-fix run) ---
0
```

The parenthetical is wrong. The count 0 was taken from the API log
of the post-fix verification run only; it does not include the
pre-fix run, whose log does contain the uuid cast error (see
`repro-before.log` and `mutation-unfixed.log` in this directory).

The archived log itself is left untouched, as evidence. This errata
is the correction of record: read the figure as "0 uuid error lines
in the post-fix run's API log".
