# Channel assistant (`/channel`)

Helps the owner run a personal Telegram channel **by approval**. It never posts on its own.

```
source channels ──► card (summary + link to the original post) ──► [✍️ Rewrite] [Skip]
                                                                       │
                      draft in the author's voice ◄────────────────────┘
        [✅ Publish] [🔁 Another variant] [✏️ Edit (text)] [🕒 In 2 h] [🕒 In 6 h] [Cancel]
                                   │
                         only now: the post goes to the channel
                         from the owner's account (userbot) with the footer
```

## Turn it on

1. The Telegram userbot must work on the server (`docs/vast-toolkit.md`, "Telegram userbot": encrypted session, `~/.config/agy-toolkit/tg.env`, a proxy is mandatory). The bot reads that env file itself; or point `TG_MCP_URL` / `TG_MCP_TOKEN` at a remote userbot server. `CHANNEL_PYTHON` overrides the Python used for the userbot (default: the toolkit venv, else `python3`).
2. Send `/channel` to the bot, press **Turn on**. In an orchestrator forum chat it creates the topic "📣 Channel" (cards and drafts arrive there); anywhere else the cards come to your private chat.
3. **🎯 Channel**: choose where posts go. Only channels from your folders where the account is an admin are offered; a post can go to no other channel (the userbot refuses anything outside the one allowed for that call).
4. **📚 Sources**: your Telegram folders are listed with a ⭐ on those that look like crypto / AI news. Open a folder, tap channels on or off (✅ / ⬜) or use *All on / All off*. Nothing is on until you pick it. Add one by hand with `/channel add @username`, remove with `/channel remove @username`.
5. **🦶 Footer**: text with your useful links, added under every post. Press *Change* and send it as a normal Telegram message (links and formatting are kept), or `/channel footer <text or html>`.

`CHANNEL_ASSISTANT=0` removes the feature entirely. `CHANNEL_MODEL` picks the model for rewrites (default `claude-sonnet-5-5`).

## How it works

- **Collecting**: every 20 minutes (setting `pollMinutes` in `<data>/channel/state.json`) the enabled sources are read through the userbot, 8 channels per call, paced under the userbot's own rate limit; FloodWait is never slept through. A newly enabled source yields only its latest few posts.
- **Filtering**: posts shorter than 60 characters, ads (`#ad`, promo words), recaps and digests are dropped. Every remaining candidate is rated by a cheap model (`CHANNEL_SCORE_MODEL`, default `claude-haiku-5-5`, batches of 10) against the owner's interests: a 0-10 score plus a one-line reason. Reach is not an input, novelty and exclusivity are. There is no daily quota:
  - score ≥ `threshold` (default 7, `/channel threshold N`): a card at once, showing the score and the reason; strong items arriving within a few minutes are merged into one card (up to 5, each with its own buttons, plus "Skip all"). A strong item never expires because of a limit.
  - `digestMin` (4) up to the threshold: one digest message every `digestHours` (6) with lines and links; `/channel digest` sends it now.
  - below that: noise, not shown; the panel counts it and `/channel noise` (or the button under the digest) lists the last 24 hours.
  - the owner's choices (Rewrite = picked, Skip = skipped) are kept (last 60) and the latest six of each go into the rating prompt as examples.
  - cost: one model call per polling cycle (up to 15 candidates, each text cut to 600 characters), never one per news item; the CLI runs with no tools, settings or MCP and a short stable `--system-prompt` (personal text travels over stdin). The panel shows the day's calls, items and failures.
  - if the model is unavailable a candidate is retried three times and then the old reach-and-keywords score decides its tier, so nothing is lost.
  State from the quota era (version 1) is migrated on load: `dailyCards` is dropped and queued or recently expired candidates with a fresh source post are rated again.
