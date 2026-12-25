// Serving files from a folder: one implementation for the take wall, the proof page and the studio's media.
import fs from "node:fs";
import path from "node:path";
import {pipeline} from "node:stream";

export const MEDIA_TYPES = {".mp4": "video/mp4", ".webm": "video/webm", ".png": "image/png", ".jpg": "image/jpeg", ".wav": "audio/wav", ".json": "application/json", ".blend": "application/octet-stream", ".html": "text/html; charset=utf-8", ".jsonl": "text/plain; charset=utf-8"};
// Media never needs to run script: a page or file planted in a shared scene folder cannot act on this server's origin.
const MEDIA_HEADERS = {"cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; script-src 'none'"};

// The decoded path after `prefix`, or "\0" (refused) when it is not valid percent-encoding.
export const relOf = (url, prefix) => { try { return decodeURIComponent(url.pathname.slice(prefix.length)); } catch (e) { return "\0"; } };

// A request's body as text. Decoded in one go at the end: a letter of two or more bytes can be split between two chunks.
export function readText(req, max) { return readBody(req, max).then(b => b.toString("utf8")); }
export function readBody(req, max) {
  return new Promise((ok, bad) => {
    let chunks = [], n = 0;
    // Too large: the rest is read and thrown away, so the answer still arrives.
    req.on("data", c => { n += c.length; if (n <= max) chunks.push(c); else if (chunks) { chunks = null; bad(Object.assign(new Error(`That is too large: at most ${Math.round(max / 1e6)} MB.`), {status: 413})); } });
    req.on("end", () => chunks && ok(Buffer.concat(chunks)));
    req.on("error", bad); req.on("close", () => { if (!req.complete) bad(new Error("The upload was cut off.")); });
  });
}

// opt.html: serve .html files (only the proof page the server writes itself).
export function sendFile(req, res, root, rel, opt) {
  if (rel.includes("\0")) { res.writeHead(400); return res.end("Bad path"); }
  const file = path.join(root, rel);
  if (!file.startsWith(root + path.sep) || (path.extname(file) === ".html" && !(opt && opt.html))) { res.writeHead(403); return res.end(); }
  // Opened before anything is answered: a file that cannot be read, or is deleted at this moment, is a plain error.
  fs.stat(file, (err, st) => err || !st.isFile() ? (res.writeHead(404), res.end("Not found")) : fs.open(file, "r", (err, fd) => {
    if (err) { res.writeHead(err.code === "ENOENT" ? 404 : 403); return res.end(err.code === "ENOENT" ? "Not found" : "This file cannot be read"); }
    const send = opt => pipeline(fs.createReadStream(null, {fd, ...opt}), res, () => {});      // a client that leaves, or a read that fails, ends the response
    const type = MEDIA_TYPES[path.extname(file)] || "application/octet-stream", range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || "");
    if (range) {
      const start = range[1] ? +range[1] : Math.max(0, st.size - (+range[2] || 0)), end = range[1] && range[2] ? Math.min(+range[2], st.size - 1) : st.size - 1;
      if (start >= st.size || start > end) { res.writeHead(416, {"content-range": `bytes */${st.size}`}); fs.close(fd, () => {}); return res.end(); }
      res.writeHead(206, {...MEDIA_HEADERS, "content-type": type, "content-range": `bytes ${start}-${end}/${st.size}`, "accept-ranges": "bytes", "content-length": end - start + 1});
      return send({start, end});
    }
    res.writeHead(200, {...MEDIA_HEADERS, "content-type": type, "content-length": st.size, "accept-ranges": "bytes"});
    send(st.size ? {start: 0, end: st.size - 1} : {});
  }));
}
