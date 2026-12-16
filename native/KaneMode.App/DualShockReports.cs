namespace KaneMode;

/// <summary>Manettes lues par leurs rapports bruts (formats propres au fabricant, décodés ici).</summary>
internal enum PadKind { XInput, DualShock4, DualSense, Nintendo, JoyCon }

// Formats des rapports DualShock 4, DualSense et Nintendo (Pro Controller, Joy-Con), en USB et en
// Bluetooth, vérifiés dans les pilotes HID officiels de SDL2 :
// https://github.com/libsdl-org/SDL/blob/SDL2/src/joystick/hidapi/SDL_hidapi_ps4.c
// https://github.com/libsdl-org/SDL/blob/SDL2/src/joystick/hidapi/SDL_hidapi_ps5.c
// https://github.com/libsdl-org/SDL/blob/SDL2/src/joystick/hidapi/SDL_hidapi_switch.c
// Lecture seule : KaneMode n'envoie rien à la manette (l'émulateur, Steam ou WebView2 peuvent la régler
// en même temps ; chaque format qu'ils choisissent est décodé).
// Disposition XInput par position : le bouton du bas est A (B chez Nintendo), celui de droite B (A chez
// Nintendo). − = Select (View), + = Start (Menu), Home = Guide.
internal static class DualShockReports
{
    private static readonly ushort[] Face = { 0x4000, 0x1000, 0x2000, 0x8000 };
    private static readonly ushort[] Extra = { 0x100, 0x200, 0, 0, 0x20, 0x10, 0x40, 0x80 };
    private const ushort BACK = 0x20, START = 0x10, GUIDE = 0x400, LS = 0x40, RS = 0x80, LB = 0x100, RB = 0x200,
        A = 0x1000, B = 0x2000, X = 0x4000, Y = 0x8000, UP = 1, DOWN = 2, LEFT = 4, RIGHT = 8;
    // Boutons dédiés des manettes non-Xbox (champ Extra de XState, hors masque XInput)
    public const byte EXTRA_TOUCHPAD = 0x01; // DualShock 4 / DualSense : clic pavé tactile
    public const byte EXTRA_MUTE = 0x02;     // DualSense : bouton Mute micro (rapport complet)
    public const byte EXTRA_CAPTURE = 0x04;  // Nintendo Switch Pro / Joy-Con : bouton Capture

    /// <summary>
    /// Rapport de vibration (gauche : moteur grave, droit : aigu). DualShock 4 : 0x05 en USB (32 octets),
    /// 0x11 en Bluetooth (78, somme CRC-32) ; seul le bit « vibration » est mis : la barre lumineuse ne
    /// change pas. DualSense : 0x02 en USB (48), 0x31 en Bluetooth (78, CRC-32), vibration compatible
    /// (bit 0x01) avec la force réduite de moitié comme SDL, sons haptiques coupés (bit 0x02).
    /// </summary>
    public static byte[] RumbleReport(PadKind kind, bool bluetooth, byte left, byte right)
    {
        byte[] r;
        if (kind == PadKind.DualShock4)
        {
            if (bluetooth) { r = new byte[78]; r[0] = 0x11; r[1] = 0xC0 | 0x04; r[3] = 0x01; r[6] = right; r[7] = left; }
            else { r = new byte[32]; r[0] = 0x05; r[1] = 0x01; r[4] = right; r[5] = left; }
        }
        else
        {
            int o = bluetooth ? 2 : 1;
            r = new byte[bluetooth ? 78 : 48];
            r[0] = (byte)(bluetooth ? 0x31 : 0x02);
            if (bluetooth) r[1] = 0x02;
            r[o] = (byte)(left != 0 || right != 0 ? 0x03 : 0x00);
            r[o + 2] = (byte)(right >> 1); r[o + 3] = (byte)(left >> 1);
        }
        if (bluetooth)
        {
            uint crc = Crc32(new byte[] { 0xA2 }, 0xFFFFFFFF);
            crc = ~Crc32(r.AsSpan(0, r.Length - 4), crc);
            BitConverter.GetBytes(crc).CopyTo(r, r.Length - 4);
        }
        return r;
    }

    /// <summary>CRC-32 (polynôme 0xEDB88320) sans l'inversion finale, pour l'enchaîner.</summary>
    internal static uint Crc32(ReadOnlySpan<byte> data, uint crc)
    {
        foreach (byte b in data)
        {
            crc ^= b;
            for (int k = 0; k < 8; k++) crc = (crc & 1) != 0 ? (crc >> 1) ^ 0xEDB88320 : crc >> 1;
        }
        return crc;
    }

