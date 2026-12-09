# Gemma models via OpenRouter

`gemma-openrouter` is an `upstream-alias`, not a bridge to GemmaAI.online. It reuses the OpenRouter API key, transport, and live model metadata, then exposes only IDs beginning with `google/gemma-` or upstream metadata explicitly identifying Gemma.

No GemmaAI.online session, cookie, private endpoint, or web-chat protocol is accessed. If OpenRouter returns no matching models, the provider remains empty rather than inventing a fallback catalogue.
