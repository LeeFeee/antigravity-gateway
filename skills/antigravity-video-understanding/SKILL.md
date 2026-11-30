---
name: antigravity-video-understanding
description: Analyze a local video through an existing Antigravity Gateway by uploading it and sending native input_video content. Use when the user asks an agent to inspect, summarize, explain, or answer questions about a video with this gateway.
---

# Antigravity Video Understanding

Use the bundled script instead of extracting frames first. It uploads the video through the gateway Files API, submits the returned file ID to Chat Completions as native `input_video`, prints the model's answer, and removes the temporary gateway upload after completion.

```bash
python3 scripts/analyze_video.py "/absolute/path/video.mp4" \
  --prompt "Analyze this video and answer the user's question." --verbose
```

Run the bundled script from this skill's directory using its absolute path. It resolves the calling client's active gateway URL and credential from the tool environment and the client's existing session/provider configuration. It supports Claude Code CLI, Hermes, Codex CLI, Pi and dsh. This lookup is read-only. The video model defaults to `gemini-4-hydrogen-high`, independently of the conversation model.

Use the normal command above first. Let the script resolve credentials internally. Never print configuration files or keys, put a resolved key into a command, or change the client's settings to run this skill. `--verbose` reports the selected gateway, video model and temporary-upload cleanup status without credentials.

Explicit overrides remain available:

- `--base-url` / `ANTIGRAVITY_GATEWAY_BASE_URL` and `--api-key` / `ANTIGRAVITY_GATEWAY_API_KEY` select an explicit connection. Prefer an environment variable for the key. Credentials from the current client may only be reused for that same gateway address.
- `--client claude|hermes|codex|pi|dsh` identifies the calling client if its runtime markers are unavailable.
- `--model` or `ANTIGRAVITY_GATEWAY_MODEL` overrides the default `gemini-4-hydrogen-high` video model when the user requests another model.

If the active connection cannot be determined, report the script's diagnostic. Ask for the intended gateway connection instead of choosing another client's credentials or assuming localhost.

Pass the user's complete question through `--prompt`. The video may be local even when the gateway is remote because the script uploads its bytes first. Treat stdout as the final model answer. Report stderr to the user if the gateway rejects the media; do not silently replace native video understanding with frame extraction.

Use `--keep-upload` only when the returned file ID must be reused in another request.
