using System.IO;
using System.Runtime.InteropServices;
using Nefarius.ViGEm.Client;
using Nefarius.ViGEm.Client.Targets;

namespace KaneMode;

/// <summary>
/// Une seule manette Xbox pour les jeux. Les jeux voient une manette Xbox 360 virtuelle (pilote ViGEmBus)
/// qui recopie la manette que l'on tient : manette de la console, manette Xbox, PlayStation ou Nintendo,
/// la dernière utilisée. Les vraies manettes sont masquées aux jeux (pilote HidHide), sinon chaque appui
/// compterait deux fois ; KaneMode les lit toujours. Règle aussi « la manette de la console prend le
/// dessus » : le jeu ne voit plus qu'une manette, celle que l'on utilise.
///
/// Interrupteur « Manette intégrée » (Paramètres → Manette, widget Game Bar) : désactivée, la manette de
/// la console est ignorée par les jeux (masquée, jamais recopiée). KaneMode, lui, l'écoute toujours : elle
/// permet de la réactiver. Choix gardé par l'app (manettes.json), commun à l'interface et au widget.
///
/// Les jeux d'émulation et le streaming gardent les vraies manettes (gyroscope des manettes Nintendo et
/// PlayStation, manette annoncée telle quelle au PC) : pas de manette virtuelle pendant ce temps.
/// Pendant que KaneMode est devant (ou le mode souris), la manette virtuelle reste au repos.
/// </summary>
public sealed class VirtualXbox : IDisposable
{
    public enum Use
    {
        /// <summary>Un jeu ordinaire a la main : la manette virtuelle recopie la vraie.</summary>
        Live,
        /// <summary>KaneMode devant, mode souris : manette virtuelle au repos.</summary>
        Idle,
        /// <summary>Jeu d'émulation, streaming : les vraies manettes, sans manette virtuelle.</summary>
        RealPads,
    }

    /// <summary>Emplacement XInput de la manette virtuelle (-1 : aucune) : KaneMode ne la lit pas.</summary>
    public static volatile int UserIndex = -1;

    private readonly HidGamepads _hid;
    private readonly Func<Use> _use;
    private readonly HidHideControl _hidHide = new();
    private readonly CancellationTokenSource _stop = new();
    private readonly object _lock = new();
    private ViGEmClient? _client;
    private IXbox360Controller? _pad;
    private bool _vigemChecked, _vigem;

    // Réglages : manette Xbox pour les jeux (interface) ; manette intégrée (gardée ici, manettes.json)
    private volatile bool _enabled, _builtinOn = true;
    private readonly string _choiceFile = Path.Combine(Paths.Data, "manettes.json");

    internal VirtualXbox(HidGamepads hid, Func<Use> use)
    {
        _hid = hid; _use = use;
        try
        {
            if (File.Exists(_choiceFile) && System.Text.Json.JsonDocument.Parse(File.ReadAllText(_choiceFile)).RootElement.TryGetProperty("builtin", out var b))
                _builtinOn = b.ValueKind != System.Text.Json.JsonValueKind.False;
        }
        catch { _builtinOn = true; }
    }

    /// <summary>Vrai si la manette Xbox virtuelle est branchée.</summary>
    public bool Connected => _pad != null;

    /// <summary>
    /// Quand KaneMode gère lui-même le bouton PS / Home des manettes non-Xbox (Game Bar / Multitâche),
    /// on filtre le bit Guide (0x400) recopié vers la manette virtuelle pour éviter tout double déclenchement.
    /// </summary>
    public volatile bool StripNonXboxGuide = true;

    private long _pulseGuideUntil;

    /// <summary>
    /// Injecte une impulsion sur le bouton Xbox Guide de la manette virtuelle (niveau noyau ViGEmBus,
    /// immunisé contre UIPI au-dessus d'un jeu administrateur). ~120 ms : Game Bar ; ~650 ms : Vue des tâches.
    /// </summary>
    public bool PulseGuide(int holdMs)
    {
        if (_pad == null) return false;
        _pulseGuideUntil = Environment.TickCount64 + Math.Clamp(holdMs, 80, 1200);
        return true;
    }

