const pool = require('../db');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const sendEmail = require('../utils/sendEmail');
const { logAudit, getRequestMeta } = require('../utils/auditLogger');
const { getWelcomeEmailHtml, getPasswordResetEmailHtml, getNewLoginEmailHtml } = require('../utils/emailTemplates');
const speakeasy = require('speakeasy'); // Added speakeasy import

const { OAuth2Client } = require('google-auth-library');
const client = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

// Helper for Password Complexity Validation
const validatePasswordComplexity = (password) => {
    if (!password || password.length < 8) return false;
    const hasUpperCase = /[A-Z]/.test(password);
    const hasLowerCase = /[a-z]/.test(password);
    const hasNumbers = /\d/.test(password);
    const hasSpecialChars = /[!@#$%^&*(),.?":{}|<>]/.test(password);
    return hasUpperCase && hasLowerCase && hasNumbers && hasSpecialChars;
};

// Helper to generate random code (kept for future use)
// Helper to generate distinct slug
const generateUniqueSlug = async (baseName) => {
    let slug = baseName.toLowerCase().replace(/[^a-z0-9]/g, '');
    let counter = 1;
    let isUnique = false;
    let finalSlug = slug;

    while (!isUnique) {
        const check = await pool.query('SELECT slug FROM users WHERE slug = $1', [finalSlug]);
        if (check.rows.length === 0) {
            isUnique = true;
        } else {
            finalSlug = `${slug}_${counter}`;
            counter++;
        }
    }
    return finalSlug;
};

// --- SESSION LOGGING HELPER ---
const logSession = async (req, userId) => {
    try {
        const userAgent = req.headers['user-agent'] || 'Unknown';
        const ipAddress = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'Unknown';

        // Simple UA Parsing
        let browser = 'Unknown';
        let os = 'Unknown';
        let deviceType = 'Desktop';
        let deviceName = '';

        if (userAgent.includes('Firefox')) browser = 'Firefox';
        else if (userAgent.includes('Chrome')) browser = 'Chrome';
        else if (userAgent.includes('Safari')) browser = 'Safari';
        else if (userAgent.includes('Edge')) browser = 'Edge';

        if (userAgent.includes('Windows')) { os = 'Windows'; deviceName = 'PC'; }
        else if (userAgent.includes('Macintosh')) { os = 'macOS'; deviceName = 'Mac'; }
        else if (userAgent.includes('Linux') && !userAgent.includes('Android')) { os = 'Linux'; deviceName = 'PC'; }
        else if (userAgent.includes('Android')) {
            os = 'Android';
            deviceType = 'Mobile';
            const match = userAgent.match(/Android[^;]*; ([^;)]+)(?:\s+Build|\))/);
            deviceName = (match && match[1]) ? match[1].trim() : 'Device';
        }
        else if (userAgent.includes('iPhone')) { os = 'iOS'; deviceType = 'Mobile'; deviceName = 'iPhone'; }
        else if (userAgent.includes('iPad')) { os = 'iOS'; deviceType = 'Mobile'; deviceName = 'iPad'; }

        const displayOs = deviceName ? `${os} (${deviceName})` : os;

        // Check for existing active session from the same device and IP
        const existingSessionRes = await pool.query(
            `SELECT id, last_active, is_verified FROM user_sessions 
             WHERE user_id = $1 AND ip_address = $2 AND is_active = true
             ORDER BY last_active DESC LIMIT 1`,
            [userId, ipAddress]
        );

        const now = new Date();
        const sevenDaysAgo = new Date(now.getTime() - (7 * 24 * 60 * 60 * 1000));

        if (existingSessionRes.rows.length > 0) {
            const existingSession = existingSessionRes.rows[0];
            const lastActiveDate = new Date(existingSession.last_active);

            if (lastActiveDate > sevenDaysAgo) {
                // Session is active and within 7 days -> Update last_active and avoid duplicate
                await pool.query(
                    `UPDATE user_sessions SET last_active = CURRENT_TIMESTAMP, ip_address = $1, user_agent = $2 WHERE id = $3`,
                    [ipAddress, userAgent, existingSession.id]
                );
                return {
                    sessionId: existingSession.id,
                    isNewDevice: false,
                    isVerified: existingSession.is_verified,
                    device: `${os} - ${browser}`,
                    ip: ipAddress
                };
            } else {
                // Session is older than 7 days -> Expire it
                await pool.query(
                    `UPDATE user_sessions SET is_active = false WHERE id = $1`,
                    [existingSession.id]
                );
            }
        }

        // Create a new session
        const newSessionId = crypto.randomBytes(16).toString('hex');
        const sessionRes = await pool.query(
            `INSERT INTO user_sessions (user_id, session_id, ip_address, user_agent, device_type, browser, os, last_active, is_verified) 
             VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP, false) RETURNING id`,
            [userId, newSessionId, ipAddress, userAgent, deviceType, browser, displayOs]
        );

        return {
            sessionId: sessionRes.rows[0].id,
            isNewDevice: true,
            isVerified: false,
            device: `${displayOs} - ${browser}`,
            ip: ipAddress
        };

    } catch (err) {
        console.error("Session Log Error:", err.message);
        return { sessionId: null, isNewDevice: false, device: 'Unknown', ip: 'Unknown' };
    }
};

