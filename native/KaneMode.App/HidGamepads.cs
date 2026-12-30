using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace KaneMode;

/// <summary>
/// Manettes compatibles Xbox lues en HID brut (collection « manette de jeu » que Windows crée pour
/// chaque manette XInput : chemin « …&amp;IG_xx »). Contrairement à XInput, cette lecture ne dépend ni
/// du premier plan ni du mode Xbox : sur la ROG Ally en mode Xbox, XInput ne donnait rien à KaneMode
/// (Start maintenu pas vu, mode souris sans stick ni boutons, manette perdue après KanePlay).
/// DualShock 4, DualSense, Pro Controller et Joy-Con de Nintendo : rapports USB/Bluetooth lus directement
/// (DualShockReports), sans dépendre de WebView2 en arrière-plan ni de l'émulateur au premier plan.
/// Chaque manette trouvée est lue sur son propre fil ; son état est rendu au format XInput.
/// </summary>
public sealed class HidGamepads : IDisposable
{
    public const int Max = 4;

    /// <summary>États publiés et lus sous verrou : aucun mélange de deux rapports de manette.</summary>
    private readonly XState[] States = new XState[Max];
    private readonly bool[] Connected = new bool[Max];

    public struct XState { public ushort Buttons; public byte Extra; public short LX, LY, RX, RY; public byte LT, RT; public bool HasBattery; public byte Battery; public bool Charging; public bool HasGyro; public float GyroYaw, GyroPitch; }
    private readonly PadKind[] _kind = new PadKind[Max];
    private readonly bool[] _builtinSlot = new bool[Max];
    public bool SonyConnected { get { lock (_lock) return Enumerable.Range(0, Max).Any(i => DualShockReports.IsSony(_kind[i]) && Connected[i]); } }
    /// <summary>Vrai si cet emplacement HID correspond à la manette intégrée de la console (lecture sans allocation).</summary>
    internal bool IsSlotBuiltin(int slot) => slot >= 0 && slot < Max && Volatile.Read(ref _builtinSlot[slot]);
    /// <summary>Manette non-Xbox lue en HID (PlayStation, Nintendo).</summary>
    public bool NonXboxSlot(int slot) { lock (_lock) return _kind[slot] != PadKind.XInput && Connected[slot]; }
    /// <summary>Manette XInput lue en HID (manette de la console, manette Xbox).</summary>
    public bool XInputSlot(int slot) { lock (_lock) return _kind[slot] == PadKind.XInput && Connected[slot]; }
    public bool SonySlot(int slot) { lock (_lock) return DualShockReports.IsSony(_kind[slot]) && Connected[slot]; }
    /// <summary>Joy-Con seul : − et + sont sur deux manettes (Select + Start se lit sur la paire).</summary>
    public bool JoyConSlot(int slot) { lock (_lock) return _kind[slot] == PadKind.JoyCon && Connected[slot]; }
    public bool Snapshot(int slot, out XState state) { lock (_lock) { state = States[slot]; return Connected[slot]; } }
    /// <summary>Déclenché dès qu'une nouvelle interface HID de manette est ouverte (réveille immédiatement VirtualXbox / HidHide).</summary>
    internal event Action? DevicesChanged;

    /// <summary>Vrai si au moins une interface HID de manette est actuellement ouverte.</summary>
    public bool HasAnyOpenDevice { get { lock (_lock) return _open.Count > 0; } }
    /// <summary>Vrai si l'interface HID de la manette intégrée (ROG Ally / Ally X) est ouverte.</summary>
    public bool HasBuiltinOpen { get { lock (_lock) return _devices.Values.Any(d => IsBuiltin(d.Vendor, d.Product)); } }

    /// <summary>
    /// Une manette PlayStation en Bluetooth diffuse des rapports en continu (~100–250 Hz) tant qu'elle est
    /// allumée : un silence complet de plus de 4 s signifie qu'elle s'est éteinte (ex. batterie vide) avant
    /// même l'expiration du délai Bluetooth de Windows (~20 s). Les manettes Nintendo en mode simple (0x3F)
    /// n'émettent qu'aux appuis et ne sont donc pas coupées sur simple silence.
    /// </summary>
    internal static bool ShouldSilenceStaleBluetooth(PadKind kind, bool bluetooth, long lastReportAt, long nowMs) =>
        bluetooth && DualShockReports.IsSony(kind) && lastReportAt > 0 && nowMs - lastReportAt > 4000;

