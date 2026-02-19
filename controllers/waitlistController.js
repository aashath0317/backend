const pool = require('../db');
const sendEmail = require('../utils/sendEmail');
const { getWaitlistConfirmationEmailHtml } = require('../utils/emailTemplates');

// @desc    Join the waitlist
// @route   POST /api/waitlist/join
// @access  Public
const joinWaitlist = async (req, res) => {
    const { email } = req.body;

    if (!email) {
        return res.status(400).json({ message: 'Email is required' });
    }

    try {
        // 1. Check if email already exists
        const existing = await pool.query('SELECT * FROM waitlist WHERE email = $1', [email]);
        if (existing.rows.length > 0) {
            return res.status(400).json({ message: 'You are already on the waitlist!' });
        }

        // 2. Add to database
        await pool.query('INSERT INTO waitlist (email) VALUES ($1)', [email]);

        // 3. Send confirmation email
        try {
            const html = getWaitlistConfirmationEmailHtml(email);
            await sendEmail({
                email,
                subject: 'You are on the Fydblock Waitlist!',
                message: html
            });
        } catch (emailErr) {
            console.error('Waitlist email failed:', emailErr.message);
            // Don't fail the request, just log it
        }

        res.status(201).json({ message: 'Successfully joined the waitlist!' });

    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Server error' });
    }
};

// @desc    Get all waitlist users
// @route   GET /api/waitlist
// @access  Private (Admin)
const getWaitlist = async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM waitlist ORDER BY created_at DESC');
        res.json(result.rows);
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Server error' });
    }
};

// @desc    Notify all waitlist users
// @route   POST /api/waitlist/notify
// @access  Private (Admin)
const notifyWaitlist = async (req, res) => {
    const { subject, message } = req.body;

    if (!subject || !message) {
        return res.status(400).json({ message: 'Subject and message are required' });
    }

    try {
        const result = await pool.query('SELECT email FROM waitlist');
        const emails = result.rows.map(row => row.email);

        if (emails.length === 0) {
            return res.status(400).json({ message: 'No users in waitlist' });
        }

        const { getGeneralNotificationEmailHtml } = require('../utils/emailTemplates');
        const html = getGeneralNotificationEmailHtml(message);

        // Send emails in parallel (consider using a queue for large lists in production)
        const emailPromises = emails.map(email =>
            sendEmail({
                email,
                subject: subject,
                message: html
            }).catch(err => console.error(`Failed to send to ${email}:`, err.message))
        );

        await Promise.all(emailPromises);

        res.json({ message: `Notification sent to ${emails.length} users` });

    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Server error' });
    }
};

module.exports = {
    joinWaitlist,
    getWaitlist,
    notifyWaitlist
};
