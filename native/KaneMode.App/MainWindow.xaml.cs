using System.Diagnostics;
using System.Text.Json;
using System.Windows;
using System.Windows.Input;
using System.Windows.Interop;
using Microsoft.Web.WebView2.Core;
using Microsoft.Win32;

namespace KaneMode;

/// <summary>
/// Fenêtre plein écran qui affiche l'interface KaneMode (dossier ui\) dans WebView2.
/// L'interface parle à l'app par window.chrome.webview.postMessage pour ce qu'une page web
/// ne peut pas faire : retour au bureau, veille, redémarrage, extinction.
/// </summary>
public partial class MainWindow : Window
{
    public const string WindowTitle = "KaneMode";

    private HostProcess _host = new();
    // Menu ou accès rapide ouvert par-dessus une autre fenêtre (KanePlay) : on y retourne en le fermant
    private IntPtr _returnTo;
    // Boutons dédiés de la ROG Ally et ce qu'ils font (réglés dans Paramètres > Console portable)
    private readonly AllyButtons _buttons = new();
    private readonly XInputPads _pads;
    // Une seule manette Xbox pour les jeux (ViGEmBus + HidHide), manette de la console ignorée en mode télé
    private readonly VirtualXbox _xbox;
    private long _kanePlayCheckedAt = -10000;
    private bool _kanePlayRunning;
    private readonly CursorOverlay _cursor = new();
    // Surimpression des performances au-dessus du jeu (niveau choisi dans l'accès rapide)
    private readonly PerfOverlay _perf;
    // Clavier virtuel système pilotable à la manette au-dessus de n'importe quelle fenêtre
    private readonly OverlayKeyboard _osk = new();
    private IntPtr _hwnd; // fenêtre principale, lue par le fil des manettes
    private Dictionary<string, string> _buttonActions = new() { ["cc"] = "taskview", ["ac"] = "gamebar", ["ac-hold"] = "home" };
    private bool _blockAsusPrompt = true;
    private bool _ready;
    private string _displayId = "";
    private bool _failed;
    private readonly IdleProtection _idleProtection = new();
    private readonly System.Windows.Threading.DispatcherTimer _idleTimer = new() { Interval = TimeSpan.FromSeconds(5) };
    private bool _preventIdleLock = true, _idleSuspended, _sessionLocked;
    private IntPtr _displayPowerNotification;
    private IntPtr _fgHook;
    private Native.WinEventDelegate? _fgHookProc;
    private int _fgSeq;
    private readonly ForegroundHandoff _externalOpen = new();
    private long _systemOverlayUntil;
    private long _widgetVisibleUntil;
    private volatile bool _widgetVisible;
    private volatile bool _wasDeactivated;
    private (string Id, HashSet<IntPtr> Before, HashSet<IntPtr> BeforeAll, bool DirectPads, string PadMode, PadProfile? PadProfile)? _preparedLaunch;
    private void BeginExternalOpen(string? id, bool directPads = false, string padMode = "auto", PadProfile? padProfile = null)
    {
        bool isNormalGame = !string.IsNullOrEmpty(id) && !id.StartsWith("launcher:") && !id.StartsWith("rom:");
        _preparedLaunch = !string.IsNullOrEmpty(id) && !id.StartsWith("launcher:") ? (id, new HashSet<IntPtr>(Native.VisibleWindows()), new HashSet<IntPtr>(Native.VisibleTopAndModalWindows()), directPads, padMode, padProfile) : null;
        _externalOpen.Begin();
        _xbox.SetGameProfile(isNormalGame ? padProfile : null);
        _xbox.SetGameLaunching(isNormalGame && !directPads);
        _xbox.Wake();
        // Le mode souris est global : une boutique ou une fenêtre de connexion ne le coupe pas.
        _returnTo = IntPtr.Zero;
        StopForegroundWatch();
        StopInsisting();
        DropLaunchCover();
        Native.GiveForeground(null);
    }

    private void UpdateIdleProtection()
    {
        IntPtr front = Native.GetForegroundWindow();
        bool owned = front != IntPtr.Zero && (front == _hwnd || Native.WindowProcessId(front) == (uint)Environment.ProcessId
            || Native.WindowTitle(front) == KanePlayTitle || Native.IsProcessWindow(front, "KanePlay")
            || (_game != null && (_game.Window == front || _game.Pushed.Contains(front))));
        _idleProtection.Update(_preventIdleLock && _ready && !_closing && !_idleSuspended && !_sessionLocked && owned);
    }

    private void OnSessionSwitch(object? sender, SessionSwitchEventArgs e)
    {
        if (e.Reason != SessionSwitchReason.SessionLock && e.Reason != SessionSwitchReason.SessionUnlock) return;
        Dispatcher.BeginInvoke(() => { _sessionLocked = e.Reason == SessionSwitchReason.SessionLock; _pads.PauseMouse(_sessionLocked || _idleSuspended); UpdateIdleProtection(); });
    }

    private static readonly string[] Args = Environment.GetCommandLineArgs();

    public MainWindow()
    {
        InitializeComponent();
        // Développement : --windowed ouvre une fenêtre normale au lieu du plein écran.
        if (Args.Contains("--windowed"))
        {
            WindowStyle = WindowStyle.SingleBorderWindow;
            ResizeMode = ResizeMode.CanResize;
            WindowState = WindowState.Normal;
            Width = 1280;
            Height = 800;
        }
        Loaded += async (_, _) => await StartAsync();
        _host.Crashed += code => Dispatcher.BeginInvoke(() => OnHostCrashed(code));
        SourceInitialized += (_, _) =>
        {
            _hwnd = new WindowInteropHelper(this).Handle;
            HwndSource.FromHwnd(_hwnd)?.AddHook(WndProc);
            _displayPowerNotification = Native.WatchDisplayPower(_hwnd);
            _fgHookProc = (_, _, _, _, _, _, _) => Interlocked.Increment(ref _fgSeq);
            _fgHook = Native.WatchForegroundChanges(_fgHookProc);
        };
        // Manettes XInput lues par l'app tant que KaneMode a la main (voir XInputPads), et mode souris
        _pads = new XInputPads(PadFocus)
        {
            OverlayInterceptor = (b, lx, ly) => _osk.HandlePad(b, lx, ly),
            OverlayActive = () => _osk.IsOpen,
        };
        _osk.VisibilityChanged += open => { if (_ready && !_webSuspended) Post(new { type = "system-osk", open }); };
        _xbox = new VirtualXbox(_pads.Hid, XboxUse, (dx, dy) => Native.Mouse(Native.MOUSE_MOVE, dx, dy, 0))
        {
            IsXboxExperience = () => Native.FullScreenExperienceActive,
            IsAllyDevice = () => _buttons.IsAllyDevice,
            IsGameSessionActive = () => _game != null || _externalOpen.Active,
        };
        _xbox.OnPadsCycled = why =>
        {
            _pads.NotifyDeviceChange();
            if (_buttons.IsAllyDevice && _xbox.BuiltinOn)
            {
                // OrdreManettes coupe xinputhid (MI_05) ~4 s puis le rallume : on réaffirme le Mode Manette Xbox
                // pendant et juste après sa réénumération pour empêcher Armoury Crate SE d'imposer le Mode Bureau.
                foreach (int delay in new[] { 600, 2200, 5500, 8500 })
                    _buttons.ScheduleEnsureGamepadMode(delay, fullInit: delay == 5500, reason: delay == 5500 ? why : null, throttleMs: 0);
            }
        };
        _buttons.ShouldForceGamepadMode = () => _xbox.BuiltinOn && !_closing;
        _buttons.HardwareDetected += () => _pads.SetBackgroundRaw(true);
        _perf = new PerfOverlay(() => _ready ? _host.Url : null, () => _game is { Seen: true, Cover: false } && Native.GetForegroundWindow() != _hwnd);
        _pads.Changed += json => Dispatcher.BeginInvoke(() => { if (_webSuspended || _uiBgPaused) return; try { Core?.PostWebMessageAsJson("{\"type\":\"xpad\",\"pads\":" + json + "}"); } catch (InvalidOperationException) { } });
        _pads.BatteryChanged += json => Dispatcher.BeginInvoke(() => { if (_webSuspended || _uiBgPaused) return; try { Core?.PostWebMessageAsJson("{\"type\":\"pad-battery\",\"pads\":" + json + "}"); } catch (InvalidOperationException) { } });
        _pads.MouseDiagnosticChanged += json => Dispatcher.BeginInvoke(() => { if (_webSuspended || _uiBgPaused) return; try { Core?.PostWebMessageAsJson(json); } catch (InvalidOperationException) { } });
        _pads.Reclaim += () => Dispatcher.BeginInvoke(ReclaimForeground);
        _pads.Knock += () => Dispatcher.BeginInvoke(LogPadKnock);
        _pads.QuitRequested += (how, full) => Dispatcher.BeginInvoke(() => QuitEmulatedGame(how, full));
        _pads.ShortcutTriggered += (action, reason) => Dispatcher.BeginInvoke(() => OnPadShortcut(action, reason));
        _pads.MouseModeChanged += on => Dispatcher.BeginInvoke(() =>
        {
            _cursor.Set(on); // curseur de KaneMode quand Windows cache le sien (mode Xbox)
            if (_ready && !_webSuspended) Post(new { type = "mouse-mode", on });
        });
        Activated += (_, _) => OnActivated();
        // KaneMode quitte le premier plan (jeu, Game Bar, bureau) : l'interface le signale à l'hôte, et
        // WebView2 passe en veille/mémoire réduite s'il y reste derrière un jeu (voir SuspendWebViewAsync).
        // Protégé contre les oscillations de focus en Xbox FSE pendant l'intro de démarrage (#boot).
        Deactivated += (_, _) =>
        {
            _wasDeactivated = true;
            _externalOpen.Observe(false);
            UpdateIdleProtection();
            _perf.ProbeAfterReturn();
            if (!_ready) return;
            bool startupGrace = _game == null && !_kanePlayOpen && !_externalOpen.Active && Environment.TickCount64 - _readyAt < 15000;
            IntPtr fg = Native.GetForegroundWindow();
            bool stillOurs = fg == Hwnd || (fg != IntPtr.Zero && Native.RootWindow(fg) == Hwnd);
            if (startupGrace || stillOurs) return;
            if (!_webSuspended) Post(new { type = "background" });
            _lighten.Stop();
            _lighten.Start();
        };
        _lighten.Tick += (_, _) => { _lighten.Stop(); _ = SuspendWebViewAsync(); };
        // WebView2 libéré dès le début de la fermeture : sinon, la fenêtre qui se masque le sollicite alors
        // que son moteur s'arrête, et KaneMode plantait en se fermant (violation d'accès). Plus aucun
        // message ne lui est envoyé ensuite (Deactivated arrivait après et levait ObjectDisposedException).
        Closing += (_, _) => { _closing = true; _idleTimer.Stop(); _idleProtection.Dispose(); if (_fgHook != IntPtr.Zero) { Native.UnhookWinEvent(_fgHook); _fgHook = IntPtr.Zero; } if (_displayPowerNotification != IntPtr.Zero) { Native.UnregisterPowerSettingNotification(_displayPowerNotification); _displayPowerNotification = IntPtr.Zero; } _lighten.Stop(); try { Web.Dispose(); } catch (Exception ex) when (ex is InvalidOperationException or System.Runtime.InteropServices.COMException) { } };
        Closed += (_, _) => { SystemEvents.SessionSwitch -= OnSessionSwitch; SystemEvents.PowerModeChanged -= OnPowerModeChanged; SystemEvents.DisplaySettingsChanged -= OnDisplayChanged; _buttons.Dispose(); _xbox.Dispose(); _pads.Dispose(); _cursor.Dispose(); _perf.Dispose(); _osk.Dispose(); _host.Dispose(); };
        _buttons.Pressed += b => Dispatcher.BeginInvoke(() => OnDeviceButton(b));
        // Widget Game Bar : ses messages « natifs » passent par le même traitement que ceux de l'interface
        WidgetBridge.NativeMessage = json => Dispatcher.Invoke(() => HandleMessage(json, fromWidget: true));
        WidgetBridge.OverlayLevelChanged = level => Dispatcher.BeginInvoke(() => _perf.SetLevel(level));
        // Veille et réveil du système, quelle qu'en soit la cause (menu, bouton d'alimentation, capot…)
        SystemEvents.PowerModeChanged += OnPowerModeChanged;
        SystemEvents.SessionSwitch += OnSessionSwitch;
        _idleTimer.Tick += (_, _) => UpdateIdleProtection();
        _idleTimer.Start();
        // Résolution ou mise à l'échelle changée (widget Game Bar, Paramètres de Windows)
        SystemEvents.DisplaySettingsChanged += OnDisplayChanged;
        LocationChanged += (_, _) => PostDisplayIdentity();
        PreviewKeyDown += OnKeyDown;
        PreviewMouseDown += (_, _) => MaybeHealAllyDesktopInput();
        // L'hôte (Node), WebView2 et la préparation matérielle démarrent en parallèle une fois tous les
        // services (_pads, _xbox, _buttons, _perf) construits, avant même l'événement Loaded.
        BeginStart();
    }

