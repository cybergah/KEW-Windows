// Kew for Windows — Electron main process. Cybergah Group · cybergah.com
const { app, BrowserWindow, ipcMain, shell, Notification, protocol } = require("electron");
const path = require("path");
const fs = require("fs");
const { Readable } = require("stream");
const { fileURLToPath } = require("url");
const { spawn } = require("child_process");

// Downloaded media is played through kew-media://, which only serves files
// inside the Kew downloads folder. This replaces webSecurity: false (which
// let the page read any local file through file:// URLs).
const MEDIA_SCHEME = "kew-media";
const MEDIA_HOST = "media";
const MEDIA_EXT = new Set(["mp4", "webm", "mkv", "mov", "m4v", "mp3", "m4a", "opus", "ogg", "wav", "aac", "flac"]);
const MIME = {
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mkv: "video/x-matroska", mov: "video/quicktime",
  mp3: "audio/mpeg", m4a: "audio/mp4", opus: "audio/ogg", ogg: "audio/ogg", wav: "audio/wav", aac: "audio/aac", flac: "audio/flac",
};
protocol.registerSchemesAsPrivileged([
  { scheme: MEDIA_SCHEME, privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true } },
]);

function findRes() {
  const cands = [
    path.join(__dirname, "..", "resources"),            // dev + manual package (resources/app/resources)
    path.join(process.resourcesPath || "", "resources"), // electron-builder extraResources
    process.resourcesPath || "",                          // electron-packager extra-resource
  ];
  for (const d of cands) {
    try { if (d && fs.existsSync(path.join(d, "yt-dlp.exe"))) return d; } catch {}
  }
  return path.join(__dirname, "..", "resources");
}
const RES = findRes();
const YTDLP = path.join(RES, "yt-dlp.exe");
const FFMPEG = path.join(RES, "ffmpeg.exe");
const ICON = path.join(RES, "icon.ico");

const children = new Map();

function downloadsDir() {
  const d = path.join(app.getPath("downloads"), "Kew");
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function createWindow() {
  const win = new BrowserWindow({
    width: 480,
    height: 900,
    minWidth: 380,
    minHeight: 640,
    backgroundColor: "#0d1b13",
    icon: ICON,
    autoHideMenuBar: true,
    title: "Kew",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      autoplayPolicy: "no-user-gesture-required",
    },
  });
  win.removeMenu();
  win.loadFile(path.join(__dirname, "..", "dist", "index.html"));
}

/** file:// URI, kew-media:// URL or plain path → absolute path (unchecked), or null. */
function toPath(raw) {
  if (typeof raw !== "string" || !raw) return null;
  try {
    if (raw.startsWith("file:")) return fileURLToPath(raw);
    if (raw.startsWith(MEDIA_SCHEME + ":")) {
      const u = new URL(raw);
      return u.hostname === MEDIA_HOST ? decodeURIComponent(u.pathname.slice(1)) : null;
    }
  } catch {
    return null;
  }
  return path.isAbsolute(raw) ? raw : null;
}

/** The real path of a file inside the downloads folder, or null. Symlinks and
 *  junctions are resolved first so they can't point outside it. */
function insideDownloads(raw, exts) {
  const fp = toPath(raw);
  if (!fp) return null;
  let real, root;
  try {
    real = fs.realpathSync(fp);
    root = fs.realpathSync(downloadsDir());
    if (!fs.statSync(real).isFile()) return null;
  } catch {
    return null;
  }
  const rel = path.relative(root, real);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  if (exts && !exts.has(path.extname(real).slice(1).toLowerCase())) return null;
  return real;
}

function serveMedia(req) {
  const fp = insideDownloads(req.url, MEDIA_EXT);
  if (!fp) return new Response("not found", { status: 404 });
  const size = fs.statSync(fp).size;
  const headers = { "Content-Type": MIME[path.extname(fp).slice(1).toLowerCase()] || "application/octet-stream", "Accept-Ranges": "bytes" };
  // Range requests make seeking in the player work.
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.get("range") || "").trim());
  let start = 0, end = size - 1, partial = false;
  if (m && (m[1] !== "" || m[2] !== "")) {
    if (m[1] === "") { start = Math.max(0, size - Number(m[2])); }
    else { start = Number(m[1]); if (m[2] !== "") end = Math.min(Number(m[2]), size - 1); }
    if (start >= size || start > end) {
      return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
    }
    partial = true;
  }
  const body = size === 0 ? null : Readable.toWeb(fs.createReadStream(fp, { start, end }));
  return new Response(body, {
    status: partial ? 206 : 200,
    headers: {
      ...headers,
      "Content-Length": String(size === 0 ? 0 : end - start + 1),
      ...(partial ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
    },
  });
}

