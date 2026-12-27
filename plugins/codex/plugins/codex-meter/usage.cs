// 只读解析 Codex 的本地用量事件。保留会话标题与统计值，不缓存消息正文。
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Web.Script.Serialization;

/* =======================【第 1 层】额度与会话数据 ======================= */
internal sealed class Quota_t
{
    public double? used_percent { get; set; }
    public int? window_minutes { get; set; }
    public long? resets_at { get; set; }

    internal DateTime? reset_time()
    {
        if (!resets_at.HasValue || resets_at <= 0 || resets_at > 253402300799L) return null;
        return new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).AddSeconds(resets_at.Value);
    }

    internal double? left(DateTime now)
    {
        if (!used_percent.HasValue || reset_time() <= now) return null;
        return Math.Max(0, Math.Min(100, 100 - used_percent.Value));
    }
}

internal sealed class Session_t
{
    internal string id, account, title;
    internal DateTime started, context_at, quota_at;
    internal long used, capacity;
    internal Quota_t short_quota, weekly;
    internal bool background;
    internal long offset;
    internal DateTime modified;

    internal double? remaining()
    {
        if (capacity <= 0) return null;
        return 100.0 * (capacity - used) / capacity;
    }

    internal Session_t snapshot() { return (Session_t)MemberwiseClone(); }
}

internal sealed class Usage_reader_t
{
    // 只映射实际使用的字段，避免混用累计与最近一次的 Token 数。
    private sealed class record_t
    {
        public string id { get; set; }
        public string thread_name { get; set; }
        public DateTime timestamp { get; set; }
        public string type { get; set; }
        public payload_t payload { get; set; }
    }
    private sealed class payload_t
    {
        public string id { get; set; }
        public string creator_account_id { get; set; }
        public object source { get; set; }
        public string type { get; set; }
        public info_t info { get; set; }
        public limits_t rate_limits { get; set; }
    }
    private sealed class info_t
    {
        public long? model_context_window { get; set; }
        public Dictionary<string, long?> last_token_usage { get; set; }
    }
    private sealed class limits_t
    {
        public string limit_id { get; set; }
        public Quota_t primary { get; set; }
        public Quota_t secondary { get; set; }
    }

    private readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    private readonly Dictionary<string, Session_t> Cache = new Dictionary<string, Session_t>();
    private readonly string Home;
    private const int TAIL_BYTES = 4 * 1024 * 1024;

    internal Usage_reader_t(string home) { Home = home; }

    /* =======================【第 2 层】内部解析与增量读取 ======================= */
    private record_t _parse(string line)
    {
        if (String.IsNullOrEmpty(line) || line.Length > 2097152) return null;
        try { return Json.Deserialize<record_t>(line); }
        catch (ArgumentException) { return null; }
        catch (InvalidOperationException) { return null; }
        catch (FormatException) { return null; }
        catch (OverflowException) { return null; }
    }

    private void _update(Session_t s, string line)
    {
        int prefix = Math.Min(240, line.Length);
        if (line.IndexOf("\"event_msg\"", 0, prefix, StringComparison.Ordinal) < 0) return;
        if (line.IndexOf("\"token_count\"", 0, prefix, StringComparison.Ordinal) < 0 &&
            line.IndexOf("\"task_started\"", 0, prefix, StringComparison.Ordinal) < 0 &&
            line.IndexOf("\"context_compacted\"", 0, prefix, StringComparison.Ordinal) < 0) return;
        var e = _parse(line);
        if (e == null || e.type != "event_msg" || e.payload == null || e.timestamp == default(DateTime)) return;
        var data = e.payload;
        var time = e.timestamp.ToUniversalTime();
        if (data.type == "task_started") s.started = time;
        if (data.type == "context_compacted") s.capacity = 0;
        if (data.type != "token_count") return;

        var info = data.info;
        long? total;
        if (info != null && info.model_context_window > 0 && info.last_token_usage != null &&
            info.last_token_usage.TryGetValue("total_tokens", out total) && total >= 0)
        {
            s.capacity = info.model_context_window.Value;
            s.used = Math.Min(s.capacity, total.Value);
            s.context_at = time;
        }

        var limits = data.rate_limits;
        if (limits == null || (!String.IsNullOrEmpty(limits.limit_id) && limits.limit_id != "codex")) return;
        var windows = new[] { limits.primary, limits.secondary };
        var short_quota = windows.FirstOrDefault(q => q != null && q.window_minutes == 300);
        var weekly = windows.FirstOrDefault(q => q != null && q.window_minutes == 10080);
        if (short_quota == null && weekly == null) return;
        s.short_quota = short_quota;
        s.weekly = weekly;
        s.quota_at = time;
    }

