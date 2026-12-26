// Attachments of the chat composer: the files being uploaded or ready to send. The tray holds the state and talks to
// the server through `upload`; the DOM part only draws chips. A message is sent with the ids of the ready files.
export const MAX_FILE = 20 * 1024 * 1024; // must match the server limit
export const MAX_FILES = 10;
export const isImage = (file) => /^image\//.test(file?.type || '');

export function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1_048_576) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1_048_576).toFixed(bytes < 10_485_760 ? 1 : 0)} MB`;
}

// Pasted screenshots and camera shots have no useful name.
export function fileName(file, index = 0) {
  if (file.name && !/^image\.(png|jpe?g|gif|webp)$/i.test(file.name)) return file.name;
  const ext = (file.type?.split('/')[1] || 'bin').replace('jpeg', 'jpg').replace(/[^a-z0-9]/gi, '').slice(0, 5) || 'bin';
  return `${isImage(file) ? 'image' : 'file'}-${Date.now().toString(36)}${index || ''}.${ext}`;
}

export function createTray({ upload, discard = () => {}, change = () => {}, error = () => {}, t = (s) => s, preview = () => '', release = () => {}, max = MAX_FILE, count = MAX_FILES }) {
  const items = [];
  let seq = 0;
  const notify = () => change(items);

  async function run(item) {
    try {
      const res = await upload(item.file, { name: item.name, progress: (done) => { item.progress = done; notify(); }, signal: item.abort.signal });
      if (item.removed) { discard([res.id]); return; }
      item.id = res.id; item.status = 'ready'; item.progress = 1;
    } catch (e) {
      if (item.removed) return;
      item.status = 'error'; item.message = e?.message || t('Upload failed');
      error(`${item.name}: ${item.message}`);
    }
    notify();
  }

  return {
    items,
    // Returns how many files were accepted. Refused ones are reported, never dropped silently.
    add(files) {
      let accepted = 0;
      for (const file of [...files]) {
        if (items.filter((i) => i.status !== 'error').length >= count) { error(t('Too many attachments (up to {count})', { count })); break; }
        if (!file.size) { error(t('The file is empty')); continue; }
        if (file.size > max) { error(t('The file is too large (limit {mb} MB)', { mb: Math.floor(max / 1_048_576) })); continue; }
        const item = { key: ++seq, file, name: fileName(file, seq), size: file.size, image: isImage(file), status: 'uploading', progress: 0, id: '', url: '', abort: new AbortController() };
        item.url = item.image ? preview(file) : '';
        items.push(item);
        accepted++;
        run(item);
      }
      if (accepted) notify();
      return accepted;
    },
    remove(key) {
      const i = items.findIndex((x) => x.key === key);
      if (i < 0) return;
      const [item] = items.splice(i, 1);
      item.removed = true;
      item.abort.abort();
      if (item.url) release(item.url);
      if (item.id) discard([item.id]);
      notify();
    },
    retry(key) {
      const item = items.find((x) => x.key === key && x.status === 'error');
      if (!item) return;
      item.status = 'uploading'; item.progress = 0; item.abort = new AbortController();
      notify(); run(item);
    },
    get busy() { return items.some((i) => i.status === 'uploading'); },
    get ready() { return items.filter((i) => i.status === 'ready'); },
    get failed() { return items.some((i) => i.status === 'error'); },
    ids() { return this.ready.map((i) => i.id); },
    // After a successful send the server owns the files: only forget them here.
    clear() { for (const i of items.splice(0)) if (i.url) release(i.url); notify(); },
  };
}

export function uploadFile(file, { name, progress, signal }, authorization, t) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/attach');
    xhr.setRequestHeader('authorization', authorization);
    xhr.setRequestHeader('x-file-name', encodeURIComponent(name));
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) progress(e.loaded / e.total); };
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch { /* not json */ }
      if (xhr.status === 200 && data.id) return resolve(data);
      reject(new Error(data.error || (xhr.status === 413 ? t('The file is too large (limit {mb} MB)', { mb: MAX_FILE / 1_048_576 }) : t('Error {status}', { status: xhr.status }))));
    };
    xhr.onerror = () => reject(new Error(t('Upload failed')));
    signal?.addEventListener('abort', () => { xhr.abort(); reject(new Error('aborted')); });
    xhr.send(file);
  });
}

export function composerTray(api, t, { change, error }) {
  return createTray({ t, change, error,
    upload: (file, upload) => api('/api/attach', file, { upload }),
    discard: ids => { api('/api/attach/discard', { ids }).catch(() => {}); },
    preview: file => URL.createObjectURL(file), release: url => URL.revokeObjectURL(url),
  });
}

// Draws the chips. Plain DOM calls only so it works with a small fake in tests.
export function renderTray(root, tray, { doc = document, t = (s) => s } = {}) {
  root.replaceChildren(...tray.items.map((item) => {
    const chip = doc.createElement('div');
    chip.className = `att ${item.status}`;
    chip.dataset.key = String(item.key);
    if (item.url) { const img = doc.createElement('img'); img.src = item.url; img.alt = ''; chip.append(img); }
    else { const ico = doc.createElement('span'); ico.className = 'att-ico'; ico.textContent = '📎'; chip.append(ico); }
    const meta = doc.createElement('span');
    meta.className = 'att-meta';
    const name = doc.createElement('b'); name.textContent = item.name;
    const sub = doc.createElement('small');
    sub.textContent = item.status === 'error' ? (item.message || t('Upload failed')) : item.status === 'uploading' ? `${Math.round(item.progress * 100)}%` : formatSize(item.size);
    meta.append(name, sub);
    const bar = doc.createElement('i'); bar.className = 'att-bar'; bar.style.width = `${Math.round(item.progress * 100)}%`;
    const x = doc.createElement('button');
    x.type = 'button'; x.className = 'att-x'; x.textContent = '×'; x.setAttribute('aria-label', t('Remove'));
    x.onclick = () => tray.remove(item.key);
    chip.append(meta, bar, x);
    if (item.status === 'error') { chip.onclick = (e) => { if (e.target !== x) tray.retry(item.key); }; }
    return chip;
  }));
  root.hidden = !tray.items.length;
}
