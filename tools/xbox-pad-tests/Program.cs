using System.Runtime.InteropServices;
using System.Text;
using KaneMode;
using Nefarius.ViGEm.Client;

int failed = 0;
void Check(bool ok, string what) { Console.WriteLine((ok ? "ok   " : "ÉCHEC ") + what); if (!ok) failed++; }

// CRC-32 enchaîné (rapports Bluetooth PlayStation) : valeur de référence de « 123456789 »
Check(~DualShockReports.Crc32(Encoding.ASCII.GetBytes("123456789"), 0xFFFFFFFF) == 0xCBF43926, "CRC-32 de référence");

// Rapports de vibration : identifiants, tailles, octets des moteurs (SDL_hidapi_ps4.c / ps5.c)
var ds4u = DualShockReports.RumbleReport(PadKind.DualShock4, false, 200, 100);
Check(ds4u.Length == 32 && ds4u[0] == 0x05 && ds4u[1] == 0x01 && ds4u[4] == 100 && ds4u[5] == 200, "DualShock 4 USB : 0x05, vibration seule, droit puis gauche");
var ds4b = DualShockReports.RumbleReport(PadKind.DualShock4, true, 200, 100);
uint crc = ~DualShockReports.Crc32(ds4b.AsSpan(0, 74), DualShockReports.Crc32(new byte[] { 0xA2 }, 0xFFFFFFFF));
Check(ds4b.Length == 78 && ds4b[0] == 0x11 && ds4b[1] == 0xC4 && ds4b[3] == 0x01 && ds4b[6] == 100 && ds4b[7] == 200 && BitConverter.ToUInt32(ds4b, 74) == crc, "DualShock 4 Bluetooth : 0x11, CRC-32 à la fin");
var dsu = DualShockReports.RumbleReport(PadKind.DualSense, false, 200, 100);
Check(dsu.Length == 48 && dsu[0] == 0x02 && dsu[1] == 0x03 && dsu[3] == 50 && dsu[4] == 100, "DualSense USB : 0x02, vibration compatible à mi-force");
var dsb = DualShockReports.RumbleReport(PadKind.DualSense, true, 0, 0);
Check(dsb.Length == 78 && dsb[0] == 0x31 && dsb[1] == 0x02 && dsb[2] == 0x00, "DualSense Bluetooth : arrêt sans couper les sons haptiques");

// Manettes intégrées connues
Check(HidGamepads.IsBuiltin(0x0b05, 0x1b4c) && HidGamepads.IsBuiltin(0x0b05, 0x1abe) && !HidGamepads.IsBuiltin(0x045e, 0x0b12), "Manette de la ROG Ally (X) reconnue, pas une manette Xbox");

// Détection réelle de l'emplacement XInput (contre le faux positif ViGEm UserIndex == 0 sur ROG Ally X / BLE)
Check(VirtualXbox.PickVirtualSlot(
    new[] { true, false, false, false },
    new[] { true, true, false, false },
    new (ushort, ushort)?[] { (0x0B05, 0x1B4C), (0x045E, 0x028E), null, null },
    vigemLedIndex: 0) == 1,
    "ROG Ally X en slot 0 (xinputhid) + ViGEm LED=0 → détecté en XInput 1 (déclenche OrdreManettes)");
Check(VirtualXbox.PickVirtualSlot(
    new[] { false, false, false, false },
    new[] { true, false, false, false },
    new (ushort, ushort)?[] { (0x045E, 0x028E), null, null, null },
    vigemLedIndex: 0) == 0,
    "Après coupure OrdreManettes : ViGEm prend bien XInput 0 (Joueur 1)");
Check(VirtualXbox.PickVirtualSlot(
    new[] { true, false, false, false },
    new[] { true, true, false, false },
    new (ushort, ushort)?[] { (0x045E, 0x0B13), (0x045E, 0x028E), null, null },
    vigemLedIndex: 0) == 1,
    "Manette Xbox Series Bluetooth LE en slot 0 + ViGEm LED=0 → détecté en XInput 1");
Check(VirtualXbox.PickVirtualSlot(
    new[] { true, false, false, false },
    new[] { true, true, false, false },
    new (ushort, ushort)?[] { (0x045E, 0x028E), (0x045E, 0x028E), null, null },
    vigemLedIndex: 1) == 1,
    "Vraie manette Xbox 360 déjà en slot 0 → nouvelle manette virtuelle détectée en XInput 1");
Check(VirtualXbox.PickVirtualSlot(
    new[] { true, true, false, false },
    new[] { true, true, false, false },
    new (ushort, ushort)?[] { (0x0B05, 0x1B4C), (0x045E, 0x028E), null, null },
    vigemLedIndex: 0) == 1,
    "État initial déjà peuplé : slot 0 0B05:1B4C rejeté au profit du slot 1 ViGEm 045E:028E");

