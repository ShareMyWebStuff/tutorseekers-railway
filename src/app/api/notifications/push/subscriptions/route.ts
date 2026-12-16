import { getBrowserPushApi } from "@/lib/push/api-runtime";
export async function POST(request: Request) { return getBrowserPushApi().register(request); }
export async function DELETE(request: Request) { return getBrowserPushApi().disableAll(request); }