    /// <summary>Choix de l'utilisateur : manette Xbox pour les jeux.</summary>
    public void Configure(bool enabled) { _enabled = enabled; _nextPlan = 0; }

    /// <summary>Force une réévaluation immédiate (ex. ouverture de KanePlay : libérer HidHide sans délai de 1–2 s).</summary>
    public void Wake() => _nextPlan = 0;

    public bool BuiltinOn => _builtinOn;

    /// <summary>
    /// Manette intégrée activée ou non (Paramètres, widget Game Bar). Réactivée : si elle ne répond plus
    /// (restée coupée par l'échange de place du joueur 1), la tâche d'ordre des manettes la rallume.
    /// </summary>
    public void SetBuiltin(bool on)
    {
        if (on == _builtinOn) return;
        _builtinOn = on;
        _nextPlan = 0;
        try { File.WriteAllText(_choiceFile, on ? "{\"builtin\":true}" : "{\"builtin\":false}"); }
        catch (Exception ex) { Log.Write("Manette intégrée : choix non enregistré (" + ex.Message + ")"); }
        Log.Write(on ? "Manette intégrée activée" : "Manette intégrée désactivée pour les jeux");
        if (on) Task.Run(RepairBuiltin);
    }

    /// <summary>Manette intégrée vue par XInput (activée et branchée dans Windows).</summary>
    private static bool BuiltinPresent()
    {
        for (int i = 0; i < 4; i++) if (XInputIds(i) is { } ids && HidGamepads.IsBuiltin(ids.Vendor, ids.Product)) return true;
        return false;
    }

    private void RepairBuiltin()
    {
        Thread.Sleep(1500);
        if (BuiltinPresent() || !OrderInstalled()) return;
        Log.Write("Manette intégrée absente de Windows : remise en marche demandée");
        Schtasks("/run /tn \"" + OrderTask + "\"");
        _rescanAt = Environment.TickCount64 + 8000;
    }

    /// <summary>État pour l'interface (Paramètres → Manette).</summary>
    public object State() { lock (_lock) return new
    {
        type = "xbox-pad",
        enabled = _enabled,
        builtin = _builtinOn,
        vigem = VigemPresent(),
        hidhide = HidHideControl.Installed(),
        order = OrderInstalled(),
        player = UserIndex + 1,
        connected = _pad != null,
        builtinHidden = _builtinHidden,
        source = _sourceName,
        pads = _hid.Devices().Count,
    }; }

    public void Start()
    {
        _hidHide.Restore(); // ce qui serait resté masqué après un arrêt brutal
        new Thread(Loop) { IsBackground = true, Name = "Manette Xbox virtuelle", Priority = ThreadPriority.AboveNormal }.Start();
    }

    // ---------------------------------------------------------------- Plan (toutes les secondes)
    private long _nextPlan;
    private volatile bool _builtinHidden;
    private volatile string _sourceName = "";
    private HashSet<int> _skipXInput = new(); // manette de la console ignorée (interrupteur)
    private HashSet<int> _skipHid = new();

    private void Plan(long t)
    {
        _nextPlan = t + 1000;
        var use = _use();
        var devices = _hid.Devices();
        bool builtinOff = !_builtinOn;
        bool wantPad = _enabled && use != Use.RealPads && devices.Count > 0 && VigemPresent() && HidHideControl.Installed();

        // Masqués aux jeux : toutes les vraies manettes avec la manette virtuelle ; sinon, manette intégrée
        // désactivée, elle seule
        var hide = new List<string>();
        foreach (var d in devices)
            if (wantPad || (builtinOff && d.Builtin)) hide.AddRange(Instances(d.Instance));
        if (!_hidHide.Apply(hide) && hide.Count > 0 && t - _hidHideWarned > 60000) { _hidHideWarned = t; Log.Write("Manettes : HidHide indisponible, rien n'est masqué"); }
        _builtinHidden = builtinOff && hide.Count > 0;

        _skipHid = builtinOff ? devices.Where(d => d.Builtin).Select(d => d.Slot).ToHashSet() : new();
        var skipX = new HashSet<int>();
        if (builtinOff) for (int i = 0; i < 4; i++) if (XInputIds(i) is { } ids && HidGamepads.IsBuiltin(ids.Vendor, ids.Product)) skipX.Add(i);
        _skipXInput = skipX;

        if (wantPad && _pad == null) Connect();
        else if (!wantPad && _pad != null) Disconnect(use == Use.RealPads ? "jeu d'émulation ou streaming" : "réglage ou manettes");
    }
    private long _hidHideWarned = -60000;

