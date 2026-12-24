import { formatResult, runRoles } from "../shared/server/deployment-role-plan";

const args = process.argv.slice(2);
void runRoles(args).then(result => {
  console.log(formatResult(result, args.includes("--json")));
  process.exitCode = result.ok ? 0 : 1;
});
