# Orbit: дополнительные возможности

[Быстрый старт](../README.md) · Пути в командах указаны от корня репозитория.

## Поддерживаемые агенты
Переключение в 1 тап через `/agent` (или `ag -a <агент>` в терминале):
- **Antigravity (`agy`)** — текст, ГС (нативно), картинки, файлы, выбор модели и effort, подхват чатов и истории из `tmux`/компа
- **Claude Code (`claude`)** — текст, картинки, ГС (авторасшифровка через `agy`/`gemini`), выбор модели
- **Codex CLI (`codex`)** — текст, картинки (`--image`), ГС (авторасшифровка через `agy`/`gemini`), выбор модели
- **Codex через MCP-мост Claude Code** — отдельная экспериментальная функция. Для новых пользователей выключена; доступна только после настройки и авторизации Claude Code и подтверждения рисков в личном чате: `/agent` → «Codex в Claude Code». Claude может передать Codex запросы и данные проекта в другой сервис, возможны отдельные расходы, а генерация изображений записывает PNG. Доверенный root-администратор сохраняет прежнее состояние «включено» при настроенном Claude Code. Прямой выбор `/agent codex` от этого переключателя не зависит.
- **Gemini CLI (`gemini`)** — текст, ГС (нативно), картинки, файлы, выбор модели
- **Любой свой CLI** — через опциональный файл `agents.custom.json`

## Возможности
- **Личный режим:** доступ только по `OWNER_ID` (группа тоже поддерживается, но её участники могут видеть ответы). **Общий режим:** доступ только перечисленным Telegram ID, каждому — отдельный Linux-пользователь и личный чат.
- **Параллельная работа и Топики (Форум; только личный режим):**
  - Создай приватную группу с темами (Topics), добавь бота админом с правом «Управление темами» и введи `/sync` — бот сам создаст отдельный топик для каждого проекта.
  - Каждый топик хранит свой проект, агента, модель и чат — задачи в разных топиках (и разных проектах в личке) выполняются **параллельно**.
  - **Гибридная параллельная работа по одному проекту:**
    - Быстрая параллель прямо в том же топике: кнопка **`🔀 Параллельно здесь`** (когда агент занят) или команда **`/bg <задача>`**. У каждой сессии свой живой статус и тег `#xxxx`, а продолжить её можно простым **Reply** на ответ агента.
    - Долгая отдельная ветка: кнопка **`⚡ Временный топик`** (или `/parallel`). Внизу ответов и в меню есть кнопки **`🔒 Закрыть топик`** и **`🗑 Удалить топик`** (`/close`, `/deltopic`) — история диалога при этом остаётся в `/chats` и `/history`.
  - Если две параллельные задачи запущены в одной папке — бот предупреждает пользователя и напоминает агенту использовать отдельный `git worktree`.
- **📍 Сейчас (`/now`, прежнее `/inbox` тоже работает):** все сессии на одном экране, сверху то, что ждёт тебя.
  - 🔴 *Ждут тебя*: согласования, открытые вопросы и запросы прав от CLI, ответы, которые кончаются вопросом, упавшие запуски, паузы по лимиту с кнопкой. 🟢 *В работе*: идущие сессии, их время, аккаунт и очередь. ⏳ *В очереди*: ещё не начатые задачи и причина у каждой (лимит аккаунта и время сброса, впереди тяжёлая задача, мало остатка лимита, мало места на диске, предыдущая задача этого же чата). ⏸ *На паузе из-за лимита*: продолжат сами. 📬 *Новые результаты*: ответы, на которые ты ещё не отреагировал.
  - Кнопка с номером открывает строку: в том же чате она цитирует исходный ответ, и ответ на эту карточку продолжает сессию; для топика даёт ссылку на точное сообщение. Строка закрывается, когда ты написал в сессию, открыл результат или нажал «Готово» / «Отметить результаты прочитанными». Что именно ты прочитал, Telegram ботам не сообщает.
  - В личном чате последнее сообщение «Сейчас» обновляется само (не чаще раза в 20 секунд и только при изменениях), его можно закрепить. В группе видны только её сессии, обновление по кнопке.
  - Задачи, которые раздал оркестратор, видны в разделе «В работе»; их результат получает оркестратор. Строки хранятся три дня.
  - Mini App: на вкладке «Сессии» чаты сгруппированы по проектам, работающие сверху. Чаты старше 5 дней, повторы и всё, что дальше 8 последних в проекте, лежат за кнопкой «Архив»; поиск ищет и в архиве.