    /// <summary>
    /// Synchronise l'état des interfaces HID XInput externes (Bluetooth LE, adaptateur sans fil Xbox) avec
    /// xinput1_4.dll : quand une manette Xbox sans fil s'éteint faute de batterie, son nœud HID BLE ou son
    /// dongle USB peut rester ouvert dans ReadFile alors que XInput sait déjà qu'elle est déconnectée.
    /// Tant que HidHide masque les manettes (`hidHideActive`), xinput1_4.dll peut ne plus voir la manette
    /// physique via GameInputSvc : on ne la coupe alors que si son nœud PnP disparaît réellement.
    /// </summary>
    internal bool SyncExternalXInput(bool anyExternalXInputActive, bool hidHideActive = false)
    {
        bool changed = false;
        long now = Environment.TickCount64;
        List<SafeFileHandle>? toCancel = null;
        lock (_lock)
        {
            foreach (var (path, d) in _devices)
            {
                if (d.Kind != PadKind.XInput || IsBuiltin(d.Vendor, d.Product)) continue;
                bool pnpAlive = d.Instance == null || DeviceTree.IsActiveAndConnected(d.Instance);
                if (!pnpAlive)
                {
                    if (Connected[d.Slot])
                    {
                        Connected[d.Slot] = false;
                        States[d.Slot] = default;
                        changed = true;
                        Log.Write($"Manette HID {d.Slot} : manette XInput externe déconnectée (PnP), libération");
                    }
                    if (_open.TryGetValue(path, out var o))
                    {
                        toCancel ??= new();
                        toCancel.Add(o.Handle);
                        changed = true;
                    }
                    continue;
                }
                if (!hidHideActive && !anyExternalXInputActive)
                {
                    // Adaptateur sans fil 2,4 GHz dont le récepteur USB reste branché après extinction de la manette :
                    // HidHide est coupé et XInput confirme qu'aucune manette externe n'est allumée.
                    bool longSilence = _lastReportAt[d.Slot] == 0 || now - _lastReportAt[d.Slot] > 8000;
                    if (Connected[d.Slot] && longSilence)
                    {
                        Connected[d.Slot] = false;
                        States[d.Slot] = default;
                        changed = true;
                        Log.Write($"Manette HID {d.Slot} : manette XInput sans fil éteinte, mise en veille");
                    }
                }
                else if (!Connected[d.Slot])
                {
                    States[d.Slot] = default;
                    Connected[d.Slot] = true;
                    changed = true;
                }
            }
        }
        if (toCancel != null)
            foreach (var h in toCancel) { try { CancelIoEx(h, IntPtr.Zero); h.Dispose(); } catch { } }
        return changed;
    }

    /// <summary>État de la batterie d'une manette HID connectée (PlayStation, Nintendo), si elle le remonte.</summary>
    internal (PadKind Kind, bool Builtin, bool Bluetooth, bool HasBattery, byte Battery, bool Charging)? BatteryInfo(int slot)
    {
        lock (_lock)
        {
            if (slot < 0 || slot >= Max || !Connected[slot]) return null;
            var dev = _devices.Values.FirstOrDefault(d => d.Slot == slot);
            var s = States[slot];
            return (dev?.Kind ?? _kind[slot], dev != null && IsBuiltin(dev.Vendor, dev.Product), dev?.Bluetooth ?? false, s.HasBattery, s.Battery, s.Charging);
        }
    }

    // Lecture par Raw Input : décodage identique à celui de ReadLoop, à partir du rapport reçu par le système
    private sealed record Dev(int Slot, IntPtr Pre, Dictionary<(byte, ushort), ValueRange> Ranges, PadKind Kind, bool Bluetooth, int Length,
        string? Instance = null, ushort Vendor = 0, ushort Product = 0, int OutputLength = 0);

    /// <summary>Manette ouverte : emplacement, périphérique (chemin d'instance), type, manette de la console.</summary>
    internal readonly record struct PadDevice(int Slot, string Instance, PadKind Kind, bool Builtin, bool Bluetooth);

    /// <summary>Manettes intégrées connues (jamais une manette qu'on branche) : ROG Ally, ROG Ally X, ROG Xbox Ally.</summary>
    internal static bool IsBuiltin(ushort vendor, ushort product) => vendor == 0x0b05 && product is 0x1abe or 0x1b4c or 0x1b6e;

    /// <summary>Manettes physiques actives (la manette Xbox virtuelle n'est jamais ouverte, voir TryOpen).</summary>
    internal List<PadDevice> Devices()
    {
        lock (_lock)
            return _devices.Values.Where(d => d.Instance != null && Connected[d.Slot])
                .Select(d => new PadDevice(d.Slot, d.Instance!, d.Kind, IsBuiltin(d.Vendor, d.Product), d.Bluetooth)).ToList();
    }

    /// <summary>
    /// Toutes les interfaces HID physiques actuellement ouvertes, même avant leur premier rapport ReadFile.
    /// Indispensable pour HidHide (ne jamais oublier de masquer une manette externe au repos) et pour
    /// distinguer une vraie manette Xbox 360 / 2,4 GHz (045E:028E) de notre manette virtuelle ViGEmBus.
    /// </summary>
    internal List<PadDevice> AllOpenDevices()
    {
        lock (_lock)
            return _devices.Values.Where(d => d.Instance != null)
                .Select(d => new PadDevice(d.Slot, d.Instance!, d.Kind, IsBuiltin(d.Vendor, d.Product), d.Bluetooth)).ToList();
    }

