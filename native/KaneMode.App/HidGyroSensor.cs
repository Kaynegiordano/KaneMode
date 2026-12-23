using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace KaneMode;

/// <summary>
/// Lecture directe du gyroscope intégré des consoles portables Windows (ASUS ROG Ally / Ally X BMI323,
/// Legion Go, etc.) via la classe standard Windows HID Sensor (UsagePage 0x20, Usage 0x76 Gyrometer 3D).
/// Aucun pilote noyau tiers (pas de WinRing0) ; le capteur n'est ouvert qu'à la demande lorsqu'un jeu
/// actif utilise le gyro-souris, pour ne consommer ni batterie ni CPU le reste du temps.
/// </summary>
internal sealed class HidGyroSensor : IDisposable
{
    private const ushort PAGE_SENSOR = 0x20;
    private const ushort USAGE_GYRO_3D = 0x76;
    private const ushort USAGE_ANGULAR_X = 0x0457;
    private const ushort USAGE_ANGULAR_Y = 0x0458;
    private const ushort USAGE_ANGULAR_Z = 0x0459;
    private const int HIDP_STATUS_SUCCESS = 0x00110000;

    private readonly object _lock = new();
    private readonly AutoResetEvent _deviceWake = new(false);
    private CancellationTokenSource? _cts;
    private Thread? _thread;
    private bool _enabled;
    private bool _available;
    private bool _notFoundCached;
    private float _yaw, _pitch;
    private long _lastSampleAt;

    public bool Available { get { lock (_lock) return _available; } }

    /// <summary>Invalide le cache négatif lorsqu'un périphérique HID est branché ou réveillé (WM_DEVICECHANGE).</summary>
    public void NotifyDeviceChange()
    {
        _notFoundCached = false;
        _deviceWake.Set();
    }

    /// <summary>Active ou coupe la lecture du capteur intégré (uniquement pendant un jeu avec gyro actif).</summary>
    public void SetEnabled(bool enabled)
    {
        lock (_lock)
        {
            if (_enabled == enabled) return;
            _enabled = enabled;
            if (!enabled)
            {
                StopLocked();
                return;
            }
            _cts = new CancellationTokenSource();
            var token = _cts.Token;
            _thread = new Thread(() => RunLoop(token)) { IsBackground = true, Name = "Gyroscope HID intégré" };
            _thread.Start();
        }
    }

    public bool TryRead(out float yawDegPerSec, out float pitchDegPerSec)
    {
        lock (_lock)
        {
            if (!_available || Environment.TickCount64 - _lastSampleAt > 500)
            {
                yawDegPerSec = 0; pitchDegPerSec = 0;
                return false;
            }
            yawDegPerSec = _yaw;
            pitchDegPerSec = _pitch;
            return true;
        }
    }

    private void StopLocked()
    {
        try { _cts?.Cancel(); } catch { }
        _cts?.Dispose();
        _cts = null;
        _thread = null;
        _yaw = _pitch = 0;
    }

    private void RunLoop(CancellationToken token)
    {
        var handles = new WaitHandle[] { token.WaitHandle, _deviceWake };
        while (!token.IsCancellationRequested)
        {
            if (_notFoundCached)
            {
                // Aucun gyroscope HID détecté : on dort sans scanner SetupAPI jusqu'à un événement PnP (WM_DEVICECHANGE)
                if (WaitHandle.WaitAny(handles) == 0) break;
                continue;
            }
            if (!ReadOnce(token, out bool found))
            {
                lock (_lock) _available = false;
                if (!found)
                {
                    _notFoundCached = true;
                    continue;
                }
                if (WaitHandle.WaitAny(handles, 3000) == 0) break;
            }
        }
    }