- **❓ Вопросы и права агента кнопками (Claude Code и агенты на его основе):** когда вопрос задаёт сам CLI, бот показывает карточку в том же чате, а запуск ждёт.
  - У вопроса варианты идут кнопками (можно выбрать несколько, если агент разрешил), либо ответь на карточку своими словами. Запрос прав показывает точную команду: «Разрешить один раз», «До конца задачи» (только правила с карточки, в настройки ничего не пишется) или «Запретить»; ответ на карточку запрещает действие и объясняет агенту, что делать вместо него.
  - Нет ответа 60 минут, перезапуск или сбой доставки означают «не разрешено». Ответить может только владелец и один раз. Открытые карточки стоят вверху `/inbox`.
  - Фоновые, порученные, голосовые запуски и `/loop` не спрашивают. Эти кнопки не заменяют согласование пуша или деплоя: оно идёт отдельно. Codex, Gemini CLI и Antigravity в режиме, который использует бот, таких запросов не присылают.
- **🧾 Карточка-доказательство:** задача, в которой менялись файлы или запускались проверки, заканчивается карточкой с фактами, которые собрал бот, а не агент ([подробности](../specs/proof-card.md)).
  - 🟢 тесты прошли (бот видел код выхода 0, и после этого ничего не правили), 🟡 проверено частично, ⚪ не проверено, 🔴 проверка упала или ответ расходится с фактами. Ниже: изменённые файлы, проверки с кодами выхода, коммит и отправлен ли он, что никто не проверил и что нужно от тебя.
  - Кнопка исправления или запуска проверок пишет в ту же сессию, «Что изменилось» показывает патч, «Принять» только отмечает результат просмотренным: пуш, слияние и деплой она не делает.
  - Правила бота просят агентов не обрезать вывод тестов через `| tail` и `| head`: конвейер прячет код выхода, и такой запуск получает не больше 🟡.
- **📖 История сессии (`/history`):** постраничный просмотр сообщений `👤 Ты` / `🤖 Агент` (включая чаты, начатые на компе в `tmux`) + выгрузка всей истории в `.md` файл
- **⚡ Перебить на лету:** кнопка `⚡ Перебить сейчас` (или `/steer <текст>` / `>> <текст>`) прерывает текущий шаг и сразу шлёт новую инструкцию в тот же чат
- **🎛 Выбор модели и effort (`/model`):** живой список моделей из `agy models` + пресеты для `claude`/`codex`/`gemini`
- **🔗 Общие чаты с `tmux`/компом (`/chats`):** читает базу `conversation_summaries.db` Antigravity CLI
- **📝 `/diff` и `!команда`:** мгновенный `git status`/`git diff` (и выгрузка `.diff` файлом) + выполнение bash-команд через `!git log -5` без траты токенов
- **📊 `/usage`:** статистика токенов (input / output / thinking / cache) по чату, за день и за неделю
- Проброс агентских слэш-команд (`/plan`, `/compact`, `/goal`, `/boost`, `/btw`)
- Голосовые сообщения (ГС), фото/скриншоты и документы
- Пуш-уведомления в Telegram при завершении ответа в `tmux` (`src/bot/notify-hook.mjs` + `~/.gemini/config/hooks.json`)
- Интерактивный `tmux`-лаунчер `scripts/ag`

## Общий бот для команды (пилот)

[Изоляция и Mini App](tenant-security.md) · [Управление клиентами и doctor](tenant-cli.md)

Один бот и один Telegram-токен: каждый обычный пользователь получает отдельный процесс под **своим непривилегированным Linux UID**, личный `HOME`, проекты и историю. Шлюз — единственный процесс, читающий Telegram updates; токен не передаётся обычным пользователям. Для них работают **только личные чаты** (`chat.id === Telegram user ID`). Необязательный **доверенный администратор** может сохранить прежнее root-окружение, сессии и групповые топики при переходе с личного бота (см. ниже). Root-администратор имеет доступ ко всем окружениям и токену на диске; это не сквозное шифрование.

