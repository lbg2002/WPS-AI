#!/usr/bin/env node
/**
 * 永久安装时的常驻服务（无外部依赖，纯 stdlib）。
 *
 * 端口 3889：静态文件服务，路由：
 *   /wps/*  → <root>/plugin-wps/*
 *   /et/*   → <root>/plugin-et/*
 *   /wpp/*  → <root>/plugin-wpp/*
 *   /pdf/*  → <root>/plugin-pdf/*
 *
 * 端口 3890：CORS 代理 + /upload-image。直接由本进程 spawn proxy-server.js 子进程。
 *
 * 用法：
 *   node serve-permanent.js              # root = 此脚本所在目录的 ..
 *   node serve-permanent.js --root <dir> # 显式指定根目录（应包含 plugin-wps/-et/-wpp/-pdf）
 *
 * 退出：Ctrl-C 或 SIGTERM。子代理也会随之退出。
 */

const http = require("http");
const fs = require("fs");
const path = require("path");
const url = require("url");
const os = require("os");
const { spawn, execFile } = require("child_process");
const { startProxyHealthMonitor } = require("./proxy-health-monitor.js");

const HOST_PREFIXES = new Set(["wps", "et", "wpp", "pdf"]);
const WINDOW_PIN_FILE = path.join(os.homedir(), ".lingxi-ai", "window-pinned.txt");

function readWindowPinnedPref() {
  try {
    const raw = String(fs.readFileSync(WINDOW_PIN_FILE, "utf8")).trim();
    if (raw === "0" || raw === "false") return false;
    if (raw === "1" || raw === "true") return true;
  } catch (e) {}
  return true;
}

function writeWindowPinnedPref(pinned) {
  try {
    fs.mkdirSync(path.dirname(WINDOW_PIN_FILE), { recursive: true });
    fs.writeFileSync(WINDOW_PIN_FILE, pinned ? "1" : "0", "utf8");
  } catch (e) {}
}

let currentWindowPinned = readWindowPinnedPref();

function getLinuxX11Env() {
  const env = Object.assign({}, process.env);
  if (!env.DISPLAY) env.DISPLAY = ":0";
  if (!env.XAUTHORITY || !fs.existsSync(env.XAUTHORITY)) {
    try {
      const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
      const runDir = `/run/user/${uid}`;
      if (fs.existsSync(runDir)) {
        const files = fs.readdirSync(runDir);
        const mutterAuth = files.find((f) => f.startsWith(".mutter-Xwaylandauth."));
        if (mutterAuth) {
          env.XAUTHORITY = path.join(runDir, mutterAuth);
        } else if (fs.existsSync(path.join(runDir, "gdm", "Xauthority"))) {
          env.XAUTHORITY = path.join(runDir, "gdm", "Xauthority");
        }
      }
    } catch (e) {}
    if ((!env.XAUTHORITY || !fs.existsSync(env.XAUTHORITY)) && fs.existsSync(path.join(os.homedir(), ".Xauthority"))) {
      env.XAUTHORITY = path.join(os.homedir(), ".Xauthority");
    }
  }
  return env;
}

function execFileAsync(cmd, args, opts) {
  return new Promise((resolve) => {
    execFile(cmd, args, Object.assign({ timeout: 2500 }, opts), (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || ""), stderr: String(stderr || ""), err });
    });
  });
}

