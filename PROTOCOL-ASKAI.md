# AskAI.free API Protocol

Status: **supported documented API**.

The plugin uses AskAI.free's published OpenAI-compatible API. It is separate from the anonymous website chat and requires an API key issued to an eligible paid Pro or Max account after payment clears and email verification.

- API origin: `https://askai.free/v1`
- Models: `GET /models`
- Chat: `POST /chat/completions`
- Authentication: `Authorization: Bearer sk_askai_…`
- Streaming: not supported upstream. The adapter sends `stream: false`; if the host requests a stream, it buffers the completion and emits OpenAI-compatible SSE only after the full response arrives.
- Tool calling: not advertised by the API documentation; the adapter rejects requests with tools rather than claiming support.
- Model availability: only entries whose live API response does not mark `available: false` are shown.
- Service limits: AskAI documents 60 requests per minute and 2,000 per hour per key. Input/output ceilings depend on the paid plan; the service may clamp output tokens.

The API key is pinned to the documented AskAI origin and is never sent to an options-supplied host. Do not use the web site's anonymous chat through browser automation or infer private endpoints from browser traffic.

References: [API documentation](https://askai.free/api), [CLI documentation](https://askai.free/cli), [terms of service](https://askai.free/terms-of-service).
