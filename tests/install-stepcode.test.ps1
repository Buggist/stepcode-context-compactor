$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$installer = Join-Path $root 'scripts\install-stepcode.ps1'
$temp = Join-Path ([System.IO.Path]::GetTempPath()) ('stepcode-compactor-test-' + [guid]::NewGuid().ToString('N'))

function Assert([bool]$Condition, [string]$Message) {
    if (-not $Condition) {
        throw $Message
    }
}

try {
    $config = Join-Path $temp 'nested\config.toml'
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer -ConfigPath $config | Out-Null
    $first = [System.IO.File]::ReadAllText($config)
    Assert ($first.Contains('[[packages]]')) 'Fresh config was not registered.'
    Assert ($first.Contains('extensions/*.js')) 'Extension glob is missing.'

    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer -ConfigPath $config | Out-Null
    $second = [System.IO.File]::ReadAllText($config)
    Assert ($first -ceq $second) 'Repeated installation changed the config.'

    [System.IO.File]::WriteAllText($config, "model = 'demo'`n`n[[packages]]`nsource = 'C:/other/plugin'`nextensions = ['skills/*.md']`n`n[[other]]`nvalue = 1`n", (New-Object System.Text.UTF8Encoding($false)))
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer -ConfigPath $config | Out-Null
    $updated = [System.IO.File]::ReadAllText($config)
    Assert ($updated.Contains("source = 'C:/other/plugin'")) 'Unrelated package was removed.'
    Assert ($updated.Contains('value = 1')) 'Unrelated config was removed.'
    Assert (([regex]::Matches($updated, '\[\[packages\]\]')).Count -eq 2) 'Expected two package blocks.'

    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installer -ConfigPath $config -Uninstall | Out-Null
    $removed = [System.IO.File]::ReadAllText($config)
    Assert (-not $removed.Contains('context-compactor')) 'Installed package block was not removed.'
    Assert ($removed.Contains("source = 'C:/other/plugin'")) 'Uninstall removed an unrelated package.'
    Assert ($removed.Contains('value = 1')) 'Uninstall removed unrelated config.'

    Write-Output 'install-stepcode tests passed: fresh, idempotent, preserve, uninstall.'
} finally {
    if (Test-Path -LiteralPath $temp) {
        Remove-Item -LiteralPath $temp -Recurse -Force
    }
}
