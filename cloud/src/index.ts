import type { Env } from "./env";
import { errorResponse, notFound } from "./http";

export { OwnerStore } from "./owner-store";

export default {
  async fetch(): Promise<Response> {
    return errorResponse(notFound());
  },
} satisfies ExportedHandler<Env>;