    private void MaybeHealAllyDesktopInput()
    {
        if (_closing || !_buttons.IsAllyDevice || !_xbox.BuiltinOn || _pads.MouseMode) return;
        if (Environment.TickCount64 - _pads.LastPadInputTick < 1500) return;
        _buttons.ScheduleEnsureGamepadMode(0, fullInit: false, reason: "activité clavier/souris sans entrée manette sur ROG Ally", throttleMs: 2500);
    }

    private void PushPadSnapshotIfOurs()
    {
        if (!_ready || _closing) return;
        if (ComputePadFocus() is not (XInputPads.Focus.Ours or XInputPads.Focus.Orphan)) return;
        try { Core?.PostWebMessageAsJson("{\"type\":\"xpad\",\"pads\":" + _pads.CurrentSnapshotJson() + "}"); }
        catch (InvalidOperationException) { }
    }

    // ---------- Démarrage ----------
    private Task? _hostStart;
    private Task? _prepStart;
    private Task<CoreWebView2Environment>? _envStart;
    private bool _servicesStarted;
    private long _readyAt;

    /// <summary>Millisecondes écoulées depuis le lancement du processus (mesures dans le journal).</summary>
    private static long SinceLaunch()
    {
        using var me = System.Diagnostics.Process.GetCurrentProcess();
        return (long)(DateTime.Now - me.StartTime).TotalMilliseconds;
    }

    /// <summary>
    /// Lance l'hôte (Node), le moteur de WebView2 et la préparation matérielle (détection ROG Ally +
    /// restauration HidHide) en parallèle hors du fil d'interface.
    /// </summary>
    private void BeginStart()
    {
        if (_hostStart == null && _envStart == null && !_failed)
            Log.Write($"Lancement de KaneMode {typeof(App).Assembly.GetName().Version?.ToString(3)} ({SinceLaunch()} ms depuis le démarrage du processus)");
        _hostStart ??= Task.Run(async () =>
        {
            Paths.ImportPrototypeData();
            await _host.StartAsync();
            Log.Write($"Hôte prêt ({SinceLaunch()} ms)");
        });
        _prepStart ??= Task.Run(() =>
        {
            // Restaure HidHide en priorité (< 1 ms) avant tout scan SetupAPI pour ne jamais laisser une mise à jour
            // MSIX ou un arrêt brutal masquer les manettes au nouveau chemin KaneMode.exe.
            try { _xbox?.PrepareHidHide(); }
            catch (Exception ex) { Log.Write("Restauration HidHide au démarrage : " + ex); }
            try
            {
                if (_buttons.DetectHardware()) _pads.SetBackgroundRaw(true);
            }
            catch (Exception ex) { Log.Write("Détection matérielle ROG Ally : " + ex); }
        });
        if (_envStart == null && Web.CoreWebView2 == null)
        {
            // Son de démarrage (et vidéo perso) joués sans clic préalable.
            string browserArgs = "--autoplay-policy=no-user-gesture-required";
            // Développement : --debug-port=9229 permet d'inspecter l'interface depuis l'extérieur.
            string? debugPort = Args.FirstOrDefault(a => a.StartsWith("--debug-port="))?.Split('=')[1];
            if (debugPort != null && int.TryParse(debugPort, out _)) browserArgs += $" --remote-debugging-port={debugPort}";
            _envStart = CoreWebView2Environment.CreateAsync(null, Paths.WebViewData, new CoreWebView2EnvironmentOptions(browserArgs));
        }
    }

    private async Task StartAsync()
    {
        _failed = false;
        Hint.Visibility = Visibility.Collapsed;
        try
        {
            Status.Text = "Démarrage de KaneMode…";
            BeginStart(); // nouvel essai après une erreur : ce qui a échoué repart
            Task web = Web.CoreWebView2 == null ? InitWebViewAsync() : Task.CompletedTask;
            // Ne jamais attendre _prepStart (HidHide / SetupAPI) avant Navigate() : un périphérique lent au boot
            // ne doit jamais retarder ni bloquer l'affichage de l'interface.
            await Task.WhenAll(_hostStart!, web);
            var core = Web.CoreWebView2 ?? throw new InvalidOperationException("Moteur WebView2 non initialisé.");
            Log.Write($"Navigation lancée ({SinceLaunch()} ms)");
            core.Navigate($"{_host.Url}/?native=1");
            WatchStartupNavigationAsync();
            WidgetBridge.Start(_host.Url);
            if (!_servicesStarted)
            {
                // Une seule fois, même si l'écran d'erreur fait réessayer (hôte qui plantait).
                // Garantit que HidHide est restauré avant le premier scan de _pads.Start().
                _servicesStarted = true;
                try { _xbox.PrepareHidHide(); } catch { }
                _xbox.Start();
                _buttons.Start();
                _pads.Start();
                _pads.SetBackgroundRaw(Native.FullScreenExperienceActive || _buttons.IsAllyDevice);
                WatchKanePlay();
            }
        }
        catch (Exception ex)
        {
            Log.Write("Échec du démarrage : " + ex);
            Log.Flush();
            // Le prochain essai (Entrée) repart de zéro pour ce qui a échoué
            if (_hostStart is { IsFaulted: true }) _hostStart = null;
            if (_envStart is { IsFaulted: true }) _envStart = null;
            if (_prepStart is { IsFaulted: true }) _prepStart = null;
            ShowFailure("KaneMode n’a pas pu démarrer :\n" + ex.Message);
        }
    }

    private void ShowFailure(string text)
    {
        _failed = true;
        Status.Text = text;
        Hint.Visibility = Visibility.Visible;
        Loading.Visibility = Visibility.Visible;
        Web.Visibility = Visibility.Collapsed;
    }

    private async Task InitWebViewAsync()
    {
        var env = await _envStart!;
        await Web.EnsureCoreWebView2Async(env);
        ConfigureWebView(Web.CoreWebView2!);
        Log.Write($"WebView2 prêt ({SinceLaunch()} ms)");
    }

    // ---------- Plantage de l'hôte ----------
    private readonly List<DateTime> _hostCrashes = new();

    /// <summary>
    /// L'hôte (Node) s'est arrêté tout seul : l'interface ne répondait plus. Il est relancé (nouveau
    /// port) et l'interface rechargée sans logo ; au-delà de 3 plantages en 5 minutes, l'écran
    /// d'erreur s'affiche (Entrée pour réessayer).
    /// </summary>
    private async void OnHostCrashed(int code)
    {
        if (_closing) return;
        _hostCrashes.RemoveAll(t => DateTime.UtcNow - t > TimeSpan.FromMinutes(5));
        _hostCrashes.Add(DateTime.UtcNow);
        Log.Write($"L'hôte s'est arrêté (code {code}) : relance");
        if (_hostCrashes.Count > 3)
        {
            Log.Write("L'hôte s'arrête sans cesse : relance abandonnée");
            _hostStart = null;
            ShowFailure("Le cœur de KaneMode s’arrête sans cesse.\nDétails dans le journal : " + Log.FilePath);
            return;
        }
        try
        {
            await _host.StartAsync();
            WidgetBridge.Start(_host.Url);
            Core?.Navigate($"{_host.Url}/?native=1&resume=1");
            Log.Write($"Hôte relancé ({_host.Url})");
        }
        catch (Exception ex)
        {
            Log.Write("Relance de l'hôte impossible : " + ex.Message);
            _hostStart = null;
            ShowFailure("KaneMode n’a pas pu relancer son hôte :\n" + ex.Message);
        }
    }

