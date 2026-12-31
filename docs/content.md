# Content topic

Finished reels wait in a "🎬 Content" topic of the orchestrator's forum group. The topic is created by the first reel. It needs `/orchestrator on` in a group with topics; the bot must be an administrator with the rights to manage topics, pin messages and delete messages.

One reel is one pack: video and cover RU, video and cover EN, every description and pinned comment as its own message (a tap copies the text), and the card with buttons last. A press marks a platform with the time, a second press takes the mark back. Only the owner can press.

When every platform is marked, or after "Will not publish", the pack waits a minute with a "Bring back" button, then its messages are deleted and the card becomes one line. Files on disk are never touched. The pinned summary shows, per project, what is next, what is half published and the stock, counted as one untouched reel a day. Reels with a date come first, in date order, then the rest in the order they were added.

## The tool

`orchestra_content` over MCP, or JSON on stdin of `node scripts/orchestra-call.mjs` with `"action":"content"`. Only the orchestrator may call it.

| op | fields |
| --- | --- |
| `add` | `title`, `video_ru` and/or `video_en`; optional `cover_ru`, `cover_en`, `description_ru`, `comment_ru`, `description_en`, `comment_en`, `project`, `date` (YYYY-MM-DD), `platforms` (1 to 8 names; default Insta and TikTok for each language that has a video) |
| `list` | packs, marks with times, stock; with `id` also the texts and paths |
| `edit` | `id` and the fields to change; an empty string removes an optional one. A changed file sends the messages below it again, a changed text is edited in place |
| `remove` | `id`: takes the pack out of the topic |
| `resume` | `id`: go on after a failure; for an unconfirmed message also `arrived` and `message` (its link) |

```json
{"action":"content","op":"add","project":"demo","title":"Hydrant","video_ru":"/path/to/projects/reel/ru.mp4","cover_ru":"/path/to/projects/reel/ru.jpg","description_ru":"Does it fall?","date":"2027-01-04"}
```

`add` answers at once and sends in the background. Adding a reel with the same video, or the same title in the same project, makes no second pack; after a failure it goes on from where it stopped.

Marks come to the orchestrator as a quiet turn: one event for everything pressed until a minute has passed without a press. Whatever that turn answers is not shown in the chat. A mark taken back earlier is not reported at all, one taken back later is reported as removed. Failures of delivery arrive the same way.

## Limits

- Files must be inside the projects folder and outside private projects. A cover may be up to 9 MB; Telegram shows it as a photo and may scale it down.
- A video over 45 MB goes as a compressed copy (`ffmpeg`), the caption says so and gives both sizes. The original is only read. If a copy of watchable quality does not fit, the pack stops with the reason and the rest of the topic goes on.
- When Telegram does not answer (a timeout, a restart in the middle of an upload), nobody knows whether the message arrived. The bot does not send it again; the pack waits for `resume` with `arrived` true or false.
