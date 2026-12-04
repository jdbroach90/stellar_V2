"""Journey integration tests; all browser, SMTP, and captcha traffic is local/mocked.

Run with: python -m unittest discover -s tests -p 'test_journeys.py' -v
"""

import base64
from contextlib import closing
import csv
import io
import json
from pathlib import Path
from smtplib import SMTPResponseException
import sqlite3
import tempfile
import time
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

from flask import Flask, g

import codejet_analytics as analytics
import server


ROOT = Path(__file__).resolve().parents[1]
ADMIN_TOKEN = "journey-test-admin-" + "a" * 48
ORIGIN_KEY = "journey-test-origin-" + "b" * 48
FRONTDOOR_ID = "1982af9a-579b-4593-8708-a984de22bb77"
PUBLIC_IP = "8.8.8.8"
RETAIL_PAGE = "/retail-analytics-software"


class JourneyHelpers:
    """Shared fixtures, without inheriting or rediscovering another test suite."""

    def configure(self, app=None):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.db_path = str(Path(temporary.name) / "journeys.sqlite3")
        config = {
            "TESTING": True,
            "CJ_ANALYTICS_ENABLED": True,
            "CJ_ANALYTICS_DB_PATH": self.db_path,
            "CJ_ANALYTICS_ADMIN_TOKEN": ADMIN_TOKEN,
            "CJ_ANALYTICS_ORIGIN_KEY": ORIGIN_KEY,
            "CJ_ANALYTICS_FRONTDOOR_ID": FRONTDOOR_ID,
            "CJ_ANALYTICS_ALLOWED_ORIGINS": "https://codejet.app,https://www.codejet.app",
            "CJ_ANALYTICS_IP_MODE": "frontdoor",
            "CJ_ANALYTICS_LOCAL_DEV": False,
            "CJ_ANALYTICS_RETENTION_DAYS": 30,
        }
        if app is None:
            self.app = Flask(__name__, template_folder=str(ROOT / "templates"))
            self.app.config.update(config)
            analytics.init_analytics(self.app)
        else:
            self.app = app
            configuration = patch.dict(app.config, config)
            configuration.start()
            self.addCleanup(configuration.stop)
        self.client = self.app.test_client()

    def edge_headers(self):
        return {
            "X-CodeJet-Origin-Key": ORIGIN_KEY,
            "X-Azure-FDID": FRONTDOOR_ID,
            "X-Azure-SocketIP": PUBLIC_IP,
        }

    def post(self, path, payload, *, headers=None):
        supplied = {**self.edge_headers(), "Origin": "https://codejet.app"}
        supplied.update(headers or {})
        return self.client.post(path, json=payload, headers=supplied,
                                base_url="https://codejet.app")

    def admin_get(self, path, *, auth="bearer", headers=None):
        supplied = self.edge_headers()
        if auth == "bearer":
            supplied["Authorization"] = "Bearer " + ADMIN_TOKEN
        elif auth == "basic":
            encoded = base64.b64encode(("codejet:" + ADMIN_TOKEN).encode()).decode()
            supplied["Authorization"] = "Basic " + encoded
        elif auth:
            supplied["Authorization"] = auth
        supplied.update(headers or {})
        return self.client.get(path, headers=supplied, base_url="https://codejet.app")

    def context(self, initial_id, initial_page=RETAIL_PAGE, **changes):
        return {
            "page_view_id": initial_id,
            "sequence": 0,
            "client_time_ms": time.time() * 1000,
            "elapsed_seconds": 0,
            "visible_seconds": 0,
            "visibility": "visible",
            "path": initial_page,
            **changes,
        }

    def create_page(self, page=RETAIL_PAGE, *, previous=None, legacy=False,
                    campaign=None, context=None):
        page_view_id = str(uuid4())
        body = {"event_id": page_view_id, "page": page,
                "campaign": campaign or {}, "referrer_host": ""}
        if previous:
            body["visit_token"] = previous["visit_token"]
        if not legacy:
            body["context"] = self.context(page_view_id, page, **(context or {}))
        response = self.post("/_cj/analytics/visit", body)
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        return {**response.get_json(), "page": page, "page_view_id": page_view_id,
                "request_body": body}

    def event_body(self, state, event_type="page_heartbeat", *, legacy=False,
                   context=None, **changes):
        body = {"event_id": str(uuid4()), "visit_token": state["visit_token"],
                "event_type": event_type, "page": state["page"]}
        if not legacy:
            body["context"] = self.context(state["page_view_id"], state["page"],
                                            **{"sequence": 1, **(context or {})})
        if event_type.startswith("video_"):
            body.update(video_id=analytics.VIDEO_ID, position_seconds=0,
                        duration_seconds=81.31, played_seconds=0)
        body.update(changes)
        return body

    def record_event(self, state, event_type="page_heartbeat", **changes):
        body = self.event_body(state, event_type, **changes)
        response = self.post("/_cj/analytics/event", body)
        self.assertEqual(response.status_code, 204, response.get_data(as_text=True))
        return body

    def sql_rows(self, sql, parameters=()):
        with closing(sqlite3.connect(self.db_path)) as connection:
            connection.row_factory = sqlite3.Row
            return [dict(row) for row in connection.execute(sql, parameters)]

    def execute(self, sql, parameters=()):
        with closing(sqlite3.connect(self.db_path)) as connection:
            with connection:
                connection.execute(sql, parameters)

    def journey_data(self, state):
        with self.app.test_request_context("/_cj/analytics/visits/" + state["visit_id"],
                                           base_url="https://codejet.app"):
            g.cj_analytics_settings = analytics._settings()
            return analytics._journey_data(state["visit_id"])

    def csv_rows(self, response):
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        return list(csv.DictReader(io.StringIO(response.get_data(as_text=True).lstrip("\ufeff"))))


