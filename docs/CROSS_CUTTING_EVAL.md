# Cross-Cutting Evaluation

The cross-cutting evaluation pack checks whether prompts and workflows still behave coherently across the product's core editing surfaces, not just in isolated unit tests. It covers:

- generation
- review
- replace
- compression
- discovery-radius comparison

It is intentionally small. The goal is a readable baseline of representative curator scenarios, not a heavyweight benchmark suite. Fixtures live in `src/lib/ai/testing/crossCuttingEvalFixtures.ts`; the scoring lives in `src/lib/ai/testing/crossCuttingEval.ts`.

## How To Run

Run the full pack against the provider configured in `.env.local`:

```bash
npm run eval:cross-cutting
```

Run one fixture:

```bash
CROSS_CUTTING_EVAL_FIXTURE=2026-06-15-review-actionable npm run eval:cross-cutting
```

Run deterministic-only mode (also the mode used automatically when `LLM_PROVIDER=none`):

```bash
CROSS_CUTTING_EVAL_DETERMINISTIC=1 npm run eval:cross-cutting
```

Print a markdown-friendly report after the scorecard:

```bash
CROSS_CUTTING_EVAL_MARKDOWN=1 npm run eval:cross-cutting
```

Make schema and provider failures exit non-zero:

```bash
CROSS_CUTTING_EVAL_STRICT=1 npm run eval:cross-cutting
```

By default the pack is a tuning and regression tool, not a release gate. Low scores are reported, never failed; schema and provider failures are reported unless strict mode is on.

## Fixture Cohorts

Fixture ids carry the date of the cohort they belong to. A cohort is a snapshot of what the product was expected to do on that date, so older cohorts are kept as long as their expectations still describe the product goal.

### 2026-06-15

- `2026-06-15-generate-straightforward`
  A normal add request with both verified rules and request-scoped curator guidance.
- `2026-06-15-generate-mixed-request`
  A mixed shaping-plus-addition request must route to generation rather than collapse into reorder-only commentary.
- `2026-06-15-replace-weakest-three`
  First-class replace semantics and preservation of a lasting verified rule.
- `2026-06-15-review-actionable`
  Review must produce a concrete actionable repair rather than generic commentary.
- `2026-06-15-compress-overbuilt`
  An explicit compression request must return section-level `compress_section` suggestions with non-mutating apply semantics.
- `2026-06-15-discovery-radius-compare`
  `safe` and `highly_experimental` must produce meaningfully different candidate sets without breaking prompt discipline.

## What Counts As A Meaningful Regression

Treat these as significant:

- a mixed request routes to the wrong workflow
- a replace request loses replacement count semantics
- a review fixture stops producing actionable suggestions
- a compression fixture stops producing `compress_section`
- discovery-radius comparison produces nearly identical candidate sets
- verified-rule versus curator-guidance persistence expectations stop holding

Treat low scores as prompts to inspect the output, not automatic proof that the system is broken.

## Adding Or Refreshing A Cohort

Add a new dated cohort when one of these is true:

- the product semantics intentionally changed
- a fixture no longer represents the real product goal
- a prompt or workflow refactor materially improves behavior and the new output is intentionally better

When you do:

1. add the fixtures with a new date prefix and list them in a new section above,
2. keep the old cohort unless its expectations now contradict the product goal,
3. say in the cohort section why the baseline changed.
