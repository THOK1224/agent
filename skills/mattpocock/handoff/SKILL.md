---
name: handoff
description: '把当前对话压缩成一份交接文档，写到系统临时目录（不是当前工作区），供另一个 agent 接手；按你给的下一步用途剪裁，用路径或链接引用已有材料而不复制，并隐去密钥、密码等敏感信息。'
whenToUse: '工作要离开当前会话时才用它：换 harness、换目录或仓库、交给同事、分叉副任务。同一 harness 同目录的收尾用 /compact；内置 /handoff 或 fork 够用时也不必用它。'
argument-hint: "What will the next session be used for?"
disable-model-invocation: true
---

Write a handoff document summarising the current conversation so a fresh agent can continue the work. Save to the temporary directory of the user's OS (`$TMPDIR`, else `/tmp`; `%TEMP%` on Windows) - not the current workspace.

Include a "suggested skills" section in the document, naming which skills the next agent should call the Skill tool for.

Do not duplicate content already captured in other artifacts (specs, plans, ADRs, issues, commits, diffs). Reference them by path or URL instead.

Redact any sensitive information, such as API keys, passwords, or personally identifiable information.

If the user passed arguments, treat them as a description of what the next session will focus on and tailor the doc accordingly.