async function configureLinuxDialogWindow(options = {}) {
  if (process.platform !== "linux") {
    return { ok: false, reason: "non-linux", pinned: currentWindowPinned, matched: 0 };
  }
  if (typeof options.pinned === "boolean") {
    currentWindowPinned = options.pinned;
    writeWindowPinnedPref(currentWindowPinned);
  }
  const pinned = currentWindowPinned;
  const action = String(options.action || "init");
  const env = getLinuxX11Env();

  const rootRes = await execFileAsync("xprop", ["-root", "_NET_CLIENT_LIST"], { env });
  if (!rootRes.ok) {
    return { ok: false, reason: "xprop-root-failed", pinned, matched: 0 };
  }
  const wids = (rootRes.stdout.match(/0x[0-9a-fA-F]+/g) || []).filter((w) => /^0x[0-9a-fA-F]+$/i.test(w) && Number(w) > 0);
  if (!wids.length) {
    return { ok: true, pinned, matched: 0, mainWindow: null };
  }

  const infos = await Promise.all(wids.map(async (wid) => {
    const r = await execFileAsync("xprop", ["-id", wid, "_NET_WM_NAME", "WM_NAME", "WM_CLASS", "WM_CLIENT_LEADER", "_NET_WM_PID"], { env });
    if (!r.ok) return null;
    const out = r.stdout;
    const netNameMatch = /_NET_WM_NAME\([^)]*\)\s*=\s*"([^"]*)"/.exec(out);
    const wmNameMatch = /WM_NAME\([^)]*\)\s*=\s*"([^"]*)"/.exec(out);
    const title = (netNameMatch ? netNameMatch[1] : (wmNameMatch ? wmNameMatch[1] : "")).trim();
    const classMatch = /WM_CLASS\([^)]*\)\s*=\s*"([^"]*)",\s*"([^"]*)"/.exec(out);
    const resName = classMatch ? classMatch[1] : "";
    const resClass = classMatch ? classMatch[2] : "";
    const leaderMatch = /WM_CLIENT_LEADER\([^)]*\):\s*window id #\s*(0x[0-9a-fA-F]+)/.exec(out);
    const clientLeader = leaderMatch ? leaderMatch[1] : "";
    const pidMatch = /_NET_WM_PID\([^)]*\)\s*=\s*(\d+)/.exec(out);
    const pid = pidMatch ? Number(pidMatch[1]) : 0;
    return { wid, title, resName, resClass, clientLeader, pid };
  }));

  const valid = infos.filter(Boolean);
  const dialogWindows = valid.filter((w) => /^(灵犀AI|Lingxi AI)/i.test(w.title));
  const wpsMainCandidates = valid.filter((w) =>
    !dialogWindows.includes(w)
    && (
      /^(wpsoffice|wps|et|wpp|wpspdf)$/i.test(w.resName)
      || /^(wpsoffice|wps|et|wpp|wpspdf)$/i.test(w.resClass)
      || /WPS Office|WPS 文字|WPS 表格|WPS 演示|WPS PDF/i.test(w.title)
    )
  );
  const mainWps = wpsMainCandidates.find((w) => /^wpsoffice$/i.test(w.resClass) || /^wpsoffice$/i.test(w.resName))
    || wpsMainCandidates[0]
    || null;

  if (!dialogWindows.length) {
    return { ok: true, pinned, matched: 0, mainWindow: mainWps ? mainWps.wid : null };
  }

  const targetResName = (mainWps && mainWps.resName) || "wpsoffice";
  const targetResClass = (mainWps && mainWps.resClass) || "wpsoffice";
  const targetLeader = (mainWps && mainWps.clientLeader) || (mainWps && mainWps.wid) || "0x0";
  const targetMainWid = (mainWps && mainWps.wid) || "0x0";
  const targetPid = (mainWps && mainWps.pid) || 0;

  // 使用 libX11 直接写入准确的 XA_WINDOW / XA_WM_HINTS / XA_STRING / XA_CARDINAL 原子类型，
  // 从而让 Mutter 与 GNOME Shell WindowTracker 将弹窗识别为主 WPS 窗口的附属弹窗（不出现第二个 WPS 图标，也不触发 Dock 浮起）。
  const pyScript = [
    "import ctypes, sys",
    "x11 = ctypes.CDLL('libX11.so.6')",
    "x11.XOpenDisplay.restype = ctypes.c_void_p",
    "x11.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]",
    "x11.XInternAtom.restype = ctypes.c_ulong",
    "x11.XChangeProperty.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_int, ctypes.c_int, ctypes.c_void_p, ctypes.c_int]",
    "x11.XDeleteProperty.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong]",
    "x11.XSetTransientForHint.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong]",
    "dpy = x11.XOpenDisplay(None)",
    "if not dpy: sys.exit(1)",
    "XA_CARDINAL, XA_STRING, XA_WINDOW, XA_WM_HINTS, XA_WM_CLASS, XA_WM_TRANSIENT_FOR = 6, 31, 33, 35, 67, 68",
    "a_leader = x11.XInternAtom(dpy, b'WM_CLIENT_LEADER', 0)",
    "a_pid = x11.XInternAtom(dpy, b'_NET_WM_PID', 0)",
    "res_name = sys.argv[1].encode('utf-8')",
    "res_class = sys.argv[2].encode('utf-8')",
    "leader_wid = int(sys.argv[3], 16)",
    "main_wid = int(sys.argv[4], 16)",
    "main_pid = int(sys.argv[5])",
    "pinned = sys.argv[6] == '1'",
    "cls_buf = ctypes.create_string_buffer(res_name + b'\\0' + res_class + b'\\0')",
    "for raw_wid in sys.argv[7:]:",
    "  wid = int(raw_wid, 16)",
    "  x11.XChangeProperty(dpy, wid, XA_WM_CLASS, XA_STRING, 8, 0, cls_buf, len(res_name) + len(res_class) + 2)",
    "  if leader_wid > 0:",
    "    v_leader = ctypes.c_ulong(leader_wid)",
    "    x11.XChangeProperty(dpy, wid, a_leader, XA_WINDOW, 32, 0, ctypes.byref(v_leader), 1)",
    "    hints = (ctypes.c_ulong * 9)(0x43, 1, 1, 0, 0, 0, 0, 0, leader_wid)",
    "    x11.XChangeProperty(dpy, wid, XA_WM_HINTS, XA_WM_HINTS, 32, 0, ctypes.byref(hints), 9)",
    "  if main_pid > 0:",
    "    v_pid = ctypes.c_ulong(main_pid)",
    "    x11.XChangeProperty(dpy, wid, a_pid, XA_CARDINAL, 32, 0, ctypes.byref(v_pid), 1)",
    "  if pinned and main_wid > 0:",
    "    x11.XSetTransientForHint(dpy, wid, main_wid)",
    "  else:",
    "    x11.XDeleteProperty(dpy, wid, XA_WM_TRANSIENT_FOR)",
    "x11.XFlush(dpy)",
    "x11.XCloseDisplay(dpy)"
  ].join("\n");

  const dialogWidList = dialogWindows.map((w) => w.wid);
  await execFileAsync(
    "python3",
    ["-c", pyScript, targetResName, targetResClass, targetLeader, targetMainWid, String(targetPid), pinned ? "1" : "0", ...dialogWidList],
    { env }
  );

  for (const d of dialogWindows) {
    await execFileAsync("wmctrl", ["-i", "-r", d.wid, "-b", "add,skip_taskbar,skip_pager"], { env });
    await execFileAsync("wmctrl", ["-i", "-r", d.wid, "-b", "remove,modal"], { env });
    await execFileAsync("wmctrl", ["-i", "-r", d.wid, "-b", pinned ? "add,above" : "remove,above"], { env });
    if (action === "raise") {
      await execFileAsync("wmctrl", ["-i", "-a", d.wid], { env });
    }
  }

  return {
    ok: true,
    pinned,
    matched: dialogWindows.length,
    dialogWindows: dialogWidList,
    mainWindow: mainWps ? mainWps.wid : null
  };
}

