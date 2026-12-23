// Which tests, builds and linters a run really executed, read from the CLI's own event stream (never from the reply).
//   { reported, commands: [{ kind: 'test'|'build'|'lint', command, exitCode, at, dir, broad, parts, tests }] }
// exitCode is null whenever the stream does not prove it: a pipe, `|| true`, `; echo`, a background run that never
// reported back. `reported` is false for a CLI whose output is not an event stream: then nothing is known at all.
const LIMITS = { commands: 200, label: 160, output: 16_000 };

// ---- shell: just enough to know whose exit code the CLI reported ----
const OPERATORS = ['&&', '||', '|&', ';;', '|', ';', '\n', '&'];
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'function', 'select', '{', '}', '!', '[[', 'trap', 'eval']);

// [{ words, op }] where op joins a segment with the next one; opaque: the syntax is beyond a flat list of commands.
export function splitShell(source) {
  const text = String(source ?? ''), out = [];
  let words = [], word = null, opaque = false, dropNext = false;
  const endWord = () => {
    if (word === null) return;
    if (dropNext) dropNext = false; else words.push(word);
    word = null;
  };
  const endSegment = (op) => {
    endWord();
    if (words.length) out.push({ words, op });
    else if (out.length && op !== '\n' && out.at(-1).op === '\n') out.at(-1).op = op;
    words = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') { if (text[i + 1] === '\n') endWord(); else word = (word ?? '') + (text[i + 1] ?? ''); i++; continue; }
    if (c === "'" || c === '"' || c === '`') {
      let end = i + 1;
      while (end < text.length && text[end] !== c) end += c !== "'" && text[end] === '\\' ? 2 : 1;
      if (end >= text.length) opaque = true;
      word = (word ?? '') + text.slice(i + 1, end);
      i = end;
      continue;
    }
    if (c === '$' && text[i + 1] === '(') {
      let depth = 0, end = i + 1;
      for (; end < text.length; end++) { if (text[end] === '(') depth++; else if (text[end] === ')' && --depth === 0) break; }
      word = (word ?? '') + text.slice(i, end + 1);
      i = end;
      continue;
    }
    if (c === '<' || c === '>' || (c === '&' && text[i + 1] === '>')) {
      if (text.startsWith('<<', i)) opaque = true;
      if (/^\d+$/.test(word ?? '')) word = null;
      endWord();
      const rest = /^(?:&>>?|<<<|<<-?|>>|>\||[<>])(&(?:\d+|-))?/.exec(text.slice(i));
      dropNext = !rest[1];
      i += rest[0].length - 1;
      continue;
    }
    if (c === '(' || c === ')') { opaque = true; endWord(); continue; }
    if (c === '#' && word === null) { while (i + 1 < text.length && text[i + 1] !== '\n') i++; continue; }
    const op = OPERATORS.find((x) => text.startsWith(x, i));
    if (op) { endSegment(op); i += op.length - 1; continue; }
    if (/\s/.test(c)) { endWord(); continue; }
    word = (word ?? '') + c;
  }
  endSegment('');
  if (out.length && [';', '\n'].includes(out.at(-1).op)) out.at(-1).op = '';
  if (out.some((s) => KEYWORDS.has(s.words[0]))) opaque = true;
  return { segments: out, opaque };
}

// ---- what a command is ----
const ASSIGNMENT = /^[A-Za-z_]\w*=/;
const base = (word) => String(word ?? '').split('/').pop();
// Launchers that run another command and return its exit code. `runners: false` keeps those that name a tool (npx, uv run).
function unwrap(input, runners = true) {
  let words = [...input];
  for (let guard = 0; guard < 8; guard++) {
    while (ASSIGNMENT.test(words[0] ?? '') || KEYWORDS.has(words[0])) words = words.slice(1);
    const head = base(words[0]), next = words[1];
    const skipFlags = (from, valued = /^$/) => {
      let i = from;
      while (words[i]?.startsWith('-')) i += valued.test(words[i]) ? 2 : 1;
      return i;
    };
    if (['env', 'time', 'command', 'exec', 'nohup', 'cross-env', 'sudo', 'xvfb-run'].includes(head) || (runners && ['npx', 'bunx'].includes(head))) words = words.slice(skipFlags(1, /^-[ups]$/));
    else if (head === 'nice') words = words.slice(skipFlags(1, /^-n$/));
    else if (head === 'timeout') words = words.slice(skipFlags(1, /^-[ks]$/) + 1);
    else if (runners && ((['uv', 'poetry', 'pipenv', 'pdm', 'hatch'].includes(head) && next === 'run') || (head === 'bundle' && next === 'exec'))) words = words.slice(2);
    else break;
  }
  return words;
}

