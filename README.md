# GlassMind

Open-source cross-platform invisible AI overlay — three separate inputs (screen, mic, system audio) into an LLM. A GlassMind copilot for meetings and coding problems.

## Features

- **Screen + Audio Context**: Captures screen, microphone, and system/meeting audio into the assistant.
- **Multiple LLM Providers**: Supports OpenAI, Anthropic, Google Gemini, and local models (e.g., Ollama).
- **Speech-to-Text**: Streaming and batch transcription support (Deepgram, OpenAI Realtime, Gemini, local Whisper).
- **Live Insights & Transcripts**: Real-time transcript window and glanceable insight cards during meetings/interviews.
- **Session History & Google Calendar**: Local session storage and optional Google Calendar integration.

## Running Locally

Launch `GlassMind.exe` on Windows, or run the Electron app from `resources/app`:

```bash
cd resources/app
npm install
```

## License

GPL-3.0-or-later
