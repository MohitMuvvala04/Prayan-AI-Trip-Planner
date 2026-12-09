import { performance } from "node:perf_hooks";
import { Type } from "@google/genai";

export const DEFAULT_GEMINI_MODEL =
  process.env.GEMINI_MODEL || "gemini-2.5-flash";

const GEMINI_TIMEOUT_MS = 15000;
const TRANSIENT_RETRY_DELAY_MS = 300;

export const TRIP_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    itinerary: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          day: { type: Type.INTEGER },
          title: { type: Type.STRING },
          morning: { type: Type.ARRAY, items: { type: Type.STRING } },
          afternoon: { type: Type.ARRAY, items: { type: Type.STRING } },
          evening: { type: Type.ARRAY, items: { type: Type.STRING } },
          night: { type: Type.ARRAY, items: { type: Type.STRING } },
        },
        required: ["day", "title", "morning", "afternoon", "evening", "night"],
      },
    },
    budgetBreakdown: {
      type: Type.OBJECT,
      properties: {
        hotel: { type: Type.STRING },
        transport: { type: Type.STRING },
        food: { type: Type.STRING },
        activities: { type: Type.STRING },
        miscellaneous: { type: Type.STRING },
        total: { type: Type.STRING },
      },
      required: [
        "hotel",
        "transport",
        "food",
        "activities",
        "miscellaneous",
        "total",
      ],
    },
    hotelSuggestions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING },
          location: { type: Type.STRING },
          pricePerNight: { type: Type.STRING },
          rating: { type: Type.STRING },
          description: { type: Type.STRING },
        },
        required: ["name", "location", "pricePerNight", "rating", "description"],
      },
    },
    foodRecommendations: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING },
          cuisine: { type: Type.STRING },
          mustTry: { type: Type.STRING },
          priceRange: { type: Type.STRING },
        },
        required: ["name", "cuisine", "mustTry", "priceRange"],
      },
    },
    travelTips: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
    },
  },
  required: [
    "itinerary",
    "budgetBreakdown",
    "hotelSuggestions",
    "foodRecommendations",
    "travelTips",
  ],
};

const SYSTEM_INSTRUCTION =
  "You are an expert travel planner. Output concise, accurate, actionable travel itineraries matching the JSON schema. Use real place names suitable for Google Maps search, INR (₹) pricing strings, and practical local tips.";

export function buildTripPrompt(params) {
  const {
    destination,
    days,
    budget,
    adults,
    children,
    travelStyle,
    hotelCategory,
    transport,
    meal,
  } = params;

  return `Create a ${days}-day trip plan for ${destination}.
Travelers: ${adults} adults, ${children} children. Total Budget: ₹${budget}.
Style: ${travelStyle}. Hotel: ${hotelCategory}. Transport: ${transport}. Meals: ${meal}.
Requirements:
- itinerary: exactly ${days} days (day 1..${days}); 1-2 specific place/activity items in each of morning, afternoon, evening, night.
- budgetBreakdown: realistic INR estimates totaling ₹${budget}.
- hotelSuggestions: 3 real ${hotelCategory} hotels in ${destination}.
- foodRecommendations: 3 real ${meal} restaurants in ${destination} with mustTry dish and INR priceRange.
- travelTips: 5 concise, destination-specific tips.`;
}

export function buildTripOverview(params) {
  return {
    destination: params.destination,
    duration: `${params.days} Days`,
    budget: `${params.budget}`,
    travelStyle: params.travelStyle,
    hotelCategory: params.hotelCategory,
    transport: params.transport,
    meal: params.meal,
  };
}

/**
 * Fast JSON parser: attempts direct JSON.parse first (structured output guarantees raw JSON)
 * and falls back to fence-stripping only if needed.
 */
export function parseGeminiJson(rawText) {
  const parseStart = performance.now();
  const trimmed = String(rawText || "").trim();

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const cleaned = trimmed
      .replace(/^```json\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/```$/i, "")
      .trim();
    parsed = JSON.parse(cleaned);
  }

  return {
    parsed,
    jsonParseDurationMs: performance.now() - parseStart,
  };
}

export function normalizeAndValidateTrip(parsed, params) {
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !Array.isArray(parsed.itinerary) ||
    parsed.itinerary.length === 0 ||
    !parsed.budgetBreakdown ||
    typeof parsed.budgetBreakdown !== "object" ||
    !Array.isArray(parsed.hotelSuggestions) ||
    !Array.isArray(parsed.foodRecommendations) ||
    !Array.isArray(parsed.travelTips)
  ) {
    return null;
  }

  const normalizedItinerary = parsed.itinerary.map((dayItem, index) => ({
    day: Number.isInteger(dayItem?.day) ? dayItem.day : index + 1,
    title: String(dayItem?.title || `Day ${index + 1}`),
    morning: Array.isArray(dayItem?.morning) ? dayItem.morning : [],
    afternoon: Array.isArray(dayItem?.afternoon) ? dayItem.afternoon : [],
    evening: Array.isArray(dayItem?.evening) ? dayItem.evening : [],
    night: Array.isArray(dayItem?.night) ? dayItem.night : [],
  }));

  return {
    tripOverview: parsed.tripOverview || buildTripOverview(params),
    itinerary: normalizedItinerary,
    budgetBreakdown: parsed.budgetBreakdown,
    hotelSuggestions: parsed.hotelSuggestions,
    foodRecommendations: parsed.foodRecommendations,
    travelTips: parsed.travelTips,
  };
}

