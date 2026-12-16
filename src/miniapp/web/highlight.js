// Tiny dependency-free syntax highlighter for Mini App code blocks.
// One pass of sticky regexes; text is HTML-escaped piece by piece, so the output only ever contains <span class="tk-*">.
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const words = (list) => new RegExp(`\\b(?:${list.split(' ').join('|')})\\b`, 'y');
const KEYWORDS = {
  js: 'const let var function return if else for while do switch case break continue new class extends import from export default async await try catch finally throw typeof instanceof in of this super yield static get set interface type enum implements public private readonly as',
  py: 'def class return if elif else for while in not and or is import from as with try except finally raise pass break continue lambda yield async await global nonlocal assert del match case',
  sh: 'if then else elif fi for while until do done case esac function in select time export local return exit set unset source alias cd echo',
  sql: 'select from where group by order having insert into values update set delete create table alter drop index join left right inner outer on as and or not null limit offset union distinct case when then else end primary key foreign references',
  json: '',
  css: '',
  go: 'func package import return if else for range switch case default break continue go defer chan select struct interface map type var const',
  rs: 'fn let mut pub use mod struct enum impl trait match if else for while loop return break continue async await move ref self Self where crate const static',
};
const ALIAS = { javascript: 'js', jsx: 'js', ts: 'js', tsx: 'js', typescript: 'js', mjs: 'js', cjs: 'js', node: 'js', python: 'py', py3: 'py',
  bash: 'sh', shell: 'sh', zsh: 'sh', console: 'sh', terminal: 'sh', yml: 'yaml', golang: 'go', rust: 'rs', jsonc: 'json', json5: 'json', scss: 'css', less: 'css', html: 'xml', xml: 'xml', svg: 'xml', postgres: 'sql', sqlite: 'sql', mysql: 'sql' };
const LITERALS = /\b(?:true|false|null|undefined|None|True|False|nil|NaN|Infinity)\b/y;
const NUMBER = /\b(?:0x[\da-fA-F]+|\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?)\b/y;
const STRING = /"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?|`(?:[^`\\]|\\.)*`?/y;
const COMMENT = { js: /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/y, c: /\/\*[\s\S]*?(?:\*\/|$)/y, hash: /#[^\n]*/y, sql: /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/y, xml: /<!--[\s\S]*?(?:-->|$)/y };

function rules(lang) {
  const kw = KEYWORDS[lang] ? words(KEYWORDS[lang]) : null;
  const flags = lang === 'sql' ? 'iy' : 'y';
  const list = [];
  if (lang === 'json') list.push(['prop', /"(?:[^"\\\n]|\\.)*"(?=\s*:)/y]);
  if (lang === 'yaml') list.push(['prop', /[\w.-]+(?=\s*:(?:\s|$))/y]);
  const comment = { js: 'js', go: 'js', rs: 'js', css: 'c', sql: 'sql', xml: 'xml' }[lang] || (['py', 'sh', 'yaml'].includes(lang) ? 'hash' : null);
  if (comment) list.push(['comment', COMMENT[comment]]);
  if (lang === 'diff') return [['add', /^\+[^\n]*/my], ['del', /^-[^\n]*/my], ['comment', /^@@[^\n]*/my]];
  if (lang === 'xml') list.push(['kw', /<\/?[A-Za-z][\w:-]*/y], ['prop', /[\w:-]+(?==)/y]);
  list.push(['str', STRING]);
  if (lang === 'sh') list.push(['prop', /\$\{?\w+\}?/y], ['prop', /(?<=\s)--?[A-Za-z][\w-]*/y]);
  if (lang === 'css') list.push(['prop', /[\w-]+(?=\s*:)/y], ['kw', /@[\w-]+/y]);
  list.push(['num', NUMBER]);
  if (kw) list.push(['kw', lang === 'sql' ? new RegExp(kw.source, flags) : kw]);
  list.push(['lit', LITERALS]);
  if (['js', 'py', 'go', 'rs'].includes(lang)) list.push(['fn', /[A-Za-z_$][\w$]*(?=\()/y]);
  return list;
}

const cache = new Map();
export function highlight(code, language = '') {
  const lang = String(language).toLowerCase();
  const key = ALIAS[lang] || lang;
  const known = KEYWORDS[key] !== undefined || ['yaml', 'diff', 'xml'].includes(key);
  if (!known || code.length > 20000) return esc(code);
  if (!cache.has(key)) cache.set(key, rules(key));
  const list = cache.get(key);
  let out = '', plain = '';
  const flush = () => { if (plain) { out += esc(plain); plain = ''; } };
  for (let i = 0; i < code.length;) {
    let hit = null;
    // Identifiers are consumed whole, so keywords never match inside a longer word.
    if (/[A-Za-z_$]/.test(code[i]) && (i === 0 || !/[\w$]/.test(code[i - 1]))) {
      for (const [type, re] of list) { re.lastIndex = i; const m = re.exec(code); if (m && m.index === i && m[0]) { hit = [type, m[0]]; break; } }
      if (!hit) { const id = /[\w$]+/y; id.lastIndex = i; const m = id.exec(code); plain += m[0]; i += m[0].length; continue; }
    } else {
      for (const [type, re] of list) { re.lastIndex = i; const m = re.exec(code); if (m && m.index === i && m[0]) { hit = [type, m[0]]; break; } }
    }
    if (!hit) { plain += code[i++]; continue; }
    flush();
    out += `<span class="tk-${hit[0]}">${esc(hit[1])}</span>`;
    i += hit[1].length;
  }
  flush();
  return out;
}
