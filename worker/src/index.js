const MODEL = "@cf/google/gemma-4-26b-a4b-it";
const MAX_IMAGE_BASE64_LENGTH = 8_000_000;
const ALLOWED_ORIGINS = new Set([
  "https://hhawkins-design.github.io",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
]);

function corsHeaders(origin) {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Vary": "Origin",
    "X-Content-Type-Options": "nosniff",
  });
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "Content-Type");
    headers.set("Access-Control-Max-Age", "86400");
  }
  return headers;
}

function sendJson(data, status = 200, origin = "") {
  return new Response(JSON.stringify(data), { status, headers: corsHeaders(origin) });
}

function extractText(result) {
  if (typeof result === "string") return result;
  if (typeof result?.response === "string") return result.response;
  if (typeof result?.result === "string") return result.result;
  const content = result?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.filter((part) => typeof part?.text === "string").map((part) => part.text).join("\n");
  }
  return "";
}

function parseModelJson(text) {
  let cleaned = text.trim();
  const fence = String.fromCharCode(96).repeat(3);
  if (cleaned.startsWith(fence + "json")) cleaned = cleaned.slice((fence + "json").length).trim();
  else if (cleaned.startsWith(fence)) cleaned = cleaned.slice(fence.length).trim();
  if (cleaned.endsWith(fence)) cleaned = cleaned.slice(0, -fence.length).trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    const firstBrace = cleaned.indexOf("{");
    const lastBrace = cleaned.lastIndexOf("}");
    if (firstBrace < 0 || lastBrace <= firstBrace) throw new Error("The handwriting model returned invalid JSON.");
    return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
  }
}

function normalizeResult(value) {
  if (!value || typeof value.transcription !== "string" || !Array.isArray(value.lines)) {
    throw new Error("The handwriting model did not return the expected result.");
  }

  const lines = value.lines
    .filter((line) => line && typeof line.text === "string" && Array.isArray(line.glyphs))
    .map((line) => ({
      text: line.text,
      glyphs: line.glyphs
        .filter((glyph) => {
          if (!glyph || typeof glyph.char !== "string" || Array.from(glyph.char).length !== 1) return false;
          if (!Array.isArray(glyph.bbox) || glyph.bbox.length !== 4) return false;
          if (!glyph.bbox.every((number) => typeof number === "number" && Number.isFinite(number))) return false;
          const [x, y, width, height] = glyph.bbox;
          return x >= 0 && y >= 0 && width > 0 && height > 0 &&
            x <= 1 && y <= 1 && width <= 1 && height <= 1 &&
            x + width <= 1.02 && y + height <= 1.02;
        })
        .map((glyph) => ({
          char: glyph.char,
          bbox: glyph.bbox.map((number) => Math.max(0, Math.min(1, number))),
          confidence: typeof glyph.confidence === "number" ? Math.max(0, Math.min(1, glyph.confidence)) : 0.5,
          isolatable: glyph.isolatable === true,
        })),
    }));

  return {
    transcription: value.transcription,
    overall_confidence: typeof value.overall_confidence === "number"
      ? Math.max(0, Math.min(1, value.overall_confidence))
      : 0,
    lines,
  };
}

