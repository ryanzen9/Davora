import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { createReadStream, cpSync, existsSync, mkdirSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pdfjsRoot = fileURLToPath(new URL("./node_modules/pdfjs-dist", import.meta.url));
const distRoot = fileURLToPath(new URL("./dist", import.meta.url));

function copyPdfjsAssets(): Plugin {
  const assets = [
    ["build/pdf.worker.min.mjs", "pdf.worker.min.mjs"],
    ["cmaps", "cmaps"],
    ["standard_fonts", "standard_fonts"],
    ["wasm", "wasm"],
  ] as const;
  return {
    name: "davora-pdfjs-assets",
    configureServer(server) {
      server.middlewares.use("/pdfjs", (req, res, next) => {
        const relative = decodeURIComponent((req.url ?? "/").split("?")[0]!).replace(/^\/+/, "");
        const source =
          relative === "pdf.worker.min.mjs"
            ? join(pdfjsRoot, "build/pdf.worker.min.mjs")
            : resolve(pdfjsRoot, relative);
        if (
          !source.startsWith(pdfjsRoot + "/") ||
          !existsSync(source) ||
          !statSync(source).isFile()
        ) {
          next();
          return;
        }
        const extension = extname(source);
        res.setHeader(
          "Content-Type",
          extension === ".mjs"
            ? "text/javascript; charset=utf-8"
            : extension === ".wasm"
              ? "application/wasm"
              : "application/octet-stream",
        );
        createReadStream(source).pipe(res);
      });
    },
    closeBundle() {
      const target = join(distRoot, "pdfjs");
      mkdirSync(target, { recursive: true });
      for (const [source, destination] of assets) {
        cpSync(join(pdfjsRoot, source), join(target, destination), { recursive: true });
      }
    },
  };
}

export default defineConfig({
  build: { license: { fileName: "dependency-licenses.md" } },
  plugins: [react(), tailwindcss(), copyPdfjsAssets()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
});
