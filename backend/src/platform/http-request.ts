import type { FastifyReply, FastifyRequest } from "fastify";

export async function requireJson(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const mediaType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") await reply.code(415).send({ error: "unsupported_media_type" });
}
