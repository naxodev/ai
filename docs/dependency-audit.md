# Development dependency audit

Run `bun install --frozen-lockfile` with the Bun version in the root manifest. Then run `bun run security:check`. The command checks the installed dependencies before running an unfiltered `bun audit`.

## Development overrides

The workspace pins updates when an upstream tool still requests an affected version. Nx pins Axios, brace-expansion, follow-redirects and minimatch. OpenCode tooling also pins glob and minimatch. The workspace resolves one patched minimatch version and no longer applies local patches to older copies. The project matching tests exercise the copy Nx actually loads.

The locked graph uses different supported major versions of Undici for different consumers. Refresh the lockfile when auditing transitive dependencies. Forcing one major version for all consumers can change their runtime behavior.

Solid loads the workspace seroval override. The policy tests exercise typed arrays, collections and an invalid backing buffer through Solid’s own dependency path. The TOML tests check the parser installed for Nx and exercise dotted keys, tables, arrays and dates. These checks also catch stale links after a dependency update.

## Retired cache exception

The previous audit excluded [GHSA-ch52-4w7c-c8xp](https://github.com/advisories/GHSA-ch52-4w7c-c8xp) while `http-cache-semantics` was at 4.2.0. The lockfile now resolves 4.3.0. No advisory is excluded.

## Installed packages

Run `bun run security:consumers` to audit the packed plugins outside the workspace. Consumers do not inherit the root overrides. The [host dependency boundary](opencode-compatibility.md#host-provided-dependencies) explains which libraries the prebuilt OpenCode executable supplies.
