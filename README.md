# Highpower ErgoChat

Desktop chat and agent harness for Amazon Ergo on Bedrock. macOS, Windows and Linux (Electron).

## Run
    npm install
    npm start          # launch from a terminal so MCP servers can find node/npx on your PATH
    npm test           # offline tests (tools, agent loop, MCP, permissions, chat store)
    npm run dist       # installer for the OS you run it on

## Sign-in (Settings)
Use the header menu to choose the provider.
- **Bedrock**: Bedrock API key (stored encrypted in the OS keychain) or an AWS profile (default `test-project`, `us-east-1`). Run `aws login` / `aws sso login` first if the profile's session expired. Model ID: `global.amazon.ergo-1.0`.
- **Claude (Anthropic)**: Anthropic API key (stored encrypted in the OS keychain), model (default `claude-sonnet-4-5`), optional base URL override for a proxy, and separate Claude pricing. Extended thinking can be enabled with a token budget; it needs Max output tokens above 1024 and is automatically disabled for chats whose earlier turns were produced without thinking.
- **Local model**: see below.

## Window
- Left: chat history (saved on disk, click to reopen, ✕ to delete, ＋ New chat).
- Above the chat: provider selector, Auto-approve, and the tokens/sec meter. live = estimate while streaming, last/avg = exact (Bedrock token counts / generation time), first-token time.
- While a run is active, Send becomes Queue: type more messages and they are listed below the chat, then sent one at a time when each run finishes. Queued items can be edited (double-click or Edit; Enter saves, Esc cancels), reordered by drag-and-drop or arrow buttons, paused, removed, or cleared per chat. Stop pauses the queue; Resume queue continues it.
- Header: workspace folder, Auto-approve, tokens + cost (with spend cap), Undo.

## Local models
Use the header menu to switch between Ergo (Bedrock), Claude and a local model. Settings → Local model: server URL (LM Studio `http://localhost:1234/v1`, Ollama `http://localhost:11434/v1`, Unsloth Studio, llama.cpp), then Detect models. Streaming, tools, `<think>` reasoning and token counts work like Ergo; local runs are not billed. Pick a model with good tool calling; some servers print tool calls as plain text instead of structured calls.

## Tools Ergo has
Files: list_dir, read_file (with optional 1-based line ranges), search_files, write_file, edit_file, multi_edit (all-or-nothing, diff shown before you approve).
Shell: run_command, run_tests. Git: git_status, git_diff, git_log, git_commit (never pushes).
Background tasks: start_task, read_task_output, list_tasks, stop_task for dev servers, watch builds and other long-running commands. Output is buffered (2 MB per task) and can be read incrementally. Tasks survive chat turns and are stopped when the app quits.
Diagnostics: get_diagnostics runs a compiler/linter and reports structured file/line/column diagnostics. Auto-detects npm run build or npx tsc --noEmit, or pass a command.
Web: web_fetch (public sites only), web_search (needs a Brave Search key), ask_local_model (needs a local OpenAI-compatible URL, e.g. LM Studio http://localhost:1234/v1).
Helpers: todo_write (checklist panel), ask_user (question card), remember_note (appends to ERGO.md), run_subagent (read-only helper with its own context), delegate_task (route a job to another provider/model; read-only by default, optional approval-gated write mode).
MCP: paste servers as JSON in Settings, e.g. {"mcpServers":{"fs":{"command":"npx","args":["-y","@modelcontextprotocol/server-filesystem","/path"]}}}. Their tools appear as server__tool and ask for approval unless the server marks them read-only.

## Safety
- Writes, edits, commands, background-task start/stop, diagnostics, commits, notes and MCP tools ask first (Allow / Always allow / Deny), unless Auto-approve is on.
- The checklist panel is updated with todo_write during multi-step work; the model is instructed to send a final all-done checklist so the last item does not stay active.
- Rules in Settings, one per line: `allow|deny|ask <tool or *> [pattern]`. deny beats ask beats allow, even with Auto-approve. Allow rules never match chained shell commands (; & | > < ` $( ). This applies to start_task as well.
- File tools stay inside the workspace. Background tasks run in the workspace or a chosen subdirectory and are not sandboxed beyond that. Undo reverts the last file change made by file tools (not by shell commands or background tasks).
- Delegated workers are one level deep and never receive MCP tools or delegation tools. Read workers are restricted to read-only tools. Write workers follow the same approval rules as the main chat: Auto-approve skips prompts for them too, while ask rules still prompt and deny rules still block. Delegated worker token usage counts toward the parent chat's spend cap.
- ERGO.md in the workspace is added to the system prompt of every chat there.
- Spend cap per chat in Settings stops a run when reached.
- Content from files, web pages and tools is treated as untrusted data.

## Download

Installers for macOS (Intel and Apple silicon), Windows and Linux (AppImage, .deb) are attached to each
[GitHub Release](https://github.com/highpower-security/ErgoChat/releases).

- **macOS:** signed and notarized by Apple. Open the .dmg and drag the app to Applications.
- **Windows:** the installer is not code-signed yet, so SmartScreen may warn; choose More info, then Run anyway.
- **Linux:** make the AppImage executable (`chmod +x`) and run it, or install the .deb with your package manager.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
