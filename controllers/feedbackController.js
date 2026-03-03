const pool = require('../db');
const sendEmail = require('../utils/sendEmail');
const { getFeedbackReceivedEmailHtml, getFeedbackUpdatedEmailHtml, getNewReplyEmailHtml } = require('../utils/emailTemplates');

// @desc    Submit new feedback
// @route   POST /api/user/feedback
// @access  Private
const submitFeedback = async (req, res) => {
    const { type, rating, title, description } = req.body;
    const userId = req.user.id;

    if (!type || !title || !description) {
        return res.status(400).json({ message: 'Type, title, and description are required' });
    }

    try {
        const newFeedback = await pool.query(
            `INSERT INTO feedbacks (user_id, type, rating, title, description, status) 
             VALUES ($1, $2, $3, $4, $5, 'Under Review') RETURNING *`,
            [userId, type, rating || 0, title, description]
        );

        // Send email
        try {
            const userRes = await pool.query('SELECT email, full_name FROM users WHERE id = $1', [userId]);
            if (userRes.rows.length > 0) {
                const user = userRes.rows[0];
                await sendEmail({
                    email: user.email,
                    subject: `Feedback Received: ${title}`,
                    message: getFeedbackReceivedEmailHtml(user.full_name, title)
                });
            }
        } catch (emailErr) {
            console.error('Failed to send feedback received email:', emailErr.message);
        }

        res.status(201).json(newFeedback.rows[0]);
    } catch (err) {
        console.error(err.message);
        res.status(500).send('Server Error');
    }
};

// @desc    Get logged in user's feedback
// @route   GET /api/user/feedback
// @access  Private
const getUserFeedback = async (req, res) => {
    const userId = req.user.id;

    try {
        const feedbacks = await pool.query(
            `SELECT * FROM feedbacks WHERE user_id = $1 ORDER BY created_at DESC`,
            [userId]
        );

        res.json(feedbacks.rows);
    } catch (err) {
        console.error(err.message);
        res.status(500).send('Server Error');
    }
};

// @desc    Get all feedback (Admin)
// @route   GET /api/admin/feedback
// @access  Private/Admin
const getAllFeedback = async (req, res) => {
    try {
        const feedbacks = await pool.query(`
            SELECT f.*, u.email, u.full_name 
            FROM feedbacks f
            LEFT JOIN users u ON f.user_id = u.id
            ORDER BY f.created_at DESC
        `);

        res.json(feedbacks.rows);
    } catch (err) {
        console.error(err.message);
        res.status(500).send('Server Error');
    }
};

// @desc    Update feedback status (Admin)
// @route   PUT /api/admin/feedback/:id/status
// @access  Private/Admin
const updateFeedbackStatus = async (req, res) => {
    const { status } = req.body;
    const feedbackId = req.params.id;

    if (!status) {
        return res.status(400).json({ message: 'Status is required' });
    }

    try {
        const updatedFeedback = await pool.query(
            `UPDATE feedbacks 
             SET status = $1, updated_at = CURRENT_TIMESTAMP 
             WHERE id = $2 RETURNING *`,
            [status, feedbackId]
        );

        if (updatedFeedback.rows.length === 0) {
            return res.status(404).json({ message: 'Feedback not found' });
        }

        // Send Email
        try {
            const ticket = updatedFeedback.rows[0];
            const userRes = await pool.query('SELECT email, full_name FROM users WHERE id = $1', [ticket.user_id]);
            if (userRes.rows.length > 0) {
                const user = userRes.rows[0];
                await sendEmail({
                    email: user.email,
                    subject: `Ticket Update: ${ticket.title}`,
                    message: getFeedbackUpdatedEmailHtml(user.full_name, ticket.title, status)
                });
            }
        } catch (emailErr) {
            console.error('Failed to send ticket update email:', emailErr.message);
        }

        res.json(updatedFeedback.rows[0]);
    } catch (err) {
        console.error(err.message);
        res.status(500).send('Server Error');
    }
};

