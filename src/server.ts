import { createApp } from "./app.ts";

const app = createApp();
const port = Number(process.env.PORT ?? 3000);
const allowPrivate = process.env.ALLOW_PRIVATE_TARGETS === "1";

app.listen(port, () => {
  console.log(`Paystack Conformance Checker → http://localhost:${port}`);
  console.log(`  demo broken target → http://localhost:${port}/demo/broken/webhook`);
  console.log(`  demo fixed target  → http://localhost:${port}/demo/fixed/webhook`);
  if (allowPrivate) {
    console.log(`  ALLOW_PRIVATE_TARGETS=1 — private/loopback targets permitted (local use only).`);
  } else {
    console.log(`  private/loopback targets refused. Use \`npm run dev\` to probe localhost.`);
  }
});
