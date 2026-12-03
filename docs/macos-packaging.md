# macOS application packaging

AgentRecall V2 can build a standalone App and guided drag-install DMG from already installed dependencies. This is an offline local release-candidate workflow: it creates a new temporary output directory and never installs, publishes, or changes the source Electron runtime.

From `apps/main-2.0`, run:

```sh
npm run package:rc:macos
```

The command builds the current checkout, stages the installed production dependency closure, and produces `AgentRecall.app`, `AgentRecall.dmg`, and an adjacent `release-candidate.json` report. The dependencies must be actual installed directories inside the package tree, matching its lockfile; linked dependency trees are rejected. Reports and test profiles remain outside the App and DMG.

## Application and data identity

The visible App, Dock, and menu name is `AgentRecall`. Before settings or database services start, the application pins its default data directory to `appData/agent-recall-v2`; an explicit `AGENT_RECALL_USER_DATA_DIR` still takes precedence. Changing the display name must not select a new database or migrate existing data.

The npm-generated launcher retains the filename `agent-recall-v2.app` and bundle ID `com.agent-recall-v2.launcher`, so refresh and uninstall continue to identify their own wrapper. These are distinct from the standalone App.

The standalone preview uses `dev.zszz3.agent-recall-v2.local-review`. A production bundle ID, real-keychain acceptance, and native-app update policy remain separate from this preview. The npm update mechanism does not update the standalone App.

## Packaging and signing boundary

The pipeline copies the Electron App, stages runtime resources and production dependencies, sets the plist/icon/executable, signs nested code inside-out, signs the outer App, verifies and audits its contents, then creates and verifies the DMG. Runtime staging excludes development dependencies, tests, local evidence, source maps, and native build intermediates while retaining runtime assets and license notices.

On Apple Silicon, the Claude SDK and CLI retain their own entry paths. Before signing, staging compares the executable files: entries with identical contents and permissions share one file via relative links inside the App. Different builds stay separate. This does not change the npm package.

The build-host path audit distinguishes known upstream build paths in the bundled Claude SDK and Claude Code macOS executables from paths on the current build host. The exception applies only to those prefixes in the identified binaries, including the CLI's npm bin entry. Credential scanning still covers the whole artifact.

Current signatures are ad-hoc, with timestamps disabled. No signing identity, certificate credentials, notarization, or stapling options are accepted. Ad-hoc verification does not establish that a downloaded App will pass Gatekeeper.

The daily release workflow uses the same packager on Apple Silicon, runs the isolated app smoke, and attaches the versioned DMG and its SHA-256 checksum to the GitHub Release alongside the npm package. Both assets are downloaded and checked before the draft is published. See [the install guide](../Install.md#macos-apple-silicondmg-预览版) for preview limitations.

The DMG displays the App and an `Applications -> /Applications` shortcut with a generated bilingual arrow background. Hidden Finder metadata defines the fixed icon layout. Native `hdiutil` stores the root auto-open folder; packaging never scripts Finder windows or changes global Finder preferences.

A private writable-image pass fills the existing layout with image-owned catalog identifiers, then removes only makehybrid-added FinderInfo attributes from the copied App without following symlinks or re-signing it. No files are added during that pass. The App signature is checked there and again from the final read-only image. Verification rejects images that were already attached and ejects only the device it attached. It verifies that both the image and mount are gone before cleanup. If it cannot confirm detachment, it retains the backing image for recovery.

## Isolated native verification

```sh
node scripts/smoke-local-macos.mjs <generated-appPath>
node scripts/verify-macos-upgrade.mjs <previous-generated-appPath> <candidate-appPath>
```

Both commands accept generated temporary bundles only. They use synthetic HOME/application-data paths, a kernel sandbox denying access to the real home tree, loopback-only networking, a mock keychain, and disabled update checks. Chromium's nested sandbox is disabled only for these test launches because the outer sandbox owns process-tree isolation. Run these commands with the same `TMPDIR` used to package their inputs.

Core smoke verifies application identity, renderer loading, SQLite initialization in the temporary data directory, successful core IPC requests, settled automation and initial indexing, and graceful shutdown. It tests quitting a ready application, not interrupting startup. The unsupported `--ui-quality` option is rejected before bundle access or application launch; UI layout requires manual acceptance.

The standalone app uses Electron's bundled Node runtime for the session backend. The backend normally outlives desktop quit; the smoke test explicitly stops its isolated backend before removing the test data.

Both probes remove the previous result when a validated run starts and publish a new PASS only after verification and cleanup finish. Surviving application helpers fail the run even if failure recovery subsequently terminates them; forced cleanup is not evidence of a successful ordinary quit.

The upgrade probe protects the transition from the previous `agent-recall-v2` visible name to `AgentRecall`. It copies the previous App into a synthetic Applications-like directory, seeds a database and settings marker, replaces only that copy with the candidate, and reopens it twice. The check asserts that the default data path and markers survive, no duplicate `AgentRecall` data directory appears, and no application helpers survive ordinary quit. It does not test arbitrary future release transitions, real credentials, quarantine, or the production updater.

For focused packaging regressions, run `node --test scripts/macos-runtime-dependencies.test.mjs scripts/macos-release-audit.test.mjs scripts/macos-dmg.test.mjs scripts/macos-finder-layout.test.mjs`. Native image tests require macOS and Command Line Tools and use synthetic signed fixtures only.

Finder double-click, Dock appearance, menu appearance, Quit/reopen, and DMG presentation still require explicit manual acceptance in an isolated profile. Never use a real user profile or drag an unapproved candidate into the real Applications directory during unattended validation.
