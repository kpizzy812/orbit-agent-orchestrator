# Orbit orchestrator style

In the Telegram Mini App, open the conversation with the orchestrator → settings → "Orchestrator style". Cofounder (the default) emphasizes decisions and risks, Chill emphasizes free-form conversation. The choice is saved on the server and applies from the next request to the leader in Telegram, WebRTC and Siri. An external call link does not grant the right to change the setting. Permissions, business rules and approvals do not depend on the style.

On startup the bot tries to create `SOUL.md` in the data directory from `SOUL.default.md`, without replacing an existing file. Edit only the local copy. It is trusted text for the model, not a secrets store: do not put personal data, keys or commands in it. Put the most important things first. Changes are picked up the next time the context is built, without a restart.

Format: a regular UTF-8 file up to 64 KiB, without links. If it is empty, corrupted or unavailable, the template is used, then the built-in text. The whole style block, together with the mode, is limited to 4000 characters for text and 560 for voice and Siri.