    /// <summary>Périphérique à masquer, et son parent XInput (classe XnaComposite / XboxComposite) : XInput passe par lui.</summary>
    private static IEnumerable<string> Instances(string instance)
    {
        yield return instance;
        if (DeviceTree.Node(instance) is uint dev && DeviceTree.Parent(dev) is uint parent &&
            DeviceTree.Class(parent) is "XnaComposite" or "XboxComposite" && DeviceTree.Id(parent) is string id)
            yield return id;
    }

    private bool VigemPresent()
    {
        if (_vigemChecked && (_vigem || _client != null)) return true;
        if (_vigemChecked && Environment.TickCount64 < _vigemRetry) return _vigem;
        _vigemChecked = true;
        _vigemRetry = Environment.TickCount64 + 30000;
        try { using var c = new ViGEmClient(); _vigem = true; }
        catch { _vigem = false; }
        return _vigem;
    }
    private long _vigemRetry;

    /// <summary>Emplacement XInput donné par le pilote (il arrive un instant après le branchement).</summary>
    private static int ReadIndex(IXbox360Controller pad)
    {
        for (int i = 0; i < 30; i++)
        {
            try { return pad.UserIndex; } catch { Thread.Sleep(50); }
        }
        return -1;
    }

    // ---------------------------------------------------------------- Joueur 1
    // Masquer une vraie manette XInput ne libère pas sa place : la manette de la console reste joueur 1 et
    // la manette virtuelle arrive joueur 2, que le jeu n'écoute pas (4.40.0 : « le jeu ne reconnaît rien »).
    // La tâche planifiée « KaneMode\OrdreManettes » (droits élevés, posée par setup/manette-xbox/Installer.ps1)
    // coupe les vraies manettes XInput quelques secondes : la manette virtuelle, rebranchée pendant ce temps,
    // prend la place du joueur 1 ; les vraies reviennent ensuite derrière elle.
    private const string OrderTask = @"KaneMode\OrdreManettes";
    private long _orderChecked = -100000, _reorderAt = -1000000, _rescanAt;
    private bool _orderTask;
    private int _reorders;

    /// <summary>Tâche d'ordre des manettes installée (revue toutes les 30 s).</summary>
    private bool OrderInstalled()
    {
        long t = Environment.TickCount64;
        if (t - _orderChecked < 30000) return _orderTask;
        _orderChecked = t;
        _orderTask = Schtasks("/query /tn \"" + OrderTask + "\"") == 0;
        return _orderTask;
    }

