import { connection } from "next/server";
import { getWebReadiness } from "../../../../lib/health";

export async function GET() {
  await connection();
  return getWebReadiness().ready();
}
