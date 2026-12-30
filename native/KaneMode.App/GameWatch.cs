using System.IO;
using System.Windows;
using System.Windows.Threading;
using Microsoft.Win32;

namespace KaneMode;

/// <summary>
/// Jeu lancé depuis KaneMode. Pendant le lancement, KaneMode reste au-dessus de tout avec son écran
/// de lancement (Steam qui démarre reste caché) jusqu'à ce que la fenêtre du jeu apparaisse. Chaque
/// nouvelle fenêtre du jeu est ensuite mise devant une fois (un programme de démarrage qui passe la
/// main au vrai jeu laisse sinon KaneMode devant). Quand le jeu se ferme, KaneMode revient au premier
/// plan : en mode Xbox, Windows le fait parfois de lui-même, sur le bureau jamais.
///
/// « Le jeu tourne » = un processus lancé depuis son dossier d'installation (fiable même quand un
/// lanceur relance le jeu sous un autre processus), ou Steam qui le dit en cours. Sans dossier connu,
/// on suit sa fenêtre.
/// </summary>
public partial class MainWindow
{
    // Boutiques et lanceurs : leurs fenêtres ne sont pas le jeu, et elles repassent souvent devant
    // quand il se ferme
    private static readonly HashSet<string> Stores = new(StringComparer.OrdinalIgnoreCase)
    {
        "steam", "steamwebhelper", "steamservice", "steamerrorreporter", "gameoverlayui", "gameoverlayui64",
        "EpicGamesLauncher", "EpicWebHelper", "GalaxyClient", "GalaxyClient Helper", "upc", "UplayWebCore",
        "EADesktop", "EABackgroundService", "Battle.net", "Amazon Games UI", "XboxPcApp", "XboxPcAppFT",
        "Playnite.DesktopApp", "Playnite.FullscreenApp", "Playnite.BrowserProcess",
    };
    // Windows, la Game Bar, ASUS et KaneMode lui-même
    private static readonly HashSet<string> Shell = new(StringComparer.OrdinalIgnoreCase)
    {
        "explorer", "ShellExperienceHost", "StartMenuExperienceHost", "SearchHost", "SearchApp", "TextInputHost",
        "LockApp", "SystemSettings", "GameBar", "GameBarFTServer", "XboxGameBar", "XboxGameBarWidgets",
        "GameBarElevatedFT_Alias", "GameBarPresenceWriter", "ApplicationFrameHost", "gamingservices",
        "ArmouryCrate", "ArmouryCrateSE", "ArmourySocketServer", "KaneMode", "KaneMode.Widget", "KanePlay", "msedgewebview2", "node",
    };

    private sealed class GameState
    {
        public string Id = "";
        public string? Name; // nom affiché (widget Game Bar)
        public int SteamAppId;
        public string? Dir;
        public bool Cover;
        public bool DirectPads;
        public string PadMode = "auto";
        public PadProfile? PadProfile;
        public DateTime Started = DateTime.UtcNow;
        public HashSet<IntPtr> Before = new();
        public HashSet<IntPtr> BeforeAll = new();
        // Fenêtres du jeu déjà mises devant (une seule fois chacune : on peut revenir à KaneMode)
        public HashSet<IntPtr> Pushed = new();
        public IntPtr Window;
        public uint Pid;
        public string Process = "";
        public bool Seen;
        public bool Launched; // lancé depuis KaneMode (pas un jeu trouvé déjà en cours)
        public DateTime? Gone;
        public DateTime InsistUntil;
        // Smart Launch Watcher : fenêtre bloquante en cours (EULA, conflit cloud, redist, anti-triche, UAC)
        public IntPtr BlockerWindow;
        public bool AutoMouseForBlocker;
        public bool SecureDesktopNotified;
    }

    // Durée maximale de l'écran de lancement par-dessus tout : au-delà, Steam attend peut-être une réponse
    private const int CoverSeconds = 25;
    private GameState? _game;
    private DispatcherTimer? _gameTimer;