// Helper to send verification email
const sendVerificationEmail = async (email, code, name = 'Trader') => {
    const welcomeHtml = getWelcomeEmailHtml(name, code);
    await sendEmail({
        email: email,
        subject: 'Verify your Fydblock Email',
        message: welcomeHtml
    });
};

// Helper to send device verification email
const sendDeviceVerificationEmail = async (email, code, sessionInfo, name = 'Trader') => {
    const welcomeHtml = getWelcomeEmailHtml(name, code); // Reusing welcome template for code
    await sendEmail({
        email: email,
        subject: 'New Device Verification - Fydblock',
        message: welcomeHtml
    });
};

// 1. REGISTER USER
const register = async (req, res) => {
    const { email, password, first_name, last_name, referral_code } = req.body;
    console.log(`[Register] Attempting register for ${email}. Referral Code: ${referral_code}`);

    try {
        // Check if user exists
        const userCheck = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
        if (userCheck.rows.length > 0) {
            return res.status(400).json({ message: 'User already exists' });
        }

        // Validate Password Complexity
        if (!validatePasswordComplexity(password)) {
            return res.status(400).json({ message: 'Password must be at least 8 characters long and include an uppercase letter, a lowercase letter, a number, and a special character.' });
        }

        // Hash password
        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(password, salt);

        // Generate Slug
        let baseSlug = 'user';
        if (first_name) baseSlug = first_name;
        else if (last_name) baseSlug = last_name;
        else if (email) baseSlug = email.split('@')[0];

        // Refined Logic based on requirements
        let slugCandidate = '';
        if (first_name) slugCandidate = first_name;
        else if (last_name) slugCandidate = last_name;
        else slugCandidate = email.split('@')[0]; // Fallback

        const slug = await generateUniqueSlug(slugCandidate);

        // Handle Referral
        let referredBy = null;
        if (referral_code) {
            const cleanCode = referral_code.trim();
            console.log(`[Register] Looking for referrer with slug: '${cleanCode}'`);
            const referrerRes = await pool.query('SELECT id FROM users WHERE slug = $1', [cleanCode]);
            if (referrerRes.rows.length > 0) {
                referredBy = referrerRes.rows[0].id;
                console.log(`[Register] Found Referrer ID: ${referredBy}`);
            } else {
                console.warn(`[Register] Referrer NOT FOUND for slug: '${cleanCode}'`);
            }
        }

        // Insert into DB
        const newUser = await pool.query(
            'INSERT INTO users (email, password, slug, full_name, referred_by, password_changed_at, last_login_at) VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) RETURNING id, email, role, slug',
            [email, hashedPassword, slug, `${first_name || ''} ${last_name || ''}`.trim(), referredBy]
        );

        // Add to password history
        await pool.query(
            'INSERT INTO password_history (user_id, password_hash) VALUES ($1, $2)',
            [newUser.rows[0].id, hashedPassword]
        );

        // Audit log: user registered
        const meta = getRequestMeta(req);
        logAudit({ userId: newUser.rows[0].id, action: 'REGISTER', entity: 'user', entityId: newUser.rows[0].id, details: { email }, ipAddress: meta.ipAddress, userAgent: meta.userAgent });

        // Generate Verification Code (6 Digits)
        const verificationCode = Math.floor(100000 + Math.random() * 900000).toString();

        // Update user with verification token (storing code in same column)
        await pool.query('UPDATE users SET verification_token = $1, is_verified = FALSE WHERE id = $2', [verificationCode, newUser.rows[0].id]);

        // Send Welcome / Verification Email (Async - don't block response)
        try {
            const name = first_name || 'Trader';
            console.log(`[Register] Sending verification email to ${email}`);
            await sendVerificationEmail(email, verificationCode, name);

        } catch (emailErr) {
            console.error('[Register] Failed to send verification email:', emailErr.message);
        }

        // Log session using the existing req so we can track origin
        const sessionInfo = await logSession(req, newUser.rows[0].id);

        // Generate Token WITH sessionId included
        const token = jwt.sign({ id: newUser.rows[0].id, sessionId: sessionInfo.sessionId }, process.env.JWT_SECRET, { expiresIn: '7d' });

        res.json({
            token,
            sessionId: sessionInfo.sessionId,
            user: {
                id: newUser.rows[0].id,
                email: newUser.rows[0].email,
                role: newUser.rows[0].role,
                slug: newUser.rows[0].slug
            }
        });

    } catch (err) {
        console.error(err.message);
        res.status(500).send('Server Error');
    }
};

