const express = require("express");
const path = require("path");
const crypto = require("crypto");

const app = express();
app.use(express.json({ limit: "8mb" }));
app.use(express.static(path.join(__dirname, "public")));

function decodeHtml(value = "") {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function cleanText(value = "") {
  return decodeHtml(value.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ")).trim();
}

const searchCache = new Map();

function shouldSearchWeb(message) {
  return /\b(internet|qidir|qidiruv|izlab ber|topib ber|yangilik|bugun|hozir|kecha|ertaga|narx|qancha turadi|valyuta|dollar kursi|ob.?havo|prognoz|latest|news|today|current|price|weather|exchange rate)\b/i.test(message);
}

async function searchWeb(query) {
  const cacheKey = query.toLocaleLowerCase("uz").trim();
  const cached = searchCache.get(cacheKey);
  if (cached && Date.now() - cached.time < 60_000) return cached.results;

  const url = "https://html.duckduckgo.com/html/?q=" + encodeURIComponent(query);
  const response = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; AIBEK/1.0; +https://ai-bek-world.onrender.com)",
      "Accept": "text/html"
    },
    signal: AbortSignal.timeout(4000)
  });
  if (!response.ok) throw new Error("Internet qidiruv xizmati javob bermadi.");
  const html = await response.text();
  const links = [...html.matchAll(/<a\b(?=[^>]*class=["'][^"']*\bresult__a\b[^"']*["'])[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)];
  const snippets = [...html.matchAll(/<[^>]*class=["'][^"']*\bresult__snippet\b[^"']*["'][^>]*>([\s\S]*?)<\/[^>]+>/gi)];
  const results = links.slice(0, 5).map((match, index) => {
    let href = decodeHtml(match[1]);
    try {
      const parsed = new URL(href, "https://duckduckgo.com");
      const redirected = parsed.searchParams.get("uddg");
      if (redirected) href = redirected;
    } catch {}
    return {
      title: cleanText(match[2]).slice(0, 180),
      url: href,
      snippet: cleanText(snippets[index]?.[1] || "").slice(0, 500)
    };
  }).filter(item => item.title && /^https?:\/\//i.test(item.url));

  searchCache.set(cacheKey, { time: Date.now(), results });
  if (searchCache.size > 100) searchCache.delete(searchCache.keys().next().value);
  return results;
}


function readQuotaCookie(req) {
  const raw = String(req.headers.cookie || "").split(";").map(x => x.trim()).find(x => x.startsWith("aibek_quota="));
  if (!raw) return null;
  const token = raw.slice("aibek_quota=".length);
  const dot = token.lastIndexOf(".");
  if (dot < 1) return null;
  const body = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  const secret = process.env.SESSION_SECRET || process.env.GEMINI_API_KEY || process.env.POLLINATIONS_API_KEY;
  if (!secret) return null;
  const expected = crypto.createHmac("sha256", secret).update(body).digest("base64url");
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (!data.uid || typeof data.count !== "number" || data.count < 0 || data.count > 10) return null;
    return data;
  } catch { return null; }
}

function writeQuotaCookie(res, data) {
  const secret = process.env.SESSION_SECRET || process.env.GEMINI_API_KEY || process.env.POLLINATIONS_API_KEY;
  const body = Buffer.from(JSON.stringify(data)).toString("base64url");
  const signature = crypto.createHmac("sha256", secret).update(body).digest("base64url");
  const secure = process.env.NODE_ENV === "production" || Boolean(process.env.RENDER);
  res.setHeader("Set-Cookie", "aibek_quota=" + body + "." + signature + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000" + (secure ? "; Secure" : ""));
}

const imageRequestsInFlight = new Set();

app.post("/api/image", async (req, res) => {
  const prompt = String(req.body?.prompt || "").trim().slice(0, 700);
  if (!prompt) return res.status(400).json({ error: "Rasm uchun tavsif yozing." });
  if (!process.env.POLLINATIONS_API_KEY) {
    return res.status(503).json({ error: "Rasm yaratish API kaliti hali ulanmagan. Render Environment bo‘limiga POLLINATIONS_API_KEY qo‘shilishi kerak." });
  }
  if (!(process.env.SESSION_SECRET || process.env.GEMINI_API_KEY || process.env.POLLINATIONS_API_KEY)) {
    return res.status(503).json({ error: "Foydalanuvchi limitini himoyalash uchun SESSION_SECRET sozlanmagan." });
  }

  const today = new Date().toISOString().slice(0, 10);
  const previous = readQuotaCookie(req);
  const quota = previous && previous.date === today
    ? previous
    : { uid: previous?.uid || crypto.randomUUID(), date: today, count: 0 };
  if (quota.count >= 10) {
    return res.status(429).json({ error: "Bugungi 10 ta rasm limiti tugadi. Limit UTC bo‘yicha har kuni yangilanadi.", remaining: 0 });
  }
  if (imageRequestsInFlight.has(quota.uid)) {
    return res.status(429).json({ error: "Bitta rasm hozir yaratilmoqda. Tugashini kuting." });
  }

  imageRequestsInFlight.add(quota.uid);
  try {
    const model = process.env.POLLINATIONS_IMAGE_MODEL || "black-forest-labs/flux.1-schnell";
    const url = "https://gen.pollinations.ai/image/" + encodeURIComponent(prompt) +
      "?model=" + encodeURIComponent(model) + "&width=1024&height=1024&nologo=true";
    const upstream = await fetch(url, {
      headers: { "Authorization": "Bearer " + process.env.POLLINATIONS_API_KEY, "Accept": "image/*" },
      signal: AbortSignal.timeout(90000)
    });
    if (!upstream.ok) {
      const detail = await upstream.text().catch(() => "");
      console.error("Image provider error:", upstream.status, detail.slice(0, 500));
      return res.status(upstream.status === 401 || upstream.status === 402 ? 502 : upstream.status)
        .json({ error: upstream.status === 402 ? "Rasm API hisobida mablag‘/limit yetarli emas." : "Rasm xizmati hozir javob bermadi. API kalitini va hisob limitini tekshiring." });
    }
    const contentType = upstream.headers.get("content-type") || "image/png";
    if (!contentType.startsWith("image/")) return res.status(502).json({ error: "Rasm xizmati rasm faylini qaytarmadi." });
    const bytes = Buffer.from(await upstream.arrayBuffer());
    if (!bytes.length || bytes.length > 15 * 1024 * 1024) return res.status(502).json({ error: "Yaratilgan rasm hajmi noto‘g‘ri." });

    quota.count += 1;
    writeQuotaCookie(res, quota);
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Images-Remaining", String(10 - quota.count));
    res.setHeader("X-Images-Used", String(quota.count));
    return res.status(200).send(bytes);
  } catch (error) {
    console.error("Image generation error:", error.message);
    return res.status(504).json({ error: "Rasm yaratish vaqti tugadi yoki ulanishda xatolik yuz berdi." });
  } finally {
    imageRequestsInFlight.delete(quota.uid);
  }
});

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    name: "AI BEK",
    provider: "Automatic fallback",
    internetSearch: true,
    configured: Boolean(process.env.OPENAI_API_KEY || process.env.GEMINI_API_KEY || process.env.COHERE_API_KEY),
    providers: { openai: Boolean(process.env.OPENAI_API_KEY), gemini: Boolean(process.env.GEMINI_API_KEY), cohere: Boolean(process.env.COHERE_API_KEY) },
    imageGeneration: true,
    imageConfigured: Boolean(process.env.POLLINATIONS_API_KEY),
    dailyImageLimit: 10
  });
});

app.get("/api/search", async (req, res) => {
  const query = String(req.query.q || "").trim().slice(0, 180);
  if (!query) return res.status(400).json({ error: "Qidiruv so‘rovi kiritilmadi." });
  try {
    const results = await searchWeb(query);
    res.json({ query, results });
  } catch (error) {
    console.error("Search error:", error.message);
    res.status(502).json({ error: "Internet qidiruvi hozircha ishlamadi. Keyinroq urinib ko‘ring." });
  }
});

app.post("/api/chat", async (req, res) => {
  try {
    const message = String(req.body?.message || "").trim();
    const image = typeof req.body?.image === "string" ? req.body.image : "";
    const history = Array.isArray(req.body?.history) ? req.body.history.slice(-12) : [];
    if (!message && !image) return res.status(400).json({ error: "Xabar yoki rasm yuboring." });
    if (image) {
      if (!/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(image)) return res.status(400).json({ error: "Rasm formati noto‘g‘ri." });
      const encoded = image.slice(image.indexOf(",") + 1);
      if (Buffer.from(encoded, "base64").length > 5 * 1024 * 1024) return res.status(413).json({ error: "Rasm 5 MB dan kichik bo‘lishi kerak." });
    }
    const providers = [
      {
        name: "OpenAI",
        enabled: Boolean(process.env.OPENAI_API_KEY),
        run: async () => {
          const messages = [
            { role: "system", content: systemPrompt },
            ...history.filter(x => ["user", "assistant"].includes(x?.role) && typeof x?.content === "string")
              .map(x => ({ role: x.role, content: x.content.slice(0, 4000) })),
            image
              ? { role: "user", content: [
                  { type: "text", text: (message || "Ushbu rasmni tahlil qiling.").slice(0, 4000) },
                  { type: "image_url", image_url: { url: image, detail: "auto" } }
                ] }
              : { role: "user", content: message.slice(0, 4000) }
          ];
          const r = await fetch("https://api.openai.com/v1/chat/completions", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Authorization": "Bearer " + process.env.OPENAI_API_KEY },
            body: JSON.stringify({ model: process.env.OPENAI_MODEL || "gpt-4o-mini", messages, temperature: 0.7 }),
            signal: AbortSignal.timeout(35000)
          });
          const d = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(d?.error?.message || "OpenAI API xatosi: " + r.status);
          const answer = d.choices?.[0]?.message?.content;
          if (!answer) throw new Error("OpenAI bo‘sh javob qaytardi.");
          return answer;
        }
      },
      {
        name: "Gemini",
        enabled: Boolean(process.env.GEMINI_API_KEY),
        run: async () => {
          const contents = [
            ...history.filter(x => ["user", "assistant"].includes(x?.role) && typeof x?.content === "string")
              .map(x => ({ role: x.role === "assistant" ? "model" : "user", parts: [{ text: x.content.slice(0, 4000) }] })),
            {
              role: "user",
              parts: image ? [
                { text: (message || "Ushbu rasmni tahlil qiling.").slice(0, 4000) },
                { inlineData: { mimeType: image.slice(5, image.indexOf(";")), data: image.slice(image.indexOf(",") + 1) } }
              ] : [{ text: message.slice(0, 4000) }]
            }
          ];
          const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";
          const url = "https://generativelanguage.googleapis.com/v1beta/models/" +
            encodeURIComponent(model) + ":generateContent?key=" + encodeURIComponent(process.env.GEMINI_API_KEY);
          const r = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: systemPrompt }] },
              contents,
              generationConfig: { temperature: 0.7 }
            }),
            signal: AbortSignal.timeout(35000)
          });
          const d = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(d?.error?.message || "Gemini API xatosi: " + r.status);
          const answer = (d.candidates?.[0]?.content?.parts || []).map(x => x.text || "").join("\n").trim();
          if (!answer) throw new Error("Gemini bo‘sh javob qaytardi.");
          return answer;
        }
      },
      {
        name: "Cohere",
        enabled: Boolean(process.env.COHERE_API_KEY) && !image,
        run: async () => {
          const messages = [
            { role: "system", content: systemPrompt },
            ...history.filter(x => ["user", "assistant"].includes(x?.role) && typeof x?.content === "string")
              .map(x => ({ role: x.role, content: x.content.slice(0, 4000) })),
            { role: "user", content: message.slice(0, 4000) }
          ];
          const r = await fetch("https://api.cohere.com/v2/chat", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Authorization": "Bearer " + process.env.COHERE_API_KEY },
            body: JSON.stringify({ model: process.env.COHERE_MODEL || "command-a-03-2025", messages, temperature: 0.7 }),
            signal: AbortSignal.timeout(35000)
          });
          const d = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(d?.message || d?.error?.message || "Cohere API xatosi: " + r.status);
          const answer = (d.message?.content || []).map(x => x.text || "").join("\n").trim();
          if (!answer) throw new Error("Cohere bo‘sh javob qaytardi.");
          return answer;
        }
      }
    ];

    const available = providers.filter(p => p.enabled);
    if (!available.length) {
      return res.status(503).json({
        error: "AI xizmatlari ulanmagan. Render Environment’da OPENAI_API_KEY, GEMINI_API_KEY yoki COHERE_API_KEY dan kamida bittasini kiriting."
      });
    }

    let finalReply = "";
    let activeProvider = "";
    const providerErrors = [];
    for (const provider of available) {
      try {
        finalReply = await provider.run();
        activeProvider = provider.name;
        break;
      } catch (providerError) {
        console.warn(provider.name + " provider failed:", providerError.message);
        providerErrors.push(provider.name + ": " + providerError.message);
      }
    }

    if (!finalReply) {
      return res.status(502).json({
        error: "Barcha ulangan AI xizmatlari vaqtincha javob bermadi. " + providerErrors.join(" | ")
      });
    }

    res.json({ reply: finalReply, sources, provider: activeProvider });
  } catch (error) {
    console.error("Chat error:", error);
    res.status(500).json({ error: "Serverda xatolik yuz berdi." });
  }
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`AI BEK listening on ${port}`));
