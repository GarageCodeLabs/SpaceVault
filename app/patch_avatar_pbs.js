const fs = require("fs");
const path = "/app/server.js";
let code = fs.readFileSync(path, "utf8");

const oldBlock = `  const sources = [
    "https://unavatar.io/x/" + handle,
    "https://unavatar.io/twitter/" + handle
  ];

  for (const url of sources) {
    try {
      const r = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(8000) });`;

const newBlock = `  // Check local CC.json metadata for pbs.twimg.com avatar_url first
  const sources = [];
  try {
    const dlDir = path.join(DATA_DIR || "/app/data", "downloads");
    const target = handle.toLowerCase();
    const walk = (dir) => {
      let found = null;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (found) return found;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) found = walk(full);
        else if (entry.name.endsWith(".json")) {
          const txt = fs.readFileSync(full, "utf8");
          if (txt.toLowerCase().includes(target)) {
            const re = new RegExp(\`"twitter_screen_name"\\\\s*:\\\\s*"\${target}"[\\\\s\\\\S]{0,400}?"avatar_url"\\\\s*:\\\\s*"(https://pbs\\\\.twimg\\\\.com/[^"]+)"\`, "i");
            const m = txt.match(re);
            if (m && m[1]) return m[1].replace("_normal.", "_400x400.");
          }
        }
      }
      return found;
    };
    if (fs.existsSync(dlDir)) {
      const pbsUrl = walk(dlDir);
      if (pbsUrl) sources.push(pbsUrl);
    }
  } catch (_) {}
  sources.push("https://unavatar.io/x/" + handle);
  sources.push("https://unavatar.io/twitter/" + handle);

  for (const url of sources) {
    try {
      const r = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(3000) });`;

if (!code.includes(oldBlock)) {
  console.error("Pattern not found in server.js");
  process.exit(1);
}
fs.copyFileSync(path, path + ".bak.pbs");
fs.writeFileSync(path, code.replace(oldBlock, newBlock));
console.log("Patched successfully");
