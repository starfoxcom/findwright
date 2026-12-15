#!/usr/bin/env node
// FindWright's MCP server over stdio, which `mcp.mjs` holds, started under the linear regex engine.

import { launch } from "./launch.mjs";

await launch(new URL("./mcp.mjs", import.meta.url).href);
