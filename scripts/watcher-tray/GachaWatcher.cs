using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

namespace GachaWatcher
{
    internal sealed class ProcessEntry
    {
        public string process { get; set; }
        public string title { get; set; }
        public long runningMs { get; set; }
    }

    internal sealed class SessionRecord
    {
        public string process { get; set; }
        public string title { get; set; }
        public long firstSeenAt { get; set; }
        public long lastSeenAt { get; set; }
        public long runningMs { get; set; }
    }

    internal sealed class TrayApp : ApplicationContext
    {
        private const int Port = 41937;
        private const int PollIntervalMs = 5000;
        private const long HoldMs = 60000L;
        private const long RetentionMs = 72L * 60L * 60L * 1000L;
        private const long FlushIntervalMs = 60000L;
        private const string TrackerUrl = "https://pradipash.github.io/gchMonitoring/";
        private const string StartupRegPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string StartupValueName = "GachaResetWatcher";

        private static readonly HashSet<string> AllowedOrigins = new HashSet<string>(StringComparer.Ordinal)
        {
            "https://pradipash.github.io",
            "http://localhost:5173",
            "http://localhost:4173",
            "http://127.0.0.1:5173",
            "http://127.0.0.1:4173"
        };

        private static readonly HashSet<string> IgnoredLogProcesses = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "idle", "system", "registry", "smss", "csrss", "wininit",
            "services", "lsass", "svchost", "fontdrvhost", "dwm", "conhost",
            "runtimebroker", "searchhost", "sihost", "taskhostw", "ctfmon",
            "audiodg", "memory compression"
        };

        private readonly NotifyIcon _trayIcon;
        private readonly ToolStripMenuItem _statusItem;
        private readonly ToolStripMenuItem _startupItem;
        private readonly HttpListener _listener;
        private readonly System.Windows.Forms.Timer _pollTimer;
        private readonly Dictionary<string, long> _firstSeenByKey = new Dictionary<string, long>();
        private readonly List<SessionRecord> _sessions = new List<SessionRecord>();
        private readonly string _logDir;
        private readonly string _logPath;
        private readonly object _stateLock = new object();
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer { MaxJsonLength = 4 * 1024 * 1024 };

        private List<ProcessEntry> _latestEntries = new List<ProcessEntry>();
        private List<SessionRecord> _latestSessions = new List<SessionRecord>();
        private bool _sessionsDirty;
        private long _lastFlushMs;
        private volatile bool _stopping;

        public TrayApp()
        {
            _logDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "GachaResetWatcher");
            _logPath = Path.Combine(_logDir, "sessions.json");
            LoadSessions();

            _statusItem = new ToolStripMenuItem("Starting watcher...") { Enabled = false };
            _startupItem = new ToolStripMenuItem("Run on Windows startup")
            {
                Checked = IsStartupEnabled(),
                CheckOnClick = false
            };
            _startupItem.Click += OnToggleStartup;

            var openItem = new ToolStripMenuItem("Open Gacha Reset Tracker");
            openItem.Click += (s, e) => OpenTracker();

            var openLogItem = new ToolStripMenuItem("Open Log Folder");
            openLogItem.Click += (s, e) => OpenLogFolder();

            var exitItem = new ToolStripMenuItem("Exit");
            exitItem.Click += (s, e) => ExitGracefully();

            var menu = new ContextMenuStrip();
            menu.Items.Add(_statusItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(openItem);
            menu.Items.Add(openLogItem);
            menu.Items.Add(_startupItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(exitItem);

            Icon icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath) ?? SystemIcons.Application;
            _trayIcon = new NotifyIcon
            {
                Icon = icon,
                Text = "Gacha Reset Watcher (127.0.0.1:" + Port + ")",
                ContextMenuStrip = menu,
                Visible = true
            };
            _trayIcon.DoubleClick += (s, e) => OpenTracker();

            _listener = new HttpListener();
            _listener.Prefixes.Add("http://127.0.0.1:" + Port + "/");
            _listener.Start();
            ThreadPool.QueueUserWorkItem(_ => AcceptLoop());

            RefreshProcesses();
            _pollTimer = new System.Windows.Forms.Timer { Interval = PollIntervalMs };
            _pollTimer.Tick += (s, e) => RefreshProcesses();
            _pollTimer.Start();
        }

