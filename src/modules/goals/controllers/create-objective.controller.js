function createObjectiveController({ service, resolveActor }) {
  const run = (method, status, source) => async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const data = await service[method](await resolveActor(req), req[source]);
      return res.status(status).json({ success: true, data });
    } catch (error) { return next(error); }
  };
  return { options: run('options', 200, 'query'), create: run('create', 201, 'body') };
}
module.exports = { createObjectiveController };
