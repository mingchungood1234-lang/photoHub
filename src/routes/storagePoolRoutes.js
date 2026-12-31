const express = require('express');

function createStoragePoolRoutes({ storagePoolController, securityGuards = {} }) {
  const router = express.Router();
  const noop = (_req, _res, next) => next();
  const joinLimiter = securityGuards.poolJoinLimiter || securityGuards.heavyOpLimiter || noop;

  router.get('/', storagePoolController.getStoragePool);

  // Idempotent static invite retrieval / creation (both singular & RESTful :id forms)
  router.get('/invite', storagePoolController.getInvite);
  router.get('/:id/invite', storagePoolController.getInvite);
  router.post('/invites', storagePoolController.createInvite);
  router.post('/:id/invite', storagePoolController.createInvite);

  // Explicit owner-only manual link reset
  router.post('/invite/rotate', storagePoolController.rotateInvite);
  router.post('/:id/invite/rotate', storagePoolController.rotateInvite);

  // Reusable join (rate-limited to protect static tokens against brute-force guessing)
  router.post('/join', joinLimiter, storagePoolController.joinPool);
  router.post('/join/:token', joinLimiter, storagePoolController.joinPool);

  router.patch('/members/:userId', storagePoolController.updateMemberCap);
  router.delete('/members/:userId', storagePoolController.removeMember);
  router.post('/leave', storagePoolController.leavePool);

  return router;
}

module.exports = { createStoragePoolRoutes };
