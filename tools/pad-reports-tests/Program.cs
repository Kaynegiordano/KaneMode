// Décodage des rapports bruts des manettes (DualShockReports) : Select + Start et boutons principaux
// pour chaque format (Pro Controller et Joy-Con USB/Bluetooth, DualSense USB/Bluetooth, DualShock 4).
// « live » : lit en plus les vraies manettes branchées pendant 8 s (lecture seule) et affiche leur état.
using KaneMode;

const ushort BACK = 0x20, START = 0x10, A = 0x1000, B = 0x2000, GUIDE = 0x400, UP = 1;
int fails = 0;
void Check(string name, PadKind kind, bool bt, byte[] report, ushort mustHave, ushort mustNot = 0)
{
    bool ok = DualShockReports.TryRead(kind, bt, report, out var s) && (s.Buttons & mustHave) == mustHave && (s.Buttons & mustNot) == 0;
    Console.WriteLine($"{(ok ? "ok  " : "ÉCHEC")} {name} → boutons 0x{s.Buttons:X4} LX {s.LX} LY {s.LY}");
    if (!ok) fails++;
}
byte[] R(params int[] b) { var a = new byte[64]; for (int i = 0; i < b.Length; i++) a[i] = (byte)b[i]; return a; }

// Pro Controller, rapport complet (vrai rapport USB au repos, puis − et + appuyés)
Check("Pro 0x30 repos", PadKind.Nintendo, false, R(0x30, 0x0F, 0x81, 0x00, 0x80, 0x00, 0xCD, 0x98, 0x72, 0xB7, 0x27, 0x76), 0, BACK | START | A | B);
Check("Pro 0x30 − +", PadKind.Nintendo, false, R(0x30, 0x0F, 0x81, 0x00, 0x83, 0x00, 0xCD, 0x98, 0x72, 0xB7, 0x27, 0x76), BACK | START);
Check("Pro 0x30 B(bas)=A, Home", PadKind.Nintendo, true, R(0x30, 0, 0, 0x04, 0x10, 0x02, 0, 0x08, 0x80, 0, 0x08, 0x80), A | GUIDE | UP, B);
// Pro Controller en Bluetooth, rapport simple (avant tout réglage)
Check("Pro 0x3F − +", PadKind.Nintendo, true, R(0x3F, 0x00, 0x03, 0x08, 0, 0x80, 0, 0x80, 0, 0x80, 0, 0x80), BACK | START, A | B | UP);
Check("Pro 0x3F A(droite)=B, haut", PadKind.Nintendo, true, R(0x3F, 0x02, 0x00, 0x00, 0, 0x80, 0, 0x80, 0, 0x80, 0, 0x80), B | UP, A | BACK);
// Joy-Con seuls (Bluetooth, simple) : − à gauche, + à droite
Check("Joy-Con G −", PadKind.JoyCon, true, R(0x3F, 0x00, 0x01, 0x08), BACK, START);
Check("Joy-Con D +", PadKind.JoyCon, true, R(0x3F, 0x00, 0x02, 0x08), START, BACK);
// DualSense : USB, Bluetooth complet, Bluetooth simple
Check("DualSense USB Create+Options", PadKind.DualSense, false, R(0x01, 128, 128, 128, 128, 0, 0, 1, 0x08, 0x30, 0), BACK | START, UP);
Check("DualSense BT 0x31 Create+Options", PadKind.DualSense, true, R(0x31, 0x10, 128, 128, 128, 128, 0, 0, 1, 0x08, 0x30, 0), BACK | START, UP);
Check("DualSense BT 0x31 croix(bas)=A, PS", PadKind.DualSense, true, R(0x31, 0x10, 128, 128, 128, 128, 0, 0, 1, 0x28, 0x00, 0x01), A | GUIDE);
Check("DualSense BT 0x01 simple", PadKind.DualSense, true, R(0x01, 128, 128, 128, 128, 0x08, 0x30, 0, 0, 0), BACK | START);
// DualShock 4 : USB et Bluetooth
Check("DualShock 4 USB Share+Options", PadKind.DualShock4, false, R(0x01, 128, 128, 128, 128, 0x08, 0x30, 0, 0, 0), BACK | START);
Check("DualShock 4 BT 0x11 Share+Options", PadKind.DualShock4, true, R(0x11, 0xC0, 0x00, 128, 128, 128, 128, 0x08, 0x30, 0, 0, 0), BACK | START);

