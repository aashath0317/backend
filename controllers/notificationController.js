const db = require('../db');

// @desc    Get user notifications (including global broadcasts)
// @route   GET /api/user/notifications
// @access  Private
const getNotifications = async (req, res) => {
    try {
        const userId = req.user.id;

        // Fetch notifications for the specific user OR global broadcasts (user_id IS NULL)
        const query = `
            SELECT id, title, message, type, is_read, created_at 
            FROM notifications 
            WHERE user_id = $1 OR user_id IS NULL
            ORDER BY created_at DESC 
            LIMIT 50
        `;

        const { rows } = await db.query(query, [userId]);

        // For global broadcasts, we need a way to track if a specific user has read it.
        // A simple approach without a join table is to let the frontend manage 'read' state 
        // for global notifications locally, or mark them read only for personal ones.
        // For this implementation, we will return them all and let the client handle read/unread UI based on local storage if it's global, 
        // or we can just send them as they are and 'markAsRead' can insert a row in a 'read_receipts' table. We'll stick to a simple approach first.

        res.json(rows);
    } catch (err) {
        console.error('Error in getNotifications:', err);
        res.status(500).json({ error: 'Server error retrieving notifications' });
    }
};

// @desc    Mark a personal notification as read
// @route   PUT /api/user/notifications/:id/read
// @access  Private
const markNotificationAsRead = async (req, res) => {
    try {
        const notificationId = req.params.id;
        const userId = req.user.id;

        // Ensure user can only mark their own notifications as read
        const query = `
            UPDATE notifications 
            SET is_read = TRUE 
            WHERE id = $1 AND user_id = $2
            RETURNING *
        `;

        const { rows } = await db.query(query, [notificationId, userId]);

        if (rows.length === 0) {
            return res.status(404).json({ error: 'Notification not found or unauthorized' });
        }

        res.json({ message: 'Notification marked as read', notification: rows[0] });
    } catch (err) {
        console.error('Error in markNotificationAsRead:', err);
        res.status(500).json({ error: 'Server error marking notification as read' });
    }
};

// @desc    Delete a personal notification
// @route   DELETE /api/user/notifications/:id
// @access  Private
const deleteNotification = async (req, res) => {
    try {
        const notificationId = req.params.id;
        const userId = req.user.id;

        const query = `
            DELETE FROM notifications 
            WHERE id = $1 AND user_id = $2
            RETURNING *
        `;

        const { rows } = await db.query(query, [notificationId, userId]);

        if (rows.length === 0) {
            return res.status(404).json({ error: 'Notification not found or unauthorized' });
        }

        res.json({ message: 'Notification deleted successfully' });
    } catch (err) {
        console.error('Error in deleteNotification:', err);
        res.status(500).json({ error: 'Server error deleting notification' });
    }
};

// @desc    Mark all personal notifications as read
// @route   PUT /api/user/notifications/mark-all-read
// @access  Private
const markAllNotificationsAsRead = async (req, res) => {
    try {
        const userId = req.user.id;

        const query = `
            UPDATE notifications 
            SET is_read = TRUE 
            WHERE user_id = $1 AND is_read = FALSE
        `;

        await db.query(query, [userId]);

        res.json({ message: 'All personal notifications marked as read' });
    } catch (err) {
        console.error('Error in markAllNotificationsAsRead:', err);
        res.status(500).json({ error: 'Server error marking all notifications as read' });
    }
};

// @desc    Create a global broadcast notification (Admin Only)
// @route   POST /api/admin/notifications/broadcast
// @access  Private/Admin
const broadcastNotification = async (req, res) => {
    try {
        const { title, message, type } = req.body;

        if (!title || !message) {
            return res.status(400).json({ error: 'Title and message are required' });
        }

        const query = `
            INSERT INTO notifications (user_id, title, message, type)
            VALUES (NULL, $1, $2, $3)
            RETURNING *
        `;

        const { rows } = await db.query(query, [title, message, type || 'info']);

        res.status(201).json({
            message: 'Broadcast notification sent successfully',
            notification: rows[0]
        });
    } catch (err) {
        console.error('Error in broadcastNotification:', err);
        res.status(500).json({ error: 'Server error broadcasting notification' });
    }
};

// @desc    Internal Helper: Create a notification directly from backend logic
const createUserNotification = async (userId, title, message, type = 'info') => {
    try {
        const query = `
            INSERT INTO notifications (user_id, title, message, type)
            VALUES ($1, $2, $3, $4)
            RETURNING *
        `;
        const { rows } = await db.query(query, [userId, title, message, type]);
        return rows[0];
    } catch (err) {
        console.error('Error in createUserNotification:', err);
        return null; // Fail silently to not break main flow
    }
};

module.exports = {
    getNotifications,
    markNotificationAsRead,
    markAllNotificationsAsRead,
    broadcastNotification,
    createUserNotification,
    deleteNotification
};
