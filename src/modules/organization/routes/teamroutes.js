const express = require('express');
const controller = require('../controllers/organizationcontroller');
const { authenticate, allowRoles } = require('../../../middleware/auth');

const router = express.Router();
router.use(authenticate);
router.get('/managed', allowRoles('tech_lead'), controller.managedTeams);
router.get('/mine', allowRoles('employee'), controller.employeeTeam);
router.use(allowRoles('hr', 'admin'));
router.get('/', controller.teams);
router.post('/', controller.createTeam);
router.get('/:id', controller.teamDetails);
router.get('/:id/employees', controller.teamEmployees);
router.patch('/:id', controller.updateTeam);

module.exports = router;