// 2. LOGIN USER
const login = async (req, res) => {
    const { email, password } = req.body;

    try {
        // Check user
        const user = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
        if (user.rows.length === 0) {
            return res.status(400).json({ message: 'Invalid Credentials' });
        }

        const userData = user.rows[0];

        // Check if account is active (inactive 90 days or explicitly disabled)
        if (userData.is_active === false) {
            return res.status(403).json({ message: 'Account disabled due to inactivity. Please contact support.' });
        }
        
        // Inactive 90 days check
        if (userData.last_login_at && (Date.now() - new Date(userData.last_login_at).getTime()) > 90 * 24 * 60 * 60 * 1000) {
             await pool.query('UPDATE users SET is_active = FALSE WHERE id = $1', [userData.id]);
             return res.status(403).json({ message: 'Account disabled due to inactivity. Please contact support.' });
        }

        // Check if account is locked
        if (userData.lockout_until && new Date(userData.lockout_until) > new Date()) {
            return res.status(403).json({ message: 'Account is temporarily locked due to too many failed attempts. Please try again later.' });
        }

        // Check password
        const validPassword = await bcrypt.compare(password, userData.password);
        if (!validPassword) {
            const newAttempts = (userData.failed_login_attempts || 0) + 1;
            if (newAttempts >= 5) {
                await pool.query(
                    "UPDATE users SET failed_login_attempts = $1, lockout_until = NOW() + INTERVAL '15 minutes' WHERE id = $2",
                    [newAttempts, userData.id]
                );
                const lockMeta = getRequestMeta(req);
                logAudit({ userId: userData.id, action: 'ACCOUNT_LOCKED', entity: 'user', entityId: userData.id, details: { reason: 'Too many failed attempts', attempts: newAttempts }, ipAddress: lockMeta.ipAddress, userAgent: lockMeta.userAgent });
                return res.status(403).json({ message: 'Account locked due to too many failed attempts. Please try again in 15 minutes.' });
            } else {
                await pool.query(
                    'UPDATE users SET failed_login_attempts = $1 WHERE id = $2',
                    [newAttempts, userData.id]
                );
                const failMeta = getRequestMeta(req);
                logAudit({ userId: userData.id, action: 'LOGIN_FAILED', entity: 'user', entityId: userData.id, details: { attempts: newAttempts }, ipAddress: failMeta.ipAddress, userAgent: failMeta.userAgent });
                return res.status(400).json({ message: 'Invalid Credentials' });
            }
        }

        // Reset failed attempts on successful login
        if (userData.failed_login_attempts > 0 || userData.lockout_until) {
            await pool.query(
                'UPDATE users SET failed_login_attempts = 0, lockout_until = NULL WHERE id = $1',
                [userData.id]
            );
        }

        // Update last login
        await pool.query('UPDATE users SET last_login_at = CURRENT_TIMESTAMP WHERE id = $1', [userData.id]);

        // We use userData.id below instead of user.rows[0].id to keep it simple, but let's re-assign to keep rest of code working
        user.rows[0] = userData;

        // Password expiration check (90 days)
        const isPasswordExpired = !!(userData.password_changed_at && 
            (Date.now() - new Date(userData.password_changed_at).getTime()) > 90 * 24 * 60 * 60 * 1000);

        // Log session FIRST to determine if this is a remembered device
        const sessionInfo = await logSession(req, user.rows[0].id);

        // Check if 2FA is enabled
        const is2FAEnabled = user.rows[0].is_two_factor_enabled;

        // If 2FA is enabled AND this is NOT a remembered device, prompt for 2FA
        if (is2FAEnabled && !sessionInfo.isVerified) {
            const tempToken = jwt.sign({ tempId: user.rows[0].id }, process.env.JWT_SECRET, { expiresIn: '10m' });
            return res.json({ requires2FA: true, tempToken });
        }

        // Check if verified
        const isVerified = user.rows[0].is_verified;

        // Generate Token WITH sessionId included
        const token = jwt.sign({ id: user.rows[0].id, sessionId: sessionInfo.sessionId }, process.env.JWT_SECRET, { expiresIn: '7d' });

        // If NOT verified, send a fresh code so they can verify immediately
        if (!isVerified) {
            const verificationCode = Math.floor(100000 + Math.random() * 900000).toString();
            await pool.query('UPDATE users SET verification_token = $1 WHERE id = $2', [verificationCode, user.rows[0].id]);

            try {
                const name = user.rows[0].first_name || user.rows[0].slug || 'Trader';
                await sendVerificationEmail(email, verificationCode, name);
            } catch (emailErr) {
                console.error('[Login] Failed to send verification email:', emailErr.message);
            }
        } else if (!sessionInfo.isVerified) {
            // Already verified, but this is a NEW DEVICE -> send device verification code
            const verificationCode = Math.floor(100000 + Math.random() * 900000).toString();
            await pool.query(
                'UPDATE user_sessions SET verification_code = $1, verification_expires_at = NOW() + INTERVAL \'15 minutes\' WHERE id = $2',
                [verificationCode, sessionInfo.sessionId]
            );

            try {
                const name = user.rows[0].first_name || user.rows[0].slug || 'Trader';
                await sendDeviceVerificationEmail(email, verificationCode, sessionInfo, name);
            } catch (emailErr) {
                console.error('[Login] Failed to send device verification email:', emailErr.message);
            }

            return res.json({
                token,
                requires_device_verification: true,
                sessionId: sessionInfo.sessionId,
                password_expired: isPasswordExpired,
                user: {
                    id: user.rows[0].id,
                    email: user.rows[0].email,
                    role: user.rows[0].role,
                    slug: user.rows[0].slug,
                    is_verified: true
                }
            });
        }

        // Audit log: successful login
        const loginMeta = getRequestMeta(req);
        logAudit({ userId: user.rows[0].id, action: 'LOGIN_SUCCESS', entity: 'user', entityId: user.rows[0].id, details: { email: user.rows[0].email }, ipAddress: loginMeta.ipAddress, userAgent: loginMeta.userAgent });

        res.json({
            token,
            sessionId: sessionInfo.sessionId,
            password_expired: isPasswordExpired,
            user: {
                id: user.rows[0].id,
                email: user.rows[0].email,
                role: user.rows[0].role,
                slug: user.rows[0].slug,
                is_verified: user.rows[0].is_verified
            }
        });

    } catch (err) {
        console.error(err.message);
        res.status(500).send('Server Error');
    }
};

