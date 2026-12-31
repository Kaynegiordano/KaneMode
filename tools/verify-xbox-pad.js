'use strict';
// 4.40 : manette Xbox pour les jeux (ViGEmBus + HidHide) et manette de la console ignorée en mode télé.
// Le comportement des manettes se vérifie avec le banc natif tools/xbox-pad-tests (dotnet run [live]).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');

test('App : manette virtuelle créée, vraies manettes masquées aux jeux, jamais lue par KaneMode', () => {
  const vx = read('native', 'KaneMode.App', 'VirtualXbox.cs');
  assert.match(vx, /CreateXbox360Controller\(\)/);
  // Émulation, streaming et jeux en manettes directes : vraies manettes, pas de manette virtuelle
  assert.match(vx, /bool realPads = use is Use\.RealPads or Use\.DirectPads;/);
  assert.match(vx, /bool needsVirtual = NeedsVirtualController\(devices, builtinOff, hasRemap, externalXInput\);/);
  assert.match(vx, /_enabled && !realPads && \(needsVirtual \|\| keepDuringReorder \|\| keepForActiveGame\) && VigemPresent\(\) && HidHide(?:Control\.Installed|InstalledCached)\(\)/);
  // En mode KaneMode (Use.Idle sans jeu), HidHide reste coupé pour préserver GameInputSvc / Bluetooth ;
  // dès qu'un jeu démarre, tourne ou ouvre une superposition par-dessus la partie, HidHide masque les vraies manettes
  assert.match(vx, /bool hideAllForGame = wantPad && _pad != null && !_reordering && inGameContext;/);
  assert.match(vx, /_hid\.AllOpenDevices\(\)/);
  // Manette intégrée active par défaut, cède automatiquement à une manette externe et reprend dès sa déconnexion ou son extinction
  assert.match(vx, /bool builtinOff = ShouldYieldBuiltin\(_builtinOn, builtinPresent, externalPresent, _builtinReclaimed\);/);
  assert.match(vx, /if \(on\) Task\.Run\(RepairBuiltin\);/);
  // Multitâche / Game Bar : mode Overlay dédié (relaie tout vers la manette virtuelle si HidHide masque les physiques)
  assert.match(vx, /Overlay,/);
  assert.match(vx, /Step\(pad, t, nonXboxOnly: use == Use\.Overlay && !_allHidden\)/);
  // Rien ne reste masqué : au démarrage (arrêt brutal, via PrepareHidHide) et à la fermeture
  assert.match(vx, /public void PrepareHidHide\(\)[\s\S]{0,220}_hidHide\.Restore\(\);/);
  assert.match(vx, /if \(_pad != null\) Disconnect\("fermeture de KaneMode"\);[\s\S]{0,80}_hidHide\.Restore\(\);/);
  // KaneMode ignore la manette virtuelle (XInput et HID), même pendant son branchement/débranchement asynchrone
  assert.match(read('native', 'KaneMode.App', 'XInputPads.cs'), /if \(VirtualXbox\.IsVirtualXInputSlot\(i\)\)/);
  assert.match(read('native', 'KaneMode.App', 'HidGamepads.cs'), /DeviceTree\.IsVirtual\(instance\)/);
  const mw = read('native', 'KaneMode.App', 'MainWindow.xaml.cs');
  assert.match(mw, /g\.Id\.StartsWith\("rom:", StringComparison\.Ordinal\)\)\) return VirtualXbox\.Use\.RealPads;/);
  assert.match(mw, /if \(fg == IntPtr\.Zero \|\| IsSystemOverlayActive\(fg\)\) return VirtualXbox\.Use\.Overlay;/);
  assert.match(mw, /_xbox\.Dispose\(\); _pads\.Dispose\(\);/);
});

test('HidHide : KaneMode garde les réglages de l’utilisateur et se met en liste blanche', () => {
  const hh = read('native', 'KaneMode.App', 'HidHideControl.cs');
  assert.match(hh, /black\.ExceptWith\(_saved\.Hidden\);/);
  assert.match(hh, /WhitelistExecutables\(\)/);
  assert.match(hh, /Environment\.ProcessPath/);
  assert.match(hh, /msedgewebview2\.exe/);
  assert.match(hh, /_saved\.ActiveBefore \?\?= before;/);
});