    private bool ReadOnce(CancellationToken token, out bool found)
    {
        string? path = FindGyroPath();
        found = path != null;
        if (path == null) return false;
        using var handle = CreateFile(path, 0x80000000 /* GENERIC_READ */, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
        if (handle.IsInvalid) return false;
        if (!HidD_GetPreparsedData(handle, out IntPtr pre)) return false;
        try
        {
            if (HidP_GetCaps(pre, out var caps) != HIDP_STATUS_SUCCESS || caps.InputReportByteLength < 4) return false;
            var scale = ReadUnitScale(pre, caps);
            lock (_lock) _available = true;
            var report = new byte[caps.InputReportByteLength];
            using var stream = new FileStream(handle, FileAccess.Read, 0, isAsync: false);
            using var reg = token.Register(() => { try { CancelIoEx(handle, IntPtr.Zero); } catch { } });
            while (!token.IsCancellationRequested)
            {
                int n = stream.Read(report, 0, report.Length);
                if (n <= 0) break;
                float gx = ReadAxis(pre, report, USAGE_ANGULAR_X, scale.x);
                float gy = ReadAxis(pre, report, USAGE_ANGULAR_Y, scale.y);
                float gz = ReadAxis(pre, report, USAGE_ANGULAR_Z, scale.z);
                // Console tenue face à soi : Y/Z portent le lacet (rotation gauche/droite), X le tangage (haut/bas)
                float yaw = Math.Abs(gy) >= Math.Abs(gz) * 0.25f ? -gy : -gz;
                float pitch = gx;
                lock (_lock)
                {
                    _yaw = yaw;
                    _pitch = pitch;
                    _lastSampleAt = Environment.TickCount64;
                }
            }
            return true;
        }
        catch { return false; }
        finally { HidD_FreePreparsedData(pre); }
    }

    private static (float x, float y, float z) ReadUnitScale(IntPtr pre, HIDP_CAPS caps)
    {
        float sx = 0.01f, sy = 0.01f, sz = 0.01f;
        ushort count = caps.NumberInputValueCaps;
        if (count == 0) return (sx, sy, sz);
        var vcaps = new HIDP_VALUE_CAPS[count];
        if (HidP_GetValueCaps(0, vcaps, ref count, pre) != HIDP_STATUS_SUCCESS) return (sx, sy, sz);
        for (int i = 0; i < count; i++)
        {
            var c = vcaps[i];
            if (c.UsagePage != PAGE_SENSOR) continue;
            // UnitExponent sur 4 bits signés (complément à 2) : ex. 0xE = -2 → 10^-2 deg/s par unité brute
            int exp = (int)(c.UnitsExp & 0x0F);
            if (exp >= 8) exp -= 16;
            float factor = (float)Math.Pow(10, exp);
            if (c.UsageMin == USAGE_ANGULAR_X) sx = factor;
            else if (c.UsageMin == USAGE_ANGULAR_Y) sy = factor;
            else if (c.UsageMin == USAGE_ANGULAR_Z) sz = factor;
        }
        return (sx, sy, sz);
    }

    private static float ReadAxis(IntPtr pre, byte[] report, ushort usage, float factor)
    {
        if (HidP_GetScaledUsageValue(0, PAGE_SENSOR, 0, usage, out int signedVal, pre, report, report.Length) == HIDP_STATUS_SUCCESS)
            return signedVal * factor;
        if (HidP_GetUsageValue(0, PAGE_SENSOR, 0, usage, out uint raw, pre, report, report.Length) == HIDP_STATUS_SUCCESS)
            return unchecked((short)raw) * factor;
        return 0;
    }

    private static string? FindGyroPath()
    {
        HidD_GetHidGuid(out Guid hidGuid);
        IntPtr set = SetupDiGetClassDevs(ref hidGuid, IntPtr.Zero, IntPtr.Zero, 0x12);
        if (set == new IntPtr(-1)) return null;
        try
        {
            var iface = new SP_DEVICE_INTERFACE_DATA { cbSize = Marshal.SizeOf<SP_DEVICE_INTERFACE_DATA>() };
            for (uint i = 0; SetupDiEnumDeviceInterfaces(set, IntPtr.Zero, ref hidGuid, i, ref iface); i++)
            {
                string? path = InterfacePath(set, ref iface);
                if (path == null) continue;
                using var h = CreateFile(path, 0x80000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
                if (h.IsInvalid) continue;
                if (!HidD_GetPreparsedData(h, out IntPtr pre)) continue;
                try
                {
                    if (HidP_GetCaps(pre, out var caps) == HIDP_STATUS_SUCCESS && caps.UsagePage == PAGE_SENSOR && caps.Usage == USAGE_GYRO_3D)
                        return path;
                }
                finally { HidD_FreePreparsedData(pre); }
            }
        }
        finally { SetupDiDestroyDeviceInfoList(set); }
        return null;
    }

    private static string? InterfacePath(IntPtr set, ref SP_DEVICE_INTERFACE_DATA iface)
    {
        SetupDiGetDeviceInterfaceDetail(set, ref iface, IntPtr.Zero, 0, out int size, IntPtr.Zero);
        if (size <= 0) return null;
        IntPtr buf = Marshal.AllocHGlobal(size);
        try
        {
            Marshal.WriteInt32(buf, IntPtr.Size == 8 ? 8 : 6);
            return SetupDiGetDeviceInterfaceDetail(set, ref iface, buf, size, out _, IntPtr.Zero) ? Marshal.PtrToStringUni(buf + 4) : null;
        }
        finally { Marshal.FreeHGlobal(buf); }
    }

    public void Dispose() { lock (_lock) StopLocked(); }

    [StructLayout(LayoutKind.Sequential)] private struct SP_DEVICE_INTERFACE_DATA { public int cbSize; public Guid InterfaceClassGuid; public int Flags; public IntPtr Reserved; }
    [StructLayout(LayoutKind.Sequential)] private struct HIDP_CAPS { public ushort Usage, UsagePage, InputReportByteLength, OutputReportByteLength, FeatureReportByteLength; [MarshalAs(UnmanagedType.ByValArray, SizeConst = 17)] public ushort[] Reserved; public ushort NumberLinkCollectionNodes, NumberInputButtonCaps, NumberInputValueCaps, NumberInputDataIndices, NumberOutputButtonCaps, NumberOutputValueCaps, NumberOutputDataIndices, NumberFeatureButtonCaps, NumberFeatureValueCaps, NumberFeatureDataIndices; }
    [StructLayout(LayoutKind.Sequential)] private struct HIDP_VALUE_CAPS
    {
        public ushort UsagePage; public byte ReportID; [MarshalAs(UnmanagedType.U1)] public bool IsAlias;
        public ushort BitField, LinkCollection, LinkUsage, LinkUsagePage;
        [MarshalAs(UnmanagedType.U1)] public bool IsRange, IsStringRange, IsDesignatorRange, IsAbsolute, HasNull;
        public byte Reserved; public ushort BitSize, ReportCount;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 5)] public ushort[] Reserved2;
        public uint UnitsExp, Units; public int LogicalMin, LogicalMax, PhysicalMin, PhysicalMax;
        public ushort UsageMin, UsageMax, StringMin, StringMax, DesignatorMin, DesignatorMax, DataIndexMin, DataIndexMax;
    }

