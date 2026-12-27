// 独立数据进程，只返回客户端当前显示的会话统计。管道关闭时自动退出。
using System;
using System.IO;
using System.Linq;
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
                if (ids.Length != 0) foreach (var s in reader.read(ids))
                {
                    string detail = s.capacity == 0 ? "暂无会话统计" :
                        String.Format(System.Globalization.CultureInfo.InvariantCulture, "剩余 {0:N0} / {1:N0} Token", s.capacity - s.used, s.capacity);
                    result[s.id] = new object[] { new { value = s.remaining(), detail }, _quota(s.short_quota), _quota(s.weekly) };
                }
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
            Console.WriteLine(json.Serialize(result));
        }
    }
}
