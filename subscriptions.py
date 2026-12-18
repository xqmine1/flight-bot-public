import json
import os
import time
import hmac
import sqlite3
from contextlib import closing
from pathlib import Path

import requests
from config import DEDUP_KEEP_DAYS

AIRPORTS = {"TAS": "Ташкент", "ALA": "Алматы"}
FLAG = os.getenv("AIRPORT_SUBSCRIPTIONS", "")
if FLAG not in ("", "0", "1"):
    raise ValueError("Invalid AIRPORT_SUBSCRIPTIONS")
ENABLED = FLAG == "1"


def origin(ticket):
    return str(ticket.get("origin_airport") or ticket.get("origin") or "").strip().upper()


def publish(item, message):
    t = item["_ticket"]
    code = origin(t)
    if code not in AIRPORTS or code != item["_route"]["origin"]:
        raise ValueError("Unexpected departure")
    url = os.environ["ALERT_URL"]
    if not url.startswith("https://") or len(os.environ.get("ALERT_KEY", "")) < 32:
        raise ValueError("HTTPS and private alert key required")
    payload = dict(origin=code, destination=item["_route"]["destination"],
                   departure=t["departure_at"], airline=t.get("airline"),
                   flight=t.get("flight_number"), transfers=t.get("transfers"),
                   price=int(t["price"]), near=item["price_status"] == "near_limit",
                   message=message)
    response = requests.post(url, json=payload, timeout=(5, 20), allow_redirects=False,
                             headers={"Authorization": "Bearer " + os.environ["ALERT_KEY"]})
    if response.status_code != 200 or response.json() != {"ok": True}:
        raise RuntimeError("Private delivery failed")


def telegram(method, **payload):
    r = requests.post("https://api.telegram.org/bot" + os.environ["TELEGRAM_TOKEN"]
                      + "/" + method, json=payload, timeout=8, allow_redirects=False)
    if r.status_code != 200 or r.json().get("ok") is not True:
        return False
    return True


def connect(init=False):
    path = Path(os.environ["SUB_DB"])
    if not path.is_absolute():
        raise ValueError("Absolute private database path required")
    return sqlite3.connect(path.as_uri() + ("?mode=rwc" if init else "?mode=rw"),
                           uri=True, timeout=30)


def initialize():
    with closing(connect(True)) as db:
        db.executescript("""
        CREATE TABLE IF NOT EXISTS prefs(uid INTEGER, code TEXT, rev INTEGER, PRIMARY KEY(uid,code));
        CREATE TABLE IF NOT EXISTS sent(uid INTEGER, flight TEXT, price INTEGER, started INTEGER,
                          PRIMARY KEY(uid,flight));
        CREATE TABLE IF NOT EXISTS near(uid INTEGER, route TEXT, PRIMARY KEY(uid,route));
        CREATE INDEX IF NOT EXISTS sent_started ON sent(started);
        """)


def recipients():
    values = (os.getenv(name, "").strip() for name in ("TELEGRAM_CHAT_ID", "TELEGRAM_CHAT_ID_2"))
    return {int(v) for v in values if v.isdecimal() and int(v) > 0}


def allowed(uid):
    return type(uid) is int and uid in recipients()


