$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$env:PSModulePath = Join-Path $PSHOME 'Modules'
function Write-Reply($value) {
    [Console]::WriteLine(($value | ConvertTo-Json -Compress -Depth 4))
}

try {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $decoderType = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
    $bitmapType = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
    $resultType = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType=WindowsRuntime]
    $engineType = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
    $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetGenericArguments().Length -eq 1 `
            -and $_.GetParameters().Length -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    } | Select-Object -First 1
    function Receive-WinRtResult($operation, [type]$result) {
        $task = $asTask.MakeGenericMethod($result).Invoke($null, @($operation))
        $task.GetAwaiter().GetResult()
    }

    $languages = @($engineType::AvailableRecognizerLanguages)
    Write-Reply @{ type = 'ready'; version = [Environment]::OSVersion.Version.ToString()
        languages = @($languages | ForEach-Object { $_.LanguageTag }) }
    $engines = @{}
    while ($null -ne ($tag = [Console]::In.ReadLine())) {
        $locate = [Console]::In.ReadLine() -ceq 'line-boxes'
        $line = [Console]::In.ReadLine()
        if ($null -eq $line) { break }
        $bitmap = $null
        $stream = $null
        $randomAccess = $null
        try {
            if (!$engines.ContainsKey($tag)) {
                $language = $languages | Where-Object { $_.LanguageTag -ceq $tag } | Select-Object -First 1
                if ($null -eq $language) { throw 'language_unavailable' }
                $engines[$tag] = $engineType::TryCreateFromLanguage($language)
            }
            $engine = $engines[$tag]
            if ($null -eq $engine) { throw 'language_unavailable' }
            if ($line.Length -gt 2796204) { throw 'input_limit' }
            $stream = [IO.MemoryStream]::new([Convert]::FromBase64String($line), $false)
            $randomAccess = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($stream)
            $decoder = Receive-WinRtResult ($decoderType::CreateAsync($randomAccess)) $decoderType
            if ($decoder.FrameCount -ne 1 -or $decoder.PixelWidth -gt 2000 -or $decoder.PixelHeight -gt 2800) { throw 'input_limit' }
            $bitmap = Receive-WinRtResult ($decoder.GetSoftwareBitmapAsync()) $bitmapType
            $result = Receive-WinRtResult ($engine.RecognizeAsync($bitmap)) $resultType
            $lines = @($result.Lines)
            $raw = (@($lines | ForEach-Object { $_.Text }) -join [char]10)
            $text = $raw.Trim()
            $truncated = $text.Length -gt 16000
            if ($truncated) {
                $end = 16000
                if ([char]::IsHighSurrogate($text[$end - 1])) { $end-- }
                $text = $text.Substring(0, $end)
            }
            $reply = @{ type = 'page'; text = $text; truncated = $truncated }
            if ($locate) {
                $area = [Collections.Generic.List[object]]::new()
                $start = $raw.TrimStart().Length - $raw.Length
                foreach ($row in $lines) {
                    if ($area.Count -ge 512 -or $start -ge $text.Length) { break }
                    $end = $start + $row.Text.Length
                    $left = [double]::PositiveInfinity
                    $top = [double]::PositiveInfinity
                    $right = $bottom = [double]::NegativeInfinity
                    foreach ($word in $row.Words) {
                        $rect = $word.BoundingRect
                        $left = [Math]::Min($left, $rect.X)
                        $top = [Math]::Min($top, $rect.Y)
                        $right = [Math]::Max($right, $rect.X + $rect.Width)
                        $bottom = [Math]::Max($bottom, $rect.Y + $rect.Height)
                    }
                    if ($right -gt $left -and $bottom -gt $top -and $end -gt 0 -and $end -le $text.Length) {
                        $area.Add(@([Math]::Max(0, $start), $end, $left, $top, $right, $bottom))
                    }
                    $start = $end + 1
                }
                $reply.bounds = $area.ToArray()
                $reply.angle = $result.TextAngle
            }
            Write-Reply $reply
        } catch {
            $engines.Remove($tag)
            Write-Reply @{ type = 'error'; code = 'engine_failed' }
        } finally {
            if ($null -ne $bitmap) { $bitmap.Dispose() }
            if ($null -ne $randomAccess) { $randomAccess.Dispose() }
            if ($null -ne $stream) { $stream.Dispose() }
        }
    }
} catch {
    Write-Reply @{ type = 'error'; code = 'engine_failed' }
    exit 2
}
