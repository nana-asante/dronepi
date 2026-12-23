"""Unit tests for the local Ollama planning endpoint and strict response schema validation."""
import unittest
from unittest.mock import patch

import app
from sim_language import validate


class LocalPlannerTest(unittest.TestCase):
    """Verify loopback/header guards, fallback error responses, and LLM step validation."""

    url = "/api/simulation/interpret"
    headers = {"X-F450-Simulation": "preview"}
    data = {"text": "pop up to 3 meters", "altitude": 0}

    def setUp(self):
        """Create an isolated Flask test client."""
        self.client = app.app.test_client()

    @patch("sim_language.translate")
    def test_local_requests_only(self, model):
        """Block missing simulation headers, remote callers, and empty texts before calling Ollama."""
        self.assertEqual(self.client.post(self.url, json=self.data).status_code, 403)
        response = self.client.post(
            self.url,
            json=self.data,
            headers=self.headers,
            environ_overrides={"REMOTE_ADDR": "192.0.2.1"},
        )
        self.assertEqual(response.status_code, 403)
        self.assertEqual(
            self.client.post(self.url, json={"text": ""}, headers=self.headers).status_code,
            400,
        )
        model.assert_not_called()

    @patch("sim_language.translate", side_effect=OSError())
    def test_missing_model(self, _model):
        """Return HTTP 503 with zero steps when Ollama is offline or unreachable."""
        response = self.client.post(self.url, json=self.data, headers=self.headers)
        self.assertEqual(response.status_code, 503)
        self.assertNotIn("steps", response.json)

    def test_question_discards_partial_plan(self):
        """Discard partial model steps whenever the model asks a clarification question."""
        validated = validate({"question": "How far?", "steps": [{"action": "land", "value": 0}]})
        self.assertEqual(validated, {"question": "How far?", "steps": []})

    def test_reject_bad_outputs(self):
        """Reject unsupported actions, non-numeric values, and non-finite numbers."""
        for action, value in [("arm", 0), ("forward", True), ("hold", float("nan"))]:
            with self.assertRaises(ValueError):
                validate({"question": "", "steps": [{"action": action, "value": value}]})
