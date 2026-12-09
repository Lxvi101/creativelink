// Run any JSX file in Illustrator ("ai") or Photoshop ("ps") with the CreativeLink libs, print the JSON result.
// usage: node dev/run-script.mjs ai|ps path/to/script.jsx ['{"json":"args"}']
import { resolve } from "node:path";
import { runScript, makeWorkDir } from "../src/host.mjs";
const [app, script, argsJson] = process.argv.slice(2);
try {
  const r = await runScript(app, resolve(script), argsJson ? JSON.parse(argsJson) : {}, makeWorkDir());
  console.log(JSON.stringify(r, null, 1));
} catch (e) {
  console.error("ERR", e.code || "", e.message);
  process.exitCode = 1;
}
