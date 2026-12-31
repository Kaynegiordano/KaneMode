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
/// Interrupteur « Manette intégrée » (Paramètres → Manette, Accès rapide → Manettes, widget Game Bar) : désactivée, la manette de
/// la console est ignorée par les jeux (masquée, jamais recopiée). KaneMode, lui, l'écoute toujours : elle
/// permet de la réactiver. Choix gardé par l'app (manettes.json), commun à l'interface et au widget.
/// En mode externe prioritaire (choix Accès rapide ou profil d'affichage TV), la manette intégrée cède la place
/// à la manette externe et ne reprend la main qu'après 60 s de silence complet de celle-ci.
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

    /// <summary>Vrai si la manette intégrée de la console a cédé la main à une manette externe (ou est désactivée).</summary>
    public static volatile bool BuiltinYielded;

    private static volatile bool _hasPhysicalWired360;

    /// <summary>
    /// Vrai si cet emplacement XInput correspond à une manette Xbox 360 virtuelle ViGEmBus (y compris pendant
    /// la fenêtre de 200–800 ms de branchement ou de débranchement asynchrone de xusb22.sys).
    /// </summary>
    internal static bool IsVirtualXInputSlot(int index)
    {
        if (index < 0 || index >= 4) return false;
        if (index == UserIndex) return true;
        if (_hasPhysicalWired360) return false;
        return XInputIds(index) is { } ids && IsVirtualXbox360Ids(ids);
    }

    /// <summary>Vrai si cet emplacement XInput correspond à la manette intégrée ROG Ally / Ally X / Xbox Ally.</summary>
    internal static bool IsBuiltinXInputSlot(int index) =>
        index is >= 0 and < 4 && XInputIds(index) is { } ids && HidGamepads.IsBuiltin(ids.Vendor, ids.Product);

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
    private volatile bool _enabled, _builtinOn = true, _preferExternal;
    private readonly string _choiceFile = Path.Combine(Paths.Data, "manettes.json");

    internal VirtualXbox(HidGamepads hid, Func<Use> use, Action<int, int>? sendMouseDelta = null)
    {
        _hid = hid; _use = use; _sendMouseDelta = sendMouseDelta;
        _hid.DevicesChanged += Wake;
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

    /// <summary>Externe prioritaire (choix Accès rapide ou mode TV) : l'intégrée ne reprend la main qu'après 60 s de silence de l'externe.</summary>
    public void SetPreferExternal(bool on)
    {
        if (on == _preferExternal) return;
        _preferExternal = on;
        if (on) _builtinReclaimed = false;
        _nextPlan = 0;
        Log.Write(on ? "Manettes : manette externe prioritaire (mode TV ou choix de l'utilisateur)" : "Manettes : priorité automatique");
    }

    public bool PreferExternal => _preferExternal;

    /// <summary>Force une réévaluation immédiate (ex. ouverture de KanePlay : libérer HidHide sans délai de 1–2 s).</summary>
    public void Wake() => _nextPlan = 0;

    private volatile bool _clearInstanceCache;

    /// <summary>Signale un changement matériel PnP (WM_DEVICECHANGE) : réveille le plan et le capteur gyroscopique.</summary>
    public void NotifyDeviceChange()
    {
        _clearInstanceCache = true;
        _imu.NotifyDeviceChange();
        _nextPlan = 0;
    }

    private bool _hidHidePrepared;

    /// <summary>Restaure HidHide hors du fil d'interface (idempotent et bloquant tant que la restauration n'est pas achevée).</summary>
    public void PrepareHidHide()
    {
        if (Volatile.Read(ref _hidHidePrepared)) return;
        lock (_lock)
        {
            if (_hidHidePrepared) return;
            _hidHide.Restore();
            Volatile.Write(ref _hidHidePrepared, true);
        }
    }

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

    /// <summary>Vrai si cette machine possède une manette intégrée ROG Ally / Ally X / Xbox Ally.</summary>
    internal Func<bool> IsAllyDevice { get; set; } = () => false;

    /// <summary>Vrai lorsqu'une partie PC est en cours de lancement ou ouverte (maintient HidHide actif si la Game Bar s'ouvre par-dessus le jeu).</summary>
    internal Func<bool> IsGameSessionActive { get; set; } = () => false;

    /// <summary>Appelé après une coupure/réactivation PnP (OrdreManettes) pour réaffirmer le Mode Manette du MCU et réveiller XInput/HID.</summary>
    internal Action<string>? OnPadsCycled { get; set; }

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
        for (int i = 0; i < 4; i++) if (XInputGetState(i, out _) == 0 && XInputIds(i) is { } ids && HidGamepads.IsBuiltin(ids.Vendor, ids.Product)) return true;
        return false;
    }

    /// <summary>Vrai si la manette intégrée occupe déjà le slot Joueur 1 (XInput 0).</summary>
    private static bool BuiltinAtXInputZero() =>
        XInputGetState(0, out _) == 0 && XInputIds(0) is { } ids && HidGamepads.IsBuiltin(ids.Vendor, ids.Product);

    private void RepairBuiltin()
    {
        Thread.Sleep(1500);
        if (!DeviceTree.HasDisabledXInputPad()) return;
        if (!OrderInstalled() || !OrderScriptHasV4()) return;
        Log.Write("Manette intégrée désactivée (erreur 22) dans Windows : réparation PnP demandée");
        _hidHide.Apply(Array.Empty<string>());
        if (Schtasks("/run /tn \"" + OrderTask + "\"") == 0)
        {
            ScheduleRescans();
            OnPadsCycled?.Invoke("réparation manette intégrée");
        }
    }

    /// <summary>État pour l'interface (Paramètres → Manette), sans bloquer le fil UI sur schtasks.exe.</summary>
    public object State()
    {
        if (Environment.TickCount64 - Volatile.Read(ref _orderChecked) >= 30000)
            RefreshOrderStatusAsync();
        bool task = _orderTask;
        bool current = task && _orderScriptCurrent;
        bool hidhide = HidHideInstalledCached();
        lock (_lock)
        {
            return new
            {
                type = "xbox-pad",
                enabled = _enabled,
                builtin = _builtinOn,
                preferExternal = _preferExternal,
                vigem = VigemPresent(),
                hidhide,
                order = current,
                orderOutdated = task && !current,
                player = UserIndex + 1,
                connected = _pad != null,
                passthrough = _passthrough,
                builtinHidden = _builtinHidden,
                external = _externalPresent,
                autoYield = _autoYieldBuiltin,
                builtinReclaimed = _builtinReclaimed,
                source = _sourceName,
                pads = _hid.Devices().Count,
            };
        }
    }

    public void Start()
    {
        RefreshOrderStatusAsync();
        new Thread(Loop) { IsBackground = true, Name = "Manette Xbox virtuelle", Priority = ThreadPriority.AboveNormal }.Start();
        if (_builtinOn) Task.Run(StartupCheckDisabledPads);
    }

    /// <summary>
    /// Rallume au démarrage uniquement une manette véritablement restée désactivée (code 22) après un arrêt
    /// brutal, sans jamais couper une manette intégrée saine ni lancer SetupDi(ALLCLASSES) si une manette répond déjà.
    /// </summary>
    private void StartupCheckDisabledPads()
    {
        Thread.Sleep(2500);
        // Ne lancer une réparation PnP au démarrage que si une manette est réellement restée désactivée (erreur 22) :
        // ne jamais couper/rallumer une manette intégrée saine pendant l'ouverture de session.
        if (!DeviceTree.HasDisabledXInputPad()) return;
        if (!OrderInstalled() || !OrderScriptCurrent()) return;
        Log.Write("Manette désactivée (erreur 22) détectée au démarrage : réparation PnP");
        _hidHide.Apply(Array.Empty<string>());
        if (Schtasks("/run /tn \"" + OrderTask + "\"") == 0)
        {
            ScheduleRescans();
            OnPadsCycled?.Invoke("réparation au démarrage");
        }
    }

    private void ScheduleRescans()
    {
        long now = Environment.TickCount64;
        _rescanAt = now + 5000;
        _rescanFollowupAt = now + 8000;
    }

    // ---------------------------------------------------------------- Plan (toutes les secondes)
    private long _nextPlan, _reorderGraceUntil, _lastExternalInputAt = -100000, _lastStrandedRestoreAt = -100000;
    private bool _directRestored, _prevExternalPresent;
    private volatile bool _builtinHidden, _allHidden, _passthrough, _externalPresent, _autoYieldBuiltin, _builtinReclaimed, _hasNonXboxHid, _reordering;
    private volatile string _sourceName = "";
    private HashSet<int> _skipXInput = new(); // manette de la console ignorée (interrupteur ou manette externe prioritaire)
    private HashSet<int> _skipHid = new();
    private readonly Pad[] _actX = new Pad[4];
    private readonly bool[] _actXInit = new bool[4];
    private readonly Pad[] _actH = new Pad[HidGamepads.Max];
    private readonly bool[] _actHInit = new bool[HidGamepads.Max];

    // Boutons francs permettant de reprendre immédiatement la main sur la manette intégrée (hors simple dérive analogique)
    internal const ushort ReclaimButtonsMask = 0xF3FF;
    internal const int ExternalSilenceReclaimMs = 2500;
    internal const int PreferExternalSilenceReclaimMs = 60000;

    /// <summary>
    /// La manette intégrée est active par défaut ; dès qu'une manette externe est connectée et active,
    /// cette dernière prend automatiquement le dessus. Si la manette externe reste muette (ex. éteinte
    /// faute de batterie derrière un dongle 2.4 GHz ou un lien Bluetooth qui tarde à tomber) et que
    /// l'utilisateur appuie sur un bouton de la manette intégrée (`builtinReclaimed`), la manette
    /// intégrée reprend immédiatement la main.
    /// </summary>
    internal static bool ShouldYieldBuiltin(bool builtinOn, bool builtinPresent, bool externalPresent, bool builtinReclaimed = false) =>
        !builtinOn || (builtinPresent && externalPresent && !builtinReclaimed);

    /// <summary>
    /// Vrai si un appui franc sur la manette intégrée doit reprendre la main pendant que la manette
    /// externe est silencieuse depuis au moins `silenceMs`.
    /// </summary>
    internal static bool ShouldReclaimBuiltin(bool builtinOn, bool externalPresent, bool alreadyReclaimed, ushort builtinButtons, long lastExternalInputAt, long nowMs, int silenceMs = ExternalSilenceReclaimMs) =>
        builtinOn && externalPresent && !alreadyReclaimed &&
        (builtinButtons & ReclaimButtonsMask) != 0 &&
        nowMs - lastExternalInputAt >= silenceMs;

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

    private static readonly HashSet<int> EmptyIntSet = new();
    private readonly Dictionary<string, string[]> _instanceCache = new(StringComparer.OrdinalIgnoreCase);
    private long _hidHideCheckedAt = -100000;
    private volatile bool _hidHidePresent;

    private bool HidHideInstalledCached()
    {
        long now = Environment.TickCount64;
        if (now - _hidHideCheckedAt < 30000) return _hidHidePresent;
        _hidHideCheckedAt = now;
        _hidHidePresent = HidHideControl.Installed();
        return _hidHidePresent;
    }

    /// <summary>
    /// Surveille l'activité réelle (changements d'état) des manettes externes et les appuis francs sur la
    /// manette intégrée. Inactif (zéro coût CPU/allocation) lorsqu'aucune manette externe n'est branchée.
    /// </summary>
    private void PollPadActivity(long t)
    {
        if (!_builtinOn || (!_externalPresent && !_builtinReclaimed)) return;
        int skip = UserIndex;
        bool extMoved = false;
        ushort builtinButtons = 0;

        for (int i = 0; i < 4; i++)
        {
            if (IsVirtualXInputSlot(i) || XInputGetState(i, out var s) != 0) { _actXInit[i] = false; continue; }
            var ids = XInputIds(i);
            bool isBuiltin = ids is { } bIds && HidGamepads.IsBuiltin(bIds.Vendor, bIds.Product);
            var p = new Pad { Buttons = s.Buttons, LT = s.LT, RT = s.RT, LX = s.LX, LY = s.LY, RX = s.RX, RY = s.RY };
            if (isBuiltin)
            {
                builtinButtons |= p.Buttons;
            }
            else if (_actXInit[i] && Moved(_actX[i], p))
            {
                extMoved = true;
            }
            _actX[i] = p;
            _actXInit[i] = true;
        }

        for (int k = 0; k < HidGamepads.Max; k++)
        {
            if (!_hid.Snapshot(k, out var h)) { _actHInit[k] = false; continue; }
            bool isBuiltin = _hid.IsSlotBuiltin(k);
            var p = new Pad { Buttons = h.Buttons, LT = h.LT, RT = h.RT, LX = h.LX, LY = h.LY, RX = h.RX, RY = h.RY };
            if (isBuiltin)
            {
                builtinButtons |= p.Buttons;
            }
            else if (_actHInit[k] && Moved(_actH[k], p))
            {
                extMoved = true;
            }
            _actH[k] = p;
            _actHInit[k] = true;
        }

        if (extMoved)
        {
            _lastExternalInputAt = t;
            if (_builtinReclaimed)
            {
                _builtinReclaimed = false;
                _nextPlan = 0;
                Log.Write("Manette externe de nouveau sollicitée : reprise automatique de la priorité externe");
            }
        }
        else if (ShouldReclaimBuiltin(_builtinOn, _externalPresent, _builtinReclaimed, builtinButtons, _lastExternalInputAt, t, _preferExternal ? PreferExternalSilenceReclaimMs : ExternalSilenceReclaimMs))
        {
            _builtinReclaimed = true;
            _nextPlan = 0;
            Log.Write("Manette intégrée sollicitée pendant l'inactivité de la manette externe : reprise immédiate de la manette intégrée");
        }
    }

    private void Plan(long t)
    {
        _nextPlan = t + 2000;
        if (_clearInstanceCache) { _clearInstanceCache = false; _instanceCache.Clear(); }
        var use = _use();
        var allOpenBefore = _hid.AllOpenDevices();
        var devicesBeforeSync = _hid.Devices();
        bool hasPhysicalWired360 = allOpenBefore.Any(d => !d.Builtin && d.Instance.Contains("VID_045E&PID_028E", StringComparison.OrdinalIgnoreCase));
        _hasPhysicalWired360 = hasPhysicalWired360;

        // Synchronise UserIndex si les emplacements XInput ont bougé : ne jamais confondre notre propre
        // manette virtuelle ViGEm (045E:028E) avec une vraie manette externe !
        if (_pad != null && !hasPhysicalWired360)
        {
            bool slotValid = UserIndex is >= 0 and < 4 && XInputGetState(UserIndex, out _) == 0 &&
                             XInputIds(UserIndex) is { } uIds && IsVirtualXbox360Ids(uIds);
            if (!slotValid)
            {
                for (int i = 0; i < 4; i++)
                {
                    if (XInputGetState(i, out _) == 0 && XInputIds(i) is { } ids && IsVirtualXbox360Ids(ids))
                    {
                        UserIndex = i;
                        break;
                    }
                }
            }
        }

        bool builtinXInput = false, externalXInput = false;
        int physicalCount = 0;
        for (int i = 0; i < 4; i++)
        {
            if (IsVirtualXInputSlot(i)) continue;
            if (XInputGetState(i, out _) != 0) continue;
            var ids = XInputIds(i);
            physicalCount++;
            if (ids is { } bIds && HidGamepads.IsBuiltin(bIds.Vendor, bIds.Product)) builtinXInput = true;
            else if (ids is { Vendor: > 0 }) externalXInput = true;
        }

        // Si aucune manette XInput externe n'est connectée dans xinput1_4.dll (hors fenêtre OrdreManettes et hors masquage HidHide),
        // toute interface HID XInput externe réellement débranchée ou éteinte est relâchée.
        bool syncChanged = !_reordering && t >= _reorderGraceUntil && _hid.SyncExternalXInput(externalXInput, _allHidden);
        var devices = syncChanged ? _hid.Devices() : devicesBeforeSync;
        var allOpen = syncChanged ? _hid.AllOpenDevices() : allOpenBefore;

        bool builtinPresent = builtinXInput || devices.Any(d => d.Builtin);
        bool externalPresent = externalXInput || devices.Any(d => !d.Builtin);
        if (externalPresent && !_prevExternalPresent)
        {
            _lastExternalInputAt = t;
            _builtinReclaimed = false;
        }
        else if (!externalPresent)
        {
            _builtinReclaimed = false;
        }
        _prevExternalPresent = externalPresent;

        bool prevAutoYield = _autoYieldBuiltin;
        bool autoYieldBuiltin = _builtinOn && builtinPresent && externalPresent && !_builtinReclaimed;
        _externalPresent = externalPresent;
        _autoYieldBuiltin = autoYieldBuiltin;
        _hasNonXboxHid = devices.Any(d => d.Kind != PadKind.XInput);
        if (autoYieldBuiltin != prevAutoYield)
            Log.Write(autoYieldBuiltin
                ? "Manette externe active : elle prend automatiquement le dessus sur la manette intégrée"
                : "Retour immédiat à la manette intégrée");

        bool builtinOff = ShouldYieldBuiltin(_builtinOn, builtinPresent, externalPresent, _builtinReclaimed);
        BuiltinYielded = builtinOff;
        bool realPads = use is Use.RealPads or Use.DirectPads;
        // Pendant les 2 s où OrdreManettes coupe la manette intégrée, devices tombe à 0 : garder la manette virtuelle branchée en joueur 1
        bool keepDuringReorder = _pad != null && (_reordering || t < _reorderGraceUntil);
        bool hasRemap = _gameProfile?.HasRemap == true;
        bool needsVirtual = NeedsVirtualController(devices, builtinOff, hasRemap, externalXInput);
        // Si la manette externe tombe en panne de batterie EN PLEIN JEU alors que la manette virtuelle occupe XInput 0
        // et que la manette intégrée est sur XInput 1, on maintient la virtuelle sur XInput 0 (qui recopie aussitôt la
        // manette intégrée sans coupure PnP en pleine partie), puis on rend XInput 0 natif dès le retour à KaneMode.
        bool keepForActiveGame = _pad != null && (use == Use.Live || IsGameSessionActive()) && builtinPresent && !builtinOff && !BuiltinAtXInputZero();
        bool singleNativeReady = !needsVirtual && !keepDuringReorder && !keepForActiveGame &&
            ((builtinPresent && !builtinOff && !externalPresent) || (externalPresent && !builtinPresent && physicalCount <= 1 && !_hasNonXboxHid));
        _passthrough = _enabled && !realPads && singleNativeReady;
        bool wantPad = _enabled && !realPads && (needsVirtual || keepDuringReorder || keepForActiveGame) && VigemPresent() && HidHideInstalledCached();

        // Branche d'abord la manette virtuelle (et attend la fin complète d'OrdreManettes si nécessaire, HidHide coupé)
        // AVANT d'activer HidHide : ainsi GameInputSvc (svchost.exe), Armoury Crate SE, Raw Input et HidGamepads
        // ouvrent tous leurs handles physiques sans jamais être bloqués par HidHide à la réénumération PnP.
        if (wantPad && _pad == null)
        {
            Connect();
            allOpen = _hid.AllOpenDevices();
        }
        else if (!wantPad && _pad != null)
        {
            _hidHide.Apply(Array.Empty<string>());
            _allHidden = false;
            Disconnect(use == Use.DirectPads ? "manettes directes pour ce jeu" : use == Use.RealPads ? "jeu d'émulation ou streaming" : !externalPresent && builtinPresent ? "retour à la manette intégrée" : "réglage ou manettes");
            // Ne jamais couper/réactiver PnP à l'ouverture de KanePlay ou d'un émulateur (Use.RealPads : SDL3/émulateurs
            // lisent n'importe quel slot XInput et une coupure PnP casse les manettes Bluetooth au démarrage).
            if (use != Use.RealPads && ((!externalPresent && builtinPresent) || use == Use.DirectPads))
                Task.Run(RestorePhysicalPlayerOne);
        }
        else if (!wantPad && _pad == null && !_reordering && t >= _reorderGraceUntil && use is Use.Idle or Use.DirectPads && !externalPresent && builtinPresent && t - _lastStrandedRestoreAt >= 60000)
        {
            // Garde-fou ciblé : si XInput 0 est vide alors que la manette intégrée de la console est restée
            // reléguée en Joueur 2..4 (XInput 1..3), on lui rend automatiquement la place du Joueur 1.
            if (XInputGetState(0, out _) != 0 && BuiltinPresent())
            {
                _lastStrandedRestoreAt = t;
                Task.Run(RestorePhysicalPlayerOne);
            }
        }

        // En mode KaneMode (Use.Idle sans jeu en cours), HidHide reste coupé afin que Windows / Xbox FSE / GameInputSvc
        // et l'appairage Bluetooth fonctionnent nativement sans filtre noyau. Dès qu'un jeu démarre (_gameLaunching),
        // tourne (Use.Live) ou qu'une superposition (Game Bar / Multitâche) s'ouvre PAR-DESSUS un jeu actif
        // (IsGameSessionActive), HidHide masque en continu les manettes physiques pour que le jeu ne voie qu'une manette.
        bool inGameContext = use == Use.Live || _gameLaunching || (IsGameSessionActive() && use == Use.Overlay);
        bool hideAllForGame = wantPad && _pad != null && !_reordering && inGameContext;
        bool hideBuiltin = !_reordering && (!_builtinOn || (autoYieldBuiltin && (inGameContext || use is Use.RealPads or Use.DirectPads)));
        IReadOnlyCollection<string> hide;
        if (!hideAllForGame && !hideBuiltin)
        {
            hide = Array.Empty<string>();
        }
        else
        {
            var hideList = new List<string>();
            foreach (var d in allOpen)
                if (hideAllForGame || (hideBuiltin && d.Builtin)) hideList.AddRange(Instances(d.Instance));
            hide = hideList;
        }
        if (!_hidHide.Apply(hide) && hide.Count > 0)
        {
            _hidHideCheckedAt = -100000;
            if (t - _hidHideWarned > 60000) { _hidHideWarned = t; Log.Write("Manettes : HidHide indisponible, rien n'est masqué"); }
        }
        _allHidden = hideAllForGame && hide.Count > 0;
        _builtinHidden = hideBuiltin && hide.Count > 0;

        _skipHid = builtinOff ? allOpen.Where(d => d.Builtin).Select(d => d.Slot).ToHashSet() : EmptyIntSet;
        if (builtinOff)
        {
            var skipX = new HashSet<int>();
            for (int i = 0; i < 4; i++) if (IsBuiltinXInputSlot(i)) skipX.Add(i);
            _skipXInput = skipX;
        }
        else _skipXInput = EmptyIntSet;

        if (use == Use.DirectPads)
        {
            if (!_directRestored)
            {
                _directRestored = true;
                _reorders = 0; _reorderAt = -1000000;
                Task.Run(RestorePhysicalPlayerOne);
            }
        }
        else _directRestored = false;
    }
    private long _hidHideWarned = -60000;

    /// <summary>Périphérique à masquer, et son parent XInput (XnaComposite / XboxComposite ou xinputhid), mis en cache.</summary>
    private string[] Instances(string instance)
    {
        if (_instanceCache.TryGetValue(instance, out var cached)) return cached;
        string? extra = null;
        if (DeviceTree.Node(instance) is uint dev && DeviceTree.Parent(dev) is uint parent && DeviceTree.Id(parent) is string id)
        {
            string? cls = DeviceTree.Class(parent);
            if (cls is "XnaComposite" or "XboxComposite" ||
                (cls == "HIDClass" && string.Equals(DeviceTree.Service(parent), "xinputhid", StringComparison.OrdinalIgnoreCase)))
                extra = id;
        }
        string[] result = extra != null ? new[] { instance, extra } : new[] { instance };
        if (_instanceCache.Count > 32) _instanceCache.Clear();
        _instanceCache[instance] = result;
        return result;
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
    private volatile bool _orderTask, _orderScriptCurrent;
    private bool _orderScriptTried;
    private int _orderRefreshing;
    private int _reorders;

    /// <summary>Rafraîchit l'état de la tâche planifiée hors du fil UI et hors du verrou.</summary>
    private void RefreshOrderStatusAsync()
    {
        if (Interlocked.Exchange(ref _orderRefreshing, 1) != 0) return;
        _ = Task.Run(() =>
        {
            try
            {
                bool task = Schtasks("/query /tn \"" + OrderTask + "\"") == 0;
                bool current = task && OrderScriptCurrent();
                _orderTask = task;
                _orderScriptCurrent = current;
                Volatile.Write(ref _orderChecked, Environment.TickCount64);
            }
            finally { Interlocked.Exchange(ref _orderRefreshing, 0); }
        });
    }

    /// <summary>Tâche d'ordre des manettes installée (revue toutes les 30 s, hors fil UI).</summary>
    private bool OrderInstalled()
    {
        long t = Environment.TickCount64;
        if (t - Volatile.Read(ref _orderChecked) < 30000) return _orderTask;
        bool task = Schtasks("/query /tn \"" + OrderTask + "\"") == 0;
        _orderTask = task;
        _orderScriptCurrent = task && OrderScriptCurrent();
        Volatile.Write(ref _orderChecked, t);
        return task;
    }

    /// <summary>Vérifie que C:\ProgramData\KaneMode\OrdreManettes.ps1 est à la version v4 (verrou global + anti-erreur 22 + préservation Bluetooth).</summary>
    internal static bool OrderScriptCurrent() => OrderScriptHasV4();

    internal static bool OrderScriptHasV3OrNewer()
    {
        try
        {
            if (!File.Exists(InstalledOrderScript)) return false;
            string text = File.ReadAllText(InstalledOrderScript);
            return text.Contains("OrdreManettes v4", StringComparison.Ordinal) || text.Contains("OrdreManettes v3", StringComparison.Ordinal);
        }
        catch { return false; }
    }

    internal static bool OrderScriptHasV4()
    {
        try { return File.Exists(InstalledOrderScript) && File.ReadAllText(InstalledOrderScript).Contains("OrdreManettes v4", StringComparison.Ordinal); }
        catch { return false; }
    }

    /// <summary>
    /// Après une mise à jour MSIX, C:\ProgramData\KaneMode\OrdreManettes.ps1 peut encore être à une ancienne
    /// version (créée par l'installateur des pilotes). Tente une copie directe vers v4, puis relance Installer.ps1
    /// une seule fois avec élévation UAC hors mode Xbox FSE si le fichier appartient aux administrateurs.
    /// </summary>
    private bool EnsureOrderScript(bool requireV4 = false)
    {
        if (OrderScriptHasV4()) return true;
        if (!File.Exists(BundledOrderScript)) return requireV4 ? false : OrderScriptHasV3OrNewer();
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(InstalledOrderScript)!);
            File.Copy(BundledOrderScript, InstalledOrderScript, overwrite: true);
            _orderChecked = -100000;
            Log.Write("Ordre des manettes : script système mis à jour (v4)");
            return true;
        }
        catch (Exception ex) when (ex is UnauthorizedAccessException or IOException)
        {
            if (!requireV4 && OrderScriptHasV3OrNewer() && IsXboxExperience()) return true;
            if (_orderScriptTried || IsXboxExperience() || !File.Exists(BundledInstallerScript)) return requireV4 ? OrderScriptHasV4() : OrderScriptHasV3OrNewer();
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
                    return OrderScriptHasV4();
                }
            }
            catch (Exception uacEx) { Log.Write("Ordre des manettes : mise à jour refusée (" + uacEx.Message + ")"); }
            return requireV4 ? OrderScriptHasV4() : OrderScriptHasV3OrNewer();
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
        for (int i = 0; i < 4; i++) if (!IsVirtualXInputSlot(i) && XInputGetState(i, out _) == 0) return true;
        return false;
    }

    private int _restoringPlayerOne;

    /// <summary>
    /// Remet la vraie manette (notamment la manette intégrée ROG Ally X) sur XInput 0 (Joueur 1) dès que
    /// la manette virtuelle est débranchée et qu'une manette physique était restée reléguée en XInput 1..3.
    /// Attend d'abord la disparition effective du slot ViGEmBus (asynchrone dans xusb22.sys).
    /// </summary>
    private void RestorePhysicalPlayerOne()
    {
        if (Interlocked.Exchange(ref _restoringPlayerOne, 1) != 0) return;
        try
        {
            // ViGEmBus peut mettre 200 à 800 ms à libérer XInput 0 dans xinput1_4.dll après Disconnect()
            long deadline = Environment.TickCount64 + 1600;
            while (_pad == null && Environment.TickCount64 < deadline)
            {
                if (XInputGetState(0, out _) != 0) break;
                if (!IsVirtualXInputSlot(0)) return; // vraie manette déjà en XInput 0
                Thread.Sleep(80);
            }
            if (_pad != null || XInputGetState(0, out _) == 0) return;
            var openDevs = _hid.AllOpenDevices();
            bool hasBluetoothPad = openDevs.Any(d => d.Bluetooth);
            bool hasWiredXInput = openDevs.Any(d => d.Kind == PadKind.XInput && !d.Bluetooth) || BuiltinPresent();
            bool stranded = false;
            for (int i = 1; i < 4; i++) if (!IsVirtualXInputSlot(i) && XInputGetState(i, out _) == 0) { stranded = true; break; }
            if (!stranded || !hasWiredXInput || !OrderInstalled() || !EnsureOrderScript(requireV4: hasBluetoothPad)) return;
            _reordering = true;
            try
            {
                _hidHide.Apply(Array.Empty<string>());
                if (Schtasks("/run /tn \"" + OrderTask + "\"") == 0)
                {
                    _lastStrandedRestoreAt = Environment.TickCount64;
                    Log.Write("Ordre des manettes : remise de la vraie manette en Joueur 1 (XInput 0)");
                    long waitBack = Environment.TickCount64 + 4500;
                    while (Environment.TickCount64 < waitBack && (XInputGetState(0, out _) != 0 || DeviceTree.HasDisabledXInputPad()))
                        Thread.Sleep(100);
                    _hid.WakeScan();
                    ScheduleRescans();
                    OnPadsCycled?.Invoke("retour de la manette en Joueur 1");
                }
            }
            finally { _reordering = false; _nextPlan = 0; }
        }
        finally { Interlocked.Exchange(ref _restoringPlayerOne, 0); }
    }

    private void Reorder()
    {
        long t = Environment.TickCount64;
        // Trois essais au plus par session d'échec, espacés : jamais de manettes coupées en boucle
        if (!OrderInstalled() || _reorders >= 3 || t - _reorderAt < 25000) return;
        var openDevs = _hid.AllOpenDevices();
        bool hasBluetoothPad = openDevs.Any(d => d.Bluetooth);
        bool expectBuiltin = IsAllyDevice() || BuiltinPresent() || openDevs.Any(d => d.Builtin);
        // Si aucune manette XInput filaire / intégrée n'occupe le système (seule une manette Bluetooth tient XInput 0),
        // ne pas lancer une coupure PnP qui ne la libérerait pas ou casserait son lien BLE.
        bool hasWiredXInput = openDevs.Any(d => d.Kind == PadKind.XInput && !d.Bluetooth) || BuiltinPresent();
        if (!hasWiredXInput) { Log.Write("Ordre des manettes : aucune manette XInput filaire/intégrée à réordonner (manette Bluetooth préservée)"); return; }
        if (!EnsureOrderScript(requireV4: hasBluetoothPad))
        {
            Log.Write(hasBluetoothPad
                ? "Ordre des manettes : script v3 détecté avec manette Bluetooth, réordonnancement ignoré pour préserver le lien BLE (mettez à jour dans Paramètres → Manette)"
                : "Ordre des manettes : script obsolète, réordonnancement ignoré");
            return;
        }
        _reorders++; _reorderAt = t;
        _reordering = true;
        try
        {
            // Lève HidHide pendant TOUTE la coupure ET la réénumération PnP pour que GameInputSvc (svchost.exe),
            // Armoury Crate SE, Raw Input et HidGamepads rouvrent leurs handles sans refus d'accès HidHide.
            _hidHide.Apply(Array.Empty<string>());
            _allHidden = false;
            try { _pad?.Disconnect(); } catch { }
            _pad = null; UserIndex = -1;
            Thread.Sleep(150);
            if (Schtasks("/run /tn \"" + OrderTask + "\"") != 0) { Log.Write("Ordre des manettes : tâche refusée"); Connect(false); return; }
            // 1. Attend la libération du slot Joueur 1 (XInput 0) puis branche immédiatement la manette virtuelle dessus
            long limit = Environment.TickCount64 + 8000;
            bool slotZeroFree = false;
            while (Environment.TickCount64 < limit && !(slotZeroFree = XInputGetState(0, out _) != 0)) Thread.Sleep(40);
            _reorderGraceUntil = Environment.TickCount64 + 7000;
            Connect(false);
            if (UserIndex == 0) _reorders = 0;
            Log.Write(slotZeroFree ? $"Ordre des manettes : manette virtuelle joueur {UserIndex + 1}" : "Ordre des manettes : le slot Joueur 1 est resté occupé");
            // 2. Attend le retour effectif de la manette filaire/intégrée AVANT de rendre la main à HidHide !
            if (slotZeroFree)
            {
                long backLimit = Environment.TickCount64 + 4500;
                while (Environment.TickCount64 < backLimit)
                {
                    Thread.Sleep(100);
                    if (DeviceTree.HasDisabledXInputPad()) continue;
                    if (!expectBuiltin || !_builtinOn || BuiltinPresent()) break;
                }
                _hid.WakeScan();
                Thread.Sleep(120);
            }
            ScheduleRescans();
            OnPadsCycled?.Invoke("réordonnancement Joueur 1");
        }
        finally
        {
            _reordering = false;
            _nextPlan = 0;
        }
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
        _reorders = 0;
        _sourceName = "";
        Log.Write("Manette Xbox virtuelle débranchée (" + why + ")");
    }

    // ---------------------------------------------------------------- Recopie
    private struct Pad { public ushort Buttons; public byte LT, RT; public short LX, LY, RX, RY; }
    private readonly Pad[] _x = new Pad[4];
    private readonly Pad[] _xAnchor = new Pad[4];
    private readonly uint[] _xPacket = new uint[4];
    private readonly bool[] _xOk = new bool[4];
    private readonly long[] _xNext = new long[4];
    private readonly long[] _xActive = new long[4];
    private readonly Pad[] _h = new Pad[HidGamepads.Max];
    private readonly Pad[] _hAnchor = new Pad[HidGamepads.Max];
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
        PrepareHidHide(); // garantit la restauration HidHide sur ce fil si _prepStart ne l'a pas encore terminée
        long lastError = -100000, useAt = 0, activityAt = 0;
        var use = Use.Idle;
        var prevUse = use;
        bool fast = false;
        while (!_stop.IsCancellationRequested)
        {
            long t = Environment.TickCount64;
            try
            {
                if (t - activityAt >= 45) { activityAt = t; PollPadActivity(t); }
                if (t >= _nextPlan) lock (_lock) Plan(t);
                if (_rescanAt != 0 && t >= _rescanAt) { _rescanAt = 0; _reorderGraceUntil = 0; _hid.WakeScan(); _nextPlan = 0; }
                if (_rescanFollowupAt != 0 && t >= _rescanFollowupAt) { _rescanFollowupAt = 0; _hid.WakeScan(); _nextPlan = 0; }
                var pad = _pad;
                // Qui a la main : revu ~33 fois par seconde (et immédiatement sur Wake)
                if (_nextPlan == 0 || t - useAt >= 30) { useAt = t; use = _use(); }
                bool gyroActive = _gameProfile?.HasGyro == true && _sendMouseDelta != null && use is Use.Live or Use.DirectPads;
                bool overlayForward = pad != null && use == Use.Overlay && (_allHidden || _hasNonXboxHid);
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
                    // Synchronise immédiatement HidHide dès le changement de contexte (jeu / superposition / KaneMode / KanePlay)
                    lock (_lock) Plan(t);
                    pad = _pad;
                    overlayForward = pad != null && use == Use.Overlay && (_allHidden || _hasNonXboxHid);
                    live = pad != null && (use == Use.Live || overlayForward);
                }
                if (live && pad != null)
                {
                    _idleSent = false;
                    Step(pad, t, nonXboxOnly: use == Use.Overlay && !_allHidden);
                    Rumble();
                    Thread.Sleep(4); // ~250 Hz (aligné sur les manettes USB/BLE 125–250 Hz, 2× moins de réveils CPU)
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

    private static bool HasInput(Pad p) =>
        p.Buttons != 0 || p.LT > 8 || p.RT > 8 ||
        Math.Abs((int)p.LX) > 2200 || Math.Abs((int)p.LY) > 2200 ||
        Math.Abs((int)p.RX) > 2200 || Math.Abs((int)p.RY) > 2200;

    /// <summary>Lit les vraies manettes, choisit la dernière utilisée et la recopie. En superposition système (`nonXboxOnly`), seules les manettes non-Xbox (PlayStation/Nintendo) sont recopiées pour laisser les manettes Xbox/intégrée parler en direct à Windows.</summary>
    private void Step(IXbox360Controller pad, long t, bool nonXboxOnly = false)
    {
        var skipX = _skipXInput;
        if (!nonXboxOnly)
        {
            for (int i = 0; i < 4; i++)
            {
                if (skipX.Contains(i) || IsVirtualXInputSlot(i)) { _xOk[i] = false; continue; }
                if (!_xOk[i] && t < _xNext[i]) continue; // emplacement vide : revu toutes les 2 s (lent à interroger)
                _xOk[i] = XInputGetState(i, out var s) == 0;
                if (!_xOk[i]) { _xNext[i] = t + 2000; continue; }
                var p = new Pad { Buttons = s.Buttons, LT = s.LT, RT = s.RT, LX = s.LX, LY = s.LY, RX = s.RX, RY = s.RY };
                bool hasInput = HasInput(p);
                if (s.Packet != _xPacket[i])
                {
                    _xPacket[i] = s.Packet;
                    if (hasInput) _xNonZeroAt = t;
                    if (Moved(_xAnchor[i], p)) { _xAnchor[i] = p; _xActive[i] = t; }
                }
                else if (hasInput)
                {
                    _xNonZeroAt = t;
                }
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
            // Manette XInput lue en HID / Raw Input : prend immédiatement le relais dès que XInput est muet (mode Xbox FSE en arrière-plan).
            // Toujours mettre à jour _h[k] même pour les mouvements fins de stick (< 6000) et le retour à zéro !
            if (Moved(_hAnchor[k], p))
            {
                _hAnchor[k] = p;
                if (!xinputKind || !xinputLive) _hActive[k] = t;
            }
            else if (HasInput(p) && (!xinputKind || !xinputLive))
            {
                _hActive[k] = t;
            }
            _h[k] = p;
        }
        int best = -1; long bestAt = 0;
        if (!nonXboxOnly && xinputLive)
            for (int i = 0; i < 4; i++) if (_xOk[i] && _xActive[i] > bestAt) { best = i; bestAt = _xActive[i]; }
        for (int k = 0; k < HidGamepads.Max; k++) if (_hActive[k] > bestAt) { best = 4 + k; bestAt = _hActive[k]; }
        if (!nonXboxOnly && best < 0)
            for (int i = 0; i < 4; i++) if (_xOk[i] && _xActive[i] > bestAt) { best = i; bestAt = _xActive[i]; }
        if (best < 0)
        {
            if (!nonXboxOnly && xinputLive)
                for (int i = 0; i < 4; i++) if (_xOk[i]) { best = i; break; }
            if (best < 0)
                for (int k = 0; k < HidGamepads.Max; k++)
                    if (!skipH.Contains(k) && !(nonXboxOnly && _hid.XInputSlot(k)) && _hid.Snapshot(k, out _)) { best = 4 + k; break; }
            if (!nonXboxOnly && best < 0)
                for (int i = 0; i < 4; i++) if (_xOk[i]) { best = i; break; }
        }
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