        private static long NowMs()
        {
            return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        }

        private void RefreshProcesses()
        {
            long now = NowMs();
            var seen = new Dictionary<string, KeyValuePair<string, string>>();

            Process[] processes = Process.GetProcesses();
            foreach (Process p in processes)
            {
                try
                {
                    string name = (p.ProcessName ?? string.Empty).Trim();
                    if (name.Length == 0) continue;

                    string title = string.Empty;
                    try
                    {
                        title = (p.MainWindowTitle ?? string.Empty).Trim();
                    }
                    catch
                    {
                        // Protected/system processes may deny MainWindowTitle
                    }

                    string key = name.ToLowerInvariant() + "::" + title.ToLowerInvariant();
                    if (!seen.ContainsKey(key))
                    {
                        seen[key] = new KeyValuePair<string, string>(name, title);
                    }
                }
                catch
                {
                    // Process exited during enumeration
                }
                finally
                {
                    p.Dispose();
                }
            }

            var toRemove = new List<string>();
            foreach (string existingKey in _firstSeenByKey.Keys)
            {
                if (!seen.ContainsKey(existingKey))
                {
                    toRemove.Add(existingKey);
                }
            }
            foreach (string k in toRemove)
            {
                _firstSeenByKey.Remove(k);
            }

            var entries = new List<ProcessEntry>(seen.Count);
            foreach (var kv in seen)
            {
                long firstSeen;
                if (!_firstSeenByKey.TryGetValue(kv.Key, out firstSeen))
                {
                    firstSeen = now;
                    _firstSeenByKey[kv.Key] = firstSeen;
                }

                entries.Add(new ProcessEntry
                {
                    process = kv.Value.Key,
                    title = kv.Value.Value,
                    runningMs = Math.Max(0, now - firstSeen)
                });
            }

            UpdateSessionLog(entries, now);

            lock (_stateLock)
            {
                _latestEntries = entries;
                _latestSessions = CloneSessions(_sessions);
            }

            _statusItem.Text = "Listening 127.0.0.1:" + Port + " (" + entries.Count + " processes)";
        }

        private static List<SessionRecord> CloneSessions(List<SessionRecord> source)
        {
            var copy = new List<SessionRecord>(source.Count);
            for (int i = 0; i < source.Count; i++)
            {
                SessionRecord s = source[i];
                copy.Add(new SessionRecord
                {
                    process = s.process,
                    title = s.title,
                    firstSeenAt = s.firstSeenAt,
                    lastSeenAt = s.lastSeenAt,
                    runningMs = s.runningMs
                });
            }
            return copy;
        }

        private void LoadSessions()
        {
            try
            {
                if (!File.Exists(_logPath)) return;
                string raw = File.ReadAllText(_logPath, Encoding.UTF8);
                if (string.IsNullOrWhiteSpace(raw)) return;
                var loaded = _json.Deserialize<List<SessionRecord>>(raw);
                if (loaded == null) return;

                long now = NowMs();
                foreach (SessionRecord s in loaded)
                {
                    if (s == null || string.IsNullOrEmpty(s.process)) continue;
                    if (now - s.lastSeenAt > RetentionMs) continue;
                    _sessions.Add(s);
                }
                lock (_stateLock)
                {
                    _latestSessions = CloneSessions(_sessions);
                }
            }
            catch
            {
                // Ignore corrupt or unreadable session log on startup
            }
        }

