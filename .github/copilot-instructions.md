# GlassMind — Repository Instructions for Coding Agents

## Project Structure

- `GlassMind.exe` — Prebuilt Electron executable for Windows.
- `resources/app/` — Electron application source:
  - `main.js` — Main process, window management, global shortcuts, IPC handlers, screen/audio capture coordination.
  - `preload.js` — Context-isolated IPC bridge (`window.cue`).
  - `package.json` — App metadata and Node/SDK dependencies (`@anthropic-ai/sdk`, `@google/genai`, `openai`, `ws`, `lucide-static`).
  - `renderer/` — Overlay, Home, Insights, and Transcript UI (`index.html`, `home.html`, `insights.html`, `transcript.html`, `renderer.js`, `styles.css`).
  - `src/` — Backend modules (`llm.js`, `prompts.js`, `stt.js`, `stt-streaming.js`, `store.js`, `sessions.js`, `google.js`, `insights.js`, `screen.js`, `vad.js`, `watcher.js`, `whisper-launcher.js`).

## Conventions & Verification

- Keep `resources/app/node_modules` out of manual edits unless updating dependencies via `npm`.
- Do not commit API keys, OAuth client secrets, or user data files.
- Verify JavaScript changes with `node --check` on modified files and validate `resources/app/package.json`.
