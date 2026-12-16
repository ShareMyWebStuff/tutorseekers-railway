import { getBrowserPushApi } from "@/lib/push/api-runtime";
export async function PATCH(request: Request) { return getBrowserPushApi().preferences(request); }
