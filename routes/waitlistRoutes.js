const express = require('express');
const router = express.Router();
const { joinWaitlist, getWaitlist, notifyWaitlist } = require('../controllers/waitlistController');
const { protect, admin } = require('../middleware/authMiddleware');

router.post('/join', joinWaitlist);
router.get('/', protect, admin, getWaitlist);
router.post('/notify', protect, admin, notifyWaitlist); // [NEW]

module.exports = router;
