import { getBrowserPushApi } from "@/lib/push/api-runtime";
export async function DELETE(request: Request) { return getBrowserPushApi().remove(request); }