**Защита сети:** шлюз до запуска работников применяет правила `nftables` по UID (блокирует loopback, частные и link-local диапазоны, а также адреса самого хоста; исключение — DNS на `127.0.0.53:53`). Если правила установить не удалось, шлюз не стартует. Требуются root и `nft`. Правила сохраняются после остановки шлюза: это намеренный fail-closed; UID удалённого пользователя остаётся в списке блокировки до ручной очистки администратором. Это **не** полноценный сетевой sandbox: публичные внутренние сервисы, новые адреса хоста, unix-сокеты и другие сети нужно проверять отдельно. Если CLI использует локальный прокси для авторизации, заблокированный localhost потребует другой способ входа. Проверь доступ из-под каждого UID до подключения коллег.

1. Размести чистую копию репозитория в `/opt/orbit` (каталог и файлы доступны на чтение обычным Linux-пользователям; **не копируй туда личный `.env`, `data/` или ключи**). Подстрой путь в `deploy/orbit-gateway.service`, если расположение иное.
2. Создай `/etc/agy-bot` с правами `0700` и файл `/etc/agy-bot/users.json` с содержимым `[]` и правами `0600` (владелец root). Создай `/etc/agy-bot/gateway.env` с `BOT_TOKEN`, `ORBIT_INVITER_ID` и при необходимости адресом чеклиста (см. [пример](../deploy/gateway.env.example)) и правами `0600`. Не пересылай ключи CLI в Telegram и не добавляй их в конфиг шлюза.
3. Сначала останови личный экземпляр с тем же токеном; затем установи `deploy/orbit-gateway.service` как `/etc/systemd/system/orbit-gateway.service`, выполни `systemctl daemon-reload` и `systemctl enable --now orbit-gateway`. На этом этапе шлюз отвечает только на `/id`, `/setup` и `/start` от ещё не добавленных клиентов, а задачи никому не запускает.
4. Приглашать может владелец ID из `ORBIT_INVITER_ID` без создания root-воркера или доверенный root-администратор. Каждый человек получает свой Telegram ID командой `/id` боту в личку. Доверенный администратор отправляет `/invite <Telegram-ID>` боту **в личке**: шлюз создаст отдельного Linux-пользователя с приватными `HOME` и `HOME/projects`, применит защиту сети для его UID и откроет доступ без перезапуска. Не выдавай этим системным пользователям `sudo`, доступ к Docker или другим привилегированным службам.
5. Установи доступные пользователям CLI-агенты (в общем PATH, а не только в домашней папке администратора) и GitHub CLI `gh`. Приглашённый пишет `/start` в личном чате, выбирает подписку и проходит вход в CLI через бота. Для приватных репозиториев он открывает `/git`, вводит одноразовый код на сайте GitHub и использует свой GitHub-аккаунт; пароль и токен в Telegram не отправляются. Начни с 2–3 доверенных коллег и проверь доступ под каждым UID.

### Сохранить текущую root-сессию администратора при переходе

Это необязательный режим для существующего привилегированного аккаунта, не для клиентов. **До запуска шлюза** подготовь приватные (0700) системный HOME UID 0 и `projects/` внутри него. Создай приватную директорию данных (0700) и файл параметров (0600) внутри этого HOME, либо используй уже имеющиеся. Добавь в `gateway.env`:

```text
ORBIT_ADMIN_ID=<личный Telegram ID администратора>
ORBIT_ADMIN_DATA_DIR=<абсолютный путь к каталогу data>
ORBIT_ADMIN_ENV_FILE=<абсолютный путь к файлу настроек администратора>
```

Для публикаций задавай `TELEGRAM_POST_CHANNEL` именно в `gateway.env`. По умолчанию публикации запрещены.

В `users.json` добавь запись `{ "telegramId": <тот же ID>, "uid": 0, "gid": 0, "home": "<системный HOME UID 0>", "admin": true }`. Это исключение доступно только для ID из `ORBIT_ADMIN_ID`, и только для корневого аккаунта с системным домашним каталогом UID 0; прежние проекты, `state.json`, история, CLI-контекст и топики остаются на месте. Не добавляй таким образом коллег: root-работник является доверенным администратором и **не изолирован** от их данных. Токен шлюза и старый `.env` должны оставаться недоступными обычным UID. При переключении не запускай старый и новый poller одновременно.

