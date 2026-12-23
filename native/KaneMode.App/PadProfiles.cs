using System.Text.Json;

namespace KaneMode;

/// <summary>
/// Profil de manette propre à un jeu : remapping des boutons/sticks (préréglages ou table personnalisée)
/// et viseur gyroscopique vers souris (DualSense, DualShock 4, Switch Pro, IMU intégrée ROG Ally / Ally X).
/// </summary>
internal sealed class PadProfile
{
    public const ushort UP = 0x0001, DOWN = 0x0002, LEFT = 0x0004, RIGHT = 0x0008,
        START = 0x0010, BACK = 0x0020, LS = 0x0040, RS = 0x0080,
        LB = 0x0100, RB = 0x0200, GUIDE = 0x0400,
        A = 0x1000, B = 0x2000, X = 0x4000, Y = 0x8000;

    public string Preset { get; init; } = "default";
    public Dictionary<string, string>? Map { get; init; }
    public bool SwapSticks { get; init; }
    public bool InvertRightY { get; init; }
    /// <summary>Mode du gyroscope : off, lt (viser), lb, always, toggle_rs (clic R3).</summary>
    public string GyroMode { get; init; } = "off";
    public double GyroSensitivity { get; init; } = 1.0;
    public bool GyroInvertX { get; init; }
    public bool GyroInvertY { get; init; }
    public double GyroDeadzone { get; init; } = 1.2;

    public bool HasRemap =>
        (!string.IsNullOrEmpty(Preset) && Preset != "default") ||
        (Map != null && Map.Count > 0) ||
        SwapSticks ||
        InvertRightY;

    public bool HasGyro => GyroMode is "lt" or "lb" or "always" or "toggle_rs";

