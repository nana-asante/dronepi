import unittest
from unittest.mock import patch
import cockpit

class RelayIntegration(unittest.TestCase):
    def test_supports_skill_update(self):
        self.assertTrue(hasattr(cockpit.Cockpit,"do_PUT"))

    def test_diagnostic_redacts_content(self):
        with patch.object(cockpit.monitor,"record") as record:
            cockpit.record_result("speech",200,{"text":"private command"},0)
            message=record.call_args.args[1]
            self.assertIn("ms=",message)
            self.assertNotIn("private",message)

    def test_local_skill_roundtrip(self):
        import tempfile
        from pathlib import Path
        import skill_store
        with tempfile.TemporaryDirectory() as root, patch.object(skill_store, "PATH", Path(root)/"skills.json"):
            self.assertEqual(skill_store.read(), [])
            items = [{"trigger":"rise","reasoning":"ascent","steps":[{"action":"takeoff","value":1}]}]
            skill_store.save(items)
            self.assertEqual(skill_store.read(), items)
            with self.assertRaises(ValueError):
                skill_store.save([{}])
            self.assertEqual(skill_store.read(), items)
            skill_store.save([])
            self.assertEqual(skill_store.read(), [])
