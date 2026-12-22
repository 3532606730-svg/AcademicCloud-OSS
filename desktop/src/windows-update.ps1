function Get-VerifiedPublisher($info, $signature, $product, $version, $originalName) {
    if ($info.ProductName -cne $product -or $info.ProductVersion -cne $version -or $info.OriginalFilename -ine $originalName) { return $null }
    return Get-VerifiedSigner $signature
}

function Get-VerifiedSigner($signature) {
    if ($signature.Status -ne 'Valid' -or $signature.SignatureType -ne 'Authenticode' -or !$signature.SignerCertificate) { return $null }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash($signature.SignerCertificate.RawData)) }
    finally { $sha.Dispose() }
}

function Get-PublisherKey($path, $product, $version, $originalName) {
    $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($path)
    $signature = Get-AuthenticodeSignature -LiteralPath $path
    return Get-VerifiedPublisher $info $signature $product $version $originalName
}

function Test-UpgradePair($publisher, $release, $currentVersion, $releaseVersion) {
    return $publisher -and $release -and $publisher -ceq $release -and ([version]$releaseVersion -gt [version]$currentVersion)
}

if ($MyInvocation.InvocationName -eq '.') { return }
$ErrorActionPreference = 'Stop'
$clientLock = $null
$setupLock = $null
$installer = $null
$stage = $env:AC_UPDATE_STAGE
try {
    Import-Module ([IO.Path]::Combine($PSHOME, 'Modules', 'Microsoft.PowerShell.Security', 'Microsoft.PowerShell.Security.psd1')) -ErrorAction Stop
    $client = $env:AC_UPDATE_CLIENT
    $clientLock = [IO.File]::Open($client, 'Open', 'Read', 'Read')
    $publisher = Get-PublisherKey $client 'AcademicCloud Desktop' $env:AC_UPDATE_CURRENT 'AcademicCloud.exe'
    if (!$publisher) { [Console]::WriteLine('unsigned-client'); return }
    if (!$stage) { [Console]::WriteLine('trusted-client'); return }

    $setup = [IO.Path]::Combine($stage, 'AcademicCloud-Setup.exe')
    $setupLock = [IO.File]::Open($setup, 'Open', 'Read', 'Read')
    $release = Get-PublisherKey $setup 'AcademicCloud scholarly research workstation' $env:AC_UPDATE_RELEASE 'Setup.exe'
    if (!(Test-UpgradePair $publisher $release $env:AC_UPDATE_CURRENT $env:AC_UPDATE_RELEASE)) {
        [Console]::WriteLine('invalid-installer'); return
    }
    # Main rechecks the originating preferences frame after Windows finishes verification.
    [Console]::WriteLine('verified')
    if ([Console]::ReadLine() -cne 'install') { [Console]::WriteLine('cancelled'); return }
    $start = New-Object Diagnostics.ProcessStartInfo
    $start.FileName = $setup
    $start.UseShellExecute = $false
    $start.WorkingDirectory = $stage
    $installer = [Diagnostics.Process]::Start($start)
    [Console]::WriteLine('started')
} catch {
    [Console]::WriteLine('failed')
} finally {
    if ($setupLock) { $setupLock.Dispose() }
    if ($clientLock) { $clientLock.Dispose() }
}
if ($installer) {
    try {
        $installer.WaitForExit()
        [IO.File]::Delete($setup)
        [IO.Directory]::Delete($stage, $false)
    } finally { $installer.Dispose() }
}
