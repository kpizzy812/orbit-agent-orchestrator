import os
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace as NS

sys.path.insert(0, str(Path(__file__).parents[1] / 'src' / 'toolkit' / 'userbot'))
import tg_core  # noqa: E402


def msg(i, hour, views, reacts=(), text='t'):
    results = [NS(reaction=NS(emoticon=e), count=c) for e, c in reacts]
    return NS(id=i, date=datetime(2026, 1, 5, hour, tzinfo=timezone.utc), views=views, forwards=1,
              reactions=NS(results=results), message=text)


class UserbotCoreTests(unittest.TestCase):
    def test_stats_and_csv(self):
        ms = [msg(1, 9, 100, [('x', 3)]), msg(2, 9, 300, [('x', 1), ('y', 2)], '=SUM(A1)')]
        s = tg_core.stats(ms)
        self.assertEqual((s['posts'], s['views_total'], s['reactions_total']), (2, 400, 6))
        self.assertEqual(s['top_reactions'], {'x': 4, 'y': 2})
        self.assertEqual(s['posts_by_hour_utc'], {9: 2})
        self.assertIn("'=SUM(A1)", tg_core.to_csv(ms))  # formula injection neutralised
        self.assertEqual(tg_core.stats([]), {'posts': 0})

    def test_rate_limiter(self):
        t = [0.0]
        slept = []
        rl = tg_core.RateLimiter(2.0, 3, clock=lambda: t[0], sleep=lambda s: (slept.append(s), t.__setitem__(0, t[0] + s)))
        rl.acquire(); rl.acquire()
        self.assertEqual(slept, [2.0])
        rl.acquire()
        with self.assertRaisesRegex(RuntimeError, 'Local request limit'):
            rl.acquire()
        t[0] += 61
        rl.acquire()
        rl.flood_wait(30)
        with self.assertRaisesRegex(RuntimeError, 'cooling down'):
            rl.acquire()

    def test_session_is_encrypted_at_rest(self):
        from cryptography.fernet import Fernet
        key = Fernet.generate_key().decode()
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, 'sub', 's.enc')
            tg_core.save_session('SECRET-SESSION-STRING', p, key)
            self.assertNotIn(b'SECRET', Path(p).read_bytes())
            self.assertEqual(oct(os.stat(p).st_mode & 0o777), '0o600')
            self.assertEqual(tg_core.load_session(p, key), 'SECRET-SESSION-STRING')
            with self.assertRaises(Exception):
                tg_core.load_session(p, Fernet.generate_key().decode())

    def test_proxy_and_task_dir(self):
        self.assertEqual(tg_core.pick_proxy({'TOOLKIT_PROXIES': 'socks5://u:p@h:1080,http://a:3128'}, 1)[:3], ('http', 'a', 3128))
        self.assertIsNone(tg_core.pick_proxy({}))
        self.assertTrue(tg_core.task_dir({'HOME': '/h', 'AGY_TASK_ID': 'a b'}).endswith('/tasks/a_b'))

    def test_write_tools_hidden_by_default(self):
        os.environ.pop('TG_ALLOW_WRITE', None)
        import importlib
        sys.modules.pop('tg_mcp', None)
        names = [t[0] for t in importlib.import_module('tg_mcp').TOOLS]
        self.assertNotIn('tg_send', names)
        self.assertNotIn('tg_join', names)


if __name__ == '__main__':
    unittest.main()
