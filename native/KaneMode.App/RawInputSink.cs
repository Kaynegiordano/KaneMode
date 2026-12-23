using System.Runtime.InteropServices;
using System.Text;

namespace KaneMode;

/// <summary>
/// Manettes lues par Raw Input (WM_INPUT, mode « sink ») sur un fil Win32 dédié (HWND_MESSAGE),
/// afin de ne jamais réveiller ni saturer le fil d'interface WPF pendant les jeux à 125–1000 Hz.
/// En expérience Xbox, XInput et ReadFile peuvent devenir muets en arrière-plan ; Raw Input continue
/// de livrer les rapports bruts qui sont décodés par HidGamepads.Feed.
/// </summary>
internal sealed class RawInputSink : IDisposable
{
    [StructLayout(LayoutKind.Sequential)]
    private struct RAWINPUTDEVICE { public ushort UsagePage, Usage; public uint Flags; public IntPtr Target; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WNDCLASSEXW
    {
        public uint cbSize, style;
        public IntPtr lpfnWndProc;
        public int cbClsExtra, cbWndExtra;
        public IntPtr hInstance, hIcon, hCursor, hbrBackground;
        public string? lpszMenuName;
        public string lpszClassName;
        public IntPtr hIconSm;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam, lParam; public uint time; public int ptX, ptY; }

