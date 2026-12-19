using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace KaneMode;

/// <summary>
/// Réglage du pilote HidHide (github.com/nefarius/HidHide, licence MIT) : masque des manettes aux jeux.
/// Le pilote filtre les classes HIDClass, XnaComposite et XboxComposite : manettes HID (PlayStation,
/// Nintendo) et manettes XInput. Son périphérique de réglage (\\.\HidHide) est ouvert à tous les
/// comptes : aucun droit administrateur n'est demandé ici, seulement pour installer le pilote.
/// Commandes (Shared/HidHideIoctlContract.h) : listes de chaînes terminées par deux zéros (UTF-16).
///   liste noire : chemins d'instance des périphériques masqués ;
///   liste blanche : programmes qui voient quand même tout (« \Device\HarddiskVolumeN\…\KaneMode.exe ») ;
///   actif : masquage en marche ou non.
/// KaneMode retient ce qu'il a ajouté (fichier hidhide-kanemode.json) pour le retirer en partant, ou au
/// démarrage suivant s'il s'est arrêté brutalement : les manettes de l'utilisateur ne restent jamais masquées.
/// </summary>
internal sealed class HidHideControl
{
    private const uint DeviceType = 32769, FILE_READ_DATA = 1, METHOD_BUFFERED = 0;
    private static uint Ctl(uint function) => (DeviceType << 16) | (FILE_READ_DATA << 14) | (function << 2) | METHOD_BUFFERED;
    private static readonly uint GET_WHITELIST = Ctl(2048), SET_WHITELIST = Ctl(2049), GET_BLACKLIST = Ctl(2050),
        SET_BLACKLIST = Ctl(2051), GET_ACTIVE = Ctl(2052), SET_ACTIVE = Ctl(2053);

    private readonly string _stateFile = Path.Combine(Paths.Data, "hidhide-kanemode.json");
    private sealed class Saved
    {
        public List<string> Hidden { get; set; } = new();
        public List<string> Allowed { get; set; } = new();
        public bool? ActiveBefore { get; set; }
    }
    private Saved _saved = new();
    private HashSet<string> _applied = new(StringComparer.OrdinalIgnoreCase);
    private bool _appliedActive;

    /// <summary>Pilote installé (son périphérique de réglage répond).</summary>
    public static bool Installed()
    {
        using var h = Open();
        return !h.IsInvalid;
    }

    public HidHideControl()
    {
        try
        {
            if (File.Exists(_stateFile)) _saved = System.Text.Json.JsonSerializer.Deserialize<Saved>(File.ReadAllText(_stateFile)) ?? new();
        }
        catch { _saved = new(); }
    }

