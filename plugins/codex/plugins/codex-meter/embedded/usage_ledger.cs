// 本地累计账本。只保存每个会话分段已计入的最高 Token 数，归档、重读或重启不重复相加。
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Web.Script.Serialization;

internal sealed class Usage_ledger_t
{
    private readonly Dictionary<string, long> Counts = new Dictionary<string, long>();
    private readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 32 * 1024 * 1024 };
    private readonly string FileName;
    internal long? total { get; private set; }
    internal bool saved { get; private set; }

    internal Usage_ledger_t(string home)
    {
        FileName = Path.Combine(home, "codex-meter", "usage.json");
    }

    private bool _merge(string key, long value)
    {
        long previous;
        if (value < 0 || (Counts.TryGetValue(key, out previous) && previous >= value)) return false;
        Counts[key] = value;
        return true;
    }

    // 查询技能和桌面组件可能同时写入。加锁后合并磁盘上的新计数，再原子替换。
    private void _sync()
    {
        Directory.CreateDirectory(Path.GetDirectoryName(FileName));
        using (var guard = new FileStream(FileName + ".lock", FileMode.OpenOrCreate, FileAccess.ReadWrite,
            FileShare.None, 1, FileOptions.DeleteOnClose))
        {
            bool exists = File.Exists(FileName);
            if (exists)
            {
                var disk = Json.Deserialize<Dictionary<string, long>>(File.ReadAllText(FileName));
                if (disk == null) return;
                foreach (var entry in disk) _merge(entry.Key, entry.Value);
                if (disk.Count == Counts.Count && Counts.All(p => disk.ContainsKey(p.Key) && disk[p.Key] == p.Value))
                {
                    saved = true;
                    return;
                }
            }
            if (Counts.Count > 0)
            {
                string temp = FileName + ".tmp";
                File.WriteAllText(temp, Json.Serialize(Counts), new UTF8Encoding(false));
                if (exists) File.Replace(temp, FileName, null);
                else File.Move(temp, FileName);
            }
            saved = true;
        }
    }

    // 只在启动或用量有变化时访问账本，写入失败时继续显示内存统计并在下次重试。
    internal void update(IEnumerable<Session_t> sessions)
    {
        foreach (var s in sessions)
            if (s.has_total && _merge(s.segment, s.tokens)) saved = false;
        if (saved) return;
        try { _sync(); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        catch (ArgumentException) { }
        catch (InvalidOperationException) { }
        catch (FormatException) { }
        catch (OverflowException) { }
        total = Counts.Count == 0 ? (long?)null : Counts.Values.Sum();
    }
}
