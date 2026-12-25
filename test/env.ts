import { Miniflare } from "miniflare";
import config from "../cloudflare.config.ts";

export async function createTestEnv() {
  const { name, compatibilityDate, env } = config({ mode: "test", isPreview: false }).worker;
  const mf = new Miniflare({
    workers: [
      {
        config: {
          name,
          compatibilityDate,
          env,
          manifest: {
            mainModule: "stub.mjs",
            modules: { "stub.mjs": { type: "esm", contents: "export default {}" } },
          },
        },
      },
    ],
  });
  return { env: await mf.getBindings<Env>(), dispose: () => mf.dispose() };
}