const scriptKind = (name) => {
  const has = (list) => new RegExp(`(?:^|[:._-])(?:${list})(?:$|[:._-])`, 'i').test(name);
  if (has('tests?|e2e|specs?|unit|integration')) return 'test';
  if (has('build|compile|bundle')) return 'build';
  return has('lint|types?|typecheck|tsc|check|fmt|format|eslint') ? 'lint' : null;
};
const TOOLS = [
  ['lint', /^(?:vue-)?tsc\b.*\s--noEmit\b/],
  ['lint', /^(?:eslint|oxlint|stylelint|flake8|mypy|pyright|pylint|shellcheck|golangci-lint|rubocop|phpstan|psalm|hadolint|ktlint|vue-tsc)\b/],
  ['lint', /^ruff(?: check)?\b(?! format)|^ruff format\b.*\s--check\b/],
  ['lint', /^(?:prettier|black|isort)\b.*\s(?:--check(?:-only)?|-c)\b/],
  ['lint', /^biome (?:check|lint|ci)\b|^cargo (?:clippy|check)\b|^cargo fmt\b.*\s--check\b|^go vet\b|^node (?:--check|-c)\b|^php -l\b|^bash -n\b/],
  ['lint', /^python[\d.]* -m (?:mypy|ruff|flake8|pylint|py_compile|compileall)\b/],
  ['test', /^(?:pytest|py\.test|tox|nox|jest|vitest|mocha|ava|rspec|phpunit|pest|ctest|bats|karma)(?: run)?(?=\s|$)/],
  ['test', /^python[\d.]* -m (?:pytest|unittest|nose2?)\b|^python[\d.]* \S*manage\.py test\b/],
  ['test', /^node(?: --?[\w-]+(?:[= ](?!-)\S+)?)*? --test(?=\s|$)/],
  ['test', /^playwright test\b|^cypress run\b|^cargo nextest(?: run)?\b/],
  ['test', /^(?:go|cargo|dotnet|swift|flutter|dart|deno|mix|zig|sbt|lein|rake|rails|composer|just|task|forge|hardhat) test\b/],
  ['test', /^(?:make|gmake|mvnw?|gradlew?)\b.*?\s(?:\S*:)?(?:tests?|check|verify)(?=\s|$)/],
  ['build', /^(?:tsc|webpack|rollup|esbuild|tsup|xcodebuild)\b/],
  ['build', /^(?:vite|next|nuxt|astro|turbo|nx|ng|go|cargo|swift|flutter|dotnet|zig|docker|podman|forge|deno)(?: run)? build\b|^docker (?:compose|buildx) (?:build|bake)\b/],
  ['build', /^(?:make|gmake)(?: -\S+)*(?: (?:build|all))?$|^gradlew?\b.*?\s(?:\S*:)?(?:build|assemble)\b|^mvnw?\b.*?\s(?:package|install|compile)\b/],
];
const NOT_A_RUN = /^(?:--help|--version|--collect-only|--co|--listTests|--list|--list-tests|--dry-run|--showConfig|--init)$/;
const FILTER = /^(?:-k|-t|-m|-g|-run|--run|--grep|--filter|--test-name-pattern|--testNamePattern|--testPathPatterns?|--only\S*|--lf|--last-failed|--related|--changed\S*|--shard|--project|--bail-on)(?:=|$)/;
const VALUED = /^(?:--prefix|-w|--workspace|--filter|-F|-C|--dir|--cwd)$/;
// "The whole suite": no file, pattern or filter narrows the run.
const unfiltered = (rest) => rest.every((w) => w === './...' || w === '--' || (w.startsWith('-') && !FILTER.test(w)));