    private void ConfigureWebView(CoreWebView2 core)
    {
        var s = core.Settings;
        s.AreDefaultContextMenusEnabled = false;
        s.IsZoomControlEnabled = false;
        s.IsStatusBarEnabled = false;
        s.IsPinchZoomEnabled = false;
        s.IsSwipeNavigationEnabled = false;
#if DEBUG
        s.AreDevToolsEnabled = true;
#else
        s.AreDevToolsEnabled = false;
        s.AreBrowserAcceleratorKeysEnabled = false; // pas de F5, Ctrl+P… comme dans une vraie console
#endif
        try { HidHideControl.ExtraAllowedExecutable = Native.ProcessPath(core.BrowserProcessId); } catch { }
        core.WebMessageReceived += OnWebMessage;
        core.NavigationCompleted += (_, e) =>
        {
            if (!e.IsSuccess) { Log.Write($"Navigation : {e.WebErrorStatus}"); Log.Flush(); return; }
            Log.Write($"Interface chargée ({SinceLaunch()} ms)");
            _ready = true;
            _readyAt = Environment.TickCount64;
            _webSuspended = false;
            _uiBgPaused = false;
            _lighten.Stop();
            Loading.Visibility = Visibility.Collapsed;
            Web.Visibility = Visibility.Visible;
            ClaimStartupForegroundAsync();
        };
        // Les liens qui voudraient ouvrir une nouvelle fenêtre partent dans le navigateur par défaut.
        core.NewWindowRequested += (_, e) =>
        {
            e.Handled = true;
            if (Uri.TryCreate(e.Uri, UriKind.Absolute, out var uri) && (uri.Scheme == "https" || uri.Scheme == "http"))
                Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
        };
        core.ProcessFailed += (_, e) => Log.Write($"WebView2 : processus {e.ProcessFailedKind} arrêté");
    }

    /// <summary>
    /// Qui a la main, pour les manettes (lu par le fil des manettes). Au retour de KanePlay, le premier
    /// plan pouvait rester à une fenêtre fermée ou masquée : KaneMode était affiché mais la manette ne
    /// répondait plus, jusqu'à passer par la vue des tâches (retour de l'utilisateur).
    /// </summary>
    /// <summary>
    /// Ce que la manette Xbox virtuelle doit faire : recopier (jeu devant), rester au repos (KaneMode devant,
    /// mode souris) ou laisser la place aux vraies manettes (jeu d'émulation, streaming).
    /// </summary>
    /// <summary>
    /// En mode Xbox Full Screen Experience, Windows ne livre la manette à WebView2 que si notre fenêtre
    /// détient effectivement le premier plan Win32 (l'écran d'accueil Xbox de Windows peut le retenir au boot).
    /// </summary>
    /// <summary>Garde-fou démarrage : consigne un diagnostic et affiche WebView2 si NavigationCompleted tarde.</summary>
    private async void WatchStartupNavigationAsync()
    {
        await Task.Delay(10000);
        if (_closing || _failed || _ready) return;
        Log.Write($"Démarrage : NavigationCompleted non reçu après 10 s (Web={Web.Visibility}, Loading={Loading.Visibility})");
        Log.Flush();
        if (Web.CoreWebView2 != null)
        {
            _ready = true;
            _readyAt = Environment.TickCount64;
            Loading.Visibility = Visibility.Collapsed;
            Web.Visibility = Visibility.Visible;
        }
    }

    private async void ClaimStartupForegroundAsync()
    {
        if (_game == null && !_externalOpen.Active && !_kanePlayRunning)
        {
            ResumeWebView();
            IntPtr fg = Native.GetForegroundWindow();
            if (fg != Hwnd && Native.RootWindow(fg) != Hwnd) Native.ForceForeground(Hwnd);
            Web.Focus();
        }
        if (!Native.FullScreenExperienceActive) return;
        foreach (int delay in new[] { 650, 1600 })
        {
            await Task.Delay(delay);
            if (_closing || _game != null || _externalOpen.Active || _kanePlayRunning) return;
            ResumeWebView();
            IntPtr fg = Native.GetForegroundWindow();
            if (fg != Hwnd && Native.RootWindow(fg) != Hwnd && !Native.IsMinimized(Hwnd))
            {
                Log.Write("Mode Xbox : reprise du focus Win32 pour la manette au démarrage");
                Native.ForceForeground(Hwnd);
            }
            if (fg == Hwnd || Native.RootWindow(fg) == Hwnd || Native.GetForegroundWindow() == Hwnd) Web.Focus();
        }
    }

    private IntPtr _overlayCacheFg;
    private int _overlayCacheSeq = -1;
    private long _overlayCacheAt;
    private bool _overlayCacheVal;

    private bool IsSystemOverlayActive(IntPtr f)
    {
        long now = Environment.TickCount64;
        if (now < _systemOverlayUntil || now < _widgetVisibleUntil) return true;
        if (f == IntPtr.Zero) f = Native.GetForegroundOrGuiWindow();
        int seq = Volatile.Read(ref _fgSeq);
        // Cache invalidé immédiatement au moindre changement de premier plan (EVENT_SYSTEM_FOREGROUND) ou après 200 ms :
        // élimine les ~150 EnumWindows + DwmGetWindowAttribute par seconde en plein jeu.
        if (f == _overlayCacheFg && seq == _overlayCacheSeq && now - _overlayCacheAt < 200)
            return _overlayCacheVal;
        bool active = Native.IsSystemOverlay(f, false) || (_hwnd != IntPtr.Zero && Native.HasVisibleSystemOverlayAbove(_hwnd));
        _overlayCacheFg = f;
        _overlayCacheSeq = seq;
        _overlayCacheAt = now;
        _overlayCacheVal = active;
        return active;
    }

    private VirtualXbox.Use XboxUse()
    {
        long t = Environment.TickCount64;
        if (t - _kanePlayCheckedAt > 1000)
        {
            _kanePlayCheckedAt = t;
            _kanePlayRunning = t < _kanePlayLaunchingUntil || Native.ProcessRunning("KanePlay", SnapshotClosingKanePlayPids());
            _pads.SuppressPadCombos = _kanePlayRunning;
            _pads.SetBackgroundRaw(Native.FullScreenExperienceActive || _xbox.Connected || _buttons.IsAllyDevice);
        }
        var g = _game;
        if (_kanePlayRunning || (g != null && g.Id.StartsWith("rom:", StringComparison.Ordinal))) return VirtualXbox.Use.RealPads;
        if ((g != null && g.DirectPads) || (_externalOpen.Active && _preparedLaunch is { DirectPads: true })) return VirtualXbox.Use.DirectPads;
        if (_pads.MouseMode || _osk.IsOpen) return VirtualXbox.Use.Idle;
        // Superposition système (Multitâche / Vue des tâches, Game Bar) : libérer HidHide pour que la
        // manette intégrée parle directement à Windows, tout en recopiant les manettes non-Xbox.
        IntPtr fg = Native.GetForegroundOrGuiWindow();
        if (fg == IntPtr.Zero || IsSystemOverlayActive(fg)) return VirtualXbox.Use.Overlay;
        return PadFocus() is XInputPads.Focus.Ours or XInputPads.Focus.Orphan or XInputPads.Focus.Desktop ? VirtualXbox.Use.Idle : VirtualXbox.Use.Live;
    }

    private XInputPads.Focus PadFocus()
    {
        var prev = _lastPadFocus;
        var focus = ComputePadFocus();
        if (focus != prev)
        {
            // Journal : qui a la main pour la manette (diagnostic du mode Xbox sur la console)
            _lastPadFocus = focus;
            IntPtr f = Native.GetForegroundOrGuiWindow();
            Log.Write($"Manette : {focus} (premier plan 0x{f.ToInt64():X} « {Native.WindowTitle(f)} », {Native.ProcessName(Native.WindowProcessId(f))}, {Native.WindowClass(f)}, cloaked={Native.IsCloaked(f)})");
            // Retour du multitâche ou d'une superposition Windows directement sur WebView2 (processus séparé) :
            // WPF ne déclenche pas toujours Window.Activated sur MainWindow, ce qui laissait l'interface suspendue.
            if (focus == XInputPads.Focus.Ours)
                Dispatcher.BeginInvoke(EnsureUiResumed);
            // Entrée dans le Multitâche ou la Game Bar : Armoury Crate SE (mode Auto) bascule le MCU ASUS en
            // Mode Bureau dès qu'explorer.exe passe devant — on le maintient en Mode Manette Xbox.
            else if (focus == XInputPads.Focus.Other && IsSystemOverlayActive(f) && _buttons.IsAllyDevice && _xbox.BuiltinOn)
            {
                _buttons.ScheduleEnsureGamepadMode(120, fullInit: false, reason: "superposition système / multitâche", throttleMs: 250);
                _buttons.ScheduleEnsureGamepadMode(650, fullInit: false, reason: null, throttleMs: 0);
            }
            // Multitâche refermé (B / Échap) : UNIQUEMENT si Windows laisse la fenêtre du Multitâche masquée (cloaked)
            // au premier plan alors que KaneMode est tout devant, reprendre proprement le focus Win32.
            // Ne jamais reprendre le focus automatiquement sur NULL ou sur un autre processus (Game Bar !).
            else if (focus == XInputPads.Focus.Orphan && prev is XInputPads.Focus.Other or XInputPads.Focus.Desktop or XInputPads.Focus.Hidden
                && Native.IsClosedTaskView(f))
                Dispatcher.BeginInvoke(ReclaimAfterOverlayClosedAsync);
        }
        return focus;
    }
    private XInputPads.Focus _lastPadFocus = XInputPads.Focus.Hidden;

    private void EnsureUiResumed()
    {
        if (!_ready || _closing || _externalOpen.Active || _game is { Cover: true }) return;
        // Ne pas appeler Web.Focus() si KaneMode n'a jamais été désactivé (ex. Game Bar en surimpression qui n'a pas
        // retiré le premier plan Win32 : forcer Web.Focus() refermerait aussitôt la Game Bar).
        bool needFocus = _wasDeactivated || _webSuspended || _uiBgPaused;
        _wasDeactivated = false;
        ResumeWebView();
        IntPtr f = Native.GetForegroundWindow();
        if (needFocus && f == Hwnd) Web.Focus();
        if (needFocus) _buttons.ScheduleEnsureGamepadMode(450, fullInit: false, reason: null, throttleMs: 2500);
        Post(new { type = "resume" });
        PushPadSnapshotIfOurs();
    }

    private async void ReclaimAfterOverlayClosedAsync()
    {
        await Task.Delay(180);
        if (!_ready || _closing || _externalOpen.Active || Environment.TickCount64 < _systemOverlayUntil || Environment.TickCount64 < _widgetVisibleUntil) return;
        IntPtr fg = Native.GetForegroundOrGuiWindow();
        if (!Native.IsClosedTaskView(fg) || IsSystemOverlayActive(fg) || ComputePadFocus() != XInputPads.Focus.Orphan) return;
        ReclaimForeground();
        EnsureUiResumed();
    }

