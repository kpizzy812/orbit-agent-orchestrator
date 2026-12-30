import http.client
import json
import os
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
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


class ChannelFeedTests(unittest.TestCase):
    def test_post_url_and_links(self):
        self.assertEqual(tg_core.post_url('demo_channel', 5, 7), 'https://t.me/demo_channel/7')
        self.assertEqual(tg_core.post_url('', 1234, 9), 'https://t.me/c/1234/9')
        url_entity = type('MessageEntityUrl', (), {})()
        hidden = NS(url='https://example.org/a')
        m = NS(get_entities_text=lambda: [(hidden, 'read'), (url_entity, 'https://example.org/b'), (NS(url='javascript:x'), 'x'), (hidden, 'again')])
        self.assertEqual(tg_core.message_links(m), ['https://example.org/a', 'https://example.org/b'])
        self.assertEqual(tg_core.message_links(NS()), [])

    def test_links_from_webpage_preview(self):
        page = NS(url='https://x.com/someone/status/2134162240869916889')
        m = NS(get_entities_text=lambda: [], media=NS(webpage=page))
        self.assertEqual(tg_core.message_links(m), ['https://x.com/someone/status/2134162240869916889'])
        dup = NS(get_entities_text=lambda: [(NS(url=page.url), 'x')], media=NS(webpage=page))
        self.assertEqual(tg_core.message_links(dup), [page.url])
        self.assertEqual(tg_core.message_links(NS(get_entities_text=lambda: [], media=NS(webpage=NS(url=None)))), [])

    def test_feed_item_shape(self):
        m = msg(42, 10, 900, text='x' * 5000)
        m.media, m.grouped_id, m.fwd_from = object(), None, None
        item = tg_core.feed_item(m, {'id': 5, 'username': 'demo_channel', 'title': 'Demo'})
        self.assertEqual((item['id'], item['url'], item['has_media'], item['forwarded'], item['views']), (42, 'https://t.me/demo_channel/42', True, False, 900))
        self.assertEqual(len(item['text']), tg_core.FEED_TEXT_CAP)

    def test_album_keeps_caption_and_all_files_in_message_order(self):
        video = msg(12, 9, 100, text='Caption')
        video.video = NS(id=101)
        first, second = msg(13, 9, 100, text=''), msg(14, 9, 100, text='')
        first.photo, second.photo = NS(id=102), NS(id=103)
        video.grouped_id = first.grouped_id = second.grouped_id = 88
        album, = tg_core.feed_items([second, first, video], {'id': 5})
        self.assertEqual((album['text'], album['id'], album['photo_msg']), ('Caption', 12, 13))
        self.assertTrue(album['video'] and album['photo'])
        self.assertEqual([(i['key'], i['type']) for i in album['media_items']],
                         [('101', 'video'), ('102', 'photo'), ('103', 'photo')])

    def test_rich_album_uses_block_order(self):
        rich = NS(photos=[NS(id=1)], documents=[NS(id=2, mime_type='image/gif')],
                  blocks=[NS(items=[NS(video_id=2), NS(photo_id=1)])])
        self.assertEqual([x['type'] for x in tg_core.media_info(NS(id=8, rich_message=rich))], ['animation', 'photo'])

    def test_publish_allowlist(self):
        allow = tg_core.publish_allow({'TG_PUBLISH_CHATS': '@Demo_Channel, -100' + '12345' + '67890'})
        self.assertEqual(allow, {'demo_channel', '12345' + '67890'})
        self.assertTrue(tg_core.publish_permitted(allow, int('12345' + '67890'), None))
        self.assertTrue(tg_core.publish_permitted(allow, 99, 'DEMO_channel'))
        self.assertFalse(tg_core.publish_permitted(allow, 99, 'other_channel'))
        self.assertFalse(tg_core.publish_permitted(set(), int('12345' + '67890'), 'demo_channel'))  # nothing allowed by default

    def test_publish_tool_hidden_without_allowlist(self):
        sys.modules.pop('tg_mcp', None)
        os.environ.pop('TG_PUBLISH_CHATS', None)
        names = {x[0] for x in __import__('tg_mcp').TOOLS}
        self.assertTrue({'tg_folders', 'tg_feed'} <= names)
        self.assertNotIn('tg_publish', names)
        sys.modules.pop('tg_mcp', None)
        os.environ['TG_PUBLISH_CHATS'] = '@demo_channel'
        try:
            self.assertIn('tg_publish', {x[0] for x in __import__('tg_mcp').TOOLS})
        finally:
            os.environ.pop('TG_PUBLISH_CHATS', None)
            sys.modules.pop('tg_mcp', None)

    def test_own_cover_is_a_picture_or_nothing(self):
        import base64
        sys.modules.pop('tg_mcp', None)
        mcp = __import__('tg_mcp')
        jpeg = b'\xff\xd8\xff\x00'
        self.assertEqual(mcp._own_cover(base64.b64encode(jpeg).decode()), jpeg)
        self.assertIsNone(mcp._own_cover(None))
        with self.assertRaises(RuntimeError):
            mcp._own_cover(base64.b64encode(b'<html>').decode())


