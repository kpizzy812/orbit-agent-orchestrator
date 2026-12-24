// Interactive cards with buttons in the chat (the Mini App analogue of Telegram inline keyboards).
// The server describes a card and its buttons; the client renders them and sends back only
// {card, button, revision}. Server text is always inserted as text, never as HTML.
const STYLE = { primary: 'primary', danger: 'danger' };

export function createCards(container, { api, navigate, haptic = () => {}, toast = () => {}, t = s => s, onChange = () => {} }) {
  const nodes = new Map(); // card id -> { key, node }
  const decided = new Set(); // cards answered on this screen: their result stays visible
  let busy = false;

  const el = (tag, className, text) => {
    const node = container.ownerDocument.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  function build(card) {
    const root = el('section', `acard ${card.status}`);
    root.dataset.card = card.id;
    const head = el('header', 'acard-head');
    head.append(el('span', 'acard-title', `${card.kind === 'proposal' ? '💡' : '🔐'} ${card.title}`));
    if (card.expiresAt) head.append(el('span', 'acard-time', t('until {time}', { time: new Date(card.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) })));
    root.append(head);
    if (card.fields?.length) {
      const list = el('dl', 'acard-fields');
      for (const f of card.fields) { const row = el('div'); row.append(el('dt', '', f.label), el('dd', '', f.value)); list.append(row); }
      root.append(list);
    }
    // The exact action text that a Confirm applies to.
    if (card.summary) root.append(el('p', 'acard-summary', card.summary));
    if (card.detail && card.kind === 'proposal') root.append(el('p', 'acard-text', card.detail));
    else if (card.detail) {
      const more = el('details', 'acard-detail');
      more.append(el('summary', '', t('Details')), el('pre', '', card.detail));
      root.append(more);
    }
    if (card.advice) root.append(el('p', 'acard-advice', `👉 ${card.advice}`));
    if (card.error) root.append(el('p', 'acard-error', `⚠️ ${card.error}`));
    if (card.buttons?.length) {
      const row = el('div', 'acard-buttons');
      for (const b of card.buttons) {
        const button = el('button', `abtn ${STYLE[b.style] || 'plain'}${b.kind === 'nav' ? ' nav' : ''}`, b.label);
        button.type = 'button';
        button.dataset.button = b.id;
        button.addEventListener('click', event => press(card, b, event, root));
        row.append(button);
      }
      root.append(row);
    }
    return root;
  }

  async function press(card, b, event, root) {
    // Only a real tap by the owner counts: never a script, a replayed event or a double tap in flight.
    if (event?.isTrusted === false || busy) return;
    if (b.kind === 'nav') { haptic(); return navigate(b.nav); }
    if (b.kind !== 'decide') return;
    busy = true;
    root.classList.add('working');
    root.querySelectorAll('button').forEach(x => { x.disabled = true; });
    try {
      const result = await api('/api/actions/run', { card: card.id, button: b.id, revision: card.revision });
      haptic('ok');
      decided.add(card.id);
      replace(result.card);
    } catch (error) {
      haptic('heavy');
      toast(error?.message || t('Action not accepted'));
      root.classList.remove('working');
      onChange('refresh');
    } finally { busy = false; }
  }

  function replace(card) {
    const old = nodes.get(card.id);
    const node = build(card);
    if (old) old.node.replaceWith(node); else container.append(node);
    nodes.set(card.id, { key: JSON.stringify(card), node });
    onChange();
  }

  return {
    // Rebuild only what changed, so a poll never steals focus or flickers an open <details>.
    update(cards) {
      const ids = new Set(cards.map(c => c.id));
      for (const [id, entry] of nodes) if (!ids.has(id)) { entry.node.remove(); nodes.delete(id); }
      let prev = null;
      for (const card of cards) {
        const key = JSON.stringify(card), old = nodes.get(card.id);
        if (!old || old.key !== key) {
          const node = build(card);
          if (old) old.node.replaceWith(node); else container.append(node);
          nodes.set(card.id, { key, node });
        }
        const node = nodes.get(card.id).node;
        if (prev ? prev.nextSibling !== node : container.firstChild !== node) container.insertBefore(node, prev ? prev.nextSibling : container.firstChild);
        prev = node;
      }
      container.hidden = !cards.length;
      onChange();
    },
    get count() { return nodes.size; },
    decided: id => decided.has(id),
  };
}
