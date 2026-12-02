import http from "http";
import path from "path";
import { fileURLToPath } from "url";
import express from "express";
import { createGeminiRouter, createLiveWebSocketServer } from "./server/geminiRoutes.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  app.use(express.json({ limit: "25mb" }));

  // Mount server-side Gemini API endpoints
  app.use("/api/gemini", createGeminiRouter());

  const server = http.createServer(app);
  const liveWss = createLiveWebSocketServer();

  // Route WebSocket upgrades for /api/live to the Gemini Live API bridge
  server.on("upgrade", (request, socket, head) => {
    try {
      const requestUrl = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
      if (requestUrl.pathname === "/api/live") {
        liveWss.handleUpgrade(request, socket, head, (ws) => {
          liveWss.emit("connection", ws, request);
        });
      }
    } catch {
      socket.destroy();
    }
  });

  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, "dist");
    app.use(express.static(distDir));
    app.get("/{*path}", (req, res, next) => {
      if (req.path.startsWith("/api/")) {
        next();
        return;
      }
      res.sendFile(path.join(distDir, "index.html"));
    });
  }

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`SatExpert TSI server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error("SERVER_STARTUP_FAILURE", err);
  process.exit(1);
});
