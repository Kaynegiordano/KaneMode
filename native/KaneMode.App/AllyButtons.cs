using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace KaneMode;

/// <summary>
/// Boutons dédiés des ROG Ally (Command Center en haut à gauche, Armoury Crate en dessous) et maintien
/// du microcontrôleur intégré (MCU ASUS, rapport 0x5A) en véritable Mode Manette Xbox.
/// Sans cela, lorsque Armoury Crate SE ou Command Center laisse le MCU en « Mode Bureau » (ou « Auto »,
/// qui bascule en Mode Bureau devant KaneMode au démarrage), le MCU coupe la manette XInput : seuls le
/// stick souris et quelques touches clavier (Entrée, Échap, Tab) répondent, tandis que la croix
/// directionnelle et les boutons Select / Start deviennent muets, même après redémarrage.
/// </summary>
public sealed class AllyButtons : IDisposable
{
    private const ushort AsusVendor = 0x0B05;
    // ROG Ally (RC71L), ROG Ally X (RC72LA) et ROG Xbox Ally (RC73)
    internal static readonly ushort[] Products = { 0x1ABE, 0x1B4C, 0x1B6E };
    private const byte ReportId = 0x5A;

    /// <summary>Bouton pressé : « cc » (Command Center), « ac » (Armoury Crate), « ac-hold » (appui long).</summary>
    public event Action<string>? Pressed;

    /// <summary>Déclenché dès que la présence d'une manette intégrée ASUS ROG Ally est confirmée.</summary>
    public event Action? HardwareDetected;

    /// <summary>Vrai dès qu'une manette intégrée ASUS ROG Ally est présente sur cette machine.</summary>
    public volatile bool IsAllyDevice;

    private void MarkAllyDetected()
    {
        if (IsAllyDevice) return;
        IsAllyDevice = true;
        try { HardwareDetected?.Invoke(); } catch { }
    }

    /// <summary>Permet de suspendre le rappel automatique du Mode Manette si l'utilisateur coupe la manette intégrée.</summary>
    public Func<bool> ShouldForceGamepadMode { get; set; } = () => true;

    private readonly CancellationTokenSource _stop = new();
    private readonly object _writeLock = new();
    private FileStream? _stream;
    private volatile string? _cachedControlPath;
    private volatile bool _fastReopen;
    private long _lastGamepadEnforcedAt = -60000;

    public void Start()
    {
        // Détection matérielle exécutée sur le fil de fond pour ne jamais bloquer le fil UI au démarrage
        Task.Run(async () =>
        {
            DetectHardware();
            await ReadLoopAsync();
        });
    }

    /// <summary>
    /// Détecte immédiatement et de façon synchrone la présence d'une manette intégrée ASUS ROG Ally
    /// pour activer Raw Input et le mode manette dès la toute première milliseconde du démarrage.
    /// </summary>
    public bool DetectHardware()
    {
        if (IsAllyDevice) return true;
        try
        {
            HidD_GetHidGuid(out Guid hidGuid);
            IntPtr set = SetupDiGetClassDevs(ref hidGuid, IntPtr.Zero, IntPtr.Zero, 0x12 /* DIGCF_PRESENT | DIGCF_DEVICEINTERFACE */);
            if (set == new IntPtr(-1)) return false;
            try
            {
                var iface = new SP_DEVICE_INTERFACE_DATA { cbSize = Marshal.SizeOf<SP_DEVICE_INTERFACE_DATA>() };
                for (uint i = 0; SetupDiEnumDeviceInterfaces(set, IntPtr.Zero, ref hidGuid, i, ref iface); i++)
                {
                    string? path = InterfacePath(set, ref iface);
                    if (path != null && IsAlly(path)) { MarkAllyDetected(); return true; }
                }
            }
            finally { SetupDiDestroyDeviceInfoList(set); }
        }
        catch { }
        return IsAllyDevice;
    }

    /// <summary>Après une sortie de veille, la manette interne est réénumérée : on la rouvre rapidement.</summary>
    public void Reopen()
    {
        _fastReopen = true;
        _cachedControlPath = null;
        try { _stream?.Dispose(); } catch (IOException) { }
    }