    /// <summary>
    /// Dossier d'installation utilisable pour reconnaître les processus du jeu : pas une racine de
    /// disque ni un dossier système qui contiendrait bien d'autres programmes.
    /// </summary>
    private static string? GameDir(string? dir)
    {
        if (string.IsNullOrWhiteSpace(dir) || !Path.IsPathFullyQualified(dir)) return null;
        string full;
        try { full = Path.GetFullPath(dir).TrimEnd('\\') + "\\"; }
        catch (Exception e) when (e is ArgumentException or NotSupportedException or PathTooLongException) { return null; }
        if (full.Count(c => c == '\\') < 3) return null; // « C:\Jeux\ » au moins deux niveaux : « C:\Jeux\Hades\ »
        var broad = new[]
        {
            Environment.SpecialFolder.ProgramFiles, Environment.SpecialFolder.ProgramFilesX86, Environment.SpecialFolder.Windows,
            Environment.SpecialFolder.UserProfile, Environment.SpecialFolder.Desktop, Environment.SpecialFolder.LocalApplicationData,
            Environment.SpecialFolder.ApplicationData, Environment.SpecialFolder.MyDocuments,
        };
        foreach (var f in broad)
        {
            string p = Environment.GetFolderPath(f);
            if (p.Length > 0 && string.Equals(full, p.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase)) return null;
        }
        return full;
    }