// Boutons dédiés non-Xbox (Mute DualSense, Pavé tactile DS4/DualSense, Capture Switch)
void CheckExtra(string name, PadKind kind, bool bt, byte[] report, byte mustHave, byte mustNot = 0)
{
    bool ok = DualShockReports.TryRead(kind, bt, report, out var s) && (s.Extra & mustHave) == mustHave && (s.Extra & mustNot) == 0;
    Console.WriteLine($"{(ok ? "ok  " : "ÉCHEC")} {name} → extra 0x{s.Extra:X2}");
    if (!ok) fails++;
}
CheckExtra("DualSense USB Mute", PadKind.DualSense, false, R(0x01, 128, 128, 128, 128, 0, 0, 1, 0x08, 0x00, 0x04), DualShockReports.EXTRA_MUTE, DualShockReports.EXTRA_TOUCHPAD);
CheckExtra("DualSense BT 0x31 Touchpad+Mute", PadKind.DualSense, true, R(0x31, 0x10, 128, 128, 128, 128, 0, 0, 1, 0x08, 0x00, 0x06), (byte)(DualShockReports.EXTRA_TOUCHPAD | DualShockReports.EXTRA_MUTE));
CheckExtra("DualShock 4 USB Touchpad", PadKind.DualShock4, false, R(0x01, 128, 128, 128, 128, 0x08, 0x00, 0x02, 0, 0), DualShockReports.EXTRA_TOUCHPAD, DualShockReports.EXTRA_MUTE);
CheckExtra("Switch Pro 0x30 Capture", PadKind.Nintendo, false, R(0x30, 0, 0, 0x00, 0x20, 0x00, 0, 0x08, 0x80, 0, 0x08, 0x80), DualShockReports.EXTRA_CAPTURE);
CheckExtra("Switch Pro 0x3F Capture", PadKind.Nintendo, true, R(0x3F, 0x00, 0x20, 0x08, 0, 0x80, 0, 0x80, 0, 0x80, 0, 0x80), DualShockReports.EXTRA_CAPTURE);

// Machine à états PadShortcuts : PS/Home court/long, Mute/Capture, Select+LB/RB, streaming
void Assert(string name, bool ok) { Console.WriteLine($"{(ok ? "ok  " : "ÉCHEC")} {name}"); if (!ok) fails++; }
var sc = new PadShortcuts();
// Appui court Guide (< 500 ms) → Game Bar au relâchement
Assert("Guide court : rien à l'appui", sc.Step(1000, true, 0, 0, false).Action == null);
Assert("Guide court : Game Bar au relâchement", sc.Step(1200, false, 0, 0, false).Action == "gamebar");
// Appui long Guide (>= 500 ms) → Multitâche + vibration, rien au relâchement
Assert("Guide long : début", sc.Step(2000, true, 0, 0, false).Action == null);
var longRes = sc.Step(2520, true, 0, 0, false);
Assert("Guide long : Multitâche + vibration", longRes.Action == "taskview" && longRes.Haptic);
Assert("Guide long : rien au relâchement", sc.Step(2600, false, 0, 0, false).Action == null);
// Mute / Capture → Multitâche immédiat ; pavé tactile ignoré par défaut
Assert("Pavé tactile ignoré par défaut", sc.Step(3500, false, DualShockReports.EXTRA_TOUCHPAD, 0, false).Action == null);
Assert("Mute DualSense → Multitâche", sc.Step(4000, false, DualShockReports.EXTRA_MUTE, 0, false).Action == "taskview");
Assert("Capture Switch → Multitâche", sc.Step(4500, false, DualShockReports.EXTRA_CAPTURE, 0, false).Action == "taskview");
sc.Configure(sc.Current with { TouchpadExtra = true });
Assert("Pavé tactile actif en option", sc.Step(5000, false, DualShockReports.EXTRA_TOUCHPAD, 0, false).Action == "taskview");
// Combinaisons universelles Select + LB / RB
Assert("Select + LB début", sc.Step(6000, false, 0, (ushort)(BACK | 0x100), false).Action == null);
Assert("Select + LB → Multitâche", sc.Step(6200, false, 0, (ushort)(BACK | 0x100), false).Action == "taskview");
Assert("Select + LB relâché", sc.Step(6300, false, 0, 0, false).Action == null);
Assert("Select + RB début", sc.Step(7000, false, 0, (ushort)(BACK | 0x200), false).Action == null);
Assert("Select + RB → Game Bar", sc.Step(7200, false, 0, (ushort)(BACK | 0x200), false).Action == "gamebar");
Assert("Select + RB relâché", sc.Step(7300, false, 0, 0, false).Action == null);
// Select + Start + LB ne déclenche pas la combinaison (laisse Select+Start quitter l'émulateur)
Assert("Select + Start + LB ignoré", sc.Step(8000, false, 0, (ushort)(BACK | START | 0x100), false).Action == null && sc.Step(8300, false, 0, (ushort)(BACK | START | 0x100), false).Action == null);
// Pendant le streaming KanePlay, Select + LB est ignoré mais PS / Home fonctionne toujours
Assert("Streaming : Select + LB ignoré", sc.Step(9000, false, 0, (ushort)(BACK | 0x100), true).Action == null && sc.Step(9300, false, 0, (ushort)(BACK | 0x100), true).Action == null);
Assert("Streaming : Guide court fonctionne", sc.Step(9500, true, 0, 0, true).Action == null && sc.Step(9650, false, 0, 0, true).Action == "gamebar");
// Select + Y → Clavier virtuel système
Assert("Select + Y début", sc.Step(10100, false, 0, (ushort)(BACK | 0x8000), false).Action == null);
Assert("Select + Y → Clavier virtuel", sc.Step(10300, false, 0, (ushort)(BACK | 0x8000), false).Action == "osk");
Assert("Select + Y relâché", sc.Step(10400, false, 0, 0, false).Action == null);