    public static bool Candidate(string path) =>
        path.Contains("vid_054c", StringComparison.OrdinalIgnoreCase) || path.Contains("vid&0002054c", StringComparison.OrdinalIgnoreCase) ||
        path.Contains("vid_057e", StringComparison.OrdinalIgnoreCase) || path.Contains("vid&0002057e", StringComparison.OrdinalIgnoreCase);

    /// <summary>Manette reconnue par son fabricant et son modèle ; XInput sinon (non décodée ici).</summary>
    public static PadKind Kind(ushort vendor, ushort product) => (vendor, product) switch
    {
        (0x054c, 0x05c4 or 0x09cc) => PadKind.DualShock4,
        (0x054c, 0x0ce6 or 0x0df2) => PadKind.DualSense,
        (0x057e, 0x2009 or 0x200e) => PadKind.Nintendo, // Pro Controller, Joy-Con dans la poignée de recharge (USB)
        (0x057e, 0x2006 or 0x2007) => PadKind.JoyCon,    // Joy-Con gauche ou droit seul (Bluetooth)
        _ => PadKind.XInput,
    };

    public static bool IsSony(PadKind k) => k is PadKind.DualShock4 or PadKind.DualSense;

    /// <param name="bluetooth">Manette reliée en Bluetooth (chemin « {00001124-… »).</param>
    public static bool TryRead(PadKind kind, bool bluetooth, ReadOnlySpan<byte> report, out HidGamepads.XState state)
    {
        state = default;
        if (report.Length == 0) return false;
        return kind switch
        {
            PadKind.DualShock4 => report[0] == 1 ? Ds4(report.Slice(1), out state) : report[0] is >= 0x11 and <= 0x19 && Ds4(report.Slice(3), out state),
            // DualSense : USB 0x01 et Bluetooth 0x31 au format complet ; Bluetooth 0x01 (avant tout réglage) au format DualShock 4
            PadKind.DualSense => report[0] == 0x31 ? Ds5(report.Slice(2), out state) : report[0] == 1 && (bluetooth ? Ds4(report.Slice(1), out state) : Ds5(report.Slice(1), out state)),
            PadKind.Nintendo or PadKind.JoyCon => Switch(kind, report, out state),
            _ => false,
        };
    }

    private static short Axis8(byte b, bool invert = false) { double v = (b - 128) / (b < 128 ? 128.0 : 127.0); return (short)Math.Round(v * (invert ? -32767 : 32767)); }
    private static ushort Hat(int h) => h switch { 0 => UP, 1 => UP | RIGHT, 2 => RIGHT, 3 => DOWN | RIGHT, 4 => DOWN, 5 => DOWN | LEFT, 6 => LEFT, 7 => UP | LEFT, _ => 0 };

    // DualShock 4 (et DualSense Bluetooth simple) : LX LY RX RY, croix + faces, épaules…, PS, L2, R2
    private static bool Ds4(ReadOnlySpan<byte> p, out HidGamepads.XState state)
    {
        state = default;
        if (p.Length < 9) return false;
        state.LX = Axis8(p[0]); state.LY = Axis8(p[1], true); state.RX = Axis8(p[2]); state.RY = Axis8(p[3], true);
        state.LT = p[7]; state.RT = p[8];
        Buttons(ref state, p[4], p[5], p[6], dualSenseFull: false);
        // Gyroscope DualShock 4 (octets 12..17 après l'identifiant : Int16 LE GX=tangage, GY=lacet, GZ=roulis ; ~16 LSB/(°/s))
        if (p.Length >= 18)
        {
            short gx = (short)(p[12] | (p[13] << 8));
            short gy = (short)(p[14] | (p[15] << 8));
            short gz = (short)(p[16] | (p[17] << 8));
            if (gx != 0 || gy != 0 || gz != 0)
            {
                state.HasGyro = true;
                state.GyroPitch = gx / 16.0f;
                state.GyroYaw = -gy / 16.0f;
            }
        }
        // Niveau de batterie DualShock 4 (octet 29 après l'identifiant : bits 0-3 niveau 0..10, bit 4 câble/charge)
        if (p.Length >= 30 && (p[29] != 0 || (p.Length >= 35 && p[34] != 0)))
        {
            bool charging = (p[29] & 0x10) != 0;
            int raw = p[29] & 0x0F;
            state.HasBattery = true;
            state.Charging = charging && raw < 11;
            state.Battery = (byte)(charging ? (raw >= 11 ? 100 : Math.Min(100, raw * 10)) : Math.Min(100, raw * 10 + 5));
        }
        return true;
    }