class JourneyTests(JourneyHelpers, unittest.TestCase):
    def setUp(self):
        self.configure()

    def test_detail_and_export_require_admin_and_trusted_edge(self):
        state = self.create_page()
        path = "/_cj/analytics/visits/" + state["visit_id"]
        for endpoint in (path, path + "/events.csv"):
            with self.subTest(endpoint=endpoint):
                denied = self.admin_get(endpoint, auth=None)
                self.assertEqual(denied.status_code, 401)
                self.assertIn("WWW-Authenticate", denied.headers)
                self.assertEqual(self.admin_get(endpoint, auth="Bearer wrong").status_code, 401)
                self.assertEqual(self.admin_get(endpoint, headers={
                    "X-CodeJet-Origin-Key": "wrong"
                }).status_code, 403)
                for auth in ("basic", "bearer"):
                    response = self.admin_get(endpoint, auth=auth)
                    self.assertEqual(response.status_code, 200)
                    self.assertIn("no-store", response.headers["Cache-Control"])
                    self.assertIn("frame-ancestors 'none'", response.headers["Content-Security-Policy"])
                    self.assertIn("default-src 'none'", response.headers["Content-Security-Policy"])
                    self.assertEqual(response.headers["X-Content-Type-Options"], "nosniff")
                    self.assertIn("noindex", response.headers["X-Robots-Tag"])
                    self.assertNotIn(ADMIN_TOKEN, response.get_data(as_text=True))
                    self.assertNotIn(ORIGIN_KEY, response.get_data(as_text=True))

    def test_unknown_or_malformed_session_is_not_disclosed_before_auth(self):
        for identifier in (str(uuid4()), "not-a-session"):
            for suffix in ("", "/events.csv"):
                path = "/_cj/analytics/visits/" + identifier + suffix
                self.assertEqual(self.admin_get(path, auth=None).status_code, 401)
                expected = 400 if identifier == "not-a-session" else 404
                self.assertEqual(self.admin_get(path).status_code, expected)

    def test_legacy_three_page_journey_survives_additive_schema_upgrade(self):
        first = self.create_page(legacy=True)
        video = self.record_event(first, "video_ended", legacy=True,
                                  played_seconds=81.31, position_seconds=81.31)
        second = self.create_page(previous=first, legacy=True)
        third = self.create_page("/", previous=second, legacy=True)
        start = time.time() - 180
        for identifier, offset in ((first["page_view_id"], 0), (video["event_id"], 81.31),
                                   (second["page_view_id"], 90), (third["page_view_id"], 120)):
            self.execute("UPDATE events SET received_at=? WHERE event_id=?", (start + offset, identifier))
        self.execute("UPDATE visits SET created_at=?,last_seen=? WHERE visit_id=?",
                     (start, start + 144, first["visit_id"]))
        # This is the original deployed database shape: no extension table yet.
        self.execute("DROP TABLE event_details")

        journey = self.journey_data(first)
        self.assertEqual(journey["summary"]["page_views"], 3)
        self.assertEqual(journey["summary"]["event_count"], 4)
        self.assertEqual([p["path"] for p in journey["pages"]], [RETAIL_PAGE, RETAIL_PAGE, "/"])
        self.assertEqual(journey["summary"]["legacy_pages"], 3)
        self.assertEqual(journey["summary"]["enhanced_pages"], 0)
        self.assertIsNone(journey["summary"]["visible_seconds"])
        for page in journey["pages"]:
            self.assertTrue(page["is_legacy"])
            self.assertIsNone(page["elapsed_seconds"])
            self.assertIsNone(page["visible_seconds"])
            self.assertIn(page["navigation_cause_label"].lower(), {"unknown", "not recorded"})
        self.assertTrue(all(e["time_source"] == "server" for e in journey["events"]))
        self.assertEqual(self.sql_rows("SELECT * FROM event_details"), [])

        rows = self.csv_rows(self.admin_get("/_cj/analytics/visits/" + first["visit_id"] + "/events.csv"))
        self.assertEqual([row["page"] for row in rows if row["event_type"] == "page_view"],
                         [RETAIL_PAGE, RETAIL_PAGE, "/"])
        self.assertTrue(all(not row["client_at_utc"] and not row["navigation_cause"] for row in rows))

    def test_retried_page_and_event_do_not_duplicate_counts_or_change_original_context(self):
        state = self.create_page()
        response = self.post("/_cj/analytics/visit", state["request_body"])
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["visit_id"], state["visit_id"])
        body = self.record_event(state, context={"elapsed_seconds": 20, "visible_seconds": 12})
        retry = self.post("/_cj/analytics/event", body)
        self.assertEqual(retry.status_code, 204)
        changed = {**body, "context": {**body["context"], "visible_seconds": 19}}
        self.assertEqual(self.post("/_cj/analytics/event", changed).status_code, 204)
        rows = self.sql_rows("SELECT details_json FROM event_details WHERE event_id=?", (body["event_id"],))
        self.assertEqual(json.loads(rows[0]["details_json"])["visible_seconds"], 12)
        self.assertEqual(len(self.sql_rows("SELECT * FROM events")), 2)
        self.assertEqual(len(self.sql_rows("SELECT * FROM event_details")), 2)
        changed_type = {**body, "event_type": "page_visible"}
        self.assertEqual(self.post("/_cj/analytics/event", changed_type).status_code, 409)
        summary = self.csv_rows(self.admin_get("/_cj/analytics/report.csv"))[0]
        self.assertEqual(summary["page_views"], "1")

    def test_page_binding_rejects_cross_session_missing_and_wrong_page_context(self):
        state = self.create_page()
        other = self.create_page()
        for page_view_id in (other["page_view_id"], str(uuid4())):
            body = self.event_body(state, context={"page_view_id": page_view_id})
            self.assertEqual(self.post("/_cj/analytics/event", body).status_code, 400)
        body = self.event_body(state, page="/", context={"path": "/"})
        self.assertEqual(self.post("/_cj/analytics/event", body).status_code, 400)
        body = self.event_body(state, "form_started", context={"page_view_id": other["page_view_id"]})
        self.assertEqual(self.post("/_cj/analytics/event", body).status_code, 400)
        self.assertEqual(len(self.sql_rows("SELECT * FROM events")), 2)

    def test_untrusted_context_fields_metrics_and_paths_are_rejected(self):
        state = self.create_page()
        cases = [
            {"email": "never-store@example.com"},
            {"sequence": True}, {"sequence": -1}, {"sequence": 1.5},
            {"client_time_ms": float("nan")}, {"client_time_ms": float("inf")},
            {"client_time_ms": True},
            {"elapsed_seconds": -1}, {"visible_seconds": float("nan")},
            {"elapsed_seconds": 1, "visible_seconds": 2},
            {"elapsed_seconds": 86401}, {"visibility": "focused"},
            {"navigation_cause": "human_verified"}, {"initiator": "human"},
            {"form_id": "customer@example.com"}, {"interaction": "email_field"},
            {"path": RETAIL_PAGE + "?email=never-store@example.com"},
            {"path": RETAIL_PAGE + "#arbitrary-private-value"},
            {"target_path": "https://example.com/private"},
            {"target_path": "//example.com/private"},
            {"target_path": "/demo?token=private"},
            {"source_path": "/send_email"},
        ]
        for invalid in cases:
            with self.subTest(invalid=invalid):
                response = self.post("/_cj/analytics/event", self.event_body(state, context=invalid))
                self.assertEqual(response.status_code, 400, response.get_data(as_text=True))
        missing = self.event_body(state)
        del missing["context"]["visible_seconds"]
        self.assertEqual(self.post("/_cj/analytics/event", missing).status_code, 400)
        self.assertEqual(len(self.sql_rows("SELECT * FROM events")), 1)
        self.assertNotIn("never-store@example.com", json.dumps(self.sql_rows("SELECT * FROM event_details")))

    def test_new_events_require_context_and_browser_cannot_claim_accepted_form(self):
        state = self.create_page()
        for event_type in ("page_heartbeat", "form_started", "navigation", "video_paused"):
            body = self.event_body(state, event_type, legacy=True)
            self.assertEqual(self.post("/_cj/analytics/event", body).status_code, 400)
        attempted = self.event_body(state, "form_submitted", context={"form_id": "contact"})
        self.assertEqual(self.post("/_cj/analytics/event", attempted).status_code, 400)
        bad_page = dict(state["request_body"])
        bad_page["context"] = {**bad_page["context"], "page_view_id": str(uuid4())}
        self.assertEqual(self.post("/_cj/analytics/visit", bad_page).status_code, 400)

    def test_anchor_navigation_and_form_events_do_not_increase_page_opens(self):
        state = self.create_page()
        for index, event_type in enumerate(("navigation", "form_impression", "form_started",
                                             "form_submit_attempt", "page_restored"), 1):
            context = {"sequence": index, "elapsed_seconds": index, "visible_seconds": index}
            if event_type == "navigation":
                context.update(path=RETAIL_PAGE + "#demo-contact", target_path=RETAIL_PAGE + "#demo-contact",
                               navigation_cause="link_click", initiator="manual")
            elif event_type.startswith("form_"):
                context["form_id"] = "contact"
            else:
                context.update(navigation_type="restore", navigation_cause="history")
            self.record_event(state, event_type, context=context)
        row = self.csv_rows(self.admin_get("/_cj/analytics/report.csv"))[0]
        self.assertEqual(row["page_views"], "1")
        summary = self.journey_data(state)["summary"]
        self.assertEqual((summary["form_impressions"], summary["form_starts"],
                          summary["form_attempts"], summary["form_submissions"]), (1, 1, 1, 0))
        self.create_page(previous=state, context={"navigation_type": "reload"})
        row = self.csv_rows(self.admin_get("/_cj/analytics/report.csv"))[0]
        self.assertEqual(row["page_views"], "2")

    def test_out_of_order_delivery_uses_client_order_and_cumulative_visible_time(self):
        started_ms = time.time() * 1000 - 30000
        state = self.create_page(context={"client_time_ms": started_ms})
        later = self.record_event(state, "page_hidden", context={
            "sequence": 2, "client_time_ms": started_ms + 20000,
            "elapsed_seconds": 20, "visible_seconds": 12, "visibility": "hidden",
        })
        earlier = self.record_event(state, "page_heartbeat", context={
            "sequence": 1, "client_time_ms": started_ms + 10000,
            "elapsed_seconds": 10, "visible_seconds": 10,
        })
        journey = self.journey_data(state)
        self.assertEqual([event["event_id"] for event in journey["events"]],
                         [state["page_view_id"], earlier["event_id"], later["event_id"]])
        self.assertEqual(journey["pages"][0]["visible_seconds"], 12)
        self.assertEqual(journey["pages"][0]["elapsed_seconds"], 20)
        self.assertEqual(journey["summary"]["visible_seconds"], 12)
        self.assertTrue(all(event["time_source"] == "aligned" for event in journey["events"]))

    def test_browser_clock_changes_cannot_reverse_monotonic_page_history(self):
        start = int(time.time()) - 100
        state = self.create_page(context={"client_time_ms": (start + 60) * 1000})
        first = self.record_event(state, context={
            "sequence": 1, "client_time_ms": (start + 70) * 1000,
            "elapsed_seconds": 10, "visible_seconds": 10,
        })
        backward = self.record_event(state, context={
            "sequence": 2, "client_time_ms": (start - 3600 + 20) * 1000,
            "elapsed_seconds": 20, "visible_seconds": 15,
        })
        forward = self.record_event(state, context={
            "sequence": 3, "client_time_ms": (start + 7200 + 30) * 1000,
            "elapsed_seconds": 30, "visible_seconds": 25,
        })
        expected = [state["page_view_id"], first["event_id"], backward["event_id"], forward["event_id"]]
        for identifier, elapsed in zip(expected, (0, 10, 20, 30)):
            self.execute("UPDATE events SET received_at=? WHERE event_id=?", (start + elapsed, identifier))

        journey = self.journey_data(state)
        events = journey["events"]
        self.assertEqual([event["event_id"] for event in events], expected)
        self.assertEqual([event["since_start_seconds"] for event in events], [0, 10, 20, 30])
        self.assertTrue(all(event["time_source"] == "aligned" for event in events))
        # Raw clocks remain available for diagnosis even though they do not
        # control the displayed order alongside server-generated events.
        self.assertLess(events[2]["client_at_utc"], events[0]["client_at_utc"])
        self.assertGreater(events[3]["client_at_utc"], events[1]["client_at_utc"])
        self.assertEqual(journey["pages"][0]["elapsed_seconds"], 30)
        self.assertEqual(journey["pages"][0]["visible_seconds"], 25)

    def test_history_restore_preserves_time_away_without_inflating_page_duration(self):
        start = int(time.time()) - 180
        original = self.create_page(context={"client_time_ms": (start + 60) * 1000})
        departure = self.record_event(original, "page_exit", context={
            "sequence": 1, "client_time_ms": (start + 65) * 1000,
            "elapsed_seconds": 5, "visible_seconds": 5,
        })
        intervening = self.create_page("/", previous=original,
                                        context={"client_time_ms": (start + 66) * 1000})
        intervening_progress = self.record_event(intervening, context={
            "sequence": 1, "client_time_ms": (start + 126) * 1000,
            "elapsed_seconds": 60, "visible_seconds": 60,
        })
        restored = self.record_event(original, "page_restored", context={
            "sequence": 2, "client_time_ms": (start + 185) * 1000,
            "elapsed_seconds": 5, "visible_seconds": 5,
            "navigation_type": "restore", "navigation_cause": "history",
        })
        resumed = self.record_event(original, context={
            "sequence": 3, "client_time_ms": (start + 190) * 1000,
            "elapsed_seconds": 10, "visible_seconds": 10,
        })
        schedule = [(original["page_view_id"], 0), (departure["event_id"], 5),
                    (intervening["page_view_id"], 6), (intervening_progress["event_id"], 66),
                    (restored["event_id"], 125), (resumed["event_id"], 130)]
        for identifier, elapsed in schedule:
            self.execute("UPDATE events SET received_at=? WHERE event_id=?", (start + elapsed, identifier))
        self.execute("UPDATE visits SET created_at=?,last_seen=? WHERE visit_id=?",
                     (start, start + 130, original["visit_id"]))

        journey = self.journey_data(original)
        self.assertEqual([event["event_id"] for event in journey["events"]],
                         [identifier for identifier, _ in schedule])
        self.assertEqual([event["since_start_seconds"] for event in journey["events"]],
                         [elapsed for _, elapsed in schedule])
        self.assertEqual(journey["events"][-2]["page_number"], 1)
        self.assertEqual(journey["summary"]["page_views"], 2)
        self.assertEqual(journey["pages"][0]["elapsed_seconds"], 10)
        self.assertEqual(journey["pages"][0]["visible_seconds"], 10)
        self.assertEqual(journey["summary"]["visible_seconds"], 70)
        self.assertEqual(journey["summary"]["elapsed_seconds"], 130)

    def test_untrusted_campaign_is_escaped_in_detail_html(self):
        attack = '<img src=x onerror=alert(1)>'
        state = self.create_page(campaign={"utm_campaign": attack})
        response = self.admin_get("/_cj/analytics/visits/" + state["visit_id"])
        self.assertEqual(response.status_code, 200)
        html = response.get_data(as_text=True)
        self.assertNotIn(attack, html)
        self.assertIn("&lt;img src=x onerror=alert(1)&gt;", html)

    def test_journey_csv_neutralizes_formula_like_legacy_text(self):
        state = self.create_page(legacy=True)
        # Defensive export handling also covers records written by older code.
        self.execute("UPDATE events SET page=? WHERE event_id=?", ("=1+1", state["page_view_id"]))
        response = self.admin_get("/_cj/analytics/visits/" + state["visit_id"] + "/events.csv")
        rows = self.csv_rows(response)
        self.assertEqual(rows[0]["page"], "'=1+1")
        self.assertEqual(rows[0]["path"], "'=1+1")
        self.assertIn("attachment", response.headers["Content-Disposition"])

    def test_retention_prunes_detail_rows_with_their_session(self):
        state = self.create_page()
        self.record_event(state)
        expired = time.time() - 31 * 86400
        self.execute("UPDATE events SET received_at=?", (expired,))
        self.execute("UPDATE visits SET created_at=?,last_seen=?", (expired, expired))
        response = self.admin_get("/_cj/analytics/visits/" + state["visit_id"])
        self.assertEqual(response.status_code, 404)
        for table in ("visits", "events", "event_details"):
            self.assertEqual(self.sql_rows("SELECT COUNT(*) AS total FROM " + table)[0]["total"], 0)