    private delegate IntPtr WndProcDelegate(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool RegisterRawInputDevices([In] RAWINPUTDEVICE[] devices, uint count, uint size);
    [DllImport("user32.dll")]
    private static extern uint GetRawInputData(IntPtr raw, uint command, IntPtr data, ref uint size, uint headerSize);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetRawInputDeviceInfo(IntPtr device, uint command, StringBuilder? data, ref uint size);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern ushort RegisterClassExW([In] ref WNDCLASSEXW wc);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool UnregisterClassW(string className, IntPtr hInstance);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateWindowExW(uint exStyle, string className, string windowName, uint style,
        int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
    [DllImport("user32.dll")]
    private static extern bool DestroyWindow(IntPtr hwnd);
    [DllImport("user32.dll")]
    private static extern IntPtr DefWindowProcW(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")]
    private static extern int GetMessageW(out MSG msg, IntPtr hwnd, uint min, uint max);
    [DllImport("user32.dll")]
    private static extern IntPtr DispatchMessageW([In] ref MSG msg);
    [DllImport("user32.dll")]
    private static extern bool PostMessageW(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")]
    private static extern void PostQuitMessage(int exitCode);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr GetModuleHandleW(string? moduleName);

    private const uint WM_CLOSE = 0x0010, WM_DESTROY = 0x0002, WM_INPUT = 0x00FF, WM_INPUT_DEVICE_CHANGE = 0x00FE, WM_APP_ENABLE = 0x8001;
    private const uint RID_INPUT = 0x10000003, RIDI_DEVICENAME = 0x20000007, RIM_TYPEHID = 2;
    private const uint RIDEV_REMOVE = 0x1, RIDEV_INPUTSINK = 0x100, RIDEV_DEVNOTIFY = 0x2000;
    // RAWINPUTHEADER : dwType, dwSize (4 octets chacun), hDevice, wParam (un pointeur chacun)
    private static readonly uint HeaderSize = (uint)(8 + 2 * IntPtr.Size);
    private const int BufferSize = 8192;

    private readonly Action<string, byte[]> _report;
    // Périphérique → chemin, ou « » s'il ne nous intéresse pas (ni manette XInput ni DualShock) : décidé une fois
    private readonly Dictionary<IntPtr, string> _names = new();
    // Mémoire réutilisée pour chaque rapport : aucune allocation à 250 rapports par seconde et par manette
    private readonly IntPtr _buffer = Marshal.AllocHGlobal(BufferSize);
    private byte[] _data = new byte[16];
    private readonly WndProcDelegate _wndProc;
    private readonly string _className = "KaneMode.RawInput." + Guid.NewGuid().ToString("N");
    private readonly ManualResetEventSlim _ready = new(false);
    private readonly Thread _thread;
    private IntPtr _handle;
    private volatile bool _desiredEnabled;
    private bool _enabled;
    private volatile bool _disposed;

    /// <param name="report">Chemin du périphérique et rapport brut (identifiant de rapport compris s'il y en a un) ;
    /// le tableau est réutilisé : il ne doit pas être conservé.</param>
    public RawInputSink(Action<string, byte[]> report)
    {
        _report = report;
        _wndProc = WndProc;
        _thread = new Thread(MessageLoop) { IsBackground = true, Name = "Raw Input HID", Priority = ThreadPriority.AboveNormal };
        _thread.Start();
        _ready.Wait(2000);
        if (_handle == IntPtr.Zero)
        {
            Marshal.FreeHGlobal(_buffer);
            _ready.Dispose();
            throw new InvalidOperationException("Impossible de créer la fenêtre Raw Input dédiée");
        }
    }

    /// <summary>Commence ou cesse d'écouter les manettes (appliqué sur le fil Win32 propriétaire).</summary>
    public void Enable(bool on)
    {
        if (_disposed) return;
        _desiredEnabled = on;
        IntPtr h = Volatile.Read(ref _handle);
        if (h != IntPtr.Zero) PostMessageW(h, WM_APP_ENABLE, on ? (IntPtr)1 : IntPtr.Zero, IntPtr.Zero);
    }

    private void MessageLoop()
    {
        IntPtr hInst = GetModuleHandleW(null);
        var wc = new WNDCLASSEXW
        {
            cbSize = (uint)Marshal.SizeOf<WNDCLASSEXW>(),
            lpfnWndProc = Marshal.GetFunctionPointerForDelegate(_wndProc),
            hInstance = hInst,
            lpszClassName = _className,
        };
        bool registered = RegisterClassExW(ref wc) != 0;
        IntPtr hwnd = IntPtr.Zero;
        try
        {
            if (registered)
                hwnd = CreateWindowExW(0, _className, "KaneMode.RawInput", 0, 0, 0, 0, 0, new IntPtr(-3 /* HWND_MESSAGE */), IntPtr.Zero, hInst, IntPtr.Zero);
            Volatile.Write(ref _handle, hwnd);
        }
        finally
        {
            _ready.Set();
        }
        if (hwnd == IntPtr.Zero)
        {
            if (registered) UnregisterClassW(_className, hInst);
            return;
        }
        try
        {
            if (_desiredEnabled) ApplyEnable(true);
            while (GetMessageW(out MSG msg, IntPtr.Zero, 0, 0) > 0)
                DispatchMessageW(ref msg);
        }
        finally
        {
            if (_enabled) ApplyEnable(false);
            Volatile.Write(ref _handle, IntPtr.Zero);
            if (registered) UnregisterClassW(_className, hInst);
            Marshal.FreeHGlobal(_buffer);
        }
    }

    private void ApplyEnable(bool on)
    {
        if (on == _enabled) return;
        IntPtr h = _handle;
        if (on && h == IntPtr.Zero) return;
        var devices = new[]
        {
            new RAWINPUTDEVICE { UsagePage = 1, Usage = 5 /* manette */, Flags = on ? RIDEV_INPUTSINK | RIDEV_DEVNOTIFY : RIDEV_REMOVE, Target = on ? h : IntPtr.Zero },
            new RAWINPUTDEVICE { UsagePage = 1, Usage = 4 /* joystick */, Flags = on ? RIDEV_INPUTSINK | RIDEV_DEVNOTIFY : RIDEV_REMOVE, Target = on ? h : IntPtr.Zero },
        };
        bool ok = RegisterRawInputDevices(devices, (uint)devices.Length, (uint)Marshal.SizeOf<RAWINPUTDEVICE>());
        if (ok) _enabled = on;
        Log.Write(ok ? (on ? "Raw Input : manettes écoutées en arrière-plan (fil dédié)" : "Raw Input : écoute arrêtée") : "Raw Input : inscription refusée (code " + Marshal.GetLastWin32Error() + ")");
    }

    private IntPtr WndProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam)
    {
        if (msg == WM_INPUT && !_disposed)
        {
            try { Read(lParam); }
            catch (Exception ex) { Log.Write("Raw Input : " + ex.GetType().Name + " : " + ex.Message); }
            return DefWindowProcW(hwnd, msg, wParam, lParam);
        }
        if (msg == WM_INPUT_DEVICE_CHANGE && lParam != IntPtr.Zero)
        {
            _names.Remove(lParam);
            return IntPtr.Zero;
        }
        if (msg == WM_APP_ENABLE)
        {
            ApplyEnable(wParam != IntPtr.Zero && !_disposed);
            return IntPtr.Zero;
        }
        if (msg == WM_CLOSE)
        {
            ApplyEnable(false);
            DestroyWindow(hwnd);
            return IntPtr.Zero;
        }
        if (msg == WM_DESTROY)
        {
            PostQuitMessage(0);
            return IntPtr.Zero;
        }
        return DefWindowProcW(hwnd, msg, wParam, lParam);
    }

    private void Read(IntPtr raw)
    {
        uint size = BufferSize;
        uint got = GetRawInputData(raw, RID_INPUT, _buffer, ref size, HeaderSize);
        if (got == uint.MaxValue || got < HeaderSize + 8) return;
        if ((uint)Marshal.ReadInt32(_buffer) != RIM_TYPEHID) return;
        IntPtr device = Marshal.ReadIntPtr(_buffer, 8);
        if (!_names.TryGetValue(device, out string? path)) _names[device] = path = Name(device);
        if (path.Length == 0) return; // pas une manette qui nous concerne : rien n'est copié
        int hid = (int)HeaderSize;
        int each = Marshal.ReadInt32(_buffer, hid), count = Marshal.ReadInt32(_buffer, hid + 4);
        if (each <= 0 || count <= 0 || hid + 8 + (long)each * count > got) return;
        if (_data.Length != each) _data = new byte[each];
        for (int i = 0; i < count; i++)
        {
            Marshal.Copy(_buffer + hid + 8 + i * each, _data, 0, each);
            _report(path, _data);
        }
    }

    /// <summary>Chemin du périphérique s'il s'agit d'une manette XInput (« …&amp;IG_xx ») ou d'une DualShock, sinon vide.</summary>
    private static string Name(IntPtr device)
    {
        uint size = 0;
        GetRawInputDeviceInfo(device, RIDI_DEVICENAME, null, ref size);
        if (size == 0 || size > 1024) return "";
        var name = new StringBuilder((int)size);
        if (GetRawInputDeviceInfo(device, RIDI_DEVICENAME, name, ref size) == uint.MaxValue) return "";
        string path = name.ToString();
        // Certains pilotes HID / Bluetooth LE renvoient « \??\HID#… » au lieu de « \\?\hid#… » (SetupAPI)
        if (path.StartsWith(@"\??\", StringComparison.Ordinal)) path = @"\\?\" + path[4..];
        return path.Contains("&ig_", StringComparison.OrdinalIgnoreCase) || DualShockReports.Candidate(path) ? path : "";
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        IntPtr h = Volatile.Read(ref _handle);
        if (h != IntPtr.Zero) PostMessageW(h, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
        if (_thread.IsAlive) _thread.Join(500);
        _ready.Dispose();
    }
}
