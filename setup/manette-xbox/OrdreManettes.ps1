# KaneMode OrdreManettes v2 : fait de la manette voulue le joueur 1 (XInput 0).
# Lancé par la tâche planifiée « KaneMode\OrdreManettes » (droits élevés). Les vraies manettes XInput
# (Xbox USB/sans fil, manette intégrée ROG Ally / Ally X sous xinputhid, interfaces IG_00..03 et manettes
# Xbox Bluetooth LE) sont coupées 4 secondes : si KaneMode rebranche sa manette virtuelle pendant ce temps,
# elle prend le slot XInput 0 et les vraies reviennent derrière elle ; si KaneMode l'a débranchée pour un
# jeu en manettes directes, la vraie manette reprend le slot XInput 0. Elles sont toujours réactivées.
$ErrorActionPreference = 'SilentlyContinue'

function Test-PhysicalXInputPad($d) {
    if (-not $d -or -not $d.InstanceId) { return $false }
    # Remonte les ancêtres pour exclure à coup sûr toute manette virtuelle ViGEmBus (sous ROOT\, y compris ses enfants HID\...&IG_00)
    $cur = $d.InstanceId
    for ($depth = 0; $depth -lt 6 -and $cur; $depth++) {
        $svcNode = (Get-PnpDeviceProperty -InstanceId $cur -KeyName 'DEVPKEY_Device_Service').Data
        if ($svcNode -eq 'ViGEmBus') { return $false }
        $parent = (Get-PnpDeviceProperty -InstanceId $cur -KeyName 'DEVPKEY_Device_Parent').Data
        if ($parent -and $parent -notmatch '^ROOT\\') { $cur = $parent }
        elseif ($parent) { return $false }
        else { break }
    }
    # 1. Manettes Xbox filaires / adaptateur sans fil classique (xusb22 / xboxgip)
    if ($d.Class -in @('XnaComposite', 'XboxComposite')) { return $true }
    # 2. Manettes XInput HID (ROG Ally / Ally X xinputhid, interfaces IG_00..03, Xbox Bluetooth LE)
    # Ne cible jamais le parent composite USB\VID_0B05&PID_1B4C (classe USB) pour préserver les boutons ASUS et le clavier/souris.
    if ($d.Class -eq 'HIDClass') {
        $svc = (Get-PnpDeviceProperty -InstanceId $d.InstanceId -KeyName 'DEVPKEY_Device_Service').Data
        if ($svc -eq 'xinputhid' -or $d.InstanceId -match '&IG_0[0-3]\\' -or $d.FriendlyName -match 'XINPUT') {
            return $true
        }
    }
    return $false
}

$candidates = @(Get-PnpDevice -Class 'XnaComposite', 'XboxComposite', 'HIDClass' -PresentOnly)

# Remise en marche d'abord : une manette restée coupée (code 22 : désactivée) est toujours réactivée
$disabled = @($candidates | Where-Object { $_.ConfigManagerErrorCode -eq 22 -and (Test-PhysicalXInputPad $_) } |
    Sort-Object { if ($_.InstanceId -match '^HID\\') { 1 } else { 0 } })
foreach ($d in $disabled) {
    Enable-PnpDevice -InstanceId $d.InstanceId -Confirm:$false
}

$pads = @($candidates | Where-Object { $_.Status -eq 'OK' -and (Test-PhysicalXInputPad $_) })
if ($pads.Count -eq 0) { exit 0 }

$enableOrder = @($pads | Sort-Object { if ($_.InstanceId -match '^HID\\') { 1 } else { 0 } })
try {
    foreach ($p in $pads) { Disable-PnpDevice -InstanceId $p.InstanceId -Confirm:$false }
    Start-Sleep -Seconds 4
}
finally {
    foreach ($p in $enableOrder) {
        for ($i = 0; $i -lt 5; $i++) {
            Enable-PnpDevice -InstanceId $p.InstanceId -Confirm:$false
            if ((Get-PnpDevice -InstanceId $p.InstanceId).Status -eq 'OK') { break }
            Start-Sleep -Milliseconds 800
        }
    }
}
exit 0
