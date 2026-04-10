// backend/routes/adminRoutes.js
const router = require('express').Router();
const { getOverview, getUsers, getAdminBots, adminToggleBot, adminDeleteBot, getBotDetails, deleteUser, updateUser, getSystemLogs, getUserDetails, getUserSessions, approveSession } = require('../controllers/adminController');
const { protect } = require('../middleware/authMiddleware');
const { admin } = require('../middleware/adminMiddleware');
const { broadcastNotification } = require('../controllers/notificationController');
const { getAllFeedback, updateFeedbackStatus, getFeedbackReplies, addFeedbackReply } = require('../controllers/feedbackController');
const multer = require('multer');
const path = require('path');

// Configure Multer
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, 'public/uploads');
    },
    filename: (req, file, cb) => {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        cb(null, 'admin-' + req.user.id + '-' + uniqueSuffix + path.extname(file.originalname));
    }
});
const upload = multer({
    storage: storage,
    limits: { fileSize: 5 * 1024 * 1024 }, // 5MB limit
    fileFilter: (req, file, cb) => {
        if (!file.mimetype.startsWith('image/')) {
            return cb(new Error('Only image files are allowed!'), false);
        }
        cb(null, true);
    }
});

router.get('/overview', protect, admin, getOverview);
router.get('/users', protect, admin, getUsers);
router.get('/bots', protect, admin, getAdminBots);
router.get('/bots/:id', protect, admin, getBotDetails);
router.put('/bots/:id/toggle', protect, admin, adminToggleBot);
router.delete('/bots/:id', protect, admin, adminDeleteBot);
router.get('/users/:id', protect, admin, getUserDetails);
router.get('/users/:id/sessions', protect, admin, getUserSessions); // New
router.post('/sessions/:sessionId/approve', protect, admin, approveSession); // New
router.delete('/users/:id', protect, admin, deleteUser);
router.put('/users/:id', protect, admin, updateUser);
router.get('/logs', protect, admin, getSystemLogs);

// --- Admin Global Notifications ---
router.post('/notifications/broadcast', protect, admin, broadcastNotification);

// --- Admin Feedback ---
router.get('/feedback', protect, admin, getAllFeedback);
router.put('/feedback/:id/status', protect, admin, updateFeedbackStatus);
router.get('/feedback/:id/replies', protect, admin, getFeedbackReplies);
router.post('/feedback/:id/replies', protect, admin, upload.single('attachment'), addFeedbackReply);

module.exports = router;