// Mode direct automatique avec une seule manette Xbox (ROG Ally X seule en mode portable)
Check(!VirtualXbox.NeedsVirtualController(new[] { new HidGamepads.PadDevice(0, @"HID\VID_0B05&PID_1B4C&MI_05&IG_00\1", PadKind.XInput, Builtin: true, Bluetooth: false) }, builtinOff: false),
    "ROG Ally X seule (manette intégrée XInput unique) : accès direct en Joueur 1 sans manette virtuelle ni HidHide");
Check(VirtualXbox.NeedsVirtualController(new[] { new HidGamepads.PadDevice(0, @"HID\VID_0B05&PID_1B4C&MI_05&IG_00\1", PadKind.XInput, Builtin: true, Bluetooth: false) }, builtinOff: false, hasRemap: true),
    "ROG Ally X seule avec remapping par jeu actif : manette virtuelle activée pour appliquer le profil");
Check(VirtualXbox.NeedsVirtualController(new[] { new HidGamepads.PadDevice(0, @"HID\VID_054C&PID_0CE6\1", PadKind.DualSense, Builtin: false, Bluetooth: true) }, builtinOff: false),
    "DualSense seule : manette Xbox virtuelle requise");
Check(VirtualXbox.NeedsVirtualController(new[]
{
    new HidGamepads.PadDevice(0, @"HID\VID_0B05&PID_1B4C&MI_05&IG_00\1", PadKind.XInput, Builtin: true, Bluetooth: false),
    new HidGamepads.PadDevice(1, @"HID\VID_045E&PID_0B13&IG_00\2", PadKind.XInput, Builtin: false, Bluetooth: true),
}, builtinOff: false),
    "ROG Ally X + manette Xbox Bluetooth externe : manette virtuelle requise pour unifier le Joueur 1");
Check(!VirtualXbox.NeedsVirtualController(new[]
{
    new HidGamepads.PadDevice(0, @"HID\VID_0B05&PID_1B4C&MI_05&IG_00\1", PadKind.XInput, Builtin: true, Bluetooth: false),
}, builtinOff: true),
    "ROG Ally X seule avec manette intégrée désactivée : aucune manette virtuelle à créer");

// Priorité automatique des manettes externes sur la manette intégrée + récupération immédiate après panne de batterie
Check(!VirtualXbox.ShouldYieldBuiltin(builtinOn: true, builtinPresent: true, externalPresent: false),
    "Manette intégrée seule : reste active par défaut");
Check(VirtualXbox.ShouldYieldBuiltin(builtinOn: true, builtinPresent: true, externalPresent: true),
    "Manette intégrée + manette externe active : la manette externe prend automatiquement le dessus");
Check(!VirtualXbox.ShouldYieldBuiltin(builtinOn: true, builtinPresent: true, externalPresent: true, builtinReclaimed: true),
    "Manette externe éteinte/muette (dongle ou Bluetooth lent) + reprise demandée : la manette intégrée reprend immédiatement la main");
Check(VirtualXbox.ShouldYieldBuiltin(builtinOn: false, builtinPresent: true, externalPresent: false, builtinReclaimed: true),
    "Manette intégrée coupée manuellement : reste ignorée même en cas d'appui");
Check(!VirtualXbox.ShouldReclaimBuiltin(builtinOn: true, externalPresent: true, alreadyReclaimed: false, builtinButtons: 0x1000, lastExternalInputAt: 5000, nowMs: 6000),
    "Manette externe sollicitée il y a 1 s : pas de bascule intempestive vers la manette intégrée");
Check(!VirtualXbox.ShouldReclaimBuiltin(builtinOn: true, externalPresent: true, alreadyReclaimed: false, builtinButtons: 0, lastExternalInputAt: 1000, nowMs: 9000),
    "Manette externe muette mais aucun bouton franc pressé sur la console (dérive stick ignorée) : la manette externe garde la priorité");
Check(VirtualXbox.ShouldReclaimBuiltin(builtinOn: true, externalPresent: true, alreadyReclaimed: false, builtinButtons: 0x1000, lastExternalInputAt: 1000, nowMs: 4000),
    "Manette externe muette depuis >= 2,5 s (batterie vide) + bouton A sur la console : reprise immédiate de la manette intégrée");
Check(!VirtualXbox.ShouldReclaimBuiltin(builtinOn: true, externalPresent: true, alreadyReclaimed: false, builtinButtons: 0x1000, lastExternalInputAt: 1000, nowMs: 4000, silenceMs: VirtualXbox.PreferExternalSilenceReclaimMs),
    "Mode externe prioritaire / TV : manette externe muette 3 s + appui console → l'externe garde la main");