    private static int Schtasks(string args)
    {
        try
        {
            using var p = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("schtasks.exe", args) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true });
            if (p == null) return -1;
            p.StandardOutput.ReadToEnd();
            return p.WaitForExit(10000) ? p.ExitCode : -1;
        }
        catch { return -1; }
    }

    private bool PhysicalXInput()
    {
        for (int i = 0; i < 4; i++) if (XInputGetState(i, out _) == 0) return true;
        return false;
    }

    private void Reorder()
    {
        long t = Environment.TickCount64;
        // Trois essais au plus, espacés : jamais de manettes coupées en boucle
        if (!OrderInstalled() || _reorders >= 3 || t - _reorderAt < 120000) return;
        _reorders++; _reorderAt = t;
        try { _pad?.Disconnect(); } catch { }
        _pad = null; UserIndex = -1;
        if (Schtasks("/run /tn \"" + OrderTask + "\"") != 0) { Log.Write("Ordre des manettes : tâche refusée"); Connect(false); return; }
        // Les vraies manettes XInput disparaissent (la tâche les garde coupées 4 s) : la virtuelle se branche alors
        long limit = t + 12000;
        bool gone = false;
        while (Environment.TickCount64 < limit && !(gone = !PhysicalXInput())) Thread.Sleep(50);
        Connect(false);
        Log.Write(gone ? $"Ordre des manettes : manette virtuelle joueur {UserIndex + 1}" : "Ordre des manettes : les vraies manettes sont restées branchées");
        _rescanAt = Environment.TickCount64 + 6000; // KaneMode rouvre les manettes revenues
    }

    private void Connect(bool allowReorder = true)
    {
        try
        {
            _client ??= new ViGEmClient();
            var pad = _client.CreateXbox360Controller();
            pad.AutoSubmitReport = false;
            pad.FeedbackReceived += (_, e) => { _large = e.LargeMotor; _small = e.SmallMotor; };
            pad.Connect();
            _pad = pad;
            UserIndex = ReadIndex(pad);
            Log.Write($"Manette Xbox virtuelle branchée (XInput {UserIndex})");
            // Joueur 2 ou plus : beaucoup de jeux n'écoutent que le joueur 1, pris par une vraie manette
            if (UserIndex > 0 && allowReorder) Reorder();
        }
        catch (Exception ex) { Log.Write("Manette Xbox virtuelle impossible : " + ex.Message); _pad = null; _nextPlan = Environment.TickCount64 + 30000; }
    }

    private void Disconnect(string why)
    {
        StopRumble();
        try { _pad?.Disconnect(); } catch { }
        _pad = null;
        UserIndex = -1;
        _sourceName = "";
        Log.Write("Manette Xbox virtuelle débranchée (" + why + ")");
    }

    // ---------------------------------------------------------------- Recopie
    private struct Pad { public ushort Buttons; public byte LT, RT; public short LX, LY, RX, RY; }
    private readonly Pad[] _x = new Pad[4];
    private readonly uint[] _xPacket = new uint[4];
    private readonly bool[] _xOk = new bool[4];
    private readonly long[] _xNext = new long[4];
    private readonly long[] _xActive = new long[4];
    private readonly Pad[] _h = new Pad[HidGamepads.Max];
    private readonly long[] _hActive = new long[HidGamepads.Max];
    private long _xChanged = -100000;
    private int _source = -1; // 0-3 : XInput ; 4+ : HID
    private Pad _sent;
    private bool _idleSent;
    private volatile byte _large, _small;
    private byte _rLarge, _rSmall;
    private int _rTarget = -1;

    private void Loop()
    {
        long lastError = -100000, useAt = 0;
        var use = Use.Idle;
        bool fast = false;
        while (!_stop.IsCancellationRequested)
        {
            long t = Environment.TickCount64;
            try
            {
                if (t >= _nextPlan) lock (_lock) Plan(t);
                if (_rescanAt != 0 && t >= _rescanAt) { _rescanAt = 0; _hid.Reconnect(); }
                var pad = _pad;
                // Qui a la main : revu 20 fois par seconde, pas à chaque recopie
                if (t - useAt >= 50) { useAt = t; use = pad == null ? Use.RealPads : _use(); }
                bool live = pad != null && use == Use.Live;
                if (live != fast) { fast = live; if (live) timeBeginPeriod(1); else timeEndPeriod(1); }
                if (live && pad != null)
                {
                    _idleSent = false;
                    Step(pad, t);
                    Rumble();
                    Thread.Sleep(2); // environ 500 fois par seconde (minuterie à 1 ms pendant la recopie)
                    continue;
                }
                if (pad != null && !_idleSent)
                {
                    // KaneMode devant ou mode souris : tout relâché, vibration coupée
                    StopRumble();
                    Submit(pad, default);
                    _idleSent = true;
                }
                else if (pad != null && _pulseGuideUntil != 0)
                {
                    // Impulsion Guide demandée même hors mode Live (ex. repli UIPI)
                    bool hold = t < _pulseGuideUntil;
                    var gp = hold ? new Pad { Buttons = 0x0400 } : default;
                    if (!hold) _pulseGuideUntil = 0;
                    if (!gp.Equals(_sent)) Submit(pad, gp);
                    Thread.Sleep(10);
                    continue;
                }
            }
            catch (Exception ex) when (t - lastError > 10000) { lastError = t; Log.Write("Manette Xbox virtuelle : " + ex.GetType().Name + " : " + ex.Message); }
            catch { }
            Thread.Sleep(50);
        }
        if (fast) timeEndPeriod(1);
    }
    [DllImport("winmm.dll")] private static extern uint timeBeginPeriod(uint ms);
    [DllImport("winmm.dll")] private static extern uint timeEndPeriod(uint ms);

    /// <summary>Lit les vraies manettes, choisit la dernière utilisée et la recopie.</summary>
    private void Step(IXbox360Controller pad, long t)
    {
        int skip = UserIndex;
        var skipX = _skipXInput;
        for (int i = 0; i < 4; i++)
        {
            if (i == skip || skipX.Contains(i)) { _xOk[i] = false; continue; }
            if (!_xOk[i] && t < _xNext[i]) continue; // emplacement vide : revu toutes les 2 s (lent à interroger)
            _xOk[i] = XInputGetState(i, out var s) == 0;
            if (!_xOk[i]) { _xNext[i] = t + 2000; continue; }
            if (s.Packet == _xPacket[i]) continue;
            _xPacket[i] = s.Packet;
            _xChanged = t;
            var p = new Pad { Buttons = s.Buttons, LT = s.LT, RT = s.RT, LX = s.LX, LY = s.LY, RX = s.RX, RY = s.RY };
            if (Moved(_x[i], p)) _xActive[i] = t;
            _x[i] = p;
        }
        var skipH = _skipHid;
        for (int k = 0; k < HidGamepads.Max; k++)
        {
            if (skipH.Contains(k) || !_hid.Snapshot(k, out var h)) { _hActive[k] = 0; continue; }
            var p = new Pad { Buttons = h.Buttons, LT = h.LT, RT = h.RT, LX = h.LX, LY = h.LY, RX = h.RX, RY = h.RY };
            // Manette XInput lue en HID (gâchettes réunies) : seulement si XInput est muet (mode Xbox en arrière-plan)
            bool xinputKind = _hid.XInputSlot(k);
            if (Moved(_h[k], p) && (!xinputKind || t - _xChanged > 150)) _hActive[k] = t;
            _h[k] = p;
        }
        int best = -1; long bestAt = 0;
        for (int i = 0; i < 4; i++) if (_xOk[i] && _xActive[i] > bestAt) { best = i; bestAt = _xActive[i]; }
        for (int k = 0; k < HidGamepads.Max; k++) if (_hActive[k] > bestAt) { best = 4 + k; bestAt = _hActive[k]; }
        if (best < 0) best = Enumerable.Range(0, 4).FirstOrDefault(i => _xOk[i], -1);
        if (best != _source)
        {
            StopRumble();
            _source = best;
            _sourceName = best < 0 ? "" : best < 4 ? "XInput " + best : "HID " + (best - 4);
        }
        var cur = best < 0 ? default : best < 4 ? _x[best] : _h[best - 4];
        // Manette HID non-Xbox : le bouton PS/Home est géré par PadShortcuts → éviter le double déclenchement
        if (StripNonXboxGuide && best >= 4 && _hid.NonXboxSlot(best - 4)) cur.Buttons &= unchecked((ushort)~0x0400);
        if (_pulseGuideUntil != 0)
        {
            if (t < _pulseGuideUntil) cur.Buttons |= 0x0400;
            else _pulseGuideUntil = 0;
        }
        if (!cur.Equals(_sent)) Submit(pad, cur);
    }

    /// <summary>Changement qui compte pour choisir la manette tenue (pas un tremblement de stick).</summary>
    private static bool Moved(Pad a, Pad b) =>
        a.Buttons != b.Buttons || Math.Abs(a.LT - b.LT) > 20 || Math.Abs(a.RT - b.RT) > 20 ||
        Math.Abs(a.LX - b.LX) + Math.Abs(a.LY - b.LY) + Math.Abs(a.RX - b.RX) + Math.Abs(a.RY - b.RY) > 6000 ||
        (a.Buttons == 0 && b.Buttons != 0);

    private void Submit(IXbox360Controller pad, Pad p)
    {
        pad.SetButtonsFull(p.Buttons);
        pad.LeftTrigger = p.LT; pad.RightTrigger = p.RT;
        pad.LeftThumbX = p.LX; pad.LeftThumbY = p.LY; pad.RightThumbX = p.RX; pad.RightThumbY = p.RY;
        pad.SubmitReport();
        _sent = p;
    }

    /// <summary>Vibration demandée par le jeu : envoyée à la manette tenue (XInput ou PlayStation).</summary>
    private void Rumble()
    {
        byte large = _large, small = _small;
        if (large == _rLarge && small == _rSmall && _rTarget == _source) return;
        _rLarge = large; _rSmall = small; _rTarget = _source;
        Vibrate(_source, large, small);
    }

    private void StopRumble()
    {
        if (_rTarget >= 0 && (_rLarge != 0 || _rSmall != 0)) Vibrate(_rTarget, 0, 0);
        _rLarge = _rSmall = 0; _rTarget = -1;
    }

    private void Vibrate(int source, byte large, byte small)
    {
        try
        {
            if (source >= 0 && source < 4) { var v = new Vibration { Left = (ushort)(large * 257), Right = (ushort)(small * 257) }; XInputSetState(source, ref v); }
            else if (source >= 4) _hid.Rumble(source - 4, large, small);
        }
        catch { }
    }

    public void Dispose()
    {
        _stop.Cancel();
        lock (_lock)
        {
            if (_pad != null) Disconnect("fermeture de KaneMode");
            try { _client?.Dispose(); } catch { }
            _hidHide.Restore();
        }
    }

    // ---------------------------------------------------------------- XInput
    [StructLayout(LayoutKind.Sequential)]
    private struct XState { public uint Packet; public ushort Buttons; public byte LT, RT; public short LX, LY, RX, RY; }
    [StructLayout(LayoutKind.Sequential)]
    private struct Vibration { public ushort Left, Right; }
    [StructLayout(LayoutKind.Sequential)]
    private struct CapsEx
    {
        public byte Type, SubType; public ushort Flags;
        public ushort Buttons; public byte LT, RT; public short LX, LY, RX, RY;
        public ushort VibLeft, VibRight;
        public ushort VendorId, ProductId, ProductVersion, Unknown1; public uint Unknown2;
    }
    [DllImport("xinput1_4.dll")] private static extern int XInputGetState(int index, out XState state);
    [DllImport("xinput1_4.dll")] private static extern int XInputSetState(int index, ref Vibration vibration);
    // XInputGetCapabilitiesEx (ordinal 108, non documentée, utilisée par SDL) : fabricant et modèle de la manette
    [DllImport("xinput1_4.dll", EntryPoint = "#108")] private static extern int XInputGetCapabilitiesEx(int one, int index, int flags, out CapsEx caps);

    /// <summary>Fabricant et modèle de la manette XInput de cet emplacement (null : vide ou inconnu).</summary>
    internal static (ushort Vendor, ushort Product)? XInputIds(int index)
    {
        try { return XInputGetCapabilitiesEx(1, index, 0, out var c) == 0 ? (c.VendorId, c.ProductId) : null; }
        catch { return null; }
    }
}