    private XInputPads.Focus ComputePadFocus()
    {
        IntPtr me = _hwnd;
        if (!_ready || me == IntPtr.Zero) return XInputPads.Focus.Hidden;
        IntPtr f = Native.GetForegroundOrGuiWindow();
        long now = Environment.TickCount64;
        // Multitâche (Gaming Task View / Vue des tâches), Alt+Tab, Game Bar ou ouverture en cours (ForegroundStaging) :
        // vérifier avant même `f == me` si une superposition système visible recouvre déjà KaneMode (résultat mis en cache).
        if (IsSystemOverlayActive(f))
            return XInputPads.Focus.Other;
        // Sur Windows 11, GetForegroundWindow() renvoie NULL (IntPtr.Zero) quand une superposition protégée
        // (Xbox Game Bar, bande ZBID_GENUINE_WINDOWS) détient la main : ne jamais la traiter comme orpheline.
        if (f == IntPtr.Zero) return XInputPads.Focus.Other;
        if (f == me || (f != IntPtr.Zero && Native.RootWindow(f) == me)) return XInputPads.Focus.Ours;
        // Autre fenêtre de KaneMode (curseur du mode souris) : c'est toujours nous
        if (f != IntPtr.Zero && Native.WindowProcessId(f) == (uint)Environment.ProcessId) return XInputPads.Focus.Ours;
        if (_externalOpen.Active)
        {
            // Une invite externe / UAC refermée ou un lancement annulé sans réactiver la fenêtre ne doit pas bloquer les manettes
            if (_externalOpen.ElapsedMs > 3500 && Native.IsOrphanForeground(f) && Native.IsTopVisibleWindow(me))
            {
                _externalOpen.End();
                return XInputPads.Focus.Orphan;
            }
            return XInputPads.Focus.Hidden;
        }
        // Jeu suivi ou KanePlay : c'est à eux, sauf si l'utilisateur est revenu sur KaneMode par le multitâche
        // et vient de refermer une superposition (KaneMode visible tout devant et premier plan orphelin).
        if (_game != null || _watch != null)
        {
            if (_watch == null && _game is { Cover: false } && Native.IsOrphanForeground(f) && Native.IsTopVisibleWindow(me))
                return XInputPads.Focus.Orphan;
            return XInputPads.Focus.Hidden;
        }
        // Le reste énumère les fenêtres : refait seulement quand le premier plan change, ou après 500 ms
        // (le fil des manettes le demande jusqu'à 20 fois par seconde)
        bool minimized = Native.IsMinimized(me);
        if (f == _focusFor && minimized == _focusMinimized && now - _focusAt < 500) return _focusCached;
        var result = ComputeOtherFocus(me, f, minimized);
        (_focusFor, _focusMinimized, _focusAt, _focusCached) = (f, minimized, now, result);
        return result;
    }
    private IntPtr _focusFor;
    private bool _focusMinimized;
    private long _focusAt;
    private XInputPads.Focus _focusCached;

    private static XInputPads.Focus ComputeOtherFocus(IntPtr me, IntPtr f, bool minimized)
    {
        if (!minimized && Native.IsAppWindow(me))
        {
            // Toute fenêtre visible (ou superposition système : Multitâche XamlExplorerHostIslandWindow,
            // fenêtre possédée, dialogue) située DEVANT KaneMode dans l'ordre Z garde le focus (Other).
            if (Native.HasVisibleWindowAbove(me, f)) return XInputPads.Focus.Other;
            if (Native.IsOrphanForeground(f)) return XInputPads.Focus.Orphan;
            // Fenêtre d'application classique réellement cachée DERRIÈRE KaneMode : on peut reprendre la main.
            // Les superpositions système (Game Bar, widgets UWP, fenêtres outils WS_EX_TOOLWINDOW ou bandes Z
            // supérieures invisibles à EnumWindows) ne sont jamais derrière KaneMode : ne jamais leur voler le focus.
            IntPtr top = Native.VisibleWindows().FirstOrDefault(Native.IsAppWindow);
            if (top == me) return Native.IsAppWindow(f) && Native.IsWindowBehind(me, f) ? XInputPads.Focus.Orphan : XInputPads.Focus.Other;
        }
        // KaneMode en arrière-plan devant le bureau Windows (bureau, barre des tâches, Explorateur) : Start
        // maintenu y active le mode souris. Pas ailleurs (2.6.1) : un jeu en fenêtre lancé hors de
        // KaneMode passait en mode souris quand on maintenait Start pour son menu pause.
        return Native.IsOrphanForeground(f) || IsShell(f) ? XInputPads.Focus.Desktop : XInputPads.Focus.Hidden;
    }

    private static bool IsShell(IntPtr f) =>
        f != IntPtr.Zero && string.Equals(Native.ProcessName(Native.WindowProcessId(f)), "explorer", StringComparison.OrdinalIgnoreCase);

    private DateTime _reclaimedAt;
    private void ReclaimForeground()
    {
        // Un rappel de manette peut déjà être dans la file lorsque la boutique est demandée.
        if (_externalOpen.Active || ComputePadFocus() != XInputPads.Focus.Orphan) return;
        if (DateTime.UtcNow - _reclaimedAt < TimeSpan.FromSeconds(1)) return;
        _reclaimedAt = DateTime.UtcNow;
        IntPtr f = Native.GetForegroundWindow();
        if (f == Hwnd || IsSystemOverlayActive(f)) return;
        Log.Write($"Manette : premier plan repris (il était à « {Native.WindowTitle(f)} », {Native.ProcessName(Native.WindowProcessId(f))}, {Native.WindowClass(f)})");
        Native.ForceForeground(Hwnd);
        Web.Focus();
    }

    private IntPtr _knocked;
    private void LogPadKnock()
    {
        IntPtr f = Native.GetForegroundWindow();
        if (f == _knocked || f == Hwnd) return;
        _knocked = f;
        Log.Write($"Manette : KaneMode est affiché mais « {Native.WindowTitle(f)} » ({Native.ProcessName(Native.WindowProcessId(f))}, {Native.WindowClass(f)}) a le premier plan");
    }

    /// <summary>Retour sur KaneMode (après un jeu par exemple) : focus et rafraîchissement.</summary>
    private void OnActivated()
    {
        _wasDeactivated = false;
        _widgetVisible = false;
        _widgetVisibleUntil = 0;
        _externalOpen.Observe(true);
        if (!_ready) return;
        ResumeWebView();
        Web.Focus();
        _buttons.ScheduleEnsureGamepadMode(450, fullInit: false, reason: null, throttleMs: 2500);
        Post(new { type = "resume" });
        PushPadSnapshotIfOurs();
    }

    /// <summary>Récupération immédiate après une erreur ou une perte de focus interne de WebView2.</summary>
    internal void RecoverPadFocus()
    {
        if (!_ready) return;
        IntPtr f = Native.GetForegroundWindow();
        if (f == Hwnd || Native.IsOrphanForeground(f))
        {
            _externalOpen.End();
            ResumeWebView();
            if (f != Hwnd) Native.ForceForeground(Hwnd);
            Web.Focus();
            Post(new { type = "resume" });
        }
    }

    private long _lastDeviceWake;
    private int _deviceFollowupPending;

    /// <summary>
    /// Messages des autres programmes de KaneMode. KanePlay envoie « open	qam » ou « open	menu »
    /// (WM_COPYDATA, wParam = sa fenêtre) quand on appuie sur Start ou Select.
    /// </summary>
    private IntPtr WndProc(IntPtr hwnd, int msg, IntPtr wParam, IntPtr lParam, ref bool handled)
    {
        // Arrivée, réveil Bluetooth ou réactivation PnP d'une manette : détection immédiate + passe différée
        // (Windows émet une rafale de WM_DEVICECHANGE dont la dernière interface HID &IG_00 arrive 200–500 ms après le parent).
        if (msg == 0x0219 /* WM_DEVICECHANGE */ && ((int)wParam is 0x0007 /* DBT_DEVNODES_CHANGED */ or 0x8000 /* DBT_DEVICEARRIVAL */ or 0x8004 /* DBT_DEVICEREMOVECOMPLETE */))
        {
            long now = Environment.TickCount64;
            if (now - _lastDeviceWake > 250)
            {
                _lastDeviceWake = now;
                _pads.NotifyDeviceChange();
                _xbox.NotifyDeviceChange();
                if (_buttons.IsAllyDevice && _xbox.BuiltinOn)
                    _buttons.ScheduleEnsureGamepadMode(500, fullInit: false, reason: null, throttleMs: 1500);
            }
            if (Interlocked.Exchange(ref _deviceFollowupPending, 1) == 0)
            {
                _ = Task.Run(async () =>
                {
                    try
                    {
                        foreach (int delay in new[] { 500, 1000, 1500 })
                        {
                            await Task.Delay(delay);
                            if (_closing) return;
                            _pads.NotifyDeviceChange();
                            _xbox.NotifyDeviceChange();
                        }
                    }
                    finally { Interlocked.Exchange(ref _deviceFollowupPending, 0); }
                });
            }
        }
        // Extinction volontaire de l’écran / veille moderne : aucune impulsion ne doit le rallumer.
        if (msg == 0x0218 /* WM_POWERBROADCAST */)
        {
            if (wParam == (IntPtr)0x0012 /* PBT_APMRESUMEAUTOMATIC */)
                _ = RunWakeWatchdogAsync();
            else if (wParam == (IntPtr)0x8013 /* PBT_POWERSETTINGCHANGE */)
            {
                int? display = Native.DisplayPowerState(lParam);
                if (display is 0 or 1)
                {
                    bool wasSuspended = _idleSuspended;
                    _idleSuspended = display == 0;
                    _pads.PauseMouse(_sessionLocked || _idleSuspended);
                    UpdateIdleProtection();
                    if (wasSuspended && display == 1) _ = RunWakeWatchdogAsync();
                }
            }
        }
        if (msg != Native.WM_COPYDATA || lParam == IntPtr.Zero) return IntPtr.Zero;
        var data = System.Runtime.InteropServices.Marshal.PtrToStructure<Native.CopyData>(lParam);
        if (data.Kind != (IntPtr)0x4B4D || data.Data == IntPtr.Zero) return IntPtr.Zero;
        string text = System.Runtime.InteropServices.Marshal.PtrToStringUni(data.Data) ?? "";
        string[] parts = text.Split('\t');
        if (parts.Length == 2 && parts[0] == "open" && parts[1] == "return")
        {
            handled = true;
            ReturnFromKanePlay();
            return (IntPtr)1;
        }
        if (parts.Length == 2 && parts[0] == "open" && (parts[1] == "qam" || parts[1] == "menu"))
        {
            handled = true;
            OpenOverlay(parts[1], wParam);
            return (IntPtr)1;
        }
        // Moteur de streaming : début et fin de session, HDR envoyé par le PC (HDR du streaming)
        if (parts.Length == 2 && (parts[0] == "stream" || parts[0] == "hdr") && (parts[1] == "0" || parts[1] == "1"))
        {
            handled = true;
            Log.Write($"Streaming : {(parts[0] == "hdr" ? "HDR du PC" : "session")} {(parts[1] == "1" ? "activé" : "terminé")}");
            if (_ready) _host.PostQuiet("/api/hdr/stream", $"{{\"event\":\"{parts[0]}\",\"on\":{(parts[1] == "1" ? "true" : "false")}}}");
            return (IntPtr)1;
        }
        return IntPtr.Zero;
    }