// Batterie décodée dans les rapports HID (Switch Pro 0x81 = 100 %, DualSense octet 54, DualShock 4 octet 30)
DualShockReports.TryRead(PadKind.Nintendo, false, R(0x30, 0x0F, 0x81, 0x00, 0x80, 0x00, 0xCD, 0x98, 0x72, 0xB7, 0x27, 0x76), out var swBat);
Assert("Switch Pro 0x30 : batterie 100 % décodée", swBat.HasBattery && swBat.Battery == 100 && !swBat.Charging);
var ds5BatBuf = R(0x31, 0x10, 128, 128, 128, 128, 0, 0, 1, 0x08, 0x00, 0x00);
ds5BatBuf[54] = 0x17; // état=1 (en charge), niveau=7 → 75 %
DualShockReports.TryRead(PadKind.DualSense, true, ds5BatBuf, out var ds5Bat);
Assert("DualSense BT 0x31 : batterie 75 % en charge décodée", ds5Bat.HasBattery && ds5Bat.Battery == 75 && ds5Bat.Charging);
var ds4BatBuf = R(0x01, 128, 128, 128, 128, 0x08, 0x00, 0, 0, 0);
ds4BatBuf[30] = 0x04; // sans fil, niveau=4 → 45 %
DualShockReports.TryRead(PadKind.DualShock4, false, ds4BatBuf, out var ds4Bat);
Assert("DualShock 4 USB : batterie 45 % décodée", ds4Bat.HasBattery && ds4Bat.Battery == 45 && !ds4Bat.Charging);

// Smart Launch Watcher : détection des fenêtres bloquantes vs vraie fenêtre de jeu
Assert("Smart Launch : DirectX redistribuable détecté", LaunchBlockerWatcher.Classify("DXSETUP", "#32770", "DirectX End User Runtime", false, 500, 380)?.Kind == "redist");
Assert("Smart Launch : EasyAntiCheat Setup détecté", LaunchBlockerWatcher.Classify("EasyAntiCheat_Setup", "#32770", "EasyAntiCheat", false, 480, 320)?.Kind == "anticheat");
Assert("Smart Launch : conflit Steam Cloud détecté", LaunchBlockerWatcher.Classify("steamwebhelper", "SDL_app", "Steam - Cloud Sync Conflict", false, 600, 420)?.Kind == "cloud");
Assert("Smart Launch : contrat EULA détecté", LaunchBlockerWatcher.Classify("GameLauncher", "#32770", "End User License Agreement", false, 640, 480)?.Kind == "eula");
Assert("Smart Launch : erreur #32770 détectée", LaunchBlockerWatcher.Classify("Game-Win64-Shipping", "#32770", "Fatal Error", false, 420, 200)?.Kind == "error");
Assert("Smart Launch : grande fenêtre Steam principale ignorée", LaunchBlockerWatcher.Classify("steamwebhelper", "SDL_app", "Steam", true, 1920, 1080) == null);
Assert("Smart Launch : fenêtre transitoire 'Préparation au lancement' Steam ignorée (ne bloque jamais la manette en mode souris)",
    LaunchBlockerWatcher.Classify("steamwebhelper", "SDL_app", "Préparation au lancement de Hades II...", false, 420, 160) == null &&
    LaunchBlockerWatcher.Classify("steamwebhelper", "SDL_app", "Preparing to launch Elden Ring", false, 420, 160) == null &&
    LaunchBlockerWatcher.Classify("steamwebhelper", "SDL_app", "Synchronisation Steam Cloud", false, 420, 160) == null);
