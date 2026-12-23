"""Unit tests for single-owner TLS authentication, setup/edit password rotation, and logout."""
import tempfile
import unittest
from unittest.mock import patch

from flask import Flask

import cockpit_auth

VALID_KEY_LEN_PASSWORD = "abcdef"


class LoginTest(unittest.TestCase):
    """Verify owner setup, login persistence, session invalidation, and TLS endpoint guards."""

    def setUp(self):
        """Mount cockpit_auth onto an isolated temporary SQLite directory and two test clients."""
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)

        app = Flask(__name__)
        cockpit_auth.install(app, folder.name)
        app.add_url_rule("/", view_func=lambda: "Cockpit")

        self.client = app.test_client()
        self.other = app.test_client()
        self.headers = {
            "Host": "flight.example",
            "X-Forwarded-Proto": "https",
            "Origin": "https://flight.example",
        }
        self.pilot = {"username": "Alex", "password": VALID_KEY_LEN_PASSWORD}
        self.setup = {
            "action": "setup",
            "current": "old",
            "confirm": self.pilot["password"],
            "remember": "yes",
            **self.pilot,
        }

    def post(self, data):
        """Submit form-encoded credentials to /account over mocked HTTPS headers."""
        return self.client.post("/account", headers=self.headers, data=data)

    def test_owner(self):
        """Verify first-time setup, remembered vs session cookies, password rotation, and logout."""
        with patch.object(cockpit_auth, "bootstrap_ok", side_effect=lambda candidate: candidate == "old"):
            self.assertEqual(self.post(dict(self.setup, current="wrong")).status_code, 401)
            self.assertEqual(self.post(dict(self.setup, password="short", confirm="short")).status_code, 400)
            response = self.post(self.setup)
            self.assertEqual(response.status_code, 303)
            for flag in ("HttpOnly", "Secure", "SameSite=Lax", "Max-Age=2592000"):
                self.assertIn(flag, response.headers["Set-Cookie"])

        self.assertEqual(self.client.get("/", headers=self.headers).text, "Cockpit")
        self.assertEqual(self.other.post("/account", headers=self.headers, data=self.setup).status_code, 409)
        self.assertEqual(
            self.other.post(
                "/account",
                headers=self.headers,
                data={"action": "login", "username": "farmer", "password": "old"},
            ).status_code,
            401,
        )

        other_login = self.other.post(
            "/account",
            headers=self.headers,
            data={"action": "login", **self.pilot},
        )
        self.assertEqual(other_login.status_code, 303)
        self.assertNotIn("Max-Age", other_login.headers["Set-Cookie"])

        new_password = "a new test password"
        edit_payload = {
            "action": "edit",
            "username": "Alex2",
            "password": new_password,
            "confirm": new_password,
            "current": self.pilot["password"],
        }
        self.assertEqual(self.post(edit_payload).status_code, 303)
        self.assertNotEqual(self.other.get("/", headers=self.headers).text, "Cockpit")
        self.assertEqual(self.post({"action": "logout"}).status_code, 303)
        self.assertNotEqual(self.client.get("/", headers=self.headers).text, "Cockpit")

    def test_access(self):
        """Verify unauthenticated requests, mismatched origins, and plain HTTP /account are blocked."""
        for path in ("/stream", "/api/status", "/ws", "/api/motor-test", "/media/x"):
            self.assertEqual(self.client.get(path, headers=self.headers).status_code, 401)

        self.assertEqual(self.client.post("/api/motor-test", headers=self.headers).status_code, 401)
        self.assertEqual(
            self.client.post(
                "/account",
                data=self.setup,
                headers=dict(self.headers, Origin="https://other.example"),
            ).status_code,
            403,
        )
        self.assertEqual(self.client.get("/account").status_code, 404)
