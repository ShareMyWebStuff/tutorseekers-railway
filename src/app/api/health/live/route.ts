import { webLivenessResponse } from "../../../../lib/health";

export function GET() { return webLivenessResponse(); }
