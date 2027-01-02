using System.Diagnostics;
using System.Runtime.InteropServices;

namespace KaneMode;

/// <summary>Appels Windows : premier plan, veille, arrêt, bureau, objet « job » pour l'hôte.</summary>
public static class Native
{
    // ---------- Fenêtres ----------
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr FindWindow(string? className, string windowName);
    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int cmd);

    [DllImport("user32.dll")]
    private static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hWnd);

    /// <summary>Redonne le premier plan à une fenêtre (celle d'où l'on vient : KanePlay, un jeu…).</summary>
    public static bool Activate(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return false;
        if (IsIconic(hwnd)) ShowWindow(hwnd, 9); // SW_RESTORE
        return SetForegroundWindow(hwnd);
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct CopyData { public IntPtr Kind; public int Size; public IntPtr Data; }
    public const int WM_COPYDATA = 0x004A;

    [DllImport("user32.dll")]
    private static extern bool AllowSetForegroundWindow(int processId);

    /// <summary>
    /// KaneMode (au premier plan) autorise le programme qu'il lance à prendre le premier plan, et
    /// ramène lui-même la fenêtre `title` uniquement si elle est déjà visible ou réduite (jamais une
    /// fenêtre masquée en cours de fermeture ou cachée par Qt pendant un flux SDL).
    /// </summary>
    public static void GiveForeground(string? title)
    {
        AllowSetForegroundWindow(-1); // ASFW_ANY
        if (string.IsNullOrEmpty(title)) return;
        IntPtr hwnd = FindVisibleWindow(title);
        if (hwnd == IntPtr.Zero)
        {
            IntPtr cand = FindWindow(null, title);
            if (cand != IntPtr.Zero && IsIconic(cand)) hwnd = cand;
        }
        if (hwnd == IntPtr.Zero) return;
        if (IsIconic(hwnd)) ShowWindow(hwnd, 9); // SW_RESTORE
        SetForegroundWindow(hwnd);
    }

    /// <summary>
    /// Cède le premier plan à un processus déjà ouvert (ex. KanePlay : privilégie sa fenêtre de flux
    /// SDL_app si elle existe, sinon sa fenêtre d'accueil visible ou réduite, en ignorant les PID en fermeture).
    /// </summary>
    public static void GiveForegroundToProcess(string processName, IReadOnlySet<uint>? ignorePids = null)
    {
        AllowSetForegroundWindow(-1); // ASFW_ANY
        if (string.IsNullOrEmpty(processName)) return;
        IntPtr best = IntPtr.Zero;
        EnumWindows((h, _) =>
        {
            if (!IsWindowVisible(h) && !IsIconic(h)) return true;
            if (GetWindow(h, 4 /* GW_OWNER */) != IntPtr.Zero) return true;
            uint pid = WindowProcessId(h);
            if (ignorePids != null && ignorePids.Contains(pid)) return true;
            if (!string.Equals(ProcessName(pid), processName, StringComparison.OrdinalIgnoreCase)) return true;
            if (!IsIconic(h) && !IsAppWindow(h)) return true;
            if (string.Equals(WindowClass(h), "SDL_app", StringComparison.OrdinalIgnoreCase)) { best = h; return false; }
            if (best == IntPtr.Zero) best = h;
            return true;
        }, IntPtr.Zero);
        if (best == IntPtr.Zero) return;
        if (IsIconic(best)) ShowWindow(best, 9); // SW_RESTORE
        SetForegroundWindow(best);
    }

    public static void BringToFront(string title)
    {
        IntPtr hwnd = FindWindow(null, title);
        if (hwnd == IntPtr.Zero) return;
        ShowWindow(hwnd, 9); // SW_RESTORE
        SetForegroundWindow(hwnd);
    }

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")]
    private static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
    [DllImport("user32.dll")]
    private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);
    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder text, int max);
    [DllImport("user32.dll")]
    private static extern IntPtr GetWindow(IntPtr hWnd, uint cmd);
    [DllImport("user32.dll")]
    private static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    /// <summary>Fenêtre racine d'une sous-fenêtre (ex. Chrome_WidgetWin_0 de WebView2 hébergée dans MainWindow).</summary>
    public static IntPtr RootWindow(IntPtr hwnd) => hwnd == IntPtr.Zero ? IntPtr.Zero : GetAncestor(hwnd, 2 /* GA_ROOT */);
    [DllImport("user32.dll")]
    public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
    private delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr param);
    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc proc, IntPtr param);

    public static string WindowTitle(IntPtr hwnd)
    {
        var sb = new System.Text.StringBuilder(256);
        GetWindowText(hwnd, sb, sb.Capacity);
        return sb.ToString();
    }

    public static uint WindowProcessId(IntPtr hwnd)
    {
        GetWindowThreadProcessId(hwnd, out uint pid);
        return pid;
    }

    /// <summary>Fenêtres principales visibles (sans propriétaire), de haut en bas.</summary>
    public static List<IntPtr> VisibleWindows()
    {
        var list = new List<IntPtr>();
        EnumWindows((h, _) =>
        {
            if (IsWindowVisible(h) && GetWindow(h, 4 /* GW_OWNER */) == IntPtr.Zero) list.Add(h);
            return true;
        }, IntPtr.Zero);
        return list;
    }

    /// <summary>
    /// Toutes les fenêtres visibles de premier niveau, y compris les boîtes de dialogue modales possédées
    /// (ex. #32770 d'erreur, EULA ou conflit Steam Cloud qui ont un GW_OWNER).
    /// </summary>
    public static List<IntPtr> VisibleTopAndModalWindows()
    {
        var list = new List<IntPtr>();
        EnumWindows((h, _) =>
        {
            if (IsWindowVisible(h) && !IsCloaked(h)) list.Add(h);
            return true;
        }, IntPtr.Zero);
        return list;
    }

    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out int value, int size);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
    private static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int index);
    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int index);

    /// <summary>
    /// Fenêtre d'application qu'on voit vraiment : visible, pas masquée par le compositeur (applis
    /// UWP suspendues), pas une palette d'outils.
    /// </summary>
    public static bool IsAppWindow(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd) || !IsWindowVisible(hwnd)) return false;
        if (IsCloaked(hwnd)) return false;
        return ((long)GetWindowLongPtr(hwnd, -20 /* GWL_EXSTYLE */) & 0x80 /* WS_EX_TOOLWINDOW */) == 0;
    }

    public static bool IsCloaked(IntPtr hwnd) =>
        DwmGetWindowAttribute(hwnd, 14 /* DWMWA_CLOAKED */, out int cloaked, sizeof(int)) == 0 && cloaked != 0;

    [StructLayout(LayoutKind.Sequential)]
    private struct GUITHREADINFO
    {
        public int cbSize, flags;
        public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret;
        public RECT rcCaret;
    }
    [DllImport("user32.dll")]
    private static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO lpgui);

    /// <summary>
    /// Fenêtre au premier plan, avec repli sur GetGUIThreadInfo(0) lorsque Windows renvoie NULL
    /// (cas fréquent sur Windows 11 quand la Xbox Game Bar ou une superposition UWP a le focus).
    /// </summary>
    public static IntPtr GetForegroundOrGuiWindow()
    {
        IntPtr f = GetForegroundWindow();
        if (f != IntPtr.Zero) return f;
        var gti = new GUITHREADINFO { cbSize = Marshal.SizeOf<GUITHREADINFO>() };
        if (GetGUIThreadInfo(0, ref gti))
        {
            if (gti.hwndActive != IntPtr.Zero) return gti.hwndActive;
            if (gti.hwndFocus != IntPtr.Zero) return gti.hwndFocus;
        }
        return IntPtr.Zero;
    }

    private static readonly HashSet<string> TaskViewClasses = new(StringComparer.OrdinalIgnoreCase)
    {
        "XamlExplorerHostIslandWindow", "MultitaskingViewFrame", "TaskListThumbnailWnd", "TaskSwitcherWnd", "TaskSwitcherOverlayWnd",
    };

    private static readonly HashSet<string> SystemOverlayClasses = new(StringComparer.OrdinalIgnoreCase)
    {
        "XamlExplorerHostIslandWindow", "MultitaskingViewFrame", "TaskListThumbnailWnd", "TaskSwitcherWnd", "TaskSwitcherOverlayWnd", "Xaml_WindowedPopupClass",
    };

    private static readonly HashSet<string> SystemOverlayProcesses = new(StringComparer.OrdinalIgnoreCase)
    {
        "GameBar", "GameBarFTServer", "XboxGameBar", "GameBarElevatedFT_Alias", "XboxGameBarWidgets", "GameBarPresenceWriter",
        "KaneMode.Widget", "XboxPcApp", "XboxPcAppFT", "GamingServices",
        "ShellHost", "ShellExperienceHost", "StartMenuExperienceHost", "SearchHost", "SearchApp",
        "TextInputHost", "CredentialUIBroker", "LockApp", "ArmouryCrateSE", "ArmouryCrate.UserSessionHelper",
    };

    private static bool IsGameBarProcess(string proc) =>
        !string.IsNullOrEmpty(proc) && (
            proc.Contains("GameBar", StringComparison.OrdinalIgnoreCase)
            || proc.Contains("GamingOverlay", StringComparison.OrdinalIgnoreCase)
            || proc.Equals("KaneMode.Widget", StringComparison.OrdinalIgnoreCase));

    /// <summary>Vrai si `hwnd` est la fenêtre active du Multitâche / Vue des tâches de Windows.</summary>
    public static bool IsTaskView(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return false;
        IntPtr root = RootWindow(hwnd);
        if (root == IntPtr.Zero) root = hwnd;
        if (!IsWindowVisible(root) || IsCloaked(root)) return false;
        var (w, h) = WindowSize(root);
        if (w < 200 || h < 120) return false;
        string cls = WindowClass(hwnd), rootCls = root == hwnd ? cls : WindowClass(root);
        return TaskViewClasses.Contains(cls) || TaskViewClasses.Contains(rootCls);
    }

    /// <summary>
    /// Vrai uniquement si `hwnd` est la fenêtre du Multitâche (Vue des tâches) qui vient de se refermer
    /// (masquée / cloaked) en restant accrochée au premier plan.
    /// </summary>
    public static bool IsClosedTaskView(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return false;
        IntPtr root = RootWindow(hwnd);
        if (root == IntPtr.Zero) root = hwnd;
        string cls = WindowClass(hwnd), rootCls = root == hwnd ? cls : WindowClass(root);
        if (!TaskViewClasses.Contains(cls) && !TaskViewClasses.Contains(rootCls)) return false;
        return !IsWindowVisible(root) || IsCloaked(root);
    }

    /// <summary>
    /// Vrai si `hwnd` (ou sa fenêtre racine, ex. CoreWindow hébergée dans XamlExplorerHostIslandWindow ou
    /// ApplicationFrameWindow de la Game Bar / d'un widget UWP) est une superposition système active :
    /// Multitâche / Gaming Task View, Alt+Tab, Game Bar, widget KaneMode, menu Démarrer.
    /// `ForegroundStaging` n'est retenue que pendant `stagingGrace` (ouverture en cours de Win+Tab / Win+G).
    /// </summary>
    public static bool IsSystemOverlay(IntPtr hwnd, bool stagingGrace = false)
    {
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return false;
        IntPtr root = RootWindow(hwnd);
        if (root == IntPtr.Zero) root = hwnd;
        string cls = WindowClass(hwnd), rootCls = root == hwnd ? cls : WindowClass(root);
        if (stagingGrace && (cls == "ForegroundStaging" || rootCls == "ForegroundStaging")) return true;
        string proc = ProcessName(WindowProcessId(root));
        string childProc = hwnd != root ? ProcessName(WindowProcessId(hwnd)) : "";
        // Sur Windows 11, la Game Bar / ses widgets UWP peuvent signaler DWMWA_CLOAKED ou 0×0 en transition
        // tout en détenant activement le premier plan : ne jamais les rétrograder en focus orphelin.
        if ((IsGameBarProcess(proc) || IsGameBarProcess(childProc)) && IsWindowVisible(root)) return true;
        if (!IsWindowVisible(root) || IsCloaked(root)) return false;
        var (w, h) = WindowSize(root);
        if (w <= 0 || h <= 0) return false;
        if (SystemOverlayClasses.Contains(cls) || SystemOverlayClasses.Contains(rootCls)) return true;
        if (SystemOverlayProcesses.Contains(proc) || SystemOverlayProcesses.Contains(childProc)) return true;
        // Fenêtre hôte UWP (ApplicationFrameHost) hébergeant la Game Bar ou l'un de ses widgets
        if (rootCls == "ApplicationFrameWindow")
        {
            string title = WindowTitle(root);
            if (title.Contains("Game Bar", StringComparison.OrdinalIgnoreCase)
                || title.Contains("Xbox", StringComparison.OrdinalIgnoreCase)
                || title.Contains("KaneMode", StringComparison.OrdinalIgnoreCase))
                return true;
        }
        return false;
    }

    /// <summary>
    /// Vrai si la fenêtre `target` (ou toute superposition système visible comme le Multitâche ou la Game Bar)
    /// se trouve visuellement DEVANT `me` dans l'ordre Z de Windows, y compris les fenêtres outils (`WS_EX_TOOLWINDOW`)
    /// et les fenêtres possédées (`GW_OWNER != 0`). Empêche KaneMode de reprendre le focus pendant le multitâche ou la Game Bar.
    /// </summary>
    public static bool HasVisibleWindowAbove(IntPtr me, IntPtr target)
    {
        if (me == IntPtr.Zero) return false;
        IntPtr targetRoot = target == IntPtr.Zero ? IntPtr.Zero : RootWindow(target);
        if (targetRoot == IntPtr.Zero) targetRoot = target;
        bool targetValid = targetRoot != IntPtr.Zero && targetRoot != me && IsWindow(targetRoot)
            && IsWindowVisible(targetRoot) && !IsCloaked(targetRoot) && !IsDesktopShellClass(WindowClass(targetRoot));
        uint selfPid = (uint)Environment.ProcessId;
        bool above = false;
        EnumWindows((h, _) =>
        {
            if (h == me) return false; // `me` atteint avant toute fenêtre cible ou superposition : rien devant nous
            if (!IsWindowVisible(h) || IsCloaked(h)) return true;
            uint pid = WindowProcessId(h);
            if (pid == selfPid) return true; // nos propres surimpressions (curseur, performances)
            var (w, ht) = WindowSize(h);
            if (w <= 1 || ht <= 1) return true;
            if (targetValid && h == targetRoot) { above = true; return false; }
            if (w >= 200 && ht >= 120 && (SystemOverlayClasses.Contains(WindowClass(h)) || SystemOverlayProcesses.Contains(ProcessName(pid)) || IsGameBarProcess(ProcessName(pid))))
            {
                above = true;
                return false;
            }
            return true;
        }, IntPtr.Zero);
        return above;
    }

    /// <summary>
    /// Vrai uniquement si la fenêtre `target` apparaît explicitement DERRIÈRE `me` dans l'ordre Z du bureau
    /// (`EnumWindows`). Les superpositions système UWP/Game Bar vivant dans une bande Z supérieure ne sont pas
    /// énumérées derrière `me` : renvoyer faux empêche KaneMode de leur voler le premier plan.
    /// </summary>
    public static bool IsWindowBehind(IntPtr me, IntPtr target)
    {
        if (me == IntPtr.Zero || target == IntPtr.Zero || target == me) return false;
        IntPtr targetRoot = RootWindow(target);
        if (targetRoot == IntPtr.Zero) targetRoot = target;
        if (targetRoot == me) return false;
        bool seenMe = false, behind = false;
        EnumWindows((h, _) =>
        {
            if (h == me) { seenMe = true; return true; }
            if (h == targetRoot) { behind = seenMe; return false; }
            return true;
        }, IntPtr.Zero);
        return behind;
    }

    /// <summary>Vrai si une superposition système (Multitâche / Vue des tâches) est visible DEVANT `me`.</summary>
    public static bool HasVisibleSystemOverlayAbove(IntPtr me) => HasVisibleWindowAbove(me, IntPtr.Zero);

    /// <summary>Vrai si `me` est la première fenêtre d'application visible à l'écran et qu'aucune superposition système n'est devant elle.</summary>
    public static bool IsTopVisibleWindow(IntPtr me) =>
        me != IntPtr.Zero && !IsMinimized(me) && IsAppWindow(me)
        && !HasVisibleWindowAbove(me, IntPtr.Zero)
        && VisibleWindows().FirstOrDefault(IsAppWindow) == me;

    private static bool IsDesktopShellClass(string cls) => cls is "Progman" or "WorkerW" or "Shell_TrayWnd" or "Shell_SecondaryTrayWnd";

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);

    /// <summary>
    /// Place `hwnd` juste sous `above` dans l'ordre d'affichage, sans l'activer. Retirer « toujours
    /// au-dessus » remet une fenêtre en tête des fenêtres normales, donc devant le jeu.
    /// </summary>
    public static void PlaceBelow(IntPtr hwnd, IntPtr above)
    {
        const uint NOSIZE = 0x1, NOMOVE = 0x2, NOACTIVATE = 0x10, NOOWNERZORDER = 0x200;
        SetWindowPos(hwnd, above, 0, 0, 0, 0, NOSIZE | NOMOVE | NOACTIVATE | NOOWNERZORDER);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MONITORINFO { public int Size; public RECT Monitor, Work; public uint Flags; }
    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")]
    private static extern bool GetMonitorInfo(IntPtr monitor, ref MONITORINFO info);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct MONITORINFOEX
    {
        public int Size; public RECT Monitor, Work; public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string Device;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DISPLAY_DEVICE
    {
        public int Size;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceString;
        public uint StateFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceID;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceKey;
    }
    [DllImport("user32.dll", EntryPoint = "GetMonitorInfoW", CharSet = CharSet.Unicode)]
    private static extern bool GetMonitorInfoEx(IntPtr monitor, ref MONITORINFOEX info);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool EnumDisplayDevices(string device, uint index, ref DISPLAY_DEVICE display, uint flags);

    /// <summary>Identité de l'écran de la fenêtre : stable lors d'un changement de résolution.</summary>
    public static (string Id, string Name) DisplayIdentity(IntPtr hwnd)
    {
        var info = new MONITORINFOEX { Size = Marshal.SizeOf<MONITORINFOEX>() };
        if (!GetMonitorInfoEx(MonitorFromWindow(hwnd, 2), ref info)) return ("", "");
        var device = new DISPLAY_DEVICE { Size = Marshal.SizeOf<DISPLAY_DEVICE>() };
        if (EnumDisplayDevices(info.Device, 0, ref device, 1 /* EDD_GET_DEVICE_INTERFACE_NAME */))
            return (string.IsNullOrEmpty(device.DeviceID) ? info.Device : device.DeviceID, device.DeviceString);
        return (info.Device, info.Device);
    }

    /// <summary>
    /// Étend la fenêtre à tout son écran, à sa taille actuelle, sans l'activer ni changer son rang :
    /// après un changement de résolution, une fenêtre sans bordure agrandie garde sinon l'ancienne taille.
    /// Renvoie vrai si la taille a changé.
    /// </summary>
    public static bool FillMonitor(IntPtr hwnd)
    {
        const uint NOZORDER = 0x4, NOACTIVATE = 0x10, NOOWNERZORDER = 0x200;
        var info = new MONITORINFO { Size = Marshal.SizeOf<MONITORINFO>() };
        if (!GetMonitorInfo(MonitorFromWindow(hwnd, 2 /* MONITOR_DEFAULTTONEAREST */), ref info)) return false;
        var m = info.Monitor;
        if (GetWindowRect(hwnd, out RECT r) && r.Left == m.Left && r.Top == m.Top && r.Right == m.Right && r.Bottom == m.Bottom) return false;
        return SetWindowPos(hwnd, IntPtr.Zero, m.Left, m.Top, m.Right - m.Left, m.Bottom - m.Top, NOZORDER | NOACTIVATE | NOOWNERZORDER);
    }

    /// <summary>Réduit une fenêtre sans activer celle qui se trouve derrière (on choisit nous-mêmes laquelle passe devant).</summary>
    public static void Minimize(IntPtr hwnd) => ShowWindow(hwnd, 7 /* SW_SHOWMINNOACTIVE */);

    /// <summary>Met la fenêtre au premier plan et en tête de l'affichage, même si elle a déjà le focus.</summary>
    public static bool Raise(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return false;
        bool ok = ForceForeground(hwnd);
        BringWindowToTop(hwnd);
        return ok;
    }

    public static (int Width, int Height) WindowSize(IntPtr hwnd) =>
        GetWindowRect(hwnd, out var r) ? (r.Right - r.Left, r.Bottom - r.Top) : (0, 0);

    /// <summary>Surface de l'écran principal, en pixels.</summary>
    public static long ScreenArea => (long)GetSystemMetrics(0 /* SM_CXSCREEN */) * GetSystemMetrics(1 /* SM_CYSCREEN */);

    // Cache court PID → nom de processus : évite Process.GetProcessById répété à haute fréquence
    private static readonly Dictionary<uint, (string Name, long At)> NameCache = new();
    private static readonly object NameLock = new();

    public static string ProcessName(uint pid)
    {
        if (pid == 0) return "";
        long now = Environment.TickCount64;
        lock (NameLock)
        {
            if (NameCache.TryGetValue(pid, out var cached) && now - cached.At < 1500)
                return cached.Name;
        }
        string name = "";
        string? fullPath = ProcessPath(pid);
        if (!string.IsNullOrEmpty(fullPath))
        {
            name = System.IO.Path.GetFileNameWithoutExtension(fullPath);
        }
        else
        {
            try { using var p = Process.GetProcessById((int)pid); name = p.ProcessName; }
            catch (Exception e) when (e is ArgumentException or InvalidOperationException) { name = ""; }
        }
        lock (NameLock)
        {
            if (NameCache.Count > 512) NameCache.Clear();
            NameCache[pid] = (name, now);
        }
        return name;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern bool QueryFullProcessImageName(IntPtr process, int flags, System.Text.StringBuilder name, ref int size);

    /// <summary>Chemin de l'exécutable d'un processus (droit limité : marche aussi pour un jeu lancé en administrateur).</summary>
    public static string? ProcessPath(uint pid)
    {
        IntPtr h = OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, false, pid);
        if (h == IntPtr.Zero) return null;
        try
        {
            var sb = new System.Text.StringBuilder(1024);
            int size = sb.Capacity;
            return QueryFullProcessImageName(h, 0, sb, ref size) ? sb.ToString() : null;
        }
        finally { CloseHandle(h); }
    }

    [DllImport("psapi.dll", SetLastError = true)]
    private static extern bool EnumProcesses([Out] uint[] ids, int size, out int needed);

    // Chemin de l'exécutable de chaque processus, lu une seule fois : le suivi d'un jeu passait en revue
    // tous les processus deux fois par demi-seconde en les ouvrant tous (du processeur pris au jeu)
    private static readonly Dictionary<uint, string?> PathCache = new();
    private static readonly HashSet<uint> AlivePids = new();
    private static readonly List<uint> DeadPids = new();
    private static readonly object PathLock = new();
    private static uint[] _pids = new uint[1024];

    private static int SnapshotPidsLocked()
    {
        while (true)
        {
            if (!EnumProcesses(_pids, _pids.Length * 4, out int needed)) return 0;
            if (needed < _pids.Length * 4) return needed / 4;
            _pids = new uint[_pids.Length * 2]; // tableau trop petit : on recommence plus grand
        }
    }

    private static void PrunePathCacheLocked()
    {
        DeadPids.Clear();
        foreach (uint k in PathCache.Keys)
            if (!AlivePids.Contains(k)) DeadPids.Add(k);
        for (int i = 0; i < DeadPids.Count; i++) PathCache.Remove(DeadPids[i]);
    }

    /// <summary>Processus dont l'exécutable est dans ce dossier (ou un sous-dossier). `dir` finit par « \ ».</summary>
    public static List<uint> ProcessesIn(string dir)
    {
        var list = new List<uint>();
        uint self = (uint)Environment.ProcessId;
        lock (PathLock)
        {
            int count = SnapshotPidsLocked();
            if (count == 0) return list;
            AlivePids.Clear();
            for (int i = 0; i < count; i++)
            {
                uint pid = _pids[i];
                if (pid == self || pid <= 4) continue;
                AlivePids.Add(pid);
                if (!PathCache.TryGetValue(pid, out string? path)) PathCache[pid] = path = ProcessPath(pid);
                if (path != null && path.StartsWith(dir, StringComparison.OrdinalIgnoreCase)) list.Add(pid);
            }
            // Processus terminés oubliés : leur numéro peut resservir à un autre programme
            PrunePathCacheLocked();
        }
        return list;
    }

    public static bool ProcessRunning(uint pid)
    {
        try
        {
            using var p = Process.GetProcessById((int)pid);
            try { return !p.HasExited; }
            catch (System.ComponentModel.Win32Exception) { return true; } // processus protégé (anti-triche) : il existe
        }
        catch (Exception e) when (e is ArgumentException or InvalidOperationException) { return false; }
    }

    /// <summary>
    /// Fenêtre visible portant exactement ce titre. FindWindow peut renvoyer la fenêtre masquée
    /// d'un programme en train de se fermer (KanePlay qui vient de rendre la main).
    /// </summary>
    public static IntPtr FindVisibleWindow(string title) =>
        VisibleWindows().FirstOrDefault(h => WindowTitle(h) == title);

    /// <summary>Vrai si cette fenêtre appartient au processus `processName` (hors PID ignorés en fermeture).</summary>
    public static bool IsProcessWindow(IntPtr hwnd, string processName, IReadOnlySet<uint>? ignorePids = null)
    {
        if (hwnd == IntPtr.Zero) return false;
        uint pid = WindowProcessId(hwnd);
        if (ignorePids != null && ignorePids.Contains(pid)) return false;
        return string.Equals(ProcessName(pid), processName, StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>Première fenêtre d'application visible appartenant à `processName` (en privilégiant SDL_app).</summary>
    public static IntPtr FindVisibleWindowOfProcess(string processName, IReadOnlySet<uint>? ignorePids = null)
    {
        var wins = VisibleWindows();
        IntPtr fallback = IntPtr.Zero;
        foreach (IntPtr h in wins)
        {
            if (!IsAppWindow(h) || !IsProcessWindow(h, processName, ignorePids)) continue;
            if (string.Equals(WindowClass(h), "SDL_app", StringComparison.OrdinalIgnoreCase)) return h;
            if (fallback == IntPtr.Zero) fallback = h;
        }
        return fallback;
    }

    /// <summary>
    /// Met une fenêtre au premier plan, même quand Windows le refuse à un programme en arrière-plan
    /// (bouton de la console pressé pendant un jeu) : on se rattache un instant à la file d'entrée
    /// de la fenêtre qui a le premier plan, ce qui lève le verrou.
    /// </summary>
    public static bool ForceForeground(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return false;
        ShowWindow(hwnd, IsIconic(hwnd) ? 9 : 5); // SW_RESTORE ou SW_SHOW
        if (SetForegroundWindow(hwnd) && GetForegroundWindow() == hwnd) return true;
        IntPtr current = GetForegroundWindow();
        uint theirs = current == IntPtr.Zero ? 0 : GetWindowThreadProcessId(current, out _);
        uint ours = GetCurrentThreadId();
        bool attached = theirs != 0 && theirs != ours && AttachThreadInput(ours, theirs, true);
        try
        {
            BringWindowToTop(hwnd);
            SetForegroundWindow(hwnd);
        }
        finally
        {
            if (attached) AttachThreadInput(ours, theirs, false);
        }
        if (GetForegroundWindow() == hwnd) return true;
        // Un appui simulé sur Alt compte comme une action de l'utilisateur
        SendKeys(0x12 /* VK_MENU */);
        SetForegroundWindow(hwnd);
        if (GetForegroundWindow() == hwnd) return true;
        // Dernier recours (premier plan tenu par une fenêtre d'application UWP, ex. celle du widget
        // Game Bar) : la bascule qu'utilise Alt+Tab
        SwitchToThisWindow(hwnd, true);
        return GetForegroundWindow() == hwnd;
    }

    [DllImport("user32.dll")]
    private static extern void SwitchToThisWindow(IntPtr hwnd, bool altTab);

    // ---------- Clavier simulé (raccourcis de Windows : Game Bar, mode Xbox…) ----------
    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT { public ushort Vk; public ushort Scan; public uint Flags; public uint Time; public IntPtr Extra; }
    // INPUT : type puis l'union (la plus grande, MOUSEINPUT, fait 32 octets en 64 bits)
    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT { public int Dx; public int Dy; public int Data; public uint Flags; public uint Time; public IntPtr Extra; }
    [StructLayout(LayoutKind.Explicit, Size = 40)]
    private struct INPUT { [FieldOffset(0)] public uint Type; [FieldOffset(8)] public KEYBDINPUT Key; [FieldOffset(8)] public MOUSEINPUT Mouse; }
    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint count, INPUT[] inputs, int size);

    /// <summary>Vrai si la fenêtre au premier plan appartient à un processus élevé (administrateur) : UIPI bloque alors SendInput.</summary>
    public static bool IsForegroundElevated()
    {
        IntPtr f = GetForegroundWindow();
        if (f == IntPtr.Zero) return false;
        uint pid = WindowProcessId(f);
        if (pid == 0 || pid == (uint)Environment.ProcessId) return false;
        // PROCESS_QUERY_INFORMATION (0x0400) est refusé (ERROR_ACCESS_DENIED = 5) si la cible est élevée et pas nous
        IntPtr h = OpenProcess(0x0400, false, pid);
        if (h != IntPtr.Zero) { CloseHandle(h); return false; }
        return Marshal.GetLastWin32Error() == 5;
    }

    /// <summary>Ouvre la Game Bar via son protocole Windows (contourne UIPI au-dessus d'un jeu administrateur).</summary>
    public static bool OpenGameBarUri()
    {
        try
        {
            Process.Start(new ProcessStartInfo("ms-gamebar://") { UseShellExecute = true });
            return true;
        }
        catch { return false; }
    }

    /// <summary>Appuie sur les touches dans l'ordre puis les relâche dans l'ordre inverse (ex. Windows + G).</summary>
    public static bool SendKeys(params ushort[] keys)
    {
        const uint KEYUP = 0x0002, EXTENDED = 0x0001;
        var inputs = new List<INPUT>();
        foreach (ushort k in keys) inputs.Add(Key(k, k == 0x5B ? EXTENDED : 0));
        foreach (ushort k in Enumerable.Reverse(keys)) inputs.Add(Key(k, KEYUP | (k == 0x5B ? EXTENDED : 0)));
        uint sent = SendInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf<INPUT>());
        return sent == inputs.Count;

        static INPUT Key(ushort vk, uint flags) => new() { Type = 1 /* INPUT_KEYBOARD */, Key = new KEYBDINPUT { Vk = vk, Flags = flags } };
    }

    /// <summary>Saisit une chaîne de caractères Unicode dans la fenêtre active (indépendant de l'agencement clavier).</summary>
    public static bool SendUnicodeText(string text)
    {
        if (string.IsNullOrEmpty(text)) return true;
        const uint KEYUP = 0x0002, UNICODE = 0x0004;
        var inputs = new INPUT[text.Length * 2];
        for (int i = 0; i < text.Length; i++)
        {
            ushort ch = text[i];
            inputs[i * 2] = new INPUT { Type = 1, Key = new KEYBDINPUT { Vk = 0, Scan = ch, Flags = UNICODE } };
            inputs[i * 2 + 1] = new INPUT { Type = 1, Key = new KEYBDINPUT { Vk = 0, Scan = ch, Flags = UNICODE | KEYUP } };
        }
        return SendInput((uint)inputs.Length, inputs, Marshal.SizeOf<INPUT>()) == inputs.Length;
    }

    // ---------- Souris simulée (mode souris à la manette, voir XInputPads) ----------
    public const uint MOUSE_MOVE = 0x0001, LEFT_DOWN = 0x0002, LEFT_UP = 0x0004, RIGHT_DOWN = 0x0008, RIGHT_UP = 0x0010,
        MIDDLE_DOWN = 0x0020, MIDDLE_UP = 0x0040, X_DOWN = 0x0080, X_UP = 0x0100, WHEEL = 0x0800, HWHEEL = 0x1000;

    /// <summary>Évènement de souris : déplacement relatif, bouton (data = 1 ou 2 pour les boutons X) ou molette (data = ±120).</summary>
    public static bool Mouse(uint flags, int dx = 0, int dy = 0, int data = 0)
    {
        var input = new INPUT { Type = 0 /* INPUT_MOUSE */, Mouse = new MOUSEINPUT { Dx = dx, Dy = dy, Data = data, Flags = flags } };
        return SendInput(1, new[] { input }, Marshal.SizeOf<INPUT>()) == 1;
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr hWnd, System.Text.StringBuilder name, int max);

    public static string WindowClass(IntPtr hwnd)
    {
        var sb = new System.Text.StringBuilder(128);
        GetClassName(hwnd, sb, sb.Capacity);
        return sb.ToString();
    }

    public static bool IsMinimized(IntPtr hwnd) => IsIconic(hwnd);

    /// <summary>
    /// Premier plan « à personne » : aucune fenêtre, une fenêtre masquée ou invisible (KanePlay qui vient
    /// de se fermer), ou le bureau. KaneMode, affiché, peut alors reprendre la main sans rien voler.
    /// </summary>
    public static bool IsOrphanForeground(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd) || !IsWindowVisible(hwnd)) return true;
        if (DwmGetWindowAttribute(hwnd, 14 /* DWMWA_CLOAKED */, out int cloaked, sizeof(int)) == 0 && cloaked != 0) return true;
        return IsDesktopShellClass(WindowClass(hwnd));
    }

    public const ushort VK_LWIN = 0x5B, VK_F11 = 0x7A, VK_TAB = 0x09, VK_MENU = 0x12, VK_SNAPSHOT = 0x2C,
        VK_RETURN = 0x0D, VK_ESCAPE = 0x1B, VK_LEFT = 0x25, VK_UP = 0x26, VK_RIGHT = 0x27, VK_DOWN = 0x28, VK_DELETE = 0x2E;

    // ---------- Mode Xbox (expérience plein écran) ----------
    [DllImport("api-ms-win-gaming-experience-l1-1-0.dll")]
    [return: MarshalAs(UnmanagedType.U1)]
    private static extern bool IsGamingFullScreenExperienceActive();

    /// <summary>
    /// Vrai si le mode Xbox (expérience plein écran de Windows 11) est actif. Dans ce mode,
    /// Windows relance l'application d'accueil dès qu'elle se ferme : il faut d'abord en sortir.
    /// </summary>
    public static bool FullScreenExperienceActive
    {
        get
        {
            try { return IsGamingFullScreenExperienceActive(); }
            catch (Exception e) when (e is DllNotFoundException or EntryPointNotFoundException) { return false; }
        }
    }

    // ---------- Alimentation ----------
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint SetThreadExecutionState(uint flags);
    [StructLayout(LayoutKind.Sequential)]
    private struct LASTINPUTINFO { public uint Size; public uint Time; }
    [DllImport("user32.dll")]
    private static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")]
    private static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetUserObjectInformation(IntPtr obj, int index, System.Text.StringBuilder value, uint size, out uint needed);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr RegisterPowerSettingNotification(IntPtr recipient, ref Guid setting, uint flags);
    [DllImport("user32.dll")]
    internal static extern bool UnregisterPowerSettingNotification(IntPtr handle);
    internal static readonly Guid ConsoleDisplayState = new("6FE69556-704A-47A0-8F24-C28D936FDA47");
    internal static IntPtr WatchDisplayPower(IntPtr hwnd)
    {
        Guid setting = ConsoleDisplayState;
        return RegisterPowerSettingNotification(hwnd, ref setting, 0 /* DEVICE_NOTIFY_WINDOW_HANDLE */);
    }
    internal static int? DisplayPowerState(IntPtr data)
    {
        if (data == IntPtr.Zero || Marshal.PtrToStructure<Guid>(data) != ConsoleDisplayState || Marshal.ReadInt32(data, 16) != 4) return null;
        return Marshal.ReadInt32(data, 20);
    }

    internal static bool KeepAwake(bool active) => SetThreadExecutionState(0x80000000u | (active ? 3u : 0u)) != 0;
    internal static uint IdleMilliseconds()
    {
        var info = new LASTINPUTINFO { Size = (uint)Marshal.SizeOf<LASTINPUTINFO>() };
        return GetLastInputInfo(ref info) ? unchecked((uint)Environment.TickCount - info.Time) : 0;
    }
    internal static bool InteractiveDesktop()
    {
        IntPtr desktop = OpenInputDesktop(0, false, 0x0001 /* DESKTOP_READOBJECTS */);
        if (desktop == IntPtr.Zero) return false;
        try
        {
            var name = new System.Text.StringBuilder(256);
            return GetUserObjectInformation(desktop, 2 /* UOI_NAME */, name, 512, out _) && name.ToString().Equals("Default", StringComparison.OrdinalIgnoreCase);
        }
        finally { CloseDesktop(desktop); }
    }
    internal static bool ResetIdle()
    {
        var input = new INPUT { Type = 0, Mouse = new MOUSEINPUT { Flags = MOUSE_MOVE } };
        return SendInput(1, new[] { input }, Marshal.SizeOf<INPUT>()) == 1;
    }

    [DllImport("powrprof.dll", SetLastError = true)]
    private static extern bool SetSuspendState(bool hibernate, bool forceCritical, bool disableWakeEvent);
    [DllImport("powrprof.dll")]
    private static extern bool GetPwrCapabilities(byte[] capabilities);
    [DllImport("user32.dll")]
    private static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    /// <summary>
    /// Veille moderne (S0 Low Power Idle, champ AoAc de SYSTEM_POWER_CAPABILITIES) : la plupart des
    /// consoles portables. La veille classique (S3) n'y existe pas ; éteindre l'écran y endort le PC,
    /// comme un appui sur le bouton d'alimentation.
    /// </summary>
    public static bool ModernStandby
    {
        get
        {
            var caps = new byte[76];
            return GetPwrCapabilities(caps) && caps[20] != 0;
        }
    }

    private static void ScreenOff(IntPtr hwnd)
    {
        const uint WM_SYSCOMMAND = 0x0112;
        const int SC_MONITORPOWER = 0xF170;
        SendMessage(hwnd, WM_SYSCOMMAND, (IntPtr)SC_MONITORPOWER, (IntPtr)2);
    }

    /// <summary>Veille, redémarrage ou arrêt. Renvoie faux si l'action est inconnue.</summary>
    public static bool Power(string action, IntPtr hwnd = default)
    {
        Log.Write($"Alimentation : {action}");
        switch (action)
        {
            case "sleep":
                if (ModernStandby && hwnd != IntPtr.Zero)
                {
                    Log.Write("Veille moderne : extinction de l'écran");
                    ScreenOff(hwnd);
                }
                else if (!SetSuspendState(false, false, false))
                {
                    Log.Write($"Veille refusée (code {Marshal.GetLastWin32Error()}) : extinction de l'écran");
                    if (hwnd != IntPtr.Zero) ScreenOff(hwnd);
                }
                return true;
            case "restart":
                Process.Start(new ProcessStartInfo("shutdown.exe", "/r /t 0") { CreateNoWindow = true, UseShellExecute = false });
                return true;
            case "shutdown":
                Process.Start(new ProcessStartInfo("shutdown.exe", "/s /hybrid /t 0") { CreateNoWindow = true, UseShellExecute = false });
                return true;
            default:
                return false;
        }
    }

    /// <summary>
    /// S'assure que le bureau Windows est chargé : en mode Xbox, l'Explorateur (le bureau)
    /// peut ne pas tourner ; le relancer le réaffiche.
    /// </summary>
    /// <summary>Un programme de ce nom tourne-t-il (hors PID ignorés) ? Utilise EnumProcesses + PathCache.</summary>
    public static bool ProcessRunning(string name, IReadOnlySet<uint>? ignorePids = null)
    {
        if (string.IsNullOrEmpty(name)) return false;
        string needle = "\\" + name + ".exe";
        uint self = (uint)Environment.ProcessId;
        lock (PathLock)
        {
            int count = SnapshotPidsLocked();
            if (count > 0)
            {
                bool found = false;
                AlivePids.Clear();
                for (int i = 0; i < count; i++)
                {
                    uint pid = _pids[i];
                    if (pid == self || pid <= 4) continue;
                    AlivePids.Add(pid);
                    if (!PathCache.TryGetValue(pid, out string? path)) PathCache[pid] = path = ProcessPath(pid);
                    if (!found && (ignorePids == null || !ignorePids.Contains(pid))
                        && path != null && path.EndsWith(needle, StringComparison.OrdinalIgnoreCase))
                        found = true;
                }
                PrunePathCacheLocked();
                return found;
            }
        }
        var list = Process.GetProcessesByName(name);
        bool any = false;
        foreach (var p in list)
        {
            if (ignorePids == null || !ignorePids.Contains((uint)p.Id)) any = true;
            p.Dispose();
        }
        return any;
    }

    public static void EnsureDesktop()
    {
        if (ProcessRunning("explorer")) return;
        Log.Write("Bureau absent : démarrage de l'Explorateur");
        Process.Start(new ProcessStartInfo("explorer.exe") { UseShellExecute = true });
    }

    // ---------- Événement système de changement de premier plan (SetWinEventHook) ----------
    public delegate void WinEventDelegate(IntPtr hWinEventHook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint dwEventThread, uint dwmsEventTime);
    [DllImport("user32.dll")]
    private static extern IntPtr SetWinEventHook(uint eventMin, uint eventMax, IntPtr hmodWinEventProc, WinEventDelegate lpfnWinEventProc, uint idProcess, uint idThread, uint dwFlags);
    [DllImport("user32.dll")]
    public static extern bool UnhookWinEvent(IntPtr hWinEventHook);

    /// <summary>S'abonne aux changements de fenêtre active (EVENT_SYSTEM_FOREGROUND) sans polling.</summary>
    public static IntPtr WatchForegroundChanges(WinEventDelegate callback) =>
        SetWinEventHook(0x0003 /* EVENT_SYSTEM_FOREGROUND */, 0x0003, IntPtr.Zero, callback, 0, 0, 0 /* WINEVENT_OUTOFCONTEXT */);

    // ---------- Objet « job » : l'hôte Node s'arrête avec l'app ----------
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string? name);
    [DllImport("kernel32.dll")]
    private static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int length);
    [DllImport("kernel32.dll")]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS { public ulong a, b, c, d, e, f; }
    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    private const uint KillOnJobClose = 0x2000;
    // Les jeux lancés par l'hôte ne font pas partie du job : fermer KaneMode ne les ferme pas.
    private const uint SilentBreakawayOk = 0x1000;
    private static IntPtr _job;

    public static void TieToApp(Process process)
    {
        if (_job == IntPtr.Zero)
        {
            _job = CreateJobObject(IntPtr.Zero, null);
            var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = KillOnJobClose | SilentBreakawayOk;
            SetInformationJobObject(_job, 9 /* JobObjectExtendedLimitInformation */, ref info, Marshal.SizeOf(info));
        }
        AssignProcessToJobObject(_job, process.Handle);
    }
}
