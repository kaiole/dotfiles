"""Offline quota and checkpoint checks. No login, Pi or provider required."""

import json
import runpy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


runner = runpy.run_path(str(Path(__file__).with_name('run')))


def sample(hours, week):
    return {
        'five_hour': {'percentUsed': hours, 'reset': '2030-01-01T05:00:00Z'},
        'weekly': {'percentUsed': week, 'reset': '2030-01-07T00:00:00Z'},
    }


class Quota(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def test_both_windows_required(self):
        for reading in (None, sample(85, 10), sample(10, 85)):
            with self.subTest(reading=reading), self.assertRaises(SystemExit):
                runner['budget'](self.root, reading, 'first')

    def test_reset_not_charged(self):
        after = sample(2, 50)
        after['five_hour']['reset'] = '2030-01-01T10:00:00Z'
        self.assertEqual(runner['consumed'](sample(1, 49), after), {'weekly': 1})

    def test_pause_and_resume(self):
        lifecycle = runner['lifecycle']
        seen = []

        def agent(out, *_):
            seen.append(out.name)
            return {'turns': 1}

        def run(*readings):
            with patch.dict(lifecycle.__globals__, agent=agent, observe=lambda *_: {},
                            quota=iter(readings).__next__):
                lifecycle(self.root, 'baseline', 1, None, {})

        with self.assertRaises(SystemExit):
            run(sample(70, 60), sample(78, 62), sample(78, 62))
        self.assertEqual(seen, ['tasks'])
        self.assertEqual(json.loads((self.root / 'quota.json').read_text())['peak'],
                         {'five_hour': 8, 'weekly': 2})
        with self.assertRaises(SystemExit):
            run(sample(3, 83))
        self.assertEqual(seen, ['tasks'])
        with self.assertRaises(SystemExit):
            run(sample(3, 40), None)  # save finished work even if dashboard goes down
        self.assertEqual(seen, ['tasks', 'finish'])
        run(*[sample(6, 42)] * 6)
        run()  # nothing left, no new readings allowed
        self.assertEqual(seen, list(runner['SCENARIO']['requests']))


if __name__ == '__main__':
    unittest.main()
