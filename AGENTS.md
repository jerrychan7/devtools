# Agent instructions

Instructions for coding agents working in this repository. [DEV.md](DEV.md) covers the build, tests and conventions.

Larger work goes in cards under `work/`: read [work/README.md](work/README.md) before taking one. It holds the card flow, how to measure against Chrome, review, test and merge, and the definition of done.

## Waiting in tests

Wait for an event or a state, never for a fixed time: a sleep that is long enough on an idle machine is too short on a busy one, and the test fails now and then.

- Wait for what the next step needs: the event itself, a reply, a value in the page, a load. Use `until` (`packages/devtools-anywhere/test-support/until.ts`), or `waitFor` and `idle` (`tests/support/real-frontend.ts`) with the real frontend, rather than a loop of your own.
- The limit of a wait (`WAIT_LIMIT`) only ends one that would never end: it must not decide whether a test passes. On reaching it, say what was waited for and what was read last.
- To check that something does not happen, wait for a later event that is sure to come by the same path, then check.
- Two steps with nothing to be done between them, a frame included, go in one task of the page, not in two commands.
- A longer sleep, a higher limit or a retry does not fix a flaky test. Find what it races with, force that order (delay a reply, slow the CPU down) to see it fail, then fix it.
- Where the time itself is what is tested (a timer of the product, say), a fixed time is fine: say so in a comment.

The same goes for the product's code: prefer a signal to a timeout.

## Commit messages

Write every commit message in English, on several lines:

```
type(scope): summary

Body: why the change was needed (the root cause, for a fix), what changed,
and what it affects. Wrap at about 72 columns.
```

- The first line is `type(scope): summary`, such as `fix(devtools-anywhere): …`, `perf(devtools-anywhere): …` or `docs: …`. Do not use `type!:`.
- Leave one blank line, then write the body. Do not commit with the title line alone, even for tests or docs: say what the test covers, or what the doc now says and why.
- Pass the message with a file (`git commit -F <file>`) or several `-m` arguments, so that it keeps its line breaks.
