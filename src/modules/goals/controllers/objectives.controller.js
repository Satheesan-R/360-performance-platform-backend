function createObjectivesController({ service, resolveActor }) {
  return { async list(req, res, next) {
    res.set('Cache-Control', 'private, no-store');
    try {
      const actor = await resolveActor(req);
      const data = await service.list(actor, req.query);
      return res.status(200).json({ success: true, data });
    } catch (error) { return next(error); }
  } };
}

module.exports = { createObjectivesController };
