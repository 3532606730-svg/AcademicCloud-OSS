# Regenerate the distributed bibliographic projection from National Central Library dataset 45798.
param([Parameter(Mandatory=$true)][string]$CsvPath)
$ErrorActionPreference = "Stop"
$expected = "2E9B6CE3A3166424A88FF4E773086D7353A379046311922B846FD5C3B2D23611"
if ((Get-FileHash -LiteralPath $CsvPath -Algorithm SHA256).Hash -ne $expected) { throw "Unexpected NCL catalogue revision" }
$raw = [Text.Encoding]::GetEncoding(950).GetString([IO.File]::ReadAllBytes((Resolve-Path -LiteralPath $CsvPath)))
$rows = @($raw | ConvertFrom-Csv)
if ($rows.Count -ne 6498) { throw "Incomplete NCL catalogue" }
function DisplayText([string]$s) {
    $s = $s -replace '(?i)<br\s*/?>', ' ' -replace '\|{2,}', ' · '
    return ([Net.WebUtility]::HtmlDecode($s) -replace '\s+', ' ').Trim(' ', '·')
}
$duplicates = @{}
$rows | Group-Object '書號' | Where-Object Count -gt 1 | ForEach-Object { $duplicates[$_.Name] = $true }
$lines = [Collections.Generic.List[string]]::new()
$lines.Add('{"provider":"國家圖書館","dataset":"https://data.gov.tw/dataset/45798","source":"https://rbook.ncl.edu.tw/NCLSearch/stone.csv","lastModified":"2025-03-18","sha256":"' + $expected.ToLowerInvariant() + '","licence":"政府資料開放授權條款－第1版","fields":["id","shelfmark","title","romanizedTitle","name","role","edition","physicalDescription","findspot","holdingLibrary"],"rows":[')
for ($i = 0; $i -lt $rows.Count; $i++) {
    $r = $rows[$i]
    $shelf = (DisplayText $r.'書號') -replace '^書號\s*:\s*',''
    $id = if ($duplicates.ContainsKey($r.'書號')) { "$shelf#row$($i + 1)" } else { $shelf }
    $place = if ($r.'附註項' -match '出土地點\s*:\s*([^|]+)') { DisplayText $Matches[1] } else { '' }
    $fields = @($id,$shelf,(DisplayText $r.'正題名'),(DisplayText $r.'拼音題名'),(DisplayText $r.'姓名'),(DisplayText $r.'創作方式'),((DisplayText $r.'版本') -replace '^版本\s*:\s*',''),(DisplayText $r.'版本行款'),$place,(DisplayText $r.'現藏者'))
    $json = ConvertTo-Json -InputObject $fields -Compress
    if ($i -lt $rows.Count-1) { $json += ',' }
    $lines.Add($json)
}
$lines.Add(']}')
$destination = Join-Path $PSScriptRoot "../../backend/src/research-sources/data/ncl-rubbings-20250318.json"
[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($destination)) | Out-Null
[IO.File]::WriteAllText($destination, ($lines -join [char]10) + [char]10, [Text.UTF8Encoding]::new($false))