        private void UpdateSessionLog(List<ProcessEntry> entries, long now)
        {
            int removed = _sessions.RemoveAll(s => now - s.lastSeenAt > RetentionMs);
            bool newSessionAdded = false;
            if (removed > 0) _sessionsDirty = true;

            for (int i = 0; i < entries.Count; i++)
            {
                ProcessEntry entry = entries[i];
                if (entry.runningMs < HoldMs) continue;
                if (string.IsNullOrEmpty(entry.process)) continue;
                if (IgnoredLogProcesses.Contains(entry.process)) continue;

                long firstSeen = Math.Max(0L, now - entry.runningMs);
                SessionRecord match = null;
                for (int j = _sessions.Count - 1; j >= 0; j--)
                {
                    SessionRecord s = _sessions[j];
                    if (!string.Equals(s.process, entry.process, StringComparison.OrdinalIgnoreCase)) continue;
                    if (!string.Equals(s.title ?? string.Empty, entry.title ?? string.Empty, StringComparison.OrdinalIgnoreCase)) continue;
                    if (Math.Abs(s.firstSeenAt - firstSeen) <= 10000L || now - s.lastSeenAt <= 120000L)
                    {
                        match = s;
                        break;
                    }
                }

                if (match != null)
                {
                    match.lastSeenAt = now;
                    if (entry.runningMs > match.runningMs) match.runningMs = entry.runningMs;
                    _sessionsDirty = true;
                }
                else
                {
                    _sessions.Add(new SessionRecord
                    {
                        process = entry.process,
                        title = entry.title ?? string.Empty,
                        firstSeenAt = firstSeen,
                        lastSeenAt = now,
                        runningMs = entry.runningMs
                    });
                    newSessionAdded = true;
                    _sessionsDirty = true;
                }
            }

            if (newSessionAdded || (_sessionsDirty && now - _lastFlushMs >= FlushIntervalMs))
            {
                FlushSessions(now);
            }
        }

        private void FlushSessions(long now)
        {
            try
            {
                if (!Directory.Exists(_logDir))
                {
                    Directory.CreateDirectory(_logDir);
                }
                string tmpPath = _logPath + ".tmp";
                string serialized = _json.Serialize(_sessions);
                File.WriteAllText(tmpPath, serialized, Encoding.UTF8);
                if (File.Exists(_logPath))
                {
                    File.Delete(_logPath);
                }
                File.Move(tmpPath, _logPath);
                _sessionsDirty = false;
                _lastFlushMs = now;
            }
            catch
            {
                // Non-fatal: retry on next flush interval
            }
        }

        private void OpenLogFolder()
        {
            try
            {
                if (!Directory.Exists(_logDir))
                {
                    Directory.CreateDirectory(_logDir);
                }
                Process.Start(new ProcessStartInfo(_logDir) { UseShellExecute = true });
            }
            catch
            {
                // Ignore if Explorer fails to launch
            }
        }

        private void AcceptLoop()
        {
            while (!_stopping && _listener.IsListening)
            {
                try
                {
                    HttpListenerContext ctx = _listener.GetContext();
                    ThreadPool.QueueUserWorkItem(_ => HandleRequest(ctx));
                }
                catch (HttpListenerException)
                {
                    break;
                }
                catch (ObjectDisposedException)
                {
                    break;
                }
            }
        }

