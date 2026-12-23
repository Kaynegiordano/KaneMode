using System.Collections.Concurrent;
using System.IO;
using System.Text;

namespace KaneMode;

/// <summary>
/// Journal asynchrone non bloquant dans %LOCALAPPDATA%\KaneMode\logs\kanemode.log.
/// Les écritures disque sont regroupées sur un fil de basse priorité pour ne jamais freiner
/// le fil d'interface WPF ni les fils temps réel des manettes.
/// </summary>
public static class Log
{
    private static readonly ConcurrentQueue<string> Queue = new();
    private static readonly AutoResetEvent Signal = new(false);
    private static readonly object FileGate = new();
    private static volatile bool _dirReady;
    private static int _started;

    public static string FilePath => Path.Combine(Paths.Logs, "kanemode.log");

    static Log()
    {
        AppDomain.CurrentDomain.ProcessExit += (_, _) => FlushPending();
    }

    public static void Write(string message)
    {
        Queue.Enqueue($"[{DateTime.Now:yyyy-MM-dd HH:mm:ss}] {message}{Environment.NewLine}");
        EnsureWriter();
        Signal.Set();
    }

    /// <summary>Force l'écriture immédiate des entrées en attente (ex. échec de démarrage ou erreur fatale).</summary>
    public static void Flush() => FlushPending();

    private static void EnsureWriter()
    {
        if (Interlocked.CompareExchange(ref _started, 1, 0) != 0) return;
        var t = new Thread(WriterLoop)
        {
            IsBackground = true,
            Name = "Journal KaneMode",
            Priority = ThreadPriority.BelowNormal,
        };
        t.Start();
    }

    private static void WriterLoop()
    {
        while (true)
        {
            Signal.WaitOne(1000);
            FlushPending();
        }
    }

    private static void FlushPending()
    {
        if (Queue.IsEmpty) return;
        var sb = new StringBuilder(256);
        while (Queue.TryDequeue(out string? line))
        {
            sb.Append(line);
            if (sb.Length >= 32768) break;
        }
        if (sb.Length == 0) return;
        try
        {
            lock (FileGate)
            {
                if (!_dirReady)
                {
                    Directory.CreateDirectory(Paths.Logs);
                    _dirReady = true;
                }
                string path = FilePath;
                var info = new FileInfo(path);
                if (info.Exists && info.Length > 2_000_000) info.MoveTo(path + ".old", overwrite: true);
                File.AppendAllText(path, sb.ToString());
            }
        }
        catch (IOException) { /* le journal ne doit jamais bloquer l'app */ }
        catch (UnauthorizedAccessException) { }
    }
}