class MultiAccountTests(unittest.TestCase):
    def cfg(self, accounts, env_extra=None, mode=0o600):
        d = tempfile.mkdtemp()
        p = os.path.join(d, 'accounts.json')
        Path(p).write_text(__import__('json').dumps({'accounts': accounts}))
        os.chmod(p, mode)
        return {'TG_ACCOUNTS_FILE': p, 'HOME': d, 'HASH_VAR': 'h3', **(env_extra or {})}

    def test_load_accounts_pins_proxy_and_fails_closed(self):
        env = self.cfg([{'name': 'a1', 'api_id': 1, 'api_hash': 'h', 'proxy': 'socks5://u:p@h1:1080'},
                        {'name': 'a2', 'api_id': 2, 'api_hash_env': 'HASH_VAR', 'proxy': 'http://h2:3128'}])
        acc = tg_core.load_accounts(env)
        self.assertEqual([a['name'] for a in acc], ['a1', 'a2'])
        self.assertEqual(acc[0]['proxy'][:3], ('socks5', 'h1', 1080))
        self.assertEqual(acc[1]['api_hash'], 'h3')
        self.assertNotEqual(acc[0]['session_file'], acc[1]['session_file'])
        with self.assertRaisesRegex(RuntimeError, 'no proxy'):
            tg_core.load_accounts(self.cfg([{'name': 'x', 'api_id': 1, 'api_hash': 'h'}]))
        self.assertIsNone(tg_core.load_accounts(self.cfg([{'name': 'x', 'api_id': 1, 'api_hash': 'h'}], {'TG_REQUIRE_PROXY': '0'}))[0]['proxy'])
        with self.assertRaisesRegex(RuntimeError, 'owner only'):
            tg_core.load_accounts(self.cfg([{'name': 'x', 'api_id': 1, 'api_hash': 'h', 'proxy': 'http://a:1'}], mode=0o644))
        with self.assertRaisesRegex(RuntimeError, 'invalid or duplicated'):
            tg_core.load_accounts(self.cfg([{'name': 'x', 'api_id': 1, 'api_hash': 'h', 'proxy': 'http://a:1'}] * 2))
        with self.assertRaisesRegex(RuntimeError, 'bad proxy'):
            tg_core.load_accounts(self.cfg([{'name': 'x', 'api_id': 1, 'api_hash': 'h', 'proxy': 'ftp://a:1'}]))

    def test_pool_selection_and_flood_rotation(self):
        t = [0.0]
        accs = [{'name': n, 'proxy': ('http', n, 1, True, None, None)} for n in ('a1', 'a2', 'a3')]
        pool = tg_core.AccountPool(accs, lambda: tg_core.RateLimiter(0, 5, clock=lambda: t[0], sleep=lambda s: None), clock=lambda: t[0])
        self.assertEqual(pool.preferred('a2'), 'a2')
        self.assertEqual(pool.preferred(None, 'task-1'), pool.preferred(None, 'task-1'))  # sticky per task
        with self.assertRaisesRegex(RuntimeError, 'unknown account'):
            pool.preferred('nope')
        self.assertEqual(pool.candidates('a2'), ['a2', 'a1', 'a3'])
        pool.flood('a2', 300)
        self.assertEqual(pool.candidates('a2'), ['a1', 'a3'])
        with self.assertRaisesRegex(RuntimeError, 'cooling down'):
            pool.limiters['a2'].acquire()  # its own limiter is blocked too
        pool.limiters['a1'].acquire()  # others are not
        t[0] = 301
        self.assertEqual(pool.candidates('a2')[0], 'a2')
        norot = tg_core.AccountPool(accs, lambda: tg_core.RateLimiter(), rotate=False)
        self.assertEqual(norot.candidates('a1'), ['a1'])
        self.assertTrue(all(s['proxy_pinned'] for s in pool.status()))

    def test_http_token(self):
        sys.modules.pop('tg_mcp', None)
        mod = __import__('tg_mcp')
        self.assertTrue(mod.token_ok('Bearer ' + 'x' * 30, 'x' * 30))
        self.assertFalse(mod.token_ok('Bearer wrong', 'x' * 30))
        self.assertFalse(mod.token_ok(None, 'x' * 30))
        self.assertFalse(mod.token_ok('Bearer ', ''))


