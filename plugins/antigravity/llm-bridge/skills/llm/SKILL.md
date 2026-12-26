---
name: llm
description: Call the currently selected third-party or Gemini API model (with its configured thinking depth) from the LLM Bridge side panel without using Antigravity subscription quota. Triggered by /llm or when the user asks to use the selected external model.
---

# /llm — Call Selected External Model

When the user invokes `/llm` (or asks to answer using the model selected in LLM Bridge):

1. Call `chat_with_model` on the `llm-bridge` MCP server:
   - Pass the user's request as `prompt`.
   - **Omit** `model`, `provider`, and `thinking_depth` unless the user explicitly overrides them in this message — the server will automatically use the active selection chosen in the **LLM Bridge** side panel (`state.json`).
2. Present the returned response clearly to the user, noting which `provider/model` and `thinking_depth` produced it.
3. If the user wants to pick or change models visually, call `open_llm_panel` to open the **LLM Bridge** side pane.