function isRateLimitError(err) {
  const status = err?.status || err?.response?.status;
  return status === 429 || /rate limit|quota|resource_exhausted/i.test(err?.message || "");
}

function isTransientError(err) {
  if (err?.name === "AbortError" || err?.name === "CanceledError") return false;
  const status = err?.status || err?.response?.status;
  return (
    status === 429 ||
    status === 500 ||
    status === 503 ||
    /ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed/i.test(err?.message || "")
  );
}

function supportsZeroThinkingBudget(modelName) {
  return /gemini-2\.5-flash|gemini-3-flash/i.test(modelName);
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(signal.reason || new DOMException("Aborted", "AbortError"));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Generate personalized trip itinerary using Gemini with structured JSON schema,
 * disabled thinking budget for low latency, tight timeout, and single transient retry.
 */
export async function generateItineraryWithGemini(
  params,
  {
    aiClient,
    model = DEFAULT_GEMINI_MODEL,
    signal,
    timeoutMs = GEMINI_TIMEOUT_MS,
  }
) {
  const geminiStart = performance.now();
  const prompt = buildTripPrompt(params);
  const daysNum = Math.max(1, Number(params.days) || 1);
  const maxOutputTokens = Math.min(8192, Math.max(2048, daysNum * 650 + 1024));

  const buildConfig = (includeThinkingConfig) => {
    const config = {
      systemInstruction: SYSTEM_INSTRUCTION,
      temperature: 0.4,
      maxOutputTokens,
      responseMimeType: "application/json",
      responseSchema: TRIP_RESPONSE_SCHEMA,
      httpOptions: { timeout: timeoutMs },
      abortSignal: signal,
    };

    if (includeThinkingConfig && supportsZeroThinkingBudget(model)) {
      config.thinkingConfig = { thinkingBudget: 0 };
    }

    return config;
  };

  let response;
  let lastError;
  let useThinkingConfig = true;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      response = await aiClient.models.generateContent({
        model,
        contents: prompt,
        config: buildConfig(useThinkingConfig),
      });
      lastError = null;
      break;
    } catch (err) {
      lastError = err;

      if (signal?.aborted || err?.name === "AbortError" || err?.name === "CanceledError") {
        throw err;
      }

      // Graceful fallback if an overridden model rejects thinkingConfig
      if (
        attempt === 0 &&
        useThinkingConfig &&
        (err?.status === 400 || /thinking/i.test(err?.message || ""))
      ) {
        useThinkingConfig = false;
        continue;
      }

      if (attempt === 0 && isTransientError(err)) {
        await sleep(TRANSIENT_RETRY_DELAY_MS, signal);
        continue;
      }

      break;
    }
  }

  const geminiDurationMs = performance.now() - geminiStart;

  if (lastError) {
    lastError.geminiDurationMs = geminiDurationMs;
    lastError.isRateLimit = isRateLimitError(lastError);
    throw lastError;
  }

  const rawText = response?.text;
  if (!rawText) {
    const emptyErr = new Error("Gemini returned an empty response.");
    emptyErr.code = "INVALID_AI_JSON";
    emptyErr.geminiDurationMs = geminiDurationMs;
    throw emptyErr;
  }

  let parsed;
  let jsonParseDurationMs = 0;
  try {
    const parseResult = parseGeminiJson(rawText);
    parsed = parseResult.parsed;
    jsonParseDurationMs = parseResult.jsonParseDurationMs;
  } catch {
    const parseErr = new Error("The AI returned an invalid response. Please try again.");
    parseErr.code = "INVALID_AI_JSON";
    parseErr.geminiDurationMs = geminiDurationMs;
    throw parseErr;
  }

  const trip = normalizeAndValidateTrip(parsed, params);
  if (!trip) {
    const incompleteErr = new Error("The AI returned incomplete trip data. Please try again.");
    incompleteErr.code = "INCOMPLETE_AI_DATA";
    incompleteErr.geminiDurationMs = geminiDurationMs;
    incompleteErr.jsonParseDurationMs = jsonParseDurationMs;
    throw incompleteErr;
  }

  return {
    trip,
    model,
    geminiDurationMs,
    jsonParseDurationMs,
  };
}
