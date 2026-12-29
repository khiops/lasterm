# Lasterm MSIX Packaging

This directory contains the CI-driven MSIX packaging path for the Tauri desktop client.

The package is built with the GA Windows SDK tool `MakeAppx.exe`, discovered at runtime on the `windows-latest` GitHub Actions runner. The preview `winapp` CLI is not used.

## Current Flow

- `.github/workflows/build.yml` builds the Windows desktop executable with `tauri build --no-bundle` and runs `pack-msix.ps1 -SkipBuild`. When MSIX packaging is enabled (the three `MSIX_*` repository variables are set), it uploads the package as the `msix-x86_64-pc-windows-msvc` artifact, a tar holding the `.msix`, kept 30 days on a release.
- A manual `ci.yml` dispatch produces that artifact through the same reusable build workflow.
- `.github/workflows/release.yml` calls the same build workflow. This unsigned `.msix` is never uploaded to the GitHub Release, and the release workflow publishes no desktop installer; only the package the Store signs may join a release after certification (STORE-ONLY-DESKTOP in `docs/decisions.md`).
- There is no signing step: the Microsoft Store signs the package. The first submission is manual (see "First Partner Center Submission"); later releases go through the release workflow's `store` job once `STORE_PRODUCT_ID` is set (see "Releasing to the Microsoft Store").

## Package Inputs

- `Package.appxmanifest` is the source full-trust packaged desktop manifest.
- The staging layout under `msix/out/stage` uses `AppxManifest.xml`, which is the manifest filename expected by `MakeAppx.exe`.
- The script resolves the desktop executable from `packages/clients/desktop/src-tauri/Cargo.toml` (`[package] name`) and stages it next to the sidecars.
- The Windows target is x64-only: `x86_64-pc-windows-msvc`.
- The staged package contains the desktop executable, `lasterm-hub.exe`, `lasterm-agent.exe`, the hub's native addons `lasterm_hub_lock.node` and `lasterm_tls_identity.node` beside it at the package root, staged from the `bundle.resources` of `src-tauri/tauri.conf.json` as Tauri installs them (the hub loads them from its own directory and refuses any whose bytes differ from its build's, #889), required DLLs, and the logos from `msix/Assets`: one file per scale and, for `Square44x44Logo`, per target size, plated and unplated. `pnpm icons` renders them from `packaging/brand` (see its README).
- File Explorer's **Open in lasterm** command (#1236, #1237): `lasterm_explorer_command.dll`, from `crates/lasterm-explorer-command`, is staged at the package root and checked as an x64 PE. The manifest registers it as the package's COM server and declares folder and folder-background verbs. Windows 11 22H2 and later also recognize the separate verb for fixed and removable drives. Settings › Global › Desktop controls visibility for the current package and user. The desktop publishes the names and IDs of local launch profiles to package-local state for Explorer to use even after the app exits. A profile action sends the folder and the profile ID to the desktop; the hub validates the profile when it starts the terminal. The direct action uses the current default.
- `MakePri.exe` indexes those logos into `resources.pri`, so the manifest can name each one without its qualifiers. The default resource-pack split is removed from its config: every candidate stays in the one package.
- Before packing, the script fails closed if any staged executable is not a 64-bit PE file.
- Before packing, the script also fails closed if `lasterm-hub.exe` or `lasterm-agent.exe` reports a strict `x.y.z` version that does not match the first three components of the MSIX package version.

The source sidecars, the hub's addons and File Explorer's command must exist before packaging, the
addons from the same hub build as the hub (an empty placeholder is refused):

```text
packages\clients\desktop\src-tauri\lasterm-hub-x86_64-pc-windows-msvc.exe
packages\clients\desktop\src-tauri\lasterm-agent-x86_64-pc-windows-msvc.exe
packages\clients\desktop\src-tauri\lasterm_hub_lock.node
packages\clients\desktop\src-tauri\lasterm_tls_identity.node
packages\clients\desktop\src-tauri\lasterm_explorer_command.dll
```

The CI desktop job places those files from the Windows hub and agent artifacts, and builds File
Explorer's command with `scripts\build-explorer-command.ps1`, before it invokes the MSIX script.

