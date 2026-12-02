// middleware/authMiddleware.js
const jwt = require('jsonwebtoken');
const pool = require('../db');

const protect = async (req, res, next) => {
    let token;

    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
        try {
            // Get token from header
            token = req.headers.authorization.split(' ')[1];

            // Verify token
            const decoded = jwt.verify(token, process.env.JWT_SECRET);
            
            // Check if user exists and is active
            const userRes = await pool.query('SELECT is_active FROM users WHERE id = $1', [decoded.id]);
            if (userRes.rows.length === 0) {
                return res.status(401).json({ message: 'User not found or deleted' });
            }
            if (userRes.rows[0].is_active === false) {
                return res.status(403).json({ message: 'Account is suspended. Access denied.' });
            }

            // Add user ID to request object
            req.user = { id: decoded.id, sessionId: decoded.sessionId };

            // Check token age and refresh if > 24 hours (86400 seconds)
            const now = Math.floor(Date.now() / 1000);
            if (decoded.iat && (now - decoded.iat) > 86400) {
                const refreshedToken = jwt.sign(
                    { id: decoded.id, sessionId: decoded.sessionId },
                    process.env.JWT_SECRET,
                    { expiresIn: '7d' }
                );
                // Expose header so frontend can read it
                res.setHeader('Access-Control-Expose-Headers', 'x-new-token');
                res.setHeader('x-new-token', refreshedToken);
            }

            next();
        } catch (error) {
            console.error(error);
            res.status(401).json({ message: 'Not authorized, token failed' });
        }
    }

    if (!token) {
        res.status(401).json({ message: 'Not authorized, no token' });
    }
};

const protectVerified = async (req, res, next) => {
    let token;

    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
        try {
            // Get token from header
            token = req.headers.authorization.split(' ')[1];

            // Verify token
            const decoded = jwt.verify(token, process.env.JWT_SECRET);

            // Fetch user to check email verification status and suspension
            const result = await pool.query('SELECT is_verified, password_changed_at, is_active, (password IS NOT NULL) AS has_password FROM users WHERE id = $1', [decoded.id]);

            if (result.rows.length === 0) {
                return res.status(401).json({ message: 'User not found or deleted' });
            }
            
            // Check if account is suspended
            if (result.rows[0].is_active === false) {
                return res.status(403).json({ message: 'Account is suspended. Access denied.' });
            }

            if (!result.rows[0].is_verified) {
                return res.status(403).json({ message: 'Not authorized, email unverified', requires_device_verification: true });
            }
            
            // Password expiration check (skipped for social-login users who have no password to change)
            const passwordChangedAt = result.rows[0].password_changed_at;
            if (result.rows[0].has_password && passwordChangedAt &&(Date.now() - new Date(passwordChangedAt).getTime()) > 90 * 24 * 60 * 60 * 1000) {
                // Allow them to change password, but block other actions
                if (!req.originalUrl || !req.originalUrl.includes('change-password')) {
                    return res.status(403).json({ message: 'Password has expired. Please change your password.', password_expired: true });
                }
            }

            // Fetch session to check device verification status, if sessionId is in token
            if (decoded.sessionId) {
                const sessionResult = await pool.query('SELECT is_verified FROM user_sessions WHERE id = $1', [decoded.sessionId]);
                if (sessionResult.rows.length === 0 || !sessionResult.rows[0].is_verified) {
                    return res.status(403).json({ message: 'Not authorized, device unverified', requires_device_verification: true });
                }
            }

            // Add user ID and session to request object
            req.user = { id: decoded.id, sessionId: decoded.sessionId };

            // Check token age and refresh if > 24 hours (86400 seconds)
            const now = Math.floor(Date.now() / 1000);
            if (decoded.iat && (now - decoded.iat) > 86400) {
                const refreshedToken = jwt.sign(
                    { id: decoded.id, sessionId: decoded.sessionId },
                    process.env.JWT_SECRET,
                    { expiresIn: '7d' }
                );
                // Expose header so frontend can read it
                res.setHeader('Access-Control-Expose-Headers', 'x-new-token');
                res.setHeader('x-new-token', refreshedToken);
            }

            next();
        } catch (error) {
            console.error(error);
            return res.status(401).json({ message: 'Not authorized, token failed' });
        }
    }

    if (!token) {
        return res.status(401).json({ message: 'Not authorized, no token' });
    }
};

const admin = async (req, res, next) => {
    if (req.user && req.user.id) {
        try {
            // We need to fetch the user to check the role because protect only sets req.user.id
            const result = await pool.query('SELECT role FROM users WHERE id = $1', [req.user.id]);

            if (result.rows.length > 0 && result.rows[0].role === 'admin') {
                next();
            } else {
                res.status(401).json({ message: 'Not authorized as an admin' });
            }
        } catch (error) {
            console.error(error);
            res.status(500).json({ message: 'Server error checking admin role' });
        }
    } else {
        res.status(401).json({ message: 'Not authorized as an admin' });
    }
};

module.exports = { protect, protectVerified, admin };