// 3. GOOGLE LOGIN/REGISTER
const googleAuth = async (req, res) => {
    const { token, referral_code } = req.body;

    try {
        // Verify the token
        const response = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
            headers: { Authorization: `Bearer ${token}` }
        });
        const googleUser = await response.json();

        if (!googleUser.email_verified) {
            return res.status(400).json({ message: 'Google account not verified' });
        }

        const { email, sub: googleId, given_name, family_name, name } = googleUser;

        // Check if user exists
        const userCheck = await pool.query('SELECT * FROM users WHERE email = $1', [email]);

        let userId;
        let role = 'user';
        let slug;
        let is2FAEnabled = false; // Default for new users or if not found

        if (userCheck.rows.length > 0) {
            // User exists
            userId = userCheck.rows[0].id;
            role = userCheck.rows[0].role;
            slug = userCheck.rows[0].slug;
            is2FAEnabled = userCheck.rows[0].is_two_factor_enabled;

            if (!userCheck.rows[0].google_id) {
                await pool.query('UPDATE users SET google_id = $1 WHERE id = $2', [googleId, userId]);
            }

            // Backfill slug if missing (for existing users)
            if (!slug) {
                const base = given_name || family_name || email.split('@')[0];
                slug = await generateUniqueSlug(base);
                await pool.query('UPDATE users SET slug = $1 WHERE id = $2', [slug, userId]);
            }

        } else {
            // Create new user
            const base = given_name || family_name || email.split('@')[0];
            slug = await generateUniqueSlug(base);

            // Handle Referral
            let referredBy = null;
            if (referral_code) {
                const referrerRes = await pool.query('SELECT id FROM users WHERE slug = $1', [referral_code]);
                if (referrerRes.rows.length > 0) {
                    referredBy = referrerRes.rows[0].id;
                }
            }

            const newUser = await pool.query(
                'INSERT INTO users (email, google_id, slug, full_name, referred_by, is_verified) VALUES ($1, $2, $3, $4, $5, TRUE) RETURNING id', // Google users are considered verified
                [email, googleId, slug, name, referredBy]
            );
            userId = newUser.rows[0].id;
            // is2FAEnabled remains false for new users
        }

        // Log session FIRST to determine if this is a remembered device
        const sessionInfo = await logSession(req, userId);

        // If 2FA is enabled AND this is NOT a remembered device, prompt for 2FA
        if (is2FAEnabled && !sessionInfo.isVerified) {
            const tempToken = jwt.sign({ tempId: userId }, process.env.JWT_SECRET, { expiresIn: '10m' });
            return res.json({ requires2FA: true, tempToken });
        }

        const appToken = jwt.sign({ id: userId, sessionId: sessionInfo.sessionId }, process.env.JWT_SECRET, { expiresIn: '7d' });

        // Device Verification logic for Google Auth
        if (!sessionInfo.isVerified) {
            const verificationCode = Math.floor(100000 + Math.random() * 900000).toString();
            
            await pool.query(
                'UPDATE user_sessions SET verification_code = $1, verification_expires_at = NOW() + INTERVAL \'15 minutes\' WHERE id = $2',
                [verificationCode, sessionInfo.sessionId]
            );

            try {
                await sendDeviceVerificationEmail(email, verificationCode, sessionInfo, name || email);
            } catch (emailErr) {
                console.error('[GoogleAuth] Failed to send device verification email:', emailErr.message);
            }

            return res.json({
                token: appToken,
                requires_device_verification: true,
                sessionId: sessionInfo.sessionId,
                user: {
                    id: userId,
                    email,
                    role,
                    slug,
                    is_verified: true
                }
            });
        }

        res.json({
            token: appToken,
            sessionId: sessionInfo.sessionId,
            user: {
                id: userId,
                email,
                role,
                slug,
                is_verified: true
            }
        });

    } catch (err) {
        console.error(err.message);
        res.status(500).send('Google Auth Error');
    }
};

