param(
  [string]$Configuration = "release",
  [string]$IdentityName,
  [string]$Publisher,
  [string]$PublisherDisplayName,
  [string]$Version,
  [string]$Output,
  [switch]$SkipBuild,
  # Stages the executable, the sidecars, the manifest and bundle.resources in
  # out\stage, then stops: no check of the binaries, no package, no Windows SDK.
  # pack-msix.spec.ts runs the staging this way.
  [switch]$StageOnly,
  # A release package: refuses unless the desktop and the hub were both built
  # for the release channel (assert-release-binary.ps1, #1084). The release
  # workflow passes it; without it, a development build packs too, into a
  # package that keeps the Store identity and is no side-by-side install.
  [switch]$Release
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Resolve-PathStrict([string]$Path) {
  return (Resolve-Path -LiteralPath $Path -ErrorAction Stop).Path
}

function Convert-ToAppxVersion([string]$RawVersion) {
  $parts = $RawVersion.Split(".")
  if ($parts.Length -gt 4) {
    throw "MSIX version must have at most four numeric components: $RawVersion"
  }

  $normalized = @()
  foreach ($part in $parts) {
    if ($part -notmatch "^\d+$") {
      throw "MSIX version components must be numeric: $RawVersion"
    }
    $normalized += [string][int]$part
  }

  while ($normalized.Length -lt 4) {
    $normalized += "0"
  }

  return ($normalized -join ".")
}

function Convert-ToSidecarVersion([string]$RawVersion) {
  $appxVersion = Convert-ToAppxVersion $RawVersion
  $parts = $appxVersion.Split(".")
  if ([int]$parts[3] -ne 0) {
    throw "Sidecar version gate requires an MSIX version with a zero revision component because sidecars report strict x.y.z versions: $appxVersion"
  }

  return ($parts[0..2] -join ".")
}

function Set-ManifestValues(
  [string]$ManifestPath,
  [string]$IdentityName,
  [string]$Publisher,
  [string]$PublisherDisplayName,
  [string]$Version,
  [string]$Executable
) {
  [xml]$manifest = Get-Content -LiteralPath $ManifestPath -Raw
  $ns = New-Object System.Xml.XmlNamespaceManager($manifest.NameTable)
  $ns.AddNamespace("m", "http://schemas.microsoft.com/appx/manifest/foundation/windows10")

  $identity = $manifest.SelectSingleNode("/m:Package/m:Identity", $ns)
  $properties = $manifest.SelectSingleNode("/m:Package/m:Properties", $ns)
  $application = $manifest.SelectSingleNode("/m:Package/m:Applications/m:Application", $ns)
  if ($null -eq $identity -or $null -eq $properties -or $null -eq $application) {
    throw "AppxManifest.xml is missing Identity, Properties, or Applications/Application."
  }

  if ($IdentityName) {
    $identity.SetAttribute("Name", $IdentityName)
  }
  if ($Publisher) {
    $identity.SetAttribute("Publisher", $Publisher)
  }
  if ($Version) {
    $identity.SetAttribute("Version", (Convert-ToAppxVersion $Version))
  }
  $identity.SetAttribute("ProcessorArchitecture", "x64")
  if ($PublisherDisplayName) {
    $publisherNode = $properties.SelectSingleNode("m:PublisherDisplayName", $ns)
    if ($null -eq $publisherNode) {
      throw "AppxManifest.xml is missing Properties/PublisherDisplayName."
    }
    $publisherNode.InnerText = $PublisherDisplayName
  }
  if ($Executable) {
    $application.SetAttribute("Executable", $Executable)
  }

  $settings = New-Object System.Xml.XmlWriterSettings
  $settings.Encoding = New-Object System.Text.UTF8Encoding($false)
  $settings.Indent = $true
  $settings.NewLineChars = "`r`n"
  $writer = [System.Xml.XmlWriter]::Create($ManifestPath, $settings)
  try {
    $manifest.Save($writer)
  } finally {
    $writer.Dispose()
  }
}

function Copy-RequiredFile([string]$Source, [string]$Destination) {
  if (-not (Test-Path -LiteralPath $Source -PathType Leaf)) {
    throw "Required file not found: $Source"
  }
  Copy-Item -LiteralPath $Source -Destination $Destination -Force
}

function Resolve-MakeAppx {
  return Resolve-SdkTool "MakeAppx.exe"
}

# MakePri.exe ships beside MakeAppx.exe in every Windows SDK.
function Resolve-MakePri {
  return Resolve-SdkTool "MakePri.exe"
}

function Resolve-SdkTool([string]$ToolName) {
  $command = Get-Command $ToolName -ErrorAction SilentlyContinue
  if ($command) {
    return $command.Source
  }

  $programFilesX86 = [Environment]::GetEnvironmentVariable("ProgramFiles(x86)")
  if ($programFilesX86) {
    $kitsRoot = Join-Path $programFilesX86 "Windows Kits\10\bin"
  } else {
    $kitsRoot = $null
  }

  if ($kitsRoot -and (Test-Path -LiteralPath $kitsRoot -PathType Container)) {
    $candidates = Get-ChildItem -LiteralPath $kitsRoot -Directory -ErrorAction SilentlyContinue |
      Sort-Object Name -Descending |
      ForEach-Object {
        Join-Path $_.FullName "x64\$ToolName"
      } |
      Where-Object {
        Test-Path -LiteralPath $_ -PathType Leaf
      }

    $candidate = @($candidates) | Select-Object -First 1
    if ($candidate) {
      return $candidate
    }
  }

  throw "$ToolName was not found. Run this script on windows-latest or a Windows machine with the Windows SDK installed."
}

function Get-CargoPackageName([string]$CargoTomlPath) {
  if (-not (Test-Path -LiteralPath $CargoTomlPath -PathType Leaf)) {
    throw "Cargo manifest not found: $CargoTomlPath"
  }

  $inPackage = $false
  foreach ($line in Get-Content -LiteralPath $CargoTomlPath) {
    $trimmed = $line.Trim()
    # Case-sensitive, as TOML keys are and as build.rs of lasterm-explorer-command reads them.
    if ($trimmed -cmatch '^\[(.+)\]$') {
      $inPackage = ($matches[1] -ceq "package")
      continue
    }
    if ($inPackage -and $trimmed -cmatch '^name\s*=\s*"([^"]+)"') {
      return $matches[1]
    }
  }

  throw "Could not resolve [package] name from $CargoTomlPath"
}

function Resolve-DesktopExecutablePath(
  [string]$SrcTauriDir,
  [string]$TargetTriple,
  [string]$Configuration,
  [string]$BinaryName
) {
  $candidates = @(
    (Join-Path $SrcTauriDir "target\$TargetTriple\$Configuration\$BinaryName"),
    (Join-Path $SrcTauriDir "target\$Configuration\$BinaryName")
  )

  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
      return (Resolve-PathStrict $candidate)
    }
  }

  throw "Could not find x64 desktop executable '$BinaryName'. Checked: $($candidates -join ', '). Build the x86_64-pc-windows-msvc target first, or rerun without -SkipBuild."
}

