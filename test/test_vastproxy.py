import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('vastproxy', Path(__file__).parents[1] / 'vast' / 'vastproxy.py')
proxy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proxy)


class VastCleanupTests(unittest.TestCase):
    def test_stops_saved_instance_even_when_listing_is_unavailable(self):
        with tempfile.TemporaryDirectory() as folder:
            state = Path(folder) / 'instance.json'
            state.write_text(json.dumps({'id': 123, 'label': 'agy-vast-coder'}))
            with patch.object(proxy, 'STATE_FILE', str(state)), \
                 patch.object(proxy, 'our_instances', return_value=[]), \
                 patch.object(proxy, 'destroy', return_value=True) as destroy:
                self.assertEqual(proxy.kill_all(('agy-vast-coder',)), 1)
                destroy.assert_called_once_with(123)
                self.assertFalse(state.exists())


if __name__ == '__main__':
    unittest.main()