## Local Packaging

Local packaging is optional; CI is the primary path.

Run on Windows with Node, Rust, pnpm dependencies, and the Windows SDK installed. `MakeAppx.exe` may be on `PATH`, or under the Windows Kits `10\bin\<version>\x64` directory.

Build and place the Windows sidecars first:

```powershell
.\scripts\build-agent.ps1
.\scripts\build-hub.ps1
.\scripts\build-explorer-command.ps1

Copy-Item .\dist\sea\lasterm-agent.exe .\packages\clients\desktop\src-tauri\lasterm-agent-x86_64-pc-windows-msvc.exe -Force
Copy-Item .\dist\sea\lasterm-hub.exe .\packages\clients\desktop\src-tauri\lasterm-hub-x86_64-pc-windows-msvc.exe -Force
Copy-Item .\dist\sea\lasterm_hub_lock.node, .\dist\sea\lasterm_tls_identity.node .\packages\clients\desktop\src-tauri\ -Force
Copy-Item .\dist\sea\lasterm_explorer_command.dll .\packages\clients\desktop\src-tauri\ -Force
```

Then package:

```powershell
.\packages\clients\desktop\msix\pack-msix.ps1
```

The output is unsigned:

```text
packages\clients\desktop\msix\out\Lasterm_<version>_x64.msix
```

If a locally installable smoke-test package is needed, sign the generated MSIX outside this script with a certificate-store or other non-argv secret workflow.

A build is a development build unless it was built with `LASTERM_CHANNEL=release`, as only the release workflow does; the hub and the desktop then use their own `lasterm-dev` directories, pipes and app identity. Such an MSIX still carries the Store package identity: installed, it replaces the Store install rather than running beside it. To run a development build beside the Store install, run it unpackaged (`scripts\build-desktop.ps1`, `scripts\dev\desktop-ui.ps1`, `pnpm dev`). `pack-msix.ps1 -Release`, which the release workflow passes, refuses a desktop or hub not built for the release channel.

## CI Validation Checklist

Validate these points on the next Windows CI dispatch or release run:

1. `pack-msix.ps1` discovers the preinstalled `MakeAppx.exe`.
2. `msix/out/stage/AppxManifest.xml` exists and names the resolved desktop executable.
3. The staged desktop executable, hub sidecar, and agent sidecar all pass the x64 PE check.
4. The sidecar version gate passes for `lasterm-hub.exe` and `lasterm-agent.exe`.
4a. `msix/out/stage` holds `lasterm_hub_lock.node` and `lasterm_tls_identity.node` beside `lasterm-hub.exe`.
4b. `msix/out/stage` holds `lasterm_explorer_command.dll`, an x64 PE that imports no Visual C++ runtime DLL.
5. `MakeAppx.exe pack /d ... /p ... /o` writes `Lasterm_<version>.0_x64.msix`.
6. Manual `ci.yml` dispatch exposes the `msix-x86_64-pc-windows-msvc` artifact when MSIX packaging is enabled.
7. Release runs keep the `.msix` as that run artifact; it is not uploaded to the release.

## First Partner Center Submission

