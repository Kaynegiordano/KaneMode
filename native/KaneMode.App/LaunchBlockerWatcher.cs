namespace KaneMode;

/// <summary>
/// Détection des fenêtres qui bloquent le démarrage d'un jeu (inspiré d'un « Smart Launch Watcher ») :
/// contrats de licence (EULA), conflits de sauvegarde cloud, fenêtres de connexion des boutiques,
/// installation de redistribuables (DirectX, Visual C++, .NET, PhysX, OpenAL) ou d'anti-triche
/// (EasyAntiCheat, BattlEye), boîtes d'erreur Windows (#32770) et invites administrateur (UAC).
/// Logique pure sans appel Win32 pour être vérifiée par les bancs d'essai unitaires.
/// </summary>
public static class LaunchBlockerWatcher
{
    public readonly record struct Match(string Kind, string Label, bool NeedsMouse);

    private static readonly HashSet<string> RedistProcesses = new(StringComparer.OrdinalIgnoreCase)
    {
        "DXSETUP", "vcredist_x64", "vcredist_x86", "vc_redist.x64", "vc_redist.x86",
        "dotNetFx", "NetFrameworkSetup", "PhysX", "PhysXInstaller", "oalinst",
    };

    private static readonly HashSet<string> AntiCheatInstallerProcesses = new(StringComparer.OrdinalIgnoreCase)
    {
        "EAAntiCheat.Installer", "EasyAntiCheat_Setup", "EasyAntiCheat_EOS_Setup",
        "BEInstall", "BattlEye_Install",
    };

    private static readonly HashSet<string> LauncherProcesses = new(StringComparer.OrdinalIgnoreCase)
    {
        "steam", "steamwebhelper", "EpicGamesLauncher", "EpicWebHelper",
        "GalaxyClient", "upc", "UplayWebCore", "UbisoftConnect",
        "EADesktop", "Origin", "Battle.net", "Launcher", "RockstarService", "SocialClubHelper",
    };

    private static readonly string[] RedistTitles =
    {
        "Microsoft DirectX", "DirectX End User Runtime",
        "Visual C++", "Redistributable",
        "Microsoft .NET Framework", ".NET Framework Setup",
        "NVIDIA PhysX", "PhysX System Software", "OpenAL Installer",
    };

    private static readonly string[] AntiCheatTitles =
    {
        "EasyAntiCheat", "Easy Anti-Cheat", "Anti-cheat system setup",
        "BattlEye", "Anti-cheat installation",
    };

    private static readonly string[] CloudTitles =
    {
        "Cloud Sync Conflict", "Conflit de synchronisation",
        "Choose which files to keep", "Choisissez les fichiers",
        "Cloud Save Conflict",
    };

    private static readonly string[] AuthTitles =
    {
        "Steam - Sign In", "Steam Login", "Steam Guard",
        "Sign In Required", "Connexion requise", "Se connecter",
        "Rockstar Games Social Club", "Ubisoft Connect",
    };

    private static readonly string[] EulaTitles =
    {
        "End User License Agreement", "EULA", "License Agreement", "Contrat de licence",
        "Terms of Service", "Conditions d'utilisation", "Conditions d’utilisation", "Conditions générales",
        "Privacy Policy", "Politique de confidentialité",
        "Age Verification", "Verify Your Age", "Age Gate", "Vérification de l'âge",
    };

    private static readonly string[] ErrorTitles =
    {
        "Error", "Application Error", "Runtime Error", "Fatal Error", "Exception", "Erreur",
    };

    private static readonly string[] PassiveLauncherSplashTitles =
    {
        "Preparing to launch", "Préparation au lancement", "Launching ", "Lancement de ",
        "Synchronizing", "Synchronisation", "Connecting to ", "Connexion à ",
        "Starting ", "Démarrage de ",
    };

    /// <summary>
    /// Analyse une nouvelle fenêtre apparue pendant les 90 premières secondes d'un lancement.
    /// Renvoie null s'il s'agit du jeu lui-même ou d'une fenêtre ordinaire à ignorer.
    /// </summary>
    public static Match? Classify(string processName, string windowClass, string windowTitle, bool isLarge, int width, int height)
    {
        if (width < 140 || height < 70) return null;
        string proc = processName?.Trim() ?? "";
        string cls = windowClass?.Trim() ?? "";
        string title = windowTitle?.Trim() ?? "";
        bool isDialogClass = cls == "#32770";

        // 1. Installateurs de redistribuables (DirectX, VC++, .NET, PhysX, OpenAL)
        if (RedistProcesses.Contains(proc) || (ContainsAny(title, RedistTitles) && (!isLarge || isDialogClass)))
            return new("redist", "Installation d’un composant requis", NeedsMouse: true);

        // 2. Installateurs d'anti-triche (EasyAntiCheat, BattlEye) — pas l'écran splash passif sans boutons
        if (AntiCheatInstallerProcesses.Contains(proc) || (isDialogClass && ContainsAny(title, AntiCheatTitles)))
            return new("anticheat", "Configuration de l’anti-triche", NeedsMouse: true);

        // 3. Conflits de sauvegarde cloud (Steam, Epic, Ubisoft…)
        if (ContainsAny(title, CloudTitles))
            return new("cloud", "Conflit de sauvegarde cloud", NeedsMouse: true);

        // 4. Contrats de licence (EULA), politique de confidentialité, vérification d'âge
        if (!isLarge && ContainsAny(title, EulaTitles))
            return new("eula", "Conditions d’utilisation à accepter", NeedsMouse: true);
        if (isDialogClass && ContainsAny(title, EulaTitles))
            return new("eula", "Conditions d’utilisation à accepter", NeedsMouse: true);

        // 5. Authentification / connexion requise sur une boutique
        if (!isLarge && ContainsAny(title, AuthTitles))
            return new("auth", "Connexion au compte requise", NeedsMouse: true);

        // 6. Boîte de dialogue d'erreur Windows (#32770)
        if (isDialogClass && (ContainsAnyExactOrWord(title, ErrorTitles) || proc.Contains("crash", StringComparison.OrdinalIgnoreCase)))
            return new("error", "Message d’erreur au lancement", NeedsMouse: true);

        // 7. Petite fenêtre modale ou popup d'une boutique (options de lancement Steam, mise à jour requise…),
        // hors fenêtres transitoires passives (« Préparation au lancement… », « Synchronisation… »).
        if (!isLarge && LauncherProcesses.Contains(proc) && title.Length > 0
            && !title.Equals("Steam", StringComparison.OrdinalIgnoreCase)
            && !title.Equals("Epic Games Launcher", StringComparison.OrdinalIgnoreCase)
            && !ContainsAny(title, PassiveLauncherSplashTitles))
            return new("launcher", "Action requise dans la boutique", NeedsMouse: true);

        if (!isLarge && isDialogClass && LauncherProcesses.Contains(proc))
            return new("launcher", "Action requise dans la boutique", NeedsMouse: true);

        return null;
    }

    private static bool ContainsAny(string text, string[] needles)
    {
        if (string.IsNullOrEmpty(text)) return false;
        foreach (string n in needles)
            if (text.Contains(n, StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    private static bool ContainsAnyExactOrWord(string text, string[] needles)
    {
        if (string.IsNullOrEmpty(text)) return false;
        foreach (string n in needles)
        {
            if (text.Equals(n, StringComparison.OrdinalIgnoreCase)) return true;
            if (text.Contains(n, StringComparison.OrdinalIgnoreCase)) return true;
        }
        return false;
    }
}