function Assert-PeMachineX64([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    throw "PE sanity check failed because the file is missing: $Path"
  }

  $stream = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
  try {
    $reader = [System.IO.BinaryReader]::new($stream)
    try {
      if ($reader.ReadUInt16() -ne 0x5A4D) {
        throw "PE sanity check failed for ${Path}: missing MZ header."
      }

      $stream.Seek(0x3C, [System.IO.SeekOrigin]::Begin) | Out-Null
      $peOffset = $reader.ReadInt32()
      if ($peOffset -lt 0 -or $peOffset -gt ($stream.Length - 6)) {
        throw "PE sanity check failed for ${Path}: invalid PE header offset $peOffset."
      }

      $stream.Seek($peOffset, [System.IO.SeekOrigin]::Begin) | Out-Null
      if ($reader.ReadUInt32() -ne 0x00004550) {
        throw "PE sanity check failed for ${Path}: missing PE signature."
      }

      $machine = $reader.ReadUInt16()
      if ($machine -ne 0x8664) {
        throw ("PE sanity check failed for {0}: machine 0x{1:X4}, expected x64/AMD64 0x8664." -f $Path, $machine)
      }
    } finally {
      $reader.Dispose()
    }
  } finally {
    $stream.Dispose()
  }
}

function Invoke-NativeCapture(
  [string]$FilePath,
  [string[]]$Arguments,
  [int]$TimeoutSeconds = 15
) {
  $psi = [System.Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = $FilePath
  $psi.Arguments = (($Arguments | ForEach-Object {
    if ($_ -match '[\s"]') {
      '"' + ($_ -replace '"', '\"') + '"'
    } else {
      $_
    }
  }) -join " ")
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true

  $process = [System.Diagnostics.Process]::new()
  $process.StartInfo = $psi
  try {
    if (-not $process.Start()) {
      throw "Failed to start $FilePath"
    }
    if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
      $process.Kill()
      throw "Timed out running $FilePath $($Arguments -join ' ')"
    }

    return [pscustomobject]@{
      ExitCode = $process.ExitCode
      StdOut = $process.StandardOutput.ReadToEnd()
      StdErr = $process.StandardError.ReadToEnd()
    }
  } finally {
    $process.Dispose()
  }
}

