import { createHttpCatalog, createRuntime } from "../../index.js";
import { startStdioMcp } from "../index.js";

const catalog = createHttpCatalog({ baseUrl: process.argv[2]! });
const server = await startStdioMcp({
  name: "stdio",
  version: "1",
  mode: "direct",
  runtime: createRuntime({ catalog }),
});
await server.closed;
