import test from 'node:test';
import assert from 'node:assert/strict';
import { highlight } from '../src/miniapp/web/highlight.js';

const strip = html => html.replace(/<\/?span[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

test('highlighting keeps the text intact and escapes everything', () => {
  for (const [lang, code] of [
    ['js', 'const x = "a<b>" + 1; // note <script>alert(1)</script>\nfunction f(a) { return `t${a}`; }'],
    ['python', 'def f(x):\n    return "s" if x is None else 42  # c'],
    ['bash', 'export A=1\necho "$A" --flag | grep x # c'],
    ['json', '{"a": [1, true, null], "b": "x"}'],
    ['sql', "SELECT id FROM t WHERE a = 'x' -- c"],
    ['diff', '@@ -1 +1 @@\n-old\n+new'],
    ['html', '<div class="a">&amp;</div>'],
    ['css', 'a { color: #fff; } /* c */'],
    ['unknown', '<b>plain</b>'],
    ['', 'x < y'],
  ]) {
    const out = highlight(code, lang);
    assert.equal(strip(out), code, lang);
    assert.doesNotMatch(out.replace(/<span class="tk-[a-z]+">|<\/span>/g, ''), /<(?!\/?span)|[<>](?![^<]*$)/, lang);
  }
});

test('tokens use the palette classes and keywords are not matched inside words', () => {
  const out = highlight('const constant = "s"; // c', 'js');
  assert.match(out, /<span class="tk-kw">const<\/span> constant/);
  assert.match(out, /tk-str/);
  assert.match(out, /tk-comment/);
  assert.match(highlight('{"k": 1}', 'json'), /tk-prop.*tk-num/);
  assert.match(highlight('+a\n-b', 'diff'), /tk-add.*tk-del/s);
  assert.equal(highlight('<img onerror=x>', 'text'), '&lt;img onerror=x&gt;');
});

test('huge input is not tokenised', () => {
  const big = 'a'.repeat(30000);
  assert.equal(highlight(big, 'js'), big);
});
