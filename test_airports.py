"""Run standalone with python -B test_airports.py. No network or real environment."""
import io
import os
import sys
import json
import sqlite3
import unittest
from contextlib import redirect_stdout
from types import SimpleNamespace
from unittest.mock import patch, Mock


class Airports(unittest.TestCase):
    def test_existing_delivery_offline(self):
        import runpy
        api = Mock()
        api.post.return_value.json.return_value = {"ok": True}
        with patch.dict(os.environ, dict(TELEGRAM_CHAT_ID="11", TELEGRAM_CHAT_ID_2="22",
                        TELEGRAM_TOKEN="fixture"), clear=True), patch.dict(sys.modules, requests=api), \
                redirect_stdout(io.StringIO()):
            runpy.run_path("test_telegram_delivery.py")
        self.assertEqual(api.post.call_count, 2)

    def test_default_off(self):
        with patch.dict(os.environ, {}, clear=True), patch.dict(sys.modules, requests=Mock()):
            import subscriptions as s
            self.assertFalse(s.ENABLED)
            self.assertFalse(s.allowed(11))
            self.assertEqual(s.origin({"origin_airport": "ala", "origin": "TAS"}), "ALA")
            self.assertEqual(s.origin({"destination": "ALA"}), "")

    def test_pipeline(self):
        with patch.dict(os.environ, dict(AIRPORT_SUBSCRIPTIONS="1", SEARCH_MODE="ala_tas",
                            ALERT_URL="https://fixture.invalid/alert", ALERT_KEY="a"*32,
                            TELEGRAM_CHAT_ID="11", TELEGRAM_CHAT_ID_2="22",
                            WEBHOOK_KEY="b"*32, TRAVELPAYOUTS_TOKEN="fixture"), clear=True), \
                patch.dict(sys.modules, requests=Mock()), redirect_stdout(io.StringIO()):
            import main as m
            import subscriptions as s

            def connect(*args):
                return sqlite3.connect("file:fixture?mode=memory&cache=shared", uri=True)
            keeper = connect()
            self.addCleanup(keeper.close)
            s.connect = connect
            s.initialize()
            menus, sent, blocked = {}, [], set()

            def tg(method, **kw):
                if "reply_markup" in kw:
                    menus[kw["chat_id"]] = [row[0] for row in kw["reply_markup"]["inline_keyboard"]]
                elif method == "sendMessage":
                    if kw["chat_id"] in blocked:
                        return False
                    sent.append((kw["chat_id"], kw["text"]))
                return True
            s.telegram = tg

            def request(path, data, **headers):
                raw = json.dumps(data).encode()
                status = []
                body = s.app(dict(PATH_INFO=path, REQUEST_METHOD="POST", CONTENT_LENGTH=len(raw),
                                  **{"wsgi.input": io.BytesIO(raw)}, **headers),
                             lambda result, _: status.append(int(result[:3])))
                return SimpleNamespace(status_code=status[0], json=lambda: json.loads(body[0]))

            def post(url, json, headers, **kw):
                return request("/alert", json, HTTP_AUTHORIZATION=headers["Authorization"])
            s.requests.post.side_effect = post

            def click(uid, value=None, kind="private"):
                msg = dict(chat=dict(id=uid, type=kind), message_id=5, text="/subscriptions")
                sender = {"from": {"id": uid}}
                data = dict(message={**msg, **sender}) if value is None else dict(
                    callback_query=dict(message=msg, id="fixture", data=value, **sender))
                self.assertEqual(request("/telegram", data,
                    HTTP_X_TELEGRAM_BOT_API_SECRET_TOKEN="b"*32).status_code, 200)

            def button(uid, index):
                return menus[uid][index]["callback_data"]

            self.assertEqual(request("/alert", {}).status_code, 403)
            self.assertEqual(request("/telegram", {}).status_code, 403)
            click(33)
            click(33, "airport:TAS:0")
            self.assertEqual(keeper.execute("SELECT COUNT(*) FROM prefs").fetchone()[0], 0)
            click(11, kind="group")
            self.assertFalse(menus)
            click(11)
            click(22)
            self.assertEqual(len(menus[11]), 2)
            first = button(11, 0)
            click(11, first)
            click(11, first)
            click(22, button(22, 1))
            self.assertTrue(menus[11][0]["text"].startswith("✅"))
            m.MONTHS = ["fixture"]
            m.load_sent_db = lambda: {"items": {}}
            m.save_sent_db = lambda db: self.assertFalse(db["items"])
            m.fetch_usd_rub_rate = lambda: dict(rate=90, checked_at=m.datetime(2026,1,1))
            m.send_long_telegram_message = lambda _: self.fail("legacy leak")
            price = 4000
            def flights(o,d,*args):
                return [dict(origin=o, destination=d, price=price, transfers=0,
                             departure_at=str(m.SEARCH_START_DATE)+"T12:00:00"),
                        dict(origin=d, price=1), dict(price=2)]
            m.get_flight_prices = flights
            keeper.execute("INSERT INTO prefs VALUES(33,'TAS',1)")
            keeper.commit()
            s.initialize()
            m.main()
            m.main()
            self.assertEqual(len(sent), 2)
            for uid, msg in sent:
                self.assertIn({11:"TAS → ALA",22:"ALA → TAS"}[uid], msg)
            click(22, button(22, 0))
            m.main()
            self.assertEqual(len(sent), 3)
            self.assertEqual(sent[-1][0], 22)
            self.assertIn("TAS → ALA", sent[-1][1])
            price -= 1
            blocked.add(11)
            with self.assertRaises(RuntimeError):
                m.main()
            blocked.clear()
            m.main()
            self.assertEqual(len(sent), 6)
            self.assertEqual(sent[-1][0], 11)
            original_routes = m.build_routes
            m.build_routes = lambda: [r for r in original_routes()
                                      if r["origin"] == "TAS" and r["destination"] == "BKK"]
            m.SEARCH_MODE = "main"
            m.main()
            self.assertEqual(len(sent), 8)
            m.SEARCH_MODE = "hubs"
            m.main()
            self.assertEqual(len(sent), 8)
            price = 12100
            m.get_flight_prices = lambda *args: [dict(flights(*args)[0], flight_number="other")]
            m.main()
            self.assertEqual(len(sent), 10)
            price -= 1
            m.main()
            self.assertEqual(len(sent), 10)
            m.get_flight_prices = flights
            m.build_routes = original_routes
            m.SEARCH_MODE = "ala_tas"
            price = 3900
            click(11, button(11, 0))
            click(11, first)
            click(22, button(22, 0))
            click(22, button(22, 1))
            price -= 1
            m.main()
            self.assertEqual(len(sent), 10)
            click(22, button(22, 1))
            m.SEARCH_MODE = "europe_ala"
            m.build_routes = lambda: original_routes()[:1]
            m.main()
            self.assertEqual(len(sent), 11)
            self.assertEqual(sent[-1][0], 22)
            self.assertIn("ALA →", sent[-1][1])


if __name__ == "__main__":
    unittest.main()
