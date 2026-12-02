import { Router, Request, Response } from "express";
import { WebSocketServer, WebSocket } from "ws";
import {
  Content,
  FunctionDeclaration,
  LiveServerMessage,
  Modality,
  Part,
  ThinkingLevel,
  Type,
} from "@google/genai";
import {
  createGeminiClient,
  formatGeminiError,
  getGeminiApiKey,
  withRetry,
  wrapPcmAsWav,
} from "./geminiClient.ts";

const terminalSensorTool: FunctionDeclaration = {
  name: "read_terminal_sensors",
  description:
    "Reads live sensor telemetry from the local VSAT terminal hardware. Returns SNR, power levels, temperature, and packet stats.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      status: { type: Type.STRING, description: "Current hardware status" },
    },
  },
};

function parseDataUrl(input: string, fallbackMime = "image/png"): { data: string; mimeType: string } {
  const match = /^data:([^;]+);base64,(.+)$/s.exec(input);
  if (match) {
    return { mimeType: match[1], data: match[2] };
  }
  return { mimeType: fallbackMime, data: input };
}

export function createGeminiRouter(): Router {
  const router = Router();

  // 1. STIA Tactical Troubleshooting (SSE Streaming + Hybrid Tools + Grounding)
  router.post("/troubleshoot", async (req: Request, res: Response) => {
    const { issue, context, telemetry, options } = req.body ?? {};

    if (typeof issue !== "string" && (!Array.isArray(options?.mediaData) || options.mediaData.length === 0)) {
      res.status(400).json({ error: "Invalid request: 'issue' or 'mediaData' is required." });
      return;
    }

    const issueText = typeof issue === "string" ? issue : "";
    const thinking = Boolean(options?.thinking);
    const useSearch = Boolean(options?.useSearch);
    const useMaps = Boolean(options?.useMaps);
    const mediaData = Array.isArray(options?.mediaData) ? options.mediaData : [];

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    const sendEvent = (payload: Record<string, unknown>) => {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      }
    };

    try {
      const ai = createGeminiClient();
      const modelId = "gemini-4-hydrogen";

      const systemInstruction = `
    You are the 'SatExpert Tactical Intelligence Agent' (STIA).
    MISSION: Provide high-level technical SatCom intelligence and cyber defense maneuvers.
    
    ENVIRONMENT:
    - LAT: ${context?.lat ?? "N/A"}, LNG: ${context?.lng ?? "N/A"}
    - TARGET_ASSET: ${context?.satName ?? "N/A"}
    - DEFCON: ${context?.defcon ?? 5}
    - EW_JAMMING: ${context?.isJamming ? "YES" : "NO"}
    - STEALTH_PROTOCOL: ${context?.isStealthMode ? "ACTIVE" : "INACTIVE"}
    
    INSTRUCTIONS:
    - If thinking mode is active, provide deep technical reasoning for VSAT infrastructure.
    - If search is enabled, ground your response in the latest satellite launches and security CVEs.
    - ALWAYS return helpful metadata if grounding chunks are present.
    
    TONE: Clinical, authoritative, military-grade. Use tactical jargon (e.g., 'EIRP saturation', 'FEC degradation').
  `;

      const tools: any[] = [];
      if (useSearch) {
        tools.push({ googleSearch: {} });
      } else if (useMaps) {
        tools.push({ googleMaps: {} });
      }
      tools.push({ functionDeclarations: [terminalSensorTool] });

      const parts: Part[] = [{ text: "STIA_COMMAND: " + issueText }];
      for (const m of mediaData) {
        if (m && typeof m.data === "string" && typeof m.mimeType === "string") {
          parts.push({ inlineData: { data: m.data, mimeType: m.mimeType } });
        }
      }

      const contents: Content[] = [{ role: "user", parts }];
      const config: any = {
        systemInstruction,
        tools,
        thinkingConfig: {
          thinkingLevel: thinking ? ThinkingLevel.HIGH : ThinkingLevel.LOW,
        },
      };

      if (!useSearch && useMaps && typeof context?.lat === "number" && typeof context?.lng === "number") {
        config.toolConfig = {
          includeServerSideToolInvocations: true,
          retrievalConfig: {
            latLng: { latitude: context.lat, longitude: context.lng },
          },
        };
      } else if (useSearch || useMaps) {
        config.toolConfig = {
          includeServerSideToolInvocations: true,
        };
      }

      const streamAndCollect = async (turnContents: Content[]) => {
        const stream = await withRetry(() =>
          ai.models.generateContentStream({
            model: modelId,
            contents: turnContents,
            config,
          })
        );

        let text = "";
        let grounding: any[] = [];
        const modelParts: Part[] = [];
        const functionCalls: any[] = [];

        for await (const chunk of stream) {
          if (chunk.text) {
            text += chunk.text;
            sendEvent({ type: "chunk", text: chunk.text });
          }

          const candidate = chunk.candidates?.[0];
          if (candidate?.content?.parts) {
            for (const part of candidate.content.parts) {
              modelParts.push(part);
            }
          }
          if (chunk.functionCalls && chunk.functionCalls.length > 0) {
            for (const fc of chunk.functionCalls) {
              functionCalls.push(fc);
            }
          }
          if (candidate?.groundingMetadata?.groundingChunks?.length) {
            grounding = candidate.groundingMetadata.groundingChunks;
          }
        }

        return { text, grounding, modelParts, functionCalls };
      };

      const turn1 = await streamAndCollect(contents);
      let finalText = turn1.text;
      let finalGrounding = turn1.grounding;

      if (turn1.functionCalls.length > 0) {
        const call = turn1.functionCalls[0];
        if (call.name === "read_terminal_sensors") {
          const previousContent: Content = {
            role: "model",
            parts: turn1.modelParts.length > 0 ? turn1.modelParts : [{ functionCall: call }],
          };
          const toolTurn: Content = {
            role: "user",
            parts: [
              {
                functionResponse: {
                  id: call.id,
                  name: "read_terminal_sensors",
                  response: { result: telemetry ?? {} },
                },
              },
            ],
          };

          const turn2 = await streamAndCollect([...contents, previousContent, toolTurn]);
          if (turn2.text) {
            finalText = finalText ? `${finalText}\n${turn2.text}` : turn2.text;
          }
          if (turn2.grounding.length > 0) {
            finalGrounding = turn2.grounding;
          }
        }
      }

      sendEvent({ type: "done", text: finalText, grounding: finalGrounding });
      res.end();
    } catch (error: any) {
      console.error("STIA_CRITICAL_ERROR", error);
      const formatted = formatGeminiError(error);
      sendEvent({
        type: "error",
        code: formatted.code,
        status: formatted.status,
        error: formatted.message,
      });
      res.end();
    }
  });

  // 2. Audio Transcription
  router.post("/transcribe", async (req: Request, res: Response) => {
    const { audioBase64, mimeType } = req.body ?? {};
    if (typeof audioBase64 !== "string" || !audioBase64.trim()) {
      res.status(400).json({ error: "Invalid request: 'audioBase64' is required." });
      return;
    }

    try {
      const ai = createGeminiClient();
      const rawMime = typeof mimeType === "string" && mimeType.trim() ? mimeType.trim() : "audio/pcm;rate=16000";
      const isRawPcm = rawMime.toLowerCase().startsWith("audio/pcm");
      const finalData = isRawPcm ? wrapPcmAsWav(audioBase64, 16000, 1, 16) : audioBase64;
      const finalMime = isRawPcm ? "audio/wav" : rawMime;

      const response = await withRetry(() =>
        ai.models.generateContent({
          model: "gemini-3.5-transcribe",
          contents: {
            parts: [
              { inlineData: { data: finalData, mimeType: finalMime } },
              { text: "Transcribe the tactical comms precisely." },
            ],
          },
        })
      );

      res.json({ text: response.text || "" });
    } catch (error: any) {
      console.error("TRANSCRIPTION_ERROR", error);
      const formatted = formatGeminiError(error);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  // 3. Text-to-Speech (TTS)
  router.post("/tts", async (req: Request, res: Response) => {
    const { text } = req.body ?? {};
    if (typeof text !== "string" || !text.trim()) {
      res.status(400).json({ error: "Invalid request: 'text' is required." });
      return;
    }

    try {
      const ai = createGeminiClient();
      const safeText = text.trim().slice(0, 2000);
      const response = await withRetry(() =>
        ai.models.generateContent({
          model: "gemini-3.8-flash-lite-tts",
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: `Announce with military precision: ${safeText}`,
                  speechMetadata: {
                    style: "Clinical, authoritative tactical mission announcer",
                  },
                } as any,
              ],
            },
          ],
          config: {
            responseModalities: [Modality.AUDIO],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: "Kore" },
              },
            },
          },
        })
      );

      const inlineData = response.candidates?.[0]?.content?.parts?.[0]?.inlineData;
      if (!inlineData?.data) {
        res.status(502).json({ error: "No audio returned by TTS model." });
        return;
      }

      res.json({
        audioBase64: inlineData.data,
        mimeType: inlineData.mimeType || "audio/wav",
      });
    } catch (error: any) {
      console.error("VOICE_UPLINK_ERROR", error);
      const formatted = formatGeminiError(error);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  // 4. Media Forge: Image Generation
  router.post("/media/image", async (req: Request, res: Response) => {
    const { prompt, aspectRatio = "16:9", size = "1K" } = req.body ?? {};
    if (typeof prompt !== "string" || !prompt.trim()) {
      res.status(400).json({ error: "Invalid request: 'prompt' is required." });
      return;
    }

    try {
      const ai = createGeminiClient();
      const validSizes = ["1K", "2K", "4K"];
      const normalizedSize = validSizes.includes(size) ? size : "1K";
      const supportedNanoRatios = ["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9", "21:9", "1:4", "1:8", "4:1", "8:1"];
      const normalizedRatio = supportedNanoRatios.includes(aspectRatio) ? aspectRatio : "16:9";

      const response = await withRetry(() =>
        ai.models.generateContent({
          model: "gemini-nano-banana-2.1",
          contents: {
            parts: [
              {
                text: `High-fidelity tactical satellite visualization: ${prompt.trim()}. Professional technical military style.`,
              },
            ],
          },
          config: {
            imageConfig: {
              aspectRatio: normalizedRatio,
              imageSize: normalizedSize,
            },
          },
        })
      );

      for (const part of response.candidates?.[0]?.content?.parts ?? []) {
        if (part.inlineData?.data) {
          const mime = part.inlineData.mimeType || "image/png";
          res.json({ imageUrl: `data:${mime};base64,${part.inlineData.data}` });
          return;
        }
      }

      res.status(502).json({ error: "Model did not return an image." });
    } catch (error: any) {
      console.error("IMAGE_GEN_ERROR", error);
      const formatted = formatGeminiError(error);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  // 5. Media Forge: Image Editing
  router.post("/media/image-edit", async (req: Request, res: Response) => {
    const { base64Image, prompt } = req.body ?? {};
    if (typeof base64Image !== "string" || !base64Image.trim() || typeof prompt !== "string" || !prompt.trim()) {
      res.status(400).json({ error: "Invalid request: 'base64Image' and 'prompt' are required." });
      return;
    }

    try {
      const ai = createGeminiClient();
      const parsed = parseDataUrl(base64Image.trim(), "image/png");

      const response = await withRetry(() =>
        ai.models.generateContent({
          model: "gemini-3.1-flash-lite-image",
          contents: {
            parts: [
              { inlineData: { data: parsed.data, mimeType: parsed.mimeType } },
              { text: `Apply tactical overlay: ${prompt.trim()}. Maintain technical accuracy.` },
            ],
          },
        })
      );

      for (const part of response.candidates?.[0]?.content?.parts ?? []) {
        if (part.inlineData?.data) {
          const mime = part.inlineData.mimeType || "image/png";
          res.json({ imageUrl: `data:${mime};base64,${part.inlineData.data}` });
          return;
        }
      }

      res.status(502).json({ error: "Model did not return an edited image." });
    } catch (error: any) {
      console.error("IMAGE_EDIT_ERROR", error);
      const formatted = formatGeminiError(error);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  // 6. Media Forge: Video Generation (Interactions API - Omni Flash)
  router.post("/media/video", async (req: Request, res: Response) => {
    const { prompt, orientation = "16:9", startImage } = req.body ?? {};
    if (typeof prompt !== "string" || !prompt.trim()) {
      res.status(400).json({ error: "Invalid request: 'prompt' is required." });
      return;
    }

    try {
      const ai = createGeminiClient();
      const aspectRatio = orientation === "9:16" ? "9:16" : "16:9";
      const textPrompt = `Cinematic tactical satellite mission sequence: ${prompt.trim()}`;

      let input: any = textPrompt;
      if (typeof startImage === "string" && startImage.trim()) {
        const parsed = parseDataUrl(startImage.trim(), "image/png");
        input = [
          {
            type: "image",
            mime_type: parsed.mimeType,
            data: parsed.data,
          },
          {
            type: "text",
            text: textPrompt,
          },
        ];
      }

      const interaction = await ai.interactions.create(
        {
          model: "gemini-omni-1.2-flash",
          input,
          background: false,
          store: false,
          stream: false,
          response_format: {
            type: "video",
            aspect_ratio: aspectRatio,
            resolution: "720p",
          },
        } as any,
        { timeout: 300000 }
      );

      const videoPart = interaction.output_video;
      if (videoPart?.data) {
        res.json({
          videoBase64: videoPart.data,
          mimeType: videoPart.mime_type || "video/mp4",
        });
        return;
      }

      if (videoPart?.uri) {
        const apiKey = getGeminiApiKey();
        const separator = videoPart.uri.includes("?") ? "&" : "?";
        const videoResp = await fetch(`${videoPart.uri}${separator}key=${encodeURIComponent(apiKey)}`);
        if (!videoResp.ok) {
          res.status(502).json({ error: `Failed to retrieve generated video (${videoResp.status}).` });
          return;
        }
        const arrayBuf = await videoResp.arrayBuffer();
        res.json({
          videoBase64: Buffer.from(arrayBuf).toString("base64"),
          mimeType: videoPart.mime_type || "video/mp4",
        });
        return;
      }

      res.status(502).json({ error: "Video generation completed without output video data." });
    } catch (error: any) {
      console.error("VIDEO_GEN_ERROR", error);
      const formatted = formatGeminiError(error);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  // 7. War Games Turn
  router.post("/wargames/turn", async (req: Request, res: Response) => {
    const { history, objective } = req.body ?? {};
    if (typeof objective !== "string" || !objective.trim()) {
      res.status(400).json({ error: "Invalid request: 'objective' is required." });
      return;
    }

    try {
      const ai = createGeminiClient();
      const systemInstruction = `
    You are a 'War Games Cyber-Orchestrator'. Simulate turns in a conflict for a SatCom link.
    - RED: Targeted Strike Team.
    - BLUE: Network Hardening Team.
    Respond strictly in the provided JSON schema.
  `;
      const response = await withRetry(() =>
        ai.models.generateContent({
          model: "gemini-4-hydrogen",
          contents: [
            {
              role: "user",
              parts: [{ text: `SIM_HISTORY: ${JSON.stringify(history ?? [])}. OBJECTIVE: ${objective}` }],
            },
          ],
          config: {
            systemInstruction,
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                redTeamAction: {
                  type: Type.OBJECT,
                  properties: { action: { type: Type.STRING }, rationale: { type: Type.STRING } },
                  required: ["action", "rationale"],
                },
                blueTeamAction: {
                  type: Type.OBJECT,
                  properties: { action: { type: Type.STRING }, rationale: { type: Type.STRING } },
                  required: ["action", "rationale"],
                },
                systemStateChange: {
                  type: Type.OBJECT,
                  properties: {
                    narrative: { type: Type.STRING },
                    link_integrity_delta: { type: Type.NUMBER },
                    threat_level: { type: Type.STRING },
                  },
                  required: ["narrative", "link_integrity_delta", "threat_level"],
                },
                isObjectiveMet: { type: Type.BOOLEAN },
              },
              required: ["redTeamAction", "blueTeamAction", "systemStateChange", "isObjectiveMet"],
            },
          },
        })
      );

      const parsed = JSON.parse((response.text ?? "{}").trim());
      res.json(parsed);
    } catch (error: any) {
      console.error("WARGAMES_TURN_ERROR", error);
      const formatted = formatGeminiError(error);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  // 8. War Games Post-Action Report
  router.post("/wargames/report", async (req: Request, res: Response) => {
    const { history, objective } = req.body ?? {};
    try {
      const ai = createGeminiClient();
      const response = await withRetry(() =>
        ai.models.generateContent({
          model: "gemini-4-hydrogen",
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: `Objective: ${objective ?? "N/A"}\nFinal Combat Log: ${JSON.stringify(history ?? [])}`,
                },
              ],
            },
          ],
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH },
            systemInstruction:
              "Generate a professional Post-Action Report (AAR) for this SatCom cyber engagement simulation.",
          },
        })
      );
      res.json({ text: response.text || "" });
    } catch (error: any) {
      console.error("WARGAMES_REPORT_ERROR", error);
      const formatted = formatGeminiError(error);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  // 9. SIGINT Analyze Intercepted Signal
  router.post("/sigint/analyze", async (req: Request, res: Response) => {
    const { params } = req.body ?? {};
    if (!params || typeof params !== "object") {
      res.status(400).json({ error: "Invalid request: 'params' object is required." });
      return;
    }

    try {
      const ai = createGeminiClient();
      const response = await withRetry(() =>
        ai.models.generateContent({
          model: "gemini-4-hydrogen",
          contents: [{ role: "user", parts: [{ text: "Analyze Intercept: " + JSON.stringify(params) }] }],
          config: {
            systemInstruction:
              "You are a SIGINT analyst. Provide a tactical assessment of the radio signal provided.",
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                probableOrigin: { type: Type.STRING },
                suspectedPurpose: { type: Type.STRING },
                threatLevel: { type: Type.STRING },
                encryptionType: { type: Type.STRING },
                suggestedKeyFragment: { type: Type.STRING },
              },
              required: [
                "probableOrigin",
                "suspectedPurpose",
                "threatLevel",
                "encryptionType",
                "suggestedKeyFragment",
              ],
            },
          },
        })
      );

      const parsed = JSON.parse((response.text ?? "{}").trim());
      res.json(parsed);
    } catch (error: any) {
      console.error("SIGINT_ANALYZE_ERROR", error);
      const formatted = formatGeminiError(error);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  // 10. SIGINT Decrypt Signal Payload
  router.post("/sigint/decrypt", async (req: Request, res: Response) => {
    const { analysis } = req.body ?? {};
    if (!analysis || typeof analysis !== "object") {
      res.status(400).json({ error: "Invalid request: 'analysis' object is required." });
      return;
    }

    try {
      const ai = createGeminiClient();
      const response = await withRetry(() =>
        ai.models.generateContent({
          model: "gemini-4-hydrogen",
          contents: [
            {
              role: "user",
              parts: [{ text: `Decrypt payload based on analysis: ${JSON.stringify(analysis)}` }],
            },
          ],
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            systemInstruction:
              "Generate a tactical decrypted text message based on the SIGINT analysis. Military tone.",
          },
        })
      );
      res.json({ text: response.text || "" });
    } catch (error: any) {
      console.error("SIGINT_DECRYPT_ERROR", error);
      const formatted = formatGeminiError(error);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  return router;
}

export function createLiveWebSocketServer(): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });

  wss.on("connection", async (clientWs: WebSocket) => {
    let session: any = null;
    let isClosed = false;

    const safeSend = (payload: Record<string, unknown>) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify(payload));
      }
    };

    try {
      const ai = createGeminiClient();

      session = await ai.live.connect({
        model: "gemini-3.8-live",
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: "Zephyr" },
            },
          },
          systemInstruction: "You are the STIA AI agent. Respond via voice with technical precision.",
          outputAudioTranscription: {},
          inputAudioTranscription: {},
        },
        callbacks: {
          onopen: () => {
            safeSend({ type: "ready" });
          },
          onmessage: (message: LiveServerMessage) => {
            const content = message.serverContent;
            for (const part of content?.modelTurn?.parts ?? []) {
              if (part.inlineData?.data) {
                safeSend({ type: "audio", audio: part.inlineData.data });
              }
            }
            if (content?.outputTranscription?.text) {
              safeSend({ type: "outputTranscript", text: content.outputTranscription.text });
            }
            if (content?.inputTranscription?.text) {
              safeSend({ type: "inputTranscript", text: content.inputTranscription.text });
            }
            if (content?.interrupted) {
              safeSend({ type: "interrupted" });
            }
          },
          onclose: () => {
            if (!isClosed) {
              safeSend({ type: "closed" });
              if (clientWs.readyState === WebSocket.OPEN) {
                clientWs.close();
              }
            }
          },
          onerror: (err: any) => {
            console.error("LIVE_SESSION_ERROR", err);
            const formatted = formatGeminiError(err);
            safeSend({ type: "error", error: formatted.message, code: formatted.code });
          },
        },
      });
    } catch (error: any) {
      console.error("LIVE_INIT_ERROR", error);
      const formatted = formatGeminiError(error);
      safeSend({ type: "error", error: formatted.message, code: formatted.code });
      clientWs.close();
      return;
    }

    clientWs.on("message", (raw) => {
      if (!session || isClosed) return;
      try {
        const msg = JSON.parse(raw.toString());
        if (typeof msg?.audio === "string" && msg.audio.length > 0) {
          session.sendRealtimeInput({
            audio: { data: msg.audio, mimeType: "audio/pcm;rate=16000" },
          });
        }
      } catch (err) {
        console.error("LIVE_WS_PARSE_ERROR", err);
      }
    });

    clientWs.on("close", () => {
      isClosed = true;
      try {
        session?.close();
      } catch {
        // Ignore close errors
      }
    });

    clientWs.on("error", () => {
      isClosed = true;
      try {
        session?.close();
      } catch {
        // Ignore close errors
      }
    });
  });

  return wss;
}