function startLinuxDialogWatcher() {
  if (process.platform !== "linux") return () => {};
  let spy = null;
  let stopped = false;
  let knownWids = new Set();

  const spawnSpy = () => {
    if (stopped) return;
    try {
      const env = getLinuxX11Env();
      spy = spawn("xprop", ["-spy", "-root", "_NET_CLIENT_LIST"], {
        env,
        stdio: ["ignore", "pipe", "ignore"]
      });
      let buf = "";
      spy.stdout.on("data", (chunk) => {
        buf += chunk.toString();
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || "";
        for (const line of lines) {
          const wids = line.match(/0x[0-9a-fA-F]+/g) || [];
          const hasNew = wids.some((w) => !knownWids.has(w));
          knownWids = new Set(wids);
          if (hasNew) {
            configureLinuxDialogWindow({ action: "spy" }).catch(() => {});
            setTimeout(() => configureLinuxDialogWindow({ action: "spy-retry1" }).catch(() => {}), 70);
            setTimeout(() => configureLinuxDialogWindow({ action: "spy-retry2" }).catch(() => {}), 220);
          }
        }
      });
      spy.on("error", () => {});
      spy.on("exit", () => {
        if (!stopped) setTimeout(spawnSpy, 3000);
      });
    } catch (e) {}
  };

  spawnSpy();
  return () => {
    stopped = true;
    try { if (spy && !spy.killed) spy.kill("SIGTERM"); } catch (e) {}
  };
}

function parseArgs() {
  const args = process.argv.slice(2);
  let root = path.resolve(__dirname, "..");
  let staticPort = Number(process.env.LINGXI_STATIC_PORT) || 3889;
  let proxyPort = Number(process.env.PROXY_PORT) || 3890;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--root" && args[i + 1]) {
      root = path.resolve(args[i + 1]);
      i += 1;
    } else if (args[i] === "--static-port" && args[i + 1]) {
      staticPort = Number(args[i + 1]) || staticPort;
      i += 1;
    } else if (args[i] === "--proxy-port" && args[i + 1]) {
      proxyPort = Number(args[i + 1]) || proxyPort;
      i += 1;
    }
  }
  process.env.LINGXI_STATIC_PORT = String(staticPort);
  process.env.PROXY_PORT = String(proxyPort);
  return { root, staticPort, proxyPort };
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".txt": "text/plain; charset=utf-8"
};

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
}