// 4. FORGOT PASSWORD
const forgotPassword = async (req, res) => {
    const { email } = req.body;

    try {
        // 1. Get user based on POSTed email
        const user = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
        if (user.rows.length === 0) {
            return res.status(404).json({ message: 'User not found' });
        }

        // 2. Generate the random reset token
        const resetToken = crypto.randomBytes(32).toString('hex');

        // 3. Hash it and set to reset_password_token field in DB
        // hash using sha256
        const hashedToken = crypto.createHash('sha256').update(resetToken).digest('hex');

        // Expires in 1 hour
        // Note: We need to store BIGINT or TIMESTAMP. Let's assume BIGINT for now as per plan, 
        // or usage of CURRENT_TIMESTAMP + interval. 
        // JS Date.now() + 1 hour = milliseconds.
        const expires = Date.now() + 3600000;

        // Update user
        await pool.query(
            'UPDATE users SET reset_password_token = $1, reset_password_expires = $2 WHERE email = $3',
            [hashedToken, expires, email]
        );

        // 4. Send it to user's email
        // Logic for reset URL
        // const resetUrl = `${req.protocol}://${req.get('host')}/reset-password/${resetToken}`;
        // BUT we need frontend URL. Typically this comes from env or we assume localhost/production url.
        // Let's use a standard construct or env.
        const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
        const resetUrl = `${frontendUrl}/reset-password/${resetToken}`;


        const message = getPasswordResetEmailHtml(resetUrl);


        try {
            await sendEmail({
                email: user.rows[0].email,
                subject: 'Password Reset Request',
                message
            });

            res.status(200).json({ status: 'success', message: 'Token sent to email!' });
        } catch (err) {
            // cleanup if email fails
            await pool.query(
                'UPDATE users SET reset_password_token = NULL, reset_password_expires = NULL WHERE email = $1',
                [email]
            );
            console.error('Email send error:', err);
            return res.status(500).json({ message: 'There was an error sending the email. Try again later!' });
        }

    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server Error' });
    }
};