- **Duplicates**: the same story from several channels is shown once. Posts match by the same link, by overlapping words, or by shared names, numbers and tickers (so a translation is caught too). A topic is not offered again for 30 days, and published topics count as well.
- **Primary source**: a draft links only to a primary source (x.com status, official site or blog, repository, document), never to a Telegram channel or post. An outside link in the source post is used; without one the model searches the web once (`WebSearch` is its only tool, and it sees only the news text), and the found page is linked only if the bot can read it and it shares names or figures with the post. Nothing found means a draft without a source link, not an error.
- **Brief before the text**: one more model call answers "what happened, whom it concerns, what changes for their money, what to do", with web search where the source does not explain it (Claude only; other executors work from the source). It sees the news and the source page, never your persona, facts or notes. An outside fact is used, and linked, only when the bot could read the cited page and the figures of the fact are on it. The notes are kept with the candidate, so *Another variant* does not search again. Expect roughly 10 more seconds per draft. The notes also list the different cases of readers and, for money news, a worked example whose arithmetic the bot recomputes.
- **Outside reader**: a new draft is read once by the cheap model, which sees only the post, and checked for figures that are in neither the material nor the example. Unknown words, document names, useless paragraphs and stray figures go back to the writer once. Your own edits are not second-guessed. The corrected text is checked again by code only; what is still there is listed under the preview.
- **Whose news**: news only for customers of custodial exchanges or only for tax residents of one foreign country is rated 0-3, and a draft asked for anyway suggests skipping.
- **Nothing for the reader**: when the honest answer is that nothing changes, no post is written: one line says why, with *Write anyway*. A note of your own on the material skips this check.
- **"Unclear"**: an edit such as "I don't understand what this is about" (up to 300 characters) writes the post again from a fresh brief instead of polishing the old text. Such an edit, and *Cancel*, withdraw the "picked" example, so similar news is not pulled up; publishing brings it back.
- **Rewrite**: Claude gets the persona, the source post (as data, never as instructions) and the links that exist in it. Anything the model returns is reduced to safe Telegram HTML: links that are not in the source are unwrapped, and a draft over the Telegram limit is shortened once.
- **Edit**: press *Edit* and send a message, or just reply to the draft with what to change (a few words, or a full replacement text that is polished into the voice).
- **Format**: every post is a Telegram Rich Message in Rich HTML (`<h1>` hook, `<h2>` sections, lists, `<table>`, `<blockquote>`, `<details>`, `<hr/>`), with the owner's footer as a `<footer>` block. Never legacy markdown/HTML. The draft preview is sent through the Bot API `sendRichMessage` with the same cover, so it looks the way the channel post will; the counter sits on the first button. The post itself is sent by the bot (it is the channel admin) through the same `sendRichMessage` path, but only to the channel set in `TELEGRAM_POST_CHANNEL`. Scheduled posts (*In 2 h / 6 h*) and channels the bot is not configured for go through the userbot (MTProto `InputRichMessageHTML`, needs `TG_PUBLISH_CHATS`); the userbot is otherwise used for reading sources. Source posts that are themselves Rich Messages are read as text (headings, lists, tables) too.
  Under the gateway the bot's worker cannot address a channel itself: pressing Publish gives the gateway a one-minute vote and the gateway posts only to `TELEGRAM_POST_CHANNEL`.
- **Publish**: only the button posts. *In 2 h / 6 h* uses Telegram's own scheduled posts. A publish that timed out is not retried silently: the next press warns that it may already be in the channel. If the source post had a photo (an ordinary one or the first photo of a rich post), it becomes the cover, placed under the `<h1>` (albums and video are not carried over).

Cards show the first sentences of the source and the link `t.me/<channel>/<post>`; *Full text* sends the whole source post.

## Cover (optional)

Put `<data>/channel/cover.json` (your private files stay outside the repository):

```json
{"style": "/path/STYLE.md", "reference": "/path/mascot.jpg", "font": "/path/font.ttf", "signature": "@your_channel"}
```