    public static PadProfile? FromJson(JsonElement el)
    {
        if (el.ValueKind != JsonValueKind.Object) return null;
        string preset = el.TryGetProperty("preset", out var pr) && pr.ValueKind == JsonValueKind.String ? pr.GetString() ?? "default" : "default";
        string gyroMode = el.TryGetProperty("gyroMode", out var gm) && gm.ValueKind == JsonValueKind.String ? gm.GetString() ?? "off" : "off";
        double sens = el.TryGetProperty("gyroSensitivity", out var gs) && gs.ValueKind == JsonValueKind.Number ? Math.Clamp(gs.GetDouble(), 0.2, 4.0) : 1.0;
        double dz = el.TryGetProperty("gyroDeadzone", out var gd) && gd.ValueKind == JsonValueKind.Number ? Math.Clamp(gd.GetDouble(), 0.0, 10.0) : 1.2;
        bool swapSticks = el.TryGetProperty("swapSticks", out var ss) && ss.ValueKind == JsonValueKind.True;
        bool invRY = el.TryGetProperty("invertRightY", out var ir) && ir.ValueKind == JsonValueKind.True;
        bool invGX = el.TryGetProperty("gyroInvertX", out var gx) && gx.ValueKind == JsonValueKind.True;
        bool invGY = el.TryGetProperty("gyroInvertY", out var gy) && gy.ValueKind == JsonValueKind.True;
        Dictionary<string, string>? map = null;
        if (el.TryGetProperty("map", out var mp) && mp.ValueKind == JsonValueKind.Object)
        {
            map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var prop in mp.EnumerateObject())
                if (prop.Value.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(prop.Value.GetString()))
                    map[prop.Name.ToUpperInvariant()] = prop.Value.GetString()!.ToUpperInvariant();
            if (map.Count == 0) map = null;
        }
        var p = new PadProfile
        {
            Preset = preset,
            Map = map,
            SwapSticks = swapSticks,
            InvertRightY = invRY,
            GyroMode = gyroMode,
            GyroSensitivity = sens,
            GyroInvertX = invGX,
            GyroInvertY = invGY,
            GyroDeadzone = dz,
        };
        return p.HasRemap || p.HasGyro ? p : null;
    }

    public readonly record struct RemapState(ushort Buttons, byte LT, byte RT, short LX, short LY, short RX, short RY);

    private static readonly (string Name, ushort Bit)[] DigitalInputs =
    {
        ("A", A), ("B", B), ("X", X), ("Y", Y),
        ("LB", LB), ("RB", RB), ("LS", LS), ("RS", RS),
        ("BACK", BACK), ("START", START),
        ("UP", UP), ("DOWN", DOWN), ("LEFT", LEFT), ("RIGHT", RIGHT),
    };

    private static ushort BitOf(string name) => name switch
    {
        "A" => A, "B" => B, "X" => X, "Y" => Y,
        "LB" => LB, "RB" => RB, "LS" => LS, "RS" => RS,
        "BACK" => BACK, "START" => START,
        "UP" => UP, "DOWN" => DOWN, "LEFT" => LEFT, "RIGHT" => RIGHT,
        _ => 0,
    };

    private static string ResolveTarget(string src, PadProfile profile)
    {
        if (profile.Map != null && profile.Map.TryGetValue(src, out var custom)) return custom;
        return profile.Preset switch
        {
            "nintendo" => src switch { "A" => "B", "B" => "A", "X" => "Y", "Y" => "X", _ => src },
            "bumper_jump" => src switch { "LB" => "A", "A" => "LB", "RB" => "B", "B" => "RB", _ => src },
            "swap_triggers" => src switch { "LT" => "LB", "LB" => "LT", "RT" => "RB", "RB" => "RT", _ => src },
            _ => src,
        };
    }

    private sealed class CompiledRemap
    {
        public readonly (ushort SrcBit, ushort DstBit, byte DstTrigger)[] Buttons;
        public readonly ushort LtDstBit;
        public readonly byte LtDstTrigger;
        public readonly ushort RtDstBit;
        public readonly byte RtDstTrigger;
        public readonly bool SwapSticks;
        public readonly bool InvertRightY;

        public CompiledRemap(PadProfile profile)
        {
            var list = new List<(ushort, ushort, byte)>(DigitalInputs.Length);
            foreach (var (name, bit) in DigitalInputs)
            {
                var (db, dt) = ParseTarget(ResolveTarget(name, profile));
                if (db != 0 || dt != 0) list.Add((bit, db, dt));
            }
            Buttons = list.ToArray();
            (LtDstBit, LtDstTrigger) = ParseTarget(ResolveTarget("LT", profile));
            (RtDstBit, RtDstTrigger) = ParseTarget(ResolveTarget("RT", profile));
            SwapSticks = profile.SwapSticks || profile.Preset == "southpaw";
            InvertRightY = profile.InvertRightY;
        }

        private static (ushort Bit, byte Trigger) ParseTarget(string dst) => dst switch
        {
            "LT" => (0, 1),
            "RT" => (0, 2),
            _ => (BitOf(dst), 0),
        };
    }

    private volatile CompiledRemap? _compiled;

    /// <summary>Applique le profil de remapping précompilé (zéro recherche dictionnaire dans la boucle rapide).</summary>
    public static RemapState ApplyRemap(RemapState raw, PadProfile? profile)
    {
        if (profile == null || !profile.HasRemap) return raw;
        var map = profile._compiled;
        if (map == null)
        {
            map = new CompiledRemap(profile);
            profile._compiled = map;
        }

        ushort outBtns = (ushort)(raw.Buttons & GUIDE); // Guide jamais remappé
        byte outLt = 0, outRt = 0;

        ushort inBtns = raw.Buttons;
        if (inBtns != 0)
        {
            var table = map.Buttons;
            for (int i = 0; i < table.Length; i++)
            {
                var entry = table[i];
                if ((inBtns & entry.SrcBit) == 0) continue;
                if (entry.DstTrigger == 1) outLt = 255;
                else if (entry.DstTrigger == 2) outRt = 255;
                else outBtns |= entry.DstBit;
            }
        }

        if (raw.LT > 0)
        {
            if (map.LtDstTrigger == 1) { if (raw.LT > outLt) outLt = raw.LT; }
            else if (map.LtDstTrigger == 2) { if (raw.LT > outRt) outRt = raw.LT; }
            else if (raw.LT >= 32) outBtns |= map.LtDstBit;
        }
        if (raw.RT > 0)
        {
            if (map.RtDstTrigger == 1) { if (raw.RT > outLt) outLt = raw.RT; }
            else if (map.RtDstTrigger == 2) { if (raw.RT > outRt) outRt = raw.RT; }
            else if (raw.RT >= 32) outBtns |= map.RtDstBit;
        }

        short lx = map.SwapSticks ? raw.RX : raw.LX;
        short ly = map.SwapSticks ? raw.RY : raw.LY;
        short rx = map.SwapSticks ? raw.LX : raw.RX;
        short ry = map.SwapSticks ? raw.LY : raw.RY;
        if (map.InvertRightY) ry = ry == short.MinValue ? short.MaxValue : (short)-ry;

        return new RemapState(outBtns, outLt, outRt, lx, ly, rx, ry);
    }
}