function classify(input) {
  const words = unwrap(input);
  if (!words.length || words.some((w) => NOT_A_RUN.test(w))) return null;
  const head = base(words[0]);
  if (/^(?:npm|pnpm|yarn|bun)$/.test(head)) {
    let i = 1;
    while (words[i]?.startsWith('-')) i += VALUED.test(words[i]) ? 2 : 1;
    if (['exec', 'x', 'dlx'].includes(words[i])) return classify(words.slice(words[i + 1] === '--' ? i + 2 : i + 1));
    const explicit = ['run', 'run-script'].includes(words[i]);
    if (explicit) { i++; while (words[i]?.startsWith('-')) i += VALUED.test(words[i]) ? 2 : 1; }
    const script = words[i];
    if (!script) return null;
    if (explicit || head !== 'npm' || /^(?:test|t|tst)$/.test(script)) {
      const kind = /^(?:t|tst)$/.test(script) ? 'test' : scriptKind(script);
      if (kind) return { kind, broad: unfiltered(words.slice(i + 1)) };
    }
    return explicit || head === 'npm' ? null : classify(words.slice(i));
  }
  const line = [head, ...words.slice(1)].join(' ');
  for (const [kind, pattern] of TOOLS) {
    const m = pattern.exec(line);
    if (m) return { kind, broad: unfiltered(line.slice(m[0].length).split(' ').filter(Boolean)) };
  }
  return null;
}

// Shown to people: no environment assignments or timeouts, no secrets, one line.
const SECRET_FLAG = /^--?[\w-]*(?:token|secret|passw(?:or)?d|api-?key|auth|credential)[\w-]*/i;
function label(input) {
  const words = unwrap(input, false), shown = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (SECRET_FLAG.test(w)) {
      if (w.includes('=')) shown.push(`${w.slice(0, w.indexOf('='))}=***`);
      else { shown.push(w); if (words[i + 1] && !words[i + 1].startsWith('-')) { shown.push('***'); i++; } }
    } else if (ASSIGNMENT.test(w)) shown.push(`${w.slice(0, w.indexOf('='))}=***`);
    else shown.push(/\s/.test(w) ? `'${w}'` : w);
  }
  const text = shown.join(' ').replace(/:\/\/[^\s/@]+@/g, '://***@').replace(/\s+/g, ' ');
  return text.length > LIMITS.label ? `${text.slice(0, LIMITS.label - 1)}…` : text;
}

const joinDir = (dir, to) => (!to || to.startsWith('/') || to.startsWith('~') || !dir ? to || '~' : `${dir}/${to}`).replace(/\/\.?$/, '');
const QUIET = new Set(['cd', 'export', 'source', '.', 'set', 'unset', 'pushd', 'popd', 'ulimit', 'umask']); // setup steps, not worth naming

// `npm test > log; echo "exit $?"`: the command prints the code itself. The line is found by the echo's own text.
function printedCode(words, variable, output) {
  if (words?.[0] !== 'echo' || !output) return null;
  const template = words.slice(1).filter((w, i) => i > 0 || !/^-[neE]+$/.test(w)).join(' ');
  if (template.split(variable).length !== 2) return null;
  const plain = (text) => text.split(/\$\([^)]*\)|\$\{[^}]*\}|\$[\w?#@*]+/).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  const found = [...output.matchAll(new RegExp(`^${template.split(variable).map(plain).join('(\\d{1,3})')}\\s*$`, 'gm'))].map((m) => m[1]);
  return found.length && new Set(found).size === 1 ? Number(found[0]) : null;
}

