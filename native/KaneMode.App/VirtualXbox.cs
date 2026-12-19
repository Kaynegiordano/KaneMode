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
        /// <summary>Superposition système (Multitâche / Game Bar) : manettes Xbox/intégrée visibles en direct, non-Xbox recopiées.</summary>
        Overlay,
        /// <summary>Jeu d'émulation, streaming : les vraies manettes, sans manette virtuelle.</summary>
        RealPads,
        /// <summary>Jeu PC en manettes directes (ex. anti-triche noyau) : sans manette virtuelle, vraie manette remise en joueur 1.</summary>
        DirectPads,
    }

    /// <summary>Emplacement XInput de la manette virtuelle (-1 : aucune) : KaneMode ne la lit pas.</summary>
    public static volatile int UserIndex = -1;

    private readonly HidGamepads _hid;
    private readonly Func<Use> _use;
    private readonly Action<int, int>? _sendMouseDelta;
    private readonly HidHideControl _hidHide = new();
    private readonly HidGyroSensor _imu = new();
    private readonly GyroMouse _gyroMouse = new();
    private readonly CancellationTokenSource _stop = new();
    private readonly object _lock = new();
    private ViGEmClient? _client;
    private IXbox360Controller? _pad;
    private bool _vigemChecked, _vigem;
    private volatile PadProfile? _gameProfile;

    // Réglages : manette Xbox pour les jeux (interface) ; manette intégrée (gardée ici, manettes.json)
    private volatile bool _enabled, _builtinOn = true;
    private readonly string _choiceFile = Path.Combine(Paths.Data, "manettes.json");

    internal VirtualXbox(HidGamepads hid, Func<Use> use, Action<int, int>? sendMouseDelta = null)
    {
        _hid = hid; _use = use; _sendMouseDelta = sendMouseDelta;
        try
        {
            if (File.Exists(_choiceFile) && System.Text.Json.JsonDocument.Parse(File.ReadAllText(_choiceFile)).RootElement.TryGetProperty("builtin", out var b))
                _builtinOn = b.ValueKind != System.Text.Json.JsonValueKind.False;
        }
        catch { _builtinOn = true; }
    }

    /// <summary>Profil de remapping et/ou de gyroscope propre au jeu actif (null : aucun profil).</summary>
    internal void SetGameProfile(PadProfile? profile)
    {
        _gameProfile = profile;
        _gyroMouse.Reset();
        _imu.SetEnabled(profile?.HasGyro == true);
        _nextPlan = 0;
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

    /// <summary>
    /// Watchdog de sortie de veille : s'assure que HidHide ne masque pas les manettes à KaneMode,
    /// relance l'inspection des périphériques HID/XInput et répare la manette intégrée si nécessaire.
    /// </summary>
    public void VerifyAfterWake()
    {
        if (_use() != Use.Live && !_gameLaunching && _builtinOn) _hidHide.Apply(Array.Empty<string>());
        ScheduleRescans();
        _nextPlan = 0;
        if (_builtinOn) Task.Run(RepairBuiltin);
    }

    private volatile bool _gameLaunching;
    /// <summary>Indique qu'un jeu ordinaire est en train de démarrer (avant que sa fenêtre ne prenne le premier plan) : prépare alors HidHide.</summary>
    public void SetGameLaunching(bool launching)
    {
        if (_gameLaunching == launching) return;
        _gameLaunching = launching;
        _nextPlan = 0;
    }

    /// <summary>Vrai si le mode Xbox Full Screen Experience est actif (évite toute invite UAC de fond au démarrage).</summary>
    internal Func<bool> IsXboxExperience { get; set; } = () => false;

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
    public object State()
    {
        lock (_lock)
        {
            bool task = OrderInstalled();
            bool current = task && OrderScriptCurrent();
            return new
            {
                type = "xbox-pad",
                enabled = _enabled,
                builtin = _builtinOn,
                vigem = VigemPresent(),
                hidhide = HidHideControl.Installed(),
                order = current,
                orderOutdated = task && !current,
                player = UserIndex + 1,
                connected = _pad != null,
                passthrough = _passthrough,
                builtinHidden = _builtinHidden,
                external = _externalPresent,
                autoYield = _autoYieldBuiltin,
                source = _sourceName,
                pads = _hid.Devices().Count,
            };
        }
    }

    public void Start()
    {
        _hidHide.Restore(); // ce qui serait resté masqué après un arrêt brutal
        new Thread(Loop) { IsBackground = true, Name = "Manette Xbox virtuelle", Priority = ThreadPriority.AboveNormal }.Start();
        if (_builtinOn) Task.Run(StartupCheckDisabledPads);
    }

    /// <summary>Si une manette était restée désactivée (code 22) après un bug ou une extinction brutale, la rallume au démarrage.</summary>
    private void StartupCheckDisabledPads()
    {
        Thread.Sleep(2500);
        if (_hid.Devices().Count > 0 || !OrderInstalled()) return;
        if (!OrderScriptCurrent()) return;
        Log.Write("Aucune manette détectée au démarrage : vérification des manettes désactivées");
        Schtasks("/run /tn \"" + OrderTask + "\"");
        ScheduleRescans();
    }

    private void ScheduleRescans()
    {
        long now = Environment.TickCount64;
        _rescanAt = now + 5000;
        _rescanFollowupAt = now + 8000;
    }

    // ---------------------------------------------------------------- Plan (toutes les secondes)
    private long _nextPlan, _reorderGraceUntil;
    private bool _directRestored;
    private volatile bool _builtinHidden, _passthrough, _externalPresent, _autoYieldBuiltin, _hasNonXboxHid;
    private volatile string _sourceName = "";
    private HashSet<int> _skipXInput = new(); // manette de la console ignorée (interrupteur ou manette externe prioritaire)
    private HashSet<int> _skipHid = new();

    /// <summary>
    /// La manette intégrée est active par défaut, mais dès qu'une manette externe est connectée,
    /// cette dernière prend automatiquement le dessus (et la manette intégrée reprend à sa déconnexion).
    /// </summary>
    internal static bool ShouldYieldBuiltin(bool builtinOn, bool builtinPresent, bool externalPresent) =>
        !builtinOn || (builtinPresent && externalPresent);

    /// <summary>
    /// Une seule manette XInput native active (ex. ROG Ally X tenue en main sans manette externe, ou PC avec
    /// une seule manette Xbox) est déjà le Joueur 1 (XInput 0) : inutile de créer une manette virtuelle ou
    /// d'activer HidHide, sauf si un remapping de boutons par jeu est actif.
    /// </summary>
    internal static bool NeedsVirtualController(IReadOnlyList<HidGamepads.PadDevice> devices, bool builtinOff, bool hasRemap = false, bool externalXInput = false)
    {
        var usable = builtinOff ? devices.Where(d => !d.Builtin).ToList() : devices;
        if (usable.Count == 0 && !externalXInput) return false;
        return hasRemap || usable.Any(d => d.Kind != PadKind.XInput) || devices.Count > 1 || (externalXInput && devices.Any(d => d.Builtin));
    }

    private void Plan(long t)
    {
        _nextPlan = t + 1000;
        var use = _use();
        var devices = _hid.Devices();
        bool builtinXInput = false, externalXInput = false;
        for (int i = 0; i < 4; i++)
        {
            if (i == UserIndex) continue;
            if (XInputGetState(i, out _) != 0) continue;
            if (XInputIds(i) is { } ids && HidGamepads.IsBuiltin(ids.Vendor, ids.Product)) builtinXInput = true;
            else externalXInput = true;
        }
        bool builtinPresent = builtinXInput || devices.Any(d => d.Builtin);
        bool externalPresent = externalXInput || devices.Any(d => !d.Builtin);
        bool prevAutoYield = _autoYieldBuiltin;
        bool autoYieldBuiltin = _builtinOn && builtinPresent && externalPresent;
        _externalPresent = externalPresent;
        _autoYieldBuiltin = autoYieldBuiltin;
        _hasNonXboxHid = devices.Any(d => d.Kind != PadKind.XInput);
        if (autoYieldBuiltin != prevAutoYield)
            Log.Write(autoYieldBuiltin
                ? "Manette externe détectée : elle prend automatiquement le dessus sur la manette intégrée"
                : "Manette externe débranchée : retour à la manette intégrée par défaut");

        bool builtinOff = ShouldYieldBuiltin(_builtinOn, builtinPresent, externalPresent);
        bool realPads = use is Use.RealPads or Use.DirectPads;
        // Pendant les 4 s où OrdreManettes coupe les vraies manettes, devices tombe à 0 : garder la manette virtuelle branchée en joueur 1
        bool keepDuringReorder = _pad != null && t < _reorderGraceUntil;
        bool hasRemap = _gameProfile?.HasRemap == true;
        bool needsVirtual = NeedsVirtualController(devices, builtinOff, hasRemap, externalXInput);
        _passthrough = _enabled && !realPads && !needsVirtual && !keepDuringReorder && devices.Count == 1 && (!builtinOff || !devices[0].Builtin);
        bool wantPad = _enabled && !realPads && (needsVirtual || keepDuringReorder) && VigemPresent() && HidHideControl.Installed();

        // En mode Xbox Full Screen Experience, masquer les manettes pendant que KaneMode ou une superposition
        // système (Multitâche / Vue des tâches, Game Bar) est à l'écran coupe l'accès de Windows / GameInput
        // à la manette intégrée. On ne masque toutes les vraies manettes que pour un jeu (Live / _gameLaunching).
        // Quand une manette externe prend le dessus (autoYieldBuiltin), la manette intégrée est masquée aux
        // jeux, émulateurs et KanePlay, tout en restant libre dans KaneMode et le Multitâche.
        bool hideAllForGame = wantPad && (use == Use.Live || _gameLaunching);
        bool hideBuiltin = !_builtinOn || (autoYieldBuiltin && (use is Use.Live or Use.RealPads or Use.DirectPads || _gameLaunching));
        var hide = new List<string>();
        foreach (var d in devices)
            if (hideAllForGame || (hideBuiltin && d.Builtin)) hide.AddRange(Instances(d.Instance));
        if (!_hidHide.Apply(hide) && hide.Count > 0 && t - _hidHideWarned > 60000) { _hidHideWarned = t; Log.Write("Manettes : HidHide indisponible, rien n'est masqué"); }
        _builtinHidden = hideBuiltin && hide.Count > 0;

        _skipHid = builtinOff ? devices.Where(d => d.Builtin).Select(d => d.Slot).ToHashSet() : new();
        var skipX = new HashSet<int>();
        if (builtinOff) for (int i = 0; i < 4; i++) if (XInputIds(i) is { } ids && HidGamepads.IsBuiltin(ids.Vendor, ids.Product)) skipX.Add(i);
        _skipXInput = skipX;

        if (wantPad && _pad == null) Connect();
        else if (!wantPad && _pad != null)
        {
            Disconnect(use == Use.DirectPads ? "manettes directes pour ce jeu" : use == Use.RealPads ? "jeu d'émulation ou streaming" : _passthrough ? "retour à la manette intégrée" : "réglage ou manettes");
            if (_passthrough) Task.Run(RestorePhysicalPlayerOne);
        }

        if (use == Use.DirectPads)
        {
            if (!_directRestored)
            {
                _directRestored = true;
                _reorders = 0; _reorderAt = -1000000;
                RestorePhysicalPlayerOne();
            }
        }
        else _directRestored = false;
    }
    private long _hidHideWarned = -60000;

    /// <summary>Périphérique à masquer, et son parent XInput (XnaComposite / XboxComposite ou xinputhid) : XInput passe par lui.</summary>
    private static IEnumerable<string> Instances(string instance)
    {
        yield return instance;
        if (DeviceTree.Node(instance) is uint dev && DeviceTree.Parent(dev) is uint parent && DeviceTree.Id(parent) is string id)
        {
            string? cls = DeviceTree.Class(parent);
            if (cls is "XnaComposite" or "XboxComposite" ||
                (cls == "HIDClass" && string.Equals(DeviceTree.Service(parent), "xinputhid", StringComparison.OrdinalIgnoreCase)))
                yield return id;
        }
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

    /// <summary>Identifiant USB de la manette Xbox 360 virtuelle créée par ViGEmBus.</summary>
    internal static bool IsVirtualXbox360Ids((ushort Vendor, ushort Product) ids) => ids.Vendor == 0x045E && ids.Product == 0x028E;

    /// <summary>
    /// Détermine le véritable emplacement XInput (0..3 dans xinput1_4.dll) de la manette virtuelle.
    /// Sur ROG Ally / Ally X (ou avec une manette Xbox Bluetooth LE), xusb22.sys attribue l'anneau LED 0
    /// (pad.UserIndex == 0) alors que xinputhid.sys occupe déjà le slot 0 dans xinput1_4.dll et relègue
    /// la manette virtuelle en slot 1 (Joueur 2).
    /// </summary>
    internal static int PickVirtualSlot(ReadOnlySpan<bool> beforeConnected, ReadOnlySpan<bool> nowConnected, ReadOnlySpan<(ushort Vendor, ushort Product)?> nowIds, int? vigemLedIndex)
    {
        // 1. Nouvel emplacement apparu après pad.Connect() ayant l'identifiant Xbox 360 de ViGEm (ou inconnu)
        for (int i = 0; i < 4; i++)
            if (!beforeConnected[i] && nowConnected[i] && (nowIds[i] is not { } ids || IsVirtualXbox360Ids(ids)))
                return i;
        // 2. Tout nouvel emplacement apparu après pad.Connect()
        for (int i = 0; i < 4; i++)
            if (!beforeConnected[i] && nowConnected[i])
                return i;
        // 3. Index LED annoncé par ViGEm, vérifié contre l'identifiant réel du slot dans xinput1_4.dll
        if (vigemLedIndex is int led and >= 0 and < 4)
        {
            if (nowConnected[led] && (nowIds[led] is not { } ledIds || IsVirtualXbox360Ids(ledIds)) && !beforeConnected[led])
                return led;
            if (nowIds[led] is { } occupied && !IsVirtualXbox360Ids(occupied))
            {
                // Le slot annoncé par xusb22 est en réalité pris par une manette xinputhid (ex. 0B05:1B4C ROG Ally X)
                for (int j = 0; j < 4; j++)
                    if (j != led && nowConnected[j] && nowIds[j] is { } jIds && IsVirtualXbox360Ids(jIds))
                        return j;
            }
        }
        // 4. Recherche directe d'un slot Xbox 360 ViGEm parmi les emplacements actifs (en préférant le dernier arrivé)
        for (int j = 3; j >= 0; j--)
            if (nowConnected[j] && nowIds[j] is { } jIds && IsVirtualXbox360Ids(jIds))
                return j;
        if (vigemLedIndex == 0 && nowConnected[0] && nowIds[0] is { } slot0 && !IsVirtualXbox360Ids(slot0))
            return -1;
        return vigemLedIndex ?? -1;
    }

    /// <summary>Emplacement réel de la manette virtuelle dans xinput1_4.dll juste après son branchement.</summary>
    private static int ResolveXInputSlot(IXbox360Controller pad, ReadOnlySpan<bool> beforeConnected)
    {
        Span<bool> now = stackalloc bool[4];
        Span<(ushort Vendor, ushort Product)?> ids = stackalloc (ushort, ushort)?[4];
        int? led = null;
        for (int attempt = 0; attempt < 30; attempt++)
        {
            for (int i = 0; i < 4; i++)
            {
                now[i] = XInputGetState(i, out _) == 0;
                ids[i] = now[i] ? XInputIds(i) : null;
            }
            try { led = pad.UserIndex; } catch { }
            // Dès qu'un nouvel emplacement apparaît dans xinput1_4.dll, ou après stabilisation si le slot était déjà vide
            bool newSlotSeen = false;
            for (int i = 0; i < 4; i++) if (!beforeConnected[i] && now[i]) { newSlotSeen = true; break; }
            if (newSlotSeen || (attempt >= 8 && led is >= 0))
            {
                int slot = PickVirtualSlot(beforeConnected, now, ids, led);
                if (slot >= 0) return slot;
            }
            Thread.Sleep(50);
        }
        int finalSlot = PickVirtualSlot(beforeConnected, now, ids, led);
        if (finalSlot >= 0) return finalSlot;
        // Slot 0 occupé par une manette non-ViGEm alors que ViGEm croit être en 0 : forcer le réordonnancement
        if (led == 0 && now[0] && ids[0] is { } s0 && !IsVirtualXbox360Ids(s0)) return 1;
        return led ?? -1;
    }

    // ---------------------------------------------------------------- Joueur 1
    // Masquer une vraie manette XInput ne libère pas sa place : la manette de la console reste joueur 1 et
    // la manette virtuelle arrive joueur 2, que le jeu n'écoute pas (4.40.0 : « le jeu ne reconnaît rien »).
    // La tâche planifiée « KaneMode\OrdreManettes » (droits élevés, posée par setup/manette-xbox/Installer.ps1)
    // coupe les vraies manettes XInput quelques secondes : la manette virtuelle, rebranchée pendant ce temps,
    // prend la place du joueur 1 ; les vraies reviennent ensuite derrière elle.
    private const string OrderTask = @"KaneMode\OrdreManettes";
    private static readonly string InstalledOrderScript = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "KaneMode", "OrdreManettes.ps1");
    private static readonly string BundledOrderScript = Path.Combine(AppContext.BaseDirectory, "setup", "manette-xbox", "OrdreManettes.ps1");
    private static readonly string BundledInstallerScript = Path.Combine(AppContext.BaseDirectory, "setup", "manette-xbox", "Installer.ps1");
    private long _orderChecked = -100000, _reorderAt = -1000000, _rescanAt, _rescanFollowupAt;
    private bool _orderTask, _orderScriptTried;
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

    /// <summary>Vérifie que C:\ProgramData\KaneMode\OrdreManettes.ps1 est à la version v3 (verrou global + anti-erreur 22 + xinputhid).</summary>
    internal static bool OrderScriptCurrent()
    {
        try { return File.Exists(InstalledOrderScript) && File.ReadAllText(InstalledOrderScript).Contains("OrdreManettes v3", StringComparison.Ordinal); }
        catch { return false; }
    }

    /// <summary>
    /// Après une mise à jour MSIX, C:\ProgramData\KaneMode\OrdreManettes.ps1 peut encore être à l'ancienne
    /// version (créée par l'installateur des pilotes). Tente une copie directe, puis relance Installer.ps1
    /// une seule fois avec élévation UAC si le fichier appartient aux administrateurs.
    /// </summary>
    private bool EnsureOrderScript()
    {
        if (OrderScriptCurrent()) return true;
        if (!File.Exists(BundledOrderScript)) return true;
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(InstalledOrderScript)!);
            File.Copy(BundledOrderScript, InstalledOrderScript, overwrite: true);
            Log.Write("Ordre des manettes : script système mis à jour");
            return true;
        }
        catch (Exception ex) when (ex is UnauthorizedAccessException or IOException)
        {
            // En mode Xbox Full Screen Experience, ne jamais ouvrir une boîte UAC en arrière-plan au démarrage
            // (elle volerait le focus des manettes) : la mise à jour reste proposée par le bouton de Paramètres → Manette.
            if (_orderScriptTried || IsXboxExperience() || !File.Exists(BundledInstallerScript)) return false;
            _orderScriptTried = true;
            Log.Write("Ordre des manettes : mise à jour administrateur de OrdreManettes.ps1 demandée");
            try
            {
                using var p = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("powershell.exe",
                    $"-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"{BundledInstallerScript}\"")
                {
                    Verb = "runas",
                    UseShellExecute = true,
                    ErrorDialog = true,
                });
                if (p != null && p.WaitForExit(60000) && (p.ExitCode == 0 || p.ExitCode == 3010))
                {
                    _orderChecked = -100000;
                    Log.Write("Ordre des manettes : script système mis à jour avec succès");
                    return OrderScriptCurrent();
                }
            }
            catch (Exception uacEx) { Log.Write("Ordre des manettes : mise à jour refusée (" + uacEx.Message + ")"); }
            return false;
        }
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

    /// <summary>
    /// Jeu lancé en manettes directes alors que la vraie manette était reléguée en XInput 1..3 derrière la
    /// manette virtuelle : relance OrdreManettes une fois la virtuelle débranchée pour lui rendre XInput 0.
    /// </summary>
    private void RestorePhysicalPlayerOne()
    {
        Thread.Sleep(150);
        if (XInputGetState(0, out _) == 0) return;
        bool stranded = false;
        for (int i = 1; i < 4; i++) if (XInputGetState(i, out _) == 0) { stranded = true; break; }
        if (!stranded || !OrderInstalled() || !EnsureOrderScript()) return;
        if (Schtasks("/run /tn \"" + OrderTask + "\"") == 0)
        {
            Log.Write("Ordre des manettes : remise de la vraie manette en joueur 1 pour ce jeu");
            ScheduleRescans();
        }
    }

    private void Reorder()
    {
        long t = Environment.TickCount64;
        // Trois essais au plus, espacés : jamais de manettes coupées en boucle
        if (!OrderInstalled() || _reorders >= 3 || t - _reorderAt < 120000) return;
        if (!EnsureOrderScript()) { Log.Write("Ordre des manettes : script obsolète, réordonnancement ignoré"); return; }
        _reorders++; _reorderAt = t;
        // Lève HidHide avant la coupure/réactivation PnP pour que GameInputSvc (mode Xbox) réouvre la manette sans refus d'accès
        _hidHide.Apply(Array.Empty<string>());
        try { _pad?.Disconnect(); } catch { }
        _pad = null; UserIndex = -1;
        Thread.Sleep(150);
        if (Schtasks("/run /tn \"" + OrderTask + "\"") != 0) { Log.Write("Ordre des manettes : tâche refusée"); Connect(false); return; }
        // Les vraies manettes XInput disparaissent (la tâche les garde coupées 4 s) : la virtuelle se branche alors
        long limit = Environment.TickCount64 + 12000;
        bool gone = false;
        while (Environment.TickCount64 < limit && !(gone = !PhysicalXInput())) Thread.Sleep(50);
        _reorderGraceUntil = Environment.TickCount64 + 10000;
        Connect(false);
        Log.Write(gone ? $"Ordre des manettes : manette virtuelle joueur {UserIndex + 1}" : "Ordre des manettes : les vraies manettes sont restées branchées");
        ScheduleRescans(); // KaneMode rouvre les manettes revenues en deux passes
    }

    private void Connect(bool allowReorder = true)
    {
        try
        {
            Span<bool> before = stackalloc bool[4];
            for (int i = 0; i < 4; i++) before[i] = XInputGetState(i, out _) == 0;
            _client ??= new ViGEmClient();
            var pad = _client.CreateXbox360Controller();
            pad.AutoSubmitReport = false;
            pad.FeedbackReceived += (_, e) => { _large = e.LargeMotor; _small = e.SmallMotor; };
            pad.Connect();
            _pad = pad;
            UserIndex = ResolveXInputSlot(pad, before);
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
    private long _xNonZeroAt = -100000;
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
        var prevUse = use;
        bool fast = false;
        while (!_stop.IsCancellationRequested)
        {
            long t = Environment.TickCount64;
            try
            {
                if (t >= _nextPlan) lock (_lock) Plan(t);
                if (_rescanAt != 0 && t >= _rescanAt) { _rescanAt = 0; _reorderGraceUntil = 0; _hid.WakeScan(); _nextPlan = 0; }
                if (_rescanFollowupAt != 0 && t >= _rescanFollowupAt) { _rescanFollowupAt = 0; _hid.WakeScan(); _nextPlan = 0; }
                var pad = _pad;
                // Qui a la main : revu ~33 fois par seconde (et immédiatement sur Wake)
                if (_nextPlan == 0 || t - useAt >= 30) { useAt = t; use = _use(); }
                bool gyroActive = _gameProfile?.HasGyro == true && _sendMouseDelta != null && use is Use.Live or Use.DirectPads;
                bool overlayForward = pad != null && use == Use.Overlay && _hasNonXboxHid;
                bool live = pad != null && (use == Use.Live || overlayForward);
                bool fastNeeded = live || gyroActive;
                bool useChanged = use != prevUse;
                prevUse = use;
                if (fastNeeded != fast || useChanged)
                {
                    if (fastNeeded != fast)
                    {
                        fast = fastNeeded;
                        if (fast) timeBeginPeriod(1); else timeEndPeriod(1);
                    }
                    // Synchronise immédiatement HidHide dès le passage vers le multitâche/jeu ou le retour à KaneMode
                    // (évite tout délai jusqu'à 1 s avec double entrée XInput ou masquage résiduel).
                    lock (_lock) Plan(t);
                    pad = _pad;
                }
                if (live && pad != null)
                {
                    _idleSent = false;
                    Step(pad, t, nonXboxOnly: use == Use.Overlay);
                    Rumble();
                    Thread.Sleep(2); // environ 500 fois par seconde (minuterie à 1 ms pendant la recopie)
                    continue;
                }
                if (gyroActive)
                {
                    StepGyroOnly(t);
                    Thread.Sleep(4); // ~250 Hz pour le viseur gyroscopique même en mode manette directe / passthrough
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

    /// <summary>Lit les vraies manettes, choisit la dernière utilisée et la recopie. En superposition système (`nonXboxOnly`), seules les manettes non-Xbox (PlayStation/Nintendo) sont recopiées pour laisser les manettes Xbox/intégrée parler en direct à Windows.</summary>
    private void Step(IXbox360Controller pad, long t, bool nonXboxOnly = false)
    {
        int skip = UserIndex;
        var skipX = _skipXInput;
        if (!nonXboxOnly)
        {
            for (int i = 0; i < 4; i++)
            {
                if (i == skip || skipX.Contains(i)) { _xOk[i] = false; continue; }
                if (!_xOk[i] && t < _xNext[i]) continue; // emplacement vide : revu toutes les 2 s (lent à interroger)
                _xOk[i] = XInputGetState(i, out var s) == 0;
                if (!_xOk[i]) { _xNext[i] = t + 2000; continue; }
                if (s.Packet == _xPacket[i]) continue;
                _xPacket[i] = s.Packet;
                var p = new Pad { Buttons = s.Buttons, LT = s.LT, RT = s.RT, LX = s.LX, LY = s.LY, RX = s.RX, RY = s.RY };
                if (p.Buttons != 0 || p.LT > 12 || p.RT > 12 || Math.Abs((int)p.LX) > 4000 || Math.Abs((int)p.LY) > 4000 || Math.Abs((int)p.RX) > 4000 || Math.Abs((int)p.RY) > 4000)
                    _xNonZeroAt = t;
                if (Moved(_x[i], p)) _xActive[i] = t;
                _x[i] = p;
            }
        }
        var skipH = _skipHid;
        bool xinputLive = t - _xNonZeroAt <= 250;
        for (int k = 0; k < HidGamepads.Max; k++)
        {
            if (skipH.Contains(k) || !_hid.Snapshot(k, out var h)) { _hActive[k] = 0; continue; }
            bool xinputKind = _hid.XInputSlot(k);
            if (nonXboxOnly && xinputKind) { _hActive[k] = 0; continue; }
            var p = new Pad { Buttons = h.Buttons, LT = h.LT, RT = h.RT, LX = h.LX, LY = h.LY, RX = h.RX, RY = h.RY };
            // Manette XInput lue en HID / Raw Input : prend immédiatement le relais dès que XInput est muet (mode Xbox en arrière-plan)
            if (Moved(_h[k], p))
            {
                if (!xinputKind || !xinputLive) _hActive[k] = t;
                _h[k] = p;
            }
        }
        int best = -1; long bestAt = 0;
        if (!nonXboxOnly)
            for (int i = 0; i < 4; i++) if (_xOk[i] && _xActive[i] > bestAt) { best = i; bestAt = _xActive[i]; }
        for (int k = 0; k < HidGamepads.Max; k++) if (_hActive[k] > bestAt) { best = 4 + k; bestAt = _hActive[k]; }
        if (!nonXboxOnly && best < 0) best = Enumerable.Range(0, 4).FirstOrDefault(i => _xOk[i], -1);
        if (best != _source)
        {
            StopRumble();
            _source = best;
            _sourceName = best < 0 ? "" : best < 4 ? "XInput " + best : "HID " + (best - 4);
        }
        var cur = best < 0 ? default : best < 4 ? _x[best] : _h[best - 4];
        var profile = nonXboxOnly ? null : _gameProfile;
        // Gyroscope → souris en jeu (DualSense / DualShock 4 / Switch Pro, ou IMU intégrée ROG Ally)
        if (profile?.HasGyro == true && _sendMouseDelta != null)
            PumpGyro(profile, cur.Buttons, cur.LT, best, t);
        // Remapping boutons / sticks propre au jeu
        if (profile?.HasRemap == true)
        {
            var r = PadProfile.ApplyRemap(new PadProfile.RemapState(cur.Buttons, cur.LT, cur.RT, cur.LX, cur.LY, cur.RX, cur.RY), profile);
            cur = new Pad { Buttons = r.Buttons, LT = r.LT, RT = r.RT, LX = r.LX, LY = r.LY, RX = r.RX, RY = r.RY };
        }
        // Manette HID non-Xbox : le bouton PS/Home est géré par PadShortcuts → éviter le double déclenchement
        if (StripNonXboxGuide && best >= 4 && _hid.NonXboxSlot(best - 4)) cur.Buttons &= unchecked((ushort)~0x0400);
        if (_pulseGuideUntil != 0)
        {
            if (t < _pulseGuideUntil) cur.Buttons |= 0x0400;
            else _pulseGuideUntil = 0;
        }
        if (!cur.Equals(_sent)) Submit(pad, cur);
    }

    /// <summary>Lecture gyroscopique seule (mode direct / manette intégrée unique sans ViGEmBus).</summary>
    private void StepGyroOnly(long t)
    {
        var profile = _gameProfile;
        if (profile == null || !profile.HasGyro || _sendMouseDelta == null) return;
        ushort btns = 0;
        byte lt = 0;
        int bestHid = -1;
        for (int k = 0; k < HidGamepads.Max; k++)
        {
            if (_skipHid.Contains(k) || !_hid.Snapshot(k, out var h)) continue;
            btns |= h.Buttons;
            if (h.LT > lt) lt = h.LT;
            if (h.HasGyro) bestHid = 4 + k;
        }
        for (int i = 0; i < 4; i++)
        {
            if (i == UserIndex || _skipXInput.Contains(i)) continue;
            if (XInputGetState(i, out var s) == 0) { btns |= s.Buttons; if (s.LT > lt) lt = s.LT; }
        }
        PumpGyro(profile, btns, lt, bestHid, t);
    }

    private void PumpGyro(PadProfile profile, ushort buttons, byte lt, int bestSource, long nowMs)
    {
        bool active = _gyroMouse.IsActive(profile, buttons, lt);
        float yaw = 0, pitch = 0;
        bool hasSample = false;
        if (bestSource >= 4 && _hid.Snapshot(bestSource - 4, out var hs) && hs.HasGyro)
        {
            yaw = hs.GyroYaw; pitch = hs.GyroPitch; hasSample = true;
        }
        else if (_imu.TryRead(out float iy, out float ip))
        {
            yaw = iy; pitch = ip; hasSample = true;
        }
        var (dx, dy) = _gyroMouse.Step(yaw, pitch, active && hasSample, nowMs, profile);
        if (dx != 0 || dy != 0) _sendMouseDelta?.Invoke(dx, dy);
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
        _imu.Dispose();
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