    /// <summary>
    /// Réactive la manette intégrée dans le MCU ASUS et force le profil matériel « Mode Manette » (0x01)
    /// ainsi que la table standard des boutons Xbox (croix directionnelle, View/Select, Menu/Start, ABXY,
    /// gâchettes et sticks), sans écraser les palettes arrière M1/M2, les zones mortes ni l'éclairage RGB.
    /// </summary>
    public bool EnsureGamepadMode(bool fullInit = false, string? reason = null, int throttleMs = 0)
    {
        if (_stop.IsCancellationRequested || !ShouldForceGamepadMode()) return false;
        long now = Environment.TickCount64;
        if (!fullInit && throttleMs > 0 && now - _lastGamepadEnforcedAt < throttleMs) return false;

        lock (_writeLock)
        {
            now = Environment.TickCount64;
            if (!fullInit && throttleMs > 0 && now - _lastGamepadEnforcedAt < throttleMs) return false;

            int applied = WriteGamepadModeToDevices(fullInit);
            if (applied <= 0) return false;
            MarkAllyDetected();
            _lastGamepadEnforcedAt = now;
            if (!string.IsNullOrEmpty(reason))
                Log.Write($"Manette ROG Ally : mode Manette Xbox appliqué ({reason})");
            return true;
        }
    }

    /// <summary>Planifie un rappel différé du Mode Manette (ex. juste après le hook de premier plan d'Armoury Crate SE).</summary>
    public void ScheduleEnsureGamepadMode(int delayMs, bool fullInit = false, string? reason = null, int throttleMs = 2000)
    {
        if (!IsAllyDevice && !fullInit) return;
        _ = Task.Run(async () =>
        {
            await Delay(delayMs);
            if (!_stop.IsCancellationRequested)
                EnsureGamepadMode(fullInit, reason, throttleMs);
        });
    }

    private async Task ReadLoopAsync()
    {
        bool logged = false;
        bool bootPassesScheduled = false;
        while (!_stop.IsCancellationRequested)
        {
            (SafeFileHandle handle, int length)? found = null;
            try
            {
                found = Open(out bool asus);
                if (!asus) { Log.Write("Boutons ASUS : pas de manette ROG Ally sur ce PC"); return; }
                MarkAllyDetected();
            }
            catch (Exception ex) { Log.Write("Boutons ASUS : " + ex.Message); }
            if (found == null)
            {
                if (!logged) { Log.Write("Boutons ASUS : manette interne introuvable, nouvel essai dans 5 s"); logged = true; }
                await Delay(5000);
                continue;
            }
            logged = false;
            var (handle, length) = found.Value;
            Log.Write("Boutons ASUS : lecture de la manette interne");
            EnsureGamepadMode(fullInit: true, reason: "initialisation MCU");
            if (!bootPassesScheduled)
            {
                bootPassesScheduled = true;
                // Armoury Crate SE (mode Auto ou Bureau) finit souvent de charger entre 8 et 35 s après
                // l'ouverture de session à froid et rebascule alors le MCU en Mode Bureau (clavier/souris) :
                // on réaffirme le Mode Manette Xbox sur toute la fenêtre de démarrage.
                foreach (int delay in new[] { 2000, 5000, 10000, 18000, 30000, 45000 })
                    ScheduleEnsureGamepadMode(delay, fullInit: false, reason: delay == 10000 ? "vérification post-démarrage" : null, throttleMs: 0);
            }
            var buffer = new byte[Math.Max(length, 64)];
            try
            {
                using (_stream = new FileStream(handle, FileAccess.Read, 0, isAsync: true))
                {
                    while (!_stop.IsCancellationRequested)
                    {
                        int n = await _stream.ReadAsync(buffer.AsMemory(0, length), _stop.Token);
                        if (n < 2 || buffer[0] != ReportId) continue;
                        string? button = buffer[1] switch
                        {
                            166 => "cc",      // Command Center : clic
                            56 => "ac",       // Armoury Crate : clic
                            167 => "ac-hold", // Armoury Crate : appui long (168 au relâchement)
                            _ => null,
                        };
                        if (button != null) Pressed?.Invoke(button);
                    }
                }
            }
            catch (OperationCanceledException) { return; }
            catch (Exception ex) when (ex is IOException or ObjectDisposedException or UnauthorizedAccessException)
            {
                Log.Write("Boutons ASUS : lecture interrompue (" + ex.Message + "), reprise");
            }
            int retryMs = _fastReopen ? 150 : 1500;
            _fastReopen = false;
            await Delay(retryMs);
        }
    }

