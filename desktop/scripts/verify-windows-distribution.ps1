[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $SetupPath,
    [Parameter(Mandatory)] [string] $ExpectedVersion,
    [Parameter(Mandatory)] [string] $SevenZipPath,
    [string] $ApplicationDirectory,
    [switch] $InstalledApplication,
    [switch] $RequireSigned
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
. (Join-Path $PSScriptRoot '../src/windows-update.ps1')

$setup = Get-Item -LiteralPath $SetupPath
$sevenZip = (Get-Item -LiteralPath $SevenZipPath).FullName
if ($ExpectedVersion -cnotmatch '^\d+\.\d+\.\d+$') { throw 'ExpectedVersion must use major.minor.patch.' }
if ($setup.VersionInfo.ProductVersion -cne $ExpectedVersion -or
    $setup.VersionInfo.ProductName -cne 'AcademicCloud scholarly research workstation' -or
    $setup.VersionInfo.OriginalFilename -ine 'Setup.exe') {
    throw 'Setup has an unexpected Windows product identity or version.'
}

$packageName = "AcademicCloud-$ExpectedVersion-full.nupkg"
$package = Get-Item -LiteralPath (Join-Path $setup.DirectoryName $packageName)
$releases = Get-Item -LiteralPath (Join-Path $setup.DirectoryName 'RELEASES')
$releaseHash = & node.exe (Join-Path $PSScriptRoot 'verify-release-entry.mjs') $releases.FullName $ExpectedVersion $setup.Length $package.Length
if ($LASTEXITCODE -ne 0 -or $releaseHash -cnotmatch '^[a-f0-9]{40}$') {
    throw "RELEASES or installer size is invalid for the desktop updater. Expected one latest full entry for $packageName."
}
$packageSha1 = (Get-FileHash -LiteralPath $package.FullName -Algorithm SHA1).Hash
if ($releaseHash -ine $packageSha1) {
    throw "RELEASES does not match $packageName."
}
$packageSha256 = (Get-FileHash -LiteralPath $package.FullName).Hash
$releasesSha256 = (Get-FileHash -LiteralPath $releases.FullName).Hash

$scratch = [IO.Directory]::CreateDirectory((Join-Path ([IO.Path]::GetTempPath()) ('ac-squirrel-read-' + [Guid]::NewGuid().ToString('N'))))
try {
    # 7-Zip opens the compressed data in the PE resource without starting Setup.
    $output = & $sevenZip e -y "-o$($scratch.FullName)" -- $setup.FullName $packageName 'RELEASES' 'Update.exe'
    if ($LASTEXITCODE -ne 0) { throw "Could not read Setup resources with 7-Zip.`n$($output -join "`n")" }
    $embeddedPackageHash = (Get-FileHash -LiteralPath (Join-Path $scratch.FullName $packageName)).Hash
    $embeddedReleasesHash = (Get-FileHash -LiteralPath (Join-Path $scratch.FullName 'RELEASES')).Hash
    if ($embeddedPackageHash -cne $packageSha256 -or $embeddedReleasesHash -cne $releasesSha256) {
        throw 'The package or RELEASES embedded in Setup differs from the external distribution.'
    }
    $updatePath = Join-Path $scratch.FullName 'Update.exe'
    $updateSha256 = (Get-FileHash -LiteralPath $updatePath).Hash
    if ($RequireSigned) {
        $updateSignature = Get-AuthenticodeSignature -LiteralPath $updatePath
        $updatePublisher = Get-VerifiedSigner $updateSignature
        if (!$updatePublisher) {
            throw 'Embedded Update.exe requires a valid embedded Authenticode signature.'
        }
    }
} finally {
    Get-ChildItem -LiteralPath $scratch.FullName -File | Remove-Item
    Remove-Item -LiteralPath $scratch.FullName
}

$payloadFiles = @(
    'AcademicCloud.exe'
    'resources/app.asar'
    'resources/local-core/runtime-manifest.json'
    'resources/local-core/backend/dist/local-runtime/entry.js'
    'resources/local-core/node.exe'
)
$verifyDistribution = [version]$ExpectedVersion -ge [version]'0.3.6'
if ($verifyDistribution) { $payloadFiles += @('LICENSE', 'LICENSES.chromium.html', 'version') }
if ($InstalledApplication -and (!$ApplicationDirectory -or !$verifyDistribution)) {
    throw 'Installed verification requires a full application directory and version 0.3.6 or newer.'
}
$installedLog = $null
$payload = [ordered] @{}
$matchedFiles = 0
$setupSignature = Get-AuthenticodeSignature -LiteralPath $setup.FullName
$distributionPublisher = $null
$appSignature = $null
$processDescription = $null
$archive = [IO.Compression.ZipFile]::OpenRead($package.FullName)
try {
    $entryCount = $archive.Entries.Count
    $prefix = 'lib/net45/'
    [long] $expandedBytes = 0
    $entries = @{}
    foreach ($entry in $archive.Entries) {
        if (!$entry.Name -or !$entry.FullName.StartsWith($prefix, [StringComparison]::Ordinal)) { continue }
        $path = $entry.FullName.Substring($prefix.Length)
        if ($entries.ContainsKey($path)) { throw "Duplicate Windows package file at $path." }
        $entries.Add($path, $entry)
        $expandedBytes += $entry.Length
    }
    foreach ($path in $payloadFiles) {
        if (!$entries[$path] -or !$entries[$path].Length) { throw "Expected a nonempty payload file at $path." }
    }
    if ($RequireSigned) {
        $publisher = Get-VerifiedPublisher $setup.VersionInfo $setupSignature 'AcademicCloud scholarly research workstation' $ExpectedVersion 'Setup.exe'
        if (!$publisher) { throw 'Setup requires a valid embedded Authenticode signature.' }
        if ($publisher -cne $updatePublisher) {
            throw 'Setup and embedded Update.exe signing certificates differ.'
        }
    }
    $checkProcessName = [version]$ExpectedVersion -ge [version]'0.3.7'
    if ($RequireSigned -or $checkProcessName) {
        # Squirrel can sign after packaging. Verify the shipped binary even without a comparison directory.
        $client = Join-Path ([IO.Path]::GetTempPath()) ('ac-squirrel-client-' + [Guid]::NewGuid().ToString('N') + '.exe')
        try {
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entries['AcademicCloud.exe'], $client)
            $info = (Get-Item -LiteralPath $client).VersionInfo
            $processDescription = $info.FileDescription
            if ($checkProcessName -and ($info.FileDescription -cne 'AcademicCloud' -or
                $info.InternalName -cne 'AcademicCloud' -or $info.OriginalFilename -ine 'AcademicCloud.exe')) {
                throw 'Packaged client has an unexpected Windows process name.'
            }
            if ($RequireSigned) {
                $signature = Get-AuthenticodeSignature -LiteralPath $client
                $distributionPublisher = Get-VerifiedPublisher $info $signature 'AcademicCloud Desktop' $ExpectedVersion 'AcademicCloud.exe'
                if (!$distributionPublisher) { throw 'Packaged client requires the expected PE identity and a valid embedded Authenticode signature.' }
                if ($publisher -cne $distributionPublisher) { throw 'Setup and packaged client signing certificates differ.' }
                $appSignature = $signature.Status.ToString()
            }
        } finally {
            [IO.File]::Delete($client)
        }
    }
    # Older installers omitted Electron's version and Chromium notices. Preserve their historical checks.
    $paths = $payloadFiles
    if ($ApplicationDirectory -and $verifyDistribution) {
        $root = (Get-Item -LiteralPath $ApplicationDirectory).FullName.TrimEnd('\') + '\'
        $paths = foreach ($file in [IO.Directory]::EnumerateFiles($root, '*', [IO.SearchOption]::AllDirectories)) {
            $relative = $file.Substring($root.Length).Replace('\', '/')
            # Squirrel writes this log beside the installed client after unpacking.
            if ($InstalledApplication -and $relative -ceq 'Squirrel-UpdateSelf.log' -and !$entries.ContainsKey($relative)) {
                $log = Get-Item -LiteralPath $file -Force
                if ($log.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected updater log link.' }
                $installedLog = @{ name = $relative; bytes = $log.Length; sha256 = (Get-FileHash -LiteralPath $file).Hash }
                continue
            }
            $relative
        }
    }
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        foreach ($path in $paths) {
            if (!$entries[$path]) { throw "Missing application file in package at $path." }
            $stream = $entries[$path].Open()
            try { $hash = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') } finally { $stream.Dispose() }
            if ($ApplicationDirectory) {
                $file = [IO.File]::OpenRead((Join-Path $ApplicationDirectory $path))
                try { $appHash = [BitConverter]::ToString($sha.ComputeHash($file)).Replace('-', '') } finally { $file.Dispose() }
                if ($appHash -cne $hash) { throw "Application file differs from the package at $path." }
                $matchedFiles++
            }
            if ($path -in $payloadFiles) { $payload[$path] = $hash }
            $entries.Remove($path)
        }
    } finally { $sha.Dispose() }
    if ($ApplicationDirectory -and $verifyDistribution) {
        # Squirrel generates the launch stub while building the full package.
        $entries.Remove('AcademicCloud_ExecutionStub.exe')
        if ($entries.Count) { throw "Unexpected files in the application package: $($entries.Keys -join ', ')" }
    }
} finally { $archive.Dispose() }

if ($ApplicationDirectory) {
    $app = Get-Item -LiteralPath (Join-Path $ApplicationDirectory 'AcademicCloud.exe')
    if ($app.VersionInfo.ProductVersion -cne $ExpectedVersion -or
        $app.VersionInfo.ProductName -cne 'AcademicCloud Desktop' -or
        $app.VersionInfo.OriginalFilename -ine 'AcademicCloud.exe') {
        throw 'Application has an unexpected Windows product identity or version.'
    }
    $appSignature = (Get-AuthenticodeSignature -LiteralPath $app.FullName).Status.ToString()
}

[ordered] @{
    version = $ExpectedVersion
    processDescription = $processDescription
    setupBytes = $setup.Length
    setupSha256 = (Get-FileHash -LiteralPath $setup.FullName).Hash
    setupAuthenticode = $setupSignature.Status.ToString()
    verifiedSigningCertificateSha256 = $distributionPublisher
    packageBytes = $package.Length
    expandedPayloadBytes = $expandedBytes
    # Local Setup already exists. Include SquirrelTemp and the packages copy on the same volume.
    estimatedSameVolumeInstallBytes = $expandedBytes + 2 * $package.Length
    packageEntries = $entryCount
    packageSha1 = $packageSha1
    packageSha256 = $packageSha256
    releasesSha256 = $releasesSha256
    embeddedUpdaterSha256 = $updateSha256
    payloadSha256 = $payload
    matchedApplicationFiles = $matchedFiles
    applicationDirectoryMatched = [bool] $ApplicationDirectory
    applicationAuthenticode = $appSignature
    installedUpdaterLog = $installedLog
} | ConvertTo-Json -Depth 3
