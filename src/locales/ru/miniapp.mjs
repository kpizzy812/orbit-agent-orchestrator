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
};