/// <summary>
/// Conversion du gyroscope (degrés/seconde en lacet / tangage) en déplacements souris relatifs pour viser en jeu.
/// Conserve les fractions de pixel entre les trames et applique une zone morte anti-dérive.
/// </summary>
internal sealed class GyroMouse
{
    private double _remX, _remY;
    private bool _toggledOn;
    private bool _prevRs;
    private long _lastTick;

    public void Reset()
    {
        _remX = _remY = 0;
        _toggledOn = false;
        _prevRs = false;
        _lastTick = 0;
    }

    public bool IsActive(PadProfile profile, ushort buttons, byte lt)
    {
        bool rs = (buttons & PadProfile.RS) != 0;
        if (profile.GyroMode == "toggle_rs")
        {
            if (rs && !_prevRs) _toggledOn = !_toggledOn;
            _prevRs = rs;
            return _toggledOn;
        }
        _prevRs = rs;
        return profile.GyroMode switch
        {
            "always" => true,
            "lt" => lt >= 40,
            "lb" => (buttons & PadProfile.LB) != 0,
            _ => false,
        };
    }

    /// <summary>
    /// Calcule le déplacement souris (dx, dy) à injecter pour cette trame.
    /// yawDegPerSec > 0 = rotation vers la droite ; pitchDegPerSec > 0 = inclinaison vers le haut.
    /// </summary>
    public (int Dx, int Dy) Step(float yawDegPerSec, float pitchDegPerSec, bool active, long nowMs, PadProfile profile)
    {
        if (!active || !profile.HasGyro)
        {
            _remX = _remY = 0;
            _lastTick = nowMs;
            return (0, 0);
        }
        double dt = _lastTick == 0 ? 4.0 : Math.Clamp(nowMs - _lastTick, 1.0, 40.0);
        _lastTick = nowMs;

        double dz = profile.GyroDeadzone;
        double yaw = Math.Abs(yawDegPerSec) > dz ? yawDegPerSec - Math.Sign(yawDegPerSec) * dz : 0;
        double pitch = Math.Abs(pitchDegPerSec) > dz ? pitchDegPerSec - Math.Sign(pitchDegPerSec) * dz : 0;

        // 18 px par degré à sensibilité 1,0 : confortable en FPS / TPS 1080p sans saccades
        double gain = 0.018 * profile.GyroSensitivity * dt;
        double mx = yaw * gain * (profile.GyroInvertX ? -1.0 : 1.0);
        double my = -pitch * gain * (profile.GyroInvertY ? -1.0 : 1.0);

        _remX += mx;
        _remY += my;
        int dx = (int)Math.Truncate(_remX);
        int dy = (int)Math.Truncate(_remY);
        _remX -= dx;
        _remY -= dy;
        return (dx, dy);
    }
}
