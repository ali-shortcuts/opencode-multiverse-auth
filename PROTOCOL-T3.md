# T3 Chat protocol

T3 Chat is registered as `t3-chat` with `kind: browser-handoff` and `executable: false`.

The plugin does not log in, inspect cookies or sessions, reverse-engineer private endpoints, or automate the website. The only supported action is opening `https://t3.chat/` in the user's browser. The provider exposes no executable models and returns `BROWSER_ONLY` for programmable chat attempts.

If T3 publishes a documented API and developer contract, add a separate official adapter rather than routing credentials through the website session.
