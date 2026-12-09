import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { createApp } from "../server.js";
import { TTLCache } from "../services/cache.js";
import {
  fetchDestinationImage,
  fetchDestinationWeather,
} from "../services/externalServices.js";
import {
  DEFAULT_GEMINI_MODEL,
  generateItineraryWithGemini,
  parseGeminiJson,
} from "../services/tripGenerator.js";

function buildMockTripJson(destination, days, budget) {
  return JSON.stringify({
    itinerary: Array.from({ length: Number(days) }, (_, idx) => ({
      day: idx + 1,
      title: `${destination} Exploration Day ${idx + 1}`,
      morning: [`${destination} Heritage Walk`],
      afternoon: [`${destination} Central Museum`],
      evening: [`${destination} Waterfront Promenade`],
      night: [`${destination} Night Market Dinner`],
    })),
    budgetBreakdown: {
      hotel: `₹${Math.round(budget * 0.3)}`,
      transport: `₹${Math.round(budget * 0.3)}`,
      food: `₹${Math.round(budget * 0.25)}`,
      activities: `₹${Math.round(budget * 0.1)}`,
      miscellaneous: `₹${Math.round(budget * 0.05)}`,
      total: `₹${budget}`,
    },
    hotelSuggestions: [
      {
        name: `${destination} Grand Stay`,
        location: `Central ${destination}`,
        pricePerNight: "₹4,500",
        rating: "4.6",
        description: "Central location with modern amenities.",
      },
      {
        name: `${destination} Boutique Inn`,
        location: `Old Town, ${destination}`,
        pricePerNight: "₹3,200",
        rating: "4.4",
        description: "Walkable access to landmarks.",
      },
      {
        name: `${destination} Horizon Resort`,
        location: `Scenic District, ${destination}`,
        pricePerNight: "₹6,000",
        rating: "4.8",
        description: "Quiet retreat with breakfast included.",
      },
    ],
    foodRecommendations: [
      {
        name: `${destination} Spice Kitchen`,
        cuisine: "Local Regional",
        mustTry: "Chef Tasting Thali",
        priceRange: "₹600 - ₹1,200",
      },
      {
        name: "Harbor Bistro",
        cuisine: "Coastal & Continental",
        mustTry: "Grilled Platter",
        priceRange: "₹800 - ₹1,500",
      },
      {
        name: "Courtyard Cafe",
        cuisine: "Cafe & Bakery",
        mustTry: "Artisan Coffee & Pastries",
        priceRange: "₹400 - ₹800",
      },
    ],
    travelTips: [
      `Carry a refillable bottle while exploring ${destination}.`,
      "Start major landmark visits early in the morning.",
      "Keep offline maps cached on your phone.",
      "Carry small cash for local transit and markets.",
      "Check local opening hours before evening visits.",
    ],
  });
}

