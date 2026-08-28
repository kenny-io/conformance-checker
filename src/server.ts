import { createApp } from "./app.ts";

const app = createApp();
const port = Number(process.env.PORT ?? 3000);
const allowPrivate = process.env.ALLOW_PRIVATE_TARGETS === "1";

app.listen(port, () => {
  console.log(`Paystack Webhook Conformance Checker → http://localhost:${port}`);
  console.log(`  documented reference → http://localhost:${port}/demo/broken/webhook`);
  console.log(`  corrected reference  → http://localhost:${port}/demo/fixed/webhook`);
  if (allowPrivate) {
    console.log(`  ALLOW_PRIVATE_TARGETS=1 — private/loopback targets permitted (local use only).`);
  } else {
    console.log(`  private/loopback targets refused. Use \`npm run dev\` to probe localhost.`);
  }
});