app.whenReady().then(() => {
  protocol.handle(MEDIA_SCHEME, serveMedia);
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

function runJson(args) {
  return new Promise((resolve, reject) => {
    const p = spawn(YTDLP, args, { windowsHide: true });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => {
      if (code !== 0 && !out) return reject(new Error((err || "yt-dlp error").trim().slice(-300)));
      try { resolve(JSON.parse(out)); } catch (e) { reject(new Error("parse: " + e.message)); }
    });
  });
}

// ---- metadata / preview ----
ipcMain.handle("kew:info", async (_e, url) => {
  const j = await runJson(["--no-warnings", "--no-playlist", "--dump-single-json", url]);
  return {
    title: j.title || j.fulltitle,
    thumbnail: j.thumbnail,
    duration: j.duration,
    uploader: j.uploader,
    extractor: j.extractor,
  };
});

// ---- playlist enumeration ----
ipcMain.handle("kew:playlist", async (_e, url) => {
  const root = await runJson(["--no-warnings", "--flat-playlist", "-J", url]);
  const toEntry = (en) => {
    let eurl = en.webpage_url || en.url || "";
    const id = en.id || "";
    if (!String(eurl).startsWith("http") && id) {
      const k = (en.ie_key || root.extractor_key || "").toLowerCase();
      eurl = k.includes("youtube") ? "https://www.youtube.com/watch?v=" + id : id;
    }
    let thumb = en.thumbnail;
    if (!thumb && Array.isArray(en.thumbnails) && en.thumbnails.length) thumb = en.thumbnails[en.thumbnails.length - 1].url;
    if (!thumb && id && String(id).length === 11) thumb = "https://i.ytimg.com/vi/" + id + "/hqdefault.jpg";
    return { url: eurl, title: en.title || eurl, thumbnail: thumb };
  };
  if (Array.isArray(root.entries)) return { entries: root.entries.filter(Boolean).map(toEntry), title: root.title };
  return { entries: [toEntry(root)] };
});

// ---- download (with live progress) ----
ipcMain.handle("kew:download", (e, opts) => {
  return new Promise((resolve, reject) => {
    const dir = downloadsDir();
    const start = Date.now() - 2000;
    const args = [
      "-o", path.join(dir, "%(title).80B [%(id)s].%(ext)s"),
      "--no-mtime", "--no-playlist", "--continue", "--restrict-filenames", "--newline",
      "--ffmpeg-location", FFMPEG,
    ];
    if (opts.audioOnly) args.push("-x", "--audio-format", "mp3", "--audio-quality", "0");
    else {
      args.push("-f", "bv*+ba/b", "-S",
        opts.quality === "max" ? "res,vcodec:h264,ext:mp4" : "res:" + opts.quality + ",vcodec:h264,ext:mp4",
        "--merge-output-format", "mp4");
    }
    args.push(opts.url);

    const child = spawn(YTDLP, args, { windowsHide: true });
    children.set(opts.taskId, child);
    let err = "";
    child.stdout.on("data", (d) => {
      const s = d.toString();
      const m = s.match(/\[download\]\s+([\d.]+)%/);
      if (m) e.sender.send("kew:progress", { taskId: opts.taskId, progress: parseFloat(m[1]), line: s.trim().slice(0, 200) });
    });
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (er) => { children.delete(opts.taskId); reject(er); });
    child.on("close", (code) => {
      const killed = child.killed;
      children.delete(opts.taskId);
      if (killed) return reject(new Error("cancelled"));
      let files = [];
      try {
        for (const f of fs.readdirSync(dir)) {
          const fp = path.join(dir, f); const st = fs.statSync(fp);
          if (st.isFile() && st.mtimeMs >= start && !/\.(part|ytdl|tmp)$/i.test(f))
            files.push({ name: f, path: fp, uri: "file:///" + fp.replace(/\\/g, "/"), mime: /\.(mp3|m4a|opus|wav|aac)$/i.test(f) ? "audio/*" : "video/*" });
        }
      } catch {}
      if (code !== 0 && files.length === 0)
        return reject(new Error((err.replace(/\s+/g, " ").trim() || "yt-dlp failed").slice(-300)));
      if (files.length > 0 && opts.notify) showDone(opts.title);
      resolve({ files });
    });
  });
});

ipcMain.handle("kew:cancel", (_e, taskId) => {
  const c = children.get(taskId);
  if (c) { try { c.kill(); } catch {} }
  return true;
});

// Only files Kew downloaded can be opened: the page can't make Windows open
// (and so run) an arbitrary path.
ipcMain.handle("kew:openPath", async (_e, p) => {
  const fp = insideDownloads(p, MEDIA_EXT);
  if (!fp) return false;
  await shell.openPath(fp);
  return true;
});

ipcMain.handle("kew:notify", (_e, title) => { showDone(title); return true; });

function showDone(title) {
  try {
    if (Notification.isSupported())
      new Notification({ title: "Kew ✓", body: title || "İndirme tamamlandı", icon: ICON, silent: false }).show();
  } catch {}
}