// The checks inside one shell command, each with the exit code the overall one (or a printed one) proves for it.
export function checksIn(command, exitCode = null, output = '') {
  const { segments, opaque } = splitShell(command);
  if (segments.length === 1 && /^(?:ba|z|da)?sh$/.test(base(segments[0].words[0])) && /^-\w*c$/.test(segments[0].words[1] ?? '') && segments[0].words[2]) {
    return checksIn(segments[0].words[2], exitCode, output); // Codex wraps everything into `bash -lc '...'`
  }
  let errexit = false, pipefail = false, dir = '';
  const items = segments.map((segment) => {
    const { words } = segment;
    if (words[0] === 'set') {
      const flags = words.slice(1);
      if (flags.some((w) => /^-[a-z]*e[a-z]*$/.test(w)) || flags.includes('errexit')) errexit = true;
      if (flags.includes('pipefail')) pipefail = true;
    }
    if (words[0] === 'cd') dir = joinDir(dir, words[1]);
    return { ...segment, dir, errexit, pipefail, check: classify(words) };
  });
  const piped = (x) => x.op === '|' || x.op === '|&';
  const linked = (x) => x.op === '&&' || ([';', '\n'].includes(x.op) && x.errexit) || (piped(x) && x.pipefail);
  // An earlier `||` in the same list: the check may not have run at all.
  const optional = (i) => { for (let k = i - 1; k >= 0 && !['\n', ';', '&'].includes(items[k].op); k--) if (items[k].op === '||') return true; return false; };
  // Does the exit code after item `end` speak for item i? Only when everything between them is chained with "and".
  const speaksFor = (i, end) => !opaque && !optional(i) && items.slice(i, end).every(linked);
  const outcome = (i) => {
    const last = items.length - 1;
    if (speaksFor(i, last) && items[last].op !== '&') return { code: exitCode, end: last };
    let end = i;
    while (piped(items[end])) end++;
    if (opaque || optional(i) || ![';', '\n'].includes(items[end].op)) return { code: null };
    const next = items[end + 1]?.words, first = i === 0 || !piped(items[i - 1]);
    if (end === i || items[i].pipefail) return { code: printedCode(next, '$?', output) ?? (first ? printedCode(next, '${PIPESTATUS[0]}', output) : null), end };
    return { code: first ? printedCode(next, '${PIPESTATUS[0]}', output) : null, end: i };
  };
  const out = [], failed = new Set();
  items.forEach((x, i) => {
    if (!x.check) return;
    const { code, end } = outcome(i), own = label(x.words);
    const entry = { kind: x.check.kind, command: own, exitCode: code, dir: x.dir, broad: x.check.broad, parts: [own] };
    if (!code) { out.push(entry); return; }
    // A chain that failed: which link broke is not known, so the whole chain is the failed thing.
    if (failed.has(end)) return;
    failed.add(end);
    let from = i;
    while (from > 0 && linked(items[from - 1])) from--;
    const chain = items.slice(from, end + 1).map((y, k) => ({ ...y, i: from + k })).filter((y) => !QUIET.has(y.words[0]) && !(y.i > 0 && piped(items[y.i - 1])));
    const checks = chain.filter((y) => y.check);
    out.push({ ...entry, kind: (checks.at(-1) ?? x).check.kind, command: chain.map((y) => label(y.words)).join(' && ').slice(0, LIMITS.label * 2),
      broad: chain.length === 1 && x.check.broad, parts: checks.map((y) => label(y.words)) });
  });
  return out;
}