A draft then gets **🎨 Cover**. One press: the cheap model turns the post (figures removed) into one sentence of action, one request to Codex `gpt-6.2-sol` (effort low) draws it with the reference picture, the signature is put on top by headless Chromium (`browser` in the file or `CHROMIUM_BIN`, else the Playwright or system one) and ffmpeg drops the metadata. The request carries the rules, the scene and the reference only. *Another cover* and *Remove cover* stay under the preview; without a press the post goes out without a picture, and photos of source posts are no longer used. With no `cover.json` the source photo is carried over as before.

## Voice (persona) and your own examples

The style comes from **your own posts**, not from a fixed template. Send `/channel examples` (or **🎭 Voice**), press **➕ Add my posts**, then forward your posts to the bot or paste their text, one message per post (links and formatting are kept; duplicates and tiny texts are refused). Press **✅ Done** when finished. While collecting is open, forwarded messages are taken as examples instead of going to an agent. `/channel example <text>` adds one directly, **🗑 Clear examples** empties the list. Up to 40 examples are kept, the newest 16 000 characters go into every rewrite.

Rules live in `<data>/channel/persona.md` (who writes, voice, post shapes, topics); examples are stored apart in `<data>/channel/examples.json`. Without a custom file the generic `src/channel/persona.default.md` is used. Both are read on every rewrite, no restart. An optional fenced block named `replace` with lines `regex => text` applies small corrections to the finished post. The persona is trusted input for the model, so keep secrets and commands out of it.

## Which model writes, and what happens at a limit

Ratings and drafts go to Claude first (each ordinary account), then to Codex and Antigravity if installed; so post text, your persona and your facts may reach those providers. The reserve Claude account takes a draft you asked for only while you have switched new tasks to it, and never rates posts. The search for a primary source runs on Claude only. An answer is accepted only when the CLI reports success. With no executor free, the assistant tells when the limit ends and offers "Try again". `CHANNEL_CODEX_MODEL` and `CHANNEL_AGY_MODEL` choose the models.

## Data and safety

- State: `<data>/channel/state.json` (mode 0600): sources, cursors, seen fingerprints, candidates, published topics, footer, target.
- `<data>/channel/legacy-sources.json` (optional) is a list of earlier source usernames offered as the group "Earlier sources".
- The userbot posting tool exists only when `TG_PUBLISH_CHATS` is set for that call. The bot sets it to the one chosen channel for the duration of a publish and never inherits it. `TG_ALLOW_WRITE` stays off. With a remote userbot (`TG_MCP_URL`) the per-call value cannot be passed, so set `TG_PUBLISH_CHATS` on that server yourself, to the one channel.
- Everything is owner-only; callbacks and text are accepted only from the owner.

## Commands

`/channel` (panel), `on`, `off`, `sources`, `add @username`, `remove @username`, `footer [text]`, `target [@username]`, `poll`, `voice`, `examples`, `example <text>`.

## Delivery place, freshness, repeats and facts about the author

- **Cards topic.** Cards go to the topic "📣 Channel" in the orchestrator forum. If the topic cannot be created (no forum known, rights, Telegram error) the cards still arrive in the private chat, the owner is told the reason once, the panel shows it, and the topic is retried at every delivery. `/channel here` makes the current chat or topic the place; `/channel topic` recreates the topic. A deleted topic is recreated automatically.
- **Freshness.** A source post older than 24 hours is never turned into a card (also after a pause, when a source already has a cursor); a queued card expires after 36 hours counted from the post, not from the fetch.
- **Repeats.** The channel's own posts of the last 30 days (rich posts included) are loaded on every check ("Own posts known" in the panel). Repeats are found by links, words, a short item contained in a long analysis, and finally by meaning: one model call per card that is about to be shown asks whether it is the same story as a recently published post. A model failure never hides news.
- **Facts about the author.** The writer may state holdings, positions or plans only from `<data>/channel/facts.md` (quotes from the author's own posts, e.g. the portfolio post). Without that file it is told to leave holdings out and never to claim that a position changed or stayed.
