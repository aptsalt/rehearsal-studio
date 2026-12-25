#!/usr/bin/env node
// Builds dist/rehearsal-studio.html: the whole app in one file that opens by double-click, with no server.
// It is a plain concatenation. Each module becomes a function that returns its exports; nothing is minified.
import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Dependency order: a module may only import from modules listed before it. The build stops if one does not.
const ORDER = ["core/util", "core/sampling", "core/figure", "core/camera", "core/cameras", "core/project", "core/describe", "core/adapters", "core/continuity", "core/draft", "core/notes", "core/paths", "core/moves", "core/explore", "app/tutorial", "app/render", "app/saver", "app/main"];
const oi = process.argv.indexOf("--out"), OUT = oi >= 0 ? path.resolve(process.argv[oi + 1]) : path.join(ROOT, "dist", "rehearsal-studio.html");

let js = '"use strict";\nconst __m = {};\n';
const done = new Set();
for (const mod of ORDER) {
  const key = path.basename(mod), names = [];
  let code = fs.readFileSync(path.join(ROOT, "src", mod + ".js"), "utf8");
  code = code.replace(/import\s*\{([^}]*)\}\s*from\s*["'][^"']*?([\w-]+)\.js["'];?/g, (m, list, from) => {
    if (!done.has(from)) throw new Error(`src/${mod}.js imports ${from}.js, which is not built before it. Add it to ORDER in scripts/build.js, ahead of ${mod}.`);
    return `const {${list.split(",").map(s => s.trim()).filter(Boolean).map(s => s.replace(/\s+as\s+/, ": ")).join(", ")}} = __m.${from};`;
  });
  code = code.replace(/^export\s+(async\s+function\*?|function\*?|const|let|class)\s+([\w$]+)/gm, (m, kind, name) => { names.push(name); return `${kind} ${name}`; });
  if (/^\s*(import|export)\s/m.test(code)) throw new Error(`Unhandled import or export left in src/${mod}.js`);
  done.add(key);
  js += `\n// ---- src/${mod}.js ----\n__m.${key} = (() => {\n${code}\nreturn {${names.join(", ")}};\n})();\n`;
}

const tag = '<script type="module" src="./src/app/main.js"></script>';
const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
if (!html.includes(tag)) throw new Error("index.html no longer contains the module script tag.");
fs.mkdirSync(path.dirname(OUT), {recursive: true});
fs.writeFileSync(OUT, html.replace(tag, () => `<script>\n${js.replace(/<\/script/g, "<\\/script")}</script>`));
console.log(`${path.relative(ROOT, OUT)} written (${Math.round(js.length / 1024)} KB of script).`);
