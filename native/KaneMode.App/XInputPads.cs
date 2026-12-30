using System.Runtime.InteropServices;
using System.Text;

namespace KaneMode;

/// <summary>
/// Manettes XInput (manette de la ROG Ally, manettes Xbox et compatibles) lues directement par l'app.
/// L'API Gamepad de WebView2 ne les voyait plus toujours après un passage par une autre application
/// (retour de KanePlay : manette ignorée par l'interface). Tant que KaneMode a la main, l'état des
/// manettes est envoyé à l'interface à chaque changement (ui/js/nav.js, setNativePads).
///
/// Mode souris (comme dans KanePlay) : Start maintenu 1 s bascule la manette en souris. Stick :
/// curseur ; A : clic ; Y : clic droit ; B : précédent ; RB : suivant ; LB : clic du milieu ; X maintenu :
/// le stick fait défiler ; croix : molette par crans. Il marche dans toutes les fenêtres (lanceurs, fenêtres de connexion…), jusqu'à un nouvel
/// appui long sur Start.
/// </summary>
public sealed class XInputPads : IDisposable
{
    [StructLayout(LayoutKind.Sequential)]
    private struct Gamepad { public ushort Buttons; public byte LeftTrigger, RightTrigger; public short ThumbLX, ThumbLY, ThumbRX, ThumbRY; }
    [StructLayout(LayoutKind.Sequential)]
    private struct State { public uint Packet; public Gamepad Pad; }
    [DllImport("xinput1_4.dll")]
    private static extern int XInputGetState(int index, out State state);
    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int key);
    [StructLayout(LayoutKind.Sequential)]
    private struct Vibration { public ushort Left, Right; }
    [DllImport("xinput1_4.dll")]
    private static extern int XInputSetState(int index, ref Vibration vibration);
    [StructLayout(LayoutKind.Sequential)]
    private struct XInputBatteryInformation { public byte BatteryType, BatteryLevel; }
    [DllImport("xinput1_4.dll")]
    private static extern int XInputGetBatteryInformation(int index, byte devType, out XInputBatteryInformation battery);

    /// <summary>Qui a la main, vu de KaneMode (lu hors du fil de l'interface).</summary>
    public enum Focus
    {
        /// <summary>KaneMode masqué, réduit ou pas prêt.</summary>
        Hidden,
        /// <summary>KaneMode au premier plan.</summary>
        Ours,
        /// <summary>KaneMode affiché, premier plan à personne (fenêtre fermée ou masquée, bureau).</summary>
        Orphan,
        /// <summary>Une autre fenêtre (jeu, Game Bar, vue des tâches…).</summary>
        Other,
        /// <summary>KaneMode en arrière-plan devant le bureau Windows (bureau, Explorateur) : seul Start maintenu compte.</summary>
        Desktop,
    }

    /// <summary>État des manettes en JSON (tableau), à chaque changement ; « [] » quand KaneMode n'a plus la main.</summary>
    public event Action<string>? Changed;
    /// <summary>Bouton pressé alors que le premier plan n'est à personne : KaneMode doit le reprendre.</summary>
    public event Action? Reclaim;
    /// <summary>Bouton pressé alors qu'une autre fenêtre a la main et que KaneMode est affiché (journal).</summary>
    public event Action? Knock;
    /// <summary>
    /// Jeu d'émulateur en cours : Select + Start maintenus (ou Échap maintenu) le ferment et ramènent
    /// à KaneMode, quel que soit l'émulateur. Lu même quand le jeu a la main. 5 s (petite vibration)
    /// puis relâcher : la partie est gardée ; 8 s (longue vibration) : fermé « complètement », la reprise
    /// automatique est oubliée (le jeu repart du début la prochaine fois). 5 s et pas 1 : Moins + Plus
    /// (= Select + Start) ouvre le menu de certains portages PC (NX2navi), un appui un peu long fermait le jeu.
    /// </summary>
    public volatile bool QuitArmed;
    /// <summary>(comment, complètement)</summary>
    public event Action<string, bool>? QuitRequested;
    private long _quitPadSince, _quitKeySince;
    private bool _quitFired, _quitReady;
    private int _quitSlot = -1;
    private const int QUIT_MS = 5000, QUIT_FULL_MS = 8000;
    /// <summary>Mode souris activé ou désactivé.</summary>
    public event Action<bool>? MouseModeChanged;
    public event Action<string>? MouseDiagnosticChanged;
    /// <summary>Niveau de batterie des manettes sans fil (tableau JSON), émis à chaque changement.</summary>
    public event Action<string>? BatteryChanged;
    private long _batteryCheckedAt = -10000;
    private string _batteryJson = "[]";
    /// <summary>Raccourci système déclenché par une manette non-Xbox (PS/Home, Mute, Capture) ou combinaison universelle (Select+LB/RB).</summary>
    public event Action<string, string>? ShortcutTriggered;
    /// <summary>Vrai pendant KanePlay : désactive Select+LB/RB/Y pour laisser les combinaisons du streaming.</summary>
    public volatile bool SuppressPadCombos;
    /// <summary>Surimpression interactive (ex. clavier virtuel système) : reçoit (boutons, lx, ly) et renvoie vrai si elle prend la main.</summary>
    public Func<ushort, short, short, bool>? OverlayInterceptor { get; set; }
    /// <summary>Prédicat dynamique indiquant si la surimpression interactive est réellement ouverte (évite de rester bloqué à 83 Hz en jeu).</summary>
    public Func<bool>? OverlayActive { get; set; }
    private readonly PadShortcuts _shortcuts = new();
    private readonly TaskViewPadNav _taskViewNav = new();
    private long _diagnosticAt, _acceptedBefore, _rejectedBefore;
    private string _diagnosticKey = "";

    private const ushort START = 0x10, BACK = 0x20, A = 0x1000, B = 0x2000, X = 0x4000, LB = 0x100, RB = 0x200,
        UP = 0x1, DOWN = 0x2, LEFT = 0x4, RIGHT = 0x8;
    private const int HOLD_MS = 1000; // Start maintenu : bascule du mode souris

    private readonly Func<Focus> _focus;
    private readonly CancellationTokenSource _stop = new();
    // Emplacements : 0-3 XInput, 4-7 manettes HID (voir HidGamepads), 8 manette vue par l'interface
    private const int SLOTS = 9, HID0 = 4, UI = 8;
    private readonly bool[] _connected = new bool[SLOTS];
    private readonly long[] _nextScan = new long[4];
    private readonly bool[] _announced = new bool[4];
    private readonly int[] _xinputResult = new int[4];
    private long _sourcesAt, _sourcesLogged;
    private readonly State[] _state = new State[SLOTS];
    private readonly long[] _startSince = new long[SLOTS];
    private readonly bool[] _startUsed = new bool[SLOTS];
    private readonly HidGamepads _hid = new();
    /// <summary>Manettes lues en HID (partagées avec la manette Xbox virtuelle).</summary>
    internal HidGamepads Hid => _hid;
    private RawInputSink? _raw;
    private State _ui;
    private readonly object _uiLock = new();
    private long _uiAt = -1000;
    private readonly MouseSources _mouseSources = new(SLOTS);

    private volatile bool _mouse, _alwaysRaw;
    private readonly GamepadMouse _mouseInput = new((flags, dx, dy, data) => Native.Mouse(flags, dx, dy, data));
    private volatile bool _mousePaused;
    private bool _interactive = true;
    private long _desktopChecked;
    private long _lastPadInputTick = -100000;
    private string _latestJson = "[]";
    private ushort _prevAll;

    /// <param name="focus">Qui a la main (KaneMode, personne, une autre fenêtre).</param>
    public XInputPads(Func<Focus> focus) { _focus = focus; }

    public bool MouseMode => _mouse;

    /// <summary>Horodatage (Environment.TickCount64) de la dernière entrée manette réelle (bouton, gâchette ou stick).</summary>
    public long LastPadInputTick => Interlocked.Read(ref _lastPadInputTick);

    /// <summary>Vrai si au moins une manette XInput ou HID est connectée.</summary>
    public bool HasConnectedPad => _hid.HasAnyOpenDevice || _connected.Take(UI).Any(c => c);

    /// <summary>Dernier instantané JSON des manettes pour initialiser ou resynchroniser l'interface immédiatement.</summary>
    public string CurrentSnapshotJson() => Volatile.Read(ref _latestJson);

    /// <summary>Pause pendant la veille ou le verrouillage, sans changer le choix de l'utilisateur.</summary>
    public void PauseMouse(bool paused) { _mousePaused = paused; if (paused) _mouseInput.Pause(); }

    private long _lastToggle;
    /// <summary>Moment du dernier changement de mode (Environment.TickCount64).</summary>
    public long LastToggle => _lastToggle;

    /// <summary>
    /// Active ou coupe le mode souris (Start maintenu, interface, widget Game Bar). Un Start encore
    /// tenu à ce moment ne compte plus jusqu'à son relâchement : il ne rebascule pas une seconde après.
    /// </summary>
    public void SetMouseMode(bool on, string why)
    {
        _lastToggle = Environment.TickCount64;
        for (int i = 0; i < SLOTS; i++) { _startUsed[i] = true; _startSince[i] = 1; }
        if (on == _mouse) return;
        _mouseInput.SetActive(on);
        _mouse = on;
        _raw?.Enable(_mouse || _alwaysRaw); // Raw Input actif en mode souris, en mode Xbox ou avec la manette virtuelle
        if (on) { _sourcesAt = 0; _sourcesLogged = 0; }
        Log.Write(on ? $"Mode souris activé ({why})" : $"Mode souris désactivé ({why})");
    }

    /// <summary>Maintient Raw Input actif hors du mode souris (indispensable en mode Xbox Full Screen Experience).</summary>
    public void SetBackgroundRaw(bool on)
    {
        if (on == _alwaysRaw) return;
        _alwaysRaw = on;
        _raw?.Enable(_mouse || _alwaysRaw);
    }

    /// <summary>Règle les raccourcis système des manettes non-Xbox.</summary>
    public void ConfigureShortcuts(PadShortcuts.Config cfg) => _shortcuts.Configure(cfg);

    public PadShortcuts.Config ShortcutConfig => _shortcuts.Current;

    public string CurrentBatteryJson => _batteryJson;

    public void Start()
    {
        var thread = new Thread(Loop) { IsBackground = true, Name = "Manettes XInput", Priority = ThreadPriority.AboveNormal };
        thread.Start();
        _hid.Start();
        // Fenêtre Raw Input sur son propre fil Win32 : le système livre les rapports en arrière-plan
        // sans jamais réveiller le fil d'interface WPF
        try
        {
            _raw = new RawInputSink(_hid.Feed);
            if (_mouse || _alwaysRaw) _raw.Enable(true);
        }
        catch (Exception ex) { Log.Write("Raw Input indisponible : " + ex.Message); }
    }

    /// <summary>
    /// Déconnexion puis reconnexion de toutes les manettes, côté KaneMode (retour de KanePlay, ou
    /// « Reconnecter les manettes ») : manettes HID rouvertes, XInput réinterrogé.
    /// </summary>
    public void Reconnect()
    {
        for (int i = 0; i < 4; i++) { _connected[i] = false; _announced[i] = false; _nextScan[i] = 0; }
        _hid.Reconnect();
    }

    /// <summary>Arrivée ou réactivation PnP d'une manette (WM_DEVICECHANGE) : réinterroge XInput et HID immédiatement.</summary>
    public void NotifyDeviceChange()
    {
        for (int i = 0; i < 4; i++) _nextScan[i] = 0;
        _hid.WakeScan();
    }

    /// <summary>Manette vue par l'interface (API Gamepad de WebView2), relayée pendant le mode souris.</summary>
    public void SetUiPad(ushort buttons, double lx, double ly, double rx, double ry, string source = "", bool connected = true)
    {
        static short A(double v) => (short)Math.Round(Math.Clamp(v, -1, 1) * 32767);
        lock (_uiLock)
        {
            _ui = new State { Pad = new Gamepad { Buttons = buttons, ThumbLX = A(lx), ThumbLY = A(-ly), ThumbRX = A(rx), ThumbRY = A(-ry) } };
            _uiAt = connected ? Environment.TickCount64 : -1000;
        }
    }

    private void Loop()
    {
        string last = "";
        bool dllMissing = false, mouseShown = false;
        long lastTick = Environment.TickCount64, lastKnock = 0, lastError = -10000;
        while (!_stop.IsCancellationRequested)
        {
            long t = Environment.TickCount64;
            double dt = Math.Min(50, t - lastTick);
            lastTick = t;
            Focus focus = _focus();
            bool ours = focus == Focus.Ours || focus == Focus.Orphan;
            string now = "[]";
            bool quitWatch = QuitArmed && !ours;
            var scCfg = _shortcuts.Current;
            bool shortcutWatch = scCfg.GuideEnabled || scCfg.ComboEnabled || (scCfg.ExtraAction != "none");
            bool overlayActive = OverlayActive?.Invoke() == true;
            // Plus de jeu suivi (fermé par l'émulateur pendant l'appui…) : rien ne reste armé pour le suivant
            if (!quitWatch && (_quitReady || _quitFired || _quitPadSince != 0 || _quitKeySince != 0)) { _quitReady = _quitFired = false; _quitPadSince = _quitKeySince = 0; _quitSlot = -1; }
            if (ours || _mouse || overlayActive || focus == Focus.Other || focus == Focus.Desktop || quitWatch || shortcutWatch)
            {
                try
                {
                    if (!dllMissing) ReadAll(t);
                    ReadOthers(t);
                    ushort all = 0;
                    short bestLX = 0, bestLY = 0;
                    bool stickOrTrigger = false;
                    for (int i = 0; i < SLOTS; i++)
                    {
                        if (!_connected[i]) continue;
                        var gp = _state[i].Pad;
                        all |= gp.Buttons;
                        if (Math.Abs((int)gp.ThumbLX) > Math.Abs((int)bestLX)) bestLX = gp.ThumbLX;
                        if (Math.Abs((int)gp.ThumbLY) > Math.Abs((int)bestLY)) bestLY = gp.ThumbLY;
                        if (gp.LeftTrigger > 120 || gp.RightTrigger > 120
                            || Math.Abs((int)gp.ThumbLX) > 16000 || Math.Abs((int)gp.ThumbLY) > 16000
                            || Math.Abs((int)gp.ThumbRX) > 16000 || Math.Abs((int)gp.ThumbRY) > 16000)
                            stickOrTrigger = true;
                    }
                    if (all != 0 || stickOrTrigger) Interlocked.Exchange(ref _lastPadInputTick, t);
                    bool pressed = (all & ~_prevAll) != 0;
                    _prevAll = all;
                    if (shortcutWatch) CheckShortcuts(t, all);
                    bool overlayTaken = (overlayActive || OverlayActive == null) && OverlayInterceptor?.Invoke(all, bestLX, bestLY) == true;
                    if (!overlayTaken)
                    {
                        // Start maintenu : seulement quand KaneMode a la main (ou pour quitter le mode souris)
                        // Jeu d'émulateur en cours : Start lui appartient (pause), pas de mode souris (seulement pour en sortir)
                        if ((ours || _mouse || focus == Focus.Desktop) && (_mouse || !QuitArmed)) CheckHold(t);
                        if (_mouse) MouseStep(t, dt);
                        if (quitWatch) CheckQuit(t);
                        // Vue des tâches classique sur le bureau Windows (hors mode Xbox FSE) : Windows n'y lit
                        // pas les manettes nativement, on relaie donc croix/stick/LB/RB/A/B/X en touches clavier.
                        bool desktopTaskView = !_mouse && focus == Focus.Other && !Native.FullScreenExperienceActive && Native.IsTaskView(Native.GetForegroundWindow());
                        ushort tvKey = _taskViewNav.Step(t, all, bestLX, bestLY, desktopTaskView);
                        if (tvKey != 0) Native.SendKeys(tvKey);
                        now = NavigationJson(focus);
                        if ((pressed || stickOrTrigger) && !_mouse)
                        {
                            if (focus == Focus.Orphan) Reclaim?.Invoke();
                            else if (pressed && focus == Focus.Other && t - lastKnock > 3000) { lastKnock = t; Knock?.Invoke(); }
                        }
                    }
                }
                catch (DllNotFoundException) { dllMissing = true; Log.Write("XInput absent : manettes lues par WebView2 seulement"); }
                // Cette boucle fait aussi vivre le mode souris : une erreur isolée ne doit pas l'arrêter
                // (un thread qui lève une exception ferme tout KaneMode). Journal limité à une ligne par 10 s.
                catch (Exception ex) when (ex is not ThreadAbortException)
                {
                    if (t - lastError > 10000) { lastError = t; Log.Write("Manettes : erreur de lecture (" + ex.GetType().Name + " : " + ex.Message + ")"); }
                }
            }
            if (!_mouse) _mouseInput.Step(0, 0, 0, t, 0, false);
            if (_mouse != mouseShown) { mouseShown = _mouse; MouseModeChanged?.Invoke(_mouse); }
            // Ne sérialise le JSON des manettes que lorsque KaneMode a la main (zéro allocation par tick en jeu)
            if (ours) Volatile.Write(ref _latestJson, now);
            if (now != last) { last = now; Changed?.Invoke(now); }
            int batPeriod = ours ? 5000 : 15000;
            if (!dllMissing && t - _batteryCheckedAt >= batPeriod)
            {
                _batteryCheckedAt = t;
                string bat = PollBatteries();
                if (bat != _batteryJson) { _batteryJson = bat; BatteryChanged?.Invoke(bat); }
            }
            // Interface active : ~120 Hz (8 ms, capte les appuis brefs micro-switch sans latence) ;
            // mode souris ou clavier virtuel : ~83 Hz (12 ms) ; arrière-plan : 20 Hz (50 ms) ; sinon veille 150 ms
            Thread.Sleep(ours ? 8 : _mouse || overlayActive ? 12 : focus == Focus.Desktop || QuitArmed || shortcutWatch ? 50 : 150);
        }
        _mouseInput.SetActive(false);
    }

    private void ReadAll(long t)
    {
        for (int i = 0; i < 4; i++)
        {
            // Un emplacement vide est lent à interroger : revu toutes les 2 s seulement
            if (!_connected[i] && t < _nextScan[i]) continue;
            // Manette Xbox virtuelle de KaneMode (y compris pendant le branchement/débranchement asynchrone de ViGEmBus) : ignorée
            if (VirtualXbox.IsVirtualXInputSlot(i)) { _connected[i] = false; _announced[i] = false; _nextScan[i] = t + 1000; continue; }
            int result = XInputGetState(i, out _state[i]);
            _xinputResult[i] = result;
            bool ok = result == 0;
            // Branchement et débranchement notés dans le journal (diagnostic sur la console)
            if (ok != _connected[i] && (ok || _announced[i])) { _announced[i] = ok; Log.Write($"XInput : manette {i} {(ok ? "détectée" : "retirée")}"); }
            _connected[i] = ok;
            if (!ok) _nextScan[i] = t + 2000;
        }
    }

    /// <summary>Manettes HID et manette de l'interface, au format XInput.</summary>
    private void ReadOthers(long t)
    {
        for (int k = 0; k < HidGamepads.Max; k++)
        {
            bool ok = _hid.Snapshot(k, out var h);
            _connected[HID0 + k] = ok;
            if (!ok) continue;
            _state[HID0 + k] = new State { Pad = new Gamepad { Buttons = h.Buttons, LeftTrigger = h.LT, RightTrigger = h.RT, ThumbLX = h.LX, ThumbLY = h.LY, ThumbRX = h.RX, ThumbRY = h.RY } };
        }
        // Relais de l'interface : seulement pendant le mode souris, et s'il est récent
        // Une connexion native ne garantit pas que ses axes soient lisibles (mode Xbox).
        // La fraîcheur est bornée côté interface et ici ; aucun veto fondé sur la marque.
        lock (_uiLock)
        {
            _connected[UI] = _mouse && t - _uiAt < 400;
            _state[UI] = _ui;
        }
    }

    /// <summary>Nombre réel de manettes physiques sans compter deux fois une manette vue à la fois en XInput et en HID (&amp;IG_xx).</summary>
    internal static int ComputePhysicalPadCount(int xinputCount, int hidXInputCount, int hidNonXboxCount) =>
        Math.Max(xinputCount, hidXInputCount) + hidNonXboxCount;

    private static bool HasActiveInput(Gamepad p) =>
        p.Buttons != 0 || p.LeftTrigger > 30 || p.RightTrigger > 30
        || Math.Abs((int)p.ThumbLX) > 4000 || Math.Abs((int)p.ThumbLY) > 4000
        || Math.Abs((int)p.ThumbRX) > 4000 || Math.Abs((int)p.ThumbRY) > 4000;

    private int PhysicalPadCount()
    {
        int xinputCount = 0, hidXInputCount = 0, hidNonXboxCount = 0;
        for (int i = 0; i < 4; i++) if (_connected[i]) xinputCount++;
        for (int k = 0; k < HidGamepads.Max; k++)
        {
            if (!_connected[HID0 + k]) continue;
            if (_hid.XInputSlot(k)) hidXInputCount++;
            else hidNonXboxCount++;
        }
        return ComputePhysicalPadCount(xinputCount, hidXInputCount, hidNonXboxCount);
    }

    private string Json()
    {
        bool hideIdleBuiltin = VirtualXbox.BuiltinYielded;
        bool hasNonBuiltin = false;
        if (hideIdleBuiltin)
        {
            for (int i = 0; i < 4; i++)
                if (_connected[i] && !VirtualXbox.IsBuiltinXInputSlot(i)) { hasNonBuiltin = true; break; }
            if (!hasNonBuiltin)
                for (int k = 0; k < HidGamepads.Max; k++)
                    if (_connected[HID0 + k] && !_hid.IsSlotBuiltin(k)) { hasNonBuiltin = true; break; }
        }
        bool suppressIdleBuiltin = hideIdleBuiltin && hasNonBuiltin;

        int xinputCount = 0;
        bool anyXInputActive = false;
        for (int i = 0; i < 4; i++)
        {
            if (!_connected[i]) continue;
            bool active = HasActiveInput(_state[i].Pad);
            if (suppressIdleBuiltin && VirtualXbox.IsBuiltinXInputSlot(i) && !active) continue;
            xinputCount++;
            if (active) anyXInputActive = true;
        }
        // En mode Xbox FSE, XInput peut rester connecté mais muet (tout à zéro) pendant que HID / Raw Input reçoit
        // les vrais boutons : on reporte alors cet état actif sur l'emplacement XInput sans annoncer deux manettes.
        Gamepad? hidXInputFallback = null;
        if (xinputCount > 0 && !anyXInputActive)
        {
            for (int k = 0; k < HidGamepads.Max; k++)
            {
                if (_connected[HID0 + k] && _hid.XInputSlot(k) && !(suppressIdleBuiltin && _hid.IsSlotBuiltin(k)) && HasActiveInput(_state[HID0 + k].Pad))
                {
                    hidXInputFallback = _state[HID0 + k].Pad;
                    break;
                }
            }
        }

        var sb = new StringBuilder("[");
        bool usedFallback = false;
        for (int i = 0; i < 4; i++)
        {
            if (!_connected[i]) continue;
            if (suppressIdleBuiltin && VirtualXbox.IsBuiltinXInputSlot(i) && !HasActiveInput(_state[i].Pad)) continue;
            var p = (!usedFallback && hidXInputFallback.HasValue) ? hidXInputFallback.Value : _state[i].Pad;
            if (hidXInputFallback.HasValue) usedFallback = true;
            AppendPadJson(sb, i, "xbox", p);
        }
        int hidXInputSeen = 0;
        for (int k = 0; k < HidGamepads.Max; k++)
        {
            int slot = HID0 + k;
            if (!_connected[slot]) continue;
            if (suppressIdleBuiltin && _hid.IsSlotBuiltin(k) && !HasActiveInput(_state[slot].Pad)) continue;
            bool isXInputHid = _hid.XInputSlot(k);
            if (isXInputHid)
            {
                hidXInputSeen++;
                // Déjà comptée dans XInput 0..3 : ne pas dupliquer la même manette en « 2 manettes connectées »
                if (hidXInputSeen <= xinputCount) continue;
            }
            string kind = _hid.SonySlot(k) ? "ps" : "xbox";
            AppendPadJson(sb, slot, kind, _state[slot].Pad);
        }
        return sb.Append(']').ToString();
    }

    private static void AppendPadJson(StringBuilder sb, int index, string kind, Gamepad p)
    {
        if (sb.Length > 1) sb.Append(',');
        // Axes arrondis au centième : pas de message pour un tremblement du stick
        sb.Append($"{{\"i\":{index},\"kind\":\"{kind}\",\"b\":{p.Buttons},\"lt\":{p.LeftTrigger},\"rt\":{p.RightTrigger},\"lx\":{Axis(p.ThumbLX)},\"ly\":{Axis((short)-Math.Max(p.ThumbLY, (short)-32767))},\"rx\":{Axis(p.ThumbRX)},\"ry\":{Axis((short)-Math.Max(p.ThumbRY, (short)-32767))}}}");
    }

    // Le mode souris ajoute le curseur ; il ne coupe pas la manette de l'interface au premier plan.
    private string NavigationJson(Focus focus) => focus is Focus.Ours or Focus.Orphan ? Json() : "[]";

    /// <summary>
    /// Relève le niveau de batterie des manettes sans fil connectées : Xbox (XInputGetBatteryInformation)
    /// et PlayStation / Nintendo (rapports HID décodés par DualShockReports). Les manettes filaires et la
    /// manette intégrée de la console sont omises.
    /// </summary>
    private string PollBatteries()
    {
        var items = new List<object>();
        for (int i = 0; i < 4; i++)
        {
            if (!_connected[i] || i == VirtualXbox.UserIndex) continue;
            try
            {
                if (XInputGetBatteryInformation(i, 0 /* BATTERY_DEVTYPE_GAMEPAD */, out var info) != 0) continue;
                // 2 = BATTERY_TYPE_ALKALINE, 3 = BATTERY_TYPE_NIMH (1 = filaire / intégrée, 0 = déconnectée, 255 = inconnue)
                if (info.BatteryType is not (2 or 3)) continue;
                int pct = info.BatteryLevel switch { 0 => 10, 1 => 25, 2 => 60, _ => 100 };
                items.Add(new { id = $"xinput:{i}", model = "xbox", slot = i + 1, kind = "xbox", pct, charging = false, low = pct <= 20 });
            }
            catch { /* pilote XInput sans support batterie */ }
        }
        for (int k = 0; k < HidGamepads.Max; k++)
        {
            if (_hid.BatteryInfo(k) is not { HasBattery: true, Builtin: false } b || b.Kind == PadKind.XInput) continue;
            string model = b.Kind switch
            {
                PadKind.DualSense => "ds5",
                PadKind.DualShock4 => "ds4",
                PadKind.Nintendo => "switch",
                PadKind.JoyCon => "joycon",
                _ => "wireless",
            };
            string kind = DualShockReports.IsSony(b.Kind) ? "ps" : "nintendo";
            int pct = Math.Clamp((int)b.Battery, 0, 100);
            items.Add(new { id = $"hid:{k}:{b.Kind}", model, slot = k + 1, kind, pct, charging = b.Charging, low = pct <= 20 && !b.Charging });
        }
        return items.Count == 0 ? "[]" : System.Text.Json.JsonSerializer.Serialize(items);
    }

    private static string Axis(short v) => (Math.Round(v / 32767.0, 2)).ToString(System.Globalization.CultureInfo.InvariantCulture);

    /// <summary>
    /// Select + Start (ou Échap) maintenus : 5 s → prêt (petite vibration), fermé au relâchement en
    /// gardant la partie ; 8 s → fermé tout de suite, partie oubliée (longue vibration). Une fois par appui.
    /// </summary>
    private void CheckQuit(long t)
    {
        bool pad = false;
        int slot = -1;
        for (int i = 0; i < SLOTS; i++)
            if (_connected[i] && (_state[i].Pad.Buttons & (BACK | START)) == (BACK | START)) { pad = true; slot = i; break; }
        // Paire de Joy-Con : − sur le gauche, + sur le droit
        if (!pad)
        {
            ushort joy = 0;
            for (int k = 0; k < HidGamepads.Max; k++) if (_connected[HID0 + k] && _hid.JoyConSlot(k)) joy |= _state[HID0 + k].Pad.Buttons;
            if ((joy & (BACK | START)) == (BACK | START)) { pad = true; slot = HID0; }
        }
        bool key = (GetAsyncKeyState(0x1B) & 0x8000) != 0;
        _quitPadSince = pad ? (_quitPadSince == 0 ? t : _quitPadSince) : 0;
        _quitKeySince = key ? (_quitKeySince == 0 ? t : _quitKeySince) : 0;
        if (!pad && !key)
        {
            // Relâché après 1 s : fermer en gardant la partie
            if (_quitReady && !_quitFired) QuitRequested?.Invoke(_quitSlot >= 0 ? "Select + Start" : "Échap", false);
            _quitFired = false; _quitReady = false; _quitSlot = -1;
            return;
        }
        if (_quitFired) return;
        long held = pad ? t - _quitPadSince : t - _quitKeySince;
        int ready = QUIT_MS;
        if (!_quitReady && held >= ready) { _quitReady = true; _quitSlot = slot; Rumble(slot, 120, 0.45); }
        if (held >= QUIT_FULL_MS)
        {
            _quitFired = true;
            Rumble(slot, 450, 1.0);
            QuitRequested?.Invoke(pad ? "Select + Start (8 s)" : "Échap (8 s)", true);
        }
    }

    /// <summary>Courte vibration d'une manette XInput ou PlayStation, pour sentir l'étape franchie.</summary>
    private void RumbleAny(int hidSlot, int ms, double strength)
    {
        if (hidSlot >= 0 && _hid.SonySlot(hidSlot))
        {
            byte v = (byte)(255 * Math.Clamp(strength, 0, 1));
            if (_hid.Rumble(hidSlot, v, v))
            {
                Task.Delay(ms).ContinueWith(_ => _hid.Rumble(hidSlot, 0, 0));
                return;
            }
        }
        for (int i = 0; i < 4; i++) if (_connected[i]) { Rumble(i, ms, strength); return; }
    }

    private void CheckShortcuts(long t, ushort allButtons)
    {
        bool guideDown = false;
        byte extraMask = 0;
        int hapticHid = -1;
        for (int k = 0; k < HidGamepads.Max; k++)
        {
            if (!_hid.NonXboxSlot(k) || !_hid.Snapshot(k, out var hs)) continue;
            if ((hs.Buttons & PadShortcuts.GUIDE) != 0) { guideDown = true; hapticHid = k; }
            if (hs.Extra != 0) { extraMask |= hs.Extra; if (hapticHid < 0) hapticHid = k; }
        }
        var res = _shortcuts.Step(t, guideDown, extraMask, allButtons, SuppressPadCombos);
        if (res.Action == null) return;
        if (res.Haptic) RumbleAny(hapticHid, 90, 0.4);
        ShortcutTriggered?.Invoke(res.Action, res.Reason ?? "");
    }

    /// <summary>Courte vibration d'une manette XInput (les autres : rien), pour sentir l'étape franchie.</summary>
    private static void Rumble(int slot, int ms, double strength)
    {
        if (slot < 0 || slot >= 4) return;
        var on = new Vibration { Left = (ushort)(65535 * strength), Right = (ushort)(65535 * strength) };
        try { XInputSetState(slot, ref on); } catch { return; }
        System.Threading.Tasks.Task.Delay(ms).ContinueWith(_ => { var off = new Vibration(); try { XInputSetState(slot, ref off); } catch { } });
    }

    /// <summary>Start maintenu 1 s sur une manette : bascule le mode souris (une fois par appui).</summary>
    private void CheckHold(long t)
    {
        for (int i = 0; i < SLOTS; i++)
        {
            bool down = _connected[i] && (_state[i].Pad.Buttons & START) != 0;
            // Select + Start (sortie d'un jeu) : pas de mode souris, même si Start reste appuyé ensuite
            if (down && (_state[i].Pad.Buttons & BACK) != 0) { _startSince[i] = 0; _startUsed[i] = true; continue; }
            if (!down) { _startSince[i] = 0; _startUsed[i] = false; continue; }
            if (_startSince[i] == 0) _startSince[i] = t;
            if (_startUsed[i] || t - _startSince[i] < HOLD_MS) continue;
            SetMouseMode(!_mouse, "Start maintenu");
            return;
        }
    }

    private void MouseStep(long t, double dt)
    {
        bool ours = _focus() is Focus.Ours or Focus.Orphan;
        for (int i = 0; i < SLOTS; i++)
        {
            var p = _state[i].Pad;
            int sx = p.ThumbRX, sy = p.ThumbRY;
            if (!ours && Math.Abs((int)p.ThumbLX) + Math.Abs((int)p.ThumbLY) > Math.Abs(sx) + Math.Abs(sy)) { sx = p.ThumbLX; sy = p.ThumbLY; }
            _mouseSources.Update(i, _connected[i], new(p.Buttons, sx, sy));
        }
        if (t - _desktopChecked >= 250)
        {
            _desktopChecked = t;
            _interactive = Native.InteractiveDesktop();
        }
        LogSources(t);
        var selected = _mouseSources.Current;
        _mouseInput.Step(selected.Buttons, selected.X, selected.Y, t, dt, _interactive && !_mousePaused, buttonsEnabled: !ours);
        if (t - _diagnosticAt >= 500)
        {
            _diagnosticAt = t;
            var counts = _mouseInput.MovementCounts;
            int count = PhysicalPadCount(), slot = _mouseSources.Selected;
            string source = slot == UI ? "WebView2" : slot >= HID0 ? "HID " + (slot - HID0) : slot >= 0 ? "XInput " + slot : "";
            string status = _mousePaused ? "suspended" : !_interactive ? "desktop" : counts.Rejected > _rejectedBefore ? "rejected" : counts.Accepted > _acceptedBefore ? "moving" : count == 0 ? "no-controller" : "idle";
            _acceptedBefore = counts.Accepted; _rejectedBefore = counts.Rejected;
            MouseDiagnosticChanged?.Invoke(System.Text.Json.JsonSerializer.Serialize(new { type = "mouse-diagnostic", status, source, controllers = count, x = selected.X, y = selected.Y, accepted = counts.Accepted, rejected = counts.Rejected }));
            string key = status + ":" + source;
            if (key != _diagnosticKey) { _diagnosticKey = key; Log.Write($"Souris : état={status}, source={source}, axes={selected.X}/{selected.Y}, acceptés={counts.Accepted}, refusés={counts.Rejected}"); }
        }
    }

    /// <summary>
    /// Diagnostic du mode souris : toutes les 5 s (40 lignes au plus par activation), ce que chaque source
    /// reçoit réellement et qui a le premier plan. Sert à savoir quelle source est muette sur une console.
    /// </summary>
    private void LogSources(long t)
    {
        if (t - _sourcesAt < 5000 || _sourcesLogged >= 40) return;
        _sourcesAt = t; _sourcesLogged++;
        var sb = new StringBuilder($"Sources (premier plan : {_focus()}) : ");
        for (int i = 0; i < 4; i++)
            sb.Append(_xinputResult[i] == 0 ? $"XInput{i}=ok paquet {_state[i].Packet} G{_state[i].Pad.ThumbLX}/{_state[i].Pad.ThumbLY} D{_state[i].Pad.ThumbRX}/{_state[i].Pad.ThumbRY} " : $"XInput{i}=code {_xinputResult[i]} ");
        for (int k = 0; k < HidGamepads.Max; k++)
            if (_hid.Snapshot(k, out _)) sb.Append($"HID{k}[{_hid.Describe(k)}] ");
        long age = Environment.TickCount64 - _uiAt;
        sb.Append(_connected[UI] ? $"WebView2=actif ({age} ms)" : "WebView2=aucun relais");
        Log.Write(sb.ToString());
    }

    public void Dispose() { _mouseInput.SetActive(false); _stop.Cancel(); _raw?.Dispose(); _hid.Dispose(); }
}