Шлюз сохраняет Telegram offset в `/var/lib/agy-bot-gateway/offset.json` между перезапусками. Это не транзакционная очередь: при аварии прямо во время выполнения задача может выполниться повторно или не успеть завершиться. Не поручай пилотному боту необратимые операции без ручной проверки.

Проверка: администратор сверяет `systemctl status orbit-gateway`, коллега пишет `/start` боту **в личке**, выбирает свой проект через `/projects` и пробует тестовую задачу. Убедись, что им видны только их проекты и история, а другой пользователь не может прочитать их файлы. Не давай агенту доступ к корпоративным репозиториям, пока не проверишь права окружения и авторизацию CLI для каждого человека.

В общем режиме `tmux`-уведомления через `src/bot/notify-hook.mjs` пока не подключены: хук рассчитан на личный экземпляр. Интерактивные команды бота и история его сессий работают внутри своего пользователя.

**Важно:** корневой шлюз и системный администратор остаются доверенными. Изоляция не защитит пользователей от злонамеренного администратора или компрометации самого шлюза. Публикация репозитория сама по себе не запускает этот режим: установка на Сатурне — отдельное действие.

## Открытая модель на Vast (только доверенный администратор)

В личном чате или топике: `/vast coder 10`, `/vast eco 5` или `/vast max 20` (число — лимит расходов в USD; без числа $10). Бот арендует GPU в фоне и пришлёт сообщение в тот же чат после реального ответа модели. После этого текущий чат автоматически выбирает агента `vast`; следующие сообщения выполняются в уже выбранной папке проекта и собственной истории сессии. `/vast status` показывает состояние и расход, `/vast stop` прекращает аренду. Одновременно работает один пресет на весь бот. Действуют выбранный лимит расходов и предел службы 3 часа.

Репозитории в Vast-настройках не перечисляются: используется текущий `PROJECTS_DIR`, проект и worktree топика. Для новой разработки выбери общий каталог или создай папку через «➕ Проект», затем попроси агента клонировать указанный Git-репозиторий либо создать новый через уже настроенный `gh` на сервере.

Установка на сервере (администратором, после проверки кода):

```bash
python3 -m venv /opt/orbit/.venv-vast
/opt/orbit/.venv-vast/bin/pip install -r /opt/orbit/src/vast/proxy/requirements.txt
install -m 600 deploy/vast.env.example /etc/agy-bot/vast.env
# Заполни VAST_API_KEY в /etc/agy-bot/vast.env без отправки его в Telegram.
install -m 644 deploy/orbit-vast@.service /etc/systemd/system/orbit-vast@.service
systemctl daemon-reload
```

Служба не включается при загрузке системы: бот стартует её только по команде. `ExecStopPost` удаляет только инстанс с меткой `agy-vast-<preset>`; локальный Workbench с другими метками не затрагивается. При рестарте gateway ожидание готовности подхватывается из сохранённого состояния; работающая модель остаётся в отдельной systemd-службе.

## Telegram Mini App

Set `TMA_URL` (public HTTPS, reverse-proxied to `127.0.0.1:${TMA_PORT:-8787}`) in `.env` and restart the bot.
The bot sets the chat menu button and adds "✨ Открыть приложение" to `/menu`.
The app (`src/miniapp/web/`, no build step) shows the current chat, lets you send messages, stop a run, switch
chats/projects/agents, and renders markdown and code blocks. API access is owner-only (Telegram `initData` HMAC).
Replies are still mirrored to the Telegram chat.

Orbit pins the orchestrator above project sessions. The orbit icon in a project returns to it without
starting the microphone. The theme button overrides the Telegram palette (dark outside Telegram).
Message replay synthesizes the displayed text, not the original microphone recording. The voice and
speed come from call settings. Fish Audio sends cleaned text off-device; choose Dmitri or Irina for
local Piper (`RTC_PYTHON`, `RTC_ESPEAK`, `RTC_PIPER_DIR`). Replay does not silently change providers.
The authenticated replay route takes at most 1,200 characters per segment, up to 24 requests/minute
per bot, with two simultaneous syntheses and a five-minute, 16 MiB in-memory audio cache.

