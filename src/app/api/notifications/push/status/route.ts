import { getBrowserPushApi } from "@/lib/push/api-runtime";
export async function GET(request: Request) { return getBrowserPushApi().status(request); }
