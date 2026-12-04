function createPlansController({ service, resolveActor }) {
  const run = (operation, status = 200) => async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const actor = await resolveActor(req);
      const data = await operation(actor, req);
      return res.status(status).json({ success: true, data });
    } catch (error) { return next(error); }
  };
  return { list: run((actor, req) => service.list(actor, req.query)),
    create: run((actor, req) => service.create(actor, req.body), 201),
    detail: run((actor, req) => service.detail(actor, req.params.planId)) };
}

module.exports = { createPlansController };
