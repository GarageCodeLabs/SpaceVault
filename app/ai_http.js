const http = require("http");
const https = require("https");

function postJsonWithTimeout(urlStr, headers, payloadObj, timeoutMs) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const body = JSON.stringify(payloadObj);
    const client = u.protocol === "https:" ? https : http;
    const req = client.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === "https:" ? 443 : 80),
      path: u.pathname + u.search,
      method: "POST",
      headers: { ...headers, "Content-Length": Buffer.byteLength(body) },
      timeout: timeoutMs
    }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { raw += chunk; });
      res.on("end", () => resolve({
        ok: res.statusCode >= 200 && res.statusCode < 300,
        status: res.statusCode,
        text: async () => raw,
        json: async () => JSON.parse(raw)
      }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error("AI request timed out")));
    req.on("error", (err) => reject(new Error(`fetch failed: ${err.message} ${err.code || ""}`.trim())));
    req.write(body);
    req.end();
  });
}

module.exports = { postJsonWithTimeout };