/// <summary>
/// Relais manette → clavier dédié à la Vue des tâches classique de Windows (bureau hors mode Xbox FSE,
/// où Windows n'accepte que les flèches, Entrée, Échap et Suppr). Inactif en mode Xbox FSE où Windows
/// gère nativement les manettes dans le sélecteur d'applications.
/// </summary>
public sealed class TaskViewPadNav
{
    private const ushort UP = 0x1, DOWN = 0x2, LEFT = 0x4, RIGHT = 0x8, LB = 0x100, RB = 0x200, A = 0x1000, B = 0x2000, X = 0x4000;
    private const ushort VK_RETURN = 0x0D, VK_ESCAPE = 0x1B, VK_LEFT = 0x25, VK_UP = 0x26, VK_RIGHT = 0x27, VK_DOWN = 0x28, VK_DELETE = 0x2E;
    private const int FIRST_REPEAT_MS = 360, REPEAT_MS = 120;

    private ushort _prevButtons;
    private ushort _heldDir;
    private long _nextRepeatAt;
    private bool _armed;

    public ushort Step(long nowMs, ushort buttons, short lx, short ly, bool active)
    {
        if (!active)
        {
            _prevButtons = buttons;
            _heldDir = 0;
            _nextRepeatAt = 0;
            _armed = false;
            return 0;
        }
        // Premier passage dès l'ouverture : ignorer les boutons encore maintenus du raccourci d'ouverture (ex. Select+LB)
        if (!_armed)
        {
            _armed = true;
            _prevButtons = buttons;
            _heldDir = 0;
            _nextRepeatAt = 0;
            return 0;
        }
        ushort rising = (ushort)(buttons & ~_prevButtons);
        _prevButtons = buttons;

        if ((rising & A) != 0) return VK_RETURN;
        if ((rising & B) != 0) return VK_ESCAPE;
        if ((rising & X) != 0) return VK_DELETE;
        if ((rising & LB) != 0) return VK_LEFT;
        if ((rising & RB) != 0) return VK_RIGHT;

        ushort dir = 0;
        if ((buttons & LEFT) != 0) dir = VK_LEFT;
        else if ((buttons & RIGHT) != 0) dir = VK_RIGHT;
        else if ((buttons & UP) != 0) dir = VK_UP;
        else if ((buttons & DOWN) != 0) dir = VK_DOWN;
        else if (Math.Abs((int)lx) > 18000 || Math.Abs((int)ly) > 18000)
        {
            if (Math.Abs((int)lx) >= Math.Abs((int)ly)) dir = lx < 0 ? VK_LEFT : VK_RIGHT;
            else dir = ly > 0 ? VK_UP : VK_DOWN;
        }

        if (dir == 0)
        {
            _heldDir = 0;
            _nextRepeatAt = 0;
            return 0;
        }
        if (dir != _heldDir)
        {
            _heldDir = dir;
            _nextRepeatAt = nowMs + FIRST_REPEAT_MS;
            return dir;
        }
        if (nowMs >= _nextRepeatAt)
        {
            _nextRepeatAt = nowMs + REPEAT_MS;
            return dir;
        }
        return 0;
    }
}