function buildPrompt(width, height) {
  return [
    "Analyze this ordinary photograph of a page with natural human handwriting. It is not a worksheet and may have no markers, grid, or printed labels.",
    "Transcribe the visible writing in reading order, preserving wording, capitalization, punctuation, line order, and paragraph breaks. Do not invent unseen text.",
    "For every visible character, return a tight bounding box around only that character's dark pen strokes. Coordinates must be normalized to the full image, with x, y, width, height each from 0 to 1 and measured from the top-left corner.",
    "Return one glyph for each letter, digit, or punctuation mark. Do not include spaces or invisible characters in glyph arrays. Each line's glyph characters should match its text after whitespace is removed.",
    "Do not include notebook rules, shadows, page edges, or adjacent characters in a box. Do not make word-level or line-level boxes.",
    "Set isolatable true only if the box contains one character without neighboring character strokes. For touching cursive letters, set false if they cannot be separated cleanly.",
    "Give a confidence from 0 to 1 for each glyph and an overall confidence from 0 to 1. If a mark cannot be identified, skip it rather than guessing.",
    "Return ONLY valid JSON, no markdown or commentary, with this exact structure:",
    '{"transcription":"all visible writing","overall_confidence":0.95,"lines":[{"text":"Example","glyphs":[{"char":"E","bbox":[0.1,0.2,0.03,0.05],"confidence":0.95,"isolatable":true}]}]}',
    "Image dimensions: " + width + " by " + height + " pixels.",
  ].join(" ");
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";

    if (request.method === "OPTIONS") {
      if (origin && !ALLOWED_ORIGINS.has(origin)) {
        return sendJson({ error: "This website is not allowed to use the handwriting service." }, 403, "");
      }
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    const url = new URL(request.url);
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/api/_healthcheck")) {
      return sendJson({ ok: true, service: "My Handwriting Studio AI", model: MODEL }, 200, origin);
    }
    if (request.method !== "POST" || url.pathname !== "/api/analyze-handwriting") {
      return sendJson({ error: "Not found." }, 404, origin);
    }
    if (origin && !ALLOWED_ORIGINS.has(origin)) {
      return sendJson({ error: "This website is not allowed to use the handwriting service." }, 403, "");
    }

    let body;
    try {
      const length = Number(request.headers.get("Content-Length") || 0);
      if (length > 9_000_000) {
        return sendJson({ error: "The resized photo is too large. Choose a smaller image." }, 413, origin);
      }
      body = await request.json();
    } catch {
      return sendJson({ error: "The photo request was not valid JSON. Please upload it again." }, 400, origin);
    }

    const imageBase64 = body?.imageBase64;
    const mimeType = body?.mimeType;
    const width = body?.width;
    const height = body?.height;

    if (typeof imageBase64 !== "string" || typeof mimeType !== "string") {
      return sendJson({ error: "A photo is required." }, 400, origin);
    }
    if (!["image/jpeg", "image/png", "image/webp"].includes(mimeType)) {
      return sendJson({ error: "Use a JPG, PNG, or WebP image." }, 415, origin);
    }
    if (!imageBase64.length || imageBase64.length > MAX_IMAGE_BASE64_LENGTH) {
      return sendJson({ error: "The resized photo is too large. Choose a smaller image." }, 413, origin);
    }
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
        width > 1600 || height > 1600 || width * height > 2_000_000) {
      return sendJson({ error: "Image dimensions are invalid. Please upload the photo again." }, 400, origin);
    }

    try {
      const imageUrl = "data:" + mimeType + ";base64," + imageBase64;
      const result = await env.AI.run(MODEL, {
        messages: [
          {
            role: "system",
            content: "You are a precise handwriting transcription and character-localization system. Follow the required JSON format exactly. Measure boxes against the supplied image, not an imagined crop.",
          },
          {
            role: "user",
            content: [
              { type: "text", text: buildPrompt(width, height) },
              { type: "image_url", image_url: { url: imageUrl } },
            ],
          },
        ],
        max_completion_tokens: 8192,
        temperature: 0.1,
        chat_template_kwargs: { enable_thinking: false },
      });

      if (result?.error) {
        const errorText = typeof result.error === "string" ? result.error : JSON.stringify(result.error);
        console.error("Workers AI returned an error:", errorText.slice(0, 500));
        return sendJson({ error: "The handwriting AI is temporarily unavailable. Please try again." }, 503, origin);
      }

      const modelText = extractText(result);
      if (!modelText) {
        return sendJson({ error: "The handwriting reader returned an empty result. Please try another clear photo." }, 502, origin);
      }
      return sendJson(normalizeResult(parseModelJson(modelText)), 200, origin);
    } catch (error) {
      const message = String(error?.message || "");
      const status = Number(error?.status || error?.statusCode || 0);
      console.error("Handwriting analysis failed:", message.slice(0, 500));
      if (status === 429 || /rate.?limit|quota/i.test(message)) {
        return sendJson({ error: "The handwriting AI has reached its free daily limit. Please try again after the daily reset." }, 429, origin);
      }
      return sendJson({ error: "Handwriting analysis could not be completed. Please try again with a clear photo." }, 502, origin);
    }
  },
};
