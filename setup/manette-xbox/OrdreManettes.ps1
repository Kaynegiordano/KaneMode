# KaneMode OrdreManettes v4 : fait de la manette voulue le joueur 1 (XInput 0), sans jamais couper les
# manettes Bluetooth (évite de casser leur lien BLE/GATT) ni laisser une manette désactivée (verrou global,
# déduplication parent/enfant PnP et balayage final anti-erreur 22).
$ErrorActionPreference = 'SilentlyContinue'

function Test-BluetoothPad($d) {
    if (-not $d -or -not $d.InstanceId) { return $false }
    $cur = $d.InstanceId
    for ($depth = 0; $depth -lt 6 -and $cur; $depth++) {
        if ($cur -match '^(BTHLE|BTHLEDEVICE|BTHENUM|BTH)\\' -or $cur -match '\{00001812-|\{00001124-') { return $true }
        $parent = (Get-PnpDeviceProperty -InstanceId $cur -KeyName 'DEVPKEY_Device_Parent').Data
        if ($parent -and $parent -notmatch '^ROOT\\') { $cur = $parent }
        else { break }
    }
    return $false
}

function Test-PhysicalXInputPad($d) {
    if (-not $d -or -not $d.InstanceId) { return $false }
    $cur = $d.InstanceId
    for ($depth = 0; $depth -lt 6 -and $cur; $depth++) {
        $svcNode = (Get-PnpDeviceProperty -InstanceId $cur -KeyName 'DEVPKEY_Device_Service').Data
        if ($svcNode -eq 'ViGEmBus') { return $false }
        $parent = (Get-PnpDeviceProperty -InstanceId $cur -KeyName 'DEVPKEY_Device_Parent').Data
        if ($parent -and $parent -notmatch '^ROOT\\') { $cur = $parent }
        elseif ($parent) { return $false }
        else { break }
    }
    if ($d.Class -in @('XnaComposite', 'XboxComposite')) { return $true }
    if ($d.Class -eq 'HIDClass') {
        $svc = (Get-PnpDeviceProperty -InstanceId $d.InstanceId -KeyName 'DEVPKEY_Device_Service').Data
        if ($svc -eq 'xinputhid' -or $d.InstanceId -match '&IG_0[0-3]\\' -or $d.FriendlyName -match 'XINPUT') {
            return $true
        }
    }
    return $false
}

function Repair-DisabledPads {
    $all = @(Get-PnpDevice -Class 'XnaComposite', 'XboxComposite', 'HIDClass' -PresentOnly |
        Where-Object { $_.ConfigManagerErrorCode -eq 22 -and (Test-PhysicalXInputPad $_) } |
        Sort-Object { if ($_.InstanceId -match '^HID\\') { 1 } else { 0 } })
    $repaired = 0
    foreach ($d in $all) {
        for ($i = 0; $i -lt 4; $i++) {
            Enable-PnpDevice -InstanceId $d.InstanceId -Confirm:$false
            if ((Get-PnpDevice -InstanceId $d.InstanceId).Status -eq 'OK') { $repaired++; break }
            Start-Sleep -Milliseconds 400
        }
    }
    return $repaired
}

# Mode réparation seule (-RepairOnly) : rallume toute manette restée coupée sans couper celles qui marchent
if ($args -contains '-RepairOnly') {
    [void](Repair-DisabledPads)
    exit 0
}

# Empêche deux exécutions simultanées de se chevaucher pendant la coupure de 2 s
$mutex = New-Object System.Threading.Mutex($false, 'Global\KaneMode-OrdreManettes')
$locked = $false
try {
    try { $locked = $mutex.WaitOne(15000) } catch [System.Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { exit 0 }

    $healthyBefore = @(Get-PnpDevice -Class 'XnaComposite', 'XboxComposite', 'HIDClass' -PresentOnly |
        Where-Object { $_.Status -eq 'OK' -and (Test-PhysicalXInputPad $_) -and -not (Test-BluetoothPad $_) })
    $repairedCount = Repair-DisabledPads
    # Si seules des manettes en erreur 22 existaient (aucune manette filaire saine ne tenait XInput 0),
    # leur réactivation suffit : inutile de les recouper aussitôt pendant 2 s !
    if ($repairedCount -gt 0 -and $healthyBefore.Count -eq 0) { exit 0 }

    # Ne couper que les manettes XInput filaires / intégrées (USB, ROG Ally) : désactiver une manette
    # Bluetooth LE par PnP casse son flux GATT et oblige l'utilisateur à l'éteindre puis la rallumer.
    $matched = @(Get-PnpDevice -Class 'XnaComposite', 'XboxComposite', 'HIDClass' -PresentOnly |
        Where-Object { $_.Status -eq 'OK' -and (Test-PhysicalXInputPad $_) -and -not (Test-BluetoothPad $_) })
    if ($matched.Count -eq 0) { exit 0 }

    # Ne jamais couper à la fois un parent (ex. USB\...&MI_05 xinputhid) ET son enfant (HID\...&MI_05&IG_00),
    # sinon l'enfant garde un drapeau Désactivé (code 22) pendant sa réénumération.
    $matchedIds = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($m in $matched) { [void]$matchedIds.Add($m.InstanceId) }

    $pads = @($matched | Where-Object {
        $p = (Get-PnpDeviceProperty -InstanceId $_.InstanceId -KeyName 'DEVPKEY_Device_Parent').Data
        while ($p) {
            if ($matchedIds.Contains($p)) { return $false }
            $p = (Get-PnpDeviceProperty -InstanceId $p -KeyName 'DEVPKEY_Device_Parent').Data
        }
        return $true
    })
    if ($pads.Count -eq 0) { exit 0 }

    try {
        foreach ($p in $pads) { Disable-PnpDevice -InstanceId $p.InstanceId -Confirm:$false }
        Start-Sleep -Seconds 2
    }
    finally {
        foreach ($p in $pads) {
            for ($i = 0; $i -lt 6; $i++) {
                Enable-PnpDevice -InstanceId $p.InstanceId -Confirm:$false
                if ((Get-PnpDevice -InstanceId $p.InstanceId).Status -eq 'OK') { break }
                Start-Sleep -Milliseconds 600
            }
        }
        Start-Sleep -Milliseconds 700
        Repair-DisabledPads
    }
}
finally {
    if ($locked) { try { $mutex.ReleaseMutex() } catch {} }
    $mutex.Dispose()
}
exit 0