// 5. RESET PASSWORD
const resetPassword = async (req, res) => {
    // 1. Get user based on token
    const hashedToken = crypto.createHash('sha256').update(req.params.token).digest('hex');

    try {
        // Find user with token and valid expiry
        // Note: Date.now() is ms. Ensure DB column is big enough or use timestamp comparison.
        // If 'reset_password_expires' is BIGINT (ms):
        const user = await pool.query(
            'SELECT * FROM users WHERE reset_password_token = $1 AND reset_password_expires > $2',
            [hashedToken, Date.now()]
        );

        if (user.rows.length === 0) {
            return res.status(400).json({ message: 'Token is invalid or has expired' });
        }

        // 2. Validate and Set new password
        if (!validatePasswordComplexity(req.body.password)) {
            return res.status(400).json({ message: 'Password must be at least 8 characters long and include an uppercase letter, a lowercase letter, a number, and a special character.' });
        }
        
        // Check password history (last 5)
        const historyRes = await pool.query(
            'SELECT password_hash FROM password_history WHERE user_id = $1 ORDER BY changed_at DESC LIMIT 5',
            [user.rows[0].id]
        );
        for (const row of historyRes.rows) {
            const historyMatch = await bcrypt.compare(req.body.password, row.password_hash);
            if (historyMatch) {
                return res.status(400).json({ message: 'You cannot reuse any of your last 5 passwords. Please choose a different password.' });
            }
        }

        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(req.body.password, salt);

        // 3. Update DB, clear reset fields
        await pool.query(
            'UPDATE users SET password = $1, reset_password_token = NULL, reset_password_expires = NULL, password_changed_at = CURRENT_TIMESTAMP WHERE id = $2',
            [hashedPassword, user.rows[0].id]
        );
        
        // Add to history and keep only 5
        await pool.query('INSERT INTO password_history (user_id, password_hash) VALUES ($1, $2)', [user.rows[0].id, hashedPassword]);
        await pool.query(`
            DELETE FROM password_history 
            WHERE id NOT IN (
                SELECT id FROM password_history WHERE user_id = $1 ORDER BY changed_at DESC LIMIT 5
            ) AND user_id = $1
        `, [user.rows[0].id]);

        // 4. Log user in? Or just send success.
        // Just send success, let them login.

        // Optional: Reset all exchange connections as per warning in UI? 
        // "Performing a password reset via email confirmation will reset the API connections..."
        // If that is a requirement:
        // await pool.query('DELETE FROM user_exchanges WHERE user_id = $1', [user.rows[0].id]);

        res.status(200).json({ status: 'success', message: 'Password Reset Successfully!' });

    } catch (err) {
        console.error(err);
        res.status(500).json({ message: 'Server Error' });
    }
};

// 6. VERIFY EMAIL
// 6. VERIFY EMAIL (OTP)
const verifyEmail = async (req, res) => {
    const { code } = req.body; // User enters code
    const userId = req.user.id; // From Bearer Token

    try {
        const userRes = await pool.query('SELECT full_name, slug, email, verification_token, is_verified FROM users WHERE id = $1', [userId]);

        if (userRes.rows.length === 0) {
            return res.status(404).json({ message: 'User not found' });
        }

        const user = userRes.rows[0];

        // Check if there's a pending device verification session
        const pendingSessionRes = await pool.query(
            `SELECT id, verification_code, verification_expires_at, ip_address, browser, os, device_type 
             FROM user_sessions 
             WHERE user_id = $1 AND is_active = true AND is_verified = false 
             ORDER BY created_at DESC LIMIT 1`,
            [userId]
        );

        const pendingSession = pendingSessionRes.rows.length > 0 ? pendingSessionRes.rows[0] : null;

        let isCodeValid = false;

        // Compare stored code
        // Note: verification_token column is holding the OTP code now
        if (!user.is_verified) {
            // Main email verification flow
            if (user.verification_token === code) {
                isCodeValid = true;
                await pool.query('UPDATE users SET is_verified = TRUE, verification_token = NULL WHERE id = $1', [userId]);
            }
        }

        if (!isCodeValid && pendingSession) {
            // Device verification flow
            const expiresAt = new Date(pendingSession.verification_expires_at);
            if (pendingSession.verification_code === code && expiresAt > new Date()) {
                isCodeValid = true;
            } else if (pendingSession.verification_code === code && expiresAt <= new Date()) {
                return res.status(400).json({ message: 'Verification code expired' });
            }
        }

        // Fallback: if no pending session found by generic query, try the specific session from JWT
        if (!isCodeValid && !pendingSession && req.user.sessionId) {
            const jwtSessionRes = await pool.query(
                `SELECT id, verification_code, verification_expires_at FROM user_sessions WHERE id = $1`,
                [req.user.sessionId]
            );
            if (jwtSessionRes.rows.length > 0) {
                const jwtSession = jwtSessionRes.rows[0];
                const expiresAt = new Date(jwtSession.verification_expires_at);
                if (jwtSession.verification_code === code && expiresAt > new Date()) {
                    isCodeValid = true;
                    pendingSession = jwtSession;
                }
            }
        }

        if (!isCodeValid) {
            return res.status(400).json({ message: 'Invalid verification code' });
        }


        // Mark the session verified if there is one
        if (pendingSession) {
            await pool.query(
                `UPDATE user_sessions SET is_verified = TRUE, verification_code = NULL, verification_expires_at = NULL WHERE id = $1`,
                [pendingSession.id]
            );

            const name = user.full_name || user.slug || 'Trader';
            const deviceString = `${pendingSession.os} - ${pendingSession.browser} (${pendingSession.device_type})`;

            const location = 'Unknown Location';
            const timeString = new Date().toLocaleString();

            const loginHtml = getNewLoginEmailHtml(name, deviceString, location, timeString, pendingSession.ip_address);

            try {
                await sendEmail({
                    email: user.email,
                    subject: 'New Login Detected - Fydblock',
                    message: loginHtml
                });
            } catch (emailErr) {
                console.error('[VerifyEmail] Failed to send new login notification email:', emailErr.message);
            }
        }

        res.json({ message: 'Email verified successfully', is_verified: true });
    } catch (err) {
        console.error("Verify Email Error:", err.message);
        res.status(500).send('Server Error');
    }
};

