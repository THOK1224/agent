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

    function _create() {
        const panel = _element("details", "background:#fff;color:#556174;border:1px solid #e3e7ed;border-radius:12px;margin:4px 0 6px;padding:0 13px;font:12px/18px 'Microsoft YaHei UI',sans-serif;font-variant-numeric:tabular-nums;pointer-events:auto;flex:none;min-width:0;box-sizing:border-box;user-select:none");
        panel.dataset.codexUsagePanel = "1";
        const summary = _element("summary", "display:flex;align-items:center;flex-wrap:wrap;gap:4px clamp(10px,2vw,24px);cursor:pointer;padding:6px 0;list-style:none");
        const detail = _element("div", "border-top:1px solid #eef0f3;padding:6px 0");
        summary.append(_element("span", "font-weight:600;color:#303846", "剩余"));
        for (const label of ["上下文", "5 小时", "每周"]) {
            const item = _element("span", "display:inline-flex;align-items:center;gap:5px;white-space:nowrap");
            item.append(_element("i", "width:13px;height:13px;border-radius:50%"), label, _element("strong", "font-weight:600"));
            summary.append(item);
            const line = _element("div", "display:flex;justify-content:space-between;flex-wrap:wrap;gap:6px;padding:2px 0");
            line.append(label, _element("span", ""));
            detail.append(line);
        }
        const toggle = _element("span", "margin-left:auto;color:#637083;font-size:11px", "详情 ▾");
        summary.append(toggle);
        panel.append(summary, detail);
        panel.addEventListener("toggle", () => { toggle.textContent = panel.open ? "收起 ▴" : "详情 ▾"; });
        return panel;
    }

    function _paint(panel, rows) {
        const stamp = JSON.stringify(rows);
        if (stamp === panel._snapshot) return;
        panel._snapshot = stamp;
        rows.forEach(({ value, detail }, i) => {
            const item = panel.firstElementChild.children[i + 1];
            const color = value == null ? "#667085" : value <= 10 ? "#ba3428" : value <= 20 ? "#a05b05" :
                ["#087c68", "#2763b3", "#7547a6"][i];
            item.firstElementChild.style.background = "radial-gradient(circle,#fff 43%,transparent 49%),conic-gradient(" +
                color + " " + (value ?? 0) + "%,#e7ebf0 0)";
            item.lastElementChild.style.color = color;
            item.lastElementChild.textContent = value == null ? "—" : value > 0 && value < 1 ? "<1%" : Math.floor(value) + "%";
            item.title = detail;
            panel.lastElementChild.children[i].lastElementChild.textContent = detail;
        });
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
            if (panel._id !== id || !panel._snapshot) {
                panel._id = id;
                _paint(panel, ["暂无会话统计", "等待额度数据", "等待额度数据"].map(detail => ({ value: null, detail })));
            }
            if (id && data[id]) _paint(panel, data[id]);
        }
        return ids;
    }
    window.codex_meter_refresh = refresh_panel;
    return refresh_panel();
}
module.exports = { install_panel };
