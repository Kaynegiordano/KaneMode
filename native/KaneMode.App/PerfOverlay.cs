using System.Globalization;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Shapes;

namespace KaneMode;

/// <summary>
/// Surimpression des performances façon SteamOS, au-dessus du jeu lancé depuis KaneMode. Niveau choisi
/// dans l'accès rapide (Performance), gardé par l'hôte (GET /api/overlay) : 0 rien, 1 images/s, 2 une
/// ligne, 3 détaillé, 4 détaillé avec le graphique de la dernière minute. Petite fenêtre en haut à
/// gauche, toujours au-dessus, transparente aux clics, jamais activée (même modèle que CursorOverlay).
/// Les jeux en plein écran exclusif passent au-dessus d'elle : la plupart utilisent aujourd'hui une
/// fenêtre sans bordure.
/// </summary>
public sealed class PerfOverlay : IDisposable
{
    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
    private static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int index);
    [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")]
    private static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int index, IntPtr value);
    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [StructLayout(LayoutKind.Sequential)]
    private struct SYSTEM_POWER_STATUS { public byte AcLineStatus, BatteryFlag, BatteryLifePercent, SystemStatusFlag; public int BatteryLifeTime, BatteryFullLifeTime; }
    [DllImport("kernel32.dll")]
    private static extern bool GetSystemPowerStatus(out SYSTEM_POWER_STATUS status);

    private static readonly HttpClient Http = new() { Timeout = TimeSpan.FromSeconds(2) };
    private static readonly CultureInfo Fr = CultureInfo.CurrentCulture;
    private static readonly FontFamily SegoeUi = new("Segoe UI");
    private const int HistorySize = 60;

    private readonly Func<string?> _hostUrl;
    private readonly Func<bool> _gameInFront;
    private readonly System.Windows.Threading.DispatcherTimer _timer = new() { Interval = TimeSpan.FromSeconds(1) };
    private readonly Queue<int> _fps = new(); // images/s, ou utilisation du GPU sans source d'images/s
    private bool _graphGpu;
    private Window? _window;
    private StackPanel? _rows;
    private readonly TextBlock[] _rowBlocks = new TextBlock[4];
    private StackPanel? _graphPanel;
    private Polyline? _graphLine;
    private TextBlock? _graphLegend;
    private IntPtr _hwnd;
    private IntPtr _lastTopmostFront;
    private bool _shown, _busy, _preview, _gameRunning, _disabledForCurrentFocus;
    private int _level;

    /// <param name="hostUrl">Adresse de l'hôte (null tant qu'il n'est pas prêt).</param>
    /// <param name="gameInFront">Un jeu lancé depuis KaneMode tourne et KaneMode n'est pas devant.</param>
    public PerfOverlay(Func<string?> hostUrl, Func<bool> gameInFront)
    {
        _hostUrl = hostUrl;
        _gameInFront = gameInFront;
        _timer.Tick += async (_, _) => await Tick();
    }

    /// <summary>Démarre ou arrête complètement la minuterie selon qu'un jeu est suivi ou non.</summary>
    public void SetGameRunning(bool running)
    {
        if (running == _gameRunning) return;
        _gameRunning = running;
        if (!running)
        {
            _disabledForCurrentFocus = false;
            _timer.Stop();
            Hide();
            _fps.Clear();
            return;
        }
        _disabledForCurrentFocus = false;
        if (!_timer.IsEnabled) _timer.Start();
    }

    /// <summary>Réactive une sonde ponctuelle au retour vers le jeu (ex. après passage par l'accès rapide KaneMode).</summary>
    public void ProbeAfterReturn()
    {
        if (!_gameRunning) return;
        _disabledForCurrentFocus = false;
        if (!_timer.IsEnabled) _timer.Start();
    }

    /// <summary>Mise à jour immédiate du niveau (depuis le widget Game Bar ou l'interface), sans attendre le prochain tick.</summary>
    public void SetLevel(int level)
    {
        _level = Math.Clamp(level, 0, 4);
        if (_level == 0)
        {
            _disabledForCurrentFocus = true;
            _timer.Stop();
            Hide();
            _fps.Clear();
            return;
        }
        _disabledForCurrentFocus = false;
        if (_gameRunning)
        {
            if (!_timer.IsEnabled) _timer.Start();
            _ = Tick();
        }
    }

    private async Task Tick()
    {
        if (_busy) return;
        if (!_gameRunning) { _timer.Stop(); Hide(); _fps.Clear(); return; }
        if (!_gameInFront() || !Native.InteractiveDesktop())
        {
            Hide();
            _fps.Clear();
            // Tant que KaneMode est devant (ou verrouillé) et que le niveau vaut 0, inutile de tourner chaque seconde
            if (_level == 0) _timer.Stop();
            return;
        }
        if (_disabledForCurrentFocus)
        {
            _timer.Stop();
            return;
        }
        string? url = _hostUrl();
        if (url == null) return;
        _busy = true;
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Get, url + "/api/overlay");
            req.Headers.Add("X-KaneMode", "1");
            using var res = await Http.SendAsync(req);
            if (!res.IsSuccessStatusCode) { Hide(); return; }
            using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync());
            var root = doc.RootElement;
            _level = root.TryGetProperty("level", out var l) && l.TryGetInt32(out int n) ? Math.Clamp(n, 0, 4) : 0;
            // Surimpression désactivée (niveau 0) : coupe la minuterie jusqu'au prochain retour d'accès rapide ou changement widget
            if (_level == 0)
            {
                _disabledForCurrentFocus = true;
                _timer.Stop();
                Hide();
                _fps.Clear();
                return;
            }
            if (!_gameInFront()) { Hide(); _fps.Clear(); return; }
            Paint(root);
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or JsonException or InvalidOperationException) { Hide(); }
        finally { _busy = false; }
    }

    // ------------------------------------------------------------------ mesures
    private static double? Num(JsonElement o, string obj, string key) =>
        o.TryGetProperty(obj, out var p) && p.ValueKind == JsonValueKind.Object && p.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.Number ? v.GetDouble() : null;
    private static bool? Bool(JsonElement o, string obj, string key) =>
        o.TryGetProperty(obj, out var p) && p.ValueKind == JsonValueKind.Object && p.TryGetProperty(key, out var v) && v.ValueKind is JsonValueKind.True or JsonValueKind.False ? v.GetBoolean() : null;
    private static string F0(double v) => Math.Round(v).ToString("0", Fr);
    private static string F1(double v) => v.ToString("0.0", Fr);
    private static string Join(params string?[] parts) => string.Join(" · ", parts.Where(p => !string.IsNullOrEmpty(p)));

    private void Paint(JsonElement r)
    {
        double? fps = Num(r, "gpu", "fps"), gpuUse = Num(r, "gpu", "gpuUsage"), gpuTemp = Num(r, "gpu", "gpuTemp"),
            gpuPower = Num(r, "gpu", "gpuPower"), gpuClock = Num(r, "gpu", "gpuClock"),
            cpuLoad = Num(r, "live", "load"), cpuMhz = Num(r, "live", "mhz"), watts = Num(r, "live", "watts");
        bool discharging = Bool(r, "live", "discharging") == true;
        int? battery = null;
        if (GetSystemPowerStatus(out var ps) && ps.BatteryLifePercent <= 100 && (ps.BatteryFlag & 128) == 0) battery = ps.BatteryLifePercent;

        // Images/s : seul le pilote AMD les donne (« — » quand aucun jeu 3D n'est devant). Sans source
        // (NVIDIA, Intel), pas de compteur figé : le GPU et le processeur prennent sa place.
        // Quand AFMF est actif en jeu, ADLX remonte les images rendues : on affiche le débit effectif ×2.
        bool hasFps = !(r.TryGetProperty("fps", out var src) && src.ValueKind == JsonValueKind.False);
        bool afmf = r.TryGetProperty("afmf", out var af) && af.ValueKind == JsonValueKind.True;
        double? effectiveFps = hasFps && fps is double raw && afmf && raw >= 12 ? raw * 2 : fps;
        if (hasFps == _graphGpu) { _fps.Clear(); _graphGpu = !hasFps; }
        double? sample = hasFps ? effectiveFps : gpuUse;
        if (sample is double f) { _fps.Enqueue((int)Math.Round(f)); while (_fps.Count > HistorySize) _fps.Dequeue(); }
        string? fpsText = !hasFps ? null : fps is double v
            ? (afmf && v >= 12 ? (_level >= 3 ? $"{F0(v * 2)} ({F0(v)}×2)" : $"{F0(v * 2)} ×2") : F0(v))
            : "—";
        string? bat = battery is int b ? $"{b} %" : null;
        string? drain = discharging && watts is double w ? $"{F1(w)} W" : null;

        Ensure();
        int usedRows = 0;
        void AddRow(params (string? Label, string? Value)[] pairs)
        {
            if (usedRows >= _rowBlocks.Length) return;
            UpdateRow(_rowBlocks[usedRows++], pairs);
        }

        switch (_level)
        {
            case 1:
                if (fpsText != null) AddRow(("FPS", fpsText));
                else AddRow(("GPU", gpuUse is double g1 ? $"{F0(g1)} %" : "—"), ("CPU", cpuLoad is double c1 ? $"{F0(c1)} %" : null));
                break;
            case 2:
                AddRow(("FPS", fpsText),
                    ("GPU", gpuUse is double g ? $"{F0(g)} %" : null),
                    ("CPU", cpuLoad is double c ? $"{F0(c)} %" : null),
                    (null, drain),
                    ("BAT", bat));
                break;
            default:
                if (fpsText != null) AddRow(("FPS", fpsText));
                AddRow(("GPU", Join(gpuUse is double g3 ? $"{F0(g3)} %" : null, gpuTemp is double t ? $"{F0(t)} °C" : null,
                    gpuClock is double ck ? $"{F0(ck)} MHz" : null, gpuPower is double gp ? $"{F1(gp)} W" : null)));
                AddRow(("CPU", Join(cpuLoad is double c3 ? $"{F0(c3)} %" : null, cpuMhz is double m ? $"{F1(m / 1000)} GHz" : null)));
                if (bat != null || drain != null) AddRow(("BAT", Join(bat, drain ?? (discharging ? null : "⚡"))));
                break;
        }
        for (int i = usedRows; i < _rowBlocks.Length; i++)
            _rowBlocks[i].Visibility = Visibility.Collapsed;

        if (_graphPanel != null)
        {
            if (_level == 4)
            {
                _graphPanel.Visibility = Visibility.Visible;
                UpdateGraph();
            }
            else
            {
                _graphPanel.Visibility = Visibility.Collapsed;
            }
        }
        Show();
    }

    // ------------------------------------------------------------------ dessin
    private static readonly Brush LabelBrush = Frozen(Color.FromRgb(0x8F, 0xD3, 0xFF));
    private static readonly Brush ValueBrush = Frozen(Colors.White);
    private static readonly Brush GraphBrush = Frozen(Color.FromRgb(0x5B, 0xE5, 0x8A));
    private static readonly Brush GridBrush = Frozen(Color.FromArgb(0x40, 0xFF, 0xFF, 0xFF));
    private static readonly Brush GraphBgBrush = Frozen(Color.FromArgb(0x26, 0xFF, 0xFF, 0xFF));
    private static readonly Brush PanelBgBrush = Frozen(Color.FromArgb(0xB4, 0x0B, 0x0E, 0x14));
    private static Brush Frozen(Color c) { var b = new SolidColorBrush(c); b.Freeze(); return b; }

    private static TextBlock CreateRowBlock() => new()
    {
        FontFamily = SegoeUi,
        FontSize = 13,
        FontWeight = FontWeights.SemiBold,
        Margin = new Thickness(0, 1, 0, 1),
        Visibility = Visibility.Collapsed,
    };

    /// <summary>Met à jour un TextBlock existant sans recréer le contrôle ni vider le StackPanel.</summary>
    private static void UpdateRow(TextBlock text, params (string? Label, string? Value)[] pairs)
    {
        text.Inlines.Clear();
        bool first = true;
        foreach (var (label, value) in pairs)
        {
            if (string.IsNullOrEmpty(value)) continue;
            if (!first) text.Inlines.Add(new System.Windows.Documents.Run("   "));
            first = false;
            if (!string.IsNullOrEmpty(label)) text.Inlines.Add(new System.Windows.Documents.Run(label + " ") { Foreground = LabelBrush, FontSize = 11 });
            text.Inlines.Add(new System.Windows.Documents.Run(value) { Foreground = ValueBrush });
        }
        text.Visibility = first ? Visibility.Collapsed : Visibility.Visible;
    }

    /// <summary>Met à jour en place la Polyline du graphique 1 min (zéro reconstruction de Canvas/Brush).</summary>
    private void UpdateGraph()
    {
        const double W = 180, H = 40;
        var line = _graphLine!;
        var legend = _graphLegend!;
        var pts = line.Points;
        pts.Clear();
        int count = _fps.Count;
        if (count > 1)
        {
            int max = int.MinValue, min = int.MaxValue;
            foreach (int v in _fps) { if (v > max) max = v; if (v < min) min = v; }
            // Échelle resserrée autour des valeurs (au moins 20 i/s de haut) : les baisses se voient
            double top = Math.Max(max + 5, min + 20), bottom = Math.Max(0, Math.Min(min - 5, top - 20));
            if (_graphGpu) { top = 100; bottom = 0; }
            int i = 0;
            foreach (int v in _fps)
            {
                pts.Add(new Point(W - (count - 1 - i) * (W / (HistorySize - 1)), H - 2 - (H - 4) * (v - bottom) / (top - bottom)));
                i++;
            }
            string unit = _graphGpu ? " %" : "";
            UpdateRow(legend, (_graphGpu ? "GPU" : null, _graphGpu ? "1 min" : null), ("MIN", min.ToString(Fr) + unit), ("MAX", max.ToString(Fr) + unit));
        }
        else
        {
            legend.Visibility = Visibility.Collapsed;
        }
    }

    private void Ensure()
    {
        if (_window != null) return;
        _rows = new StackPanel();
        for (int i = 0; i < _rowBlocks.Length; i++)
        {
            _rowBlocks[i] = CreateRowBlock();
            _rows.Children.Add(_rowBlocks[i]);
        }

        const double W = 180, H = 40;
        var canvas = new Canvas { Width = W, Height = H, Background = GraphBgBrush };
        canvas.Children.Add(new System.Windows.Shapes.Line { X1 = 0, X2 = W, Y1 = H / 2, Y2 = H / 2, Stroke = GridBrush, StrokeThickness = 1 });
        _graphLine = new Polyline { Stroke = GraphBrush, StrokeThickness = 1.5, StrokeLineJoin = PenLineJoin.Round, Points = new PointCollection(HistorySize) };
        canvas.Children.Add(_graphLine);
        _graphLegend = CreateRowBlock();
        _graphPanel = new StackPanel { Margin = new Thickness(0, 4, 0, 0), Visibility = Visibility.Collapsed };
        _graphPanel.Children.Add(canvas);
        _graphPanel.Children.Add(_graphLegend);
        _rows.Children.Add(_graphPanel);

        _window = new Window
        {
            SizeToContent = SizeToContent.WidthAndHeight,
            WindowStyle = WindowStyle.None, AllowsTransparency = true, Background = Brushes.Transparent,
            ShowInTaskbar = false, ShowActivated = false, Topmost = true, Focusable = false, IsHitTestVisible = false,
            Title = "KaneMode · Performances",
            Left = 12, Top = 12,
            Content = new Border
            {
                Background = PanelBgBrush,
                CornerRadius = new CornerRadius(6),
                Padding = new Thickness(10, 6, 10, 6),
                Child = _rows,
            },
        };
        _window.SourceInitialized += (_, _) =>
        {
            _hwnd = new WindowInteropHelper(_window).Handle;
            MakeInert();
            HwndSource.FromHwnd(_hwnd)?.AddHook((IntPtr h, int msg, IntPtr w, IntPtr l, ref bool handled) =>
            {
                if (msg == 0x0021 /* WM_MOUSEACTIVATE */) { handled = true; return new IntPtr(3 /* MA_NOACTIVATE */); }
                if (msg == 0x0084 /* WM_NCHITTEST */) { handled = true; return new IntPtr(-1 /* HTTRANSPARENT */); }
                return IntPtr.Zero;
            });
        };
    }

    private void Show()
    {
        if (_window == null || _preview) return;
        IntPtr front = Native.GetForegroundWindow();
        bool justShown = false;
        if (!_shown)
        {
            // Le jeu garde le premier plan (une fenêtre qui apparaît peut le prendre)
            _window.Show();
            MakeInert();
            if (Native.GetForegroundWindow() == _hwnd && front != IntPtr.Zero) Native.Activate(front);
            _shown = true;
            justShown = true;
            Log.Write($"Surimpression des performances affichée (niveau {_level})");
        }
        // Ne réaffirme HWND_TOPMOST qu'à l'apparition ou au changement de fenêtre active (évite un SetWindowPos inutile chaque seconde)
        if (_hwnd != IntPtr.Zero && (justShown || front != _lastTopmostFront))
        {
            _lastTopmostFront = front;
            const uint NOMOVE = 0x2, NOSIZE = 0x1, NOACTIVATE = 0x10;
            SetWindowPos(_hwnd, new IntPtr(-1), 0, 0, 0, 0, NOMOVE | NOSIZE | NOACTIVATE);
        }
    }

    private void Hide()
    {
        if (!_shown || _window == null) return;
        _window.Hide();
        _shown = false;
        _lastTopmostFront = IntPtr.Zero;
    }

    /// <summary>Transparente aux clics, sans activation, hors de Alt+Tab (WPF peut retoucher ces styles).</summary>
    private void MakeInert()
    {
        if (_hwnd == IntPtr.Zero) return;
        const long TRANSPARENT = 0x20, TOOLWINDOW = 0x80, LAYERED = 0x80000, NOACTIVATE = 0x8000000;
        long ex = (long)GetWindowLongPtr(_hwnd, -20);
        long want = ex | TRANSPARENT | TOOLWINDOW | LAYERED | NOACTIVATE;
        if (want != ex) SetWindowLongPtr(_hwnd, -20, new IntPtr(want));
    }

    /// <summary>
    /// Vérification sans écran : dessine la surimpression d'un niveau dans une image PNG, avec des mesures
    /// données en JSON (même forme que GET /api/overlay), sans rien afficher.
    /// </summary>
    public static void Preview(int level, string json, string png)
    {
        var o = new PerfOverlay(() => null, () => false) { _preview = true, _level = Math.Clamp(level, 1, 4) };
        o._timer.Stop();
        for (int i = 0; i < HistorySize - 1; i++) o._fps.Enqueue(52 + (int)(8 * Math.Sin(i / 5.0)));
        using (var doc = JsonDocument.Parse(json)) o.Paint(doc.RootElement);
        var content = (FrameworkElement)o._window!.Content;
        o._window.Content = null;
        content.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity));
        content.Arrange(new Rect(content.DesiredSize));
        content.UpdateLayout();
        var bmp = new System.Windows.Media.Imaging.RenderTargetBitmap((int)Math.Ceiling(content.ActualWidth * 2), (int)Math.Ceiling(content.ActualHeight * 2), 192, 192, PixelFormats.Pbgra32);
        bmp.Render(content);
        var enc = new System.Windows.Media.Imaging.PngBitmapEncoder();
        enc.Frames.Add(System.Windows.Media.Imaging.BitmapFrame.Create(bmp));
        using var f = System.IO.File.Create(png);
        enc.Save(f);
        o._window.Close();
    }

    public void Dispose() { _timer.Stop(); Hide(); _window?.Close(); _window = null; _hwnd = IntPtr.Zero; }
}
