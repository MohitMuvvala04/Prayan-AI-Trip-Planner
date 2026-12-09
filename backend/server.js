import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { GoogleGenAI } from "@google/genai";
import {
  fetchDestinationImage,
  fetchDestinationWeather,
} from "./services/externalServices.js";
import {
  DEFAULT_GEMINI_MODEL,
  generateItineraryWithGemini,
} from "./services/tripGenerator.js";

dotenv.config();

function logPerformanceReport({
  destination,
  days,
  model,
  geminiDurationMs,
  unsplashResult,
  weatherResult,
  jsonParseDurationMs,
  responsePrepDurationMs,
  totalDurationMs,
}) {
  const unsplashTag = unsplashResult.cacheHit
    ? "cache hit"
    : unsplashResult.status;
  const weatherTag = weatherResult.cacheHit
    ? "cache hit"
    : weatherResult.status;

  console.log(
    [
      "PRAYAN AI PERFORMANCE REPORT",
      `Destination: ${destination} (${days} days) | Model: ${model}`,
      `Gemini Generation: ${geminiDurationMs.toFixed(2)} ms`,
      `Unsplash Retrieval: ${unsplashResult.durationMs.toFixed(2)} ms (${unsplashTag})`,
      `Weather Retrieval: ${weatherResult.durationMs.toFixed(2)} ms (${weatherTag})`,
      `JSON Parsing: ${jsonParseDurationMs.toFixed(2)} ms`,
      `Response Preparation: ${responsePrepDurationMs.toFixed(2)} ms`,
      `Total Request Time: ${totalDurationMs.toFixed(2)} ms`,
    ].join("\n")
  );
}

/**
 * Factory for the Express app to support dependency injection in automated tests
 * while preserving zero-config startup for production (`node server.js`).
 */
