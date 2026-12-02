import { GoogleGenAI } from "@google/genai";

export function getGeminiApiKey(): string {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || !apiKey.trim()) {
    throw new Error("MISSING_GEMINI_API_KEY: Server GEMINI_API_KEY environment variable is not configured.");
  }
  return apiKey.trim();
}

export function createGeminiClient(): GoogleGenAI {
  return new GoogleGenAI({
    apiKey: getGeminiApiKey(),
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

export function isRetryableGeminiError(error: any): boolean {
  const status = error?.status ?? error?.statusCode ?? error?.code;
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  const msg = String(error?.message || "").toLowerCase();
  return msg.includes("rate limit") || msg.includes("temporarily unavailable") || msg.includes("timeout");
}

export async function withRetry<T>(fn: () => Promise<T>, maxRetries = 2, baseDelayMs = 800): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt === maxRetries || !isRetryableGeminiError(error)) {
        throw error;
      }
      const delay = baseDelayMs * Math.pow(2, attempt);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastError;
}

export function formatGeminiError(error: any): { status: number; code: string; message: string } {
  const rawMessage = String(error?.message || error || "Unknown Gemini API error");

  if (rawMessage.includes("MISSING_GEMINI_API_KEY")) {
    return {
      status: 503,
      code: "MISSING_API_KEY",
      message: "Gemini API key is not configured on the server. Please set GEMINI_API_KEY in Settings > Secrets.",
    };
  }

  const numericStatus = Number(error?.status ?? error?.statusCode);

  if (numericStatus === 403 || rawMessage.includes("PERMISSION_DENIED")) {
    return {
      status: 403,
      code: "PERMISSION_DENIED",
      message: "Permission denied by Gemini API. Please check your API key in Settings > Secrets.",
    };
  }

  if (numericStatus === 400 && (rawMessage.includes("API_KEY_INVALID") || rawMessage.includes("API key not valid"))) {
    return {
      status: 400,
      code: "API_KEY_INVALID",
      message: "Invalid Gemini API key. Please verify the key in Settings > Secrets.",
    };
  }

  if (numericStatus === 429 || rawMessage.includes("RESOURCE_EXHAUSTED")) {
    return {
      status: 429,
      code: "RESOURCE_EXHAUSTED",
      message: "Gemini API quota exceeded. If using a paid-tier model, please ensure a billing-enabled key is selected in Settings > Secrets.",
    };
  }

  if (numericStatus === 404 || rawMessage.includes("NOT_FOUND") || rawMessage.includes("Requested entity was not found")) {
    return {
      status: 404,
      code: "NOT_FOUND",
      message: "Requested Gemini model or resource was not found.",
    };
  }

  return {
    status: numericStatus >= 400 && numericStatus < 600 ? numericStatus : 500,
    code: "GEMINI_API_ERROR",
    message: rawMessage,
  };
}

/**
 * Wraps raw 16-bit mono PCM audio bytes into a standard 44-byte RIFF WAV container.
 */
export function wrapPcmAsWav(pcmBase64: string, sampleRate = 16000, numChannels = 1, bitsPerSample = 16): string {
  const pcmBuffer = Buffer.from(pcmBase64, "base64");
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);

  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); // Subchunk1Size (PCM)
  header.writeUInt16LE(1, 20); // AudioFormat (1 = PCM)
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcmBuffer.length, 40);

  return Buffer.concat([header, pcmBuffer]).toString("base64");
}
