# AskAI protocol

AskAI is represented by two separate lanes:

- `askai`: deprecated `browser-handoff` for `https://askai.free/`, with no executable models.
- `askai-api`: `official-api`, available only with a Pro/Max API key. The documented default base URL is `https://askai.free`; `ASKAI_API_BASE` remains an override for an approved compatible deployment.

The API adapter is OpenAI-compatible and uses `/v1/models` and `/v1/chat/completions` relative to the configured base URL. AskAI currently documents non-streaming responses, so the adapter sends `stream: false` even if a client requests streaming. No private web-chat endpoint, session cookie, challenge token, or browser automation is used. An explicit override is accepted only when the operator has an approved compatible endpoint.

Do not infer `/api/chat`, session cookies, fingerprints, or SSE shapes from browser traffic. The anonymous web chat remains browser-only; it is separate from the documented Pro/Max API.