def update(db, data):
    cb = data.get("callback_query")
    msg = (cb or data).get("message") or {}
    chat = msg.get("chat", {})
    uid = chat.get("id")
    if not allowed(uid) or chat.get("type") != "private" or uid != (cb or msg).get("from", {}).get("id"):
        return
    command = (msg.get("text") or "").split(" ", 1)[0].split("@")[0]
    if not cb and command not in ("/start", "/subscriptions"):
        return
    with db:
        db.execute("BEGIN IMMEDIATE")
        rev = dict(db.execute("SELECT code,rev FROM prefs WHERE uid=?", (uid,)))
        if cb:
            # Each button is valid for one revision of this airport only.
            for code in AIRPORTS:
                n = rev.get(code, 0)
                if cb.get("data") == f"airport:{code}:{n}":
                    rev[code] = n + 1
                    db.execute("INSERT OR REPLACE INTO prefs VALUES(?,?,?)", (uid, code, n+1))
        buttons = [[dict(text=("✅ " if rev.get(c, 0) % 2 else "⬜ ") + c + " " + name,
                         callback_data=f"airport:{c}:{rev.get(c, 0)}")]
                   for c, name in AIRPORTS.items()]
        menu = dict(chat_id=uid, reply_markup={"inline_keyboard": buttons})
    if cb:
        telegram("answerCallbackQuery", callback_query_id=cb["id"])
        if not telegram("editMessageReplyMarkup", message_id=msg["message_id"], **menu):
            print("Menu unchanged or unavailable. Refresh via /subscriptions")
    elif not telegram("sendMessage", text="Вылет из аэропорта · ✅ подписка включена", **menu):
        print("Menu delivery rejected")


def deliver(db, p):
    code = p["origin"]
    if code not in AIRPORTS:
        raise ValueError("Unknown airport")
    route = code + "|" + p["destination"]
    key = json.dumps([route, p["departure"], p["airline"], p["flight"], p["transfers"]])
    if not recipients():
        raise RuntimeError("Missing allowed recipients")
    with db:
        db.execute("DELETE FROM sent WHERE started < ?", (int(time.time()) - DEDUP_KEEP_DAYS * 86400,))
    users = db.execute("SELECT uid FROM prefs WHERE code=? AND rev%2=1", (code,)).fetchall()
    failed = False
    for (uid,) in users:
        if not allowed(uid):
            continue
        with db:
            db.execute("BEGIN IMMEDIATE")
            if not db.execute("SELECT 1 FROM prefs WHERE uid=? AND code=? AND rev%2=1",
                              (uid, code)).fetchone():
                continue
            if p["near"] and db.execute("SELECT 1 FROM near WHERE uid=? AND route=?",
                                         (uid, route)).fetchone():
                continue
            now = int(time.time())
            old = db.execute("SELECT price,started FROM sent WHERE uid=? AND flight=?",
                             (uid, key)).fetchone()
            if old and old[1] >= now - DEDUP_KEEP_DAYS * 86400:
                if old[0] <= p["price"]:
                    continue
                now = old[1]
            try:
                ok = telegram("sendMessage", chat_id=uid, text=p["message"],
                              parse_mode="HTML", disable_web_page_preview=True)
            except requests.RequestException:
                ok = False
            if not ok:
                failed = True
                continue
            db.execute("INSERT OR REPLACE INTO sent VALUES(?,?,?,?)", (uid,key,p["price"],now))
            if p["near"]:
                db.execute("INSERT INTO near VALUES(?,?)", (uid,route))
    return not failed


def app(env, start):
    status = "403 Forbidden"
    try:
        alert = env["PATH_INFO"] == "/alert"
        secret = os.environ["ALERT_KEY" if alert else "WEBHOOK_KEY"]
        header = "HTTP_AUTHORIZATION" if alert else "HTTP_X_TELEGRAM_BOT_API_SECRET_TOKEN"
        expected = ("Bearer " if alert else "") + secret
        if (env["REQUEST_METHOD"] == "POST" and env["PATH_INFO"] in ("/alert", "/telegram")
                and len(secret) >= 32 and hmac.compare_digest(env.get(header, "").encode(), expected.encode())):
            size = int(env["CONTENT_LENGTH"])
            if 0 < size <= 65536:
                data = json.loads(env["wsgi.input"].read(size))
                with closing(connect()) as db:
                    if alert:
                        if not deliver(db, data):
                            raise RuntimeError()
                    else:
                        update(db, data)
                status = "200 OK"
    except Exception:
        print("Subscription service failed", flush=True)
        status = "503 Service Unavailable"
    start(status, [("Content-Type", "application/json")])
    return [b'{"ok":true}' if status == "200 OK" else b'{"ok":false}']


if __name__ == "__main__":
    initialize()
