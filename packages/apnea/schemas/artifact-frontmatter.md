# Artifact front-matter (v1)

Start the file with a header between two `---` lines. Write the complete artifact to a temporary file and rename it into place. Use a nonempty body and put all explanations there. Inline comments become part of a field value.

## Review artifacts

Use `APPROVED` or `CHANGES_REQUIRED` as the entire verdict. A missing verdict leaves the review pending. An invalid verdict produces a field error.

```yaml
---
status: done
verdict: APPROVED
---
The checks pass and the change matches the phase package.
```

```yaml
---
status: done
verdict: CHANGES_REQUIRED
rework: phase_package
---
Add a verification command that checks the empty input case.
```

Only rejected code reviews can specify `rework`. Use `phase_package` for a package revision or `code` for implementation changes. The default is `code`. Only a rejected code review may include `progress: advanced` or `progress: stalled`. A stalled review asks the planner for a revised package within the current round allowance. An optional multiline `nits` field never changes the verdict. See the [reviewer brief](../briefs/reviewer.md) for complete examples.

## Plans

Set `phase_count` to a positive whole number matching the plan. The count lets the orchestrator identify the final phase. A legacy plan without a count leaves the decision to the operator.

```yaml
---
status: done
phase_count: 2
---
1. Add input validation and tests.
2. Show the error in the CLI and verify the exit code.
```

## Other artifacts

A phase package, coder result or PR description needs `status: done` and a body. Omit the review fields. A phase package also needs the [verification section](../briefs/planner.md#phase-package-phase-packagemd).

```yaml
---
status: done
---
Implemented input validation and checked the CLI exit code.
```
