# Highpower ErgoChat

Desktop chat and agent harness for Amazon Ergo on Bedrock. macOS, Windows and Linux (Electron).

## Run
    npm install
    npm start          # launch from a terminal so MCP servers can find node/npx on your PATH
    npm test           # offline tests (tools, agent loop, MCP, permissions, chat store, attachments)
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

## Attachments
Add files to a message by dropping them anywhere on the window, with the 📎 button next to Send, or by pasting (Cmd/Ctrl+V) a screenshot or copied files into the message box. Each file shows as a chip above the input (✕ removes it). A message can be sent with attachments and no text, and queued messages keep their attachments.

| Type | Limit | How it is sent |
| --- | --- | --- |
| Text and code (.txt .md .json .csv .log .yml .xml .html .css .js .ts .py .java .c .cpp .cs .go .rs .sh .sql .ini .toml and similar, or any file that is valid UTF-8 text) | 100 KB per file; longer files are cut and marked `[truncated]` | Inlined in the message as a fenced block labeled with the file name. Works with every provider. |
| Images (PNG, JPEG, GIF, WebP) | 5 MB per image; images above 3.75 MB or 8000 px are scaled down first | As an image to Claude, Bedrock and local models. |
| HEIC / HEIF photos (iPhone) | 25 MB per file before conversion; the JPEG then follows the image limits above | Converted to JPEG automatically (quality 85) and sent like any other image. |
| PDF | 20 MB per file | See below. |

HEIC and HEIF photos are recognized by their content (not only by the .heic/.heif name) and converted to JPEG inside the app on macOS, Windows and Linux. The chip shows "Converting…" while this runs, the file is renamed from `photo.heic` to `photo.jpg`, and the chip notes that it was converted. The JPEG is upright (the rotation stored in the file is applied) and carries none of the original metadata, so the GPS location and other EXIF data are not sent. If a file has several images (bursts, Live Photos), the primary image is used. If a HEIC file is damaged or uses a variant the converter cannot decode, a notice says "Couldn't convert photo.heic. Try exporting it as JPEG from Photos." and the file is not attached.

Up to 10 attachments and 20 MB in total per message. Files with NUL bytes (binary files), empty files and other formats (Word, Excel, archives, audio, video, AVIF) are refused with a message above the input. The same limits are checked again in the main process.

Provider behavior:
- **Claude (Anthropic)**: images and PDFs are sent as native image and document blocks. Claude accepts at most 32 MB per request, and earlier attachments in a chat are sent again with every turn, so start a new chat if a long chat with many large files is refused.
- **Ergo / Bedrock**: images and PDFs are sent as Converse image and document blocks. Not every Bedrock model accepts them; if the model refuses, the chat says "This model doesn't accept images/PDFs. Choose a different model or remove the attachment." PDFs above 4.5 MB (and PDFs beyond the newest five in a chat) are sent as extracted text instead.
- **Local models**: images are sent as `image_url` parts, which needs a vision-capable model; if the server rejects them the chat says so. PDFs are never sent as files: their text is extracted in the app and inlined like a text file (100 KB limit). A scanned PDF has no text layer, so a local model cannot read it, and the chat tells you when that happens.

Attachments are saved with the chat (in the chat's JSON file under the app's data folder), so chats with many large files take more disk space. Attached content is treated as untrusted data, like tool output.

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
- Content from files, attachments, web pages and tools is treated as untrusted data.
- Attachments are read only from files you drop, pick or paste; the window never passes file paths to the main process. Types, sizes and counts are validated in the main process as well, and file contents are never written to logs.

## Download

Installers for macOS (Intel and Apple silicon), Windows and Linux (AppImage, .deb) are attached to each
[GitHub Release](https://github.com/highpower-security/ErgoChat/releases). Builds are currently unsigned:

- **macOS:** right-click the app and choose Open the first time (or run `xattr -dr com.apple.quarantine "/Applications/Highpower ErgoChat.app"`).
- **Windows:** SmartScreen may warn; choose More info, then Run anyway.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
