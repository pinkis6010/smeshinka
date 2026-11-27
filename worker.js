// Сервер-посредник «Смешинки» для Cloudflare Workers.
// Принимает ключевые слова с сайта и просит Claude сочинить анекдот.
// Ключ API хранится в Cloudflare как секрет ANTHROPIC_API_KEY и в код не попадает.

const ALLOWED_ORIGINS = [
  "https://pinkis6010.github.io",
];
const MODEL = "claude-haiku-5-5";
const PER_MINUTE = 5;   // анекдотов в минуту с одного адреса
const PER_DAY = 60;     // анекдотов в сутки с одного адреса

// Счётчики живут в памяти одного экземпляра сервера. Это грубая защита от
// случайных ботов; главная страховка — месячный лимит расходов в консоли Anthropic.
const hits = new Map();

function limited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter(t => now - t < 864e5);
  const lastMinute = list.filter(t => now - t < 6e4).length;
  if (lastMinute >= PER_MINUTE || list.length >= PER_DAY) { hits.set(ip, list); return true; }
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return false;
}

function cors(origin) {
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
}

function reply(origin, status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...cors(origin) },
  });
}

function buildPrompt(kw, avoid) {
  const avoidText = avoid.length
    ? "\nНе повторяй сюжеты и шутки этих анекдотов, придумай совсем другой поворот:\n" + avoid.map(a => "• " + a).join("\n")
    : "";
  return `Сочини ОДИН новый, оригинальный, по-настоящему смешной анекдот на русском языке, в котором обыгрываются ключевые слова: «${kw}».
Правила: короткий (до 450 знаков), с неожиданной концовкой-панчлайном; добрый юмор, без мата, пошлости, политики, оскорблений и чёрного юмора; не пересказывай известные анекдоты; если ключевые слова неуместны или оскорбительны — сочини безобидный анекдот на нейтральную тему.${avoidText}
Формат ответа строго такой: первая строка — название из 1–3 слов без кавычек и точки; затем пустая строка; затем текст анекдота. Реплики диалога — каждая с новой строки и начинается с тире «—». Больше ничего не пиши.`;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
    if (request.method !== "POST") return reply(origin, 405, { error: "method" });
    if (!ALLOWED_ORIGINS.includes(origin)) return reply(origin, 403, { error: "origin" });

    let data;
    try { data = await request.json(); } catch { return reply(origin, 400, { error: "bad_request" }); }
    const kw = String(data.kw || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 120);
    if (!kw) return reply(origin, 400, { error: "empty" });
    const avoid = (Array.isArray(data.avoid) ? data.avoid : [])
      .slice(-4).map(a => String(a).replace(/[\u0000-\u001f]/g, " ").slice(0, 200));

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (limited(ip)) return reply(origin, 429, { error: "rate_limited" });

    const api = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2026-10-21",
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 2000,
        output_config: { effort: "low" },
        system: "Ты — остроумный автор коротких добрых анекдотов на русском языке.",
        messages: [{ role: "user", content: buildPrompt(kw, avoid) }],
      }),
    });

    if (!api.ok) {
      const status = api.status === 429 || api.status === 529 ? 429 : 502;
      return reply(origin, status, { error: status === 429 ? "busy" : "upstream" });
    }
    const msg = await api.json();
    if (msg.stop_reason === "refusal") return reply(origin, 422, { error: "refused" });
    const text = (msg.content || []).filter(b => b.type === "text").map(b => b.text).join("").trim();
    if (!text) return reply(origin, 502, { error: "empty_answer" });
    return reply(origin, 200, { text });
  },
};
