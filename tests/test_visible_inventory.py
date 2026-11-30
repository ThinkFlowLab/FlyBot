"""The source checklist must retain disabled controls, not certify them as completed."""
import json
import re
from pathlib import Path
import unittest
from scripts.visible_inventory import generate


class InventoryTests(unittest.TestCase):
    def test_checked_in_census_matches_source_and_keeps_unverified_states(self):
        data=generate()
        path=Path(__file__).resolve().parents[1]/'docs/inventory/visible-controls.json'
        self.assertEqual(json.loads(path.read_text()),data)
        self.assertGreater(len(data['controls']),1200)
        self.assertGreater(len(data['server_template_controls']),0)
        self.assertTrue(any(c['initially_disabled'] for c in data['controls']))
        for entry in data['controls']+data['dynamic_sites']+data['server_template_controls']:
            self.assertIn(entry['execution_profile'],data['execution_profiles'])
            self.assertIn('unverified',entry['verification'])

    def test_reported_lines_point_at_their_source(self):
        """A census entry is only usable if its line exists and holds the control it names."""
        root = Path(__file__).resolve().parents[1]
        data = generate()
        lines = {}
        def source_lines(name):
            if name not in lines:
                lines[name] = (root / name).read_text().splitlines()
            return lines[name]
        for entry in data['controls'] + data['dynamic_sites'] + data['server_template_controls']:
            text = source_lines(entry['source'])
            self.assertTrue(1 <= entry['line'] <= len(text),
                            '%s: line %s outside %s lines' % (entry['source'], entry['line'], len(text)))
        for entry in data['controls']:
            text = source_lines(entry['source'])[entry['line'] - 1]
            self.assertIsNotNone(re.search(r'<' + entry['tag'] + r'\b', text, re.I),
                                 '%s:%s does not contain <%s>' % (entry['source'], entry['line'], entry['tag']))
        for entry in data['dynamic_sites']:
            text = source_lines(entry['source'])[entry['line'] - 1]
            self.assertIn('createElement(', text, '%s:%s is not a construction site' % (entry['source'], entry['line']))