    [DllImport("hid.dll")] private static extern void HidD_GetHidGuid(out Guid guid);
    [DllImport("hid.dll")] private static extern bool HidD_GetPreparsedData(SafeFileHandle h, out IntPtr pre);
    [DllImport("hid.dll")] private static extern bool HidD_FreePreparsedData(IntPtr pre);
    [DllImport("hid.dll")] private static extern int HidP_GetCaps(IntPtr pre, out HIDP_CAPS caps);
    [DllImport("hid.dll")] private static extern int HidP_GetValueCaps(int type, [Out] HIDP_VALUE_CAPS[] caps, ref ushort length, IntPtr pre);
    [DllImport("hid.dll")] private static extern int HidP_GetUsageValue(int type, ushort page, ushort link, ushort usage, out uint value, IntPtr pre, byte[] report, int length);
    [DllImport("hid.dll")] private static extern int HidP_GetScaledUsageValue(int type, ushort page, ushort link, ushort usage, out int value, IntPtr pre, byte[] report, int length);
    [DllImport("setupapi.dll", CharSet = CharSet.Unicode)] private static extern IntPtr SetupDiGetClassDevs(ref Guid guid, IntPtr e, IntPtr p, uint flags);
    [DllImport("setupapi.dll")] private static extern bool SetupDiEnumDeviceInterfaces(IntPtr set, IntPtr i, ref Guid g, uint idx, ref SP_DEVICE_INTERFACE_DATA d);
    [DllImport("setupapi.dll", CharSet = CharSet.Unicode)] private static extern bool SetupDiGetDeviceInterfaceDetail(IntPtr set, ref SP_DEVICE_INTERFACE_DATA d, IntPtr buf, int size, out int req, IntPtr i);
    [DllImport("setupapi.dll")] private static extern bool SetupDiDestroyDeviceInfoList(IntPtr set);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr sec, uint disp, uint flags, IntPtr tmpl);
    [DllImport("kernel32.dll")] private static extern bool CancelIoEx(SafeFileHandle h, IntPtr overlapped);
}