Check(VirtualXbox.ShouldReclaimBuiltin(builtinOn: true, externalPresent: true, alreadyReclaimed: false, builtinButtons: 0x1000, lastExternalInputAt: 1000, nowMs: 62000, silenceMs: VirtualXbox.PreferExternalSilenceReclaimMs),
    "Mode externe prioritaire / TV : manette externe muette >= 60 s + appui console → reprise de secours par la manette intégrée");
Check(HidGamepads.ShouldSilenceStaleBluetooth(PadKind.DualSense, bluetooth: true, lastReportAt: 1000, nowMs: 5500) &&
      !HidGamepads.ShouldSilenceStaleBluetooth(PadKind.DualSense, bluetooth: true, lastReportAt: 1000, nowMs: 3000) &&
      !HidGamepads.ShouldSilenceStaleBluetooth(PadKind.DualSense, bluetooth: false, lastReportAt: 1000, nowMs: 9000) &&
      !HidGamepads.ShouldSilenceStaleBluetooth(PadKind.Nintendo, bluetooth: true, lastReportAt: 1000, nowMs: 9000),
    "Silence Bluetooth > 4 s : libère les DualSense/DS4 éteintes faute de batterie sans couper l'USB ni les Switch en mode 0x3F");
Check(!DeviceTree.IsActiveAndConnected(@"HID\VID_0000&PID_0000\NOEUD_INEXISTANT"),
    "Arbre PnP : un nœud absent ou déconnecté est détecté comme inactif");
Check(VirtualXbox.NeedsVirtualController(new[]
{
    new HidGamepads.PadDevice(0, @"HID\VID_0B05&PID_1B4C&MI_05&IG_00\1", PadKind.XInput, Builtin: true, Bluetooth: false),
}, builtinOff: true, hasRemap: false, externalXInput: true),
    "ROG Ally X + manette XInput externe détectée par XInput : manette virtuelle activée pour garantir le Joueur 1");