    private async Task Delay(int ms)
    {
        try { await Task.Delay(ms, _stop.Token); } catch (OperationCanceledException) { }
    }

    /// <summary>
    /// Construit la séquence de rapports Feature 0x5A qui réactive la manette Xbox intégrée du MCU ASUS
    /// et rétablit le Mode Manette standard (sticks, croix directionnelle, Select/View, Start/Menu, ABXY,
    /// LB/RB, L3/R3, LT/RT) sans toucher aux palettes arrière M1/M2 (zone 8).
    /// </summary>
    internal static byte[][] BuildGamepadModePackets(bool fullInit, int reportLength = 64)
    {
        int len = Math.Max(64, reportLength);
        byte[] Packet(params byte[] head)
        {
            var buf = new byte[len];
            Array.Copy(head, buf, Math.Min(head.Length, len));
            return buf;
        }
        static byte[] Pad(byte code) => new byte[] { 0x01, code, 0, 0, 0, 0, 0, 0, 0, 0, 0 };
        static byte[] Media(byte code) => new byte[] { 0x05, 0, 0, code, 0, 0, 0, 0, 0, 0, 0 };
        static byte[] Combo(params byte[] keys)
        {
            var b = new byte[11];
            b[0] = 0x04;
            b[5] = (byte)Math.Min(keys.Length, 5);
            for (int i = 0; i < b[5]; i++) b[6 + i] = keys[i];
            return b;
        }
        byte[] Zone(byte zone, byte[] l1, byte[]? l2, byte[] r1, byte[]? r2)
        {
            var buf = new byte[len];
            buf[0] = ReportId;
            buf[1] = 0xD1;
            buf[2] = 0x02; // xpad_cmd_set_mapping
            buf[3] = zone;
            buf[4] = 0x2C; // 4 × 11 octets
            Array.Copy(l1, 0, buf, 5, 11);
            if (l2 != null) Array.Copy(l2, 0, buf, 16, 11);
            Array.Copy(r1, 0, buf, 27, 11);
            if (r2 != null) Array.Copy(r2, 0, buf, 38, 11);
            return buf;
        }

        var list = new List<byte[]>(11);
        if (fullInit)
        {
            byte[] sig = Encoding.ASCII.GetBytes("ASUS Tech.Inc.");
            var init = new byte[len];
            init[0] = ReportId;
            Array.Copy(sig, 0, init, 1, sig.Length);
            list.Add(init);
        }
        // 1. S'assurer que « Embedded Controller » est actif dans le MCU (0x01 = actif, 0x02 = coupé)
        list.Add(Packet(ReportId, 0xD1, 0x0B, 0x01, 0x01));
        // 2. Basculer le mode de contrôle matériel en Mode Manette (0x01 = Gamepad, 0x02 = WASD, 0x03 = Souris/Bureau)
        list.Add(Packet(ReportId, 0xD1, 0x01, 0x01, 0x01));
        // En rappel léger (fullInit == false : changement de fenêtre, Multitâche, Game Bar), inutile de réécrire
        // les 8 zones de mapping en mémoire MCU : les 2 paquets de mode suffisent.
        if (!fullInit) return list.ToArray();
        // 3. Rétablir les liaisons Xbox des zones 1..7 et 9 (la zone 8 M1/M2 est volontairement préservée)
        list.Add(Zone(0x01, Pad(0x09), Media(0x19), Pad(0x0A), Combo(0x8C, 0x88, 0x76))); // D-Pad Haut / Bas (+ M : clavier / gestionnaire)
        list.Add(Zone(0x02, Pad(0x0B), Combo(0x82, 0x23), Pad(0x0C), Combo(0x82, 0x0D))); // D-Pad Gauche / Droite (+ M : bureau / multitâche)
        list.Add(Zone(0x03, Pad(0x07), null, Pad(0x08), null));                           // Clics L3 / R3
        list.Add(Zone(0x04, Pad(0x05), null, Pad(0x06), null));                           // Épaules LB / RB
        list.Add(Zone(0x05, Pad(0x01), null, Pad(0x02), null));                           // Boutons A / B
        list.Add(Zone(0x06, Pad(0x03), Combo(0x82, 0x88, 0x1B), Pad(0x04), null));        // Boutons X / Y (+ M : capture)
        list.Add(Zone(0x07, Pad(0x11), null, Pad(0x12), null));                           // View (Select) / Menu (Start)
        list.Add(Zone(0x09, Pad(0x0D), null, Pad(0x0E), null));                           // Gâchettes LT / RT
        return list.ToArray();
    }

