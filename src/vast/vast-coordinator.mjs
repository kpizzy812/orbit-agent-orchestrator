import { randomBytes } from 'node:crypto';
import { VALID_PRESETS } from './vast-session.mjs';
import { t } from '../i18n.mjs';

export function createVastCoordinator({ read, write, service, notify, select }) {
  let controller = null;

  async function watch(record) {
    const ownController = new AbortController();
    controller = ownController;
    try {
      const snapshot = await service.start(record.preset, { signal: ownController.signal, budgetUsd: record.budgetUsd });
      if (read()?.id !== record.id || read()?.phase !== 'starting') return;
      write({ ...record, phase: 'ready', gpu: snapshot.gpu || null,
        dph: snapshot.dph_now || null, error: null, readyAt: Date.now() });
      select(record.chatId, record.threadId);
      await notify(record.chatId, record.threadId,
        t('✅ Vast is ready: {preset}{gpu}. You can now write a prompt in this chat.', { preset: record.preset, gpu: snapshot.gpu ? ` · ${snapshot.gpu}` : '' }));
    } catch (error) {
      if (read()?.id !== record.id || read()?.phase !== 'starting') return;
      write({ ...record, phase: 'failed', error: String(error.message || error).slice(0, 400) });
      await notify(record.chatId, record.threadId,
        t('❌ Vast failed to start: {error}', { error: String(error.message || error).slice(0, 400) }));
    } finally {
      if (controller === ownController) controller = null;
    }
  }

  async function start({ chatId, threadId }, preset, budgetUsd = 10) {
    if (!VALID_PRESETS.includes(preset)) throw new Error(t('Unknown Vast preset: {preset}', { preset }));
    const current = read();
    if (current && ['starting', 'ready', 'stopping'].includes(current.phase)) {
      if (current.preset !== preset) throw new Error(t('Vast {active} is already running. Stop it first with /vast stop.', { active: current.preset }));
      if (current.phase === 'ready') select(chatId, threadId);
      return current.phase;
    }
    const record = { id: randomBytes(8).toString('hex'), preset, phase: 'starting',
      chatId, threadId, budgetUsd, startedAt: Date.now() };
    write(record);
    void watch(record);
    return 'starting';
  }

  async function stop() {
    const current = read();
    if (!current) return false;
    write({ ...current, phase: 'stopping' });
    controller?.abort();
    try {
      await service.stop(current.preset);
      write(null);
      return true;
    } catch (error) {
      write({ ...current, phase: 'failed', error: t('Stop failed: {error}', { error: error.message }) });
      throw error;
    }
  }

  function resume() {
    const current = read();
    if (current?.phase === 'starting') void watch(current);
  }

  return { start, stop, resume };
}