    private static FileStream _open(string path)
    {
        return new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
    }

    private Session_t _read(FileInfo file)
    {
        Session_t s;
        Cache.TryGetValue(file.FullName, out s);
        if (s != null && s.offset == file.Length && s.modified == file.LastWriteTimeUtc) return s;
        using (var stream = _open(file.FullName))
        {
            long end = stream.Length;
            if (end == 0) return null;
            // 写入中的末行等下次再读，防止半条 JSON 被跳过。
            stream.Position = end - 1;
            if (stream.ReadByte() != '\n') return s;
            if (s == null || end <= s.offset)
            {
                stream.Position = 0;
                record_t header;
                using (var reader = new StreamReader(stream, Encoding.UTF8, true, 8192, true))
                    header = _parse(reader.ReadLine());
                if (header == null || header.type != "session_meta" || header.payload == null ||
                    String.IsNullOrEmpty(header.payload.id)) return null;
                s = new Session_t { id = header.payload.id, account = header.payload.creator_account_id,
                    background = header.payload.source is IDictionary<string, object>,
                    started = header.timestamp.ToUniversalTime() };
            }

            stream.Position = Math.Max(s.offset, end - TAIL_BYTES);
            using (var reader = new StreamReader(stream, Encoding.UTF8, false, 32768, true))
            {
                if (stream.Position > s.offset) reader.ReadLine();
                string line;
                while ((line = reader.ReadLine()) != null) _update(s, line);
            }
            s.offset = end;
            s.modified = file.LastWriteTimeUtc;
            Cache[file.FullName] = s;
            return s;
        }
    }

    /* =======================【第 3 层】用量查询接口 ======================= */
    // 在后台线程轮询。自动选择最近发起任务的主会话，后台任务只能更新同账号额度。
    internal Session_t[] read(string[] selected = null)
    {
        var folder = new DirectoryInfo(Path.Combine(Home, "sessions"));
        if (!folder.Exists) return new Session_t[0];
        var files = folder.EnumerateFiles("rollout-*.jsonl", SearchOption.AllDirectories)
            .OrderByDescending(f => f.LastWriteTimeUtc)
            .Where((f, i) => i < 64 || (selected != null && selected.Any(id =>
                f.Name.EndsWith(id + ".jsonl", StringComparison.OrdinalIgnoreCase)))).ToArray();
        var active = new HashSet<string>(files.Select(f => f.FullName));
        foreach (var path in Cache.Keys.Where(k => !active.Contains(k)).ToArray()) Cache.Remove(path);
        var all = new List<Session_t>();
        foreach (var file in files)
        {
            try
            {
                var s = _read(file);
                if (s != null) all.Add(s.snapshot());
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
        var result = all.Where(s => selected == null ? !s.background : selected.Contains(s.id)).OrderByDescending(s => s.started)
            .ThenByDescending(s => s.context_at).ToArray();
        var names = new Dictionary<string, string>();
        if (selected == null) try
        {
            using (var stream = _open(Path.Combine(Home, "session_index.jsonl")))
            {
                stream.Position = Math.Max(0, stream.Length - 262144);
                using (var reader = new StreamReader(stream))
                {
                    string line;
                    while ((line = reader.ReadLine()) != null)
                    {
                        var entry = _parse(line);
                        if (entry != null && entry.id != null && entry.thread_name != null)
                            names[entry.id] = entry.thread_name.Replace('\r', ' ').Replace('\n', ' ').Trim();
                    }
                }
            }
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        foreach (var s in result)
        {
            if (!names.TryGetValue(s.id, out s.title) || String.IsNullOrEmpty(s.title))
                s.title = "会话 " + s.id.Substring(Math.Max(0, s.id.Length - 8));
            if (String.IsNullOrEmpty(s.account)) continue;
            var latest = all.Where(a => a.account == s.account).OrderByDescending(a => a.quota_at).First();
            s.quota_at = latest.quota_at;
            s.short_quota = latest.short_quota;
            s.weekly = latest.weekly;
        }
        return result;
    }
}