test('Interface et hôte : réglages envoyés à l’app, pilotes installés depuis leurs pages officielles', () => {
  const core = read('ui', 'js', 'core.js');
  assert.match(core, /xboxPad: true,/);
  assert.match(core, /preferExternal: preferExternalPad\(\)/);
  assert.match(core, /native\.send\('xbox-pad', v\)/);
  const qam = read('ui', 'js', 'qam.js');
  assert.match(qam, /id: 'pads'/);
  assert.match(qam, /native\.send\('builtin-pad', \{ on: false \}\)/);
  const vx = read('native', 'KaneMode.App', 'VirtualXbox.cs');
  assert.match(vx, /public void SetPreferExternal\(bool on\)/);
  const mw = read('native', 'KaneMode.App', 'MainWindow.xaml.cs');
  assert.match(mw, /case "xbox-pad":[\s\S]{0,300}preferExternal[\s\S]{0,120}_xbox\.SetPreferExternal/);
  const settings = read('ui', 'js', 'pages', 'settings.js');
  assert.match(settings, /toggle\(s, 'xboxPad'/);
  assert.match(settings, /native\.send\('builtin-pad', \{ on \}\)/);
  assert.match(read('ui', 'js', 'widget.js'), /toApp\('builtin-pad', \{ on: !builtin \}\)/);
  assert.match(read('native', 'KaneMode.App', 'MainWindow.xaml.cs'), /"mouse-mode", "builtin-pad",/);
  assert.match(read('host', 'server.js'), /'POST \/api\/pads\/xbox-drivers'/);
  const ps = read('setup', 'manette-xbox', 'Installer.ps1');
  assert.match(ps, /https:\/\/github\.com\/nefarius\/ViGEmBus\/releases\/download\/v1\.22\.0\//);
  assert.match(ps, /https:\/\/github\.com\/nefarius\/HidHide\/releases\/download\/v1\.5\.230\.0\//);
  assert.match(ps, /\$sig\.Status -ne 'Valid' -or \$sig\.SignerCertificate\.Subject -notmatch 'Nefarius'/);
  assert.match(read('native', 'build.ps1'), /setup\\manette-xbox/);
});

test('Joueur 1 : les vraies manettes XInput sont coupées le temps de brancher la manette virtuelle, puis toujours réactivées', () => {
  const vx = read('native', 'KaneMode.App', 'VirtualXbox.cs');
  assert.match(vx, /if \(UserIndex > 0 && allowReorder\) Reorder\(\);/);
  assert.match(vx, /_reorders >= 3 \|\| t - _reorderAt < 25000/, 'jamais en boucle');
  const order = read('setup', 'manette-xbox', 'OrdreManettes.ps1');
  assert.match(order, /finally \{[\s\S]*Enable-PnpDevice/);
  assert.match(order, /ConfigManagerErrorCode -eq 22/, 'manette restée coupée : réactivée');
  assert.match(order, /-notmatch '\^ROOT/, 'jamais la manette virtuelle');
  assert.match(order, /xinputhid/, 'manette intégrée ROG Ally / Ally X (xinputhid.sys)');
  assert.match(order, /&IG_0\[0-3\]\\\\/, 'interfaces HID XInput IG_00..03');
  assert.match(order, /FriendlyName -match 'XINPUT'/, 'manettes Xbox Bluetooth LE');
  assert.match(vx, /ResolveXInputSlot\(pad, before\)/, 'détection réelle du slot XInput via xinput1_4.dll');
  assert.match(vx, /_reorderGraceUntil/, 'la manette virtuelle garde le slot 0 pendant les 4 s de coupure');
  assert.match(read('setup', 'manette-xbox', 'Installer.ps1'), /Register-ScheduledTask -TaskPath '\\KaneMode\\' -TaskName 'OrdreManettes'[\s\S]*-Force/);
});

test('Manettes directes par jeu : exclusion automatique anti-triche (Infinity Nikki / ACE) et choix utilisateur', () => {
  const srv = read('host', 'server.js');
  assert.match(srv, /DIRECT_PAD_STEAM_IDS = new Set\(\[3164330\]\)/);
  assert.match(srv, /AntiCheatExpert/);
  assert.match(srv, /padMode === 'direct' \|\| \(padMode === 'auto' && autoDirect\)/);
  const mw = read('native', 'KaneMode.App', 'MainWindow.xaml.cs');
  assert.match(mw, /return VirtualXbox\.Use\.DirectPads;/);
  const vx = read('native', 'KaneMode.App', 'VirtualXbox.cs');
  assert.match(vx, /Task\.Run\(RestorePhysicalPlayerOne\)/);
  const gameJs = read('ui', 'js', 'pages', 'game.js');
  assert.match(gameJs, /function gamePadDialog\(g\)/);
  // Résilience anti-perte de manettes : verrou global, déduplication parent/enfant PnP, HidHide d'urgence et WM_DEVICECHANGE
  const order = read('setup', 'manette-xbox', 'OrdreManettes.ps1');
  assert.match(order, /Global\\KaneMode-OrdreManettes/);
  assert.match(order, /\$matchedIds\.Contains\(\$p\)/);
  assert.match(read('native', 'KaneMode.App', 'App.xaml.cs'), /HidHideControl\.EmergencyRestore\(\)/);
  assert.match(mw, /0x0219 \/\* WM_DEVICECHANGE \*\//);
  assert.match(mw, /Native\.RootWindow\(f\) == me/);
  assert.match(mw, /SetBackgroundRaw\(Native\.FullScreenExperienceActive/);
  assert.match(gameJs, /\[play, stop, fav, more, perfBtn, stats\]/);
});

test('Multitâche et Game Bar : jamais volés comme focus orphelin, reprise immédiate au retour dans KaneMode', () => {
  const nat = read('native', 'KaneMode.App', 'Native.cs');
  assert.match(nat, /XamlExplorerHostIslandWindow/);
  assert.match(nat, /public static bool IsSystemOverlay\(IntPtr hwnd, bool stagingGrace = false\)/);
  assert.match(nat, /public static bool HasVisibleWindowAbove\(IntPtr me, IntPtr target\)/);
  const mw = read('native', 'KaneMode.App', 'MainWindow.xaml.cs');
  assert.match(mw, /if \(IsSystemOverlayActive\(f\)\)\s*return XInputPads\.Focus\.Other;/);
  assert.match(mw, /private bool IsSystemOverlayActive\(IntPtr f\)[\s\S]*_systemOverlayUntil[\s\S]*Native\.IsSystemOverlay\(f, false\)[\s\S]*Native\.HasVisibleSystemOverlayAbove\(_hwnd\)/);
  assert.match(mw, /if \(Native\.HasVisibleWindowAbove\(me, f\)\) return XInputPads\.Focus\.Other;/);
  assert.match(mw, /Dispatcher\.BeginInvoke\(EnsureUiResumed\)/);
  assert.match(read('native', 'KaneMode.App', 'HidHideControl.cs'), /explorer\.exe/);
  assert.match(read('native', 'KaneMode.App', 'XInputPads.cs'), /class TaskViewPadNav/);
  assert.match(read('native', 'KaneMode.App', 'RawInputSink.cs'), /StartsWith\(@"\\\?\?\\"/);
  assert.match(read('ui', 'js', 'nav.js'), /next\.length && bgSuspended && !handoffTimer && !document\.hidden/);
});

test('Solidité démarrage & récupération après panne de batterie d’une manette externe', () => {
  const hid = read('native', 'KaneMode.App', 'HidGamepads.cs');
  const hh = read('native', 'KaneMode.App', 'HidHideControl.cs');
  const vx = read('native', 'KaneMode.App', 'VirtualXbox.cs');
  const ally = read('native', 'KaneMode.App', 'AllyButtons.cs');
  const mw = read('native', 'KaneMode.App', 'MainWindow.xaml.cs');
  const nav = read('ui', 'js', 'nav.js');
  // 1. Purge active des manettes Bluetooth/BLE éteintes faute de batterie et ouverture immédiate de la manette intégrée
  assert.match(hh, /DEVPKEY_Device_IsConnected/);
  assert.match(hh, /public static bool HasDisabledXInputPad\(\)/);
  assert.match(hid, /ShouldSilenceStaleBluetooth/);
  assert.match(hid, /SyncExternalXInput/);
  assert.match(hid, /States\[slot\] = default;\s*Connected\[slot\] = true;/);
  // 2. Reprise immédiate par appui sur la console, continuité XInput 0 en plein jeu, et garde-fou Joueur 1
  assert.match(vx, /ShouldReclaimBuiltin\(_builtinOn, _externalPresent, _builtinReclaimed, builtinButtons, _lastExternalInputAt, t, _preferExternal \? PreferExternalSilenceReclaimMs : ExternalSilenceReclaimMs\)/);
  assert.match(vx, /bool keepForActiveGame = _pad != null && \(use == Use\.Live \|\| IsGameSessionActive\(\)\) && builtinPresent && !builtinOff && !BuiltinAtXInputZero\(\);/);
  assert.match(vx, /DeviceTree\.HasDisabledXInputPad\(\)/);
  assert.match(vx, /OnPadsCycled\?\.Invoke/);
  // 3. Démarrage console pur (jamais bloqué en mode clavier/souris par Armoury Crate SE ou une absence d'appui initial)
  assert.match(ally, /public bool DetectHardware\(\)/);
  assert.match(ally, /public event Action\? HardwareDetected;/);
  assert.match(ally, /2000, 5000, 10000, 18000, 30000, 45000/);
  assert.match(mw, /_buttons\.DetectHardware\(\)/);
  assert.match(mw, /_buttons\.HardwareDetected \+= \(\) => _pads\.SetBackgroundRaw\(true\);/);
  assert.match(mw, /PushPadSnapshotIfOurs\(\);/);
  assert.match(nav, /maybeHealAllyDesktopPointer\(\)/);
  assert.match(nav, /setInput\('pad'/);
});

test('Démarrage MainWindow : BeginStart() appelé après l’initialisation de _pads, _xbox et _perf', () => {
  const mw = read('native', 'KaneMode.App', 'MainWindow.xaml.cs');
  const ctorStart = mw.indexOf('public MainWindow()');
  assert.ok(ctorStart >= 0, 'constructeur MainWindow introuvable');
  const ctorEnd = mw.indexOf('\n    private void ', ctorStart);
  assert.ok(ctorEnd > ctorStart, 'fin du constructeur MainWindow introuvable');
  const ctor = mw.slice(ctorStart, ctorEnd);
  const idxPads = ctor.indexOf('_pads = new XInputPads');
  const idxXbox = ctor.indexOf('_xbox = new VirtualXbox');
  const idxPerf = ctor.indexOf('_perf = new PerfOverlay');
  const idxBegin = ctor.indexOf('BeginStart();');
  assert.ok(idxPads >= 0 && idxXbox >= 0 && idxPerf >= 0 && idxBegin >= 0, 'initialisations ou BeginStart() manquants dans MainWindow()');
  assert.ok(idxBegin > idxPads, 'BeginStart() doit suivre _pads = new XInputPads');
  assert.ok(idxBegin > idxXbox, 'BeginStart() doit suivre _xbox = new VirtualXbox (évite NullReferenceException dans PrepareHidHide)');
  assert.ok(idxBegin > idxPerf, 'BeginStart() doit suivre _perf = new PerfOverlay');
});

test('Game Bar & fréquence 120 Hz : aucune reprise de focus sur la Game Bar, sélecteur Hz toujours accessible', () => {
  const nat = read('native', 'KaneMode.App', 'Native.cs');
  assert.match(nat, /"KaneMode\.Widget"/, 'le widget KaneMode doit être reconnu comme superposition système');
  assert.match(nat, /public static bool IsWindowBehind\(IntPtr me, IntPtr target\)/);
  assert.match(nat, /public static bool IsClosedTaskView\(IntPtr hwnd\)/);
  assert.match(nat, /public static IntPtr GetForegroundOrGuiWindow\(\)/);
  assert.match(nat, /SystemOverlayProcesses\.Contains\(ProcessName\(pid\)\)/);
  const mw = read('native', 'KaneMode.App', 'MainWindow.xaml.cs');
  assert.match(mw, /if \(top == me\) return Native\.IsAppWindow\(f\) && Native\.IsWindowBehind\(me, f\) \? XInputPads\.Focus\.Orphan : XInputPads\.Focus\.Other;/);
  assert.match(mw, /if \(f == IntPtr\.Zero\) return XInputPads\.Focus\.Other;/);
  assert.match(mw, /Native\.IsClosedTaskView\(f\)/);
  assert.match(mw, /bool needFocus = _wasDeactivated \|\| _webSuspended \|\| _uiBgPaused;/);
  assert.match(mw, /"widget-visibility"/);
  assert.match(mw, /if \(f == Hwnd \|\| IsSystemOverlayActive\(f\)\) return;/);
  assert.match(mw, /IsSystemOverlayActive\(fg\)\) return false;/);
  const qam = read('ui', 'js', 'qam.js');
  const idxRefresh = qam.indexOf("label(t('Fréquence de l’écran'))");
  const idxCustomGuard = qam.indexOf("if (sys.mode !== 'custom') return section('perf'");
  assert.ok(idxRefresh > 0 && idxCustomGuard > 0 && idxRefresh < idxCustomGuard, 'le sélecteur de fréquence de l’écran doit apparaître avant le garde-fou mode Personnalisé dans l’accès rapide');
  const sc = read('host', 'syscontrol.ps1');
  assert.match(sc, /FindExactMode\(/, 'SetHz et SetSize doivent appliquer un DEVMODE exact avec sa fréquence');
  const scView = read('ui', 'js', 'pad-shortcuts-view.js');
  assert.match(scView, /CONTROLLER_TABS/);
  assert.match(scView, /ROG Ally \/ Ally X/);
  assert.match(scView, /PlayStation/);
  assert.match(scView, /Nintendo/);
  assert.match(read('ui', 'js', 'pages', 'settings.js'), /\['shortcuts', 'i-info', t\('Raccourcis manettes'\)/);
  const nav = read('ui', 'js', 'nav.js');
  assert.match(nav, /SAME_SOURCE_DEBOUNCE_MS/);
  assert.match(nav, /STICK_SNAPBACK_MS/);
  assert.match(nav, /const holding = Object\.keys\(heldBy\)\.length > 0;/);
  assert.match(read('native', 'KaneMode.App', 'XInputPads.cs'), /Thread\.Sleep\(ours \? 8 :/);
});

test('Anti-double détection, stabilité en jeu et préservation Bluetooth : déduplication XInput/HID/WebView2, HidHide post-réénumération, OrdreManettes v4', () => {
  const vx = read('native', 'KaneMode.App', 'VirtualXbox.cs');
  const hid = read('native', 'KaneMode.App', 'HidGamepads.cs');
  const hh = read('native', 'KaneMode.App', 'HidHideControl.cs');
  const xp = read('native', 'KaneMode.App', 'XInputPads.cs');
  const mw = read('native', 'KaneMode.App', 'MainWindow.xaml.cs');
  const gw = read('native', 'KaneMode.App', 'GameWatch.cs');
  const nav = read('ui', 'js', 'nav.js');
  const order = read('setup', 'manette-xbox', 'OrdreManettes.ps1');
  // 1. OrdreManettes v4 ne coupe jamais les manettes Bluetooth ni une manette tout juste réparée d'erreur 22
  assert.match(order, /OrdreManettes v4/);
  assert.match(order, /function Test-BluetoothPad\(/);
  assert.match(order, /-not \(Test-BluetoothPad \$_\)/);
  assert.match(order, /if \(\$repairedCount -gt 0 -and \$healthyBefore\.Count -eq 0\) \{ exit 0 \}/);
  // 2. Reorder attend le slot 0 PUIS la réénumération complète avant HidHide (protège GameInputSvc & RawInput)
  assert.match(vx, /slotZeroFree = XInputGetState\(0, out _\) != 0/);
  assert.match(vx, /if \(use != Use\.RealPads && \(\(!externalPresent && builtinPresent\) \|\| use == Use\.DirectPads\)\)/);
  assert.match(vx, /internal static bool IsVirtualXInputSlot\(int index\)/);
  assert.match(vx, /EnsureOrderScript\(requireV4: hasBluetoothPad\)/);
  // 3. Step() met toujours à jour _h[k] (mouvements fins < 6000 et retour à zéro) + bascule immédiate si XInput muet
  assert.match(vx, /if \(Moved\(_hAnchor\[k\], p\)\)/);
  assert.match(vx, /_h\[k\] = p;/);
  // 4. HidGamepads : jamais de coupure après 3 s d'inactivité quand pnpAlive ou HidHide est actif + rapports courts RawInput
  assert.match(hid, /internal List<PadDevice> AllOpenDevices\(\)/);
  assert.match(hid, /internal bool SyncExternalXInput\(bool anyExternalXInputActive, bool hidHideActive = false\)/);
  assert.match(hid, /internal static bool PrepareRawReport\(/);
  assert.match(hid, /fastScanUntil = Environment\.TickCount64 \+ 6000/);
  assert.match(hh, /IsManagedGamepadInstance/);
  // 5. XInputPads + nav.js : 1 manette physique = 1 entrée (sans doublon WebView2 ni bascule au repos sur console)
  assert.match(xp, /ComputePhysicalPadCount\(/);
  assert.match(xp, /if \(hidXInputSeen <= xinputCount\) continue;/);
  assert.match(xp, /suppressIdleBuiltin/);
  assert.match(nav, /isNativeCoveredWebPad/);
  assert.match(nav, /padLive\.connected = native\.available && xpads\.length > 0 \? xpads\.length : Math\.max\(xpads\.length, web\.length\);/);
  // 6. MainWindow + GameWatch : Mode Manette ROG Ally maintenu à la prise de focus du jeu & fin immédiate du mode souris bloqueur
  assert.match(mw, /if \(fromWidget && _widgetVisible\) _widgetVisibleUntil = Environment\.TickCount64 \+ 8000;/);
  assert.match(gw, /reason: "prise de focus du jeu"/);
  assert.match(gw, /if \(s\.BlockerWindow != IntPtr\.Zero && !Native\.IsAppWindow\(s\.BlockerWindow\)\)/);
});
