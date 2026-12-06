import os

import requests


TELEGRAM_TOKEN = os.getenv("TELEGRAM_TOKEN")
CHAT_IDS = list(
    dict.fromkeys(
        chat_id.strip()
        for chat_id in (os.getenv("TELEGRAM_CHAT_ID"), os.getenv("TELEGRAM_CHAT_ID_2"))
        if chat_id and chat_id.strip()
    )
)

if not TELEGRAM_TOKEN:
    raise SystemExit("Не задан TELEGRAM_TOKEN.")

if not CHAT_IDS:
    raise SystemExit("Не задан ни один Telegram chat ID.")

url = f"https://api.telegram.org/bot{TELEGRAM_TOKEN}/sendMessage"
message = (
    "🧪 <b>Тест доставки Flight Bot</b>\n\n"
    "Проверка доставки уведомлений в этот чат."
)
failed = 0

for index, chat_id in enumerate(CHAT_IDS, start=1):
    try:
        response = requests.post(
            url,
            data={
                "chat_id": chat_id,
                "text": message,
                "parse_mode": "HTML",
                "disable_web_page_preview": True,
            },
            timeout=30,
        )
        response.raise_for_status()
        data = response.json()
        if not data.get("ok"):
            raise RuntimeError("Telegram API отклонил отправку")
        print(f"Получатель {index}/{len(CHAT_IDS)}: сообщение принято Telegram.")
    except Exception:
        failed += 1
        print(f"Получатель {index}/{len(CHAT_IDS)}: отправка не прошла.")

if failed:
    raise SystemExit(
        f"Тест не пройден: отправка не прошла для {failed} из {len(CHAT_IDS)} получателей."
    )

print(f"Тест пройден: Telegram принял сообщение для всех получателей ({len(CHAT_IDS)}/{len(CHAT_IDS)}).")
