import { createHash } from "node:crypto";
import http from "node:http";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

// Tiny valid 1x1 PNG pixel (68 bytes) for realistic output & binary preview testing
export const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

export async function startMockComfyServer(options = {}) {
  const modeConfig = {
    stepCount: options.stepCount ?? 4,
    stepDelayMs: options.stepDelayMs ?? 25,
    holdRunningPromptId: null, // tests can tell mock to keep a prompt running indefinitely until interrupted
    failNext: false,
    failPromptIds: new Set(),
    autoComplete: options.autoComplete ?? true,
  };

  const socketsByClientId = new Map();
  const allSockets = new Set();
  const clientIdByPromptId = new Map();
  const running = [];
  const pending = [];
  const history = {};
  const uploads = [];
  const progressAfterHistory = new Map();
  let gateNextProgress = false;
  let promptCounter = 1;
  let freeMemoryCalls = 0;

  const objectInfo = {
    CheckpointLoaderSimple: {
      category: "loaders",
      display_name: "Load Checkpoint",
      input: {
        required: {
          ckpt_name: [["sdxl_base_v1.safetensors", "flux1-dev.safetensors"]],
        },
      },
    },
    CLIPTextEncode: {
      category: "conditioning",
      display_name: "CLIP Text Encode",
      input: { required: { text: ["STRING", { multiline: true }], clip: ["CLIP"] } },
    },
    EmptyLatentImage: {
      category: "latent",
      display_name: "Empty Latent Image",
      input: {
        required: {
          width: ["INT", { default: 512, min: 64, max: 4096, step: 8 }],
          height: ["INT", { default: 512, min: 64, max: 4096, step: 8 }],
          batch_size: ["INT", { default: 1, min: 1, max: 16 }],
        },
      },
    },
    KSampler: {
      category: "sampling",
      display_name: "KSampler",
      input: {
        required: {
          model: ["MODEL"],
          seed: ["INT", { default: 0, control_after_generate: true }],
          steps: ["INT", { default: 20, min: 1, max: 200 }],
          cfg: ["FLOAT", { default: 7.5, min: 0, max: 30 }],
          sampler_name: [["euler", "dpmpp_2m"]],
          scheduler: [["normal", "karras"]],
          positive: ["CONDITIONING"],
          negative: ["CONDITIONING"],
          latent_image: ["LATENT"],
          denoise: ["FLOAT", { default: 1.0, min: 0, max: 1 }],
        },
      },
    },
    VAEDecode: {
      category: "latent",
      display_name: "VAE Decode",
      input: { required: { samples: ["LATENT"], vae: ["VAE"] } },
    },
    SaveImage: {
      category: "image",
      display_name: "Save Image",
      output_node: true,
      input: { required: { images: ["IMAGE"], filename_prefix: ["STRING", { default: "ComfyUI" }] } },
    },
    LoadImage: {
      category: "image",
      display_name: "Load Image",
      input: { required: { image: [["example.png"]] } },
    },
  };

  // Comfy's actual /object_info includes typed output arrays, including [] for save nodes.
  const ports={CheckpointLoaderSimple:["MODEL","CLIP","VAE"],CLIPTextEncode:["CONDITIONING"],EmptyLatentImage:["LATENT"],KSampler:["LATENT"],VAEDecode:["IMAGE"],SaveImage:[],LoadImage:["IMAGE","MASK"]};
  for (const [name, info] of Object.entries(objectInfo)) { info.output=ports[name]; info.python_module="nodes"; }
  const models = {
    checkpoints: ["sdxl_base_v1.safetensors", "flux1-dev.safetensors"],
    loras: ["detail_slider_v1.safetensors"],
    vae: ["ae.safetensors"],
    diffusion_models: ["flux1-dev.safetensors"],
    text_encoders: ["t5xxl_fp8.safetensors"],
  };

  const sendWsText = (clientId, payload) => {
    const sock = socketsByClientId.get(clientId);
    if (!sock || sock.destroyed) return;
    sock.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(payload), "utf8")));
  };

  const sendWsBinary = (clientId, buf) => {
    const sock = socketsByClientId.get(clientId);
    if (!sock || sock.destroyed) return;
    sock.write(encodeWsFrame(0x2, buf));
  };

  const broadcastStatus = () => {
    const payload = {
      type: "status",
      data: {
        status: {
          exec_info: {
            queue_remaining: running.length + pending.length,
          },
        },
      },
    };
    for (const cid of socketsByClientId.keys()) {
      sendWsText(cid, payload);
    }
  };

  const runPromptSimulation = async (item, alreadyRunning = false) => {
    const { promptId, clientId, number, prompt } = item;
    if (!alreadyRunning) {
      running.push([number, promptId, prompt]);
    }
    broadcastStatus();

    const firstNodeId = Object.keys(prompt)[0] || "1";
    const samplerEntry = Object.entries(prompt).find(([, n]) => n?.class_type === "KSampler");
    const samplerNodeId = samplerEntry ? samplerEntry[0] : firstNodeId;

    sendWsText(clientId, { type: "execution_start", data: { prompt_id: promptId, timestamp: Date.now() } });
    sendWsText(clientId, { type: "execution_cached", data: { prompt_id: promptId, nodes: [] } });
    sendWsText(clientId, { type: "executing", data: { prompt_id: promptId, node: firstNodeId } });

    const gate = progressAfterHistory.get(promptId);
    if (gate) await gate.promise;
    await new Promise((r) => setTimeout(r, modeConfig.stepDelayMs));

    if (modeConfig.holdRunningPromptId === promptId) {
      // Wait cleanly until canceled/interrupted or completed externally
      return;
    }

    if (modeConfig.failPromptIds.has(promptId)) {
      const idx = running.findIndex((r) => r[1] === promptId);
      if (idx >= 0) running.splice(idx, 1);
      history[promptId] = {
        prompt: [number, promptId, prompt],
        outputs: {},
        status: {
          status_str: "error",
          completed: false,
          messages: [
            [
              "execution_error",
              {
                prompt_id: promptId,
                node_id: samplerNodeId,
                node_type: "KSampler",
                exception_message: "Simulated CUDA OOM error",
                exception_type: "RuntimeError",
              },
            ],
          ],
        },
      };
      sendWsText(clientId, {
        type: "execution_error",
        data: {
          prompt_id: promptId,
          node_id: samplerNodeId,
          node_type: "KSampler",
          exception_message: "Simulated CUDA OOM error",
          exception_type: "RuntimeError",
        },
      });
      broadcastStatus();
      pumpQueue();
      return;
    }

    sendWsText(clientId, { type: "executing", data: { prompt_id: promptId, node: samplerNodeId } });
    for (let s = 1; s <= modeConfig.stepCount; s += 1) {
      await new Promise((r) => setTimeout(r, modeConfig.stepDelayMs));
      sendWsText(clientId, {
        type: "progress",
        data: { prompt_id: promptId, node: samplerNodeId, value: s, max: modeConfig.stepCount },
      });

      // Emit binary frame type 4 (PREVIEW_IMAGE_WITH_METADATA) at step 1 and binary type 1 at step 2
      if (s === 1) {
        const metaBuf = Buffer.from(
          JSON.stringify({ prompt_id: promptId, node_id: samplerNodeId, image_type: "png" }),
          "utf8",
        );
        const hdr = Buffer.alloc(8);
        hdr.writeUInt32BE(4, 0);
        hdr.writeUInt32BE(metaBuf.length, 4);
        sendWsBinary(clientId, Buffer.concat([hdr, metaBuf, TINY_PNG]));
      } else if (s === 2) {
        const hdr = Buffer.alloc(8);
        hdr.writeUInt32BE(1, 0);
        hdr.writeUInt32BE(2, 4); // PNG
        sendWsBinary(clientId, Buffer.concat([hdr, TINY_PNG]));
      }
    }

    const outFilename = `mock_${promptId.slice(0, 8)}.png`;
    const saveNodeId = Object.keys(prompt).find((id) => /Save/i.test(String(prompt[id]?.class_type))) || firstNodeId;

    const idx = running.findIndex((r) => r[1] === promptId);
    if (idx >= 0) running.splice(idx, 1);

    history[promptId] = {
      prompt: [number, promptId, prompt],
      outputs: {
        [saveNodeId]: {
          images: [{ filename: outFilename, subfolder: "", type: "output" }],
        },
      },
      status: { status_str: "success", completed: true },
    };

    sendWsText(clientId, {
      type: "executed",
      data: {
        prompt_id: promptId,
        node: saveNodeId,
        output: { images: [{ filename: outFilename, subfolder: "", type: "output" }] },
      },
    });
    sendWsText(clientId, { type: "executing", data: { prompt_id: promptId, node: null } });
    sendWsText(clientId, { type: "execution_success", data: { prompt_id: promptId, timestamp: Date.now() } });
    broadcastStatus();
    pumpQueue();
  };

  const pumpQueue = () => {
    if (running.length > 0 || pending.length === 0 || !modeConfig.autoComplete) return;
    const next = pending.shift();
    if (!next) return;
    const [number, promptId, prompt] = next;
    const clientId = clientIdByPromptId.get(promptId) || "default";
    running.push([number, promptId, prompt]);
    setImmediate(() => {
      void runPromptSimulation({ promptId, clientId, number, prompt }, true);
    });
  };

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = parsedUrl.pathname;

    const readBody = async () => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      return Buffer.concat(chunks);
    };

    if (req.method === "GET" && pathname === "/system_stats") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          system: { os: "nt", comfyui_version: "0.3.26-mock", pytorch_version: "2.6.0+cu124" },
          devices: [{ name: "cuda:0 NVIDIA GeForce RTX 4090", type: "cuda", vram_total: 25757220864, vram_free: 21474836480 }],
        }),
      );
      return;
    }

    if (req.method === "GET" && pathname === "/features") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ supports_preview_metadata: true }));
      return;
    }

    if (req.method === "GET" && pathname === "/object_info") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(objectInfo));
      return;
    }

    if (req.method === "GET" && pathname.startsWith("/object_info/")) {
      const cls = decodeURIComponent(pathname.slice("/object_info/".length));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(objectInfo[cls] ? { [cls]: objectInfo[cls] } : {}));
      return;
    }

    if (req.method === "GET" && pathname === "/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(Object.keys(models)));
      return;
    }

    if (req.method === "GET" && pathname.startsWith("/models/")) {
      const folder = decodeURIComponent(pathname.slice("/models/".length));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(models[folder] || []));
      return;
    }

    if (req.method === "GET" && pathname === "/queue") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ queue_running: running, queue_pending: pending }));
      return;
    }

    if (req.method === "POST" && pathname === "/queue") {
      const body = JSON.parse((await readBody()).toString("utf8"));
      if (body.clear === true) {
        pending.length = 0;
        broadcastStatus();
      }
      if (Array.isArray(body.delete)) {
        for (const pid of body.delete) {
          const idx = pending.findIndex((p) => p[1] === pid);
          if (idx >= 0) pending.splice(idx, 1);
        }
        broadcastStatus();
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
      return;
    }

    const perJobCancel = /^\/api\/jobs\/([^/]+)\/cancel$/.exec(pathname);
    if (req.method === "POST" && (pathname === "/interrupt" || perJobCancel)) {
      const raw = (await readBody()).toString("utf8");
      const body = raw ? JSON.parse(raw) : {};
      const pid = perJobCancel ? decodeURIComponent(perJobCancel[1]) : (body.prompt_id || running[0]?.[1]);
      if (pid) {
        const idx = running.findIndex((r) => r[1] === pid);
        if (idx >= 0) {
          const item = running.splice(idx, 1)[0];
          for (const cid of socketsByClientId.keys()) {
            sendWsText(cid, {
              type: "execution_interrupted",
              data: { prompt_id: item[1], node_id: "3", node_type: "KSampler" },
            });
          }
        }
        broadcastStatus();
        pumpQueue();
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
      return;
    }

    if (req.method === "POST" && pathname === "/free") {
      await readBody();
      freeMemoryCalls += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
      return;
    }

    if (req.method === "POST" && pathname === "/prompt") {
      const body = JSON.parse((await readBody()).toString("utf8"));
      const promptId = body.prompt_id || `prompt-${promptCounter}`;
      const clientId = body.client_id || "default";
      const number = promptCounter++;
      const item = { promptId, clientId, number, prompt: body.prompt || {} };
      clientIdByPromptId.set(promptId, clientId);
      if (gateNextProgress) {
        progressAfterHistory.set(promptId, Promise.withResolvers());
        gateNextProgress = false;
      }

      if (modeConfig.holdRunningPromptId === "__NEXT__") {
        modeConfig.holdRunningPromptId = promptId;
      }
      if (modeConfig.failNext) {
        modeConfig.failNext = false;
        modeConfig.failPromptIds.add(promptId);
      }

      if (running.length > 0 || !modeConfig.autoComplete) {
        const entry = [number, promptId, item.prompt];
        if (body.front === true) {
          pending.unshift(entry);
        } else {
          pending.push(entry);
        }
        broadcastStatus();
      } else {
        running.push([number, promptId, item.prompt]);
        setImmediate(() => {
          void runPromptSimulation(item, true);
        });
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ prompt_id: promptId, number, node_errors: {} }));
      return;
    }

    if (req.method === "GET" && pathname === "/history") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(history));
      return;
    }

    if (req.method === "POST" && pathname === "/history") {
      const body = JSON.parse((await readBody()).toString("utf8") || "{}");
      if (body.clear === true) {
        for (const k of Object.keys(history)) delete history[k];
      }
      if (Array.isArray(body.delete)) {
        for (const pid of body.delete) delete history[String(pid)];
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
      return;
    }

    if (req.method === "GET" && pathname.startsWith("/history/")) {
      const pid = decodeURIComponent(pathname.slice("/history/".length));
      progressAfterHistory.get(pid)?.resolve();
      progressAfterHistory.delete(pid);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(history[pid] ? { [pid]: history[pid] } : {}));
      return;
    }

    if (req.method === "GET" && (pathname === "/internal/logs/raw" || pathname === "/api/internal/logs/raw")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ entries: [{ t: new Date().toISOString(), m: "ComfyUI mock ready\n" }], size: { cols: 120, rows: 40 } }));
      return;
    }

    if (req.method === "GET" && (pathname === "/embeddings" || pathname === "/api/embeddings")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(["easynegative.safetensors"]));
      return;
    }

    if (req.method === "GET" && (pathname === "/extensions" || pathname === "/api/extensions")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(["core/index.js"]));
      return;
    }

    if (req.method === "GET" && pathname === "/view") {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(TINY_PNG);
      return;
    }

    if (req.method === "POST" && pathname === "/upload/image") {
      const raw = await readBody();
      uploads.push({ size: raw.length });
      const match = /filename="([^"]+)"/.exec(raw.toString("latin1"));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ name: match?.[1] || "uploaded.png", subfolder: "", type: "input" }));
      return;
    }

    if (req.method === "GET" && pathname === "/api/v2/userdata") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([{ path: "demo.json" }]));
      return;
    }

    if (req.method === "GET" && pathname.startsWith("/api/userdata/")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "sdxl_base_v1.safetensors" } },
          "2": { class_type: "CLIPTextEncode", inputs: { text: "from comfy desktop", clip: ["1", 1] } },
          "3": {
            class_type: "KSampler",
            inputs: { seed: 99, steps: 20, cfg: 7, sampler_name: "euler", scheduler: "normal", model: ["1", 0], positive: ["2", 0], negative: ["2", 0], latent_image: ["4", 0], denoise: 1 },
          },
          "4": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 1 } },
          "6": { class_type:"VAEDecode",inputs:{samples:["3",0],vae:["1",2]} },
          "5": { class_type: "SaveImage", inputs: { images: ["6", 0], filename_prefix: "userdata_demo" } },
        }),
      );
      return;
    }

    if (req.method === "POST" && pathname.startsWith("/api/userdata/")) {
      await readBody();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(decodeURIComponent(pathname.slice("/api/userdata/".length))));
      return;
    }

    res.writeHead(404);
    res.end("Not Found");
  });

  server.on("connection", (socket) => {
    allSockets.add(socket);
    socket.once("close", () => allSockets.delete(socket));
  });

  server.on("upgrade", (req, socket) => {
    allSockets.add(socket);
    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.destroy();
      return;
    }
    const parsedUrl = new URL(req.url || "/ws", "http://127.0.0.1");
    const clientId = parsedUrl.searchParams.get("clientId") || "default";
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const prev = socketsByClientId.get(clientId);
    if (prev && prev !== socket && !prev.destroyed) {
      prev.destroy();
    }
    socketsByClientId.set(clientId, socket);
    let rxBuf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      rxBuf = Buffer.concat([rxBuf, chunk]);
      while (rxBuf.length >= 2) {
        const opcode = rxBuf[0] & 0x0f;
        const masked = (rxBuf[1] & 0x80) !== 0;
        let payloadLen = rxBuf[1] & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (rxBuf.length < 4) return;
          payloadLen = rxBuf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (rxBuf.length < 10) return;
          payloadLen = Number(rxBuf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (rxBuf.length < offset + maskLen + payloadLen) return;
        const maskKey = masked ? rxBuf.subarray(offset, offset + 4) : null;
        const payload = Buffer.from(rxBuf.subarray(offset + maskLen, offset + maskLen + payloadLen));
        if (maskKey) {
          for (let i = 0; i < payload.length; i += 1) payload[i] ^= maskKey[i & 3];
        }
        rxBuf = rxBuf.subarray(offset + maskLen + payloadLen);
        if (opcode === 0x9 && !socket.destroyed) {
          socket.write(encodeWsFrame(0xA, payload));
        } else if (opcode === 0x8 && !socket.destroyed) {
          socket.end();
        }
      }
    });
    socket.on("close", () => {
      allSockets.delete(socket);
      if (socketsByClientId.get(clientId) === socket) {
        socketsByClientId.delete(clientId);
      }
    });
    socket.on("error", () => {});
    broadcastStatus();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    history,
    running,
    pending,
    uploads,
    objectInfo,
    getFreeMemoryCalls: () => freeMemoryCalls,
    gateNextProgressOnExactHistory: () => { gateNextProgress = true; },
    setAutoComplete: (v) => {
      modeConfig.autoComplete = v;
    },
    holdNextPrompt: () => {
      modeConfig.holdRunningPromptId = "__NEXT__";
    },
    failNextPrompt: () => {
      modeConfig.failNext = true;
    },
    markPromptFail: (pid) => {
      modeConfig.failPromptIds.add(pid);
    },
    dropAllSockets: () => {
      for (const s of socketsByClientId.values()) {
        s.destroy();
      }
      socketsByClientId.clear();
    },
    completePromptInHistoryOnly: (promptId, filename = "recovered.png") => {
      const idx = running.findIndex((r) => r[1] === promptId);
      if (idx >= 0) running.splice(idx, 1);
      const pIdx = pending.findIndex((p) => p[1] === promptId);
      if (pIdx >= 0) pending.splice(pIdx, 1);
      history[promptId] = {
        prompt: [1, promptId, {}],
        outputs: { "9": { images: [{ filename, subfolder: "", type: "output" }] } },
        status: { status_str: "success", completed: true },
      };
    },
    close: async () => {
      for (const gate of progressAfterHistory.values()) gate.resolve();
      progressAfterHistory.clear();
      for (const s of allSockets) s.destroy();
      allSockets.clear();
      socketsByClientId.clear();
      server.closeAllConnections?.();
      if (!server.listening) return;
      await Promise.race([
        new Promise((resolve) => server.close(resolve)),
        new Promise((resolve) => setTimeout(resolve, 250)),
      ]);
    },
  };
}