Assert("Smart Launch : vraie fenêtre de jeu ignorée", LaunchBlockerWatcher.Classify("Hades2", "SDL_app", "Hades II", true, 1920, 1080) == null);

// Gyroscope décodé (DualSense, DualShock 4, Switch Pro)
var ds5Gyro = R(0x01, 128, 128, 128, 128, 0, 0, 1, 0x08, 0x00, 0x00);
BitConverter.GetBytes((short)320).CopyTo(ds5Gyro, 16);  // GX = +20 deg/s (pitch)
BitConverter.GetBytes((short)-480).CopyTo(ds5Gyro, 18); // GY = -30 -> yaw = +30 deg/s
DualShockReports.TryRead(PadKind.DualSense, false, ds5Gyro, out var ds5g);
Assert("DualSense USB : gyroscope décodé (+30 lacet, +20 tangage)", ds5g.HasGyro && Math.Abs(ds5g.GyroYaw - 30f) < 0.1f && Math.Abs(ds5g.GyroPitch - 20f) < 0.1f);

var ds4Gyro = R(0x01, 128, 128, 128, 128, 0x08, 0x00, 0, 0, 0);
BitConverter.GetBytes((short)160).CopyTo(ds4Gyro, 13);  // GX = +10 deg/s
BitConverter.GetBytes((short)-320).CopyTo(ds4Gyro, 15); // GY = -20 -> yaw = +20 deg/s
DualShockReports.TryRead(PadKind.DualShock4, false, ds4Gyro, out var ds4g);
Assert("DualShock 4 USB : gyroscope décodé (+20 lacet, +10 tangage)", ds4g.HasGyro && Math.Abs(ds4g.GyroYaw - 20f) < 0.1f && Math.Abs(ds4g.GyroPitch - 10f) < 0.1f);

// Remapping de boutons & sticks par jeu
var nintendoProf = new PadProfile { Preset = "nintendo", InvertRightY = true };
var remapped = PadProfile.ApplyRemap(new PadProfile.RemapState(PadProfile.A | PadProfile.X, 0, 0, 1000, 2000, 3000, 4000), nintendoProf);
Assert("Remapping Nintendo : A→B, X→Y et axe Y droit inversé", remapped.Buttons == (PadProfile.B | PadProfile.Y) && remapped.RY == -4000 && remapped.LX == 1000);

var customProf = new PadProfile { Preset = "default", Map = new() { ["LB"] = "A", ["LT"] = "RB" }, SwapSticks = true };
var remapped2 = PadProfile.ApplyRemap(new PadProfile.RemapState(PadProfile.LB, 200, 0, 100, 200, 300, 400), customProf);
Assert("Remapping perso : LB→A, LT→RB et sticks échangés", remapped2.Buttons == (PadProfile.A | PadProfile.RB) && remapped2.LT == 0 && remapped2.LX == 300 && remapped2.RX == 100);

// Gyro-souris : zone morte, mode LT maintenu et bascule R3
var gm = new GyroMouse();
var gyroProf = new PadProfile { GyroMode = "lt", GyroSensitivity = 1.5, GyroDeadzone = 1.5 };
Assert("Gyro mode LT : inactif sans gâchette, actif LT >= 40", !gm.IsActive(gyroProf, 0, 10) && gm.IsActive(gyroProf, 0, 180));
var (g0x, g0y) = gm.Step(0.8f, 0.5f, true, 1000, gyroProf);
Assert("Gyro zone morte : micro-dérive filtrée", g0x == 0 && g0y == 0);
var (g1x, g1y) = gm.Step(60f, 30f, true, 1020, gyroProf);
Assert("Gyro mouvement : lacet droite → +X, tangage haut → -Y", g1x > 0 && g1y < 0);
var toggleProf = new PadProfile { GyroMode = "toggle_rs" };
Assert("Gyro bascule R3 : s'active au 1er clic, se coupe au 2e", gm.IsActive(toggleProf, PadProfile.RS, 0) && gm.IsActive(toggleProf, 0, 0) && !gm.IsActive(toggleProf, PadProfile.RS, 0));

