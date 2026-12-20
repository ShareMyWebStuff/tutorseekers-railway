import { resolve } from "node:path";
import { formatPreflight, parsePreflightArgs, runPreflight } from "../shared/server/deployment-preflight";

export async function main(args = process.argv.slice(2)) {
  try {
    const options = parsePreflightArgs(args), report = await runPreflight(options);
    process.stdout.write((options.json ? JSON.stringify(report) : formatPreflight(report)) + "\n");
    process.exitCode = report.exitCode;
  } catch {
    process.stdout.write(JSON.stringify({ id: "execution.arguments", status: "FAIL", description: "Invalid arguments or unavailable preflight sources. Use --phase=before-migration|after-migration --service=web|realtime|database --schema=public [--json].", exitCode: 2 }) + "\n");
    process.exitCode = 2;
  }
}
if (process.argv[1] && resolve(process.argv[1]) === resolve(__filename)) void main();