The first submission is made by hand (#618). The release workflow's `store` job only
updates an app that is already published and live, so leave `STORE_PRODUCT_ID` unset
until this submission is live.

1. Create or open the app in Partner Center and reserve the product name.
2. Copy the Package/Identity values from Partner Center into the repository variables
   `MSIX_IDENTITY_NAME`, `MSIX_PUBLISHER` and `MSIX_PUBLISHER_DISPLAY_NAME`, which CI
   passes to `pack-msix.ps1`. A local package takes them as parameters:

```powershell
.\packages\clients\desktop\msix\pack-msix.ps1 `
  -IdentityName "TODO-FROM-PARTNER-CENTER" `
  -Publisher "CN=TODO-FROM-PARTNER-CENTER" `
  -PublisherDisplayName "TODO Publisher Display Name"
```

3. Submit the unsigned `.msix` from a release run's `msix-x86_64-pc-windows-msvc` artifact manually in Partner Center. Microsoft Store re-signs the package during ingestion.
4. In certification notes, explain `runFullTrust`: Lasterm is a developer terminal app that launches its packaged local hub and agent sidecars, listens only on localhost for its UI transport, and manages user-initiated terminal/SSH session subprocesses.
5. Attach Windows App Certification Kit results and document any accepted full-trust warnings.

## Releasing to the Microsoft Store

The release workflow's `store` job submits a release's unsigned MSIX after the
GitHub release is public, when `STORE_PRODUCT_ID` is set and the frozen MSIX build
is enabled. A failed Store job leaves the GitHub release published.

The job runs in the `microsoft-store` environment. Set it up under the repository's
Settings › Environments before the first run: `main` as the only deployment branch, and a
required reviewer. GitHub creates a missing environment without any rule, and then no
job waits. With these two rules:

- The job waits for its approval on the run's page. Answer within a few days: later
  releases may wait behind it, the run keeps the package it submits for 30 days at most,
  and GitHub fails a job left 30 days without an answer.
- Start a release for the Store from `main`: **Release Please**, or **Release**
  dispatched on `main` with the tag. A run of this job started by pushing a tag, or
  dispatched from another ref, fails once the GitHub release is public. Rerunning it
  keeps its ref, and a new dispatch refuses a public release: submit the package in
  Partner Center, or release a new version.

[Microsoft Learn: Publish app updates to Microsoft Store with GitHub Actions](https://learn.microsoft.com/en-us/windows/apps/publish/msstore-dev-cli/github-actions)
(updated 2026-08-30) requires a free product, an Entra application holding the
Manager role in Partner Center, and an app already published and live. Set
`STORE_PRODUCT_ID` only once #618's first manual submission is published and live.

The **Publish Microsoft Store version** workflow is scheduled every 15 minutes and can be
started manually from `main`. It reads the exact Partner Center submission and updates
`store-version.json` on the `store-publication` branch after confirmation. The Windows desktop
reads that public file for notices. The workflow does not modify the package or submission.

| Configuration | Kind | Value |
| --- | --- | --- |
| `STORE_PRODUCT_ID` | Repository variable | Store product ID; enables automatic submission |
| `PARTNER_CENTER_TENANT_ID` | `microsoft-store` secret | Associated Entra tenant ID |
| `PARTNER_CENTER_SELLER_ID` | `microsoft-store` secret | Partner Center seller ID |
| `PARTNER_CENTER_CLIENT_ID` | `microsoft-store` secret | Entra application client ID |
| `PARTNER_CENTER_CLIENT_SECRET` | `microsoft-store` secret | Entra application client secret |

The four secrets are also read from the repository while the environment does not hold
them; one set in the environment wins.
`STORE_PRODUCT_ID` stays a repository variable: GitHub reads it before the job enters
the environment.

Before it changes Partner Center, the job checks the package, the listing texts,
the news files and the four secrets, and stops if any check fails. It
then uploads the package as a draft, applies the reviewed `packaging/store/listing-*.md`
texts and What's new from news files added since the previous release, and sends
it to certification, set to go live as soon as it passes (publish mode
`Immediate`). Each draft starts as a copy of the previous submission, publish mode
included: without it, one submission switched to manual publication would hold
every later release, certified, until someone clicks *Publish now* in Partner
Center. The Store CLI it runs is MSStoreCLI v0.4.3, downloaded from
its GitHub release and refused unless its SHA-256 matches the one in the workflow. Each user-visible change adds its own news file in its pull
request (see `packaging/store/news/README.md`).

With no new news file, the job succeeds with a warning and leaves the uploaded
package in a draft. Follow the [draft recovery procedure](../../../../packaging/store/news/README.md#recover-an-uploaded-draft)
to add the notes and submit the existing package through GitHub Actions. A later
release can replace a draft still waiting.

Before rerunning a failed job, check the submission's status in Partner Center:
it may be unchanged, a draft, or already in certification if the runner failed
after the publish request reached Partner Center.

Only one Store job runs at a time, and up to 100 others wait. The lock ends
with the job, not with certification: a release whose job runs while the previous
submission is still in certification may fail to submit; submit it from Partner
Center once certification ends. Retrieval of the package the Store signs,
attachment to the release (#619), and winget publication are later work.
