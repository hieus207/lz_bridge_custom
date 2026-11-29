// Bundles the bridgescan service (server/bridgescan.mjs + the website's src/lib detection code)
// into ONE self-contained ESM file runnable with plain `node` (no node_modules at runtime).
//   node server/build.mjs [entry] [outfile]
import { build } from "esbuild";
import path from "path";
import { fileURLToPath } from "url";
import { execSync } from "child_process";
import fs from "fs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entry = process.argv[2] || path.join(root, "server/bridgescan.mjs");
const outfile = process.argv[3] || path.join(root, "dist-server/bridgescan.mjs");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
let sha = "nogit";
try { sha = execSync("git rev-parse --short HEAD", { cwd: root }).toString().trim(); } catch { /* not a checkout */ }
const version = `${pkg.bridgescanVersion || "1.0.0"}+${sha}`;

const result = await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  minify: true,
  keepNames: true,
  legalComments: "none",
  metafile: true,
  logLevel: "warning",
  // Same alias the website uses (craco.config.js): the real lz-utilities drags in tooling for
  // half a dozen chains; the Solana OFT SDK only needs a few byte helpers.
  alias: { "@layerzerolabs/lz-utilities": path.join(root, "src/shims/lz-utilities.js") },
  // CommonJS deps inside an ESM bundle still call require() for Node built-ins
  banner: {
    js: [
      "import { createRequire as __bsCreateRequire } from 'module';",
      "import { fileURLToPath as __bsToPath } from 'url';",
      "import { dirname as __bsDirname } from 'path';",
      "const require = __bsCreateRequire(import.meta.url);",
      "const __filename = __bsToPath(import.meta.url);",
      "const __dirname = __bsDirname(__filename);",
    ].join(" "),
  },
  define: { "process.env.NODE_ENV": '"production"', __BRIDGESCAN_VERSION__: JSON.stringify(version) },
  // Optional native accelerators of web3.js deps; pure-JS fallbacks are used without them
  external: ["bufferutil", "utf-8-validate"],
});

const bytes = Object.values(result.metafile.outputs)[0].bytes;
console.log(`${path.relative(root, outfile)}  ${(bytes / 1024 / 1024).toFixed(2)} MB  (${version})`);