// ROG Ally / Ally X / Xbox Ally : restauration matérielle du Mode Manette (MCU 0x5A) et sécurité HidHide / Hat
Assert("ROG Ally : 1ABE, 1B4C et 1B6E reconnus comme manette intégrée",
    HidGamepads.IsBuiltin(0x0B05, 0x1ABE) && HidGamepads.IsBuiltin(0x0B05, 0x1B4C) && HidGamepads.IsBuiltin(0x0B05, 0x1B6E) &&
    AllyButtons.IsAlly(@"\\?\hid#vid_0b05&pid_1b4c&mi_02#7&1234#{guid}") &&
    HidHideControl.IsBuiltinInstance(@"HID\VID_0B05&PID_1B4C&MI_05&IG_00\8&3A10A43A&0&0000") &&
    !HidHideControl.IsBuiltinInstance(@"HID\VID_045E&PID_0B13&IG_00\1"));

var allyPkts = AllyButtons.BuildGamepadModePackets(fullInit: true, reportLength: 64);
Assert("MCU ROG Ally : 11 trames Feature 0x5A de 64 octets, sans écraser M1/M2 (zone 8)",
    allyPkts.Length == 11 && allyPkts.All(p => p.Length == 64 && p[0] == 0x5A) &&
    !allyPkts.Any(p => p[1] == 0xD1 && p[2] == 0x02 && p[3] == 0x08));
Assert("MCU ROG Ally : réactivation Embedded Controller (0x0B=0x01) et Mode Manette (0x01=0x01)",
    allyPkts[1][1] == 0xD1 && allyPkts[1][2] == 0x0B && allyPkts[1][4] == 0x01 &&
    allyPkts[2][1] == 0xD1 && allyPkts[2][2] == 0x01 && allyPkts[2][4] == 0x01);
var dpadUd = allyPkts.First(p => p[2] == 0x02 && p[3] == 0x01);
var viewMenu = allyPkts.First(p => p[2] == 0x02 && p[3] == 0x07);
Assert("MCU ROG Ally : croix directionnelle (01-09/01-0A) et Select/Start (01-11/01-12) rétablis",
    dpadUd[5] == 0x01 && dpadUd[6] == 0x09 && dpadUd[27] == 0x01 && dpadUd[28] == 0x0A &&
    viewMenu[5] == 0x01 && viewMenu[6] == 0x11 && viewMenu[27] == 0x01 && viewMenu[28] == 0x12);

var hatRanges = new Dictionary<(byte, ushort), HidGamepads.ValueRange> { [(0, 0x39)] = new(1, 8, 4, 0) };
var hatUp = HidGamepads.ApplyValues(new HidGamepads.XState { Buttons = A }, 0, hatRanges, (_, u) => u == 0x39 ? 1u : null);
var hatNull = HidGamepads.ApplyValues(hatUp, 0, hatRanges, (_, _) => null);
Assert("Chapeau HID xinputhid : Haut=0x01 puis relâchement HIDP_STATUS_NULL efface bien la croix en gardant A",
    hatUp.Buttons == (A | UP) && hatNull.Buttons == A);

Console.WriteLine(fails == 0 ? "Décodage : tout passe" : $"Décodage : {fails} échec(s)");

if (args.Contains("live"))
{
    using var hid = new HidGamepads();
    hid.Start();
    for (int t = 0; t < 8; t++)
    {
        Thread.Sleep(1000);
        for (int k = 0; k < HidGamepads.Max; k++) if (hid.Snapshot(k, out var s)) Console.WriteLine($"  {t + 1} s, manette {k} : boutons 0x{s.Buttons:X4} LX {s.LX} LY {s.LY} RX {s.RX} RY {s.RY} — {hid.Describe(k)}");
    }
}
return fails == 0 ? 0 : 1;

namespace KaneMode
{
    public static class Log { public static void Write(string m) => Console.WriteLine("  [journal] " + m); }
    public static class Paths { public static string Data => System.IO.Path.GetTempPath(); }
}
