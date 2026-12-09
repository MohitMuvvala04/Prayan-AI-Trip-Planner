import http from "node:http";
import https from "node:https";
import { performance } from "node:perf_hooks";
import axios from "axios";
import { TTLCache, normalizeCacheKey } from "./cache.js";

const IMAGE_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours for destination imagery
const WEATHER_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes for current weather
const EXTERNAL_API_TIMEOUT_MS = 2500;

export const destinationImageCache = new TTLCache({
  ttlMs: IMAGE_CACHE_TTL_MS,
  maxEntries: 500,
});

export const weatherCache = new TTLCache({
  ttlMs: WEATHER_CACHE_TTL_MS,
  maxEntries: 500,
});

// Reuse TCP/TLS connections across requests
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 50 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 50 });

export const defaultHttpClient = axios.create({
  timeout: EXTERNAL_API_TIMEOUT_MS,
  httpAgent,
  httpsAgent,
});

function createTimeoutSignal(parentSignal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!parentSignal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([parentSignal, timeoutSignal]);
  }
  const combined = new AbortController();
  const forwardAbort = (source) => {
    if (!combined.signal.aborted) {
      combined.abort(source.reason);
    }
  };
  if (parentSignal.aborted) {
    forwardAbort(parentSignal);
  } else {
    parentSignal.addEventListener("abort", () => forwardAbort(parentSignal), { once: true });
    timeoutSignal.addEventListener("abort", () => forwardAbort(timeoutSignal), { once: true });
  }
  return combined.signal;
}

/**
 * Fetch landscape destination image from Unsplash with TTL caching and fast timeout.
 * Optional enrichment: returns empty string on failure so itinerary generation never fails.
 */
export async function fetchDestinationImage(
  destination,
  {
    signal,
    httpClient = defaultHttpClient,
    cache = destinationImageCache,
    accessKey = process.env.UNSPLASH_ACCESS_KEY,
    timeoutMs = EXTERNAL_API_TIMEOUT_MS,
  } = {}
) {
  const start = performance.now();
  const key = normalizeCacheKey(destination);

  if (!key) {
    return {
      destinationImage: "",
      durationMs: performance.now() - start,
      cacheHit: false,
      status: "skipped",
    };
  }

  const cached = cache.get(key);
  if (cached !== undefined) {
    return {
      destinationImage: cached,
      durationMs: performance.now() - start,
      cacheHit: true,
      status: "cache_hit",
    };
  }

  if (!accessKey) {
    return {
      destinationImage: "",
      durationMs: performance.now() - start,
      cacheHit: false,
      status: "missing_key",
    };
  }

  try {
    const response = await httpClient.get(
      "https://api.unsplash.com/search/photos",
      {
        params: {
          query: destination,
          per_page: 1,
          orientation: "landscape",
        },
        headers: {
          Authorization: `Client-ID ${accessKey}`,
        },
        timeout: timeoutMs,
        signal: createTimeoutSignal(signal, timeoutMs),
      }
    );

    const imageUrl = response?.data?.results?.[0]?.urls?.regular || "";
    if (imageUrl) {
      cache.set(key, imageUrl);
    }

    return {
      destinationImage: imageUrl,
      durationMs: performance.now() - start,
      cacheHit: false,
      status: "ok",
    };
  } catch (err) {
    if (err.name === "CanceledError" || err.name === "AbortError") {
      console.log("Unsplash Image Timed Out/Aborted:", err.message);
    } else {
      console.log("Unsplash Image Error:", err.message);
    }

    return {
      destinationImage: "",
      durationMs: performance.now() - start,
      cacheHit: false,
      status: "error",
    };
  }
}

/**
 * Fetch current destination weather from OpenWeatherMap with short TTL caching and fast timeout.
 * Optional enrichment: returns {} on failure so itinerary generation never fails.
 */
export async function fetchDestinationWeather(
  destination,
  {
    signal,
    httpClient = defaultHttpClient,
    cache = weatherCache,
    apiKey = process.env.WEATHER_API_KEY,
    timeoutMs = EXTERNAL_API_TIMEOUT_MS,
  } = {}
) {
  const start = performance.now();
  const key = normalizeCacheKey(destination);

  if (!key) {
    return {
      weather: {},
      durationMs: performance.now() - start,
      cacheHit: false,
      status: "skipped",
    };
  }

  const cached = cache.get(key);
  if (cached !== undefined) {
    return {
      weather: cached,
      durationMs: performance.now() - start,
      cacheHit: true,
      status: "cache_hit",
    };
  }

  if (!apiKey) {
    return {
      weather: {},
      durationMs: performance.now() - start,
      cacheHit: false,
      status: "missing_key",
    };
  }

  try {
    const response = await httpClient.get(
      "https://api.openweathermap.org/data/2.5/weather",
      {
        params: {
          q: destination,
          appid: apiKey,
          units: "metric",
        },
        timeout: timeoutMs,
        signal: createTimeoutSignal(signal, timeoutMs),
      }
    );

    const data = response?.data;
    const weather =
      data?.main && data?.weather?.[0] && data?.wind
        ? {
            temperature: data.main.temp,
            condition: data.weather[0].main,
            humidity: data.main.humidity,
            windSpeed: data.wind.speed,
          }
        : {};

    if (Object.keys(weather).length > 0) {
      cache.set(key, weather);
    }

    return {
      weather,
      durationMs: performance.now() - start,
      cacheHit: false,
      status: "ok",
    };
  } catch (err) {
    if (err.name === "CanceledError" || err.name === "AbortError") {
      console.log("Weather API Timed Out/Aborted:", err.message);
    } else {
      console.log("Weather API Error:", err.message);
    }

    return {
      weather: {},
      durationMs: performance.now() - start,
      cacheHit: false,
      status: "error",
    };
  }
}
