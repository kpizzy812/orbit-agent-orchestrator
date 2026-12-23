# Voice setup

The owner turns voice on in Telegram, without touching the server: private chat with the bot → `/settings` → **🎙 Voice**.

| What | Needs | Price |
|---|---|---|
| The bot understands voice messages | Groq key: <https://console.groq.com/keys> | Free plan is enough for personal use (daily limits apply) |
| The bot answers by voice (🔊 Listen, `/voice`) | Fish Audio key: <https://fish.audio/app/api-keys> | See the Fish Audio plans |

1. Open the link, sign in, create an API key and copy it.
2. Tap **Paste the … key** and send the key as a normal message.
3. The bot deletes the message, makes one real test request, saves the key and turns voice on at once. No restart.

A Groq key sent on its own while recognition is off is recognized as a key too: it is deleted and never reaches an agent.
Fish speaks with its default voice; **Choose a Fish voice** accepts a link to a voice page or its ID.

## For agents: how to help a user

- "Voice messages do not work" almost always means there is no Groq key. Point the user to the three steps above.
- Never ask for a key in the conversation, never put it in a command, file or log, do not edit `.env` and do not open the key file. Only the settings screen takes keys.
- Keys are accepted only in the owner's private chat with the bot, not in groups.
- Messages of the settings screen: *did not accept this key*: copied incompletely or revoked; *refused access*: no permission for speech or the provider does not serve this server's location; *no credit*: top up the account; *could not reach*: a network problem on the server.
- No Groq key at all is also fine when the Antigravity or Gemini CLI is installed and signed in: the bot asks it to transcribe, more slowly.
- "🔊 Could not voice this reply" or long recordings failing: check that `ffmpeg` is installed on the server.
- A private project never uses voice: speech services are in the cloud.

## Where the keys are

`voice.env` in the bot's data folder (`data/` of a self-hosted install; the user's own data folder for a hosted client), mode 0600, ignored by git, refused by file sending. Keys are kept in the bot process and are not passed to agent CLIs. An agent that runs as the same system user could still read the file, as with `.env`: use a separate key with a spending limit.

A key saved in the bot wins over `STT_API_KEY`, `FISH_API_KEY` and `FISH_VOICE_ID` from `.env`; **Remove** deletes the saved one and the `.env` value works again. A hosted client uses only their own keys.

**Docker.** `docker-compose.yml` mounts `./data` from the host, so the keys survive `docker compose up --build`, an update and a recreated container. With your own compose file or `docker run`, keep a volume on `/opt/orbit/data`. The image includes `ffmpeg`.