    /// <summary>
    /// Masque exactement ces périphériques (chemins d'instance) aux jeux, KaneMode excepté ; liste vide :
    /// plus rien de masqué par KaneMode. Les réglages faits par l'utilisateur dans HidHide sont gardés.
    /// Rend faux si le pilote est absent ou a refusé.
    /// </summary>
    public bool Apply(IReadOnlyCollection<string> hide, bool force = false)
    {
        var want = new HashSet<string>(hide, StringComparer.OrdinalIgnoreCase);
        bool active = want.Count > 0;
        if (!force && want.SetEquals(_applied) && active == _appliedActive) return true;
        using var h = Open();
        if (h.IsInvalid) return false;
        try
        {
            // Liste noire : la sienne sans nos anciens ajouts, puis les nôtres.
            // Sécurité supplémentaire pour les consoles ROG Ally : si une extinction brutale a laissé la manette
            // intégrée (0B05:1ABE/1B4C/1B6E) dans la liste noire noyau de HidHide alors que hidhide-kanemode.json
            // n'était pas à jour, on la retire toujours dès qu'elle ne figure pas dans `want`.
            var black = new HashSet<string>(GetList(h, GET_BLACKLIST), StringComparer.OrdinalIgnoreCase);
            black.ExceptWith(_saved.Hidden);
            if (!want.Any(IsBuiltinInstance)) black.RemoveWhere(IsBuiltinInstance);
            var mine = want.Where(d => !black.Contains(d)).ToList();
            black.UnionWith(want);
            // Liste blanche : KaneMode ET son moteur WebView2 (msedgewebview2.exe, qui détient le focus
            // d'entrée en mode Xbox Full Screen Experience) lisent toujours les vraies manettes.
            var white = new HashSet<string>(GetList(h, GET_WHITELIST), StringComparer.OrdinalIgnoreCase);
            white.ExceptWith(_saved.Allowed);
            white.RemoveWhere(p => p.Contains(@"\WindowsApps\KaneMode_", StringComparison.OrdinalIgnoreCase));
            var allowed = new List<string>();
            if (active)
            {
                foreach (string exe in WhitelistExecutables())
                    if (FullImageName(exe) is string devPath && white.Add(devPath)) allowed.Add(devPath);
            }
            bool before = GetActive(h);
            // Journalisation sur disque AVANT l'application noyau : même une coupure de courant en plein jeu
            // permet à Restore() de tout retirer au démarrage suivant.
            if (active)
            {
                _saved.ActiveBefore ??= before;
                _saved.Hidden = mine;
                _saved.Allowed = allowed;
                Save();
            }
            SetList(h, SET_BLACKLIST, black);
            SetList(h, SET_WHITELIST, white);
            // Masquage en marche ; l'état d'avant revient quand KaneMode ne masque plus rien (et toujours coupé si la liste noire est vide)
            if (active) { if (!before) SetActive(h, true); }
            else
            {
                bool targetActive = black.Count > 0 && (_saved.ActiveBefore == true);
                if (before != targetActive) SetActive(h, targetActive);
                _saved.ActiveBefore = null;
                _saved.Hidden = mine;
                _saved.Allowed = allowed;
                Save();
            }
            _applied = want;
            _appliedActive = active;
            return true;
        }
        catch (Exception ex) { Log.Write("HidHide : réglage refusé (" + ex.Message + ")"); return false; }
    }

    /// <summary>Retire ce que KaneMode avait masqué (fermeture, ou arrêt brutal / mise à jour MSIX la fois précédente).</summary>
    public void Restore()
    {
        if (!Installed()) return;
        if (Apply(Array.Empty<string>(), force: true)) Log.Write("HidHide : manettes de nouveau visibles par tous les programmes");
    }

    /// <summary>Secours d'urgence en cas de plantage ou d'arrêt forcé du processus : ne laisse jamais HidHide bloquer les manettes.</summary>
    public static void EmergencyRestore()
    {
        try { if (Installed()) new HidHideControl().Apply(Array.Empty<string>(), force: true); }
        catch { }
    }

    private void Save()
    {
        try { File.WriteAllText(_stateFile, System.Text.Json.JsonSerializer.Serialize(_saved)); }
        catch (Exception ex) { Log.Write("HidHide : état non enregistré (" + ex.Message + ")"); }
    }

    private static SafeFileHandle Open() =>
        CreateFile(@"\\.\HidHide", 0x80000000 /* GENERIC_READ */, 7 /* lecture, écriture, suppression partagées */, IntPtr.Zero, 3 /* OPEN_EXISTING */, 0, IntPtr.Zero);

    private static List<string> GetList(SafeFileHandle h, uint code)
    {
        DeviceIoControl(h, code, IntPtr.Zero, 0, IntPtr.Zero, 0, out uint needed, IntPtr.Zero);
        if (needed == 0) return new();
        IntPtr buf = Marshal.AllocHGlobal((int)needed);
        try
        {
            if (!DeviceIoControl(h, code, IntPtr.Zero, 0, buf, needed, out uint got, IntPtr.Zero)) throw new IOException("lecture " + Marshal.GetLastWin32Error());
            return SplitMulti(Marshal.PtrToStringUni(buf, (int)got / 2));
        }
        finally { Marshal.FreeHGlobal(buf); }
    }