// HidHide : listes de chaînes et nettoyage de sécurité des manettes masquées
Check(HidHideControl.JoinMulti(new[] { "A", "B" }) == "A\0B\0\0" && HidHideControl.JoinMulti(Array.Empty<string>()) == "\0", "HidHide : listes terminées par deux zéros");
Check(HidHideControl.SplitMulti("A\0B\0\0").SequenceEqual(new[] { "A", "B" }), "HidHide : lecture d'une liste");
Check(HidHideControl.FullImageName(@"C:\Windows\notepad.exe") is string img && img.StartsWith(@"\Device\") && img.EndsWith(@"\Windows\notepad.exe"), "HidHide : chemin d'un programme au format du pilote");
Check(DeviceTree.InstanceFromInterface(@"\\?\hid#vid_054c&pid_0ce6&mi_03#7&2a1b&0&0000#{4d1e55b2-f16f-11cf-88cb-001111000030}") == @"HID\VID_054C&PID_0CE6&MI_03\7&2A1B&0&0000", "Chemin d'interface → périphérique");
Check(HidHideControl.IsManagedGamepadInstance(@"HID\VID_045E&PID_0B13&IG_00\1") && HidHideControl.IsManagedGamepadInstance(@"HID\VID_054C&PID_0CE6\1") && !HidHideControl.IsManagedGamepadInstance(@"HID\VID_046D&PID_C52B\1"), "HidHide : nettoyage d'urgence des manettes sans toucher aux claviers/souris tiers");

// Raw Input en arrière-plan : acceptation des rapports courts Bluetooth (DualSense 0x01 = 10 octets dans collection 78 octets, XInput multi-rapports)
var scratch = new byte[16];
var emptyRanges = new Dictionary<(byte, ushort), HidGamepads.ValueRange>();
Check(HidGamepads.PrepareRawReport(PadKind.DualSense, 78, emptyRanges, new byte[] { 0x01, 128, 128, 128, 128, 0x08, 0, 0, 0, 0 }, ref scratch, out var dsShort, out int dsShortLen) && dsShortLen == 10 && dsShort[0] == 0x01,
    "Raw Input : rapport court DualSense Bluetooth 0x01 (10/78 octets) conservé en jeu");
var xRangesId0 = new Dictionary<(byte, ushort), HidGamepads.ValueRange> { [(0, 0x30)] = new(0, 65535, 16, 0) };
Check(HidGamepads.PrepareRawReport(PadKind.XInput, 16, xRangesId0, new byte[15], ref scratch, out var xPad0, out int xPad0Len) && xPad0Len == 16 && xPad0[0] == 0,
    "Raw Input : rapport XInput sans ID (15→16 octets) préfixé de 0");
var xRangesId1 = new Dictionary<(byte, ushort), HidGamepads.ValueRange> { [(1, 0x30)] = new(0, 65535, 16, 0) };
Check(HidGamepads.PrepareRawReport(PadKind.XInput, 24, xRangesId1, new byte[] { 0x01, 0x10, 0x20, 0x30 }, ref scratch, out var xPad1, out int xPad1Len) && xPad1Len == 24 && xPad1[0] == 0x01 && xPad1[2] == 0x20,
    "Raw Input : rapport XInput Bluetooth LE multi-collections complété à la taille HidP");

if (args.Contains("live"))
{
    Console.WriteLine($"HidHide installé : {HidHideControl.Installed()}");
    for (int i = 0; i < 4; i++) if (VirtualXbox.XInputIds(i) is { } ids) Console.WriteLine($"  XInput {i} : {ids.Vendor:X4}:{ids.Product:X4}{(HidGamepads.IsBuiltin(ids.Vendor, ids.Product) ? " (manette de la console)" : "")}");
    try
    {
        using var client = new ViGEmClient();
        var pad = client.CreateXbox360Controller();
        pad.Connect();
        Thread.Sleep(1500);
        Console.WriteLine($"Manette virtuelle branchée, XInput {pad.UserIndex}");
        // Son interface HID (« IG_ ») doit être reconnue comme virtuelle
        var found = HidPaths().Where(p => p.Contains("&ig_", StringComparison.OrdinalIgnoreCase)).Select(p => (p, inst: DeviceTree.InstanceFromInterface(p))).ToList();
        foreach (var (p, inst) in found) Console.WriteLine($"  {inst} virtuelle={(inst != null && DeviceTree.IsVirtual(inst))}");
        Check(found.Any(f => f.inst != null && DeviceTree.IsVirtual(f.inst)), "Manette virtuelle reconnue par son bus (ViGEmBus)");
        pad.Disconnect();
    }
    catch (Exception ex) { Console.WriteLine("ViGEmBus : " + ex.GetType().Name); }
}
Console.WriteLine(failed == 0 ? "Manette Xbox : tout passe" : $"Manette Xbox : {failed} échec(s)");
return failed == 0 ? 0 : 1;

static List<string> HidPaths()
{
    var list = new List<string>();
    HidD_GetHidGuid(out Guid g);
    IntPtr set = SetupDiGetClassDevs(ref g, IntPtr.Zero, IntPtr.Zero, 0x12);
    var iface = new SP_DEVICE_INTERFACE_DATA { cbSize = Marshal.SizeOf<SP_DEVICE_INTERFACE_DATA>() };
    for (uint i = 0; SetupDiEnumDeviceInterfaces(set, IntPtr.Zero, ref g, i, ref iface); i++)
    {
        SetupDiGetDeviceInterfaceDetail(set, ref iface, IntPtr.Zero, 0, out int size, IntPtr.Zero);
        IntPtr d = Marshal.AllocHGlobal(size);
        Marshal.WriteInt32(d, 8);
        if (SetupDiGetDeviceInterfaceDetail(set, ref iface, d, size, out _, IntPtr.Zero)) list.Add(Marshal.PtrToStringUni(d + 4)!);
        Marshal.FreeHGlobal(d);
    }
    SetupDiDestroyDeviceInfoList(set);
    return list;
}
[DllImport("hid.dll")] static extern void HidD_GetHidGuid(out Guid guid);
[DllImport("setupapi.dll")] static extern IntPtr SetupDiGetClassDevs(ref Guid g, IntPtr e, IntPtr p, int f);
[DllImport("setupapi.dll")] static extern bool SetupDiEnumDeviceInterfaces(IntPtr s, IntPtr d, ref Guid g, uint i, ref SP_DEVICE_INTERFACE_DATA data);
[DllImport("setupapi.dll", CharSet = CharSet.Unicode)] static extern bool SetupDiGetDeviceInterfaceDetail(IntPtr s, ref SP_DEVICE_INTERFACE_DATA data, IntPtr detail, int size, out int req, IntPtr info);
[DllImport("setupapi.dll")] static extern bool SetupDiDestroyDeviceInfoList(IntPtr s);
[StructLayout(LayoutKind.Sequential)] struct SP_DEVICE_INTERFACE_DATA { public int cbSize; public Guid InterfaceClassGuid; public int Flags; public IntPtr Reserved; }

namespace KaneMode
{
    public static class Log { public static void Write(string m) => Console.WriteLine("  [journal] " + m); }
    public static class Paths { public static string Data => Path.GetTempPath(); }
}