    /// <summary>
    /// Vibration d'une manette PlayStation (moteurs gauche : grave, droit : aigu, 0 à 255), formats des
    /// pilotes HID de SDL2 (SDL_hidapi_ps4.c, SDL_hidapi_ps5.c). Nintendo : non (format propre à chaque
    /// modèle). Rend faux si la manette ne l'accepte pas.
    /// </summary>
    public bool Rumble(int slot, byte left, byte right)
    {
        string? path; Dev? d;
        lock (_lock)
        {
            path = _devices.FirstOrDefault(kv => kv.Value.Slot == slot).Key;
            d = path != null ? _devices[path] : null;
        }
        if (path == null || d == null || !DualShockReports.IsSony(d.Kind)) return false;
        byte[] report = DualShockReports.RumbleReport(d.Kind, d.Bluetooth, left, right);
        if (d.OutputLength > report.Length) Array.Resize(ref report, d.OutputLength);
        try
        {
            using var h = CreateFile(path, 0x40000000 /* GENERIC_WRITE */, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
            if (h.IsInvalid) return false;
            return WriteFile(h, report, report.Length, out _, IntPtr.Zero) || HidD_SetOutputReport(h, report, report.Length);
        }
        catch { return false; }
    }
    private readonly Dictionary<string, Dev> _devices = new(StringComparer.OrdinalIgnoreCase);
    private readonly long[] _rawReports = new long[Max];
    // Tampons réutilisés (sous verrou) : Raw Input apporte des centaines de rapports par seconde
    private readonly ushort[] _rawUsages = new ushort[32];
    private byte[] _rawPadded = new byte[16];
    private long _lastRawWakeAt = -10000;

    /// <summary>
    /// Normalise un rapport brut issu de Raw Input pour le décodage (DualShock/Switch acceptent les rapports courts
    /// ex. DualSense BT 0x01 de 10 octets dans une collection de 78 octets ; XInput HID complète l'ID de rapport ou la taille).
    /// </summary>
    internal static bool PrepareRawReport(PadKind kind, int expectedLen, Dictionary<(byte, ushort), ValueRange> ranges, byte[] data, ref byte[] scratch, out byte[] report, out int reportLen)
    {
        report = data;
        reportLen = data.Length;
        if (data.Length < 2 || expectedLen < 2) return false;
        if (kind != PadKind.XInput) return true;
        if (data.Length == expectedLen) return true;
        bool hasNonZeroId = false, matchesId = false;
        byte first = data[0];
        foreach (var (rid, _) in ranges.Keys)
        {
            if (rid != 0) hasNonZeroId = true;
            if (rid == first) matchesId = true;
        }
        if (data.Length + 1 == expectedLen && !hasNonZeroId)
        {
            if (scratch.Length != expectedLen) scratch = new byte[expectedLen];
            else Array.Clear(scratch, 0, expectedLen);
            Buffer.BlockCopy(data, 0, scratch, 1, data.Length);
            report = scratch;
            reportLen = expectedLen;
            return true;
        }
        if (data.Length < expectedLen && matchesId)
        {
            if (scratch.Length != expectedLen) scratch = new byte[expectedLen];
            else Array.Clear(scratch, 0, expectedLen);
            Buffer.BlockCopy(data, 0, scratch, 0, data.Length);
            report = scratch;
            reportLen = expectedLen;
            return true;
        }
        return false;
    }

    /// <summary>Rapport reçu par Raw Input pour une manette déjà ouverte (chemin du périphérique, rapport brut).</summary>
    internal void Feed(string path, byte[] data)
    {
        bool wakeScan = false;
        lock (_lock)
        {
            if (!_open.ContainsKey(path) || !_devices.TryGetValue(path, out var d))
            {
                long t = Environment.TickCount64;
                if (!_ignored.Contains(path) && t - _lastRawWakeAt >= 1500)
                {
                    _lastRawWakeAt = t;
                    wakeScan = true;
                }
                if (wakeScan) _wake.Set();
                return;
            }
            if (!PrepareRawReport(d.Kind, d.Length, d.Ranges, data, ref _rawPadded, out byte[] report, out int reportLen))
                return;
            XState s = States[d.Slot];
            if (d.Kind != PadKind.XInput)
            {
                if (!DualShockReports.TryRead(d.Kind, d.Bluetooth, report.AsSpan(0, reportLen), out s)) return;
            }
            else
            {
                var usages = _rawUsages;
                int count = usages.Length;
                if (HidP_GetUsages(0, 9, 0, usages, ref count, d.Pre, report, d.Length) == HIDP_STATUS_SUCCESS)
                {
                    s.Buttons &= 15;
                    for (int k = 0; k < count; k++) s.Buttons |= Button(usages[k]);
                }
                s = ApplyValues(s, report[0], d.Ranges, d.Pre, report, d.Length);
            }
            States[d.Slot] = s; Connected[d.Slot] = true;
            _rawReports[d.Slot]++;
            _lastReportAt[d.Slot] = Environment.TickCount64;
            int copyLen = Math.Min(reportLen, 24);
            Buffer.BlockCopy(report, 0, _last[d.Slot], 0, copyLen);
            _lastLen[d.Slot] = copyLen;
        }
    }

    // Diagnostic : ce que la manette envoie vraiment (tampons préalloués : zéro allocation par paquet)
    private readonly long[] _reports = new long[Max];
    private readonly long[] _lastReportAt = new long[Max];
    private readonly byte[][] _last = { new byte[24], new byte[24], new byte[24], new byte[24] };
    private readonly int[] _lastLen = new int[Max];
    public string Describe(int slot)
    {
        lock (_lock)
        {
            var s = States[slot];
            string hex = _lastLen[slot] == 0 ? "aucun" : BitConverter.ToString(_last[slot], 0, _lastLen[slot]);
            return $"rapports={_reports[slot]} raw={_rawReports[slot]} dernier={hex} décodé=LX{s.LX} LY{s.LY} RX{s.RX} RY{s.RY} boutons=0x{s.Buttons:X}";
        }
    }

    private readonly CancellationTokenSource _stop = new();
    private readonly AutoResetEvent _wake = new(false);
    private readonly object _lock = new();
    private readonly Dictionary<string, (int Slot, SafeFileHandle Handle)> _open = new(StringComparer.OrdinalIgnoreCase);
    private readonly HashSet<string> _ignored = new(StringComparer.OrdinalIgnoreCase);

    public void Start()
    {
        var t = new Thread(() =>
        {
            var handles = new WaitHandle[] { _stop.Token.WaitHandle, _wake };
            long lastFullScan = 0, fastScanUntil = 0;
            while (!_stop.IsCancellationRequested)
            {
                long now = Environment.TickCount64;
                bool any, sonyBt;
                lock (_lock)
                {
                    any = _open.Count > 0;
                    sonyBt = _devices.Values.Any(d => d.Bluetooth && DualShockReports.IsSony(d.Kind) && Connected[d.Slot]);
                }
                bool burst = now < fastScanUntil;
                int fullInterval = burst ? 1200 : !any ? 2500 : 15000;
                // Scan complet SetupAPI au démarrage, en rafale rapide après WM_DEVICECHANGE (6 s pour laisser
                // finir l'initialisation GATT des manettes Bluetooth), toutes les 2,5 s sans manette,
                // ou toutes les 15 s en régime établi. Le timeout Bluetooth Sony (4 s) est vérifié sans SetupAPI.
                if (lastFullScan == 0 || now - lastFullScan >= fullInterval)
                {
                    try { Scan(); } catch (Exception ex) { Log.Write("Manettes HID : " + ex.Message); }
                    lastFullScan = Environment.TickCount64;
                    lock (_lock)
                    {
                        any = _open.Count > 0;
                        sonyBt = _devices.Values.Any(d => d.Bluetooth && DualShockReports.IsSony(d.Kind) && Connected[d.Slot]);
                    }
                }
                else if (sonyBt)
                {
                    CheckStaleBluetooth(now);
                }
                int waitMs = burst ? 1200 : !any ? 2500 : sonyBt ? 2000 : 15000;
                int signaled = WaitHandle.WaitAny(handles, waitMs);
                if (signaled == 1)
                {
                    lastFullScan = 0; // réveil WM_DEVICECHANGE / Reconnect : scan immédiat + rafale de 6 s
                    fastScanUntil = Environment.TickCount64 + 6000;
                }
            }
        }) { IsBackground = true, Name = "Manettes HID (recherche)" };
        t.Start();
    }

    private void CheckStaleBluetooth(long now)
    {
        lock (_lock)
        {
            foreach (var (openPath, entry) in _open)
            {
                if (_devices.TryGetValue(openPath, out var dev) && Connected[entry.Slot] &&
                    ShouldSilenceStaleBluetooth(dev.Kind, dev.Bluetooth, _lastReportAt[entry.Slot], now))
                {
                    Connected[entry.Slot] = false;
                    States[entry.Slot] = default;
                    Log.Write($"Manette HID {entry.Slot} : plus aucun signal Bluetooth (manette éteinte ou hors de portée)");
                }
            }
        }
    }

    /// <summary>Réveille immédiatement la recherche de manettes HID sans fermer celles déjà ouvertes (WM_DEVICECHANGE).</summary>
    public void WakeScan() => _wake.Set();

    /// <summary>Déconnexion puis reconnexion de toutes les manettes (retour de KanePlay).</summary>
    public void Reconnect()
    {
        lock (_lock)
        {
            // Lectures en cours interrompues, puis manettes fermées
            foreach (var (_, h) in _open.Values) { try { CancelIoEx(h, IntPtr.Zero); h.Dispose(); } catch (IOException) { } }
            _open.Clear();
            _devices.Clear();
            _ignored.Clear();
            for (int i = 0; i < Max; i++) { Connected[i] = false; States[i] = default; _lastReportAt[i] = 0; }
        }
        Log.Write("Manettes HID : déconnexion et reconnexion");
        try { Scan(); } catch (Exception ex) { Log.Write("Manettes HID : " + ex.Message); }
        _wake.Set();
    }

    private void Scan()
    {
        HidD_GetHidGuid(out Guid hidGuid);
        IntPtr set = SetupDiGetClassDevs(ref hidGuid, IntPtr.Zero, IntPtr.Zero, 0x12 /* DIGCF_PRESENT | DIGCF_DEVICEINTERFACE */);
        if (set == new IntPtr(-1)) return;
        var present = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var candidates = new List<string>();
        try
        {
            var iface = new SP_DEVICE_INTERFACE_DATA { cbSize = Marshal.SizeOf<SP_DEVICE_INTERFACE_DATA>() };
            for (uint i = 0; SetupDiEnumDeviceInterfaces(set, IntPtr.Zero, ref hidGuid, i, ref iface); i++)
            {
                string? path = InterfacePath(set, ref iface);
                // Dispositions connues : XInput et DualShock 4 ; jamais clavier ou souris HID.
                if (path == null || (!path.Contains("&ig_", StringComparison.OrdinalIgnoreCase) && !DualShockReports.Candidate(path))) continue;
                present.Add(path);
                candidates.Add(path);
            }
        }
        finally { SetupDiDestroyDeviceInfoList(set); }

        // Purge les manettes disparues ou éteintes (ex. Bluetooth batterie vide dont ReadFile resterait bloqué)
        long now = Environment.TickCount64;
        List<(string Path, int Slot, SafeFileHandle Handle)>? dead = null;
        lock (_lock)
        {
            if (_ignored.Count > 0) _ignored.RemoveWhere(p => !present.Contains(p));
            foreach (var (openPath, entry) in _open)
            {
                _devices.TryGetValue(openPath, out var dev);
                bool pnpGone = !present.Contains(openPath) || (dev?.Instance != null && !DeviceTree.IsActiveAndConnected(dev.Instance));
                if (pnpGone)
                {
                    dead ??= new();
                    dead.Add((openPath, entry.Slot, entry.Handle));
                    continue;
                }
                if (dev != null && Connected[entry.Slot] && ShouldSilenceStaleBluetooth(dev.Kind, dev.Bluetooth, _lastReportAt[entry.Slot], now))
                {
                    Connected[entry.Slot] = false;
                    States[entry.Slot] = default;
                    Log.Write($"Manette HID {entry.Slot} : plus aucun signal Bluetooth (manette éteinte ou hors de portée)");
                }
            }
        }
        if (dead != null)
        {
            foreach (var (_, slot, handle) in dead)
            {
                Log.Write($"Manette HID {slot} retirée ou éteinte : libération immédiate");
                try { CancelIoEx(handle, IntPtr.Zero); handle.Dispose(); } catch { }
            }
        }

        foreach (string path in candidates)
        {
            lock (_lock) { if (_open.ContainsKey(path) || _ignored.Contains(path)) continue; }
            TryOpen(path);
        }
    }

    private void TryOpen(string path)
    {
        // Manette virtuelle de ViGEmBus (celle de KaneMode, de Sunshine…) : ignorée, elle recopie une vraie manette
        string? instance = DeviceTree.InstanceFromInterface(path);
        if (instance != null && DeviceTree.IsVirtual(instance)) { lock (_lock) _ignored.Add(path); return; }
        if (instance != null && !DeviceTree.IsActiveAndConnected(instance)) return;
        var handle = CreateFile(path, 0x80000000 /* GENERIC_READ */, 3 /* FILE_SHARE_READ | FILE_SHARE_WRITE */, IntPtr.Zero, 3 /* OPEN_EXISTING */, 0, IntPtr.Zero);
        if (handle.IsInvalid) { handle.Dispose(); return; }
        var attrs = new HIDD_ATTRIBUTES { Size = Marshal.SizeOf<HIDD_ATTRIBUTES>() };
        var kind = HidD_GetAttributes(handle, ref attrs) ? DualShockReports.Kind(attrs.VendorID, attrs.ProductID) : PadKind.XInput;
        bool bluetooth = path.Contains("{00001124-", StringComparison.OrdinalIgnoreCase) || path.Contains("{00001812-", StringComparison.OrdinalIgnoreCase) || path.Contains("bthle", StringComparison.OrdinalIgnoreCase);
        if (kind == PadKind.XInput && !path.Contains("&ig_", StringComparison.OrdinalIgnoreCase)) { handle.Dispose(); return; }
        if (!HidD_GetPreparsedData(handle, out IntPtr pre)) { handle.Dispose(); return; }
        HIDP_CAPS caps;
        if (HidP_GetCaps(pre, out caps) != HIDP_STATUS_SUCCESS || caps.UsagePage != 1 || (caps.Usage != 4 && caps.Usage != 5) || caps.InputReportByteLength < 2)
        {
            HidD_FreePreparsedData(pre); handle.Dispose(); return;
        }
        bool isBuiltin = IsBuiltin(attrs.VendorID, attrs.ProductID);
        int slot;
        lock (_lock)
        {
            slot = Enumerable.Range(0, Max).FirstOrDefault(s => !_open.Values.Any(o => o.Slot == s), -1);
            if (slot < 0) { HidD_FreePreparsedData(pre); handle.Dispose(); return; }
            _open[path] = (slot, handle);
            _kind[slot] = kind;
            Volatile.Write(ref _builtinSlot[slot], isBuiltin);
            _lastReportAt[slot] = 0;
            // Le nœud PnP vient d'être vérifié actif et connecté (IsActiveAndConnected) : marquer tout de suite
            // la manette présente (intégrée comme externe) évite d'exiger un appui avant de la compter ou de la relayer.
            States[slot] = default;
            Connected[slot] = true;
        }
        var ranges = ValueRanges(pre, caps);
        lock (_lock) _devices[path] = new Dev(slot, pre, ranges, kind, bluetooth, caps.InputReportByteLength, instance, attrs.VendorID, attrs.ProductID, caps.OutputReportByteLength);
        try { DevicesChanged?.Invoke(); } catch { }
        Log.Write($"Manette HID {slot} ouverte : {kind}{(bluetooth ? ", Bluetooth" : "")} ({path.Split('#').ElementAtOrDefault(1) ?? path})");
        // Description du périphérique : permet de vérifier le décodage des axes d'une console donnée
        Log.Write($"Manette HID {slot} : rapport de {caps.InputReportByteLength} octets, valeurs : " +
            string.Join(", ", ranges.Select(kv => $"id{kv.Key.Item1}/0x{kv.Key.Item2:X2}={kv.Value.Min}..{kv.Value.Max} ({kv.Value.Bits} bits)")));
        var t = new Thread(() => ReadLoop(path, slot, handle, pre, caps.InputReportByteLength, ranges, kind, bluetooth)) { IsBackground = true, Name = "Manette HID " + slot, Priority = ThreadPriority.AboveNormal };
        t.Start();
    }

    private void ReadLoop(string path, int slot, SafeFileHandle handle, IntPtr pre, int length, Dictionary<(byte, ushort), ValueRange> ranges, PadKind kind, bool bluetooth)
    {
        var report = new byte[length];
        var usages = new ushort[32];
        try
        {
            using var stream = new FileStream(handle, FileAccess.Read, 0, isAsync: false);
            while (!_stop.IsCancellationRequested)
            {
                int n = stream.Read(report, 0, length);
                if (n <= 0) break;
                int copyLen = Math.Min(n, 24);
                lock (_lock)
                {
                    _reports[slot]++;
                    _lastReportAt[slot] = Environment.TickCount64;
                    Buffer.BlockCopy(report, 0, _last[slot], 0, copyLen);
                    _lastLen[slot] = copyLen;
                }
                if (_reports[slot] <= 2) Log.Write($"Manette HID {slot} : premier rapport reçu ({BitConverter.ToString(report, 0, copyLen)})");
                Snapshot(slot, out var s);
                if (kind != PadKind.XInput)
                {
                    if (!DualShockReports.TryRead(kind, bluetooth, report.AsSpan(0, n), out s)) continue;
                }
                else
                {
                    int count = usages.Length;
                    if (HidP_GetUsages(0 /* HidP_Input */, 9 /* boutons */, 0, usages, ref count, pre, report, length) == HIDP_STATUS_SUCCESS)
                    {
                        s.Buttons &= 15;
                        for (int k = 0; k < count; k++) s.Buttons |= Button(usages[k]);
                    }
                    s = ApplyValues(s, report[0], ranges, pre, report, length);
                }
                lock (_lock)
                {
                    if (!_open.TryGetValue(path, out var current) || current.Handle != handle) break;
                    States[slot] = s; Connected[slot] = true;
                }
            }
        }
        catch (Exception ex) when (ex is IOException or ObjectDisposedException or UnauthorizedAccessException or OperationCanceledException) { }
        // Un rapport inattendu d'une manette ne doit jamais arrêter KaneMode : la manette est simplement
        // refermée (elle est rouverte par la prochaine recherche) et l'erreur est notée dans le journal
        catch (Exception ex) { Log.Write("Manette HID " + slot + " : lecture abandonnée (" + ex.GetType().Name + " : " + ex.Message + ")"); }
        finally
        {
            lock (_lock)
            {
                // Après Reconnect, la même manette a pu être rouverte : on ne touche qu'à la sienne
                if (_open.TryGetValue(path, out var o) && o.Handle == handle) { _open.Remove(path); _devices.Remove(path); }
                // Les données de description ne sont libérées qu'ici, sous verrou : Raw Input les utilise aussi
                HidD_FreePreparsedData(pre);
                try { handle.Dispose(); } catch (IOException) { }
                if (!_open.Values.Any(x => x.Slot == slot)) { Connected[slot] = false; States[slot] = default; _lastReportAt[slot] = 0; _lastLen[slot] = 0; Volatile.Write(ref _builtinSlot[slot], false); }
            }
            if (!_stop.IsCancellationRequested) Log.Write($"Manette HID {slot} fermée");
        }
    }

    // Boutons HID des manettes XInput : A, B, X, Y, LB, RB, View, Menu, L3, R3, Guide → bits XInput
    private static readonly ushort[] ButtonBits = { 0x1000, 0x2000, 0x4000, 0x8000, 0x100, 0x200, 0x20, 0x10, 0x40, 0x80, 0x400 };
    private static ushort Button(ushort usage) => usage >= 1 && usage <= ButtonBits.Length ? ButtonBits[usage - 1] : (ushort)0;

    /// <summary>Version sans allocation pour les chemins chauds (Feed / ReadLoop) : lit directement via HidP_GetUsageValue.</summary>
    private static XState ApplyValues(XState state, byte reportId, Dictionary<(byte, ushort), ValueRange> ranges, IntPtr pre, byte[] report, int length)
    {
        if (ranges.TryGetValue((reportId, 0x30), out var rLx) && HidP_GetUsageValue(0, 1, rLx.Link, 0x30, out uint vLx, pre, report, length) == HIDP_STATUS_SUCCESS)
            state.LX = NormalizeAxis(vLx, rLx, false);
        if (ranges.TryGetValue((reportId, 0x31), out var rLy) && HidP_GetUsageValue(0, 1, rLy.Link, 0x31, out uint vLy, pre, report, length) == HIDP_STATUS_SUCCESS)
            state.LY = NormalizeAxis(vLy, rLy, true);
        if (ranges.TryGetValue((reportId, 0x33), out var rRx) && HidP_GetUsageValue(0, 1, rRx.Link, 0x33, out uint vRx, pre, report, length) == HIDP_STATUS_SUCCESS)
            state.RX = NormalizeAxis(vRx, rRx, false);
        if (ranges.TryGetValue((reportId, 0x34), out var rRy) && HidP_GetUsageValue(0, 1, rRy.Link, 0x34, out uint vRy, pre, report, length) == HIDP_STATUS_SUCCESS)
            state.RY = NormalizeAxis(vRy, rRy, true);
        if (ranges.TryGetValue((reportId, 0x32), out var z) && HidP_GetUsageValue(0, 1, z.Link, 0x32, out uint rawZ, pre, report, length) == HIDP_STATUS_SUCCESS)
        {
            short v = NormalizeAxis(rawZ, z, false);
            state.LT = (byte)(v > 0 ? Math.Min(255, v / 128) : 0);
            state.RT = (byte)(v < 0 ? Math.Min(255, -v / 128) : 0);
        }
        if (ranges.TryGetValue((reportId, 0x39), out var hat))
        {
            if (HidP_GetUsageValue(0, 1, hat.Link, 0x39, out uint rawHat, pre, report, length) == HIDP_STATUS_SUCCESS)
            {
                long d = rawHat - hat.Min;
                ushort bits = (ushort)(d < 0 || d > 7 || rawHat > hat.Max ? 0 : d switch { 0 => 1, 1 => 9, 2 => 8, 3 => 10, 4 => 2, 5 => 6, 6 => 4, _ => 5 });
                state.Buttons = (ushort)((state.Buttons & ~15) | bits);
            }
            else state.Buttons &= unchecked((ushort)~15);
        }
        return state;
    }

    /// <summary>Axe en valeur XInput (−32767 à 32767, haut positif pour Y).</summary>
    internal static XState ApplyValues(XState state, byte report, Dictionary<(byte, ushort), ValueRange> ranges, Func<ushort, ushort, uint?> read)
    {
        short Axis(ushort usage, bool invert, short previous)
        {
            if (!ranges.TryGetValue((report, usage), out var range)) return previous;
            var raw = read(range.Link, usage);
            return raw.HasValue ? NormalizeAxis(raw.Value, range, invert) : previous;
        }
        state.LX = Axis(0x30, false, state.LX); state.LY = Axis(0x31, true, state.LY);
        state.RX = Axis(0x33, false, state.RX); state.RY = Axis(0x34, true, state.RY);
        if (ranges.TryGetValue((report, 0x32), out var z) && read(z.Link, 0x32) is uint rawZ)
        {
            short v = NormalizeAxis(rawZ, z, false);
            state.LT = (byte)(v > 0 ? Math.Min(255, v / 128) : 0);
            state.RT = (byte)(v < 0 ? Math.Min(255, -v / 128) : 0);
        }
        if (ranges.TryGetValue((report, 0x39), out var hat))
        {
            if (read(hat.Link, 0x39) is uint rawHat)
            {
                long d = rawHat - hat.Min;
                ushort bits = (ushort)(d < 0 || d > 7 || rawHat > hat.Max ? 0 : d switch { 0 => 1, 1 => 9, 2 => 8, 3 => 10, 4 => 2, 5 => 6, 6 => 4, _ => 5 });
                state.Buttons = (ushort)((state.Buttons & ~15) | bits);
            }
            else state.Buttons &= unchecked((ushort)~15);
        }
        return state;
    }

    internal readonly record struct ValueRange(long Min, long Max, ushort Bits, ushort Link);
    internal static short NormalizeAxis(uint raw, ValueRange range, bool invert)
    {
        if (range.Max <= range.Min || range.Bits is 0 or > 32) return 0;
        long value = raw & ((1L << range.Bits) - 1);
        if (range.Min < 0) { long sign = 1L << (range.Bits - 1); value = (value ^ sign) - sign; }
        if (value < range.Min || value > range.Max) return 0;
        double v = (double)(value - range.Min) / (range.Max - range.Min) * 2 - 1;
        if (invert) v = -v; // HID : Y vers le bas ; XInput : Y vers le haut
        return (short)Math.Round(Math.Clamp(v, -1, 1) * 32767);
    }

    /// <summary>Bornes de chaque valeur (axes, chapeau) de la manette.</summary>
    private static Dictionary<(byte, ushort), ValueRange> ValueRanges(IntPtr pre, HIDP_CAPS caps)
    {
        ushort n = caps.NumberInputValueCaps;
        if (n == 0) return new();
        var list = new HIDP_VALUE_CAPS[n];
        if (HidP_GetValueCaps(0, list, ref n, pre) != HIDP_STATUS_SUCCESS) return new();
        return ExpandRanges(list.Take(n));
    }

    // Une capacité HID peut décrire plusieurs axes : conserver toute la plage, le rapport
    // et la collection. HidP_GetUsageValue renvoie une valeur brute non signée.
    internal static Dictionary<(byte, ushort), ValueRange> ExpandRanges(IEnumerable<HIDP_VALUE_CAPS> list)
    {
        var map = new Dictionary<(byte, ushort), ValueRange>();
        foreach (var c in list)
        {
            if (c.UsagePage != 1 || c.BitSize is 0 or > 32) continue;
            long min = c.LogicalMin, max = c.LogicalMax;
            // Valeur non signée sur 16 bits décrite comme signée : 0 à 65535
            if (min >= 0 && max < min) max = (1L << c.BitSize) - 1;
            int end = c.IsRange != 0 ? c.UsageMax : c.UsageMin;
            for (int usage = Math.Max(0x30, (int)c.UsageMin); usage <= Math.Min(0x39, end); usage++)
                map[(c.ReportID, (ushort)usage)] = new(min, max, c.BitSize, c.LinkCollection);
        }
        return map;
    }

    public void Dispose()
    {
        _stop.Cancel();
        _wake.Set();
        lock (_lock) { foreach (var (_, h) in _open.Values) { try { h.Dispose(); } catch (IOException) { } } _open.Clear(); }
    }

    private static string? InterfacePath(IntPtr set, ref SP_DEVICE_INTERFACE_DATA iface)
    {
        SetupDiGetDeviceInterfaceDetail(set, ref iface, IntPtr.Zero, 0, out int size, IntPtr.Zero);
        if (size <= 0) return null;
        IntPtr detail = Marshal.AllocHGlobal(size);
        try
        {
            Marshal.WriteInt32(detail, IntPtr.Size == 8 ? 8 : 6);
            if (!SetupDiGetDeviceInterfaceDetail(set, ref iface, detail, size, out _, IntPtr.Zero)) return null;
            return Marshal.PtrToStringUni(detail + 4);
        }
        finally { Marshal.FreeHGlobal(detail); }
    }

    // ---------- HID et SetupAPI ----------
    [StructLayout(LayoutKind.Sequential)]
    private struct HIDD_ATTRIBUTES { public int Size; public ushort VendorID, ProductID, VersionNumber; }
    [DllImport("hid.dll")] private static extern bool HidD_GetAttributes(SafeFileHandle device, ref HIDD_ATTRIBUTES attributes);
    private const int HIDP_STATUS_SUCCESS = 0x00110000;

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

    // HIDP_VALUE_CAPS (72 octets) ; pour une valeur simple, Usage est à la place de UsageMin
    [StructLayout(LayoutKind.Sequential)]
    internal struct HIDP_VALUE_CAPS
    {
        public ushort UsagePage; public byte ReportID; public byte IsAlias;
        public ushort BitField, LinkCollection, LinkUsage, LinkUsagePage;
        public byte IsRange, IsStringRange, IsDesignatorRange, IsAbsolute, HasNull, Reserved;
        public ushort BitSize, ReportCount;
        public ushort R1, R2, R3, R4, R5;
        public uint UnitsExp, Units;
        public int LogicalMin, LogicalMax, PhysicalMin, PhysicalMax;
        public ushort UsageMin, UsageMax, StringMin, StringMax, DesignatorMin, DesignatorMax, DataIndexMin, DataIndexMax;
    }

    [DllImport("hid.dll")] private static extern void HidD_GetHidGuid(out Guid guid);
    [DllImport("hid.dll")] private static extern bool HidD_GetPreparsedData(SafeFileHandle device, out IntPtr data);
    [DllImport("hid.dll")] private static extern bool HidD_FreePreparsedData(IntPtr data);
    [DllImport("hid.dll")] private static extern int HidP_GetCaps(IntPtr data, out HIDP_CAPS caps);
    [DllImport("hid.dll")] private static extern int HidP_GetValueCaps(int type, [Out] HIDP_VALUE_CAPS[] caps, ref ushort length, IntPtr data);
    [DllImport("hid.dll")] private static extern int HidP_GetUsages(int type, ushort page, ushort link, [Out] ushort[] list, ref int length, IntPtr data, byte[] report, int reportLength);
    [DllImport("hid.dll")] private static extern int HidP_GetUsageValue(int type, ushort page, ushort link, ushort usage, out uint value, IntPtr data, byte[] report, int reportLength);

    [DllImport("setupapi.dll", SetLastError = true)]
    private static extern IntPtr SetupDiGetClassDevs(ref Guid classGuid, IntPtr enumerator, IntPtr parent, int flags);
    [DllImport("setupapi.dll", SetLastError = true)]
    private static extern bool SetupDiEnumDeviceInterfaces(IntPtr set, IntPtr deviceInfo, ref Guid classGuid, uint index, ref SP_DEVICE_INTERFACE_DATA data);
    [DllImport("setupapi.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool SetupDiGetDeviceInterfaceDetail(IntPtr set, ref SP_DEVICE_INTERFACE_DATA data, IntPtr detail, int size, out int required, IntPtr deviceInfo);
    [DllImport("setupapi.dll")]
    private static extern bool SetupDiDestroyDeviceInfoList(IntPtr set);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool WriteFile(SafeFileHandle handle, byte[] buffer, int length, out int written, IntPtr overlapped);
    [DllImport("hid.dll")] private static extern bool HidD_SetOutputReport(SafeFileHandle device, byte[] report, int length);
    [DllImport("kernel32.dll")]
    private static extern bool CancelIoEx(SafeFileHandle handle, IntPtr overlapped);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
}
