'use strict';

function registerReportsRoutes(router, authenticate, controller) {
  if (typeof router?.get !== 'function' || typeof authenticate !== 'function' || typeof controller?.get !== 'function' || typeof controller?.exportCsv !== 'function') throw TypeError('Authenticated report adapters required');
  const privateAuthenticate = (req,res,next) => { res.set('Cache-Control','private, no-store'); return authenticate(req,res,next); };
  router.get('/progress-reports', privateAuthenticate, controller.get);
  router.get('/progress-reports/export', privateAuthenticate, controller.exportCsv);
  return router;
}
module.exports = {
  registerReportsRoutes
};
