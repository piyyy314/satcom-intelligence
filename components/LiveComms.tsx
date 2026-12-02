import * as React from 'react';
import { useState, useEffect, useRef, useCallback } from 'react';

export const LiveComms: React.FC<{ isStealthMode: boolean }> = ({ isStealthMode }) => {
  const [isActive, setIsActive] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [transcriptions, setTranscriptions] = useState<{ role: string; text: string }[]>([]);

  const outputAudioCtxRef = useRef<AudioContext | null>(null);
  const inputAudioCtxRef = useRef<AudioContext | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const scriptProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const isReadyRef = useRef(false);
  const nextStartTimeRef = useRef(0);
  const sourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());

  const decodeAudioData = async (data: Uint8Array, ctx: AudioContext, sampleRate: number, numChannels: number) => {
    const dataInt16 = new Int16Array(data.buffer, data.byteOffset, Math.floor(data.byteLength / 2));
    const frameCount = dataInt16.length / numChannels;
    const buffer = ctx.createBuffer(numChannels, frameCount, sampleRate);
    for (let channel = 0; channel < numChannels; channel++) {
      const channelData = buffer.getChannelData(channel);
      for (let i = 0; i < frameCount; i++) {
        channelData[i] = dataInt16[i * numChannels + channel] / 32768.0;
      }
    }
    return buffer;
  };

  const decodeBase64 = (base64: string) => {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  };

  const encodePcmToBase64 = (float32: Float32Array) => {
    const int16 = new Int16Array(float32.length);
    for (let i = 0; i < float32.length; i++) {
      const clamped = Math.max(-1, Math.min(1, float32[i]));
      int16[i] = clamped < 0 ? clamped * 32768 : clamped * 32767;
    }
    const bytes = new Uint8Array(int16.buffer);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  };

  const clearPlaybackQueue = () => {
    sourcesRef.current.forEach((source) => {
      try {
        source.stop();
        source.disconnect();
      } catch {
        // Ignore already stopped sources
      }
    });
    sourcesRef.current.clear();
    nextStartTimeRef.current = 0;
  };

  const cleanupResources = useCallback(() => {
    isReadyRef.current = false;
    clearPlaybackQueue();

    if (scriptProcessorRef.current) {
      try {
        scriptProcessorRef.current.disconnect();
      } catch {
        // Ignore
      }
      scriptProcessorRef.current.onaudioprocess = null;
      scriptProcessorRef.current = null;
    }

    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((track) => track.stop());
      mediaStreamRef.current = null;
    }

    if (inputAudioCtxRef.current) {
      inputAudioCtxRef.current.close().catch(() => {});
      inputAudioCtxRef.current = null;
    }

    if (outputAudioCtxRef.current) {
      outputAudioCtxRef.current.close().catch(() => {});
      outputAudioCtxRef.current = null;
    }

    if (wsRef.current) {
      try {
        if (wsRef.current.readyState === WebSocket.OPEN || wsRef.current.readyState === WebSocket.CONNECTING) {
          wsRef.current.close();
        }
      } catch {
        // Ignore
      }
      wsRef.current = null;
    }

    setIsActive(false);
  }, []);

  useEffect(() => {
    return () => {
      cleanupResources();
    };
  }, [cleanupResources]);

  const startSession = async () => {
    setError(null);
    cleanupResources();

    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('MICROPHONE_HARDWARE_NOT_FOUND');
      }

      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;

      const outputCtx = new AudioContext({ sampleRate: 24000 });
      if (outputCtx.state === 'suspended') await outputCtx.resume();
      outputAudioCtxRef.current = outputCtx;

      const inputCtx = new AudioContext({ sampleRate: 16000 });
      if (inputCtx.state === 'suspended') await inputCtx.resume();
      inputAudioCtxRef.current = inputCtx;

      const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${wsProtocol}//${window.location.host}/api/live`);
      wsRef.current = ws;

      const source = inputCtx.createMediaStreamSource(stream);
      const scriptProcessor = inputCtx.createScriptProcessor(4096, 1, 1);
      scriptProcessorRef.current = scriptProcessor;

      scriptProcessor.onaudioprocess = (e) => {
        if (!isReadyRef.current || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
        const input = e.inputBuffer.getChannelData(0);
        const base64 = encodePcmToBase64(input);
        wsRef.current.send(JSON.stringify({ audio: base64 }));
      };

      source.connect(scriptProcessor);
      scriptProcessor.connect(inputCtx.destination);

      ws.onmessage = async (event) => {
        try {
          const msg = JSON.parse(event.data);

          if (msg.type === 'ready') {
            isReadyRef.current = true;
            setIsActive(true);
            return;
          }

          if (msg.type === 'audio' && msg.audio && outputAudioCtxRef.current) {
            const bytes = decodeBase64(msg.audio);
            const buffer = await decodeAudioData(bytes, outputAudioCtxRef.current, 24000, 1);
            const playbackSource = outputAudioCtxRef.current.createBufferSource();
            playbackSource.buffer = buffer;
            playbackSource.connect(outputAudioCtxRef.current.destination);
            nextStartTimeRef.current = Math.max(nextStartTimeRef.current, outputAudioCtxRef.current.currentTime);
            playbackSource.start(nextStartTimeRef.current);
            nextStartTimeRef.current += buffer.duration;
            sourcesRef.current.add(playbackSource);
            playbackSource.onended = () => {
              sourcesRef.current.delete(playbackSource);
            };
          } else if (msg.type === 'interrupted') {
            clearPlaybackQueue();
          } else if (msg.type === 'outputTranscript' && msg.text) {
            setTranscriptions((prev) => [...prev, { role: 'STIA', text: msg.text }]);
          } else if (msg.type === 'inputTranscript' && msg.text) {
            setTranscriptions((prev) => [...prev, { role: 'USER', text: msg.text }]);
          } else if (msg.type === 'error') {
            setError(msg.error || 'UPLINK_FAILURE: Live session error.');
            cleanupResources();
          } else if (msg.type === 'closed') {
            cleanupResources();
          }
        } catch (err) {
          console.error('LIVE_MSG_ERROR', err);
        }
      };

      ws.onerror = () => {
        setError('UPLINK_FAILURE: Could not establish live connection.');
        cleanupResources();
      };

      ws.onclose = () => {
        cleanupResources();
      };
    } catch (err: any) {
      console.error('LIVE_INIT_ERROR', err);
      cleanupResources();
      if (err.name === 'NotAllowedError' || err.message?.includes('Permission denied')) {
        setError('PERMISSION_DENIED: Microphone access is required for voice uplink.');
      } else if (err.message === 'MICROPHONE_HARDWARE_NOT_FOUND') {
        setError('HARDWARE_ERROR: No microphone detected on this terminal.');
      } else {
        setError('UPLINK_FAILURE: Could not establish live connection.');
      }
    }
  };

  const stopSession = () => {
    cleanupResources();
  };

  const handleDownloadTranscript = () => {
    if (transcriptions.length === 0) return;
    const data =
      `--- STIA COMMS VOICE TRANSCRIPT MAP ---\n` +
      `TIMESTAMP: ${new Date().toLocaleString()}\n` +
      `STATUS: OFFLINE / COMPLETED\n` +
      `---------------------------------------\n\n` +
      transcriptions.map((t) => `[${t.role}]: ${t.text}`).join('\n') +
      `\n\n[EOF: TRANSCRIPTION]`;

    const blob = new Blob([data], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `VOICE_COMMS_TRANSCRIPT_${new Date().getTime()}.txt`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="glass p-8 rounded-[2.5rem] border-slate-800 bg-slate-950/40 flex flex-col items-center justify-center min-h-[500px] text-center">
      <div
        className={`w-24 h-24 rounded-full flex items-center justify-center mb-8 border-2 transition-all duration-500 ${
          isActive ? 'bg-cyan-500/20 border-cyan-400 shadow-[0_0_40px_rgba(34,211,238,0.4)] scale-110' : 'bg-slate-900 border-slate-800'
        }`}
      >
        <div className={`flex space-x-1 ${isActive ? '' : 'opacity-20'}`}>
          {[1, 2, 3, 4, 5].map((i) => (
            <div
              key={i}
              className={`w-1 bg-cyan-400 rounded-full animate-pulse`}
              style={{ height: `${12 + (i * 5) % 20}px`, animationDelay: `${i * 0.1}s` }}
            ></div>
          ))}
        </div>
      </div>

      <h3 className="text-2xl font-black text-white uppercase tracking-[0.2em] mb-4">Tactical_Live_Comms</h3>
      <p className="text-slate-500 text-xs font-bold mb-10 uppercase tracking-widest max-w-md">
        Low-latency voice synchronization with STIA Core. Mission protocols are synchronized in real-time.
      </p>

      {error && (
        <div className="mb-8 p-4 bg-red-900/20 border border-red-500/40 rounded-xl">
          <p className="text-[10px] font-black text-red-400 uppercase tracking-widest">{error}</p>
        </div>
      )}

      <button
        onClick={isActive ? stopSession : startSession}
        className={`px-12 py-4 rounded-2xl text-[10px] font-black uppercase tracking-[0.3em] transition-all ${
          isActive
            ? 'bg-red-600 text-white hover:bg-red-500 shadow-lg shadow-red-600/20'
            : 'bg-cyan-600 text-slate-950 hover:bg-cyan-500 shadow-lg shadow-cyan-600/20'
        }`}
      >
        {isActive ? 'Disconnect_Uplink' : 'Establish_Voice_Uplink'}
      </button>

      {transcriptions.length > 0 && (
        <div className="mt-12 w-full max-w-lg bg-slate-950/80 rounded-2xl p-6 border border-slate-800 text-left">
          <div className="flex items-center justify-between mb-3 border-b border-slate-800 pb-2">
            <span className="text-[10px] font-black uppercase text-slate-500 tracking-wider">
              Voice Encryption Transcripts
            </span>
            <button
              onClick={handleDownloadTranscript}
              className="bg-slate-800 hover:bg-slate-750 text-cyan-400 border border-slate-700 hover:border-cyan-500/50 rounded px-2.5 py-1 text-[8px] font-black uppercase tracking-widest transition-all shadow-md animate-in fade-in"
            >
              DOWNLOAD_TRANSCRIPT
            </button>
          </div>
          <div className="h-40 overflow-y-auto scrollbar-hide space-y-3">
            {transcriptions.slice(-10).map((t, i) => (
              <div key={i} className="text-[10px] mono">
                <span className={`font-black ${t.role === 'USER' ? 'text-slate-500' : 'text-cyan-500'}`}>
                  {t.role}:
                </span>
                <span className="text-slate-300 ml-2">{t.text}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