export function createApp({
  aiClient,
  geminiModel = DEFAULT_GEMINI_MODEL,
  imageFetcher = fetchDestinationImage,
  weatherFetcher = fetchDestinationWeather,
  itineraryGenerator = generateItineraryWithGemini,
} = {}) {
  const app = express();

  app.use(cors({ exposedHeaders: ["Server-Timing"] }));
  app.use(express.json());

  const resolvedAiClient =
    aiClient ||
    new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
    });

  // Health / Test Route
  app.get("/", (req, res) => {
    res.json({
      message: "Prayan AI Backend is Running 🚀",
    });
  });

  // Generate AI Trip (Parallel Execution + Structured Gemini Output + Caching)
  app.post("/generate-trip", async (req, res) => {
    const totalStart = performance.now();
    const requestController = new AbortController();

    const handleDisconnect = () => {
      if (!res.writableEnded) {
        requestController.abort(new Error("Client disconnected"));
      }
    };
    res.on("close", handleDisconnect);

    try {
      const {
        destination,
        days,
        budget,
        adults = 1,
        children = 0,
        travelStyle = "",
        hotelCategory = "",
        transport = "",
        meal = "",
      } = req.body || {};

      if (!destination || !String(destination).trim()) {
        return res.status(400).json({
          success: false,
          message: "Destination is required.",
        });
      }

      const parsedDays = Number(days);
      const parsedBudget = Number(budget);
      if (!Number.isFinite(parsedDays) || parsedDays <= 0) {
        return res.status(400).json({
          success: false,
          message: "Valid number of days is required.",
        });
      }

      if (!Number.isFinite(parsedBudget) || parsedBudget <= 0) {
        return res.status(400).json({
          success: false,
          message: "Valid budget is required.",
        });
      }

      const tripParams = {
        destination: String(destination).trim(),
        days: parsedDays,
        budget: parsedBudget,
        adults: Number(adults) || 1,
        children: Number(children) || 0,
        travelStyle,
        hotelCategory,
        transport,
        meal,
      };

      // Execute Gemini itinerary generation, Unsplash image retrieval, and OpenWeatherMap lookup in parallel
      const [geminiOutcome, unsplashOutcome, weatherOutcome] =
        await Promise.allSettled([
          itineraryGenerator(tripParams, {
            aiClient: resolvedAiClient,
            model: geminiModel,
            signal: requestController.signal,
          }),
          imageFetcher(tripParams.destination, {
            signal: requestController.signal,
          }),
          weatherFetcher(tripParams.destination, {
            signal: requestController.signal,
          }),
        ]);

      if (requestController.signal.aborted) {
        return;
      }

      const unsplashResult =
        unsplashOutcome.status === "fulfilled"
          ? unsplashOutcome.value
          : {
              destinationImage: "",
              durationMs: 0,
              cacheHit: false,
              status: "error",
            };

      const weatherResult =
        weatherOutcome.status === "fulfilled"
          ? weatherOutcome.value
          : {
              weather: {},
              durationMs: 0,
              cacheHit: false,
              status: "error",
            };

      if (geminiOutcome.status === "rejected") {
        const err = geminiOutcome.reason;
        const totalDurationMs = performance.now() - totalStart;

        logPerformanceReport({
          destination: tripParams.destination,
          days: tripParams.days,
          model: geminiModel,
          geminiDurationMs: err?.geminiDurationMs || totalDurationMs,
          unsplashResult,
          weatherResult,
          jsonParseDurationMs: err?.jsonParseDurationMs || 0,
          responsePrepDurationMs: 0,
          totalDurationMs,
        });

        if (err?.code === "INVALID_AI_JSON" || err?.code === "INCOMPLETE_AI_DATA") {
          return res.status(500).json({
            success: false,
            message: err.message,
          });
        }

        if (err?.isRateLimit) {
          return res.status(429).json({
            success: false,
            message:
              "AI service is temporarily busy. Please wait a moment and try again.",
          });
        }

        console.error(err);
        return res.status(500).json({
          success: false,
          message: "Failed to generate trip",
          error: err?.message || "Unknown error",
        });
      }

      const prepStart = performance.now();
      const { trip, model, geminiDurationMs, jsonParseDurationMs } =
        geminiOutcome.value;

      trip.destinationImage = unsplashResult.destinationImage;
      trip.weather = weatherResult.weather;

      const responsePrepDurationMs = performance.now() - prepStart;
      const totalDurationMs = performance.now() - totalStart;

      res.setHeader("Timing-Allow-Origin", "*");
      res.setHeader(
        "Server-Timing",
        [
          `gemini;dur=${geminiDurationMs.toFixed(2)}`,
          `unsplash;dur=${unsplashResult.durationMs.toFixed(2)}`,
          `weather;dur=${weatherResult.durationMs.toFixed(2)}`,
          `parse;dur=${jsonParseDurationMs.toFixed(2)}`,
          `prep;dur=${responsePrepDurationMs.toFixed(2)}`,
          `total;dur=${totalDurationMs.toFixed(2)}`,
        ].join(", ")
      );

      logPerformanceReport({
        destination: tripParams.destination,
        days: tripParams.days,
        model,
        geminiDurationMs,
        unsplashResult,
        weatherResult,
        jsonParseDurationMs,
        responsePrepDurationMs,
        totalDurationMs,
      });

      return res.json({
        success: true,
        trip,
      });
    } catch (error) {
      if (requestController.signal.aborted) {
        return;
      }
      console.error(error);
      return res.status(500).json({
        success: false,
        message: "Failed to generate trip",
        error: error.message,
      });
    } finally {
      res.off("close", handleDisconnect);
    }
  });

  return app;
}

let isMainModule = false;
if (process.argv[1]) {
  try {
    isMainModule =
      fs.realpathSync(process.argv[1]) ===
      fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    isMainModule =
      path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMainModule) {
  if (!process.env.GEMINI_API_KEY) {
    console.warn("WARNING: GEMINI_API_KEY is not set in environment variables.");
  }
  const app = createApp();
  const PORT = process.env.PORT || 5000;
  app.listen(PORT, () => {
    console.log(`🚀 Server running on port ${PORT}`);
  });
}

export default createApp;
