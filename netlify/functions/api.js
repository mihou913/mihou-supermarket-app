const crypto = require('crypto');

const FOUNDER_USER_ID = 'user_853_63773337';

const VIP_TIERS = [
    { key: 'vip', name: 'VIP', minUploads: 0, minInvites: 0 },
    { key: 'gold', name: '黃金VIP', minUploads: 5, minInvites: 2 },
    { key: 'platinum', name: '白金VIP', minUploads: 15, minInvites: 5 },
    { key: 'black_gold', name: '黑金VIP', minUploads: 30, minInvites: 10 },
    { key: 'black_diamond', name: '黑鑽VIP', minUploads: 60, minInvites: 20 }
];
const VALID_VIP_KEYS = new Set(VIP_TIERS.map(t => t.key));

const makeInviteCode = (userId) =>
    crypto.createHash('sha256').update(`mihou_ref_${userId}`).digest('hex').slice(0, 6).toUpperCase();

const computeVipLevel = (u) => {
    if (u?.manualVipLevel && VALID_VIP_KEYS.has(u.manualVipLevel)) return u.manualVipLevel;
    const uploads = Number(u?.uploadCount) || 0;
    const invites = Number(u?.inviteCount) || 0;
    let level = 'vip';
    for (const tier of VIP_TIERS) {
        if (uploads >= tier.minUploads || invites >= tier.minInvites) {
            level = tier.key;
        }
    }
    return level;
};

const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Content-Type': 'application/json'
};

const jsonRes = (statusCode, body) => ({
    statusCode,
    headers: corsHeaders,
    body: JSON.stringify(body)
});

const getRole = (u) => {
    if (!u) return 'user';
    if (u.id === FOUNDER_USER_ID || (u.areaCode === '+853' && u.phone === '63773337')) return 'founder';
    return u.role === 'admin' ? 'admin' : 'user';
};

const sanitizeUser = (u) => ({
    id: u.id,
    areaCode: u.areaCode,
    phone: u.phone,
    fullPhone: u.fullPhone || `${u.areaCode || ''} ${u.phone || ''}`.trim(),
    username: u.username,
    avatar: u.avatar || '🐱',
    role: getRole(u),
    uploadCount: Number(u.uploadCount) || 0,
    inviteCount: Number(u.inviteCount) || 0,
    inviteCode: u.inviteCode || makeInviteCode(u.id),
    manualVipLevel: u.manualVipLevel || '',
    vipLevel: computeVipLevel(u),
    createdAt: u.createdAt || 0
});

const signToken = (userId, secret) => {
    const payload = Buffer.from(JSON.stringify({
        id: userId,
        exp: Date.now() + 30 * 24 * 60 * 60 * 1000
    })).toString('base64url');
    const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
    return `${payload}.${sig}`;
};

const verifyToken = (token, secret) => {
    if (!token || typeof token !== 'string' || !token.includes('.')) return null;
    const [payload, sig] = token.split('.');
    const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
        const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        if (!data.id || (data.exp && Date.now() > data.exp)) return null;
        return data.id;
    } catch {
        return null;
    }
};

