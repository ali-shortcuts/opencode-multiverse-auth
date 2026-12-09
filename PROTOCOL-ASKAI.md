# AskAI.free Protocol

Status: **INCOMPLETE / research-only**.

The public website exposes a user-facing chat and links to an API/CLI, but this repository has not been given an authorized developer credential or a published protocol for the anonymous web chat. The adapter therefore fails closed with `PROTOCOL_UNKNOWN` and sends no automated request.

Do not infer `/api/chat`, session cookies, fingerprints, or SSE shapes from browser traffic. Implement an adapter only after AskAI.free publishes or grants written permission for the exact API, authentication, request body, response format, rate limits, and terms of use.

The supported alternative for models advertised by third-party aggregators is a documented provider such as OpenRouter, using the user's own API key.