    // DualSense complet : LX LY RX RY, L2, R2, compteur, croix + faces, épaules…, PS/Touchpad/Mute
    private static bool Ds5(ReadOnlySpan<byte> p, out HidGamepads.XState state)
    {
        state = default;
        if (p.Length < 10) return false;
        state.LX = Axis8(p[0]); state.LY = Axis8(p[1], true); state.RX = Axis8(p[2]); state.RY = Axis8(p[3], true);
        state.LT = p[4]; state.RT = p[5];
        Buttons(ref state, p[7], p[8], p[9], dualSenseFull: true);
        // Gyroscope DualSense (octets 15..20 à partir de LX : Int16 LE GX=tangage, GY=lacet, GZ=roulis ; ~16 LSB/(°/s))
        if (p.Length >= 21)
        {
            short gx = (short)(p[15] | (p[16] << 8));
            short gy = (short)(p[17] | (p[18] << 8));
            short gz = (short)(p[19] | (p[20] << 8));
            if (gx != 0 || gy != 0 || gz != 0)
            {
                state.HasGyro = true;
                state.GyroPitch = gx / 16.0f;
                state.GyroYaw = -gy / 16.0f;
            }
        }
        // Niveau de batterie DualSense (octet 52 à partir de LX : bits 4-7 état 0=décharge/1=charge/2=pleine, bits 0-3 niveau 0..10)
        if (p.Length >= 53)
        {
            int batState = (p[52] >> 4) & 0x0F;
            int raw = p[52] & 0x0F;
            if ((batState is 0 or 1 or 2) && (p[52] != 0 || p[6] != 0))
            {
                state.HasBattery = true;
                state.Charging = batState == 1;
                state.Battery = (byte)(batState == 2 ? 100 : Math.Min(100, raw * 10 + 5));
            }
        }
        return true;
    }

    private static void Buttons(ref HidGamepads.XState state, byte faces, byte extra, byte ps, bool dualSenseFull)
    {
        for (int i = 0; i < 4; i++) if ((faces & (0x10 << i)) != 0) state.Buttons |= Face[i];
        for (int i = 0; i < 8; i++) if ((extra & (1 << i)) != 0) state.Buttons |= Extra[i];
        if ((ps & 0x01) != 0) state.Buttons |= GUIDE;
        if ((ps & 0x02) != 0) state.Extra |= EXTRA_TOUCHPAD;
        if (dualSenseFull && (ps & 0x04) != 0) state.Extra |= EXTRA_MUTE;
        state.Buttons |= Hat(faces & 15);
    }

