const pool = require('../db');

/**
 * Logs an audit event to the database.
 * 
 * @param {object} params
 * @param {number} params.userId - The user performing the action
 * @param {string} params.action - The action type (e.g., 'LOGIN', 'ADD_EXCHANGE', 'DELETE_BOT')
 * @param {string} params.entity - The entity type (e.g., 'user', 'exchange', 'bot')
 * @param {number|string|null} params.entityId - The ID of the affected entity
 * @param {object|null} params.details - Additional JSON details about the action
 * @param {string|null} params.ipAddress - The IP address of the request
 * @param {string|null} params.userAgent - The user agent of the request
 */
const logAudit = async ({ userId, action, entity, entityId = null, details = null, ipAddress = null, userAgent = null }) => {
    try {
        await pool.query(
            `INSERT INTO audit_logs (user_id, action, entity, entity_id, details, ip_address, user_agent) 
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [userId, action, entity, entityId ? String(entityId) : null, details ? JSON.stringify(details) : null, ipAddress, userAgent]
        );
    } catch (err) {
        // Never let audit logging break the main flow
        console.error('[AuditLog] Failed to write audit log:', err.message);
    }
};

/**
 * Helper to extract IP and User-Agent from an Express request object.
 */
const getRequestMeta = (req) => {
    return {
        ipAddress: req.headers['x-forwarded-for'] || req.connection?.remoteAddress || req.ip || null,
        userAgent: req.headers['user-agent'] || null
    };
};

module.exports = { logAudit, getRequestMeta };
