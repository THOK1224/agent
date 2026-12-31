// 内嵌到当前对话的输入区。仅向启动器提供会话 ID，不读取消息或输入框内容。
function install_panel() {
    const selector = ".thread-composer-column";
    const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

    function _thread(column) {
        // React 会在 current 和 alternate 两棵树间切换，必须使用已提交的那一棵。
        const key = Object.keys(column).find(k => k.startsWith("__reactFiber$"));
        let fiber = column[key];
        if (fiber) {
            let root = fiber;
            while (root.return) root = root.return;
            if (root.stateNode?.current && root.stateNode.current !== root) fiber = fiber.alternate;
            for (let f = fiber; f; f = f.return) {
                const id = f.memoizedProps?.conversationId;
                if (uuid.test(id)) return id;
            }
        }
        const selected = document.querySelectorAll('[aria-current="page"][data-app-action-sidebar-thread-id]');
        const id = selected.length === 1 && document.querySelectorAll(selector).length === 1 ?
            selected[0].getAttribute("data-app-action-sidebar-thread-id") : null;
        return uuid.test(id) ? id : null;
    }

    function _element(tag, style, text) {
        const node = document.createElement(tag);
        node.style.cssText = style;
        if (text != null) node.textContent = text;
        return node;
    }

    const labels = ["上下文占用", "5 小时剩余", "7 天剩余", "缓存命中率", "平均输出速度", "本机累计用量"];
    const empty = ["暂无会话统计", "等待额度数据", "等待额度数据", "暂无缓存统计", "等待一轮对话完成", "暂无本地记录"]
        .map(detail => ({ value: null, detail }));

    function _create() {
        const panel = _element("details", "background:#fff;color:#52545f;border:1px solid #e8e8ed;border-radius:12px;margin:4px 0 6px;padding:0 13px;font:14px/1.25 'Segoe UI','Microsoft YaHei UI',sans-serif;font-variant-numeric:tabular-nums;pointer-events:auto;flex:none;min-width:0;box-sizing:border-box;user-select:none");
        panel.dataset.codexUsagePanel = "1";
        const summary = _element("summary", "display:flex;align-items:center;flex-wrap:wrap;gap:6px clamp(12px,2vw,24px);cursor:pointer;padding:7px 0;list-style:none");
        const detail = _element("div", "border-top:1px solid #eeeef3;padding:6px 0;font-size:12px;line-height:1.6");
        const group = "display:inline-flex;align-items:center;gap:6px;white-space:nowrap";
        const ring = "display:inline-block;width:18px;height:18px;border-radius:50%;flex:none";
        const quota = _element("span", group);
        const times = _element("span", "display:grid;gap:1px;font-size:11px;line-height:1.08;color:#19191e");
        const values = labels.map(() => _element("span", ""));
        values[1].style.fontWeight = "650";
        times.append(values[1], values[2]);
        const week = _element("i", ring);
        quota.append(week, times);
        const context = _element("span", group + ";font-weight:650;color:#19191e");
        const used = _element("i", ring);
        context.append(used, values[0]);
        const cache = _element("span", group);
        cache.append(_element("span", "font-size:12px;color:#7053c6", "缓存"), values[3]);
        const speed = _element("span", group);
        speed.append(_element("span", "font:17px/1 'Segoe UI Symbol',sans-serif;color:#976aff", "✦"), values[4]);
        const total = _element("span", group);
        const bars = _element("span", "display:inline-flex;align-items:end;gap:3px;height:13px");
        for (const h of [6, 12, 9]) bars.append(_element("i", "width:2px;border-radius:2px;background:#8f5aff;height:" + h + "px"));
        total.append(bars, values[5]);
        const toggle = _element("span", "margin-left:auto;color:#868694;font-size:11px", "▾");
        summary.append(quota, context, cache, speed, total, toggle);
        const lines = labels.map(label => {
            const line = _element("div", "display:flex;justify-content:space-between;flex-wrap:wrap;gap:2px 12px;padding:2px 0");
            const text = _element("span", "color:#363641");
            line.append(label, text);
            detail.append(line);
            return text;
        });
        panel._meter = { values, lines, used, week, items: [context, values[1], values[2], cache, speed, total] };
        panel.append(summary, detail);
        panel.addEventListener("toggle", () => { toggle.textContent = panel.open ? "▴" : "▾"; });
        return panel;
    }

    function _compact(value) {
        if (value < 1000) return String(value);
        const unit = Math.min(4, Math.floor(Math.log10(value) / 3));
        return (value / 1000 ** unit).toFixed(1).replace(/\.0$/, "") + " KMBT"[unit];
    }

    function _paint(panel, rows) {
        const stamp = JSON.stringify(rows);
        if (stamp === panel._snapshot) return;
        panel._snapshot = stamp;
        const { values, lines, used, week, items } = panel._meter;
        rows.forEach(({ value, detail }, i) => {
            let formatted = "—";
            if (value != null) {
                if (i === 5) formatted = _compact(value);
                else if (i === 4) formatted = value.toFixed(1) + " tok/s";
                else formatted = value > 0 && value < 1 ? "<1%" : Math.floor(value) + "%";
            }
            values[i].textContent = (i === 1 ? "5h " : i === 2 ? "7d " : "") + formatted;
            items[i].title = labels[i] + " · " + detail;
            items[i].setAttribute("aria-label", labels[i] + " " + formatted);
            lines[i].textContent = formatted + " · " + detail;
            if (i > 2) return;
            const left = i === 0 ? 100 - value : value;
            const warning = value == null ? "#9595a1" : left <= 10 ? "#be342b" : left <= 20 ? "#ad6004" : "";
            values[i].style.color = warning;
            if (i === 1) return;
            const color = warning || (i === 0 ? "#1d1d20" : "#09b589");
            (i === 0 ? used : week).style.background = "radial-gradient(circle,#fff 48%,transparent 52%),conic-gradient(" +
                color + " " + (value ?? 0) + "%,#d3d3d6 0)";
        });
        week.title = items[2].title;
    }

    function refresh_panel(data = {}) {
        const ids = [];
        for (const column of document.querySelectorAll(selector)) {
            const box = column.firstElementChild;
            if (!box) continue;
            let panel = box.querySelector(":scope > [data-codex-usage-panel]");
            if (!box.offsetWidth || !box.checkVisibility({visibilityProperty:true,opacityProperty:true}) ||
                column.closest('[hidden],[inert],[aria-hidden=true]')) {
                panel?.remove();
                continue;
            }
            const id = _thread(column);
            if (id) ids.push(id);
            if (!panel) {
                panel = _create();
                box.prepend(panel);
            }
            if (data._total) panel._total = data._total;
            if (panel._id !== id || !panel._snapshot || data._total) {
                panel._id = id;
                const rows = id && data[id];
                _paint(panel, rows || [...empty.slice(0, 5), panel._total || empty[5]]);
            }
        }
        return ids;
    }
    window.codex_meter_refresh = refresh_panel;
    return refresh_panel();
}
module.exports = { install_panel };
