# Content topic

Finished reels wait in a "🎬 Content" topic of the orchestrator's forum group. The topic is created by the first reel. It needs `/orchestrator on` in a group with topics; the bot must be an administrator with the rights to manage topics, pin messages and delete messages.

One reel is one pack: video and cover RU, video and cover EN, every description and pinned comment as its own message (a tap copies the text), then the files to publish, and the card with buttons last. The video is for watching in the topic; the file (📎, one per language) is for downloading and publishing: Telegram delivers it as a document, byte for byte. A press marks a platform with the time, a second press takes the mark back. Only the owner can press.

When every platform is marked, or after "Will not publish", the pack waits a minute with a "Bring back" button, then its messages are deleted and the card becomes one line. Files on disk are never touched. The pinned summary shows, per project, what is next, what is half published and the stock, counted as one untouched reel a day. Reels with a date come first, in date order, then the rest in the order they were added.

## The tool

`orchestra_content` over MCP, or JSON on stdin of `node scripts/orchestra-call.mjs` with `"action":"content"`. Only the orchestrator may call it.

| op | fields |
| --- | --- |
| `add` | `title`, `video_ru` and/or `video_en`; optional `cover_ru`, `cover_en`, `description_ru`, `comment_ru`, `description_en`, `comment_en`, `file_ru`, `file_en` (the original to publish, when the video of that language is itself a smaller copy), `project`, `date` (YYYY-MM-DD), `platforms` (1 to 8 names; default Insta and TikTok for each language that has a video) |
| `list` | packs, marks with times, stock; with `id` also the texts and paths |
| `edit` | `id` and the fields to change; an empty string removes an optional one. A changed file sends the messages below it again, a changed text is edited in place |
| `files` | sends the files to packs made before the files existed (`filesMissing` in `list`): one `id`, or without it every pack that waits whole. Of the other messages only the card is sent again. Such a pack also gets them at its next `edit` |
| `remove` | `id`: takes the pack out of the topic |
| `resume` | `id`: go on after a failure; for an unconfirmed message also `arrived` and `message` (its link) |

```json
{"action":"content","op":"add","project":"demo","title":"Hydrant","video_ru":"/path/to/projects/reel/ru.mp4","cover_ru":"/path/to/projects/reel/ru.jpg","description_ru":"Does it fall?","date":"2027-01-04"}
```

`add` answers at once and sends in the background. Adding a reel with the same video, or the same title in the same project, makes no second pack; after a failure it goes on from where it stopped.

Marks come to the orchestrator as a quiet turn: one event for everything pressed until a minute has passed without a press. Whatever that turn answers is not shown in the chat. A mark taken back earlier is not reported at all, one taken back later is reported as removed. Failures of delivery arrive the same way.

## Limits

- Files must be inside the projects folder and outside private projects. A cover may be up to 9 MB; Telegram shows it as a photo and may scale it down.
- A file of up to 47 MB (45 MiB) is sent untouched; give the tool the original export, not your own smaller copy. Above that the bot makes a copy of about 46.5 MB: same resolution and frame rate, x264 `slow` in two passes, the sound copied. The caption says so with both sizes: "almost the original, 46 MB of 120", or "a compressed copy of a long video" when less than 0.1 bit per pixel is left (about a minute of 1080p at 30 frames). The same copy serves as the video to watch. The original is only read. If a copy of watchable quality does not fit, the pack stops with the reason and the rest of the topic goes on.
- A new file or copy is made ready before the message it replaces is deleted: when that fails, the pack keeps what it has and its buttons work.
- When Telegram does not answer (a timeout, a restart in the middle of an upload), nobody knows whether the message arrived. The bot does not send it again; the pack waits for `resume` with `arrived` true or false.
