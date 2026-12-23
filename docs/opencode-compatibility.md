# OpenCode compatibility contract

Both OpenCode plugins share one exact supported host set in [scripts/opencode-compatibility.json](../scripts/opencode-compatibility.json).

- `@opencode/cli`, `@opencode/plugin`, and `@opencode/theme` use `2.6.7`.
- `@opentui/core` and `@opentui/solid` use `0.9.18`.
- The host supplies `solid-js` `1.9.17` and `effect` `4.1.0`. Music-core uses that Effect version.

The [stable CLI source catalog](https://github.com/anomalyco/opencode/blob/v2.6.7/package.json) selects these versions. Type checks and installed host tests cover this exact combination.

`bun run compatibility:check` checks both plugin manifests, music-core's Effect dependency, their lockfile workspace entries, and all coupled host lockfile resolutions. It rejects mixed versions and ranges before packing or launching a host. Policy tests prove that a renderer-only update, a mismatched host, and an incompatible music-core Effect pin fail. Both package smokes use the same host manifest and verify the installed executable's version. Dependabot groups OpenCode, OpenTUI, and Solid updates outside the development-only group. A grouped proposal still requires updating the compatibility contract and passing the full gates.

## OpenCode 2.6.7 host update

For source installs, pair both music hosts with music-core from the same checkout. The updated hosts use the shared artwork policy and recording identity helpers. Publish music-core first, then raise both host dependency floors before releasing the plugins.

OpenTUI now sends terminal output through a native session. A full queue can reject a transaction without taking any bytes. Keep the text fallback until the renderer accepts a complete transfer. The host smoke records accepted native writes. Use music-player 0.9.0 and Vim 0.7.0 if you stay on OpenCode 2.0.30.

## OpenCode 2.0.30 host update

OpenCode 2.0.30 retains the previous renderer, Solid, and Effect versions. Its plugin API and theme use the new host version. Dependency proposal [#267](https://github.com/naxodev/ai/pull/267) selects newer renderer and Solid packages that the executable does not supply. The compatibility contract retains the catalog versions and tests the exact 2.0.30 executable.

Music-core retains Effect `4.0.1` because OpenCode redirects transitive Effect imports to its embedded runtime. Apnea and Pi-Apnea use independent dependency graphs and can test Effect `4.0.5` separately. No workspace-wide Effect override joins those graphs.

The source update requires coordinated pre-1.0 minor plugin releases. Users retaining OpenCode 2.0.28 should retain music-player 0.8.0 and Vim 0.6.0.

## OpenCode 2.0.28 stable Effect update

OpenCode 2.0.28 replaces its embedded Effect prerelease with stable `4.0.1`. That runtime exports `Config.String`, not `Config.string`. Music-player 0.6.0 imports music-core 0.3.0, whose lowercase constructor fails before plugin registration. The same published artifact loads on 2.0.26 and fails on 2.0.28 in an isolated host.

Music-core now pins stable Effect `4.0.1` and uses `Config.String`. Both plugins use the 2.0.28 API and theme pins. The renderer and Solid pins remain unchanged. The compatibility policy rejects both earlier Effect prereleases; packed-host smokes exercise the new executable's actual dependency imports.

This update requires a compatible music-core release before coordinated pre-1.0 minor plugin releases. After the core is published, raise both music-host dependency floors to that version and regenerate the lockfile. Music-core 0.3.0 still contains the incompatible lowercase call; a range accepting it is insufficient. Users retaining OpenCode 2.0.26 must retain music-player 0.6.0 and Vim 0.5.0. The source update does not change published versions or the user's CLI configuration.

## OpenCode 2.0.26 runtime update

OpenCode now redirects `effect` imports from plugins and their dependencies to its embedded `4.0.0-rc.112` runtime. The [host runtime loader](https://github.com/anomalyco/opencode/blob/v2.0.26/packages/plugin/src/runtime.ts) enforces this rule. Promise-based adapters do not isolate transitive package imports from that redirection.

Music-player 0.5.5 depends on music-core 0.2.2, which uses Effect `4.0.0-rc.117`. Its `Config.String` call fails during import on the new host, before the player registers. Music-core 0.3.0 pins that host's Effect version and uses `Config.string`. The build keeps Effect external, as required by the [Effect plugin contract](https://opencode.ai/v2/docs/build/plugins/effect#publish).

Music-player 0.6.0 and Vim 0.5.0 use the coordinated 2.0.26 host set. The music-player dependency floor excludes music-core 0.2.2 because that release pins incompatible Effect `4.0.0-rc.117`. Nx releases these projects independently, so core publication does not update host dependency floors. Publish the core first, then update both music-host floors and the lockfile before publishing the hosts. Do not reserve an unpublished core version. Users retaining OpenCode 2.0.18 must retain music-player 0.5.5 and Vim 0.4.2.

## OpenCode 2.0.18 renderer update

Music-player 0.5.0 and Vim 0.4.0 require the exact 2.0.18 host set. Users retaining OpenCode 2.0.16 must retain music-player 0.4.2 and Vim 0.3.2.

The host now embeds OpenTUI 0.5.12. [Dependency proposal #199](https://github.com/naxodev/ai/pull/199) updates the renderers but retains plugin/theme 2.0.16, introducing a second OpenTUI core through the older theme dependency. Updating the host, plugin API, theme, renderer peers, and development pins together preserves one renderer identity. Solid remains at the host's 1.9.15 pin.

## OpenCode 2.0.16 theme migration

The newer host replaces `text.default` with `text.base`, `text.subdued` with `text.muted`, and action/feedback/border `default` tokens with `base`. Music transport backgrounds use `background.raised.base` instead of `background.surface.offset`. The old lookup crashes the music sidebar when a session opens, although the plugin loads and its compact bar can still appear.

Both plugins use the [2.0.16 resolved theme contract](https://github.com/anomalyco/opencode/blob/v2.0.16/packages/theme/src/tui/types.ts). This requires coordinated pre-1.0 minor releases. Users retaining OpenCode 2.0.3 must retain music-player 0.3.1 and Vim 0.2.0. OpenTUI remains 0.5.10 because that is the host's embedded version; dependency proposal #194's 0.5.12 is not the host set.

## Original stable V2 migration (2.0.3)

The previous set used `@opencode-ai/plugin@0.0.0-next-17444`, theme `0.0.0`, and different OpenTUI versions across the plugins. Stable V2 uses the `@opencode` namespace and the `opencode` executable. Plugin imports now use `@opencode/plugin/tui`.

The [stable CLI plugin contract](https://opencode.ai/v2/docs/build/plugins/cli) retains the consumed slot, keymap, storage, theme, and cleanup APIs. npm packages expose `./tui`; local configuration points to the generated `dist` directory containing `tui.js`. The stable local loader resolves the `tui` basename rather than package exports and ignores single-file plugin paths. CLI configuration lives in global `cli.json`; the smokes use isolated XDG directories and a private `--standalone` host.

OpenTUI `0.5.10` clears selection when assigning `EditBufferRenderable.cursorOffset`. Vim must move the cursor before restoring selection. Real-renderer regression tests cover visual reload reconciliation and change motions. The packed host gate also preserves visual mode, undo history, and the unnamed register across reload.

In the original migration, music-core and Apnea pinned Effect `4.0.0-rc.117`, while OpenCode's plugin and theme packages pinned `4.0.0-rc.112`. The adapter used values, callbacks, and Promises rather than host Effect services. The 2.0.26 runtime update above supersedes that dependency boundary for music-core. Apnea retains its independent Effect pin; the workspace does not override Effect across those dependency graphs.

The workspace overrides `@opentelemetry/core` to `2.8.0` and Babel to `7.29.7` for development dependencies. It also pins Axios `1.20.0`, brace-expansion `5.0.12`, and ip-address `10.7.3` to address published advisories. Packed consumers do not need these overrides. The prebuilt host has a separate dependency boundary, described below. See the [dependency audit assessment](dependency-audit.md) for the remaining unpatched development advisory.

This migration breaks compatibility with the prior beta host. The next release of each OpenCode plugin must disclose that requirement and use a pre-1.0 breaking minor release. Package versions are not changed by this migration. Users who need the beta host must retain their previous plugin release.

Nx 23 defaults to commit-scope matching. The shared `opencode` scope does not equal either project name, so that default incorrectly reduces this breaking migration to patches. The release configuration explicitly uses file-based matching. A version-only dry run resolved music `0.2.6 → 0.3.0` and Vim `0.1.2 → 0.2.0`, with staging, commit, tag, and push disabled. The consumer audit remains a release gate.

## Dependency proposals

- [#117](https://github.com/naxodev/ai/pull/117) updates only OpenTUI core to `0.5.11`. Mixed branded renderables fail type-checks. This proposal is superseded by the coordinated `0.5.10` host set.
- [#118](https://github.com/naxodev/ai/pull/118) updates only OpenTUI Solid to `0.5.11`. It is also superseded. `0.5.11` is newer than the stable CLI's embedded renderer and has no packed-host evidence here.
- [#119](https://github.com/naxodev/ai/pull/119) updates `@opencode-ai/plugin` to `1.18.30`. That package is legacy V1, not the stable V2 TUI API. The namespace migration replaces this proposal.

These decisions reconcile the proposed versions locally. Closing the remote proposals is a separate maintainer action.

## Verification boundary

The full gate is `bun run check`. It includes dependency audit, consistency policy, formatting, workspace type-checks, unit tests, Neovim parity, package contents, and six package smokes. Both OpenCode smokes install packed consumers and the exact CLI in temporary directories. Only the CLI installation hook is trusted. Vim uses `clipboard: "none"`; music uses deterministic fixtures rather than user playback.

## Package-name installation coverage

Before publication, the package smokes serve the current packed artifacts through a temporary loopback registry. The host starts with an empty npm cache and resolves documented package names. The registry asserts metadata and tarball requests, serves unrelated dependency metadata from npm, and refuses unknown `@naxodev` packages. It cannot silently fetch an older public plugin version.

Vim loads its unmodified packed artifact through an options object and asserts `startMode: "normal"`. Its instrumented directory-based reload scenario then runs separately. Music loads through the string form and checks both its host and core tarball downloads. It retains the existing deterministic media fixture wrapper around the packed implementation, then runs the directory-based paused and resized presentations. No user media provider is used.

This covers the prepublication package-resolver contract in #134. After publication, verify each exact released `@naxodev/<package>@<version>` in a new isolated host configuration against the public registry. The loopback checks verify the current source artifacts, not public-registry propagation.

After [the 2.0.18 release](https://github.com/naxodev/ai/pull/211), an isolated OpenCode 2.0.18 session loaded public `@naxodev/opencode-music-player@0.5.0` and `@naxodev/opencode-vim@0.4.0` together. The check verified the music sidebar and Vim's mode transitions, word deletion, dot-repeat, and separate undo steps before and after visual selection. It disabled clipboard access and issued no playback commands. Deterministic playback and native-artwork rendering remain covered by the packed-host fixture gates.

## Host-provided dependencies

`npm pack` precompiles each plugin's TypeScript and JSX into `dist/index.js`; `dist/tui.js` re-exports the same default plugin. The build keeps every package import external. It bundles neither the renderer nor Solid, and the compiler remains a development dependency. The public `.` and `./tui` exports remain available.

This build step is required by the exact host: packed TSX failed with `Cannot find package '@opentui/solid'` at its JSX import-source pragma when OpenTUI was absent. The host successfully resolves the precompiled artifact's ordinary imports to its embedded modules. Source edits require rebuilding before local host reload.

Both packages require the exact supported OpenCode Bun host. They declare `@opentui/core` and `@opentui/solid` as exact optional peers and exact development dependencies. The plugin API and Solid remain required host-supplied modules with exact development pins, but no npm peer metadata. The executable supplies all four modules; npm does not install copies for ordinary plugin consumers. Music-core and pngjs remain production dependencies.

The [official CLI plugin guide](https://opencode.ai/v2/docs/build/plugins/cli) documents runtime resolution of `@opencode/plugin/tui`. The [stable host setup](https://github.com/anomalyco/opencode/blob/v2.0.30/packages/tui/src/plugin/runtime-plugin-support.bun.ts) registers that module with OpenTUI's runtime resolver and enables OpenCode's Effect resolver. The [OpenTUI Solid configurator](https://unpkg.com/@opentui/solid@0.5.17/scripts/runtime-plugin-support-configure.js) supplies OpenTUI, JSX runtimes, Solid, and Solid store. The [core resolver](https://unpkg.com/@opentui/core@0.5.17/runtime-plugin.js) rewrites external ESM imports, including packages under `node_modules`, to the host's module instances. This preserves renderer and reactive-context identity.

Optional peers describe host provision, not an optional feature. npm peer metadata cannot validate an executable's embedded versions. The compatibility guard and packed real-host smokes enforce that requirement. The upstream documentation's publication example uses a runtime plugin dependency and ordinary OpenTUI peers; these packages deliberately use the narrower host-provided contract.

Standalone loading outside OpenCode is unsupported. Workspace export tests use the exact development dependencies from the lockfile. Package smokes install production consumers with npm and assert that all four host libraries are absent before launching the executable. The empty-cache package-name scenario separately installs each plugin through OpenCode. This replaces the earlier standalone Bun import smoke, whose fresh development dependency resolution could stall before host startup. Direct Node loading remains unsupported.

## Packed-consumer audit

`bun run security:consumers` packs each plugin independently, installs a consumer without overrides or install scripts, and runs `npm audit --omit=dev`. It checks the installed manifest and rejects any installed host library, including Solid. This gate covers the actual published plugin dependency graph.

The former production dependencies installed two unnecessary advisory chains: OpenTUI Solid's Babel `7.28.0` ([GHSA-4x5r-pxfx-6jf8](https://github.com/advisories/GHSA-4x5r-pxfx-6jf8)) and the plugin package's util/tracing dependencies with OpenTelemetry core `2.6.1` ([GHSA-8988-4f7v-96qf](https://github.com/advisories/GHSA-8988-4f7v-96qf)). Host-provided dependencies remove those chains from plugin installs. No audit suppression or consumer override is used.

npm `11.12.1` and `10.9.4` reject even absent optional peers when their prospective graph conflicts. A reduced tarball containing only optional peers `@opentui/solid: 0.5.10` and `solid-js: 1.9.15` reproduces `ERESOLVE`. Removing development dependencies does not help. Therefore Solid has no npm peer declaration. The compatibility guard still requires its exact development pin and rejects production dependencies, peer metadata, or mixed lockfile resolutions. This metadata choice does not widen supported host versions.

The same prospective-graph behavior affects the optional `@opencode/plugin@2.0.18` peer after OpenTUI 0.5.14 is published. Its `>=0.5.12` renderer peers select 0.5.14, conflicting with these plugins' exact 0.5.12 peers, even when no host libraries should be installed. Removing the plugin API's npm peer metadata fixes fresh packed-consumer installs. The compatibility guard retains its exact development pin and rejects restoring peer metadata or production dependencies. The supported executable and embedded renderer versions remain unchanged.

## Bundled host security boundary (2.0.3 assessment)

The source assessment below applies to the original 2.0.3 host. It does not certify the 2.0.30 binary. The consumer audit covers installed plugin dependencies only.

The [tagged host lockfile](https://github.com/anomalyco/opencode/blob/v2.0.3/bun.lock) resolves fixed Babel `7.29.7` and affected OpenTelemetry core `2.6.1`. The binary's npm manifest cannot audit its bundled dependencies. A clean plugin-consumer audit does not establish an audit-clean binary.

The OpenTelemetry advisory affects `W3CBaggagePropagator.extract()` on inbound baggage. In the inspected stable [tracing setup](https://github.com/anomalyco/opencode/blob/v2.0.3/packages/util/src/observability/otlp.ts), no OTLP endpoint means no tracing layer. With an endpoint, [Effect's NodeSdk `4.0.0-rc.112`](https://unpkg.com/@effect/opentelemetry@4.0.0-rc.112/dist/NodeSdk.js) constructs a tracer provider but does not call `register()`. The [provider `2.6.1`](https://unpkg.com/@opentelemetry/sdk-trace-node@2.6.1/build/src/NodeTracerProvider.js) installs the baggage propagator through `register()`, not construction. The inspected Effect tracer uses span/context APIs, and the stable repository's package TypeScript has no baggage extraction call.

No stock-host path to the vulnerable extractor was found in this tracing setup. This is source evidence, not a whole-binary proof covering every transitive integration or third-party plugin. An upstream fixed host remains desirable. The removed consumer dependency chain alone is not evidence of a reachable host exploit and does not create an additional release block. The consumer audit continues to fail on actual installed findings.