function safeJoin(rootDir, relPath) {
  // 防止 path traversal：解析后必须仍以 rootDir 为前缀
  const resolved = path.resolve(rootDir, relPath);
  if (!resolved.startsWith(rootDir + path.sep) && resolved !== rootDir) return null;
  return resolved;
}

function logAccess(req, status, extra) {
  const ts = new Date().toISOString().replace("T", " ").replace("Z", "");
  const ua = String(req.headers["user-agent"] || "-").slice(0, 80);
  const tail = extra ? ` ${extra}` : "";
  console.log(`[serve] ${ts} ${req.method} ${req.url} → ${status}${tail} ua="${ua}"`);
}

function serveFile(req, res, filePath) {
  fs.stat(filePath, (err, st) => {
    if (err) {
      setCors(res);
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`Not Found: ${req.url}`);
      logAccess(req, 404, `missing=${filePath}`);
      return;
    }
    if (st.isDirectory()) {
      // 目录：尝试 index.html
      const indexPath = path.join(filePath, "index.html");
      fs.stat(indexPath, (e2, s2) => {
        if (e2 || !s2.isFile()) {
          setCors(res);
          res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Directory listing forbidden");
        } else {
          serveFile(req, res, indexPath);
        }
      });
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const ctype = MIME[ext] || "application/octet-stream";
    setCors(res);
    // 严格禁止 WebView 缓存——Mac WPS WKWebView 的资源校验对老缓存敏感，
    // 一旦插件文件更新就会报 "Main resource content verification failed"
    res.writeHead(200, {
      "Content-Type": ctype,
      "Content-Length": st.size,
      "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
      "Pragma": "no-cache",
      "Expires": "0",
      "Last-Modified": st.mtime.toUTCString()
    });
    logAccess(req, 200, `bytes=${st.size}`);
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    fs.createReadStream(filePath).pipe(res);
  });
}