        private void HandleRequest(HttpListenerContext ctx)
        {
            HttpListenerRequest req = ctx.Request;
            HttpListenerResponse res = ctx.Response;

            try
            {
                string origin = req.Headers["Origin"];
                if (!string.IsNullOrEmpty(origin))
                {
                    if (!AllowedOrigins.Contains(origin))
                    {
                        WriteJson(res, 403, "{\"ok\":false,\"error\":\"Origin not allowed\"}");
                        return;
                    }
                    res.Headers["Access-Control-Allow-Origin"] = origin;
                    res.Headers["Vary"] = "Origin";
                }

                string pna = req.Headers["Access-Control-Request-Private-Network"];
                if (string.Equals(pna, "true", StringComparison.OrdinalIgnoreCase) || !string.IsNullOrEmpty(origin))
                {
                    res.Headers["Access-Control-Allow-Private-Network"] = "true";
                }
                res.Headers["Access-Control-Allow-Methods"] = "GET, OPTIONS";
                res.Headers["Access-Control-Allow-Headers"] = "Content-Type";

                if (string.Equals(req.HttpMethod, "OPTIONS", StringComparison.OrdinalIgnoreCase))
                {
                    res.StatusCode = 204;
                    res.Close();
                    return;
                }

                string path = req.Url != null ? req.Url.AbsolutePath : "/";
                if (string.Equals(req.HttpMethod, "GET", StringComparison.OrdinalIgnoreCase) &&
                    string.Equals(path, "/status", StringComparison.Ordinal))
                {
                    List<ProcessEntry> snapshot;
                    List<SessionRecord> sessionsSnapshot;
                    lock (_stateLock)
                    {
                        snapshot = new List<ProcessEntry>(_latestEntries);
                        sessionsSnapshot = CloneSessions(_latestSessions);
                    }

                    string payload = _json.Serialize(new
                    {
                        ok = true,
                        now = NowMs(),
                        entries = snapshot,
                        recentSessions = sessionsSnapshot
                    });
                    res.Headers["Cache-Control"] = "no-store";
                    WriteJson(res, 200, payload);
                    return;
                }

                WriteJson(res, 404, "{\"ok\":false,\"error\":\"Not found\"}");
            }
            catch
            {
                try { res.Abort(); } catch { }
            }
        }

        private static void WriteJson(HttpListenerResponse res, int statusCode, string json)
        {
            byte[] bytes = Encoding.UTF8.GetBytes(json);
            res.StatusCode = statusCode;
            res.ContentType = "application/json; charset=utf-8";
            res.ContentLength64 = bytes.Length;
            res.OutputStream.Write(bytes, 0, bytes.Length);
            res.Close();
        }

        private static bool IsStartupEnabled()
        {
            using (RegistryKey key = Registry.CurrentUser.OpenSubKey(StartupRegPath, false))
            {
                return key != null && key.GetValue(StartupValueName) != null;
            }
        }

        private void OnToggleStartup(object sender, EventArgs e)
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(StartupRegPath, true)
                    ?? Registry.CurrentUser.CreateSubKey(StartupRegPath))
                {
                    if (_startupItem.Checked)
                    {
                        key.DeleteValue(StartupValueName, false);
                        _startupItem.Checked = false;
                    }
                    else
                    {
                        key.SetValue(StartupValueName, "\"" + Application.ExecutablePath + "\"");
                        _startupItem.Checked = true;
                    }
                }
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "Could not update startup setting: " + ex.Message,
                    "Gacha Reset Watcher",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Warning);
            }
        }

        private static void OpenTracker()
        {
            try
            {
                Process.Start(new ProcessStartInfo(TrackerUrl) { UseShellExecute = true });
            }
            catch
            {
                // Ignore if browser launch fails
            }
        }

        private void ExitGracefully()
        {
            _stopping = true;
            _pollTimer.Stop();
            _pollTimer.Dispose();
            if (_sessionsDirty)
            {
                FlushSessions(NowMs());
            }
            try { _listener.Stop(); } catch { }
            try { _listener.Close(); } catch { }
            _trayIcon.Visible = false;
            _trayIcon.Dispose();
            ExitThread();
        }
    }

    internal static class Program
    {
        [STAThread]
        private static void Main()
        {
            bool createdNew;
            using (var mutex = new Mutex(true, @"Local\GachaResetWatcherMutex", out createdNew))
            {
                if (!createdNew)
                {
                    MessageBox.Show(
                        "Gacha Reset Watcher is already running in your system tray.",
                        "Gacha Reset Watcher",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Information);
                    return;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                try
                {
                    Application.Run(new TrayApp());
                }
                catch (Exception ex)
                {
                    MessageBox.Show(
                        "Failed to start watcher on 127.0.0.1:41937.\n\n" + ex.Message,
                        "Gacha Reset Watcher",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error);
                }
            }
        }
    }
}