class HttpServerTests(unittest.TestCase):
    TOKEN = 'x' * 30

    def serve(self, **env):
        sys.modules.pop('tg_mcp', None)
        mod = __import__('tg_mcp')
        srv = mod.http_server({'TG_MCP_TOKEN': self.TOKEN, 'TG_MCP_PORT': '0', **env}, call=lambda msg: {'echo': msg})
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        return srv.server_address[1]

    def raw(self, port, head):
        """Send only the headers and wait for the answer: a server that wants the body first would time out here."""
        with socket.create_connection(('127.0.0.1', port), timeout=5) as conn:
            conn.sendall(('\r\n'.join(['POST /mcp HTTP/1.1', 'Host: x', *head]) + '\r\n\r\n').encode())
            data = b''
            while chunk := conn.recv(4096):  # the server must also close: the unread body is not a next request
                data += chunk
        return data.split(b'\r\n')[0].decode()

    def test_a_stranger_cannot_make_the_server_wait_for_a_body(self):
        port = self.serve()
        self.assertIn(' 401 ', self.raw(port, [f'Content-Length: {10 ** 6}']))
        self.assertIn(' 401 ', self.raw(port, ['Content-Length: -1', 'Authorization: Bearer wrong']))
        auth = f'Authorization: Bearer {self.TOKEN}'
        self.assertIn(' 400 ', self.raw(port, [auth, 'Content-Length: -1']))
        self.assertIn(' 413 ', self.raw(port, [auth, f'Content-Length: {10 ** 8}']))

    def test_the_owner_token_works_and_the_connection_is_reused(self):
        conn = http.client.HTTPConnection('127.0.0.1', self.serve(), timeout=5)
        self.addCleanup(conn.close)
        for i in range(2):
            conn.request('POST', '/mcp', json.dumps({'id': i}), {'Authorization': f'Bearer {self.TOKEN}'})
            res = conn.getresponse()
            self.assertEqual((res.status, json.loads(res.read())), (200, {'echo': {'id': i}}))

    @unittest.skipUnless(shutil.which('openssl'), 'openssl makes the test certificate')
    def test_a_silent_client_does_not_block_the_tls_server(self):
        with tempfile.TemporaryDirectory() as d:
            cert, key = os.path.join(d, 'c.pem'), os.path.join(d, 'k.pem')
            subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
                            '-keyout', key, '-out', cert], check=True, capture_output=True)
            port = self.serve(TG_MCP_CERT=cert, TG_MCP_KEY=key)
            with socket.create_connection(('127.0.0.1', port), timeout=5):  # connects and says nothing
                conn = http.client.HTTPSConnection('127.0.0.1', port, timeout=5, context=ssl._create_unverified_context())
                self.addCleanup(conn.close)
                conn.request('GET', '/mcp')
                self.assertEqual(conn.getresponse().status, 401)


