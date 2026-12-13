#!/usr/bin/env bun
import { join } from "node:path";
import { createFileStore } from "@myriosx/toolkit/core/store-local";
import { createOpsCli } from "./cli.js";

const dir = join(process.env.AI_KIT_OPS_DIR?.trim() || "~/.ai-kit", "ops-demo");
await createOpsCli(createFileStore({ dir })).run();