class ContactJourneyTests(JourneyHelpers, unittest.TestCase):
    def setUp(self):
        self.configure(server.app)
        for name, value in (("RECAPTCHA_SECRET_KEY", "test-captcha-secret"),
                            ("SMTP_EMAIL", "test-sender@example.com"),
                            ("SMTP_PASS", "test-smtp-password")):
            change = patch.object(server, name, value)
            change.start()
            self.addCleanup(change.stop)

    def contact_form(self, state):
        return {
            "g-recaptcha-response": "PRIVATE_CAPTCHA_VALUE",
            "email": "private-customer@example.com", "first_name": "PrivateFirstName",
            "last_name": "PrivateLastName", "company": "Private Company Name",
            "message": "PRIVATE_BODY: Please help us connect our retail reports.",
            "source_page": "retail-analytics-software",
            "cj_analytics_visit_token": state["visit_token"],
            "cj_analytics_page_view_id": state["page_view_id"],
            "cj_analytics_submission_id": str(uuid4()),
        }

    def submit(self, form, *, headers=None, captcha=True, smtp_error=False):
        verification = Mock()
        verification.json.return_value = {"success": captcha, "score": 0.9, "action": "submit"}
        # Front Door injects the analytics origin secret only on /_cj/*, not
        # on this public contact route. The signed visit/page binding suffices.
        supplied = {"Origin": "https://codejet.app", **(headers or {})}
        with patch.object(server.requests, "post", return_value=verification), patch.object(server, "SMTP") as smtp:
            if smtp_error:
                smtp.return_value.__enter__.return_value.send_message.side_effect = SMTPResponseException(
                    550, b"PRIVATE_PROVIDER_ERROR")
            response = self.client.post("/send_email", data=form, headers=supplied,
                                        base_url="https://codejet.app")
            return response, smtp.return_value.__enter__.return_value.send_message.call_count

    def submitted_events(self):
        return self.sql_rows("SELECT * FROM events WHERE event_type='form_submitted'")

    def test_only_smtp_accepted_contact_records_submission_without_form_contents(self):
        state = self.create_page()
        form = self.contact_form(state)
        response, sends = self.submit(form)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(sends, 1)
        self.assertIn(b"codejet_form_submitted", response.data)
        events = self.submitted_events()
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["visit_id"], state["visit_id"])
        self.assertEqual(events[0]["page"], RETAIL_PAGE)
        recorded = json.dumps(self.sql_rows("SELECT * FROM events") + self.sql_rows("SELECT * FROM event_details"))
        for key in ("email", "first_name", "last_name", "company", "message", "g-recaptcha-response"):
            self.assertNotIn(form[key], recorded)
        self.assertNotIn(state["visit_token"], recorded)
        # A repeated delivery cannot inflate the first-party acceptance count.
        repeated, _ = self.submit(form)
        self.assertEqual(repeated.status_code, 200)
        self.assertEqual(len(self.submitted_events()), 1)

    def test_fast_browser_clock_cannot_place_server_acceptance_before_page_open(self):
        start = int(time.time()) - 90
        state = self.create_page(context={"client_time_ms": (start + 60) * 1000})
        response, sends = self.submit(self.contact_form(state))
        self.assertEqual((response.status_code, sends), (200, 1))
        accepted = self.submitted_events()[0]
        self.execute("UPDATE events SET received_at=? WHERE event_id=?", (start, state["page_view_id"]))
        self.execute("UPDATE events SET received_at=? WHERE event_id=?", (start + 30, accepted["event_id"]))
        self.execute("UPDATE visits SET created_at=?,last_seen=? WHERE visit_id=?",
                     (start, start + 30, state["visit_id"]))

        journey = self.journey_data(state)
        opening, submitted = journey["events"]
        self.assertEqual([opening["event_id"], submitted["event_id"]],
                         [state["page_view_id"], accepted["event_id"]])
        self.assertEqual(opening["time_source"], "aligned")
        self.assertEqual(submitted["time_source"], "server")
        self.assertEqual(submitted["since_start_seconds"], 30)
        self.assertGreater(opening["client_at_utc"], submitted["timestamp_utc"])
        self.assertLess(opening["timestamp_utc"], submitted["timestamp_utc"])
        self.assertEqual(journey["summary"]["form_submissions"], 1)

    def test_invalid_verification_fields_or_smtp_failure_never_record_success(self):
        state = self.create_page()
        form = self.contact_form(state)
        denied, sends = self.submit(form, captcha=False)
        self.assertEqual((denied.status_code, sends), (403, 0))
        invalid, sends = self.submit({**form, "company": ""})
        self.assertEqual((invalid.status_code, sends), (400, 0))
        failed, _ = self.submit(form, smtp_error=True)
        self.assertEqual(failed.status_code, 502)
        self.assertNotIn(b"codejet_form_submitted", failed.data)
        self.assertEqual(self.submitted_events(), [])

    def test_contact_uses_previously_authenticated_ip_not_form_request_headers(self):
        state = self.create_page()
        response, sends = self.submit(self.contact_form(state), headers={
            "X-Azure-SocketIP": "1.1.1.1",
            "X-Forwarded-For": "9.9.9.9",
            "X-CodeJet-Origin-Key": "untrusted-form-header",
        })
        self.assertEqual((response.status_code, sends), (200, 1))
        events = self.submitted_events()
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["client_ip"], PUBLIC_IP)
        self.assertEqual(events[0]["ip_source"], "frontdoor_socket")
        visit = self.sql_rows("SELECT last_ip FROM visits WHERE visit_id=?", (state["visit_id"],))[0]
        self.assertEqual(visit["last_ip"], PUBLIC_IP)

    def test_untrusted_or_opted_out_analytics_does_not_block_contact_or_record_success(self):
        state = self.create_page()
        other = self.create_page()
        form = self.contact_form(state)
        cases = [
            ({"cj_analytics_visit_token": "invalid-token"}, {}),
            ({"cj_analytics_page_view_id": other["page_view_id"]}, {}),
            ({"cj_analytics_submission_id": "invalid-id"}, {}),
            ({}, {"DNT": "1"}),
            ({}, {"Sec-GPC": "1"}),
            ({}, {"Origin": "https://example.com"}),
            ({}, {"Sec-Fetch-Site": "cross-site"}),
        ]
        for changes, headers in cases:
            with self.subTest(changes=tuple(changes), headers=tuple(headers)):
                response, sends = self.submit({**form, **changes}, headers=headers)
                self.assertEqual((response.status_code, sends), (200, 1))
                self.assertIn(b"codejet_form_submitted", response.data)
                self.assertEqual(self.submitted_events(), [])

    def test_disabled_or_unavailable_analytics_cannot_break_successful_contact(self):
        state = self.create_page()
        form = self.contact_form(state)
        unusable_directory = Path(self.db_path).parent / "not-a-database"
        unusable_directory.mkdir()
        cases = (
            {"CJ_ANALYTICS_ENABLED": False},
            {"CJ_ANALYTICS_ADMIN_TOKEN": "incomplete"},
            {"CJ_ANALYTICS_DB_PATH": str(unusable_directory)},
        )
        for changes in cases:
            with self.subTest(configuration=tuple(changes)), patch.dict(self.app.config, changes):
                response, sends = self.submit(form)
                self.assertEqual((response.status_code, sends), (200, 1))
                self.assertIn(b"codejet_form_submitted", response.data)
        self.assertEqual(self.submitted_events(), [])


if __name__ == "__main__":
    unittest.main()
