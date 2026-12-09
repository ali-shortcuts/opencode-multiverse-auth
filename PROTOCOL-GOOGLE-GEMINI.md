# Google Gemini API Protocol

Status: **supported documented API**.

The `google-gemini` provider uses Google's official OpenAI-compatibility endpoint at `https://generativelanguage.googleapis.com/v1beta/openai`. Users supply their own Google AI Studio API key. The adapter pins the origin and paths so a key cannot be redirected to a custom endpoint.

Model discovery uses `GET /models`; chat uses `POST /chat/completions`. The live model list is account-specific. The provider does not bundle guessed model names. If Google's model catalogue includes a Gemma model for the key and region, it appears in Magpie; the plugin does not connect to GemmaAI online itself. Gemini's documented compatibility surface supports streaming and function calling, though exact model capabilities vary and should be confirmed from the live catalogue and Google documentation.

Use the same Google API key and usage policies as the official Gemini API. Do not paste it into prompts or commit it to configuration files.

References: [Google OpenAI compatibility](https://ai.google.dev/gemini-api/docs/openai), [Google API key setup](https://aistudio.google.com/apikey), [Google usage policies](https://ai.google.dev/gemini-api/docs/usage-policies).
