export interface TroubleshootingOptions {
  thinking?: boolean;
  useSearch?: boolean;
  useMaps?: boolean;
  mediaData?: { data: string; mimeType: string }[];
  onChunk?: (partialText: string) => void;
}

export const getTroubleshootingAdvice = async (
  issue: string,
  context?: any,
  telemetry?: any,
  options: TroubleshootingOptions = {}
): Promise<{ text: string; grounding?: any[]; error?: string }> => {
  try {
    const response = await fetch("/api/gemini/troubleshoot", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        issue,
        context,
        telemetry,
        options: {
          thinking: options.thinking,
          useSearch: options.useSearch,
          useMaps: options.useMaps,
          mediaData: options.mediaData,
        },
      }),
    });

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      return {
        error: errData.code || "GEMINI_API_ERROR",
        text: errData.error || "SYSTEM_HALT: INTEL_UPLINK_FAILURE.",
      };
    }

    if (!response.body) {
      return { error: "STREAM_UNAVAILABLE", text: "SYSTEM_HALT: INTEL_UPLINK_FAILURE." };
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let accumulated = "";
    let finalGrounding: any[] = [];

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const events = buffer.split("\n\n");
      buffer = events.pop() ?? "";

      for (const rawEvent of events) {
        const line = rawEvent
          .split("\n")
          .find((l) => l.startsWith("data:"));
        if (!line) continue;

        const jsonStr = line.slice(5).trim();
        if (!jsonStr) continue;

        const payload = JSON.parse(jsonStr);
        if (payload.type === "chunk" && typeof payload.text === "string") {
          accumulated += payload.text;
          options.onChunk?.(accumulated);
        } else if (payload.type === "done") {
          if (typeof payload.text === "string" && payload.text.length > 0) {
            accumulated = payload.text;
          }
          if (Array.isArray(payload.grounding)) {
            finalGrounding = payload.grounding;
          }
        } else if (payload.type === "error") {
          return {
            error: payload.code || "GEMINI_API_ERROR",
            text: payload.error || "SYSTEM_HALT: INTEL_UPLINK_FAILURE.",
          };
        }
      }
    }

    return {
      text: accumulated,
      grounding: finalGrounding,
    };
  } catch (error) {
    console.error("STIA_CRITICAL_ERROR", error);
    return {
      error: "NETWORK_ERROR",
      text: "SYSTEM_HALT: INTEL_UPLINK_FAILURE. CHECK_ENCRYPTION_LAYER.",
    };
  }
};

export const generateTacticalImage = async (
  prompt: string,
  aspectRatio: string = "16:9",
  size: string = "1K"
): Promise<string | null> => {
  const response = await fetch("/api/gemini/media/image", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt, aspectRatio, size }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || "IMAGE_GEN_ERROR");
  }
  return data.imageUrl || null;
};

export const editTacticalImage = async (base64Image: string, prompt: string): Promise<string | null> => {
  const response = await fetch("/api/gemini/media/image-edit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ base64Image, prompt }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || "IMAGE_EDIT_ERROR");
  }
  return data.imageUrl || null;
};

export const generateTacticalVideo = async (
  prompt: string,
  orientation: "16:9" | "9:16" = "16:9",
  startImage?: string
): Promise<string | null> => {
  const response = await fetch("/api/gemini/media/video", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt, orientation, startImage }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || "VIDEO_GEN_ERROR");
  }

  if (!data.videoBase64) return null;
  const binary = atob(data.videoBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: data.mimeType || "video/mp4" });
  return URL.createObjectURL(blob);
};

export const transcribeAudio = async (
  base64Audio: string,
  mimeType: string = "audio/pcm;rate=16000"
): Promise<string> => {
  try {
    const response = await fetch("/api/gemini/transcribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ audioBase64: base64Audio, mimeType }),
    });
    if (!response.ok) {
      return "[COMM_INTERFERENCE]";
    }
    const data = await response.json();
    return data.text || "";
  } catch (err) {
    console.error("TRANSCRIPTION_ERROR", err);
    return "[COMM_INTERFERENCE]";
  }
};

export const getWarGamesTurn = async (history: any[], objective: string) => {
  try {
    const response = await fetch("/api/gemini/wargames/turn", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ history, objective }),
    });
    if (!response.ok) return null;
    return await response.json();
  } catch (error) {
    console.error("WARGAMES_TURN_ERROR", error);
    return null;
  }
};

export const generateWarGamesReport = async (history: any[], objective: string): Promise<string> => {
  try {
    const response = await fetch("/api/gemini/wargames/report", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ history, objective }),
    });
    if (!response.ok) return "ERROR: REPORT_COMPILATION_FAILED.";
    const data = await response.json();
    return data.text || "ERROR: REPORT_COMPILATION_FAILED.";
  } catch (error) {
    console.error("WARGAMES_REPORT_ERROR", error);
    return "ERROR: REPORT_COMPILATION_FAILED.";
  }
};

export const analyzeInterceptedSignal = async (params: any) => {
  try {
    const response = await fetch("/api/gemini/sigint/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ params }),
    });
    if (!response.ok) return null;
    return await response.json();
  } catch (error) {
    console.error("SIGINT_ANALYZE_ERROR", error);
    return null;
  }
};

export const generateDecryptedMessage = async (analysis: any): Promise<string> => {
  try {
    const response = await fetch("/api/gemini/sigint/decrypt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ analysis }),
    });
    if (!response.ok) return " // ...PACKET_LOSS_CRITICAL... //";
    const data = await response.json();
    return data.text || " // ...PACKET_LOSS_CRITICAL... //";
  } catch (error) {
    console.error("SIGINT_DECRYPT_ERROR", error);
    return " // ...PACKET_LOSS_CRITICAL... //";
  }
};