    private static void SetList(SafeFileHandle h, uint code, IEnumerable<string> items)
    {
        byte[] data = Encoding.Unicode.GetBytes(JoinMulti(items));
        IntPtr buf = Marshal.AllocHGlobal(data.Length);
        try
        {
            Marshal.Copy(data, 0, buf, data.Length);
            if (!DeviceIoControl(h, code, buf, (uint)data.Length, IntPtr.Zero, 0, out _, IntPtr.Zero)) throw new IOException("écriture " + Marshal.GetLastWin32Error());
        }
        finally { Marshal.FreeHGlobal(buf); }
    }

    private static bool GetActive(SafeFileHandle h)
    {
        IntPtr buf = Marshal.AllocHGlobal(1);
        try { return DeviceIoControl(h, GET_ACTIVE, IntPtr.Zero, 0, buf, 1, out _, IntPtr.Zero) && Marshal.ReadByte(buf) != 0; }
        finally { Marshal.FreeHGlobal(buf); }
    }

    private static void SetActive(SafeFileHandle h, bool on)
    {
        IntPtr buf = Marshal.AllocHGlobal(1);
        try
        {
            Marshal.WriteByte(buf, (byte)(on ? 1 : 0));
            if (!DeviceIoControl(h, SET_ACTIVE, buf, 1, IntPtr.Zero, 0, out _, IntPtr.Zero)) throw new IOException("activation " + Marshal.GetLastWin32Error());
        }
        finally { Marshal.FreeHGlobal(buf); }
    }

    /// <summary>Chemin d'instance d'une manette intégrée ROG Ally / Ally X / Xbox Ally.</summary>
    internal static bool IsBuiltinInstance(string instance) =>
        instance.Contains("VID_0B05&PID_1ABE", StringComparison.OrdinalIgnoreCase) ||
        instance.Contains("VID_0B05&PID_1B4C", StringComparison.OrdinalIgnoreCase) ||
        instance.Contains("VID_0B05&PID_1B6E", StringComparison.OrdinalIgnoreCase);

    /// <summary>« a\0b\0\0 » → [a, b].</summary>
    internal static List<string> SplitMulti(string s) => s.Split('\0', StringSplitOptions.RemoveEmptyEntries).ToList();
    /// <summary>[a, b] → « a\0b\0\0 » (liste vide : « \0 »).</summary>
    internal static string JoinMulti(IEnumerable<string> items)
    {
        var sb = new StringBuilder();
        foreach (var i in items) if (!string.IsNullOrEmpty(i)) sb.Append(i).Append('\0');
        return sb.Append('\0').ToString();
    }

    /// <summary>Chemin supplémentaire à autoriser dans HidHide (ex. msedgewebview2.exe actif de WebView2).</summary>
    public static string? ExtraAllowedExecutable { get; set; }

    private static IEnumerable<string> WhitelistExecutables()
    {
        var paths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (!string.IsNullOrEmpty(Environment.ProcessPath)) paths.Add(Environment.ProcessPath);
        if (!string.IsNullOrEmpty(ExtraAllowedExecutable) && File.Exists(ExtraAllowedExecutable)) paths.Add(ExtraAllowedExecutable);
        // L'Explorateur Windows héberge le Multitâche (Vue des tâches / XamlExplorerHostIslandWindow) et
        // ne lance jamais de jeu dans son propre processus : il doit toujours voir la manette intégrée.
        try
        {
            string explorer = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe");
            if (File.Exists(explorer)) paths.Add(explorer);
        }
        catch { }
        // En mode Xbox Full Screen Experience, Windows ne livre la manette qu'au processus qui a le focus
        // clavier/entrée (msedgewebview2.exe hébergé dans KaneMode) : il doit figurer en liste blanche.
        try
        {
            foreach (string baseDir in new[] { Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles) })
            {
                if (string.IsNullOrEmpty(baseDir)) continue;
                string root = Path.Combine(baseDir, "Microsoft", "EdgeWebView", "Application");
                if (!Directory.Exists(root)) continue;
                foreach (string dir in Directory.GetDirectories(root))
                {
                    string cand = Path.Combine(dir, "msedgewebview2.exe");
                    if (File.Exists(cand)) paths.Add(cand);
                }
            }
        }
        catch { }
        return paths;
    }

    /// <summary>« C:\…\KaneMode.exe » → « \Device\HarddiskVolume3\…\KaneMode.exe » (forme attendue par HidHide).</summary>
    internal static string? FullImageName(string? path)
    {
        if (string.IsNullOrEmpty(path) || path.Length < 3 || path[1] != ':') return null;
        var target = new StringBuilder(1024);
        if (QueryDosDevice(path[..2], target, target.Capacity) == 0) return null;
        return target.ToString() + path[2..];
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DeviceIoControl(SafeFileHandle device, uint code, IntPtr inBuffer, uint inSize, IntPtr outBuffer, uint outSize, out uint returned, IntPtr overlapped);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern uint QueryDosDevice(string device, StringBuilder target, int max);
}

