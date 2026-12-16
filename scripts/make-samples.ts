import * as fs from "node:fs";
import * as path from "node:path";
import { makeSamples } from "./samples.js";

const dir = path.join(import.meta.dirname, "../samples");
fs.mkdirSync(dir, { recursive: true });
for (const [name, { body }] of Object.entries(await makeSamples())) {
  fs.writeFileSync(path.join(dir, name), body);
  console.log(`wrote samples/${name} (${body.length} bytes)`);
}
