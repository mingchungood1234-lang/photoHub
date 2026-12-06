const express = require('express');

function createStoragePoolRoutes({ storagePoolController }) {
  const router = express.Router();

  router.get('/', storagePoolController.getStoragePool);
  router.post('/invites', storagePoolController.createInvite);
  router.post('/join', storagePoolController.joinPool);
  router.patch('/members/:userId', storagePoolController.updateMemberCap);
  router.delete('/members/:userId', storagePoolController.removeMember);
  router.post('/leave', storagePoolController.leavePool);

  return router;
}

module.exports = { createStoragePoolRoutes };
