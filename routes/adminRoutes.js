// backend/routes/adminRoutes.js
const router = require('express').Router();
const { getOverview, getUsers, getAdminBots, getBotDetails, deleteUser, updateUser, getSystemLogs, getUserDetails, getUserSessions, approveSession } = require('../controllers/adminController');
const { protect } = require('../middleware/authMiddleware');
const { admin } = require('../middleware/adminMiddleware');
const { broadcastNotification } = require('../controllers/notificationController');

router.get('/overview', protect, admin, getOverview);
router.get('/users', protect, admin, getUsers);
router.get('/bots', protect, admin, getAdminBots);
router.get('/bots/:id', protect, admin, getBotDetails);
router.get('/users/:id', protect, admin, getUserDetails);
router.get('/users/:id/sessions', protect, admin, getUserSessions); // New
router.post('/sessions/:sessionId/approve', protect, admin, approveSession); // New
router.delete('/users/:id', protect, admin, deleteUser);
router.put('/users/:id', protect, admin, updateUser);
router.get('/logs', protect, admin, getSystemLogs);

// --- Admin Global Notifications ---
router.post('/notifications/broadcast', protect, admin, broadcastNotification);

module.exports = router;
