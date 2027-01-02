[CmdletBinding()]
param(
    [string]$ConfigPath = (Join-Path $env:USERPROFILE '.stepcode\config.toml'),
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$pluginRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$extensionEntry = Join-Path $pluginRoot 'extensions\context-compactor.js'
if (-not (Test-Path -LiteralPath $extensionEntry -PathType Leaf)) {
    throw "Extension entry not found: $extensionEntry"
}
if ([string]::IsNullOrWhiteSpace($ConfigPath)) {
    throw 'ConfigPath must not be empty.'
}
$ConfigPath = [System.IO.Path]::GetFullPath($ConfigPath)
$utf8 = New-Object System.Text.UTF8Encoding($false)

function Get-NormalizedPath([string]$Value) {
    return [System.IO.Path]::GetFullPath($Value).TrimEnd('\', '/')
}

function Read-ConfigLines([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        return @()
    }
    return [System.IO.File]::ReadAllLines($Path)
}

function Find-PackageBlock([string[]]$Lines) {
    for ($i = 0; $i -lt $Lines.Count; $i++) {
        if ($Lines[$i] -match '^\s*\[\[packages\]\]\s*(#.*)?$') {
            $end = $Lines.Count
            for ($j = $i + 1; $j -lt $Lines.Count; $j++) {
                if ($Lines[$j] -match '^\s*\[') {
                    $end = $j
                    break
                }
            }
            for ($j = $i + 1; $j -lt $end; $j++) {
                $match = [regex]::Match(
                    $Lines[$j],
                    '^\s*source\s*=\s*(?:''(?<single>[^'']*)''|"(?<double>[^"]*)")\s*(?:#.*)?$'
                )
                if ($match.Success) {
                    $value = if ($match.Groups['single'].Success) {
                        $match.Groups['single'].Value
                    } else {
                        $match.Groups['double'].Value
                    }
                    try {
                        if ((Get-NormalizedPath $value) -ieq (Get-NormalizedPath $pluginRoot)) {
                            return @{ Start = $i; End = $end }
                        }
                    } catch {
                        continue
                    }
                }
            }
        }
    }
    return $null
}

$lines = @(Read-ConfigLines $ConfigPath)
$block = Find-PackageBlock $lines

if ($Uninstall) {
    if ($null -eq $block) {
        Write-Host "Not registered; no changes made: $ConfigPath"
        return
    }
    $remaining = @()
    if ($block.Start -gt 0) {
        $remaining += $lines[0..($block.Start - 1)]
    }
    if ($block.End -lt $lines.Count) {
        $remaining += $lines[$block.End..($lines.Count - 1)]
    }
    [System.IO.File]::WriteAllLines($ConfigPath, $remaining, $utf8)
    Write-Host "Removed package registration from: $ConfigPath"
    Write-Host 'Restart StepCode to unload the extension.'
    return
}

if ($null -ne $block) {
    for ($i = $block.Start + 1; $i -lt $block.End; $i++) {
        if ($lines[$i] -match '^\s*extensions\s*=') {
            if ($lines[$i] -match "extensions/\*\.js|extensions\\\*\.js") {
                Write-Host "Already registered: $ConfigPath"
                Write-Host 'Restart StepCode if the extension is not loaded.'
                return
            }
            throw "The existing package block has a different extensions setting. Edit $ConfigPath manually."
        }
    }
    $updated = @($lines[0..($block.End - 1)])
    $updated += "extensions = ['extensions/*.js']"
    if ($block.End -lt $lines.Count) {
        $updated += $lines[$block.End..($lines.Count - 1)]
    }
    [System.IO.File]::WriteAllLines($ConfigPath, $updated, $utf8)
    Write-Host "Updated package registration in: $ConfigPath"
    Write-Host 'Restart StepCode to load the extension.'
    return
}

$directory = Split-Path -Parent $ConfigPath
if (-not (Test-Path -LiteralPath $directory -PathType Container)) {
    [System.IO.Directory]::CreateDirectory($directory) | Out-Null
}
$source = $pluginRoot.Replace("'", "''")
$prefix = @()
if ($lines.Count -gt 0) {
    $prefix += $lines
    $prefix += ''
}
$addition = @(
    '[[packages]]',
    "source = '$source'",
    "extensions = ['extensions/*.js']"
)
[System.IO.File]::WriteAllLines($ConfigPath, ($prefix + $addition), $utf8)
Write-Host "Registered context compactor in: $ConfigPath"
Write-Host 'Restart StepCode to load the extension.'
