// Tiny web server for the RCMP EN/FR comparison tool.
// Only Node's built-in "http" module is used (no Express).

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const {
  DEFAULT_RSS_URL,
  DEFAULT_MAX_AGE_DAYS,
  getRecentReleases,
  analyzeRelease
} = require("./compare");

const HOST = "127.0.0.1"; // local only
const PORT = Number(process.env.PORT) || 3000;
const CONCURRENCY = 3; // articles checked at the same time

// The server downloads URLs on behalf of the browser, so it refuses to fetch anything that
// points at this computer or a private network (e.g. localhost, 192.168.x.x, 169.254.x.x).
function isPrivateHost(hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, "");

  if (host === "localhost" || /\.(localhost|local|internal|lan|home|corp)$/.test(host)) {
    return true;
  }

  if (host.includes(":")) return true; // IPv6 literals are not needed for RSS/news sites

  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = ipv4.slice(1).map(Number);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }

  return false;
}

function assertAllowedUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid URL: ${value}`);
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`Only http(s) URLs are allowed: ${url.href}`);
  }

  if (isPrivateHost(url.hostname)) {
    throw new Error(`Blocked address (local or private network): ${url.hostname}`);
  }

  return url.href;
}

// ------------------------------------------------------------
// GET /api/run?rss=...&days=14
// Streams progress to the browser with Server-Sent Events.
// ------------------------------------------------------------
async function handleRun(req, res, query) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive"
  });

  let closed = false;
  res.on("close", () => { closed = true; }); // browser pressed Stop / closed the page

  const send = (event, data) => {
    if (!closed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  try {
    const rssUrl = assertAllowedUrl(query.get("rss") || DEFAULT_RSS_URL);
    const days = Math.min(Math.max(parseInt(query.get("days"), 10) || DEFAULT_MAX_AGE_DAYS, 1), 365);

    // The three switches of the page: critical and moderate default ON, minor defaults OFF.
    const options = {
      critical: query.get("critical") !== "0",
      moderate: query.get("moderate") !== "0",
      minor: query.get("minor") === "1"
    };

    const releases = await getRecentReleases(rssUrl, days);

    send("start", {
      releases: releases.map(r => ({
        title: String(r.title),
        link: r.link,
        pubDate: r.pubDate.toISOString()
      }))
    });

    let next = 0;

    const worker = async () => {
      while (!closed) {
        const index = next++;
        if (index >= releases.length) return;

        const result = await analyzeRelease(releases[index], assertAllowedUrl, options);
        send("release", { index, result });
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, releases.length) }, worker)
    );

    send("done", {});
  } catch (error) {
    send("fatal", { message: error.message });
  }

  res.end();
}

// ------------------------------------------------------------
// Static page + routing
// ------------------------------------------------------------
const INDEX_HTML = path.join(__dirname, "public", "index.html");

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);

  if (req.method === "GET" && url.pathname === "/") {
    fs.readFile(INDEX_HTML, (err, html) => {
      if (err) {
        res.writeHead(500, { "Content-Type": "text/plain" });
        return res.end("Cannot read public/index.html");
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/run") {
    handleRun(req, res, url.searchParams);
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/defaults") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ rss: DEFAULT_RSS_URL, days: DEFAULT_MAX_AGE_DAYS }));
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not found");
});

server.listen(PORT, HOST, () => {
  console.log(`RCMP EN/FR comparison GUI: http://${HOST}:${PORT}/`);
});
