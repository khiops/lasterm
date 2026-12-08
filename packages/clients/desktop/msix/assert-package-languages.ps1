param(
  [Parameter(Mandatory)][string]$Path
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
if ($PSVersionTable.PSEdition -eq "Desktop") {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
}

$inventory = Join-Path $PSScriptRoot "../../../shared/src/display-languages.json"
$expected = @(
  Get-Content -LiteralPath $inventory -Raw |
    ConvertFrom-Json |
    ForEach-Object { $_.locale } |
    Sort-Object
)

$archive = [System.IO.Compression.ZipFile]::OpenRead($Path)
try {
  $entry = $archive.GetEntry("AppxManifest.xml")
  if ($null -eq $entry) {
    throw "Packaged MSIX has no AppxManifest.xml: $Path"
  }
  $stream = $entry.Open()
  try {
    $reader = [System.Xml.XmlReader]::Create($stream)
    try {
      $manifest = [System.Xml.XmlDocument]::new()
      $manifest.Load($reader)
    } finally {
      $reader.Dispose()
    }
  } finally {
    $stream.Dispose()
  }
} finally {
  $archive.Dispose()
}

$ns = [System.Xml.XmlNamespaceManager]::new($manifest.NameTable)
$ns.AddNamespace("m", "http://schemas.microsoft.com/appx/manifest/foundation/windows10")
$actual = @(
  $manifest.SelectNodes("/m:Package/m:Resources/m:Resource/@Language", $ns) |
    ForEach-Object { $_.Value } |
    Sort-Object
)
if (($expected -join ",") -ne ($actual -join ",")) {
  throw "Packaged MSIX languages do not match the display language inventory. Expected: $($expected -join ', '). Found: $($actual -join ', ')."
}

Write-Host "Packaged MSIX languages verified: $($actual -join ', ')"