    /// <summary>Ouvre le menu ou l'accès rapide de KaneMode par-dessus la fenêtre `from`.</summary>
    public void OpenOverlay(string panel, IntPtr from)
    {
        if (!_ready) return;
        ResumeWebView();
        _returnTo = from;
        Log.Write($"Ouverture de « {panel} » par-dessus une autre fenêtre");
        StopForegroundWatch();
        StopInsisting();
        if (WindowState == WindowState.Minimized) WindowState = WindowState.Maximized;
        Show();
        // Pas toujours autorisé par Windows (bouton de la console pressé en plein jeu) : on insiste
        if (!Native.ForceForeground(Hwnd)) Activate();
        Web.Focus();
        Post(new { type = "open", panel });
    }

    private IntPtr Hwnd => new WindowInteropHelper(this).Handle;

    // ---------- Premier plan d'un programme lancé (KanePlay) ----------
    private System.Windows.Threading.DispatcherTimer? _watch;

    /// <summary>
    /// KanePlay lancé ou relancé : Windows ne lui laisse pas toujours le premier plan (il est lancé
    /// par l'hôte, pas par la fenêtre active). Pendant quelques secondes, KaneMode, qui a encore le
    /// premier plan, guette sa fenêtre et la met lui-même devant. Si aucun KanePlay ne tourne plus
    /// (la commande est partie vers une instance en train de se fermer), l'interface relance.
    /// </summary>
    private void WatchForeground(string title)
    {
        StopForegroundWatch();
        var started = DateTime.UtcNow;
        int stable = 0;
        bool seen = false, lost = false;
        bool isKanePlay = title == KanePlayTitle;
        _watch = new System.Windows.Threading.DispatcherTimer { Interval = TimeSpan.FromMilliseconds(120) };
        _watch.Tick += (_, _) =>
        {
            double elapsed = (DateTime.UtcNow - started).TotalSeconds;
            IntPtr front = Native.GetForegroundWindow();
            var ignorePids = isKanePlay ? SnapshotClosingKanePlayPids() : null;
            // KanePlay ouvre une seconde fenêtre SDL (« <PC> - KanePlay ») pendant un flux alors que sa
            // fenêtre QML (« KaneMode · Streaming ») est masquée : dès que n'importe quelle fenêtre active de
            // KanePlay (hors instance en fermeture) a le premier plan, on s'arrête.
            if (isKanePlay && Native.IsProcessWindow(front, "KanePlay", ignorePids) && Native.IsAppWindow(front))
            {
                seen = true;
                _kanePlayOpen = true;
                if (++stable >= 4) StopForegroundWatch();
                return;
            }
            IntPtr hwnd = isKanePlay ? Native.FindVisibleWindowOfProcess("KanePlay", ignorePids) : Native.FindVisibleWindow(title);
            if (hwnd != IntPtr.Zero)
            {
                seen = true;
                if (isKanePlay) _kanePlayOpen = true;
                if (front == hwnd || (front != IntPtr.Zero && Native.WindowProcessId(front) == Native.WindowProcessId(hwnd)))
                {
                    if (++stable >= 4) StopForegroundWatch();
                }
                else
                {
                    stable = 0;
                    Log.Write($"« {title} » n’est pas au premier plan : KaneMode l’y met");
                    Native.ForceForeground(hwnd);
                }
            }
            else if (!seen && !lost && elapsed > 6.0 && !(isKanePlay ? Native.ProcessRunning("KanePlay", ignorePids) : Native.ProcessRunning("KanePlay")))
            {
                // Le lancement s'est perdu (délai de 6 s pour laisser le démarrage Qt6/SDL3 ou Defender finir)
                lost = true;
                Log.Write($"« {title} » ne s’est pas ouvert : nouvelle tentative");
                Post(new { type = "foreground-lost", window = title });
            }
            if (elapsed > 15)
            {
                StopForegroundWatch();
                if (!seen && !lost)
                {
                    Log.Write($"« {title} » n’a pas pris le premier plan en 15 s : restauration de KaneMode");
                    Post(new { type = "foreground-lost", window = title });
                    Post(new { type = "resume" });
                }
            }
        };
        _watch.Start();
    }

    // ---------- Fermeture de KanePlay : KaneMode se recharge ----------
    private const string KanePlayTitle = "KaneMode · Streaming"; // titre de la fenêtre du moteur intégré (engine/KanePlay, main.qml)
    private System.Windows.Threading.DispatcherTimer? _kanePlayTimer;
    private bool _kanePlayOpen;
    private IntPtr _kanePlayLastFg;
    private long _kanePlayLaunchingUntil;
    private readonly HashSet<uint> _kanePlayClosingPids = new();

    private HashSet<uint>? SnapshotClosingKanePlayPids()
    {
        lock (_kanePlayClosingPids)
        {
            return _kanePlayClosingPids.Count == 0 ? null : new HashSet<uint>(_kanePlayClosingPids);
        }
    }

    private void KillClosingKanePlayNow()
    {
        HashSet<uint>? closing = SnapshotClosingKanePlayPids();
        if (closing == null) return;
        foreach (var p in System.Diagnostics.Process.GetProcessesByName("KanePlay"))
        {
            try
            {
                if (closing.Contains((uint)p.Id))
                {
                    Log.Write($"Streaming : arrêt immédiat de l'ancienne instance en fermeture (PID {p.Id}) avant relance");
                    p.Kill();
                }
            }
            catch { /* déjà fermé */ }
            finally { p.Dispose(); }
        }
        lock (_kanePlayClosingPids) { _kanePlayClosingPids.Clear(); }
    }

    /// <summary>
    /// Après une session KanePlay, la manette ne répondait plus dans KaneMode tant qu'on ne passait pas
    /// par la vue des tâches (2.0.0 n'a pas suffi). Désormais, dès que KanePlay est fermé (bouton
    /// « KaneMode » / B, fin de session, plantage), KaneMode reprend le premier plan et reconnecte
    /// ses manettes.
    /// </summary>
    private void WatchKanePlay()
    {
        if (_kanePlayTimer != null) return; // démarrage relancé après une erreur
        _kanePlayTimer = new System.Windows.Threading.DispatcherTimer { Interval = TimeSpan.FromSeconds(1) };
        _kanePlayTimer.Tick += (_, _) =>
        {
            if (!_ready) return;
            IntPtr front = Native.GetForegroundWindow();
            var ignorePids = SnapshotClosingKanePlayPids();
            // Aucun KanePlay en cours et la fenêtre active n'a pas bougé : zéro appel Win32 inutile pendant un jeu
            if (!_kanePlayOpen && front == _kanePlayLastFg) return;
            _kanePlayLastFg = front;
            if (front != Hwnd && Native.IsProcessWindow(front, "KanePlay", ignorePids)) { _kanePlayOpen = true; return; }
            if (!_kanePlayOpen) return;
            if (Native.ProcessRunning("KanePlay")) return;
            lock (_kanePlayClosingPids) { _kanePlayClosingPids.Clear(); }
            _kanePlayOpen = false;
            ReloadAfterKanePlay();
        };
        _kanePlayTimer.Start();
    }

    /// <summary>
    /// KanePlay fermé. La recharge de l'interface (2.1.0) puis la relance complète de KaneMode (2.2.0)
    /// n'ont pas suffi, la relance a même fait pire. Désormais : KaneMode reprend le premier plan, puis
    /// déconnecte et reconnecte ses manettes (HID rouvertes, XInput réinterrogé, état de l'interface
    /// remis à zéro). Les manettes HID ne dépendent pas de WebView2 ni du premier plan.
    /// </summary>
    private async void ReloadAfterKanePlay()
    {
        Log.Write("KanePlay fermé : KaneMode reprend la main et reconnecte les manettes");
        _kanePlayLaunchingUntil = 0;
        ResumeWebView();
        _returnTo = IntPtr.Zero;
        StopForegroundWatch();
        if (WindowState == WindowState.Minimized) WindowState = WindowState.Maximized;
        Show();
        Native.ForceForeground(Hwnd);
        Web.Focus();
        Post(new { type = "resume" });
        PushPadSnapshotIfOurs();
        await Task.Delay(400); // KanePlay a fini de lâcher la manette
        ReconnectPads();
    }

    /// <summary>
    /// Le moteur de streaming rend la main (fin de session, B sur son accueil) : KaneMode reprend
    /// l'écran tout de suite. Il attendait la fin du processus du moteur, qui pouvait rester ouvert
    /// jusqu'à 30 s fenêtre cachée (nettoyage de la session) : écran noir, fermeture forcée. Les
    /// manettes sont reconnectées à sa fermeture ; s'il traîne plus de 4 s, il est arrêté sans condition.
    /// </summary>
    private async void ReturnFromKanePlay()
    {
        if (!_ready) return;
        Log.Write("Streaming : le moteur rend la main, KaneMode revient devant");
        _kanePlayLaunchingUntil = 0;
        ResumeWebView();
        _kanePlayOpen = true; // sa fermeture est attendue (reconnexion des manettes)
        _returnTo = IntPtr.Zero;
        StopForegroundWatch();
        var closing = new HashSet<uint>();
        foreach (var p in System.Diagnostics.Process.GetProcessesByName("KanePlay")) { closing.Add((uint)p.Id); p.Dispose(); }
        if (closing.Count > 0)
        {
            lock (_kanePlayClosingPids) { foreach (uint pid in closing) _kanePlayClosingPids.Add(pid); }
        }
        if (WindowState == WindowState.Minimized) WindowState = WindowState.Maximized;
        Show();
        if (!Native.ForceForeground(Hwnd)) Activate();
        Web.Focus();
        Post(new { type = "resume" });
        PushPadSnapshotIfOurs();
        await Task.Delay(4000);
        foreach (var p in System.Diagnostics.Process.GetProcessesByName("KanePlay"))
        {
            try
            {
                if (closing.Contains((uint)p.Id) && p.MainWindowHandle == IntPtr.Zero)
                {
                    Log.Write($"Streaming : moteur encore ouvert 4 s après la fin (PID {p.Id}), arrêté");
                    p.Kill();
                }
            }
            catch { /* déjà fermé */ }
            finally { p.Dispose(); }
        }
        lock (_kanePlayClosingPids) { foreach (uint pid in closing) _kanePlayClosingPids.Remove(pid); }
    }

