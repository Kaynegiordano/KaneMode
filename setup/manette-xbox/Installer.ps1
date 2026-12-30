# KaneMode : installe les deux pilotes gratuits de la manette Xbox pour les jeux (Paramètres → Manette),
# une seule fois, avec les droits d'administrateur :
#   - ViGEmBus 1.22.0 : crée la manette Xbox 360 virtuelle (licence BSD-3, github.com/nefarius/ViGEmBus) ;
#   - HidHide 1.5.230 : masque les vraies manettes aux jeux (licence MIT, github.com/nefarius/HidHide).
# Téléchargés depuis leurs pages GitHub officielles, installés seulement si leur signature numérique est
# valide et au nom de leur éditeur (Nefarius Software Solutions). Un pilote déjà présent n'est pas réinstallé.
# Code de sortie : 0 (fait), 3010 (redémarrage nécessaire), autre (échec).
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$drivers = @(
    @{ Name = 'ViGEmBus'; Service = 'ViGEmBus'; Url = 'https://github.com/nefarius/ViGEmBus/releases/download/v1.22.0/ViGEmBus_1.22.0_x64_x86_arm64.exe' },
    @{ Name = 'HidHide'; Service = 'HidHide'; Url = 'https://github.com/nefarius/HidHide/releases/download/v1.5.230.0/HidHide_1.5.230_x64.exe' }
)
$dir = Join-Path $env:TEMP 'KaneMode-pilotes-manette'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$restart = $false

foreach ($d in $drivers) {
    if (Get-Service -Name $d.Service -ErrorAction SilentlyContinue) { continue }
    $file = Join-Path $dir ([IO.Path]::GetFileName($d.Url))
    Invoke-WebRequest -Uri $d.Url -OutFile $file -UseBasicParsing
    $sig = Get-AuthenticodeSignature -LiteralPath $file
    if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'Nefarius') {
        Remove-Item -LiteralPath $file -Force
        throw "$($d.Name) : signature invalide, installation refusée"
    }
    # Installateur Advanced Installer : sans fenêtre (/exenoui), MSI silencieux, sans redémarrer
    $p = Start-Process -FilePath $file -ArgumentList '/exenoui', '/qn', '/norestart' -Wait -PassThru
    # 1639 : options refusées par cet installateur → il s'ouvre normalement
    if ($p.ExitCode -eq 1639) { $p = Start-Process -FilePath $file -Wait -PassThru }
    if ($p.ExitCode -eq 3010 -or $p.ExitCode -eq 1641) { $restart = $true }
    elseif ($p.ExitCode -ne 0) { throw "$($d.Name) : l'installation a échoué (code $($p.ExitCode))" }
    Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
}
# Ordre des manettes : tâche planifiée aux droits élevés que KaneMode déclenche sans autre autorisation.
# Elle coupe les vraies manettes XInput 4 secondes, le temps que la manette virtuelle devienne le joueur 1.
$dest = Join-Path $env:ProgramData 'KaneMode'
New-Item -ItemType Directory -Force -Path $dest | Out-Null
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'OrdreManettes.ps1') -Destination $dest -Force
# Autorise l'utilisateur de la console à mettre à jour OrdreManettes.ps1 lors des futures mises à jour MSIX sans invite UAC
& icacls.exe $dest /grant "*S-1-5-32-545:(OI)(CI)M" | Out-Null
$user = (Get-CimInstance Win32_ComputerSystem).UserName
if (-not $user) { throw 'Compte de la session introuvable' }
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + (Join-Path $dest 'OrdreManettes.ps1') + '"')
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 2)
Register-ScheduledTask -TaskPath '\KaneMode\' -TaskName 'OrdreManettes' -Action $action -Principal $principal -Settings $settings -Force | Out-Null

if ($restart) { exit 3010 }
exit 0