exports.handler = async (event) => {
    if (event.httpMethod === 'OPTIONS') {
        return { statusCode: 204, headers: corsHeaders, body: '' };
    }
    if (event.httpMethod !== 'POST') {
        return jsonRes(405, { error: 'Method not allowed' });
    }

    const SUPABASE_URL = process.env.SUPABASE_URL;
    const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const ADMIN_PASSCODE = process.env.ADMIN_PASSCODE || '';
    const AUTH_SECRET = process.env.AUTH_SECRET || 'mihou_fallback_secret';

    if (!SUPABASE_URL || !SERVICE_KEY) {
        return jsonRes(500, { error: 'SERVER_ENV_MISSING' });
    }

    const sbAdmin = async (path, options = {}) => {
        const headers = {
            'apikey': SERVICE_KEY,
            'Content-Type': 'application/json',
            ...(SERVICE_KEY.startsWith('eyJ') ? { 'Authorization': `Bearer ${SERVICE_KEY}` } : {}),
            ...(options.headers || {})
        };
        const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { ...options, headers });
        const text = await res.text();
        if (!res.ok) throw new Error(text || `HTTP ${res.status}`);
        return text ? JSON.parse(text) : null;
    };

    const getUserById = async (userId) => {
        const rows = await sbAdmin(`settings?id=eq.${encodeURIComponent(userId)}&select=*`);
        return Array.isArray(rows) && rows[0]?.data ? { ...rows[0].data, id: rows[0].id } : null;
    };

    const saveUserById = async (userId, userObj) => {
        await sbAdmin('settings', {
            method: 'POST',
            headers: { 'Prefer': 'resolution=merge-duplicates' },
            body: JSON.stringify({ id: userId, data: userObj })
        });
    };

    let body = {};
    try {
        body = JSON.parse(event.body || '{}');
    } catch {
        return jsonRes(400, { error: 'INVALID_JSON' });
    }

    const action = body.action;
    const authHeader = event.headers.authorization || event.headers.Authorization || '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const authedUserId = verifyToken(bearerToken, AUTH_SECRET);

    try {
        // 1. 註冊（支援邀請碼自動累計邀請人數）
        if (action === 'register') {
            const { areaCode, phone, username, avatar, passwordHash, inviteCode } = body;
            const digits = String(phone || '').replace(/\D/g, '');
            if (!areaCode || !digits || !username || !passwordHash) {
                return jsonRes(400, { error: 'MISSING_FIELDS' });
            }
            const userKey = `user_${String(areaCode).replace('+', '')}_${digits}`;
            const existing = await getUserById(userKey);
            if (existing) return jsonRes(409, { error: 'EXISTS' });

            let invitedBy = '';
            const cleanRef = String(inviteCode || '').trim().toUpperCase();
            if (cleanRef) {
                try {
                    const rows = await sbAdmin('settings?id=like.user_*&select=*');
                    const inviterRow = (Array.isArray(rows) ? rows : []).find(r => {
                        if (!r?.id || !r?.data || r.id === userKey) return false;
                        const code = String(r.data.inviteCode || makeInviteCode(r.id)).toUpperCase();
                        return code === cleanRef;
                    });
                    if (inviterRow) {
                        invitedBy = inviterRow.id;
                        const updatedInviter = {
                            ...inviterRow.data,
                            id: inviterRow.id,
                            inviteCode: inviterRow.data.inviteCode || makeInviteCode(inviterRow.id),
                            inviteCount: (Number(inviterRow.data.inviteCount) || 0) + 1,
                            updatedAt: Date.now()
                        };
                        await saveUserById(inviterRow.id, updatedInviter);
                    }
                } catch {}
            }

            const newUser = {
                id: userKey,
                areaCode,
                phone: digits,
                fullPhone: `${areaCode} ${digits}`,
                username: String(username).trim(),
                avatar: avatar || '🐱',
                role: getRole({ id: userKey, areaCode, phone: digits }),
                passwordHash,
                uploadCount: 0,
                inviteCount: 0,
                inviteCode: makeInviteCode(userKey),
                manualVipLevel: '',
                invitedBy,
                createdAt: Date.now()
            };
            await saveUserById(userKey, newUser);
            return jsonRes(200, { ok: true });
        }

        // 2. 登入
        if (action === 'login') {
            const { areaCode, phone, passwordHash } = body;
            const digits = String(phone || '').replace(/\D/g, '');
            const userKey = `user_${String(areaCode || '').replace('+', '')}_${digits}`;
            const record = await getUserById(userKey);
            if (!record) return jsonRes(404, { error: 'NOT_FOUND' });
            if (record.passwordHash !== passwordHash) return jsonRes(401, { error: 'WRONG_PWD' });

            const token = signToken(userKey, AUTH_SECRET);
            return jsonRes(200, { ok: true, token, user: sanitizeUser(record) });
        }

        // 3. 驗證管理員密碼
        if (action === 'verifyAdmin') {
            if (!ADMIN_PASSCODE || String(body.adminPasscode || '').trim() !== ADMIN_PASSCODE) {
                return jsonRes(403, { error: 'WRONG_ADMIN_PWD' });
            }
            return jsonRes(200, { ok: true });
        }

        // 4. 管理員刪除商品 / 刪除留言
        if (action === 'adminAction') {
            if (!ADMIN_PASSCODE || String(body.adminPasscode || '').trim() !== ADMIN_PASSCODE) {
                return jsonRes(403, { error: 'WRONG_ADMIN_PWD' });
            }
            if (body.subAction === 'deleteItem' && body.itemId) {
                await sbAdmin(`items?id=eq.${encodeURIComponent(body.itemId)}`, { method: 'DELETE' });
                return jsonRes(200, { ok: true });
            }
            if (body.subAction === 'deleteComment' && body.itemId && body.commentId) {
                const rows = await sbAdmin(`items?id=eq.${encodeURIComponent(body.itemId)}&select=*`);
                if (Array.isArray(rows) && rows[0]?.data) {
                    const item = { ...rows[0].data, id: rows[0].id };
                    const nextComments = (Array.isArray(item.comments) ? item.comments : []).filter(c => c.id !== body.commentId);
                    const updated = { ...item, comments: nextComments, updatedAt: Date.now() };
                    await sbAdmin('items', {
                        method: 'POST',
                        headers: { 'Prefer': 'resolution=merge-duplicates' },
                        body: JSON.stringify({ id: updated.id, data: updated })
                    });
                    return jsonRes(200, { ok: true, item: updated });
                }
                return jsonRes(404, { error: 'ITEM_NOT_FOUND' });
            }
            return jsonRes(400, { error: 'UNKNOWN_SUBACTION' });
        }

        // 以下操作皆需有效登入憑證
        if (!authedUserId) return jsonRes(401, { error: 'UNAUTHORIZED' });
        const caller = await getUserById(authedUserId);
        if (!caller) return jsonRes(401, { error: 'UNAUTHORIZED' });
        const callerRole = getRole(caller);

        // 5. 同步目前用戶資料
        if (action === 'me') {
            return jsonRes(200, { ok: true, user: sanitizeUser(caller) });
        }

        // 6. 更新個人頭像 / 用戶名
        if (action === 'updateProfile') {
            const updated = {
                ...caller,
                ...(body.username ? { username: String(body.username).trim() } : {}),
                ...(body.avatar ? { avatar: body.avatar } : {}),
                updatedAt: Date.now()
            };
            await saveUserById(caller.id, updated);
            return jsonRes(200, { ok: true, user: sanitizeUser(updated) });
        }

        // 6.5. 已登入用戶自行修改登入密碼
        if (action === 'changePassword') {
            const { oldPasswordHash, newPasswordHash } = body;
            if (!oldPasswordHash || !newPasswordHash) {
                return jsonRes(400, { error: 'MISSING_PASSWORD' });
            }
            if (caller.passwordHash !== oldPasswordHash) {
                return jsonRes(400, { error: 'WRONG_OLD_PWD' });
            }
            const updated = {
                ...caller,
                passwordHash: newPasswordHash,
                updatedAt: Date.now()
            };
            await saveUserById(caller.id, updated);
            return jsonRes(200, { ok: true });
        }

        // 6.6. 記錄新增商品次數並自動判定 VIP 升級
        if (action === 'recordUpload') {
            const prevLevel = computeVipLevel(caller);
            const updated = {
                ...caller,
                uploadCount: (Number(caller.uploadCount) || 0) + 1,
                inviteCode: caller.inviteCode || makeInviteCode(caller.id),
                updatedAt: Date.now()
            };
            await saveUserById(caller.id, updated);
            const nextLevel = computeVipLevel(updated);
            return jsonRes(200, {
                ok: true,
                upgraded: nextLevel !== prevLevel,
                user: sanitizeUser(updated)
            });
        }

        // 以下操作僅限創始人或管理員
        if (callerRole !== 'founder' && callerRole !== 'admin') {
            return jsonRes(403, { error: 'FORBIDDEN' });
        }

        // 7. 取得所有用戶清單（自動過濾密碼雜湊）
        if (action === 'listUsers') {
            const rows = await sbAdmin('settings?id=like.user_*&select=*');
            const list = (Array.isArray(rows) ? rows : [])
                .filter(r => r?.id && r?.data)
                .map(r => sanitizeUser({ ...r.data, id: r.id }));
            const weight = (r) => (r === 'founder' ? 0 : r === 'admin' ? 1 : 2);
            list.sort((a, b) => (weight(a.role) - weight(b.role)) || ((b.createdAt || 0) - (a.createdAt || 0)));
            return jsonRes(200, { ok: true, users: list });
        }

        // 8. 授權 / 取消管理員（僅創始人）
        if (action === 'toggleAdmin') {
            if (callerRole !== 'founder') return jsonRes(403, { error: 'FOUNDER_ONLY' });
            const target = await getUserById(body.targetUserId);
            if (!target || getRole(target) === 'founder') return jsonRes(400, { error: 'INVALID_TARGET' });
            const nextRole = getRole(target) === 'admin' ? 'user' : 'admin';
            const updated = { ...target, role: nextRole, updatedAt: Date.now() };
            await saveUserById(target.id, updated);
            return jsonRes(200, { ok: true, user: sanitizeUser(updated) });
        }

        // 8.5. 創始人手動調整 VIP 等級（傳空字串則恢復自動計算）
        if (action === 'setVipLevel') {
            if (callerRole !== 'founder') return jsonRes(403, { error: 'FOUNDER_ONLY' });
            const target = await getUserById(body.targetUserId);
            if (!target) return jsonRes(400, { error: 'INVALID_TARGET' });
            const level = String(body.vipLevel || '').trim();
            if (level && !VALID_VIP_KEYS.has(level)) return jsonRes(400, { error: 'INVALID_VIP_LEVEL' });
            const updated = { ...target, manualVipLevel: level, updatedAt: Date.now() };
            await saveUserById(target.id, updated);
            return jsonRes(200, { ok: true, user: sanitizeUser(updated) });
        }

        // 9. 重設用戶密碼
        if (action === 'resetUserPassword') {
            const target = await getUserById(body.targetUserId);
            if (!target || getRole(target) === 'founder') return jsonRes(400, { error: 'INVALID_TARGET' });
            if (callerRole !== 'founder' && getRole(target) !== 'user') return jsonRes(403, { error: 'FORBIDDEN' });
            if (!body.newPasswordHash) return jsonRes(400, { error: 'MISSING_PASSWORD' });
            const updated = { ...target, passwordHash: body.newPasswordHash, updatedAt: Date.now() };
            await saveUserById(target.id, updated);
            return jsonRes(200, { ok: true });
        }

        // 10. 刪除用戶帳號（須同時驗證管理員密碼）
        if (action === 'deleteUser') {
            if (!ADMIN_PASSCODE || String(body.adminPasscode || '').trim() !== ADMIN_PASSCODE) {
                return jsonRes(403, { error: 'WRONG_ADMIN_PWD' });
            }
            const target = await getUserById(body.targetUserId);
            if (!target || getRole(target) === 'founder' || target.id === caller.id) {
                return jsonRes(400, { error: 'INVALID_TARGET' });
            }
            if (callerRole !== 'founder' && getRole(target) !== 'user') return jsonRes(403, { error: 'FORBIDDEN' });
            await sbAdmin(`settings?id=eq.${encodeURIComponent(target.id)}`, { method: 'DELETE' });
            return jsonRes(200, { ok: true });
        }

        return jsonRes(400, { error: 'UNKNOWN_ACTION' });
    } catch (err) {
        return jsonRes(500, { error: err.message || 'SERVER_ERROR' });
    }
};