function Read-VersionFromOutput([string]$Output, [string]$BinaryName) {
  $match = [regex]::Match($Output, "\b(\d+\.\d+\.\d+)\b")
  if (-not $match.Success) {
    throw "Could not read $BinaryName version from output: $Output"
  }
  return $match.Groups[1].Value
}

function Assert-StagedSidecarVersions(
  [string]$StageDir,
  [string]$ExpectedVersion
) {
  $hubPath = Join-Path $StageDir "lasterm-hub.exe"
  $agentPath = Join-Path $StageDir "lasterm-agent.exe"
  foreach ($path in @($hubPath, $agentPath)) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
      throw "Staged sidecar is missing: $path"
    }
  }

  $agentResult = Invoke-NativeCapture -FilePath $agentPath -Arguments @("--version")
  if ($agentResult.ExitCode -ne 0) {
    throw "Staged lasterm-agent.exe --version failed with exit code $($agentResult.ExitCode): $($agentResult.StdErr)$($agentResult.StdOut)"
  }
  $agentVersion = Read-VersionFromOutput -Output "$($agentResult.StdOut)`n$($agentResult.StdErr)" -BinaryName "lasterm-agent.exe"
  if ($agentVersion -ne $ExpectedVersion) {
    throw "Staged lasterm-agent.exe version $agentVersion does not match packaged version $ExpectedVersion. Rebuild and restage the Windows sidecars before packing MSIX."
  }

  $hubResult = Invoke-NativeCapture -FilePath $hubPath -Arguments @("agent", "status", "--json")
  if ($hubResult.ExitCode -ne 0) {
    throw "Staged lasterm-hub.exe agent status --json failed with exit code $($hubResult.ExitCode): $($hubResult.StdErr)$($hubResult.StdOut)"
  }

  try {
    $snapshot = $hubResult.StdOut | ConvertFrom-Json
  } catch {
    throw "Staged lasterm-hub.exe returned invalid agent status JSON: $($hubResult.StdOut)"
  }

  if ($snapshot.hub_version -ne $ExpectedVersion) {
    throw "Staged lasterm-hub.exe version $($snapshot.hub_version) does not match packaged version $ExpectedVersion. Rebuild and restage the Windows sidecars before packing MSIX."
  }

  $bundled = @($snapshot.targets | Where-Object { $_.os -eq "windows" -and $_.arch -eq "x64" }) | Select-Object -First 1
  if (-not $bundled) {
    throw "Staged lasterm-hub.exe did not report a bundled agent row for windows/x64."
  }
  if ($bundled.status -ne "bundled") {
    throw "Staged lasterm-hub.exe reported windows/x64 sidecar status '$($bundled.status)', expected 'bundled'. Rebuild and restage the Windows sidecars before packing MSIX."
  }
  if ($bundled.version -ne $ExpectedVersion) {
    throw "Staged lasterm-hub.exe reports bundled agent version $($bundled.version), expected packaged version $ExpectedVersion. Rebuild and restage the Windows sidecars before packing MSIX."
  }

  Write-Host "Sidecar version gate passed: lasterm-hub.exe=$ExpectedVersion lasterm-agent.exe=$ExpectedVersion"
}

