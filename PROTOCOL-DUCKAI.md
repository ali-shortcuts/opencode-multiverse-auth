# Duck.ai Protocol

Status: **browser-only**.

Duck.ai's official page confirms that the service can be used without an account. The official DuckDuckGo privacy and terms page also states that interfering with safeguards, circumventing rate limits, or automated querying is prohibited.

Accordingly, this plugin exposes `DuckAIPlugin` as an anonymous browser-handoff provider with model hints, but it does not call private Duck.ai endpoints, execute VQD challenge code, fingerprint a browser, use Playwright to extract tokens, or bypass rate limits. A chat request returns `BROWSER_ONLY` and instructs the host to use the browser action instead.

Sources:

- https://duck.ai/
- https://duckduckgo.com/duckai/privacy-terms