    private void StartGameWatch(string id, int steamAppId, string? dir, bool cover, bool alreadyRunning = false, string? name = null, bool directPads = false, string padMode = "auto", PadProfile? padProfile = null)
    {
        StopGameWatch();
        var s = new GameState { Id = id, Name = name, SteamAppId = steamAppId, Dir = GameDir(dir), Cover = cover, DirectPads = directPads, PadMode = padMode, PadProfile = padProfile, Launched = !alreadyRunning, Before = new(Native.VisibleWindows()), BeforeAll = new(Native.VisibleTopAndModalWindows()) };
        // Les applis Store peuvent afficher leur fenêtre avant le retour de ShellExecute.
        // Conserver le relevé effectué avant le lancement, pas seulement celui après la réponse.
        if (!alreadyRunning && _preparedLaunch is { } prepared && prepared.Id == id)
        {
            s.Before = prepared.Before;
            s.BeforeAll = prepared.BeforeAll;
            if (!s.DirectPads && prepared.DirectPads) s.DirectPads = true;
            if (s.PadMode == "auto" && prepared.PadMode != "auto") s.PadMode = prepared.PadMode;
            s.PadProfile ??= prepared.PadProfile;
        }
        _preparedLaunch = null;
        if (alreadyRunning)
        {
            // Jeu trouvé en cours (lancé avant, ou KaneMode relancé) : ses fenêtres actuelles restent où elles sont
            s.Seen = true;
            foreach (IntPtr h in GameWindows(s)) s.Pushed.Add(h);
        }
        _game = s;
        _perf.SetGameRunning(true);
        _pads.QuitArmed = id.StartsWith("rom:", StringComparison.Ordinal);
        _xbox.SetGameProfile(_pads.QuitArmed ? null : s.PadProfile);
        _xbox.SetGameLaunching(!_pads.QuitArmed && !s.DirectPads && !alreadyRunning);
        _xbox.Wake();
        if (cover) Topmost = true;
        Log.Write($"{(alreadyRunning ? "Jeu en cours suivi" : "Lancement suivi")} : {id}{(steamAppId != 0 ? $", Steam {steamAppId}" : "")}{(s.Dir != null ? $", dossier {s.Dir}" : ", sans dossier")}{(s.DirectPads ? ", manettes directes" : "")}{(cover ? " (écran de lancement par-dessus)" : "")}{(Native.FullScreenExperienceActive ? ", mode Xbox" : ", bureau")}");
        _lastForeground = IntPtr.Zero;
        _gameTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(alreadyRunning ? 1000 : 250) };
        _gameTimer.Tick += (_, _) => { if (_game == s) GameTick(s); };
        _gameTimer.Start();
    }

    private void StopGameWatch()
    {
        if (_game is { AutoMouseForBlocker: true })
        {
            _game.AutoMouseForBlocker = false;
            if (_pads.MouseMode) _pads.SetMouseMode(false, "fin du suivi de lancement");
        }
        _gameTimer?.Stop();
        _gameTimer = null;
        _game = null;
        _perf.SetGameRunning(false);
        _pads.QuitArmed = false;
        Topmost = false;
        _xbox.SetGameProfile(null);
        _xbox.SetGameLaunching(false);
        _xbox.Wake();
    }

    /// <summary>
    /// Select + Start (ou Échap) maintenus pendant un jeu d'émulateur : ses fenêtres sont priées de se
    /// fermer (l'émulateur enregistre la partie), puis il est arrêté s'il tourne encore 4 s plus tard.
    /// Le suivi du jeu voit sa fin et ramène KaneMode devant.
    /// </summary>
    private void QuitEmulatedGame(string how, bool full = false)
    {
        var s = _game;
        if (s == null || !s.Id.StartsWith("rom:", StringComparison.Ordinal)) return;
        Log.Write($"Quitter le jeu ({how}{(full ? ", partie oubliée" : "")}) : {s.Id}");
        // full : l'interface fait oublier la reprise automatique une fois le jeu fermé (game-ended)
        Post(new { type = "game-quitting", id = s.Id, full });
        StopGame(s.Id, s.Dir, force: false);
        var timer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(4) };
        timer.Tick += (_, _) =>
        {
            timer.Stop();
            if (_game != s) return;
            string? d = GameDir(s.Dir);
            bool alive = (d != null && Native.ProcessesIn(d).Count > 0) || (s.Pid != 0 && Native.ProcessRunning(s.Pid));
            if (alive) StopGame(s.Id, s.Dir, force: true);
        };
        timer.Start();
    }

    /// <summary>Retire l'écran de lancement (B, bouton de la console) sans cesser de suivre le jeu.</summary>
    private void DropLaunchCover()
    {
        if (_game == null || !_game.Cover) return;
        _game.Cover = false;
        Topmost = false;
        if (_game.Seen) { _xbox.SetGameLaunching(false); _xbox.Wake(); _perf.ProbeAfterReturn(); }
    }

    private void GameTick(GameState s)
    {
        double elapsed = (DateTime.UtcNow - s.Started).TotalSeconds;
        // Jeu lancé depuis plus de 90 s : vérifié toutes les 2 s (retour rapide à la fermeture, 2× moins de réveils)
        if (s.Seen && elapsed > 90 && _gameTimer != null && _gameTimer.Interval < TimeSpan.FromSeconds(2))
            _gameTimer.Interval = TimeSpan.FromSeconds(2);
        // Une seule énumération des processus du dossier par tick (partagée entre IsRunning et NewGameWindow)
        List<uint>? dirPids = s.Dir != null ? Native.ProcessesIn(s.Dir) : null;
        bool running = IsRunning(s, dirPids);
        LogForeground(s);

        // Smart Launch Watcher : pendant les 90 premières secondes, détecte tout de suite les fenêtres
        // bloquantes (UAC, EULA, conflit Steam Cloud, redistribuable, anti-triche, connexion boutique)
        // au lieu de laisser l'écran de lancement les masquer 25 secondes.
        if (s.Launched && elapsed < 90 && (s.Cover || !s.Seen || s.BlockerWindow != IntPtr.Zero))
            CheckLaunchBlockers(s);

        // Nouvelle fenêtre du jeu : devant, une fois (inutile d'énumérer EnumWindows en régime établi si la fenêtre est déjà active)
        bool steadyWindow = s.Seen && elapsed > 90 && s.Window != IntPtr.Zero && Native.IsAppWindow(s.Window);
        IntPtr win = steadyWindow ? IntPtr.Zero : NewGameWindow(s, dirPids);
        if (win != IntPtr.Zero)
        {
            bool first = s.Window == IntPtr.Zero;
            Adopt(s, win);
            if (!_externalOpen.Active) ShowGame(s, win);
            else s.Pushed.Add(win);
            if (first) Post(new { type = "game-started", id = s.Id });
            running = true;
        }
        else if (!_externalOpen.Active && s.InsistUntil > DateTime.UtcNow && Native.GetForegroundWindow() == Hwnd && Native.IsAppWindow(s.Window))
        {
            // KaneMode a repris le focus juste après (fenêtre fermée devant lui, Windows qui refuse) : on insiste
            Log.Write($"KaneMode est repassé devant « {Native.WindowTitle(s.Window)} » : le jeu revient devant");
            Native.Raise(s.Window);
            Native.PlaceBelow(Hwnd, s.Window);
        }

        if (running)
        {
            if (!s.Seen) Post(new { type = "game-state", id = s.Id, running = true });
            s.Seen = true;
            s.Gone = null;
            if (!s.Cover) _xbox.SetGameLaunching(false);
        }

        // Lancement : l'écran de lancement ne reste pas indéfiniment
        if (s.Cover && elapsed > CoverSeconds)
        {
            // Rien n'a pris le premier plan : une petite fenêtre (lanceur externe hors dossier Steam/Epic,
            // anti-triche, choix d'options de Steam…) attend peut-être derrière l'écran de lancement.
            IntPtr late = FindNewWindow(s, anySize: true);
            DropLaunchCover();
            if (late != IntPtr.Zero)
            {
                Adopt(s, late);
                ShowGame(s, late);
                Post(new { type = "game-started", id = s.Id });
                return;
            }
            IntPtr store = NewStoreDialog(s);
            Log.Write($"Le jeu n’est pas apparu en {CoverSeconds} s : écran de lancement retiré" + (store != IntPtr.Zero ? $", « {Native.WindowTitle(store)} » mise devant" : ""));
            if (store != IntPtr.Zero) Native.ForceForeground(store);
            Post(new { type = "launch-timeout", id = s.Id });
        }

        if (running) return;
        if (!s.Seen)
        {
            if (elapsed > 600)
            {
                Log.Write("Le jeu n’a pas démarré : suivi abandonné");
                StopGameWatch();
            }
            return;
        }

        // Plus rien ne tourne : pendant la phase de démarrage (< 90 s, ex. lanceur Infinity Nikki qui se
        // ferme en passant le relais à Anti-Cheat Expert + le vrai jeu), on laisse 12 s sans voler le
        // premier plan pour ne pas interrompre l'initialisation de l'anti-triche en mode Xbox.
        bool handoffPhase = elapsed < 90;
        if (s.Gone == null)
        {
            s.Gone = DateTime.UtcNow;
            s.InsistUntil = DateTime.MinValue;
            if (!_externalOpen.Active && !handoffPhase) BackToKaneMode();
        }
        double grace = handoffPhase ? 12 : (s.Dir != null ? 3 : Native.ProcessRunning(s.Pid) ? 20 : 4);
        if ((DateTime.UtcNow - s.Gone.Value).TotalSeconds < grace) return;
        Log.Write($"Jeu fermé ({(s.Process != "" ? s.Process : s.Id)}) : retour à KaneMode");
        string id = s.Id;
        StopGameWatch();
        ReturnFromGame(id);
    }

    /// <summary>
    /// Met une fenêtre du jeu devant : KaneMode quitte « toujours au-dessus » (ce qui le remet en tête
    /// des fenêtres normales), le jeu passe au premier plan et KaneMode se range juste derrière.
    /// Pendant 4 s, si KaneMode reprend le focus, le jeu est remis devant.
    /// </summary>
    private void ShowGame(GameState s, IntPtr win)
    {
        s.Pushed.Add(win);
        DropLaunchCover();
        Log.Write($"« {Native.WindowTitle(win)} » mise au premier plan");
        Native.Raise(win);
        Native.PlaceBelow(Hwnd, win);
        s.InsistUntil = DateTime.UtcNow.AddSeconds(4);
        _perf.ProbeAfterReturn();
        // Empêche Armoury Crate SE (mode Auto) de basculer le MCU ROG Ally / Ally X en Mode Bureau (clavier/souris)
        // lorsque la fenêtre d'un jeu non enregistré dans Armoury Crate prend le premier plan.
        if (_buttons.IsAllyDevice && _xbox.BuiltinOn && !_pads.MouseMode)
        {
            _buttons.ScheduleEnsureGamepadMode(250, fullInit: false, reason: "prise de focus du jeu", throttleMs: 500);
            _buttons.ScheduleEnsureGamepadMode(1200, fullInit: false, reason: null, throttleMs: 0);
        }
    }

    /// <summary>
    /// Journal : chaque fenêtre qui prend le premier plan pendant le suivi (ce que fait Windows,
    /// Steam ou le mode Xbox entre le lancement et la fin du jeu).
    /// </summary>
    private IntPtr _lastForeground;
    private void LogForeground(GameState s)
    {
        IntPtr fg = Native.GetForegroundWindow();
        if (fg == _lastForeground) return;
        _lastForeground = fg;
        if (fg == IntPtr.Zero) { Log.Write("Premier plan : aucune fenêtre"); return; }
        Log.Write($"Premier plan : « {Native.WindowTitle(fg)} » ({(fg == Hwnd ? "KaneMode" : Native.ProcessName(Native.WindowProcessId(fg)))}{(IsLarge(fg) ? ", grande" : "")})");
    }

    /// <summary>L'utilisateur revient lui-même sur KaneMode (bouton, accès rapide) : on ne le renvoie pas au jeu.</summary>
    private void StopInsisting()
    {
        if (_game != null) _game.InsistUntil = DateTime.MinValue;
    }

    private bool IsRunning(GameState s, List<uint>? dirPids = null)
    {
        if (s.Dir != null && (dirPids ?? Native.ProcessesIn(s.Dir)).Count > 0) return true;
        if (s.SteamAppId != 0 && SteamRunning(s.SteamAppId)) return true;
        return s.Window != IntPtr.Zero && WindowAlive(s);
    }

    private void Adopt(GameState s, IntPtr hwnd)
    {
        if (s.Window == hwnd) return;
        s.Window = hwnd;
        s.Pid = Native.WindowProcessId(hwnd);
        s.Process = Native.ProcessName(s.Pid);
        s.Gone = null;
        s.BlockerWindow = IntPtr.Zero;
        if (s.AutoMouseForBlocker)
        {
            s.AutoMouseForBlocker = false;
            if (_pads.MouseMode) _pads.SetMouseMode(false, "jeu démarré après fenêtre bloquante");
        }
        Log.Write($"Fenêtre du jeu : « {Native.WindowTitle(hwnd)} » ({s.Process})");
        if (!s.DirectPads && s.PadMode != "xbox" && HasKernelAntiCheatProcess(s))
        {
            s.DirectPads = true;
            Log.Write($"Anti-triche noyau détecté pour « {s.Process} » : passage en manettes directes");
            _xbox.SetGameLaunching(false);
            _xbox.Wake();
        }
        // Synchronise Magpie auto (si activé pour ce jeu) avec le véritable exécutable et la classe Win32 de la fenêtre
        if (_ready && !string.IsNullOrEmpty(s.Id) && !s.Id.StartsWith("rom:", StringComparison.Ordinal)
            && !s.Id.StartsWith("stream:", StringComparison.Ordinal) && s.Id != "kaneplay")
        {
            string gameId = s.Id;
            uint pid = s.Pid;
            string winClass = Native.WindowClass(hwnd);
            if (!string.IsNullOrEmpty(winClass))
            {
                _ = Task.Run(() =>
                {
                    string? exePath = TryProcessExe(pid);
                    _host.PostQuiet("/api/upscalers/magpie-window",
                        System.Text.Json.JsonSerializer.Serialize(new { id = gameId, exe = exePath, className = winClass }));
                });
            }
        }
        // Assez souvent pour revenir sur KaneMode dès la fermeture du jeu
        if (_gameTimer != null) _gameTimer.Interval = TimeSpan.FromMilliseconds(500);
    }

    private static string? TryProcessExe(uint pid)
    {
        if (pid == 0) return null;
        try
        {
            using var p = System.Diagnostics.Process.GetProcessById((int)pid);
            return p.MainModule?.FileName;
        }
        catch { return null; }
    }

    private static bool HasKernelAntiCheatProcess(GameState s)
    {
        if (s.Process.Equals("X6Game-Win64-Shipping", StringComparison.OrdinalIgnoreCase)) return true;
        try
        {
            if (s.Pid == 0) return false;
            using var p = System.Diagnostics.Process.GetProcessById((int)s.Pid);
            string? exe = p.MainModule?.FileName;
            string? dir = exe != null ? Path.GetDirectoryName(exe) : null;
            return dir != null && Directory.Exists(Path.Combine(dir, "AntiCheatExpert"));
        }
        catch { return false; }
    }

    /// <summary>Sans dossier connu : la fenêtre suivie, ou une autre du même processus, est encore là.</summary>
    private bool WindowAlive(GameState s)
    {
        if (Native.IsAppWindow(s.Window)) return true;
        // ApplicationFrameHost porte les fenêtres de toutes les applis UWP : seule la sienne compte
        if (s.Process.Equals("ApplicationFrameHost", StringComparison.OrdinalIgnoreCase)) return false;
        foreach (IntPtr h in Native.VisibleWindows())
            if (Native.WindowProcessId(h) == s.Pid && Native.IsAppWindow(h)) { s.Window = h; return true; }
        return false;
    }

    private static bool BigEnough(IntPtr h)
    {
        var (w, ht) = Native.WindowSize(h);
        return w >= 320 && ht >= 240;
    }

    /// <summary>Fenêtres visibles des processus du jeu (dossier connu), la plus grande d'abord.</summary>
    private List<IntPtr> GameWindows(GameState s, List<uint>? dirPids = null)
    {
        if (s.Dir == null) return new();
        var pids = new HashSet<uint>(dirPids ?? Native.ProcessesIn(s.Dir));
        if (pids.Count == 0) return new();
        return Native.VisibleWindows()
            .Where(h => pids.Contains(Native.WindowProcessId(h)) && Native.IsAppWindow(h) && BigEnough(h))
            .OrderByDescending(h => { var (w, ht) = Native.WindowSize(h); return (long)w * ht; })
            .ToList();
    }

    /// <summary>Fenêtre du jeu pas encore mise devant (dossier connu, ou lanceur/jeu installé dans un autre dossier).</summary>
    private IntPtr NewGameWindow(GameState s, List<uint>? dirPids = null)
    {
        if (s.Dir != null)
        {
            IntPtr inDir = GameWindows(s, dirPids).FirstOrDefault(h => !s.Pushed.Contains(h));
            if (inDir != IntPtr.Zero) return inDir;
            // Lanceur ou jeu installé hors du dossier de la boutique (ex. Infinity Nikki Epic/standalone, anti-triche) :
            // tant que le jeu principal n'a pas de fenêtre active, toute nouvelle fenêtre d'application est adoptée.
            if (s.Window == IntPtr.Zero || !WindowAlive(s))
            {
                IntPtr ext = FindNewWindow(s, anySize: s.Cover);
                return s.Pushed.Contains(ext) ? IntPtr.Zero : ext;
            }
            return IntPtr.Zero;
        }
        IntPtr h = FindNewWindow(s, anySize: s.Cover);
        return s.Pushed.Contains(h) ? IntPtr.Zero : h;
    }

    /// <summary>
    /// Sans dossier connu : nouvelle fenêtre (absente au lancement) d'un programme qui n'est ni une
    /// boutique ni Windows, celle qui a le premier plan ou une grande fenêtre qui n'a pas pu le prendre.
    /// </summary>
    private IntPtr FindNewWindow(GameState s, bool anySize = false)
    {
        IntPtr fg = Native.GetForegroundWindow();
        if (IsNewWindow(s, fg, anySize: true)) return fg;
        foreach (IntPtr h in Native.VisibleWindows())
            if (IsNewWindow(s, h, anySize)) return h;
        return IntPtr.Zero;
    }

    private bool IsNewWindow(GameState s, IntPtr h, bool anySize)
    {
        if (h == IntPtr.Zero || h == Hwnd || h == s.BlockerWindow || s.Before.Contains(h) || !Native.IsAppWindow(h) || !BigEnough(h)) return false;
        var (w, ht) = Native.WindowSize(h);
        if (!anySize && (long)w * ht < Native.ScreenArea / 2) return false;
        uint pid = Native.WindowProcessId(h);
        if (pid == (uint)Environment.ProcessId) return false;
        string name = Native.ProcessName(pid);
        if (name == "" || Stores.Contains(name) || Shell.Contains(name)) return false;
        // Une boîte de dialogue bloquante (redistribuable, EULA, erreur #32770) n'est pas la fenêtre du jeu
        return LaunchBlockerWatcher.Classify(name, Native.WindowClass(h), Native.WindowTitle(h), IsLarge(h), w, ht) == null;
    }

    /// <summary>
    /// Surveille l'apparition de fenêtres bloquantes ou du bureau sécurisé (UAC) pendant le lancement,
    /// retire l'écran de lancement, amène la boîte devant et active temporairement le mode souris si besoin.
    /// </summary>
    private void CheckLaunchBlockers(GameState s)
    {
        if (!Native.InteractiveDesktop())
        {
            if (!s.SecureDesktopNotified)
            {
                s.SecureDesktopNotified = true;
                DropLaunchCover();
                ResumeWebView();
                Log.Write($"Smart Launch Watcher : bureau sécurisé (UAC) détecté pour {s.Id}, écran de lancement retiré");
                Post(new { type = "launch-blocker", id = s.Id, kind = "uac", title = "Autorisation administrateur Windows", autoMouse = false });
            }
            return;
        }
        // Une fenêtre bloquante déjà détectée s'est refermée ou masquée (les fenêtres Chromium/Steam gardent leur
        // titre même cachées !) : coupe aussitôt le mode souris automatique pour ne jamais bloquer la manette en jeu.
        if (s.BlockerWindow != IntPtr.Zero && !Native.IsAppWindow(s.BlockerWindow))
        {
            s.BlockerWindow = IntPtr.Zero;
            if (s.AutoMouseForBlocker)
            {
                s.AutoMouseForBlocker = false;
                if (_pads.MouseMode) _pads.SetMouseMode(false, "fenêtre bloquante refermée");
            }
        }
        uint selfPid = (uint)Environment.ProcessId;
        foreach (IntPtr h in Native.VisibleTopAndModalWindows())
        {
            if (h == IntPtr.Zero || h == Hwnd || h == s.Window || h == s.BlockerWindow || s.BeforeAll.Contains(h)) continue;
            uint pid = Native.WindowProcessId(h);
            if (pid == 0 || pid == selfPid) continue;
            string proc = Native.ProcessName(pid);
            if (proc == "" || Shell.Contains(proc)) continue;
            var (w, ht) = Native.WindowSize(h);
            string cls = Native.WindowClass(h), title = Native.WindowTitle(h);
            var match = LaunchBlockerWatcher.Classify(proc, cls, title, IsLarge(h), w, ht);
            if (match is not { } m) continue;
            s.BlockerWindow = h;
            DropLaunchCover();
            Native.ForceForeground(h);
            Native.PlaceBelow(Hwnd, h);
            if (m.NeedsMouse && !_pads.MouseMode)
            {
                s.AutoMouseForBlocker = true;
                _pads.SetMouseMode(true, $"fenêtre bloquante ({m.Kind})");
            }
            string label = string.IsNullOrWhiteSpace(title) ? m.Label : title;
            Log.Write($"Smart Launch Watcher : bloqueur « {label} » ({proc}, {cls}, {m.Kind}) mis au premier plan");
            Post(new { type = "launch-blocker", id = s.Id, kind = m.Kind, title = label, autoMouse = s.AutoMouseForBlocker });
            return;
        }
    }

    /// <summary>
    /// Nouvelle petite fenêtre d'une boutique : Steam qui demande quelque chose (options de lancement,
    /// synchronisation…). Sa grande fenêtre (bibliothèque, Big Picture) n'est jamais remise devant.
    /// </summary>
    private static IntPtr NewStoreDialog(GameState s)
    {
        foreach (IntPtr h in Native.VisibleWindows())
        {
            if (s.Before.Contains(h) || !Native.IsAppWindow(h) || IsLarge(h)) continue;
            if (Stores.Contains(Native.ProcessName(Native.WindowProcessId(h)))) return h;
        }
        return IntPtr.Zero;
    }

    private static bool IsLarge(IntPtr h)
    {
        var (w, ht) = Native.WindowSize(h);
        return (long)w * ht >= Native.ScreenArea / 2;
    }

    /// <summary>KaneMode revient devant quand le jeu est fermé.</summary>
    private void BackToKaneMode()
    {
        ResumeWebView();
        if (WindowState == WindowState.Minimized) WindowState = WindowState.Maximized;
        Show();
        Native.Raise(Hwnd);
        Web.Focus();
    }

    /// <summary>
    /// Le jeu est fermé : retour sans surveillance répétée des boutiques après la session.
    /// </summary>
    private void ReturnFromGame(string id)
    {
        ResumeWebView();
        if (!_externalOpen.Active) BackToKaneMode();
        Post(new { type = "game-ended", id });
    }

    // ---------- Demandes de l'interface : état, reprise, arrêt ----------

    /// <summary>Le jeu tourne-t-il ? S'il tourne sans être suivi, on le suit (retour ici à sa fermeture).</summary>
    private void QueryGame(string id, int steamAppId, string? dir, bool directPads = false, string padMode = "auto", PadProfile? padProfile = null)
    {
        bool running;
        if (_game != null && _game.Id == id)
        {
            if (_game.DirectPads != directPads || _game.PadMode != padMode)
            {
                _game.DirectPads = directPads;
                _game.PadMode = padMode;
                _xbox.SetGameLaunching(!_pads.QuitArmed && !_game.DirectPads && !_game.Seen);
                _xbox.Wake();
            }
            if (padProfile != null || _game.PadProfile != null)
            {
                _game.PadProfile = padProfile;
                _xbox.SetGameProfile(_pads.QuitArmed ? null : padProfile);
            }
            running = _game.Seen || IsRunning(_game);
        }
        else
        {
            string? d = GameDir(dir);
            running = (d != null && Native.ProcessesIn(d).Count > 0) || (steamAppId != 0 && SteamRunning(steamAppId));
            if (running && _game == null) StartGameWatch(id, steamAppId, dir, cover: false, alreadyRunning: true, directPads: directPads, padMode: padMode, padProfile: padProfile);
        }
        Post(new { type = "game-state", id, running });
    }

    /// <summary>Remet le jeu devant (« Reprendre »).</summary>
    private void FrontGame(string id, string? dir)
    {
        var s = _game != null && _game.Id == id ? _game : new GameState { Id = id, Dir = GameDir(dir) };
        IntPtr win = GameWindows(s).FirstOrDefault();
        if (win == IntPtr.Zero && s.Window != IntPtr.Zero && Native.IsAppWindow(s.Window)) win = s.Window;
        if (win == IntPtr.Zero)
        {
            Log.Write($"Reprendre {id} : aucune fenêtre du jeu");
            Post(new { type = "game-front-failed", id });
            return;
        }
        s.Pushed.Add(win);
        Native.Raise(win);
        Native.PlaceBelow(Hwnd, win);
    }

    /// <summary>
    /// Arrête le jeu : d'abord poliment (on demande à ses fenêtres de se fermer, le jeu peut
    /// sauvegarder ou demander confirmation), puis de force si l'interface le redemande.
    /// </summary>
    private void StopGame(string id, string? dir, bool force)
    {
        var pids = new HashSet<uint>();
        string? d = GameDir(dir);
        if (d != null) pids.UnionWith(Native.ProcessesIn(d));
        if (_game != null && _game.Id == id && _game.Pid != 0 && Native.ProcessRunning(_game.Pid)) pids.Add(_game.Pid);
        int done = 0, failed = 0;
        if (!force)
        {
            foreach (IntPtr h in Native.VisibleWindows())
                if (pids.Contains(Native.WindowProcessId(h)) && Native.IsAppWindow(h)) { Native.PostMessage(h, 0x0010 /* WM_CLOSE */, IntPtr.Zero, IntPtr.Zero); done++; }
        }
        else
        {
            foreach (uint pid in pids)
            {
                try { using var p = System.Diagnostics.Process.GetProcessById((int)pid); p.Kill(entireProcessTree: true); done++; }
                catch (Exception e) when (e is ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception or NotSupportedException)
                {
                    failed++;
                    Log.Write($"Arrêt forcé impossible (processus {pid}) : {e.Message}");
                }
            }
        }
        Log.Write($"{(force ? "Arrêt forcé" : "Fermeture demandée")} : {id}, {pids.Count} processus, {done} {(force ? "arrêtés" : "fenêtres")}{(failed > 0 ? $", {failed} refus" : "")}");
        Post(new { type = "game-stop", id, force, processes = pids.Count, done, failed });
    }

    /// <summary>Steam dit le jeu en cours (valeurs du registre de l'utilisateur).</summary>
    private static bool SteamRunning(int appId)
    {
        try
        {
            using var k = Registry.CurrentUser.OpenSubKey(@"Software\Valve\Steam");
            if (k == null) return false;
            if (k.GetValue("RunningAppID") is int v && v == appId) return true;
            using var a = k.OpenSubKey($@"Apps\{appId}");
            return a?.GetValue("Running") is int r && r != 0;
        }
        catch (Exception e) when (e is System.Security.SecurityException or UnauthorizedAccessException or System.IO.IOException) { return false; }
    }
}
