#requires -Version 5.1
# Build-time only. Use the pinned local build dependency, never execute code from a downloaded installer.
param(
    [Parameter(Mandatory)][string] $InstallerDirectory,
    [Parameter(Mandatory)][string] $Vendor,
    [Parameter(Mandatory)][string] $Scratch
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
$packages = @(Get-ChildItem -LiteralPath $InstallerDirectory -Filter '*-full.nupkg' -File)
if ($packages.Count -ne 1) { throw 'Expected one full package.' }
$package = $packages[0].FullName
$target = Join-Path $Scratch 'extraction'
if (Test-Path -LiteralPath $target) { throw 'Extraction directory already exists.' }
$app = Join-Path $target 'app'
$assembly = [Reflection.Assembly]::LoadFile((Get-Item -LiteralPath (Join-Path $Vendor 'Squirrel.exe')).FullName)
$extract = $assembly.GetType('Squirrel.ReleasePackage', $true).GetMethod('ExtractZipForInstall', [type[]]@([string],[string],[string]))
if (!$extract) { throw 'Missing Squirrel installation reader.' }
$archive = [IO.Compression.ZipFile]::OpenRead($package)
$digest = [Security.Cryptography.SHA256]::Create()
try {
    $files = @{}
    foreach ($entry in $archive.Entries) {
        if (!$entry.FullName.StartsWith('lib/net45/', [StringComparison]::Ordinal)) { continue }
        $relative = $entry.FullName.Substring('lib/net45/'.Length)
        if ($relative.Contains('\') -or $relative.Contains(':') -or $relative -match '(^|/)\.\.(/|$)' -or $relative.StartsWith('/')) { throw 'Invalid application path.' }
        if (!$entry.Name) { continue }
        $path = if ($relative -ceq 'AcademicCloud_ExecutionStub.exe') { Join-Path $target 'AcademicCloud.exe' } else { Join-Path $app $relative }
        $files.Add($path, $entry)
    }
    if (!$files.Count) { throw 'Empty application package.' }
    # The sequential reader can return success after a partial extraction.
    $task = $extract.Invoke($null, [string[]]@($package,$app,$target))
    $task.GetAwaiter().GetResult() | Out-Null
    foreach ($path in $files.Keys) {
        $entry = $files[$path]
        if (![IO.File]::Exists($path) -or [IO.FileInfo]::new($path).Length -ne $entry.Length) {
            throw "Incomplete Squirrel extraction at $($entry.FullName)"
        }
        $inputStream = $entry.Open()
        try { $expected = [BitConverter]::ToString($digest.ComputeHash($inputStream)) } finally { $inputStream.Dispose() }
        $actualStream = [IO.File]::OpenRead($path)
        try { $actual = [BitConverter]::ToString($digest.ComputeHash($actualStream)) } finally { $actualStream.Dispose() }
        if ($expected -cne $actual) { throw "Squirrel extraction mismatch at $($entry.FullName)" }
    }
    Write-Output "Squirrel extraction verified for $($files.Count) files."
} finally {
    $archive.Dispose()
    $digest.Dispose()
    # The packager owns the scratch directory and cleans it up after this process exits.
}
