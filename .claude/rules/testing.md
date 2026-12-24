---
paths:
  - "**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts,vue,svelte,astro,py,go,rs,java,kt,kts,groovy,scala,cs,fs,vb,c,cc,cpp,cxx,h,hh,hpp,hxx,inl,m,mm,swift,dart,rb,php,gd,lua,ex,exs,erl,hs,ml,clj,zig,r,R,jl,pl,sh,bash,ps1,sql,mq4,mq5,mqh,hlsl,glsl,shader}"
---

# Testing

A test is code the project pays for on every PR, so it ships only when it earns its place.

## When a test earns its place

1. It guards something a user would notice break, or a hard contract (a file or save format, a public API, determinism, thread safety).
2. It fails for one reason, and no other test in its file fails for that reason. Near copies merge into one table of named rows.
3. It checks the outcome, never the implementation: no pinning private constants, call counts or internal layout.
4. A check that the old, wrong version fails (a mutant check) only for a formula that already broke once, or for codecs, fixed-point math and determinism. Never by default.
5. A seeded sweep only where no boundary table can list the input: codecs, determinism, range invariants, and parsers or guards that read free-form text such as a shell command, where the spellings mix.
6. Benchmarks stay out of the pass or fail suite. A time limit that proves hostile input cannot hang the code is a guard, not a benchmark.
7. A test file stays lean: a PR that grows it says why.

Review blocks a new test that misses rules 1 to 3.

To trim an existing suite, time it first and start with the slowest tests, where the gain usually is. Fold tests into one table only when they make the same assertion on different input to the same function, and keep every row named and as strict as the test it replaces. Leave the mutant checks it already has: telling a needed one from an invented one takes the whole history of the test and of the source, and a wrong guess loses a guard.

## Test the real code

A test calls the production function. It never re-implements the logic in the test and checks the copy against itself, and it does not mock the unit under test. Mock only what the unit talks to (network, clock, disk) and only when the real thing is slow or unavailable.

A fake of an outside service (an API, a database, a payment provider) refuses what that service refuses: its documented limits and anything it has been seen to refuse, and any call the fake has no rule for. A fake that takes every request passes a test the real service would fail, so the first sign of the bug is production.

A change that adds a new kind of write to an outside service sends it once to the real service before it merges, to a test account or a throwaway resource, with the values the code really sends. The pull request's Notes carry a `Live check:` line saying what was sent and what came back.

## Cover the edges on purpose

- For logic with ranges or branches, write a table of cases: each boundary, one step either side of it, empty input and the largest supported input. Name every row, so a failure says which case broke.
- Where rule 5 allows a seeded randomized sweep, print the seed on failure so the case can be replayed.
- When fixing a bug, first add the test that fails on the old code, then fix. Keep that test.
- When replacing a formula that already broke once, keep a check that the case table still catches the old, wrong version. If the old version passes the table, the table is too weak.

## Tiers

- **Every PR:** fast tests only, a few minutes at most.
- **Nightly or weekly:** slow suites (long sweeps, integration, performance). A red scheduled run must open or update an issue, because nothing else will surface it.

## Coverage

Coverage is a report, never a merge gate. A gate rewards tests that execute lines without checking results. Use the report to find untested code worth testing.

## Flaky tests

A flaky test is a bug. Quarantine it in the same PR that notices it (skip with a linked issue), then fix it. Never re-run until green and merge.