    private int WriteGamepadModeToDevices(bool fullInit)
    {
        // Chemin rapide : réutilise le chemin HID de contrôle mis en cache (évite SetupDiGetClassDevs à chaque rappel)
        string? cached = _cachedControlPath;
        if (!string.IsNullOrEmpty(cached) && TryWriteControlDevice(cached, fullInit))
            return 1;

        HidD_GetHidGuid(out Guid hidGuid);
        IntPtr set = SetupDiGetClassDevs(ref hidGuid, IntPtr.Zero, IntPtr.Zero, 0x12 /* DIGCF_PRESENT | DIGCF_DEVICEINTERFACE */);
        if (set == new IntPtr(-1)) return 0;
        int written = 0;
        try
        {
            var iface = new SP_DEVICE_INTERFACE_DATA { cbSize = Marshal.SizeOf<SP_DEVICE_INTERFACE_DATA>() };
            for (uint i = 0; SetupDiEnumDeviceInterfaces(set, IntPtr.Zero, ref hidGuid, i, ref iface); i++)
            {
                string? path = InterfacePath(set, ref iface);
                if (path == null || !IsAlly(path)) continue;
                if (TryWriteControlDevice(path, fullInit))
                {
                    _cachedControlPath = path;
                    written++;
                }
            }
        }
        finally { SetupDiDestroyDeviceInfoList(set); }
        return written;
    }

    private static bool TryWriteControlDevice(string path, bool fullInit)
    {
        using var handle = CreateFile(path, 0xC0000000 /* GENERIC_READ | GENERIC_WRITE */, 3 /* FILE_SHARE_READ | FILE_SHARE_WRITE */,
            IntPtr.Zero, 3 /* OPEN_EXISTING */, 0, IntPtr.Zero);
        if (handle.IsInvalid) return false;
        if (Caps(handle) is not { } caps || caps.FeatureReportByteLength < 64 || caps.InputReportByteLength <= 1) return false;
        var probe = new byte[caps.FeatureReportByteLength];
        probe[0] = ReportId;
        if (!HidD_GetFeature(handle, probe, probe.Length)) return false;

        bool ok = true;
        foreach (byte[] pkt in BuildGamepadModePackets(fullInit, caps.FeatureReportByteLength))
        {
            if (!HidD_SetFeature(handle, pkt, pkt.Length)) ok = false;
        }
        return ok;
    }

    /// <summary>
    /// Cherche l'interface HID de la manette ASUS qui accepte le rapport 0x5A (collection
    /// constructeur). `asus` est faux s'il n'y a aucun périphérique ASUS de ce type : pas une ROG Ally.
    /// </summary>
    private (SafeFileHandle, int)? Open(out bool asus)
    {
        asus = false;
        HidD_GetHidGuid(out Guid hidGuid);
        IntPtr set = SetupDiGetClassDevs(ref hidGuid, IntPtr.Zero, IntPtr.Zero, 0x12 /* DIGCF_PRESENT | DIGCF_DEVICEINTERFACE */);
        if (set == new IntPtr(-1)) return null;
        try
        {
            var iface = new SP_DEVICE_INTERFACE_DATA { cbSize = Marshal.SizeOf<SP_DEVICE_INTERFACE_DATA>() };
            for (uint i = 0; SetupDiEnumDeviceInterfaces(set, IntPtr.Zero, ref hidGuid, i, ref iface); i++)
            {
                string? path = InterfacePath(set, ref iface);
                if (path == null || !IsAlly(path)) continue;
                asus = true;
                var handle = CreateFile(path, 0xC0000000 /* GENERIC_READ | GENERIC_WRITE */, 3 /* FILE_SHARE_READ | FILE_SHARE_WRITE */,
                    IntPtr.Zero, 3 /* OPEN_EXISTING */, 0x40000000 /* FILE_FLAG_OVERLAPPED */, IntPtr.Zero);
                if (handle.IsInvalid) { handle.Dispose(); continue; }
                if (Caps(handle) is { } caps && caps.FeatureReportByteLength >= 64 && caps.InputReportByteLength > 1)
                {
                    var feature = new byte[caps.FeatureReportByteLength];
                    feature[0] = ReportId;
                    if (HidD_GetFeature(handle, feature, feature.Length))
                    {
                        _cachedControlPath = path;
                        return (handle, caps.InputReportByteLength);
                    }
                }
                handle.Dispose();
            }
        }
        finally { SetupDiDestroyDeviceInfoList(set); }
        return null;
    }

