// Child process for resources.test.ts: tags one PDF in-process and prints its peak memory.
import { readFileSync } from "node:fs";
import { tag, newReport } from "../src/index.ts";

const [pdf, pages] = process.argv.slice(2);
const report = newReport();
tag(readFileSync(pdf), JSON.parse(readFileSync(pages, "utf8")), {}, report);
// maxRSS is in kilobytes on Linux. It includes mupdf's WASM memory.
console.log(JSON.stringify({ maxRssKb: process.resourceUsage().maxRSS }));