// ---- the runner's own summary: a second opinion when the exit code is hidden, and the number of tests ----
export function testCounts(output) {
  const text = String(output ?? '').replace(/\u001b\[[0-9;]*m/g, '').replace(/\r/g, '');
  const sum = { passed: 0, failed: 0 };
  let found = false;
  if (/^(?:#|\u2139) pass \d+$/m.test(text) && !/^(?:#|\u2139) fail \d+$/m.test(text)) return null; // cut by head/tail
  const add = (key, n) => { sum[key] += Number(n); found = true; };
  for (const [, key, n] of text.matchAll(/^(?:#|\u2139) (pass|fail|cancelled) (\d+)$/gm)) add(key === 'pass' ? 'passed' : 'failed', n);
  const lines = [
    ...text.matchAll(/^test result: \w+\. (.*)$/gm),                       // cargo
    ...text.matchAll(/^\s*Tests:?\s+(\d+ (?:passed|failed|skipped|todo).*)$/gm), // jest, vitest
    ...text.matchAll(/^=*\s*((?:\d+ [a-z]+(?:, )?)+) in [\d.]+s/gm),       // pytest
  ];
  // A suite that did not even load fails the run while every test in it "passed".
  for (const [, n] of text.matchAll(/^\s*(?:Test Files|Test Suites:|Errors)\s+(\d+) (?:failed|errors?)\b/gm)) add('failed', n);
  for (const [, line] of lines) for (const [, n, key] of line.matchAll(/(\d+) (passed|failed|errors?)\b/g)) add(key === 'passed' ? 'passed' : 'failed', n);
  return found ? sum : null;
}

// ---- event streams ----
const EVENT = /^(?:system|assistant|user|thread\.started|turn\.started|item\.\w+|init|tool_use|tool_result)$/;
const textOf = (content) => (typeof content === 'string' ? content : Array.isArray(content) ? content.map((x) => (typeof x?.text === 'string' ? x.text : '')).join('\n') : '');
const code = (match) => (match ? Number(match[1]) : null);

export function createRunEvidence({ now = Date.now } = {}) {
  const calls = new Map();
  let reported = false, order = 0;
  const start = (id, command) => {
    if (!id || typeof command !== 'string' || calls.has(id) || !checksIn(command).length) return;
    calls.set(id, { command, exitCode: null, output: '', at: now(), order: order++ });
    if (calls.size > LIMITS.commands) calls.delete(calls.keys().next().value);
  };
  const finish = (id, exitCode, output = '') => {
    const call = calls.get(id);
    if (call) Object.assign(call, { exitCode: Number.isInteger(exitCode) ? exitCode : null, output: String(output ?? '').slice(-LIMITS.output), at: now(), order: order++ });
  };

  function claude(evt) {
    if (evt.type === 'system' && evt.subtype === 'task_notification') {
      // A background command: its exit code arrives only here.
      return finish(evt.tool_use_id, code(/\bexit code (\d+)/.exec(String(evt.summary ?? '').replace(/"[\s\S]*"/, ''))));
    }
    for (const block of Array.isArray(evt.message?.content) ? evt.message.content : []) {
      if (block?.type === 'tool_use' && block.name === 'Bash') start(block.id, block.input?.command);
      if (block?.type !== 'tool_result' || !calls.has(block.tool_use_id)) continue;
      const output = textOf(block.content), id = block.tool_use_id;
      if (block.is_error) {
        const exit = code(/^(?:Error: )?Exit code (\d+)/.exec(output));
        if (exit === null && /^<tool_use_error>|\bhook\b|permission|denied/i.test(output.slice(0, 300))) calls.delete(id); // blocked: it never ran
        else finish(id, exit, output);
      } else if (evt.tool_use_result?.backgroundTaskId || /^Command running in background with ID/.test(output) || evt.tool_use_result?.interrupted) finish(id, null);
      else finish(id, 0, output);
    }
  }
  function codex({ type, item }) {
    if (item?.type !== 'command_execution') return;
    const command = Array.isArray(item.command) ? item.command.at(-1) : item.command;
    if (item.status === 'declined') { calls.delete(item.id); return; }
    start(item.id, command);
    if (type === 'item.completed') finish(item.id, item.exit_code, item.aggregated_output);
  }
  function antigravity(step) {
    if (step?.step_type !== 'tool') return;
    const id = `${step.conversation_id}:${step.step_index}`, info = step.tool_info || {};
    start(id, info.parameters?.CommandLine);
    if (step.state !== 'ACTIVE') finish(id, code(/^Command exited with code (\d+)/.exec(String(info.output ?? ''))), info.output);
  }
  // Gemini CLI reports "success" for any command that started, and names only a non-zero exit code.
  function gemini(evt) {
    if (evt.type === 'tool_use') return start(evt.tool_id, (evt.parameters || evt.input)?.command);
    const output = textOf(evt.output) || textOf(evt.error?.message);
    const exit = code([...output.matchAll(/^(?:Exit Code|Command exited with code):? (\d+)\s*$/gm)].at(-1));
    finish(evt.tool_id, exit || null, output);
  }

  return {
    // One line of the CLI's stdout. Never throws: evidence must not break a run.
    line(raw) {
      if (typeof raw !== 'string' || raw[0] !== '{') return;
      if (reported && !/tool|command_execution|task_notification/.test(raw)) return;
      let evt;
      try { evt = JSON.parse(raw); } catch { return; }
      try {
        if (!evt || typeof evt !== 'object') return;
        if (evt.event) { reported = true; if (evt.event === 'step_update') antigravity(evt.step_update); return; }
        if (!EVENT.test(evt.type)) return;
        reported = true;
        if (evt.item) codex(evt);
        else if (evt.type === 'tool_use' || evt.type === 'tool_result') gemini(evt);
        else claude(evt);
      } catch { /* an unknown shape stays unknown */ }
    },
    result() {
      const commands = [...calls.values()].sort((a, b) => a.order - b.order).flatMap(({ command, exitCode, at, output }) => {
        const list = checksIn(command, exitCode, output);
        const only = list.filter((x) => x.kind === 'test').length === 1;
        return list.map((x) => ({ ...x, at, tests: only && x.kind === 'test' ? testCounts(output) : null }));
      });
      return { reported, commands };
    },
  };
}