$scriptDir = Split-Path -Parent $PSCommandPath
$desktopDir = Resolve-PathStrict (Join-Path $scriptDir "..")
$srcTauriDir = Resolve-PathStrict (Join-Path $desktopDir "src-tauri")
$manifestPath = Resolve-PathStrict (Join-Path $scriptDir "Package.appxmanifest")
$cargoTomlPath = Resolve-PathStrict (Join-Path $srcTauriDir "Cargo.toml")
$stageDir = Join-Path $scriptDir "out\stage"
$assetsDir = Join-Path $stageDir "Assets"
$packageOutDir = Join-Path $scriptDir "out"
$windowsX64RustTarget = "x86_64-pc-windows-msvc"
$msixArch = "x64"
if (-not $StageOnly) {
  $makeAppx = Resolve-MakeAppx
}
$desktopBinaryName = "$(Get-CargoPackageName $cargoTomlPath).exe"

$tauriConfig = Get-Content -LiteralPath (Join-Path $srcTauriDir "tauri.conf.json") -Raw | ConvertFrom-Json
if (-not $Version) {
  $Version = $tauriConfig.version
}
$appxVersion = Convert-ToAppxVersion $Version
$sidecarVersion = Convert-ToSidecarVersion $Version

if (-not $Output) {
  $Output = Join-Path $packageOutDir "Lasterm_$($appxVersion)_$msixArch.msix"
}

if (-not $SkipBuild) {
  Push-Location $desktopDir
  try {
    & pnpm tauri build --no-bundle --target $windowsX64RustTarget
    if ($LASTEXITCODE -ne 0) {
      throw "Tauri build failed with exit code $LASTEXITCODE."
    }
  } finally {
    Pop-Location
  }
}

$mainExe = Resolve-DesktopExecutablePath `
  -SrcTauriDir $srcTauriDir `
  -TargetTriple $windowsX64RustTarget `
  -Configuration $Configuration `
  -BinaryName $desktopBinaryName

$hubSidecar = Join-Path $srcTauriDir "lasterm-hub-$windowsX64RustTarget.exe"
$agentSidecar = Join-Path $srcTauriDir "lasterm-agent-$windowsX64RustTarget.exe"

if ($Release) {
  & (Join-Path $scriptDir "assert-release-binary.ps1") -Path @($mainExe, $hubSidecar)
}

Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path $stageDir, $assetsDir -Force | Out-Null
New-Item -ItemType Directory -Path $packageOutDir -Force | Out-Null

Copy-RequiredFile $mainExe (Join-Path $stageDir $desktopBinaryName)
Copy-RequiredFile $hubSidecar (Join-Path $stageDir "lasterm-hub.exe")
Copy-RequiredFile $agentSidecar (Join-Path $stageDir "lasterm-agent.exe")
Copy-RequiredFile $manifestPath (Join-Path $stageDir "AppxManifest.xml")
# What Tauri installs beside the executable, its bundle.resources (a file in
# src-tauri → its path there), staged the same way at the package root: the
# hub's native addons, which it loads from its own directory, refusing any whose
# bytes differ from what it was built with (#889). Installed under WindowsApps,
# they are part of the signed package and read-only to every user account.
foreach ($resource in $tauriConfig.bundle.resources.PSObject.Properties) {
  $source = Join-Path $srcTauriDir $resource.Name
  Copy-RequiredFile $source (Join-Path $stageDir $resource.Value)
  if ((Get-Item -LiteralPath $source).Length -eq 0) {
    throw "$source is empty, a placeholder rather than the hub's addon. Place the files the hub was built with (dist\sea) in src-tauri, as scripts\build-desktop.ps1 does."
  }
}
Get-ChildItem -Path (Join-Path (Split-Path -Parent $mainExe) "*") -File -Include "*.dll" |
  Copy-Item -Destination $stageDir -Force
