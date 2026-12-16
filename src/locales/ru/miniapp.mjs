// Mini App: the browser dictionary is the single source (shared modules such as speech.js and checklist.js also run
// in Node, where they read this catalog), plus the server-side strings.
import web from '../../miniapp/web/locales/ru.js';

export default {
  ...web,
  'Voice service unavailable': 'Голосовой сервис недоступен',
  'Orchestrator is disabled': 'Оркестратор отключён',
  'No tools, answer briefly. {text}': 'Без инструментов, ответь кратко. {text}',
  'Could not recognize · repeat': 'Не удалось распознать · повторите',
  'Recognition cannot keep up · repeat the phrase': 'Распознавание не успевает · повторите фразу',
  'Simplified mode · {state}': 'Упрощённый режим · {state}',
  'Very long · 3.5 s': 'Очень длинные · 3,5 с',
  'Do not interrupt · 5 s': 'Не перебивать · 5 с',
  'Simplified mode: two-way audio is unavailable.': 'Упрощённый режим: двустороннее аудио недоступно.',
  'interrupted': 'прервано',
  // Interactive chat buttons (src/miniapp/chat-actions.mjs); the same texts as the Telegram cards.
  "The request is unavailable.": "Заявка недоступна.",
  "The button is outdated. Open /orchestrator again.": "Кнопка устарела. Открой /orchestrator заново.",
  "The request changed. Review it again.": "Заявка изменилась. Проверьте её ещё раз.",
  "Awaiting a decision": "Ожидает решения",
  "Confirmed": "Подтверждено",
  "Confirmed, queued - it will start by itself when the folder is free": "Подтверждено, в очереди — запустится само, когда папка освободится",
  "Rejected": "Отклонено",
  "Not sent. Create a new request.": "Не отправлено. Создайте новую заявку.",
  "Expired": "Срок истёк",
  "Sending started, the status is being confirmed": "Отправка начата, статус уточняется",
  "Published": "Опубликовано",
  "✅ Confirm": "✅ Подтвердить",
  "❌ Reject": "❌ Отклонить",
  "Open session": "Открыть сессию",
  "Open project": "Открыть проект",
  "Open result": "Открыть результат",
};
