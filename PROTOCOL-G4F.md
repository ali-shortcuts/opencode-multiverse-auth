# G4F Provider Protocol

Verified against the public G4F API documentation.

- Public Groq lane: `https://g4f.space/api/groq`
- Public Pollinations lane: `https://g4f.space/api/pollinations`
- Hosted key lane: `https://g4f.space/v1`

Each base URL supports `GET /models` and `POST /chat/completions` with an OpenAI-compatible schema. Public lanes must not receive an Authorization header. The hosted `/v1` lane uses `Authorization: Bearer <key>`.

The plugin does not retry chat HTTP statuses. `429` and `5xx` are passed through so Magpie can apply its normal provider policy.