    internal static bool IsAlly(string path)
    {
        string p = path.ToLowerInvariant();
        return p.Contains($"vid_{AsusVendor:x4}") && Products.Any(id => p.Contains($"pid_{id:x4}"));
    }

    private static string? InterfacePath(IntPtr set, ref SP_DEVICE_INTERFACE_DATA iface)
    {
        SetupDiGetDeviceInterfaceDetail(set, ref iface, IntPtr.Zero, 0, out int size, IntPtr.Zero);
        if (size <= 0) return null;
        IntPtr detail = Marshal.AllocHGlobal(size);
        try
        {
            // SP_DEVICE_INTERFACE_DETAIL_DATA_W : cbSize vaut 8 en 64 bits, le chemin suit à l'octet 4
            Marshal.WriteInt32(detail, IntPtr.Size == 8 ? 8 : 6);
            if (!SetupDiGetDeviceInterfaceDetail(set, ref iface, detail, size, out _, IntPtr.Zero)) return null;
            return Marshal.PtrToStringUni(detail + 4);
        }
        finally { Marshal.FreeHGlobal(detail); }
    }

    private static HIDP_CAPS? Caps(SafeFileHandle handle)
    {
        if (!HidD_GetPreparsedData(handle, out IntPtr data)) return null;
        try { return HidP_GetCaps(data, out HIDP_CAPS caps) == 0x00110000 /* HIDP_STATUS_SUCCESS */ ? caps : null; }
        finally { HidD_FreePreparsedData(data); }
    }

    public void Dispose()
    {
        _stop.Cancel();
        Reopen();
    }

    // ---------- HID et SetupAPI ----------
    [StructLayout(LayoutKind.Sequential)]
    private struct SP_DEVICE_INTERFACE_DATA { public int cbSize; public Guid InterfaceClassGuid; public int Flags; public IntPtr Reserved; }

    [StructLayout(LayoutKind.Sequential)]
    private struct HIDP_CAPS
    {
        public ushort Usage, UsagePage, InputReportByteLength, OutputReportByteLength, FeatureReportByteLength;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 17)] public ushort[] Reserved;
        public ushort NumberLinkCollectionNodes, NumberInputButtonCaps, NumberInputValueCaps, NumberInputDataIndices,
            NumberOutputButtonCaps, NumberOutputValueCaps, NumberOutputDataIndices,
            NumberFeatureButtonCaps, NumberFeatureValueCaps, NumberFeatureDataIndices;
    }

    [DllImport("hid.dll")] private static extern void HidD_GetHidGuid(out Guid guid);
    [DllImport("hid.dll")] private static extern bool HidD_GetPreparsedData(SafeFileHandle device, out IntPtr data);
    [DllImport("hid.dll")] private static extern bool HidD_FreePreparsedData(IntPtr data);
    [DllImport("hid.dll")] private static extern int HidP_GetCaps(IntPtr data, out HIDP_CAPS caps);
    [DllImport("hid.dll")] private static extern bool HidD_GetFeature(SafeFileHandle device, byte[] buffer, int length);
    [DllImport("hid.dll")] private static extern bool HidD_SetFeature(SafeFileHandle device, byte[] buffer, int length);

    [DllImport("setupapi.dll", SetLastError = true)]
    private static extern IntPtr SetupDiGetClassDevs(ref Guid classGuid, IntPtr enumerator, IntPtr parent, int flags);
    [DllImport("setupapi.dll", SetLastError = true)]
    private static extern bool SetupDiEnumDeviceInterfaces(IntPtr set, IntPtr deviceInfo, ref Guid classGuid, uint index, ref SP_DEVICE_INTERFACE_DATA data);
    [DllImport("setupapi.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool SetupDiGetDeviceInterfaceDetail(IntPtr set, ref SP_DEVICE_INTERFACE_DATA data, IntPtr detail, int size, out int required, IntPtr deviceInfo);
    [DllImport("setupapi.dll")]
    private static extern bool SetupDiDestroyDeviceInfoList(IntPtr set);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
}