# File Explorer's "Open in lasterm" command (#1236), which the manifest
# registers as the package's COM server: copied after the DLLs beside the
# executable, so a file of that name there cannot replace it, and checked as
# the x64 library Explorer loads.
$explorerCommand = Join-Path $srcTauriDir "lasterm_explorer_command.dll"
$stagedExplorerCommand = Join-Path $stageDir "lasterm_explorer_command.dll"
Copy-RequiredFile $explorerCommand $stagedExplorerCommand
if ((Get-Item -LiteralPath $explorerCommand).Length -eq 0) {
  throw "$explorerCommand is empty. Build it with scripts\build-explorer-command.ps1 and place dist\sea\lasterm_explorer_command.dll in src-tauri."
}
Assert-PeMachineX64 $stagedExplorerCommand
if ($StageOnly) {
  Write-Host "Staged in $stageDir"
  return
}

foreach ($exe in @($desktopBinaryName, "lasterm-hub.exe", "lasterm-agent.exe")) {
  Assert-PeMachineX64 (Join-Path $stageDir $exe)
}

Assert-StagedSidecarVersions `
  -StageDir $stageDir `
  -ExpectedVersion $sidecarVersion

# The logos, one file per scale or target size, rendered by `pnpm icons` from
# packaging/brand. The manifest names each one without its qualifiers
# (Assets\StoreLogo.png); resources.pri, built below, maps that name to them.
$sourceAssetsDir = Resolve-PathStrict (Join-Path $scriptDir "Assets")
foreach ($logo in @("StoreLogo", "Square44x44Logo", "Square71x71Logo", "Square150x150Logo", "Wide310x150Logo", "Square310x310Logo")) {
  if (-not (Test-Path -LiteralPath (Join-Path $sourceAssetsDir "$logo.scale-100.png") -PathType Leaf)) {
    throw "Missing $logo.scale-100.png in $sourceAssetsDir. Run 'pnpm icons'."
  }
}
Get-ChildItem -LiteralPath $sourceAssetsDir -File -Filter "*.png" |
  Copy-Item -Destination $assetsDir -Force

Set-ManifestValues `
  -ManifestPath (Join-Path $stageDir "AppxManifest.xml") `
  -IdentityName $IdentityName `
  -Publisher $Publisher `
  -PublisherDisplayName $PublisherDisplayName `
  -Version $appxVersion `
  -Executable $desktopBinaryName

# Index the qualified logos (scale-200, targetsize-24_altform-unplated…) so
# Windows picks the right file for each display. Without resources.pri, the
# manifest's unqualified names would point at nothing.
$makePri = Resolve-MakePri
$priConfig = Join-Path $packageOutDir "priconfig.xml"
& $makePri createconfig /cf $priConfig /dq en-US /pv 10.0.0 /o
if ($LASTEXITCODE -ne 0) {
  throw "MakePri createconfig failed with exit code $LASTEXITCODE."
}
# The default config splits scales and languages into resource packs, for a
# bundle. This is one .msix: every candidate has to be in its resources.pri.
[xml]$priXml = Get-Content -LiteralPath $priConfig -Raw
$packagingNode = $priXml.SelectSingleNode("/resources/packaging")
if ($packagingNode) {
  [void]$packagingNode.ParentNode.RemoveChild($packagingNode)
}
$priXml.Save($priConfig)
& $makePri new /pr $stageDir /cf $priConfig /mn (Join-Path $stageDir "AppxManifest.xml") /of (Join-Path $stageDir "resources.pri") /o
if ($LASTEXITCODE -ne 0) {
  throw "MakePri new failed with exit code $LASTEXITCODE."
}

$packArgs = @(
  "pack",
  "/d",
  $stageDir,
  "/p",
  $Output,
  "/o"
)

Write-Host "Using MakeAppx.exe: $makeAppx"
Write-Host "Desktop executable: $desktopBinaryName ($mainExe)"

& $makeAppx @packArgs
if ($LASTEXITCODE -ne 0) {
  throw "MakeAppx pack failed with exit code $LASTEXITCODE."
}

$resolvedOutput = Resolve-PathStrict $Output
& (Join-Path $scriptDir "assert-package-languages.ps1") -Path $resolvedOutput
Write-Host "MSIX written to $resolvedOutput"
