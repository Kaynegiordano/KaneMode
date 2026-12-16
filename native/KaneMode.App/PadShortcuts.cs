namespace KaneMode;

/// <summary>
/// Raccourcis système (Game Bar, Multitâche / Vue des tâches…) pour les manettes non-Xbox
/// (PlayStation DualSense / DualShock 4, Nintendo Switch Pro / Joy-Con, manettes Bluetooth tierces)
/// et combinaisons universelles (Select + LB / Select + RB) valables pour toutes les manettes.
/// Logique pure, sans appel Windows : testable unitairement.
/// </summary>
public sealed class PadShortcuts
{
    public const ushort BACK = 0x20, START = 0x10, LB = 0x100, RB = 0x200, GUIDE = 0x400, Y = 0x8000;
    public const int GUIDE_LONG_MS = 500;
    public const int COMBO_HOLD_MS = 160;
    public const int COOLDOWN_MS = 350;

    public sealed record Config(
        bool GuideEnabled = true,
        string GuideShort = "gamebar",
        string GuideLong = "taskview",
        string ExtraAction = "taskview",
        bool TouchpadExtra = false,
        bool ComboEnabled = true);

    /// <summary>Résultat d'un pas d'évaluation : action système éventuelle et demande de vibration courte.</summary>
    public readonly record struct StepResult(string? Action, string? Reason, bool Haptic);

    private volatile Config _cfg = new();

    // État du bouton Guide (PS / Home / AC Home)
    private bool _guideDown, _guideLongFired;
    private long _guideSince;

    // État du bouton dédié (Mute DualSense, Capture Switch, ou pavé tactile en option) : front montant par bit
    private byte _prevExtra;

    // État des combinaisons universelles (Select + LB / Select + RB)
    private long _comboSince;
    private ushort _comboKind; // LB ou RB
    private bool _comboFired;

    private long _lastActionAt = -COOLDOWN_MS;

    public Config Current => _cfg;

    public void Configure(Config cfg) => _cfg = cfg;

    /// <summary>Remet à zéro les appuis en cours (ex. reconnexion ou entrée en streaming).</summary>
    public void Reset()
    {
        _guideDown = false;
        _guideLongFired = false;
        _guideSince = 0;
        _prevExtra = 0;
        _comboSince = 0;
        _comboKind = 0;
        _comboFired = false;
    }

    /// <summary>
    /// Évalue l'état courant des manettes à l'instant `nowMs`.
    /// </summary>
    /// <param name="nowMs">Horloge monotone en millisecondes.</param>
    /// <param name="guideDown">Bouton PS / Home d'une manette non-Xbox ou AC Home (Consumer Control).</param>
    /// <param name="extraMask">Masque `Extra` cumulé des manettes non-Xbox (Mute, Capture, Touchpad).</param>
    /// <param name="allButtons">Boutons XInput cumulés de toutes les manettes (pour Select + LB / RB).</param>
    /// <param name="suppressCombos">Vrai pendant le streaming KanePlay (LB+RB+Select servent aux combos Moonlight).</param>
    public StepResult Step(long nowMs, bool guideDown, byte extraMask, ushort allButtons, bool suppressCombos)
    {
        var cfg = _cfg;
        string? action = null;
        string? reason = null;
        bool haptic = false;

        // 1. Bouton PS / Home (appui court = Game Bar, appui long = Multitâche)
        if (cfg.GuideEnabled)
        {
            if (guideDown)
            {
                if (!_guideDown)
                {
                    _guideDown = true;
                    _guideLongFired = false;
                    _guideSince = nowMs;
                }
                else if (!_guideLongFired && nowMs - _guideSince >= GUIDE_LONG_MS)
                {
                    _guideLongFired = true;
                    if (IsActive(cfg.GuideLong) && CanFire(nowMs))
                    {
                        action = cfg.GuideLong;
                        reason = "Guide (appui long)";
                        haptic = true;
                        _lastActionAt = nowMs;
                    }
                }
            }
            else if (_guideDown)
            {
                bool wasLong = _guideLongFired;
                _guideDown = false;
                _guideLongFired = false;
                _guideSince = 0;
                if (!wasLong && IsActive(cfg.GuideShort) && CanFire(nowMs))
                {
                    action = cfg.GuideShort;
                    reason = "Guide (appui court)";
                    _lastActionAt = nowMs;
                }
            }
        }
        else if (_guideDown)
        {
            _guideDown = false;
            _guideLongFired = false;
            _guideSince = 0;
        }

        // 2. Boutons dédiés non-Xbox : Mute (DualSense), Capture (Switch), et pavé tactile (en option)
        byte wantedExtra = (byte)(DualShockReports.EXTRA_MUTE | DualShockReports.EXTRA_CAPTURE | (cfg.TouchpadExtra ? DualShockReports.EXTRA_TOUCHPAD : 0));
        byte activeExtra = IsActive(cfg.ExtraAction) ? (byte)(extraMask & wantedExtra) : (byte)0;
        byte risingExtra = (byte)(activeExtra & ~_prevExtra);
        _prevExtra = activeExtra;
        if (risingExtra != 0 && action == null && CanFire(nowMs))
        {
            action = cfg.ExtraAction;
            reason = (risingExtra & DualShockReports.EXTRA_MUTE) != 0 ? "Mute DualSense"
                : (risingExtra & DualShockReports.EXTRA_CAPTURE) != 0 ? "Capture Switch"
                : "Pavé tactile";
            _lastActionAt = nowMs;
        }

        // 3. Combinaisons universelles : Select + LB (Multitâche), Select + RB (Game Bar), Select + Y (Clavier virtuel)
        // Ignorées si Start est aussi pressé (Select + Start quitte un émulateur) ou pendant KanePlay.
        if (cfg.ComboEnabled && !suppressCombos)
        {
            bool back = (allButtons & BACK) != 0;
            bool start = (allButtons & START) != 0;
            bool lb = (allButtons & LB) != 0;
            bool rb = (allButtons & RB) != 0;
            bool y = (allButtons & Y) != 0;
            int activeCount = (lb ? 1 : 0) + (rb ? 1 : 0) + (y ? 1 : 0);
            ushort kind = (back && !start && activeCount == 1) ? (lb ? LB : rb ? RB : Y) : (ushort)0;
            if (kind == 0)
            {
                _comboSince = 0;
                _comboKind = 0;
                _comboFired = false;
            }
            else
            {
                if (kind != _comboKind)
                {
                    _comboKind = kind;
                    _comboSince = nowMs;
                    _comboFired = false;
                }
                else if (!_comboFired && nowMs - _comboSince >= COMBO_HOLD_MS && action == null && CanFire(nowMs))
                {
                    _comboFired = true;
                    action = kind == LB ? "taskview" : kind == RB ? "gamebar" : "osk";
                    reason = kind == LB ? "Select + LB" : kind == RB ? "Select + RB" : "Select + Y";
                    haptic = true;
                    _lastActionAt = nowMs;
                }
            }
        }
        else
        {
            _comboSince = 0;
            _comboKind = 0;
            _comboFired = false;
        }

        return new StepResult(action, reason, haptic);
    }

    private bool CanFire(long nowMs) => nowMs - _lastActionAt >= COOLDOWN_MS;
    private static bool IsActive(string? action) => !string.IsNullOrEmpty(action) && action != "none";
}
