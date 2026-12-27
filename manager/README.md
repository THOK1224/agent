# Agent 公共资产管理工具

集中管理本机 Antigravity、Codex、dsh 三套 harness 的公共 `rules`、`skills`、`mcp`、`plugins`。

## 目录结构

```text
<AGENT_ROOT>\
├── registry.example.yaml   # 声明式配置清单模板（各机复制为 registry.yaml，已忽略）
├── agent-mgr.cmd           # CLI 快捷入口（可选 manager\.local.cmd 指定本机 NODE_BIN）
├── manager\                # 同步脚本、状态文件(.state.json)与自动备份(.backups)
├── rules\AGENTS.md         # 三家共用的全局规则
├── skills\
│   ├── ponytail\           # 从 ponytail 插件拆出的 6 个技能
│   ├── mattpocock\         # 13 个通用工程与文档技能
│   ├── common\             # 其他独立通用技能（如 humanizer）
│   └── blender_skills\     # Blender 相关技能集合
├── mcp\                    # 本地 MCP 服务源码与依赖清单（如 vofa-serial-mcp、BlenderMCP）
└── plugins\
    ├── antigravity\        # Antigravity 插件
    ├── codex\              # Codex 本地 marketplace 与插件
    └── dsh\                # dsh Cordis 插件
```

## 常用命令

- `agent-mgr.cmd sync [--only rules,skills,plugins,mcp] [--harness antigravity,codex,dsh]`：按本机 `registry.yaml` 幂等同步，修改配置前自动备份。
- `agent-mgr.cmd status [--only ...] [--harness ...]`：核查 harness 的规则、技能链接、MCP 与插件是否与清单一致。
- `agent-mgr.cmd clean`：仅清理本工具托管的链接与配置块，不删非托管项和 `AGENTS.md`。
- `agent-mgr.cmd archive-legacy-agy`：将 Antigravity 旧目录中与新插件同名的旧目录移入备份（建议在关闭或重启 Antigravity 前执行）。

## 日常新增资产

1. **新增 Skill**：将含 `SKILL.md` 的技能目录放入 `skills\common\`（或新建分组目录并在 `registry.yaml` 的 `skills.groups` 中登记），执行 `agent-mgr.cmd sync`。
2. **新增 MCP**：将服务放到 `mcp\` 下并在 `registry.yaml` 的 `mcp` 中配置 `command`/`args`/`env`/`targets`，执行 `agent-mgr.cmd sync`。
3. **新增 Plugin**：放入 `plugins\<origin>\` 并在 `registry.yaml` 的 `plugins` 中登记 `targets`，执行 `agent-mgr.cmd sync`。
4. **修改公共规则**：只编辑 `rules\AGENTS.md`，然后执行 `agent-mgr.cmd sync`。
