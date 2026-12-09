# AskAI protocol

AskAI is represented by two separate lanes:

- `askai`: deprecated `browser-handoff` for `https://askai.free/`, with no executable models.
- `askai-api`: `official-api`, available only with a Pro/Max API key and an official base URL supplied through `ASKAI_API_BASE` or plugin configuration.

The API adapter is OpenAI-compatible and uses `/models` and `/chat/completions` relative to the configured base URL. No guessed API hostname, private web-chat endpoint, session cookie, challenge token, or browser automation is used. Missing endpoint configuration fails closed.

Do not infer `/api/chat`, session cookies, fingerprints, or SSE shapes from browser traffic. The anonymous web chat remains browser-only until AskAI publishes or grants written permission for automation.
