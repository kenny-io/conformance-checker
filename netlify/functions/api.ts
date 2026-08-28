import serverless from "serverless-http";
import { createApp } from "../../src/app.ts";

export const handler = serverless(createApp({ allowPrivateTargets: false, serveStatic: false }));