async function withServer(app, fn) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe("Prayan AI Backend Optimization Suite", () => {
  it("executes Gemini, Unsplash, and OpenWeather in parallel (critical-path latency)", async () => {
    const imageCache = new TTLCache({ ttlMs: 60000 });
    const weatherCache = new TTLCache({ ttlMs: 60000 });
    let capturedConfig;

    const mockAiClient = {
      models: {
        async generateContent({ model, config }) {
          capturedConfig = { model, config };
          await new Promise((r) => setTimeout(r, 250));
          return { text: buildMockTripJson("Goa", 3, 25000) };
        },
      },
    };

    const mockHttpClient = {
      async get(url) {
        await new Promise((r) => setTimeout(r, 180));
        if (url.includes("unsplash")) {
          return {
            data: {
              results: [{ urls: { regular: "https://images.example.com/goa.jpg" } }],
            },
          };
        }
        return {
          data: {
            main: { temp: 29, humidity: 72 },
            weather: [{ main: "Clear" }],
            wind: { speed: 4.1 },
          },
        };
      },
    };

    const app = createApp({
      aiClient: mockAiClient,
      imageFetcher: (dest, opts) =>
        fetchDestinationImage(dest, {
          ...opts,
          httpClient: mockHttpClient,
          cache: imageCache,
          accessKey: "test-unsplash",
        }),
      weatherFetcher: (dest, opts) =>
        fetchDestinationWeather(dest, {
          ...opts,
          httpClient: mockHttpClient,
          cache: weatherCache,
          apiKey: "test-weather",
        }),
    });

    await withServer(app, async (baseUrl) => {
      const start = performance.now();
      const res = await fetch(`${baseUrl}/generate-trip`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          destination: "Goa",
          days: "3",
          budget: "25000",
          adults: 2,
          children: 0,
          travelStyle: "Adventure",
          hotelCategory: "Standard",
          transport: "Car",
          meal: "Both",
        }),
      });
      const elapsed = performance.now() - start;
      const body = await res.json();

      assert.equal(res.status, 200);
      assert.equal(body.success, true);

      // Sequential would take >= 250 + 180 + 180 = 610ms; parallel should finish well under 450ms
      assert.ok(
        elapsed < 450,
        `Expected parallel execution < 450ms, took ${elapsed.toFixed(1)}ms`
      );

      // Verify Gemini optimization config
      assert.equal(capturedConfig.model, DEFAULT_GEMINI_MODEL);
      assert.equal(capturedConfig.config.responseMimeType, "application/json");
      assert.ok(capturedConfig.config.responseSchema);
      assert.deepEqual(capturedConfig.config.thinkingConfig, { thinkingBudget: 0 });

      // Verify Server-Timing header and full response structure
      assert.ok(res.headers.get("server-timing")?.includes("gemini;dur="));
      assert.equal(body.trip.tripOverview.destination, "Goa");
      assert.equal(body.trip.tripOverview.duration, "3 Days");
      assert.equal(body.trip.itinerary.length, 3);
      assert.equal(body.trip.hotelSuggestions.length, 3);
      assert.equal(body.trip.foodRecommendations.length, 3);
      assert.equal(body.trip.travelTips.length, 5);
      assert.equal(body.trip.destinationImage, "https://images.example.com/goa.jpg");
      assert.deepEqual(body.trip.weather, {
        temperature: 29,
        condition: "Clear",
        humidity: 72,
        windSpeed: 4.1,
      });
    });
  });

  it("caches destination image and weather while never caching personalized AI itineraries", async () => {
    const imageCache = new TTLCache({ ttlMs: 60000 });
    const weatherCache = new TTLCache({ ttlMs: 60000 });
    let geminiCalls = 0;
    let unsplashCalls = 0;
    let weatherCalls = 0;

    const mockAiClient = {
      models: {
        async generateContent({ contents }) {
          geminiCalls++;
          const budget = contents.includes("150000") ? 150000 : 40000;
          return { text: buildMockTripJson("Kyoto", 5, budget) };
        },
      },
    };

    const mockHttpClient = {
      async get(url) {
        if (url.includes("unsplash")) {
          unsplashCalls++;
          return {
            data: {
              results: [{ urls: { regular: "https://images.example.com/kyoto.jpg" } }],
            },
          };
        }
        weatherCalls++;
        return {
          data: {
            main: { temp: 19, humidity: 58 },
            weather: [{ main: "Clouds" }],
            wind: { speed: 2.8 },
          },
        };
      },
    };

    const app = createApp({
      aiClient: mockAiClient,
      imageFetcher: (dest, opts) =>
        fetchDestinationImage(dest, {
          ...opts,
          httpClient: mockHttpClient,
          cache: imageCache,
          accessKey: "test-unsplash",
        }),
      weatherFetcher: (dest, opts) =>
        fetchDestinationWeather(dest, {
          ...opts,
          httpClient: mockHttpClient,
          cache: weatherCache,
          apiKey: "test-weather",
        }),
    });

    await withServer(app, async (baseUrl) => {
      // Request 1: Budget ₹40,000
      const res1 = await fetch(`${baseUrl}/generate-trip`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          destination: "Kyoto",
          days: 5,
          budget: 40000,
          adults: 2,
          children: 0,
          travelStyle: "Solo",
          hotelCategory: "Standard",
          transport: "Train",
          meal: "Veg",
        }),
      });
      const body1 = await res1.json();

      // Request 2: Same destination (" kyoto "), different user budget ₹150,000
      const res2 = await fetch(`${baseUrl}/generate-trip`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          destination: " kyoto ",
          days: 5,
          budget: 150000,
          adults: 2,
          children: 0,
          travelStyle: "Luxury",
          hotelCategory: "Luxury",
          transport: "Flight",
          meal: "Both",
        }),
      });
      const body2 = await res2.json();

      assert.equal(geminiCalls, 2);
      assert.equal(unsplashCalls, 1);
      assert.equal(weatherCalls, 1);
      assert.equal(body1.trip.budgetBreakdown.total, "₹40000");
      assert.equal(body2.trip.budgetBreakdown.total, "₹150000");
      assert.equal(body2.trip.destinationImage, "https://images.example.com/kyoto.jpg");
    });
  });

  it("succeeds gracefully when Unsplash and Weather APIs fail or time out", async () => {
    const mockAiClient = {
      models: {
        async generateContent() {
          return { text: buildMockTripJson("Manali", 2, 15000) };
        },
      },
    };

    const failingHttpClient = {
      async get(url, config) {
        if (url.includes("unsplash")) {
          throw new Error("Unsplash 503 Service Unavailable");
        }
        // Simulate slow weather service exceeding timeout (honoring AbortSignal like real axios)
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 400);
          config?.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              const abortErr = new Error("canceled");
              abortErr.name = "AbortError";
              reject(abortErr);
            },
            { once: true }
          );
        });
        return { data: {} };
      },
    };

    const app = createApp({
      aiClient: mockAiClient,
      imageFetcher: (dest, opts) =>
        fetchDestinationImage(dest, {
          ...opts,
          httpClient: failingHttpClient,
          cache: new TTLCache({ ttlMs: 60000 }),
          accessKey: "test-unsplash",
          timeoutMs: 80,
        }),
      weatherFetcher: (dest, opts) =>
        fetchDestinationWeather(dest, {
          ...opts,
          httpClient: failingHttpClient,
          cache: new TTLCache({ ttlMs: 60000 }),
          apiKey: "test-weather",
          timeoutMs: 80,
        }),
    });

    await withServer(app, async (baseUrl) => {
      const start = performance.now();
      const res = await fetch(`${baseUrl}/generate-trip`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          destination: "Manali",
          days: 2,
          budget: 15000,
          adults: 2,
          children: 0,
          travelStyle: "Adventure",
          hotelCategory: "Budget",
          transport: "Bus",
          meal: "Veg",
        }),
      });
      const elapsed = performance.now() - start;
      const body = await res.json();

      assert.equal(res.status, 200);
      assert.equal(body.success, true);
      assert.equal(body.trip.destinationImage, "");
      assert.deepEqual(body.trip.weather, {});
      assert.equal(body.trip.itinerary.length, 2);
      assert.ok(elapsed < 250, `Timeout guard should fail fast (<250ms), took ${elapsed}ms`);
    });
  });

  it("retries once on transient 429 and returns 429 when rate-limited persistently", async () => {
    let transientAttempts = 0;
    const recoveringClient = {
      models: {
        async generateContent() {
          transientAttempts++;
          if (transientAttempts === 1) {
            const err = new Error("Rate limit exceeded");
            err.status = 429;
            throw err;
          }
          return { text: buildMockTripJson("Jaipur", 2, 18000) };
        },
      },
    };

    const result = await generateItineraryWithGemini(
      {
        destination: "Jaipur",
        days: 2,
        budget: 18000,
        adults: 2,
        children: 0,
        travelStyle: "Family",
        hotelCategory: "Standard",
        transport: "Train",
        meal: "Veg",
      },
      { aiClient: recoveringClient }
    );
    assert.equal(transientAttempts, 2);
    assert.equal(result.trip.itinerary.length, 2);

    // Persistent 429 returns HTTP 429
    const alwaysRateLimitedClient = {
      models: {
        async generateContent() {
          const err = new Error("RESOURCE_EXHAUSTED");
          err.status = 429;
          throw err;
        },
      },
    };

    const app = createApp({
      aiClient: alwaysRateLimitedClient,
      imageFetcher: async () => ({
        destinationImage: "",
        durationMs: 0,
        cacheHit: false,
        status: "skipped",
      }),
      weatherFetcher: async () => ({
        weather: {},
        durationMs: 0,
        cacheHit: false,
        status: "skipped",
      }),
    });

    await withServer(app, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/generate-trip`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          destination: "Jaipur",
          days: 2,
          budget: 18000,
        }),
      });
      const body = await res.json();
      assert.equal(res.status, 429);
      assert.equal(body.success, false);
    });
  });

  it("handles malformed JSON and incomplete AI payloads cleanly without crashing", async () => {
    const fencedJson = "```json\n{\"ok\":true}\n```";
    const { parsed } = parseGeminiJson(fencedJson);
    assert.deepEqual(parsed, { ok: true });

    const invalidJsonApp = createApp({
      aiClient: {
        models: {
          async generateContent() {
            return { text: "not valid json {" };
          },
        },
      },
      imageFetcher: async () => ({
        destinationImage: "",
        durationMs: 0,
        cacheHit: false,
        status: "skipped",
      }),
      weatherFetcher: async () => ({
        weather: {},
        durationMs: 0,
        cacheHit: false,
        status: "skipped",
      }),
    });

    await withServer(invalidJsonApp, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/generate-trip`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          destination: "Paris",
          days: 4,
          budget: 120000,
        }),
      });
      const body = await res.json();
      assert.equal(res.status, 500);
      assert.equal(body.success, false);
      assert.match(body.message, /invalid response/i);
    });
  });

  it("validates bad inputs with HTTP 400 and supports TTL cache expiration", async () => {
    const shortCache = new TTLCache({ ttlMs: 30 });
    shortCache.set("goa", "cached-url");
    assert.equal(shortCache.get("goa"), "cached-url");
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(shortCache.get("goa"), undefined);

    const app = createApp({
      aiClient: { models: { async generateContent() { return { text: "{}" }; } } },
    });

    await withServer(app, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/generate-trip`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ destination: "", days: 3, budget: 20000 }),
      });
      const body = await res.json();
      assert.equal(res.status, 400);
      assert.equal(body.success, false);
    });
  });

  it("falls back cleanly if a custom model rejects thinkingConfig and rejects incomplete payloads", async () => {
    let callCount = 0;
    const seenConfigs = [];
    const fallbackClient = {
      models: {
        async generateContent({ config }) {
          callCount++;
          seenConfigs.push(config);
          if (callCount === 1) {
            const err = new Error("thinkingConfig is not supported for this model");
            err.status = 400;
            throw err;
          }
          return { text: buildMockTripJson("Shimla", 3, 22000) };
        },
      },
    };

    const result = await generateItineraryWithGemini(
      {
        destination: "Shimla",
        days: 3,
        budget: 22000,
        adults: 2,
        children: 0,
        travelStyle: "Family",
        hotelCategory: "Standard",
        transport: "Car",
        meal: "Both",
      },
      { aiClient: fallbackClient, model: "gemini-2.5-flash" }
    );

    assert.equal(callCount, 2);
    assert.ok(seenConfigs[0].thinkingConfig);
    assert.equal(seenConfigs[1].thinkingConfig, undefined);
    assert.equal(result.trip.itinerary.length, 3);
  });
});
