# AI Agent

AI Agent — o‘zbek tilida ishlaydigan sun’iy intellekt yordamchisi.

## Imkoniyatlar
- Google Gemini orqali suhbat
- Kerak bo‘lganda internetdan qidiruv
- Rasm yuborib savol berish
- Pollinations orqali rasm yaratish (kuniga 10 ta limit)
- Ovozli yozish va javobni ovoz chiqarib o‘qish (brauzer qo‘llasa)

## Render sozlamalari
- Build command: `npm install`
- Start command: `npm start`

Environment variables:
- `GEMINI_API_KEY` — Google Gemini API kaliti
- `GEMINI_MODEL` — ixtiyoriy, standart: `gemini-2.5-flash`
- `POLLINATIONS_API_KEY` — rasm yaratish uchun
- `SESSION_SECRET` — ixtiyoriy, limit cookie imzosi uchun maxfiy kalit

API kalitlarini GitHub kodiga joylamang. Ularni Render → Environment bo‘limiga kiriting.
