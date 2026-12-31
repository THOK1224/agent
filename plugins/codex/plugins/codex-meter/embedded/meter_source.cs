// 独立数据进程，只返回客户端当前显示的会话统计。管道关闭时自动退出。
using System;
using System.IO;
using System.Linq;
using System.Globalization;
using System.Text;
using System.Collections.Generic;
using System.Web.Script.Serialization;

internal static class MeterSource
{
    private static object _quota(Quota_t slot)
    {
        var reset = slot == null ? null : slot.reset_time();
        var value = slot == null ? null : slot.left(DateTime.UtcNow);
        string detail = reset <= DateTime.UtcNow ? "等待额度更新" :
            !value.HasValue ? "暂无数据" : reset.HasValue ?
            reset.Value.ToLocalTime().ToString("MM/dd HH:mm") + " 重置" : "重置时间未知";
        return new { value, detail };
    }

    private static object[] _rows(Session_t s, object total)
    {
        var culture = CultureInfo.InvariantCulture;
        string detail = s.capacity == 0 ? "暂无会话统计" :
            String.Format(culture, "已用 {0:N0} / {1:N0} Token", s.used, s.capacity);
        double? hit = s.input > 0 && s.cached >= 0 && s.cached <= s.input ?
            (double?)(100.0 * s.cached / s.input) : null;
        double? tps = s.duration > 0 && s.completed_output > 0 ?
            (double?)(1000.0 * s.completed_output / s.duration) : null;
        return new object[] {
            new { value = s.occupancy(), detail }, _quota(s.short_quota), _quota(s.weekly),
            new { value = hit, detail = hit.HasValue ?
                String.Format(culture, "最近一次输入命中 {0:N0} / {1:N0} Token", s.cached, s.input) : "暂无缓存统计" },
            new { value = tps, detail = tps.HasValue ?
                String.Format(culture, "上一轮输出 {0:N0} Token / {1:0.##} 秒（含工具耗时）", s.completed_output, s.duration / 1000.0) :
                "等待一轮对话完成" },
            total
        };
    }

    private static void Main()
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        string home = Environment.GetEnvironmentVariable("CODEX_HOME");
        if (String.IsNullOrWhiteSpace(home)) home = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".codex");
        var reader = new Usage_reader_t(home);
        var json = new JavaScriptSerializer();
        string request;
        while ((request = Console.ReadLine()) != null)
        {
            var result = new Dictionary<string, object>();
            var ids = request.Split(',').Where(id => { Guid g; return Guid.TryParseExact(id, "D", out g); }).ToArray();
            try
            {
                if (ids.Length != 0 || request == "*")
                {
                    var sessions = reader.read(ids);
                    var total = new { value = reader.total, detail = (reader.total.HasValue ?
                        reader.total.Value.ToString("N0", CultureInfo.InvariantCulture) + " Token" : "暂无本地记录") +
                        (reader.saved ? "" : "（账本未同步）") };
                    result["_total"] = total;
                    foreach (var s in sessions) result[s.id] = _rows(s, total);
                }
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
            Console.WriteLine(json.Serialize(result));
        }
    }
}