    private void ReconnectPads()
    {
        if (_xbox.BuiltinOn)
        {
            _ = Task.Run(() =>
            {
                _buttons.EnsureGamepadMode(fullInit: true, reason: "reconnexion manettes");
                _xbox.VerifyAfterWake();
            });
        }
        _pads.Reconnect();
        Post(new { type = "pads-reset" });
    }

    private void StopForegroundWatch()
    {
        _watch?.Stop();
        _watch = null;
    }

    // ---------- Boutons de la console (ROG Ally) et raccourcis manettes non-Xbox ----------
    private void OnDeviceButton(string button)
    {
        string action = _buttonActions.TryGetValue(button, out var a) ? a : "none";
        Log.Write($"Bouton {button} : {action}");
        if (action == "none" || !_ready) return;
        if (_blockAsusPrompt) _ = CloseAsusPromptAsync();
        TriggerSystemAction(action);
    }

    private void OnPadShortcut(string action, string reason)
    {
        if (action == "none" || !_ready) return;
        Log.Write($"Manette ({reason}) : {action}");
        TriggerSystemAction(action);
    }

    private void TriggerSystemAction(string action)
    {
        IntPtr front = Native.GetForegroundOrGuiWindow();
        bool ours = front == Hwnd || (front != IntPtr.Zero && Native.RootWindow(front) == Hwnd);
        bool closingOverlay = front == IntPtr.Zero || Native.IsSystemOverlay(front) || Environment.TickCount64 < _widgetVisibleUntil;
        switch (action)
        {
            case "gamebar":
                StopInsisting();
                if (closingOverlay) _widgetVisibleUntil = 0;
                _systemOverlayUntil = closingOverlay ? 0 : Environment.TickCount64 + 2200;
                _xbox.Wake();
                if (!closingOverlay && _buttons.IsAllyDevice && _xbox.BuiltinOn)
                {
                    _buttons.ScheduleEnsureGamepadMode(0, fullInit: false, reason: "ouverture Game Bar", throttleMs: 250);
                    _buttons.ScheduleEnsureGamepadMode(400, fullInit: false, reason: null, throttleMs: 0);
                }
                if (Native.IsForegroundElevated())
                {
                    Log.Write("Game Bar : fenêtre administrateur détectée, ouverture par protocole");
                    if (!Native.OpenGameBarUri()) _xbox.PulseGuide(120);
                }
                else if (!Native.SendKeys(Native.VK_LWIN, 0x47 /* G */))
                {
                    if (!Native.OpenGameBarUri()) _xbox.PulseGuide(120);
                }
                break;
            case "taskview":
                StopInsisting();
                _systemOverlayUntil = closingOverlay ? 0 : Environment.TickCount64 + 1200;
                _xbox.Wake();
                if (!closingOverlay && _buttons.IsAllyDevice && _xbox.BuiltinOn)
                {
                    // Maintient la manette intégrée ROG Ally en Mode Manette Xbox pendant le Multitâche
                    // (Armoury Crate SE en mode Auto tend sinon à la basculer en Mode Bureau devant explorer.exe).
                    _buttons.ScheduleEnsureGamepadMode(0, fullInit: false, reason: "ouverture multitâche", throttleMs: 250);
                    _buttons.ScheduleEnsureGamepadMode(350, fullInit: false, reason: null, throttleMs: 0);
                    _buttons.ScheduleEnsureGamepadMode(900, fullInit: false, reason: null, throttleMs: 0);
                }
                if (Native.IsForegroundElevated() && _xbox.Connected)
                {
                    Log.Write("Multitâche : fenêtre administrateur détectée, impulsion Guide sur manette Xbox virtuelle");
                    _xbox.PulseGuide(650);
                }
                else if (!Native.SendKeys(Native.VK_LWIN, Native.VK_TAB))
                {
                    _xbox.PulseGuide(650);
                }
                break;
            case "screenshot":
                // Capture de la Game Bar (dossier Vidéos\Captures)
                Native.SendKeys(Native.VK_LWIN, Native.VK_MENU, Native.VK_SNAPSHOT);
                break;
            case "osk":
                StopInsisting();
                _osk.Toggle();
                _xbox.Wake();
                break;
            case "qam":
            case "menu":
                if (ours) { ResumeWebView(); Post(new { type = "toggle", panel = action }); }
                else OpenOverlay(action, front);
                break;
            case "home":
                ResumeWebView();
                _externalOpen.End();
                _returnTo = IntPtr.Zero;
                StopForegroundWatch();
                DropLaunchCover();
                StopInsisting();
                if (WindowState == WindowState.Minimized) WindowState = WindowState.Maximized;
                Show();
                Native.ForceForeground(Hwnd);
                Web.Focus();
                Post(new { type = "home" });
                break;
        }
    }

    private static readonly System.Text.RegularExpressions.Regex AsusPromptRegex =
        new("armou?ry|asus|rog live", System.Text.RegularExpressions.RegexOptions.IgnoreCase | System.Text.RegularExpressions.RegexOptions.Compiled);

    /// <summary>
    /// Sans Armoury Crate SE, les services ASUS proposent de l'installer à chaque appui sur ces
    /// boutons. Exécuté hors du fil d'interface pour ne jamais freiner l'ouverture de Game Bar / Multitâche.
    /// </summary>
    private Task CloseAsusPromptAsync() => Task.Run(async () =>
    {
        var before = new HashSet<IntPtr>(Native.VisibleWindows());
        uint self = (uint)Environment.ProcessId;
        for (int i = 0; i < 30 && !_closing; i++)
        {
            await Task.Delay(150);
            if (_closing) return;
            foreach (IntPtr w in Native.VisibleWindows())
            {
                if (!before.Add(w)) continue;
                uint pid = Native.WindowProcessId(w);
                if (pid == self || Native.IsSystemOverlay(w)) continue;
                string title = Native.WindowTitle(w);
                string process = Native.ProcessName(pid);
                bool asus = AsusPromptRegex.IsMatch(title + " " + process)
                    || process.Equals("WinStore.App", StringComparison.OrdinalIgnoreCase);
                Log.Write($"Fenêtre apparue après le bouton : « {title} » ({process}){(asus ? " : fermée" : "")}");
                if (asus) Native.PostMessage(w, 0x0010 /* WM_CLOSE */, IntPtr.Zero, IntPtr.Zero);
            }
        }
    });

    /// <summary>
    /// Nouvelle résolution : la fenêtre plein écran reprend toute la taille de l'écran (WPF laisse une
    /// fenêtre sans bordure agrandie à son ancienne taille, l'interface débordait ou ne remplissait plus
    /// l'écran). Sans l'activer : un jeu au premier plan y reste. Refait un peu plus tard, le temps que
    /// Windows applique aussi la mise à l'échelle.
    /// </summary>
    private void OnDisplayChanged(object? sender, EventArgs e)
    {
        Dispatcher.BeginInvoke(async () =>
        {
            foreach (int delay in new[] { 200, 1200, 3000 })
            {
                await Task.Delay(delay);
                if (WindowState == WindowState.Minimized) continue;
                var hwnd = new WindowInteropHelper(this).Handle;
                if (!Args.Contains("--windowed") && Native.FillMonitor(hwnd)) Log.Write("Affichage modifié : fenêtre remise à la taille de l'écran");
                PostDisplayIdentity();
            }
        });
    }

    private void PostDisplayIdentity(bool force = false)
    {
        if (!_ready || (!force && (_webSuspended || _uiBgPaused))) return;
        var display = Native.DisplayIdentity(new WindowInteropHelper(this).Handle);
        if (string.IsNullOrEmpty(display.Id) || (!force && display.Id == _displayId)) return;
        _displayId = display.Id;
        Post(new { type = "display", id = display.Id, name = display.Name });
    }

    private long _lastWakeWatchdogAt;

    private void OnPowerModeChanged(object? sender, PowerModeChangedEventArgs e)
    {
        if (e.Mode == PowerModes.StatusChange) return;
        Log.Write(e.Mode == PowerModes.Suspend ? "Mise en veille du système" : "Réveil du système");
        if (e.Mode == PowerModes.Resume) _buttons.Reopen();
        // L'événement arrive sur un autre fil : on repasse sur celui de la fenêtre.
        Dispatcher.BeginInvoke(() => {
            _idleSuspended = e.Mode == PowerModes.Suspend;
            _pads.PauseMouse(_sessionLocked || _idleSuspended);
            UpdateIdleProtection();
            Post(new { type = e.Mode == PowerModes.Suspend ? "suspend" : "wake" });
            if (e.Mode == PowerModes.Resume) _ = RunWakeWatchdogAsync();
        });
    }

    /// <summary>
    /// Watchdog de reprise après veille (S3 ou veille moderne S0) : exécuté hors du fil UI pour ne
    /// jamais figer l'affichage pendant le réveil du MCU USB/HID et de HidHide.
    /// </summary>
    private Task RunWakeWatchdogAsync()
    {
        long now = Environment.TickCount64;
        if (now - _lastWakeWatchdogAt < 2500) return Task.CompletedTask;
        _lastWakeWatchdogAt = now;
        _buttons.Reopen();
        return Task.Run(async () =>
        {
            _buttons.EnsureGamepadMode(fullInit: true, reason: "sortie de veille");
            foreach (int delay in new[] { 1200, 3800 })
            {
                await Task.Delay(delay);
                if (_closing || _idleSuspended) return;
                _pads.NotifyDeviceChange();
                _xbox.VerifyAfterWake();
                if (_ready && !string.IsNullOrEmpty(_host.Url))
                {
                    _host.PostQuiet("/api/power/wake", "{}");
                }
            }
            Log.Write("Watchdog de sortie de veille : manettes, HidHide et profil d'énergie vérifiés");
        });
    }

