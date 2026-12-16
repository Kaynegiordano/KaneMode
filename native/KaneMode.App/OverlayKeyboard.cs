using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;

namespace KaneMode;

/// <summary>
/// Clavier virtuel système de KaneMode, affichable par-dessus n'importe quel jeu, lanceur ou bureau
/// (Select + Y, bouton dédié de la console, accès rapide ou widget Game Bar) sans jamais voler le focus
/// clavier de la fenêtre cible (WS_EX_NOACTIVATE). Pilotable intégralement à la manette, à la souris ou
/// au tactile ; envoie les caractères en Unicode (SendInput KEYEVENTF_UNICODE) quel que soit l'agencement
/// clavier de Windows.
/// </summary>
public sealed class OverlayKeyboard : IDisposable
{
    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
    private static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int index);
    [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")]
    private static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int index, IntPtr value);
    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);

    private const ushort UP = 0x1, DOWN = 0x2, LEFT = 0x4, RIGHT = 0x8, START = 0x10, BACK = 0x20,
        LB = 0x100, RB = 0x200, A = 0x1000, B = 0x2000, X = 0x4000, Y = 0x8000;

    private static readonly string[][] RowsLower =
    {
        new[] { "1", "2", "3", "4", "5", "6", "7", "8", "9", "0", "@", "⌫" },
        new[] { "a", "z", "e", "r", "t", "y", "u", "i", "o", "p", "-", "_" },
        new[] { "q", "s", "d", "f", "g", "h", "j", "k", "l", "m", ".", "/" },
        new[] { "Maj", "w", "x", "c", "v", "b", "n", "'", "?", "!", ".com", "Entrée" },
        new[] { "&é#", "Tab", "←", "→", "Espace", "Copier", "Haut/Bas", "Fermer" },
    };

    private static readonly string[][] RowsSymbols =
    {
        new[] { "é", "è", "ê", "à", "ù", "ç", "ô", "î", "û", "ë", "ï", "⌫" },
        new[] { "!", "@", "#", "$", "%", "^", "&", "*", "(", ")", "+", "=" },
        new[] { "[", "]", "{", "}", ";", ":", "\"", "'", "<", ">", "\\", "|" },
        new[] { "Maj", "~", "`", "/", "?", ",", ".", "-", "_", ".fr", ".net", "Entrée" },
        new[] { "ABC", "Tab", "←", "→", "Espace", "Copier", "Haut/Bas", "Fermer" },
    };

    private static readonly Brush PanelBg = Frozen(Color.FromArgb(0xF0, 0x0E, 0x14, 0x1B));
    private static readonly Brush PanelBorder = Frozen(Color.FromArgb(0x55, 0x8F, 0xD3, 0xFF));
    private static readonly Brush KeyBg = Frozen(Color.FromArgb(0xFF, 0x1B, 0x24, 0x30));
    private static readonly Brush KeySpecialBg = Frozen(Color.FromArgb(0xFF, 0x24, 0x31, 0x42));
    private static readonly Brush KeyFocusBg = Frozen(Color.FromRgb(0x1A, 0x9F, 0xFF));
    private static readonly Brush TextPrimary = Frozen(Colors.White);
    private static readonly Brush TextMuted = Frozen(Color.FromRgb(0x9F, 0xB2, 0xC7));
    private static readonly Brush WarnBrush = Frozen(Color.FromRgb(0xFF, 0xB8, 0x5C));
    private static Brush Frozen(Color c) { var b = new SolidColorBrush(c); b.Freeze(); return b; }

    private Window? _window;
    private IntPtr _hwnd;
    private StackPanel? _gridHost;
    private TextBlock? _previewText;
    private TextBlock? _statusText;
    private readonly List<List<Border>> _cells = new();
    private readonly StringBuilder _typed = new();
    private volatile bool _open;
    private bool _shift, _symbols, _dockedTop;
    private int _row = 1, _col = 0;

    // État du filtrage manette (lu depuis le fil XInputPads, exécuté sur le Dispatcher WPF)
    private ushort _prevButtons;
    private int _prevDir;
    private long _dirNextAt;
    private bool _swallowUntilRelease;

    public bool IsOpen => _open;
    public event Action<bool>? VisibilityChanged;

    public void Toggle()
    {
        if (_open) Hide();
        else Show();
    }

    public void Show()
    {
        Ensure();
        _typed.Clear();
        _shift = false;
        _symbols = false;
        _row = 1;
        _col = 0;
        _swallowUntilRelease = true;
        _prevButtons = 0;
        _prevDir = 0;
        RebuildKeys();
        PositionWindow();

        IntPtr front = Native.GetForegroundWindow();
        _window!.Show();
        MakeNoActivate();
        if (Native.GetForegroundWindow() == _hwnd && front != IntPtr.Zero) Native.Activate(front);
        const uint NOMOVE = 0x2, NOSIZE = 0x1, NOACTIVATE = 0x10;
        if (_hwnd != IntPtr.Zero) SetWindowPos(_hwnd, new IntPtr(-1), 0, 0, 0, 0, NOMOVE | NOSIZE | NOACTIVATE);
        _open = true;
        UpdatePreview();
        VisibilityChanged?.Invoke(true);
        Log.Write("Clavier virtuel système ouvert");
    }

    public void Hide()
    {
        if (!_open) return;
        _open = false;
        _window?.Hide();
        VisibilityChanged?.Invoke(false);
        Log.Write("Clavier virtuel système fermé");
    }

    /// <summary>
    /// Appelé par le fil des manettes. Tant que le clavier est ouvert, il intercepte les entrées manette
    /// (renvoie vrai) pour ne pas piloter le jeu ou l'interface située derrière.
    /// </summary>
    public bool HandlePad(ushort buttons, short lx, short ly)
    {
        if (!_open) return false;

        int dir = 0;
        if ((buttons & UP) != 0) dir = 1;
        else if ((buttons & DOWN) != 0) dir = 2;
        else if ((buttons & LEFT) != 0) dir = 3;
        else if ((buttons & RIGHT) != 0) dir = 4;
        else if (Math.Abs((int)lx) > 18000 || Math.Abs((int)ly) > 18000)
        {
            if (Math.Abs((int)lx) > Math.Abs((int)ly)) dir = lx < 0 ? 3 : 4;
            else dir = ly > 0 ? 1 : 2;
        }

        ushort actionMask = (ushort)(buttons & (A | B | X | Y | LB | RB | START));
        if (_swallowUntilRelease)
        {
            if (actionMask == 0 && dir == 0 && (buttons & BACK) == 0) _swallowUntilRelease = false;
            _prevButtons = actionMask;
            _prevDir = dir;
            return true;
        }

        long now = Environment.TickCount64;
        int fireDir = 0;
        if (dir != 0)
        {
            if (dir != _prevDir)
            {
                fireDir = dir;
                _dirNextAt = now + 280;
            }
            else if (now >= _dirNextAt)
            {
                fireDir = dir;
                _dirNextAt = now + 95;
            }
        }
        _prevDir = dir;

        ushort pressed = (ushort)(actionMask & ~_prevButtons);
        _prevButtons = actionMask;

        if (fireDir != 0 || pressed != 0)
        {
            Application.Current?.Dispatcher.BeginInvoke(() =>
            {
                if (!_open) return;
                if (fireDir != 0) MoveSelection(fireDir);
                if ((pressed & B) != 0) { Hide(); return; }
                if ((pressed & X) != 0) ExecuteKey("⌫");
                if ((pressed & Y) != 0) ExecuteKey("Espace");
                if ((pressed & LB) != 0) ExecuteKey("Maj");
                if ((pressed & RB) != 0) ExecuteKey(_symbols ? "ABC" : "&é#");
                if ((pressed & START) != 0) { ExecuteKey("Entrée"); Hide(); return; }
                if ((pressed & A) != 0) PressCurrentKey();
            });
        }
        return true;
    }

    private string[][] ActiveRows => _symbols ? RowsSymbols : RowsLower;

    private void MoveSelection(int dir)
    {
        var rows = ActiveRows;
        if (rows.Length == 0) return;
        if (dir is 1 or 2)
        {
            int nextRow = (_row + (dir == 2 ? 1 : rows.Length - 1)) % rows.Length;
            double ratio = rows[_row].Length <= 1 ? 0 : (double)_col / (rows[_row].Length - 1);
            _row = nextRow;
            _col = Math.Clamp((int)Math.Round(ratio * (rows[_row].Length - 1)), 0, rows[_row].Length - 1);
        }
        else if (dir is 3 or 4)
        {
            int len = rows[_row].Length;
            _col = (_col + (dir == 4 ? 1 : len - 1)) % len;
        }
        PaintSelection();
    }

    private void PressCurrentKey()
    {
        var rows = ActiveRows;
        if (_row < 0 || _row >= rows.Length) return;
        var row = rows[_row];
        if (_col < 0 || _col >= row.Length) return;
        ExecuteKey(row[_col]);
    }

    private void ExecuteKey(string key)
    {
        switch (key)
        {
            case "Fermer":
                Hide();
                return;
            case "Haut/Bas":
                _dockedTop = !_dockedTop;
                PositionWindow();
                return;
            case "Maj":
                _shift = !_shift;
                RebuildKeys();
                return;
            case "&é#":
                _symbols = true;
                _col = Math.Min(_col, ActiveRows[_row].Length - 1);
                RebuildKeys();
                return;
            case "ABC":
                _symbols = false;
                _col = Math.Min(_col, ActiveRows[_row].Length - 1);
                RebuildKeys();
                return;
            case "⌫":
                if (_typed.Length > 0) _typed.Length--;
                Native.SendKeys(0x08 /* VK_BACK */);
                break;
            case "Espace":
                _typed.Append(' ');
                Native.SendUnicodeText(" ");
                break;
            case "Tab":
                Native.SendKeys(0x09 /* VK_TAB */);
                break;
            case "←":
                Native.SendKeys(0x25 /* VK_LEFT */);
                break;
            case "→":
                Native.SendKeys(0x27 /* VK_RIGHT */);
                break;
            case "Entrée":
                Native.SendKeys(0x0D /* VK_RETURN */);
                break;
            case "Copier":
                if (_typed.Length > 0)
                {
                    try { Clipboard.SetText(_typed.ToString()); } catch { }
                    if (_statusText != null) _statusText.Text = "Texte copié dans le presse-papiers (Ctrl+V)";
                }
                else if (Native.IsForegroundElevated())
                {
                    try { Process.Start(new ProcessStartInfo("osk.exe") { UseShellExecute = true }); Hide(); return; } catch { }
                }
                return;
            default:
                string outText = _shift && key.Length == 1 ? key.ToUpperInvariant() : key;
                _typed.Append(outText);
                Native.SendUnicodeText(outText);
                if (_shift && !_symbols && key.Length == 1 && char.IsLetter(key[0]))
                {
                    _shift = false;
                    RebuildKeys();
                }
                break;
        }
        UpdatePreview();
    }

    private void UpdatePreview()
    {
        if (_previewText != null)
            _previewText.Text = _typed.Length > 0 ? _typed.ToString() : "Saisissez du texte dans la fenêtre active…";
        if (_statusText != null)
        {
            bool elevated = Native.IsForegroundElevated();
            _statusText.Foreground = elevated ? WarnBrush : TextMuted;
            _statusText.Text = elevated
                ? "Fenêtre administrateur : tapez puis choisissez « Copier » (ou touchez « Copier » à vide pour le clavier Windows)"
                : "A : écrire · X : effacer · Y : espace · LB : Maj · RB : symboles · Start : valider · B : fermer";
        }
    }

    private void Ensure()
    {
        if (_window != null) return;
        _previewText = new TextBlock
        {
            FontFamily = new FontFamily("Segoe UI"),
            FontSize = 14,
            FontWeight = FontWeights.SemiBold,
            Foreground = TextPrimary,
            TextTrimming = TextTrimming.CharacterEllipsis,
        };
        _statusText = new TextBlock
        {
            FontFamily = new FontFamily("Segoe UI"),
            FontSize = 11.5,
            Foreground = TextMuted,
            Margin = new Thickness(0, 2, 0, 8),
        };
        _gridHost = new StackPanel();
        var header = new Border
        {
            Background = Frozen(Color.FromArgb(0xAA, 0x16, 0x1E, 0x29)),
            CornerRadius = new CornerRadius(6),
            Padding = new Thickness(10, 6, 10, 6),
            Margin = new Thickness(0, 0, 0, 6),
            Child = _previewText,
        };
        var root = new StackPanel();
        root.Children.Add(header);
        root.Children.Add(_statusText);
        root.Children.Add(_gridHost);

        _window = new Window
        {
            Width = 820,
            SizeToContent = SizeToContent.Height,
            WindowStyle = WindowStyle.None,
            AllowsTransparency = true,
            Background = Brushes.Transparent,
            ShowInTaskbar = false,
            ShowActivated = false,
            Topmost = true,
            Focusable = false,
            Title = "KaneMode · Clavier virtuel",
            Content = new Border
            {
                Background = PanelBg,
                BorderBrush = PanelBorder,
                BorderThickness = new Thickness(1.2),
                CornerRadius = new CornerRadius(12),
                Padding = new Thickness(14, 12, 14, 12),
                Child = root,
            },
        };
        _window.SourceInitialized += (_, _) =>
        {
            _hwnd = new WindowInteropHelper(_window).Handle;
            MakeNoActivate();
            HwndSource.FromHwnd(_hwnd)?.AddHook((IntPtr h, int msg, IntPtr w, IntPtr l, ref bool handled) =>
            {
                if (msg == 0x0021 /* WM_MOUSEACTIVATE */) { handled = true; return new IntPtr(3 /* MA_NOACTIVATE */); }
                return IntPtr.Zero;
            });
        };
    }

    private void RebuildKeys()
    {
        if (_gridHost == null) return;
        _gridHost.Children.Clear();
        _cells.Clear();
        var rows = ActiveRows;
        for (int r = 0; r < rows.Length; r++)
        {
            var rowPanel = new Grid { Margin = new Thickness(0, 3, 0, 3) };
            var cellRow = new List<Border>();
            for (int c = 0; c < rows[r].Length; c++)
            {
                string raw = rows[r][c];
                double weight = raw switch { "Espace" => 3.4, "Entrée" or "Fermer" or "Haut/Bas" => 1.5, "Copier" or "Maj" or "&é#" or "ABC" => 1.3, _ => 1.0 };
                rowPanel.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(weight, GridUnitType.Star) });
                string label = _shift && raw.Length == 1 ? raw.ToUpperInvariant() : raw;
                bool special = raw.Length > 1 || raw == "⌫" || raw == "←" || raw == "→";
                var txt = new TextBlock
                {
                    Text = label,
                    FontFamily = new FontFamily("Segoe UI"),
                    FontSize = special ? 12.5 : 15,
                    FontWeight = FontWeights.SemiBold,
                    Foreground = TextPrimary,
                    HorizontalAlignment = HorizontalAlignment.Center,
                    VerticalAlignment = VerticalAlignment.Center,
                };
                var keyBorder = new Border
                {
                    Height = 42,
                    Margin = new Thickness(3, 0, 3, 0),
                    CornerRadius = new CornerRadius(7),
                    Background = (raw == "Maj" && _shift) ? KeyFocusBg : (special ? KeySpecialBg : KeyBg),
                    Child = txt,
                    Tag = (r, c, raw),
                };
                int rr = r, cc = c;
                string kk = raw;
                keyBorder.MouseLeftButtonDown += (_, e) =>
                {
                    e.Handled = true;
                    _row = rr;
                    _col = cc;
                    PaintSelection();
                    ExecuteKey(kk);
                };
                Grid.SetColumn(keyBorder, c);
                rowPanel.Children.Add(keyBorder);
                cellRow.Add(keyBorder);
            }
            _cells.Add(cellRow);
            _gridHost.Children.Add(rowPanel);
        }
        PaintSelection();
    }

    private void PaintSelection()
    {
        for (int r = 0; r < _cells.Count; r++)
        {
            for (int c = 0; c < _cells[r].Count; c++)
            {
                var b = _cells[r][c];
                string raw = b.Tag is ValueTuple<int, int, string> t ? t.Item3 : "";
                bool special = raw.Length > 1 || raw == "⌫" || raw == "←" || raw == "→";
                bool active = r == _row && c == _col;
                b.Background = active ? KeyFocusBg : ((raw == "Maj" && _shift) ? Frozen(Color.FromRgb(0x2B, 0x6C, 0xB0)) : (special ? KeySpecialBg : KeyBg));
                b.BorderBrush = active ? Brushes.White : Brushes.Transparent;
                b.BorderThickness = active ? new Thickness(1.5) : new Thickness(0);
            }
        }
    }

    private void PositionWindow()
    {
        if (_window == null) return;
        double sw = SystemParameters.PrimaryScreenWidth;
        double sh = SystemParameters.PrimaryScreenHeight;
        double w = Math.Min(820, Math.Max(520, sw - 48));
        _window.Width = w;
        _window.Left = Math.Max(12, (sw - w) / 2);
        _window.Top = _dockedTop ? 28 : Math.Max(40, sh - 340);
    }

    private void MakeNoActivate()
    {
        if (_hwnd == IntPtr.Zero) return;
        const long TOOLWINDOW = 0x80, NOACTIVATE = 0x8000000;
        long ex = (long)GetWindowLongPtr(_hwnd, -20);
        long want = ex | TOOLWINDOW | NOACTIVATE;
        if (want != ex) SetWindowLongPtr(_hwnd, -20, new IntPtr(want));
    }

    public void Dispose()
    {
        _open = false;
        _window?.Close();
        _window = null;
        _hwnd = IntPtr.Zero;
    }
}
