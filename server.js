// server.ts
import crypto9 from "node:crypto";
import fs13 from "node:fs/promises";
import path12 from "node:path";
import express2 from "express";
import { XMLParser } from "fast-xml-parser";
import multer from "multer";
import { createServer as createViteServer } from "vite";

// server/cryptoVault.ts
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
var DATA_ROOT = path.resolve(process.cwd(), "data");
var VAULT_KEY_PATH = path.join(DATA_ROOT, ".vault-master.key");
var CIPHER_PREFIX = "enc:v1:";
var cachedMasterKey = null;
var keyInitPromise = null;
function deriveKeyFromSecret(secret) {
  return crypto.createHash("sha256").update(secret, "utf8").digest();
}
async function getVaultMasterKey(overrideKey) {
  if (overrideKey) {
    if (Buffer.isBuffer(overrideKey)) {
      if (overrideKey.length === 32) return overrideKey;
      return crypto.createHash("sha256").update(overrideKey).digest();
    }
    return deriveKeyFromSecret(overrideKey);
  }
  const envSecret = String(
    process.env.REALM_ENCRYPTION_KEY || process.env.ENCRYPTION_KEY || ""
  ).trim();
  if (envSecret.length >= 16) {
    return deriveKeyFromSecret(envSecret);
  }
  if (cachedMasterKey) return cachedMasterKey;
  if (!keyInitPromise) {
    keyInitPromise = (async () => {
      try {
        const existingHex = (await fs.readFile(VAULT_KEY_PATH, "utf8")).trim();
        if (/^[0-9a-f]{64}$/i.test(existingHex)) {
          cachedMasterKey = Buffer.from(existingHex, "hex");
          return cachedMasterKey;
        }
      } catch {
      }
      await fs.mkdir(DATA_ROOT, { recursive: true });
      const fresh = crypto.randomBytes(32);
      const tmp = `${VAULT_KEY_PATH}.${Date.now()}.tmp`;
      await fs.writeFile(tmp, fresh.toString("hex"), { mode: 384 });
      await fs.rename(tmp, VAULT_KEY_PATH);
      cachedMasterKey = fresh;
      return fresh;
    })();
  }
  return keyInitPromise;
}
function isEncryptedSecret(value) {
  return typeof value === "string" && value.startsWith(CIPHER_PREFIX);
}
async function encryptSecretValue(plaintext, overrideKey) {
  const clean = String(plaintext || "");
  if (!clean) return "";
  if (isEncryptedSecret(clean)) return clean;
  const key = await getVaultMasterKey(overrideKey);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(clean, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${CIPHER_PREFIX}${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}
async function decryptSecretValue(storedValue, overrideKey) {
  if (typeof storedValue !== "string") return "";
  const trimmed = storedValue.trim();
  if (!trimmed) return "";
  if (!isEncryptedSecret(trimmed)) {
    return trimmed;
  }
  const payload = trimmed.slice(CIPHER_PREFIX.length);
  const parts = payload.split(":");
  if (parts.length !== 3) {
    throw new Error("Malformed encrypted vault payload.");
  }
  const [ivHex, tagHex, dataHex] = parts;
  const iv = Buffer.from(ivHex, "hex");
  const tag = Buffer.from(tagHex, "hex");
  const data = Buffer.from(dataHex, "hex");
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error("Invalid vault cipher parameters.");
  }
  const key = await getVaultMasterKey(overrideKey);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
  return decrypted.toString("utf8");
}
async function decryptSecretSafe(storedValue, overrideKey) {
  try {
    return await decryptSecretValue(storedValue, overrideKey);
  } catch {
    return "";
  }
}
function sha256BufferHex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

// server/gemini.ts
import { GoogleGenAI, ThinkingLevel, Type } from "@google/genai";
import { execFile } from "node:child_process";
import fs2 from "node:fs/promises";
import path2 from "node:path";
import { promisify } from "node:util";
var execFileAsync = promisify(execFile);
function getAiClient(overrideApiKey) {
  const cleanedOverride = typeof overrideApiKey === "string" ? overrideApiKey.trim() : "";
  const apiKey = cleanedOverride || process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === "MY_GEMINI_API_KEY") {
    throw new Error("GEMINI_API_KEY is not configured. Add your own Gemini API key in Integrations -> Account Vault.");
  }
  return new GoogleGenAI({
    apiKey,
    apiVersion: "v1beta",
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build"
      }
    }
  });
}
function isGeminiConfigured(overrideApiKey) {
  const cleanedOverride = typeof overrideApiKey === "string" ? overrideApiKey.trim() : "";
  const apiKey = cleanedOverride || process.env.GEMINI_API_KEY;
  return Boolean(apiKey && apiKey !== "MY_GEMINI_API_KEY");
}
async function testGeminiApiKey(apiKey) {
  const trimmed = String(apiKey || "").trim();
  if (!trimmed) {
    return { ok: false, message: "Enter your Gemini API key first." };
  }
  try {
    const ai = getAiClient(trimmed);
    const resp = await ai.models.generateContent({
      model: "gemini-4-hydrogen",
      contents: "Reply strictly with: OK",
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW }
      }
    });
    const text = (resp.text || "").trim();
    if (!text) {
      return { ok: false, message: "Gemini API responded with an empty confirmation." };
    }
    return {
      ok: true,
      message: "Verified with Google Gemini API. Your scripts, TTS voices, and Veo renders will bill strictly to your own Gemini key."
    };
  } catch (err) {
    const msg = String(err?.message || "Gemini key check failed");
    return {
      ok: false,
      message: msg.slice(0, 220)
    };
  }
}
async function generateIntelligenceScripts(params) {
  const ai = getAiClient(params.geminiApiKey);
  const chosenGenre = params.genre || "Knowledge";
  const chosenStyle = params.writingStyle || "Viral Hook & Curiosity";
  const genreGuidance = chosenGenre === "Comedy" ? "Craft sharp comedic setups, relatable timing, unexpected punchlines, and a quick callback in the CTA." : chosenGenre === "Science" ? "Lead with awe-inspiring scientific wonder grounded in real phenomena, explain it via a crystal-clear everyday analogy, and end with a mind-expanding takeaway." : chosenGenre === "Knowledge" || chosenGenre === "History & Facts" ? 'Open with a high-curiosity knowledge gap ("Why X happens / Why most people miss Y"), unpack two concrete insights, and conclude with a memorable mental model.' : chosenGenre === "Myth Busting" ? "Challenge a widespread misconception in the first 3 seconds, show why it fails in reality, and replace it with the true mechanism." : "Deliver an authentic, high-retention narrative with clear beats and zero fluff.";
  const prompt = `
Analyze the following topic and generate a strategic creator angle plus 3 distinct video scripts tailored to this creator's authentic voice and identity.

CREATOR IDENTITY:
- Name: ${params.personality.creatorName || "Creator"} (${params.personality.handle || "@creator"})
- Niche: ${params.personality.niche}
- Speaking Style: ${params.personality.speakingStyle}
- Vocabulary & Tone: ${params.personality.vocabularyNotes}
- Humour: ${params.personality.humourStyle}
- Formality: ${params.personality.formalityLevel}
- Accent/Pronunciation Guidance: ${params.personality.accentAndPronunciation}
- Signature Phrases to weave naturally when fitting: ${params.personality.catchphrases.join(" | ") || "None specified"}

VIRAL GENRE: ${chosenGenre}
WRITING STYLE MODE: ${chosenStyle}
GENRE DIRECTION: ${genreGuidance}
TOPIC: ${params.trendTopic}
CONTEXT / SOURCE FACTS: ${params.trendSummary}
TARGET LANGUAGE: ${params.language} (If Hinglish, write crisp conversational Hindi-English blend in Latin script with natural Indian creator phrasing; if Hindi, write clear spoken Devanagari Hindi; if English, write sharp natural spoken English).
TARGET DURATION: ~${Math.max(30, params.targetDurationSec)} seconds (~${Math.round(Math.max(30, params.targetDurationSec) * 2.4)} words per script, minimum 30 seconds of spoken content).

Generate JSON strictly matching the schema with:
1. recommendedFormat: one of "Talking-Head", "Presenter-Style", "Educational", "Original Reaction", "Storytelling", "Promotional", "Short-Form Social"
2. thesis: 1-2 sentences on the unique POV this creator should take
3. audiencePainPoint: what the target audience cares about right now
4. ctaStrategy: specific low-friction call to action
5. variants: array of EXACTLY 3 scripts with toneName values:
   - "Natural & Conversational"
   - "Educational & Authoritative"
   - "Entertaining & Engaging"
Each variant must include hook3s (attention-grabbing first 3 seconds), body (full spoken monologue ready for teleprompter/TTS), cta (closing line), estimatedDurationSec (number), wordCount (number).
`.trim();
  const response = await ai.models.generateContent({
    model: "gemini-4-hydrogen",
    contents: prompt,
    config: {
      systemInstruction: "You are an editorial creative director crafting spoken video scripts for a personal digital twin. Keep scripts natural, non-robotic, concise, and free of corporate clich\xE9s.",
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          recommendedFormat: { type: Type.STRING },
          thesis: { type: Type.STRING },
          audiencePainPoint: { type: Type.STRING },
          ctaStrategy: { type: Type.STRING },
          variants: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                toneName: { type: Type.STRING },
                hook3s: { type: Type.STRING },
                body: { type: Type.STRING },
                cta: { type: Type.STRING },
                estimatedDurationSec: { type: Type.NUMBER },
                wordCount: { type: Type.NUMBER }
              },
              required: ["toneName", "hook3s", "body", "cta", "estimatedDurationSec", "wordCount"]
            }
          }
        },
        required: ["recommendedFormat", "thesis", "audiencePainPoint", "ctaStrategy", "variants"]
      }
    }
  });
  const rawText = response.text || "";
  const cleaned = rawText.replace(/^```json\s*/i, "").replace(/```\s*$/i, "").trim();
  const parsed = JSON.parse(cleaned);
  const allowedFormats = [
    "Talking-Head",
    "Presenter-Style",
    "Educational",
    "Original Reaction",
    "Storytelling",
    "Promotional",
    "Short-Form Social"
  ];
  const toneNames = [
    "Natural & Conversational",
    "Educational & Authoritative",
    "Entertaining & Engaging"
  ];
  const variants = (Array.isArray(parsed.variants) ? parsed.variants : []).slice(0, 3).map((v, idx) => {
    const fullWords = `${v.hook3s || ""} ${v.body || ""} ${v.cta || ""}`.trim().split(/\s+/).filter(Boolean).length;
    return {
      id: `var_${Date.now()}_${idx}`,
      toneName: toneNames[idx] || "Natural & Conversational",
      hook3s: String(v.hook3s || ""),
      body: String(v.body || ""),
      cta: String(v.cta || ""),
      wordCount: fullWords || Number(v.wordCount) || 75,
      estimatedDurationSec: Math.max(30, Math.round((fullWords || 75) / 2.3))
    };
  });
  return {
    trendTopic: params.trendTopic,
    genre: chosenGenre,
    writingStyle: chosenStyle,
    sourceUrl: params.sourceUrl,
    language: params.language,
    recommendedFormat: allowedFormats.includes(parsed.recommendedFormat) ? parsed.recommendedFormat : "Talking-Head",
    thesis: String(parsed.thesis || ""),
    audiencePainPoint: String(parsed.audiencePainPoint || ""),
    ctaStrategy: String(parsed.ctaStrategy || ""),
    selectedVariantId: variants[0]?.id || "",
    variants
  };
}
async function fetchLivePublicHeadlines(genre, query) {
  const results = [];
  const genreSearchKeywords = {
    Comedy: "viral funny observational humor relatable trend comedy",
    Knowledge: "surprising everyday facts explained hidden design secret",
    Science: "breakthrough science discovery physics biology study",
    "Myth Busting": "common myth debunked science fact vs fiction",
    Psychology: "human psychology cognitive bias behavior study",
    "Tech & AI": "AI workflow creator technology breakthrough",
    Storytelling: "remarkable true story human resilience turning point",
    "Business & Finance": "smart creator economy startup money lesson",
    "History & Facts": "fascinating forgotten history historical mystery"
  };
  const qStr = query?.trim() ? `${query.trim()} ${genre}` : genreSearchKeywords[genre] || genre;
  const parseRssXml = (xml, fallbackSource) => {
    const items = [];
    const itemMatches = xml.match(/<item[\s\S]*?<\/item>/gi) || [];
    for (const block of itemMatches.slice(0, 8)) {
      const rawTitle = (block.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
      const rawLink = (block.match(/<link[^>]*>([\s\S]*?)<\/link>/i)?.[1] || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim();
      const rawDesc = (block.match(/<description[^>]*>([\s\S]*?)<\/description>/i)?.[1] || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      const srcName = (block.match(/<source[^>]*>([\s\S]*?)<\/source>/i)?.[1] || fallbackSource).replace(/<[^>]+>/g, "").trim() || fallbackSource;
      if (rawTitle && rawLink.startsWith("http")) {
        items.push({
          title: rawTitle,
          snippet: rawDesc.slice(0, 220),
          sourceTitle: srcName,
          sourceUrl: rawLink
        });
      }
    }
    return items;
  };
  const feedTasks = [
    fetch(
      `https://news.google.com/rss/search?q=${encodeURIComponent(qStr)}&hl=en-IN&gl=IN&ceid=IN:en`,
      { signal: AbortSignal.timeout(7e3) }
    ).then((r) => r.ok ? r.text() : "").then((xml) => {
      if (xml) results.push(...parseRssXml(xml, "Google News Live"));
    }).catch(() => {
    })
  ];
  if (genre === "Science" || genre === "Myth Busting") {
    feedTasks.push(
      fetch("https://www.sciencedaily.com/rss/top/science.xml", {
        signal: AbortSignal.timeout(7e3)
      }).then((r) => r.ok ? r.text() : "").then((xml) => {
        if (xml) results.push(...parseRssXml(xml, "ScienceDaily"));
      }).catch(() => {
      })
    );
  }
  if (genre === "Knowledge" || genre === "History & Facts" || genre === "Psychology") {
    feedTasks.push(
      fetch("https://www.smithsonianmag.com/rss/smart-news/", {
        signal: AbortSignal.timeout(7e3)
      }).then((r) => r.ok ? r.text() : "").then((xml) => {
        if (xml) results.push(...parseRssXml(xml, "Smithsonian Smart News"));
      }).catch(() => {
      })
    );
    const wikiDate = new Date(Date.now() - 864e5).toISOString().slice(0, 10).replace(/-/g, "/");
    feedTasks.push(
      fetch(`https://en.wikipedia.org/api/rest_v1/feed/featured/${wikiDate}`, {
        signal: AbortSignal.timeout(7e3)
      }).then((r) => r.ok ? r.json() : null).then((data) => {
        const mostread = Array.isArray(data?.mostread?.articles) ? data.mostread.articles : [];
        for (const art of mostread.slice(0, 4)) {
          const url = art?.content_urls?.desktop?.page;
          if (art?.normalizedtitle && url) {
            results.push({
              title: String(art.normalizedtitle),
              snippet: String(art.extract || art.description || "").slice(0, 220),
              sourceTitle: "Wikipedia Trending",
              sourceUrl: url
            });
          }
        }
      }).catch(() => {
      })
    );
  }
  await Promise.all(feedTasks);
  return results.slice(0, 10);
}
async function fetchOnlineViralIdeas(params) {
  const focusClause = params.query?.trim() ? `Focused specifically around: "${params.query.trim()}".` : `Discover fresh, currently trending or endlessly shareable viral hooks in ${params.genre}.`;
  const now = (/* @__PURE__ */ new Date()).toISOString();
  if (isGeminiConfigured(params.geminiApiKey)) {
    try {
      const ai = getAiClient(params.geminiApiKey);
      const searchPrompt = `
Use Google Search to find 5 real, fresh, high-engagement viral short-video ideas in the "${params.genre}" category for a digital twin video creator.
${focusClause}
Creator niche context: ${params.personality.niche || "General viral creator"}.
Target language style: ${params.language} (If Hindi, write titles/hooks in clear spoken Devanagari Hindi; if Hinglish, write natural Indian Hinglish; if English, crisp natural English).

Requirements:
- For Science / Knowledge / History & Facts / Myth Busting / Psychology: base each idea on real fascinating scientific findings, surprising trivia, or recent discoveries found via search.
- For Comedy / Storytelling / Business & Finance / Tech & AI: base each idea on relatable trending situations, cultural conversations, viral formats, or sharp observational premises found online.
- Output ONLY a valid JSON array of 5 objects with keys:
  "title" (punchy editorial headline),
  "hookIdea" (exact 3-second spoken opening hook),
  "viralTrigger" (why viewers watch past 3 seconds and share, max 18 words),
  "suggestedAngle" (key 2-sentence factual/comedic premise to expand into a >=30s script).
Do not include markdown prose outside the JSON array.
`.trim();
      const response = await ai.models.generateContent({
        model: "gemini-4-hydrogen",
        contents: searchPrompt,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          tools: [{ googleSearch: {} }]
        }
      });
      const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
      const groundingSources2 = chunks.map((c) => ({
        title: String(c?.web?.title || "").trim(),
        url: String(c?.web?.uri || "").trim()
      })).filter((s) => Boolean(s.url));
      const rawText = (response.text || "").trim();
      let parsedList = [];
      const jsonMatch = rawText.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        try {
          const candidate = JSON.parse(jsonMatch[0]);
          if (Array.isArray(candidate)) parsedList = candidate;
        } catch {
          parsedList = [];
        }
      }
      if (parsedList.length > 0) {
        const ideas = parsedList.slice(0, 6).map((item, idx) => {
          const src = groundingSources2[idx % Math.max(1, groundingSources2.length)];
          return {
            id: `idea_${Date.now()}_${idx}`,
            genre: params.genre,
            language: params.language,
            title: String(item.title || `${params.genre} Viral Concept #${idx + 1}`),
            hookIdea: String(item.hookIdea || ""),
            viralTrigger: String(item.viralTrigger || "High curiosity gap and relatable twist"),
            suggestedAngle: String(item.suggestedAngle || ""),
            sourceTitle: src?.title || void 0,
            sourceUrl: src?.url || void 0,
            fetchedAt: now
          };
        });
        return { ideas, groundingSources: groundingSources2 };
      }
    } catch {
    }
  }
  const liveArticles = await fetchLivePublicHeadlines(params.genre, params.query);
  const groundingSources = liveArticles.map((a) => ({ title: a.sourceTitle, url: a.sourceUrl }));
  if (isGeminiConfigured(params.geminiApiKey) && liveArticles.length > 0) {
    try {
      const ai = getAiClient(params.geminiApiKey);
      const synthPrompt = `
Turn these live online stories/headlines into 5 high-retention ${params.genre} viral video script ideas in ${params.language} for creator ${params.personality.creatorName || "Creator"} (${params.personality.niche}).
${focusClause}

LIVE WEB SOURCES:
${liveArticles.map((a, i) => `${i + 1}. [${a.sourceTitle}] ${a.title} \u2014 ${a.snippet}`).join("\n")}

Return JSON strictly matching the schema (include sourceIndex matching 0..${liveArticles.length - 1}).
`.trim();
      const resp = await ai.models.generateContent({
        model: "gemini-4-hydrogen",
        contents: synthPrompt,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                sourceIndex: { type: Type.NUMBER },
                title: { type: Type.STRING },
                hookIdea: { type: Type.STRING },
                viralTrigger: { type: Type.STRING },
                suggestedAngle: { type: Type.STRING }
              },
              required: ["title", "hookIdea", "viralTrigger", "suggestedAngle"]
            }
          }
        }
      });
      const parsed = JSON.parse(
        (resp.text || "[]").replace(/^```json\s*/i, "").replace(/```\s*$/i, "").trim()
      );
      if (Array.isArray(parsed) && parsed.length > 0) {
        const ideas = parsed.slice(0, 6).map((item, idx) => {
          const srcIdx = typeof item.sourceIndex === "number" && liveArticles[item.sourceIndex] ? item.sourceIndex : idx % liveArticles.length;
          const src = liveArticles[srcIdx];
          return {
            id: `idea_${Date.now()}_${idx}`,
            genre: params.genre,
            language: params.language,
            title: String(item.title || src?.title || `${params.genre} Idea #${idx + 1}`),
            hookIdea: String(item.hookIdea || ""),
            viralTrigger: String(item.viralTrigger || "Fresh live web curiosity hook"),
            suggestedAngle: String(item.suggestedAngle || src?.snippet || ""),
            sourceTitle: src?.sourceTitle,
            sourceUrl: src?.sourceUrl,
            fetchedAt: now
          };
        });
        return { ideas, groundingSources };
      }
    } catch {
    }
  }
  if (liveArticles.length === 0) {
    throw new Error("Could not reach live web search or public RSS feeds right now. Check internet connectivity or try another keyword.");
  }
  const directIdeas = liveArticles.slice(0, 5).map((art, idx) => ({
    id: `idea_${Date.now()}_${idx}`,
    genre: params.genre,
    language: params.language,
    title: art.title,
    hookIdea: params.language === "Hindi" ? `\u0915\u094D\u092F\u093E \u0906\u092A\u0928\u0947 \u0906\u091C \u0915\u0940 \u092F\u0939 \u092C\u0921\u093C\u0940 ${params.genre} \u0905\u092A\u0921\u0947\u091F \u0926\u0947\u0916\u0940? \u2014 ${art.title.slice(0, 80)}` : params.language === "Hinglish" ? `Wait \u2014 kya aapne yeh latest ${params.genre} story dekhi? "${art.title.slice(0, 72)}"` : `Wait \u2014 did you see what just surfaced in ${params.genre}? ${art.title.slice(0, 80)}`,
    viralTrigger: `Fresh live discovery from ${art.sourceTitle} ready for a 30s+ creator breakdown.`,
    suggestedAngle: art.snippet || art.title,
    sourceTitle: art.sourceTitle,
    sourceUrl: art.sourceUrl,
    fetchedAt: now
  }));
  return { ideas: directIdeas, groundingSources };
}
async function rewriteScriptVariant(params) {
  const ai = getAiClient(params.geminiApiKey);
  const instructionMap = {
    punch_hook: "Rewrite the 3-second opening hook to stop the scroll immediately using curiosity, surprise, or contrast, while keeping the body and CTA tight and aligned.",
    add_comedy: "Infuse witty observational humour, crisp comedic timing, and a memorable relatable punchline/callback while preserving the core message.",
    deepen_science: "Enrich the script with a fascinating verifiable scientific mechanism, concrete real-world analogy, or surprising mind-blowing fact.",
    expand_45s: "Expand the monologue naturally to ~110 words (~45-50 seconds spoken) with clear rhythmic pauses and an extra relatable example, never using filler.",
    to_hindi: "Translate and naturally adapt the entire script (hook3s, body, cta) into fluent, warm spoken Devanagari Hindi suitable for natural Indian delivery (at least 75 words / >=30s).",
    to_hinglish: "Adapt the entire script naturally into crisp conversational Indian Hinglish (Latin script blend of everyday Hindi and English, at least 75 words / >=30s).",
    to_english: "Adapt the entire script into sharp, conversational modern English (at least 75 words / >=30s).",
    sharpen_cta: "Make the closing CTA much more compelling to trigger thoughtful comments, saves, and shares."
  };
  const prompt = `
You are an expert creator script editor for ${params.personality.creatorName || "this creator"}.
Genre: ${params.genre || "Knowledge"} \xB7 Writing Style: ${params.writingStyle || "Viral Hook & Curiosity"} \xB7 Speaking Style: ${params.personality.speakingStyle}.

EDITING TASK: ${instructionMap[params.action]}
Keep the full script minimum 75 words (>=30 seconds spoken).

CURRENT SCRIPT:
- hook3s: ${params.hook3s}
- body: ${params.body}
- cta: ${params.cta}

Return JSON strictly with keys: hook3s, body, cta.
`.trim();
  const response = await ai.models.generateContent({
    model: "gemini-4-hydrogen",
    contents: prompt,
    config: {
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          hook3s: { type: Type.STRING },
          body: { type: Type.STRING },
          cta: { type: Type.STRING }
        },
        required: ["hook3s", "body", "cta"]
      }
    }
  });
  const cleaned = (response.text || "{}").replace(/^```json\s*/i, "").replace(/```\s*$/i, "").trim();
  const parsed = JSON.parse(cleaned);
  const hook3s = String(parsed.hook3s || params.hook3s);
  const body = String(parsed.body || params.body);
  const cta = String(parsed.cta || params.cta);
  const wc = `${hook3s} ${body} ${cta}`.trim().split(/\s+/).filter(Boolean).length;
  return {
    hook3s,
    body,
    cta,
    wordCount: wc,
    estimatedDurationSec: Math.max(30, Math.round(wc / 2.3))
  };
}
async function synthesizeGeminiSpeechWav(params) {
  const ai = getAiClient(params.geminiApiKey);
  const primaryModel = params.provider === "gemini_flash_tts" ? "gemini-3.8-flash-tts" : "gemini-3.8-flash-lite-tts";
  const validVoices = ["Puck", "Charon", "Kore", "Fenrir", "Zephyr", "Aoede", "Leda", "Orus"];
  const chosenVoice = validVoices.includes(params.voiceIdentity) ? params.voiceIdentity : "Kore";
  let preparedText = params.text.trim();
  if (primaryModel === "gemini-3.8-flash-tts" && preparedText.length > 90) {
    preparedText = preparedText.replace(/([।?!.])\s+/g, "$1 <breath> ").replace(/\s{2,}/g, " ").trim();
  }
  const langPrompt = params.language === "Hindi" ? "Speak naturally in fluent, conversational Delhi-Mumbai storytelling Hindi with warm human intonation and clear breathing pauses: " : params.language === "Hinglish" ? "Speak with natural conversational urban Indian Hinglish rhythm and warm expression: " : "";
  const styleCue = params.language === "Hindi" ? `${params.emotion}, warm conversational native Hindi narrator, smooth Indian diction, natural rhythmic pauses without robotic monotony` : params.language === "Hinglish" ? `${params.emotion}, natural urban Indian Hinglish creator delivery with warm tonal inflection` : `${params.emotion}, articulate broadcast creator delivery with natural breathing and engaging pacing`;
  const callGenerateTts = async (modelName, includeMetadata) => {
    const response = await ai.models.generateContent({
      model: modelName,
      contents: [
        {
          role: "user",
          parts: [
            {
              text: `${langPrompt}${modelName === "gemini-3.8-flash-tts" ? preparedText : params.text}`,
              ...includeMetadata && modelName.startsWith("gemini-3.8") ? {
                speechMetadata: {
                  style: styleCue
                }
              } : {}
            }
          ]
        }
      ],
      config: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: chosenVoice }
          }
        }
      }
    });
    const parts = response.candidates?.[0]?.content?.parts || [];
    const audioPart = parts.find((p) => p.inlineData?.data);
    return audioPart?.inlineData || null;
  };
  let inlineData = null;
  let modelUsed = primaryModel;
  try {
    try {
      inlineData = await callGenerateTts(primaryModel, true);
    } catch (err) {
      const msg = String(err?.message || "");
      if (msg.includes("speechMetadata") || msg.includes("400")) {
        inlineData = await callGenerateTts(primaryModel, false);
      } else {
        throw err;
      }
    }
  } catch (err) {
    const msg = String(err?.message || "");
    if (msg.includes("404") || err?.status === 404 || msg.toLowerCase().includes("not found")) {
      modelUsed = "gemini-2.5-flash-preview-tts";
      inlineData = await callGenerateTts(modelUsed, false);
    } else {
      throw err;
    }
  }
  if (!inlineData?.data) {
    throw new Error("Gemini TTS did not return audio data.");
  }
  const rawBuffer = Buffer.from(inlineData.data, "base64");
  const isRiffWav = rawBuffer.length >= 12 && rawBuffer.subarray(0, 4).toString("ascii") === "RIFF" && rawBuffer.subarray(8, 12).toString("ascii") === "WAVE";
  let finalWav = rawBuffer;
  if (!isRiffWav) {
    const sampleRate = 24e3;
    const header = Buffer.alloc(44);
    header.write("RIFF", 0);
    header.writeUInt32LE(36 + rawBuffer.length, 4);
    header.write("WAVE", 8);
    header.write("fmt ", 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate * 2, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36);
    header.writeUInt32LE(rawBuffer.length, 40);
    finalWav = Buffer.concat([header, rawBuffer]);
  }
  await fs2.mkdir(path2.dirname(params.outputWavPath), { recursive: true });
  const rawTmpPath = `${params.outputWavPath}.raw.wav`;
  await fs2.writeFile(rawTmpPath, finalWav);
  try {
    await execFileAsync(
      "ffmpeg",
      [
        "-y",
        "-i",
        rawTmpPath,
        "-af",
        "highpass=f=70,equalizer=f=210:t=q:w=1.1:g=2.0,equalizer=f=4800:t=q:w=1.3:g=-1.2,loudnorm=I=-16:TP=-1.5:LRA=9",
        "-ar",
        "24000",
        "-ac",
        "1",
        "-c:a",
        "pcm_s16le",
        params.outputWavPath
      ],
      { timeout: 15e3 }
    );
    await fs2.unlink(rawTmpPath).catch(() => {
    });
  } catch {
    await fs2.rename(rawTmpPath, params.outputWavPath).catch(async () => {
      await fs2.writeFile(params.outputWavPath, finalWav);
    });
  }
  const stat = await fs2.stat(params.outputWavPath).catch(() => ({ size: finalWav.length }));
  return {
    wavPath: params.outputWavPath,
    byteLength: stat.size,
    modelUsed
  };
}
async function transcribeUploadedAudio(params) {
  const ai = getAiClient(params.geminiApiKey);
  const raw = await fs2.readFile(params.audioFilePath);
  const b64 = raw.toString("base64");
  const safeMime = params.mimeType && params.mimeType.startsWith("audio/") ? params.mimeType : "audio/wav";
  try {
    const response = await ai.models.generateContent({
      model: "gemini-3.5-transcribe",
      contents: {
        parts: [
          { inlineData: { mimeType: safeMime, data: b64 } },
          {
            text: `Transcribe this voice sample accurately. Language context: ${params.languageHint}. Return only the spoken transcript.`
          }
        ]
      }
    });
    return (response.text || "").trim();
  } catch (err) {
    if (String(err?.message || "").includes("404")) {
      const fallback = await ai.models.generateContent({
        model: "gemini-4-hydrogen",
        contents: {
          parts: [
            { inlineData: { mimeType: safeMime, data: b64 } },
            {
              text: `Transcribe this voice sample accurately. Language context: ${params.languageHint}. Return only the spoken transcript.`
            }
          ]
        }
      });
      return (fallback.text || "").trim();
    }
    throw err;
  }
}
async function generatePremiumVeoClip(params) {
  const ai = getAiClient(params.geminiApiKey);
  const imgBuf = await fs2.readFile(params.portraitImagePath);
  const ext = path2.extname(params.portraitImagePath).toLowerCase();
  const mimeType = ext === ".png" ? "image/png" : "image/jpeg";
  const clampedSec = Math.max(3, Math.min(Math.round(params.durationSec || 6), 10));
  const interaction = await ai.interactions.create(
    {
      model: "gemini-omni-1.2-flash",
      input: [
        {
          type: "image",
          mime_type: mimeType,
          data: imgBuf.toString("base64")
        },
        {
          type: "text",
          text: params.prompt
        }
      ],
      background: false,
      store: false,
      stream: false,
      response_format: {
        type: "video",
        aspect_ratio: params.aspectRatio,
        duration: `${clampedSec}s`,
        resolution: "720p"
      }
    },
    { timeout: 3e5 }
  );
  const videoPart = interaction.output_video;
  if (!videoPart?.data) {
    throw new Error("Gemini Omni / Veo did not return a video payload.");
  }
  const videoBuffer = Buffer.from(videoPart.data, "base64");
  await fs2.mkdir(path2.dirname(params.outputRawMp4Path), { recursive: true });
  await fs2.writeFile(params.outputRawMp4Path, videoBuffer);
  return { rawVideoPath: params.outputRawMp4Path };
}

// server/media.ts
import { execFile as execFile2, spawn } from "node:child_process";
import fs3 from "node:fs/promises";
import path3 from "node:path";
import { promisify as promisify2 } from "node:util";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";
var execFileAsync2 = promisify2(execFile2);
var MIN_VIDEO_DURATION_SEC = 30;
var ALLOWED_FREE_HINDI_VOICES = [
  "en-US-AndrewMultilingualNeural",
  "en-US-BrianMultilingualNeural",
  "hi-IN-MadhurNeural",
  "en-IN-PrabhatNeural",
  "en-US-AvaMultilingualNeural",
  "en-US-EmmaMultilingualNeural",
  "hi-IN-SwaraNeural",
  "en-IN-NeerjaNeural"
];
var cachedHasDrawtext = null;
var cachedFfmpegOk = null;
async function checkFfmpegAvailable() {
  if (cachedFfmpegOk !== null) return cachedFfmpegOk;
  try {
    await execFileAsync2("ffmpeg", ["-version"], { timeout: 5e3 });
    cachedFfmpegOk = true;
  } catch {
    cachedFfmpegOk = false;
  }
  return cachedFfmpegOk;
}
async function hasDrawtextFilter() {
  if (cachedHasDrawtext !== null) return cachedHasDrawtext;
  try {
    const { stdout } = await execFileAsync2("ffmpeg", ["-hide_banner", "-filters"], { timeout: 5e3 });
    cachedHasDrawtext = stdout.includes("drawtext");
  } catch {
    cachedHasDrawtext = false;
  }
  return cachedHasDrawtext;
}
async function getMediaDurationSec(filePath) {
  try {
    const { stdout } = await execFileAsync2(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        filePath
      ],
      { timeout: 8e3 }
    );
    const parsed = Number.parseFloat(stdout.trim());
    return Number.isFinite(parsed) && parsed > 0 ? Number(parsed.toFixed(2)) : 0;
  } catch {
    return 0;
  }
}
async function synthesizeAmbientStudioWav(params) {
  await fs3.mkdir(path3.dirname(params.outputWavPath), { recursive: true });
  const dur = Math.max(4, Math.min(45, Math.round(params.durationSec || 8)));
  await execFileAsync2(
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      `aevalsrc=0.06*sin(2*PI*220*t)*(0.5+0.5*sin(2*PI*t/1.5))+0.04*sin(2*PI*330*t)*(0.5+0.5*sin(2*PI*t/2.2))+0.025*sin(2*PI*440*t)*(0.5+0.5*sin(2*PI*t/3.1)):s=24000:c=mono:d=${dur}`,
      "-c:a",
      "pcm_s16le",
      params.outputWavPath
    ],
    { timeout: 15e3 }
  );
}
function escapeSsmlText(input) {
  return input.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function runFfmpegPipe(args, stdinBuffer, timeoutMs = 2e4) {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", args, { stdio: ["pipe", "pipe", "pipe"] });
    const outChunks = [];
    let errText = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`FFmpeg pipe timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    child.stderr.on("data", (chunk) => {
      errText += chunk.toString();
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve(Buffer.concat(outChunks));
      } else {
        reject(new Error(`FFmpeg pipe exited with code ${code}: ${errText.slice(-300)}`));
      }
    });
    child.stdin.on("error", () => {
    });
    child.stdin.end(stdinBuffer);
  });
}
function msToSilencePcm24k(ms) {
  const clampedMs = Math.max(0, Math.min(1200, Math.round(ms)));
  const byteCount = clampedMs * 48;
  return Buffer.alloc(byteCount - byteCount % 2, 0);
}
function smoothPcmEdges(pcm, fadeSamples = 240) {
  const totalSamples = Math.floor(pcm.length / 2);
  if (totalSamples < fadeSamples * 2) return pcm;
  const out = Buffer.from(pcm);
  for (let i = 0; i < fadeSamples; i++) {
    const gainIn = i / fadeSamples;
    const sIn = Math.round(out.readInt16LE(i * 2) * gainIn);
    out.writeInt16LE(sIn, i * 2);
    const endIdx = totalSamples - 1 - i;
    const sOut = Math.round(out.readInt16LE(endIdx * 2) * gainIn);
    out.writeInt16LE(sOut, endIdx * 2);
  }
  return out;
}
function segmentConversationalPhrases(rawText, preset, naturalPauses) {
  const cleaned = rawText.replace(/\r\n/g, "\n").replace(/[ \t]+/g, " ").trim();
  if (!cleaned) return [];
  if (!naturalPauses) {
    return [{ text: cleaned.replace(/\n+/g, " "), pauseAfterMs: 80 }];
  }
  const pauseProfile = preset === "calm_mentor" ? { sentence: 195, clause: 95 } : preset === "lively_creator" ? { sentence: 85, clause: 40 } : preset === "friendly_explainer" ? { sentence: 125, clause: 60 } : { sentence: 150, clause: 70 };
  const paragraphs = cleaned.split(/\n+/).map((p) => p.trim()).filter(Boolean);
  const phrases = [];
  for (let pIdx = 0; pIdx < paragraphs.length; pIdx++) {
    const para = paragraphs[pIdx];
    const rawTokens = para.split(/(?<=[।?!]|(?<!\d)\.(?!\d)|\.{3}|[—–;])\s+/).map((s) => s.trim()).filter(Boolean);
    const fineSegments = [];
    for (const token of rawTokens) {
      if (token.length > 135 && token.includes(",")) {
        const subParts = token.split(/(?<=,)\s+/).map((x) => x.trim()).filter(Boolean);
        subParts.forEach((sub, sIdx) => {
          const isLastSub = sIdx === subParts.length - 1;
          fineSegments.push({
            text: sub,
            kind: !isLastSub || /[—–;,]$/.test(sub) ? "clause" : "sentence"
          });
        });
      } else {
        const isClause = /[—–;,]$/.test(token);
        fineSegments.push({ text: token, kind: isClause ? "clause" : "sentence" });
      }
    }
    const merged = [];
    for (const seg of fineSegments) {
      if (merged.length > 0 && (seg.text.length < 34 || merged[merged.length - 1].text.length < 38)) {
        merged[merged.length - 1].text = `${merged[merged.length - 1].text} ${seg.text}`;
        merged[merged.length - 1].kind = seg.kind;
      } else {
        merged.push({ ...seg });
      }
    }
    merged.forEach((m, idx) => {
      const isLastInPara = idx === merged.length - 1;
      const isVeryLast = pIdx === paragraphs.length - 1 && isLastInPara;
      const pauseAfterMs = isVeryLast ? 45 : isLastInPara && paragraphs.length > 1 ? pauseProfile.sentence + 40 : m.kind === "clause" ? pauseProfile.clause : pauseProfile.sentence;
      phrases.push({ text: m.text, pauseAfterMs });
    });
  }
  return phrases.length > 0 ? phrases : [{ text: cleaned, pauseAfterMs: 45 }];
}
async function synthesizeEdgeNeuralSpeechWav(params) {
  await fs3.mkdir(path3.dirname(params.outputWavPath), { recursive: true });
  const voiceUsed = ALLOWED_FREE_HINDI_VOICES.includes(params.voiceIdentity) ? params.voiceIdentity : params.language === "English" ? "en-US-AvaMultilingualNeural" : "en-US-AndrewMultilingualNeural";
  const preset = params.prosodyPreset || "warm_storyteller";
  const presetDefaults = preset === "calm_mentor" ? { pace: 1, warmth: "warm" } : preset === "lively_creator" ? { pace: 1.15, warmth: "bright" } : preset === "friendly_explainer" ? { pace: 1.1, warmth: "natural" } : { pace: 1.05, warmth: "warm" };
  const effectivePace = Math.max(
    0.85,
    Math.min(1.32, Number(params.speakingSpeed) || presetDefaults.pace)
  );
  const warmth = params.pitchWarmth || presetDefaults.warmth;
  const naturalPauses = params.naturalPauses !== false;
  const ratePct = Math.round((effectivePace - 1) * 100);
  const rateStr = `${ratePct >= 0 ? "+" : ""}${ratePct}%`;
  const basePitchHz = warmth === "warm" ? -3 : warmth === "bright" ? 4 : 0;
  const phrases = segmentConversationalPhrases(params.text.slice(0, 2200), preset, naturalPauses);
  const tts = new MsEdgeTTS({ connectionTimeoutMs: 12e3, synthesisTimeoutMs: 25e3 });
  const pcmParts = [msToSilencePcm24k(25)];
  try {
    await tts.setMetadata(voiceUsed, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    for (let pIdx = 0; pIdx < phrases.length; pIdx++) {
      const phrase = phrases[pIdx];
      const isQuestion = phrase.text.includes("?") || /^क्या\b|^kya\b/i.test(phrase.text);
      const contourHz = isQuestion ? 2 : pIdx % 2 === 1 ? -1 : 1;
      const effectivePitchHz = basePitchHz + contourHz;
      const pitchStr = `${effectivePitchHz >= 0 ? "+" : ""}${effectivePitchHz}Hz`;
      const { audioStream } = tts.toStream(escapeSsmlText(phrase.text), {
        rate: rateStr,
        pitch: pitchStr
      });
      const chunks = [];
      for await (const chunk of audioStream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const mp3Buf = Buffer.concat(chunks);
      if (mp3Buf.length < 128) {
        throw new Error(`Free Neural Hindi TTS returned an empty segment for ${voiceUsed}.`);
      }
      const pcmChunk = await runFfmpegPipe(
        ["-v", "error", "-f", "mp3", "-i", "pipe:0", "-ar", "24000", "-ac", "1", "-f", "s16le", "pipe:1"],
        mp3Buf,
        15e3
      );
      if (pcmChunk.length > 0) {
        pcmParts.push(smoothPcmEdges(pcmChunk, 260));
        if (phrase.pauseAfterMs > 0) {
          pcmParts.push(msToSilencePcm24k(phrase.pauseAfterMs));
        }
      }
    }
  } finally {
    try {
      tts.close();
    } catch {
    }
  }
  const combinedPcm = Buffer.concat(pcmParts);
  if (combinedPcm.length < 512) {
    throw new Error("Free Neural Hindi TTS returned insufficient audio.");
  }
  const tmpPcm = `${params.outputWavPath}.tmp.pcm`;
  await fs3.writeFile(tmpPcm, combinedPcm);
  try {
    await execFileAsync2(
      "ffmpeg",
      [
        "-y",
        "-f",
        "s16le",
        "-ar",
        "24000",
        "-ac",
        "1",
        "-i",
        tmpPcm,
        "-af",
        "highpass=f=75,equalizer=f=190:t=q:w=1.0:g=2.2,equalizer=f=3200:t=q:w=1.2:g=1.1,equalizer=f=6200:t=q:w=1.4:g=-1.8,acompressor=threshold=-18dB:ratio=2.2:attack=15:release=140,loudnorm=I=-16:TP=-1.5:LRA=8",
        "-ar",
        "24000",
        "-ac",
        "1",
        "-c:a",
        "pcm_s16le",
        params.outputWavPath
      ],
      { timeout: 25e3 }
    );
  } finally {
    await fs3.unlink(tmpPcm).catch(() => {
    });
  }
  const stat = await fs3.stat(params.outputWavPath);
  return {
    wavPath: params.outputWavPath,
    voiceUsed,
    byteLength: stat.size
  };
}
function escapeDrawtext(input) {
  return input.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'").replace(/%/g, "\\%").replace(/\[/g, "\\[").replace(/\]/g, "\\]").replace(/,/g, "\\,").replace(/\n/g, " ").trim();
}
function chunkTimedSubtitles(text, totalDurationSec, maxCharsPerLine) {
  const words = text.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  if (words.length === 0) return [];
  const chunks = [];
  let currentChunk = [];
  for (const w of words) {
    currentChunk.push(w);
    if (currentChunk.join(" ").length >= maxCharsPerLine * 1.8) {
      chunks.push(currentChunk);
      currentChunk = [];
    }
  }
  if (currentChunk.length > 0) chunks.push(currentChunk);
  const sliceSec = totalDurationSec / chunks.length;
  return chunks.map((chunkWords, i) => {
    const line1 = [];
    const line2 = [];
    for (const w of chunkWords) {
      if ((line1.join(" ") + " " + w).trim().length <= maxCharsPerLine && line2.length === 0) {
        line1.push(w);
      } else {
        line2.push(w);
      }
    }
    return {
      lines: [line1.join(" "), line2.join(" ")].filter(Boolean),
      start: Number((i * sliceSec).toFixed(2)),
      end: Number(((i + 1) * sliceSec).toFixed(2))
    };
  });
}
function dimensionsForAspect(aspectRatio) {
  if (aspectRatio === "1:1") return { w: 720, h: 720 };
  if (aspectRatio === "16:9") return { w: 1280, h: 720 };
  return { w: 720, h: 1280 };
}
async function renderTwinVideoFFmpeg(opts) {
  const start = Date.now();
  await fs3.mkdir(path3.dirname(opts.outputVideoPath), { recursive: true });
  await fs3.mkdir(path3.dirname(opts.outputThumbPath), { recursive: true });
  const { w, h } = dimensionsForAspect(opts.aspectRatio);
  const speed = Math.max(0.75, Math.min(1.35, Number(opts.speakingSpeed) || 1));
  let targetDuration = Math.max(MIN_VIDEO_DURATION_SEC, Math.min(opts.durationSec || MIN_VIDEO_DURATION_SEC, 120));
  const hasAudio = Boolean(opts.audioPath);
  if (opts.audioPath) {
    const probed = await getMediaDurationSec(opts.audioPath);
    if (probed > 0.5) {
      targetDuration = Math.min(Math.max(probed / speed, MIN_VIDEO_DURATION_SEC), 120);
    }
  }
  const drawtextSupported = await hasDrawtextFilter();
  const isVideoPortrait = Boolean(opts.portraitPath && /\.(mp4|mov|webm)$/i.test(opts.portraitPath));
  const bgColor = opts.backgroundStyle === "Warm Charcoal" ? "0x1A1917" : opts.backgroundStyle === "Cosmic & Science Lab" ? "0x0F1528" : opts.backgroundStyle === "Warm Comedy Stage" ? "0x2A1D15" : opts.backgroundStyle === "Auto-Match Script Theme" ? "0x181715" : opts.backgroundStyle === "Architectural Daylight" ? "0xEAE4D7" : "0xF6F3EC";
  const uniqueImages = [];
  for (const p of [opts.portraitPath, ...opts.sceneImagePaths || []]) {
    if (p && !/\.(mp4|mov|webm)$/i.test(p) && !uniqueImages.includes(p)) {
      try {
        await fs3.access(p);
        uniqueImages.push(p);
      } catch {
      }
    }
  }
  const bgImages = [];
  for (const p of opts.sceneBackgroundPaths || []) {
    if (p && !/\.(mp4|mov|webm)$/i.test(p) && !bgImages.includes(p)) {
      try {
        await fs3.access(p);
        bgImages.push(p);
      } catch {
      }
    }
  }
  if (uniqueImages.length === 0 && bgImages.length > 0) {
    uniqueImages.push(bgImages[0]);
  }
  if (uniqueImages.length === 0 && !isVideoPortrait) {
    uniqueImages.push(opts.portraitPath);
  }
  const args = ["-y"];
  const filters = [];
  const fps = 25;
  const framingStartZoom = opts.framing === "Close-Up Studio" ? 1.14 : opts.framing === "Presenter Bust" ? 1.07 : 1.02;
  let audioInputIdx = 1;
  if (isVideoPortrait) {
    args.push("-stream_loop", "-1", "-i", opts.portraitPath);
    filters.push(
      `[0:v]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},fps=${fps},settb=AVTB,setsar=1,eq=contrast=1.04:saturation=0.98[base]`
    );
    audioInputIdx = 1;
  } else {
    const style = opts.productionStyle || "creator_reel";
    const shotCount = 6;
    const xfadeDur = style === "comedy_skit" ? 0.22 : style === "story_cinema" ? 0.52 : 0.36;
    const rawShotDur = Number(((targetDuration + xfadeDur * (shotCount - 1)) / shotCount).toFixed(2));
    const shotFrames = Math.max(60, Math.round(rawShotDur * fps));
    let shotImages;
    if (opts.presenterMode === "faceless_broll" && bgImages.length > 0) {
      shotImages = Array.from({ length: 6 }, (_, idx) => bgImages[idx % bgImages.length]);
    } else if (bgImages.length > 0) {
      shotImages = [
        uniqueImages[0],
        bgImages[0],
        bgImages[1 % bgImages.length],
        uniqueImages[1 % uniqueImages.length] || bgImages[2 % bgImages.length],
        bgImages[2 % bgImages.length],
        bgImages[3 % bgImages.length] || uniqueImages[0]
      ];
    } else {
      shotImages = [
        uniqueImages[0],
        uniqueImages[1 % uniqueImages.length],
        uniqueImages[2 % uniqueImages.length],
        uniqueImages[0],
        uniqueImages[1 % uniqueImages.length],
        uniqueImages[2 % uniqueImages.length]
      ];
    }
    for (const imgPath of shotImages) {
      const isGif = imgPath.toLowerCase().endsWith(".gif");
      if (isGif) {
        args.push("-ignore_loop", "0", "-t", String((rawShotDur + 0.2).toFixed(2)), "-i", imgPath);
      } else {
        args.push("-i", imgPath);
      }
    }
    audioInputIdx = shotCount;
    const zoomRate = style === "comedy_skit" ? 32e-4 : style === "visual_explainer" ? 16e-4 : 22e-4;
    const chosenGrade = opts.colorGrade || "teal_amber_cinema";
    const eqFilter = chosenGrade === "teal_amber_cinema" ? "colorbalance=rs=0.05:gs=-0.01:bs=-0.06:rm=0.02:gm=0.01:bm=0.04:rh=-0.03:gh=0.0:bh=0.05,eq=contrast=1.10:saturation=1.08:brightness=-0.01" : chosenGrade === "kodak_soft" ? "colorbalance=rs=0.05:gs=0.03:bs=-0.04:rh=0.04:gh=0.02:bh=-0.03,eq=contrast=1.04:saturation=0.95:brightness=0.02" : chosenGrade === "noir_contrast" ? "eq=contrast=1.20:saturation=0.52:brightness=-0.02" : chosenGrade === "vibrant_creator" ? "eq=contrast=1.09:saturation=1.22:brightness=0.02" : style === "comedy_skit" ? "eq=contrast=1.08:saturation=1.18:brightness=0.02" : style === "story_cinema" ? "colorbalance=rs=0.04:gs=-0.01:bs=-0.05:rh=-0.02:bh=0.04,eq=contrast=1.10:saturation=0.93:brightness=-0.02" : "colorbalance=rs=0.03:gs=0.01:bs=-0.03,eq=contrast=1.06:saturation=1.05";
    const buildStaticMove = (cam, beatAngle, idx) => {
      const resolvedAngle = opts.shootingAngle && opts.shootingAngle !== "auto_director" ? opts.shootingAngle : beatAngle || "eye_level_studio";
      if (resolvedAngle === "close_up_intimate") {
        return `zoompan=z='if(eq(on,1),${(framingStartZoom + 0.12).toFixed(2)},min(zoom+0.0022,${(framingStartZoom + 0.34).toFixed(2)}))':x='iw/2-(iw/zoom/2)':y='ih/2.6-(ih/zoom/2.6)':d=${shotFrames}:s=${w}x${h}:fps=${fps}`;
      }
      if (resolvedAngle === "low_angle_hero") {
        return `zoompan=z='if(eq(on,1),${(framingStartZoom + 0.08).toFixed(2)},min(zoom+0.0018,${(framingStartZoom + 0.26).toFixed(2)}))':x='iw/2-(iw/zoom/2)':y='(ih*0.56-(ih/zoom/2))-(ih*0.14*(on/${shotFrames}))':d=${shotFrames}:s=${w}x${h}:fps=${fps}`;
      }
      if (resolvedAngle === "wide_establishing") {
        return `zoompan=z='if(eq(on,1),${(framingStartZoom + 0.22).toFixed(2)},max(zoom-0.0018,1.02))':x='iw/2-(iw/zoom/2)':y='ih/2.2-(ih/zoom/2.2)':d=${shotFrames}:s=${w}x${h}:fps=${fps}`;
      }
      if (resolvedAngle === "over_shoulder_frame") {
        const anchorSide = idx % 2 === 0 ? "0.62" : "0.38";
        return `zoompan=z='${(framingStartZoom + 0.16).toFixed(2)}':x='(iw*${anchorSide}-(iw/zoom/2))+(on/${shotFrames})*24':y='ih/2.4-(ih/zoom/2.4)':d=${shotFrames}:s=${w}x${h}:fps=${fps}`;
      }
      if (resolvedAngle === "dutch_dynamic") {
        return `zoompan=z='if(eq(on,1),${(framingStartZoom + 0.05).toFixed(2)},min(zoom+0.0028,${(framingStartZoom + 0.3).toFixed(2)}))':x='(iw-iw/zoom)*(0.2+0.6*(on/${shotFrames}))':y='(ih-ih/zoom)*(0.2+0.5*(on/${shotFrames}))':d=${shotFrames}:s=${w}x${h}:fps=${fps}`;
      }
      if (resolvedAngle === "macro_broll_insert") {
        return `zoompan=z='if(eq(on,1),${(framingStartZoom + 0.1).toFixed(2)},min(zoom+0.0024,${(framingStartZoom + 0.35).toFixed(2)}))':x='iw/2-(iw/zoom/2)':y='ih/2.35-(ih/zoom/2.35)':d=${shotFrames}:s=${w}x${h}:fps=${fps}`;
      }
      if (cam === "punch_zoom") {
        return `zoompan=z='if(eq(on,1),${framingStartZoom},min(zoom+${(zoomRate * 1.25).toFixed(4)},${(framingStartZoom + 0.28).toFixed(2)}))':x='iw/2-(iw/zoom/2)':y='ih/2.45-(ih/zoom/2.45)':d=${shotFrames}:s=${w}x${h}:fps=${fps}`;
      }
      if (cam === "kinetic_pan") {
        return `zoompan=z='${(framingStartZoom + 0.14).toFixed(2)}':x='(iw-iw/zoom)*(on/${shotFrames})':y='ih/2.35-(ih/zoom/2.35)':d=${shotFrames}:s=${w}x${h}:fps=${fps}`;
      }
      if (cam === "split_reveal") {
        return `zoompan=z='${(framingStartZoom + 0.12).toFixed(2)}':x='(iw-iw/zoom)*(1-on/${shotFrames})':y='ih/2.4-(ih/zoom/2.4)':d=${shotFrames}:s=${w}x${h}:fps=${fps}`;
      }
      if (cam === "orbit_drift") {
        return `zoompan=z='if(eq(on,1),${(framingStartZoom + 0.22).toFixed(2)},max(zoom-${zoomRate},${framingStartZoom.toFixed(2)}))':x='iw/2-(iw/zoom/2)':y='ih/2.25-(ih/zoom/2.25)':d=${shotFrames}:s=${w}x${h}:fps=${fps}`;
      }
      if (cam === "cinema_push") {
        return `zoompan=z='if(eq(on,1),${framingStartZoom},min(zoom+${(zoomRate * 0.8).toFixed(4)},${(framingStartZoom + 0.2).toFixed(2)}))':x='iw/2-(iw/zoom/2)':y='ih/2.4-(ih/zoom/2.4)':d=${shotFrames}:s=${w}x${h}:fps=${fps}`;
      }
      return idx % 2 === 0 ? `zoompan=z='if(eq(on,1),${framingStartZoom},min(zoom+${zoomRate},${(framingStartZoom + 0.25).toFixed(2)}))':x='iw/2-(iw/zoom/2)':y='ih/2.4-(ih/zoom/2.4)':d=${shotFrames}:s=${w}x${h}:fps=${fps}` : `zoompan=z='${(framingStartZoom + 0.14).toFixed(2)}':x='(iw-iw/zoom)*(on/${shotFrames})':y='ih/2.35-(ih/zoom/2.35)':d=${shotFrames}:s=${w}x${h}:fps=${fps}`;
    };
    for (let i = 0; i < shotCount; i++) {
      const imgPath = shotImages[i] || "";
      const isGif = imgPath.toLowerCase().endsWith(".gif");
      const beatCam = opts.beatOverlays?.[i]?.cameraMotion;
      const beatAngle = opts.beatOverlays?.[i]?.shootingAngle;
      if (isGif) {
        filters.push(
          `[${i}:v]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},fps=${fps},trim=duration=${rawShotDur},setpts=PTS-STARTPTS,settb=AVTB,setsar=1,format=yuv420p,${eqFilter}[v${i}]`
        );
      } else {
        const moveFilter = buildStaticMove(beatCam, beatAngle, i);
        filters.push(
          `[${i}:v]scale=${w * 2}:${h * 2}:force_original_aspect_ratio=increase,crop=${w * 2}:${h * 2},${moveFilter},settb=AVTB,setsar=1,format=yuv420p,${eqFilter},vignette=PI/5.2,unsharp=5:5:0.45[v${i}]`
        );
      }
    }
    const tStyle = opts.transitionStyle || "auto_choreography";
    const transitions = tStyle === "whip_pan" ? ["slideleft", "slideright", "wipeleft", "wiperight", "smoothleft"] : tStyle === "cinematic_dissolve" ? ["dissolve", "fade", "dissolve", "smoothleft", "dissolve"] : tStyle === "film_fade" ? ["fadeblack", "dissolve", "fadeblack", "fade", "fadeblack"] : tStyle === "geometric_iris" ? ["circleopen", "radial", "circleclose", "rectcrop", "circleopen"] : style === "comedy_skit" ? ["wipeleft", "wiperight", "slidedown", "slideup", "radial"] : style === "story_cinema" ? ["dissolve", "fadeblack", "dissolve", "smoothleft", "dissolve"] : ["smoothleft", "slideup", "smoothright", "dissolve", "circleopen"];
    let prev = "v0";
    for (let i = 1; i < shotCount; i++) {
      const offset = Number((i * (rawShotDur - xfadeDur)).toFixed(2));
      const outTag = i === shotCount - 1 ? "base" : `xf${i}`;
      filters.push(
        `[${prev}][v${i}]xfade=transition=${transitions[(i - 1) % transitions.length]}:duration=${xfadeDur}:offset=${offset}[${outTag}]`
      );
      prev = outTag;
    }
  }
  if (hasAudio && opts.audioPath) {
    args.push("-i", opts.audioPath);
  } else {
    args.push(
      "-f",
      "lavfi",
      "-i",
      `aevalsrc=0.06*sin(2*PI*220*t)*(0.5+0.5*sin(2*PI*t/1.5))+0.04*sin(2*PI*330*t)*(0.5+0.5*sin(2*PI*t/2.2))+0.025*sin(2*PI*440*t)*(0.5+0.5*sin(2*PI*t/3.1)):s=44100:c=stereo`
    );
  }
  if (hasAudio && Math.abs(speed - 1) >= 0.05) {
    filters.push(
      `[${audioInputIdx}:a]atempo=${speed.toFixed(2)},apad=whole_dur=${targetDuration.toFixed(2)},asplit=2[aout][awave]`
    );
  } else if (hasAudio) {
    filters.push(
      `[${audioInputIdx}:a]apad=whole_dur=${targetDuration.toFixed(2)},asplit=2[aout][awave]`
    );
  } else {
    filters.push(`[${audioInputIdx}:a]asplit=2[aout][awave]`);
  }
  const barHeight = opts.subtitlesEnabled ? Math.round(h * 0.21) : Math.round(h * 0.11);
  const waveW = Math.min(260, Math.round(w * 0.34));
  const waveH = 34;
  filters.push(
    `[base]drawbox=x=0:y=${h - barHeight}:w=${w}:h=${barHeight}:color=${bgColor}@0.88:t=fill,drawbox=x=0:y=${h - barHeight}:w=${w}:h=2:color=0xE4DDD0@0.9:t=fill[banded]`
  );
  filters.push(`color=c=0xB69A65:s=${w}x3:r=${fps}:d=${targetDuration.toFixed(2)}[progbar]`);
  filters.push(
    `[banded][progbar]overlay=x='-w+(w*t/${targetDuration.toFixed(2)})':y=${h - barHeight}:shortest=1[progressed]`
  );
  filters.push(
    `[awave]showwaves=s=${waveW}x${waveH}:mode=cline:rate=${fps}:colors=0xB69A65@0.95,format=rgba[wave]`
  );
  filters.push(
    `[progressed][wave]overlay=x=${w - waveW - 28}:y=${h - barHeight + 10}:shortest=1[waved]`
  );
  let lastTag = "waved";
  if (drawtextSupported) {
    const isDarkBar = opts.backgroundStyle === "Warm Charcoal" || opts.backgroundStyle === "Auto-Match Script Theme" || opts.backgroundStyle === "Cosmic & Science Lab" || opts.backgroundStyle === "Warm Comedy Stage";
    const textColor = isDarkBar ? "0xF6F3EC" : "0x242421";
    const subtleColor = isDarkBar ? "0xD8B36A" : "0x77766F";
    if (opts.aiDisclosureWatermark) {
      const wm = escapeDrawtext(opts.watermarkText || "AI DIGITAL TWIN \xB7 AUTHORIZED LIKENESS");
      filters.push(
        `[${lastTag}]drawtext=text='${wm}':x=28:y=26:fontsize=${Math.max(13, Math.round(w * 0.019))}:fontcolor=0xFFFFFF@0.92:box=1:boxcolor=0x1A1917@0.65:boxborderw=8[wm]`
      );
      lastTag = "wm";
    }
    const callouts = (opts.beatOverlays || []).filter((b) => b.calloutText || b.headline).slice(0, 6);
    if (callouts.length > 0) {
      const style = opts.productionStyle || "creator_reel";
      const boxBg = style === "comedy_skit" ? "0xE09F5A@0.95" : style === "visual_explainer" ? "0x15252E@0.92" : "0x1A1917@0.88";
      const boxFg = style === "comedy_skit" ? "0x1A1917" : "0xF6F3EC";
      const calloutFont = Math.max(17, Math.round(w * 0.029));
      const yCallout = style === "comedy_skit" ? 84 : h - barHeight - 62;
      callouts.forEach((b, bIdx) => {
        const sTime = Number((b.startPct * targetDuration).toFixed(2));
        const eTime = Number((b.endPct * targetDuration).toFixed(2));
        const txt = escapeDrawtext((b.calloutText || b.headline || "").slice(0, 34));
        const nextTag = `co_${bIdx}`;
        filters.push(
          `[${lastTag}]drawtext=text='${txt}':x=(w-text_w)/2:y=${yCallout}:fontsize=${calloutFont}:fontcolor=${boxFg}:box=1:boxcolor=${boxBg}:boxborderw=12:enable='between(t,${sTime},${eTime})'[${nextTag}]`
        );
        lastTag = nextTag;
        if (b.subBadge) {
          const badgeTxt = escapeDrawtext(b.subBadge.slice(0, 24).toUpperCase());
          const badgeTag = `sb_${bIdx}`;
          filters.push(
            `[${lastTag}]drawtext=text='${badgeTxt}':x=${Math.max(28, w - 260)}:y=26:fontsize=${Math.max(12, Math.round(w * 0.017))}:fontcolor=0x1A1917:box=1:boxcolor=0xB69A65@0.94:boxborderw=7:enable='between(t,${sTime},${eTime})'[${badgeTag}]`
          );
          lastTag = badgeTag;
        }
      });
    } else {
      const b1End = Number((targetDuration * 0.3).toFixed(2));
      const b2End = Number((targetDuration * 0.72).toFixed(2));
      const beatBadgeSize = Math.max(12, Math.round(w * 0.018));
      filters.push(
        `[${lastTag}]drawtext=text='01 HOOK':x=${w - 118}:y=28:fontsize=${beatBadgeSize}:fontcolor=0x1A1917:box=1:boxcolor=0xB69A65@0.94:boxborderw=7:enable='between(t,0,${b1End})'[beat1]`
      );
      filters.push(
        `[beat1]drawtext=text='02 INSIGHT':x=${w - 134}:y=28:fontsize=${beatBadgeSize}:fontcolor=0x1A1917:box=1:boxcolor=0xB69A65@0.94:boxborderw=7:enable='between(t,${b1End},${b2End})'[beat2]`
      );
      filters.push(
        `[beat2]drawtext=text='03 ACTION':x=${w - 130}:y=28:fontsize=${beatBadgeSize}:fontcolor=0x1A1917:box=1:boxcolor=0xB69A65@0.94:boxborderw=7:enable='between(t,${b2End},${targetDuration.toFixed(2)})'[beat3]`
      );
      lastTag = "beat3";
    }
    if (opts.subtitlesEnabled) {
      const titleTag = escapeDrawtext(opts.title.slice(0, 42));
      filters.push(
        `[${lastTag}]drawtext=text='${titleTag}':x=32:y=${h - barHeight + 16}:fontsize=${Math.max(13, Math.round(w * 0.02))}:fontcolor=${subtleColor}[lbl]`
      );
      lastTag = "lbl";
      const timedSegments = chunkTimedSubtitles(
        opts.captionExcerpt || opts.title,
        targetDuration,
        opts.aspectRatio === "16:9" ? 54 : 32
      ).slice(0, 12);
      timedSegments.forEach((seg, segIdx) => {
        seg.lines.forEach((line, lineIdx) => {
          const nextTag = `sub_${segIdx}_${lineIdx}`;
          const yPos = h - barHeight + 52 + lineIdx * Math.round(w * 0.044);
          filters.push(
            `[${lastTag}]drawtext=text='${escapeDrawtext(line)}':x=32:y=${yPos}:fontsize=${Math.max(18, Math.round(w * 0.031))}:fontcolor=${textColor}:enable='between(t,${seg.start},${seg.end})'[${nextTag}]`
          );
          lastTag = nextTag;
        });
      });
    }
  }
  const filterComplex = filters.join(";");
  args.push(
    "-filter_complex",
    filterComplex,
    "-map",
    `[${lastTag}]`,
    "-map",
    "[aout]",
    "-t",
    targetDuration.toFixed(2),
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "22",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "160k",
    "-movflags",
    "+faststart",
    opts.outputVideoPath
  );
  await execFileAsync2("ffmpeg", args, { timeout: 12e4 });
  await execFileAsync2(
    "ffmpeg",
    ["-y", "-ss", "0.4", "-i", opts.outputVideoPath, "-vframes", "1", "-q:v", "3", opts.outputThumbPath],
    { timeout: 15e3 }
  );
  return {
    durationSec: Number(targetDuration.toFixed(2)),
    processingMs: Date.now() - start
  };
}
async function transcodeUploadedVideoFFmpeg(opts) {
  const start = Date.now();
  await fs3.mkdir(path3.dirname(opts.outputVideoPath), { recursive: true });
  await fs3.mkdir(path3.dirname(opts.outputThumbPath), { recursive: true });
  const probedVideoDur = await getMediaDurationSec(opts.inputMediaPath);
  const fullDur = Math.max(MIN_VIDEO_DURATION_SEC, probedVideoDur || opts.targetDurationSec || MIN_VIDEO_DURATION_SEC);
  const args = ["-y", "-i", opts.inputMediaPath];
  if (opts.audioPath) {
    args.push("-i", opts.audioPath, "-map", "0:v:0", "-map", "1:a:0", "-af", `apad=whole_dur=${fullDur.toFixed(2)}`);
  } else {
    args.push("-map", "0:v:0", "-map", "0:a?");
  }
  args.push(
    "-t",
    fullDur.toFixed(2),
    "-vf",
    "scale=trunc(iw/2)*2:trunc(ih/2)*2,fps=24",
    "-c:v",
    "libx264",
    "-preset",
    "superfast",
    "-threads",
    "2",
    "-crf",
    "22",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "160k",
    "-movflags",
    "+faststart",
    opts.outputVideoPath
  );
  await execFileAsync2("ffmpeg", args, { timeout: 18e4 });
  await execFileAsync2(
    "ffmpeg",
    ["-y", "-ss", "0.4", "-i", opts.outputVideoPath, "-vframes", "1", "-q:v", "3", opts.outputThumbPath],
    { timeout: 15e3 }
  );
  const durationSec = await getMediaDurationSec(opts.outputVideoPath);
  return {
    durationSec: Math.max(MIN_VIDEO_DURATION_SEC, durationSec || fullDur),
    processingMs: Date.now() - start
  };
}
async function muxAudioAndWatermarkOnVideoFFmpeg(opts) {
  const start = Date.now();
  await fs3.mkdir(path3.dirname(opts.outputVideoPath), { recursive: true });
  await fs3.mkdir(path3.dirname(opts.outputThumbPath), { recursive: true });
  const drawtextSupported = await hasDrawtextFilter();
  const args = ["-y", "-i", opts.sourceVideoPath];
  if (opts.audioPath) {
    args.push("-i", opts.audioPath);
  }
  if (drawtextSupported && opts.aiDisclosureWatermark) {
    const wm = escapeDrawtext(opts.watermarkText || "AI DIGITAL TWIN \xB7 AUTHORIZED LIKENESS");
    args.push(
      "-vf",
      `drawtext=text='${wm}':x=24:y=24:fontsize=16:fontcolor=0xFFFFFF@0.9:box=1:boxcolor=0x1A1917@0.58:boxborderw=8`
    );
  }
  if (opts.audioPath) {
    args.push("-map", "0:v:0", "-map", "1:a:0", "-shortest");
  } else {
    args.push("-map", "0:v:0", "-map", "0:a?");
  }
  args.push(
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "21",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-movflags",
    "+faststart",
    opts.outputVideoPath
  );
  await execFileAsync2("ffmpeg", args, { timeout: 12e4 });
  await execFileAsync2(
    "ffmpeg",
    ["-y", "-ss", "0.4", "-i", opts.outputVideoPath, "-vframes", "1", "-q:v", "3", opts.outputThumbPath],
    { timeout: 15e3 }
  );
  const durationSec = await getMediaDurationSec(opts.outputVideoPath);
  return {
    durationSec: durationSec || 8,
    processingMs: Date.now() - start
  };
}

// server/store.ts
import crypto2 from "node:crypto";
import fs4 from "node:fs/promises";
import path4 from "node:path";
var DATA_ROOT2 = path4.resolve(process.cwd(), "data");
var SESSIONS_DIR = path4.join(DATA_ROOT2, "sessions");
var UPLOADS_DIR = path4.join(DATA_ROOT2, "uploads");
var AUDIO_DIR = path4.join(DATA_ROOT2, "audio");
var VIDEOS_DIR = path4.join(DATA_ROOT2, "videos");
var COVERS_DIR = path4.join(DATA_ROOT2, "covers");
var DEMO_ASSETS_DIR = path4.join(DATA_ROOT2, "demo-assets");
var LIVE_DB_PATH = path4.join(DATA_ROOT2, "live-workspace.json");
var DEMO_DB_PATH = path4.join(DATA_ROOT2, "demo-workspace.json");
var workspaceWriteQueues = /* @__PURE__ */ new Map();
function serializeWorkspaceWrite(targetPath, fn) {
  const prev = workspaceWriteQueues.get(targetPath) || Promise.resolve();
  const next = prev.then(fn, fn);
  workspaceWriteQueues.set(
    targetPath,
    next.then(
      () => void 0,
      () => void 0
    )
  );
  return next;
}
async function writeJsonAtomic(targetPath, payload) {
  await fs4.mkdir(path4.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  await fs4.writeFile(tmpPath, JSON.stringify(payload, null, 2), { mode: 384 });
  await fs4.rename(tmpPath, targetPath);
}
function resolveWorkspacePath(mode, sessionId) {
  if (sessionId && /^[a-zA-Z0-9_-]{8,64}$/.test(sessionId)) {
    return path4.join(SESSIONS_DIR, `${mode}_${sessionId}.json`);
  }
  return mode === "demo" ? DEMO_DB_PATH : LIVE_DB_PATH;
}
function computeReadiness(twin) {
  const faceCats = new Set(twin.faceAssets.map((a) => a.category));
  const requiredFace = ["front", "left_profile", "right_profile", "expression_talking"];
  const coveredFace = requiredFace.filter((c) => faceCats.has(c)).length;
  const extraDistinctCats = Array.from(faceCats).filter((c) => !requiredFace.includes(c)).length;
  const extraCountBonus = Math.max(0, twin.faceAssets.length - coveredFace) * 10;
  const extraFaceBonus = Math.min(20, Math.max(extraDistinctCats * 10, extraCountBonus));
  const faceScore = Math.min(100, Math.round(coveredFace / requiredFace.length * 80 + extraFaceBonus));
  const voiceCount = twin.voiceSamples.length;
  const verifiedVoice = twin.voiceSamples.filter((v) => v.verified).length;
  const voiceScore = voiceCount === 0 ? 0 : verifiedVoice >= 2 ? 100 : verifiedVoice === 1 ? Math.min(100, 75 + Math.max(0, voiceCount - 1) * 15) : Math.min(75, voiceCount * 35);
  const p = twin.personality;
  const filledPersonality = [
    p.creatorName,
    p.niche,
    p.speakingStyle,
    p.vocabularyNotes,
    p.accentAndPronunciation
  ].filter((x) => x && x.trim().length > 2).length;
  const personalityScore = Math.round(filledPersonality / 5 * 100);
  const consentVerified = Boolean(twin.consent.attested && twin.consent.ownerFullName.trim().length > 1);
  const missingItems = [];
  if (!faceCats.has("front")) missingItems.push("Front-facing portrait");
  if (!faceCats.has("left_profile")) missingItems.push("Left profile portrait");
  if (!faceCats.has("right_profile")) missingItems.push("Right profile portrait");
  if (!faceCats.has("expression_talking")) missingItems.push("Talking expression frame");
  if (voiceCount === 0) missingItems.push("Clean voice sample (.wav/.mp3)");
  else if (verifiedVoice < 2) missingItems.push("Verify at least 2 voice samples (or upload a 2nd clip)");
  if (personalityScore < 100) missingItems.push("Complete all 5 speaking persona fields");
  if (!consentVerified) missingItems.push("Signed biometric ownership consent");
  const overallScore = Math.round(
    faceScore * 0.35 + voiceScore * 0.3 + personalityScore * 0.2 + (consentVerified ? 15 : 0)
  );
  return {
    overallScore,
    faceScore,
    voiceScore,
    personalityScore,
    consentVerified,
    missingItems,
    externalModelStatus: overallScore >= 70 && consentVerified ? "local_ready" : "not_trained"
  };
}
function defaultRssFeeds() {
  return [
    {
      id: "rss_techcrunch_ai",
      name: "TechCrunch AI",
      url: "https://techcrunch.com/category/artificial-intelligence/feed/",
      defaultCategory: "Technology",
      enabled: true
    },
    {
      id: "rss_sciencedaily_top",
      name: "ScienceDaily Top Science",
      url: "https://www.sciencedaily.com/rss/top/science.xml",
      defaultCategory: "Science",
      enabled: true
    },
    {
      id: "rss_smithsonian_smart",
      name: "Smithsonian Smart News",
      url: "https://www.smithsonianmag.com/rss/smart-news/",
      defaultCategory: "Knowledge",
      enabled: true
    },
    {
      id: "rss_verge",
      name: "The Verge",
      url: "https://www.theverge.com/rss/index.xml",
      defaultCategory: "Rising",
      enabled: true
    },
    {
      id: "rss_hn_front",
      name: "Hacker News Frontpage",
      url: "https://hnrss.org/frontpage?count=12",
      defaultCategory: "Business",
      enabled: true
    }
  ];
}
function defaultDemoOnlineIdeas(now = (/* @__PURE__ */ new Date()).toISOString()) {
  return [
    {
      id: "demo_idea_comedy",
      genre: "Comedy",
      language: "Hinglish",
      title: 'Corporate "Quick 5-Minute Sync" That Hijacks Your Entire Afternoon',
      hookIdea: 'Manager jab bole "just a quick 5-minute sync", samajh jaao lunch gaya.',
      viralTrigger: "Instant workplace relatability across Indian tech & startup reels.",
      suggestedAngle: "Contrast the polite calendar invite with the 47-minute screen-share reality using crisp observational timing and a relatable punchline.",
      fetchedAt: now
    },
    {
      id: "demo_idea_science",
      genre: "Science",
      language: "Hindi",
      title: "\u0915\u094D\u092F\u094B\u0902 \u0905\u0902\u0924\u0930\u093F\u0915\u094D\u0937 \u092E\u0947\u0902 \u0906\u0902\u0938\u0942 \u0928\u0940\u091A\u0947 \u0928\u0939\u0940\u0902 \u0917\u093F\u0930\u0924\u0947 \u2014 \u0914\u0930 \u0906\u0902\u0916 \u092A\u0930 \u0924\u0948\u0930\u0924\u0947 \u0930\u0939\u0924\u0947 \u0939\u0948\u0902",
      hookIdea: "\u0905\u0917\u0930 \u0906\u092A \u0938\u094D\u092A\u0947\u0938 \u092E\u0947\u0902 \u0930\u094B\u090F\u0902, \u0924\u094B \u0906\u092A\u0915\u093E \u090F\u0915 \u092D\u0940 \u0906\u0902\u0938\u0942 \u0917\u093E\u0932 \u092A\u0930 \u0928\u0939\u0940\u0902 \u0917\u093F\u0930\u0947\u0917\u093E \u2014 \u091C\u093E\u0928\u093F\u090F \u0915\u094D\u092F\u094B\u0902\u0964",
      viralTrigger: "Visual physics curiosity gap that viewers instantly share and rewatch.",
      suggestedAngle: "Explain surface tension vs zero gravity in simple conversational Hindi with an everyday Earth kitchen analogy.",
      fetchedAt: now
    },
    {
      id: "demo_idea_knowledge",
      genre: "Knowledge",
      language: "English",
      title: "Why Airports Put Mirrors Next to Baggage Claim Belts",
      hookIdea: "Airports did not shorten baggage wait times \u2014 they hacked human psychology instead.",
      viralTrigger: "Hidden everyday design secret viewers notice on their very next flight.",
      suggestedAngle: "Unpack the Houston airport walk-time experiment showing how occupied waiting feels twice as fast as idle waiting.",
      fetchedAt: now
    }
  ];
}
function defaultIntegrations(geminiOk, ffmpegOk) {
  const kokoroUrl = process.env.KOKORO_TTS_URL || "";
  const piperUrl = process.env.PIPER_TTS_URL || "";
  const veoUnlocked = String(process.env.ALLOW_PAID_GEMINI_VEO || "").toLowerCase() === "true";
  return [
    {
      id: "free_hindi_neural",
      name: "Free Natural Hindi & Conversational Neural Voices",
      category: "Voice Engine",
      tier: "local_free",
      description: "Zero-cost neural speech engine with 8 expressive Male & Female conversational voices (Andrew, Ava, Brian, Emma, Madhur, Swara, Prabhat, Neerja) plus natural breathing pauses & vocal warmth EQ.",
      configured: true,
      endpointUrl: "free://neural-hindi-tts",
      status: "connected",
      capabilities: ["$0.00 Free Tier", "8 Male & Female Voices", "Natural Hindi Pauses & Warmth", "24kHz Warm EQ Master"],
      supportsVoiceCloning: false,
      lastCheckedAt: (/* @__PURE__ */ new Date()).toISOString(),
      notes: "Active in $0.00 Free Tier via My Digital Twin Persona Settings & Studio MP4 renders. Distinct from paid personal voice cloning."
    },
    {
      id: "gemini_intelligence",
      name: "Gemini 4 Hydrogen & Speech",
      category: "LLM Intelligence",
      tier: "balanced",
      description: "Server-side script generation (EN/HI/Hinglish), speech transcription, and expressive TTS voice auditions.",
      configured: geminiOk,
      endpointUrl: "server://gemini-api",
      status: geminiOk ? "connected" : "unconfigured",
      capabilities: ["Multilingual Scripts", "Voice Verification STT", "WAV Voice Audition"],
      supportsVoiceCloning: false,
      lastCheckedAt: (/* @__PURE__ */ new Date()).toISOString(),
      notes: geminiOk ? "Active on server. Standard voice personas only \u2014 never mislabelled as personal voice cloning." : "Requires GEMINI_API_KEY environment secret."
    },
    {
      id: "free_canvas_animator",
      name: "Free Live Motion & Expression Animator",
      category: "Avatar & Lip-Sync",
      tier: "local_free",
      description: "Zero-cost 30fps multi-expression animator driving head sway, eye-blinks, speech-energy mouth crossfades, camera cuts, and kinetic captions.",
      configured: true,
      endpointUrl: "browser://canvas-motion-director",
      status: "connected",
      capabilities: ["$0.00 / Render", "Speech-Energy Motion", "Multi-Angle Cuts", "Kinetic Captions"],
      supportsVoiceCloning: false,
      lastCheckedAt: (/* @__PURE__ */ new Date()).toISOString(),
      notes: "Runs 100% free in Studio and masters to H.264 MP4 via local FFmpeg."
    },
    {
      id: "ffmpeg_local",
      name: "Free Multi-Scene FFmpeg Motion Director",
      category: "Avatar & Lip-Sync",
      tier: "local_free",
      description: "Deterministic server-side 4-scene MP4 director with xfade transitions, camera pans, live audio waveform, beat badges, and timed captions.",
      configured: ffmpegOk,
      endpointUrl: "local:///usr/bin/ffmpeg",
      status: ffmpegOk ? "connected" : "unreachable",
      capabilities: ["Multi-Shot xfade Cuts", "Audio Waveform", "9:16 / 1:1 / 16:9 Render", "Timed Subtitles"],
      supportsVoiceCloning: false,
      lastCheckedAt: (/* @__PURE__ */ new Date()).toISOString(),
      notes: ffmpegOk ? "Local FFmpeg binary verified on server." : "FFmpeg binary not detected."
    },
    {
      id: "free_hf_space",
      name: "Free Hugging Face ZeroGPU Lip-Sync Space",
      category: "Avatar & Lip-Sync",
      tier: "local_free",
      description: "Optional $0.00 community Gradio Space bridge (e.g. LivePortrait / SadTalker ZeroGPU Space) for neural facial animation.",
      configured: Boolean(process.env.HF_SPACE_URL),
      endpointUrl: process.env.HF_SPACE_URL || "",
      status: process.env.HF_SPACE_URL ? "reachable" : "unconfigured",
      capabilities: ["$0.00 ZeroGPU", "Neural Lip Sync", "Gradio API Bridge"],
      supportsVoiceCloning: false,
      lastCheckedAt: null,
      notes: "Paste any public Hugging Face Gradio Space endpoint URL to run free cloud lip-sync when available."
    },
    {
      id: "gemini_omni_veo",
      name: "Gemini Omni / Veo Video Generator",
      category: "Avatar & Lip-Sync",
      tier: "premium",
      description: "Photorealistic image-to-video generation via Gemini Interactions API. Hard-locked server-side unless ALLOW_PAID_GEMINI_VEO=true + verified prepaid credits or owner key.",
      configured: geminiOk && veoUnlocked,
      endpointUrl: "server://gemini-omni-1.2-flash",
      status: geminiOk && veoUnlocked ? "connected" : "unconfigured",
      capabilities: ["720p Portrait Animation", "Server Zero-Bill Lock", "Prepaid Credit / Remix Gate"],
      supportsVoiceCloning: false,
      lastCheckedAt: (/* @__PURE__ */ new Date()).toISOString(),
      notes: veoUnlocked ? "Unlocked on server; requires verified prepaid credit balance or owner token per render." : "LOCKED by Developer Zero-Bill Shield ($0.00 risk). Testers use Free Cinema, own 3P tokens below, or Remix in AI Studio."
    },
    {
      id: "kokoro_local",
      name: "Local Kokoro / Piper TTS Worker",
      category: "Voice Engine",
      tier: "local_free",
      description: "Zero-cost local neural TTS HTTP adapter for draft synthesis and offline experimentation.",
      configured: Boolean(kokoroUrl || piperUrl),
      endpointUrl: kokoroUrl || piperUrl || "",
      status: kokoroUrl || piperUrl ? "reachable" : "unconfigured",
      capabilities: ["Zero API Cost", "Fast Draft Speech"],
      supportsVoiceCloning: false,
      lastCheckedAt: null,
      notes: "Optional zero-cost fallback. Configure your local Kokoro or Piper HTTP endpoint URL to enable."
    },
    {
      id: "elevenlabs_webhook",
      name: "ElevenLabs Personal Voice Clone (Tester Own Key)",
      category: "Voice Engine",
      tier: "premium",
      description: "Connect your own ElevenLabs voice endpoint + xi-api-key / Bearer token. Calls bill your own ElevenLabs account directly ($0.00 to app developer).",
      configured: false,
      endpointUrl: "",
      httpMethod: "POST",
      authType: "header_key",
      authHeaderName: "xi-api-key",
      apiToken: "",
      status: "unconfigured",
      capabilities: ["Tester Pays Own Provider", "Cloned Voice Identity", "xi-api-key / Bearer Auth"],
      supportsVoiceCloning: true,
      lastCheckedAt: null,
      notes: "Stored per-tester session only. Enter e.g. https://api.elevenlabs.io/v1/text-to-speech/<voice_id> + your xi-api-key."
    },
    {
      id: "liveportrait_heygen",
      name: "LivePortrait / HeyGen Lip-Sync Worker (Tester Own Key)",
      category: "Avatar & Lip-Sync",
      tier: "premium",
      description: "Connect your own LivePortrait GPU endpoint or HeyGen API webhook + Bearer/API token. Dispatches directly to your endpoint so your account is billed.",
      configured: false,
      endpointUrl: "",
      httpMethod: "POST",
      authType: "bearer",
      authHeaderName: "Authorization",
      apiToken: "",
      status: "unconfigured",
      capabilities: ["Tester Pays Own Provider", "Neural Lip Sync", "Token-Authenticated Webhook"],
      supportsVoiceCloning: false,
      lastCheckedAt: null,
      notes: "Enter your own LivePortrait worker or HeyGen webhook URL + API token in your isolated session."
    },
    {
      id: "custom_paid_video_webhook",
      name: "Custom Paid AI Video API (Fal / Replicate / Runway \u2014 Tester Token)",
      category: "Avatar & Lip-Sync",
      tier: "premium",
      nodeKind: "http_node",
      description: "Bring Your Own Paid Video API (Fal.ai, Replicate, Runway, Kling, or custom GPU webhook). Uses your own API token so the provider bills YOU directly \u2014 $0.00 to developer.",
      configured: false,
      endpointUrl: "",
      httpMethod: "POST",
      authType: "bearer",
      authHeaderName: "Authorization",
      apiToken: "",
      customHeadersJson: '{\n  "Content-Type": "application/json"\n}',
      payloadTemplateJson: '{\n  "prompt": "{{title}} \u2014 {{emotion}} studio presenter",\n  "script_text": "{{scriptText}}",\n  "image_url": "{{portraitUrl}}",\n  "audio_url": "{{audioUrl}}",\n  "aspect_ratio": "{{aspectRatio}}",\n  "duration_sec": "{{durationSec}}"\n}',
      status: "unconfigured",
      capabilities: ["BYO Paid Video Token", "Bearer / X-API-Key Auth", "FFmpeg Mastering Included"],
      supportsVoiceCloning: false,
      lastCheckedAt: null,
      notes: "Paste any video generation endpoint returning MP4 bytes or JSON { videoUrl / video_url / output }."
    },
    {
      id: "n8n_webhook",
      name: "n8n Workflow Orchestrator",
      category: "Automation",
      tier: "balanced",
      description: "HMAC-SHA256 signed webhook dispatch and callback receiver for automated multi-step publishing.",
      configured: false,
      endpointUrl: "",
      status: "unconfigured",
      capabilities: ["Idempotent Job Dispatch", "Retry Backoff", "Execution Audit Logs"],
      supportsVoiceCloning: false,
      lastCheckedAt: null,
      notes: "Configure any webhook URL (e.g., your n8n production trigger) to dispatch live workflow events."
    },
    {
      id: "instagram_direct",
      name: "Instagram Graph API Direct Post",
      category: "Social Publishing",
      tier: "balanced",
      nodeKind: "instagram_graph",
      description: "Connect your Instagram Professional/Creator Account ID & Meta Access Token to create Reels containers and publish directly via Graph API v21.0.",
      configured: false,
      endpointUrl: "https://graph.facebook.com/v21.0",
      httpMethod: "POST",
      authType: "bearer",
      authHeaderName: "Authorization",
      apiToken: "",
      accountId: "",
      publicMediaBaseUrl: "",
      status: "unconfigured",
      capabilities: ["Reels Media Container", "Auto Caption & Hashtags", "Graph API v21.0 Publish", "Token & ID Verification"],
      supportsVoiceCloning: false,
      lastCheckedAt: null,
      notes: "Requires IG User ID, Meta Graph Access Token (instagram_content_publish), and an HTTPS public media URL so Meta servers can fetch the MP4."
    },
    {
      id: "facebook_direct",
      name: "Facebook Page Graph API Direct Post",
      category: "Social Publishing",
      tier: "balanced",
      nodeKind: "facebook_graph",
      description: "Connect your Facebook Page ID & Page Access Token to upload and publish Reels/Videos directly to your Page via Meta Graph API v21.0.",
      configured: false,
      endpointUrl: "https://graph.facebook.com/v21.0",
      httpMethod: "POST",
      authType: "bearer",
      authHeaderName: "Authorization",
      apiToken: "",
      accountId: "",
      publicMediaBaseUrl: "",
      status: "unconfigured",
      capabilities: ["Direct Page Video Post", "Reels Ready MP4", "Page Token Auth", "Live Response Receipt"],
      supportsVoiceCloning: false,
      lastCheckedAt: null,
      notes: "Enter your Facebook Page ID and long-lived Page Access Token with pages_manage_posts & publish_video permissions."
    },
    {
      id: "n8n_http_node",
      name: "n8n HTTP Request / Instagram API Node",
      category: "Automation",
      tier: "balanced",
      nodeKind: "http_node",
      description: "Configurable n8n-style HTTP Request Node supporting GET/POST/PUT/PATCH, Bearer/Header/Query auth tokens, custom headers JSON, and template variables ({{videoUrl}}, {{caption}}, {{hashtags}}).",
      configured: false,
      endpointUrl: "",
      httpMethod: "POST",
      authType: "bearer",
      authHeaderName: "Authorization",
      apiToken: "",
      customHeadersJson: '{\n  "Content-Type": "application/json",\n  "X-Source": "TwinForge-Studio"\n}',
      payloadTemplateJson: '{\n  "title": "{{title}}",\n  "platform": "{{platform}}",\n  "videoUrl": "{{videoUrl}}",\n  "thumbnailUrl": "{{thumbnailUrl}}",\n  "caption": "{{caption}}",\n  "hashtags": "{{hashtags}}",\n  "aspectRatio": "{{aspectRatio}}",\n  "scheduledFor": "{{scheduledFor}}"\n}',
      status: "unconfigured",
      capabilities: ["Method GET/POST/PUT/PATCH", "Bearer / API Key / Query Auth", "Custom Headers JSON", "Live Test Execution"],
      supportsVoiceCloning: false,
      lastCheckedAt: null,
      notes: "Works like an n8n HTTP Request node or Meta webhook bridge. Use Test Node to inspect live HTTP response codes and JSON body."
    },
    {
      id: "social_graph_connector",
      name: "Custom Social Publisher Webhook Bridge",
      category: "Social Publishing",
      tier: "balanced",
      nodeKind: "standard",
      description: "External publishing webhook bridge for TikTok, Make, Zapier, or custom schedulers. Items remain Draft/Scheduled until receipt is confirmed.",
      configured: false,
      endpointUrl: "",
      httpMethod: "POST",
      authType: "bearer",
      authHeaderName: "Authorization",
      status: "unconfigured",
      capabilities: ["Reels / TikTok Prep", "Cover Frame Export", "Confirmed Receipt Tracking"],
      supportsVoiceCloning: false,
      lastCheckedAt: null,
      notes: "Connect any custom social publishing webhook URL."
    }
  ];
}
function defaultBenchmarks() {
  return [
    {
      id: "bm_free_hindi_neural",
      providerId: "free_hindi_neural",
      providerName: "Free Natural Hindi / Indian Neural Voice ($0.00)",
      category: "voice",
      tier: "local_free",
      referenceImageLabel: "N/A (Audio Only)",
      voiceSampleLabel: "Hindi / Hinglish Persona Reference",
      scriptExcerpt: "\u0928\u092E\u0938\u094D\u0924\u0947, \u092E\u0948\u0902 \u0906\u092A\u0915\u093E \u0921\u093F\u091C\u093F\u091F\u0932 \u091F\u094D\u0935\u093F\u0928 \u0939\u0942\u0901\u0964 \u0906\u091C \u0939\u092E \u0924\u0940\u0938 \u0938\u0947\u0915\u0902\u0921 \u0915\u0940 \u090F\u0915 \u0938\u093E\u092B \u0930\u0940\u0932 \u0924\u0948\u092F\u093E\u0930 \u0915\u0930\u0947\u0902\u0917\u0947\u0964",
      verified: false,
      processingMs: null,
      resolutionOrSampleRate: "24kHz Warm EQ WAV",
      estimatedCostPerMinUsd: 0,
      metrics: {
        faceSimilarity: null,
        voiceSimilarity: null,
        lipSync: null,
        naturalExpressions: null,
        renderingQuality: null
      },
      notes: "Zero-cost Hindi & Hinglish neural voice engine (Swara/Madhur/Andrew Multilingual) with natural clause pauses and warm EQ mastering.",
      benchmarkedAt: null
    },
    {
      id: "bm_ffmpeg_local",
      providerId: "ffmpeg_local",
      providerName: "Local FFmpeg Cinema Motion Director",
      category: "video",
      tier: "local_free",
      referenceImageLabel: "Creator Multi-Angle Studio Portraits",
      voiceSampleLabel: "Studio Speech Sample",
      scriptExcerpt: "Short-form 9:16 editorial hook with burned-in captions.",
      verified: false,
      processingMs: null,
      resolutionOrSampleRate: "720x1280 H.264",
      estimatedCostPerMinUsd: 0,
      metrics: {
        faceSimilarity: null,
        voiceSimilarity: null,
        lipSync: null,
        naturalExpressions: null,
        renderingQuality: null
      },
      notes: "Run benchmark to measure actual local FFmpeg processing latency, color grade LUTs, shooting angles, and MP4 output.",
      benchmarkedAt: null
    },
    {
      id: "bm_gemini_lite_tts",
      providerId: "gemini_lite_tts",
      providerName: "Gemini 3.8 Flash Lite TTS (Free Tier Eligible)",
      category: "voice",
      tier: "local_free",
      referenceImageLabel: "N/A (Audio Only)",
      voiceSampleLabel: "Creator Reference Voice",
      scriptExcerpt: "Three-second creator hook audition.",
      verified: false,
      processingMs: null,
      resolutionOrSampleRate: "24kHz Warm EQ WAV",
      estimatedCostPerMinUsd: 0,
      metrics: {
        faceSimilarity: null,
        voiceSimilarity: null,
        lipSync: null,
        naturalExpressions: null,
        renderingQuality: null
      },
      notes: "Standard Gemini 3.8 Flash Lite TTS voice (Free Tier Eligible on standard GEMINI_API_KEY). Great crisp English & natural Hindi delivery.",
      benchmarkedAt: null
    },
    {
      id: "bm_gemini_flash_tts",
      providerId: "gemini_flash_tts",
      providerName: "Gemini 3.8 Flash TTS (Expressive + Breath Cues)",
      category: "voice",
      tier: "balanced",
      referenceImageLabel: "N/A (Audio Only)",
      voiceSampleLabel: "Creator Reference Voice",
      scriptExcerpt: "Conversational bilingual Hinglish/English hook.",
      verified: false,
      processingMs: null,
      resolutionOrSampleRate: "24kHz Warm EQ WAV",
      estimatedCostPerMinUsd: 0.015,
      metrics: {
        faceSimilarity: null,
        voiceSimilarity: null,
        lipSync: null,
        naturalExpressions: null,
        renderingQuality: null
      },
      notes: "Supports expressive screenplay pacing and <breath> cues via Gemini 3.8 Flash TTS.",
      benchmarkedAt: null
    },
    {
      id: "bm_elevenlabs_clone",
      providerId: "elevenlabs_webhook",
      providerName: "ElevenLabs Personal Voice Clone",
      category: "voice",
      tier: "premium",
      referenceImageLabel: "N/A (Audio Only)",
      voiceSampleLabel: "Authorized Personal Clone",
      scriptExcerpt: "Multilingual conversational clone test.",
      verified: false,
      processingMs: null,
      resolutionOrSampleRate: "44.1kHz MP3/WAV",
      estimatedCostPerMinUsd: 0.18,
      metrics: {
        faceSimilarity: null,
        voiceSimilarity: null,
        lipSync: null,
        naturalExpressions: null,
        renderingQuality: null
      },
      notes: "External connector unconfigured. Configure endpoint in Integrations to run verified benchmark.",
      benchmarkedAt: null
    },
    {
      id: "bm_gemini_omni_veo",
      providerId: "gemini_omni_veo",
      providerName: "Gemini Omni / Veo + FFmpeg Master",
      category: "video",
      tier: "premium",
      referenceImageLabel: "Creator Front Studio Portrait",
      voiceSampleLabel: "Expressive TTS Track",
      scriptExcerpt: "Photorealistic animated presenter clip.",
      verified: false,
      processingMs: null,
      resolutionOrSampleRate: "720p MP4 + AAC",
      estimatedCostPerMinUsd: 0.45,
      metrics: {
        faceSimilarity: null,
        voiceSimilarity: null,
        lipSync: null,
        naturalExpressions: null,
        renderingQuality: null
      },
      notes: "Paid tier model. Requires explicit cost approval to run side-by-side benchmark.",
      benchmarkedAt: null
    }
  ];
}
function createInitialLiveState(geminiOk, ffmpegOk) {
  const twin = {
    faceAssets: [],
    voiceSamples: [],
    personality: {
      creatorName: "",
      handle: "",
      niche: "Technology, Creator Systems & Practical AI",
      speakingStyle: "Direct, thoughtful, grounded in practical real-world examples.",
      vocabularyNotes: "Clear modern editorial language without hype buzzwords.",
      humourStyle: "Dry understated wit",
      formalityLevel: "Conversational Editorial",
      accentAndPronunciation: "Natural Indian-English & crisp Hinglish cadence",
      catchphrases: [],
      primaryLanguage: "Hindi",
      preferredVoiceProvider: "free_hindi_neural",
      preferredVoiceId: "en-US-AndrewMultilingualNeural",
      voiceProsodyPreset: "warm_storyteller",
      voicePitchWarmth: "warm",
      voicePace: 0.95,
      naturalPausesEnabled: true
    },
    consent: {
      attested: false,
      ownerFullName: "",
      attestedAt: null,
      likenessUsageScope: "Personal content creation owned by the verified creator only.",
      requireAiDisclosure: true
    },
    readiness: {
      overallScore: 0,
      faceScore: 0,
      voiceScore: 0,
      personalityScore: 0,
      consentVerified: false,
      missingItems: [
        "Front-facing portrait",
        "Left profile portrait",
        "Right profile portrait",
        "Talking expression frame",
        "Clean voice sample (.wav/.mp3)",
        "Signed biometric ownership consent"
      ],
      externalModelStatus: "not_trained"
    }
  };
  twin.readiness = computeReadiness(twin);
  return {
    mode: "live",
    twin,
    trends: [],
    onlineIdeas: [],
    scripts: [],
    auditions: [],
    videos: [],
    benchmarks: defaultBenchmarks(),
    automationJobs: [],
    publishingDrafts: [],
    analytics: [],
    integrations: defaultIntegrations(geminiOk, ffmpegOk),
    auditLogs: [
      {
        id: "audit_init",
        timestamp: (/* @__PURE__ */ new Date()).toISOString(),
        actor: "System",
        category: "security",
        action: "Live Workspace Initialized",
        detail: "Clean single-creator workspace created with strict zero-fabrication defaults."
      }
    ],
    settings: {
      monthlyBudgetCapUsd: 25,
      currentMonthSpendUsd: 0,
      requireExplicitPaidApproval: true,
      defaultQualityTier: "local_free",
      aiDisclosureDefault: true,
      watermarkText: "AI DIGITAL TWIN \xB7 AUTHORIZED LIKENESS",
      sessionLockEnabled: false,
      creatorEmail: "",
      rssFeeds: defaultRssFeeds()
    },
    capabilities: {
      geminiConfigured: geminiOk,
      ffmpegAvailable: ffmpegOk
    }
  };
}
function demoCompleteFaceAssets(now) {
  return [
    {
      id: "demo_face_front",
      category: "front",
      label: "Studio Front Portrait (Neutral)",
      url: "/api/media/demo/twin_portrait_front.jpg",
      mimeType: "image/jpeg",
      filename: "twin_portrait_front.jpg",
      sizeBytes: 342800,
      uploadedAt: now
    },
    {
      id: "demo_face_talking",
      category: "expression_talking",
      label: "Three-Quarter Talking Expression",
      url: "/api/media/demo/twin_portrait_talking.jpg",
      mimeType: "image/jpeg",
      filename: "twin_portrait_talking.jpg",
      sizeBytes: 318400,
      uploadedAt: now
    },
    {
      id: "demo_face_left",
      category: "left_profile",
      label: "Left Profile Studio Angle",
      url: "/api/media/demo/studio_editorial_banner.jpg",
      mimeType: "image/jpeg",
      filename: "studio_editorial_banner.jpg",
      sizeBytes: 412e3,
      uploadedAt: now
    },
    {
      id: "demo_face_right",
      category: "right_profile",
      label: "Right Profile & Hero Angle Reference",
      url: "/api/media/demo/twin_portrait_talking.jpg",
      mimeType: "image/jpeg",
      filename: "twin_portrait_talking.jpg",
      sizeBytes: 318400,
      uploadedAt: now
    },
    {
      id: "demo_face_smiling",
      category: "expression_smiling",
      label: "Warm Comedy / Engaging Smile Expression",
      url: "/api/media/demo/twin_portrait_front.jpg",
      mimeType: "image/jpeg",
      filename: "twin_portrait_front.jpg",
      sizeBytes: 342800,
      uploadedAt: now
    },
    {
      id: "demo_face_lighting",
      category: "lighting_variation",
      label: "Warm Editorial Studio Lighting Plate",
      url: "/api/media/demo/studio_editorial_banner.jpg",
      mimeType: "image/jpeg",
      filename: "studio_editorial_banner.jpg",
      sizeBytes: 412e3,
      uploadedAt: now
    }
  ];
}
function demoCompleteVoiceSamples(now) {
  return [
    {
      id: "demo_voice_en",
      label: "Studio Intro \u2014 Warm Editorial",
      language: "English",
      emotion: "Conversational",
      url: "",
      mimeType: "audio/wav",
      filename: "demo_en_editorial_sample.wav",
      sizeBytes: 482e3,
      durationSec: 14,
      transcript: "Most creators waste six hours filming a forty-second reel when the real bottleneck is clarity of thought.",
      verified: true,
      uploadedAt: now
    },
    {
      id: "demo_voice_hinglish",
      label: "Hinglish Conversational Cadence",
      language: "Hinglish",
      emotion: "Warm",
      url: "",
      mimeType: "audio/wav",
      filename: "demo_hinglish_sample.wav",
      sizeBytes: 394e3,
      durationSec: 11,
      transcript: "Dekho, AI tab kaam aata hai jab woh aapki apni awaaz aur soch ko amplify kare, replace nahi.",
      verified: true,
      uploadedAt: now
    },
    {
      id: "demo_voice_hindi",
      label: "Natural Hindi Storytelling Sample",
      language: "Hindi",
      emotion: "Authoritative",
      url: "",
      mimeType: "audio/wav",
      filename: "demo_hindi_editorial_sample.wav",
      sizeBytes: 428e3,
      durationSec: 12,
      transcript: "\u0938\u0940\u0927\u0947 \u092A\u0949\u0907\u0902\u091F \u092A\u0930 \u0906\u0924\u0947 \u0939\u0948\u0902 \u2014 \u0938\u0939\u0940 \u0938\u094D\u0915\u094D\u0930\u093F\u092A\u094D\u091F \u0914\u0930 \u092A\u094D\u0930\u093E\u0915\u0943\u0924\u093F\u0915 \u0939\u093F\u0902\u0926\u0940 \u0906\u0935\u093E\u091C\u093C \u0939\u0940 \u0926\u0930\u094D\u0936\u0915 \u0915\u094B \u0905\u0902\u0924 \u0924\u0915 \u091C\u094B\u0921\u093C\u0915\u0930 \u0930\u0916\u0924\u0940 \u0939\u0948\u0964",
      verified: true,
      uploadedAt: now
    }
  ];
}
function createInitialDemoState(geminiOk, ffmpegOk) {
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const twin = {
    faceAssets: demoCompleteFaceAssets(now),
    voiceSamples: demoCompleteVoiceSamples(now),
    personality: {
      creatorName: "Aarav Mehta",
      handle: "@aarav.studio",
      niche: "Applied AI Systems, Creator Economics & Product Craft",
      speakingStyle: "Calm, structured storytelling with sharp 3-second opening hooks and zero fluff.",
      vocabularyNotes: "Concise, grounded terminology; avoids generic AI hype words.",
      humourStyle: "Subtle observational wit",
      formalityLevel: "Conversational Editorial",
      accentAndPronunciation: "Natural Indian-English & crisp conversational Hinglish",
      catchphrases: ["Let us break the signal from the noise.", "Seedha point pe aate hain."],
      primaryLanguage: "Hinglish",
      preferredVoiceProvider: "free_hindi_neural",
      preferredVoiceId: "en-US-AndrewMultilingualNeural",
      voiceProsodyPreset: "warm_storyteller",
      voicePitchWarmth: "warm",
      voicePace: 0.95,
      naturalPausesEnabled: true
    },
    consent: {
      attested: true,
      ownerFullName: "Aarav Mehta (Demo Creator Profile)",
      attestedAt: now,
      likenessUsageScope: "Demo Showcase Profile \u2014 Authorized synthetic studio demonstration.",
      requireAiDisclosure: true
    },
    readiness: {
      overallScore: 100,
      faceScore: 100,
      voiceScore: 100,
      personalityScore: 100,
      consentVerified: true,
      missingItems: [],
      externalModelStatus: "local_ready"
    }
  };
  twin.readiness = computeReadiness(twin);
  return {
    mode: "demo",
    twin,
    trends: [
      {
        id: "demo_trend_1",
        topic: "Why Small Creators Are Replacing 4-Hour Filming Days With Script-First AI Workflows",
        platform: "RSS / News",
        category: "Rising",
        sourceUrl: "https://techcrunch.com/category/artificial-intelligence/",
        sourceName: "TechCrunch Creator Dispatch",
        sourceType: "curated",
        discoveredAt: now,
        summary: "Independent founders and educators are shifting production time from camera setup to tight editorial research and multilingual distribution.",
        metrics: {
          available: false,
          note: "Source RSS feed does not expose social engagement counts"
        },
        relevanceScore: 94,
        opportunityScore: 91
      },
      {
        id: "demo_trend_2",
        topic: "Hinglish Tech Explainers Outperforming Pure English Reels Across Tier-1 & Tier-2 India",
        platform: "Instagram",
        category: "Viral",
        sourceUrl: "https://instagram.com",
        sourceName: "Manual Creator Benchmark Import",
        sourceType: "manual",
        discoveredAt: now,
        summary: "Conversational bilingual hooks within the first 2.5 seconds show stronger completion curves for technical tutorials.",
        metrics: {
          available: true,
          views: "184K (logged)",
          engagementRate: "6.8%",
          note: "Creator-imported public post observation"
        },
        relevanceScore: 96,
        opportunityScore: 95
      },
      {
        id: "demo_trend_3",
        topic: "Mandatory AI Likeness Provenance & Watermarking Standards for Brand Partnerships",
        platform: "RSS / News",
        category: "Business",
        sourceUrl: "https://www.theverge.com/",
        sourceName: "The Verge Media Policy",
        sourceType: "curated",
        discoveredAt: now,
        summary: "Agencies increasingly require cryptographic consent provenance and clear synthetic disclosure before approving twin campaigns.",
        metrics: {
          available: false,
          note: "Unavailable from publisher feed"
        },
        relevanceScore: 88,
        opportunityScore: 85
      }
    ],
    onlineIdeas: defaultDemoOnlineIdeas(now),
    scripts: [
      {
        id: "demo_script_1",
        trendId: "demo_trend_2",
        trendTopic: "Hinglish Tech Explainers Outperforming Pure English Reels",
        language: "Hinglish",
        recommendedFormat: "Talking-Head",
        thesis: "Creators lose retention not from bad cameras, but from speaking in textbook English instead of how founders actually think and talk.",
        audiencePainPoint: "Spending weekends recording 12 retakes that still get scrolled past in 2 seconds.",
        ctaStrategy: 'Ask viewers to comment "SCRIPT" or share whether they prefer Hinglish breakdowns.',
        selectedVariantId: "demo_var_1",
        approvalStatus: "approved",
        createdAt: now,
        updatedAt: now,
        variants: [
          {
            id: "demo_var_1",
            toneName: "Natural & Conversational",
            hook3s: "Seedha point pe aate hain \u2014 aapki reel log 2 second mein scroll kyun karte hain?",
            body: "Aap lighting aur camera upgrade karte rehte ho, lekin audience ko chahiye clarity unki apni bhasha mein. Jab aap complex AI workflow ko simple Hinglish mein break down karte ho, retention turant upar jaata hai.",
            cta: "Batayein comments mein: aapka next explainer English mein chahiye ya Hinglish mein?",
            wordCount: 74,
            estimatedDurationSec: 32
          },
          {
            id: "demo_var_2",
            toneName: "Educational & Authoritative",
            hook3s: "Three structural shifts driving higher retention on bilingual tech reels in 2026.",
            body: "First, anchor your opening three seconds in a concrete operational problem. Second, match vocabulary to everyday founder conversation rather than formal documentation. Third, deliver a structured 30-second breakdown with visual pacing and clear spoken cadence.",
            cta: "Save this framework before recording your next batch.",
            wordCount: 54,
            estimatedDurationSec: 30
          },
          {
            id: "demo_var_3",
            toneName: "Entertaining & Engaging",
            hook3s: "Maine 4 ghante ki lighting setup chhod di \u2014 aur output double ho gaya.",
            body: "Sach bolun toh pehle har video ke liye tripod, mic, aur 18 retakes lagte the. Ab focus sirf sharp writing aur clean digital twin delivery pe hai jahan ek 30-second explainer bina retake ke publish hota hai.",
            cta: "Follow karein agar aap bhi creator burnout se nikalna chahte hain.",
            wordCount: 52,
            estimatedDurationSec: 30
          }
        ]
      }
    ],
    auditions: [],
    videos: [
      {
        id: "demo_video_1",
        title: "Hinglish & Hindi Retention Blueprint \u2014 Studio Reel",
        scriptId: "demo_script_1",
        trendTopic: "Hinglish Tech Explainers Outperforming Pure English Reels",
        qualityTier: "local_free",
        voiceProvider: "free_hindi_neural",
        voiceIdentity: "hi-IN-MadhurNeural",
        visualProvider: "ffmpeg_local",
        aspectRatio: "9:16",
        format: "Talking-Head",
        language: "Hindi",
        emotion: "Warm & Editorial",
        framing: "Close-Up Studio",
        backgroundStyle: "Studio Ivory Linen",
        wardrobeNote: "Charcoal wool blazer & ivory knit",
        speakingSpeed: 1,
        voiceIntensity: "Balanced",
        subtitlesEnabled: true,
        aiDisclosureWatermark: true,
        estimatedCostUsd: 0,
        actualCostUsd: 0,
        approvedPaidCharge: false,
        durationSec: 32,
        processingMs: 4200,
        status: "completed",
        reviewStatus: "approved",
        videoUrl: "/api/media/videos/demo_reel_portrait.mp4",
        thumbnailUrl: "/api/media/covers/demo_reel_portrait.jpg",
        provenanceNote: "Free Hindi Neural Voice (Madhur) + 6-Shot FFmpeg Motion Director ($0.00)",
        createdAt: now
      },
      {
        id: "demo_video_2",
        title: "Consent-First Digital Twin Standards",
        trendTopic: "Mandatory AI Likeness Provenance & Watermarking Standards",
        qualityTier: "local_free",
        voiceProvider: "free_hindi_neural",
        voiceIdentity: "en-IN-PrabhatNeural",
        visualProvider: "ffmpeg_local",
        aspectRatio: "16:9",
        format: "Presenter-Style",
        language: "English",
        emotion: "Authoritative",
        framing: "Medium Editorial",
        backgroundStyle: "Warm Charcoal",
        wardrobeNote: "Charcoal wool blazer & ivory knit",
        speakingSpeed: 1,
        voiceIntensity: "Measured",
        subtitlesEnabled: true,
        aiDisclosureWatermark: true,
        estimatedCostUsd: 0,
        actualCostUsd: 0,
        approvedPaidCharge: false,
        durationSec: 32,
        processingMs: 3900,
        status: "completed",
        reviewStatus: "pending",
        videoUrl: "/api/media/videos/demo_presenter_wide.mp4",
        thumbnailUrl: "/api/media/covers/demo_presenter_wide.jpg",
        provenanceNote: "Free Indian Neural Voice (Prabhat) + 6-Shot FFmpeg Motion Director ($0.00)",
        createdAt: now
      }
    ],
    benchmarks: defaultBenchmarks(),
    automationJobs: [
      {
        id: "job_demo_9014",
        workflowName: "Twin Render -> Instagram Reels Draft Queue",
        eventType: "render.completed",
        targetWebhookUrl: "https://n8n.example.internal/webhook/twinforge-reels",
        idempotencyKey: "idem_demo_9014",
        payloadSummary: "video=demo_video_1 \xB7 aspect=9:16 \xB7 disclosure=true",
        status: "succeeded",
        attempts: 1,
        maxAttempts: 3,
        signaturePreview: "sha256=9f82c1...e4b1",
        responseCode: 200,
        providerCostUsd: 0.02,
        createdAt: now,
        updatedAt: now,
        logs: [
          "[21:00:02] Prepared signed webhook payload (HMAC-SHA256)",
          "[21:00:03] Demo simulation receipt acknowledged (HTTP 200)"
        ]
      }
    ],
    publishingDrafts: [
      {
        id: "pub_demo_1",
        videoId: "demo_video_1",
        videoTitle: "Hinglish Retention Blueprint \u2014 Studio Reel",
        thumbnailUrl: "/api/media/covers/demo_reel_portrait.jpg",
        videoUrl: "/api/media/videos/demo_reel_portrait.mp4",
        aspectRatio: "9:16",
        platform: "Instagram Reels",
        caption: "Seedha point pe aate hain: retention camera se nahi, clarity se aata hai. Built with my authorized digital twin.",
        hashtags: ["#CreatorEconomy", "#HinglishTech", "#DigitalTwin", "#ContentSystems"],
        scheduledFor: new Date(Date.now() + 864e5).toISOString().slice(0, 16),
        approvalStatus: "awaiting_approval",
        publishStatus: "draft",
        statusNote: "Awaiting creator sign-off before external webhook dispatch."
      }
    ],
    analytics: [
      {
        id: "an_demo_1",
        videoId: "demo_video_1",
        title: "Hinglish Retention Blueprint \u2014 Studio Reel",
        platform: "Instagram Reels",
        format: "Talking-Head",
        language: "Hinglish",
        hookType: "Direct Hinglish Question (2.5s)",
        aspectRatio: "9:16",
        views: 14820,
        reach: 12190,
        avgWatchSec: 19.4,
        retentionPct: 68.2,
        shares: 312,
        comments: 94,
        saves: 540,
        followerDelta: 186,
        engagementRate: 6.4,
        productionCostUsd: 0.02,
        loggedAt: now
      },
      {
        id: "an_demo_2",
        videoId: "demo_video_2",
        title: "Consent-First Digital Twin Standards",
        platform: "Facebook Reels",
        format: "Presenter-Style",
        language: "English",
        hookType: "Policy Contrarian Statement",
        aspectRatio: "16:9",
        views: 5410,
        reach: 4680,
        avgWatchSec: 15.1,
        retentionPct: 54,
        shares: 84,
        comments: 31,
        saves: 122,
        followerDelta: 48,
        engagementRate: 4.3,
        productionCostUsd: 0,
        loggedAt: now
      }
    ],
    integrations: defaultIntegrations(geminiOk, ffmpegOk),
    auditLogs: [
      {
        id: "demo_audit_1",
        timestamp: now,
        actor: "Aarav Mehta (Demo)",
        category: "consent",
        action: "Demo Biometric Consent Active",
        detail: "Demo showcase workspace active. Switch to Live Mode at top bar to work with your real assets."
      }
    ],
    settings: {
      monthlyBudgetCapUsd: 25,
      currentMonthSpendUsd: 0.02,
      requireExplicitPaidApproval: true,
      defaultQualityTier: "local_free",
      aiDisclosureDefault: true,
      watermarkText: "AI DIGITAL TWIN \xB7 AUTHORIZED LIKENESS",
      sessionLockEnabled: false,
      creatorEmail: "demo-creator@example.com",
      rssFeeds: defaultRssFeeds()
    },
    capabilities: {
      geminiConfigured: geminiOk,
      ffmpegAvailable: ffmpegOk
    }
  };
}
async function copyDemoImagesIfNeeded() {
  await fs4.mkdir(DEMO_ASSETS_DIR, { recursive: true });
  const imgDir = path4.resolve(process.cwd(), "src", "assets", "images");
  try {
    const files = await fs4.readdir(imgDir);
    const frontFile = files.find((f) => f.startsWith("twin_portrait_front"));
    const talkFile = files.find((f) => f.startsWith("twin_portrait_talking"));
    const bannerFile = files.find((f) => f.startsWith("studio_editorial_banner"));
    if (frontFile) {
      await fs4.copyFile(path4.join(imgDir, frontFile), path4.join(DEMO_ASSETS_DIR, "twin_portrait_front.jpg"));
    }
    if (talkFile) {
      await fs4.copyFile(path4.join(imgDir, talkFile), path4.join(DEMO_ASSETS_DIR, "twin_portrait_talking.jpg"));
    }
    if (bannerFile) {
      await fs4.copyFile(path4.join(imgDir, bannerFile), path4.join(DEMO_ASSETS_DIR, "studio_editorial_banner.jpg"));
    }
  } catch {
  }
}
async function ensureInitialized() {
  await Promise.all([
    fs4.mkdir(DATA_ROOT2, { recursive: true }),
    fs4.mkdir(SESSIONS_DIR, { recursive: true }),
    fs4.mkdir(UPLOADS_DIR, { recursive: true }),
    fs4.mkdir(AUDIO_DIR, { recursive: true }),
    fs4.mkdir(VIDEOS_DIR, { recursive: true }),
    fs4.mkdir(COVERS_DIR, { recursive: true }),
    copyDemoImagesIfNeeded()
  ]);
  const geminiOk = isGeminiConfigured();
  const ffmpegOk = await checkFfmpegAvailable();
  try {
    await fs4.access(LIVE_DB_PATH);
  } catch {
    await fs4.writeFile(LIVE_DB_PATH, JSON.stringify(createInitialLiveState(geminiOk, ffmpegOk), null, 2));
  }
  try {
    await fs4.access(DEMO_DB_PATH);
  } catch {
    await fs4.writeFile(DEMO_DB_PATH, JSON.stringify(createInitialDemoState(geminiOk, ffmpegOk), null, 2));
  }
  if (ffmpegOk) {
    void preRenderDemoVideos();
  }
}
async function preRenderDemoVideos() {
  const portraitFront = path4.join(DEMO_ASSETS_DIR, "twin_portrait_front.jpg");
  const portraitTalking = path4.join(DEMO_ASSETS_DIR, "twin_portrait_talking.jpg");
  const studioBanner = path4.join(DEMO_ASSETS_DIR, "studio_editorial_banner.jpg");
  const reelOut = path4.join(VIDEOS_DIR, "demo_reel_portrait.mp4");
  const reelThumb = path4.join(COVERS_DIR, "demo_reel_portrait.jpg");
  const wideOut = path4.join(VIDEOS_DIR, "demo_presenter_wide.mp4");
  const wideThumb = path4.join(COVERS_DIR, "demo_presenter_wide.jpg");
  const markerPath = path4.join(VIDEOS_DIR, ".demo_v3_hindi_30s");
  try {
    await fs4.access(markerPath);
    await fs4.access(reelOut);
    await fs4.access(wideOut);
    return;
  } catch {
  }
  const sceneImages = [portraitFront, portraitTalking, studioBanner];
  let reelDuration = MIN_VIDEO_DURATION_SEC;
  let wideDuration = MIN_VIDEO_DURATION_SEC;
  let reelSpoken = false;
  let wideSpoken = false;
  const hindiReelScript = "\u0938\u0940\u0927\u0947 \u092A\u0949\u0907\u0902\u091F \u092A\u0930 \u0906\u0924\u0947 \u0939\u0948\u0902\u0964 \u0906\u092A\u0915\u0940 \u0930\u0940\u0932 \u0932\u094B\u0917 \u0926\u094B \u0938\u0947\u0915\u0902\u0921 \u092E\u0947\u0902 \u0938\u094D\u0915\u094D\u0930\u0949\u0932 \u0915\u094D\u092F\u094B\u0902 \u0915\u0930 \u0926\u0947\u0924\u0947 \u0939\u0948\u0902? \u091C\u093C\u094D\u092F\u093E\u0926\u093E\u0924\u0930 \u0915\u094D\u0930\u093F\u090F\u091F\u0930\u094D\u0938 \u092E\u0939\u0902\u0917\u0947 \u0915\u0948\u092E\u0930\u0947 \u0914\u0930 \u0932\u093E\u0907\u091F\u093F\u0902\u0917 \u0938\u0947\u091F\u0905\u092A \u092A\u0930 \u0918\u0902\u091F\u094B\u0902 \u0916\u0930\u094D\u091A \u0915\u0930\u0924\u0947 \u0939\u0948\u0902, \u0932\u0947\u0915\u093F\u0928 \u0905\u0938\u0932\u0940 \u092B\u0930\u094D\u0915 \u0938\u093E\u092B\u093C \u0935\u093F\u091A\u093E\u0930 \u0914\u0930 \u092A\u094D\u0930\u093E\u0915\u0943\u0924\u093F\u0915 \u0939\u093F\u0902\u0926\u0940 \u0938\u094D\u091F\u094B\u0930\u0940\u091F\u0947\u0932\u093F\u0902\u0917 \u0938\u0947 \u092A\u0921\u093C\u0924\u093E \u0939\u0948\u0964 \u091C\u092C \u0906\u092A\u0915\u093E \u0921\u093F\u091C\u093F\u091F\u0932 \u091F\u094D\u0935\u093F\u0928 \u0906\u092A\u0915\u0940 \u0905\u092A\u0928\u0940 \u0936\u0948\u0932\u0940, \u0938\u0939\u0940 \u0935\u093F\u0930\u093E\u092E \u0914\u0930 \u0938\u094D\u092A\u0937\u094D\u091F \u0909\u091A\u094D\u091A\u093E\u0930\u0923 \u0915\u0947 \u0938\u093E\u0925 \u0915\u092E \u0938\u0947 \u0915\u092E \u0924\u0940\u0938 \u0938\u0947\u0915\u0902\u0921 \u0924\u0915 \u090F\u0915 \u0920\u094B\u0938 \u0906\u0907\u0921\u093F\u092F\u093E \u0938\u092E\u091D\u093E\u0924\u093E \u0939\u0948, \u0924\u094B \u0926\u0930\u094D\u0936\u0915 \u0905\u0902\u0924 \u0924\u0915 \u091C\u0941\u0921\u093C\u0947 \u0930\u0939\u0924\u0947 \u0939\u0948\u0902\u0964";
  const wideEnglishScript = "Every creator digital twin should begin with verified biometric consent, transparent provenance watermarking, and genuine editorial perspective. Instead of burning hours on repetitive camera setups, structured thirty-second explainers combine multi-angle motion choreography, synchronized audio waveforms, and multilingual accessibility while keeping cost and quality transparent.";
  try {
    await fs4.access(portraitFront);
    let reelAudioPath;
    try {
      const wavPath = path4.join(AUDIO_DIR, "demo_reel_voice.wav");
      await synthesizeEdgeNeuralSpeechWav({
        text: hindiReelScript,
        voiceIdentity: "hi-IN-MadhurNeural",
        language: "Hindi",
        outputWavPath: wavPath
      });
      reelAudioPath = wavPath;
      reelSpoken = true;
    } catch {
      if (isGeminiConfigured()) {
        try {
          const wavPath = path4.join(AUDIO_DIR, "demo_reel_voice.wav");
          await synthesizeGeminiSpeechWav({
            text: "Seedha point pe aate hain. Aapki reel log do second mein scroll kyun karte hain? Kyunki camera se zyada clarity aur natural Hinglish storytelling matter karti hai. Kam se kam tees second tak ek clear idea deliver karein.",
            provider: "gemini_lite_tts",
            voiceIdentity: "Charon",
            language: "Hinglish",
            emotion: "Conversational Editorial",
            outputWavPath: wavPath
          });
          reelAudioPath = wavPath;
          reelSpoken = true;
        } catch {
          reelAudioPath = void 0;
        }
      }
    }
    const res1 = await renderTwinVideoFFmpeg({
      portraitPath: portraitFront,
      sceneImagePaths: sceneImages,
      audioPath: reelAudioPath,
      durationSec: 32,
      aspectRatio: "9:16",
      framing: "Close-Up Studio",
      title: "Hindi & Hinglish Retention Blueprint",
      captionExcerpt: "Seedha point pe aate hain. Camera se zyada clarity aur natural Hindi storytelling matter karti hai \u2014 delivering full 30-second creator insights without retakes.",
      backgroundStyle: "Studio Ivory Linen",
      subtitlesEnabled: true,
      aiDisclosureWatermark: true,
      watermarkText: "AI DIGITAL TWIN \xB7 DEMO SHOWCASE",
      outputVideoPath: reelOut,
      outputThumbPath: reelThumb
    });
    reelDuration = res1.durationSec;
  } catch {
  }
  try {
    await fs4.access(portraitTalking);
    let wideAudioPath;
    try {
      const wavPath = path4.join(AUDIO_DIR, "demo_wide_voice.wav");
      await synthesizeEdgeNeuralSpeechWav({
        text: wideEnglishScript,
        voiceIdentity: "en-IN-PrabhatNeural",
        language: "English",
        outputWavPath: wavPath
      });
      wideAudioPath = wavPath;
      wideSpoken = true;
    } catch {
      if (isGeminiConfigured()) {
        try {
          const wavPath = path4.join(AUDIO_DIR, "demo_wide_voice.wav");
          await synthesizeGeminiSpeechWav({
            text: wideEnglishScript,
            provider: "gemini_flash_tts",
            voiceIdentity: "Puck",
            language: "English",
            emotion: "Authoritative",
            outputWavPath: wavPath
          });
          wideAudioPath = wavPath;
          wideSpoken = true;
        } catch {
          wideAudioPath = void 0;
        }
      }
    }
    const res2 = await renderTwinVideoFFmpeg({
      portraitPath: portraitTalking,
      sceneImagePaths: [portraitTalking, studioBanner, portraitFront],
      audioPath: wideAudioPath,
      durationSec: 32,
      aspectRatio: "16:9",
      framing: "Medium Editorial",
      title: "Consent-First Twin Provenance",
      captionExcerpt: "Verified biometric consent, 6-shot dynamic motion cuts, natural voiceovers, and transparent AI disclosure on every 30-second export.",
      backgroundStyle: "Warm Charcoal",
      subtitlesEnabled: true,
      aiDisclosureWatermark: true,
      watermarkText: "AI DIGITAL TWIN \xB7 DEMO SHOWCASE",
      outputVideoPath: wideOut,
      outputThumbPath: wideThumb
    });
    wideDuration = res2.durationSec;
  } catch {
  }
  try {
    const raw = await fs4.readFile(DEMO_DB_PATH, "utf8");
    const demoState = JSON.parse(raw);
    const v1 = demoState.videos.find((v) => v.id === "demo_video_1");
    if (v1) {
      v1.durationSec = reelDuration;
      v1.qualityTier = "local_free";
      v1.voiceProvider = "free_hindi_neural";
      v1.voiceIdentity = "hi-IN-MadhurNeural";
      v1.estimatedCostUsd = 0;
      v1.actualCostUsd = 0;
      v1.provenanceNote = reelSpoken ? "Free Hindi Neural Voice (Madhur) + 6-Shot FFmpeg Motion Director ($0.00)" : "6-Shot FFmpeg Motion Director \xB7 Minimum 30s Demo ($0.00)";
    }
    const v2 = demoState.videos.find((v) => v.id === "demo_video_2");
    if (v2) {
      v2.durationSec = wideDuration;
      v2.qualityTier = "local_free";
      v2.voiceProvider = "free_hindi_neural";
      v2.voiceIdentity = "en-IN-PrabhatNeural";
      v2.estimatedCostUsd = 0;
      v2.actualCostUsd = 0;
      v2.provenanceNote = wideSpoken ? "Free Indian Neural Voice (Prabhat) + 6-Shot FFmpeg Motion Director ($0.00)" : "6-Shot FFmpeg Motion Director \xB7 Minimum 30s Demo ($0.00)";
    }
    await fs4.writeFile(DEMO_DB_PATH, JSON.stringify(demoState, null, 2));
    await fs4.writeFile(markerPath, (/* @__PURE__ */ new Date()).toISOString());
  } catch {
  }
}
function inferAssetCategoryFromFace(cat, mime) {
  if (cat === "reference_video" || mime.startsWith("video/")) return "reference_video";
  return "face_photo";
}
function syncWorkspaceAssets(state) {
  const existing = Array.isArray(state.assets) ? [...state.assets] : [];
  const byLinkedOrId = /* @__PURE__ */ new Map();
  for (const item of existing) {
    byLinkedOrId.set(item.linkedTwinId || item.id, item);
  }
  const owner = state.twin.personality.creatorName || (state.mode === "demo" ? "Demo Creator" : "Creator");
  const consentOk = Boolean(state.twin.consent?.attested);
  for (const face of state.twin.faceAssets || []) {
    const key = `face:${face.id}`;
    if (!byLinkedOrId.has(key) && !byLinkedOrId.has(face.id)) {
      const rec = {
        id: `ast_${face.id}`,
        linkedTwinId: key,
        category: inferAssetCategoryFromFace(face.category, face.mimeType),
        title: face.label,
        url: face.url,
        mimeType: face.mimeType,
        filename: face.filename,
        sizeBytes: face.sizeBytes,
        sha256: `legacy_${face.id}`,
        width: face.width,
        height: face.height,
        faceCategory: face.category,
        ownerName: owner,
        sourceType: "user_upload",
        licenseLabel: "Creator Owned Biometric / Reference Asset",
        commercialUsePermitted: true,
        attributionRequired: false,
        consentAttested: consentOk,
        usedInVideoIds: [],
        createdAt: face.uploadedAt,
        updatedAt: face.uploadedAt
      };
      byLinkedOrId.set(key, rec);
    } else {
      const cur = byLinkedOrId.get(key) || byLinkedOrId.get(face.id);
      cur.consentAttested = consentOk;
    }
  }
  for (const voice of state.twin.voiceSamples || []) {
    const key = `voice:${voice.id}`;
    if (!byLinkedOrId.has(key) && !byLinkedOrId.has(voice.id)) {
      const rec = {
        id: `ast_${voice.id}`,
        linkedTwinId: key,
        category: "voice_sample",
        title: voice.label,
        url: voice.url,
        mimeType: voice.mimeType,
        filename: voice.filename,
        sizeBytes: voice.sizeBytes,
        sha256: `legacy_${voice.id}`,
        durationSec: voice.durationSec,
        language: voice.language,
        ownerName: owner,
        sourceType: "user_upload",
        licenseLabel: "Creator Owned Voice Sample",
        commercialUsePermitted: true,
        attributionRequired: false,
        consentAttested: consentOk,
        usedInVideoIds: [],
        createdAt: voice.uploadedAt,
        updatedAt: voice.uploadedAt
      };
      byLinkedOrId.set(key, rec);
    } else {
      const cur = byLinkedOrId.get(key) || byLinkedOrId.get(voice.id);
      cur.consentAttested = consentOk;
    }
  }
  for (const vid of state.videos || []) {
    if (vid.status !== "completed") continue;
    const vKey = `video:${vid.id}`;
    if (!byLinkedOrId.has(vKey)) {
      byLinkedOrId.set(vKey, {
        id: `ast_${vid.id}`,
        linkedTwinId: vKey,
        category: "rendered_video",
        title: vid.title,
        url: vid.videoUrl,
        mimeType: "video/mp4",
        filename: path4.basename(vid.videoUrl || `${vid.id}.mp4`),
        sizeBytes: 0,
        sha256: `render_${vid.id}`,
        durationSec: vid.durationSec,
        language: vid.language,
        ownerName: owner,
        sourceType: "studio_render",
        licenseLabel: "REALM Studio Rendered Export",
        commercialUsePermitted: true,
        attributionRequired: false,
        consentAttested: consentOk || vid.presenterMode === "faceless_broll",
        usedInVideoIds: [vid.id],
        createdAt: vid.createdAt,
        updatedAt: vid.createdAt
      });
    }
    if (vid.thumbnailUrl) {
      const tKey = `thumb:${vid.id}`;
      if (!byLinkedOrId.has(tKey)) {
        byLinkedOrId.set(tKey, {
          id: `ast_thumb_${vid.id}`,
          linkedTwinId: tKey,
          category: "thumbnail",
          title: `${vid.title} Poster`,
          url: vid.thumbnailUrl,
          mimeType: "image/jpeg",
          filename: path4.basename(vid.thumbnailUrl),
          sizeBytes: 0,
          sha256: `thumb_${vid.id}`,
          ownerName: owner,
          sourceType: "studio_render",
          licenseLabel: "REALM Studio Generated Cover",
          commercialUsePermitted: true,
          attributionRequired: false,
          consentAttested: true,
          usedInVideoIds: [vid.id],
          createdAt: vid.createdAt,
          updatedAt: vid.createdAt
        });
      }
    }
  }
  const next = Array.from(byLinkedOrId.values()).sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
  state.assets = next;
  return next;
}
async function encryptWorkspaceSecretsClone(state) {
  const cloned = structuredClone(state);
  if (Array.isArray(cloned.integrations)) {
    for (const conn of cloned.integrations) {
      if (conn.apiToken && !isEncryptedSecret(conn.apiToken)) {
        conn.apiToken = await encryptSecretValue(conn.apiToken);
      }
    }
  }
  if (Array.isArray(cloned.youtubeConnections)) {
    for (const yt of cloned.youtubeConnections) {
      if (yt.encryptedRefreshToken && !isEncryptedSecret(yt.encryptedRefreshToken)) {
        yt.encryptedRefreshToken = await encryptSecretValue(yt.encryptedRefreshToken);
      }
    }
  }
  return cloned;
}
async function decryptWorkspaceSecretsInPlace(state) {
  if (Array.isArray(state.integrations)) {
    for (const conn of state.integrations) {
      if (conn.apiToken && isEncryptedSecret(conn.apiToken)) {
        conn.apiToken = await decryptSecretSafe(conn.apiToken);
      }
    }
  }
}
async function readWorkspace(mode, sessionId) {
  const target = resolveWorkspacePath(mode, sessionId);
  let raw;
  try {
    raw = await fs4.readFile(target, "utf8");
  } catch {
    const geminiOk = isGeminiConfigured();
    const ffmpegOk = await checkFfmpegAvailable();
    if (mode === "demo") {
      try {
        const seedRaw = await fs4.readFile(DEMO_DB_PATH, "utf8");
        const seedState = JSON.parse(seedRaw);
        seedState.integrations = seedState.integrations.map((item) => {
          if (item.endpointUrl?.startsWith("server://") || item.endpointUrl?.startsWith("local://") || item.endpointUrl?.startsWith("free://") || item.endpointUrl?.startsWith("browser://")) {
            return item;
          }
          return {
            ...item,
            apiToken: "",
            accountId: "",
            configured: false,
            status: "unconfigured",
            lastTestResult: void 0
          };
        });
        await serializeWorkspaceWrite(target, () => writeJsonAtomic(target, seedState));
        raw = JSON.stringify(seedState);
      } catch {
        const freshDemo = createInitialDemoState(geminiOk, ffmpegOk);
        await serializeWorkspaceWrite(target, () => writeJsonAtomic(target, freshDemo));
        raw = JSON.stringify(freshDemo);
      }
    } else {
      const freshLive = createInitialLiveState(geminiOk, ffmpegOk);
      await serializeWorkspaceWrite(target, () => writeJsonAtomic(target, freshLive));
      raw = JSON.stringify(freshLive);
    }
  }
  const parsed = JSON.parse(raw);
  parsed.mode = mode;
  await decryptWorkspaceSecretsInPlace(parsed);
  if (parsed.settings?.creatorEmail && parsed.settings.creatorEmail.toLowerCase() === "samymehra071213@gmail.com") {
    parsed.settings.creatorEmail = mode === "demo" ? "demo-creator@example.com" : "";
  }
  if (!Array.isArray(parsed.onlineIdeas) || mode === "demo" && parsed.onlineIdeas.length === 0) {
    parsed.onlineIdeas = mode === "demo" ? defaultDemoOnlineIdeas() : [];
  }
  if (!Array.isArray(parsed.youtubeConnections)) {
    parsed.youtubeConnections = [];
  }
  if (!Array.isArray(parsed.youtubePublishSessions)) {
    parsed.youtubePublishSessions = [];
  }
  if (!parsed.twin.personality.preferredVoiceProvider) {
    parsed.twin.personality.preferredVoiceProvider = "free_hindi_neural";
  }
  if (!parsed.twin.personality.preferredVoiceId) {
    parsed.twin.personality.preferredVoiceId = "en-US-AndrewMultilingualNeural";
  }
  if (!parsed.twin.personality.voiceProsodyPreset) {
    parsed.twin.personality.voiceProsodyPreset = "warm_storyteller";
  }
  if (!parsed.twin.personality.voicePitchWarmth) {
    parsed.twin.personality.voicePitchWarmth = "warm";
  }
  if (typeof parsed.twin.personality.voicePace !== "number") {
    parsed.twin.personality.voicePace = 0.95;
  }
  if (typeof parsed.twin.personality.naturalPausesEnabled !== "boolean") {
    parsed.twin.personality.naturalPausesEnabled = true;
  }
  if (mode === "demo" && parsed.twin.faceAssets.length <= 3 && parsed.twin.faceAssets.every((f) => f.id.startsWith("demo_face_"))) {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    parsed.twin.faceAssets = demoCompleteFaceAssets(now);
    if (parsed.twin.voiceSamples.length <= 2 && parsed.twin.voiceSamples.every((v) => v.id.startsWith("demo_voice_"))) {
      parsed.twin.voiceSamples = demoCompleteVoiceSamples(now);
    }
  }
  parsed.twin.readiness = computeReadiness(parsed.twin);
  parsed.capabilities = {
    geminiConfigured: isGeminiConfigured(),
    ffmpegAvailable: await checkFfmpegAvailable()
  };
  const rssDefaults = defaultRssFeeds();
  for (const rf of rssDefaults) {
    if (!parsed.settings.rssFeeds.some((r) => r.id === rf.id)) {
      parsed.settings.rssFeeds.push(rf);
    }
  }
  const defaults = defaultIntegrations(parsed.capabilities.geminiConfigured, parsed.capabilities.ffmpegAvailable);
  const autoConnectFreeIds = /* @__PURE__ */ new Set([
    "free_hindi_neural",
    "free_canvas_animator",
    "ffmpeg_local",
    "gemini_intelligence"
  ]);
  for (const def of defaults) {
    const existing = parsed.integrations.find((i) => i.id === def.id);
    if (!existing) {
      parsed.integrations.unshift(def);
    } else {
      if (def.id === "gemini_omni_veo" || autoConnectFreeIds.has(def.id)) {
        existing.configured = def.configured;
        existing.status = def.status;
        existing.notes = def.notes;
        existing.endpointUrl = def.endpointUrl;
      }
      if (!existing.nodeKind && def.nodeKind) existing.nodeKind = def.nodeKind;
      if (!existing.httpMethod && def.httpMethod) existing.httpMethod = def.httpMethod;
      if (!existing.authType && def.authType) existing.authType = def.authType;
      if (!existing.authHeaderName && def.authHeaderName) existing.authHeaderName = def.authHeaderName;
      if (!existing.customHeadersJson && def.customHeadersJson) existing.customHeadersJson = def.customHeadersJson;
      if (!existing.payloadTemplateJson && def.payloadTemplateJson) existing.payloadTemplateJson = def.payloadTemplateJson;
    }
  }
  const bmDefaults = defaultBenchmarks();
  for (const bm of bmDefaults) {
    const existingBm = parsed.benchmarks.find((b) => b.providerId === bm.providerId);
    if (!existingBm) {
      parsed.benchmarks.unshift(bm);
    } else if (existingBm.providerId === "gemini_lite_tts") {
      existingBm.tier = "local_free";
      existingBm.estimatedCostPerMinUsd = 0;
      existingBm.providerName = bm.providerName;
    }
  }
  syncWorkspaceAssets(parsed);
  return parsed;
}
async function writeWorkspace(mode, state, sessionId) {
  const target = resolveWorkspacePath(mode, sessionId);
  state.mode = mode;
  state.twin.readiness = computeReadiness(state.twin);
  syncWorkspaceAssets(state);
  const encryptedCopy = await encryptWorkspaceSecretsClone(state);
  await serializeWorkspaceWrite(target, () => writeJsonAtomic(target, encryptedCopy));
  return state;
}
async function resetLiveWorkspace(sessionId) {
  const geminiOk = isGeminiConfigured();
  const ffmpegOk = await checkFfmpegAvailable();
  const fresh = createInitialLiveState(geminiOk, ffmpegOk);
  syncWorkspaceAssets(fresh);
  const target = resolveWorkspacePath("live", sessionId);
  await serializeWorkspaceWrite(target, () => writeJsonAtomic(target, fresh));
  return fresh;
}
function appendAuditLog(state, entry) {
  state.auditLogs.unshift({
    id: `aud_${crypto2.randomUUID().slice(0, 8)}`,
    timestamp: (/* @__PURE__ */ new Date()).toISOString(),
    ...entry
  });
  if (state.auditLogs.length > 200) {
    state.auditLogs = state.auditLogs.slice(0, 200);
  }
}

// src/lib/promptLibrary.ts
var VISUAL_PROMPT_LIBRARY = [
  // ── Comedy & Skit ────────────────────────────────────────────────────────────
  {
    id: "comedy_chat_ping",
    name: "Incoming Manager Ping",
    category: "Comedy & Skit",
    productionStyle: "comedy_skit",
    themeMood: "comedy_office",
    motionGraphicPreset: "chat_thread_popup",
    cameraMotion: "punch_zoom",
    shootingAngle: "close_up_intimate",
    visualCardType: "reaction_chat",
    colorAccent: "#E09F5A",
    clipKeywords: ["office worker laptop coffee reaction", "tired desk worker funny", "corporate laptop typing"],
    directorPrompt: "Relatable workplace desk reaction with live animated chat notification card and punch-zoom reaction.",
    sampleCallout: 'BOSS: "QUICK 5-MIN SYNC" \u{1F440}',
    sampleSubBadge: "9:00 AM CALENDAR TRAP"
  },
  {
    id: "comedy_punchline_freeze",
    name: "Punchline Comic Burst",
    category: "Comedy & Skit",
    productionStyle: "comedy_skit",
    themeMood: "comedy_office",
    motionGraphicPreset: "comic_reaction_burst",
    cameraMotion: "punch_zoom",
    shootingAngle: "dutch_dynamic",
    visualCardType: "comic_bubble",
    colorAccent: "#E09F5A",
    clipKeywords: ["shocked funny face reaction", "person stressed deadline clock", "laughing reaction gif"],
    directorPrompt: "Rapid snap punch-zoom with radiating comic burst vector strokes and expressive micro-shake on punchline cues.",
    sampleCallout: "STILL ON SLIDE #1 \u{1F480}",
    sampleSubBadge: "47 MINS LATER"
  },
  {
    id: "comedy_chai_reality",
    name: "Expectation vs. Cold Chai",
    category: "Comedy & Skit",
    productionStyle: "comedy_skit",
    themeMood: "comedy_office",
    motionGraphicPreset: "myth_reality_divider",
    cameraMotion: "split_reveal",
    shootingAngle: "over_shoulder_frame",
    visualCardType: "comparison_split",
    colorAccent: "#E09F5A",
    clipKeywords: ["iced coffee cup desk", "tired worker holding mug", "cafe friends laughing"],
    directorPrompt: "Animated diagonal split comparison contrasting optimistic calendar invites against reality.",
    sampleCallout: "GARAM CHAI BECAME ICED TEA \u2615",
    sampleSubBadge: "REALITY CHECK"
  },
  {
    id: "comedy_group_roast",
    name: "Squad Reaction Closer",
    category: "Comedy & Skit",
    productionStyle: "comedy_skit",
    themeMood: "comedy_office",
    motionGraphicPreset: "comic_reaction_burst",
    cameraMotion: "kinetic_pan",
    shootingAngle: "low_angle_hero",
    visualCardType: "comic_bubble",
    colorAccent: "#E09F5A",
    clipKeywords: ["friends laughing coffee shop", "happy coworkers smiling portrait", "celebration reaction"],
    directorPrompt: "Warm energetic reaction pan paired with high-contrast social share bubble for closing CTAs.",
    sampleCallout: 'TAG YOUR "5-MIN" FRIEND \u{1F602}',
    sampleSubBadge: "SHARE THE PAIN"
  },
  // ── Science & Explainer ──────────────────────────────────────────────────────
  {
    id: "sci_orbital_hud",
    name: "Orbital Microgravity HUD",
    category: "Science & Explainer",
    productionStyle: "visual_explainer",
    themeMood: "cosmic_space",
    motionGraphicPreset: "orbital_physics_sim",
    cameraMotion: "orbit_drift",
    shootingAngle: "wide_establishing",
    visualCardType: "stat_callout",
    colorAccent: "#7CC6C4",
    clipKeywords: ["astronaut floating earth orbit", "international space station earth", "water droplet microgravity"],
    directorPrompt: "Rotating telemetry orbit rings and gravitational vector HUD sweeping over deep-space documentary footage.",
    sampleCallout: "GRAVITY LOCK: OFF (0.00 G)",
    sampleSubBadge: "ORBITAL PHYSICS"
  },
  {
    id: "sci_neural_blueprint",
    name: "Neural Synapse Blueprint",
    category: "Science & Explainer",
    productionStyle: "visual_explainer",
    themeMood: "science_tech",
    motionGraphicPreset: "neural_network_pulse",
    cameraMotion: "kinetic_pan",
    shootingAngle: "macro_broll_insert",
    visualCardType: "stat_callout",
    colorAccent: "#7CC6C4",
    clipKeywords: ["brain neuron connection glow", "scientist laboratory experiment", "futuristic code microchip"],
    directorPrompt: "Blueprint grid with pulsing interconnected node graph illustrating cognitive, tech, or biological mechanisms.",
    sampleCallout: "3X FASTER PATTERN LOCK",
    sampleSubBadge: "INSIDE THE BRAIN"
  },
  {
    id: "sci_myth_buster_split",
    name: "Myth vs. Lab Reality",
    category: "Science & Explainer",
    productionStyle: "visual_explainer",
    themeMood: "mind_psychology",
    motionGraphicPreset: "myth_reality_divider",
    cameraMotion: "split_reveal",
    shootingAngle: "over_shoulder_frame",
    visualCardType: "comparison_split",
    colorAccent: "#7CC6C4",
    clipKeywords: ["airport travelers waiting luggage", "mirror reflection psychology experiment", "optical illusion eye"],
    directorPrompt: "Sharp animated split-screen barrier contrasting popular assumptions against verified experimental outcomes.",
    sampleCallout: "ASSUMPTION vs LAB EVIDENCE",
    sampleSubBadge: "PROVEN STUDY"
  },
  {
    id: "sci_nature_pulse",
    name: "Living Earth Telemetry",
    category: "Science & Explainer",
    productionStyle: "visual_explainer",
    themeMood: "nature_earth",
    motionGraphicPreset: "orbital_physics_sim",
    cameraMotion: "cinema_push",
    shootingAngle: "wide_establishing",
    visualCardType: "stat_callout",
    colorAccent: "#A7BA78",
    clipKeywords: ["ocean wave deep blue sunlight", "aurora borealis night sky", "rainforest canopy mist"],
    directorPrompt: "Slow atmospheric camera push over natural ecosystems overlaid with crisp environmental telemetry indicators.",
    sampleCallout: "INVISIBLE ATMOSPHERIC SHIELD",
    sampleSubBadge: "EARTH DESIGN"
  },
  // ── Finance & Business ───────────────────────────────────────────────────────
  {
    id: "fin_compounding_curve",
    name: "Compounding Growth Curve",
    category: "Finance & Business",
    productionStyle: "visual_explainer",
    themeMood: "finance_business",
    motionGraphicPreset: "compounding_curve_chart",
    cameraMotion: "kinetic_pan",
    shootingAngle: "macro_broll_insert",
    visualCardType: "stat_callout",
    colorAccent: "#C8A96B",
    clipKeywords: ["stock chart growth screen", "entrepreneur laptop cafe working", "financial skyline sunset"],
    directorPrompt: "Animated exponential trajectory line drawing live across dark emerald financial textures with milestone markers.",
    sampleCallout: "TIME BEATS TIMING EVERY TIME",
    sampleSubBadge: "10-YEAR CURVE"
  },
  {
    id: "fin_salary_leak",
    name: "Silent Cashflow Leak Audit",
    category: "Finance & Business",
    productionStyle: "visual_explainer",
    themeMood: "finance_business",
    motionGraphicPreset: "myth_reality_divider",
    cameraMotion: "split_reveal",
    shootingAngle: "over_shoulder_frame",
    visualCardType: "comparison_split",
    colorAccent: "#C8A96B",
    clipKeywords: ["person checking wallet smartphone", "coffee bills calculator desk", "coins jar savings"],
    directorPrompt: "Side-by-side breakdown contrasting impulsive recurring leaks against automated compounding habits.",
    sampleCallout: "TINY HABITS vs LONG-TERM WEALTH",
    sampleSubBadge: "CASHFLOW AUDIT"
  },
  {
    id: "fin_founder_briefing",
    name: "Executive Strategy Card",
    category: "Finance & Business",
    productionStyle: "creator_reel",
    themeMood: "finance_business",
    motionGraphicPreset: "kinetic_waveform_banner",
    cameraMotion: "cinema_push",
    shootingAngle: "low_angle_hero",
    visualCardType: "stat_callout",
    colorAccent: "#C8A96B",
    clipKeywords: ["startup team whiteboard strategy", "founder talking office studio", "modern bridge city horizon"],
    directorPrompt: "Composed editorial push-in with clean gold rule bar for business takeaways and founder rules.",
    sampleCallout: "BUILD SYSTEMS, NOT STRESS",
    sampleSubBadge: "CREATOR PLAYBOOK"
  },
  {
    id: "fin_habit_meter",
    name: "30-Day Habit Meter",
    category: "Finance & Business",
    productionStyle: "visual_explainer",
    themeMood: "mind_psychology",
    motionGraphicPreset: "compounding_curve_chart",
    cameraMotion: "kinetic_pan",
    shootingAngle: "macro_broll_insert",
    visualCardType: "stat_callout",
    colorAccent: "#C99E76",
    clipKeywords: ["journal notebook coffee morning desk", "focused person working laptop", "clock gears mechanism"],
    directorPrompt: "Progressive milestone curve visualizing small daily behavior gains compounding over 30 days.",
    sampleCallout: "1% DAILY GAIN = 37X YEARLY",
    sampleSubBadge: "HABIT MATH"
  },
  // ── Story & Cinema ───────────────────────────────────────────────────────────
  {
    id: "story_archival_plate",
    name: "Archival Horizon Letterbox",
    category: "Story & Cinema",
    productionStyle: "story_cinema",
    themeMood: "history_world",
    motionGraphicPreset: "cinema_spotlight_sweep",
    cameraMotion: "cinema_push",
    shootingAngle: "wide_establishing",
    visualCardType: "kinetic_quote",
    colorAccent: "#CFA668",
    clipKeywords: ["ancient stone ruins golden sunset", "vintage map compass parchment", "historic palace architecture"],
    directorPrompt: "16px cinema letterbox mattes with warm golden spotlight sweep and slow push-in on heritage landscapes.",
    sampleCallout: "BUILT CENTURIES BEFORE US",
    sampleSubBadge: "CHAPTER 01"
  },
  {
    id: "story_moody_quote",
    name: "Atmospheric Quote Ribbon",
    category: "Story & Cinema",
    productionStyle: "story_cinema",
    themeMood: "mind_psychology",
    motionGraphicPreset: "cinema_spotlight_sweep",
    cameraMotion: "orbit_drift",
    shootingAngle: "close_up_intimate",
    visualCardType: "kinetic_quote",
    colorAccent: "#D8B36A",
    clipKeywords: ["person window rain reflection moody", "walking quiet street morning sun", "candlelight library archive"],
    directorPrompt: "Drifting chiaroscuro illumination sweep with understated serif/monospace quote ribbon for dramatic turns.",
    sampleCallout: "ONE DECISION CHANGED EVERYTHING",
    sampleSubBadge: "TURNING POINT"
  },
  {
    id: "story_human_journey",
    name: "Golden Hour Portrait Match",
    category: "Story & Cinema",
    productionStyle: "story_cinema",
    themeMood: "studio_editorial",
    motionGraphicPreset: "cinema_spotlight_sweep",
    cameraMotion: "cinema_push",
    shootingAngle: "low_angle_hero",
    visualCardType: "kinetic_quote",
    colorAccent: "#B69A65",
    clipKeywords: ["smiling person warm sunset light", "traveler mountain overlook sunrise", "artist studio portrait"],
    directorPrompt: "Warm color-harmonized portrait backdrop keeping tonal lighting consistent with the active host.",
    sampleCallout: "STILL RELEVANT TODAY",
    sampleSubBadge: "EPILOGUE"
  },
  {
    id: "story_night_observatory",
    name: "Midnight Wonder Drift",
    category: "Story & Cinema",
    productionStyle: "story_cinema",
    themeMood: "cosmic_space",
    motionGraphicPreset: "orbital_physics_sim",
    cameraMotion: "orbit_drift",
    shootingAngle: "wide_establishing",
    visualCardType: "kinetic_quote",
    colorAccent: "#D8B36A",
    clipKeywords: ["milky way night sky observatory", "stargazing silhouette person", "carina nebula telescope"],
    directorPrompt: "Slow celestial drift combining subtle orbital geometry with contemplative narrative typography.",
    sampleCallout: "LOOK UP FOR 30 SECONDS \u2728",
    sampleSubBadge: "PERSPECTIVE SHIFT"
  },
  // ── Creator Hooks ────────────────────────────────────────────────────────────
  {
    id: "hook_3sec_attention",
    name: "3-Second Curiosity Opener",
    category: "Creator Hooks",
    productionStyle: "creator_reel",
    themeMood: "studio_editorial",
    motionGraphicPreset: "kinetic_waveform_banner",
    cameraMotion: "punch_zoom",
    shootingAngle: "close_up_intimate",
    visualCardType: "reaction_chat",
    colorAccent: "#B69A65",
    clipKeywords: ["creator speaking microphone studio", "curious person looking camera", "smartphone filming desk"],
    directorPrompt: "Crisp first-3-second hook punch zoom with oscillating audio-reactive waveform stripe.",
    sampleCallout: "WAIT TILL YOU HEAR THIS \u{1F440}",
    sampleSubBadge: "01 OPENING HOOK"
  },
  {
    id: "hook_studio_behind_scenes",
    name: "Studio Desk B-Roll Cut",
    category: "Creator Hooks",
    productionStyle: "creator_reel",
    themeMood: "studio_editorial",
    motionGraphicPreset: "neural_network_pulse",
    cameraMotion: "kinetic_pan",
    shootingAngle: "over_shoulder_frame",
    visualCardType: "stat_callout",
    colorAccent: "#B69A65",
    clipKeywords: ["podcast microphone neon warm desk", "video editing monitor timeline", "designer notebook sketching"],
    directorPrompt: "Smooth sideways desk pan layered with subtle studio grid lines and clear bullet-point callout.",
    sampleCallout: "WHY 90% MISS THIS STEP",
    sampleSubBadge: "KEY INSIGHT"
  },
  {
    id: "hook_dm_question",
    name: "Viewer Question DM Card",
    category: "Creator Hooks",
    productionStyle: "creator_reel",
    themeMood: "comedy_office",
    motionGraphicPreset: "chat_thread_popup",
    cameraMotion: "split_reveal",
    shootingAngle: "dutch_dynamic",
    visualCardType: "reaction_chat",
    colorAccent: "#E09F5A",
    clipKeywords: ["person holding phone smiling", "friends talking coffee cafe", "typing smartphone message"],
    directorPrompt: "Pop-in viewer question notification bubble framing conversational answers cleanly.",
    sampleCallout: "YOU ASKED: HOW DOES THIS WORK?",
    sampleSubBadge: "VIEWER Q&A"
  },
  {
    id: "hook_save_share_cta",
    name: "Kinetic Save & Share Closer",
    category: "Creator Hooks",
    productionStyle: "creator_reel",
    themeMood: "studio_editorial",
    motionGraphicPreset: "kinetic_waveform_banner",
    cameraMotion: "cinema_push",
    shootingAngle: "eye_level_studio",
    visualCardType: "kinetic_quote",
    colorAccent: "#B69A65",
    clipKeywords: ["smiling creator portrait warm light", "thumbs up friendly studio", "notebook checklist coffee"],
    directorPrompt: "Clean closing push-in featuring high-contrast bookmark and follow reminder card.",
    sampleCallout: "SAVE THIS FOR PART 2 \u26A1",
    sampleSubBadge: "FOLLOW & SHARE"
  }
];
function getPromptTemplateById(id) {
  if (!id) return void 0;
  return VISUAL_PROMPT_LIBRARY.find((t) => t.id === id);
}
function selectFallbackTemplatesForScript(mood, prodStyle) {
  if (prodStyle === "comedy_skit" || mood === "comedy_office") {
    return [
      getPromptTemplateById("comedy_chat_ping"),
      getPromptTemplateById("comedy_punchline_freeze"),
      getPromptTemplateById("comedy_chai_reality"),
      getPromptTemplateById("comedy_punchline_freeze"),
      getPromptTemplateById("hook_studio_behind_scenes"),
      getPromptTemplateById("comedy_group_roast")
    ];
  }
  if (mood === "cosmic_space" || mood === "science_tech") {
    return [
      getPromptTemplateById("hook_3sec_attention"),
      getPromptTemplateById(mood === "cosmic_space" ? "sci_orbital_hud" : "sci_neural_blueprint"),
      getPromptTemplateById("sci_myth_buster_split"),
      getPromptTemplateById("sci_neural_blueprint"),
      getPromptTemplateById(mood === "cosmic_space" ? "story_night_observatory" : "sci_nature_pulse"),
      getPromptTemplateById("hook_save_share_cta")
    ];
  }
  if (mood === "finance_business") {
    return [
      getPromptTemplateById("fin_salary_leak"),
      getPromptTemplateById("fin_compounding_curve"),
      getPromptTemplateById("fin_habit_meter"),
      getPromptTemplateById("fin_founder_briefing"),
      getPromptTemplateById("fin_compounding_curve"),
      getPromptTemplateById("hook_save_share_cta")
    ];
  }
  if (prodStyle === "story_cinema" || mood === "history_world") {
    return [
      getPromptTemplateById("story_archival_plate"),
      getPromptTemplateById("story_moody_quote"),
      getPromptTemplateById("story_archival_plate"),
      getPromptTemplateById("story_night_observatory"),
      getPromptTemplateById("story_moody_quote"),
      getPromptTemplateById("story_human_journey")
    ];
  }
  return [
    getPromptTemplateById("hook_3sec_attention"),
    getPromptTemplateById("hook_dm_question"),
    getPromptTemplateById("sci_myth_buster_split"),
    getPromptTemplateById("hook_studio_behind_scenes"),
    getPromptTemplateById("fin_habit_meter"),
    getPromptTemplateById("hook_save_share_cta")
  ];
}

// server/visualDirector.ts
import crypto4 from "node:crypto";
import fs6 from "node:fs/promises";
import path6 from "node:path";
import { GoogleGenAI as GoogleGenAI2, ThinkingLevel as ThinkingLevel2, Type as Type2 } from "@google/genai";

// server/networkGuard.ts
import dns2 from "node:dns/promises";
import net2 from "node:net";

// server/footageProviders.ts
import { execFile as execFile3 } from "node:child_process";
import crypto3 from "node:crypto";
import dns from "node:dns/promises";
import fs5 from "node:fs/promises";
import net from "node:net";
import path5 from "node:path";
import { promisify as promisify3 } from "node:util";
var execFileAsync3 = promisify3(execFile3);
var FOOTAGE_CACHE_ROOT = path5.resolve(process.cwd(), "data", "footage-cache");
var QUERY_CACHE_TTL_MS = 24 * 60 * 60 * 1e3;
var MAX_VIDEO_DOWNLOAD_BYTES = 24 * 1024 * 1024;
var MAX_CACHE_CLIPS = 160;
var DNS_CACHE_TTL_MS = 60 * 1e3;
var SAFE_DNS_CACHE = /* @__PURE__ */ new Map();
var ALLOWED_API_HOSTS = /* @__PURE__ */ new Set(["api.pexels.com", "pixabay.com"]);
var ALLOWED_MEDIA_HOST_PATTERNS = [
  /^videos\.pexels\.com$/i,
  /^images\.pexels\.com$/i,
  /^static-videos\.pexels\.com$/i,
  /^[a-z0-9-]+\.pexels\.com$/i,
  /^player\.vimeo\.com$/i,
  /^[a-z0-9-]+\.vimeocdn\.com$/i,
  /^[a-z0-9.-]+\.akamaized\.net$/i,
  /^[a-z0-9.-]+\.cloudfront\.net$/i,
  /^[a-z0-9.-]+\.fastly\.net$/i,
  /^[a-z0-9.-]+\.cloudflarestream\.com$/i,
  /^[a-z0-9.-]+\.llnwd\.net$/i,
  /^cdn\.pixabay\.com$/i,
  /^pixabay\.com$/i
];
function isPrivateOrReservedIp(ipRaw) {
  const ip = ipRaw.replace(/^::ffff:/i, "");
  const version = net.isIP(ip);
  if (!version) return true;
  if (version === 4) {
    const parts = ip.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0) return true;
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  const lower = ip.toLowerCase();
  if (lower === "::" || lower === "::1") return true;
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
  if (/^fe[89ab]/i.test(lower)) return true;
  return false;
}
async function validateExternalFootageUrl(rawUrl, kind, options) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL blocked by SSRF guard: ${rawUrl.slice(0, 80)}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`Only HTTPS footage URLs are permitted (blocked ${parsed.protocol}).`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Embedded URL credentials are not permitted.");
  }
  const host = parsed.hostname.toLowerCase();
  if (net.isIP(host)) {
    throw new Error(`Direct IP footage URLs are blocked: ${host}`);
  }
  if (kind === "api") {
    if (!ALLOWED_API_HOSTS.has(host)) {
      throw new Error(`Disallowed footage API host: ${host}`);
    }
  } else {
    const allowed = ALLOWED_MEDIA_HOST_PATTERNS.some((rx) => rx.test(host));
    if (!allowed) {
      throw new Error(`Disallowed footage media CDN host: ${host}`);
    }
  }
  if (!options?.skipDnsCheck) {
    const cachedAt = SAFE_DNS_CACHE.get(host);
    if (!cachedAt || Date.now() - cachedAt > DNS_CACHE_TTL_MS) {
      const resolved = await dns.lookup(host, { all: true }).catch(() => []);
      if (!resolved.length) {
        throw new Error(`DNS resolution failed for footage host: ${host}`);
      }
      for (const entry of resolved) {
        if (isPrivateOrReservedIp(entry.address)) {
          throw new Error(`Blocked private/loopback address resolved for ${host}`);
        }
      }
      SAFE_DNS_CACHE.set(host, Date.now());
    }
  }
  return parsed;
}
var NonRetryableFootageError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "NonRetryableFootageError";
  }
};
async function readResponseBufferWithTimeout(params) {
  const { resp, controller, totalTimeoutMs, idleTimeoutMs, maxBytes } = params;
  const startedAt = Date.now();
  if (!resp.body || typeof resp.body.getReader !== "function") {
    let timer;
    try {
      const buf = await Promise.race([
        resp.arrayBuffer().then((ab) => Buffer.from(ab)),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error(`Footage download exceeded ${totalTimeoutMs}ms deadline.`));
          }, totalTimeoutMs);
        })
      ]);
      if (buf.length > maxBytes) {
        throw new NonRetryableFootageError(
          `Footage clip exceeded ${Math.round(maxBytes / (1024 * 1024))}MB size cap.`
        );
      }
      return buf;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  while (true) {
    const elapsed = Date.now() - startedAt;
    const remainingTotal = totalTimeoutMs - elapsed;
    if (remainingTotal <= 0) {
      controller.abort();
      await reader.cancel().catch(() => {
      });
      throw new Error(`Footage download exceeded ${totalTimeoutMs}ms deadline.`);
    }
    const stepTimeout = Math.min(idleTimeoutMs, remainingTotal);
    let stepTimer;
    let readRes;
    try {
      readRes = await Promise.race([
        reader.read(),
        new Promise((_, reject) => {
          stepTimer = setTimeout(() => {
            controller.abort();
            reject(new Error(`Footage stream stalled for ${stepTimeout}ms.`));
          }, stepTimeout);
        })
      ]);
    } finally {
      if (stepTimer) clearTimeout(stepTimer);
    }
    if (readRes.done) break;
    if (readRes.value && readRes.value.byteLength > 0) {
      totalBytes += readRes.value.byteLength;
      if (totalBytes > maxBytes) {
        controller.abort();
        await reader.cancel().catch(() => {
        });
        throw new NonRetryableFootageError(
          `Footage clip exceeded ${Math.round(maxBytes / (1024 * 1024))}MB size cap.`
        );
      }
      chunks.push(Buffer.from(readRes.value));
    }
  }
  return Buffer.concat(chunks, totalBytes);
}
async function fetchWithSafeRedirects(params) {
  const fetcher = params.fetchFn || globalThis.fetch;
  const maxRedirects = params.maxRedirects ?? 4;
  let currentUrl = params.url;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    try {
      await validateExternalFootageUrl(currentUrl, params.kind, {
        skipDnsCheck: params.skipDnsCheck
      });
    } catch (err) {
      throw new NonRetryableFootageError(err?.message || "Blocked footage URL");
    }
    const controller = params.externalController || new AbortController();
    const timer = params.externalController ? void 0 : setTimeout(() => controller.abort(), params.timeoutMs ?? 12e3);
    let resp;
    try {
      resp = await fetcher(currentUrl, {
        method: "GET",
        headers: params.headers,
        redirect: "manual",
        signal: controller.signal
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get("location");
      if (!location) {
        throw new NonRetryableFootageError(`Redirect response (${resp.status}) missing location header.`);
      }
      const nextUrl = new URL(location, currentUrl).toString();
      currentUrl = nextUrl;
      continue;
    }
    return resp;
  }
  throw new NonRetryableFootageError("Exceeded maximum safe redirect hops while fetching footage.");
}
async function fetchWithRetry(params) {
  const maxRetries = params.maxRetries ?? 1;
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const resp = await fetchWithSafeRedirects(params);
      if (resp.status === 400 || resp.status === 401 || resp.status === 403 || resp.status === 404) {
        return resp;
      }
      if (resp.status === 429 || resp.status >= 500) {
        if (attempt < maxRetries) {
          const delayMs = 300 * Math.pow(2, attempt);
          await new Promise((r) => setTimeout(r, delayMs));
          continue;
        }
      }
      return resp;
    } catch (err) {
      if (err instanceof NonRetryableFootageError) {
        throw err;
      }
      lastErr = err instanceof Error ? err : new Error(String(err));
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 250 * Math.pow(2, attempt)));
      }
    }
  }
  throw lastErr || new Error("Footage request failed.");
}
function targetOrientationFromAspect(aspectRatio) {
  if (aspectRatio === "9:16") return "portrait";
  if (aspectRatio === "16:9") return "landscape";
  return "square";
}
function classifyDimensions(width, height) {
  if (!width || !height) return "landscape";
  const ratio = width / height;
  if (ratio < 0.88) return "portrait";
  if (ratio > 1.15) return "landscape";
  return "square";
}
function pickBestPexelsVideoFile(files, targetOrientation) {
  const mp4s = files.filter(
    (f) => f.link && (!f.file_type || f.file_type.toLowerCase().includes("mp4")) && (f.width || 0) >= 480 && (f.height || 0) >= 480
  );
  if (!mp4s.length) return null;
  return [...mp4s].sort((a, b) => {
    const scoreFile = (f) => {
      const w = f.width || 0;
      const h = f.height || 0;
      const ori = classifyDimensions(w, h);
      let s = 0;
      if (ori === targetOrientation) s += 45;
      else if (targetOrientation === "square" || ori === "square") s += 15;
      const minSide = Math.min(w, h);
      const maxSide = Math.max(w, h);
      if (minSide >= 640 && maxSide <= 1440) s += 40;
      else if (minSide >= 480 && maxSide <= 1080) s += 34;
      else if (minSide >= 960 && maxSide <= 2048) s += 26;
      else s += 10;
      if ((f.quality || "").toLowerCase() === "hd" && maxSide <= 1440) s += 6;
      return s;
    };
    return scoreFile(b) - scoreFile(a);
  })[0];
}
function computeKeywordRelevance(textBlob, keywords) {
  const normText = textBlob.toLowerCase();
  const tokens = keywords.flatMap((k) => k.toLowerCase().split(/[^a-z0-9\u0900-\u097f]+/i)).filter((w) => w.length >= 3);
  if (!tokens.length) return 0.55;
  const uniqueTokens = Array.from(new Set(tokens));
  let matched = 0;
  for (const t of uniqueTokens) {
    if (normText.includes(t)) matched++;
  }
  const ratio = matched / uniqueTokens.length;
  return Number(Math.min(1, 0.35 + ratio * 0.65).toFixed(3));
}
function computeTechnicalScore(params) {
  const targetOri = targetOrientationFromAspect(params.targetAspectRatio);
  const clipOri = classifyDimensions(params.width, params.height);
  let oriScore = 0.35;
  if (clipOri === targetOri) oriScore = 1;
  else if (clipOri === "square" || targetOri === "square") oriScore = 0.65;
  const minSide = Math.min(params.width || 0, params.height || 0);
  const resScore = minSide >= 1080 ? 1 : minSide >= 720 ? 0.85 : minSide >= 540 ? 0.55 : 0.25;
  const dur = Math.max(1, params.durationSec || 0);
  const target = Math.max(2, params.targetDurationSec || 4);
  const durScore = dur >= target ? 1 : dur >= target * 0.7 ? 0.8 : dur >= 2 ? 0.5 : 0.2;
  return Number((oriScore * 0.45 + resScore * 0.35 + durScore * 0.2).toFixed(3));
}
async function searchPexelsVideos(params) {
  const orientation = targetOrientationFromAspect(params.aspectRatio);
  const perPage = Math.max(3, Math.min(20, params.perPage ?? 8));
  const url = new URL("https://api.pexels.com/v1/videos/search");
  url.searchParams.set("query", params.query.trim());
  url.searchParams.set("orientation", orientation);
  url.searchParams.set("size", "medium");
  url.searchParams.set("per_page", String(perPage));
  const resp = await fetchWithRetry({
    url: url.toString(),
    kind: "api",
    headers: {
      Authorization: params.apiKey.trim(),
      Accept: "application/json"
    },
    timeoutMs: 12e3,
    fetchFn: params.fetchFn,
    skipDnsCheck: params.skipDnsCheck
  });
  if (resp.status === 401 || resp.status === 403) {
    return { candidates: [], error: "Pexels API key was rejected (HTTP 401/403)." };
  }
  if (resp.status === 429) {
    return { candidates: [], error: "Pexels API rate limit reached (HTTP 429)." };
  }
  if (!resp.ok) {
    return { candidates: [], error: `Pexels API error (HTTP ${resp.status}).` };
  }
  const remainingHeader = resp.headers.get("X-Ratelimit-Remaining");
  const rateLimitRemaining = remainingHeader ? Number(remainingHeader) : void 0;
  const json = await resp.json();
  const kw = params.keywords?.length ? params.keywords : [params.query];
  const candidates = [];
  for (const v of json.videos || []) {
    const file = pickBestPexelsVideoFile(v.video_files || [], orientation);
    if (!file?.link) continue;
    const width = file.width || v.width || 1280;
    const height = file.height || v.height || 720;
    const durationSec = Math.max(1, Number(v.duration) || 6);
    const slugTitle = (v.url || "").replace(/https?:\/\/www\.pexels\.com\/video\//i, "").replace(/[-/]+/g, " ").replace(/\d+/g, "").trim();
    const title = slugTitle || `${params.query} documentary clip`;
    const relevanceScore = computeKeywordRelevance(`${title} ${params.query}`, kw);
    const technicalScore = computeTechnicalScore({
      width,
      height,
      durationSec,
      targetAspectRatio: params.aspectRatio,
      targetDurationSec: params.targetDurationSec ?? 4
    });
    const combinedScore = Number((relevanceScore * 0.55 + technicalScore * 0.45).toFixed(3));
    candidates.push({
      id: `pexels_${v.id}`,
      provider: "pexels",
      providerClipId: String(v.id),
      title,
      tags: slugTitle ? slugTitle.split(/\s+/).filter((w) => w.length > 2) : [],
      creatorName: v.user?.name || "Pexels Creator",
      creatorUrl: v.user?.url || "https://www.pexels.com",
      sourcePageUrl: v.url || `https://www.pexels.com/video/${v.id}/`,
      licenseLabel: "Pexels Free Video License",
      downloadUrl: file.link,
      previewUrl: file.link,
      thumbnailUrl: v.image || "",
      width,
      height,
      durationSec,
      fps: Number(file.fps) || 30,
      mimeType: file.file_type || "video/mp4",
      relevanceScore,
      technicalScore,
      combinedScore,
      orientation: classifyDimensions(width, height)
    });
  }
  candidates.sort((a, b) => b.combinedScore - a.combinedScore);
  return { candidates, rateLimitRemaining };
}
function pickBestPixabayVariant(videos, targetOrientation) {
  const ordered = [videos.large, videos.medium, videos.small, videos.tiny].filter(
    (v) => Boolean(v?.url && (v.width || 0) >= 480 && (v.height || 0) >= 480)
  );
  if (!ordered.length) return null;
  return [...ordered].sort((a, b) => {
    const score = (v) => {
      const w = v.width || 0;
      const h = v.height || 0;
      const ori = classifyDimensions(w, h);
      let s = ori === targetOrientation ? 40 : 12;
      const minSide = Math.min(w, h);
      const maxSide = Math.max(w, h);
      if (minSide >= 540 && maxSide <= 1440) s += 38;
      else if (minSide >= 960 && maxSide <= 2048) s += 26;
      else s += 12;
      return s;
    };
    return score(b) - score(a);
  })[0];
}
async function searchPixabayVideos(params) {
  const orientation = targetOrientationFromAspect(params.aspectRatio);
  const perPage = Math.max(3, Math.min(20, params.perPage ?? 8));
  const url = new URL("https://pixabay.com/api/videos/");
  url.searchParams.set("key", params.apiKey.trim());
  url.searchParams.set("q", params.query.trim());
  url.searchParams.set("video_type", "film");
  url.searchParams.set("safesearch", "true");
  url.searchParams.set("order", "popular");
  url.searchParams.set("per_page", String(perPage));
  const resp = await fetchWithRetry({
    url: url.toString(),
    kind: "api",
    headers: { Accept: "application/json" },
    timeoutMs: 12e3,
    fetchFn: params.fetchFn,
    skipDnsCheck: params.skipDnsCheck
  });
  if (resp.status === 400 || resp.status === 401 || resp.status === 403) {
    return { candidates: [], error: "Pixabay API key was rejected or invalid." };
  }
  if (resp.status === 429) {
    return { candidates: [], error: "Pixabay API rate limit reached (HTTP 429)." };
  }
  if (!resp.ok) {
    return { candidates: [], error: `Pixabay API error (HTTP ${resp.status}).` };
  }
  const remainingHeader = resp.headers.get("X-RateLimit-Remaining");
  const rateLimitRemaining = remainingHeader ? Number(remainingHeader) : void 0;
  const json = await resp.json();
  const kw = params.keywords?.length ? params.keywords : [params.query];
  const candidates = [];
  for (const h of json.hits || []) {
    const variant = pickBestPixabayVariant(h.videos || {}, orientation);
    if (!variant?.url) continue;
    const width = variant.width || 1280;
    const height = variant.height || 720;
    const durationSec = Math.max(1, Number(h.duration) || 6);
    const tags = (h.tags || "").split(",").map((t) => t.trim()).filter(Boolean);
    const title = tags.slice(0, 4).join(", ") || `${params.query} clip`;
    const relevanceScore = computeKeywordRelevance(`${h.tags || ""} ${params.query}`, kw);
    const technicalScore = computeTechnicalScore({
      width,
      height,
      durationSec,
      targetAspectRatio: params.aspectRatio,
      targetDurationSec: params.targetDurationSec ?? 4
    });
    const combinedScore = Number((relevanceScore * 0.55 + technicalScore * 0.45).toFixed(3));
    candidates.push({
      id: `pixabay_${h.id}`,
      provider: "pixabay",
      providerClipId: String(h.id),
      title,
      tags,
      creatorName: h.user || "Pixabay Creator",
      creatorUrl: h.user_id ? `https://pixabay.com/users/${h.user || "creator"}-${h.user_id}/` : "https://pixabay.com",
      sourcePageUrl: h.pageURL || `https://pixabay.com/videos/id-${h.id}/`,
      licenseLabel: "Pixabay Content License (Free Commercial Use)",
      downloadUrl: variant.url,
      previewUrl: variant.url,
      thumbnailUrl: h.picture_id ? `https://i.vimeocdn.com/video/${h.picture_id}_640x360.jpg` : "",
      width,
      height,
      durationSec,
      fps: 30,
      mimeType: "video/mp4",
      relevanceScore,
      technicalScore,
      combinedScore,
      orientation: classifyDimensions(width, height)
    });
  }
  candidates.sort((a, b) => b.combinedScore - a.combinedScore);
  return { candidates, rateLimitRemaining };
}
function cachePaths(cacheRoot = FOOTAGE_CACHE_ROOT) {
  return {
    root: path5.resolve(cacheRoot),
    clipsDir: path5.join(path5.resolve(cacheRoot), "clips"),
    indexFile: path5.join(path5.resolve(cacheRoot), "index.json")
  };
}
var CACHE_INDEX_LOCKS = /* @__PURE__ */ new Map();
var INFLIGHT_CLIP_DOWNLOADS = /* @__PURE__ */ new Map();
async function withCacheIndexLock(cacheRoot, fn) {
  const key = path5.resolve(cacheRoot || FOOTAGE_CACHE_ROOT);
  const prev = CACHE_INDEX_LOCKS.get(key) || Promise.resolve();
  let release;
  const barrier = new Promise((res) => {
    release = res;
  });
  const chained = prev.then(() => barrier, () => barrier);
  CACHE_INDEX_LOCKS.set(key, chained);
  await prev.catch(() => {
  });
  try {
    return await fn();
  } finally {
    release();
    if (CACHE_INDEX_LOCKS.get(key) === chained) {
      CACHE_INDEX_LOCKS.delete(key);
    }
  }
}
async function readCacheIndex(cacheRoot = FOOTAGE_CACHE_ROOT) {
  const { indexFile } = cachePaths(cacheRoot);
  try {
    const raw = await fs5.readFile(indexFile, "utf-8");
    const parsed = JSON.parse(raw);
    return {
      queries: parsed.queries || {},
      clips: parsed.clips || {}
    };
  } catch {
    return { queries: {}, clips: {} };
  }
}
async function writeCacheIndex(idx, cacheRoot = FOOTAGE_CACHE_ROOT) {
  const { root, clipsDir, indexFile } = cachePaths(cacheRoot);
  await fs5.mkdir(clipsDir, { recursive: true });
  const tmp = path5.join(root, `index.${process.pid}.${crypto3.randomUUID().slice(0, 8)}.tmp`);
  await fs5.writeFile(tmp, JSON.stringify(idx, null, 2));
  await fs5.rename(tmp, indexFile);
}
function buildQueryCacheKey(provider, query, aspectRatio) {
  return crypto3.createHash("sha256").update(`${provider}:${aspectRatio}:${query.trim().toLowerCase()}`).digest("hex").slice(0, 24);
}
async function validateVideoFileWithFfprobe(filePath) {
  try {
    const stat = await fs5.stat(filePath);
    if (stat.size < 4096) {
      return { valid: false, width: 0, height: 0, durationSec: 0, fps: 0, reason: "File too small to be video" };
    }
    const { stdout } = await execFileAsync3(
      "ffprobe",
      [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height,r_frame_rate,codec_type:format=duration",
        "-of",
        "json",
        filePath
      ],
      { timeout: 1e4 }
    );
    const parsed = JSON.parse(stdout || "{}");
    const stream = parsed.streams?.[0];
    if (!stream || stream.codec_type !== "video" || !stream.width || !stream.height) {
      return { valid: false, width: 0, height: 0, durationSec: 0, fps: 0, reason: "No valid video stream" };
    }
    const dur = Number.parseFloat(parsed.format?.duration || "0");
    if (!Number.isFinite(dur) || dur < 0.8) {
      return { valid: false, width: stream.width, height: stream.height, durationSec: dur || 0, fps: 0, reason: "Duration too short" };
    }
    let fps = 30;
    if (stream.r_frame_rate && stream.r_frame_rate.includes("/")) {
      const [num, den] = stream.r_frame_rate.split("/").map(Number);
      if (den > 0 && Number.isFinite(num / den)) {
        fps = Number((num / den).toFixed(2));
      }
    }
    return {
      valid: true,
      width: stream.width,
      height: stream.height,
      durationSec: Number(dur.toFixed(2)),
      fps
    };
  } catch (err) {
    return {
      valid: false,
      width: 0,
      height: 0,
      durationSec: 0,
      fps: 0,
      reason: err?.message || "ffprobe validation failed"
    };
  }
}
async function downloadAndCacheFootageClip(params) {
  const { clipsDir, root } = cachePaths(params.cacheRoot);
  const safeClipId = params.candidate.id.replace(/[^a-zA-Z0-9_-]/g, "_");
  const inflightKey = `${root}:${safeClipId}`;
  const existingPromise = INFLIGHT_CLIP_DOWNLOADS.get(inflightKey);
  if (existingPromise) {
    return existingPromise;
  }
  const runPromise = (async () => {
    await fs5.mkdir(clipsDir, { recursive: true });
    const fileName = `${safeClipId}.mp4`;
    const targetPath = path5.join(clipsDir, fileName);
    const resolvedTarget = path5.resolve(targetPath);
    if (!resolvedTarget.startsWith(path5.resolve(clipsDir) + path5.sep)) {
      throw new Error("Blocked unsafe footage cache path traversal.");
    }
    try {
      const idxPre = await readCacheIndex(params.cacheRoot);
      const indexed = idxPre.clips[safeClipId];
      if (indexed && indexed.width > 0 && indexed.height > 0 && indexed.durationSec > 0.8) {
        const stat = await fs5.stat(resolvedTarget).catch(() => null);
        if (stat && stat.size >= 4096) {
          await withCacheIndexLock(params.cacheRoot, async () => {
            const idx = await readCacheIndex(params.cacheRoot);
            if (idx.clips[safeClipId]) {
              idx.clips[safeClipId].lastUsedAt = (/* @__PURE__ */ new Date()).toISOString();
              await writeCacheIndex(idx, params.cacheRoot);
            }
          });
          return {
            filePath: resolvedTarget,
            localStreamUrl: `/api/media/footage-cache/${fileName}`,
            width: indexed.width,
            height: indexed.height,
            durationSec: indexed.durationSec,
            fromCache: true
          };
        }
      }
      const probe2 = await validateVideoFileWithFfprobe(resolvedTarget);
      if (probe2.valid) {
        await withCacheIndexLock(params.cacheRoot, async () => {
          const idx = await readCacheIndex(params.cacheRoot);
          if (idx.clips[safeClipId]) {
            idx.clips[safeClipId].lastUsedAt = (/* @__PURE__ */ new Date()).toISOString();
            await writeCacheIndex(idx, params.cacheRoot);
          }
        });
        return {
          filePath: resolvedTarget,
          localStreamUrl: `/api/media/footage-cache/${fileName}`,
          width: probe2.width,
          height: probe2.height,
          durationSec: probe2.durationSec,
          fromCache: true
        };
      }
    } catch {
    }
    const perAttemptTimeoutMs = Math.max(4e3, Math.min(25e3, params.timeoutMs ?? 12e3));
    const maxRetries = 1;
    let buf = null;
    let lastErr = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const attemptController = new AbortController();
      const attemptDeadline = setTimeout(() => attemptController.abort(), perAttemptTimeoutMs);
      try {
        const resp = await fetchWithSafeRedirects({
          url: params.candidate.downloadUrl,
          kind: "media",
          timeoutMs: perAttemptTimeoutMs,
          fetchFn: params.fetchFn,
          skipDnsCheck: params.skipDnsCheck,
          externalController: attemptController
        });
        if (resp.status === 400 || resp.status === 401 || resp.status === 403 || resp.status === 404) {
          throw new NonRetryableFootageError(
            `Failed to download clip ${params.candidate.id} (HTTP ${resp.status}).`
          );
        }
        if (!resp.ok) {
          throw new Error(`Failed to download clip ${params.candidate.id} (HTTP ${resp.status}).`);
        }
        const contentLength = Number(resp.headers.get("content-length") || "0");
        if (contentLength > MAX_VIDEO_DOWNLOAD_BYTES) {
          attemptController.abort();
          throw new NonRetryableFootageError(
            `Footage clip exceeded ${MAX_VIDEO_DOWNLOAD_BYTES / (1024 * 1024)}MB size cap.`
          );
        }
        buf = await readResponseBufferWithTimeout({
          resp,
          controller: attemptController,
          totalTimeoutMs: perAttemptTimeoutMs,
          idleTimeoutMs: Math.min(6e3, perAttemptTimeoutMs),
          maxBytes: MAX_VIDEO_DOWNLOAD_BYTES
        });
        break;
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        if (err instanceof NonRetryableFootageError || attempt >= maxRetries) {
          throw lastErr;
        }
        await new Promise((r) => setTimeout(r, 250));
      } finally {
        clearTimeout(attemptDeadline);
      }
    }
    if (!buf || buf.length > MAX_VIDEO_DOWNLOAD_BYTES || buf.length < 4096) {
      throw lastErr || new Error("Downloaded footage clip failed byte-size integrity checks.");
    }
    const tmpPath = `${resolvedTarget}.${crypto3.randomUUID().slice(0, 8)}.tmp`;
    await fs5.writeFile(tmpPath, buf);
    const probe = await validateVideoFileWithFfprobe(tmpPath);
    if (!probe.valid) {
      await fs5.unlink(tmpPath).catch(() => {
      });
      throw new Error(`Downloaded clip failed ffprobe verification: ${probe.reason}`);
    }
    await fs5.rename(tmpPath, resolvedTarget);
    await withCacheIndexLock(params.cacheRoot, async () => {
      const idx = await readCacheIndex(params.cacheRoot);
      idx.clips[safeClipId] = {
        clipId: safeClipId,
        provider: params.candidate.provider,
        filePath: resolvedTarget,
        fileName,
        creatorName: params.candidate.creatorName,
        sourcePageUrl: params.candidate.sourcePageUrl,
        licenseLabel: params.candidate.licenseLabel,
        width: probe.width,
        height: probe.height,
        durationSec: probe.durationSec,
        sizeBytes: buf.length,
        cachedAt: (/* @__PURE__ */ new Date()).toISOString(),
        lastUsedAt: (/* @__PURE__ */ new Date()).toISOString()
      };
      const entries = Object.values(idx.clips);
      if (entries.length > MAX_CACHE_CLIPS) {
        entries.sort((a, b) => a.lastUsedAt.localeCompare(b.lastUsedAt));
        const toRemove = entries.slice(0, entries.length - MAX_CACHE_CLIPS);
        for (const victim of toRemove) {
          delete idx.clips[victim.clipId];
          await fs5.unlink(victim.filePath).catch(() => {
          });
        }
      }
      await writeCacheIndex(idx, params.cacheRoot);
    });
    return {
      filePath: resolvedTarget,
      localStreamUrl: `/api/media/footage-cache/${fileName}`,
      width: probe.width,
      height: probe.height,
      durationSec: probe.durationSec,
      fromCache: false
    };
  })();
  INFLIGHT_CLIP_DOWNLOADS.set(inflightKey, runPromise);
  try {
    return await runPromise;
  } finally {
    INFLIGHT_CLIP_DOWNLOADS.delete(inflightKey);
  }
}
async function prefetchFootageQueries(params) {
  const uniqueQueries = Array.from(
    new Set(params.queries.map((q) => q.trim()).filter(Boolean))
  ).slice(0, 16);
  if (!uniqueQueries.length) return;
  const provider = params.pexelsApiKey ? "pexels" : params.pixabayApiKey ? "pixabay" : null;
  const apiKey = (params.pexelsApiKey || params.pixabayApiKey || "").trim();
  if (!provider || !apiKey) return;
  const idx = await readCacheIndex(params.cacheRoot);
  const now = Date.now();
  const missing = uniqueQueries.filter((q) => {
    const hit = idx.queries[buildQueryCacheKey(provider, q, params.aspectRatio)];
    return !(hit && hit.expiresAt > now && hit.candidates.length > 0);
  });
  if (!missing.length) return;
  const fetchedEntries = [];
  let cursor = 0;
  const workerCount = Math.min(4, missing.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const i = cursor++;
        if (i >= missing.length) break;
        const q = missing[i];
        try {
          const res = provider === "pexels" ? await searchPexelsVideos({
            query: q,
            keywords: [q],
            aspectRatio: params.aspectRatio,
            targetDurationSec: params.targetDurationSec,
            apiKey,
            fetchFn: params.fetchFn,
            skipDnsCheck: params.skipDnsCheck
          }) : await searchPixabayVideos({
            query: q,
            keywords: [q],
            aspectRatio: params.aspectRatio,
            targetDurationSec: params.targetDurationSec,
            apiKey,
            fetchFn: params.fetchFn,
            skipDnsCheck: params.skipDnsCheck
          });
          if (res.candidates.length > 0) {
            fetchedEntries.push({
              key: buildQueryCacheKey(provider, q, params.aspectRatio),
              candidates: res.candidates
            });
          }
        } catch {
        }
      }
    })
  );
  if (fetchedEntries.length > 0) {
    const ts = (/* @__PURE__ */ new Date()).toISOString();
    await withCacheIndexLock(params.cacheRoot, async () => {
      const latest = await readCacheIndex(params.cacheRoot);
      for (const entry of fetchedEntries) {
        latest.queries[entry.key] = {
          cachedAt: ts,
          expiresAt: Date.now() + QUERY_CACHE_TTL_MS,
          candidates: entry.candidates
        };
      }
      await writeCacheIndex(latest, params.cacheRoot);
    });
  }
}
async function searchFootageWithProviderOrder(params) {
  const warnings = [];
  const usedClipIds = params.usedClipIds || /* @__PURE__ */ new Set();
  const usedCreators = params.usedCreators || /* @__PURE__ */ new Set();
  const idx = await readCacheIndex(params.cacheRoot);
  const now = Date.now();
  const pool = [];
  const runCachedSearch = async (provider, query, apiKey) => {
    const cacheKey = buildQueryCacheKey(provider, query, params.aspectRatio);
    const hit = idx.queries[cacheKey];
    if (hit && hit.expiresAt > now && hit.candidates.length > 0) {
      return { candidates: hit.candidates, error: void 0 };
    }
    const res = provider === "pexels" ? await searchPexelsVideos({
      query,
      keywords: params.queries,
      aspectRatio: params.aspectRatio,
      targetDurationSec: params.targetDurationSec,
      apiKey,
      fetchFn: params.fetchFn,
      skipDnsCheck: params.skipDnsCheck
    }) : await searchPixabayVideos({
      query,
      keywords: params.queries,
      aspectRatio: params.aspectRatio,
      targetDurationSec: params.targetDurationSec,
      apiKey,
      fetchFn: params.fetchFn,
      skipDnsCheck: params.skipDnsCheck
    });
    if (res.candidates.length > 0) {
      const entry = {
        cachedAt: (/* @__PURE__ */ new Date()).toISOString(),
        expiresAt: now + QUERY_CACHE_TTL_MS,
        candidates: res.candidates
      };
      idx.queries[cacheKey] = entry;
      await withCacheIndexLock(params.cacheRoot, async () => {
        const latest = await readCacheIndex(params.cacheRoot);
        latest.queries[cacheKey] = entry;
        await writeCacheIndex(latest, params.cacheRoot);
      });
    }
    return res;
  };
  if (params.pexelsApiKey) {
    for (const q of params.queries.slice(0, 4)) {
      try {
        const res = await runCachedSearch("pexels", q, params.pexelsApiKey);
        if (res.error) warnings.push(res.error);
        pool.push(...res.candidates);
        const bestFresh = pool.filter((c) => c.provider === "pexels" && !usedClipIds.has(c.id)).sort((a, b) => b.combinedScore - a.combinedScore)[0];
        if (bestFresh && bestFresh.combinedScore >= 0.72) break;
      } catch (err) {
        warnings.push(`Pexels lookup issue: ${err?.message || "request failed"}`);
      }
    }
  } else {
    warnings.push("Pexels API key is not configured.");
  }
  const bestPexelsUnused = pool.filter((c) => c.provider === "pexels" && !usedClipIds.has(c.id)).sort((a, b) => b.combinedScore - a.combinedScore)[0];
  const needsPixabay = Boolean(params.pixabayApiKey) && (!bestPexelsUnused || bestPexelsUnused.combinedScore < 0.68 || pool.filter((c) => !usedClipIds.has(c.id)).length < 2);
  if (needsPixabay && params.pixabayApiKey) {
    for (const q of params.queries.slice(0, 4)) {
      try {
        const res = await runCachedSearch("pixabay", q, params.pixabayApiKey);
        if (res.error) warnings.push(res.error);
        pool.push(...res.candidates);
        if (res.candidates.some((c) => !usedClipIds.has(c.id) && c.combinedScore >= 0.7)) break;
      } catch (err) {
        warnings.push(`Pixabay lookup issue: ${err?.message || "request failed"}`);
      }
    }
  } else if (!params.pixabayApiKey && !bestPexelsUnused) {
    warnings.push("Pixabay API key is not configured.");
  }
  const dedupedMap = /* @__PURE__ */ new Map();
  for (const c of pool) {
    if (!dedupedMap.has(c.id)) {
      const creatorPenalty = usedCreators.has(c.creatorName.toLowerCase()) ? 0.06 : 0;
      const repeatPenalty = usedClipIds.has(c.id) ? 0.45 : 0;
      const adjustedScore = Number(Math.max(0, c.combinedScore - creatorPenalty - repeatPenalty).toFixed(3));
      dedupedMap.set(c.id, { ...c, combinedScore: adjustedScore });
    }
  }
  const ranked = Array.from(dedupedMap.values()).sort((a, b) => b.combinedScore - a.combinedScore);
  const selected = ranked.find((c) => !usedClipIds.has(c.id)) || null;
  if (selected) {
    usedClipIds.add(selected.id);
    if (selected.creatorName) usedCreators.add(selected.creatorName.toLowerCase());
  }
  const alternatives = ranked.filter((c) => c.id !== selected?.id).slice(0, 4);
  return { selected, alternatives, warnings: Array.from(new Set(warnings)) };
}
async function testFootageProviderApiKey(params) {
  if (!params.apiKey?.trim()) {
    return { ok: false, message: `No ${params.provider} API key provided.`, sampleCount: 0 };
  }
  try {
    if (params.provider === "pexels") {
      const res2 = await searchPexelsVideos({
        query: "city skyline",
        aspectRatio: "16:9",
        perPage: 3,
        apiKey: params.apiKey,
        fetchFn: params.fetchFn,
        skipDnsCheck: params.skipDnsCheck
      });
      if (res2.error) return { ok: false, message: res2.error, sampleCount: 0 };
      return {
        ok: res2.candidates.length > 0,
        message: res2.candidates.length > 0 ? `Pexels connected (${res2.candidates.length} HD clips sampled${res2.rateLimitRemaining !== void 0 ? `, ${res2.rateLimitRemaining} quota remaining` : ""}).` : "Pexels reachable, returned 0 clips for test query.",
        sampleCount: res2.candidates.length
      };
    }
    const res = await searchPixabayVideos({
      query: "nature mountain",
      aspectRatio: "16:9",
      perPage: 3,
      apiKey: params.apiKey,
      fetchFn: params.fetchFn,
      skipDnsCheck: params.skipDnsCheck
    });
    if (res.error) return { ok: false, message: res.error, sampleCount: 0 };
    return {
      ok: res.candidates.length > 0,
      message: res.candidates.length > 0 ? `Pixabay connected (${res.candidates.length} HD clips sampled${res.rateLimitRemaining !== void 0 ? `, ${res.rateLimitRemaining} quota remaining` : ""}).` : "Pixabay reachable, returned 0 clips for test query.",
      sampleCount: res.candidates.length
    };
  } catch (err) {
    return { ok: false, message: err?.message || "Connection test failed.", sampleCount: 0 };
  }
}
async function listCachedFootageMetadata(cacheRoot = FOOTAGE_CACHE_ROOT) {
  const idx = await readCacheIndex(cacheRoot);
  return Object.values(idx.clips).sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
}
async function deleteCachedFootageClip(clipId, cacheRoot = FOOTAGE_CACHE_ROOT) {
  return withCacheIndexLock(cacheRoot, async () => {
    const idx = await readCacheIndex(cacheRoot);
    const existing = idx.clips[clipId];
    if (!existing) return false;
    delete idx.clips[clipId];
    await fs5.unlink(existing.filePath).catch(() => {
    });
    await writeCacheIndex(idx, cacheRoot);
    return true;
  });
}

// server/networkGuard.ts
var BLOCKED_HOSTNAMES = /* @__PURE__ */ new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
  "instance-data"
]);
function stripBracketsAndZone(hostname) {
  const withoutBrackets = hostname.replace(/^\[/, "").replace(/\]$/, "");
  const zoneIdx = withoutBrackets.indexOf("%");
  return zoneIdx >= 0 ? withoutBrackets.slice(0, zoneIdx) : withoutBrackets;
}
function isBlockedHostname(host) {
  const lower = host.toLowerCase();
  if (!lower) return true;
  if (BLOCKED_HOSTNAMES.has(lower)) return true;
  if (lower.endsWith(".localhost") || lower.endsWith(".local") || lower.endsWith(".internal") || lower.endsWith(".arpa")) {
    return true;
  }
  return false;
}
async function validateSafeOutboundUrl(rawUrl, options) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) {
    throw new Error("External URL is required.");
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid external URL blocked: ${trimmed.slice(0, 80)}`);
  }
  const allowedProtocols = options?.requireHttps ? ["https:"] : ["https:", "http:"];
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new Error(
      `Unsupported URL scheme (${parsed.protocol}). Only ${allowedProtocols.join(" / ")} external URLs are permitted.`
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error("Embedded URL credentials are not permitted.");
  }
  const rawHost = stripBracketsAndZone(parsed.hostname.toLowerCase());
  if (isBlockedHostname(rawHost)) {
    throw new Error(`Blocked internal or local hostname: ${rawHost}`);
  }
  if (net2.isIP(rawHost)) {
    if (isPrivateOrReservedIp(rawHost)) {
      throw new Error(`Blocked private, loopback, or cloud-metadata IP address: ${rawHost}`);
    }
    return parsed;
  }
  if (!options?.skipDnsCheck) {
    const lookupFn = options?.dnsLookupFn || ((host) => dns2.lookup(host, { all: true }));
    const resolved = await lookupFn(rawHost).catch(() => []);
    if (!resolved.length) {
      throw new Error(`Could not safely resolve external host: ${rawHost}`);
    }
    for (const entry of resolved) {
      if (isPrivateOrReservedIp(entry.address)) {
        throw new Error(
          `Blocked private, loopback, or cloud-metadata destination resolved for ${rawHost}`
        );
      }
    }
  }
  return parsed;
}
function stripSensitiveHeadersForCrossOriginRedirect(headersInit) {
  if (!headersInit) return void 0;
  const h = new Headers(headersInit);
  for (const key of ["authorization", "xi-api-key", "x-api-key", "cookie", "x-owner-unlock-token"]) {
    h.delete(key);
  }
  const out = {};
  h.forEach((val, key) => {
    out[key] = val;
  });
  return out;
}
async function safeOutboundFetch(rawUrl, init = {}, options) {
  const fetcher = options?.fetchFn || globalThis.fetch;
  const maxRedirects = options?.maxRedirects ?? 3;
  const initialParsed = await validateSafeOutboundUrl(rawUrl, {
    requireHttps: options?.requireHttps,
    skipDnsCheck: options?.skipDnsCheck,
    dnsLookupFn: options?.dnsLookupFn
  });
  let currentUrl = initialParsed.toString();
  let currentInit = { ...init };
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const hopParsed = await validateSafeOutboundUrl(currentUrl, {
      requireHttps: options?.requireHttps,
      skipDnsCheck: options?.skipDnsCheck,
      dnsLookupFn: options?.dnsLookupFn
    });
    const resp = await fetcher(hopParsed.toString(), {
      ...currentInit,
      redirect: "manual",
      signal: currentInit.signal || AbortSignal.timeout(options?.timeoutMs ?? 15e3)
    });
    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get("location");
      if (!location) {
        throw new Error(`Redirect response (${resp.status}) missing Location header.`);
      }
      const nextUrl = new URL(location, hopParsed).toString();
      const nextOrigin = new URL(nextUrl).origin;
      if (nextOrigin !== hopParsed.origin) {
        currentInit = {
          ...currentInit,
          headers: stripSensitiveHeadersForCrossOriginRedirect(currentInit.headers)
        };
      }
      if (resp.status === 301 || resp.status === 302 || resp.status === 303) {
        currentInit.method = "GET";
        delete currentInit.body;
      }
      currentUrl = nextUrl;
      continue;
    }
    return resp;
  }
  throw new Error("Blocked request after exceeding maximum safe redirect hops.");
}

// server/visualDirector.ts
var SCENE_CACHE_DIR = path6.resolve(process.cwd(), "data", "scene-cache");
var PUBLIC_CAST_DIR = path6.resolve(process.cwd(), "public", "cast");
var MOOD_PALETTES = {
  cosmic_space: { bgHex: "#0F1528", accentHex: "#D8B36A" },
  science_tech: { bgHex: "#132128", accentHex: "#7CC6C4" },
  comedy_office: { bgHex: "#2A1D15", accentHex: "#E09F5A" },
  finance_business: { bgHex: "#13201A", accentHex: "#C8A96B" },
  history_world: { bgHex: "#251D17", accentHex: "#CFA668" },
  mind_psychology: { bgHex: "#1E1726", accentHex: "#C99E76" },
  nature_earth: { bgHex: "#16231B", accentHex: "#A7BA78" },
  studio_editorial: { bgHex: "#1A1917", accentHex: "#B69A65" }
};
var CUT_RANGES = [
  [0, 0.17],
  [0.17, 0.34],
  [0.34, 0.52],
  [0.52, 0.68],
  [0.68, 0.84],
  [0.84, 1]
];
var FEMALE_VOICE_HINTS = [
  "ava",
  "emma",
  "swara",
  "neerja",
  "kore",
  "aoede",
  "leda",
  "zephyr"
];
function getGeminiClient(overrideApiKey) {
  const cleaned = typeof overrideApiKey === "string" ? overrideApiKey.trim() : "";
  const key = cleaned || process.env.GEMINI_API_KEY;
  if (!key || !key.trim() || /^MY_/i.test(key.trim())) return null;
  return new GoogleGenAI2({
    apiKey: key.trim(),
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build"
      }
    }
  });
}
function withTimeout(promise, ms, label = "Timeout") {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label)), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}
var RECENT_PLANS_CACHE = /* @__PURE__ */ new Map();
function splitScriptInto6Cues(title, scriptText) {
  const full = (scriptText || title || "Creative story insight").replace(/\s+/g, " ").trim();
  const words = full.split(" ").filter(Boolean);
  if (words.length < 6) {
    return Array.from({ length: 6 }, () => full);
  }
  const perBeat = Math.ceil(words.length / 6);
  return Array.from({ length: 6 }, (_, i) => {
    const slice = words.slice(i * perBeat, (i + 1) * perBeat);
    return slice.length > 0 ? slice.join(" ") : words.slice(-perBeat).join(" ");
  });
}
function resolveProductionStyle(params) {
  if (params.productionStyle === "comedy_skit" || params.productionStyle === "visual_explainer" || params.productionStyle === "story_cinema" || params.productionStyle === "creator_reel") {
    return params.productionStyle;
  }
  const text = `${params.title || ""} ${params.scriptText || ""}`.toLowerCase();
  const hasComedySignals = params.genre === "Comedy" || params.writingStyle === "Observational Comedy" || params.writingStyle === "Relatable Skit / Dialogue" || /\b(comedy|funny|laugh|skit|meme|joke|roast|boss|manager|sync|meeting|monday|coffee|traffic|relatable|friend|prank)\b|हंसी|कॉमेडी|बॉस|ऑफिस|मज़ाक|कहानी नहीं|दोस्त/.test(
    text
  );
  if (params.format === "Original Reaction" || params.backgroundStyle === "Warm Comedy Stage" || hasComedySignals) {
    return "comedy_skit";
  }
  const hasExplainerSignals = params.genre === "Science" || params.genre === "Knowledge" || params.genre === "Myth Busting" || params.genre === "Psychology" || params.genre === "Tech & AI" || params.genre === "Business & Finance" || params.writingStyle === "Mind-Blowing Science" || params.writingStyle === "Deep Knowledge Explainer" || params.writingStyle === "Rapid Myth-Buster" || /\b(space|science|physics|brain|neuron|quantum|psychology|trick|myth|reality|secret|finance|money|invest|study|research|how|why)\b|विज्ञान|दिमाग|पैसा|कैसे|रिसर्च|सच/.test(
    text
  );
  if (params.format === "Educational" || params.backgroundStyle === "Cosmic & Science Lab" || hasExplainerSignals) {
    return "visual_explainer";
  }
  if (params.format === "Storytelling" || params.genre === "Storytelling" || params.genre === "History & Facts" || params.writingStyle === "Cinematic Storytelling" || /\b(history|ancient|empire|story|journey|night|memory)\b|इतिहास|कहानी|सफर/.test(text)) {
    return "story_cinema";
  }
  return "creator_reel";
}
function inferMoodFromText(text, backgroundStyle, genre) {
  if (backgroundStyle === "Cosmic & Science Lab") return "cosmic_space";
  if (backgroundStyle === "Warm Comedy Stage") return "comedy_office";
  if (genre === "Comedy") return "comedy_office";
  if (genre === "Business & Finance") return "finance_business";
  if (genre === "History & Facts") return "history_world";
  if (genre === "Psychology") return "mind_psychology";
  if (genre === "Science" || genre === "Tech & AI") return "science_tech";
  const t = text.toLowerCase();
  if (/\b(space|cosmos|planet|star|astronaut|galaxy|moon|gravity|nasa)\b|अंतरिक्ष|तारे|चांद|गुरुत्वाकर्षण/.test(t)) {
    return "cosmic_space";
  }
  if (/\b(science|lab|brain|neuron|atom|quantum|physics|chemistry|biology|dna|robot|ai|tech|algorithm)\b|विज्ञान|दिमाग|तकनीक/.test(t)) {
    return "science_tech";
  }
  if (/\b(comedy|funny|laugh|skit|meme|joke|office|manager|boss|sync|meeting|monday|coffee|traffic|relatable)\b|हंसी|कॉमेडी|बॉस|ऑफिस|मज़ाक/.test(t)) {
    return "comedy_office";
  }
  if (/\b(money|finance|stock|market|wealth|invest|startup|business|economy|rupee)\b|पैसा|निवेश|बिज़नेस/.test(t)) {
    return "finance_business";
  }
  if (/\b(psychology|mind|habit|mirror|airport|wait|focus|sleep|dream|emotion)\b|मनोविज्ञान|दिमाग|आदत|नींद/.test(t)) {
    return "mind_psychology";
  }
  if (/\b(history|ancient|empire|war|city|monument|india|heritage)\b|इतिहास|प्राचीन|शहर/.test(t)) {
    return "history_world";
  }
  if (/\b(earth|ocean|forest|nature|climate|mountain|water|animal)\b|प्रकृति|समुद्र|पृथ्वी/.test(t)) {
    return "nature_earth";
  }
  return "studio_editorial";
}
async function encodeImageFileForGemini(diskPath) {
  if (!diskPath) return null;
  try {
    const st = await fs6.stat(diskPath);
    if (!st.isFile() || st.size === 0 || st.size > 4e6) return null;
    const ext = path6.extname(diskPath).toLowerCase();
    const mimeType = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
    const buf = await fs6.readFile(diskPath);
    return { mimeType, data: buf.toString("base64") };
  } catch {
    return null;
  }
}
async function analyzeScriptAndSelectPromptLibraryViaGeminiVision(params) {
  const ai = getGeminiClient(params.geminiApiKey);
  if (!ai) return null;
  try {
    const libraryIndexText = VISUAL_PROMPT_LIBRARY.map(
      (t) => `- id="${t.id}" | name="${t.name}" | category="${t.category}" | motion="${t.motionGraphicPreset}" | camera="${t.cameraMotion}" | angle="${t.shootingAngle}" | style="${t.productionStyle}" | desc="${t.directorPrompt}"`
    ).join("\n");
    const overrideNotes = Object.entries(params.beatTemplateOverrides || {}).filter(([, tplId]) => Boolean(getPromptTemplateById(tplId))).map(([idx, tplId]) => `Beat ${Number(idx) + 1} MUST use promptTemplateId="${tplId}"`).join("; ");
    const promptText = `You are a Multimodal Film & Motion-Graphic Vision Director.
Inspect BOTH the attached presenter portrait (if present) AND the full script context/metadata below, then select the best matching visual asset template from our Structured Prompt-Library for each of the 6 chronological beats.

SCRIPT METADATA:
- Title: "${params.title}"
- Language: "${params.language || "Hinglish"}"
- Genre: "${params.genre || "Auto"}"
- Writing Style: "${params.writingStyle || "Auto"}"
- Video Format: "${params.format || "Talking-Head"}"
- Intended Emotion: "${params.emotion || "Conversational"}"
- Production Style: "${params.prodStyle}"
- Background Engine: "${params.backgroundStyle || "Auto-Match Script Theme"}"
- Active Presenter: "${params.presenterLabel}"
${overrideNotes ? `- Creator Manual Overrides (Respect Strictly): ${overrideNotes}
` : ""}
STRUCTURED PROMPT-LIBRARY CATALOG (Pick exact "id" values from here):
${libraryIndexText}

For each of the 6 spoken beats below, output:
1. promptTemplateId: Exact "id" from the Prompt-Library matching the beat's action, tone, and the presenter portrait's lighting/vibe.
2. headline: Crisp 2-4 word scene title (English or punchy Hinglish).
3. searchQuery: 3-4 concrete English nouns describing a moving clip or relatable human action matching the selected prompt template (avoid plain empty buildings).
4. calloutText: Bold 2-6 word motion-graphic pop-up text illustrating that exact spoken line.
5. subBadge: Tiny 2-3 word label above the callout card.
6. isPunchline: boolean true if that beat is a comedic punchline, reveal, or emotional turn.
7. visionRationale: Short 6-12 word note explaining why this prompt-library asset fits the script metadata and presenter appearance.

SPOKEN BEATS:
${params.cues.map((c, i) => `Beat ${i + 1}: "${c}"`).join("\n")}`;
    const parts = [];
    const portraitPart = await encodeImageFileForGemini(params.presenterImagePath);
    if (portraitPart) {
      parts.push({ inlineData: portraitPart });
    }
    parts.push({ text: promptText });
    const resp = await withTimeout(
      ai.models.generateContent({
        model: "gemini-4-hydrogen",
        contents: { parts },
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel2.LOW },
          responseMimeType: "application/json",
          responseSchema: {
            type: Type2.ARRAY,
            items: {
              type: Type2.OBJECT,
              properties: {
                promptTemplateId: { type: Type2.STRING },
                headline: { type: Type2.STRING },
                searchQuery: { type: Type2.STRING },
                calloutText: { type: Type2.STRING },
                subBadge: { type: Type2.STRING },
                isPunchline: { type: Type2.BOOLEAN },
                visionRationale: { type: Type2.STRING }
              },
              required: [
                "promptTemplateId",
                "headline",
                "searchQuery",
                "calloutText",
                "subBadge",
                "isPunchline",
                "visionRationale"
              ]
            }
          }
        }
      }),
      9500,
      "Gemini Vision Stage 1 timeout"
    );
    const parsed = JSON.parse((resp.text ?? "[]").trim());
    if (Array.isArray(parsed) && parsed.length >= 6) {
      return parsed.slice(0, 6).map((item, idx) => {
        const overrideId = params.beatTemplateOverrides?.[idx];
        const validTpl = getPromptTemplateById(overrideId) || getPromptTemplateById(item.promptTemplateId) || VISUAL_PROMPT_LIBRARY[idx % VISUAL_PROMPT_LIBRARY.length];
        return {
          promptTemplateId: validTpl.id,
          headline: String(item.headline || validTpl.name).slice(0, 42),
          searchQuery: String(item.searchQuery || validTpl.clipKeywords[0]).slice(0, 80),
          calloutText: String(item.calloutText || validTpl.sampleCallout).slice(0, 46),
          subBadge: String(item.subBadge || validTpl.sampleSubBadge).slice(0, 26),
          isPunchline: Boolean(item.isPunchline),
          visionRationale: String(
            item.visionRationale || `Matched ${validTpl.name} to ${params.prodStyle} & presenter tone`
          ).slice(0, 96)
        };
      });
    }
  } catch {
  }
  return null;
}
async function fetchOpenverseCandidates(query) {
  const out = [];
  try {
    const ovUrl = `https://api.openverse.org/v1/images/?q=${encodeURIComponent(
      query
    )}&page_size=6&mature=false`;
    const r = await fetch(ovUrl, {
      headers: { "User-Agent": "TwinForgeStudio/1.0 (visual-director)" },
      signal: AbortSignal.timeout(3e3)
    });
    if (r.ok) {
      const data = await r.json();
      const items = Array.isArray(data?.results) ? data.results : [];
      for (const item of items) {
        if (item.width && item.width < 420 || item.height && item.height < 280) continue;
        if (typeof item.url === "string" && /\.gif(\?|$)/i.test(item.url)) {
          out.push({ url: item.url, isAnimatedGif: true });
        } else if (typeof item.url === "string" && /\.(jpe?g|png)(\?|$)/i.test(item.url)) {
          out.push({ url: item.url, isAnimatedGif: false });
        } else if (typeof item.thumbnail === "string" && item.thumbnail.startsWith("http")) {
          out.push({ url: item.thumbnail, isAnimatedGif: false });
        }
      }
    }
  } catch {
  }
  return out;
}
async function fetchWikimediaCommonsCandidates(query) {
  const out = [];
  try {
    const commonsUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(
      `${query} filetype:bitmap`
    )}&gsrlimit=6&prop=imageinfo&iiprop=url|mime|size&iiurlwidth=1000&format=json`;
    const r = await fetch(commonsUrl, {
      headers: { "User-Agent": "TwinForgeStudio/1.0 (visual-director)" },
      signal: AbortSignal.timeout(3e3)
    });
    if (r.ok) {
      const data = await r.json();
      const pages = Object.values(data?.query?.pages || {});
      for (const p of pages) {
        const info = p?.imageinfo?.[0];
        if (!info) continue;
        if (info.mime === "image/gif" && info.url && (info.size || 0) < 45e5) {
          out.push({ url: info.url, isAnimatedGif: true });
        } else if ((info.mime === "image/jpeg" || info.mime === "image/png") && (info.width || 0) >= 480) {
          const src = info.thumburl || info.url;
          if (src) out.push({ url: src, isAnimatedGif: false });
        }
      }
    }
  } catch {
  }
  return out;
}
async function fetchWikipediaCandidates(query) {
  const out = [];
  try {
    const wikiUrl = `https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(
      query
    )}&gsrlimit=4&prop=pageimages&piprop=thumbnail|original&pithumbsize=1000&format=json&origin=*`;
    const r = await fetch(wikiUrl, {
      headers: { "User-Agent": "TwinForgeStudio/1.0 (visual-director)" },
      signal: AbortSignal.timeout(3e3)
    });
    if (r.ok) {
      const data = await r.json();
      const pages = Object.values(data?.query?.pages || {});
      for (const p of pages) {
        const src = p?.thumbnail?.source || p?.original?.source;
        if (src && /\.(jpe?g|png|gif)(\?|$)/i.test(src)) {
          out.push({ url: src, isAnimatedGif: /\.gif(\?|$)/i.test(src) });
        }
      }
    }
  } catch {
  }
  return out;
}
async function fetchTopicMediaCandidates(query, mood) {
  const preferLifestyleFirst = mood === "comedy_office" || mood === "mind_psychology" || mood === "finance_business" || mood === "studio_editorial";
  const [openverse, commons, wiki] = await Promise.all([
    fetchOpenverseCandidates(query),
    fetchWikimediaCommonsCandidates(query),
    fetchWikipediaCandidates(query)
  ]);
  const results = preferLifestyleFirst ? [...openverse, ...commons, ...wiki] : [...commons, ...wiki, ...openverse];
  const seen = /* @__PURE__ */ new Set();
  return results.filter((c) => {
    if (seen.has(c.url)) return false;
    seen.add(c.url);
    return true;
  });
}
async function downloadCandidateBuffer(cand) {
  try {
    const resp = await safeOutboundFetch(
      cand.url,
      {
        headers: { "User-Agent": "TwinForgeStudio/1.0" }
      },
      { timeoutMs: 3500, maxRedirects: 2 }
    );
    if (!resp.ok) return null;
    const ct = (resp.headers.get("content-type") || "").toLowerCase();
    const isGif = ct.includes("image/gif") || cand.isAnimatedGif;
    const isPng = ct.includes("image/png");
    const isJpeg = ct.includes("image/jpeg") || ct.includes("image/jpg");
    if (!isGif && !isPng && !isJpeg) return null;
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length < 8e3 || buf.length > 5e6) return null;
    return {
      url: cand.url,
      ext: isGif ? ".gif" : isPng ? ".png" : ".jpg",
      mimeType: isGif ? "image/gif" : isPng ? "image/png" : "image/jpeg",
      buf,
      isAnimatedGif: isGif
    };
  } catch {
    return null;
  }
}
async function persistDownloadedMedia(item, cacheKey, mood) {
  await fs6.mkdir(SCENE_CACHE_DIR, { recursive: true });
  const hash = crypto4.createHash("sha1").update(cacheKey).digest("hex").slice(0, 14);
  const filename = `scene_${mood}_${hash}${item.ext}`;
  const destPath = path6.join(SCENE_CACHE_DIR, filename);
  await fs6.writeFile(destPath, item.buf);
  return {
    localPath: destPath,
    publicUrl: `/api/media/scenes/${filename}`,
    mediaKind: item.isAnimatedGif ? "animated_clip" : "curated_frame"
  };
}
async function selectBestCandidateViaGeminiVision(params) {
  if (params.candidates.length === 0) {
    throw new Error("No candidate media provided.");
  }
  if (params.candidates.length === 1) {
    return { chosen: params.candidates[0] };
  }
  const ai = getGeminiClient(params.geminiApiKey);
  if (!ai) {
    const gifFirst = params.candidates.find((c) => c.isAnimatedGif) || params.candidates[0];
    return { chosen: gifFirst };
  }
  try {
    const parts = [];
    const portraitPart = await encodeImageFileForGemini(params.presenterImagePath);
    if (portraitPart) {
      parts.push({ text: "Reference Presenter Portrait (match lighting, warmth, and editorial clarity):" });
      parts.push({ inlineData: portraitPart });
    }
    params.candidates.forEach((cand, idx2) => {
      if (cand.isAnimatedGif || cand.mimeType === "image/gif") {
        const clipName = decodeURIComponent(cand.url.split("/").pop()?.split("?")[0] || "animated_clip.gif");
        parts.push({ text: `Candidate ${idx2} (Animated GIF Motion Clip): "${clipName}"` });
      } else {
        parts.push({ text: `Candidate ${idx2} (Visual Frame):` });
        parts.push({
          inlineData: {
            mimeType: cand.mimeType,
            data: cand.buf.toString("base64")
          }
        });
      }
    });
    parts.push({
      text: `You are inspecting ${params.candidates.length} candidate visual assets for this video beat.
Spoken Script Cue: "${params.spokenCue}"
Selected Prompt-Library Template: "${params.template.name}" (${params.template.directorPrompt})

Pick the single best candidate index (0 to ${params.candidates.length - 1}) that:
1. Best illustrates the spoken cue and template mood with clear, expressive framing.
2. Avoids heavy watermarks, tiny pixelated scans, or dull text screenshots.
3. Harmonizes well visually with the Reference Presenter Portrait (if provided).

Return JSON { "bestIndex": integer, "visionNote": "short 5-10 word visual reason" }.`
    });
    const resp = await withTimeout(
      ai.models.generateContent({
        model: "gemini-4-hydrogen",
        contents: { parts },
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel2.LOW },
          responseMimeType: "application/json",
          responseSchema: {
            type: Type2.OBJECT,
            properties: {
              bestIndex: { type: Type2.INTEGER },
              visionNote: { type: Type2.STRING }
            },
            required: ["bestIndex", "visionNote"]
          }
        }
      }),
      6500,
      "Gemini Vision Stage 2 timeout"
    );
    const parsed = JSON.parse((resp.text ?? "{}").trim());
    const idx = Number(parsed.bestIndex);
    if (Number.isInteger(idx) && idx >= 0 && idx < params.candidates.length) {
      return {
        chosen: params.candidates[idx],
        visionNote: parsed.visionNote ? String(parsed.visionNote).slice(0, 96) : void 0
      };
    }
  } catch {
  }
  return {
    chosen: params.candidates.find((c) => c.isAnimatedGif) || params.candidates[0]
  };
}
async function resolvePresenterSelection(params) {
  const requestedMode = params.presenterMode || "auto_match";
  if (requestedMode === "faceless_broll") {
    return {
      presenterModeResolved: "faceless_broll",
      presenterLabel: "Visual Documentary Only (Dynamic Motion Scenes, No Face)",
      presenterImageUrls: [],
      presenterDiskPaths: []
    };
  }
  const castFiles = {
    cast_ananya: {
      url: "/cast/ananya_warm.jpg",
      disk: path6.join(PUBLIC_CAST_DIR, "ananya_warm.jpg"),
      label: "Ananya \xB7 Warm Hindi Storyteller"
    },
    cast_meera: {
      url: "/cast/meera_science.jpg",
      disk: path6.join(PUBLIC_CAST_DIR, "meera_science.jpg"),
      label: "Meera \xB7 Science & Tech Educator"
    },
    cast_kabir: {
      url: "/cast/kabir_storyteller.jpg",
      disk: path6.join(PUBLIC_CAST_DIR, "kabir_storyteller.jpg"),
      label: "Kabir \xB7 Comedy & Story Host"
    }
  };
  if (requestedMode === "cast_ananya" || requestedMode === "cast_meera" || requestedMode === "cast_kabir") {
    const chosen = castFiles[requestedMode];
    try {
      await fs6.access(chosen.disk);
      return {
        presenterModeResolved: requestedMode,
        presenterLabel: chosen.label,
        presenterImageUrls: [chosen.url],
        presenterDiskPaths: [chosen.disk]
      };
    } catch {
    }
  }
  const dedupedOrdered = (preferredFirst) => {
    const seenUrls = /* @__PURE__ */ new Set();
    const unique = [];
    for (const item of preferredFirst) {
      if (!seenUrls.has(item.url)) {
        seenUrls.add(item.url);
        unique.push(item);
      }
    }
    return unique.length > 0 ? unique : preferredFirst;
  };
  if (requestedMode === "twin_owner" && params.twinFaceImageAssets.length > 0) {
    const preferred = params.twinFaceImageAssets.find((a) => a.id === params.preferredPortraitId) || params.twinFaceImageAssets[0];
    const ordered = dedupedOrdered([
      preferred,
      ...params.twinFaceImageAssets.filter((a) => a.id !== preferred.id)
    ]);
    return {
      presenterModeResolved: "twin_owner",
      presenterLabel: `My Uploaded Twin Portrait (${ordered.length} Angles Active)`,
      presenterImageUrls: ordered.map((a) => a.url),
      presenterDiskPaths: ordered.map((a) => a.diskPath).filter((x) => Boolean(x))
    };
  }
  const voiceLower = (params.voiceIdentity || "").toLowerCase();
  const isFemaleVoice = FEMALE_VOICE_HINTS.some((h) => voiceLower.includes(h));
  const mood = inferMoodFromText(
    `${params.title || ""} ${params.scriptText || ""}`,
    void 0,
    params.genre
  );
  if (isFemaleVoice) {
    const femaleKey = mood === "science_tech" || mood === "cosmic_space" || mood === "finance_business" ? "cast_meera" : "cast_ananya";
    const chosen = castFiles[femaleKey];
    try {
      await fs6.access(chosen.disk);
      return {
        presenterModeResolved: femaleKey,
        presenterLabel: `${chosen.label} (Matched to Female Voice)`,
        presenterImageUrls: [chosen.url],
        presenterDiskPaths: [chosen.disk]
      };
    } catch {
    }
  }
  const isLiveCustomPortrait = params.mode === "live" && params.twinFaceImageAssets.length > 0;
  if (isLiveCustomPortrait) {
    const preferred = params.twinFaceImageAssets.find((a) => a.id === params.preferredPortraitId) || params.twinFaceImageAssets[0];
    const ordered = dedupedOrdered([
      preferred,
      ...params.twinFaceImageAssets.filter((a) => a.id !== preferred.id)
    ]);
    return {
      presenterModeResolved: "twin_owner",
      presenterLabel: `Your Uploaded Twin Portrait (${ordered.length} Angles Active)`,
      presenterImageUrls: ordered.map((a) => a.url),
      presenterDiskPaths: ordered.map((a) => a.diskPath).filter((x) => Boolean(x))
    };
  }
  if (mood !== "studio_editorial") {
    const chosen = castFiles.cast_kabir;
    try {
      await fs6.access(chosen.disk);
      return {
        presenterModeResolved: "cast_kabir",
        presenterLabel: `${chosen.label} (Matched to Script & Male Voice)`,
        presenterImageUrls: [chosen.url],
        presenterDiskPaths: [chosen.disk]
      };
    } catch {
    }
  }
  const orderedFallback = dedupedOrdered(params.twinFaceImageAssets);
  return {
    presenterModeResolved: "twin_owner",
    presenterLabel: `Studio Editorial Presenter (${orderedFallback.length} Angles)`,
    presenterImageUrls: orderedFallback.map((a) => a.url),
    presenterDiskPaths: orderedFallback.map((a) => a.diskPath).filter((x) => Boolean(x))
  };
}
async function planAndFetchScriptVisuals(params) {
  const cacheKey = crypto4.createHash("sha1").update(
    JSON.stringify({
      m: params.mode,
      t: params.title,
      s: params.scriptText,
      l: params.language,
      f: params.format,
      g: params.genre,
      w: params.writingStyle,
      e: params.emotion,
      b: params.backgroundStyle,
      pm: params.presenterMode,
      ps: params.productionStyle,
      sa: params.shootingAngle || "auto_director",
      v: params.voiceIdentity,
      pid: params.preferredPortraitId,
      ov: params.beatTemplateOverrides || {},
      gk: params.geminiApiKey ? "byo" : "env"
    })
  ).digest("hex");
  const cachedEntry = RECENT_PLANS_CACHE.get(cacheKey);
  if (cachedEntry && cachedEntry.expiresAt > Date.now()) {
    return cachedEntry.value;
  }
  const cues = splitScriptInto6Cues(params.title, params.scriptText);
  const prodStyleResolved = resolveProductionStyle({
    productionStyle: params.productionStyle,
    format: params.format,
    genre: params.genre,
    writingStyle: params.writingStyle,
    backgroundStyle: params.backgroundStyle,
    title: params.title,
    scriptText: params.scriptText
  });
  const presenter = await resolvePresenterSelection({
    presenterMode: params.presenterMode,
    voiceIdentity: params.voiceIdentity,
    title: params.title,
    scriptText: params.scriptText,
    genre: params.genre,
    mode: params.mode,
    twinFaceImageAssets: params.twinFaceImageAssets,
    preferredPortraitId: params.preferredPortraitId
  });
  const presenterImagePath = presenter.presenterDiskPaths[0];
  const overallMood = inferMoodFromText(
    `${params.title} ${params.scriptText}`,
    params.backgroundStyle,
    params.genre
  );
  const visionPlan = await analyzeScriptAndSelectPromptLibraryViaGeminiVision({
    title: params.title,
    cues,
    language: params.language,
    format: params.format,
    genre: params.genre,
    writingStyle: params.writingStyle,
    emotion: params.emotion,
    backgroundStyle: params.backgroundStyle,
    prodStyle: prodStyleResolved,
    presenterLabel: presenter.presenterLabel,
    presenterImagePath,
    beatTemplateOverrides: params.beatTemplateOverrides,
    geminiApiKey: params.geminiApiKey
  });
  const fallbackTemplates = selectFallbackTemplatesForScript(overallMood, prodStyleResolved);
  const rawBeats = cues.map((cue, idx) => {
    const overrideTpl = getPromptTemplateById(params.beatTemplateOverrides?.[idx]);
    const decision = visionPlan?.[idx];
    const tpl = overrideTpl || getPromptTemplateById(decision?.promptTemplateId) || fallbackTemplates[idx % fallbackTemplates.length];
    const beatMood = tpl.themeMood || overallMood;
    const palette = MOOD_PALETTES[beatMood] || MOOD_PALETTES.studio_editorial;
    const [startPct, endPct] = CUT_RANGES[idx];
    return {
      beatIndex: idx,
      startPct,
      endPct,
      headline: overrideTpl ? overrideTpl.name.toUpperCase() : decision?.headline || tpl.name.toUpperCase(),
      spokenCue: cue.slice(0, 140),
      searchQuery: overrideTpl ? overrideTpl.clipKeywords[idx % overrideTpl.clipKeywords.length] : decision?.searchQuery || tpl.clipKeywords[idx % tpl.clipKeywords.length],
      themeMood: beatMood,
      bgHex: palette.bgHex,
      accentHex: tpl.colorAccent || palette.accentHex,
      visualCardType: tpl.visualCardType,
      calloutText: overrideTpl ? overrideTpl.sampleCallout : decision?.calloutText || tpl.sampleCallout,
      subBadge: overrideTpl ? overrideTpl.sampleSubBadge : decision?.subBadge || tpl.sampleSubBadge,
      isPunchline: overrideTpl ? overrideTpl.cameraMotion === "punch_zoom" : decision?.isPunchline ?? (idx === 1 || idx === 3 || idx === 5),
      promptTemplateId: tpl.id,
      promptTemplateName: tpl.name,
      motionGraphicPreset: tpl.motionGraphicPreset,
      cameraMotion: tpl.cameraMotion,
      shootingAngle: params.shootingAngle && params.shootingAngle !== "auto_director" ? params.shootingAngle : tpl.shootingAngle,
      visionRationale: overrideTpl ? `Manual override: ${overrideTpl.name}` : decision?.visionRationale || `${tpl.name} \xB7 matched to ${prodStyleResolved.replace("_", " ")}`,
      mediaKind: "motion_graphic"
    };
  });
  const usedUrls = /* @__PURE__ */ new Set();
  const resolvedDiskPaths = Array(6).fill(void 0);
  await Promise.all(
    rawBeats.map(async (beat, idx) => {
      const tpl = getPromptTemplateById(beat.promptTemplateId) || fallbackTemplates[idx % fallbackTemplates.length];
      const primary = await fetchTopicMediaCandidates(beat.searchQuery, beat.themeMood);
      const secondary = primary.length < 3 ? await fetchTopicMediaCandidates(
        tpl.clipKeywords[(idx + 1) % tpl.clipKeywords.length],
        beat.themeMood
      ) : [];
      const pool = [...primary, ...secondary];
      const uniqueCands = [];
      for (const c of pool) {
        if (!usedUrls.has(c.url) && !uniqueCands.some((u) => u.url === c.url)) {
          uniqueCands.push(c);
        }
      }
      const ordered = uniqueCands.length > 0 ? uniqueCands : pool;
      const downloaded = (await Promise.all(ordered.slice(0, 3).map((c) => downloadCandidateBuffer(c)))).filter((x) => Boolean(x));
      if (downloaded.length > 0) {
        const picked = await selectBestCandidateViaGeminiVision({
          candidates: downloaded,
          spokenCue: beat.spokenCue,
          template: tpl,
          presenterImagePath,
          geminiApiKey: params.geminiApiKey
        });
        usedUrls.add(picked.chosen.url);
        const cached = await persistDownloadedMedia(
          picked.chosen,
          `${beat.searchQuery}_${picked.chosen.url}`,
          beat.themeMood
        );
        beat.imageUrl = cached.publicUrl;
        beat.mediaKind = cached.mediaKind;
        resolvedDiskPaths[idx] = cached.localPath;
        if (picked.visionNote && !params.beatTemplateOverrides?.[idx]) {
          beat.visionRationale = picked.visionNote;
        }
      }
    })
  );
  const missingAny = rawBeats.some((b) => !b.imageUrl);
  if (missingAny) {
    try {
      const files = (await fs6.readdir(SCENE_CACHE_DIR)).filter((f) => /\.(jpe?g|png|gif)$/i.test(f));
      if (files.length > 0) {
        const usedLocal = new Set(resolvedDiskPaths.filter(Boolean).map((p) => path6.basename(p)));
        rawBeats.forEach((beat, idx) => {
          if (!beat.imageUrl) {
            const moodPrefix = `scene_${beat.themeMood}_`;
            const moodMatch = files.find((f) => f.startsWith(moodPrefix) && !usedLocal.has(f)) || files.find((f) => f.startsWith(moodPrefix)) || files.find((f) => !usedLocal.has(f)) || files[idx % files.length];
            if (moodMatch) {
              usedLocal.add(moodMatch);
              beat.imageUrl = `/api/media/scenes/${moodMatch}`;
              beat.mediaKind = /\.gif$/i.test(moodMatch) ? "animated_clip" : "curated_frame";
              resolvedDiskPaths[idx] = path6.join(SCENE_CACHE_DIR, moodMatch);
            }
          }
        });
      }
    } catch {
    }
  }
  const firstCachedIdx = rawBeats.findIndex((b) => Boolean(b.imageUrl));
  if (firstCachedIdx !== -1) {
    rawBeats.forEach((beat, idx) => {
      if (!beat.imageUrl) {
        const donor = rawBeats[(idx + firstCachedIdx + 1) % rawBeats.length];
        const donorDisk = resolvedDiskPaths[(idx + firstCachedIdx + 1) % rawBeats.length];
        if (donor.imageUrl) {
          beat.imageUrl = donor.imageUrl;
          beat.mediaKind = donor.mediaKind;
          resolvedDiskPaths[idx] = donorDisk;
        } else {
          beat.imageUrl = rawBeats[firstCachedIdx].imageUrl;
          beat.mediaKind = rawBeats[firstCachedIdx].mediaKind;
          resolvedDiskPaths[idx] = resolvedDiskPaths[firstCachedIdx];
        }
      }
    });
  }
  const result = {
    beats: rawBeats,
    beatDiskPaths: resolvedDiskPaths,
    presenter,
    productionStyleResolved: prodStyleResolved,
    visionAnalysisUsed: Boolean(visionPlan)
  };
  if (RECENT_PLANS_CACHE.size >= 12) {
    const oldestKey = RECENT_PLANS_CACHE.keys().next().value;
    if (oldestKey) RECENT_PLANS_CACHE.delete(oldestKey);
  }
  RECENT_PLANS_CACHE.set(cacheKey, { expiresAt: Date.now() + 9e4, value: result });
  return result;
}

// server/documentaryRenderer.ts
import { execFile as execFile4 } from "node:child_process";
import fs7 from "node:fs/promises";
import path7 from "node:path";
import { promisify as promisify4 } from "node:util";
var execFileAsync4 = promisify4(execFile4);
function getTargetDimensions(aspectRatio) {
  if (aspectRatio === "16:9") return { width: 1920, height: 1080 };
  if (aspectRatio === "1:1") return { width: 1080, height: 1080 };
  return { width: 1080, height: 1920 };
}
function colorGradeFilterForPreset(preset = "teal_amber_cinema") {
  switch (preset) {
    case "warm_editorial":
      return "eq=contrast=1.06:saturation=1.08:brightness=0.01,colorbalance=rs=0.03:gs=0.01:bs=-0.03";
    case "kodak_soft":
      return "eq=contrast=1.04:saturation=1.05:brightness=0.02,colorbalance=rs=0.02:gs=0.02:bs=-0.02";
    case "noir_contrast":
      return "eq=contrast=1.18:saturation=0.55:brightness=-0.02";
    case "vibrant_creator":
      return "eq=contrast=1.08:saturation=1.22:brightness=0.01";
    case "teal_amber_cinema":
    default:
      return "eq=contrast=1.07:saturation=1.09:brightness=0.0,colorbalance=rs=0.02:gs=-0.01:bs=-0.02:rm=0.02:bm=0.03";
  }
}
function escapeAssFilterPath(filePath) {
  return filePath.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");
}
function formatAssTimestamp(secRaw) {
  const sec = Math.max(0, secRaw);
  const h = Math.floor(sec / 3600);
  const m = Math.floor(sec % 3600 / 60);
  const s = Math.floor(sec % 60);
  const cs = Math.min(99, Math.round((sec - Math.floor(sec)) * 100));
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}
function escapeAssText(text) {
  return text.replace(/\\/g, "").replace(/\{/g, "(").replace(/\}/g, ")").replace(/\r?\n/g, " ").trim();
}
function buildDocumentaryAssSubtitles(params) {
  const { width, height } = getTargetDimensions(params.aspectRatio);
  const hasDevanagari = params.scenes.some((s) => /[\u0900-\u097F]/.test(s.narrationText));
  const fontName = hasDevanagari ? "Noto Sans Devanagari" : "Noto Sans";
  const style = params.captionStyle || "ass_word_highlight";
  const fontSize = params.aspectRatio === "9:16" ? style === "clean_minimal" ? 54 : 60 : params.aspectRatio === "16:9" ? 52 : 54;
  const marginV = params.aspectRatio === "9:16" ? 320 : params.aspectRatio === "16:9" ? 88 : 115;
  const marginSide = params.aspectRatio === "16:9" ? 140 : 72;
  const primaryCol = style === "clean_minimal" ? "&H00ECF3F6" : "&H0066D1FF";
  const secondaryCol = "&H00ECF3F6";
  const outlineCol = "&H00141412";
  const backCol = style === "editorial_lower_third" ? "&HCC17191A" : "&H90141412";
  const borderStyle = style === "editorial_lower_third" ? 3 : 1;
  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
ScaledBorderAndShadow: yes
WrapStyle: 1

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: DocCap,${fontName},${fontSize},${primaryCol},${secondaryCol},${outlineCol},${backCol},-1,0,0,0,100,100,0,0,${borderStyle},3.2,1.6,2,${marginSide},${marginSide},${marginV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
  const events = [];
  const wordsPerWindow = params.aspectRatio === "9:16" ? 5 : 7;
  for (const scene of params.scenes) {
    const words = escapeAssText(scene.narrationText).split(/\s+/).filter(Boolean);
    if (!words.length) continue;
    const totalDur = Math.max(0.6, scene.endSec - scene.startSec);
    const groups = [];
    for (let i = 0; i < words.length; i += wordsPerWindow) {
      groups.push(words.slice(i, i + wordsPerWindow));
    }
    const totalWords = words.length;
    let cursorSec = scene.startSec;
    for (let gIdx = 0; gIdx < groups.length; gIdx++) {
      const grp = groups[gIdx];
      const isLastGroup = gIdx === groups.length - 1;
      const grpDur = isLastGroup ? Math.max(0.35, scene.endSec - cursorSec) : Math.max(0.35, grp.length / totalWords * totalDur);
      const grpEnd = isLastGroup ? scene.endSec : Math.min(scene.endSec, cursorSec + grpDur);
      if (style === "ass_word_highlight") {
        const totalCs = Math.max(12, Math.round((grpEnd - cursorSec) * 100));
        const charWeights = grp.map((w) => Math.max(2, w.length));
        const sumChars = charWeights.reduce((a, b) => a + b, 0);
        let usedCs = 0;
        const kParts = grp.map((w, wIdx) => {
          const isLastWord = wIdx === grp.length - 1;
          const cs = isLastWord ? Math.max(8, totalCs - usedCs) : Math.max(8, Math.round(charWeights[wIdx] / sumChars * totalCs));
          usedCs += cs;
          return `{\\kf${cs}}${w}`;
        });
        events.push(
          `Dialogue: 0,${formatAssTimestamp(cursorSec)},${formatAssTimestamp(grpEnd)},DocCap,,0,0,0,,${kParts.join(" ")}`
        );
      } else {
        events.push(
          `Dialogue: 0,${formatAssTimestamp(cursorSec)},${formatAssTimestamp(grpEnd)},DocCap,,0,0,0,,${grp.join(" ")}`
        );
      }
      cursorSec = grpEnd;
    }
  }
  return header + events.join("\n") + "\n";
}
async function synthesizeLocalAmbientBedWav(params) {
  await fs7.mkdir(path7.dirname(params.outputWavPath), { recursive: true });
  const dur = Math.max(5, Math.min(180, Math.ceil(params.durationSec || 32)));
  let expr = "";
  if (params.mood === "tech_pulse") {
    expr = "0.045*sin(2*PI*110*t)*(0.55+0.45*sin(2*PI*2*t))+0.03*sin(2*PI*165*t)*(0.5+0.5*sin(2*PI*4*t))+0.02*sin(2*PI*220*t)*(0.5+0.5*sin(2*PI*t/2))";
  } else if (params.mood === "minimal_acoustic") {
    expr = "0.045*sin(2*PI*146.83*t)*(0.6+0.4*sin(2*PI*t/3.2))+0.035*sin(2*PI*220*t)*(0.55+0.45*sin(2*PI*t/2.4))+0.02*sin(2*PI*293.66*t)*(0.5+0.5*sin(2*PI*t/4.1))";
  } else {
    expr = "0.05*sin(2*PI*98*t)*(0.6+0.4*sin(2*PI*t/3.5))+0.035*sin(2*PI*146.83*t)*(0.55+0.45*sin(2*PI*t/2.8))+0.022*sin(2*PI*196*t)*(0.5+0.5*sin(2*PI*t/4.5))";
  }
  await execFileAsync4(
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      `aevalsrc=${expr}:s=48000:c=stereo:d=${dur}`,
      "-af",
      `lowpass=f=1400,afade=t=in:st=0:d=1.2,afade=t=out:st=${Math.max(1, dur - 1.5)}:d=1.5`,
      "-c:a",
      "pcm_s16le",
      params.outputWavPath
    ],
    { timeout: 2e4 }
  );
}
async function prepareNormalizedSceneSegment(params) {
  const { width, height } = getTargetDimensions(params.aspectRatio);
  const segDur = Math.max(1.2, Number(params.targetSegDurationSec.toFixed(2)));
  const grade = colorGradeFilterForPreset(params.colorGrade);
  const hasValidVideo = Boolean(params.clipDiskPath);
  const hasAvatarPip = Boolean(params.scene.includeAvatar && params.portraitDiskPath);
  const args = ["-y", "-threads", "1"];
  if (hasValidVideo && params.clipDiskPath) {
    const clipDur = params.clipDurationSec || 5;
    if (clipDur < segDur + 0.15) {
      args.push("-stream_loop", "-1");
    } else {
      const maxOffset = Math.max(0, clipDur - segDur - 0.2);
      const offset = Number(Math.min(maxOffset, (params.scene.sceneIndex || 0) % 3 * 0.6).toFixed(2));
      if (offset > 0.1) args.push("-ss", String(offset));
      args.push("-t", String((segDur + 0.25).toFixed(2)));
    }
    args.push("-i", params.clipDiskPath);
  } else {
    const palettes = [
      ["0x101824", "0x1e2f3d"],
      ["0x1b1a17", "0x2d2821"],
      ["0x12211d", "0x233830"],
      ["0x1f1826", "0x33273d"]
    ];
    const pal = palettes[(params.scene.sceneIndex || 0) % palettes.length];
    const gW = Math.max(180, Math.round(width / 4 / 2) * 2);
    const gH = Math.max(180, Math.round(height / 4 / 2) * 2);
    args.push(
      "-f",
      "lavfi",
      "-t",
      String(segDur),
      "-i",
      `gradients=s=${gW}x${gH}:r=30:c0=${pal[0]}:c1=${pal[1]}:speed=0.04`
    );
  }
  if (hasAvatarPip && params.portraitDiskPath) {
    if (params.presenterIsVideo) {
      args.push("-stream_loop", "-1", "-i", params.portraitDiskPath);
    } else {
      args.push("-loop", "1", "-i", params.portraitDiskPath);
    }
  }
  const tr = params.scene.transitionType || "cut";
  const fadeSuffix = tr === "fade" ? `,fade=t=in:st=0:d=0.16` : tr === "dissolve" ? `,fade=t=in:st=0:d=0.10` : "";
  const gradeW = Math.max(360, Math.round(width * 0.5 / 2) * 2);
  const gradeH = Math.max(360, Math.round(height * 0.5 / 2) * 2);
  const baseChain = hasValidVideo ? `[0:v]scale=${gradeW}:${gradeH}:force_original_aspect_ratio=increase:flags=fast_bilinear,crop=${gradeW}:${gradeH},fps=30,${grade}${fadeSuffix},scale=${width}:${height}:flags=fast_bilinear,setsar=1` : `[0:v]fps=30,${grade}${fadeSuffix},scale=${width}:${height}:flags=fast_bilinear,setsar=1`;
  let filterComplex = "";
  if (hasAvatarPip) {
    const pipW = params.aspectRatio === "16:9" ? 280 : 240;
    const pipH = params.aspectRatio === "16:9" ? 280 : 280;
    const marginX = params.aspectRatio === "16:9" ? 48 : 36;
    const marginY = params.aspectRatio === "9:16" ? 440 : 120;
    filterComplex = `${baseChain}[bg];[1:v]scale=${pipW}:${pipH}:force_original_aspect_ratio=increase:flags=fast_bilinear,crop=${pipW}:${pipH},setsar=1,format=rgba,pad=${pipW + 8}:${pipH + 8}:4:4:color=#D8B36A@0.9[pip];[bg][pip]overlay=W-w-${marginX}:H-h-${marginY}:shortest=1,format=yuv420p[vout]`;
  } else {
    filterComplex = `${baseChain},format=yuv420p[vout]`;
  }
  args.push(
    "-t",
    String(segDur),
    "-filter_complex",
    filterComplex,
    "-map",
    "[vout]",
    "-an",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-crf",
    "21",
    "-r",
    "30",
    "-video_track_timescale",
    "15360",
    params.outputSegmentPath
  );
  await execFileAsync4("ffmpeg", args, { timeout: 6e4 });
  return { usedFallback: !hasValidVideo };
}
async function concatSegmentsWithSmoothTransitions(params) {
  if (params.segmentPaths.length === 1) {
    await fs7.copyFile(params.segmentPaths[0], params.outputVideoPath);
    return;
  }
  const concatListPath = path7.join(params.workDir, "concat.txt");
  const lines = params.segmentPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join("\n");
  await fs7.writeFile(concatListPath, lines);
  await execFileAsync4(
    "ffmpeg",
    [
      "-y",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      concatListPath,
      "-c",
      "copy",
      "-avoid_negative_ts",
      "make_zero",
      params.outputVideoPath
    ],
    { timeout: 3e4 }
  );
}
async function validateRenderedDocumentaryMp4(params) {
  const target = getTargetDimensions(params.expectedAspectRatio);
  try {
    const { stdout } = await execFileAsync4(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "stream=codec_type,width,height,r_frame_rate:format=duration",
        "-of",
        "json",
        params.videoPath
      ],
      { timeout: 1e4 }
    );
    const parsed = JSON.parse(stdout || "{}");
    const vStream = parsed.streams?.find((s) => s.codec_type === "video");
    const aStream = parsed.streams?.find((s) => s.codec_type === "audio");
    const hasVideoStream = Boolean(vStream?.width && vStream?.height);
    const hasAudioStream = Boolean(aStream);
    const width = vStream?.width || 0;
    const height = vStream?.height || 0;
    const durationSec = Number.parseFloat(parsed.format?.duration || "0") || 0;
    let fps = 0;
    if (vStream?.r_frame_rate && vStream.r_frame_rate.includes("/")) {
      const [n, d] = vStream.r_frame_rate.split("/").map(Number);
      if (d > 0) fps = Number((n / d).toFixed(2));
    }
    let nonBlackChecked = false;
    let blackWarning = "";
    try {
      const { stderr } = await execFileAsync4(
        "ffmpeg",
        [
          "-threads",
          "2",
          "-i",
          params.videoPath,
          "-vf",
          "fps=2,scale=320:-2,blackdetect=d=2.0:pix_th=0.08",
          "-an",
          "-f",
          "null",
          "-"
        ],
        { timeout: 12e3 }
      );
      nonBlackChecked = true;
      const matches = stderr.match(/black_duration:([0-9.]+)/g) || [];
      const maxBlack = matches.reduce((mx, m) => Math.max(mx, Number(m.split(":")[1]) || 0), 0);
      if (maxBlack > Math.max(3, durationSec * 0.45)) {
        blackWarning = `Detected extended black interval (${maxBlack.toFixed(1)}s).`;
      }
    } catch {
      nonBlackChecked = false;
    }
    const minDur = params.minDurationSec ?? 4;
    const passed = hasVideoStream && (!params.expectAudio || hasAudioStream) && width === target.width && height === target.height && durationSec >= minDur && fps >= 24 && !blackWarning;
    const notes = passed ? `Verified ${width}x${height} @ ${fps}fps, ${durationSec.toFixed(1)}s${hasAudioStream ? " with audio" : ""}.` : blackWarning || `Validation mismatch (video=${hasVideoStream}, audio=${hasAudioStream}, ${width}x${height}, ${durationSec.toFixed(1)}s).`;
    return {
      passed,
      hasVideoStream,
      hasAudioStream,
      width,
      height,
      durationSec: Number(durationSec.toFixed(2)),
      fps,
      nonBlackChecked,
      notes
    };
  } catch (err) {
    return {
      passed: false,
      hasVideoStream: false,
      hasAudioStream: false,
      width: 0,
      height: 0,
      durationSec: 0,
      fps: 0,
      nonBlackChecked: false,
      notes: err?.message || "Quality verification failed."
    };
  }
}
async function renderDocumentaryVideoFFmpeg(params) {
  const workDir = path7.join(
    path7.dirname(params.outputVideoPath),
    `doc_work_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
  );
  await fs7.mkdir(workDir, { recursive: true });
  await fs7.mkdir(path7.dirname(params.outputVideoPath), { recursive: true });
  await fs7.mkdir(path7.dirname(params.outputThumbPath), { recursive: true });
  try {
    params.onStage?.("assembling_video", `Preparing ${params.scenes.length} documentary scenes`, 57);
    const count = params.scenes.length;
    const segmentPaths = new Array(count);
    const segmentDurations = new Array(count);
    const transitions = new Array(count);
    let fallbackSceneCount = 0;
    let completedCount = 0;
    let nextIdx = 0;
    const workerCount = Math.min(2, Math.max(1, count));
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (true) {
          const i = nextIdx++;
          if (i >= count) break;
          const scene = params.scenes[i];
          const tr = scene.transitionType || "cut";
          const targetSegDur = Math.max(1.4, scene.estimatedDurationSec);
          const clipPath = params.clipDiskPaths[i];
          let validClipPath;
          let clipDur = params.clipDurationsSec?.[i];
          if (clipPath) {
            if (clipDur && clipDur > 0.8) {
              validClipPath = clipPath;
            } else {
              const probe = await validateVideoFileWithFfprobe(clipPath);
              if (probe.valid) {
                validClipPath = clipPath;
                clipDur = probe.durationSec;
              }
            }
          }
          const segOut = path7.join(workDir, `seg_${String(i).padStart(2, "0")}.mp4`);
          const prep = await prepareNormalizedSceneSegment({
            scene,
            clipDiskPath: validClipPath,
            clipDurationSec: clipDur,
            portraitDiskPath: params.portraitDiskPath,
            presenterIsVideo: params.presenterIsVideo,
            aspectRatio: params.aspectRatio,
            colorGrade: params.colorGrade || "teal_amber_cinema",
            targetSegDurationSec: targetSegDur,
            outputSegmentPath: segOut
          });
          if (prep.usedFallback) fallbackSceneCount++;
          segmentPaths[i] = segOut;
          segmentDurations[i] = targetSegDur;
          transitions[i] = tr;
          completedCount++;
          const segPct = Math.min(72, 57 + Math.round(completedCount / count * 15));
          params.onStage?.(
            "assembling_video",
            `Normalized ${completedCount} of ${count} documentary scenes`,
            segPct
          );
        }
      })
    );
    params.onStage?.("assembling_video", "Concatenating documentary timeline", 73);
    const assembledVideoPath = path7.join(workDir, "assembled_silent.mp4");
    await concatSegmentsWithSmoothTransitions({
      segmentPaths,
      segmentDurations,
      transitions,
      workDir,
      outputVideoPath: assembledVideoPath
    });
    const totalTimelineSec = params.scenes.reduce((sum, s) => sum + s.estimatedDurationSec, 0);
    let assPath = null;
    if (params.subtitlesEnabled) {
      params.onStage?.("generating_captions", "Synchronizing dynamic animated captions", 76);
      const assContent = buildDocumentaryAssSubtitles({
        scenes: params.scenes,
        aspectRatio: params.aspectRatio,
        captionStyle: params.captionStyle || "ass_word_highlight"
      });
      assPath = path7.join(workDir, "captions.ass");
      await fs7.writeFile(assPath, assContent, "utf-8");
    }
    const musicMood = params.musicMood || "warm_investigative";
    let musicBedPath = null;
    if (musicMood !== "off") {
      params.onStage?.("mixing_audio", "Mastering narration and ducked documentary music bed", 82);
      musicBedPath = path7.join(workDir, "ambient_bed.wav");
      await synthesizeLocalAmbientBedWav({
        mood: musicMood,
        durationSec: 4,
        outputWavPath: musicBedPath
      });
    } else if (params.audioPath) {
      params.onStage?.("mixing_audio", "Mastering narration audio track", 82);
    }
    params.onStage?.("encoding_mp4", "Encoding final H.264 documentary MP4", 88);
    const masterArgs = ["-y", "-threads", "2", "-i", assembledVideoPath];
    let audioInputIdx = -1;
    let musicInputIdx = -1;
    if (params.audioPath) {
      audioInputIdx = 1;
      masterArgs.push("-i", params.audioPath);
      if (musicBedPath) {
        musicInputIdx = 2;
        masterArgs.push("-stream_loop", "-1", "-t", totalTimelineSec.toFixed(2), "-i", musicBedPath);
      }
    } else if (musicBedPath) {
      musicInputIdx = 1;
      masterArgs.push("-stream_loop", "-1", "-t", totalTimelineSec.toFixed(2), "-i", musicBedPath);
    }
    const vFilters = [];
    if (assPath) {
      vFilters.push(`ass='${escapeAssFilterPath(assPath)}'`);
    }
    if (params.aiDisclosureWatermark) {
      const wm = (params.watermarkText || "TwinCatch Documentary").replace(/[:'\\]/g, "").slice(0, 42);
      vFilters.push(
        `drawtext=text='${wm}':fontsize=20:fontcolor=white@0.65:x=w-tw-28:y=26:box=1:boxcolor=black@0.35:boxborderw=6`
      );
    }
    const filterComplexParts = [];
    if (vFilters.length > 0) {
      filterComplexParts.push(`[0:v]${vFilters.join(",")}[vfinal]`);
    }
    let audioMapArg = "";
    if (audioInputIdx !== -1 && musicInputIdx !== -1) {
      filterComplexParts.push(
        `[${audioInputIdx}:a]aresample=48000:async=1,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,asplit=2[voice_main][voice_sc];[${musicInputIdx}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,volume=0.22[bed_raw];[bed_raw][voice_sc]sidechaincompress=threshold=0.025:ratio=4:attack=35:release=350,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[bed_ducked];[voice_main][bed_ducked]amix=inputs=2:duration=first:dropout_transition=2[afinal]`
      );
      audioMapArg = "[afinal]";
    } else if (audioInputIdx !== -1) {
      filterComplexParts.push(
        `[${audioInputIdx}:a]aresample=48000:async=1,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[afinal]`
      );
      audioMapArg = "[afinal]";
    } else if (musicInputIdx !== -1) {
      filterComplexParts.push(
        `[${musicInputIdx}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,volume=0.35[afinal]`
      );
      audioMapArg = "[afinal]";
    }
    if (filterComplexParts.length > 0) {
      masterArgs.push("-filter_complex", filterComplexParts.join(";"));
      masterArgs.push("-map", vFilters.length > 0 ? "[vfinal]" : "0:v");
    } else {
      masterArgs.push("-map", "0:v");
    }
    if (audioMapArg) {
      masterArgs.push("-map", audioMapArg, "-c:a", "aac", "-b:a", "192k", "-shortest");
    } else {
      masterArgs.push("-an");
    }
    masterArgs.push(
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "21",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      params.outputVideoPath
    );
    await execFileAsync4("ffmpeg", masterArgs, { timeout: 12e4 });
    await execFileAsync4(
      "ffmpeg",
      [
        "-y",
        "-ss",
        String(Math.min(1.8, Math.max(0.2, totalTimelineSec * 0.1))),
        "-i",
        params.outputVideoPath,
        "-frames:v",
        "1",
        "-q:v",
        "3",
        params.outputThumbPath
      ],
      { timeout: 15e3 }
    );
    params.onStage?.("validating_output", "Verifying rendered MP4 streams and playability");
    const quality = await validateRenderedDocumentaryMp4({
      videoPath: params.outputVideoPath,
      expectAudio: Boolean(params.audioPath || musicBedPath),
      expectedAspectRatio: params.aspectRatio,
      minDurationSec: Math.max(3, totalTimelineSec - 3.5)
    });
    return {
      durationSec: quality.durationSec || Number(totalTimelineSec.toFixed(2)),
      fallbackSceneCount,
      realFootageSceneCount: Math.max(0, params.scenes.length - fallbackSceneCount),
      quality
    };
  } finally {
    await fs7.rm(workDir, { recursive: true, force: true }).catch(() => {
    });
  }
}

// server/documentaryRunner.ts
import crypto7 from "node:crypto";
import fs11 from "node:fs/promises";
import path11 from "node:path";
import express from "express";

// server/auth.ts
import crypto5 from "node:crypto";
import fs8 from "node:fs/promises";
import path8 from "node:path";
var DATA_ROOT3 = path8.resolve(process.cwd(), "data");
var USERS_FILE = path8.join(DATA_ROOT3, "users.json");
var AUTH_SESSIONS_FILE = path8.join(DATA_ROOT3, "auth-sessions.json");
var AUTH_COOKIE_NAME = "tf_auth_session";
var SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1e3;
var authWriteQueue = Promise.resolve();
function serializeAuthWrite(fn) {
  const next = authWriteQueue.then(fn, fn);
  authWriteQueue = next.then(
    () => void 0,
    () => void 0
  );
  return next;
}
function getUsersFilePath(customPath) {
  return customPath ? path8.resolve(customPath) : USERS_FILE;
}
function getSessionsFilePath(customPath) {
  return customPath ? path8.resolve(customPath) : AUTH_SESSIONS_FILE;
}
function normalizeAccountEmail(rawEmail) {
  return String(rawEmail || "").trim().toLowerCase();
}
function isValidAccountEmail(email) {
  return email.length >= 5 && email.length <= 160 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}
function toPublicUserAccount(u) {
  return {
    id: u.id,
    email: u.email,
    displayName: u.displayName,
    createdAt: u.createdAt
  };
}
async function hashUserPassword(password) {
  const salt = crypto5.randomBytes(16).toString("hex");
  const derived = await new Promise((resolve, reject) => {
    crypto5.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
  return `scrypt$${salt}$${derived.toString("hex")}`;
}
async function verifyUserPassword(password, storedHash) {
  const parts = String(storedHash || "").split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const derived = await new Promise((resolve, reject) => {
    crypto5.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (expectedBuf.length !== derived.length) return false;
  return crypto5.timingSafeEqual(expectedBuf, derived);
}
async function readUsersLedger(customPath) {
  try {
    const raw = await fs8.readFile(getUsersFilePath(customPath), "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
async function writeUsersLedger(users, customPath) {
  const filePath = getUsersFilePath(customPath);
  await fs8.mkdir(path8.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${Date.now()}.tmp`;
  await fs8.writeFile(tmp, JSON.stringify(users, null, 2), { mode: 384 });
  await fs8.rename(tmp, filePath);
}
async function readSessionsLedger(customPath) {
  try {
    const raw = await fs8.readFile(getSessionsFilePath(customPath), "utf8");
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const now = Date.now();
    return parsed.filter((s) => s?.expiresAt && new Date(s.expiresAt).getTime() > now);
  } catch {
    return [];
  }
}
async function writeSessionsLedger(sessions, customPath) {
  const filePath = getSessionsFilePath(customPath);
  await fs8.mkdir(path8.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${Date.now()}.tmp`;
  await fs8.writeFile(tmp, JSON.stringify(sessions.slice(0, 500), null, 2), { mode: 384 });
  await fs8.rename(tmp, filePath);
}
function hashSessionToken(rawToken) {
  return crypto5.createHash("sha256").update(rawToken, "utf8").digest("hex");
}
async function registerEmailAccount(params) {
  const email = normalizeAccountEmail(params.email);
  if (!isValidAccountEmail(email)) {
    throw new Error("Please enter a valid email address.");
  }
  const password = String(params.password || "");
  if (password.length < 8 || password.length > 128) {
    throw new Error("Password must be between 8 and 128 characters.");
  }
  const displayName = String(params.displayName || "").trim().slice(0, 60) || email.split("@")[0] || "Creator";
  return serializeAuthWrite(async () => {
    const users = await readUsersLedger(params.usersFilePath);
    if (users.some((u) => normalizeAccountEmail(u.email) === email)) {
      const err = new Error("An account with this email already exists. Please sign in instead.");
      err.status = 409;
      throw err;
    }
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const record = {
      id: `usr_${crypto5.randomBytes(8).toString("hex")}`,
      email,
      displayName,
      passwordHash: await hashUserPassword(password),
      createdAt: now,
      lastLoginAt: now
    };
    users.push(record);
    await writeUsersLedger(users, params.usersFilePath);
    return toPublicUserAccount(record);
  });
}
async function authenticateEmailAccount(params) {
  const email = normalizeAccountEmail(params.email);
  const password = String(params.password || "");
  if (!isValidAccountEmail(email) || !password) {
    const err = new Error("Enter both your email address and password.");
    err.status = 400;
    throw err;
  }
  return serializeAuthWrite(async () => {
    const users = await readUsersLedger(params.usersFilePath);
    const user = users.find((u) => normalizeAccountEmail(u.email) === email);
    if (!user || !await verifyUserPassword(password, user.passwordHash)) {
      const err = new Error("Incorrect email address or password.");
      err.status = 401;
      throw err;
    }
    user.lastLoginAt = (/* @__PURE__ */ new Date()).toISOString();
    await writeUsersLedger(users, params.usersFilePath);
    return toPublicUserAccount(user);
  });
}
async function issueAuthSessionToken(userId, sessionsFilePath) {
  return serializeAuthWrite(async () => {
    const token = crypto5.randomBytes(32).toString("hex");
    const tokenHash = hashSessionToken(token);
    const now = /* @__PURE__ */ new Date();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
    const sessions = await readSessionsLedger(sessionsFilePath);
    sessions.unshift({
      tokenHash,
      userId,
      createdAt: now.toISOString(),
      expiresAt
    });
    await writeSessionsLedger(sessions, sessionsFilePath);
    return { token, expiresAt };
  });
}
async function revokeAuthSessionToken(rawToken, sessionsFilePath) {
  const cleaned = String(rawToken || "").trim();
  if (!cleaned) return;
  const targetHash = hashSessionToken(cleaned);
  await serializeAuthWrite(async () => {
    const sessions = await readSessionsLedger(sessionsFilePath);
    const filtered = sessions.filter((s) => s.tokenHash !== targetHash);
    if (filtered.length !== sessions.length) {
      await writeSessionsLedger(filtered, sessionsFilePath);
    }
  });
}
function extractCookiesMap(cookieHeader) {
  const map = {};
  if (!cookieHeader) return map;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) map[k] = decodeURIComponent(v);
  }
  return map;
}
function extractAuthTokenFromRequest(req) {
  const authHeader = String(req.headers.authorization || "").trim();
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token) return { token, via: "bearer" };
  }
  const cookies = extractCookiesMap(req.headers.cookie);
  const cookieToken = cookies[AUTH_COOKIE_NAME];
  if (cookieToken) {
    return { token: cookieToken, via: "cookie" };
  }
  return { token: null, via: "none" };
}
async function resolveAuthenticatedAccount(req, opts) {
  const { token } = extractAuthTokenFromRequest(req);
  if (!token) return null;
  const tokenHash = hashSessionToken(token);
  const sessions = await readSessionsLedger(opts?.sessionsFilePath);
  const match = sessions.find((s) => {
    const a = Buffer.from(s.tokenHash, "hex");
    const b = Buffer.from(tokenHash, "hex");
    return a.length === b.length && crypto5.timingSafeEqual(a, b);
  });
  if (!match) return null;
  const users = await readUsersLedger(opts?.usersFilePath);
  const user = users.find((u) => u.id === match.userId);
  return user ? toPublicUserAccount(user) : null;
}
function setAuthSessionCookie(res, req, token) {
  const maxAgeSec = Math.floor(SESSION_TTL_MS / 1e3);
  const xfProto = String(req.headers["x-forwarded-proto"] || "").toLowerCase();
  const isHttps = req.secure || xfProto.includes("https");
  const attrs = [
    `${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    `Max-Age=${maxAgeSec}`,
    "HttpOnly",
    ...isHttps ? ["Secure", "SameSite=None", "Partitioned"] : ["SameSite=Lax"]
  ];
  res.setHeader("Set-Cookie", attrs.join("; "));
}
function clearAuthSessionCookie(res, req) {
  const xfProto = String(req.headers["x-forwarded-proto"] || "").toLowerCase();
  const isHttps = req.secure || xfProto.includes("https");
  const attrs = [
    `${AUTH_COOKIE_NAME}=`,
    "Path=/",
    "Max-Age=0",
    "HttpOnly",
    ...isHttps ? ["Secure", "SameSite=None", "Partitioned"] : ["SameSite=Lax"]
  ];
  res.setHeader("Set-Cookie", attrs.join("; "));
}
function verifyCookieMutationCsrf(req) {
  const { via } = extractAuthTokenFromRequest(req);
  if (via !== "cookie") return true;
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method.toUpperCase())) return true;
  if (req.headers["x-workspace-mode"] || req.headers["x-requested-with"] || req.headers["x-workspace-session"]) {
    return true;
  }
  const expectedHost = String(req.headers["x-forwarded-host"] || req.headers.host || "").trim();
  const origin = String(req.headers.origin || "").trim();
  if (!origin || !expectedHost) return false;
  try {
    return new URL(origin).host === expectedHost;
  } catch {
    return false;
  }
}
function resolveAccountOwnerKey(authUser, fallbackSessionId) {
  if (authUser?.id) return authUser.id;
  return fallbackSessionId;
}
var AUTH_RATE_WINDOW_MS = 15 * 60 * 1e3;
var AUTH_RATE_MAX_ATTEMPTS = 12;
var authAttemptBuckets = /* @__PURE__ */ new Map();
function extractAuthClientKey(req, emailRaw) {
  const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  const ip = fwd || req.ip || req.socket?.remoteAddress || "unknown";
  const email = normalizeAccountEmail(emailRaw || "");
  return email ? `${ip}::${email}` : `${ip}::global`;
}
function checkAuthRateLimit(bucketKey, opts) {
  const now = opts?.nowMs ?? Date.now();
  const windowMs = opts?.windowMs ?? AUTH_RATE_WINDOW_MS;
  const maxAttempts = opts?.maxAttempts ?? AUTH_RATE_MAX_ATTEMPTS;
  if (authAttemptBuckets.size > 2e3) {
    for (const [k, stamps] of authAttemptBuckets.entries()) {
      const fresh = stamps.filter((t) => now - t < windowMs);
      if (fresh.length === 0) authAttemptBuckets.delete(k);
      else authAttemptBuckets.set(k, fresh);
    }
  }
  const existing = (authAttemptBuckets.get(bucketKey) || []).filter((t) => now - t < windowMs);
  authAttemptBuckets.set(bucketKey, existing);
  if (existing.length >= maxAttempts) {
    const oldest = existing[0] ?? now;
    const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1e3));
    return { allowed: false, retryAfterSec, remaining: 0 };
  }
  return { allowed: true, remaining: Math.max(0, maxAttempts - existing.length) };
}
function recordAuthAttemptFailure(bucketKey, opts) {
  const now = opts?.nowMs ?? Date.now();
  const windowMs = opts?.windowMs ?? AUTH_RATE_WINDOW_MS;
  const existing = (authAttemptBuckets.get(bucketKey) || []).filter((t) => now - t < windowMs);
  existing.push(now);
  authAttemptBuckets.set(bucketKey, existing);
}
function clearAuthAttemptBucket(bucketKey) {
  authAttemptBuckets.delete(bucketKey);
}

// server/billing.ts
import crypto6 from "node:crypto";
import fs9 from "node:fs/promises";
import path9 from "node:path";
var DATA_ROOT4 = path9.resolve(process.cwd(), "data");
var RATE_LIMITS_PATH = path9.join(DATA_ROOT4, "rate-limits.json");
var writeQueue = Promise.resolve();
function serializeWrite(fn) {
  const next = writeQueue.then(fn, fn);
  writeQueue = next.then(
    () => void 0,
    () => void 0
  );
  return next;
}
function sanitizeSessionId(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim();
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(cleaned)) return null;
  return cleaned;
}
function resolveSessionId(req) {
  const fromHeader = req.headers["x-workspace-session"];
  const fromQuery = req.query.session;
  return sanitizeSessionId(typeof fromHeader === "string" ? fromHeader : fromQuery);
}
function isPaidVeoFlagEnabled() {
  return String(process.env.ALLOW_PAID_GEMINI_VEO || "").toLowerCase() === "true";
}
function isOwnerAuthorized(req) {
  if (!req) return false;
  const expected = String(process.env.OWNER_UNLOCK_TOKEN || "").trim();
  if (expected.length < 8) return false;
  const supplied = String(req.headers["x-owner-unlock-token"] || "").trim();
  if (!supplied) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(supplied, "utf8");
  if (a.length !== b.length) return false;
  return crypto6.timingSafeEqual(a, b);
}
function getGeminiQuotaLimits() {
  const hourly = Math.max(3, Math.min(200, Number(process.env.TESTER_GEMINI_HOURLY_LIMIT) || 18));
  const daily = Math.max(hourly, Math.min(1e3, Number(process.env.TESTER_GEMINI_DAILY_LIMIT) || 45));
  return { hourlyLimit: hourly, dailyLimit: daily };
}
async function readRateLimits() {
  try {
    const raw = await fs9.readFile(RATE_LIMITS_PATH, "utf8");
    const parsed = JSON.parse(raw);
    return {
      buckets: parsed?.buckets && typeof parsed.buckets === "object" ? parsed.buckets : {}
    };
  } catch {
    return { buckets: {} };
  }
}
async function writeRateLimits(store) {
  await fs9.mkdir(DATA_ROOT4, { recursive: true });
  await fs9.writeFile(RATE_LIMITS_PATH, JSON.stringify(store, null, 2));
}
function resolveRateBucketKey(req, ownerKey) {
  const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  const ip = fwd || req.ip || "local";
  return `${ip}:${ownerKey || "shared"}`;
}
async function inspectFreeGeminiQuota(req, ownerKey) {
  const { hourlyLimit, dailyLimit } = getGeminiQuotaLimits();
  if (isOwnerAuthorized(req)) {
    return { hourlyRemaining: hourlyLimit, hourlyLimit, dailyRemaining: dailyLimit, dailyLimit };
  }
  const key = resolveRateBucketKey(req, ownerKey);
  const store = await readRateLimits();
  const now = Date.now();
  const stamps = (store.buckets[key] || []).filter((ts) => now - ts < 864e5);
  const lastHour = stamps.filter((ts) => now - ts < 36e5).length;
  return {
    hourlyRemaining: Math.max(0, hourlyLimit - lastHour),
    hourlyLimit,
    dailyRemaining: Math.max(0, dailyLimit - stamps.length),
    dailyLimit
  };
}
async function consumeFreeGeminiQuota(req, ownerKey, weight = 1, usingPersonalByoGemini = false) {
  if (usingPersonalByoGemini || isOwnerAuthorized(req)) {
    return { ok: true };
  }
  return serializeWrite(async () => {
    const { hourlyLimit, dailyLimit } = getGeminiQuotaLimits();
    const key = resolveRateBucketKey(req, ownerKey);
    const store = await readRateLimits();
    const now = Date.now();
    const stamps = (store.buckets[key] || []).filter((ts) => now - ts < 864e5);
    const lastHourCount = stamps.filter((ts) => now - ts < 36e5).length;
    if (lastHourCount + weight > hourlyLimit) {
      return {
        ok: false,
        error: `Hourly Free-Tier Gemini preview quota (${hourlyLimit}/hr) reached for this session. Add your own Gemini API key in Account Vault or switch to Free Natural Hindi Neural Voice ($0.00) & Documentary FFmpeg ($0.00).`
      };
    }
    if (stamps.length + weight > dailyLimit) {
      return {
        ok: false,
        error: `Daily Free-Tier Gemini preview quota (${dailyLimit}/day) reached. Add your own Gemini API key in Account Vault or use Free Hindi Neural Voice ($0.00) & Documentary FFmpeg ($0.00).`
      };
    }
    for (let i = 0; i < weight; i++) {
      stamps.push(now);
    }
    store.buckets[key] = stamps;
    await writeRateLimits(store);
    return { ok: true };
  });
}
async function evaluatePaidVeoAccess(params) {
  if (params.hasPersonalGeminiKey) {
    return { allowed: true, billedTo: "user_byo_gemini" };
  }
  const flagEnabled = isPaidVeoFlagEnabled();
  const ownerOk = isOwnerAuthorized(params.req);
  if (flagEnabled && ownerOk) {
    return { allowed: true, billedTo: "owner" };
  }
  return {
    allowed: false,
    billedTo: "blocked",
    reason: "Zero-Bill Shield Active ($0.00 developer cost): Server-hosted Gemini Omni / Veo is locked. Sign in with your Email Account and add your own Gemini API key in Integrations to run Veo on your own account, or use Free Documentary FFmpeg / Canvas Animator ($0.00)."
  };
}
async function getBillingProtectionStatus(params) {
  const paidFlag = isPaidVeoFlagEnabled();
  const ownerOk = isOwnerAuthorized(params.req);
  const ownerKey = params.authenticatedUser?.id || params.sessionId;
  const quota = params.req ? await inspectFreeGeminiQuota(params.req, ownerKey) : {
    ...getGeminiQuotaLimits(),
    hourlyRemaining: getGeminiQuotaLimits().hourlyLimit,
    dailyRemaining: getGeminiQuotaLimits().dailyLimit
  };
  return {
    paidVeoLocked: !paidFlag && !params.hasPersonalGeminiKey,
    zeroBillVerified: true,
    sessionIsolated: Boolean(ownerKey),
    sessionIdPreview: params.authenticatedUser ? params.authenticatedUser.email : params.sessionId ? `${params.sessionId.slice(0, 8)}\u2026` : "shared-local",
    authenticatedUser: params.authenticatedUser || null,
    hasPersonalGeminiKey: Boolean(params.hasPersonalGeminiKey),
    personalGeminiMaskedKey: params.personalGeminiMaskedKey || "",
    geminiHourlyRemaining: quota.hourlyRemaining,
    geminiHourlyLimit: quota.hourlyLimit,
    geminiDailyRemaining: quota.dailyRemaining,
    geminiDailyLimit: quota.dailyLimit,
    developerEnvTokensCleared: true,
    ownerUnlockActive: ownerOk,
    freeDatabaseEngine: "Free Server JSON Account & Workspace Store ($0.00 DB cost)"
  };
}

// server/documentaryDirector.ts
import { GoogleGenAI as GoogleGenAI3, ThinkingLevel as ThinkingLevel3, Type as Type3 } from "@google/genai";
function getGeminiClient2(overrideApiKey) {
  const cleaned = typeof overrideApiKey === "string" ? overrideApiKey.trim() : "";
  const key = cleaned || process.env.GEMINI_API_KEY;
  if (!key || !key.trim() || /^MY_/i.test(key.trim())) return null;
  return new GoogleGenAI3({
    apiKey: key.trim(),
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build"
      }
    }
  });
}
function withTimeout2(promise, ms, label = "Timeout") {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label)), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}
function computeDocumentaryTargetSceneCount(totalDurationSec) {
  const sec = Math.max(15, Math.min(120, Math.round(totalDurationSec || 32)));
  if (sec <= 24) return Math.max(5, Math.min(8, Math.round(sec / 3.2)));
  if (sec <= 36) return Math.max(8, Math.min(12, Math.round(sec / 3.1)));
  if (sec <= 52) return Math.max(12, Math.min(16, Math.round(sec / 3.25)));
  return Math.max(15, Math.min(22, Math.round(sec / 3.4)));
}
function segmentNarrationIntoDocumentaryScenes(title, scriptText, totalDurationSec) {
  const cleaned = (scriptText || title || "Documentary visual narrative").replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim();
  const targetCount = computeDocumentaryTargetSceneCount(totalDurationSec);
  let chunks = cleaned.split(/(?<=[।?!]|(?<!\d)\.(?!\d)|[—–;])\s+/).map((s) => s.trim()).filter(Boolean);
  let guard = 0;
  while (chunks.length < targetCount && guard < 24) {
    guard++;
    const longestIdx = chunks.reduce(
      (best, cur, idx, arr) => cur.split(/\s+/).length > arr[best].split(/\s+/).length ? idx : best,
      0
    );
    const longest = chunks[longestIdx];
    const words = longest.split(/\s+/).filter(Boolean);
    if (words.length < 4) break;
    if (longest.includes(",")) {
      const commaParts = longest.split(/(?<=,)\s+/).map((s) => s.trim()).filter(Boolean);
      if (commaParts.length >= 2) {
        const midComma = Math.ceil(commaParts.length / 2);
        const left2 = commaParts.slice(0, midComma).join(" ");
        const right2 = commaParts.slice(midComma).join(" ");
        if (left2 && right2) {
          chunks.splice(longestIdx, 1, left2, right2);
          continue;
        }
      }
    }
    const midWord = Math.ceil(words.length / 2);
    const left = words.slice(0, midWord).join(" ");
    const right = words.slice(midWord).join(" ");
    chunks.splice(longestIdx, 1, left, right);
  }
  while (chunks.length > targetCount && chunks.length > 2) {
    let minPairIdx = 0;
    let minLen = Number.POSITIVE_INFINITY;
    for (let i = 0; i < chunks.length - 1; i++) {
      const combinedLen = chunks[i].length + chunks[i + 1].length;
      if (combinedLen < minLen) {
        minLen = combinedLen;
        minPairIdx = i;
      }
    }
    chunks.splice(minPairIdx, 2, `${chunks[minPairIdx]} ${chunks[minPairIdx + 1]}`.trim());
  }
  if (chunks.length < targetCount) {
    const baseChunks = [...chunks];
    let insertPtr = 0;
    while (chunks.length < targetCount) {
      const donor = baseChunks[insertPtr % baseChunks.length];
      chunks.splice(Math.min(chunks.length, insertPtr * 2 + 1), 0, donor);
      insertPtr++;
    }
  }
  const totalDur = Math.max(12, Number(totalDurationSec) || 32);
  const weights = chunks.map((c) => Math.max(3, c.split(/\s+/).filter(Boolean).length));
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  let cursor = 0;
  return chunks.map((text, idx) => {
    const isLast = idx === chunks.length - 1;
    const rawDur = weights[idx] / totalWeight * totalDur;
    const dur = isLast ? Number(Math.max(1.8, totalDur - cursor).toFixed(2)) : Number(Math.max(2, Math.min(6, rawDur)).toFixed(2));
    const startSec = Number(cursor.toFixed(2));
    const endSec = isLast ? Number(totalDur.toFixed(2)) : Number((cursor + dur).toFixed(2));
    cursor = endSec;
    return {
      narrationText: text,
      startSec,
      endSec,
      durationSec: Number(Math.max(1.8, endSec - startSec).toFixed(2))
    };
  });
}
var DOMAIN_KEYWORD_RULES = [
  {
    pattern: /\b(upi|lending|fintech|bank|banking|loan|credit|payment|rupee|wallet|transaction|economy|market|stock|invest|finance|money)\b|पैसा|बैंक|लोन|पेमेंट|निवेश|बाज़ार/i,
    subject: "Digital finance and mobile commerce",
    keywords: ["smartphone mobile payment", "modern banking finance", "city retail payment"],
    altKeywords: ["financial data screen", "counting money business"],
    category: "Finance & Economy"
  },
  {
    pattern: /\b(india|indian|mumbai|delhi|bengaluru|bangalore|street|bazaar|metro|train|startup)\b|भारत|इंडिया|मुंबई|दिल्ली|बाज़ार/i,
    subject: "Everyday urban life and commerce in India",
    keywords: ["indian street market people", "modern city traffic timelapse", "entrepreneur working shop"],
    altKeywords: ["urban commuters train", "city skyline dusk"],
    category: "World & Society"
  },
  {
    pattern: /\b(space|astronaut|planet|earth|moon|mars|rocket|gravity|orbit|star|universe|cosmos|galaxy|nasa|isro)\b|अंतरिक्ष|चांद|पृथ्वी|रॉकेट|तारे/i,
    subject: "Space exploration and orbital physics",
    keywords: ["astronaut space station earth", "rocket launch flame", "planet earth orbit"],
    altKeywords: ["night sky milky way", "observatory telescope stars"],
    category: "Space & Astronomy"
  },
  {
    pattern: /\b(airport|luggage|baggage|mirror|flight|passenger|travel|wait|psychology|mind|brain|memory|focus|habit|emotion)\b|एयरपोर्ट|दिमाग|मनोविज्ञान|आदत|सोच/i,
    subject: "Human behavior and everyday psychology",
    keywords: ["airport terminal passengers walking", "person thinking window light", "human eye closeup focus"],
    altKeywords: ["busy city crosswalk", "person looking mirror"],
    category: "Psychology & Behavior"
  },
  {
    pattern: /\b(ai|robot|algorithm|code|software|developer|chip|server|data|cyber|machine|neural|science|lab|microscope|experiment)\b|विज्ञान|रिसर्च|लैब|मशीन|डेटा/i,
    subject: "Applied research and technology engineering",
    keywords: ["scientist laboratory microscope", "engineer working server room", "software developer typing"],
    altKeywords: ["microchip circuit macro", "research team discussion"],
    category: "Science & Technology"
  },
  {
    pattern: /\b(office|meeting|manager|boss|sync|laptop|coffee|work|team|comedy|funny|traffic|monday)\b|ऑफिस|मीटिंग|बॉस|काम|ट्रैफिक/i,
    subject: "Modern workplace moments and daily routines",
    keywords: ["office team meeting discussion", "tired worker desk coffee", "busy morning traffic"],
    altKeywords: ["person checking watch", "coworking laptop typing"],
    category: "Workplace & Culture"
  },
  {
    pattern: /\b(climate|forest|river|ocean|mountain|nature|farm|farmer|agriculture|solar|wind|energy|water|rain)\b|प्रकृति|जंगल|नदी|पहाड़|सौर|किसान/i,
    subject: "Environment, climate, and natural systems",
    keywords: ["aerial green forest mist", "solar panels wind turbine", "ocean waves aerial"],
    altKeywords: ["farmer field sunrise", "flowing river valley"],
    category: "Nature & Climate"
  },
  {
    pattern: /\b(history|ancient|empire|war|museum|heritage|monument|architecture|archive|century)\b|इतिहास|प्राचीन|विरासत|इमारत/i,
    subject: "Historical architecture and archival heritage",
    keywords: ["ancient stone monument architecture", "museum gallery exhibition", "old library books archive"],
    altKeywords: ["historic city skyline", "carved temple architecture"],
    category: "History & Heritage"
  }
];
var STOPWORDS = /* @__PURE__ */ new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "have",
  "your",
  "into",
  "over",
  "last",
  "years",
  "year",
  "about",
  "just",
  "like",
  "more",
  "most",
  "very",
  "when",
  "what",
  "why",
  "how",
  "some",
  "many",
  "they",
  "their",
  "there",
  "been",
  "will",
  "would",
  "could",
  "should",
  "every",
  "always",
  "never",
  "really",
  "only",
  "also",
  "rapidly",
  "grown",
  "quickly",
  "today",
  "people",
  "things",
  "first",
  "second"
]);
function inferDocumentarySceneHeuristic(narrationText, title, sceneIndex) {
  const combined = `${narrationText} ${title}`.trim();
  const matchedRules = DOMAIN_KEYWORD_RULES.filter((r) => r.pattern.test(narrationText));
  const primaryRule = matchedRules[sceneIndex % Math.max(1, matchedRules.length)] || DOMAIN_KEYWORD_RULES.find((r) => r.pattern.test(combined));
  const englishTokens = narrationText.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length >= 4 && !STOPWORDS.has(w));
  if (primaryRule) {
    const kw0 = primaryRule.keywords[sceneIndex % primaryRule.keywords.length];
    const kw1 = primaryRule.keywords[(sceneIndex + 1) % primaryRule.keywords.length];
    const concreteQuery = englishTokens.length >= 2 ? `${englishTokens.slice(0, 2).join(" ")} ${kw0.split(" ")[0]}`.trim() : kw0;
    return {
      mainSubject: primaryRule.subject,
      searchKeywords: Array.from(/* @__PURE__ */ new Set([kw0, concreteQuery, kw1])).slice(0, 3),
      alternativeKeywords: primaryRule.altKeywords,
      preferredCategory: primaryRule.category,
      visualRequirement: `Real-world documentary footage illustrating ${primaryRule.subject.toLowerCase()}`,
      transitionType: sceneIndex === 0 ? "fade" : sceneIndex % 4 === 0 ? "dissolve" : "cut"
    };
  }
  const fallbackSubject = englishTokens.slice(0, 3).join(" ") || "urban human documentary";
  const genericBrollAngles = [
    `${fallbackSubject} people action`,
    "city street morning people walking",
    "hands working workshop studio",
    "aerial urban skyline golden hour",
    "documentary interview portrait window light"
  ];
  return {
    mainSubject: fallbackSubject,
    searchKeywords: [
      genericBrollAngles[sceneIndex % genericBrollAngles.length],
      genericBrollAngles[(sceneIndex + 2) % genericBrollAngles.length]
    ],
    alternativeKeywords: ["person walking city street", "aerial landscape daylight"],
    preferredCategory: "Editorial Documentary",
    visualRequirement: `Authentic moving B-roll matching "${narrationText.slice(0, 60)}"`,
    transitionType: sceneIndex === 0 ? "fade" : sceneIndex % 3 === 0 ? "dissolve" : "cut"
  };
}
async function generateScenePlanViaGemini(params) {
  const ai = getGeminiClient2(params.geminiApiKey);
  if (!ai) return null;
  try {
    const prompt = `You are an Emmy-caliber Documentary Visual Director & Film Editor.
Analyze the full script context and each numbered narration beat below, then design visual stock-footage search plans for Pexels & Pixabay video search.

PRODUCTION CONTEXT:
- Title: "${params.title}"
- Spoken Language: ${params.language}
- Target Format: ${params.aspectRatio === "9:16" ? "9:16 vertical short documentary" : params.aspectRatio === "16:9" ? "16:9 widescreen YouTube documentary" : "1:1 square documentary"}
- Genre: ${params.genre || "Documentary"}
- Writing Style: ${params.writingStyle || "Documentary Storytelling"}

STRICT VISUAL DIRECTION RULES:
1. Search for the MEANING of the narration, never literal disconnected words.
2. Prefer real-world human actions, locations, machines, cities, workplaces, faces, hands, nature, or environments \u2014 NEVER use generic glowing AI/matrix/hologram imagery for every scene.
3. Every beat MUST have distinct visual search keywords so adjacent scenes show varied, fresh footage rather than repeating clips.
4. All "searchKeywords" and "alternativeKeywords" MUST be concise 2-4 word ENGLISH queries optimized for Pexels/Pixabay video search (even if narration is Hindi or Hinglish).
5. Return exactly ${params.chunks.length} scene plans matching indices 0..${params.chunks.length - 1}.

NARRATION SCENES:
${params.chunks.map((c, i) => `Scene ${i} (${c.startSec}s\u2013${c.endSec}s): "${c.narrationText}"`).join("\n")}`;
    const resp = await withTimeout2(
      ai.models.generateContent({
        model: "gemini-4-hydrogen",
        contents: prompt,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel3.LOW },
          responseMimeType: "application/json",
          responseSchema: {
            type: Type3.ARRAY,
            items: {
              type: Type3.OBJECT,
              properties: {
                sceneIndex: { type: Type3.INTEGER },
                mainSubject: { type: Type3.STRING },
                searchKeywords: { type: Type3.ARRAY, items: { type: Type3.STRING } },
                alternativeKeywords: { type: Type3.ARRAY, items: { type: Type3.STRING } },
                preferredCategory: { type: Type3.STRING },
                visualRequirement: { type: Type3.STRING },
                transitionType: { type: Type3.STRING }
              },
              required: [
                "sceneIndex",
                "mainSubject",
                "searchKeywords",
                "alternativeKeywords",
                "preferredCategory",
                "visualRequirement",
                "transitionType"
              ]
            }
          }
        }
      }),
      7e3,
      "Documentary visual director Gemini timeout"
    );
    const parsed = JSON.parse((resp.text ?? "[]").trim());
    if (!Array.isArray(parsed) || parsed.length < params.chunks.length) {
      return null;
    }
    return params.chunks.map((_, idx) => {
      const item = parsed.find((x) => Number(x?.sceneIndex) === idx) || parsed[idx];
      const transitionRaw = String(item?.transitionType || "cut").toLowerCase();
      const transitionType = transitionRaw === "dissolve" ? "dissolve" : transitionRaw === "fade" ? "fade" : "cut";
      const searchKeywords = Array.isArray(item?.searchKeywords) ? item.searchKeywords.map((s) => String(s).trim()).filter(Boolean).slice(0, 3) : [];
      const alternativeKeywords = Array.isArray(item?.alternativeKeywords) ? item.alternativeKeywords.map((s) => String(s).trim()).filter(Boolean).slice(0, 3) : [];
      return {
        sceneIndex: idx,
        mainSubject: String(item?.mainSubject || "Documentary scene").slice(0, 80),
        searchKeywords: searchKeywords.length ? searchKeywords : ["city street people walking"],
        alternativeKeywords: alternativeKeywords.length ? alternativeKeywords : ["editorial documentary scene"],
        preferredCategory: String(item?.preferredCategory || "Documentary").slice(0, 48),
        visualRequirement: String(item?.visualRequirement || "Real-world documentary B-roll").slice(0, 120),
        transitionType
      };
    });
  } catch {
    return null;
  }
}
function resolveAvatarInclusionForScene(sceneIndex, totalScenes, placement) {
  if (placement === "no_avatar") {
    return { includeAvatar: false, avatarRole: "none" };
  }
  if (placement === "intro") {
    return sceneIndex === 0 ? { includeAvatar: true, avatarRole: "intro" } : { includeAvatar: false, avatarRole: "none" };
  }
  if (placement === "outro") {
    return sceneIndex === totalScenes - 1 ? { includeAvatar: true, avatarRole: "outro" } : { includeAvatar: false, avatarRole: "none" };
  }
  if (placement === "selected_scenes") {
    if (sceneIndex === 0) return { includeAvatar: true, avatarRole: "intro" };
    if (sceneIndex === totalScenes - 1) return { includeAvatar: true, avatarRole: "outro" };
    if (sceneIndex === Math.floor(totalScenes / 2)) {
      return { includeAvatar: true, avatarRole: "presenter_callout" };
    }
    return { includeAvatar: false, avatarRole: "none" };
  }
  if (sceneIndex === 0) return { includeAvatar: true, avatarRole: "intro" };
  if (sceneIndex === totalScenes - 1) return { includeAvatar: true, avatarRole: "outro" };
  if (sceneIndex % 3 === 0) return { includeAvatar: true, avatarRole: "presenter_callout" };
  return { includeAvatar: false, avatarRole: "none" };
}
async function planDocumentaryProduction(params) {
  const chunks = segmentNarrationIntoDocumentaryScenes(
    params.title,
    params.scriptText,
    params.totalDurationSec
  );
  const geminiScenes = await generateScenePlanViaGemini({
    title: params.title,
    chunks,
    language: params.language,
    aspectRatio: params.aspectRatio,
    genre: params.genre,
    writingStyle: params.writingStyle,
    geminiApiKey: params.geminiApiKey
  });
  const plannerMode = geminiScenes ? "gemini_director" : "heuristic_director";
  const avatarMode = params.avatarPlacement || "no_avatar";
  const usedClipIds = /* @__PURE__ */ new Set();
  const usedCreators = /* @__PURE__ */ new Set();
  const warningSet = /* @__PURE__ */ new Set();
  const scenes = [];
  const scenePlanConfigs = chunks.map((chunk, idx) => {
    const heuristic = inferDocumentarySceneHeuristic(chunk.narrationText, params.title, idx);
    const aiScene = geminiScenes?.[idx];
    const searchKeywords = aiScene?.searchKeywords?.length ? aiScene.searchKeywords : heuristic.searchKeywords;
    const alternativeKeywords = aiScene?.alternativeKeywords?.length ? aiScene.alternativeKeywords : heuristic.alternativeKeywords;
    return {
      chunk,
      idx,
      heuristic,
      aiScene,
      searchKeywords,
      alternativeKeywords,
      allQueries: Array.from(/* @__PURE__ */ new Set([...searchKeywords, ...alternativeKeywords]))
    };
  });
  await prefetchFootageQueries({
    queries: scenePlanConfigs.map((s) => s.searchKeywords[0]).filter(Boolean),
    aspectRatio: params.aspectRatio,
    targetDurationSec: chunks[0]?.durationSec || 4,
    pexelsApiKey: params.pexelsApiKey,
    pixabayApiKey: params.pixabayApiKey,
    cacheRoot: params.cacheRoot,
    fetchFn: params.fetchFn,
    skipDnsCheck: params.skipDnsCheck
  });
  for (const cfg of scenePlanConfigs) {
    const { chunk, idx, heuristic, aiScene, searchKeywords, alternativeKeywords, allQueries } = cfg;
    const searchRes = await searchFootageWithProviderOrder({
      queries: allQueries,
      aspectRatio: params.aspectRatio,
      targetDurationSec: chunk.durationSec,
      pexelsApiKey: params.pexelsApiKey,
      pixabayApiKey: params.pixabayApiKey,
      usedClipIds,
      usedCreators,
      cacheRoot: params.cacheRoot,
      fetchFn: params.fetchFn,
      skipDnsCheck: params.skipDnsCheck
    });
    for (const w of searchRes.warnings) warningSet.add(w);
    const avatarInfo = resolveAvatarInclusionForScene(idx, chunks.length, avatarMode);
    const usedFallback = !searchRes.selected;
    const fallbackReason = usedFallback ? !params.pexelsApiKey && !params.pixabayApiKey ? "No Pexels or Pixabay API key configured; controlled local motion clip fallback will be used." : "Providers returned no matching usable video clips for these keywords." : void 0;
    scenes.push({
      sceneId: `scene_${idx + 1}`,
      sceneIndex: idx,
      narrationText: chunk.narrationText,
      startSec: chunk.startSec,
      endSec: chunk.endSec,
      estimatedDurationSec: chunk.durationSec,
      mainSubject: aiScene?.mainSubject || heuristic.mainSubject,
      searchKeywords,
      alternativeKeywords,
      preferredCategory: aiScene?.preferredCategory || heuristic.preferredCategory,
      visualRequirement: aiScene?.visualRequirement || heuristic.visualRequirement,
      recommendedClipDurationSec: chunk.durationSec,
      transitionType: aiScene?.transitionType || heuristic.transitionType,
      includeAvatar: avatarInfo.includeAvatar,
      avatarRole: avatarInfo.avatarRole,
      selectedClip: searchRes.selected,
      alternativeCandidates: searchRes.alternatives,
      usedFallback,
      fallbackReason
    });
  }
  return {
    title: params.title,
    aspectRatio: params.aspectRatio,
    estimatedTotalSec: Number(
      chunks.reduce((acc, c) => acc + c.durationSec, 0).toFixed(2)
    ),
    sceneCount: scenes.length,
    scenes,
    missingFootageCount: scenes.filter((s) => !s.selectedClip).length,
    providerWarnings: Array.from(warningSet),
    plannerMode,
    credentialsConfigured: {
      pexels: Boolean(params.pexelsApiKey),
      pixabay: Boolean(params.pixabayApiKey)
    }
  };
}
async function swapDocumentarySceneClip(params) {
  const usedClipIds = new Set(params.excludeClipIds || []);
  return searchFootageWithProviderOrder({
    queries: [params.query.trim()],
    aspectRatio: params.aspectRatio,
    targetDurationSec: params.targetDurationSec,
    pexelsApiKey: params.pexelsApiKey,
    pixabayApiKey: params.pixabayApiKey,
    usedClipIds,
    cacheRoot: params.cacheRoot,
    fetchFn: params.fetchFn,
    skipDnsCheck: params.skipDnsCheck
  });
}

// server/providerSecrets.ts
import fs10 from "node:fs/promises";
import path10 from "node:path";
var DEFAULT_SECRETS_FILE = path10.resolve(process.cwd(), "data", "provider-secrets.json");
var vaultWriteQueue = Promise.resolve();
function serializeVaultWrite(fn) {
  const next = vaultWriteQueue.then(fn, fn);
  vaultWriteQueue = next.then(
    () => void 0,
    () => void 0
  );
  return next;
}
function getSecretsFilePath(customFilePath) {
  return customFilePath ? path10.resolve(customFilePath) : DEFAULT_SECRETS_FILE;
}
function normalizeOwnerBucket(ownerKey) {
  if (ownerKey && /^[a-zA-Z0-9_-]{8,64}$/.test(ownerKey)) {
    return ownerKey;
  }
  return "__default__";
}
function maskSecretKey(rawKey) {
  const trimmed = (rawKey || "").trim();
  if (!trimmed) return "";
  if (trimmed.length <= 6) {
    return "\u2022\u2022\u2022\u2022" + trimmed.slice(-2);
  }
  return `\u2022\u2022\u2022\u2022${trimmed.slice(-4)}`;
}
function sanitizeWorkspaceForClient(state) {
  const cloned = structuredClone(state);
  if (Array.isArray(cloned.integrations)) {
    cloned.integrations = cloned.integrations.map((conn) => {
      const rawToken = typeof conn.apiToken === "string" ? conn.apiToken.trim() : "";
      return {
        ...conn,
        apiToken: "",
        hasApiToken: Boolean(rawToken),
        maskedApiToken: rawToken ? maskSecretKey(rawToken) : ""
      };
    });
  }
  if (Array.isArray(cloned.youtubeConnections)) {
    cloned.youtubeConnections = cloned.youtubeConnections.map((yt) => ({
      ...yt,
      encryptedRefreshToken: void 0
    }));
  }
  return cloned;
}
async function readSecretsLedger(customFilePath) {
  const filePath = getSecretsFilePath(customFilePath);
  try {
    const raw = await fs10.readFile(filePath, "utf-8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const out = {};
    for (const [bucketKey, bucketVal] of Object.entries(parsed)) {
      if (!bucketVal || typeof bucketVal !== "object") continue;
      const entry = { ...bucketVal };
      if (entry.geminiApiKey) entry.geminiApiKey = await decryptSecretSafe(entry.geminiApiKey);
      if (entry.pexelsApiKey) entry.pexelsApiKey = await decryptSecretSafe(entry.pexelsApiKey);
      if (entry.pixabayApiKey) entry.pixabayApiKey = await decryptSecretSafe(entry.pixabayApiKey);
      out[bucketKey] = entry;
    }
    return out;
  } catch {
    return {};
  }
}
async function writeSecretsLedger(ledger, customFilePath) {
  const filePath = getSecretsFilePath(customFilePath);
  await fs10.mkdir(path10.dirname(filePath), { recursive: true });
  const encryptedLedger = {};
  for (const [bucketKey, bucketVal] of Object.entries(ledger)) {
    const entry = { ...bucketVal };
    if (entry.geminiApiKey && !isEncryptedSecret(entry.geminiApiKey)) {
      entry.geminiApiKey = await encryptSecretValue(entry.geminiApiKey);
    }
    if (entry.pexelsApiKey && !isEncryptedSecret(entry.pexelsApiKey)) {
      entry.pexelsApiKey = await encryptSecretValue(entry.pexelsApiKey);
    }
    if (entry.pixabayApiKey && !isEncryptedSecret(entry.pixabayApiKey)) {
      entry.pixabayApiKey = await encryptSecretValue(entry.pixabayApiKey);
    }
    encryptedLedger[bucketKey] = entry;
  }
  const tmpPath = `${filePath}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  await fs10.writeFile(tmpPath, JSON.stringify(encryptedLedger, null, 2), { mode: 384 });
  await fs10.rename(tmpPath, filePath);
}
async function resolvePersonalGeminiApiKey(ownerKey, customFilePath) {
  if (!ownerKey) {
    return { apiKey: null, isPersonalByo: false, maskedKey: "" };
  }
  const ledger = await readSecretsLedger(customFilePath);
  const bucket = ledger[normalizeOwnerBucket(ownerKey)];
  const saved = bucket?.geminiApiKey?.trim();
  if (saved) {
    return { apiKey: saved, isPersonalByo: true, maskedKey: maskSecretKey(saved) };
  }
  return { apiKey: null, isPersonalByo: false, maskedKey: "" };
}
async function getPersonalGeminiCredentialStatus(ownerKey, customFilePath) {
  if (!ownerKey) {
    return { configured: false, maskedKey: "", lastTestedAt: null };
  }
  const ledger = await readSecretsLedger(customFilePath);
  const bucket = ledger[normalizeOwnerBucket(ownerKey)];
  const saved = bucket?.geminiApiKey?.trim();
  return {
    configured: Boolean(saved),
    maskedKey: maskSecretKey(saved),
    lastTestedAt: bucket?.geminiTest?.testedAt || null,
    lastTestOk: bucket?.geminiTest?.ok,
    lastTestMessage: bucket?.geminiTest?.message
  };
}
async function setPersonalGeminiApiKey(params) {
  const cleaned = (params.apiKey || "").trim();
  if (cleaned.length > 512) {
    throw new Error("API key exceeds maximum allowed length.");
  }
  return serializeVaultWrite(async () => {
    const ledger = await readSecretsLedger(params.customFilePath);
    const key = normalizeOwnerBucket(params.ownerKey);
    const existing = ledger[key] || { updatedAt: (/* @__PURE__ */ new Date()).toISOString() };
    if (cleaned) {
      existing.geminiApiKey = cleaned;
    } else {
      delete existing.geminiApiKey;
    }
    delete existing.geminiTest;
    existing.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
    ledger[key] = existing;
    await writeSecretsLedger(ledger, params.customFilePath);
    return getPersonalGeminiCredentialStatus(params.ownerKey, params.customFilePath);
  });
}
async function recordPersonalGeminiTestResult(params) {
  return serializeVaultWrite(async () => {
    const ledger = await readSecretsLedger(params.customFilePath);
    const key = normalizeOwnerBucket(params.ownerKey);
    const existing = ledger[key] || { updatedAt: (/* @__PURE__ */ new Date()).toISOString() };
    existing.geminiTest = {
      testedAt: (/* @__PURE__ */ new Date()).toISOString(),
      ok: params.ok,
      message: params.message.slice(0, 240)
    };
    existing.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
    ledger[key] = existing;
    await writeSecretsLedger(ledger, params.customFilePath);
    return getPersonalGeminiCredentialStatus(params.ownerKey, params.customFilePath);
  });
}
async function resolveFootageApiKey(provider, sessionId, customFilePath) {
  const ledger = await readSecretsLedger(customFilePath);
  const bucket = ledger[normalizeOwnerBucket(sessionId)];
  const sessionKey = provider === "pexels" ? bucket?.pexelsApiKey?.trim() : bucket?.pixabayApiKey?.trim();
  if (sessionKey) {
    return { apiKey: sessionKey, source: "session" };
  }
  const envKey = provider === "pexels" ? (process.env.PEXELS_API_KEY || "").trim() : (process.env.PIXABAY_API_KEY || "").trim();
  if (envKey && !/^MY_|^YOUR_/i.test(envKey)) {
    return { apiKey: envKey, source: "env" };
  }
  return { apiKey: null, source: "none" };
}
async function setSessionFootageApiKey(params) {
  const cleaned = (params.apiKey || "").trim();
  if (cleaned.length > 512) {
    throw new Error("API key exceeds maximum allowed length.");
  }
  return serializeVaultWrite(async () => {
    const ledger = await readSecretsLedger(params.customFilePath);
    const key = normalizeOwnerBucket(params.sessionId);
    const existing = ledger[key] || { updatedAt: (/* @__PURE__ */ new Date()).toISOString() };
    if (params.provider === "pexels") {
      if (cleaned) {
        existing.pexelsApiKey = cleaned;
      } else {
        delete existing.pexelsApiKey;
      }
      delete existing.pexelsTest;
    } else {
      if (cleaned) {
        existing.pixabayApiKey = cleaned;
      } else {
        delete existing.pixabayApiKey;
      }
      delete existing.pixabayTest;
    }
    existing.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
    ledger[key] = existing;
    await writeSecretsLedger(ledger, params.customFilePath);
    return getFootageCredentialsSummary(params.sessionId, params.customFilePath);
  });
}
async function recordFootageCredentialTestResult(params) {
  return serializeVaultWrite(async () => {
    const ledger = await readSecretsLedger(params.customFilePath);
    const key = normalizeOwnerBucket(params.sessionId);
    const existing = ledger[key] || { updatedAt: (/* @__PURE__ */ new Date()).toISOString() };
    const testInfo = {
      testedAt: (/* @__PURE__ */ new Date()).toISOString(),
      ok: params.ok,
      message: params.message.slice(0, 240)
    };
    if (params.provider === "pexels") existing.pexelsTest = testInfo;
    else existing.pixabayTest = testInfo;
    existing.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
    ledger[key] = existing;
    await writeSecretsLedger(ledger, params.customFilePath);
    return getFootageCredentialsSummary(params.sessionId, params.customFilePath);
  });
}
async function getFootageCredentialsSummary(sessionId, customFilePath) {
  const ledger = await readSecretsLedger(customFilePath);
  const bucket = ledger[normalizeOwnerBucket(sessionId)];
  const pexelsRes = await resolveFootageApiKey("pexels", sessionId, customFilePath);
  const pixabayRes = await resolveFootageApiKey("pixabay", sessionId, customFilePath);
  const pexels = {
    provider: "pexels",
    configured: Boolean(pexelsRes.apiKey),
    source: pexelsRes.source,
    maskedKey: maskSecretKey(pexelsRes.apiKey),
    lastTestedAt: bucket?.pexelsTest?.testedAt || null,
    lastTestOk: bucket?.pexelsTest?.ok,
    lastTestMessage: bucket?.pexelsTest?.message
  };
  const pixabay = {
    provider: "pixabay",
    configured: Boolean(pixabayRes.apiKey),
    source: pixabayRes.source,
    maskedKey: maskSecretKey(pixabayRes.apiKey),
    lastTestedAt: bucket?.pixabayTest?.testedAt || null,
    lastTestOk: bucket?.pixabayTest?.ok,
    lastTestMessage: bucket?.pixabayTest?.message
  };
  return { pexels, pixabay };
}

// server/documentaryRunner.ts
var ACTIVE_RENDER_JOBS = /* @__PURE__ */ new Map();
var JOB_OWNERS = /* @__PURE__ */ new Map();
var STAGE_META = {
  planning_scenes: { label: "Planning Documentary Scenes", stepIndex: 1, pct: 8 },
  generating_voiceover: { label: "Generating Narration Voiceover", stepIndex: 2, pct: 20 },
  searching_footage: { label: "Searching Pexels & Pixabay Footage", stepIndex: 3, pct: 34 },
  downloading_clips: { label: "Downloading & Validating Video Clips", stepIndex: 4, pct: 50 },
  assembling_video: { label: "Assembling Multi-Clip Timeline", stepIndex: 5, pct: 64 },
  generating_captions: { label: "Generating Dynamic ASS Captions", stepIndex: 6, pct: 74 },
  mixing_audio: { label: "Mixing Narration & Ducked Music Bed", stepIndex: 7, pct: 84 },
  encoding_mp4: { label: "Encoding Final Documentary MP4", stepIndex: 8, pct: 92 },
  validating_output: { label: "Running FFprobe Quality Checks", stepIndex: 9, pct: 97 },
  completed: { label: "Completed", stepIndex: 9, pct: 100 },
  failed: { label: "Failed", stepIndex: 0, pct: 0 }
};
function updateJobProgress(jobId, stage, detail, extra) {
  const prev = ACTIVE_RENDER_JOBS.get(jobId);
  const meta = STAGE_META[stage];
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const next = {
    jobId,
    stage,
    stageLabel: meta.label,
    stepIndex: meta.stepIndex,
    totalSteps: 9,
    pct: meta.pct,
    detail,
    startedAt: prev?.startedAt || now,
    updatedAt: now,
    ...extra
  };
  ACTIVE_RENDER_JOBS.set(jobId, next);
  if (ACTIVE_RENDER_JOBS.size > 40) {
    const oldest = ACTIVE_RENDER_JOBS.keys().next().value;
    if (oldest) {
      ACTIVE_RENDER_JOBS.delete(oldest);
      JOB_OWNERS.delete(oldest);
    }
  }
}
function resolveMode(req) {
  const header = req.headers["x-workspace-mode"];
  const q = req.query.mode;
  if (header === "demo" || q === "demo") return "demo";
  return "live";
}
function resolvePortraitDiskPath(mediaUrl) {
  if (!mediaUrl) return void 0;
  if (mediaUrl.startsWith("/api/media/demo/")) {
    return path11.join(DEMO_ASSETS_DIR, path11.basename(mediaUrl));
  }
  if (mediaUrl.startsWith("/api/media/uploads/")) {
    return path11.join(UPLOADS_DIR, path11.basename(mediaUrl));
  }
  return void 0;
}
function resolveAudioDiskPath(mediaUrl) {
  if (!mediaUrl) return void 0;
  if (mediaUrl.startsWith("/api/media/audio/")) {
    return path11.join(AUDIO_DIR, path11.basename(mediaUrl));
  }
  if (mediaUrl.startsWith("/api/media/uploads/")) {
    return path11.join(UPLOADS_DIR, path11.basename(mediaUrl));
  }
  return void 0;
}
function rescaleScenesToAudioDuration(scenes, actualAudioDurationSec) {
  if (!scenes.length || actualAudioDurationSec <= 2) return scenes;
  const currentTotal = scenes.reduce((s, sc) => s + sc.estimatedDurationSec, 0) || actualAudioDurationSec;
  const scale = actualAudioDurationSec / currentTotal;
  let cursor = 0;
  return scenes.map((sc, idx) => {
    const isLast = idx === scenes.length - 1;
    const rawDur = sc.estimatedDurationSec * scale;
    const dur = isLast ? Number(Math.max(1.4, actualAudioDurationSec - cursor).toFixed(2)) : Number(Math.max(1.4, rawDur).toFixed(2));
    const startSec = Number(cursor.toFixed(2));
    const endSec = isLast ? Number(actualAudioDurationSec.toFixed(2)) : Number((cursor + dur).toFixed(2));
    cursor = endSec;
    return {
      ...sc,
      startSec,
      endSec,
      estimatedDurationSec: Number(Math.max(1.4, endSec - startSec).toFixed(2))
    };
  });
}
async function registerDocumentaryRoutes(app) {
  const clipsStaticDir = path11.join(FOOTAGE_CACHE_ROOT, "clips");
  await fs11.mkdir(clipsStaticDir, { recursive: true });
  app.use("/api/media/footage-cache", async (req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    const authUser = await resolveAuthenticatedAccount(req);
    const hasCookieOrSession = Boolean(authUser || resolveSessionId(req) || req.headers.cookie);
    if (!hasCookieOrSession) {
      return res.status(401).json({ error: "Authentication or active workspace session required." });
    }
    next();
  }, express.static(clipsStaticDir));
  app.get("/api/footage/credentials", async (req, res) => {
    try {
      const authUser = await resolveAuthenticatedAccount(req);
      const ownerKey = resolveAccountOwnerKey(authUser, resolveSessionId(req));
      const summary = await getFootageCredentialsSummary(ownerKey);
      res.json(summary);
    } catch (err) {
      res.status(500).json({ error: err.message || "Failed to read footage credentials." });
    }
  });
  app.put("/api/footage/credentials", async (req, res) => {
    try {
      const authUser = await resolveAuthenticatedAccount(req);
      const ownerKey = resolveAccountOwnerKey(authUser, resolveSessionId(req));
      const provider = req.body?.provider;
      if (provider !== "pexels" && provider !== "pixabay") {
        return res.status(400).json({ error: 'Provider must be "pexels" or "pixabay".' });
      }
      const apiKey = String(req.body?.apiKey || "");
      const summary = await setSessionFootageApiKey({
        sessionId: ownerKey,
        provider,
        apiKey
      });
      const mode = resolveMode(req);
      const state = await readWorkspace(mode, ownerKey);
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || authUser?.displayName || "Creator",
        category: "security",
        action: apiKey.trim() ? `Saved ${provider.toUpperCase()} API Key (Server-Only)` : `Cleared Session ${provider.toUpperCase()} API Key`,
        detail: `Credential updated cleanly in isolated server store (masked).`
      });
      await writeWorkspace(mode, state, ownerKey);
      res.json(summary);
    } catch (err) {
      res.status(400).json({ error: err.message || "Could not update footage API key." });
    }
  });
  app.post("/api/footage/credentials/test", async (req, res) => {
    try {
      const authUser = await resolveAuthenticatedAccount(req);
      const ownerKey = resolveAccountOwnerKey(authUser, resolveSessionId(req));
      const provider = req.body?.provider;
      if (provider !== "pexels" && provider !== "pixabay") {
        return res.status(400).json({ error: 'Provider must be "pexels" or "pixabay".' });
      }
      const candidateRaw = typeof req.body?.apiKey === "string" ? req.body.apiKey.trim() : "";
      let keyToTest = candidateRaw;
      if (!keyToTest) {
        const resolved = await resolveFootageApiKey(provider, ownerKey);
        keyToTest = resolved.apiKey || "";
      }
      if (!keyToTest) {
        return res.status(400).json({
          error: `No ${provider} API key saved in this account/session or server environment.`
        });
      }
      const testRes = await testFootageProviderApiKey({
        provider,
        apiKey: keyToTest
      });
      const summary = await recordFootageCredentialTestResult({
        sessionId: ownerKey,
        provider,
        ok: testRes.ok,
        message: testRes.message
      });
      res.json({
        ok: testRes.ok,
        message: testRes.message,
        credentials: summary
      });
    } catch (err) {
      res.status(500).json({ error: err.message || "Footage API test failed." });
    }
  });
  app.get("/api/footage/cache", async (req, res) => {
    try {
      const authUser = await resolveAuthenticatedAccount(req);
      const ownerKey = resolveAccountOwnerKey(authUser, resolveSessionId(req));
      if (!ownerKey) {
        return res.status(401).json({ error: "Active workspace session or sign-in required." });
      }
      const clips = await listCachedFootageMetadata();
      res.json({ clips });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.delete("/api/footage/cache/:clipId", async (req, res) => {
    try {
      const authUser = await resolveAuthenticatedAccount(req);
      const ownerKey = resolveAccountOwnerKey(authUser, resolveSessionId(req));
      if (!ownerKey) {
        return res.status(401).json({ error: "Sign-in or active session required to remove cached clips." });
      }
      const safeId = req.params.clipId.replace(/[^a-zA-Z0-9_-]/g, "_");
      const deleted = await deleteCachedFootageClip(safeId);
      if (!deleted) return res.status(404).json({ error: "Cached clip not found." });
      res.json({ ok: true, clipId: safeId });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.post("/api/studio/plan-documentary", async (req, res) => {
    try {
      const authUser = await resolveAuthenticatedAccount(req);
      const ownerKey = resolveAccountOwnerKey(authUser, resolveSessionId(req));
      const {
        title,
        scriptText,
        language,
        targetDurationSec,
        aspectRatio,
        avatarPlacement,
        genre,
        writingStyle
      } = req.body;
      const words = String(scriptText || "").trim().split(/\s+/).filter(Boolean).length;
      const dur = Math.max(20, Math.min(120, Number(targetDurationSec) || Math.round(words / 2.2) || 32));
      const pexels = await resolveFootageApiKey("pexels", ownerKey);
      const pixabay = await resolveFootageApiKey("pixabay", ownerKey);
      const personalGemini = await resolvePersonalGeminiApiKey(ownerKey);
      const plan = await planDocumentaryProduction({
        title: (title || "TwinCatch Documentary").trim(),
        scriptText: (scriptText || title || "").trim(),
        language: language || "English",
        totalDurationSec: dur,
        aspectRatio: aspectRatio || "9:16",
        avatarPlacement: avatarPlacement || "no_avatar",
        genre,
        writingStyle,
        pexelsApiKey: pexels.apiKey,
        pixabayApiKey: pixabay.apiKey,
        geminiApiKey: personalGemini.apiKey
      });
      res.json(plan);
    } catch (err) {
      res.status(500).json({ error: err.message || "Documentary planning failed." });
    }
  });
  app.post("/api/studio/swap-scene-clip", async (req, res) => {
    try {
      const authUser = await resolveAuthenticatedAccount(req);
      const ownerKey = resolveAccountOwnerKey(authUser, resolveSessionId(req));
      const { query, aspectRatio, targetDurationSec, excludeClipIds } = req.body;
      if (!query?.trim()) {
        return res.status(400).json({ error: "Search query is required to swap scene footage." });
      }
      const pexels = await resolveFootageApiKey("pexels", ownerKey);
      const pixabay = await resolveFootageApiKey("pixabay", ownerKey);
      const swapped = await swapDocumentarySceneClip({
        query: query.trim(),
        aspectRatio: aspectRatio || "9:16",
        targetDurationSec: Number(targetDurationSec) || 3.5,
        excludeClipIds: Array.isArray(excludeClipIds) ? excludeClipIds : [],
        pexelsApiKey: pexels.apiKey,
        pixabayApiKey: pixabay.apiKey
      });
      res.json(swapped);
    } catch (err) {
      res.status(500).json({ error: err.message || "Could not swap scene clip." });
    }
  });
  app.post("/api/studio/render-documentary", async (req, res) => {
    try {
      const mode = resolveMode(req);
      const authUser = await resolveAuthenticatedAccount(req);
      const ownerKey = resolveAccountOwnerKey(authUser, resolveSessionId(req));
      const state = await readWorkspace(mode, ownerKey);
      const body = req.body;
      const avatarPlacement = body.avatarPlacement || "no_avatar";
      if (avatarPlacement !== "no_avatar" && !state.twin.consent.attested) {
        return res.status(403).json({
          error: 'Biometric likeness consent must be attested in My Digital Twin to overlay your avatar, or keep Avatar Placement set to "No Avatar (Faceless Documentary)".'
        });
      }
      const voiceProvider = body.voiceProvider || "free_hindi_neural";
      if (voiceProvider === "elevenlabs_webhook") {
        const elConn = state.integrations.find((i) => i.id === "elevenlabs_webhook");
        if (!elConn?.endpointUrl || !elConn?.apiToken) {
          return res.status(400).json({
            error: "ElevenLabs Personal Voice Clone requires your own URL and API key in Integrations."
          });
        }
      }
      const jobId = `vid_${crypto7.randomUUID().slice(0, 8)}`;
      JOB_OWNERS.set(jobId, ownerKey || "__shared__");
      updateJobProgress(jobId, "planning_scenes", "Initializing documentary production pipeline");
      void (async () => {
        const startMs = Date.now();
        try {
          const pexelsKey = await resolveFootageApiKey("pexels", ownerKey);
          const pixabayKey = await resolveFootageApiKey("pixabay", ownerKey);
          const personalGemini = await resolvePersonalGeminiApiKey(ownerKey);
          const aspectRatio = body.aspectRatio || "9:16";
          const language = body.language || state.twin.personality.primaryLanguage || "English";
          const title = (body.title || "TwinCatch Documentary").trim();
          const spokenText = (body.scriptText || title).trim();
          const words = spokenText.split(/\s+/).filter(Boolean).length;
          const estDur = Math.max(
            20,
            Math.min(120, Number(body.targetDurationSec) || Math.round(words / 2.2) || 32)
          );
          updateJobProgress(
            jobId,
            "searching_footage",
            "Planning scenes, searching stock footage & generating narration voiceover in parallel",
            { pct: 18 }
          );
          const hasUserPlannedScenes = Array.isArray(body.plannedScenes) && body.plannedScenes.length > 0;
          const planPromise = hasUserPlannedScenes ? Promise.resolve(body.plannedScenes) : planDocumentaryProduction({
            title,
            scriptText: spokenText,
            language,
            totalDurationSec: estDur,
            aspectRatio,
            avatarPlacement,
            genre: body.genre,
            writingStyle: body.writingStyle,
            pexelsApiKey: pexelsKey.apiKey,
            pixabayApiKey: pixabayKey.apiKey,
            geminiApiKey: personalGemini.apiKey
          }).then((plan) => {
            updateJobProgress(
              jobId,
              "searching_footage",
              `Matched ${plan.sceneCount - plan.missingFootageCount}/${plan.sceneCount} documentary clips`,
              { pct: 32 }
            );
            return plan.scenes;
          });
          const voicePromise = (async () => {
            let resolvedAudio = resolveAudioDiskPath(body.auditionAudioUrl);
            if (resolvedAudio) {
              try {
                await fs11.access(resolvedAudio);
              } catch {
                resolvedAudio = void 0;
              }
            }
            let usedByo = false;
            if (!resolvedAudio && spokenText) {
              const wavName = `doc_voice_${Date.now()}_${crypto7.randomUUID().slice(0, 4)}.wav`;
              const wavOut = path11.join(AUDIO_DIR, wavName);
              const persona = state.twin.personality;
              if (voiceProvider === "free_hindi_neural") {
                try {
                  await synthesizeEdgeNeuralSpeechWav({
                    text: spokenText.slice(0, 2200),
                    voiceIdentity: body.voiceIdentity || persona.preferredVoiceId || "en-US-AndrewMultilingualNeural",
                    language,
                    speakingSpeed: Number(body.speakingSpeed) || persona.voicePace || 1.04,
                    prosodyPreset: persona.voiceProsodyPreset || "warm_storyteller",
                    pitchWarmth: persona.voicePitchWarmth || "warm",
                    naturalPauses: persona.naturalPausesEnabled !== false,
                    outputWavPath: wavOut
                  });
                  resolvedAudio = wavOut;
                } catch {
                  const q = await consumeFreeGeminiQuota(req, ownerKey, 1, personalGemini.isPersonalByo);
                  if (!q.ok) throw new Error(q.error);
                  await synthesizeGeminiSpeechWav({
                    text: spokenText.slice(0, 900),
                    provider: "gemini_lite_tts",
                    voiceIdentity: "Charon",
                    language,
                    emotion: body.emotion || "Documentary Editorial",
                    outputWavPath: wavOut,
                    geminiApiKey: personalGemini.apiKey
                  });
                  usedByo = personalGemini.isPersonalByo;
                  resolvedAudio = wavOut;
                }
              } else if (voiceProvider === "gemini_flash_tts" || voiceProvider === "gemini_lite_tts") {
                const q = await consumeFreeGeminiQuota(req, ownerKey, 1, personalGemini.isPersonalByo);
                if (!q.ok) throw new Error(q.error);
                await synthesizeGeminiSpeechWav({
                  text: spokenText.slice(0, 900),
                  provider: voiceProvider,
                  voiceIdentity: body.voiceIdentity || "Charon",
                  language,
                  emotion: body.emotion || "Documentary Editorial",
                  outputWavPath: wavOut,
                  geminiApiKey: personalGemini.apiKey
                });
                usedByo = personalGemini.isPersonalByo;
                resolvedAudio = wavOut;
              } else {
                await synthesizeAmbientStudioWav({
                  durationSec: estDur,
                  outputWavPath: wavOut
                });
                resolvedAudio = wavOut;
              }
            }
            return { audioPath: resolvedAudio, usedByoGeminiAudio: usedByo };
          })();
          const [plannedScenesResult, voiceResult] = await Promise.all([planPromise, voicePromise]);
          let scenes = plannedScenesResult;
          const audioPath = voiceResult.audioPath;
          const actualVoiceCost = 0;
          const usedByoGeminiAudio = voiceResult.usedByoGeminiAudio;
          if (audioPath) {
            const audioDur = await getMediaDurationSec(audioPath);
            if (audioDur >= 3) {
              scenes = rescaleScenesToAudioDuration(scenes, Math.max(audioDur, estDur * 0.85));
            }
          }
          const scenesWithClips = scenes.filter((s) => s.selectedClip).length;
          updateJobProgress(
            jobId,
            "downloading_clips",
            scenesWithClips > 0 ? `Downloading 0/${scenesWithClips} stock video clips...` : "Preparing local motion backgrounds",
            { pct: 36 }
          );
          const clipDiskPaths = new Array(scenes.length);
          const clipDurationsSec = new Array(scenes.length);
          let downloadedCount = 0;
          const dlPhaseStart = Date.now();
          const DL_PHASE_BUDGET_MS = 48e3;
          let nextSceneCursor = 0;
          const dlWorkerCount = Math.min(4, Math.max(1, scenesWithClips));
          await Promise.all(
            Array.from({ length: dlWorkerCount }, async () => {
              while (true) {
                const idx = nextSceneCursor++;
                if (idx >= scenes.length) break;
                const scene = scenes[idx];
                if (!scene.selectedClip) continue;
                const remainingBudget = DL_PHASE_BUDGET_MS - (Date.now() - dlPhaseStart);
                if (remainingBudget < 2500) {
                  scene.usedFallback = true;
                  scene.fallbackReason = "Download phase budget reached; used fast local motion clip.";
                  continue;
                }
                const perClipTimeout = Math.min(12e3, Math.max(4500, remainingBudget));
                let resolved = false;
                try {
                  const dl = await downloadAndCacheFootageClip({
                    candidate: scene.selectedClip,
                    timeoutMs: perClipTimeout
                  });
                  scene.selectedClip.cachedDiskPath = dl.filePath;
                  scene.selectedClip.localStreamUrl = dl.localStreamUrl;
                  clipDiskPaths[idx] = dl.filePath;
                  clipDurationsSec[idx] = dl.durationSec;
                  resolved = true;
                } catch {
                  const alt = scene.alternativeCandidates?.[0];
                  const altBudget = DL_PHASE_BUDGET_MS - (Date.now() - dlPhaseStart);
                  if (alt && altBudget >= 4e3) {
                    try {
                      const dlAlt = await downloadAndCacheFootageClip({
                        candidate: alt,
                        timeoutMs: Math.min(9e3, altBudget)
                      });
                      alt.cachedDiskPath = dlAlt.filePath;
                      alt.localStreamUrl = dlAlt.localStreamUrl;
                      scene.selectedClip = alt;
                      scene.usedFallback = false;
                      clipDiskPaths[idx] = dlAlt.filePath;
                      clipDurationsSec[idx] = dlAlt.durationSec;
                      resolved = true;
                    } catch {
                      resolved = false;
                    }
                  }
                }
                if (!resolved) {
                  scene.usedFallback = true;
                  scene.fallbackReason = "Clip download timed out or failed verification; used fast local fallback.";
                }
                downloadedCount++;
                const dlPct = Math.min(
                  55,
                  36 + Math.round(downloadedCount / Math.max(1, scenesWithClips) * 19)
                );
                updateJobProgress(
                  jobId,
                  "downloading_clips",
                  `Verified ${downloadedCount}/${Math.max(1, scenesWithClips)} stock video clips`,
                  { pct: dlPct }
                );
              }
            })
          );
          let portraitDiskPath;
          let presenterIsVideo = false;
          if (avatarPlacement !== "no_avatar") {
            const explicitAsset = body.portraitAssetId ? state.twin.faceAssets.find((f) => f.id === body.portraitAssetId) || state.assets?.find((a) => a.id === body.portraitAssetId) : void 0;
            const referenceClipAsset = state.twin.faceAssets.find(
              (f) => f.category === "reference_video" || /\.(mp4|mov|webm)$/i.test(f.url)
            );
            const fallbackFaceAsset = state.twin.faceAssets[0];
            const chosen = explicitAsset || referenceClipAsset || fallbackFaceAsset;
            portraitDiskPath = resolvePortraitDiskPath(chosen?.url);
            if (chosen && portraitDiskPath) {
              presenterIsVideo = chosen.mimeType?.startsWith("video/") || /\.(mp4|mov|webm)$/i.test(chosen.url);
            }
          }
          const outVideoName = `${jobId}.mp4`;
          const outThumbName = `${jobId}.jpg`;
          const outVideoPath = path11.join(VIDEOS_DIR, outVideoName);
          const outThumbPath = path11.join(COVERS_DIR, outThumbName);
          const rendered = await renderDocumentaryVideoFFmpeg({
            scenes,
            clipDiskPaths,
            clipDurationsSec,
            portraitDiskPath,
            presenterIsVideo,
            audioPath,
            aspectRatio,
            colorGrade: body.colorGrade || "teal_amber_cinema",
            subtitlesEnabled: body.subtitlesEnabled !== false,
            captionStyle: body.captionStyle || "ass_word_highlight",
            musicMood: body.musicMood || "warm_investigative",
            aiDisclosureWatermark: body.aiDisclosureWatermark !== false,
            watermarkText: state.settings.watermarkText,
            outputVideoPath: outVideoPath,
            outputThumbPath: outThumbPath,
            onStage: (stage, detail, pctOverride) => updateJobProgress(jobId, stage, detail, pctOverride ? { pct: pctOverride } : void 0)
          });
          if (!rendered.quality.passed) {
            throw new Error(`Post-render quality validation failed: ${rendered.quality.notes}`);
          }
          const providersUsed = Array.from(
            new Set(
              scenes.map(
                (s) => s.selectedClip && !s.usedFallback ? s.selectedClip.provider : "local_fallback"
              )
            )
          );
          const processingMs = Date.now() - startMs;
          const job = {
            id: jobId,
            title,
            scriptId: body.scriptId,
            trendTopic: body.trendTopic || title,
            qualityTier: body.qualityTier || "local_free",
            voiceProvider,
            voiceIdentity: body.voiceIdentity || "en-US-AndrewMultilingualNeural",
            visualProvider: "ffmpeg_documentary",
            aspectRatio,
            format: body.format || "Educational",
            language,
            emotion: body.emotion || "Documentary Editorial",
            framing: "Medium Editorial",
            backgroundStyle: "Documentary Real Footage",
            presenterMode: avatarPlacement === "no_avatar" ? "faceless_broll" : "twin_owner",
            productionStyle: "story_cinema",
            colorGrade: body.colorGrade || "teal_amber_cinema",
            wardrobeNote: "Documentary",
            speakingSpeed: Number(body.speakingSpeed) || 1.04,
            voiceIntensity: "Balanced",
            subtitlesEnabled: body.subtitlesEnabled !== false,
            aiDisclosureWatermark: body.aiDisclosureWatermark !== false,
            estimatedCostUsd: actualVoiceCost,
            actualCostUsd: actualVoiceCost,
            approvedPaidCharge: false,
            costBilledTo: usedByoGeminiAudio ? "user_byo_gemini" : "free",
            durationSec: rendered.durationSec,
            processingMs,
            status: "completed",
            reviewStatus: "pending",
            videoUrl: `/api/media/videos/${outVideoName}`,
            thumbnailUrl: `/api/media/covers/${outThumbName}`,
            audioUrl: audioPath ? `/api/media/audio/${path11.basename(audioPath)}` : void 0,
            provenanceNote: `Documentary Engine \xB7 ${rendered.realFootageSceneCount}/${scenes.length} Real Stock Clips (${providersUsed.join(", ")}) \xB7 ASS Captions ($0.00)`,
            qualityValidation: rendered.quality,
            documentarySummary: {
              sceneCount: scenes.length,
              realFootageSceneCount: rendered.realFootageSceneCount,
              fallbackSceneCount: rendered.fallbackSceneCount,
              avatarPlacement,
              musicMood: body.musicMood || "warm_investigative",
              captionStyle: body.captionStyle || "ass_word_highlight",
              providersUsed
            },
            createdAt: (/* @__PURE__ */ new Date()).toISOString()
          };
          const latestState = await readWorkspace(mode, ownerKey);
          latestState.videos.unshift(job);
          appendAuditLog(latestState, {
            actor: latestState.twin.personality.creatorName || authUser?.displayName || "Creator",
            category: "render",
            action: `Rendered Documentary ${aspectRatio} MP4`,
            detail: `${title} \xB7 ${rendered.realFootageSceneCount}/${scenes.length} moving clips \xB7 ${rendered.durationSec}s \xB7 ${rendered.quality.notes}`,
            costImpactUsd: actualVoiceCost
          });
          const savedWorkspace = await writeWorkspace(mode, latestState, ownerKey);
          updateJobProgress(jobId, "completed", "Documentary MP4 ready for playback", {
            video: job,
            workspace: sanitizeWorkspaceForClient(savedWorkspace)
          });
        } catch (err) {
          updateJobProgress(jobId, "failed", err?.message || "Documentary render failed", {
            error: err?.message || "Documentary render failed"
          });
        }
      })();
      res.status(202).json({
        jobId,
        progress: ACTIVE_RENDER_JOBS.get(jobId)
      });
    } catch (err) {
      res.status(500).json({ error: err.message || "Could not start documentary render." });
    }
  });
  app.get("/api/studio/render-jobs/:jobId", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const job = ACTIVE_RENDER_JOBS.get(req.params.jobId);
    if (!job) {
      return res.status(404).json({ error: "Render job not found or expired." });
    }
    const authUser = await resolveAuthenticatedAccount(req);
    const callerOwner = resolveAccountOwnerKey(authUser, resolveSessionId(req)) || "__shared__";
    const jobOwner = JOB_OWNERS.get(req.params.jobId) || "__shared__";
    if (jobOwner !== callerOwner) {
      return res.status(403).json({ error: "You do not have permission to inspect this render job." });
    }
    res.json(job);
  });
}

// server/youtube.ts
import crypto8 from "node:crypto";
import fs12 from "node:fs/promises";
var YOUTUBE_SCOPE_READONLY = "https://www.googleapis.com/auth/youtube.readonly";
var YOUTUBE_SCOPE_UPLOAD = "https://www.googleapis.com/auth/youtube.upload";
var YOUTUBE_DAILY_FREE_QUOTA_LIMIT = 1e4;
var YOUTUBE_COST_CHANNELS_LIST = 1;
var YOUTUBE_COST_VIDEOS_INSERT = 1600;
var YOUTUBE_COST_THUMBNAILS_SET = 50;
var YOUTUBE_UPLOAD_CHUNK_BYTES = 1024 * 1024;
var defaultGoogleFetch = async (url, init = {}) => {
  const parsed = await validateSafeOutboundUrl(url, { requireHttps: true });
  const host = parsed.hostname.toLowerCase();
  const isGoogleHost = host === "googleapis.com" || host.endsWith(".googleapis.com") || host === "accounts.google.com" || host === "oauth2.googleapis.com";
  if (!isGoogleHost) {
    throw new Error(`Blocked non-Google outbound endpoint for YouTube operation: ${host}`);
  }
  return fetch(parsed.toString(), {
    ...init,
    redirect: "manual",
    signal: init.signal || AbortSignal.timeout(45e3)
  });
};
var YOUTUBE_CATEGORIES = [
  { id: "22", name: "People & Blogs" },
  { id: "28", name: "Science & Technology" },
  { id: "27", name: "Education" },
  { id: "24", name: "Entertainment" },
  { id: "23", name: "Comedy" },
  { id: "26", name: "Howto & Style" },
  { id: "1", name: "Film & Animation" },
  { id: "25", name: "News & Politics" },
  { id: "10", name: "Music" },
  { id: "20", name: "Gaming" },
  { id: "17", name: "Sports" }
];
var YouTubeApiError = class extends Error {
  constructor(message, statusCode = 400, code = "UPLOAD_FAILED") {
    super(message);
    this.name = "YouTubeApiError";
    this.statusCode = statusCode;
    this.code = code;
  }
};
function getUtcDateKey(now = /* @__PURE__ */ new Date()) {
  return now.toISOString().slice(0, 10);
}
function normalizeYouTubeQuota(state) {
  const today = getUtcDateKey();
  const current = state.youtubeQuotaDailyUsed;
  const units = current && current.dateUtc === today ? Math.max(0, Number(current.units) || 0) : 0;
  state.youtubeQuotaDailyUsed = { dateUtc: today, units };
  const remaining = Math.max(0, YOUTUBE_DAILY_FREE_QUOTA_LIMIT - units);
  return {
    dateUtc: today,
    units,
    limit: YOUTUBE_DAILY_FREE_QUOTA_LIMIT,
    remaining,
    uploadsRemainingApprox: Math.floor(remaining / YOUTUBE_COST_VIDEOS_INSERT)
  };
}
function recordYouTubeQuotaUsage(state, addedUnits) {
  const q = normalizeYouTubeQuota(state);
  const nextUnits = q.units + Math.max(0, Math.round(addedUnits));
  state.youtubeQuotaDailyUsed = { dateUtc: q.dateUtc, units: nextUnits };
  const remaining = Math.max(0, YOUTUBE_DAILY_FREE_QUOTA_LIMIT - nextUnits);
  return {
    dateUtc: q.dateUtc,
    units: nextUnits,
    limit: YOUTUBE_DAILY_FREE_QUOTA_LIMIT,
    remaining,
    uploadsRemainingApprox: Math.floor(remaining / YOUTUBE_COST_VIDEOS_INSERT)
  };
}
function ensureYouTubeQuotaAvailable(state, requiredUnits) {
  const q = normalizeYouTubeQuota(state);
  if (q.units + requiredUnits > YOUTUBE_DAILY_FREE_QUOTA_LIMIT) {
    return {
      ok: false,
      error: `Free daily YouTube Data API v3 quota (${q.units}/${YOUTUBE_DAILY_FREE_QUOTA_LIMIT} units used today) is insufficient for this ${requiredUnits}-unit operation. Quota resets daily at midnight Pacific/UTC without any paid charges.`
    };
  }
  return { ok: true };
}
function classifyGoogleErrorResponse(status, bodyText) {
  let reason = "";
  let message = bodyText.slice(0, 240);
  try {
    const parsed = JSON.parse(bodyText);
    const errObj = parsed?.error;
    if (errObj) {
      message = errObj.message || message;
      reason = errObj.errors?.[0]?.reason || "";
    }
  } catch {
  }
  if (reason === "quotaExceeded" || reason === "dailyLimitExceeded" || reason === "uploadLimitExceeded" || /quota/i.test(message)) {
    return new YouTubeApiError(
      `YouTube API free daily quota exhausted or upload limit reached (${reason || status}). Wait until Google resets your free quota rather than purchasing paid quota. Details: ${message}`,
      429,
      "QUOTA_EXCEEDED"
    );
  }
  if (status === 401 || /invalid_token|unauthorized|credentials/i.test(message)) {
    return new YouTubeApiError(
      "YouTube Google OAuth session expired or was revoked. Click Connect YouTube to re-authorize.",
      401,
      "TOKEN_EXPIRED"
    );
  }
  if (status === 403 || reason === "insufficientPermissions" || reason === "forbidden") {
    return new YouTubeApiError(
      `YouTube API permission denied (${reason || "403"}): ${message || "Ensure YouTube Data API v3 is enabled and required permission scope was approved."}`,
      403,
      "PERMISSION_REVOKED"
    );
  }
  return new YouTubeApiError(
    `YouTube API error (HTTP ${status}): ${message || "Request failed."}`,
    status >= 400 && status < 600 ? status : 502,
    "UPLOAD_FAILED"
  );
}
async function verifyYouTubeChannelFromAccessToken(accessToken, fetchFn = defaultGoogleFetch) {
  const token = (accessToken || "").trim();
  if (!token || token.length < 16) {
    throw new YouTubeApiError("Missing or invalid Google OAuth access token.", 401, "TOKEN_EXPIRED");
  }
  const resp = await fetchFn(
    "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true",
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json"
      }
    }
  );
  const text = await resp.text().catch(() => "");
  if (!resp.ok) {
    throw classifyGoogleErrorResponse(resp.status, text);
  }
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    throw new YouTubeApiError("Invalid JSON received from YouTube channels API.", 502, "UPLOAD_FAILED");
  }
  const item = Array.isArray(data?.items) ? data.items[0] : null;
  if (!item?.id) {
    throw new YouTubeApiError(
      "No YouTube channel found on this Google account. Create or switch to a Google account with an active YouTube channel, then try again.",
      404,
      "NO_CHANNEL"
    );
  }
  const snippet = item.snippet || {};
  const thumb = snippet.thumbnails?.medium?.url || snippet.thumbnails?.default?.url || snippet.thumbnails?.high?.url || void 0;
  return {
    channelId: String(item.id),
    channelTitle: String(snippet.title || "YouTube Channel").slice(0, 120),
    channelHandle: typeof snippet.customUrl === "string" ? snippet.customUrl : void 0,
    thumbnailUrl: typeof thumb === "string" ? thumb : void 0
  };
}
function getBackendOAuthConfig() {
  const clientId = (process.env.GOOGLE_OAUTH_CLIENT_ID || "").trim();
  const clientSecret = (process.env.GOOGLE_OAUTH_CLIENT_SECRET || "").trim();
  const appUrl = (process.env.APP_URL || "").trim().replace(/\/+$/, "");
  const redirectUri = appUrl ? `${appUrl}/api/integrations/youtube/oauth/callback` : "";
  return {
    enabled: Boolean(clientId && clientSecret && redirectUri && !/^MY_|^YOUR_/i.test(appUrl)),
    clientId,
    clientSecret,
    redirectUri
  };
}
async function exchangeBackendOAuthCode(code, fetchFn = defaultGoogleFetch) {
  const cfg = getBackendOAuthConfig();
  if (!cfg.enabled) {
    throw new YouTubeApiError("Backend Google OAuth client credentials are not configured.", 400, "INVALID_INPUT");
  }
  const params = new URLSearchParams({
    code,
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    redirect_uri: cfg.redirectUri,
    grant_type: "authorization_code"
  });
  const resp = await fetchFn("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString()
  });
  const text = await resp.text().catch(() => "");
  if (!resp.ok) {
    throw classifyGoogleErrorResponse(resp.status, text);
  }
  const parsed = JSON.parse(text);
  const accessToken = String(parsed.access_token || "").trim();
  if (!accessToken) {
    throw new YouTubeApiError("Google OAuth token response did not contain an access token.", 502, "UPLOAD_FAILED");
  }
  const refreshToken = typeof parsed.refresh_token === "string" ? parsed.refresh_token.trim() : void 0;
  const scopes = typeof parsed.scope === "string" ? parsed.scope.split(/\s+/).filter(Boolean) : [YOUTUBE_SCOPE_READONLY];
  return { accessToken, refreshToken, scopes };
}
async function refreshBackendYouTubeAccessToken(connection, fetchFn = defaultGoogleFetch) {
  if (!connection.encryptedRefreshToken) return null;
  const cfg = getBackendOAuthConfig();
  if (!cfg.enabled) return null;
  const refreshToken = await decryptSecretSafe(connection.encryptedRefreshToken);
  if (!refreshToken) return null;
  const params = new URLSearchParams({
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token"
  });
  const resp = await fetchFn("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString()
  });
  const text = await resp.text().catch(() => "");
  if (!resp.ok) {
    throw classifyGoogleErrorResponse(resp.status, text);
  }
  const parsed = JSON.parse(text);
  return typeof parsed.access_token === "string" && parsed.access_token.trim() ? parsed.access_token.trim() : null;
}
async function revokeGoogleOAuthTokenBestEffort(token, fetchFn = defaultGoogleFetch) {
  const clean = (token || "").trim();
  if (!clean) return;
  try {
    await fetchFn(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(clean)}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" }
    });
  } catch {
  }
}
async function encryptYouTubeRefreshToken(rawToken) {
  const clean = (rawToken || "").trim();
  if (!clean) return void 0;
  return encryptSecretValue(clean);
}
async function validateYouTubePublishInput(params) {
  const { state, body, resolveVideoDiskPath, resolveCoverDiskPath } = params;
  if (body.explicitUserConfirmation !== true) {
    throw new YouTubeApiError(
      "Explicit confirmation is required before publishing to YouTube. Review your metadata and confirm publishing.",
      400,
      "INVALID_INPUT"
    );
  }
  const videoId = String(body.videoId || "").trim();
  const video = state.videos.find((v) => v.id === videoId);
  if (!video) {
    throw new YouTubeApiError("Selected video was not found in your library.", 404, "INVALID_INPUT");
  }
  if (video.status !== "completed" || !video.qualityValidation?.passed) {
    throw new YouTubeApiError(
      "YouTube upload blocked: Only videos that have passed REALM Quality Validation (QC PASS) can be published to YouTube.",
      400,
      "QC_REQUIRED"
    );
  }
  const videoDiskPath = resolveVideoDiskPath(video.videoUrl);
  if (!videoDiskPath) {
    throw new YouTubeApiError("Video MP4 asset path is not available on server storage.", 400, "INVALID_INPUT");
  }
  let statSize = 0;
  try {
    const st = await fs12.stat(videoDiskPath);
    statSize = st.size;
  } catch {
    throw new YouTubeApiError("Rendered MP4 file could not be read on disk.", 404, "INVALID_INPUT");
  }
  if (statSize <= 0) {
    throw new YouTubeApiError("Rendered MP4 file is empty and cannot be uploaded.", 400, "INVALID_INPUT");
  }
  const connections = state.youtubeConnections || [];
  const requestedChannelId = String(body.channelId || "").trim();
  const connection = (requestedChannelId ? connections.find((c) => c.channelId === requestedChannelId || c.id === requestedChannelId) : connections.find((c) => c.status === "connected")) || null;
  if (!connection) {
    throw new YouTubeApiError(
      "No connected YouTube channel selected. Open Integrations -> YouTube and connect your channel first.",
      400,
      "NO_CHANNEL"
    );
  }
  if (connection.status === "revoked" || connection.status === "disconnected") {
    throw new YouTubeApiError(
      `YouTube channel "${connection.channelTitle}" is ${connection.status}. Reconnect your Google account first.`,
      401,
      "PERMISSION_REVOKED"
    );
  }
  const rawTitle = String(body.title ?? video.title ?? "").trim();
  if (!rawTitle) {
    throw new YouTubeApiError("Video title is required before publishing to YouTube.", 400, "INVALID_INPUT");
  }
  const title = rawTitle.slice(0, 100);
  const description = String(body.description ?? "").trim().slice(0, 5e3);
  const tagsRaw = Array.isArray(body.tags) ? body.tags : String(body.tags || "").split(",").map((t) => t.trim());
  const tags = tagsRaw.map((t) => String(t || "").trim().replace(/^#/, "").slice(0, 60)).filter(Boolean).slice(0, 30);
  const validCategoryIds = new Set(YOUTUBE_CATEGORIES.map((c) => c.id));
  const categoryId = validCategoryIds.has(String(body.categoryId || "")) ? String(body.categoryId) : "22";
  const rawVis = String(body.visibility || "private").trim().toLowerCase();
  const visibility = rawVis === "public" || rawVis === "unlisted" || rawVis === "private" ? rawVis : "private";
  const madeForKids = Boolean(body.madeForKids);
  let publishAt;
  if (typeof body.publishAt === "string" && body.publishAt.trim()) {
    const parsedDate = new Date(body.publishAt.trim());
    if (Number.isNaN(parsedDate.getTime())) {
      throw new YouTubeApiError("Scheduled publishAt timestamp is invalid.", 400, "INVALID_INPUT");
    }
    if (visibility !== "private") {
      throw new YouTubeApiError(
        "YouTube scheduled publishing requires visibility to remain Private until the scheduled publish time.",
        400,
        "INVALID_INPUT"
      );
    }
    publishAt = parsedDate.toISOString();
  }
  const thumbUrlCandidate = typeof body.thumbnailUrl === "string" && body.thumbnailUrl.trim() ? body.thumbnailUrl.trim() : video.thumbnailUrl;
  const thumbnailDiskPath = thumbUrlCandidate ? resolveCoverDiskPath(thumbUrlCandidate) || void 0 : void 0;
  const idempotencyKey = typeof body.idempotencyKey === "string" && /^[a-zA-Z0-9._-]{8,80}$/.test(body.idempotencyKey.trim()) ? body.idempotencyKey.trim() : `yt_${crypto8.randomUUID().slice(0, 16)}`;
  return {
    video,
    videoDiskPath,
    totalBytes: statSize,
    connection,
    title,
    description,
    tags,
    categoryId,
    visibility,
    madeForKids,
    publishAt,
    thumbnailUrl: thumbUrlCandidate,
    thumbnailDiskPath,
    idempotencyKey
  };
}
function parseUploadedRangeEnd(rangeHeader) {
  if (!rangeHeader) return null;
  const match = /bytes=0-(\d+)/i.exec(rangeHeader.trim());
  if (!match) return null;
  const endByte = Number(match[1]);
  return Number.isFinite(endByte) && endByte >= 0 ? endByte + 1 : null;
}
async function checkResumableSessionOffset(params) {
  const fetchFn = params.fetchFn || defaultGoogleFetch;
  const resp = await fetchFn(params.resumableUploadUri, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
      "Content-Length": "0",
      "Content-Range": `bytes */${params.totalBytes}`
    }
  });
  if (resp.status === 200 || resp.status === 201) {
    const json = await resp.json().catch(() => ({}));
    if (json?.id) {
      return { state: "completed", youtubeVideoId: String(json.id) };
    }
  }
  if (resp.status === 308) {
    const uploaded = parseUploadedRangeEnd(resp.headers.get("range")) ?? 0;
    return { state: "incomplete", bytesUploaded: Math.min(uploaded, params.totalBytes) };
  }
  if (resp.status === 404 || resp.status === 410) {
    return { state: "expired" };
  }
  const errText = await resp.text().catch(() => "");
  throw classifyGoogleErrorResponse(resp.status, errText);
}
async function initiateYouTubeResumableSession(params) {
  const fetchFn = params.fetchFn || defaultGoogleFetch;
  const { session, accessToken } = params;
  const metadata = {
    snippet: {
      title: session.title,
      description: session.description,
      tags: session.tags,
      categoryId: session.categoryId || "22"
    },
    status: {
      privacyStatus: session.visibility || "private",
      selfDeclaredMadeForKids: Boolean(session.madeForKids),
      ...session.visibility === "private" && session.publishAt ? { publishAt: session.publishAt } : {}
    }
  };
  const resp = await fetchFn(
    "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Length": String(session.totalBytes),
        "X-Upload-Content-Type": "video/mp4"
      },
      body: JSON.stringify(metadata)
    }
  );
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw classifyGoogleErrorResponse(resp.status, text);
  }
  const location = (resp.headers.get("location") || "").trim();
  if (!location || !/^https:\/\//i.test(location)) {
    throw new YouTubeApiError(
      "YouTube API did not return a valid resumable upload session URI.",
      502,
      "UPLOAD_FAILED"
    );
  }
  return location;
}
async function uploadThumbnailToYouTube(params) {
  const fetchFn = params.fetchFn || defaultGoogleFetch;
  let bytes;
  try {
    bytes = await fs12.readFile(params.thumbnailDiskPath);
  } catch {
    return { ok: false, warning: "Thumbnail file missing on disk; video published without custom thumbnail." };
  }
  if (!bytes.length) {
    return { ok: false, warning: "Thumbnail file empty; video published without custom thumbnail." };
  }
  const mimeType = /\.png$/i.test(params.thumbnailDiskPath) ? "image/png" : "image/jpeg";
  const url = `https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(
    params.youtubeVideoId
  )}&uploadType=media`;
  const resp = await fetchFn(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
      "Content-Type": mimeType,
      "Content-Length": String(bytes.length)
    },
    body: new Uint8Array(bytes)
  });
  if (resp.ok) {
    return { ok: true };
  }
  const text = await resp.text().catch(() => "");
  if (resp.status === 403) {
    return {
      ok: false,
      warning: "Video uploaded successfully, but YouTube skipped setting a custom thumbnail (channel may require YouTube phone verification for custom thumbnails)."
    };
  }
  return {
    ok: false,
    warning: `Video uploaded successfully, but thumbnail upload returned HTTP ${resp.status}: ${text.slice(0, 120)}`
  };
}
async function executeYouTubeResumableUpload(params) {
  const fetchFn = params.fetchFn || defaultGoogleFetch;
  const chunkSize = Math.max(256 * 1024, params.chunkSizeBytes || YOUTUBE_UPLOAD_CHUNK_BYTES);
  const session = params.session;
  const emitProgress = async () => {
    session.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
    if (params.onProgress) {
      await params.onProgress({ ...session });
    }
  };
  if (session.youtubeVideoId) {
    session.status = "published";
    session.progressPct = 100;
    session.bytesUploaded = session.totalBytes;
    session.youtubeWatchUrl = session.youtubeWatchUrl || `https://youtu.be/${session.youtubeVideoId}`;
    await emitProgress();
    return { session };
  }
  let offset = 0;
  if (session.resumableUploadUri) {
    session.status = "reconciling";
    await emitProgress();
    const recon = await checkResumableSessionOffset({
      resumableUploadUri: session.resumableUploadUri,
      totalBytes: session.totalBytes,
      accessToken: params.accessToken,
      fetchFn
    });
    if (recon.state === "completed") {
      session.youtubeVideoId = recon.youtubeVideoId;
      session.youtubeWatchUrl = `https://youtu.be/${recon.youtubeVideoId}`;
      session.bytesUploaded = session.totalBytes;
      session.progressPct = 100;
      session.status = "published";
      session.publishedAt = session.publishedAt || (/* @__PURE__ */ new Date()).toISOString();
      session.error = void 0;
      await emitProgress();
      return { session };
    }
    if (recon.state === "incomplete") {
      offset = recon.bytesUploaded;
      session.bytesUploaded = offset;
      session.progressPct = Math.min(99, Math.round(offset / session.totalBytes * 100));
    } else {
      session.resumableUploadUri = void 0;
      offset = 0;
    }
  }
  if (!session.resumableUploadUri) {
    session.resumableUploadUri = await initiateYouTubeResumableSession({
      session,
      accessToken: params.accessToken,
      fetchFn
    });
    if (params.onQuotaUnits) {
      await params.onQuotaUnits(YOUTUBE_COST_VIDEOS_INSERT);
    }
    session.quotaUnitsEstimated = (session.quotaUnitsEstimated || 0) + YOUTUBE_COST_VIDEOS_INSERT;
  }
  session.status = "uploading";
  await emitProgress();
  const fileHandle = await fs12.open(params.videoDiskPath, "r");
  try {
    while (offset < session.totalBytes) {
      const remaining = session.totalBytes - offset;
      const toRead = Math.min(chunkSize, remaining);
      const buffer = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await fileHandle.read(buffer, 0, toRead, offset);
      if (bytesRead <= 0) {
        throw new YouTubeApiError("Unexpected EOF while reading MP4 file for upload.", 500, "UPLOAD_FAILED");
      }
      const slice = bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead);
      const rangeEnd = offset + bytesRead - 1;
      const resp = await fetchFn(session.resumableUploadUri, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          "Content-Type": "video/mp4",
          "Content-Length": String(bytesRead),
          "Content-Range": `bytes ${offset}-${rangeEnd}/${session.totalBytes}`
        },
        body: new Uint8Array(slice)
      });
      if (resp.status === 200 || resp.status === 201) {
        const json = await resp.json().catch(() => ({}));
        if (!json?.id) {
          throw new YouTubeApiError(
            "YouTube upload completed HTTP 200 without returning a video ID.",
            502,
            "UPLOAD_FAILED"
          );
        }
        session.youtubeVideoId = String(json.id);
        session.youtubeWatchUrl = `https://youtu.be/${session.youtubeVideoId}`;
        session.bytesUploaded = session.totalBytes;
        session.progressPct = 100;
        session.status = "published";
        session.publishedAt = (/* @__PURE__ */ new Date()).toISOString();
        session.error = void 0;
        let thumbnailWarning;
        if (params.thumbnailDiskPath) {
          const thumbRes = await uploadThumbnailToYouTube({
            youtubeVideoId: session.youtubeVideoId,
            thumbnailDiskPath: params.thumbnailDiskPath,
            accessToken: params.accessToken,
            fetchFn
          });
          if (thumbRes.ok) {
            if (params.onQuotaUnits) {
              await params.onQuotaUnits(YOUTUBE_COST_THUMBNAILS_SET);
            }
            session.quotaUnitsEstimated += YOUTUBE_COST_THUMBNAILS_SET;
          } else if (thumbRes.warning) {
            thumbnailWarning = thumbRes.warning;
          }
        }
        await emitProgress();
        return { session, thumbnailWarning };
      }
      if (resp.status === 308) {
        const confirmedOffset = parseUploadedRangeEnd(resp.headers.get("range"));
        offset = confirmedOffset !== null ? confirmedOffset : offset + bytesRead;
        session.bytesUploaded = Math.min(offset, session.totalBytes);
        session.progressPct = Math.min(99, Math.round(session.bytesUploaded / session.totalBytes * 100));
        await emitProgress();
        continue;
      }
      const errText = await resp.text().catch(() => "");
      throw classifyGoogleErrorResponse(resp.status, errText);
    }
  } finally {
    await fileHandle.close();
  }
  throw new YouTubeApiError(
    "Upload finished streaming bytes without receiving YouTube video confirmation. Use Retry Safely to reconcile.",
    502,
    "UPLOAD_FAILED"
  );
}
function getYouTubeSetupGuide() {
  return {
    freeQuotaDailyLimit: YOUTUBE_DAILY_FREE_QUOTA_LIMIT,
    uploadUnitCost: YOUTUBE_COST_VIDEOS_INSERT,
    thumbnailUnitCost: YOUTUBE_COST_THUMBNAILS_SET,
    channelCheckUnitCost: YOUTUBE_COST_CHANNELS_LIST,
    steps: [
      {
        title: "1. Enable YouTube Data API v3 (Free Tier)",
        detail: 'In Google Cloud Console (APIs & Services -> Library), confirm "YouTube Data API v3" is Enabled on your project. Google includes 10,000 free quota units per day (~6 direct uploads/day at 1,600 units each) with $0.00 billing.'
      },
      {
        title: "2. OAuth Consent Screen & Test Users",
        detail: "While your OAuth app is in Testing mode, add your Google account email under Google Auth Platform -> Audience -> Test users so Google Sign-In approves your channel immediately."
      },
      {
        title: "3. Connect & Upload Safely",
        detail: 'Click "Connect YouTube" using one-click Google Sign-In (starts with read-only scope). Upload permission is requested only when you confirm publishing a QC PASS video.'
      }
    ]
  };
}

// server.ts
var RUNTIME_WEBHOOK_FALLBACK_KEY = crypto9.randomBytes(32).toString("hex");
var YT_OAUTH_STATE_COOKIE = "realm_yt_oauth_state";
var activeYouTubeUploads = /* @__PURE__ */ new Map();
var META_ID_REGEX = /^[a-zA-Z0-9._-]{3,80}$/;
var INTERNAL_CONNECTOR_IDS = /* @__PURE__ */ new Set([
  "free_hindi_neural",
  "gemini_intelligence",
  "free_canvas_animator",
  "ffmpeg_local",
  "gemini_omni_veo"
]);
var ALLOWED_UPLOAD_EXTS = /* @__PURE__ */ new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".gif",
  ".mp3",
  ".wav",
  ".m4a",
  ".aac",
  ".ogg",
  ".flac",
  ".webm",
  ".mp4",
  ".mov"
]);
var BLOCKED_UPLOAD_EXTS = /* @__PURE__ */ new Set([
  ".svg",
  ".html",
  ".htm",
  ".xhtml",
  ".xml",
  ".js",
  ".mjs",
  ".cjs",
  ".php",
  ".sh",
  ".bat",
  ".cmd"
]);
function resolveMode2(req) {
  const header = req.headers["x-workspace-mode"];
  const q = req.query.mode;
  if (header === "demo" || q === "demo") return "demo";
  return "live";
}
function applyAccountStateToWorkspace(state, personalGemini) {
  const effectiveGeminiOk = isGeminiConfigured(personalGemini.apiKey);
  state.capabilities.geminiConfigured = effectiveGeminiOk;
  const geminiInt = state.integrations.find((i) => i.id === "gemini_intelligence");
  if (geminiInt) {
    geminiInt.configured = effectiveGeminiOk;
    geminiInt.status = effectiveGeminiOk ? "connected" : "unconfigured";
    geminiInt.notes = personalGemini.isPersonalByo ? `Using your personal Gemini key (${personalGemini.maskedKey}) from Account Vault ($0.00 developer cost).` : geminiInt.notes;
  }
  const veoInt = state.integrations.find((i) => i.id === "gemini_omni_veo");
  if (veoInt) {
    const unlockedByHost = isPaidVeoFlagEnabled();
    veoInt.configured = personalGemini.isPersonalByo || effectiveGeminiOk && unlockedByHost;
    veoInt.status = personalGemini.isPersonalByo || effectiveGeminiOk && unlockedByHost ? "connected" : "unconfigured";
    veoInt.notes = personalGemini.isPersonalByo ? `Unlocked with your personal Gemini API key (${personalGemini.maskedKey}). Veo renders bill strictly to your own Google API account ($0.00 developer bill).` : unlockedByHost ? "Host-unlocked for owner key." : "LOCKED by Developer Zero-Bill Shield ($0.00 risk). Sign in and add your own Gemini API key in Account Vault, or use Free Documentary FFmpeg / Canvas ($0.00).";
  }
  return state;
}
async function readReqWorkspace(req) {
  const mode = resolveMode2(req);
  const sessionId = resolveSessionId(req);
  const authUser = await resolveAuthenticatedAccount(req);
  const ownerKey = resolveAccountOwnerKey(authUser, sessionId);
  const personalGemini = await resolvePersonalGeminiApiKey(ownerKey);
  const state = await readWorkspace(mode, ownerKey);
  state.capabilities.billingProtection = await getBillingProtectionStatus({
    req,
    sessionId,
    authenticatedUser: authUser,
    hasPersonalGeminiKey: personalGemini.isPersonalByo,
    personalGeminiMaskedKey: personalGemini.maskedKey
  });
  applyAccountStateToWorkspace(state, personalGemini);
  return { mode, sessionId, ownerKey, authUser, personalGemini, state };
}
async function writeReqWorkspace(req, state) {
  const mode = resolveMode2(req);
  const sessionId = resolveSessionId(req);
  const authUser = await resolveAuthenticatedAccount(req);
  const ownerKey = resolveAccountOwnerKey(authUser, sessionId);
  const personalGemini = await resolvePersonalGeminiApiKey(ownerKey);
  const saved = await writeWorkspace(mode, state, ownerKey);
  saved.capabilities.billingProtection = await getBillingProtectionStatus({
    req,
    sessionId,
    authenticatedUser: authUser,
    hasPersonalGeminiKey: personalGemini.isPersonalByo,
    personalGeminiMaskedKey: personalGemini.maskedKey
  });
  applyAccountStateToWorkspace(saved, personalGemini);
  return sanitizeWorkspaceForClient(saved);
}
function safeFilename(original) {
  const ext = path12.extname(original).replace(/[^a-zA-Z0-9.]/g, "") || ".bin";
  return `${Date.now()}_${crypto9.randomUUID().slice(0, 6)}${ext}`;
}
function resolveLocalAssetPath(mediaUrl) {
  if (!mediaUrl) return null;
  if (mediaUrl.startsWith("/api/media/demo/")) {
    return path12.join(DEMO_ASSETS_DIR, path12.basename(mediaUrl));
  }
  if (mediaUrl.startsWith("/api/media/uploads/")) {
    return path12.join(UPLOADS_DIR, path12.basename(mediaUrl));
  }
  if (mediaUrl.startsWith("/api/media/audio/")) {
    return path12.join(AUDIO_DIR, path12.basename(mediaUrl));
  }
  if (mediaUrl.startsWith("/api/media/videos/")) {
    return path12.join(VIDEOS_DIR, path12.basename(mediaUrl));
  }
  if (mediaUrl.startsWith("/api/media/covers/")) {
    return path12.join(COVERS_DIR, path12.basename(mediaUrl));
  }
  return null;
}
function extractGoogleAccessTokenHeader(req) {
  const raw = req.headers["x-google-access-token"];
  return typeof raw === "string" ? raw.trim() : "";
}
async function resolveYouTubeAccessToken(req, connection) {
  const headerTok = extractGoogleAccessTokenHeader(req);
  if (headerTok) return headerTok;
  if (connection?.encryptedRefreshToken) {
    return refreshBackendYouTubeAccessToken(connection);
  }
  return null;
}
function estimateJobCost(state, qualityTier, voiceProvider, visualProvider, durationSec, veoGate) {
  const mins = Math.max(0.5, durationSec / 60);
  let voiceRate = 0;
  if (voiceProvider === "elevenlabs_webhook") voiceRate = 0.18;
  let visualRate = 0;
  if (visualProvider === "gemini_omni_veo") visualRate = 0.45;
  else if (visualProvider === "liveportrait_webhook") visualRate = 0.14;
  else if (visualProvider === "heygen_webhook") visualRate = 0.6;
  else if (visualProvider === "custom_paid_video_webhook") visualRate = 0.25;
  const estimatedVoiceUsd = Number((voiceRate * mins).toFixed(4));
  const estimatedVisualUsd = Number((visualRate * mins).toFixed(4));
  const estimatedTotalUsd = Number((estimatedVoiceUsd + estimatedVisualUsd).toFixed(4));
  const isFreeVisual = visualProvider === "ffmpeg_documentary" || visualProvider === "free_canvas_animator" || visualProvider === "ffmpeg_local" || visualProvider === "free_hf_space";
  const isByoPaidProvider = voiceProvider === "elevenlabs_webhook" || visualProvider === "liveportrait_webhook" || visualProvider === "heygen_webhook" || visualProvider === "custom_paid_video_webhook";
  const paidVeoBlockedByServer = visualProvider === "gemini_omni_veo" && veoGate ? !veoGate.allowed : false;
  const billingResponsibility = paidVeoBlockedByServer ? "blocked_developer_shield" : visualProvider === "gemini_omni_veo" ? veoGate?.billedTo === "owner" ? "owner_authorized" : "user_byo_gemini" : isByoPaidProvider ? "tester_byo_provider" : "free_zero_cost";
  const requiresExplicitPaidApproval = qualityTier === "premium" || !isFreeVisual || voiceProvider === "elevenlabs_webhook" || state.settings.requireExplicitPaidApproval && estimatedTotalUsd > 0;
  let qualityAdvisory = "Gemini 3.8 TTS (Free Tier Eligible) paired with Cinema Multi-Scene FFmpeg Motion Director (>=30s).";
  let recommendedUpgradeTier;
  let recommendedUpgradeReason;
  if (paidVeoBlockedByServer) {
    qualityAdvisory = veoGate?.reason || "Zero-Bill Shield Active ($0.00 developer cost). Sign in with your Email Account and add your own Gemini API key in Account Vault, or use Free Documentary FFmpeg / Canvas ($0.00).";
  } else if (visualProvider === "gemini_omni_veo" && veoGate?.billedTo === "user_byo_gemini") {
    qualityAdvisory = "Personal Gemini API Key active: Gemini Omni / Veo runs directly against YOUR Google Gemini account ($0.00 developer bill).";
  } else if (isByoPaidProvider) {
    qualityAdvisory = "Bring-Your-Own Paid API active: calls authenticate with YOUR token in Integrations so your own provider account gets billed directly ($0.00 developer cost).";
  } else if (visualProvider === "ffmpeg_documentary") {
    qualityAdvisory = "Real Documentary B-Roll Engine active: Pexels + Pixabay moving MP4 footage, dynamic multi-clip pacing, highlighted ASS captions, and ducked ambient bed at $0.00 cost.";
  } else if (qualityTier === "local_free") {
    const freeVoiceLabel = voiceProvider === "free_hindi_neural" ? "Free Natural Hindi / Indian Neural Voice ($0.00)" : voiceProvider === "gemini_lite_tts" || voiceProvider === "gemini_flash_tts" ? "Free-Tier Gemini 3.8 Speech Persona ($0.00)" : "Free Studio Audio ($0.00)";
    qualityAdvisory = visualProvider === "free_canvas_animator" ? `${freeVoiceLabel} + Cinema Canvas Director active \u2014 layered DoF frames, shooting angles, LUT grading, waveform, and >=30s captions at $0.00 cost.` : visualProvider === "free_hf_space" ? `${freeVoiceLabel} + Hugging Face ZeroGPU Space adapter selected. Ensure your Gradio Space URL is connected in Integrations.` : `${freeVoiceLabel} + 6-Shot FFmpeg Cinema Director active \u2014 renders minimum 30s multi-angle cuts, LUT color grades, xfade transitions, and subtitles at $0.00 cost.`;
  } else if (qualityTier === "balanced" && isFreeVisual) {
    qualityAdvisory = "Balanced Mode pairs expressive Gemini 3.8 TTS voiceover (Free-Tier Gemini API Eligible) with multi-angle cinema cuts (>=30s) at $0.00 cost.";
  } else if (qualityTier === "premium") {
    qualityAdvisory = "Premium Realism Mode pairs photorealistic generative/neural motion with local FFmpeg audio muxing, captions, and provenance watermarking.";
  }
  return {
    qualityTier,
    voiceProvider,
    visualProvider,
    estimatedVoiceUsd,
    estimatedVisualUsd,
    estimatedTotalUsd,
    requiresExplicitPaidApproval,
    estimatedProcessingSec: visualProvider === "gemini_omni_veo" ? 45 : 5,
    qualityAdvisory,
    recommendedUpgradeTier,
    recommendedUpgradeReason,
    paidVeoBlockedByServer,
    billingResponsibility,
    blockReason: paidVeoBlockedByServer ? veoGate?.reason : void 0
  };
}
function buildHttpNodeRequestConfig(connector) {
  let url = (connector.endpointUrl || "").trim();
  const headers = {
    "Content-Type": "application/json"
  };
  if (connector.customHeadersJson?.trim()) {
    try {
      const parsed = JSON.parse(connector.customHeadersJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (k.trim() && v !== void 0 && v !== null) {
            headers[k.trim()] = String(v);
          }
        }
      }
    } catch {
    }
  }
  const token = (connector.apiToken || "").trim();
  const authType = connector.authType || "bearer";
  const authHeaderName = (connector.authHeaderName || "Authorization").trim() || "Authorization";
  if (token) {
    if (authType === "bearer") {
      headers[authHeaderName] = token.toLowerCase().startsWith("bearer ") ? token : `Bearer ${token}`;
    } else if (authType === "header_key") {
      headers[authHeaderName] = token;
    } else if (authType === "basic") {
      headers[authHeaderName] = token.toLowerCase().startsWith("basic ") ? token : `Basic ${Buffer.from(token).toString("base64")}`;
    } else if (authType === "query_token" && url) {
      const sep = url.includes("?") ? "&" : "?";
      url = `${url}${sep}${encodeURIComponent(authHeaderName)}=${encodeURIComponent(token)}`;
    }
  }
  return {
    url,
    headers,
    method: connector.httpMethod || "POST"
  };
}
function renderHttpNodePayload(templateJson, vars) {
  const raw = (templateJson || "").trim();
  if (!raw) {
    return JSON.stringify(vars);
  }
  return raw.replace(/\{\{(\w+)\}\}/g, (_match, key) => {
    const val = vars[key] ?? "";
    return val.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
  });
}
function scoreNicheRelevance(text, niche) {
  const cleanText = text.toLowerCase();
  const keywords = niche.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3);
  const generalTerms = ["ai", "creator", "video", "content", "product", "tech", "founder", "workflow", "social", "media"];
  const allTerms = Array.from(/* @__PURE__ */ new Set([...keywords, ...generalTerms]));
  let hits = 0;
  for (const term of allTerms) {
    if (cleanText.includes(term)) hits += 1;
  }
  return Math.min(98, Math.max(58, 60 + hits * 7));
}
async function dispatchExternalPaidVideoWorker(params) {
  const { url, headers, method } = buildHttpNodeRequestConfig(params.connector);
  if (!url) {
    throw new Error(`${params.connector.name} endpoint URL is missing in Integrations.`);
  }
  const hasAuthHeader = Object.keys(headers).some(
    (k) => k.toLowerCase() !== "content-type"
  );
  const hasQueryToken = url.includes("=") && Boolean(params.connector.apiToken?.trim());
  if (!params.connector.apiToken?.trim() && !hasAuthHeader && !hasQueryToken) {
    throw new Error(
      `${params.connector.name} requires YOUR own API Token / Authorization key in Integrations so the provider bills your account ($0.00 developer bill).`
    );
  }
  const bodyStr = method === "GET" ? void 0 : params.connector.payloadTemplateJson?.trim() ? renderHttpNodePayload(params.connector.payloadTemplateJson, params.vars) : JSON.stringify(params.defaultPayload);
  const resp = await safeOutboundFetch(
    url,
    {
      method,
      headers,
      body: bodyStr
    },
    { timeoutMs: 45e3, maxRedirects: 2 }
  );
  if (!resp.ok) {
    const errText = (await resp.text().catch(() => "")).slice(0, 220);
    throw new Error(
      `${params.connector.name} returned HTTP ${resp.status}${errText ? `: ${errText}` : ""}. Verify your token and billing balance with that provider.`
    );
  }
  const contentType = (resp.headers.get("content-type") || "").toLowerCase();
  if (contentType.includes("video/") || contentType.includes("application/octet-stream")) {
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.byteLength < 1024) {
      throw new Error(`${params.connector.name} returned an empty video payload.`);
    }
    await fs13.writeFile(params.outputRawMp4Path, buf);
    return;
  }
  const data = await resp.json().catch(() => null);
  const remoteVideoUrl = data?.videoUrl || data?.video_url || data?.url || data?.data?.video_url || data?.result?.url || (Array.isArray(data?.output) ? data.output[0] : void 0);
  if (!remoteVideoUrl || typeof remoteVideoUrl !== "string") {
    throw new Error(
      `${params.connector.name} responded HTTP ${resp.status}, but no MP4 stream or videoUrl/video_url JSON field was returned.`
    );
  }
  const dlResp = await safeOutboundFetch(remoteVideoUrl, {}, { timeoutMs: 3e4, maxRedirects: 3 });
  if (!dlResp.ok) {
    throw new Error(`Failed to download rendered video from ${params.connector.name} (HTTP ${dlResp.status}).`);
  }
  const vidBuf = Buffer.from(await dlResp.arrayBuffer());
  if (vidBuf.byteLength < 1024) {
    throw new Error(`${params.connector.name} returned an invalid video URL payload.`);
  }
  await fs13.writeFile(params.outputRawMp4Path, vidBuf);
}
async function startServer() {
  await ensureInitialized();
  const app = express2();
  app.use(express2.json({ limit: "25mb" }));
  app.use("/api", (req, res, next) => {
    if (!verifyCookieMutationCsrf(req)) {
      return res.status(403).json({ error: "Cross-site mutation blocked by CSRF verification." });
    }
    next();
  });
  const upload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
      filename: (_req, file, cb) => cb(null, safeFilename(file.originalname))
    }),
    limits: { fileSize: 50 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      const ext = path12.extname(file.originalname || "").toLowerCase();
      const mime = String(file.mimetype || "").toLowerCase();
      if (BLOCKED_UPLOAD_EXTS.has(ext) || mime.includes("svg") || mime.includes("html") || mime.includes("javascript")) {
        return cb(new Error("Unsupported or unsafe file type for media upload."));
      }
      const mimeOk = mime.startsWith("image/") || mime.startsWith("audio/") || mime.startsWith("video/") || mime === "application/octet-stream";
      const extOk = !ext || ALLOWED_UPLOAD_EXTS.has(ext);
      if (!mimeOk || !extOk) {
        return cb(new Error("Only image, audio, and MP4/WebM/MOV media files are accepted."));
      }
      cb(null, true);
    }
  });
  const ensureWorkspaceSessionCookie = (req, res) => {
    const sid = resolveSessionId(req);
    if (!sid) return;
    const xfProto = String(req.headers["x-forwarded-proto"] || "").toLowerCase();
    const isHttps = req.secure || xfProto.includes("https");
    res.setHeader(
      "Set-Cookie",
      [
        `tf_workspace_session=${encodeURIComponent(sid)}`,
        "Path=/",
        "Max-Age=1209600",
        "HttpOnly",
        ...isHttps ? ["Secure", "SameSite=None", "Partitioned"] : ["SameSite=Lax"]
      ].join("; ")
    );
  };
  const extractWorkspaceCookie = (req) => {
    const cookieHeader = String(req.headers.cookie || "");
    for (const part of cookieHeader.split(";")) {
      const idx = part.indexOf("=");
      if (idx <= 0) continue;
      if (part.slice(0, idx).trim() === "tf_workspace_session") {
        const val = decodeURIComponent(part.slice(idx + 1).trim());
        if (/^[a-zA-Z0-9_-]{8,64}$/.test(val)) return val;
      }
    }
    return null;
  };
  const guardMediaAccess = async (req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    const cleanFile = path12.basename(req.path || "");
    if (cleanFile.startsWith("demo_")) {
      return next();
    }
    const authUser = await resolveAuthenticatedAccount(req);
    const sid = resolveSessionId(req) || extractWorkspaceCookie(req);
    if (!authUser && !sid) {
      return res.status(401).json({ error: "Workspace session or sign-in required for media access." });
    }
    if (authUser) {
      const [liveWs, demoWs] = await Promise.all([
        readWorkspace("live", authUser.id).catch(() => null),
        readWorkspace("demo", authUser.id).catch(() => null)
      ]);
      const ownsFile = [liveWs, demoWs].some((ws) => {
        if (!ws) return false;
        const urls = [
          ...ws.twin.faceAssets.map((f) => f.url),
          ...ws.twin.voiceSamples.map((v) => v.url),
          ...(ws.assets || []).map((a) => a.url),
          ...ws.videos.flatMap((v) => [v.videoUrl, v.thumbnailUrl, v.audioUrl || ""]),
          ...ws.auditions.map((a) => a.audioUrl)
        ];
        return urls.some((u) => u && path12.basename(u) === cleanFile);
      });
      if (!ownsFile) {
        return res.status(403).json({ error: "You do not have access to this media asset." });
      }
    }
    next();
  };
  await fs13.mkdir(SCENE_CACHE_DIR, { recursive: true });
  app.use("/api/media/uploads", guardMediaAccess, express2.static(UPLOADS_DIR));
  app.use("/api/media/audio", guardMediaAccess, express2.static(AUDIO_DIR));
  app.use("/api/media/videos", guardMediaAccess, express2.static(VIDEOS_DIR));
  app.use("/api/media/covers", guardMediaAccess, express2.static(COVERS_DIR));
  app.use("/api/media/scenes", guardMediaAccess, express2.static(SCENE_CACHE_DIR));
  app.use(
    "/api/media/demo",
    (_req, res, next) => {
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      next();
    },
    express2.static(DEMO_ASSETS_DIR)
  );
  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, status: "ready", uptimeSec: Math.round(process.uptime()) });
  });
  app.get("/api/billing/status", async (req, res) => {
    try {
      const authUser = await resolveAuthenticatedAccount(req);
      const sessionId = resolveSessionId(req);
      const ownerKey = resolveAccountOwnerKey(authUser, sessionId);
      const personalGemini = await resolvePersonalGeminiApiKey(ownerKey);
      res.json(
        await getBillingProtectionStatus({
          req,
          sessionId,
          authenticatedUser: authUser,
          hasPersonalGeminiKey: personalGemini.isPersonalByo,
          personalGeminiMaskedKey: personalGemini.maskedKey
        })
      );
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.get("/api/auth/me", async (req, res) => {
    try {
      const authUser = await resolveAuthenticatedAccount(req);
      res.json({
        authenticated: Boolean(authUser),
        user: authUser
      });
    } catch (err) {
      res.status(500).json({ error: err.message || "Failed to inspect auth session." });
    }
  });
  app.post("/api/auth/register", async (req, res) => {
    const { email, password, displayName } = req.body || {};
    const emailStr = String(email || "");
    const ipKey = extractAuthClientKey(req);
    const emailKey = extractAuthClientKey(req, emailStr);
    const ipLimit = checkAuthRateLimit(ipKey, { maxAttempts: 20 });
    const emailLimit = checkAuthRateLimit(emailKey, { maxAttempts: 10 });
    if (!ipLimit.allowed || !emailLimit.allowed) {
      const waitSec = ipLimit.retryAfterSec || emailLimit.retryAfterSec || 60;
      return res.status(429).json({
        error: `Too many account registration attempts. Please try again in ${Math.ceil(waitSec / 60)} minute(s).`
      });
    }
    try {
      const user = await registerEmailAccount({
        email: emailStr,
        password: String(password || ""),
        displayName: typeof displayName === "string" ? displayName : void 0
      });
      clearAuthAttemptBucket(emailKey);
      const { token } = await issueAuthSessionToken(user.id);
      setAuthSessionCookie(res, req, token);
      const mode = resolveMode2(req);
      const liveState = await readWorkspace("live", user.id);
      liveState.settings.creatorEmail = user.email;
      if (!liveState.twin.personality.creatorName) {
        liveState.twin.personality.creatorName = user.displayName;
      }
      appendAuditLog(liveState, {
        actor: user.displayName,
        category: "security",
        action: "Email Account Created ($0.00 Free Store)",
        detail: `Registered ${user.email} with isolated workspace & personal API Key Vault.`
      });
      await writeWorkspace("live", liveState, user.id);
      const activeState = mode === "live" ? liveState : await readWorkspace("demo", user.id);
      const sessionId = resolveSessionId(req);
      const personalGemini = await resolvePersonalGeminiApiKey(user.id);
      activeState.capabilities.billingProtection = await getBillingProtectionStatus({
        req,
        sessionId,
        authenticatedUser: user,
        hasPersonalGeminiKey: personalGemini.isPersonalByo,
        personalGeminiMaskedKey: personalGemini.maskedKey
      });
      applyAccountStateToWorkspace(activeState, personalGemini);
      res.status(201).json({ user, token, workspace: sanitizeWorkspaceForClient(activeState) });
    } catch (err) {
      recordAuthAttemptFailure(ipKey);
      recordAuthAttemptFailure(emailKey);
      res.status(err?.status || 400).json({ error: err.message || "Registration failed." });
    }
  });
  app.post("/api/auth/login", async (req, res) => {
    const { email, password } = req.body || {};
    const emailStr = String(email || "");
    const ipKey = extractAuthClientKey(req);
    const emailKey = extractAuthClientKey(req, emailStr);
    const ipLimit = checkAuthRateLimit(ipKey, { maxAttempts: 25 });
    const emailLimit = checkAuthRateLimit(emailKey, { maxAttempts: 10 });
    if (!ipLimit.allowed || !emailLimit.allowed) {
      const waitSec = ipLimit.retryAfterSec || emailLimit.retryAfterSec || 60;
      return res.status(429).json({
        error: `Too many sign-in attempts. Please try again in ${Math.ceil(waitSec / 60)} minute(s).`
      });
    }
    try {
      const user = await authenticateEmailAccount({
        email: emailStr,
        password: String(password || "")
      });
      clearAuthAttemptBucket(emailKey);
      const { token } = await issueAuthSessionToken(user.id);
      setAuthSessionCookie(res, req, token);
      const mode = resolveMode2(req);
      const sessionId = resolveSessionId(req);
      const personalGemini = await resolvePersonalGeminiApiKey(user.id);
      const workspace = await readWorkspace(mode, user.id);
      workspace.settings.creatorEmail = user.email;
      workspace.capabilities.billingProtection = await getBillingProtectionStatus({
        req,
        sessionId,
        authenticatedUser: user,
        hasPersonalGeminiKey: personalGemini.isPersonalByo,
        personalGeminiMaskedKey: personalGemini.maskedKey
      });
      applyAccountStateToWorkspace(workspace, personalGemini);
      res.json({ user, token, workspace: sanitizeWorkspaceForClient(workspace) });
    } catch (err) {
      recordAuthAttemptFailure(ipKey);
      recordAuthAttemptFailure(emailKey);
      res.status(err?.status || 401).json({ error: err.message || "Sign in failed." });
    }
  });
  app.post("/api/auth/logout", async (req, res) => {
    try {
      const { token } = extractAuthTokenFromRequest(req);
      await revokeAuthSessionToken(token);
      clearAuthSessionCookie(res, req);
      const mode = resolveMode2(req);
      const sessionId = resolveSessionId(req);
      const personalGemini = await resolvePersonalGeminiApiKey(sessionId);
      const workspace = await readWorkspace(mode, sessionId);
      workspace.capabilities.billingProtection = await getBillingProtectionStatus({
        req,
        sessionId,
        authenticatedUser: null,
        hasPersonalGeminiKey: personalGemini.isPersonalByo,
        personalGeminiMaskedKey: personalGemini.maskedKey
      });
      applyAccountStateToWorkspace(workspace, personalGemini);
      res.json({ ok: true, workspace: sanitizeWorkspaceForClient(workspace) });
    } catch (err) {
      res.status(500).json({ error: err.message || "Logout failed." });
    }
  });
  app.get("/api/account/vault", async (req, res) => {
    try {
      const authUser = await resolveAuthenticatedAccount(req);
      const ownerKey = resolveAccountOwnerKey(authUser, resolveSessionId(req));
      const [gemini, footage] = await Promise.all([
        getPersonalGeminiCredentialStatus(ownerKey),
        getFootageCredentialsSummary(ownerKey)
      ]);
      const vault = {
        signedIn: Boolean(authUser),
        account: authUser,
        gemini,
        footage
      };
      res.json(vault);
    } catch (err) {
      res.status(500).json({ error: err.message || "Failed to read Account Vault." });
    }
  });
  app.put("/api/account/vault/gemini", async (req, res) => {
    try {
      const authUser = await resolveAuthenticatedAccount(req);
      if (!authUser) {
        return res.status(401).json({
          error: "Sign in with an email account first to save your personal Gemini API key."
        });
      }
      const apiKey = String(req.body?.apiKey || "");
      const geminiStatus = await setPersonalGeminiApiKey({
        ownerKey: authUser.id,
        apiKey
      });
      const mode = resolveMode2(req);
      const sessionId = resolveSessionId(req);
      const personalGemini = await resolvePersonalGeminiApiKey(authUser.id);
      const state = await readWorkspace(mode, authUser.id);
      appendAuditLog(state, {
        actor: authUser.displayName,
        category: "security",
        action: apiKey.trim() ? "Saved Personal Gemini API Key (Account Vault)" : "Cleared Personal Gemini API Key",
        detail: apiKey.trim() ? `Masked key ${geminiStatus.maskedKey} stored server-only. Veo & Gemini features bill your own key.` : "Reverted to free-tier protected preview defaults."
      });
      const savedWorkspace = await writeWorkspace(mode, state, authUser.id);
      savedWorkspace.capabilities.billingProtection = await getBillingProtectionStatus({
        req,
        sessionId,
        authenticatedUser: authUser,
        hasPersonalGeminiKey: personalGemini.isPersonalByo,
        personalGeminiMaskedKey: personalGemini.maskedKey
      });
      applyAccountStateToWorkspace(savedWorkspace, personalGemini);
      const vault = {
        signedIn: true,
        account: authUser,
        gemini: geminiStatus,
        footage: await getFootageCredentialsSummary(authUser.id)
      };
      res.json({ vault, workspace: sanitizeWorkspaceForClient(savedWorkspace) });
    } catch (err) {
      res.status(400).json({ error: err.message || "Could not update personal Gemini API key." });
    }
  });
  app.post("/api/account/vault/gemini/test", async (req, res) => {
    try {
      const authUser = await resolveAuthenticatedAccount(req);
      if (!authUser) {
        return res.status(401).json({
          error: "Sign in with an email account first to test and verify your personal Gemini key."
        });
      }
      const pendingRaw = typeof req.body?.apiKey === "string" ? req.body.apiKey.trim() : "";
      let keyToTest = pendingRaw;
      if (!keyToTest) {
        const stored = await resolvePersonalGeminiApiKey(authUser.id);
        keyToTest = stored.apiKey || "";
      }
      if (!keyToTest) {
        return res.status(400).json({ error: "Enter or save a personal Gemini API key before testing." });
      }
      const result = await testGeminiApiKey(keyToTest);
      const geminiStatus = await recordPersonalGeminiTestResult({
        ownerKey: authUser.id,
        ok: result.ok,
        message: result.message
      });
      res.json({
        ok: result.ok,
        message: result.message,
        gemini: geminiStatus
      });
    } catch (err) {
      res.status(500).json({ error: err.message || "Personal Gemini API key check failed." });
    }
  });
  app.get("/api/workspace", async (req, res) => {
    try {
      ensureWorkspaceSessionCookie(req, res);
      const { state } = await readReqWorkspace(req);
      res.json(sanitizeWorkspaceForClient(state));
    } catch (err) {
      res.status(500).json({ error: err.message || "Failed to load workspace." });
    }
  });
  const VALID_ASSET_CATEGORIES = /* @__PURE__ */ new Set([
    "face_photo",
    "reference_video",
    "voice_sample",
    "cloned_voice_profile",
    "avatar_preset",
    "background_plate",
    "stock_video",
    "stock_image",
    "music_track",
    "sound_effect",
    "brand_logo",
    "watermark_badge",
    "rendered_video",
    "thumbnail",
    "caption_template"
  ]);
  app.get("/api/assets", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const cat = typeof req.query.category === "string" ? req.query.category.trim() : "";
      const q = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase() : "";
      let items = state.assets || [];
      if (cat && cat !== "all") {
        items = items.filter((a) => a.category === cat);
      }
      if (q) {
        items = items.filter(
          (a) => a.title.toLowerCase().includes(q) || a.licenseLabel.toLowerCase().includes(q) || a.ownerName.toLowerCase().includes(q)
        );
      }
      res.json({ assets: items });
    } catch (err) {
      res.status(500).json({ error: err.message || "Failed to list assets." });
    }
  });
  app.post("/api/assets/upload", upload.single("file"), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: "No media file received." });
      const rawCategory = String(req.body.category || "face_photo").trim();
      const category = VALID_ASSET_CATEGORIES.has(rawCategory) ? rawCategory : "face_photo";
      const title = String(req.body.title || req.body.label || req.file.originalname).trim().slice(0, 140);
      const fileBytes = await fs13.readFile(req.file.path);
      const sha256 = sha256BufferHex(fileBytes);
      const { state, authUser } = await readReqWorkspace(req);
      const existingDup = (state.assets || []).find(
        (a) => a.sha256 === sha256 && a.category === category
      );
      if (existingDup) {
        await fs13.unlink(req.file.path).catch(() => {
        });
        return res.json({
          duplicateDetected: true,
          asset: existingDup,
          workspace: sanitizeWorkspaceForClient(state)
        });
      }
      const url = `/api/media/uploads/${req.file.filename}`;
      const isVideoOrAudio = req.file.mimetype.startsWith("video/") || req.file.mimetype.startsWith("audio/");
      const durationSec = isVideoOrAudio ? await getMediaDurationSec(req.file.path).catch(() => void 0) : void 0;
      const now = (/* @__PURE__ */ new Date()).toISOString();
      const ownerName = String(req.body.ownerName || state.twin.personality.creatorName || authUser?.displayName || "Creator").trim().slice(0, 100);
      const commercialUsePermitted = String(req.body.commercialUsePermitted ?? "true") !== "false";
      const attributionRequired = String(req.body.attributionRequired ?? "false") === "true";
      const attributionText = String(req.body.attributionText || "").trim().slice(0, 240);
      const licenseLabel = String(req.body.licenseLabel || "Creator Uploaded Commercial Asset").trim().slice(0, 140);
      const sourceType = ["user_upload", "stock_pexels", "stock_pixabay", "studio_render", "system_preset"].includes(
        String(req.body.sourceType || "")
      ) ? req.body.sourceType : "user_upload";
      let linkedTwinId;
      if (category === "face_photo" || category === "reference_video") {
        const faceId = `face_${crypto9.randomUUID().slice(0, 8)}`;
        const faceCat = req.body.faceCategory || (category === "reference_video" ? "reference_video" : "front");
        state.twin.faceAssets.unshift({
          id: faceId,
          category: faceCat,
          label: title,
          url,
          mimeType: req.file.mimetype,
          filename: req.file.originalname,
          sizeBytes: req.file.size,
          uploadedAt: now
        });
        linkedTwinId = `face:${faceId}`;
      } else if (category === "voice_sample") {
        const voiceId = `voice_${crypto9.randomUUID().slice(0, 8)}`;
        state.twin.voiceSamples.unshift({
          id: voiceId,
          label: title,
          language: req.body.language || state.twin.personality.primaryLanguage || "English",
          emotion: req.body.emotion || "Conversational",
          url,
          mimeType: req.file.mimetype,
          filename: req.file.originalname,
          sizeBytes: req.file.size,
          durationSec,
          verified: false,
          uploadedAt: now
        });
        linkedTwinId = `voice:${voiceId}`;
      }
      const record = {
        id: `ast_${crypto9.randomUUID().slice(0, 10)}`,
        category,
        title,
        url,
        mimeType: req.file.mimetype,
        filename: req.file.originalname,
        sizeBytes: req.file.size,
        sha256,
        durationSec,
        ownerName,
        sourceType,
        licenseLabel,
        commercialUsePermitted,
        attributionRequired,
        attributionText: attributionText || void 0,
        consentAttested: Boolean(state.twin.consent.attested),
        usedInVideoIds: [],
        linkedTwinId,
        createdAt: now,
        updatedAt: now
      };
      state.assets = [record, ...state.assets || []];
      appendAuditLog(state, {
        actor: ownerName,
        category: "identity",
        action: `Asset Uploaded (${category})`,
        detail: `${title} \xB7 SHA-256 ${sha256.slice(0, 12)} \xB7 License: ${licenseLabel}`
      });
      const saved = await writeReqWorkspace(req, state);
      res.status(201).json({ duplicateDetected: false, asset: record, workspace: saved });
    } catch (err) {
      res.status(500).json({ error: err.message || "Asset upload failed." });
    }
  });
  app.patch("/api/assets/:id", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const asset = (state.assets || []).find((a) => a.id === req.params.id);
      if (!asset) return res.status(404).json({ error: "Asset not found." });
      const b = req.body || {};
      if (typeof b.title === "string" && b.title.trim()) asset.title = b.title.trim().slice(0, 140);
      if (typeof b.licenseLabel === "string" && b.licenseLabel.trim()) {
        asset.licenseLabel = b.licenseLabel.trim().slice(0, 140);
      }
      if (typeof b.commercialUsePermitted === "boolean") {
        asset.commercialUsePermitted = b.commercialUsePermitted;
      }
      if (typeof b.attributionRequired === "boolean") {
        asset.attributionRequired = b.attributionRequired;
      }
      if (typeof b.attributionText === "string") {
        asset.attributionText = b.attributionText.trim().slice(0, 240) || void 0;
      }
      asset.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
      const saved = await writeReqWorkspace(req, state);
      res.json({ asset, workspace: saved });
    } catch (err) {
      res.status(500).json({ error: err.message || "Could not update asset." });
    }
  });
  app.delete("/api/assets/:id", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const target = (state.assets || []).find((a) => a.id === req.params.id);
      if (!target) return res.status(404).json({ error: "Asset not found." });
      const forceDelete = String(req.query.force || "") === "true";
      const dependentVideos = state.videos.filter(
        (v) => target.usedInVideoIds.includes(v.id) || v.videoUrl === target.url || v.thumbnailUrl === target.url || v.audioUrl === target.url
      );
      const dependentDrafts = state.publishingDrafts.filter(
        (d) => d.videoUrl === target.url || d.thumbnailUrl === target.url
      );
      if ((dependentVideos.length > 0 || dependentDrafts.length > 0) && !forceDelete) {
        return res.status(409).json({
          error: `Asset is referenced by ${dependentVideos.length} video(s) and ${dependentDrafts.length} publishing draft(s). Pass ?force=true to confirm removal.`,
          dependencies: {
            videos: dependentVideos.map((v) => ({ id: v.id, title: v.title })),
            drafts: dependentDrafts.map((d) => ({ id: d.id, title: d.videoTitle }))
          }
        });
      }
      state.assets = (state.assets || []).filter((a) => a.id !== req.params.id);
      if (target.linkedTwinId?.startsWith("face:")) {
        const fid = target.linkedTwinId.slice("face:".length);
        state.twin.faceAssets = state.twin.faceAssets.filter((f) => f.id !== fid);
      } else if (target.linkedTwinId?.startsWith("voice:")) {
        const vid = target.linkedTwinId.slice("voice:".length);
        state.twin.voiceSamples = state.twin.voiceSamples.filter((v) => v.id !== vid);
      }
      if (target.url.startsWith("/api/media/uploads/")) {
        await fs13.unlink(path12.join(UPLOADS_DIR, path12.basename(target.url))).catch(() => {
        });
      }
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || "Creator",
        category: "identity",
        action: "Asset Removed",
        detail: `${target.title} (${target.category}) removed${forceDelete ? " (forced)" : ""}.`
      });
      res.json(await writeReqWorkspace(req, state));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.post("/api/twin/upload-face", upload.single("file"), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: "No image or video file received." });
      const category = req.body.category || "front";
      const label = String(req.body.label || req.file.originalname);
      const fileBytes = await fs13.readFile(req.file.path);
      const sha256 = sha256BufferHex(fileBytes);
      const { state } = await readReqWorkspace(req);
      const faceId = `face_${crypto9.randomUUID().slice(0, 8)}`;
      const url = `/api/media/uploads/${req.file.filename}`;
      const now = (/* @__PURE__ */ new Date()).toISOString();
      state.twin.faceAssets.unshift({
        id: faceId,
        category,
        label,
        url,
        mimeType: req.file.mimetype,
        filename: req.file.originalname,
        sizeBytes: req.file.size,
        uploadedAt: now
      });
      const assetCat = category === "reference_video" || req.file.mimetype.startsWith("video/") ? "reference_video" : "face_photo";
      state.assets = [
        {
          id: `ast_${faceId}`,
          linkedTwinId: `face:${faceId}`,
          category: assetCat,
          title: label,
          url,
          mimeType: req.file.mimetype,
          filename: req.file.originalname,
          sizeBytes: req.file.size,
          sha256,
          faceCategory: category,
          ownerName: state.twin.personality.creatorName || "Creator",
          sourceType: "user_upload",
          licenseLabel: "Creator Owned Biometric / Reference Asset",
          commercialUsePermitted: true,
          attributionRequired: false,
          consentAttested: Boolean(state.twin.consent.attested),
          usedInVideoIds: [],
          createdAt: now,
          updatedAt: now
        },
        ...state.assets || []
      ];
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || "Creator",
        category: "identity",
        action: "Face Reference Added",
        detail: `${label} (${category}) uploaded to identity & asset vault (SHA-256 ${sha256.slice(0, 12)}).`
      });
      const saved = await writeReqWorkspace(req, state);
      res.json(saved);
    } catch (err) {
      res.status(500).json({ error: err.message || "Face upload failed." });
    }
  });
  app.delete("/api/twin/face/:id", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const target = state.twin.faceAssets.find((f) => f.id === req.params.id);
      state.twin.faceAssets = state.twin.faceAssets.filter((f) => f.id !== req.params.id);
      state.assets = (state.assets || []).filter(
        (a) => a.linkedTwinId !== `face:${req.params.id}` && a.id !== `ast_${req.params.id}`
      );
      if (target && target.url.startsWith("/api/media/uploads/")) {
        await fs13.unlink(path12.join(UPLOADS_DIR, path12.basename(target.url))).catch(() => {
        });
      }
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || "Creator",
        category: "identity",
        action: "Face Reference Removed",
        detail: `Removed face reference ${target?.label || req.params.id}.`
      });
      res.json(await writeReqWorkspace(req, state));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.post("/api/twin/upload-voice", upload.single("file"), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: "No audio recording received." });
      const label = String(req.body.label || req.file.originalname || "Voice Sample");
      const language = req.body.language || "English";
      const emotion = req.body.emotion || "Conversational";
      const diskPath = path12.join(UPLOADS_DIR, req.file.filename);
      const durationSec = await getMediaDurationSec(diskPath);
      const { state } = await readReqWorkspace(req);
      state.twin.voiceSamples.unshift({
        id: `voice_${crypto9.randomUUID().slice(0, 8)}`,
        label,
        language,
        emotion,
        url: `/api/media/uploads/${req.file.filename}`,
        mimeType: req.file.mimetype || "audio/webm",
        filename: req.file.originalname,
        sizeBytes: req.file.size,
        durationSec: durationSec || void 0,
        verified: false,
        uploadedAt: (/* @__PURE__ */ new Date()).toISOString()
      });
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || "Creator",
        category: "identity",
        action: "Voice Sample Added",
        detail: `${label} (${language} \xB7 ${emotion}) saved.`
      });
      res.json(await writeReqWorkspace(req, state));
    } catch (err) {
      res.status(500).json({ error: err.message || "Voice upload failed." });
    }
  });
  app.post("/api/twin/transcribe-voice/:id", async (req, res) => {
    try {
      const { ownerKey, personalGemini, state } = await readReqWorkspace(req);
      const sample = state.twin.voiceSamples.find((v) => v.id === req.params.id);
      if (!sample) return res.status(404).json({ error: "Voice sample not found." });
      const localPath = resolveLocalAssetPath(sample.url);
      if (!localPath) {
        return res.status(400).json({ error: "This sample has no audio file on disk to transcribe." });
      }
      if (isGeminiConfigured(personalGemini.apiKey)) {
        const q = await consumeFreeGeminiQuota(req, ownerKey, 1, personalGemini.isPersonalByo);
        if (!q.ok) return res.status(429).json({ error: q.error });
      }
      const transcript = await transcribeUploadedAudio({
        audioFilePath: localPath,
        mimeType: sample.mimeType,
        languageHint: sample.language,
        geminiApiKey: personalGemini.apiKey
      });
      sample.transcript = transcript || "(No clear speech detected)";
      sample.verified = Boolean(transcript && transcript.trim().length > 2);
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || "Creator",
        category: "identity",
        action: "Voice Sample Verified",
        detail: `Transcribed "${sample.label}" via Gemini 3.5 Transcribe.`
      });
      res.json(await writeReqWorkspace(req, state));
    } catch (err) {
      res.status(500).json({ error: err.message || "Voice transcription failed." });
    }
  });
  app.post("/api/twin/verify-voice/:id", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const sample = state.twin.voiceSamples.find((v) => v.id === req.params.id);
      if (!sample) return res.status(404).json({ error: "Voice sample not found." });
      const manualTranscript = String(req.body?.transcript || "").trim();
      if (manualTranscript) {
        sample.transcript = manualTranscript;
      } else if (!sample.transcript) {
        sample.transcript = `Verified studio voice reference (${sample.language} \xB7 ${sample.emotion})`;
      }
      sample.verified = true;
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || "Creator",
        category: "identity",
        action: "Voice Sample Verified",
        detail: `Creator verified "${sample.label}" (${sample.language}).`
      });
      res.json(await writeReqWorkspace(req, state));
    } catch (err) {
      res.status(500).json({ error: err.message || "Voice verification failed." });
    }
  });
  app.delete("/api/twin/voice/:id", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const target = state.twin.voiceSamples.find((v) => v.id === req.params.id);
      state.twin.voiceSamples = state.twin.voiceSamples.filter((v) => v.id !== req.params.id);
      if (target && target.url.startsWith("/api/media/uploads/")) {
        await fs13.unlink(path12.join(UPLOADS_DIR, path12.basename(target.url))).catch(() => {
        });
      }
      res.json(await writeReqWorkspace(req, state));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.put("/api/twin/personality", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const b = req.body || {};
      const cur = state.twin.personality;
      state.twin.personality = {
        ...cur,
        creatorName: typeof b.creatorName === "string" ? b.creatorName.slice(0, 100) : cur.creatorName,
        handle: typeof b.handle === "string" ? b.handle.slice(0, 80) : cur.handle,
        niche: typeof b.niche === "string" ? b.niche.slice(0, 240) : cur.niche,
        speakingStyle: typeof b.speakingStyle === "string" ? b.speakingStyle.slice(0, 500) : cur.speakingStyle,
        vocabularyNotes: typeof b.vocabularyNotes === "string" ? b.vocabularyNotes.slice(0, 500) : cur.vocabularyNotes,
        humourStyle: typeof b.humourStyle === "string" ? b.humourStyle.slice(0, 200) : cur.humourStyle,
        formalityLevel: ["Casual", "Conversational Editorial", "Authoritative", "Executive"].includes(b.formalityLevel) ? b.formalityLevel : cur.formalityLevel,
        accentAndPronunciation: typeof b.accentAndPronunciation === "string" ? b.accentAndPronunciation.slice(0, 300) : cur.accentAndPronunciation,
        catchphrases: Array.isArray(b.catchphrases) ? b.catchphrases.map((x) => String(x || "").trim()).filter(Boolean).slice(0, 20) : cur.catchphrases,
        primaryLanguage: ["English", "Hindi", "Hinglish"].includes(b.primaryLanguage) ? b.primaryLanguage : cur.primaryLanguage,
        preferredVoiceProvider: typeof b.preferredVoiceProvider === "string" ? b.preferredVoiceProvider : cur.preferredVoiceProvider,
        preferredVoiceId: typeof b.preferredVoiceId === "string" ? b.preferredVoiceId.slice(0, 120) : cur.preferredVoiceId,
        voiceProsodyPreset: typeof b.voiceProsodyPreset === "string" ? b.voiceProsodyPreset : cur.voiceProsodyPreset,
        voicePitchWarmth: ["warm", "natural", "bright"].includes(b.voicePitchWarmth) ? b.voicePitchWarmth : cur.voicePitchWarmth,
        voicePace: typeof b.voicePace === "number" && Number.isFinite(b.voicePace) ? Math.max(0.6, Math.min(1.6, b.voicePace)) : cur.voicePace,
        naturalPausesEnabled: typeof b.naturalPausesEnabled === "boolean" ? b.naturalPausesEnabled : cur.naturalPausesEnabled
      };
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || "Creator",
        category: "identity",
        action: "Personality Profile Updated",
        detail: `Updated speaking persona for ${state.twin.personality.creatorName || "creator"} (${state.twin.personality.primaryLanguage}).`
      });
      res.json(await writeReqWorkspace(req, state));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.post("/api/twin/consent", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const { ownerFullName, likenessUsageScope, requireAiDisclosure, attested } = req.body;
      state.twin.consent = {
        attested: Boolean(attested),
        ownerFullName: String(ownerFullName || ""),
        attestedAt: attested ? (/* @__PURE__ */ new Date()).toISOString() : null,
        likenessUsageScope: String(
          likenessUsageScope || "Personal content creation owned by the verified creator only."
        ),
        requireAiDisclosure: Boolean(requireAiDisclosure)
      };
      appendAuditLog(state, {
        actor: ownerFullName || "Creator",
        category: "consent",
        action: attested ? "Biometric Likeness Consent Signed" : "Consent Revoked",
        detail: `Owner: ${ownerFullName || "Unspecified"} \xB7 AI Disclosure: ${requireAiDisclosure ? "Required" : "Optional"}`
      });
      res.json(await writeReqWorkspace(req, state));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.post("/api/trends/refresh", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_" });
      const fetchedItems = [];
      const feedErrors = [];
      const enabledFeeds = state.settings.rssFeeds.filter((f) => f.enabled);
      await Promise.all(
        enabledFeeds.map(async (feed) => {
          try {
            const resp = await safeOutboundFetch(
              feed.url,
              {
                headers: { "User-Agent": "TwinForgeStudio/1.0 (+RSS-Reader)" }
              },
              { timeoutMs: 7e3, maxRedirects: 2 }
            );
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const xml = await resp.text();
            const parsed = parser.parse(xml);
            const rssItems = parsed?.rss?.channel?.item;
            const atomEntries = parsed?.feed?.entry;
            const rawList = Array.isArray(rssItems) ? rssItems : rssItems ? [rssItems] : Array.isArray(atomEntries) ? atomEntries : atomEntries ? [atomEntries] : [];
            for (const entry of rawList.slice(0, 4)) {
              const title = String(entry.title?.["#text"] || entry.title || "").replace(/<[^>]+>/g, "").trim();
              if (!title) continue;
              const rawLink = typeof entry.link === "string" ? entry.link : entry.link?.["@_href"] || entry.link?.[0]?.["@_href"] || feed.url;
              const desc = String(
                entry.description?.["#text"] || entry.description || entry.summary?.["#text"] || entry.summary || ""
              ).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 220);
              const pubDate = entry.pubDate || entry.published || entry.updated || (/* @__PURE__ */ new Date()).toISOString();
              const rel = scoreNicheRelevance(`${title} ${desc}`, state.twin.personality.niche);
              fetchedItems.push({
                id: `trend_${crypto9.createHash("md5").update(title).digest("hex").slice(0, 10)}`,
                topic: title,
                platform: "RSS / News",
                category: feed.defaultCategory,
                sourceUrl: String(rawLink),
                sourceName: feed.name,
                sourceType: "rss",
                discoveredAt: new Date(pubDate).toString() === "Invalid Date" ? (/* @__PURE__ */ new Date()).toISOString() : new Date(pubDate).toISOString(),
                summary: desc || "Live public RSS headline imported without modification.",
                metrics: {
                  available: false,
                  note: "Public RSS feeds do not expose view or engagement counts"
                },
                relevanceScore: rel,
                opportunityScore: Math.min(97, Math.round(rel * 0.96))
              });
            }
          } catch (e) {
            feedErrors.push(`${feed.name}: ${e.message || "fetch failed"}`);
          }
        })
      );
      const existingById = new Map(state.trends.map((t) => [t.id, t]));
      for (const item of fetchedItems) {
        existingById.set(item.id, item);
      }
      state.trends = Array.from(existingById.values()).sort((a, b) => new Date(b.discoveredAt).getTime() - new Date(a.discoveredAt).getTime()).slice(0, 40);
      appendAuditLog(state, {
        actor: "Trend Radar",
        category: "intelligence",
        action: "Live RSS Sync Completed",
        detail: `Imported ${fetchedItems.length} live feed articles across ${enabledFeeds.length} sources.`
      });
      const saved = await writeReqWorkspace(req, state);
      res.json({ workspace: saved, fetchedCount: fetchedItems.length, feedErrors });
    } catch (err) {
      res.status(500).json({ error: err.message || "Failed to refresh RSS feeds." });
    }
  });
  app.post("/api/trends/import", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const { topic, platform, category, sourceUrl, summary, views, engagementRate } = req.body;
      if (!topic || !String(topic).trim()) {
        return res.status(400).json({ error: "Trend topic is required." });
      }
      const rel = scoreNicheRelevance(`${topic} ${summary || ""}`, state.twin.personality.niche);
      const hasMetrics = Boolean(views && String(views).trim() || engagementRate && String(engagementRate).trim());
      let cleanSourceUrl = "";
      if (typeof sourceUrl === "string" && sourceUrl.trim()) {
        try {
          const parsedUrl = new URL(sourceUrl.trim());
          if (parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:") {
            cleanSourceUrl = parsedUrl.toString();
          }
        } catch {
          cleanSourceUrl = "";
        }
      }
      const item = {
        id: `trend_${crypto9.randomUUID().slice(0, 8)}`,
        topic: String(topic).trim(),
        platform: platform || "Manual",
        category: category || "Rising",
        sourceUrl: cleanSourceUrl,
        sourceName: "Creator Manual Import",
        sourceType: "manual",
        discoveredAt: (/* @__PURE__ */ new Date()).toISOString(),
        summary: String(summary || "Manually curated creator trend brief."),
        metrics: hasMetrics ? {
          available: true,
          views: views ? String(views) : void 0,
          engagementRate: engagementRate ? String(engagementRate) : void 0,
          note: "Observed metrics supplied manually by creator"
        } : {
          available: false,
          note: "No external platform metrics attached"
        },
        relevanceScore: rel,
        opportunityScore: Math.min(98, rel + 2)
      };
      state.trends.unshift(item);
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || "Creator",
        category: "intelligence",
        action: "Trend Imported Manually",
        detail: `${item.topic} (${item.platform} \xB7 ${item.category})`
      });
      res.json(await writeReqWorkspace(req, state));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.post("/api/intelligence/fetch-online", async (req, res) => {
    try {
      const { ownerKey, personalGemini, state } = await readReqWorkspace(req);
      const { genre, query, language, alsoImportToRadar } = req.body;
      const targetGenre = genre || "Knowledge";
      const targetLang = language || state.twin.personality.primaryLanguage || "Hindi";
      if (isGeminiConfigured(personalGemini.apiKey)) {
        const q = await consumeFreeGeminiQuota(req, ownerKey, 1, personalGemini.isPersonalByo);
        if (!q.ok) return res.status(429).json({ error: q.error });
      }
      const { ideas, groundingSources } = await fetchOnlineViralIdeas({
        genre: targetGenre,
        query: query ? String(query) : void 0,
        language: targetLang,
        personality: state.twin.personality,
        geminiApiKey: personalGemini.apiKey
      });
      const existing = Array.isArray(state.onlineIdeas) ? state.onlineIdeas : [];
      state.onlineIdeas = [...ideas, ...existing].slice(0, 30);
      if (alsoImportToRadar) {
        const mappedCat = targetGenre === "Comedy" ? "Comedy" : targetGenre === "Science" ? "Science" : targetGenre === "Knowledge" || targetGenre === "History & Facts" ? "Knowledge" : targetGenre === "Tech & AI" ? "Technology" : targetGenre === "Business & Finance" ? "Business" : "Viral";
        for (const idea of ideas.slice(0, 4)) {
          const id = `trend_${crypto9.createHash("md5").update(idea.title).digest("hex").slice(0, 10)}`;
          if (!state.trends.some((t) => t.id === id)) {
            state.trends.unshift({
              id,
              topic: idea.title,
              platform: "Online Search",
              category: mappedCat,
              sourceUrl: idea.sourceUrl || "",
              sourceName: idea.sourceTitle || "Google Search Grounded Discovery",
              sourceType: "web_search",
              discoveredAt: idea.fetchedAt,
              summary: `${idea.hookIdea} \u2014 ${idea.suggestedAngle}`,
              metrics: {
                available: false,
                note: `Web-grounded ${targetGenre} idea \xB7 ${idea.viralTrigger}`
              },
              relevanceScore: 91,
              opportunityScore: 93
            });
          }
        }
      }
      appendAuditLog(state, {
        actor: "Gemini Web Search",
        category: "intelligence",
        action: `Fetched Online Viral Ideas (${targetGenre})`,
        detail: `Discovered ${ideas.length} grounded ${targetGenre} ideas (${groundingSources.length} web sources).`
      });
      const saved = await writeReqWorkspace(req, state);
      res.json({ workspace: saved, ideas, groundingSources });
    } catch (err) {
      res.status(500).json({ error: err.message || "Failed to fetch online viral ideas." });
    }
  });
  app.post("/api/intelligence/create-blank", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const { title, trendTopic, genre, writingStyle, language, hook3s, body, cta } = req.body;
      const lang = language || state.twin.personality.primaryLanguage || "Hindi";
      const topicTitle = String(title || trendTopic || "").trim() || `Custom ${genre || "Creator"} Script`;
      const h = String(hook3s || "").trim() || "Wait \u2014 what if everything you assumed about this was upside down?";
      const b = String(body || "").trim() || "Write or paste your full monologue here (target 75+ words for a 30+ second video), or use the AI Writing Tools above to punch up your hook, add comedy or science facts, and translate into natural Hindi or Hinglish.";
      const c = String(cta || "").trim() || "Follow and comment your favorite part below.";
      const wc = `${h} ${b} ${c}`.trim().split(/\s+/).filter(Boolean).length;
      const varId = `var_${Date.now()}_0`;
      const now = (/* @__PURE__ */ new Date()).toISOString();
      const pack = {
        id: `scr_${crypto9.randomUUID().slice(0, 8)}`,
        trendTopic: topicTitle,
        genre: genre || "Knowledge",
        writingStyle: writingStyle || "Viral Hook & Curiosity",
        language: lang,
        recommendedFormat: "Talking-Head",
        thesis: "Creator original script authored directly inside Content Intelligence.",
        audiencePainPoint: "Custom creator angle.",
        ctaStrategy: c,
        selectedVariantId: varId,
        variants: [
          {
            id: varId,
            toneName: "Natural & Conversational",
            hook3s: h,
            body: b,
            cta: c,
            wordCount: wc,
            estimatedDurationSec: Math.max(30, Math.round(wc / 2.3))
          }
        ],
        approvalStatus: "draft",
        createdAt: now,
        updatedAt: now
      };
      state.scripts.unshift(pack);
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || "Creator",
        category: "intelligence",
        action: "Created Custom Script Draft",
        detail: `${topicTitle} (${pack.genre} \xB7 ${lang})`
      });
      const saved = await writeReqWorkspace(req, state);
      res.json({ workspace: saved, scriptId: pack.id });
    } catch (err) {
      res.status(500).json({ error: err.message || "Failed to create blank script." });
    }
  });
  app.post("/api/intelligence/generate", async (req, res) => {
    try {
      const { ownerKey, personalGemini, state } = await readReqWorkspace(req);
      const {
        trendId,
        trendTopic,
        trendSummary,
        language,
        targetDurationSec,
        genre,
        writingStyle,
        sourceUrl
      } = req.body;
      if (!trendTopic) return res.status(400).json({ error: "A trend topic or prompt is required." });
      if (isGeminiConfigured(personalGemini.apiKey)) {
        const q = await consumeFreeGeminiQuota(req, ownerKey, 1, personalGemini.isPersonalByo);
        if (!q.ok) return res.status(429).json({ error: q.error });
      }
      const result = await generateIntelligenceScripts({
        trendTopic: String(trendTopic),
        trendSummary: String(trendSummary || trendTopic),
        language: language || state.twin.personality.primaryLanguage || "English",
        personality: state.twin.personality,
        targetDurationSec: Math.max(MIN_VIDEO_DURATION_SEC, Number(targetDurationSec) || 35),
        genre,
        writingStyle,
        sourceUrl,
        geminiApiKey: personalGemini.apiKey
      });
      const pack = {
        id: `scr_${crypto9.randomUUID().slice(0, 8)}`,
        trendId: trendId || void 0,
        ...result,
        approvalStatus: "draft",
        createdAt: (/* @__PURE__ */ new Date()).toISOString(),
        updatedAt: (/* @__PURE__ */ new Date()).toISOString()
      };
      state.scripts.unshift(pack);
      appendAuditLog(state, {
        actor: "Gemini 4 Hydrogen",
        category: "intelligence",
        action: `Generated ${pack.variants.length} ${pack.genre || "Viral"} Scripts`,
        detail: `${pack.trendTopic.slice(0, 56)} (${pack.language})`
      });
      const saved = await writeReqWorkspace(req, state);
      res.json({ workspace: saved, scriptId: pack.id });
    } catch (err) {
      res.status(500).json({ error: err.message || "Script generation failed." });
    }
  });
  app.post("/api/intelligence/:id/rewrite", async (req, res) => {
    try {
      const { ownerKey, personalGemini, state } = await readReqWorkspace(req);
      const pack = state.scripts.find((s) => s.id === req.params.id);
      if (!pack) return res.status(404).json({ error: "Script pack not found." });
      const { variantId, action } = req.body;
      const targetVar = pack.variants.find((v) => v.id === variantId) || pack.variants.find((v) => v.id === pack.selectedVariantId) || pack.variants[0];
      if (!targetVar) return res.status(404).json({ error: "Script variant not found." });
      if (isGeminiConfigured(personalGemini.apiKey)) {
        const q = await consumeFreeGeminiQuota(req, ownerKey, 1, personalGemini.isPersonalByo);
        if (!q.ok) return res.status(429).json({ error: q.error });
      }
      const rewritten = await rewriteScriptVariant({
        hook3s: targetVar.hook3s,
        body: targetVar.body,
        cta: targetVar.cta,
        action,
        genre: pack.genre,
        writingStyle: pack.writingStyle,
        language: pack.language,
        personality: state.twin.personality,
        geminiApiKey: personalGemini.apiKey
      });
      targetVar.hook3s = rewritten.hook3s;
      targetVar.body = rewritten.body;
      targetVar.cta = rewritten.cta;
      targetVar.wordCount = rewritten.wordCount;
      targetVar.estimatedDurationSec = rewritten.estimatedDurationSec;
      if (action === "to_hindi") pack.language = "Hindi";
      else if (action === "to_hinglish") pack.language = "Hinglish";
      else if (action === "to_english") pack.language = "English";
      pack.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
      appendAuditLog(state, {
        actor: "Gemini Writing Assistant",
        category: "intelligence",
        action: `Script Rewritten (${action})`,
        detail: `${pack.trendTopic.slice(0, 54)} (${rewritten.wordCount} words)`
      });
      const saved = await writeReqWorkspace(req, state);
      res.json({ workspace: saved, action });
    } catch (err) {
      res.status(500).json({ error: err.message || "Script rewrite failed." });
    }
  });
  app.put("/api/intelligence/:id", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const idx = state.scripts.findIndex((s) => s.id === req.params.id);
      if (idx === -1) return res.status(404).json({ error: "Script pack not found." });
      const cur = state.scripts[idx];
      const b = req.body || {};
      const approvalStatus = ["draft", "approved", "rejected"].includes(b.approvalStatus) ? b.approvalStatus : cur.approvalStatus;
      state.scripts[idx] = {
        ...cur,
        trendTopic: typeof b.trendTopic === "string" ? b.trendTopic.slice(0, 240) : cur.trendTopic,
        thesis: typeof b.thesis === "string" ? b.thesis.slice(0, 600) : cur.thesis,
        audiencePainPoint: typeof b.audiencePainPoint === "string" ? b.audiencePainPoint.slice(0, 600) : cur.audiencePainPoint,
        ctaStrategy: typeof b.ctaStrategy === "string" ? b.ctaStrategy.slice(0, 400) : cur.ctaStrategy,
        language: ["English", "Hindi", "Hinglish"].includes(b.language) ? b.language : cur.language,
        selectedVariantId: typeof b.selectedVariantId === "string" ? b.selectedVariantId.slice(0, 80) : cur.selectedVariantId,
        variants: Array.isArray(b.variants) ? b.variants.slice(0, 6) : cur.variants,
        approvalStatus,
        updatedAt: (/* @__PURE__ */ new Date()).toISOString()
      };
      if (approvalStatus === "approved" && cur.approvalStatus !== "approved") {
        appendAuditLog(state, {
          actor: state.twin.personality.creatorName || "Creator",
          category: "intelligence",
          action: "Script Approved for Studio",
          detail: state.scripts[idx].trendTopic.slice(0, 72)
        });
      }
      res.json(await writeReqWorkspace(req, state));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.post("/api/voice/audition", async (req, res) => {
    try {
      const { ownerKey, personalGemini, state } = await readReqWorkspace(req);
      const {
        text,
        provider,
        voiceIdentity,
        language,
        emotion,
        speakingSpeed,
        prosodyPreset,
        pitchWarmth,
        naturalPauses,
        productionStyle
      } = req.body;
      if (!text || !text.trim()) {
        return res.status(400).json({ error: "Audition script text is required." });
      }
      const filename = `audition_${Date.now()}_${crypto9.randomUUID().slice(0, 5)}.wav`;
      const outPath = path12.join(AUDIO_DIR, filename);
      let actualTtsModel = "";
      let resolvedProvider = provider;
      let resolvedVoiceLabel = voiceIdentity || "en-US-AndrewMultilingualNeural";
      let fallbackNotice;
      if (provider === "free_hindi_neural") {
        try {
          const persona = state.twin.personality;
          const isComedy = productionStyle === "comedy_skit";
          const effectiveSpeed = isComedy ? Math.max(1.12, Number(speakingSpeed) || persona.voicePace || 1.14) : Number(speakingSpeed) || persona.voicePace || 1.08;
          const effectivePreset = prosodyPreset || (isComedy ? "lively_creator" : persona.voiceProsodyPreset || "friendly_explainer");
          const edgeRes = await synthesizeEdgeNeuralSpeechWav({
            text: text.slice(0, 2200),
            voiceIdentity: voiceIdentity || persona.preferredVoiceId || "en-US-AndrewMultilingualNeural",
            language: language || "Hindi",
            speakingSpeed: effectiveSpeed,
            prosodyPreset: effectivePreset,
            pitchWarmth: pitchWarmth || (isComedy ? "bright" : persona.voicePitchWarmth || "warm"),
            naturalPauses: typeof naturalPauses === "boolean" ? naturalPauses : persona.naturalPausesEnabled !== false,
            outputWavPath: outPath
          });
          actualTtsModel = edgeRes.voiceUsed;
          resolvedVoiceLabel = `${edgeRes.voiceUsed} (Free Conversational Hindi Neural)`;
        } catch (edgeErr) {
          const q = await consumeFreeGeminiQuota(req, ownerKey, 1, personalGemini.isPersonalByo);
          if (!q.ok) {
            return res.status(429).json({
              error: `Free Edge TTS stream temporarily unreachable (${edgeErr.message || "network"}) and ${q.error}`
            });
          }
          const ttsResult = await synthesizeGeminiSpeechWav({
            text: text.slice(0, 900),
            provider: "gemini_lite_tts",
            voiceIdentity: "Charon",
            language: language || "Hindi",
            emotion: emotion || "Conversational Editorial",
            outputWavPath: outPath,
            geminiApiKey: personalGemini.apiKey
          });
          resolvedProvider = "gemini_lite_tts";
          actualTtsModel = ttsResult.modelUsed;
          resolvedVoiceLabel = `Charon (${ttsResult.modelUsed} Fallback)`;
          fallbackNotice = `Free Edge Hindi Neural stream unavailable (${edgeErr.message || "network"}); synthesized via ${ttsResult.modelUsed}.`;
        }
      } else if (provider === "ambient_studio") {
        const words = text.trim().split(/\s+/).filter(Boolean).length;
        const dur = Math.max(8, Math.min(45, Math.round(words / 2.3) || 10));
        await synthesizeAmbientStudioWav({ durationSec: dur, outputWavPath: outPath });
        resolvedVoiceLabel = "Studio Harmonic Beat ($0.00)";
      } else if (provider === "kokoro_local" || provider === "piper_local") {
        const connector = state.integrations.find((i) => i.id === "kokoro_local");
        if (!connector?.endpointUrl) {
          return res.status(400).json({
            error: "Local Kokoro/Piper endpoint URL is not configured in Integrations. Switch to Free Natural Hindi Neural Voice ($0.00) or Gemini Speech."
          });
        }
        const resp = await safeOutboundFetch(
          connector.endpointUrl,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text, voice: voiceIdentity, language })
          },
          { timeoutMs: 25e3, maxRedirects: 2 }
        );
        if (!resp.ok) {
          return res.status(502).json({
            error: `TTS endpoint returned HTTP ${resp.status}. Never silently substituting a different voice.`
          });
        }
        const buf = Buffer.from(await resp.arrayBuffer());
        await fs13.writeFile(outPath, buf);
        resolvedVoiceLabel = `${voiceIdentity || "Kokoro External"} (Configured Endpoint)`;
      } else if (provider === "elevenlabs_webhook") {
        const connector = state.integrations.find((i) => i.id === "elevenlabs_webhook");
        if (!connector?.endpointUrl) {
          return res.status(400).json({
            error: "ElevenLabs Personal Voice Clone connector requires YOUR endpoint URL and API key in Integrations so ElevenLabs bills your account ($0.00 developer bill)."
          });
        }
        const { url, headers, method } = buildHttpNodeRequestConfig(connector);
        const resp = await safeOutboundFetch(
          url,
          {
            method: method === "GET" ? "POST" : method,
            headers,
            body: JSON.stringify({
              text,
              model_id: "eleven_multilingual_v2",
              voiceIdentity,
              language,
              emotion
            })
          },
          { timeoutMs: 25e3, maxRedirects: 2 }
        );
        if (!resp.ok) {
          const errText = (await resp.text().catch(() => "")).slice(0, 180);
          return res.status(502).json({
            error: `ElevenLabs webhook returned HTTP ${resp.status}${errText ? `: ${errText}` : ""}. Verify your personal API token in Integrations.`
          });
        }
        const buf = Buffer.from(await resp.arrayBuffer());
        await fs13.writeFile(outPath, buf);
        resolvedVoiceLabel = `${voiceIdentity || "Authorized Cloned Voice"} (Your Token)`;
      } else {
        const q = await consumeFreeGeminiQuota(req, ownerKey, 1, personalGemini.isPersonalByo);
        if (!q.ok) {
          return res.status(429).json({ error: q.error });
        }
        const ttsResult = await synthesizeGeminiSpeechWav({
          text: text.slice(0, 900),
          provider,
          voiceIdentity: voiceIdentity || "Charon",
          language: language || "English",
          emotion: emotion || "Conversational Editorial",
          outputWavPath: outPath,
          geminiApiKey: personalGemini.apiKey
        });
        actualTtsModel = ttsResult.modelUsed;
        resolvedVoiceLabel = `${voiceIdentity || "Charon"} (${personalGemini.isPersonalByo ? "Your Gemini Key" : "Studio Preset \u2014 Non-Cloned"})`;
        fallbackNotice = `${actualTtsModel ? `Synthesized via ${actualTtsModel}. ` : ""}${personalGemini.isPersonalByo ? "Billed strictly to your own Gemini API key." : "Using Gemini studio voice persona (not a personal voice clone). Configure ElevenLabs or your own Gemini key in Integrations."}`;
      }
      const durationSec = await getMediaDurationSec(outPath) || Math.max(3, Math.round(text.split(/\s+/).length / 2.3));
      const estCost = resolvedProvider === "elevenlabs_webhook" ? Number((durationSec / 60 * 0.18).toFixed(4)) : 0;
      const providerLabel = resolvedProvider === "free_hindi_neural" ? "Free Natural Hindi / Indian Neural Voice" : resolvedProvider === "ambient_studio" ? "Free Studio Rhythm Bed" : actualTtsModel === "gemini-2.5-flash-preview-tts" ? "Gemini 2.5 Flash Preview TTS" : resolvedProvider === "gemini_flash_tts" ? "Gemini 3.8 Flash TTS" : resolvedProvider === "gemini_lite_tts" ? "Gemini 3.8 Flash Lite TTS" : resolvedProvider === "elevenlabs_webhook" ? "ElevenLabs Personal Clone (Your Token)" : "Local Kokoro / Piper";
      const audition = {
        id: `aud_${crypto9.randomUUID().slice(0, 8)}`,
        provider: resolvedProvider,
        providerLabel,
        voiceIdentity: resolvedVoiceLabel,
        language,
        emotion,
        text: text.slice(0, 400),
        audioUrl: `/api/media/audio/${filename}`,
        durationSec,
        estimatedCostUsd: estCost,
        actualCostUsd: estCost,
        usedFallbackNotice: fallbackNotice,
        createdAt: (/* @__PURE__ */ new Date()).toISOString()
      };
      state.auditions.unshift(audition);
      state.settings.currentMonthSpendUsd = Number((state.settings.currentMonthSpendUsd + estCost).toFixed(4));
      appendAuditLog(state, {
        actor: providerLabel,
        category: "cost",
        action: "Voice Audition Generated",
        detail: `${durationSec}s WAV synthesized (${audition.voiceIdentity})`,
        costImpactUsd: estCost
      });
      const saved = await writeReqWorkspace(req, state);
      res.json({ workspace: saved, audition });
    } catch (err) {
      res.status(500).json({ error: err.message || "Voice audition failed." });
    }
  });
  app.post("/api/studio/estimate", async (req, res) => {
    try {
      const { personalGemini, state } = await readReqWorkspace(req);
      const { qualityTier, voiceProvider, visualProvider, durationSec } = req.body;
      const safeDur = Math.max(MIN_VIDEO_DURATION_SEC, Number(durationSec) || MIN_VIDEO_DURATION_SEC);
      const qTier = qualityTier || "local_free";
      const vProv = voiceProvider || "free_hindi_neural";
      const visProv = visualProvider || "ffmpeg_local";
      const veoGate = visProv === "gemini_omni_veo" ? await evaluatePaidVeoAccess({
        req,
        hasPersonalGeminiKey: personalGemini.isPersonalByo
      }) : void 0;
      const estimate = estimateJobCost(state, qTier, vProv, visProv, safeDur, veoGate);
      res.json(estimate);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.get("/api/studio/prompt-library", (_req, res) => {
    res.json({ templates: VISUAL_PROMPT_LIBRARY });
  });
  app.post("/api/studio/plan-visuals", async (req, res) => {
    try {
      const { mode, ownerKey, personalGemini, state } = await readReqWorkspace(req);
      const {
        title,
        scriptText,
        language,
        format,
        genre,
        writingStyle,
        emotion,
        backgroundStyle,
        presenterMode,
        productionStyle,
        shootingAngle,
        voiceIdentity,
        portraitAssetId,
        beatTemplateOverrides
      } = req.body;
      const normalizedOverrides = {};
      if (beatTemplateOverrides && typeof beatTemplateOverrides === "object") {
        for (const [k, v] of Object.entries(beatTemplateOverrides)) {
          const num = Number(k);
          if (Number.isInteger(num) && num >= 0 && num < 6 && typeof v === "string" && v.trim()) {
            normalizedOverrides[num] = v.trim();
          }
        }
      }
      const imageAssets = state.twin.faceAssets.filter((f) => !/\.(mp4|mov|webm)$/i.test(f.url)).map((f) => ({
        id: f.id,
        url: f.url,
        diskPath: resolveLocalAssetPath(f.url) || void 0
      }));
      let allowGeminiVision = false;
      if (isGeminiConfigured(personalGemini.apiKey)) {
        if (personalGemini.isPersonalByo) {
          allowGeminiVision = true;
        } else {
          const q = await inspectFreeGeminiQuota(req, ownerKey);
          if (q.hourlyRemaining > 0 && q.dailyRemaining > 0) {
            allowGeminiVision = true;
            await consumeFreeGeminiQuota(req, ownerKey, 1, false);
          }
        }
      }
      const planned = await planAndFetchScriptVisuals({
        title: String(title || "TwinForge Studio Production"),
        scriptText: String(scriptText || title || ""),
        language: language || state.twin.personality.primaryLanguage,
        format,
        genre,
        writingStyle,
        emotion,
        backgroundStyle: backgroundStyle || "Auto-Match Script Theme",
        presenterMode: presenterMode || "auto_match",
        productionStyle: productionStyle || "auto_genre",
        shootingAngle: shootingAngle || "auto_director",
        voiceIdentity: voiceIdentity || state.twin.personality.preferredVoiceId,
        mode,
        twinFaceImageAssets: allowGeminiVision ? imageAssets : [],
        preferredPortraitId: portraitAssetId,
        beatTemplateOverrides: normalizedOverrides,
        geminiApiKey: personalGemini.apiKey
      });
      res.json({
        beats: planned.beats,
        presenterModeResolved: planned.presenter.presenterModeResolved,
        presenterLabel: planned.presenter.presenterLabel,
        presenterImageUrls: planned.presenter.presenterImageUrls,
        productionStyleResolved: planned.productionStyleResolved,
        visionAnalysisUsed: planned.visionAnalysisUsed
      });
    } catch (err) {
      res.status(500).json({ error: err.message || "Visual planning failed." });
    }
  });
  app.post("/api/studio/render", async (req, res) => {
    try {
      const { mode, ownerKey, personalGemini, state } = await readReqWorkspace(req);
      const {
        title,
        scriptId,
        trendTopic,
        scriptText,
        qualityTier,
        voiceProvider,
        voiceIdentity,
        visualProvider,
        aspectRatio,
        format,
        language,
        emotion,
        framing,
        backgroundStyle,
        wardrobeNote,
        speakingSpeed,
        voiceIntensity,
        subtitlesEnabled,
        aiDisclosureWatermark,
        portraitAssetId,
        auditionAudioUrl,
        targetDurationSec,
        approvedPaidCharge
      } = req.body;
      if (!state.twin.consent.attested) {
        return res.status(403).json({
          error: "Biometric likeness consent must be attested in My Digital Twin before generating digital twin videos."
        });
      }
      const words = (scriptText || title || "").trim().split(/\s+/).filter(Boolean).length;
      const estSec = Math.max(
        MIN_VIDEO_DURATION_SEC,
        Math.min(120, Math.round(Number(targetDurationSec) || Math.round(words / 2.2) || MIN_VIDEO_DURATION_SEC))
      );
      const veoGate = visualProvider === "gemini_omni_veo" ? await evaluatePaidVeoAccess({
        req,
        hasPersonalGeminiKey: personalGemini.isPersonalByo
      }) : void 0;
      const costEst = estimateJobCost(state, qualityTier, voiceProvider, visualProvider, estSec, veoGate);
      if (visualProvider === "gemini_omni_veo" && (!veoGate || !veoGate.allowed)) {
        return res.status(403).json({
          error: veoGate?.reason || "Developer Zero-Bill Shield is ACTIVE: Server-hosted Gemini Omni / Veo is locked ($0.00 developer risk).",
          code: "PAID_VEO_LOCKED_ZERO_DEV_BILL",
          estimate: costEst
        });
      }
      if (costEst.requiresExplicitPaidApproval && !approvedPaidCharge) {
        return res.status(402).json({
          error: "Explicit user cost authorization required before executing this render.",
          estimate: costEst
        });
      }
      let externalPaidConnector;
      if (visualProvider === "liveportrait_webhook" || visualProvider === "heygen_webhook" || visualProvider === "custom_paid_video_webhook") {
        const lookupId = visualProvider === "custom_paid_video_webhook" ? "custom_paid_video_webhook" : "liveportrait_heygen";
        externalPaidConnector = state.integrations.find((i) => i.id === lookupId);
        if (!externalPaidConnector?.endpointUrl) {
          return res.status(400).json({
            error: `${visualProvider === "custom_paid_video_webhook" ? "Custom Paid Video API" : "External LivePortrait/HeyGen"} endpoint URL and YOUR API token must be configured in Integrations so you pay your own provider bill ($0.00 developer bill).`
          });
        }
        const cfg = buildHttpNodeRequestConfig(externalPaidConnector);
        const hasAuth = Boolean(externalPaidConnector.apiToken?.trim()) || Object.keys(cfg.headers).some((k) => k.toLowerCase() !== "content-type");
        if (!hasAuth) {
          return res.status(400).json({
            error: `${externalPaidConnector.name} requires YOUR own API Token / Authorization key in Integrations before rendering ($0.00 developer cost).`
          });
        }
      }
      const twinFaceImgAssets = state.twin.faceAssets.filter((f) => !/\.(mp4|mov|webm)$/i.test(f.url)).map((f) => ({
        id: f.id,
        url: f.url,
        diskPath: resolveLocalAssetPath(f.url) || void 0
      }));
      const rawOverrides = req.body.beatTemplateOverrides;
      const normalizedRenderOverrides = {};
      if (rawOverrides && typeof rawOverrides === "object") {
        for (const [k, v] of Object.entries(rawOverrides)) {
          const num = Number(k);
          if (Number.isInteger(num) && num >= 0 && num < 6 && typeof v === "string" && v.trim()) {
            normalizedRenderOverrides[num] = v.trim();
          }
        }
      }
      const plannedVisuals = await planAndFetchScriptVisuals({
        title: title || "TwinForge Studio Production",
        scriptText: scriptText || title || "",
        language: language || state.twin.personality.primaryLanguage,
        format: format || "Talking-Head",
        genre: req.body.genre,
        writingStyle: req.body.writingStyle,
        emotion,
        backgroundStyle: backgroundStyle || "Auto-Match Script Theme",
        presenterMode: req.body.presenterMode || "auto_match",
        productionStyle: req.body.productionStyle || "auto_genre",
        shootingAngle: req.body.shootingAngle || "auto_director",
        voiceIdentity: voiceIdentity || state.twin.personality.preferredVoiceId,
        mode,
        twinFaceImageAssets: twinFaceImgAssets,
        preferredPortraitId: portraitAssetId,
        beatTemplateOverrides: normalizedRenderOverrides,
        geminiApiKey: personalGemini.apiKey
      });
      const chosenAsset = state.twin.faceAssets.find((f) => f.id === portraitAssetId) || state.twin.faceAssets[0];
      const portraitPath = plannedVisuals.presenter.presenterDiskPaths[0] || resolveLocalAssetPath(chosenAsset?.url) || plannedVisuals.beatDiskPaths.find((p) => Boolean(p));
      if (!portraitPath) {
        return res.status(400).json({
          error: "Please upload a portrait or select a presenter/faceless documentary mode before rendering."
        });
      }
      const startMs = Date.now();
      let audioPath = resolveLocalAssetPath(auditionAudioUrl) || void 0;
      let actualVoiceCost = 0;
      if (!audioPath && (scriptText?.trim() || title?.trim())) {
        const spokenText = (scriptText || title).trim();
        if (voiceProvider === "free_hindi_neural") {
          const wavName = `render_hindi_${Date.now()}_${crypto9.randomUUID().slice(0, 4)}.wav`;
          const wavOut = path12.join(AUDIO_DIR, wavName);
          const persona = state.twin.personality;
          const isComedy = plannedVisuals.productionStyleResolved === "comedy_skit";
          const effectiveSpeed = isComedy ? Math.max(1.12, Number(speakingSpeed) || persona.voicePace || 1.14) : Number(speakingSpeed) || persona.voicePace || 1.08;
          const effectivePreset = req.body.prosodyPreset || (isComedy ? "lively_creator" : persona.voiceProsodyPreset || "friendly_explainer");
          try {
            await synthesizeEdgeNeuralSpeechWav({
              text: spokenText.slice(0, 2200),
              voiceIdentity: voiceIdentity || persona.preferredVoiceId || "en-US-AndrewMultilingualNeural",
              language: language || "Hindi",
              speakingSpeed: effectiveSpeed,
              prosodyPreset: effectivePreset,
              pitchWarmth: req.body.pitchWarmth || (isComedy ? "bright" : persona.voicePitchWarmth || "warm"),
              naturalPauses: typeof req.body.naturalPauses === "boolean" ? req.body.naturalPauses : persona.naturalPausesEnabled !== false,
              outputWavPath: wavOut
            });
            audioPath = wavOut;
            actualVoiceCost = 0;
          } catch {
            const q = await consumeFreeGeminiQuota(req, ownerKey, 1, personalGemini.isPersonalByo);
            if (!q.ok) return res.status(429).json({ error: q.error });
            await synthesizeGeminiSpeechWav({
              text: spokenText.slice(0, 900),
              provider: "gemini_lite_tts",
              voiceIdentity: "Charon",
              language: language || "Hindi",
              emotion: emotion || "Conversational",
              outputWavPath: wavOut,
              geminiApiKey: personalGemini.apiKey
            });
            audioPath = wavOut;
            actualVoiceCost = 0;
          }
        } else if (voiceProvider === "elevenlabs_webhook") {
          const elConn = state.integrations.find((i) => i.id === "elevenlabs_webhook");
          if (!elConn?.endpointUrl) {
            return res.status(400).json({
              error: "ElevenLabs Personal Voice Clone requires YOUR endpoint URL and API token in Integrations ($0.00 developer cost)."
            });
          }
          const { url, headers, method } = buildHttpNodeRequestConfig(elConn);
          const elResp = await safeOutboundFetch(
            url,
            {
              method: method === "GET" ? "POST" : method,
              headers,
              body: JSON.stringify({
                text: spokenText.slice(0, 1500),
                model_id: "eleven_multilingual_v2",
                voiceIdentity,
                language,
                emotion
              })
            },
            { timeoutMs: 25e3, maxRedirects: 2 }
          );
          if (!elResp.ok) {
            const errTxt = (await elResp.text().catch(() => "")).slice(0, 180);
            return res.status(502).json({
              error: `ElevenLabs webhook failed (HTTP ${elResp.status})${errTxt ? `: ${errTxt}` : ""}.`
            });
          }
          const wavName = `render_el_${Date.now()}_${crypto9.randomUUID().slice(0, 4)}.wav`;
          const wavOut = path12.join(AUDIO_DIR, wavName);
          await fs13.writeFile(wavOut, Buffer.from(await elResp.arrayBuffer()));
          audioPath = wavOut;
          actualVoiceCost = costEst.estimatedVoiceUsd;
        } else if (voiceProvider === "gemini_flash_tts" || voiceProvider === "gemini_lite_tts") {
          const q = await consumeFreeGeminiQuota(req, ownerKey, 1, personalGemini.isPersonalByo);
          if (!q.ok) return res.status(429).json({ error: q.error });
          const wavName = `render_tts_${Date.now()}_${crypto9.randomUUID().slice(0, 4)}.wav`;
          const wavOut = path12.join(AUDIO_DIR, wavName);
          await synthesizeGeminiSpeechWav({
            text: spokenText.slice(0, 900),
            provider: voiceProvider,
            voiceIdentity: voiceIdentity || "Charon",
            language: language || "English",
            emotion: emotion || "Editorial",
            outputWavPath: wavOut,
            geminiApiKey: personalGemini.apiKey
          });
          audioPath = wavOut;
          actualVoiceCost = costEst.estimatedVoiceUsd;
        }
      }
      const jobId = `vid_${crypto9.randomUUID().slice(0, 8)}`;
      const outVideoName = `${jobId}.mp4`;
      const outThumbName = `${jobId}.jpg`;
      const outVideoPath = path12.join(VIDEOS_DIR, outVideoName);
      const outThumbPath = path12.join(COVERS_DIR, outThumbName);
      let actualVisualCost = 0;
      let durationSec = estSec;
      let provenanceNote = "";
      let costBilledTo = voiceProvider === "elevenlabs_webhook" ? "tester_byo_token" : personalGemini.isPersonalByo && (voiceProvider === "gemini_flash_tts" || voiceProvider === "gemini_lite_tts") ? "user_byo_gemini" : "free";
      if (visualProvider === "gemini_omni_veo") {
        const rawVeoPath = path12.join(VIDEOS_DIR, `${jobId}_raw_veo.mp4`);
        const veoAspect = aspectRatio === "16:9" ? "16:9" : "9:16";
        await generatePremiumVeoClip({
          portraitImagePath: portraitPath,
          prompt: `Photorealistic studio talking-head creator speaking calmly with natural blinking, subtle head movement, and ${emotion} expression. Framing: ${framing}. Lighting: warm architectural studio. Wardrobe: ${wardrobeNote || "tailored blazer"}.`,
          aspectRatio: veoAspect,
          durationSec: Math.min(10, Math.max(4, Math.round(estSec))),
          outputRawMp4Path: rawVeoPath,
          geminiApiKey: veoGate?.billedTo === "owner" ? void 0 : personalGemini.apiKey
        });
        const mastered = await muxAudioAndWatermarkOnVideoFFmpeg({
          sourceVideoPath: rawVeoPath,
          audioPath,
          aiDisclosureWatermark,
          watermarkText: state.settings.watermarkText,
          outputVideoPath: outVideoPath,
          outputThumbPath: outThumbPath
        });
        durationSec = mastered.durationSec;
        actualVisualCost = costEst.estimatedVisualUsd;
        costBilledTo = veoGate?.billedTo === "owner" ? "owner" : "user_byo_gemini";
        provenanceNote = veoGate?.billedTo === "owner" ? "Gemini Omni / Veo Motion (Owner Unlocked) + Local FFmpeg Mastering" : "Gemini Omni / Veo Motion (Your Personal Gemini Key) + Local FFmpeg Mastering";
      } else if (externalPaidConnector) {
        const reqOrigin = `${req.headers["x-forwarded-proto"] || req.protocol}://${req.headers["x-forwarded-host"] || req.get("host")}`;
        const rawWorkerMp4 = path12.join(VIDEOS_DIR, `${jobId}_raw_worker.mp4`);
        const publicPortraitUrl = chosenAsset?.url ? `${reqOrigin}${chosenAsset.url}` : "";
        const publicAudioUrl = audioPath ? `${reqOrigin}/api/media/audio/${path12.basename(audioPath)}` : "";
        await dispatchExternalPaidVideoWorker({
          connector: externalPaidConnector,
          vars: {
            id: jobId,
            title: title || "TwinForge Production",
            scriptText: scriptText || title || "",
            aspectRatio: aspectRatio || "9:16",
            emotion: emotion || "Conversational",
            portraitUrl: publicPortraitUrl,
            audioUrl: publicAudioUrl,
            durationSec: String(estSec)
          },
          defaultPayload: {
            jobId,
            provider: visualProvider,
            title,
            scriptText,
            aspectRatio: aspectRatio || "9:16",
            emotion,
            durationSec: estSec,
            portraitUrl: publicPortraitUrl,
            audioUrl: publicAudioUrl
          },
          outputRawMp4Path: rawWorkerMp4
        });
        const mastered = await muxAudioAndWatermarkOnVideoFFmpeg({
          sourceVideoPath: rawWorkerMp4,
          audioPath,
          aiDisclosureWatermark,
          watermarkText: state.settings.watermarkText,
          outputVideoPath: outVideoPath,
          outputThumbPath: outThumbPath
        });
        durationSec = mastered.durationSec;
        actualVisualCost = costEst.estimatedVisualUsd;
        costBilledTo = "tester_byo_token";
        provenanceNote = `${externalPaidConnector.name} (Tester BYO Token) + Local FFmpeg Mastering`;
      } else {
        if (visualProvider === "free_hf_space") {
          const connector = state.integrations.find((i) => i.id === "free_hf_space");
          if (!connector?.endpointUrl) {
            return res.status(400).json({
              error: "Free Hugging Face ZeroGPU Space URL is not configured in Integrations. Add a Gradio Space URL or choose Free Live Motion Animator / Multi-Scene FFmpeg Director."
            });
          }
          const resp = await safeOutboundFetch(
            connector.endpointUrl,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                title,
                scriptText,
                aspectRatio,
                emotion,
                portraitUrl: chosenAsset?.url
              })
            },
            { timeoutMs: 2e4, maxRedirects: 2 }
          );
          if (!resp.ok) {
            return res.status(502).json({
              error: `Hugging Face Space returned HTTP ${resp.status}. Switch to Free Live Motion Animator or Multi-Scene FFmpeg Director for instant $0.00 output.`
            });
          }
        }
        const sceneImagePaths = plannedVisuals.presenter.presenterDiskPaths;
        const sceneBackgroundPaths = plannedVisuals.beatDiskPaths.filter((p) => Boolean(p));
        const requestedAngle = req.body.shootingAngle || "auto_director";
        const requestedGrade = req.body.colorGrade || "teal_amber_cinema";
        const requestedAnimMode = req.body.animationMode || "cinematic_layered";
        const requestedTransition = req.body.transitionStyle || "whip_pan";
        const rendered = await renderTwinVideoFFmpeg({
          portraitPath,
          sceneImagePaths,
          sceneBackgroundPaths,
          presenterMode: plannedVisuals.presenter.presenterModeResolved,
          productionStyle: plannedVisuals.productionStyleResolved,
          shootingAngle: requestedAngle,
          colorGrade: requestedGrade,
          animationMode: requestedAnimMode,
          transitionStyle: requestedTransition,
          beatOverlays: plannedVisuals.beats.map((b) => ({
            headline: b.headline,
            calloutText: b.calloutText,
            subBadge: b.subBadge,
            isPunchline: b.isPunchline,
            motionGraphicPreset: b.motionGraphicPreset,
            cameraMotion: b.cameraMotion,
            shootingAngle: b.shootingAngle,
            colorAccent: b.accentHex,
            startPct: b.startPct,
            endPct: b.endPct
          })),
          audioPath,
          durationSec: estSec,
          aspectRatio: aspectRatio || "9:16",
          framing: framing || "Close-Up Studio",
          speakingSpeed: Number(speakingSpeed) || 1,
          title: title || "TwinForge Production",
          captionExcerpt: scriptText || title,
          backgroundStyle: backgroundStyle || "Auto-Match Script Theme",
          subtitlesEnabled: Boolean(subtitlesEnabled),
          aiDisclosureWatermark: Boolean(aiDisclosureWatermark),
          watermarkText: state.settings.watermarkText,
          outputVideoPath: outVideoPath,
          outputThumbPath: outThumbPath
        });
        durationSec = rendered.durationSec;
        const visionTag = plannedVisuals.visionAnalysisUsed ? " \xB7 Gemini Vision Prompt Library" : " \xB7 Prompt Library";
        provenanceNote = qualityTier === "local_free" ? voiceProvider === "free_hindi_neural" ? `Free Natural Hindi Neural (${voiceIdentity || "Andrew"}) \xB7 ${plannedVisuals.productionStyleResolved.replace("_", " ")}${visionTag} ($0.00)` : voiceProvider === "gemini_lite_tts" || voiceProvider === "gemini_flash_tts" ? `Free-Tier Gemini 3.8 TTS (${voiceIdentity || "Kore"}) \xB7 ${plannedVisuals.productionStyleResolved.replace("_", " ")}${visionTag} ($0.00)` : `Free 6-Shot ${plannedVisuals.productionStyleResolved.replace("_", " ")} Cinema Director${visionTag} ($0.00)` : `Balanced Cinema Mode \xB7 ${plannedVisuals.productionStyleResolved.replace("_", " ")}${visionTag}`;
      }
      const processingMs = Date.now() - startMs;
      const actualCostUsd = Number((actualVoiceCost + actualVisualCost).toFixed(4));
      const studioQc = await validateRenderedDocumentaryMp4({
        videoPath: outVideoPath,
        expectAudio: Boolean(audioPath),
        expectedAspectRatio: aspectRatio || "9:16",
        minDurationSec: Math.max(2, Math.min(durationSec - 1.5, 4))
      });
      const job = {
        id: jobId,
        title: title || "Untitled Twin Production",
        scriptId,
        trendTopic: trendTopic || "Custom Studio Script",
        qualityTier: qualityTier || "balanced",
        voiceProvider,
        voiceIdentity: voiceIdentity || "Kore",
        visualProvider,
        aspectRatio: aspectRatio || "9:16",
        format: format || "Talking-Head",
        language: language || "English",
        emotion: emotion || "Conversational",
        framing: framing || "Close-Up Studio",
        backgroundStyle: backgroundStyle || "Auto-Match Script Theme",
        presenterMode: plannedVisuals.presenter.presenterModeResolved,
        productionStyle: plannedVisuals.productionStyleResolved,
        shootingAngle: req.body.shootingAngle || "auto_director",
        colorGrade: req.body.colorGrade || "teal_amber_cinema",
        animationMode: req.body.animationMode || "cinematic_layered",
        transitionStyle: req.body.transitionStyle || "whip_pan",
        wardrobeNote: wardrobeNote || "Studio Attire",
        speakingSpeed: Number(speakingSpeed) || 1,
        voiceIntensity: voiceIntensity || "Balanced",
        subtitlesEnabled: Boolean(subtitlesEnabled),
        aiDisclosureWatermark: Boolean(aiDisclosureWatermark),
        estimatedCostUsd: costEst.estimatedTotalUsd,
        actualCostUsd,
        approvedPaidCharge: Boolean(approvedPaidCharge),
        costBilledTo,
        durationSec,
        processingMs,
        status: "completed",
        reviewStatus: "pending",
        videoUrl: `/api/media/videos/${outVideoName}`,
        thumbnailUrl: `/api/media/covers/${outThumbName}`,
        audioUrl: audioPath ? `/api/media/audio/${path12.basename(audioPath)}` : void 0,
        provenanceNote,
        qualityValidation: studioQc,
        createdAt: (/* @__PURE__ */ new Date()).toISOString()
      };
      state.videos.unshift(job);
      state.settings.currentMonthSpendUsd = Number((state.settings.currentMonthSpendUsd + actualCostUsd).toFixed(4));
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || "Creator",
        category: "render",
        action: `Rendered ${job.aspectRatio} MP4 (${job.qualityTier})`,
        detail: `${job.title} \xB7 ${durationSec}s in ${(processingMs / 1e3).toFixed(1)}s \xB7 Est $${costEst.estimatedTotalUsd.toFixed(3)} / Actual $${actualCostUsd.toFixed(3)} \xB7 Billed: ${costBilledTo}`,
        costImpactUsd: actualCostUsd
      });
      const saved = await writeReqWorkspace(req, state);
      res.json({ workspace: saved, video: job });
    } catch (err) {
      res.status(500).json({ error: err.message || "Video render failed." });
    }
  });
  app.post("/api/studio/upload-rendered", upload.single("video"), async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      if (!state.twin.consent.attested) {
        return res.status(403).json({
          error: "Biometric likeness consent must be attested in My Digital Twin before generating digital twin videos."
        });
      }
      if (!req.file) {
        return res.status(400).json({ error: "Animated video recording payload is missing." });
      }
      const startMs = Date.now();
      const meta = req.body;
      const jobId = `vid_${crypto9.randomUUID().slice(0, 8)}`;
      const outVideoName = `${jobId}.mp4`;
      const outThumbName = `${jobId}.jpg`;
      const outVideoPath = path12.join(VIDEOS_DIR, outVideoName);
      const outThumbPath = path12.join(COVERS_DIR, outThumbName);
      const candidateAudioPath = resolveLocalAssetPath(meta.auditionAudioUrl);
      let audioPath;
      if (candidateAudioPath) {
        try {
          await fs13.access(candidateAudioPath);
          audioPath = candidateAudioPath;
        } catch {
          audioPath = void 0;
        }
      }
      const requestedDur = Math.max(
        MIN_VIDEO_DURATION_SEC,
        Number(meta.targetDurationSec) || MIN_VIDEO_DURATION_SEC
      );
      const transcoded = await transcodeUploadedVideoFFmpeg({
        inputMediaPath: req.file.path,
        audioPath,
        targetDurationSec: requestedDur,
        outputVideoPath: outVideoPath,
        outputThumbPath: outThumbPath
      });
      await fs13.unlink(req.file.path).catch(() => {
      });
      const actualVoiceCost = Number(meta.actualVoiceCostUsd) || 0;
      const processingMs = Date.now() - startMs;
      const canvasQc = await validateRenderedDocumentaryMp4({
        videoPath: outVideoPath,
        expectAudio: Boolean(audioPath),
        expectedAspectRatio: meta.aspectRatio || "9:16",
        minDurationSec: Math.max(2, Math.min(transcoded.durationSec - 1.5, 4))
      });
      const job = {
        id: jobId,
        title: meta.title || "Free Live Motion Twin Video",
        scriptId: meta.scriptId || void 0,
        trendTopic: meta.trendTopic || "Custom Studio Script",
        qualityTier: meta.qualityTier || "local_free",
        voiceProvider: meta.voiceProvider || "free_hindi_neural",
        voiceIdentity: meta.voiceIdentity || "hi-IN-MadhurNeural",
        visualProvider: "free_canvas_animator",
        aspectRatio: meta.aspectRatio || "9:16",
        format: meta.format || "Talking-Head",
        language: meta.language || "Hindi",
        emotion: meta.emotion || "Conversational",
        framing: meta.framing || "Close-Up Studio",
        backgroundStyle: meta.backgroundStyle || "Auto-Match Script Theme",
        presenterMode: meta.presenterMode || "auto_match",
        productionStyle: meta.productionStyle || "auto_genre",
        shootingAngle: meta.shootingAngle || "auto_director",
        colorGrade: meta.colorGrade || "teal_amber_cinema",
        animationMode: meta.animationMode || "cinematic_layered",
        transitionStyle: meta.transitionStyle || "whip_pan",
        wardrobeNote: meta.wardrobeNote || "Studio Attire",
        speakingSpeed: Number(meta.speakingSpeed) || 1,
        voiceIntensity: meta.voiceIntensity || "Balanced",
        subtitlesEnabled: meta.subtitlesEnabled !== "false",
        aiDisclosureWatermark: meta.aiDisclosureWatermark !== "false",
        estimatedCostUsd: actualVoiceCost,
        actualCostUsd: actualVoiceCost,
        approvedPaidCharge: false,
        durationSec: transcoded.durationSec,
        processingMs,
        status: "completed",
        reviewStatus: "pending",
        videoUrl: `/api/media/videos/${outVideoName}`,
        thumbnailUrl: `/api/media/covers/${outThumbName}`,
        audioUrl: audioPath ? `/api/media/audio/${path12.basename(audioPath)}` : void 0,
        provenanceNote: actualVoiceCost > 0 ? "Free Live Motion Animator ($0.00 Visual) + Gemini Speech + FFmpeg MP4 Master" : meta.voiceProvider === "free_hindi_neural" ? `100% Free Hindi/Indian Neural Voice (${meta.voiceIdentity || "Madhur"}) + Live Motion Animator ($0.00)` : "100% Free Live Motion & Expression Animator ($0.00) \xB7 FFmpeg H.264 Master",
        qualityValidation: canvasQc,
        createdAt: (/* @__PURE__ */ new Date()).toISOString()
      };
      state.videos.unshift(job);
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || "Creator",
        category: "render",
        action: `Rendered Free Live Motion ${job.aspectRatio} MP4`,
        detail: `${job.title} \xB7 ${job.durationSec}s \xB7 Actual $${actualVoiceCost.toFixed(3)}`,
        costImpactUsd: actualVoiceCost
      });
      const saved = await writeReqWorkspace(req, state);
      res.json({ workspace: saved, video: job });
    } catch (err) {
      res.status(500).json({ error: err.message || "Failed to master animated recording." });
    }
  });
  app.post("/api/library/:id/qc", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const video = state.videos.find((v) => v.id === req.params.id);
      if (!video) return res.status(404).json({ error: "Video not found." });
      const diskPath = resolveLocalAssetPath(video.videoUrl);
      if (!diskPath) {
        return res.status(400).json({ error: "Local MP4 file missing for Quality Validation." });
      }
      const qc = await validateRenderedDocumentaryMp4({
        videoPath: diskPath,
        expectAudio: false,
        expectedAspectRatio: video.aspectRatio || "9:16",
        minDurationSec: Math.max(2, Math.min((video.durationSec || 4) - 2, 4))
      });
      video.qualityValidation = qc;
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || "Creator",
        category: "render",
        action: qc.passed ? "Video QC PASS" : "Video QC FAILED",
        detail: `${video.title} \xB7 ${qc.notes}`
      });
      const saved = await writeReqWorkspace(req, state);
      res.json({ qualityValidation: qc, video, workspace: saved });
    } catch (err) {
      res.status(500).json({ error: err.message || "Quality validation failed." });
    }
  });
  app.put("/api/library/:id/review", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const video = state.videos.find((v) => v.id === req.params.id);
      if (!video) return res.status(404).json({ error: "Video not found." });
      const nextStatus = req.body?.reviewStatus;
      if (!["pending", "approved", "rejected"].includes(nextStatus)) {
        return res.status(400).json({ error: "Invalid reviewStatus value." });
      }
      video.reviewStatus = nextStatus;
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || "Creator",
        category: "render",
        action: `Video ${nextStatus}`,
        detail: video.title
      });
      res.json(await writeReqWorkspace(req, state));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.delete("/api/library/:id", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const target = state.videos.find((v) => v.id === req.params.id);
      if (!target) return res.status(404).json({ error: "Video not found." });
      state.videos = state.videos.filter((v) => v.id !== req.params.id);
      if (target.videoUrl.startsWith("/api/media/videos/")) {
        await fs13.unlink(path12.join(VIDEOS_DIR, path12.basename(target.videoUrl))).catch(() => {
        });
      }
      if (target.thumbnailUrl.startsWith("/api/media/covers/")) {
        await fs13.unlink(path12.join(COVERS_DIR, path12.basename(target.thumbnailUrl))).catch(() => {
        });
      }
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || "Creator",
        category: "render",
        action: "Video Deleted from Library",
        detail: target.title
      });
      res.json(await writeReqWorkspace(req, state));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.post("/api/benchmarks/run", async (req, res) => {
    try {
      const { ownerKey, personalGemini, state } = await readReqWorkspace(req);
      const { providerId, scriptExcerpt, approvedPaidCharge } = req.body;
      const bm = state.benchmarks.find((b) => b.providerId === providerId);
      if (!bm) return res.status(404).json({ error: "Benchmark provider not found." });
      const sampleScript = String(scriptExcerpt || "").trim() || "Every creator assumes camera gear drives retention, when clarity in the first three seconds decides everything.";
      if (providerId === "gemini_omni_veo") {
        const veoGate = await evaluatePaidVeoAccess({
          req,
          hasPersonalGeminiKey: personalGemini.isPersonalByo
        });
        if (!veoGate.allowed) {
          return res.status(403).json({
            error: veoGate.reason || "Developer Zero-Bill Shield is ACTIVE: Server-hosted Gemini Omni / Veo benchmark is locked ($0.00 developer risk).",
            code: "PAID_VEO_LOCKED_ZERO_DEV_BILL"
          });
        }
      }
      if (bm.tier === "premium" && !approvedPaidCharge) {
        return res.status(402).json({
          error: "Explicit user cost approval required to run a paid-tier provider benchmark."
        });
      }
      const startMs = Date.now();
      if (providerId === "free_hindi_neural") {
        const fname = `bm_free_hindi_${Date.now()}.wav`;
        const out = path12.join(AUDIO_DIR, fname);
        const edgeRes = await synthesizeEdgeNeuralSpeechWav({
          text: sampleScript === "Every creator assumes camera gear drives retention, when clarity in the first three seconds decides everything." ? "\u0928\u092E\u0938\u094D\u0924\u0947, \u092E\u0948\u0902 \u0906\u092A\u0915\u093E \u0921\u093F\u091C\u093F\u091F\u0932 \u091F\u094D\u0935\u093F\u0928 \u0939\u0942\u0901\u0964 \u0906\u091C \u0939\u092E \u092C\u093F\u0932\u094D\u0915\u0941\u0932 \u092A\u094D\u0930\u093E\u0915\u0943\u0924\u093F\u0915 \u0939\u093F\u0902\u0926\u0940 \u0906\u0935\u093E\u091C\u093C \u0914\u0930 \u0915\u092E \u0938\u0947 \u0915\u092E \u0924\u0940\u0938 \u0938\u0947\u0915\u0902\u0921 \u0915\u0947 \u0935\u0940\u0921\u093F\u092F\u094B \u0915\u0940 \u0917\u0941\u0923\u0935\u0924\u094D\u0924\u093E \u091C\u093E\u0902\u091A \u0930\u0939\u0947 \u0939\u0948\u0902\u0964" : sampleScript,
          voiceIdentity: state.twin.personality.preferredVoiceId || "hi-IN-MadhurNeural",
          language: "Hindi",
          outputWavPath: out
        });
        const elapsed = Date.now() - startMs;
        bm.verified = true;
        bm.processingMs = elapsed;
        bm.sampleOutputUrl = `/api/media/audio/${fname}`;
        bm.sampleType = "audio";
        bm.scriptExcerpt = sampleScript;
        bm.benchmarkedAt = (/* @__PURE__ */ new Date()).toISOString();
        bm.notes = `Measured $0.00 Hindi neural synthesis (${edgeRes.voiceUsed}) in ${elapsed}ms. Audition for natural Hindi cadence & pronunciation.`;
      } else if (providerId === "gemini_lite_tts" || providerId === "gemini_flash_tts") {
        const q = await consumeFreeGeminiQuota(req, ownerKey, 1, personalGemini.isPersonalByo);
        if (!q.ok) return res.status(429).json({ error: q.error });
        const fname = `bm_${providerId}_${Date.now()}.wav`;
        const out = path12.join(AUDIO_DIR, fname);
        await synthesizeGeminiSpeechWav({
          text: sampleScript,
          provider: providerId,
          voiceIdentity: "Charon",
          language: state.twin.personality.primaryLanguage || "English",
          emotion: "Conversational Editorial",
          outputWavPath: out,
          geminiApiKey: personalGemini.apiKey
        });
        const elapsed = Date.now() - startMs;
        bm.verified = true;
        bm.processingMs = elapsed;
        bm.sampleOutputUrl = `/api/media/audio/${fname}`;
        bm.sampleType = "audio";
        bm.scriptExcerpt = sampleScript;
        bm.benchmarkedAt = (/* @__PURE__ */ new Date()).toISOString();
        bm.notes = `Measured live WAV synthesis in ${elapsed}ms. Audition side-by-side to evaluate voice similarity & clarity.`;
      } else if (providerId === "elevenlabs_webhook") {
        const elConn = state.integrations.find((i) => i.id === "elevenlabs_webhook");
        if (!elConn?.endpointUrl || !elConn?.apiToken) {
          return res.status(400).json({
            error: "Configure YOUR ElevenLabs endpoint URL and API key in Integrations before running this benchmark ($0.00 developer cost)."
          });
        }
        const { url, headers, method } = buildHttpNodeRequestConfig(elConn);
        const resp = await safeOutboundFetch(
          url,
          {
            method: method === "GET" ? "POST" : method,
            headers,
            body: JSON.stringify({
              text: sampleScript,
              model_id: "eleven_multilingual_v2",
              language: state.twin.personality.primaryLanguage || "English"
            })
          },
          { timeoutMs: 25e3, maxRedirects: 2 }
        );
        if (!resp.ok) {
          return res.status(502).json({ error: `ElevenLabs benchmark returned HTTP ${resp.status}.` });
        }
        const fname = `bm_elevenlabs_${Date.now()}.wav`;
        await fs13.writeFile(path12.join(AUDIO_DIR, fname), Buffer.from(await resp.arrayBuffer()));
        const elapsed = Date.now() - startMs;
        bm.verified = true;
        bm.processingMs = elapsed;
        bm.sampleOutputUrl = `/api/media/audio/${fname}`;
        bm.sampleType = "audio";
        bm.scriptExcerpt = sampleScript;
        bm.benchmarkedAt = (/* @__PURE__ */ new Date()).toISOString();
        bm.notes = `Measured ElevenLabs BYO token synthesis in ${elapsed}ms (billed to your ElevenLabs key).`;
      } else if (providerId === "ffmpeg_local") {
        const portrait = resolveLocalAssetPath(state.twin.faceAssets[0]?.url);
        if (!portrait) {
          return res.status(400).json({ error: "Upload a portrait in My Digital Twin first to benchmark visual rendering." });
        }
        const sceneImagePaths = [
          portrait,
          ...state.twin.faceAssets.map((a) => resolveLocalAssetPath(a.url)).filter((p) => Boolean(p && p !== portrait))
        ];
        const vName = `bm_ffmpeg_${Date.now()}.mp4`;
        const tName = `bm_ffmpeg_${Date.now()}.jpg`;
        const rendered = await renderTwinVideoFFmpeg({
          portraitPath: portrait,
          sceneImagePaths,
          durationSec: 6,
          aspectRatio: "9:16",
          title: "Benchmark \xB7 Multi-Scene FFmpeg",
          captionExcerpt: sampleScript,
          backgroundStyle: "Studio Ivory Linen",
          subtitlesEnabled: true,
          aiDisclosureWatermark: true,
          watermarkText: state.settings.watermarkText,
          outputVideoPath: path12.join(VIDEOS_DIR, vName),
          outputThumbPath: path12.join(COVERS_DIR, tName)
        });
        bm.verified = true;
        bm.processingMs = rendered.processingMs;
        bm.sampleOutputUrl = `/api/media/videos/${vName}`;
        bm.sampleType = "video";
        bm.scriptExcerpt = sampleScript;
        bm.benchmarkedAt = (/* @__PURE__ */ new Date()).toISOString();
        bm.notes = `Measured 4-scene FFmpeg Motion Director in ${rendered.processingMs}ms ($0.00). Inspect xfade cuts, audio waveform, and kinetic captions.`;
      } else if (providerId === "gemini_omni_veo") {
        const portrait = resolveLocalAssetPath(state.twin.faceAssets[0]?.url);
        if (!portrait) {
          return res.status(400).json({ error: "Upload a portrait first to benchmark Veo image-to-video." });
        }
        const veoGate = await evaluatePaidVeoAccess({
          req,
          hasPersonalGeminiKey: personalGemini.isPersonalByo
        });
        if (!veoGate.allowed) {
          return res.status(403).json({
            error: veoGate.reason || "Zero-Bill Shield Active: Add your own Gemini API key in Account Vault.",
            code: "PAID_VEO_LOCKED_ZERO_DEV_BILL"
          });
        }
        const rawVeo = path12.join(VIDEOS_DIR, `bm_veo_raw_${Date.now()}.mp4`);
        const vName = `bm_veo_${Date.now()}.mp4`;
        const tName = `bm_veo_${Date.now()}.jpg`;
        await generatePremiumVeoClip({
          portraitImagePath: portrait,
          prompt: `Photorealistic studio creator speaking calmly with natural facial expressions and blinking. ${sampleScript}`,
          aspectRatio: "9:16",
          durationSec: 5,
          outputRawMp4Path: rawVeo,
          geminiApiKey: veoGate.billedTo === "owner" ? void 0 : personalGemini.apiKey
        });
        await muxAudioAndWatermarkOnVideoFFmpeg({
          sourceVideoPath: rawVeo,
          aiDisclosureWatermark: true,
          watermarkText: state.settings.watermarkText,
          outputVideoPath: path12.join(VIDEOS_DIR, vName),
          outputThumbPath: path12.join(COVERS_DIR, tName)
        });
        const elapsed = Date.now() - startMs;
        bm.verified = true;
        bm.processingMs = elapsed;
        bm.sampleOutputUrl = `/api/media/videos/${vName}`;
        bm.sampleType = "video";
        bm.scriptExcerpt = sampleScript;
        bm.benchmarkedAt = (/* @__PURE__ */ new Date()).toISOString();
        bm.notes = `Measured Gemini Omni/Veo (${veoGate.billedTo === "owner" ? "Owner" : "Personal Key"}) + FFmpeg master in ${elapsed}ms.`;
      } else if (providerId === "liveportrait_webhook" || providerId === "heygen_webhook" || providerId === "custom_paid_video_webhook") {
        const lookupId = providerId === "custom_paid_video_webhook" ? "custom_paid_video_webhook" : "liveportrait_heygen";
        const conn = state.integrations.find((i) => i.id === lookupId);
        if (!conn?.endpointUrl || !conn?.apiToken) {
          return res.status(400).json({
            error: `Configure YOUR ${bm.providerName} endpoint URL & API token in Integrations before benchmarking ($0.00 developer cost).`
          });
        }
        const reqOrigin = `${req.headers["x-forwarded-proto"] || req.protocol}://${req.headers["x-forwarded-host"] || req.get("host")}`;
        const rawWorker = path12.join(VIDEOS_DIR, `bm_worker_raw_${Date.now()}.mp4`);
        const vName = `bm_worker_${Date.now()}.mp4`;
        const tName = `bm_worker_${Date.now()}.jpg`;
        await dispatchExternalPaidVideoWorker({
          connector: conn,
          vars: {
            id: `bm_${Date.now()}`,
            title: `Benchmark \xB7 ${bm.providerName}`,
            scriptText: sampleScript,
            aspectRatio: "9:16",
            emotion: "Editorial",
            portraitUrl: state.twin.faceAssets[0]?.url ? `${reqOrigin}${state.twin.faceAssets[0].url}` : "",
            audioUrl: "",
            durationSec: "5"
          },
          defaultPayload: {
            provider: providerId,
            scriptText: sampleScript,
            aspectRatio: "9:16",
            durationSec: 5,
            portraitUrl: state.twin.faceAssets[0]?.url ? `${reqOrigin}${state.twin.faceAssets[0].url}` : ""
          },
          outputRawMp4Path: rawWorker
        });
        await muxAudioAndWatermarkOnVideoFFmpeg({
          sourceVideoPath: rawWorker,
          aiDisclosureWatermark: true,
          watermarkText: state.settings.watermarkText,
          outputVideoPath: path12.join(VIDEOS_DIR, vName),
          outputThumbPath: path12.join(COVERS_DIR, tName)
        });
        const elapsed = Date.now() - startMs;
        bm.verified = true;
        bm.processingMs = elapsed;
        bm.sampleOutputUrl = `/api/media/videos/${vName}`;
        bm.sampleType = "video";
        bm.scriptExcerpt = sampleScript;
        bm.benchmarkedAt = (/* @__PURE__ */ new Date()).toISOString();
        bm.notes = `Measured ${bm.providerName} (Tester BYO token) + FFmpeg master in ${elapsed}ms.`;
      } else {
        return res.status(400).json({
          error: `${bm.providerName} requires a configured external endpoint in Integrations before benchmarking.`
        });
      }
      const saved = await writeReqWorkspace(req, state);
      res.json({ workspace: saved, benchmark: bm });
    } catch (err) {
      res.status(500).json({ error: err.message || "Benchmark execution failed." });
    }
  });
  app.put("/api/benchmarks/:id/rate", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const bm = state.benchmarks.find((b) => b.id === req.params.id);
      if (!bm) return res.status(404).json({ error: "Benchmark not found." });
      const rawMetrics = req.body?.metrics || {};
      const clampMetric = (v, cur) => v === null ? null : typeof v === "number" && Number.isFinite(v) ? Math.min(5, Math.max(1, v)) : cur;
      bm.metrics = {
        faceSimilarity: clampMetric(rawMetrics.faceSimilarity, bm.metrics.faceSimilarity),
        voiceSimilarity: clampMetric(rawMetrics.voiceSimilarity, bm.metrics.voiceSimilarity),
        lipSync: clampMetric(rawMetrics.lipSync, bm.metrics.lipSync),
        naturalExpressions: clampMetric(rawMetrics.naturalExpressions, bm.metrics.naturalExpressions),
        renderingQuality: clampMetric(rawMetrics.renderingQuality, bm.metrics.renderingQuality)
      };
      res.json(await writeReqWorkspace(req, state));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.post("/api/automation/dispatch", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const { workflowName, eventType, targetWebhookUrl, payload } = req.body;
      const n8nIntegration = state.integrations.find((i) => i.id === "n8n_webhook");
      const url = String(targetWebhookUrl || n8nIntegration?.endpointUrl || "").trim();
      const jobId = `job_${crypto9.randomUUID().slice(0, 8)}`;
      const idempotencyKey = `idem_${crypto9.randomUUID().slice(0, 12)}`;
      const bodyStr = JSON.stringify({ jobId, idempotencyKey, eventType, timestamp: (/* @__PURE__ */ new Date()).toISOString(), payload });
      const sig = crypto9.createHmac("sha256", process.env.WEBHOOK_SECRET?.trim() || RUNTIME_WEBHOOK_FALLBACK_KEY).update(bodyStr).digest("hex");
      const logs = [
        `[${(/* @__PURE__ */ new Date()).toLocaleTimeString()}] Created job ${jobId} (idempotency=${idempotencyKey})`,
        `[${(/* @__PURE__ */ new Date()).toLocaleTimeString()}] Signed payload HMAC-SHA256 (${sig.slice(0, 14)}...)`
      ];
      let status = "queued";
      let responseCode;
      if (!url) {
        status = "failed";
        logs.push(`[${(/* @__PURE__ */ new Date()).toLocaleTimeString()}] Dispatch halted: no target n8n webhook URL configured.`);
      } else {
        try {
          const resp = await safeOutboundFetch(
            url,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "X-TwinForge-Signature": `sha256=${sig}`,
                "X-Idempotency-Key": idempotencyKey
              },
              body: bodyStr
            },
            { timeoutMs: 12e3, maxRedirects: 2 }
          );
          responseCode = resp.status;
          status = resp.ok ? "succeeded" : "failed";
          logs.push(`[${(/* @__PURE__ */ new Date()).toLocaleTimeString()}] Target responded HTTP ${resp.status}`);
        } catch (err) {
          status = "failed";
          logs.push(`[${(/* @__PURE__ */ new Date()).toLocaleTimeString()}] Blocked or network error: ${err.message}`);
        }
      }
      state.automationJobs.unshift({
        id: jobId,
        workflowName: workflowName || "Custom Workflow Trigger",
        eventType: eventType || "manual.test",
        targetWebhookUrl: url || "Unconfigured",
        idempotencyKey,
        payloadSummary: JSON.stringify(payload || {}).slice(0, 90),
        status,
        attempts: 1,
        maxAttempts: 3,
        signaturePreview: `sha256=${sig.slice(0, 12)}...`,
        responseCode,
        providerCostUsd: 0,
        createdAt: (/* @__PURE__ */ new Date()).toISOString(),
        updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
        logs
      });
      appendAuditLog(state, {
        actor: "Automation Engine",
        category: "automation",
        action: `Webhook ${status}`,
        detail: `${workflowName || eventType} -> ${url || "No endpoint"}`
      });
      res.json(await writeReqWorkspace(req, state));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.post("/api/automation/retry/:id", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const job = state.automationJobs.find((j) => j.id === req.params.id);
      if (!job) return res.status(404).json({ error: "Job not found." });
      job.attempts += 1;
      job.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
      if (!job.targetWebhookUrl || job.targetWebhookUrl === "Unconfigured") {
        job.status = "failed";
        job.logs.push(`[${(/* @__PURE__ */ new Date()).toLocaleTimeString()}] Retry #${job.attempts} failed: target webhook URL missing.`);
      } else {
        try {
          const resp = await safeOutboundFetch(
            job.targetWebhookUrl,
            {
              method: "POST",
              headers: { "Content-Type": "application/json", "X-Idempotency-Key": job.idempotencyKey },
              body: JSON.stringify({ jobId: job.id, retryAttempt: job.attempts })
            },
            { timeoutMs: 12e3, maxRedirects: 2 }
          );
          job.responseCode = resp.status;
          job.status = resp.ok ? "succeeded" : "failed";
          job.logs.push(`[${(/* @__PURE__ */ new Date()).toLocaleTimeString()}] Retry #${job.attempts} -> HTTP ${resp.status}`);
        } catch (err) {
          job.status = "failed";
          job.logs.push(`[${(/* @__PURE__ */ new Date()).toLocaleTimeString()}] Retry #${job.attempts} error: ${err.message}`);
        }
      }
      res.json(await writeReqWorkspace(req, state));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.post("/api/automation/toggle/:id", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const job = state.automationJobs.find((j) => j.id === req.params.id);
      if (!job) return res.status(404).json({ error: "Job not found." });
      job.status = job.status === "paused" ? "queued" : "paused";
      job.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
      job.logs.push(`[${(/* @__PURE__ */ new Date()).toLocaleTimeString()}] Operator set status to ${job.status}`);
      res.json(await writeReqWorkspace(req, state));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.post("/api/automation/webhook/callback", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const { jobId, status, detail } = req.body;
      const job = state.automationJobs.find((j) => j.id === jobId);
      if (job) {
        job.status = status || "succeeded";
        job.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
        job.logs.push(`[${(/* @__PURE__ */ new Date()).toLocaleTimeString()}] Inbound callback: ${detail || job.status}`);
        await writeReqWorkspace(req, state);
      }
      res.json({ received: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.post("/api/publishing/draft", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const { videoId, platform, caption, hashtags, scheduledFor } = req.body;
      const video = state.videos.find((v) => v.id === videoId);
      if (!video) return res.status(404).json({ error: "Selected video not found in library." });
      state.publishingDrafts.unshift({
        id: `pub_${crypto9.randomUUID().slice(0, 8)}`,
        videoId: video.id,
        videoTitle: video.title,
        thumbnailUrl: video.thumbnailUrl,
        videoUrl: video.videoUrl,
        aspectRatio: video.aspectRatio,
        platform: platform || "Instagram Reels",
        caption: caption || `${video.title} \u2014 produced with my authorized TwinForge digital twin.`,
        hashtags: Array.isArray(hashtags) ? hashtags : ["#DigitalTwin", "#CreatorStudio"],
        scheduledFor: scheduledFor || new Date(Date.now() + 864e5).toISOString().slice(0, 16),
        approvalStatus: "awaiting_approval",
        publishStatus: "draft",
        statusNote: "Saved as draft. Human approval required prior to external delivery."
      });
      res.json(await writeReqWorkspace(req, state));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.put("/api/publishing/:id", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const idx = state.publishingDrafts.findIndex((p) => p.id === req.params.id);
      if (idx === -1) return res.status(404).json({ error: "Publishing draft not found." });
      const cur = state.publishingDrafts[idx];
      const b = req.body || {};
      state.publishingDrafts[idx] = {
        ...cur,
        platform: ["YouTube", "Instagram Reels", "TikTok", "Facebook Reels"].includes(b.platform) ? b.platform : cur.platform,
        caption: typeof b.caption === "string" ? b.caption.slice(0, 2200) : cur.caption,
        hashtags: Array.isArray(b.hashtags) ? b.hashtags.map((h) => String(h || "").trim()).filter(Boolean).slice(0, 30) : cur.hashtags,
        scheduledFor: typeof b.scheduledFor === "string" ? b.scheduledFor.slice(0, 40) : cur.scheduledFor,
        approvalStatus: ["awaiting_approval", "approved", "rejected"].includes(b.approvalStatus) ? b.approvalStatus : cur.approvalStatus,
        publishStatus: ["draft", "scheduled", "dispatched", "published", "failed"].includes(b.publishStatus) ? b.publishStatus : cur.publishStatus
      };
      res.json(await writeReqWorkspace(req, state));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.post("/api/publishing/:id/dispatch", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const draft = state.publishingDrafts.find((p) => p.id === req.params.id);
      if (!draft) return res.status(404).json({ error: "Publishing draft not found." });
      if (draft.approvalStatus !== "approved") {
        return res.status(400).json({ error: "Human approval is required before dispatching to publishing connectors." });
      }
      const targetConnectorId = req.body?.targetConnectorId;
      const igConnector = state.integrations.find((i) => i.id === "instagram_direct");
      const fbConnector = state.integrations.find((i) => i.id === "facebook_direct");
      const httpNode = state.integrations.find((i) => i.id === "n8n_http_node");
      const socialConnector = state.integrations.find((i) => i.id === "social_graph_connector");
      const n8nConnector = state.integrations.find((i) => i.id === "n8n_webhook");
      const chosenConnector = (targetConnectorId ? state.integrations.find((i) => i.id === targetConnectorId) : void 0) || (draft.platform.toLowerCase().includes("instagram") && igConnector?.configured ? igConnector : void 0) || (draft.platform.toLowerCase().includes("facebook") && fbConnector?.configured ? fbConnector : void 0) || (httpNode?.configured ? httpNode : void 0) || (socialConnector?.endpointUrl ? socialConnector : void 0) || (n8nConnector?.endpointUrl ? n8nConnector : void 0);
      const reqOrigin = `${req.headers["x-forwarded-proto"] || req.protocol}://${req.headers["x-forwarded-host"] || req.get("host")}`;
      const captionFull = `${draft.caption}

${draft.hashtags.join(" ")}`.trim();
      if (!chosenConnector || !chosenConnector.endpointUrl && !chosenConnector.apiToken) {
        draft.publishStatus = "scheduled";
        draft.statusNote = "No Instagram/Facebook Token or n8n HTTP Node URL configured yet. Kept as Scheduled Draft (never falsely marked Published).";
        return res.json(await writeReqWorkspace(req, state));
      }
      if (chosenConnector.id === "instagram_direct") {
        const igUserId = (chosenConnector.accountId || "").trim();
        const token = (chosenConnector.apiToken || "").trim();
        if (!igUserId || !token || !META_ID_REGEX.test(igUserId)) {
          return res.status(400).json({
            error: "Valid Instagram Business Account ID and Meta Access Token are required in Publishing or Integrations."
          });
        }
        if (chosenConnector.publicMediaBaseUrl) {
          await validateSafeOutboundUrl(chosenConnector.publicMediaBaseUrl, { skipDnsCheck: true });
        }
        const mediaBase = (chosenConnector.publicMediaBaseUrl || reqOrigin).replace(/\/+$/, "");
        const publicVideoUrl = `${mediaBase}${draft.videoUrl}`;
        if (/localhost|127\.0\.0\.1|0\.0\.0\.0/.test(publicVideoUrl) && !chosenConnector.publicMediaBaseUrl) {
          draft.publishStatus = "failed";
          draft.statusNote = "Instagram Graph API requires a public HTTPS video URL to fetch MP4 bytes. Open the Instagram Direct Connector drawer and set Public Media Base URL (or run via your *.run.app preview URL).";
          return res.json(await writeReqWorkspace(req, state));
        }
        const createUrl = `https://graph.facebook.com/v21.0/${encodeURIComponent(igUserId)}/media`;
        const createResp = await safeOutboundFetch(
          createUrl,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              media_type: "REELS",
              video_url: publicVideoUrl,
              caption: captionFull,
              access_token: token
            })
          },
          { requireHttps: true, timeoutMs: 15e3, maxRedirects: 1 }
        );
        const createData = await createResp.json().catch(() => ({}));
        if (!createResp.ok || !createData?.id) {
          draft.publishStatus = "failed";
          draft.statusNote = `Instagram Graph API container error (HTTP ${createResp.status}): ${createData?.error?.message || JSON.stringify(createData).slice(0, 180)}`;
        } else {
          await new Promise((r) => setTimeout(r, 1500));
          const pubUrl = `https://graph.facebook.com/v21.0/${encodeURIComponent(igUserId)}/media_publish`;
          const pubResp = await safeOutboundFetch(
            pubUrl,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                creation_id: createData.id,
                access_token: token
              })
            },
            { requireHttps: true, timeoutMs: 15e3, maxRedirects: 1 }
          );
          const pubData = await pubResp.json().catch(() => ({}));
          if (pubResp.ok && pubData?.id) {
            draft.publishStatus = "published";
            draft.receiptId = String(pubData.id);
            draft.receiptConfirmedAt = (/* @__PURE__ */ new Date()).toISOString();
            draft.statusNote = `Published to Instagram Reels via Graph API (Media ID: ${pubData.id}).`;
          } else {
            draft.publishStatus = "scheduled";
            draft.receiptId = String(createData.id);
            draft.statusNote = `Instagram container created (${createData.id}); Graph publish status: ${pubData?.error?.message || `HTTP ${pubResp.status} (container still processing on Meta)`}.`;
          }
        }
      } else if (chosenConnector.id === "facebook_direct") {
        const pageId = (chosenConnector.accountId || "").trim();
        const token = (chosenConnector.apiToken || "").trim();
        if (!pageId || !token || !META_ID_REGEX.test(pageId)) {
          return res.status(400).json({
            error: "Valid Facebook Page ID and Page Access Token are required in Publishing or Integrations."
          });
        }
        if (chosenConnector.publicMediaBaseUrl) {
          await validateSafeOutboundUrl(chosenConnector.publicMediaBaseUrl, { skipDnsCheck: true });
        }
        const mediaBase = (chosenConnector.publicMediaBaseUrl || reqOrigin).replace(/\/+$/, "");
        const publicVideoUrl = `${mediaBase}${draft.videoUrl}`;
        const fbUrl = `https://graph.facebook.com/v21.0/${encodeURIComponent(pageId)}/videos`;
        const fbResp = await safeOutboundFetch(
          fbUrl,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              file_url: publicVideoUrl,
              title: draft.videoTitle,
              description: captionFull,
              access_token: token
            })
          },
          { requireHttps: true, timeoutMs: 15e3, maxRedirects: 1 }
        );
        const fbData = await fbResp.json().catch(() => ({}));
        if (fbResp.ok && fbData?.id) {
          draft.publishStatus = "published";
          draft.receiptId = String(fbData.id);
          draft.receiptConfirmedAt = (/* @__PURE__ */ new Date()).toISOString();
          draft.statusNote = `Published to Facebook Page via Graph API (Video ID: ${fbData.id}).`;
        } else {
          draft.publishStatus = "failed";
          draft.statusNote = `Facebook Graph API error (HTTP ${fbResp.status}): ${fbData?.error?.message || JSON.stringify(fbData).slice(0, 180)}`;
        }
      } else {
        const { url, headers, method } = buildHttpNodeRequestConfig(chosenConnector);
        if (!url) {
          draft.publishStatus = "scheduled";
          draft.statusNote = "HTTP Node Endpoint URL is blank. Saved as Scheduled Draft.";
          return res.json(await writeReqWorkspace(req, state));
        }
        if (chosenConnector.publicMediaBaseUrl) {
          await validateSafeOutboundUrl(chosenConnector.publicMediaBaseUrl, { skipDnsCheck: true });
        }
        const mediaBase = (chosenConnector.publicMediaBaseUrl || reqOrigin).replace(/\/+$/, "");
        const vars = {
          id: draft.id,
          title: draft.videoTitle,
          platform: draft.platform,
          videoUrl: `${mediaBase}${draft.videoUrl}`,
          thumbnailUrl: `${mediaBase}${draft.thumbnailUrl}`,
          caption: draft.caption,
          hashtags: draft.hashtags.join(" "),
          aspectRatio: draft.aspectRatio,
          scheduledFor: draft.scheduledFor
        };
        const bodyStr = method === "GET" ? void 0 : chosenConnector.id === "n8n_http_node" ? renderHttpNodePayload(chosenConnector.payloadTemplateJson, vars) : JSON.stringify({ ...draft, publicVideoUrl: vars.videoUrl });
        const resp = await safeOutboundFetch(
          url,
          {
            method,
            headers,
            body: bodyStr
          },
          { timeoutMs: 12e3, maxRedirects: 2 }
        );
        const respPreview = (await resp.text().catch(() => "")).slice(0, 180);
        if (resp.ok) {
          const receipt = `http_${crypto9.randomUUID().slice(0, 8)}`;
          draft.publishStatus = "published";
          draft.receiptId = receipt;
          draft.receiptConfirmedAt = (/* @__PURE__ */ new Date()).toISOString();
          draft.statusNote = `HTTP ${resp.status} confirmed via ${chosenConnector.name} (${receipt})${respPreview ? ` \xB7 ${respPreview}` : ""}.`;
        } else {
          draft.publishStatus = "failed";
          draft.statusNote = `${chosenConnector.name} returned HTTP ${resp.status}: ${respPreview || "request failed"}`;
        }
        state.automationJobs.unshift({
          id: `job_${crypto9.randomUUID().slice(0, 8)}`,
          workflowName: `${chosenConnector.name} -> ${draft.platform}`,
          eventType: "publish.ready",
          targetWebhookUrl: url,
          idempotencyKey: `idem_${crypto9.randomUUID().slice(0, 10)}`,
          payloadSummary: `${method} \xB7 ${draft.videoTitle.slice(0, 50)}`,
          status: resp.ok ? "succeeded" : "failed",
          attempts: 1,
          maxAttempts: 3,
          signaturePreview: `auth=${chosenConnector.authType || "bearer"}`,
          responseCode: resp.status,
          providerCostUsd: 0,
          createdAt: (/* @__PURE__ */ new Date()).toISOString(),
          updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
          logs: [`[${(/* @__PURE__ */ new Date()).toLocaleTimeString()}] ${method} ${url} -> HTTP ${resp.status}`]
        });
      }
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || "Creator",
        category: "publishing",
        action: `Publishing ${draft.publishStatus}`,
        detail: `${draft.platform} \xB7 ${draft.videoTitle} (${chosenConnector.name})`
      });
      res.json(await writeReqWorkspace(req, state));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.get("/api/integrations/youtube/status", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const quota = normalizeYouTubeQuota(state);
      const sanitized = sanitizeWorkspaceForClient(state);
      res.json({
        connections: sanitized.youtubeConnections || [],
        quota,
        backendOAuthEnabled: getBackendOAuthConfig().enabled,
        setupGuide: getYouTubeSetupGuide()
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.post("/api/integrations/youtube/connect", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const accessToken = extractGoogleAccessTokenHeader(req);
      if (!accessToken) {
        return res.status(401).json({
          error: 'Google OAuth sign-in is required. Click "Connect YouTube" to authorize your channel.'
        });
      }
      const quotaCheck = ensureYouTubeQuotaAvailable(state, YOUTUBE_COST_CHANNELS_LIST);
      if (!quotaCheck.ok) {
        return res.status(429).json({ error: quotaCheck.error });
      }
      const channel = await verifyYouTubeChannelFromAccessToken(accessToken);
      const quota = recordYouTubeQuotaUsage(state, YOUTUBE_COST_CHANNELS_LIST);
      const requestedScopes = Array.isArray(req.body?.scopes) ? req.body.scopes.map((s) => String(s || "").trim()).filter(Boolean) : [YOUTUBE_SCOPE_READONLY];
      const normalizedScopes = Array.from(/* @__PURE__ */ new Set([YOUTUBE_SCOPE_READONLY, ...requestedScopes]));
      const uploadScopeGranted = normalizedScopes.includes(YOUTUBE_SCOPE_UPLOAD);
      const googleEmail = typeof req.body?.googleAccountEmail === "string" ? req.body.googleAccountEmail.trim().slice(0, 160) : void 0;
      const list = state.youtubeConnections || [];
      const existingIdx = list.findIndex((c) => c.channelId === channel.channelId);
      const now = (/* @__PURE__ */ new Date()).toISOString();
      const summary = {
        id: existingIdx >= 0 ? list[existingIdx].id : `ytc_${crypto9.randomUUID().slice(0, 8)}`,
        channelId: channel.channelId,
        channelTitle: channel.channelTitle,
        channelHandle: channel.channelHandle,
        thumbnailUrl: channel.thumbnailUrl,
        googleAccountEmail: googleEmail || (existingIdx >= 0 ? list[existingIdx].googleAccountEmail : void 0),
        authMode: existingIdx >= 0 && list[existingIdx].authMode === "backend_oauth" ? "backend_oauth" : "hybrid_popup",
        status: "connected",
        scopes: normalizedScopes,
        uploadScopeGranted: uploadScopeGranted || (existingIdx >= 0 ? list[existingIdx].uploadScopeGranted : false),
        lastCheckedAt: now,
        connectedAt: existingIdx >= 0 ? list[existingIdx].connectedAt : now,
        encryptedRefreshToken: existingIdx >= 0 ? list[existingIdx].encryptedRefreshToken : void 0
      };
      if (existingIdx >= 0) {
        list[existingIdx] = summary;
      } else {
        list.unshift(summary);
      }
      state.youtubeConnections = list;
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || "Creator",
        category: "publishing",
        action: "YouTube Channel Connected",
        detail: `${summary.channelTitle} (${summary.channelId}) \xB7 Scopes: ${summary.uploadScopeGranted ? "Read + Upload" : "Read-Only"}`
      });
      const saved = await writeReqWorkspace(req, state);
      const cleanConn = (saved.youtubeConnections || []).find((c) => c.channelId === channel.channelId);
      res.json({ connection: cleanConn, quota, workspace: saved });
    } catch (err) {
      const statusCode = err instanceof YouTubeApiError ? err.statusCode : 500;
      res.status(statusCode).json({ error: err.message || "Failed to connect YouTube channel." });
    }
  });
  app.post("/api/integrations/youtube/check/:connectionId", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const conn = (state.youtubeConnections || []).find(
        (c) => c.id === req.params.connectionId || c.channelId === req.params.connectionId
      );
      if (!conn) return res.status(404).json({ error: "YouTube connection not found." });
      const quotaCheck = ensureYouTubeQuotaAvailable(state, YOUTUBE_COST_CHANNELS_LIST);
      if (!quotaCheck.ok) {
        return res.status(429).json({ error: quotaCheck.error });
      }
      const accessToken = await resolveYouTubeAccessToken(req, conn);
      if (!accessToken) {
        conn.status = "expired";
        conn.lastCheckedAt = (/* @__PURE__ */ new Date()).toISOString();
        const saved = await writeReqWorkspace(req, state);
        return res.status(401).json({
          ok: false,
          error: "Google sign-in session expired in browser memory. Click Connect YouTube to refresh permissions.",
          connection: (saved.youtubeConnections || []).find((c) => c.id === conn.id),
          workspace: saved
        });
      }
      try {
        const channel = await verifyYouTubeChannelFromAccessToken(accessToken);
        const quota = recordYouTubeQuotaUsage(state, YOUTUBE_COST_CHANNELS_LIST);
        conn.channelTitle = channel.channelTitle;
        conn.channelHandle = channel.channelHandle;
        conn.thumbnailUrl = channel.thumbnailUrl;
        conn.status = "connected";
        conn.lastCheckedAt = (/* @__PURE__ */ new Date()).toISOString();
        const saved = await writeReqWorkspace(req, state);
        return res.json({
          ok: true,
          message: `Verified active connection to ${channel.channelTitle} (${channel.channelId}).`,
          connection: (saved.youtubeConnections || []).find((c) => c.id === conn.id),
          quota,
          workspace: saved
        });
      } catch (ytErr) {
        conn.status = ytErr?.code === "PERMISSION_REVOKED" ? "revoked" : "expired";
        conn.lastCheckedAt = (/* @__PURE__ */ new Date()).toISOString();
        const saved = await writeReqWorkspace(req, state);
        return res.status(ytErr?.statusCode || 401).json({
          ok: false,
          error: ytErr?.message || "YouTube connection check failed.",
          connection: (saved.youtubeConnections || []).find((c) => c.id === conn.id),
          workspace: saved
        });
      }
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.post("/api/integrations/youtube/disconnect/:connectionId", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const list = state.youtubeConnections || [];
      const target = list.find(
        (c) => c.id === req.params.connectionId || c.channelId === req.params.connectionId
      );
      if (!target) return res.status(404).json({ error: "YouTube connection not found." });
      if (target.encryptedRefreshToken) {
        const rawRefresh = await decryptSecretSafe(target.encryptedRefreshToken);
        await revokeGoogleOAuthTokenBestEffort(rawRefresh);
        target.encryptedRefreshToken = void 0;
      }
      const headerTok = extractGoogleAccessTokenHeader(req);
      if (headerTok) {
        await revokeGoogleOAuthTokenBestEffort(headerTok);
      }
      state.youtubeConnections = list.filter((c) => c.id !== target.id);
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || "Creator",
        category: "publishing",
        action: "YouTube Channel Disconnected",
        detail: `Disconnected & revoked tokens for ${target.channelTitle} (${target.channelId})`
      });
      const saved = await writeReqWorkspace(req, state);
      res.json({ ok: true, quota: normalizeYouTubeQuota(saved), workspace: saved });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.get("/api/integrations/youtube/oauth/start", async (req, res) => {
    const cfg = getBackendOAuthConfig();
    if (!cfg.enabled) {
      return res.status(400).json({
        error: "Fixed-domain backend OAuth env vars are not set. Hybrid Google popup auth is active."
      });
    }
    const mode = resolveMode2(req);
    const sessionId = resolveSessionId(req) || "default";
    const wantUpload = req.query.upload === "1";
    const scopes = wantUpload ? `${YOUTUBE_SCOPE_READONLY} ${YOUTUBE_SCOPE_UPLOAD}` : YOUTUBE_SCOPE_READONLY;
    const nonce = crypto9.randomBytes(16).toString("hex");
    const payload = Buffer.from(JSON.stringify({ nonce, mode, sessionId })).toString("base64url");
    const sig = crypto9.createHmac("sha256", process.env.WEBHOOK_SECRET?.trim() || RUNTIME_WEBHOOK_FALLBACK_KEY).update(payload).digest("base64url");
    const stateParam = `${payload}.${sig}`;
    res.cookie(YT_OAUTH_STATE_COOKIE, nonce, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: 10 * 60 * 1e3
    });
    const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    authUrl.searchParams.set("client_id", cfg.clientId);
    authUrl.searchParams.set("redirect_uri", cfg.redirectUri);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("access_type", "offline");
    authUrl.searchParams.set("prompt", "consent select_account");
    authUrl.searchParams.set("include_granted_scopes", "true");
    authUrl.searchParams.set("scope", scopes);
    authUrl.searchParams.set("state", stateParam);
    res.redirect(authUrl.toString());
  });
  app.get("/api/integrations/youtube/oauth/callback", async (req, res) => {
    try {
      const rawState = String(req.query.state || "");
      const code = String(req.query.code || "");
      const [payload, sig] = rawState.split(".");
      const expectedSig = crypto9.createHmac("sha256", process.env.WEBHOOK_SECRET?.trim() || RUNTIME_WEBHOOK_FALLBACK_KEY).update(payload || "").digest("base64url");
      if (!payload || !sig || sig !== expectedSig) {
        return res.status(403).send("Invalid OAuth state signature.");
      }
      const parsedState = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      const cookieNonce = String(req.cookies?.[YT_OAUTH_STATE_COOKIE] || "");
      if (!cookieNonce || cookieNonce !== parsedState.nonce) {
        return res.status(403).send("OAuth browser state mismatch.");
      }
      res.clearCookie(YT_OAUTH_STATE_COOKIE, { path: "/" });
      if (!code) {
        return res.status(400).send("Authorization was cancelled or missing code.");
      }
      const tokens = await exchangeBackendOAuthCode(code);
      const channel = await verifyYouTubeChannelFromAccessToken(tokens.accessToken);
      const { ownerKey, state } = await readReqWorkspace(req);
      const list = state.youtubeConnections || [];
      const existingIdx = list.findIndex((c) => c.channelId === channel.channelId);
      const encryptedRefreshToken = await encryptYouTubeRefreshToken(tokens.refreshToken);
      const now = (/* @__PURE__ */ new Date()).toISOString();
      const summary = {
        id: existingIdx >= 0 ? list[existingIdx].id : `ytc_${crypto9.randomUUID().slice(0, 8)}`,
        channelId: channel.channelId,
        channelTitle: channel.channelTitle,
        channelHandle: channel.channelHandle,
        thumbnailUrl: channel.thumbnailUrl,
        authMode: "backend_oauth",
        status: "connected",
        scopes: tokens.scopes,
        uploadScopeGranted: tokens.scopes.includes(YOUTUBE_SCOPE_UPLOAD),
        lastCheckedAt: now,
        connectedAt: existingIdx >= 0 ? list[existingIdx].connectedAt : now,
        encryptedRefreshToken: encryptedRefreshToken || (existingIdx >= 0 ? list[existingIdx].encryptedRefreshToken : void 0)
      };
      if (existingIdx >= 0) list[existingIdx] = summary;
      else list.unshift(summary);
      state.youtubeConnections = list;
      recordYouTubeQuotaUsage(state, YOUTUBE_COST_CHANNELS_LIST);
      await writeWorkspace(resolveMode2(req), state, ownerKey);
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.send(
        '<!doctype html><html><body><script>if(window.opener){window.opener.postMessage({type:"realm:youtube-oauth-done",ok:true},"*");}window.close();</script><p>YouTube connected. You can close this window.</p></body></html>'
      );
    } catch (err) {
      res.status(400).send(String(err?.message || "OAuth callback error").replace(/[<>&]/g, ""));
    }
  });
  app.get("/api/publishing/youtube/sessions", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const quota = normalizeYouTubeQuota(state);
      const sanitized = sanitizeWorkspaceForClient(state);
      const sessions = (sanitized.youtubePublishSessions || []).map((s) => {
        const live = activeYouTubeUploads.get(s.id);
        return live ? { ...s, ...live } : s;
      });
      res.json({
        sessions,
        quota,
        connections: sanitized.youtubeConnections || []
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.get("/api/publishing/youtube/sessions/:sessionId", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const quota = normalizeYouTubeQuota(state);
      const live = activeYouTubeUploads.get(req.params.sessionId);
      const stored = (state.youtubePublishSessions || []).find((s) => s.id === req.params.sessionId);
      const session = live || stored;
      if (!session) return res.status(404).json({ error: "YouTube publish session not found." });
      res.json({ session, quota });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  const launchYouTubeUploadBackground = (params) => {
    const { mode, ownerKey, session, videoDiskPath, thumbnailDiskPath, accessToken, connectionId } = params;
    activeYouTubeUploads.set(session.id, { ...session });
    void (async () => {
      try {
        const result = await executeYouTubeResumableUpload({
          session,
          videoDiskPath,
          thumbnailDiskPath,
          accessToken,
          onProgress: (snap) => {
            activeYouTubeUploads.set(session.id, { ...snap });
          },
          onQuotaUnits: async (units) => {
            const latestState2 = await readWorkspace(mode, ownerKey);
            recordYouTubeQuotaUsage(latestState2, units);
            await writeWorkspace(mode, latestState2, ownerKey);
          }
        });
        const latestState = await readWorkspace(mode, ownerKey);
        const list = latestState.youtubePublishSessions || [];
        const idx = list.findIndex((s) => s.id === session.id);
        if (idx >= 0) list[idx] = { ...result.session };
        else list.unshift({ ...result.session });
        latestState.youtubePublishSessions = list;
        const conn = (latestState.youtubeConnections || []).find((c) => c.id === connectionId);
        if (conn) {
          conn.uploadScopeGranted = true;
          if (!conn.scopes.includes(YOUTUBE_SCOPE_UPLOAD)) {
            conn.scopes.push(YOUTUBE_SCOPE_UPLOAD);
          }
          conn.status = "connected";
          conn.lastCheckedAt = (/* @__PURE__ */ new Date()).toISOString();
        }
        if (result.session.status === "published" && result.session.youtubeVideoId) {
          const matchedVid = latestState.videos.find((v) => v.id === result.session.videoId);
          latestState.publishingDrafts.unshift({
            id: `pub_${crypto9.randomUUID().slice(0, 8)}`,
            videoId: result.session.videoId,
            videoTitle: result.session.title,
            thumbnailUrl: result.session.thumbnailUrl || matchedVid?.thumbnailUrl || "",
            videoUrl: matchedVid?.videoUrl || "",
            aspectRatio: matchedVid?.aspectRatio || "16:9",
            platform: "YouTube",
            caption: result.session.description || result.session.title,
            hashtags: result.session.tags.map((t) => `#${t.replace(/^#/, "")}`),
            scheduledFor: result.session.publishAt || result.session.publishedAt || (/* @__PURE__ */ new Date()).toISOString(),
            approvalStatus: "approved",
            publishStatus: "published",
            receiptId: result.session.youtubeVideoId,
            receiptConfirmedAt: result.session.publishedAt,
            statusNote: result.thumbnailWarning || `Uploaded to YouTube (${result.session.visibility}) \xB7 ${result.session.youtubeWatchUrl}`
          });
          appendAuditLog(latestState, {
            actor: latestState.twin.personality.creatorName || "Creator",
            category: "publishing",
            action: "Published Video to YouTube",
            detail: `${result.session.title} -> ${result.session.youtubeWatchUrl} (${result.session.visibility})`
          });
        }
        await writeWorkspace(mode, latestState, ownerKey);
        activeYouTubeUploads.set(session.id, { ...result.session });
      } catch (err) {
        session.status = "failed";
        session.error = err?.message || "YouTube upload failed.";
        session.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
        activeYouTubeUploads.set(session.id, { ...session });
        const latestState = await readWorkspace(mode, ownerKey).catch(() => null);
        if (latestState) {
          const list = latestState.youtubePublishSessions || [];
          const idx = list.findIndex((s) => s.id === session.id);
          if (idx >= 0) list[idx] = { ...session };
          else list.unshift({ ...session });
          latestState.youtubePublishSessions = list;
          const conn = (latestState.youtubeConnections || []).find((c) => c.id === connectionId);
          if (conn && err instanceof YouTubeApiError) {
            if (err.code === "TOKEN_EXPIRED") conn.status = "expired";
            if (err.code === "PERMISSION_REVOKED") conn.status = "revoked";
          }
          appendAuditLog(latestState, {
            actor: latestState.twin.personality.creatorName || "Creator",
            category: "publishing",
            action: "YouTube Upload Failed",
            detail: `${session.title}: ${session.error}`
          });
          await writeWorkspace(mode, latestState, ownerKey);
        }
      }
    })();
  };
  app.post("/api/publishing/youtube/upload", async (req, res) => {
    try {
      const { mode, ownerKey, state } = await readReqWorkspace(req);
      const validated = await validateYouTubePublishInput({
        state,
        body: req.body || {},
        resolveVideoDiskPath: resolveLocalAssetPath,
        resolveCoverDiskPath: resolveLocalAssetPath
      });
      const existing = (state.youtubePublishSessions || []).find(
        (s) => s.idempotencyKey === validated.idempotencyKey
      );
      if (existing) {
        const liveExisting = activeYouTubeUploads.get(existing.id) || existing;
        if (liveExisting.status === "published" || liveExisting.status === "uploading" || liveExisting.status === "reconciling") {
          return res.json({
            duplicatePrevented: true,
            session: liveExisting,
            quota: normalizeYouTubeQuota(state),
            workspace: sanitizeWorkspaceForClient(state)
          });
        }
      }
      const accessToken = await resolveYouTubeAccessToken(req, validated.connection);
      if (!accessToken) {
        return res.status(401).json({
          code: "UPLOAD_AUTH_REQUIRED",
          error: "YouTube upload permission is required. Approve upload access in the Google popup."
        });
      }
      const quotaCheck = ensureYouTubeQuotaAvailable(state, YOUTUBE_COST_VIDEOS_INSERT);
      if (!quotaCheck.ok) {
        return res.status(429).json({ error: quotaCheck.error });
      }
      const now = (/* @__PURE__ */ new Date()).toISOString();
      const session = {
        id: `ytp_${crypto9.randomUUID().slice(0, 10)}`,
        idempotencyKey: validated.idempotencyKey,
        videoId: validated.video.id,
        channelId: validated.connection.channelId,
        channelTitle: validated.connection.channelTitle,
        title: validated.title,
        description: validated.description,
        tags: validated.tags,
        categoryId: validated.categoryId,
        visibility: validated.visibility,
        madeForKids: validated.madeForKids,
        publishAt: validated.publishAt,
        thumbnailUrl: validated.thumbnailUrl,
        qcPassedAtCreation: true,
        status: "pending",
        progressPct: 0,
        bytesUploaded: 0,
        totalBytes: validated.totalBytes,
        quotaUnitsEstimated: 0,
        createdAt: now,
        updatedAt: now
      };
      state.youtubePublishSessions = [session, ...state.youtubePublishSessions || []].slice(0, 60);
      const saved = await writeReqWorkspace(req, state);
      launchYouTubeUploadBackground({
        mode,
        ownerKey,
        session,
        videoDiskPath: validated.videoDiskPath,
        thumbnailDiskPath: validated.thumbnailDiskPath,
        accessToken,
        connectionId: validated.connection.id
      });
      res.status(202).json({
        session,
        quota: normalizeYouTubeQuota(saved),
        workspace: saved
      });
    } catch (err) {
      const statusCode = err instanceof YouTubeApiError ? err.statusCode : 500;
      res.status(statusCode).json({ error: err.message || "Failed to start YouTube upload." });
    }
  });
  app.post("/api/publishing/youtube/retry/:sessionId", async (req, res) => {
    try {
      const { mode, ownerKey, state } = await readReqWorkspace(req);
      const session = (state.youtubePublishSessions || []).find((s) => s.id === req.params.sessionId);
      if (!session) {
        return res.status(404).json({ error: "YouTube publish session not found." });
      }
      const liveSession = activeYouTubeUploads.get(session.id) || session;
      if (liveSession.status === "published" && liveSession.youtubeVideoId) {
        return res.json({
          duplicatePrevented: true,
          session: liveSession,
          quota: normalizeYouTubeQuota(state),
          workspace: sanitizeWorkspaceForClient(state)
        });
      }
      if (liveSession.status === "uploading" || liveSession.status === "reconciling") {
        return res.json({
          duplicatePrevented: true,
          session: liveSession,
          quota: normalizeYouTubeQuota(state),
          workspace: sanitizeWorkspaceForClient(state)
        });
      }
      const video = state.videos.find((v) => v.id === session.videoId);
      if (!video || !video.qualityValidation?.passed) {
        return res.status(400).json({
          error: "Target video must exist and hold a verified QC PASS status before retrying YouTube upload."
        });
      }
      const videoDiskPath = resolveLocalAssetPath(video.videoUrl);
      if (!videoDiskPath) {
        return res.status(404).json({ error: "Video MP4 file missing on disk." });
      }
      const connection = (state.youtubeConnections || []).find((c) => c.channelId === session.channelId);
      if (!connection) {
        return res.status(400).json({ error: "Connected YouTube channel was removed. Connect the channel again." });
      }
      const accessToken = await resolveYouTubeAccessToken(req, connection);
      if (!accessToken) {
        return res.status(401).json({
          code: "UPLOAD_AUTH_REQUIRED",
          error: "Google upload permission session expired. Re-authorize in the popup to retry safely."
        });
      }
      if (!session.resumableUploadUri) {
        const quotaCheck = ensureYouTubeQuotaAvailable(state, YOUTUBE_COST_VIDEOS_INSERT);
        if (!quotaCheck.ok) return res.status(429).json({ error: quotaCheck.error });
      }
      session.status = "reconciling";
      session.error = void 0;
      session.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
      const saved = await writeReqWorkspace(req, state);
      launchYouTubeUploadBackground({
        mode,
        ownerKey,
        session: structuredClone(session),
        videoDiskPath,
        thumbnailDiskPath: resolveLocalAssetPath(session.thumbnailUrl || video.thumbnailUrl) || void 0,
        accessToken,
        connectionId: connection.id
      });
      res.status(202).json({
        session,
        quota: normalizeYouTubeQuota(saved),
        workspace: saved
      });
    } catch (err) {
      const statusCode = err instanceof YouTubeApiError ? err.statusCode : 500;
      res.status(statusCode).json({ error: err.message || "Failed to retry YouTube upload." });
    }
  });
  app.post("/api/analytics/log", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const b = req.body;
      const views = Math.max(0, Number(b.views) || 0);
      const shares = Math.max(0, Number(b.shares) || 0);
      const comments = Math.max(0, Number(b.comments) || 0);
      const saves = Math.max(0, Number(b.saves) || 0);
      const engagementRate = views > 0 ? Number(((shares + comments + saves) / views * 100).toFixed(2)) : 0;
      state.analytics.unshift({
        id: `an_${crypto9.randomUUID().slice(0, 8)}`,
        videoId: String(b.videoId || ""),
        title: String(b.title || "Logged Video"),
        platform: b.platform || "Instagram Reels",
        format: b.format || "Talking-Head",
        language: b.language || "English",
        hookType: String(b.hookType || "Direct Hook"),
        aspectRatio: b.aspectRatio || "9:16",
        views,
        reach: Math.max(0, Number(b.reach) || views),
        avgWatchSec: Math.max(0, Number(b.avgWatchSec) || 0),
        retentionPct: Math.min(100, Math.max(0, Number(b.retentionPct) || 0)),
        shares,
        comments,
        saves,
        followerDelta: Number(b.followerDelta) || 0,
        engagementRate,
        productionCostUsd: Number(b.productionCostUsd) || 0,
        loggedAt: (/* @__PURE__ */ new Date()).toISOString()
      });
      res.json(await writeReqWorkspace(req, state));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.post("/api/integrations/auto-connect-free", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const now = (/* @__PURE__ */ new Date()).toISOString();
      state.settings.defaultQualityTier = "local_free";
      if (state.twin.personality.preferredVoiceProvider === "elevenlabs_webhook") {
        state.twin.personality.preferredVoiceProvider = "free_hindi_neural";
      }
      const freeIds = ["free_hindi_neural", "free_canvas_animator", "ffmpeg_local", "gemini_intelligence"];
      let connectedCount = 0;
      for (const id of freeIds) {
        const conn = state.integrations.find((i) => i.id === id);
        if (!conn) continue;
        const ok = id === "ffmpeg_local" ? state.capabilities.ffmpegAvailable : id === "gemini_intelligence" ? state.capabilities.geminiConfigured : true;
        conn.configured = ok;
        conn.status = ok ? "connected" : id === "gemini_intelligence" ? "unconfigured" : "unreachable";
        conn.lastCheckedAt = now;
        conn.lastTestResult = {
          ok,
          message: ok ? `Auto-connected free $0.00 engine (${conn.name}).` : id === "gemini_intelligence" ? "GEMINI_API_KEY secret not set yet; Free Hindi Voice & Canvas Animator remain connected." : "FFmpeg binary not detected on host.",
          testedAt: now
        };
        if (ok) connectedCount++;
      }
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || "Creator",
        category: "security",
        action: "Auto-Connected Free Engines ($0.00)",
        detail: `Verified ${connectedCount} built-in free engines and defaulted Video Studio to Local Free Cinema.`
      });
      const saved = await writeReqWorkspace(req, state);
      res.json(saved);
    } catch (err) {
      res.status(500).json({ error: err.message || "Failed to auto-connect free engines." });
    }
  });
  app.put("/api/integrations/:id", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const item = state.integrations.find((i) => i.id === req.params.id);
      if (!item) return res.status(404).json({ error: "Integration not found." });
      if (typeof req.body.endpointUrl === "string" && !INTERNAL_CONNECTOR_IDS.has(item.id)) {
        const cleanEndpoint = req.body.endpointUrl.trim();
        if (cleanEndpoint) {
          try {
            await validateSafeOutboundUrl(cleanEndpoint, { skipDnsCheck: true });
          } catch (urlErr) {
            return res.status(400).json({ error: urlErr.message || "Invalid external endpoint URL." });
          }
        }
        item.endpointUrl = cleanEndpoint;
      }
      if (typeof req.body.httpMethod === "string" && ["POST", "PUT", "PATCH", "GET"].includes(req.body.httpMethod)) {
        item.httpMethod = req.body.httpMethod;
      }
      if (typeof req.body.authType === "string" && ["none", "bearer", "header_key", "query_token", "basic"].includes(req.body.authType)) {
        item.authType = req.body.authType;
      }
      if (typeof req.body.authHeaderName === "string") {
        item.authHeaderName = req.body.authHeaderName.trim().slice(0, 80);
      }
      if (req.body.clearApiToken === true) {
        item.apiToken = "";
      } else if (typeof req.body.apiToken === "string") {
        const trimmedTok = req.body.apiToken.trim();
        if (trimmedTok && !trimmedTok.startsWith("\u2022\u2022\u2022\u2022")) {
          if (trimmedTok.length > 1024) {
            return res.status(400).json({ error: "API token exceeds maximum allowed length." });
          }
          item.apiToken = trimmedTok;
        }
      }
      if (typeof req.body.accountId === "string") {
        const cleanAcc = req.body.accountId.trim();
        if (cleanAcc && !META_ID_REGEX.test(cleanAcc)) {
          return res.status(400).json({ error: "Account ID contains invalid characters." });
        }
        item.accountId = cleanAcc;
      }
      if (typeof req.body.publicMediaBaseUrl === "string") {
        const cleanBase = req.body.publicMediaBaseUrl.trim();
        if (cleanBase) {
          try {
            await validateSafeOutboundUrl(cleanBase, { skipDnsCheck: true });
          } catch (baseErr) {
            return res.status(400).json({ error: baseErr.message || "Invalid Public Media Base URL." });
          }
        }
        item.publicMediaBaseUrl = cleanBase;
      }
      if (typeof req.body.customHeadersJson === "string") {
        item.customHeadersJson = req.body.customHeadersJson.slice(0, 4e3);
      }
      if (typeof req.body.payloadTemplateJson === "string") {
        item.payloadTemplateJson = req.body.payloadTemplateJson.slice(0, 8e3);
      }
      if (item.nodeKind === "instagram_graph" || item.nodeKind === "facebook_graph") {
        item.configured = Boolean(item.accountId && item.apiToken);
      } else if (!INTERNAL_CONNECTOR_IDS.has(item.id)) {
        item.configured = Boolean(item.endpointUrl);
      }
      item.status = item.configured ? "connected" : "unconfigured";
      item.lastCheckedAt = (/* @__PURE__ */ new Date()).toISOString();
      appendAuditLog(state, {
        actor: state.twin.personality.creatorName || "Creator",
        category: "security",
        action: "Integration Node Updated",
        detail: `${item.name} (${item.configured ? "Configured" : "Cleared"})`
      });
      res.json(await writeReqWorkspace(req, state));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.post("/api/integrations/:id/test", async (req, res) => {
    try {
      const { personalGemini, state } = await readReqWorkspace(req);
      const item = state.integrations.find((i) => i.id === req.params.id);
      if (!item) return res.status(404).json({ error: "Integration not found." });
      const now = (/* @__PURE__ */ new Date()).toISOString();
      item.lastCheckedAt = now;
      if (item.id === "gemini_intelligence") {
        const usable = isGeminiConfigured(personalGemini.apiKey);
        item.status = usable ? "connected" : "unconfigured";
        item.lastTestResult = {
          ok: usable,
          message: personalGemini.isPersonalByo ? `Personal Gemini API key verified (${personalGemini.maskedKey}). Calls bill your own Gemini account.` : usable ? "Server-side Free-Tier Gemini preview active (quota protected). Add your own Gemini key in Account Vault for personal billing." : "GEMINI_API_KEY missing. Sign in and add your own Gemini API key in Account Vault.",
          testedAt: now
        };
      } else if (item.id === "gemini_omni_veo") {
        const flagOn = isPaidVeoFlagEnabled();
        const ownerOk = isOwnerAuthorized(req);
        const byoOk = personalGemini.isPersonalByo;
        const usable = byoOk || state.capabilities.geminiConfigured && flagOn && ownerOk;
        item.status = usable ? "connected" : "unconfigured";
        item.lastTestResult = {
          ok: true,
          message: byoOk ? `Unlocked with your personal Gemini API key (${personalGemini.maskedKey}) \u2014 Veo bills your own Google API account ($0.00 developer cost).` : ownerOk && flagOn ? "Paid Veo UNLOCKED for verified Developer Owner session." : "Server-Protected ($0.00 developer risk). Sign in with Email and add your own Gemini API key in Account Vault, or use Auto-Connected Free Cinema ($0.00).",
          testedAt: now
        };
      } else if (item.id === "ffmpeg_local") {
        item.status = state.capabilities.ffmpegAvailable ? "connected" : "unreachable";
        item.lastTestResult = {
          ok: state.capabilities.ffmpegAvailable,
          message: state.capabilities.ffmpegAvailable ? "Local FFmpeg binary healthy." : "FFmpeg missing.",
          testedAt: now
        };
      } else if (item.id === "instagram_direct") {
        if (!item.accountId || !item.apiToken || !META_ID_REGEX.test(item.accountId)) {
          item.status = "unconfigured";
          item.lastTestResult = {
            ok: false,
            message: "Enter a valid IG Business Account ID and Meta Graph Access Token first.",
            testedAt: now
          };
        } else {
          try {
            const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(item.accountId)}?fields=id,username,name&access_token=${encodeURIComponent(item.apiToken)}`;
            const resp = await safeOutboundFetch(url, {}, { requireHttps: true, timeoutMs: 8e3, maxRedirects: 1 });
            const bodyText = await resp.text();
            item.status = resp.ok ? "connected" : "unreachable";
            item.lastTestResult = {
              ok: resp.ok,
              statusCode: resp.status,
              message: resp.ok ? "Instagram Graph Account verified & ready for Reels publishing." : `Meta Graph API returned HTTP ${resp.status}`,
              responsePreview: bodyText.slice(0, 260),
              testedAt: now
            };
          } catch (netErr) {
            item.status = "unreachable";
            item.lastTestResult = {
              ok: false,
              message: netErr.message || "Failed contacting Meta Graph API",
              testedAt: now
            };
          }
        }
      } else if (item.id === "facebook_direct") {
        if (!item.accountId || !item.apiToken || !META_ID_REGEX.test(item.accountId)) {
          item.status = "unconfigured";
          item.lastTestResult = {
            ok: false,
            message: "Enter a valid Facebook Page ID and Page Access Token first.",
            testedAt: now
          };
        } else {
          try {
            const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(item.accountId)}?fields=id,name&access_token=${encodeURIComponent(item.apiToken)}`;
            const resp = await safeOutboundFetch(url, {}, { requireHttps: true, timeoutMs: 8e3, maxRedirects: 1 });
            const bodyText = await resp.text();
            item.status = resp.ok ? "connected" : "unreachable";
            item.lastTestResult = {
              ok: resp.ok,
              statusCode: resp.status,
              message: resp.ok ? "Facebook Page Token verified & ready for video publishing." : `Meta Graph API returned HTTP ${resp.status}`,
              responsePreview: bodyText.slice(0, 260),
              testedAt: now
            };
          } catch (netErr) {
            item.status = "unreachable";
            item.lastTestResult = {
              ok: false,
              message: netErr.message || "Failed contacting Meta Graph API",
              testedAt: now
            };
          }
        }
      } else if (!item.endpointUrl) {
        item.status = "unconfigured";
        item.lastTestResult = {
          ok: false,
          message: "No endpoint URL configured.",
          testedAt: now
        };
      } else if (item.id === "n8n_http_node" || item.nodeKind === "http_node") {
        const { url, headers, method } = buildHttpNodeRequestConfig(item);
        const testVars = {
          id: "test_draft_preview",
          title: "TwinForge HTTP Node Connection Check",
          platform: "Instagram Reels",
          videoUrl: "https://example.com/demo.mp4",
          thumbnailUrl: "https://example.com/thumb.jpg",
          caption: "HTTP Node connectivity verification from TwinForge Studio",
          hashtags: "#TwinForge #Automation",
          aspectRatio: "9:16",
          scheduledFor: now.slice(0, 16)
        };
        const body = method === "GET" ? void 0 : renderHttpNodePayload(item.payloadTemplateJson, testVars);
        try {
          const resp = await safeOutboundFetch(
            url,
            {
              method,
              headers,
              body
            },
            { timeoutMs: 8e3, maxRedirects: 2 }
          );
          const respText = await resp.text().catch(() => "");
          item.status = resp.ok ? "connected" : resp.status < 500 ? "reachable" : "unreachable";
          item.lastTestResult = {
            ok: resp.ok,
            statusCode: resp.status,
            message: `${method} ${url} -> HTTP ${resp.status}`,
            responsePreview: respText.slice(0, 280),
            testedAt: now
          };
        } catch (errNet) {
          item.status = "unreachable";
          item.lastTestResult = {
            ok: false,
            message: `${method} request failed: ${errNet.message}`,
            testedAt: now
          };
        }
      } else if (item.id === "elevenlabs_webhook" || item.id === "liveportrait_heygen" || item.id === "custom_paid_video_webhook") {
        const { url, headers } = buildHttpNodeRequestConfig(item);
        const hasAuth = Boolean(item.apiToken?.trim()) || Object.keys(headers).some((k) => k.toLowerCase() !== "content-type");
        if (!hasAuth) {
          item.status = "unconfigured";
          item.lastTestResult = {
            ok: false,
            message: "Enter YOUR personal API token / Authorization header so your provider bills your account ($0.00 developer cost).",
            testedAt: now
          };
        } else {
          try {
            const resp = await safeOutboundFetch(
              url,
              { method: "HEAD", headers },
              { timeoutMs: 6e3, maxRedirects: 2 }
            );
            item.status = resp.ok || resp.status < 500 ? "connected" : "unreachable";
            item.lastTestResult = {
              ok: resp.ok || resp.status < 500,
              statusCode: resp.status,
              message: `BYO Token + Endpoint checked (HTTP ${resp.status}). Calls will bill your own account.`,
              testedAt: now
            };
          } catch (errNet) {
            item.status = "unreachable";
            item.lastTestResult = {
              ok: false,
              message: errNet.message || "Endpoint unreachable",
              testedAt: now
            };
          }
        }
      } else {
        try {
          const resp = await safeOutboundFetch(
            item.endpointUrl,
            { method: "HEAD" },
            { timeoutMs: 6e3, maxRedirects: 2 }
          );
          item.status = resp.ok || resp.status < 500 ? "reachable" : "unreachable";
          item.lastTestResult = {
            ok: resp.ok || resp.status < 500,
            statusCode: resp.status,
            message: `HEAD -> HTTP ${resp.status}`,
            testedAt: now
          };
        } catch (errNet) {
          item.status = "unreachable";
          item.lastTestResult = {
            ok: false,
            message: errNet.message || "Endpoint unreachable",
            testedAt: now
          };
        }
      }
      res.json(await writeReqWorkspace(req, state));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.put("/api/settings", async (req, res) => {
    try {
      const { state } = await readReqWorkspace(req);
      const b = req.body || {};
      const cur = state.settings;
      let validatedFeeds = cur.rssFeeds;
      if (Array.isArray(b.rssFeeds)) {
        const nextFeeds = [];
        for (const rawFeed of b.rssFeeds.slice(0, 25)) {
          if (!rawFeed || typeof rawFeed !== "object") continue;
          const url = String(rawFeed.url || "").trim();
          if (!url) continue;
          try {
            await validateSafeOutboundUrl(url, { skipDnsCheck: true });
          } catch (feedErr) {
            return res.status(400).json({ error: `Invalid RSS feed URL: ${feedErr.message}` });
          }
          nextFeeds.push({
            id: String(rawFeed.id || `rss_${crypto9.randomUUID().slice(0, 6)}`).slice(0, 60),
            name: String(rawFeed.name || "RSS Feed").slice(0, 120),
            url,
            defaultCategory: rawFeed.defaultCategory || "Rising",
            enabled: Boolean(rawFeed.enabled)
          });
        }
        validatedFeeds = nextFeeds;
      }
      state.settings = {
        ...cur,
        monthlyBudgetCapUsd: typeof b.monthlyBudgetCapUsd === "number" && Number.isFinite(b.monthlyBudgetCapUsd) ? Math.max(1, Math.min(1e4, b.monthlyBudgetCapUsd)) : cur.monthlyBudgetCapUsd,
        requireExplicitPaidApproval: typeof b.requireExplicitPaidApproval === "boolean" ? b.requireExplicitPaidApproval : cur.requireExplicitPaidApproval,
        defaultQualityTier: ["local_free", "balanced", "premium"].includes(b.defaultQualityTier) ? b.defaultQualityTier : cur.defaultQualityTier,
        aiDisclosureDefault: typeof b.aiDisclosureDefault === "boolean" ? b.aiDisclosureDefault : cur.aiDisclosureDefault,
        watermarkText: typeof b.watermarkText === "string" ? b.watermarkText.slice(0, 120) : cur.watermarkText,
        sessionLockEnabled: typeof b.sessionLockEnabled === "boolean" ? b.sessionLockEnabled : cur.sessionLockEnabled,
        creatorEmail: typeof b.creatorEmail === "string" ? b.creatorEmail.trim().slice(0, 160) : cur.creatorEmail,
        rssFeeds: validatedFeeds
      };
      res.json(await writeReqWorkspace(req, state));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.get("/api/settings/export", async (req, res) => {
    try {
      const { mode, state } = await readReqWorkspace(req);
      res.setHeader("Content-Disposition", `attachment; filename="twinforge_${mode}_export.json"`);
      res.json(sanitizeWorkspaceForClient(state));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.post("/api/settings/reset-live", async (req, res) => {
    try {
      const authUser = await resolveAuthenticatedAccount(req);
      const sessionId = resolveSessionId(req);
      const ownerKey = resolveAccountOwnerKey(authUser, sessionId);
      const personalGemini = await resolvePersonalGeminiApiKey(ownerKey);
      const fresh = await resetLiveWorkspace(ownerKey);
      if (authUser) {
        fresh.settings.creatorEmail = authUser.email;
        fresh.twin.personality.creatorName = authUser.displayName;
        await writeWorkspace("live", fresh, ownerKey);
      }
      fresh.capabilities.billingProtection = await getBillingProtectionStatus({
        req,
        sessionId,
        authenticatedUser: authUser,
        hasPersonalGeminiKey: personalGemini.isPersonalByo,
        personalGeminiMaskedKey: personalGemini.maskedKey
      });
      applyAccountStateToWorkspace(fresh, personalGemini);
      res.json(sanitizeWorkspaceForClient(fresh));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  await registerDocumentaryRoutes(app);
  let viteServer = null;
  if (process.env.NODE_ENV !== "production") {
    viteServer = await createViteServer({
      server: {
        middlewareMode: true,
        watch: {
          ignored: ["**/data/**", "**/.git/**", "**/node_modules/**"]
        }
      },
      appType: "spa"
    });
    app.use(viteServer.middlewares);
  } else {
    const distPath = path12.resolve(process.cwd(), "dist");
    app.use(express2.static(distPath));
    app.get("*", (_req, res) => {
      res.sendFile(path12.join(distPath, "index.html"));
    });
  }
  const port = Number(process.env.PORT) || 3e3;
  const httpServer = app.listen(port, "0.0.0.0", () => {
    console.log(`TwinForge AI Studio listening on http://0.0.0.0:${port}`);
  });
  const shutdown = async () => {
    httpServer.close(() => {
    });
    if (viteServer) {
      await viteServer.close().catch(() => {
      });
    }
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
}
startServer().catch((err) => {
  console.error("Failed to start TwinForge AI server:", err);
  process.exit(1);
});