// 7. RESEND VERIFICATION CODE
const resendVerificationCode = async (req, res) => {
    const userId = req.user.id;
    try {
        const user = await pool.query('SELECT email, full_name, slug, is_verified FROM users WHERE id = $1', [userId]);
        if (user.rows.length === 0) return res.status(404).json({ message: 'User not found' });

        const { email, full_name, slug, is_verified } = user.rows[0];
        // Use full_name or slug or just 'Trader' for name
        const name = full_name || slug || 'Trader';

        // Generate New Code
        const verificationCode = Math.floor(100000 + Math.random() * 900000).toString();

        if (!is_verified) {
            // Update DB for account verification
            await pool.query('UPDATE users SET verification_token = $1 WHERE id = $2', [verificationCode, userId]);
            // Send Email
            await sendVerificationEmail(email, verificationCode, name);
        } else {
            // Device verification resend
            const pendingSessionRes = await pool.query(
                `SELECT id, ip_address, browser, os, device_type 
                 FROM user_sessions 
                 WHERE user_id = $1 AND is_active = true AND is_verified = false 
                 ORDER BY created_at DESC LIMIT 1`,
                [userId]
            );

            if (pendingSessionRes.rows.length > 0) {
                const pendingSession = pendingSessionRes.rows[0];
                await pool.query(
                    'UPDATE user_sessions SET verification_code = $1, verification_expires_at = NOW() + INTERVAL \'15 minutes\' WHERE id = $2',
                    [verificationCode, pendingSession.id]
                );
                await sendDeviceVerificationEmail(email, verificationCode, pendingSession, name);
            } else {
                return res.status(400).json({ message: 'No pending verification required' });
            }
        }

        res.json({ message: 'Verification code sent successfully' });
    } catch (err) {
        console.error("Resend Email Error:", err.message);
        res.status(500).json({ message: `Failed to send email: ${err.message}` });
    }
};

