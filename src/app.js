const express = require('express');
const cors = require('cors');
const { env } = require('./config/env');
const authRoutes = require('./modules/auth/routes/authroutes');
const { authenticate } = require('./middleware/auth');
const { profile } = require('./modules/settings/controllers/settingscontroller');
const employeeRoutes = require('./modules/employees/routes/employeeroutes');
const organizationRoutes = require('./modules/organization/routes/organizationroutes');
const departmentRoutes = require('./modules/organization/routes/departmentroutes');
const teamRoutes = require('./modules/organization/routes/teamroutes');
const employmentTypeRoutes = require('./modules/organization/routes/employmenttyperoutes');
const hierarchyRoutes = require('./modules/organization/routes/hierarchyroutes');
const frameworkRoutes = require('./modules/performance-framework/routes/frameworkroutes');
const templateRoutes = require('./modules/review-templates/routes/templateroutes');
const cycleRoutes = require('./modules/review-cycles/routes/cycleroutes');
const settingsRoutes = require('./modules/settings/routes/settingsroutes');
const goalRoutes = require('./modules/goals/routes/goalroutes');

const app = express();

app.use(cors(
  {  origin: env.frontendUrl, credentials: true }
  ));
// Cropped photos use a larger body limit only on the authenticated profile endpoint.
app.use('/api/settings/profile', require('./middleware/auth').authenticate, express.json({ limit: '250kb' }));
app.use('/api/review-cycles', cycleRoutes);
app.use(express.json({ limit: '20kb'}
   ));

app.use('/api/auth', authRoutes);
app.get('/api/settings/profile', authenticate, profile);
app.use('/api/employees', employeeRoutes);
app.use('/api/organization', organizationRoutes);
app.use('/api/departments', departmentRoutes);
app.use('/api/teams', teamRoutes);
app.use('/api/employment-types', employmentTypeRoutes);
app.use('/api/hierarchy', hierarchyRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/support', require('./modules/support/routes/supportroutes'));
app.use('/api/performance-frameworks', frameworkRoutes);
app.use('/api/review-templates', templateRoutes);
app.use('/api', goalRoutes);

app.use((req, res) => {
  res.status(404).json({ success: false, message: 'Route not found' });
});

app.use((error, req, res, next) => {
  if (!error.statusCode || error.statusCode >= 500) console.error(error);
  if (error.code === 11000) {
    return res.status(409).json({ success: false, message: 'A record with that value already exists' });
  }
  res.status(error.statusCode || 500).json({
    success: false,
    message: error.statusCode ? error.message : 'Internal server error',
  });
});

module.exports = app;