// @desc    Get replies for a specific feedback ticket
// @route   GET /api/user/feedback/:id/replies OR GET /api/admin/feedback/:id/replies
// @access  Private
const getFeedbackReplies = async (req, res) => {
    const feedbackId = req.params.id;
    const userId = req.user.id;
    const userRole = req.user.role; // Assuming `protect` or `admin` middleware attaches role

    try {
        // Security check: Only admin, or the ticket owner can view it
        if (userRole !== 'admin') {
            const ticketRes = await pool.query('SELECT user_id FROM feedbacks WHERE id = $1', [feedbackId]);
            if (ticketRes.rows.length === 0) {
                return res.status(404).json({ message: 'Ticket not found' });
            }
            if (ticketRes.rows[0].user_id !== userId) {
                return res.status(403).json({ message: 'Not authorized to view this ticket' });
            }
        }

        const replies = await pool.query(`
            SELECT r.*, u.full_name, u.email, u.role as sender_role 
            FROM feedback_replies r
            LEFT JOIN users u ON r.sender_id = u.id
            WHERE r.feedback_id = $1
            ORDER BY r.created_at ASC
        `, [feedbackId]);

        res.json(replies.rows);
    } catch (err) {
        console.error('Error fetching replies:', err.message);
        res.status(500).send('Server Error');
    }
};

// @desc    Add a reply to a feedback ticket
// @route   POST /api/user/feedback/:id/replies OR POST /api/admin/feedback/:id/replies
// @access  Private
const addFeedbackReply = async (req, res) => {
    const feedbackId = req.params.id;
    const userId = req.user.id;
    const userRole = req.user.role;
    const { message } = req.body;

    // Check if an image was uploaded via Multer
    const attachmentUrl = req.file ? `/uploads/${req.file.filename}` : null;

    if (!message && !attachmentUrl) {
        return res.status(400).json({ message: 'Message or attachment is required' });
    }

    try {
        // Validation check
        const ticketRes = await pool.query('SELECT user_id, title FROM feedbacks WHERE id = $1', [feedbackId]);
        if (ticketRes.rows.length === 0) {
            return res.status(404).json({ message: 'Ticket not found' });
        }

        const ticket = ticketRes.rows[0];

        if (userRole !== 'admin' && ticket.user_id !== userId) {
            return res.status(403).json({ message: 'Not authorized to reply to this ticket' });
        }

        // Insert Reply
        const newReply = await pool.query(`
            INSERT INTO feedback_replies (feedback_id, sender_id, message, attachment_url)
            VALUES ($1, $2, $3, $4) RETURNING *
        `, [feedbackId, userId, message || '', attachmentUrl]);

        // Fetch back joined data to return cleanly
        const joinedReplyRes = await pool.query(`
            SELECT r.*, u.full_name, u.email, u.role as sender_role 
            FROM feedback_replies r
            LEFT JOIN users u ON r.sender_id = u.id
            WHERE r.id = $1
        `, [newReply.rows[0].id]);

        // Send Email logic: if admin replied, notify the end-user.
        if (userRole === 'admin') {
            try {
                const userQuery = await pool.query('SELECT email, full_name FROM users WHERE id = $1', [ticket.user_id]);
                if (userQuery.rows.length > 0) {
                    const recipient = userQuery.rows[0];
                    await sendEmail({
                        email: recipient.email,
                        subject: `New Reply on Ticket: ${ticket.title}`,
                        message: getNewReplyEmailHtml(recipient.full_name, ticket.title, message)
                    });
                }
            } catch (emailErr) {
                console.error('Failed to send reply email notification:', emailErr.message);
            }
        }

        res.status(201).json(joinedReplyRes.rows[0]);
    } catch (err) {
        console.error('Error adding reply:', err.message);
        res.status(500).send('Server Error');
    }
};

module.exports = {
    submitFeedback,
    getUserFeedback,
    getAllFeedback,
    updateFeedbackStatus,
    getFeedbackReplies,
    addFeedbackReply
};