function start({ root, staticPort, proxyPort }) {
  const variantDirs = {
    wps: path.join(root, "plugin-wps"),
    et: path.join(root, "plugin-et"),
    wpp: path.join(root, "plugin-wpp"),
    pdf: path.join(root, "plugin-pdf")
  };

  for (const [host, dir] of Object.entries(variantDirs)) {
    if (!fs.existsSync(dir)) {
      console.error(`[serve] ⚠️  缺少 ${dir}（${host} 变体目录）。请先运行 build-variants.js。`);
    }
  }

  const server = http.createServer((req, res) => {
   // 修 T2：整个请求处理包一层 try/catch。任何同步异常若逃逸到 http 回调外会变成
   // uncaughtException 直接杀死这个常驻进程（ONLOGON 任务下要等下次登录才恢复）。
   try {
    if (req.method === "OPTIONS") {
      setCors(res);
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      setCors(res);
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Method Not Allowed");
      return;
    }

    const parsed = url.parse(req.url || "/");
    // 修 T2：decodeURIComponent 对畸形百分号（/wps/%、/et/%ZZ）抛 URIError。
    // 之前无保护 → 任何扫描器一个坏 URL 就崩掉整个服务。这里兜底返回 400。
    let pathname;
    try {
      pathname = decodeURIComponent(parsed.pathname || "/");
    } catch (e) {
      setCors(res);
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad request (malformed URL)");
      return;
    }

    // 健康检查
    if (pathname === "/health" || pathname === "/_health") {
      setCors(res);
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, hosts: Object.keys(variantDirs) }));
      return;
    }

    // Linux 独立弹窗 X11 属性与置顶（Always-on-Top）控制接口：
    // 支持 /window-ctl 与 /wps/window-ctl 等路径
    if (pathname === "/window-ctl" || /^\/(wps|et|wpp|pdf)\/window-ctl$/.test(pathname)) {
      const qs = new URLSearchParams(parsed.query || "");
      const action = qs.get("action") || "init";
      const pinnedParam = qs.get("pinned");
      const hasPinned = pinnedParam === "1" || pinnedParam === "0" || pinnedParam === "true" || pinnedParam === "false";
      const nextPinned = hasPinned ? (pinnedParam === "1" || pinnedParam === "true") : undefined;
      if (action === "status" && !hasPinned) {
        setCors(res);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: true, pinned: currentWindowPinned }));
        return;
      }
      configureLinuxDialogWindow({ pinned: nextPinned, action })
        .then((result) => {
          if (action === "init" || action === "raise") {
            setTimeout(() => configureLinuxDialogWindow({ action: `${action}-retry1` }).catch(() => {}), 80);
            setTimeout(() => configureLinuxDialogWindow({ action: `${action}-retry2` }).catch(() => {}), 260);
          }
          setCors(res);
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          res.end(JSON.stringify(result));
        })
        .catch((err) => {
          setCors(res);
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ ok: false, pinned: currentWindowPinned, error: String(err && err.message || err) }));
        });
      return;
    }

    // /wps/, /et/, /wpp/, /pdf/ 前缀路由
    const m = /^\/(wps|et|wpp|pdf)(\/.*)?$/.exec(pathname);
    if (!m) {
      setCors(res);
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("可用前缀: /wps/, /et/, /wpp/, /pdf/, /health");
      logAccess(req, 404, "unknown-prefix");
      return;
    }
    const host = m[1];
    let rel = m[2] || "/";
    if (rel === "/" || rel === "") rel = "/index.html";

    const baseDir = variantDirs[host];
    let target = safeJoin(baseDir, rel.replace(/^\//, ""));
    if (!target) {
      setCors(res);
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad path");
      return;
    }

    // 国际化：ribbon.xml 按 ~/.lingxi-ai/ui-lang.txt 切中英版本。
    // 部分 WPS 不支持 getLabel 动态回调，label 必须在 xml 里就是目标语言；
    // 切语言 → taskpane 调代理 /ui-lang 写侧车文件 → 重启 WPS 后这里发对应文件。
    if (/(^|\/)ribbon\.xml$/i.test(rel)) {
      try {
        const langFile = path.join(os.homedir(), ".lingxi-ai", "ui-lang.txt");
        if (String(fs.readFileSync(langFile, "utf8")).trim() === "en") {
          const enTarget = target.replace(/ribbon\.xml$/i, "ribbon.en.xml");
          if (fs.existsSync(enTarget)) target = enTarget;
        }
      } catch (e) { /* 侧车文件不存在 = 中文默认 */ }
    }

    serveFile(req, res, target);
   } catch (e) {
     console.error(`[serve] 请求处理异常（已兜底）: ${e && e.message}`);
     try { if (!res.headersSent) { res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" }); } res.end("Internal Server Error"); } catch (_) {}
   }
  });

  // 修 T2：listen 没有 error 监听时，端口被占（EADDRINUSE，常见于上次实例没退干净）会抛
  // unhandled error 崩进程。这里显式处理并退出（有 orphan 时人为清理更清晰）。
  server.on("error", (err) => {
    console.error(`[serve] 静态服务监听失败: ${err && err.code} ${err && err.message}`);
    // 端口被占用：连同已 spawn 的 proxy 一起收尾，避免留下半死不活的状态。
    try { if (typeof shutdown === "function") shutdown("listen-error"); } catch (_) {}
    process.exit(1);
  });

  server.listen(staticPort, "127.0.0.1", () => {
    console.log(`[serve] 静态服务启动: http://127.0.0.1:${staticPort}`);
    console.log(`[serve] 代理服务首选端口: ${proxyPort}`);
    console.log(`[serve]   /wps/  → ${variantDirs.wps}`);
    console.log(`[serve]   /et/   → ${variantDirs.et}`);
    console.log(`[serve]   /wpp/  → ${variantDirs.wpp}`);
    console.log(`[serve]   /pdf/  → ${variantDirs.pdf}`);
  });

  // 找一份 proxy-server.js（变体目录里都有）
  const proxyCandidates = [
    path.join(variantDirs.wps, "tools", "proxy-server.js"),
    path.join(variantDirs.et, "tools", "proxy-server.js"),
    path.join(variantDirs.wpp, "tools", "proxy-server.js"),
    path.join(__dirname, "proxy-server.js")
  ];
  const proxyScript = proxyCandidates.find((p) => fs.existsSync(p));
  if (!proxyScript) {
    console.error("[serve] 找不到 proxy-server.js，AI 调用和图表会失败");
    return;
  }

  // 选一个支持 node:sqlite 的 node（优先内置 runtime node）。选不出来就报错退出，
  // 不降级到无 SQLite（缓存不允许退回 localStorage）。runtime 在变体根目录下。
  const { pickProxyLauncher } = require("./pick-node.js");
  const proxyLauncher = pickProxyLauncher(path.dirname(path.dirname(proxyScript)), "tools/proxy-server.js");
  if (proxyLauncher.error) {
    console.error("[serve] 错误：" + proxyLauncher.error);
    return;
  }

  let shuttingDown = false;
  let proxy = null;
  let proxyHealthPort = proxyPort;
  let stopProxyHealthMonitor = () => {};
  const stopLinuxDialogWatcher = startLinuxDialogWatcher();

  const wireProxy = (stream, target, child) => {
    let buf = "";
    stream.on("data", (chunk) => {
      buf += chunk.toString();
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || "";
      for (const line of lines) {
        // Learn the actual port from this child, including listen-ladder fallback.
        const match = line.match(/^\[proxy\] CORS 代理服务器已启动: http:\/\/127\.0\.0\.1:(\d+)/);
        if (match && proxy === child) proxyHealthPort = Number(match[1]);
        target.write(`[proxy] ${line}\n`);
      }
    });
  };

  // 修 #6：proxy 子进程崩了要拉起来（它承载 AI 调用 + 图片上传），否则整个会话静默失效。
  // 用退避 + 上限，避免崩溃风暴（proxy 一起来就崩会打满 CPU）。
  let proxyRestarts = 0;
  let lastProxyStart = 0;
  const spawnProxy = () => {
    if (shuttingDown) return;
    lastProxyStart = Date.now();
    stopProxyHealthMonitor();
    proxyHealthPort = proxyPort;
    proxy = spawn(proxyLauncher.nodeBin, proxyLauncher.args, {
      cwd: path.dirname(proxyScript),
      stdio: ["ignore", "pipe", "pipe"]
    });
    wireProxy(proxy.stdout, process.stdout, proxy);
    wireProxy(proxy.stderr, process.stderr, proxy);
    stopProxyHealthMonitor = startProxyHealthMonitor(proxy, {
      getPort: () => proxyHealthPort,
      log: (message) => console.error(`[serve] ${message}`)
    });
    proxy.on("error", (err) => {
      console.error(`[serve] proxy spawn 失败: ${err && err.message}`);
    });
    proxy.on("exit", (code, signal) => {
      console.error(`[serve] proxy 进程退出 code=${code} signal=${signal}`);
      if (shuttingDown) return;
      // 起来后活了 >30s 才算"正常运行过"，把重启计数清零；否则累加，超过 10 次就放弃。
      if (Date.now() - lastProxyStart > 30000) proxyRestarts = 0;
      proxyRestarts += 1;
      if (proxyRestarts > 10) {
        console.error("[serve] proxy 连续重启过多，停止自动拉起（需排查 proxy-server.js）");
        return;
      }
      const delay = Math.min(1000 * proxyRestarts, 10000);
      console.error(`[serve] ${delay}ms 后重启 proxy（第 ${proxyRestarts} 次）...`);
      setTimeout(spawnProxy, delay);
    });
  };
  spawnProxy();

  const killProxy = () => {
    stopProxyHealthMonitor();
    if (proxy && !proxy.killed) {
      try {
        if (process.platform === "win32") {
          spawn("taskkill", ["/pid", String(proxy.pid), "/T", "/F"], { shell: true, stdio: "ignore" });
        } else {
          proxy.kill("SIGTERM");
        }
      } catch (e) { /* ignore */ }
    }
  };

  const shutdown = (reason) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[serve] 关闭中（${reason}）...`);
    try { stopLinuxDialogWatcher(); } catch (e) {}
    try { server.close(); } catch (e) {}
    killProxy();
    setTimeout(() => process.exit(0), 800);
  };
  process.on("SIGINT", () => shutdown("Ctrl-C"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  // 修 T2：本进程若因未捕获异常/rejection 崩溃，先把 proxy 子进程带走，避免它变成占着
  // 3890 端口的僵尸，导致下次登录起的 proxy 绑不上端口。
  process.on("uncaughtException", (err) => {
    console.error(`[serve] uncaughtException: ${err && (err.stack || err.message)}`);
    killProxy();
    setTimeout(() => process.exit(1), 200);
  });
  process.on("unhandledRejection", (reason) => {
    console.error(`[serve] unhandledRejection: ${reason && (reason.stack || reason.message || reason)}`);
  });
}

start(parseArgs());