For the browser smoke test, set `TMA_TEST_PLAYWRIGHT` to the Playwright module path and supply the
three local Piper variables above. `node --test test/orbit.test.mjs` uses signed test data and a
simulated Telegram host. Set `ORBIT_PREVIEW_DIR` to an existing directory to save the screenshots.

## Worktrees

Branch workspaces created by the bot live in `~/.local/share/orbit/worktrees/<project>/` (override with
`ORBIT_WORKTREES_DIR`, legacy `AGY_WORKTREES_DIR`, in the service environment), not in `PROJECTS_DIR`. An install that already
has `~/.local/share/agy/worktrees` keeps using it until it is migrated (`docs/rebrand-plan.md`). Topic branches are
named `orbit/topic-<id>`; older `agy/topic-<id>` branches are still recognized. Linked worktrees and `*-archive-*` folders inside `PROJECTS_DIR`
are hidden from the project and session lists.

**Dependencies.** When a task starts in a new worktree, `node_modules` is hard-linked from the main copy if the lock file is
the same and the main copy is really installed from it (npm and pnpm state files are compared). Tool caches (`node_modules/.vite` and
other dot folders) are not taken. It is not a symlink on purpose: `npm ci` in a symlinked `node_modules` empties the main copy, and
workspace links would lead to the main copy's sources. Otherwise nothing is installed; the agent is told the install command that
uses the package manager's shared cache. For a worktree made by hand: `node scripts/worktree-deps.mjs <folder>`.

**Sparse checkout.** A project with heavy folders in git can leave them out of new worktrees: put
`{"worktree": {"sparseExclude": ["assets", "public/models"]}}` into `.orbit-project.json` in its main folder (plain paths, no
patterns). The main copy keeps every file. Agents are told what is missing and how to get it
(`git sparse-checkout add '/<path>/'`). Exclude only what ordinary tasks can do without: a build or test that reads it fails.

**Scratch.** Every worktree gets a git-ignored `tmp/` (`.orbit-tmp/` when the project tracks its own `tmp/`). Agents are told to put
builds, profiles and other bulky output there; it is deleted with the worktree. One task may keep 2 GB in it
(`ORBIT_TASK_SCRATCH_GB`, 0 = no limit): a running Claude session over the budget is told to delete raw frames and old builds, and
again at twice the size. For other agents the excess is only logged.

**Removal.** A worktree that no chat has selected is removed 15 min after its session ends (`ORBIT_WORKTREE_GRACE_MIN`) when nothing
in it is unsaved; the branch stays. If the session continues later (also in a reopened or old topic), the worktree is put back at the same path first, so the dialog is kept. Other idle
managed worktrees are removed after 6 h, and one selected by a chat when its branch is merged into `origin`'s default branch and it has
been idle for 24 h. Never removed: uncommitted or untracked files, an unfinished merge or rebase, commits outside any branch, a folder
some process works in or holds a file open in. A result waiting for review does not hold its folder: the review reads the branch.
Ignored files that may be data (a test database, `.env`, logs) do not keep a copy when they are small (up to 64 MB): they are packed
into `<worktrees>/.released/`, compared with the originals, and unpacked when the folder comes back; larger ones stay where they are. The folder is mode 0700 and its files 0600 (the bot's user
only). An archive is deleted after 30 days (`ORBIT_ARCHIVE_KEEP_DAYS`): the folder then still comes back, without those files. Regenerable output (`node_modules`, `tmp`,
`dist`, `build`, caches) and ignored files identical to the main copy do not count. To declare another ignored folder of a project
disposable: `git config --add orbit.scratch <folder>/` in the project. Worktrees kept for any of these reasons and untouched for 24 h
(`ORBIT_WORKTREE_REPORT_HOURS`) are listed to the owner in one message, each at most once a week.

**Disk guard.** Below `ORBIT_DISK_MIN_FREE_GB` (default 10 GB, or a tenth of a smaller disk; 0 = off) no worktree is created. Finished
worktrees are collected at once, a delegated task waits in the queue and says why, backlog items stay in the backlog, and agents'
own `git worktree add` is refused.

