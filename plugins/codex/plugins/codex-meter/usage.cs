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
    internal long used, capacity, input, cached, tokens, baseline, output, turn_output, completed_output, duration;
    internal bool inherited, has_total, has_output, in_turn;
    internal string segment, turn_id;
    internal Quota_t short_quota, weekly;
    internal bool background;
    internal long offset;
    internal DateTime modified;

    internal double? occupancy()
    {
        if (capacity <= 0) return null;
        return 100.0 * used / capacity;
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
        public string forked_from_id { get; set; }
        public history_t history_base { get; set; }
        public string turn_id { get; set; }
        public long? duration_ms { get; set; }
        public object source { get; set; }
        public string type { get; set; }
        public info_t info { get; set; }
        public limits_t rate_limits { get; set; }
    }
    private sealed class history_t
    {
        public string thread_id { get; set; }
        public long end_byte_offset { get; set; }
    }
    private sealed class info_t
    {
        public long? model_context_window { get; set; }
        public Dictionary<string, long?> last_token_usage { get; set; }
        public Dictionary<string, long?> total_token_usage { get; set; }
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
    private readonly Usage_ledger_t Ledger;
    internal long? total { get { return Ledger.total; } }
    internal bool saved { get { return Ledger.saved; } }

    internal Usage_reader_t(string home) { Home = home; Ledger = new Usage_ledger_t(home); }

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

    private static long? _count(Dictionary<string, long?> usage, string key)
    {
        long? value;
        return usage != null && usage.TryGetValue(key, out value) && value >= 0 ? value : null;
    }

    private static void _usage(Session_t s, info_t info, DateTime time)
    {
        if (info == null) return;
        var last = info.last_token_usage;
        long? used = _count(last, "total_tokens");
        if (info.model_context_window > 0 && used.HasValue)
        {
            s.capacity = info.model_context_window.Value;
            s.used = Math.Min(s.capacity, used.Value);
            s.context_at = time;
        }
        if (last != null)
        {
            s.input = _count(last, "input_tokens") ?? 0;
            s.cached = _count(last, "cached_input_tokens") ?? -1;
        }

        // 分支和续写分段的首条累计值含父记录。只计入本段新增的用量。
        var cumulative = _count(info.total_token_usage, "total_tokens");
        if (cumulative > 0 && (!s.inherited || s.has_total || used.HasValue))
        {
            if (!s.has_total && s.inherited) s.baseline = Math.Max(0, cumulative.Value - used.Value);
            s.tokens = Math.Max(s.tokens, cumulative.Value - s.baseline);
            s.has_total = true;
        }
        var output = _count(info.total_token_usage, "output_tokens");
        if (!output.HasValue) return;
        // 同一累计值可在下一轮开始时重发，不能再加一次 last_token_usage。
        long delta = s.has_output ? output.Value - s.output :
            Math.Min(output.Value, _count(last, "output_tokens") ?? (s.inherited ? 0 : output.Value));
        if (s.in_turn && delta > 0) s.turn_output += delta;
        s.output = output.Value;
        s.has_output = true;
    }

    private void _update(Session_t s, string line)
    {
        var e = _parse(line);
        if (e == null || e.type != "event_msg" || e.payload == null || e.timestamp == default(DateTime)) return;
        var data = e.payload;
        var time = e.timestamp.ToUniversalTime();
        if (data.type == "task_started")
        {
            s.started = time;
            s.turn_id = data.turn_id;
            s.in_turn = true;
            s.turn_output = 0;
        }
        if (data.type == "task_complete" && s.in_turn && data.turn_id == s.turn_id)
        {
            s.in_turn = false;
            s.completed_output = s.turn_output;
            s.duration = data.duration_ms ?? 0;
        }
        if (data.type == "context_compacted") s.capacity = 0;
        if (data.type != "token_count") return;

        _usage(s, data.info, time);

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

    // 固定本轮读取边界，写到一半的末行留到下轮。跳过大段工具输出和消息。
    private void _read_events(FileStream stream, long end, Session_t s)
    {
        var block = new byte[65536];
        using (var line = new MemoryStream())
        {
            bool skip = false;
            while (stream.Position < end)
            {
                int length = stream.Read(block, 0, (int)Math.Min(block.Length, end - stream.Position));
                if (length == 0) break;
                for (int start = 0; start < length; )
                {
                    int next = Array.IndexOf(block, (byte)'\n', start, length - start);
                    int count = (next < 0 ? length : next) - start;
                    if (line.Length + count > 2097152) skip = true;
                    if (!skip) line.Write(block, start, count);
                    if (next < 0) break;
                    if (!skip)
                    {
                        int size = (int)line.Length;
                        var prefix = Encoding.UTF8.GetString(line.GetBuffer(), 0, Math.Min(size, 240));
                        if (prefix.Contains("\"event_msg\"") && (prefix.Contains("\"token_count\"") ||
                            prefix.Contains("\"task_started\"") || prefix.Contains("\"task_complete\"") ||
                            prefix.Contains("\"context_compacted\"")))
                            _update(s, size <= 240 ? prefix : Encoding.UTF8.GetString(line.GetBuffer(), 0, size));
                    }
                    start = next + 1;
                    s.offset = stream.Position - length + start;
                    line.SetLength(0);
                    skip = false;
                }
            }
        }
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
            if (s == null || end <= s.offset)
            {
                stream.Position = 0;
                record_t header;
                using (var reader = new StreamReader(stream, Encoding.UTF8, true, 8192, true))
                    header = _parse(reader.ReadLine());
                if (header == null || header.type != "session_meta" || header.payload == null ||
                    String.IsNullOrEmpty(header.payload.id)) return null;
                var history = header.payload.history_base;
                s = new Session_t { id = header.payload.id, account = header.payload.creator_account_id,
                    inherited = history != null || !String.IsNullOrEmpty(header.payload.forked_from_id),
                    segment = header.payload.id + (history == null ? "" : "/" + history.thread_id + "/" + history.end_byte_offset),
                    background = header.payload.source is IDictionary<string, object>,
                    started = header.timestamp.ToUniversalTime() };
            }

            stream.Position = s.offset;
            _read_events(stream, end, s);
            s.modified = file.LastWriteTimeUtc;
            Cache[file.FullName] = s;
            return s;
        }
    }

    /* =======================【第 3 层】用量查询接口 ======================= */
    // 在后台线程轮询。自动选择最近发起任务的主会话，后台任务只能更新同账号额度。
    internal Session_t[] read(string[] selected = null)
    {
        var files = new[] { "sessions", "archived_sessions" }
            .Select(name => new DirectoryInfo(Path.Combine(Home, name))).Where(folder => folder.Exists)
            .SelectMany(folder => folder.EnumerateFiles("rollout-*.jsonl", SearchOption.AllDirectories))
            .OrderByDescending(f => f.LastWriteTimeUtc).ToArray();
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
        Ledger.update(all);
        // 一个会话可能在多个文件中续写。界面只用最新分段，账本保留每段增量。
        var result = all.Where(s => selected == null ? !s.background : selected.Contains(s.id))
            .GroupBy(s => s.id).Select(group => group.First()).OrderByDescending(s => s.started)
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
