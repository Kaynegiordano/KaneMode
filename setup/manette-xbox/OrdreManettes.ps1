# KaneMode : fait de la manette Xbox virtuelle le joueur 1. Lancé par la tâche planifiée
# « KaneMode\OrdreManettes » (droits élevés), que KaneMode déclenche juste après avoir débranché sa
# manette virtuelle. Les vraies manettes XInput (manette de la console, manettes Xbox en USB) sont
# coupées 4 secondes : KaneMode rebranche sa manette virtuelle pendant ce temps, elle prend la première
# place, et les vraies manettes reviennent derrière elle. Elles sont toujours réactivées, même en cas d'erreur.
$ErrorActionPreference = 'SilentlyContinue'
# Remise en marche d'abord : une manette restée coupée (code 22 : désactivée) est toujours réactivée
foreach ($d in @(Get-PnpDevice -Class 'XnaComposite', 'XboxComposite' -PresentOnly | Where-Object { $_.ConfigManagerErrorCode -eq 22 })) {
    Enable-PnpDevice -InstanceId $d.InstanceId -Confirm:$false
}
$pads = @(Get-PnpDevice -Class 'XnaComposite', 'XboxComposite' -PresentOnly | Where-Object {
    # Jamais une manette virtuelle (son parent est le bus ViGEm, sous ROOT\)
    $_.Status -eq 'OK' -and (Get-PnpDeviceProperty -InstanceId $_.InstanceId -KeyName 'DEVPKEY_Device_Parent').Data -notmatch '^ROOT\\'
})
if ($pads.Count -eq 0) { exit 0 }
try {
    foreach ($p in $pads) { Disable-PnpDevice -InstanceId $p.InstanceId -Confirm:$false }
    Start-Sleep -Seconds 4
}
finally {
    foreach ($p in $pads) {
        for ($i = 0; $i -lt 5; $i++) {
            Enable-PnpDevice -InstanceId $p.InstanceId -Confirm:$false
            if ((Get-PnpDevice -InstanceId $p.InstanceId).Status -eq 'OK') { break }
            Start-Sleep -Milliseconds 800
        }
    }
}
exit 0