**Room for heavy tasks.** A heavy task starts on this server only with 30 GB free (15 % of a smaller disk,
`ORBIT_DISK_HEAVY_MIN_FREE_GB`); below that it waits in its place and says why, or goes to another host.

**Low space.** Below 40 GB (the two minimums together, `ORBIT_DISK_RELIEF_GB`) Orbit also releases clean copies of tasks that only wait
(for a limit or in a queue; the folder is put back before they start), then removes build output and `tmp` entries older than 6 h from
copies where nothing runs. Uncommitted work and running tasks are never touched.

**Regular cleanup.** `ORBIT_DISK_CLEAN` is `list` by default: the log says what would go. `on` cleans, `off` does neither.
- *Copies that stay* (uncommitted code, large ignored data) lose what can be made again once the task is over: `tmp`, `dist`, caches,
  `node_modules` (linked again when the session continues). A copy selected in a chat is tidied after 6 h without work. Everything git sees stays, so do ignored data, `.env`, scripts and notes
  up to 256 KB in `tmp`, and any folder with a `.git` inside.
- *`/tmp`*, once a day: entries untouched for 3 days that no process or container uses and that are provably ours. The proof is a
  session journal that names the entry and ran when it was made, or a name made by `mkdtemp` with a prefix found in the code of your projects.
  Entries without proof stay, and so does code outside any git repository: it may be the only copy.
- *Session journals* of Claude Code silent for 3 days are packed into `~/.claude/journal-archive`, checked, and unpacked by the bot right before
  the session continues. They are deleted 90 days after the session fell silent (`ORBIT_JOURNAL_KEEP_DAYS`, 0 = never). For a terminal: `node scripts/disk-clean.mjs --restore <session id>`, then `claude --resume`.

`node scripts/disk-clean.mjs [copies] [tmp] [journals]` prints the lists with sizes and changes nothing. What the cleanup took away is listed by
name in `disk-removed.jsonl` in the data folder. A copy that has to stay as it is for a while:
`git worktree lock --reason "orbit-hold-until=2026-12-31T00:00:00+03:00 why" <folder>`.

**Full disk.** The owner is told when the disk is 80 % full (`ORBIT_DISK_TARGET_PERCENT`, 0 = off) and again at every further 5 %.

**Disk history.** Once an hour free space and the size of working copies by project, docker, containerd, projects and `/tmp` are
recorded in `disk-history.jsonl` in the data folder (30 days). `/status` shows the growth over a day and a week with the main culprit,
and the owner gets one warning when at the current pace the room ends within 24 h. `ORBIT_DISK_WATCH=0` turns it off.

In the Mini App, tap the branch chip in the chat header to switch or create a branch.

### Keeping agents from littering worktrees

- Claude-based agents get a system-prompt rule (other agents get it on the first prompt of a new chat), the native
  `EnterWorktree` tool is disabled, and a `PreToolUse` hook (`scripts/worktree-guard.mjs`) rejects `git worktree add`
  outside `ORBIT_WORKTREES_DIR` (exported to agents).
- As a safety net the janitor also removes worktrees agents made on their own (e.g. `PROJECTS_DIR/<name>-x`,
  `.claude/worktrees`) when they are clean, every commit is already on a remote, no process runs inside them and they
  have been idle for 48 h. This last step is off unless `ORBIT_FOREIGN_WORKTREE_SWEEP=1` is set.

## Обновление существующей установки после переезда кода в `src/`

Код перенесён из корня в `src/<модуль>/`; `.env`, `data/` и `tmp/` остаются в корне, менять их не нужно.

| Было | Стало |
|---|---|
| `node bot.mjs` | `node src/bot/bot.mjs` (или `npm start`) |
| `node gateway.mjs` | `node src/gateway/gateway.mjs` |
| `notify-hook.mjs` | `src/bot/notify-hook.mjs` |
| `tma/` | `src/miniapp/web/` |
| `rtc/` | `src/voice/rtc/` |
| `vast/` | `src/vast/proxy/` |

Для systemd: поправь `ExecStart` (см. `deploy/*.service`), выполни `systemctl daemon-reload` и перезапусти сервис. Если копируешь код в `/opt/...` через `rsync`, добавь `--delete` (кроме `.env`, `data/`, `tmp/`, `.venv*`), чтобы не осталось старых файлов из корня.