class RichPublishTests(unittest.IsolatedAsyncioTestCase):
    async def test_feed_boundary_does_not_cut_off_album(self):
        from unittest.mock import patch
        try:
            from telethon import types  # noqa: F401
        except ImportError:
            self.skipTest("The optional Telethon toolkit is not installed")
        import tg_mcp

        first, last = msg(11, 0, 0, text='caption'), msg(12, 0, 0, text='')
        first.date = last.date = datetime.now(timezone.utc)
        first.grouped_id = last.grouped_id = 88
        first.photo, last.video = NS(id=91), NS(id=92)

        class Fake:
            async def iter_messages(self, *args, **kwargs):
                yield last

            async def get_messages(self, peer, ids):
                return [last, None, first]

        with patch.object(tg_mcp, 'call', lambda acct, fn: fn()):
            feed = json.loads(await tg_mcp.feed(Fake(), 'mock', {'per_chat': 1, 'chats': [{'id': 5, 'hash': '55'}]}))
        post, = feed['items']
        self.assertEqual(post['text'], 'caption')
        self.assertEqual([x['msg'] for x in post['media_items']], [11, 12])
        self.assertEqual(feed['heads'], {'5': 12})

    async def test_publish_reuses_original_files_in_order_without_downloading(self):
        from unittest.mock import patch
        try:
            from telethon import types
        except ImportError:
            self.skipTest("The optional Telethon toolkit is not installed")
        import tg_mcp

        class Fake:
            async def get_entity(self, peer):
                return NS(id=99, username='demo_channel')

            async def get_messages(self, peer, ids):
                if ids == 1:
                    return NS(photo=types.Photo(ids, 11, b'ref', None, [], 2))
                doc = types.Document(ids, 22, b'ref', None, 'video/mp4', 100_000_000, 2, [])
                return NS(gif=doc) if ids == 4 else NS(video=doc)

            async def __call__(self, request):
                self.request = request
                blocks = [NS(photo_id=1), NS(video_id=2), NS(video_id=3), NS(video_id=4)]
                rich = NS(blocks=blocks, photos=[NS(id=1)], documents=[NS(id=i) for i in range(2, 5)])
                update = type('UpdateNewScheduledMessage', (), {'message': NS(id=8, rich_message=rich)})
                return NS(updates=[update()])

        client = Fake()
        items = [{'ref': {'id': '55', 'hash': '44', 'msg': i}, 'key': str(i), 'type': kind}
                 for i, kind in enumerate(['photo', 'video', 'video', 'animation'], 1)]
        html = '<img src="tg://photo?id=m0"/>' + ''.join(f'<video src="tg://video?id=m{i}"/>' for i in range(1, 4))
        args = {'chat': 'demo_channel', 'rich_html': html, 'media_items': items, 'schedule_ts': 1_900_000_000}
        with patch.object(tg_mcp, 'PUBLISH_ALLOW', {'demo_channel'}), patch.object(tg_mcp, 'call', lambda acct, fn: fn()):
            answer = json.loads(await tg_mcp.publish(client, 'mock', args))
            self.assertEqual(answer['media_count'], 4)
            self.assertTrue(answer['scheduled'])
            rich = client.request.rich_message
            self.assertEqual(rich.html, html)
            self.assertEqual([f.id for f in rich.files], ['m0', 'm1', 'm2', 'm3'])
            self.assertTrue(bytes(rich))
            items[-1]['key'] = '999'
            with self.assertRaisesRegex(RuntimeError, 'changed or is unavailable'):
                await tg_mcp.publish(client, 'mock', args)


class RichMessageTests(unittest.TestCase):
    def test_rich_post_becomes_feed_text_links_and_photo(self):
        class Rich:
            def to_dict(self):
                return {"blocks": [
                    {"_": "PageBlockHeading1", "text": {"_": "TextPlain", "text": "Hook"}},
                    {"_": "PageBlockPhoto"},
                    {"_": "PageBlockParagraph", "text": {"_": "TextConcat", "texts": [
                        {"_": "TextPlain", "text": "see "},
                        {"_": "TextUrl", "text": {"_": "TextPlain", "text": "docs"}, "url": "https://example.org/d"}]}},
                    {"_": "PageBlockList", "items": [{"_": "PageListItemText", "text": {"_": "TextPlain", "text": "item"}}]},
                ]}

        class Msg:
            id = 5
            message = ""
            date = None
            rich_message = Rich()
            media = None
            photo = None

        item = tg_core.feed_item(Msg(), {"id": 1, "username": "demo_channel", "title": "Demo"})
        self.assertEqual(item["text"], "Hook\nsee docs\nitem")
        self.assertIn("https://example.org/d", item["links"])
        self.assertTrue(item["photo"])


if __name__ == '__main__':
    unittest.main()
