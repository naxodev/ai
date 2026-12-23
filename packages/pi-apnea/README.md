# @naxodev/pi-apnea

Pi adapter for the [Apnea workflow engine](../apnea/README.md). It registers Apnea tools, slash commands, skills, and prompts while `@naxodev/apnea` provides the shared workflow and standalone CLI.

## Requirements

- Node.js 22.19 or later
- A Pi version in the [declared peer range](../../docs/package-compatibility.md), which also lists the exact test dependency
- Bun within core's declared runtime range for the transitive `apnea` executable
- Herdr and at least one supported agent CLI, as documented by [`@naxodev/apnea`](../apnea/README.md#requirements)

Pi 1.3 and later 1.x releases are supported alongside the existing legacy host range. Package checks install Pi 1.11.0 and 0.87.1 separately. Each check loads the packed extension, verifies command registration, and executes `workflow_status` without a model request.

## Install

![Pi displaying Apnea's command reference and a labeled scripted demonstration](https://raw.githubusercontent.com/naxodev/ai/main/docs/media/pi-apnea/preview.png)

The real extension's help handler runs inside Pi. This screenshot shows the command surface, not a completed orchestration run. Follow the [quickstart](#quickstart) to start and inspect your own workflow.

```sh
pi install npm:@naxodev/pi-apnea
```

The normal `@naxodev/apnea` dependency installs transitively, including the `apnea` executable. Pi loads this package's `extension`, `skills`, and `prompts` resources.

Pi role-pane launches use fresh `PI_CODING_AGENT_DIR` snapshots without `pi-vimmode`, published under `~/.config/apnea/pi-role-agent/`. Each snapshot captures filtered settings and resource links from the launching adapter's source agent directory. Concurrent launches cannot rebuild an earlier pane's resources or replace them with another source's resources.

Snapshots retain links to source authentication, models, extensions, and installed resources. Authentication updates remain shared with that source, and modules keep their source dependency paths. Linked file contents remain live; these are not immutable copies of the source. Filesystems without symlink support use the existing copy fallback.

Completed snapshots are retained because starting and running panes may still need them. Apnea does not automatically remove them. Failed materializations remove their own incomplete snapshot.

## Quickstart

Run these commands inside Pi:

```text
/apnea setup
/apnea doctor
/apnea start describe the implementation goal
/apnea status
```

`doctor` reports local availability and dispatch mode without starting agents. `setup` creates global profiles in `~/.config/apnea/config.json`. `start` begins one workflow against the current working copy. `status` reports the current step and next legal operation.

The shorter `/apnea-start` and `/apnea-status` aliases are also available. See the [Apnea CLI and operation reference](../apnea/README.md#cli-reference) for the shared command surface and exit behavior.

Use `/apnea finish` to preview a completed run and `/apnea history` to find prior PR descriptions, phase commits and verify logs. The [completion procedure](../apnea/README.md#completed-runs) requires human confirmation.

`/apnea abandon` previews ownership before any archival. Its confirmation, pane-close requests,
stopped-work attestation, and corrupt-state acknowledgment use the same flags and behavior as the CLI.
See [abandon confirmation](../apnea/README.md#abandon-confirmation). Abandon is not a model-facing tool.

## Verify

Run `/apnea status` before starting a workflow. A clean installation reports no active run and identifies `workflow_start` as a legal next operation. If Pi does not register the commands, run `/reload` and inspect Pi's package-loading output.

Apnea executes repository-controlled text through configured agent CLIs and can execute planner-authored verification commands. Read the [trust model](../apnea/SECURITY.md) before using it with an untrusted repository.

## Versioning

For this source revision, install the adapter and core from the same checkout. Published Apnea 0.3.0 lacks `doctor`, `history`, `finish` and guided resume. Release the core and raise the adapter’s dependency floor before distributing the adapter. The required core range comes from the adapter manifest and appears in the validated compatibility metadata. Compatible core patch releases flow through that range. Future incompatible host interface changes require coordinated minor releases of both packages.

## Contributing

Use the workspace [contribution guide](../../CONTRIBUTING.md) for setup, checks, and release policy. Use [GitHub Discussions](https://github.com/naxodev/ai/discussions) for usage questions and the workspace [security policy](../../SECURITY.md) for private vulnerability reports.

## License

MIT. See [LICENSE](LICENSE).
