# OpenRouter Protocol

The adapter uses `https://openrouter.ai/api/v1`, `GET /models`, and `POST /chat/completions` with `Authorization: Bearer <OPENROUTER_API_KEY>`.

It sends `HTTP-Referer` and `X-OpenRouter-Title` attribution headers. Model metadata is mapped from context length, supported parameters, input modalities, and pricing. Free models are retained when returned by the live catalogue; bundled fallback entries are only used when the catalogue is unavailable.

This is the supported API route for GemmaAI-like models. The plugin does not automate GemmaAI's undocumented web chat.
