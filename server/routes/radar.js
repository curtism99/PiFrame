import { Router } from "express";

export function radarRouter(service) {
  const router = Router();
  router.get("/", async (request, response) => {
    response.set("Cache-Control", "no-store");
    const timeline = await service.getTimeline();
    if (!timeline) return response.status(204).end();
    response.json(timeline);
  });
  router.get("/:file", (request, response) => {
    const bytes = service.getImage(request.params.file);
    if (!bytes) return response.status(404).end();
    response.set("Cache-Control", "private, max-age=600").type("png").send(bytes);
  });
  return router;
}