    // Nintendo : rapport complet (0x30 à 0x33, réglé par l'émulateur, Steam ou WebView2) ou simple
    // (0x3F, celui du Bluetooth tant que personne n'a rien réglé).
    private static bool Switch(PadKind kind, ReadOnlySpan<byte> r, out HidGamepads.XState state)
    {
        state = default;
        if (r[0] is >= 0x30 and <= 0x33 && r.Length >= 12)
        {
            byte right = r[3], shared = r[4], left = r[5];
            if ((right & 0x04) != 0) state.Buttons |= A;      // B (bas)
            if ((right & 0x08) != 0) state.Buttons |= B;      // A (droite)
            if ((right & 0x01) != 0) state.Buttons |= X;      // Y (gauche)
            if ((right & 0x02) != 0) state.Buttons |= Y;      // X (haut)
            if ((right & 0x40) != 0) state.Buttons |= RB;
            if ((right & 0x80) != 0) state.RT = 255;          // ZR
            if ((left & 0x40) != 0) state.Buttons |= LB;
            if ((left & 0x80) != 0) state.LT = 255;           // ZL
            if ((left & 0x01) != 0) state.Buttons |= DOWN;
            if ((left & 0x02) != 0) state.Buttons |= UP;
            if ((left & 0x04) != 0) state.Buttons |= RIGHT;
            if ((left & 0x08) != 0) state.Buttons |= LEFT;
            SharedButtons(ref state, shared, rightStick: 0x04, leftStick: 0x08);
            // Sticks sur 12 bits, centre vers 2048, haut positif ; un Joy-Con seul n'a qu'un stick (l'autre reste à 0)
            int lx = r[6] | ((r[7] & 0x0F) << 8), ly = (r[7] >> 4) | (r[8] << 4);
            int rx = r[9] | ((r[10] & 0x0F) << 8), ry = (r[10] >> 4) | (r[11] << 4);
            if (lx != 0 || ly != 0) { state.LX = S12(lx); state.LY = S12(ly); }
            if (rx != 0 || ry != 0) { state.RX = S12(rx); state.RY = S12(ry); }
            // Niveau de batterie Switch Pro / Joy-Con (octet 2, quartet haut : bit 0 = charge, bits 1-3 = niveau 0..4)
            if (r[2] != 0)
            {
                int hi = (r[2] >> 4) & 0x0F;
                int lvl = hi >> 1;
                state.HasBattery = true;
                state.Charging = (hi & 1) != 0;
                state.Battery = lvl switch { >= 4 => 100, 3 => 75, 2 => 40, 1 => 15, _ => 5 };
            }
            // Gyroscope Switch Pro / Joy-Con : 3 trames IMU (octets 13, 25, 37 ; gyro XYZ à +6, +8, +10 ; ~14,28 LSB/(°/s))
            if (r.Length >= 49)
            {
                int sumY = 0, sumZ = 0;
                for (int f = 0; f < 3; f++)
                {
                    int off = 13 + f * 12 + 6;
                    sumY += (short)(r[off + 2] | (r[off + 3] << 8));
                    sumZ += (short)(r[off + 4] | (r[off + 5] << 8));
                }
                if (sumY != 0 || sumZ != 0)
                {
                    state.HasGyro = true;
                    state.GyroPitch = -(sumY / 3.0f) / 14.28f;
                    state.GyroYaw = -(sumZ / 3.0f) / 14.28f;
                }
            }
            return true;
        }
        if (r[0] == 0x3F && r.Length >= 4)
        {
            byte b0 = r[1], b1 = r[2];
            if (kind == PadKind.Nintendo)
            {
                if ((b0 & 0x01) != 0) state.Buttons |= A;
                if ((b0 & 0x02) != 0) state.Buttons |= B;
                if ((b0 & 0x04) != 0) state.Buttons |= X;
                if ((b0 & 0x08) != 0) state.Buttons |= Y;
                if ((b0 & 0x10) != 0) state.Buttons |= LB;
                if ((b0 & 0x20) != 0) state.Buttons |= RB;
                if ((b0 & 0x40) != 0) state.LT = 255;
                if ((b0 & 0x80) != 0) state.RT = 255;
                state.Buttons |= Hat(r[3]);
                if (r.Length >= 12)
                {
                    // Sticks sur 16 bits, centre vers 32768, bas positif
                    state.LX = S16(r[4] | (r[5] << 8), false); state.LY = S16(r[6] | (r[7] << 8), true);
                    state.RX = S16(r[8] | (r[9] << 8), false); state.RY = S16(r[10] | (r[11] << 8), true);
                }
                SharedButtons(ref state, b1, rightStick: 0x08, leftStick: 0x04);
            }
            else
            {
                // Joy-Con seul, tenu en long : seuls −, + et Home comptent (même octet pour les deux)
                SharedButtons(ref state, b1, rightStick: 0, leftStick: 0);
            }
            return true;
        }
        return false;
    }

    // Sans le calibrage d'usine (il faudrait l'écrire à la manette), le centre varie d'une manette à
    // l'autre (2253/1833 mesurés au repos sur une Pro Controller) : zone morte large, puis pleine course.
    private static short S12(int v) => Dead((v - 2048) / 1500.0);
    private static short S16(int v, bool invert) => Dead((v - 32768) / 32768.0 * (invert ? -1 : 1));
    private static short Dead(double d)
    {
        const double dz = 0.22;
        double a = Math.Abs(d);
        if (a < dz) return 0;
        return (short)Math.Round(Math.Sign(d) * Math.Min(1, (a - dz) / (1 - dz)) * 32767);
    }

    private static void SharedButtons(ref HidGamepads.XState state, byte shared, byte rightStick, byte leftStick)
    {
        if ((shared & 0x01) != 0) state.Buttons |= BACK;   // −
        if ((shared & 0x02) != 0) state.Buttons |= START;  // +
        if ((shared & 0x10) != 0) state.Buttons |= GUIDE;  // Home
        if ((shared & 0x20) != 0) state.Extra |= EXTRA_CAPTURE; // Capture (carré)
        if (rightStick != 0 && (shared & rightStick) != 0) state.Buttons |= RS;
        if (leftStick != 0 && (shared & leftStick) != 0) state.Buttons |= LS;
    }
}
