#!/usr/bin/env node
// Toolkit MCP server for agents on open models: web_search, web_fetch (paged markdown),
// per-task workspace (save/list/read) and budget status. Zero dependencies.
import { serveMcp } from './mcp-lite.mjs';
import { webSearch, formatResults } from './search.mjs';
import { httpGet } from './net.mjs';
import { htmlToMarkdown } from './html2md.mjs';
import { createWorkspace } from './workspace.mjs';
import { sliceAt, hardCap, createDocStore, PAGE_CHARS } from './limits.mjs';

const ws = createWorkspace();
const docs = createDocStore();
const str = (description, extra = {}) => ({ type: 'string', description, ...extra });

export async function fetchPage(url, page, { get = httpGet } = {}) {
  let doc = docs.get(url);
  if (!doc) {
    const r = await get(url);
    if (r.status >= 400) throw new Error(`HTTP ${r.status} for ${url}`);
    if (r.binary) throw new Error(`Not a text page (${r.contentType}). Use bash/curl to download it into the task folder.`);
    const isHtml = /html/i.test(r.contentType) || /^\s*<(!doctype|html)/i.test(r.body);
    const { title, markdown } = isHtml ? htmlToMarkdown(r.body, r.url) : { title: '', markdown: r.body };
    doc = { title, text: markdown, finalUrl: r.url };
    docs.put(url, doc);
  }
  const start = (Math.max(1, page) - 1) * PAGE_CHARS;
  const { chunk, next } = sliceAt(doc.text, start);
  if (!chunk && start > 0) return `Page ${page} is beyond the end (document has ${doc.text.length} chars).`;
  const pages = Math.ceil(doc.text.length / PAGE_CHARS);
  const head = `${doc.title ? doc.title + '\n' : ''}${doc.finalUrl}\n[page ${page} of ~${pages}; ${doc.text.length} chars]\n\n`;
  return head + chunk + (next !== null ? `\n\n[more: call web_fetch with the same url and page=${page + 1}]` : '\n\n[end of document]');
}

const tools = [
  { name: 'web_search', description: 'Search the web. Returns up to 8 results (title, url, snippet). Then open the best ones with web_fetch.',
    inputSchema: { type: 'object', properties: { query: str('Search query', { maxLength: 300 }), limit: { type: 'integer', minimum: 1, maximum: 10, description: 'Results, default 8' } }, required: ['query'], additionalProperties: false },
    async run({ query, limit = 8 }) { ws.charge(); return hardCap(formatResults(await webSearch(query, { limit }))); } },
  { name: 'web_fetch', description: `Download a web page and return it as markdown, ${PAGE_CHARS} characters per page. Long pages: request page=2, 3, ... Plain-text/JSON URLs work too.`,
    inputSchema: { type: 'object', properties: { url: str('http(s) URL'), page: { type: 'integer', minimum: 1, description: 'Page number, default 1' } }, required: ['url'], additionalProperties: false },
    async run({ url, page = 1 }) { ws.charge(); return hardCap(await fetchPage(url, page)); } },
  { name: 'task_file_save', description: 'Save a file (notes, data, report) in this task\'s own folder. Use for results that should survive the chat. Relative path only.',
    inputSchema: { type: 'object', properties: { path: str('Relative path, e.g. report.md'), content: str('File content') }, required: ['path', 'content'], additionalProperties: false },
    async run({ path: p, content }) { ws.charge(Buffer.byteLength(content)); return `Saved ${ws.save(p, content)}`; } },
  { name: 'task_file_read', description: 'Read a file from the task folder in pages of 6000 characters.',
    inputSchema: { type: 'object', properties: { path: str('Relative path'), offset: { type: 'integer', minimum: 0, description: 'Character offset, default 0' } }, required: ['path'], additionalProperties: false },
    async run({ path: p, offset = 0 }) { ws.charge(); const r = ws.read(p, offset, 6000); const end = offset + r.text.length;
      return r.text + (end < r.total ? `\n\n[more: offset=${end} of ${r.total}]` : '\n\n[end of file]'); } },
  { name: 'task_file_list', description: 'List files in the task folder and show the remaining budget (tool calls, minutes).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async run() { ws.charge(); return JSON.stringify({ ...ws.status(), files: ws.list() }, null, 1); } },
];

if (import.meta.url === `file://${process.argv[1]}`) serveMcp({ name: 'orbit-toolkit', tools });