    private void OnWebMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs e) => HandleMessage(e.WebMessageAsJson, fromWidget: false);

    // Ce que le widget Game Bar peut demander à l'app (le reste est réservé à l'interface de KaneMode)
    private static readonly HashSet<string> WidgetMessages = new() { "power", "show", "game-stop", "widget-state", "widget-visibility", "lossless", "gamebar-close", "mouse-mode", "builtin-pad", "osk", "stream-game", "stream-game-state", "stream-stop" };

    /// <summary>
    /// Message de l'interface (WebView2) ou du widget Game Bar. Renvoie la réponse JSON pour le
    /// widget quand il en attend une (état du jeu en cours), sinon null.
    /// </summary>
    private string? HandleMessage(string json, bool fromWidget)
    {
        try
        {
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;
            string type = root.GetProperty("type").GetString() ?? "";
            if (fromWidget && !WidgetMessages.Contains(type)) { Log.Write($"Widget : message refusé ({type})"); return null; }
            // L'état du widget est demandé toutes les 5 s, celui d'un jeu streamé toutes les 2 s : pas au journal
            if (fromWidget && type != "widget-state" && type != "widget-visibility" && type != "stream-game-state") Log.Write($"Widget : {type}");
            switch (type)
            {
                case "stream-game":
                case "stream-game-state":
                case "stream-stop":
                case "stream-launch-failed":
                    return StreamGameMessage(type, Text(root, "id") ?? "");
                case "widget-visibility":
                {
                    bool vis = Flag(root, "visible");
                    _widgetVisible = vis;
                    _widgetVisibleUntil = vis ? Environment.TickCount64 + 12000 : 0;
                    _xbox.Wake();
                    return "{\"ok\":true}";
                }
                case "widget-state":
                    // Le widget Game Bar est activement affiché : maintient la protection Game Bar tant qu'il reste visible
                    if (fromWidget && _widgetVisible) _widgetVisibleUntil = Environment.TickCount64 + 8000;
                    // Jeu en cours, pour la section « Jeu » du widget
                    var g = _game;
                    return JsonSerializer.Serialize(new { game = g != null && g.Seen ? new { id = g.Id, name = g.Name ?? Native.WindowTitle(g.Window), dir = g.Dir, steamAppId = g.SteamAppId } : null, mouse = _pads.MouseMode, builtin = _xbox.BuiltinOn });
                case "lossless":
                    // Widget : mise à l'échelle de Lossless Scaling, par son raccourci global (Ctrl + Alt + S par défaut)
                    Native.SendKeys(0x11 /* Ctrl */, Native.VK_MENU, 0x53 /* S */);
                    break;
                case "gamebar-close":
                    // Widget : B (rond) ferme la Game Bar, par son raccourci (Windows + G)
                    _widgetVisible = false;
                    _widgetVisibleUntil = 0;
                    Native.SendKeys(Native.VK_LWIN, 0x47 /* G */);
                    break;
                case "show":
                    // Widget : « Ouvrir KaneMode » (accueil, ou une page)
                    ResumeWebView();
                    _externalOpen.End();
                    _returnTo = IntPtr.Zero;
                    StopForegroundWatch();
                    DropLaunchCover();
                    StopInsisting();
                    if (WindowState == WindowState.Minimized) WindowState = WindowState.Maximized;
                    Show();
                    Native.ForceForeground(Hwnd);
                    Web.Focus();
                    Post(new { type = "home", page = Text(root, "page") });
                    break;
                case "overlay-level":
                    if (root.TryGetProperty("level", out var lvl) && lvl.TryGetInt32(out int ovLevel))
                        _perf.SetLevel(ovLevel);
                    break;
                case "exit":
                    ExitToDesktop();
                    break;
                case "power":
                    string action = root.TryGetProperty("action", out var a) ? a.GetString() ?? "" : "";
                    if (action is "sleep" or "shutdown" or "restart") { _idleSuspended = true; _idleProtection.Dispose(); }
                    if (action == "desktop") ExitToDesktop();
                    else if (!Native.Power(action, new WindowInteropHelper(this).Handle)) Log.Write($"Action inconnue : {action}");
                    break;
                case "return":
                    // Menu ou accès rapide refermé : retour à la fenêtre d'où l'on venait
                    if (_returnTo != IntPtr.Zero) {
                        IntPtr destination = _returnTo;
                        if (Stores.Contains(Native.ProcessName(Native.WindowProcessId(destination))) || IsShell(destination)) BeginExternalOpen(null);
                        Native.Activate(destination); _returnTo = IntPtr.Zero;
                    }
                    break;
                case "foreground":
                    string? title = root.TryGetProperty("window", out var w) ? w.GetString() : null;
                    if (string.IsNullOrEmpty(title)) { BeginExternalOpen(Text(root, "id"), Flag(root, "directPads"), Text(root, "padMode") ?? "auto", PadProfileOf(root)); break; }
                    _externalOpen.End();
                    if (title == KanePlayTitle)
                    {
                        // Nettoie tout de suite une éventuelle couverture Topmost ou une instance en cours de fermeture,
                        // et libère HidHide + la manette virtuelle pendant toute la fenêtre de démarrage SDL de KanePlay.
                        DropLaunchCover();
                        Topmost = false;
                        KillClosingKanePlayNow();
                        _kanePlayLaunchingUntil = Environment.TickCount64 + 8000;
                        _kanePlayRunning = true;
                        _kanePlayCheckedAt = Environment.TickCount64;
                        _pads.SuppressPadCombos = true;
                        _xbox.Wake();
                        Native.GiveForegroundToProcess("KanePlay", SnapshotClosingKanePlayPids());
                    }
                    else
                    {
                        // Le mode souris reste activé tant que l'utilisateur ne le coupe pas.
                        Native.GiveForeground(title);
                    }
                    if (!string.IsNullOrEmpty(title)) WatchForeground(title);
                    break;
                case "launch":
                    // Jeu lancé : écran de lancement par-dessus tout, puis retour ici à sa fermeture.
                    // Le mode souris peut aussi servir dans le jeu ; il reste un choix explicite.
                    _externalOpen.End();
                    StartGameWatch(Text(root, "id") ?? "", SteamApp(root), Text(root, "dir"), Flag(root, "cover"), name: Text(root, "name"), directPads: Flag(root, "directPads"), padMode: Text(root, "padMode") ?? "auto", padProfile: PadProfileOf(root));
                    break;
                case "launch-cancel":
                    DropLaunchCover();
                    break;
                case "game-query":
                    QueryGame(Text(root, "id") ?? "", SteamApp(root), Text(root, "dir"), Flag(root, "directPads"), Text(root, "padMode") ?? "auto", PadProfileOf(root));
                    break;
                case "game-pad-profile":
                    if (_game != null && _game.Id == (Text(root, "id") ?? ""))
                    {
                        var prof = PadProfileOf(root);
                        _game.PadProfile = prof;
                        _xbox.SetGameProfile(prof);
                    }
                    break;
                case "game-front":
                    // « Reprendre » : le jeu en cours repasse devant
                    _externalOpen.End();
                    FrontGame(Text(root, "id") ?? "", Text(root, "dir"));
                    break;
                case "game-stop":
                    StopGame(Text(root, "id") ?? "", Text(root, "dir"), Flag(root, "force"));
                    break;
                case "external-cancel":
                    _preparedLaunch = null;
                    _externalOpen.End();
                    if (_game is not { Cover: true }) { _xbox.SetGameLaunching(false); if (_game == null) _xbox.SetGameProfile(null); }
                    _xbox.Wake();
                    break;
                case "idle-protection":
                    _preventIdleLock = Flag(root, "enabled");
                    UpdateIdleProtection();
                    break;
                case "buttons":
                    // Actions des boutons de la console, envoyées par l'interface au démarrage et à chaque changement
                    foreach (string key in new[] { "cc", "ac", "ac-hold" })
                        if (root.TryGetProperty(key, out var v) && v.GetString() is string act) _buttonActions[key] = act;
                    if (root.TryGetProperty("blockPrompt", out var bp)) _blockAsusPrompt = bp.ValueKind == JsonValueKind.True;
                    break;
                case "pad-shortcuts":
                {
                    // Raccourcis système (Game Bar, Multitâche) pour les manettes non-Xbox et combinaisons universelles
                    var cur = _pads.ShortcutConfig;
                    var cfg = new PadShortcuts.Config(
                        GuideEnabled: root.TryGetProperty("guideEnabled", out var ge) ? ge.ValueKind != JsonValueKind.False : cur.GuideEnabled,
                        GuideShort: Text(root, "guideShort") ?? cur.GuideShort,
                        GuideLong: Text(root, "guideLong") ?? cur.GuideLong,
                        ExtraAction: Text(root, "extraAction") ?? cur.ExtraAction,
                        TouchpadExtra: root.TryGetProperty("touchpadExtra", out var te) ? te.ValueKind == JsonValueKind.True : cur.TouchpadExtra,
                        ComboEnabled: root.TryGetProperty("comboEnabled", out var ce) ? ce.ValueKind != JsonValueKind.False : cur.ComboEnabled);
                    _pads.ConfigureShortcuts(cfg);
                    _xbox.StripNonXboxGuide = cfg.GuideEnabled;
                    break;
                }
                case "stay":
                    _returnTo = IntPtr.Zero; // l'utilisateur est allé ailleurs dans KaneMode
                    break;
                case "refocus":
                    // WebView2 a perdu le focus interne de Chromium alors que l'app envoie des entrées manette
                    IntPtr curFg = Native.GetForegroundWindow();
                    if (curFg == Hwnd || (curFg != IntPtr.Zero && Native.RootWindow(curFg) == Hwnd)) Web.Focus();
                    break;
                case "log":
                    // Diagnostic de l'interface (ex. source de la manette), dans kanemode.log
                    string line = Text(root, "text") ?? "";
                    if (line.Length > 0) Log.Write("[interface] " + (line.Length > 300 ? line[..300] : line));
                    break;
                case "hello":
                    PostDisplayIdentity(force: true);
                    Post(new
                    {
                        type = "native",
                        version = typeof(App).Assembly.GetName().Version?.ToString(3),
                        data = Paths.Data,
                        handheld = _buttons.IsAllyDevice || Native.FullScreenExperienceActive,
                        padConnected = _pads.HasConnectedPad,
                    });
                    if (_pads.MouseMode) Post(new { type = "mouse-mode", on = true });
                    PushPadSnapshotIfOurs();
                    try { Core?.PostWebMessageAsJson("{\"type\":\"pad-battery\",\"pads\":" + _pads.CurrentBatteryJson + "}"); } catch (InvalidOperationException) { }
                    break;
                case "xbox-pad":
                    // Paramètres → Manette / Accès rapide → Manettes : manette Xbox pour les jeux et priorité externe
                    if (root.TryGetProperty("enabled", out _)) _xbox.Configure(Flag(root, "enabled"));
                    if (root.TryGetProperty("preferExternal", out _)) _xbox.SetPreferExternal(Flag(root, "preferExternal"));
                    Post(_xbox.State());
                    break;
                case "builtin-pad":
                    // Interrupteur « Manette intégrée » (Paramètres, widget Game Bar) ; sans « on » : son état
                    if (root.TryGetProperty("on", out _))
                    {
                        bool wantBuiltin = Flag(root, "on");
                        _xbox.SetBuiltin(wantBuiltin);
                        if (wantBuiltin) _buttons.ScheduleEnsureGamepadMode(150, fullInit: true, reason: "manette intégrée réactivée", throttleMs: 0);
                    }
                    if (!fromWidget) Post(_xbox.State());
                    return JsonSerializer.Serialize(new { on = _xbox.BuiltinOn });
                case "ally-heal":
                    // Touche clavier émise par le Mode Bureau ASUS alors qu'aucun bouton XInput n'est vu : rebascule le MCU en Mode Manette
                    if (_buttons.IsAllyDevice && _xbox.BuiltinOn)
                        _buttons.ScheduleEnsureGamepadMode(40, fullInit: false, reason: "sortie automatique du Mode Bureau ASUS", throttleMs: 3000);
                    break;
                case "pads-reconnect":
                    // Accès rapide : « Reconnecter les manettes »
                    Log.Write("Manettes : reconnexion demandée");
                    ReconnectPads();
                    break;
                case "mouse-pad":
                {
                    // Manette vue par l'interface pendant le mode souris (mode Xbox : XInput muet)
                    var r = root;
                    double D(string k) => r.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.Number ? v.GetDouble() : 0;
                    _pads.SetUiPad((ushort)D("b"), D("lx"), D("ly"), D("rx"), D("ry"), Text(root, "source") ?? "", !root.TryGetProperty("connected", out var connected) || connected.ValueKind != JsonValueKind.False);
                    break;
                }
                case "mouse-mode":
                    // Interface (Start maintenu vu par WebView2, quand l'app ne l'a pas vu elle-même) ou
                    // widget Game Bar (interrupteur « Mode souris »)
                    bool on = Flag(root, "on");
                    if (!fromWidget && on && Environment.TickCount64 - _pads.LastToggle < 2500) return null; // déjà basculé par l'app
                    _pads.SetMouseMode(on, fromWidget ? "widget Game Bar" : $"interface, manette : {_lastPadFocus}");
                    return JsonSerializer.Serialize(new { on = _pads.MouseMode });
                case "osk":
                    if (fromWidget) Native.SendKeys(Native.VK_LWIN, 0x47 /* G */); // referme la Game Bar pour taper dans la fenêtre dessous
                    _ = Task.Delay(fromWidget ? 220 : 0).ContinueWith(_ => Dispatcher.BeginInvoke(() =>
                    {
                        if (root.TryGetProperty("open", out var op)) { if (op.ValueKind == JsonValueKind.True) _osk.Show(); else _osk.Hide(); }
                        else _osk.Toggle();
                        _xbox.Wake();
                    }));
                    return JsonSerializer.Serialize(new { open = !_osk.IsOpen });
            }
        }
        catch (Exception ex)
        {
            Log.Write("Message de l'interface invalide : " + ex.Message);
        }
        return null;
    }

    private static string? Text(JsonElement o, string name) =>
        o.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
    private static bool Flag(JsonElement o, string name) =>
        o.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.True;
    private static int SteamApp(JsonElement o) =>
        o.TryGetProperty("steamAppId", out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetInt32(out int n) ? n : 0;
    private static PadProfile? PadProfileOf(JsonElement o) =>
        o.TryGetProperty("padProfile", out var v) ? PadProfile.FromJson(v) : null;

    private void Post(object message)
    {
        var core = Core;
        if (core == null) return;
        try { core.PostWebMessageAsJson(JsonSerializer.Serialize(message)); }
        catch (InvalidOperationException) { /* moteur arrêté ou en train de redémarrer */ }
    }

    private bool _closing;
    /// <summary>Moteur de l'interface, ou null quand KaneMode se ferme (WebView2 déjà libéré).</summary>
    private CoreWebView2? Core
    {
        get
        {
            if (_closing) return null;
            try { return Web.CoreWebView2; }
            catch (ObjectDisposedException) { return null; }
        }
    }

    // ---------- Suspension et mémoire de WebView2 en arrière-plan ----------
    // KaneMode reste ouvert derrière les jeux : après 8 s en arrière-plan, le front met en pause ses
    // boucles/animations (ui-background), WebView2 est masqué, passe en mémoire réduite puis suspendu
    // via TrySuspendAsync() (~0 % CPU/GPU derrière un jeu), et reprend instantanément au retour.
    private readonly System.Windows.Threading.DispatcherTimer _lighten = new() { Interval = TimeSpan.FromSeconds(8) };
    private bool _memoryLow, _uiBgPaused, _webSuspended;

    private bool CanSuspendWebView()
    {
        if (_closing || !_ready || IsActive || _osk.IsOpen || _game is { Cover: true }) return false;
        // Jamais pendant la fenêtre de démarrage sans jeu actif (protège l'intro #boot en Xbox FSE)
        if (_game == null && !_kanePlayOpen && Environment.TickCount64 - _readyAt < 15000) return false;
        // Jamais si KaneMode, son hôte WebView2 ou une superposition système (Game Bar / Multitâche) est devant
        IntPtr fg = Native.GetForegroundWindow();
        if (fg == _hwnd || (fg != IntPtr.Zero && Native.RootWindow(fg) == _hwnd) || IsSystemOverlayActive(fg)) return false;
        // Ne masquer / suspendre WebView2 que derrière un jeu, KanePlay, réduit ou réellement recouvert par une autre fenêtre
        return _game is { Seen: true, Cover: false } || _kanePlayOpen || WindowState == WindowState.Minimized || (_hwnd != IntPtr.Zero && !Native.IsTopVisibleWindow(_hwnd));
    }

    private async Task SuspendWebViewAsync()
    {
        if (!CanSuspendWebView()) return;
        SetMemoryLow(true);
        if (!_uiBgPaused)
        {
            _uiBgPaused = true;
            Post(new { type = "ui-background", paused = true });
        }
        // Laisse une courte fenêtre au rendu WebView2 pour traiter ui-background et appliquer body.bg-paused
        await Task.Delay(60);
        if (!CanSuspendWebView() || !_uiBgPaused)
        {
            if (!_closing && _uiBgPaused) ResumeWebView();
            return;
        }
        var core = Core;
        if (core == null) return;
        _webSuspended = true;
        Web.Visibility = Visibility.Hidden;
        try
        {
            bool ok = await core.TrySuspendAsync();
            if (ok) Log.Write("WebView2 suspendu en arrière-plan (mode jeu / économie d'énergie)");
        }
        catch (Exception ex) when (ex is InvalidOperationException or System.Runtime.InteropServices.COMException or NotImplementedException) { }
    }

    private void ResumeWebView()
    {
        _lighten.Stop();
        if (_webSuspended)
        {
            _webSuspended = false;
            try { Core?.Resume(); }
            catch (Exception ex) when (ex is InvalidOperationException or System.Runtime.InteropServices.COMException) { }
            Web.Visibility = Visibility.Visible;
        }
        SetMemoryLow(false);
        if (_uiBgPaused)
        {
            _uiBgPaused = false;
            Post(new { type = "ui-background", paused = false });
            try { Core?.PostWebMessageAsJson("{\"type\":\"pad-battery\",\"pads\":" + _pads.CurrentBatteryJson + "}"); }
            catch (InvalidOperationException) { }
        }
    }

    private void SetMemoryLow(bool low)
    {
        if (low == _memoryLow || IsActive && low) return;
        var core = Core;
        if (core == null) return;
        try
        {
            core.MemoryUsageTargetLevel = low ? CoreWebView2MemoryUsageTargetLevel.Low : CoreWebView2MemoryUsageTargetLevel.Normal;
            _memoryLow = low;
        }
        catch (Exception ex) when (ex is InvalidOperationException or System.Runtime.InteropServices.COMException or NotImplementedException) { }
    }

    private bool _leaving;

    /// <summary>
    /// Quitte KaneMode après la sortie du mode Xbox ; Windows peut demander confirmation.
    /// </summary>
    private async void ExitToDesktop(bool quit = true)
    {
        if (_leaving) return;
        _leaving = true;
        try
        {
            Native.EnsureDesktop();
            if (Native.FullScreenExperienceActive)
            {
                Log.Write("Fermeture de KaneMode : sortie du mode Xbox");
                Native.ForceForeground(Hwnd);
                Native.SendKeys(Native.VK_LWIN, Native.VK_F11);
                var deadline = DateTime.UtcNow.AddSeconds(30);
                while (Native.FullScreenExperienceActive && DateTime.UtcNow < deadline) await Task.Delay(250);
                if (Native.FullScreenExperienceActive)
                {
                    Log.Write("Le mode Xbox est resté actif");
                    Post(new { type = "desktop-failed" });
                    return;
                }
                if (quit) Close();
                return;
            }
            if (quit) { Close(); return; }
            Log.Write("Bureau Windows : KaneMode réduit, toujours ouvert");
            WindowState = WindowState.Minimized;
        }
        finally { _leaving = false; }
    }

    /// <summary>Écran d'erreur : Échap quitte, Entrée réessaie (clavier ou manette via Steam Input / pilotes).</summary>
    private async void OnKeyDown(object sender, KeyEventArgs e)
    {
        MaybeHealAllyDesktopInput();
        if (!_failed) return;
        if (e.Key == Key.Escape) { e.Handled = true; ExitToDesktop(quit: true); } // démarrage raté : on quitte vraiment
        else if (e.Key == Key.Enter)
        {
            e.Handled = true;
            _host.Dispose();
            _host = new HostProcess();
            await StartAsync();
        }
    }
}