/// <summary>Arbre des périphériques (cfgmgr32) : chemin d'instance, parent, classe, service.</summary>
internal static class DeviceTree
{
    /// <summary>
    /// Chemin d'interface HID (« \\?\hid#vid_054c&amp;pid_0ce6&amp;mi_03#7&amp;…#{guid} ») → périphérique
    /// (« HID\VID_054C&amp;PID_0CE6&amp;MI_03\7&amp;… »), tel que Windows l'écrit.
    /// </summary>
    public static string? InstanceFromInterface(string path)
    {
        if (!path.StartsWith(@"\\?\")) return null;
        int b = path.LastIndexOf('#');
        if (b <= 4 || path.IndexOf('#') == b) return null;
        string guess = path[4..b].Replace('#', '\\');
        return CM_Locate_DevNodeW(out uint dev, guess, 0) == 0 ? Id(dev) : guess.ToUpperInvariant();
    }

    public static uint? Node(string instance) => CM_Locate_DevNodeW(out uint dev, instance, 0) == 0 ? dev : null;
    public static uint? Parent(uint dev) => CM_Get_Parent(out uint p, dev, 0) == 0 ? p : null;

    public static string? Id(uint dev)
    {
        var sb = new StringBuilder(512);
        return CM_Get_Device_IDW(dev, sb, sb.Capacity, 0) == 0 ? sb.ToString() : null;
    }

    private static string? Property(uint dev, uint prop)
    {
        uint size = 1024;
        var buf = new byte[size];
        if (CM_Get_DevNode_Registry_PropertyW(dev, prop, out _, buf, ref size, 0) != 0) return null;
        return Encoding.Unicode.GetString(buf, 0, (int)size).TrimEnd('\0');
    }
    public static string? Class(uint dev) => Property(dev, 0x08 /* CM_DRP_CLASS */);
    public static string? Service(uint dev) => Property(dev, 0x05 /* CM_DRP_SERVICE */);

    /// <summary>Manette virtuelle de ViGEmBus (la nôtre, ou celle de Sunshine, DS4Windows…) : un ancêtre est le bus ViGEm.</summary>
    public static bool IsVirtual(string instance)
    {
        uint? dev = Node(instance);
        for (int i = 0; i < 5 && dev is uint d; i++)
        {
            if (string.Equals(Service(d), "ViGEmBus", StringComparison.OrdinalIgnoreCase)) return true;
            dev = Parent(d);
        }
        return false;
    }

    [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode)] private static extern int CM_Locate_DevNodeW(out uint dev, string id, int flags);
    [DllImport("cfgmgr32.dll")] private static extern int CM_Get_Parent(out uint parent, uint dev, int flags);
    [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode)] private static extern int CM_Get_Device_IDW(uint dev, StringBuilder buffer, int length, int flags);
    [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode)] private static extern int CM_Get_DevNode_Registry_PropertyW(uint dev, uint property, out uint type, byte[] buffer, ref uint length, int flags);
}
