#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FPS = 30;
const DURATION_S = 12;
const TOTAL_FRAMES = FPS * DURATION_S;
const WIDTH = 1280;
const HEIGHT = 720;
const MAX_GIF_BYTES = 3.5 * 1024 * 1024;

const here = path.dirname(fileURLToPath(import.meta.url));
const htmlPath = path.join(here, "animation.html");
const outPath = path.resolve(here, "../demo.mp4");
const gifPath = path.resolve(here, "../demo.gif");
const chromeBin = process.env.CHROME || "/usr/bin/google-chrome";

function waitForDebugPort(proc) {
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error("Timed out waiting for Chrome DevTools port")), 15_000);
    proc.stderr.on("data", (chunk) => {
      buf += chunk.toString();
      const match = buf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early with code ${code}: ${buf}`));
    });
  });
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    proc.stderr.on("data", (c) => { stderr += c.toString(); });
    proc.once("error", reject);
    proc.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with ${code}: ${stderr}`));
    });
  });
}

async function encodeGif(inputMp4, outputGif, width, fps, paletteFile) {
  await runFfmpeg([
    "-y",
    "-i", inputMp4,
    "-vf", `fps=${fps},scale=${width}:-1:flags=lanczos,palettegen=stats_mode=diff`,
    paletteFile,
  ]);
  await runFfmpeg([
    "-y",
    "-i", inputMp4,
    "-i", paletteFile,
    "-lavfi", `fps=${fps},scale=${width}:-1:flags=lanczos [x]; [x][1:v] paletteuse=dither=bayer:bayer_scale=3`,
    outputGif,
  ]);
  return fs.statSync(outputGif).size;
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.ws.addEventListener("message", (evt) => {
      const msg = JSON.parse(String(evt.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${JSON.stringify(msg.error.data ?? "")})`));
        else resolve(msg.result);
      }
    });
  }

  async open() {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", reject, { once: true });
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    this.ws.close();
  }
}

async function main() {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "superagent-video-"));
  const paletteFile = path.join(userDataDir, "palette.png");
  const chrome = spawn(chromeBin, [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--hide-scrollbars",
    "--remote-debugging-port=0",
    `--window-size=${WIDTH},${HEIGHT}`,
    `--user-data-dir=${userDataDir}`,
    "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });

  let ffmpeg;
  let cdp;
  try {
    const port = await waitForDebugPort(chrome);
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const page = targets.find((t) => t.type === "page");
    if (!page?.webSocketDebuggerUrl) throw new Error("No page target found");

    cdp = new CdpClient(page.webSocketDebuggerUrl);
    await cdp.open();

    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: WIDTH,
      height: HEIGHT,
      deviceScaleFactor: 1,
      mobile: false,
    });

    await cdp.send("Page.navigate", { url: `file://${htmlPath}` });

    // Wait for page, fonts, and all images to load
    const ready = await cdp.send("Runtime.evaluate", {
      expression: `(async () => {
        if (document.readyState !== "complete") {
          await new Promise(r => window.addEventListener("load", r, { once: true }));
        }
        await document.fonts.ready;
        await Promise.all([...document.querySelectorAll("img")].map(img =>
          img.complete ? (img.naturalWidth > 0 ? Promise.resolve() : Promise.reject(new Error("broken img: " + img.src)))
          : new Promise((res, rej) => { img.onload = res; img.onerror = rej; })
        ));
        return { imgCount: document.querySelectorAll("img").length };
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });

    if (ready.exceptionDetails) {
      throw new Error(`Page init error: ${JSON.stringify(ready.exceptionDetails)}`);
    }
    console.log(`Page ready: fonts loaded, ${ready.result.value.imgCount} images verified.`);

    ffmpeg = spawn("ffmpeg", [
      "-y",
      "-f", "image2pipe",
      "-vcodec", "png",
      "-framerate", String(FPS),
      "-i", "-",
      "-c:v", "libx264",
      "-pix_fmt", "yuv420p",
      "-crf", "18",
      "-preset", "slow",
      "-movflags", "+faststart",
      outPath,
    ], { stdio: ["pipe", "ignore", "pipe"] });

    let ffmpegErr = "";
    ffmpeg.stderr.on("data", (c) => { ffmpegErr += c.toString(); });

    const ffmpegDone = new Promise((resolve, reject) => {
      ffmpeg.once("error", reject);
      ffmpeg.once("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg exited with ${code}: ${ffmpegErr}`));
      });
    });

    for (let frame = 0; frame < TOTAL_FRAMES; frame++) {
      const t = frame / FPS;
      await cdp.send("Runtime.evaluate", {
        expression: `(async () => {
          window.renderAt(${t});
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        })()`,
        awaitPromise: true,
      });
      const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
      const buf = Buffer.from(shot.data, "base64");
      if (!ffmpeg.stdin.write(buf)) {
        await new Promise((r) => ffmpeg.stdin.once("drain", r));
      }
      if ((frame + 1) % 60 === 0 || frame === TOTAL_FRAMES - 1) {
        console.log(`Rendered ${frame + 1}/${TOTAL_FRAMES} frames (${t.toFixed(1)}s)`);
      }
    }

    ffmpeg.stdin.end();
    await ffmpegDone;

    const mp4Stat = fs.statSync(outPath);
    console.log(`Done MP4: ${outPath} (${(mp4Stat.size / 1024).toFixed(1)} KiB)`);

    let gifSize = await encodeGif(outPath, gifPath, 880, 15, paletteFile);
    if (gifSize > MAX_GIF_BYTES) {
      console.log(`GIF ${(gifSize / 1024 / 1024).toFixed(2)} MiB exceeds 3.5 MiB, retrying at 800px / 12fps...`);
      gifSize = await encodeGif(outPath, gifPath, 800, 12, paletteFile);
    }
    console.log(`Done GIF: ${gifPath} (${(gifSize / 1024 / 1024).toFixed(2)} MiB)`);
  } finally {
    if (cdp) cdp.close();
    if (chrome && chrome.exitCode === null) chrome.kill("SIGKILL");
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