// 8. CHANGE PASSWORD (LOGGED IN)
const changePassword = async (req, res) => {
    const { oldPassword, newPassword } = req.body;
    const userId = req.user.id;

    try {
        // 1. Get user
        const user = await pool.query('SELECT password, password_changed_at FROM users WHERE id = $1', [userId]);
        if (user.rows.length === 0) return res.status(404).json({ message: 'User not found' });

        // Minimum password age check (1 day / 24 hours)
        const passwordChangedAt = user.rows[0].password_changed_at;
        if (passwordChangedAt && (Date.now() - new Date(passwordChangedAt).getTime()) < 24 * 60 * 60 * 1000) {
            return res.status(400).json({ message: 'You can only change your password once every 24 hours.' });
        }

        // 2. Verify old password
        // If user has no password (e.g. Google Auth), we might want to allow setting one if they specifically used a "Set Password" flow,
        // but here we assume standard change flow which requires knowing the old one.
        if (!user.rows[0].password) {
            return res.status(400).json({ message: 'You are logged in via social provider and do not have a password set.' });
        }

        const isMatch = await bcrypt.compare(oldPassword, user.rows[0].password);
        if (!isMatch) {
            return res.status(400).json({ message: 'Current password is incorrect' });
        }

        // 3. Hash new password
        if (!validatePasswordComplexity(newPassword)) {
            return res.status(400).json({ message: 'Password must be at least 8 characters long and include an uppercase letter, a lowercase letter, a number, and a special character.' });
        }

        // Check password history (last 5)
        const historyRes = await pool.query(
            'SELECT password_hash FROM password_history WHERE user_id = $1 ORDER BY changed_at DESC LIMIT 5',
            [userId]
        );
        for (const row of historyRes.rows) {
            const historyMatch = await bcrypt.compare(newPassword, row.password_hash);
            if (historyMatch) {
                return res.status(400).json({ message: 'You cannot reuse any of your last 5 passwords. Please choose a different password.' });
            }
        }

        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(newPassword, salt);

        // 4. Update
        await pool.query('UPDATE users SET password = $1, password_changed_at = CURRENT_TIMESTAMP WHERE id = $2', [hashedPassword, userId]);
        
        // Add to history and keep only 5
        await pool.query('INSERT INTO password_history (user_id, password_hash) VALUES ($1, $2)', [userId, hashedPassword]);
        await pool.query(`
            DELETE FROM password_history 
            WHERE id NOT IN (
                SELECT id FROM password_history WHERE user_id = $1 ORDER BY changed_at DESC LIMIT 5
            ) AND user_id = $1
        `, [userId]);

        // Audit log: password changed
        const changeMeta = getRequestMeta(req);
        logAudit({ userId, action: 'PASSWORD_CHANGED', entity: 'user', entityId: userId, ipAddress: changeMeta.ipAddress, userAgent: changeMeta.userAgent });

        res.json({ message: 'Password changed successfully' });

    } catch (err) {
        console.error("Change Password Error:", err.message);
        res.status(500).send('Server Error');
    }
};

const verify2FA = async (req, res) => {
    const { tempToken, code } = req.body;

    if (!tempToken || !code) return res.status(400).json({ message: 'Missing token or verification code.' });

    try {
        // Verify temp token
        const decoded = jwt.verify(tempToken, process.env.JWT_SECRET);
        const userId = decoded.tempId;

        const userRes = await pool.query('SELECT * FROM users WHERE id = $1', [userId]);
        if (userRes.rows.length === 0) return res.status(404).json({ message: 'User not found' });

        const user = userRes.rows[0];

        if (!user.is_two_factor_enabled || !user.two_factor_secret) {
            return res.status(400).json({ message: '2FA is not enabled for this user.' });
        }

        // Verify the code
        const verified = speakeasy.totp.verify({
            secret: user.two_factor_secret,
            encoding: 'base32',
            token: code
        });

        if (!verified) {
            return res.status(400).json({ message: 'Invalid 2FA code.' });
        }

        // 2FA Successful, proceed to normal login flow
        const isVerified = user.is_verified;

        // Log session
        const sessionInfo = await logSession(req, userId);

        // Generate final token
        const token = jwt.sign({ id: userId, sessionId: sessionInfo.sessionId }, process.env.JWT_SECRET, { expiresIn: '7d' });

        // If NOT verified, send a fresh code so they can verify immediately
        if (!isVerified) {
            const verificationCode = Math.floor(100000 + Math.random() * 900000).toString();
            try {
                await sendVerificationEmail(user.email, verificationCode);
            } catch (emailErr) {
                console.error("Failed to implicitly send verification email:", emailErr);
            }
            await pool.query(
                'UPDATE users SET verification_token = $1 WHERE id = $2',
                [verificationCode, userId]
            );
        }

        // Device Verification logic
        if (!sessionInfo.isVerified) {
            const code = Math.floor(100000 + Math.random() * 900000).toString();
            await sendDeviceVerificationEmail(user.email, code, sessionInfo);
            await pool.query(
                'UPDATE user_sessions SET verification_code = $1, verification_expires_at = NOW() + INTERVAL \'15 minutes\' WHERE id = $2',
                [code, sessionInfo.sessionId]
            );
        }

        res.json({
            token,
            sessionId: sessionInfo.sessionId,
            requires_device_verification: !sessionInfo.isVerified,
            user: {
                id: user.id,
                email: user.email,
                role: user.role,
                is_verified: isVerified,
                requires_verification: !isVerified
            }
        });

    } catch (err) {
        console.error("verify2FA Error:", err.message);
        if (err.name === 'TokenExpiredError') {
            return res.status(401).json({ message: 'Login session expired. Please log in again.' });
        }
        res.status(500).json({ message: 'Server error during 2FA verification.' });
    }
};

module.exports = { register, login, googleAuth, forgotPassword, resetPassword, verifyEmail, resendVerificationCode, changePassword, verify2FA };